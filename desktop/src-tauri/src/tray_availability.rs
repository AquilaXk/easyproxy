//! Whether this session actually has a tray, as opposed to a tray backend that accepts an icon.
//!
//! `TrayIconBuilder::build` returning `Ok` proves nothing on Linux. The pinned backend creates an
//! AppIndicator and reports success without checking that anything will display it, so on stock
//! GNOME — which ships no AppIndicator extension — construction succeeds and no icon ever appears.
//! The shell's macOS-shaped assumptions then compound it: the window was created hidden and close
//! always hid, which leaves a running process with no way back in.
//!
//! So the question is asked of the session bus. Not whether the watcher exists — a watcher with no
//! host attached still accepts registrations and still draws nothing — but whether it reports a
//! host registered, which is the StatusNotifier specification's own answer to "is there somewhere
//! for an icon to appear". macOS and Windows have a status area that is always present and answer
//! without a probe.

/// The result of asking whether this session can display a tray icon.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayAvailability {
    /// There is somewhere for the icon to appear, so hiding to the tray is a real place to hide.
    Available,
    /// There is not. The window is shown on launch and closing it ends the app through the drain.
    Unavailable,
}

impl TrayAvailability {
    pub fn is_available(self) -> bool {
        matches!(self, Self::Available)
    }

    /// Whether a window close or a platform quit gesture may hide the app instead of ending it.
    pub fn hides_to_tray(self) -> bool {
        self.is_available()
    }

    /// What to assume before the probe has answered.
    ///
    /// The probe is asynchronous, and a window close can land before it returns. Assuming a tray
    /// that turns out not to exist is the failure this whole module is about, so the platforms that
    /// need a probe assume nothing until they have one.
    pub fn assumed() -> Self {
        if cfg!(target_os = "linux") {
            Self::Unavailable
        } else {
            Self::Available
        }
    }
}

/// The StatusNotifier watcher, and the property that says a host is attached to it.
#[cfg(any(target_os = "linux", all(unix, test)))]
pub const WATCHER_NAME: &str = "org.kde.StatusNotifierWatcher";
#[cfg(any(target_os = "linux", all(unix, test)))]
pub const WATCHER_PATH: &str = "/StatusNotifierWatcher";
#[cfg(any(target_os = "linux", all(unix, test)))]
pub const HOST_REGISTERED: &str = "IsStatusNotifierHostRegistered";

/// How long the session-bus probe may take.
#[cfg(target_os = "linux")]
const PROBE_TIMEOUT_MS: u64 = 750;

/// Read a host-registered answer as an availability verdict.
///
/// `None` means the question could not be asked at all — no session bus, no watcher on it, no
/// reply, a malformed one. That is deliberately folded into the same answer as a watcher with no
/// host, because the two are indistinguishable from here and the safe response to both is
/// identical: show the window and let close mean close. Guessing the other way strands the user.
pub fn from_host_registered(registered: Option<bool>) -> TrayAvailability {
    match registered {
        Some(true) => TrayAvailability::Available,
        Some(false) | None => TrayAvailability::Unavailable,
    }
}

#[cfg(not(target_os = "linux"))]
pub fn detect() -> TrayAvailability {
    // macOS and Windows both have a status area that is always there, so the answer is known
    // without asking anything. It still goes through the same reading so there is one place where
    // an availability verdict is produced.
    from_host_registered(Some(true))
}

#[cfg(target_os = "linux")]
pub fn detect() -> TrayAvailability {
    from_host_registered(host_registered())
}

#[cfg(target_os = "linux")]
fn host_registered() -> Option<bool> {
    use dbus_session::Connection;

    let mut connection = Connection::new_session()?;
    // A watcher nobody owns makes this call fail rather than answer, which is the same verdict.
    connection.get_bool_property(WATCHER_NAME, WATCHER_PATH, WATCHER_NAME, HOST_REGISTERED)
}

#[cfg(any(target_os = "linux", all(unix, test)))]
mod dbus_session {
    #[cfg(target_os = "linux")]
    use super::PROBE_TIMEOUT_MS;
    use std::ffi::OsString;
    use std::io::{Read, Write};
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::net::UnixStream;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    // WHY: Cap single SASL greeting/challenge line so a hostile peer cannot cause unbounded reads.
    const MAX_SASL_LINE: usize = 1024;
    // WHY: Cap incoming D-Bus message bytes; StatusNotifierWatcher replies are < 256 bytes.
    const MAX_MESSAGE_BYTES: usize = 64 * 1024;
    // WHY: Cap skipped interleaved signals (e.g. NameAcquired) before giving up fail-closed.
    const MAX_SKIPPED_MESSAGES: usize = 64;
    // WHY: Bound `/proc/self/status` read when extracting effective UID on Linux.
    #[cfg(target_os = "linux")]
    const MAX_PROC_STATUS_BYTES: usize = 16 * 1024;

    const DBUS_SERVICE: &str = "org.freedesktop.DBus";
    const DBUS_PATH: &str = "/org/freedesktop/DBus";
    const DBUS_PROPERTIES_IFACE: &str = "org.freedesktop.DBus.Properties";

    const FIELD_PATH: u8 = 1;
    const FIELD_INTERFACE: u8 = 2;
    const FIELD_MEMBER: u8 = 3;
    const FIELD_REPLY_SERIAL: u8 = 5;
    const FIELD_DESTINATION: u8 = 6;
    const FIELD_SIGNATURE: u8 = 8;

    #[repr(u8)]
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum MessageType {
        MethodCall = 1,
        MethodReturn = 2,
        Error = 3,
        Signal = 4,
    }

    impl MessageType {
        fn from_byte(b: u8) -> Option<Self> {
            match b {
                1 => Some(Self::MethodCall),
                2 => Some(Self::MethodReturn),
                3 => Some(Self::Error),
                4 => Some(Self::Signal),
                _ => None,
            }
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) enum BusAddress {
        UnixPath(Vec<u8>),
        UnixAbstract(Vec<u8>),
    }

    enum UnixTarget {
        Path(Vec<u8>),
        Abstract(Vec<u8>),
        Runtime,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Endian {
        Little,
        Big,
    }

    impl Endian {
        fn from_byte(b: u8) -> Option<Self> {
            match b {
                b'l' => Some(Self::Little),
                b'B' => Some(Self::Big),
                _ => None,
            }
        }

        fn read_u32(self, bytes: &[u8]) -> Option<u32> {
            let arr: [u8; 4] = bytes.try_into().ok()?;
            Some(match self {
                Self::Little => u32::from_le_bytes(arr),
                Self::Big => u32::from_be_bytes(arr),
            })
        }
    }

    struct HeaderFields {
        reply_serial: Option<u32>,
        signature: Option<Vec<u8>>,
    }

    struct ReplyFrame {
        msg_type: MessageType,
        endian: Endian,
        signature: Option<Vec<u8>>,
        body: Vec<u8>,
    }

    pub(super) struct Connection {
        stream: UnixStream,
        deadline: Instant,
        next_serial: u32,
    }

    impl Connection {
        #[cfg(target_os = "linux")]
        pub(super) fn new_session() -> Option<Self> {
            let deadline = Instant::now() + Duration::from_millis(PROBE_TIMEOUT_MS);
            let addresses = resolve_session_addresses(
                std::env::var("DBUS_SESSION_BUS_ADDRESS").ok().as_deref(),
                std::env::var("XDG_RUNTIME_DIR").ok().as_deref(),
            );
            let euid = read_effective_uid();
            for addr in addresses {
                if let Some(conn) = Self::connect_and_hello(&addr, euid, deadline) {
                    return Some(conn);
                }
            }
            None
        }

        pub(super) fn connect_and_hello(
            addr: &BusAddress,
            euid: Option<u32>,
            deadline: Instant,
        ) -> Option<Self> {
            let stream = connect_bus_address(addr)?;
            let mut conn = Self {
                stream,
                deadline,
                next_serial: 1,
            };
            conn.sasl_external(euid)?;
            let hello_serial = conn.alloc_serial()?;
            let hello_msg = encode_method_call(
                hello_serial,
                DBUS_PATH,
                DBUS_SERVICE,
                "Hello",
                DBUS_SERVICE,
                None,
                &[],
            );
            conn.write_all_bounded(&hello_msg)?;
            let reply = conn.wait_for_reply(hello_serial)?;
            match reply.msg_type {
                MessageType::MethodReturn => Some(conn),
                MessageType::MethodCall | MessageType::Error | MessageType::Signal => None,
            }
        }

        pub(super) fn get_bool_property(
            &mut self,
            dest: &str,
            path: &str,
            iface: &str,
            prop: &str,
        ) -> Option<bool> {
            let serial = self.alloc_serial()?;
            let mut body = Vec::new();
            write_dbus_string_le(&mut body, iface);
            write_dbus_string_le(&mut body, prop);
            let msg = encode_method_call(
                serial,
                path,
                DBUS_PROPERTIES_IFACE,
                "Get",
                dest,
                Some("ss"),
                &body,
            );
            self.write_all_bounded(&msg)?;
            let reply = self.wait_for_reply(serial)?;
            match reply.msg_type {
                MessageType::MethodReturn => {}
                MessageType::MethodCall | MessageType::Error | MessageType::Signal => return None,
            }
            if reply.signature.as_deref() != Some(b"v".as_slice()) {
                return None;
            }
            decode_variant_bool(reply.endian, &reply.body)
        }

        fn alloc_serial(&mut self) -> Option<u32> {
            let s = self.next_serial;
            self.next_serial = self.next_serial.checked_add(1)?;
            Some(s)
        }

        fn remaining(&self) -> Option<Duration> {
            let now = Instant::now();
            if now >= self.deadline {
                return None;
            }
            Some(self.deadline.duration_since(now))
        }

        fn write_all_bounded(&mut self, data: &[u8]) -> Option<()> {
            let rem = self.remaining()?;
            self.stream.set_write_timeout(Some(rem)).ok()?;
            self.stream.write_all(data).ok()
        }

        fn read_exact_bounded(&mut self, buf: &mut [u8]) -> Option<()> {
            let mut filled = 0usize;
            while filled < buf.len() {
                let rem = self.remaining()?;
                self.stream.set_read_timeout(Some(rem)).ok()?;
                match self.stream.read(&mut buf[filled..]) {
                    Ok(0) => return None,
                    Ok(n) => filled += n,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => return None,
                }
            }
            Some(())
        }

        fn read_sasl_line(&mut self) -> Option<Vec<u8>> {
            let mut line = Vec::with_capacity(64);
            let mut byte = [0u8; 1];
            while line.len() < MAX_SASL_LINE {
                self.read_exact_bounded(&mut byte)?;
                line.push(byte[0]);
                if line.ends_with(b"\r\n") {
                    line.truncate(line.len() - 2);
                    return Some(line);
                }
            }
            None
        }

        fn sasl_external(&mut self, euid: Option<u32>) -> Option<()> {
            // D-Bus Unix transport requires a leading NUL byte before SASL commands.
            let mut greeting = Vec::with_capacity(48);
            greeting.push(0);
            if let Some(uid) = euid {
                greeting.extend_from_slice(b"AUTH EXTERNAL ");
                let dec = uid.to_string();
                for b in dec.as_bytes() {
                    greeting.push(hex_nibble(b >> 4));
                    greeting.push(hex_nibble(b & 0x0f));
                }
                greeting.extend_from_slice(b"\r\n");
            } else {
                greeting.extend_from_slice(b"AUTH EXTERNAL\r\n");
            }
            self.write_all_bounded(&greeting)?;
            let mut response = self.read_sasl_line()?;
            if response == b"DATA" || response.starts_with(b"DATA ") {
                self.write_all_bounded(b"DATA\r\n")?;
                response = self.read_sasl_line()?;
            }
            if !response.starts_with(b"OK ") {
                return None;
            }
            self.write_all_bounded(b"BEGIN\r\n")?;
            Some(())
        }

        fn wait_for_reply(&mut self, expected_serial: u32) -> Option<ReplyFrame> {
            for _ in 0..MAX_SKIPPED_MESSAGES {
                let mut fixed = [0u8; 16];
                self.read_exact_bounded(&mut fixed)?;
                let endian = Endian::from_byte(fixed[0])?;
                let msg_type = MessageType::from_byte(fixed[1])?;
                let version = fixed[3];
                if version != 1 {
                    return None;
                }
                let body_len = endian.read_u32(&fixed[4..8])? as usize;
                let fields_len = endian.read_u32(&fixed[12..16])? as usize;
                if fields_len > MAX_MESSAGE_BYTES || body_len > MAX_MESSAGE_BYTES {
                    return None;
                }
                let padded_fields_end = align_up(16usize.checked_add(fields_len)?, 8);
                let header_pad = padded_fields_end.checked_sub(16 + fields_len)?;
                let remaining_len = fields_len.checked_add(header_pad)?.checked_add(body_len)?;
                if remaining_len > MAX_MESSAGE_BYTES {
                    return None;
                }
                let mut rest = vec![0u8; remaining_len];
                self.read_exact_bounded(&mut rest)?;
                let fields_bytes = &rest[..fields_len];
                let header = parse_header_fields(endian, fields_bytes)?;
                if header.reply_serial == Some(expected_serial) {
                    let body = rest[fields_len + header_pad..].to_vec();
                    return Some(ReplyFrame {
                        msg_type,
                        endian,
                        signature: header.signature,
                        body,
                    });
                }
            }
            None
        }
    }

    fn runtime_bus_address(xdg_runtime_dir: Option<&str>) -> Option<BusAddress> {
        let runtime_dir = xdg_runtime_dir?;
        if !runtime_dir.starts_with('/') || runtime_dir.as_bytes().contains(&0) {
            return None;
        }
        let mut path = PathBuf::from(runtime_dir);
        path.push("bus");
        Some(BusAddress::UnixPath(path.into_os_string().into_vec()))
    }

    pub(super) fn resolve_session_addresses(
        env_addr: Option<&str>,
        xdg_runtime_dir: Option<&str>,
    ) -> Vec<BusAddress> {
        if let Some(raw) = env_addr {
            if !raw.is_empty() {
                return parse_address_list(raw, xdg_runtime_dir);
            }
        }
        runtime_bus_address(xdg_runtime_dir).into_iter().collect()
    }

    pub(super) fn parse_address_list(raw: &str, xdg_runtime_dir: Option<&str>) -> Vec<BusAddress> {
        let mut out = Vec::new();
        for entry in raw.split(';') {
            let entry = entry.trim();
            if entry.is_empty() {
                continue;
            }
            let Some((transport, params)) = entry.split_once(':') else {
                continue;
            };
            if transport != "unix" {
                continue;
            }
            let mut target: Option<UnixTarget> = None;
            let mut valid = true;
            for pair in params.split(',') {
                if pair.is_empty() {
                    continue;
                }
                let Some((k, v)) = pair.split_once('=') else {
                    valid = false;
                    break;
                };
                match k {
                    "path" => {
                        if target.is_some() {
                            valid = false;
                            break;
                        }
                        match unescape_dbus_value(v) {
                            Some(decoded) if !decoded.is_empty() && !decoded.contains(&0) => {
                                target = Some(UnixTarget::Path(decoded));
                            }
                            _ => {
                                valid = false;
                                break;
                            }
                        }
                    }
                    "abstract" => {
                        if target.is_some() {
                            valid = false;
                            break;
                        }
                        match unescape_dbus_value(v) {
                            Some(decoded) if !decoded.is_empty() => {
                                target = Some(UnixTarget::Abstract(decoded));
                            }
                            _ => {
                                valid = false;
                                break;
                            }
                        }
                    }
                    "runtime" => {
                        if target.is_some() {
                            valid = false;
                            break;
                        }
                        match unescape_dbus_value(v) {
                            Some(decoded) if decoded.as_slice() == b"yes" => {
                                target = Some(UnixTarget::Runtime);
                            }
                            _ => {
                                valid = false;
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
            if !valid {
                continue;
            }
            match target {
                Some(UnixTarget::Path(p)) => out.push(BusAddress::UnixPath(p)),
                Some(UnixTarget::Abstract(a)) => out.push(BusAddress::UnixAbstract(a)),
                Some(UnixTarget::Runtime) => {
                    if let Some(addr) = runtime_bus_address(xdg_runtime_dir) {
                        out.push(addr);
                    }
                }
                None => {}
            }
        }
        out
    }

    pub(super) fn unescape_dbus_value(input: &str) -> Option<Vec<u8>> {
        let bytes = input.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'%' {
                let hi = hex_val(*bytes.get(i + 1)?)?;
                let lo = hex_val(*bytes.get(i + 2)?)?;
                out.push((hi << 4) | lo);
                i += 3;
            } else {
                out.push(bytes[i]);
                i += 1;
            }
        }
        Some(out)
    }

    fn connect_bus_address(addr: &BusAddress) -> Option<UnixStream> {
        match addr {
            BusAddress::UnixPath(bytes) => {
                let path = PathBuf::from(OsString::from_vec(bytes.clone()));
                UnixStream::connect(path).ok()
            }
            BusAddress::UnixAbstract(bytes) => connect_abstract(bytes),
        }
    }

    #[cfg(target_os = "linux")]
    fn connect_abstract(name: &[u8]) -> Option<UnixStream> {
        use std::os::linux::net::SocketAddrExt;
        use std::os::unix::net::SocketAddr;

        let addr = SocketAddr::from_abstract_name(name).ok()?;
        UnixStream::connect_addr(&addr).ok()
    }

    #[cfg(not(target_os = "linux"))]
    fn connect_abstract(_name: &[u8]) -> Option<UnixStream> {
        None
    }

    #[cfg(target_os = "linux")]
    fn read_effective_uid() -> Option<u32> {
        let file = std::fs::File::open("/proc/self/status").ok()?;
        let mut buf = Vec::new();
        file.take(MAX_PROC_STATUS_BYTES as u64)
            .read_to_end(&mut buf)
            .ok()?;
        let text = std::str::from_utf8(&buf).ok()?;
        parse_euid_from_proc_status(text)
    }

    pub(super) fn parse_euid_from_proc_status(status: &str) -> Option<u32> {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("Uid:") {
                let mut cols = rest.split_whitespace();
                let _real = cols.next()?;
                let effective = cols.next()?;
                return effective.parse::<u32>().ok();
            }
        }
        None
    }

    fn hex_val(b: u8) -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    }

    fn hex_nibble(n: u8) -> u8 {
        match n {
            0..=9 => b'0' + n,
            10..=15 => b'a' + (n - 10),
            _ => b'0',
        }
    }

    fn align_up(offset: usize, align: usize) -> usize {
        let rem = offset % align;
        if rem == 0 {
            offset
        } else {
            offset + (align - rem)
        }
    }

    fn push_pad(buf: &mut Vec<u8>, align: usize) {
        let target = align_up(buf.len(), align);
        buf.resize(target, 0);
    }

    fn write_dbus_string_le(buf: &mut Vec<u8>, s: &str) {
        push_pad(buf, 4);
        buf.extend_from_slice(&(s.len() as u32).to_le_bytes());
        buf.extend_from_slice(s.as_bytes());
        buf.push(0);
    }

    fn push_header_string_field(fields: &mut Vec<u8>, code: u8, sig_char: u8, val: &str) {
        // Base offset 16 is already 8-byte aligned, so aligning `fields.len()` to 8 matches message offset.
        push_pad(fields, 8);
        fields.push(code);
        fields.push(1);
        fields.push(sig_char);
        fields.push(0);
        // Offset is now 8k + 4 (already 4-byte aligned for string/object path).
        fields.extend_from_slice(&(val.len() as u32).to_le_bytes());
        fields.extend_from_slice(val.as_bytes());
        fields.push(0);
    }

    fn push_header_signature_field(fields: &mut Vec<u8>, sig: &str) {
        push_pad(fields, 8);
        fields.push(FIELD_SIGNATURE);
        fields.push(1);
        fields.push(b'g');
        fields.push(0);
        fields.push(sig.len() as u8);
        fields.extend_from_slice(sig.as_bytes());
        fields.push(0);
    }

    fn encode_method_call(
        serial: u32,
        path: &str,
        iface: &str,
        member: &str,
        dest: &str,
        signature: Option<&str>,
        body: &[u8],
    ) -> Vec<u8> {
        let mut fields = Vec::with_capacity(128);
        push_header_string_field(&mut fields, FIELD_PATH, b'o', path);
        push_header_string_field(&mut fields, FIELD_INTERFACE, b's', iface);
        push_header_string_field(&mut fields, FIELD_MEMBER, b's', member);
        push_header_string_field(&mut fields, FIELD_DESTINATION, b's', dest);
        if let Some(sig) = signature {
            push_header_signature_field(&mut fields, sig);
        }

        let mut msg = Vec::with_capacity(16 + fields.len() + 8 + body.len());
        msg.push(b'l');
        msg.push(MessageType::MethodCall as u8);
        msg.push(0); // flags
        msg.push(1); // protocol version
        msg.extend_from_slice(&(body.len() as u32).to_le_bytes());
        msg.extend_from_slice(&serial.to_le_bytes());
        msg.extend_from_slice(&(fields.len() as u32).to_le_bytes());
        msg.extend_from_slice(&fields);
        push_pad(&mut msg, 8);
        msg.extend_from_slice(body);
        msg
    }

    fn parse_header_fields(endian: Endian, fields: &[u8]) -> Option<HeaderFields> {
        let mut off = 0usize;
        let mut reply_serial = None;
        let mut signature = None;
        while off < fields.len() {
            off = align_up(off, 8);
            if off >= fields.len() {
                return None;
            }
            let code = *fields.get(off)?;
            off += 1;
            let sig_len = *fields.get(off)? as usize;
            off += 1;
            let sig = fields.get(off..off.checked_add(sig_len)?)?;
            off += sig_len;
            if *fields.get(off)? != 0 {
                return None;
            }
            off += 1;
            match sig {
                b"u" => {
                    off = align_up(off, 4);
                    let val = endian.read_u32(fields.get(off..off.checked_add(4)?)?)?;
                    off += 4;
                    if code == FIELD_REPLY_SERIAL {
                        if reply_serial.is_some() {
                            return None;
                        }
                        reply_serial = Some(val);
                    } else if code == FIELD_SIGNATURE {
                        return None;
                    }
                }
                b"s" | b"o" => {
                    if code == FIELD_REPLY_SERIAL || code == FIELD_SIGNATURE {
                        return None;
                    }
                    off = align_up(off, 4);
                    let len = endian.read_u32(fields.get(off..off.checked_add(4)?)?)? as usize;
                    off += 4;
                    let end = off.checked_add(len)?;
                    if *fields.get(end)? != 0 {
                        return None;
                    }
                    off = end + 1;
                }
                b"g" => {
                    if code == FIELD_REPLY_SERIAL {
                        return None;
                    }
                    let len = *fields.get(off)? as usize;
                    off += 1;
                    let end = off.checked_add(len)?;
                    let sig_bytes = fields.get(off..end)?;
                    if *fields.get(end)? != 0 {
                        return None;
                    }
                    if code == FIELD_SIGNATURE {
                        if signature.is_some() {
                            return None;
                        }
                        signature = Some(sig_bytes.to_vec());
                    }
                    off = end + 1;
                }
                b"y" => {
                    if code == FIELD_REPLY_SERIAL || code == FIELD_SIGNATURE {
                        return None;
                    }
                    let _ = *fields.get(off)?;
                    off += 1;
                }
                _ => return None,
            }
        }
        Some(HeaderFields {
            reply_serial,
            signature,
        })
    }

    fn decode_variant_bool(endian: Endian, body: &[u8]) -> Option<bool> {
        if body.len() != 8 || body[0] != 1 || body[1] != b'b' || body[2] != 0 || body[3] != 0 {
            return None;
        }
        match endian.read_u32(&body[4..8])? {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{from_host_registered, TrayAvailability};

    #[test]
    fn only_a_registered_host_is_an_available_tray() {
        assert_eq!(
            from_host_registered(Some(true)),
            TrayAvailability::Available
        );
        assert_eq!(
            from_host_registered(Some(false)),
            TrayAvailability::Unavailable
        );
        assert_eq!(from_host_registered(None), TrayAvailability::Unavailable);
    }

    #[test]
    fn hiding_is_only_offered_where_the_icon_would_be_drawn() {
        assert!(TrayAvailability::Available.hides_to_tray());
        assert!(!TrayAvailability::Unavailable.hides_to_tray());
    }

    #[test]
    fn nothing_is_assumed_on_the_platform_that_needs_a_probe() {
        assert_eq!(
            TrayAvailability::assumed().is_available(),
            !cfg!(target_os = "linux")
        );
    }

    #[cfg(unix)]
    mod dbus_wire_tests {
        use super::super::dbus_session::{
            parse_address_list, parse_euid_from_proc_status, resolve_session_addresses,
            unescape_dbus_value, BusAddress, Connection,
        };
        use super::super::{HOST_REGISTERED, WATCHER_NAME, WATCHER_PATH};
        use std::io::{Read, Write};
        use std::os::unix::net::UnixListener;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::thread;
        use std::time::{Duration, Instant};

        static NEXT_TEST_DIR_ID: AtomicU64 = AtomicU64::new(0);

        enum MockPropReply {
            VariantBool {
                sig: Option<&'static str>,
                pad_byte: u8,
                raw_bool: u32,
            },
            DuplicateSignature,
            Error,
            Eof,
        }

        fn build_reply_frame(
            big_endian: bool,
            msg_type: u8,
            reply_serial: u32,
            serial: u32,
            sig: Option<&str>,
            body: &[u8],
        ) -> Vec<u8> {
            let write_u32 = |buf: &mut Vec<u8>, v: u32| {
                if big_endian {
                    buf.extend_from_slice(&v.to_be_bytes());
                } else {
                    buf.extend_from_slice(&v.to_le_bytes());
                }
            };
            // Field 5: REPLY_SERIAL (u)
            let mut fields = vec![5, 1, b'u', 0];
            write_u32(&mut fields, reply_serial);
            if let Some(s) = sig {
                while !fields.len().is_multiple_of(8) {
                    fields.push(0);
                }
                fields.push(8);
                fields.push(1);
                fields.push(b'g');
                fields.push(0);
                fields.push(s.len() as u8);
                fields.extend_from_slice(s.as_bytes());
                fields.push(0);
            }
            let mut frame = Vec::new();
            frame.push(if big_endian { b'B' } else { b'l' });
            frame.push(msg_type);
            frame.push(0);
            frame.push(1);
            write_u32(&mut frame, body.len() as u32);
            write_u32(&mut frame, serial);
            write_u32(&mut frame, fields.len() as u32);
            frame.extend_from_slice(&fields);
            while !frame.len().is_multiple_of(8) {
                frame.push(0);
            }
            frame.extend_from_slice(body);
            frame
        }

        fn build_name_acquired_signal(big_endian: bool, serial: u32, unique_name: &str) -> Vec<u8> {
            let write_u32 = |buf: &mut Vec<u8>, v: u32| {
                if big_endian {
                    buf.extend_from_slice(&v.to_be_bytes());
                } else {
                    buf.extend_from_slice(&v.to_le_bytes());
                }
            };
            let push_str_field = |fields: &mut Vec<u8>, code: u8, sig_char: u8, val: &str| {
                while !fields.len().is_multiple_of(8) {
                    fields.push(0);
                }
                fields.extend_from_slice(&[code, 1, sig_char, 0]);
                write_u32(fields, val.len() as u32);
                fields.extend_from_slice(val.as_bytes());
                fields.push(0);
            };
            let mut fields = Vec::new();
            push_str_field(&mut fields, 1, b'o', "/org/freedesktop/DBus");
            push_str_field(&mut fields, 2, b's', "org.freedesktop.DBus");
            push_str_field(&mut fields, 3, b's', "NameAcquired");
            push_str_field(&mut fields, 6, b's', unique_name);
            push_str_field(&mut fields, 7, b's', "org.freedesktop.DBus");
            while !fields.len().is_multiple_of(8) {
                fields.push(0);
            }
            fields.extend_from_slice(&[8, 1, b'g', 0, 1, b's', 0]);

            let mut body = Vec::new();
            write_u32(&mut body, unique_name.len() as u32);
            body.extend_from_slice(unique_name.as_bytes());
            body.push(0);

            let mut frame = vec![if big_endian { b'B' } else { b'l' }, 4, 0, 1];
            write_u32(&mut frame, body.len() as u32);
            write_u32(&mut frame, serial);
            write_u32(&mut frame, fields.len() as u32);
            frame.extend_from_slice(&fields);
            while !frame.len().is_multiple_of(8) {
                frame.push(0);
            }
            frame.extend_from_slice(&body);
            frame
        }

        fn read_one_dbus_message(stream: &mut std::os::unix::net::UnixStream) -> (u32, Vec<u8>) {
            let mut fixed = [0u8; 16];
            stream.read_exact(&mut fixed).unwrap();
            let body_len = u32::from_le_bytes(fixed[4..8].try_into().unwrap()) as usize;
            let serial = u32::from_le_bytes(fixed[8..12].try_into().unwrap());
            let fields_len = u32::from_le_bytes(fixed[12..16].try_into().unwrap()) as usize;
            let padded = ((16 + fields_len) + 7) & !7;
            let header_pad = padded - (16 + fields_len);
            let rem = fields_len + header_pad + body_len;
            let mut rest = vec![0u8; rem];
            stream.read_exact(&mut rest).unwrap();
            let body = rest[fields_len + header_pad..].to_vec();
            (serial, body)
        }

        fn read_line_crlf(stream: &mut std::os::unix::net::UnixStream) -> String {
            let mut buf = Vec::new();
            let mut b = [0u8; 1];
            loop {
                stream.read_exact(&mut b).unwrap();
                buf.push(b[0]);
                if buf.ends_with(b"\r\n") {
                    buf.truncate(buf.len() - 2);
                    return String::from_utf8(buf).unwrap();
                }
            }
        }

        fn run_mock_session_bus(
            big_endian: bool,
            require_data_step: bool,
            prop_reply: MockPropReply,
            emit_interleaved_signal: bool,
        ) -> Option<bool> {
            let seq = NEXT_TEST_DIR_ID.fetch_add(1, Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("epx-dbus-test-{}-{seq}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let sock_path = dir.join("bus");
            let listener = UnixListener::bind(&sock_path).unwrap();

            let server = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut nul = [0u8; 1];
                stream.read_exact(&mut nul).unwrap();
                assert_eq!(nul[0], 0);
                let auth = read_line_crlf(&mut stream);
                assert!(auth.starts_with("AUTH EXTERNAL"));
                if require_data_step {
                    stream.write_all(b"DATA\r\n").unwrap();
                    let data = read_line_crlf(&mut stream);
                    assert_eq!(data, "DATA");
                }
                stream
                    .write_all(b"OK 0123456789abcdef0123456789abcdef\r\n")
                    .unwrap();
                assert_eq!(read_line_crlf(&mut stream), "BEGIN");

                let (hello_serial, hello_req_body) = read_one_dbus_message(&mut stream);
                assert_eq!(hello_serial, 1);
                assert!(hello_req_body.is_empty());
                let mut hello_body = Vec::new();
                let name = ":1.42";
                if big_endian {
                    hello_body.extend_from_slice(&(name.len() as u32).to_be_bytes());
                } else {
                    hello_body.extend_from_slice(&(name.len() as u32).to_le_bytes());
                }
                hello_body.extend_from_slice(name.as_bytes());
                hello_body.push(0);
                let hello_reply = build_reply_frame(big_endian, 2, 1, 10, Some("s"), &hello_body);
                stream.write_all(&hello_reply).unwrap();

                let (prop_serial, prop_req_body) = read_one_dbus_message(&mut stream);
                assert_eq!(prop_serial, 2);
                let mut expected_prop_body = Vec::new();
                expected_prop_body.extend_from_slice(&(WATCHER_NAME.len() as u32).to_le_bytes());
                expected_prop_body.extend_from_slice(WATCHER_NAME.as_bytes());
                expected_prop_body.push(0);
                while !expected_prop_body.len().is_multiple_of(4) {
                    expected_prop_body.push(0);
                }
                expected_prop_body.extend_from_slice(&(HOST_REGISTERED.len() as u32).to_le_bytes());
                expected_prop_body.extend_from_slice(HOST_REGISTERED.as_bytes());
                expected_prop_body.push(0);
                assert_eq!(prop_req_body, expected_prop_body);
                if emit_interleaved_signal {
                    // Realistic dbus-daemon NameAcquired signal (no REPLY_SERIAL, 6 standard headers, non-empty body).
                    let sig_frame = build_name_acquired_signal(big_endian, 11, name);
                    stream.write_all(&sig_frame).unwrap();
                }
                match prop_reply {
                    MockPropReply::VariantBool {
                        sig,
                        pad_byte,
                        raw_bool,
                    } => {
                        let mut body = vec![1, b'b', 0, pad_byte];
                        if big_endian {
                            body.extend_from_slice(&raw_bool.to_be_bytes());
                        } else {
                            body.extend_from_slice(&raw_bool.to_le_bytes());
                        }
                        let reply = build_reply_frame(big_endian, 2, 2, 12, sig, &body);
                        stream.write_all(&reply).unwrap();
                    }
                    MockPropReply::DuplicateSignature => {
                        let mut body = vec![1, b'b', 0, 0];
                        body.extend_from_slice(&1u32.to_le_bytes());
                        let mut fields = vec![5, 1, b'u', 0];
                        fields.extend_from_slice(&2u32.to_le_bytes());
                        for sig in *b"sv" {
                            while !fields.len().is_multiple_of(8) {
                                fields.push(0);
                            }
                            fields.extend_from_slice(&[8, 1, b'g', 0, 1, sig, 0]);
                        }
                        let mut frame = vec![b'l', 2, 0, 1];
                        frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
                        frame.extend_from_slice(&12u32.to_le_bytes());
                        frame.extend_from_slice(&(fields.len() as u32).to_le_bytes());
                        frame.extend_from_slice(&fields);
                        while !frame.len().is_multiple_of(8) {
                            frame.push(0);
                        }
                        frame.extend_from_slice(&body);
                        stream.write_all(&frame).unwrap();
                    }
                    MockPropReply::Error => {
                        let err = build_reply_frame(big_endian, 3, 2, 12, None, &[]);
                        stream.write_all(&err).unwrap();
                    }
                    MockPropReply::Eof => {
                        // Drop socket without replying to test EOF fail-closed.
                    }
                }
                let _ = stream.shutdown(std::net::Shutdown::Write);
                let _ = stream.read(&mut [0u8; 1]);
            });

            let addr = BusAddress::UnixPath(sock_path.as_os_str().as_encoded_bytes().to_vec());
            let deadline = Instant::now() + Duration::from_millis(2000);
            let euid = if require_data_step { None } else { Some(1000) };
            let mut conn = Connection::connect_and_hello(&addr, euid, deadline)
                .expect("connect_and_hello failed");
            let result =
                conn.get_bool_property(WATCHER_NAME, WATCHER_PATH, WATCHER_NAME, HOST_REGISTERED);
            drop(conn);
            server.join().unwrap();
            let _ = std::fs::remove_dir_all(&dir);
            result
        }

        #[test]
        fn parses_multi_address_abstract_runtime_and_rejects_malformed_entries() {
            let addrs = parse_address_list(
                "tcp:host=127.0.0.1,port=1;unix:abstract=/tmp/dbus-abc%201,guid=deadbeef;unix:runtime=yes;unix:path=/run/user/1000/bus%2Fmain",
                Some("/run/user/1000"),
            );
            assert_eq!(
                addrs,
                vec![
                    BusAddress::UnixAbstract(b"/tmp/dbus-abc 1".to_vec()),
                    BusAddress::UnixPath(b"/run/user/1000/bus".to_vec()),
                    BusAddress::UnixPath(b"/run/user/1000/bus/main".to_vec()),
                ]
            );
            // `unix:runtime=yes` without XDG_RUNTIME_DIR is skipped so subsequent fallbacks work.
            assert_eq!(
                parse_address_list("unix:runtime=yes;unix:path=/tmp/fallback", None),
                vec![BusAddress::UnixPath(b"/tmp/fallback".to_vec())]
            );
            // Mutually exclusive keys, duplicate target keys, invalid runtime value, and NUL in path must be rejected.
            assert_eq!(
                parse_address_list(
                    "unix:path=/a,abstract=/b;unix:path=/a,runtime=yes;unix:abstract=/b,runtime=yes;unix:path=/a,path=/b;unix:runtime=no;unix:path=/tmp/bad%00path",
                    Some("/run/user/1000"),
                ),
                Vec::new()
            );
            assert_eq!(unescape_dbus_value("bad%2"), None);
            assert_eq!(unescape_dbus_value("bad%ZZ"), None);
            assert_eq!(
                resolve_session_addresses(Some("unix:runtime=yes"), Some("/run/user/1000")),
                vec![BusAddress::UnixPath(b"/run/user/1000/bus".to_vec())]
            );
            assert_eq!(
                resolve_session_addresses(None, Some("/run/user/1000")),
                vec![BusAddress::UnixPath(b"/run/user/1000/bus".to_vec())]
            );
            assert_eq!(
                resolve_session_addresses(None, Some("/bad\0dir")),
                Vec::new()
            );
            assert_eq!(
                resolve_session_addresses(None, Some("relative/runtime")),
                Vec::new()
            );
            assert_eq!(
                parse_euid_from_proc_status("Name:\tepx\nUid:\t1000\t1001\t1001\t1001\n"),
                Some(1001)
            );
        }

        #[test]
        fn probes_status_notifier_host_over_little_and_big_endian_dbus() {
            assert_eq!(
                run_mock_session_bus(
                    false,
                    false,
                    MockPropReply::VariantBool {
                        sig: Some("v"),
                        pad_byte: 0,
                        raw_bool: 1,
                    },
                    true,
                ),
                Some(true)
            );
            assert_eq!(
                run_mock_session_bus(
                    true,
                    true,
                    MockPropReply::VariantBool {
                        sig: Some("v"),
                        pad_byte: 0,
                        raw_bool: 0,
                    },
                    true,
                ),
                Some(false)
            );
            // Malformed boolean value (2) must fail closed as None.
            assert_eq!(
                run_mock_session_bus(
                    false,
                    false,
                    MockPropReply::VariantBool {
                        sig: Some("v"),
                        pad_byte: 0,
                        raw_bool: 2,
                    },
                    false,
                ),
                None
            );
            // Non-zero variant alignment padding byte must fail closed as None.
            assert_eq!(
                run_mock_session_bus(
                    false,
                    false,
                    MockPropReply::VariantBool {
                        sig: Some("v"),
                        pad_byte: 1,
                        raw_bool: 1,
                    },
                    false,
                ),
                None
            );
            // Missing or non-"v" FIELD_SIGNATURE must fail closed as None.
            assert_eq!(
                run_mock_session_bus(
                    false,
                    false,
                    MockPropReply::VariantBool {
                        sig: None,
                        pad_byte: 0,
                        raw_bool: 1,
                    },
                    false,
                ),
                None
            );
            assert_eq!(
                run_mock_session_bus(
                    false,
                    false,
                    MockPropReply::VariantBool {
                        sig: Some("b"),
                        pad_byte: 0,
                        raw_bool: 1,
                    },
                    false,
                ),
                None
            );
            // Duplicate FIELD_SIGNATURE must fail closed as None.
            assert_eq!(
                run_mock_session_bus(false, false, MockPropReply::DuplicateSignature, false),
                None
            );
            // D-Bus ERROR reply (e.g. ServiceUnknown) must fail closed as None.
            assert_eq!(
                run_mock_session_bus(false, false, MockPropReply::Error, false),
                None
            );
            // Unexpected EOF must fail closed as None.
            assert_eq!(
                run_mock_session_bus(false, false, MockPropReply::Eof, false),
                None
            );
        }
    }
}
