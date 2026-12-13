//! The Responses WebSocket over a Remote Link in epx-child (design T4 3.2-3.3; what the gate-opening change
//! still owes: devlog/_plan/261113_link_websocket_gate_opening).
//!
//! Codex's upgrade on /v1/responses is tried only when epx-child's release gate is open and the Home
//! advertised the feature on the last answer applied for the current link; otherwise today's 426 stays,
//! byte for byte, with no network I/O (relay.rs decides that before calling here). A tried upgrade:
//! no Origin; a valid Codex handshake; the caps (8 open or setting up, 4 setting up) and a 32 MiB
//! reservation from 256 MiB; one relay-auth preflight and the upgrade on one connection, inside one
//! 8 s deadline, proceeding only on that answer's own verified "on"; a complete 101 on that connection.
//! Every failure is today's 426. epx-child has no tunnel supervisor, so there is no 503 of its own.
//!
//! After the upgrade each socket has two threads: the worker reads Codex and writes Codex's messages to
//! the Home; one spawned thread reads the Home and writes its messages to Codex. Every frame write is one
//! operation under that socket's write lock with an absolute deadline (data 600 s, control 30 s) that a
//! single reaper thread enforces by shutting both sockets down; the per-call write timeout is 300 s of no
//! progress. One idempotent terminal transition closes both legs with a 5 s bound. A stop aborts setups,
//! closes every socket with 1001 (best effort) and shuts everything down within 5 s.

use std::collections::HashMap;
use std::io::{BufReader, Cursor, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use epx_crypto_lite::base64::encode_standard;

use crate::http_wire::{HttpRequestHead, read_response_head};
use crate::link_ws_frame::{
    FrameEvent, FrameReader, Role, close_payload, control_frame, frame_header_bytes,
    is_wire_close_code, mask_in_place,
};
use crate::platform::fill_random_bytes;
use crate::relay::{
    CancelSlot, DeadlineStream, RelayCredentials, RequestLimits, open_link_ws_upstream,
    token_request_head, write_all_before,
};
use crate::relay_auth::LINK_RELAY_SESSION_HEADER;
use crate::routes::RelayAuthKind;

const KIB: usize = 1024;
const MIB: usize = 1024 * KIB;

/// Every cap, budget and timeout, in one place (the TypeScript Child's link-websocket-limits.ts).
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub setup: Duration,
    pub open_sockets: usize,
    pub setting_up: usize,
    pub socket_reservation: usize,
    pub memory_budget: usize,
    pub home_message: usize,
    pub local_message: usize,
    pub max_fragments: usize,
    pub close_bound: Duration,
    pub stall: Duration,
    pub data_operation: Duration,
    pub control_operation: Duration,
}

pub const LIMITS: Limits = Limits {
    setup: Duration::from_secs(8),
    open_sockets: 8,
    setting_up: 4,
    socket_reservation: 32 * MIB,
    memory_budget: 256 * MIB,
    home_message: 4 * MIB + 64 * KIB,
    local_message: 8 * MIB,
    max_fragments: 4_096,
    close_bound: Duration::from_secs(5),
    stall: Duration::from_secs(300),
    data_operation: Duration::from_secs(600),
    control_operation: Duration::from_secs(30),
};

const SPAWNED_STACK: usize = 256 * KIB;
/// A stop gives each socket's close at most this long: `stop_owned_daemon` (detach, restart, sync) waits 3 s
/// for the port to close, so the link WebSocket's share of a stop must leave room for the rest of it.
const STOP_CLOSE_BOUND: Duration = Duration::from_secs(1);
const MAX_MESSAGE_HEADER: &str = "x-codex-websocket-max-message-bytes";
use crate::link_ws_handshake::header_values;
#[cfg(test)]
use crate::link_ws_handshake::sha1;
pub use crate::link_ws_handshake::{
    codex_handshake_key, forward_upgrade_headers, valid_home_upgrade, websocket_accept,
    write_upgrade_required,
};

struct Registry {
    stopping: bool,
    open: usize,
    setting_up: usize,
    reserved: usize,
    next_id: u64,
    sockets: HashMap<u64, Arc<SocketShared>>,
    setups: HashMap<u64, Arc<CancelSlot>>,
}

fn registry() -> &'static (Mutex<Registry>, Condvar) {
    static REGISTRY: OnceLock<(Mutex<Registry>, Condvar)> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        (
            Mutex::new(Registry {
                stopping: false,
                open: 0,
                setting_up: 0,
                reserved: 0,
                next_id: 0,
                sockets: HashMap::new(),
                setups: HashMap::new(),
            }),
            Condvar::new(),
        )
    })
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A setup slot: released on drop unless it became an open socket's lease.
struct SetupSlot {
    id: u64,
    reservation: usize,
    converted: bool,
}

impl Drop for SetupSlot {
    fn drop(&mut self) {
        if self.converted {
            return;
        }
        let (m, cv) = registry();
        let mut r = lock(m);
        r.setting_up -= 1;
        r.reserved -= self.reservation;
        r.setups.remove(&self.id);
        cv.notify_all();
    }
}

/// An open socket's slot and reservation: released when the last owner of its shared part drops it.
struct Lease {
    id: u64,
    reservation: usize,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let (m, cv) = registry();
        let mut r = lock(m);
        r.open -= 1;
        r.reserved -= self.reservation;
        r.sockets.remove(&self.id);
        cv.notify_all();
    }
}

fn admit(l: &Limits) -> Option<(SetupSlot, Arc<CancelSlot>)> {
    let (m, _) = registry();
    let mut r = lock(m);
    if r.stopping || r.open + r.setting_up >= l.open_sockets || r.setting_up >= l.setting_up {
        return None;
    }
    if r.reserved + l.socket_reservation > l.memory_budget {
        return None;
    }
    r.setting_up += 1;
    r.reserved += l.socket_reservation;
    r.next_id += 1;
    let id = r.next_id;
    let cancel = Arc::new(CancelSlot::default());
    r.setups.insert(id, Arc::clone(&cancel));
    Some((
        SetupSlot {
            id,
            reservation: l.socket_reservation,
            converted: false,
        },
        cancel,
    ))
}

struct Reaper {
    inner: Mutex<ReaperInner>,
    cv: Condvar,
}

struct ReaperInner {
    entries: Vec<(u64, Instant, Arc<SocketShared>)>,
    next: u64,
    exit: bool,
    started: bool,
}

static REAPER: OnceLock<Reaper> = OnceLock::new();
static REAPER_THREAD: Mutex<Option<thread::JoinHandle<()>>> = Mutex::new(None);

fn reaper() -> &'static Reaper {
    REAPER.get_or_init(|| Reaper {
        inner: Mutex::new(ReaperInner {
            entries: Vec::new(),
            next: 0,
            exit: false,
            started: false,
        }),
        cv: Condvar::new(),
    })
}

/// Start the reaper thread if it is not running; false when it cannot be created.
fn ensure_reaper() -> bool {
    let r = reaper();
    let mut inner = lock(&r.inner);
    if inner.started {
        return true;
    }
    inner.exit = false;
    let spawned = thread::Builder::new()
        .name("epx-link-ws-reaper".into())
        .stack_size(SPAWNED_STACK)
        .spawn(reaper_loop);
    match spawned {
        Ok(handle) => {
            inner.started = true;
            *lock(&REAPER_THREAD) = Some(handle);
            true
        }
        Err(_) => false,
    }
}

fn reaper_loop() {
    let r = reaper();
    loop {
        let expired: Vec<Arc<SocketShared>> = {
            let mut inner = lock(&r.inner);
            loop {
                if inner.exit {
                    return;
                }
                let now = Instant::now();
                if inner.entries.iter().any(|(_, at, _)| *at <= now) {
                    break;
                }
                match inner.entries.iter().map(|(_, at, _)| *at).min() {
                    Some(next) => {
                        let (g, _) =
                            r.cv.wait_timeout(inner, next - now)
                                .unwrap_or_else(|e| e.into_inner());
                        inner = g;
                    }
                    None => inner = r.cv.wait(inner).unwrap_or_else(|e| e.into_inner()),
                }
            }
            let now = Instant::now();
            let mut fired = Vec::new();
            inner.entries.retain(|(_, at, s)| {
                if *at <= now {
                    fired.push(Arc::clone(s));
                    false
                } else {
                    true
                }
            });
            fired
        };
        // Outside the list lock: shut down, never taking a write lock.
        for shared in expired {
            shared.cut();
        }
    }
}

fn register_deadline(at: Instant, shared: &Arc<SocketShared>) -> u64 {
    let r = reaper();
    let mut inner = lock(&r.inner);
    inner.next += 1;
    let token = inner.next;
    inner.entries.push((token, at, Arc::clone(shared)));
    r.cv.notify_all();
    token
}

fn clear_deadline(token: u64) {
    let r = reaper();
    let mut inner = lock(&r.inner);
    inner.entries.retain(|(t, _, _)| *t != token);
    r.cv.notify_all();
}

/// Fire every remaining entry at once (serve shutdown).
fn reaper_drain() {
    let r = reaper();
    let fired: Vec<Arc<SocketShared>> = {
        let mut inner = lock(&r.inner);
        let all = inner.entries.drain(..).map(|(_, _, s)| s).collect();
        r.cv.notify_all();
        all
    };
    for shared in fired {
        shared.cut();
    }
}

fn reaper_exit_and_join() {
    {
        let r = reaper();
        let mut inner = lock(&r.inner);
        inner.exit = true;
        inner.started = false;
        r.cv.notify_all();
    }
    if let Some(handle) = lock(&REAPER_THREAD).take() {
        let _ = handle.join();
    }
}

// ---------------------------------------------------------------------------------------------
// One open socket.

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Lifecycle {
    Registered,
    Started,
    Aborted,
}

struct SockState {
    lifecycle: Lifecycle,
    terminal_started: bool,
    close_io: usize,
    cleanup_done: bool,
    close_token: Option<u64>,
    spawned_done: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Leg {
    Codex,
    Home,
}

/// What the terminal transition writes to one leg.
#[derive(Clone, Debug)]
enum CloseAction {
    /// A close frame with this code (and reason).
    Frame(u16, String),
    /// A close frame without a status code.
    Empty,
    /// No close frame: the connection ends at once.
    Cut,
    /// Nothing at all: the leg is not a WebSocket yet (before the local 101), its owner answers it.
    Leave,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Data,
    Control,
    Close,
}

pub(crate) struct SocketShared {
    codex: TcpStream,
    home: TcpStream,
    closing: AtomicBool,
    codex_cut: AtomicBool,
    home_cut: AtomicBool,
    /// Set under Codex's write lock once the local 101 is written: no frame reaches Codex before it.
    upgraded: AtomicBool,
    codex_write: Mutex<()>,
    home_write: Mutex<()>,
    state: Mutex<SockState>,
    cv: Condvar,
    limits: Limits,
    _lease: Lease,
}

impl SocketShared {
    /// Shut both connections down (the reaper's action); ends every blocked read or write.
    fn cut(&self) {
        self.closing.store(true, Ordering::SeqCst);
        self.codex_cut.store(true, Ordering::SeqCst);
        self.home_cut.store(true, Ordering::SeqCst);
        let _ = self.codex.shutdown(Shutdown::Both);
        let _ = self.home.shutdown(Shutdown::Both);
    }
}

fn random_mask() -> [u8; 4] {
    let mut m = [0u8; 4];
    if fill_random_bytes(&mut m).is_err() {
        // A mask only has to be unpredictable to intermediaries; fall back to the clock.
        let n = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.subsec_nanos())
            ^ 0x9e37_79b9;
        m = n.to_le_bytes();
    }
    m
}

#[cfg(windows)]
const IO_POLL_INTERVAL: Duration = Duration::from_millis(25);
#[cfg(windows)]
const WRITE_CHUNK: usize = 64 * KIB;

#[cfg(windows)]
#[repr(C)]
struct WsaPollFd {
    fd: std::os::windows::io::RawSocket,
    events: i16,
    revents: i16,
}

#[cfg(windows)]
#[link(name = "ws2_32")]
unsafe extern "system" {
    fn WSAPoll(fdarray: *mut WsaPollFd, fds: u32, timeout: i32) -> i32;
}

#[cfg(windows)]
fn wait_socket_ready(stream: &TcpStream, write: bool, timeout: Duration) -> std::io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    const POLLRDNORM: i16 = 0x0100;
    const POLLWRNORM: i16 = 0x0010;
    let mut pfd = WsaPollFd {
        fd: stream.as_raw_socket(),
        events: if write { POLLWRNORM } else { POLLRDNORM },
        revents: 0,
    };
    let ms = timeout.as_millis().clamp(1, i32::MAX as u128) as i32;
    // SAFETY: `pfd` is a valid single-element WSAPOLLFD for a live `TcpStream`.
    let rc = unsafe { WSAPoll(&mut pfd, 1, ms) };
    if rc < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn write_leg_all(
    shared: &Arc<SocketShared>,
    leg: Leg,
    bytes: &[u8],
    deadline: Instant,
) -> std::io::Result<()> {
    let mut stream = match leg {
        Leg::Codex => &shared.codex,
        Leg::Home => &shared.home,
    };
    #[cfg(not(windows))]
    {
        let _ = deadline;
        stream.write_all(bytes)
    }
    #[cfg(windows)]
    {
        let leg_cut = match leg {
            Leg::Codex => &shared.codex_cut,
            Leg::Home => &shared.home_cut,
        };
        let stall = shared.limits.stall;
        let mut rest = bytes;
        let mut last_progress = Instant::now();
        while !rest.is_empty() {
            if leg_cut.load(Ordering::SeqCst) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "link websocket cut",
                ));
            }
            let chunk = &rest[..rest.len().min(WRITE_CHUNK)];
            match stream.write(chunk) {
                Ok(0) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::WriteZero,
                        "link websocket write zero",
                    ));
                }
                Ok(n) => {
                    rest = &rest[n..];
                    last_progress = Instant::now();
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if leg_cut.load(Ordering::SeqCst) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::BrokenPipe,
                            "link websocket cut",
                        ));
                    }
                    let now = Instant::now();
                    let stop_at = deadline.min(last_progress + stall);
                    if now >= stop_at {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "link websocket write timed out",
                        ));
                    }
                    wait_socket_ready(stream, true, (stop_at - now).min(IO_POLL_INTERVAL))?;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

fn read_leg<R: Read>(
    shared: &Arc<SocketShared>,
    from: Leg,
    source: &mut R,
    buf: &mut [u8],
) -> std::io::Result<usize> {
    #[cfg(not(windows))]
    {
        let _ = (shared, from);
        source.read(buf)
    }
    #[cfg(windows)]
    {
        let (stream, leg_cut) = match from {
            Leg::Codex => (&shared.codex, &shared.codex_cut),
            Leg::Home => (&shared.home, &shared.home_cut),
        };
        loop {
            if leg_cut.load(Ordering::SeqCst) {
                return Ok(0);
            }
            match source.read(buf) {
                Ok(n) => return Ok(n),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if leg_cut.load(Ordering::SeqCst) {
                        return Ok(0);
                    }
                    wait_socket_ready(stream, false, IO_POLL_INTERVAL)?;
                }
                Err(e) => return Err(e),
            }
        }
    }
}

/// One bounded frame write: the deadline is registered before the lock.
fn write_frame(
    shared: &Arc<SocketShared>,
    leg: Leg,
    opcode: u8,
    mut payload: Vec<u8>,
    kind: Kind,
) -> std::io::Result<()> {
    let bound = if kind == Kind::Data {
        shared.limits.data_operation
    } else {
        shared.limits.control_operation
    };
    let deadline = Instant::now() + bound;
    let token = register_deadline(deadline, shared);
    let result = (|| {
        let (lock_m, mut stream) = match leg {
            Leg::Codex => (&shared.codex_write, &shared.codex),
            Leg::Home => (&shared.home_write, &shared.home),
        };
        let _guard = lock(lock_m);
        if leg == Leg::Codex && !shared.upgraded.load(Ordering::SeqCst) {
            // Before the local 101 Codex's connection is still HTTP; its owner answers it.
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "link websocket not upgraded",
            ));
        }
        if shared.closing.load(Ordering::SeqCst) && kind != Kind::Close {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "link websocket closing",
            ));
        }
        // Tests: the writer holds the lock and is past every early exit; its write starts now.
        #[cfg(test)]
        if kind == Kind::Data {
            tests::data_locked();
        }
        let mask = if leg == Leg::Home {
            Some(random_mask())
        } else {
            None
        };
        if opcode >= 8 {
            write_leg_all(
                shared,
                leg,
                &control_frame(opcode, &payload, mask),
                deadline,
            )?;
        } else {
            let header = frame_header_bytes(opcode, payload.len(), mask);
            write_leg_all(shared, leg, &header, deadline)?;
            if let Some(m) = mask {
                mask_in_place(&mut payload, m);
            }
            write_leg_all(shared, leg, &payload, deadline)?;
        }
        stream.flush()
    })();
    clear_deadline(token);
    result
}

fn close_bytes(action: &CloseAction) -> Option<Vec<u8>> {
    match action {
        CloseAction::Frame(code, reason) => Some(close_payload(Some(*code), reason)),
        CloseAction::Empty => Some(Vec::new()),
        CloseAction::Cut | CloseAction::Leave => None,
    }
}

/// The local 101: written under Codex's write lock inside a control
/// operation deadline, so a close frame can only follow it. Ok(false) when closing began first (a stop
/// between registration and the 101): nothing is written and the caller answers today's 426.
fn write_101(shared: &Arc<SocketShared>, reply: &[u8], fail: bool) -> std::io::Result<bool> {
    let deadline = Instant::now() + shared.limits.control_operation;
    let token = register_deadline(deadline, shared);
    let result = (|| {
        let _guard = lock(&shared.codex_write);
        if shared.closing.load(Ordering::SeqCst) {
            return Ok(false);
        }
        if fail {
            return Err(std::io::Error::other("101 write refused by test"));
        }
        let mut stream = &shared.codex;
        write_leg_all(shared, Leg::Codex, reply, deadline)?;
        stream.flush()?;
        shared.upgraded.store(true, Ordering::SeqCst);
        Ok(true)
    })();
    clear_deadline(token);
    result
}

/// The terminal transition. Idempotent; only the first caller writes close frames, and it claims its close
/// I/O and registers the close deadline in the same state-lock section that starts the transition.
fn terminate(shared: &Arc<SocketShared>, codex: CloseAction, home: CloseAction) {
    let claimed = {
        let mut st = lock(&shared.state);
        if st.lifecycle == Lifecycle::Registered {
            st.lifecycle = Lifecycle::Aborted;
            shared.cv.notify_all();
        }
        if st.terminal_started {
            false
        } else {
            st.terminal_started = true;
            shared.closing.store(true, Ordering::SeqCst);
            st.close_token = Some(register_deadline(
                Instant::now() + shared.limits.close_bound,
                shared,
            ));
            st.close_io += 1;
            true
        }
    };
    if !claimed {
        return;
    }
    #[cfg(test)]
    tests::after_claim();
    for (leg, action) in [(Leg::Codex, &codex), (Leg::Home, &home)] {
        match close_bytes(action) {
            Some(payload) => {
                let _ = write_frame(shared, leg, 8, payload, Kind::Close);
            }
            None if matches!(action, CloseAction::Leave) => {}
            None => {
                let (stream, leg_cut) = if leg == Leg::Codex {
                    (&shared.codex, &shared.codex_cut)
                } else {
                    (&shared.home, &shared.home_cut)
                };
                leg_cut.store(true, Ordering::SeqCst);
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }
    let mut st = lock(&shared.state);
    st.close_io -= 1;
    retire_if_done(&mut st);
}

fn retire_if_done(st: &mut SockState) {
    if st.cleanup_done
        && st.close_io == 0
        && let Some(token) = st.close_token.take()
    {
        clear_deadline(token);
    }
}

/// A close code relayed to the other leg: absent, 1005, 1006, 1015 and anything that may not appear on
/// the wire become 1011.
fn relay_code(code: Option<u16>) -> u16 {
    code.filter(|c| is_wire_close_code(*c)).unwrap_or(1011)
}

/// Reads one leg and writes its messages to the other leg until either ends.
fn pump<R: Read>(shared: &Arc<SocketShared>, from: Leg, mut source: R) {
    let (role, limit, to) = match from {
        Leg::Codex => (Role::FromClient, shared.limits.local_message, Leg::Home),
        Leg::Home => (Role::FromServer, shared.limits.home_message, Leg::Codex),
    };
    let mut reader = FrameReader::new(role, limit, shared.limits.max_fragments);
    let mut buf = vec![0u8; 8 * KIB];
    loop {
        let n = match read_leg(shared, from, &mut source, &mut buf) {
            Ok(0) | Err(_) => {
                // The leg ended without a close frame.
                match from {
                    // Codex dropped: the Home connection ends without a close frame (the Home's 1006).
                    Leg::Codex => terminate(shared, CloseAction::Cut, CloseAction::Cut),
                    // The Home dropped (a tunnel drop, a killed Home): 1011 to Codex.
                    Leg::Home => terminate(
                        shared,
                        CloseAction::Frame(1011, "home connection ended".into()),
                        CloseAction::Cut,
                    ),
                }
                return;
            }
            Ok(n) => n,
        };
        let mut remaining = &buf[..n];
        loop {
            // Finish each event's write and release its allocation before parsing the next one.
            // Fragmented text retains the reassembly capacity even when its payload is empty.
            let event = match reader.next_event(&mut remaining) {
                Ok(Some(event)) => event,
                Ok(None) => break,
                Err(fault) => {
                    let code = fault.close_code();
                    match from {
                        Leg::Codex => terminate(
                            shared,
                            CloseAction::Frame(code, String::new()),
                            CloseAction::Frame(1011, String::new()),
                        ),
                        Leg::Home => terminate(
                            shared,
                            CloseAction::Frame(1011, "home message refused".into()),
                            CloseAction::Frame(code, String::new()),
                        ),
                    }
                    return;
                }
            };
            match event {
                FrameEvent::Text(text) => {
                    #[cfg(test)]
                    tests::maybe_panic(from);
                    if write_frame(shared, to, 1, text.into_bytes(), Kind::Data).is_err() {
                        terminate(
                            shared,
                            CloseAction::Frame(1011, String::new()),
                            CloseAction::Frame(1001, String::new()),
                        );
                        return;
                    }
                }
                FrameEvent::Binary(_) => {
                    let reason = "binary messages are not relayed".to_owned();
                    terminate(
                        shared,
                        CloseAction::Frame(1003, reason),
                        CloseAction::Frame(1003, String::new()),
                    );
                    return;
                }
                FrameEvent::Ping(payload) => {
                    if write_frame(shared, from, 10, payload, Kind::Control).is_err() {
                        terminate(shared, CloseAction::Cut, CloseAction::Cut);
                        return;
                    }
                }
                FrameEvent::Pong(_) => {}
                FrameEvent::Close(code, reason) => {
                    match from {
                        // Codex closed: echo it to Codex and relay it to the Home (no status: an empty close).
                        Leg::Codex => {
                            let echo = match code {
                                Some(c) => CloseAction::Frame(c, String::new()),
                                None => CloseAction::Empty,
                            };
                            let to_home = match code {
                                Some(c) => CloseAction::Frame(relay_code(Some(c)), reason),
                                None => CloseAction::Empty,
                            };
                            terminate(shared, echo, to_home);
                        }
                        // The Home closed: echo it to the Home and relay it to Codex.
                        Leg::Home => {
                            let echo = match code {
                                Some(c) => CloseAction::Frame(c, String::new()),
                                None => CloseAction::Empty,
                            };
                            terminate(shared, CloseAction::Frame(relay_code(code), reason), echo);
                        }
                    }
                    return;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The upgrade.

/// Why an attempt fell back; kept for tests, never logged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fallback {
    Origin,
    Handshake,
    Cap,
    Unavailable,
    Preflight,
    NotAdvertised,
    HomeRefused,
    Stopping,
}

/// Serve one upgrade relay.rs decided to try. `codex_reader` is the worker's reader: bytes it already
/// buffered after Codex's head are read before anything else.
pub(crate) fn serve(
    codex_reader: &mut BufReader<DeadlineStream>,
    codex_writer: &mut TcpStream,
    req: &HttpRequestHead,
    tunnel_port: u16,
    creds: RelayCredentials,
) -> std::io::Result<()> {
    match open(codex_reader, codex_writer, req, tunnel_port, creds, LIMITS) {
        Ok(()) => Ok(()),
        Err(_) => write_upgrade_required(codex_writer),
    }
}

fn open(
    codex_reader: &mut BufReader<DeadlineStream>,
    codex_writer: &mut TcpStream,
    req: &HttpRequestHead,
    tunnel_port: u16,
    creds: RelayCredentials,
    l: Limits,
) -> Result<(), Fallback> {
    if !header_values(&req.headers, "origin").is_empty() {
        return Err(Fallback::Origin);
    }
    let codex_key = codex_handshake_key(req).ok_or(Fallback::Handshake)?;
    let forwarded = forward_upgrade_headers(&req.headers).ok_or(Fallback::Handshake)?;
    let token_ok = std::str::from_utf8(creds.raw_token.as_slice()).is_ok();
    if !token_ok {
        return Err(Fallback::Unavailable);
    }
    let (mut slot, cancel) = admit(&l).ok_or(Fallback::Cap)?;
    if !ensure_reaper() {
        return Err(Fallback::Unavailable);
    }
    let deadline = Instant::now() + l.setup;
    let limits_for_setup = RequestLimits {
        deadline: Some(deadline),
        cancel: Some(&cancel),
    };
    let mut upstream = open_link_ws_upstream(tunnel_port, &creds, limits_for_setup)
        .map_err(|_| Fallback::Preflight)?;
    if !upstream.link_ws_on {
        return Err(Fallback::NotAdvertised);
    }
    let mut key_bytes = [0u8; 16];
    fill_random_bytes(&mut key_bytes).map_err(|_| Fallback::Unavailable)?;
    let home_key = encode_standard(&key_bytes);
    let before = format!(
        "GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{tunnel_port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {home_key}\r\n{LINK_RELAY_SESSION_HEADER}: {}\r\n",
        upstream.nonce
    );
    let mut after = String::new();
    for (k, v) in &forwarded {
        after.push_str(&format!("{k}: {v}\r\n"));
    }
    after.push_str("\r\n");
    let head = token_request_head(
        &before,
        RelayAuthKind::Bearer,
        creds.raw_token.as_slice(),
        &after,
    );
    // Each write call gets only the time left before the setup deadline.
    write_all_before(
        &mut upstream.writer,
        head.as_slice(),
        deadline,
        l.setup,
        &Instant::now,
    )
    .map_err(|_| Fallback::Preflight)?;
    drop(head);
    let resp = read_response_head(&mut upstream.reader).map_err(|_| Fallback::HomeRefused)?;
    if !valid_home_upgrade(&resp, &home_key) {
        return Err(Fallback::HomeRefused);
    }
    let home_buffered = upstream.reader.buffer().to_vec();
    let home = upstream.writer;
    // Registration: refused once a stop began; the setup slot becomes this socket's lease.
    let (codex_clone, home_clone) = match (codex_writer.try_clone(), home.try_clone()) {
        (Ok(a), Ok(b)) => (a, b),
        _ => return Err(Fallback::Unavailable),
    };
    let shared = {
        let (m, _) = registry();
        let mut r = lock(m);
        if r.stopping {
            let _ = home.shutdown(Shutdown::Both);
            return Err(Fallback::Stopping);
        }
        r.setting_up -= 1;
        r.open += 1;
        r.setups.remove(&slot.id);
        slot.converted = true;
        let shared = Arc::new(SocketShared {
            codex: codex_clone,
            home: home_clone,
            closing: AtomicBool::new(false),
            codex_cut: AtomicBool::new(false),
            home_cut: AtomicBool::new(false),
            upgraded: AtomicBool::new(false),
            codex_write: Mutex::new(()),
            home_write: Mutex::new(()),
            state: Mutex::new(SockState {
                lifecycle: Lifecycle::Registered,
                terminal_started: false,
                close_io: 0,
                cleanup_done: false,
                close_token: None,
                spawned_done: false,
            }),
            cv: Condvar::new(),
            limits: l,
            _lease: Lease {
                id: slot.id,
                reservation: slot.reservation,
            },
        });
        r.sockets.insert(slot.id, Arc::clone(&shared));
        shared
    };
    // A panic from here on still unregisters the socket and frees its slot (every normal return calls finish).
    let _unwind = UnwindCleanup(Arc::clone(&shared));
    #[cfg(all(test, windows))]
    {
        tests::cap_loopback_buffers(&shared.codex);
        tests::cap_loopback_buffers(&shared.home);
    }
    #[cfg(not(windows))]
    // Open-socket timeouts: no read timeout, 300 s of no write progress.
    for s in [&shared.codex, &shared.home] {
        let _ = s.set_read_timeout(None);
        let _ = s.set_write_timeout(Some(l.stall));
    }
    // The Home reader thread, created before the local 101; it waits for the start step.
    let home_reader = match home.try_clone() {
        Ok(h) => h,
        Err(_) => {
            terminate(&shared, CloseAction::Leave, CloseAction::Cut);
            finish(&shared, None);
            return Err(Fallback::Unavailable);
        }
    };
    let spawned_shared = Arc::clone(&shared);
    #[cfg(test)]
    let fail_spawn = tests::FAIL_SPAWN.swap(false, Ordering::SeqCst);
    #[cfg(not(test))]
    let fail_spawn = false;
    let spawned = if fail_spawn {
        Err(std::io::Error::other("spawn refused by test"))
    } else {
        thread::Builder::new()
            .name("epx-link-ws-home".into())
            .stack_size(SPAWNED_STACK)
            .spawn(move || {
                let shared = spawned_shared;
                // Sets spawned_done however this thread ends, so the worker's finish never waits forever.
                let _done = SpawnedDone(Arc::clone(&shared));
                let started = {
                    let mut st = lock(&shared.state);
                    while st.lifecycle == Lifecycle::Registered {
                        st = shared.cv.wait(st).unwrap_or_else(|e| e.into_inner());
                    }
                    st.lifecycle == Lifecycle::Started
                };
                if started {
                    pump(
                        &shared,
                        Leg::Home,
                        Cursor::new(home_buffered).chain(home_reader),
                    );
                }
            })
    };
    let handle = match spawned {
        Ok(h) => h,
        Err(_) => {
            terminate(&shared, CloseAction::Leave, CloseAction::Cut);
            finish(&shared, None);
            return Err(Fallback::Unavailable);
        }
    };
    #[cfg(windows)]
    {
        for s in [
            &shared.codex,
            &shared.home,
            codex_reader.get_ref().get_ref(),
        ] {
            let _ = s.set_read_timeout(None);
            let _ = s.set_write_timeout(None);
        }
        let _ = shared.codex.set_nonblocking(true);
        let _ = shared.home.set_nonblocking(true);
    }
    // The local 101, with the message limit Codex reads (x-codex-websocket-max-message-bytes).
    let accept = websocket_accept(&codex_key);
    let reply = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n{MAX_MESSAGE_HEADER}: {}\r\n\r\n",
        l.local_message
    );
    #[cfg(test)]
    let fail_101 = tests::FAIL_101.swap(false, Ordering::SeqCst);
    #[cfg(not(test))]
    let fail_101 = false;
    #[cfg(test)]
    tests::before_101();
    match write_101(&shared, reply.as_bytes(), fail_101) {
        Ok(true) => {}
        Ok(false) => {
            // A stop claimed this socket first: no 101, today's 426 from the caller.
            #[cfg(windows)]
            let _ = shared.codex.set_nonblocking(false);
            finish(&shared, Some(handle));
            return Err(Fallback::Stopping);
        }
        Err(_) => {
            terminate(&shared, CloseAction::Cut, CloseAction::Cut);
            finish(&shared, Some(handle));
            return Ok(());
        }
    }
    test_barrier("link-ws-before-start");
    #[cfg(test)]
    tests::before_start();
    // The start step: registry lock, then the socket's state lock.
    let started = {
        let (m, _) = registry();
        let r = lock(m);
        let mut st = lock(&shared.state);
        if !r.stopping && st.lifecycle == Lifecycle::Registered {
            st.lifecycle = Lifecycle::Started;
            shared.cv.notify_all();
            true
        } else {
            false
        }
    };
    if !started {
        terminate(
            &shared,
            CloseAction::Frame(1001, "link websocket stopping".into()),
            CloseAction::Frame(1001, String::new()),
        );
        finish(&shared, Some(handle));
        return Ok(());
    }
    // The worker reads Codex; the bytes its reader already buffered come first.
    #[cfg(not(windows))]
    let _ = codex_reader.get_ref().get_ref().set_read_timeout(None);
    pump(&shared, Leg::Codex, &mut *codex_reader);
    finish(&shared, Some(handle));
    Ok(())
}

/// Runs the worker's cleanup if the worker unwinds after registration (a panic): both connections end, the
/// socket is unregistered, and its slot is freed once the spawned thread, which then reads EOF, has ended.
struct UnwindCleanup(Arc<SocketShared>);

impl Drop for UnwindCleanup {
    fn drop(&mut self) {
        if thread::panicking() {
            finish(&self.0, None);
        }
    }
}

/// The spawned Home reader's exit: on a panic both connections end first; spawned_done is always set.
struct SpawnedDone(Arc<SocketShared>);

impl Drop for SpawnedDone {
    fn drop(&mut self) {
        if thread::panicking() {
            terminate(&self.0, CloseAction::Cut, CloseAction::Cut);
        }
        let mut st = lock(&self.0.state);
        st.spawned_done = true;
        self.0.cv.notify_all();
    }
}

/// The worker's cleanup: the terminal transition (idempotent), wait for the spawned thread (the reaper's
/// close deadline guarantees it ends), join it, then mark cleanup done so the close entry can retire.
fn finish(shared: &Arc<SocketShared>, handle: Option<thread::JoinHandle<()>>) {
    terminate(shared, CloseAction::Cut, CloseAction::Cut);
    if handle.is_some() {
        let mut st = lock(&shared.state);
        while !st.spawned_done {
            st = shared.cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }
    if let Some(h) = handle {
        let _ = h.join();
    }
    {
        let mut st = lock(&shared.state);
        st.cleanup_done = true;
        retire_if_done(&mut st);
    }
    // Unregister: the registry's reference goes, so the lease drops with the last owner (a reaper close
    // entry still running keeps it until it fires).
    let (m, _) = registry();
    lock(m).sockets.remove(&shared._lease.id);
}

#[cfg(feature = "link-ws-test-gate")]
fn test_barrier(name: &str) {
    crate::test_hooks::barrier(name);
}

#[cfg(not(feature = "link-ws-test-gate"))]
fn test_barrier(_name: &str) {}

/// Serve shutdown: abort setups, close every socket (1001, best effort), wait until every slot is free,
/// then stop the reaper. Bounded by the close deadline: the reaper shuts down whatever is still open.
pub fn stop_all() {
    let (sockets, setups) = {
        let (m, _) = registry();
        let mut r = lock(m);
        r.stopping = true;
        (
            r.sockets.values().cloned().collect::<Vec<_>>(),
            r.setups.values().cloned().collect::<Vec<_>>(),
        )
    };
    for setup in &setups {
        setup.cancel();
    }
    // Every close deadline starts before any close frame is attempted, and is at most STOP_CLOSE_BOUND: a
    // peer that does not read cannot hold the stop past detach's wait.
    let mut claimed = Vec::new();
    for shared in &sockets {
        let mut st = lock(&shared.state);
        if st.lifecycle == Lifecycle::Registered {
            st.lifecycle = Lifecycle::Aborted;
            shared.cv.notify_all();
        }
        if !st.terminal_started {
            st.terminal_started = true;
            shared.closing.store(true, Ordering::SeqCst);
            st.close_token = Some(register_deadline(
                Instant::now() + shared.limits.close_bound.min(STOP_CLOSE_BOUND),
                shared,
            ));
            st.close_io += 1;
            claimed.push(Arc::clone(shared));
        }
    }
    drop(sockets);
    for shared in &claimed {
        let _ = write_frame(
            shared,
            Leg::Codex,
            8,
            close_payload(Some(1001), "link websocket stopping"),
            Kind::Close,
        );
        let _ = write_frame(
            shared,
            Leg::Home,
            8,
            close_payload(Some(1001), ""),
            Kind::Close,
        );
        let mut st = lock(&shared.state);
        st.close_io -= 1;
        retire_if_done(&mut st);
    }
    drop(claimed);
    // Fire whatever is left so no blocked writer outlives the stop, then wait for every slot.
    let started = lock(&reaper().inner).started;
    if started {
        let (m, cv) = registry();
        let mut r = lock(m);
        loop {
            if r.open == 0 && r.setting_up == 0 {
                break;
            }
            drop(r);
            reaper_drain();
            r = lock(m);
            if r.open == 0 && r.setting_up == 0 {
                break;
            }
            let (g, _) = cv
                .wait_timeout(r, Duration::from_millis(50))
                .unwrap_or_else(|e| e.into_inner());
            r = g;
        }
        drop(r);
        reaper_exit_and_join();
    }
}

#[cfg(test)]
#[path = "link_ws_tests.rs"]
mod tests;
