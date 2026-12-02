//! Cleanroom single-instance lock + IPC handoff replacing `tauri-plugin-single-instance`.
//!
//! Unix uses `epx-fs-lock` (`instance.lock`) plus a user-private (`0700` dir / `0600` socket)
//! Unix domain socket verified via peer UID (`getpeereid` on Apple/BSD, `SO_PEERCRED` on Linux).
//! Windows uses a per-user Named Mutex plus a Named Pipe secured by a current-user-SID SDDL DACL.

use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Manager, Wry,
};

const MAX_IPC_PAYLOAD_BYTES: usize = 64 * 1024;
const MAX_IPC_ARGS: usize = 256;

#[derive(Debug, Serialize, Deserialize)]
struct ActivationPayload {
    args: Vec<String>,
    cwd: String,
}

impl ActivationPayload {
    fn from_current_process() -> Self {
        let mut args: Vec<String> = std::env::args().take(MAX_IPC_ARGS).collect();
        let cwd = std::env::current_dir()
            .ok()
            .and_then(|p| p.into_os_string().into_string().ok())
            .unwrap_or_default();
        // Bound payload even if argv has large elements.
        while serde_json::to_vec(&ActivationPayload {
            args: args.clone(),
            cwd: cwd.clone(),
        })
        .is_ok_and(|bytes| bytes.len() > MAX_IPC_PAYLOAD_BYTES)
        {
            if args.len() > 1 {
                args.pop();
            } else {
                args.clear();
                break;
            }
        }
        Self { args, cwd }
    }
}

pub fn init<F>(callback: F) -> TauriPlugin<Wry>
where
    F: Fn(&AppHandle<Wry>, Vec<String>, String) + Send + Sync + 'static,
{
    let callback = Arc::new(callback);
    Builder::new("single-instance")
        .setup(move |app, _api| {
            let cb = Arc::clone(&callback);
            let handle = app.clone();
            match platform::acquire_or_notify(move |args, cwd| {
                cb(&handle, args, cwd);
            }) {
                Ok(Some(guard)) => {
                    app.manage(guard);
                    Ok(())
                }
                Ok(None) => {
                    app.cleanup_before_exit();
                    std::process::exit(0);
                }
                Err(error) => Err(error.into()),
            }
        })
        .build()
}

fn encode_frame(payload: &ActivationPayload) -> Result<Vec<u8>, String> {
    if payload.args.len() > MAX_IPC_ARGS {
        return Err("single-instance argument count exceeds cap".to_owned());
    }
    let body = serde_json::to_vec(payload).map_err(|error| error.to_string())?;
    if body.is_empty() || body.len() > MAX_IPC_PAYLOAD_BYTES {
        return Err("single-instance IPC payload exceeds size cap".to_owned());
    }
    let len = u32::try_from(body.len()).map_err(|_| "payload length overflow".to_owned())?;
    let mut framed = Vec::with_capacity(4 + body.len());
    framed.extend_from_slice(&len.to_le_bytes());
    framed.extend_from_slice(&body);
    Ok(framed)
}

fn decode_payload(bytes: &[u8]) -> Result<ActivationPayload, String> {
    if bytes.is_empty() || bytes.len() > MAX_IPC_PAYLOAD_BYTES {
        return Err("single-instance IPC frame size out of bounds".to_owned());
    }
    let payload: ActivationPayload =
        serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
    if payload.args.len() > MAX_IPC_ARGS {
        return Err("single-instance IPC arg count exceeded cap".to_owned());
    }
    Ok(payload)
}

#[cfg(unix)]
mod platform {
    use super::{decode_payload, encode_frame, ActivationPayload, MAX_IPC_PAYLOAD_BYTES};
    use epx_fs_lock::lock::{open_lock_file, FileLock, LockError, LockMode};
    use std::fs::{self, DirBuilder, Permissions};
    use std::io::{Read, Write};
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    const ACK: u8 = 0x01;
    const IPC_TIMEOUT: Duration = Duration::from_secs(2);
    const MAX_SUN_PATH_BYTES: usize = 96;

    pub struct Guard {
        socket_path: PathBuf,
        stopped: Arc<AtomicBool>,
        listener_thread: Option<std::thread::JoinHandle<()>>,
        _lock: FileLock,
    }

    impl Drop for Guard {
        fn drop(&mut self) {
            self.stopped.store(true, Ordering::Release);
            let _ = UnixStream::connect(&self.socket_path);
            if let Some(handle) = self.listener_thread.take() {
                if std::thread::current().id() != handle.thread().id() {
                    let _ = handle.join();
                }
            }
            let _ = fs::remove_file(&self.socket_path);
        }
    }

    fn current_euid() -> u32 {
        unsafe extern "C" {
            fn geteuid() -> u32;
        }
        // SAFETY: POSIX `geteuid()` takes no pointers and never fails.
        unsafe { geteuid() }
    }

    #[cfg(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    fn peer_uid(stream: &UnixStream) -> Result<u32, String> {
        unsafe extern "C" {
            fn getpeereid(socket: std::os::fd::RawFd, euid: *mut u32, egid: *mut u32) -> i32;
        }
        let mut euid: u32 = u32::MAX;
        let mut egid: u32 = u32::MAX;
        // SAFETY: valid open Unix socket fd and initialized out pointers.
        let rc = unsafe { getpeereid(stream.as_raw_fd(), &mut euid, &mut egid) };
        if rc != 0 {
            return Err(format!(
                "getpeereid failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(euid)
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn peer_uid(stream: &UnixStream) -> Result<u32, String> {
        use std::ffi::c_void;

        #[repr(C)]
        struct Ucred {
            pid: i32,
            uid: u32,
            gid: u32,
        }

        #[cfg(any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "aarch64",
            target_arch = "arm",
            target_arch = "riscv64",
            target_arch = "riscv32",
            target_arch = "loongarch64",
            target_arch = "s390x"
        ))]
        const SOL_SOCKET: i32 = 1;
        #[cfg(any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "aarch64",
            target_arch = "arm",
            target_arch = "riscv64",
            target_arch = "riscv32",
            target_arch = "loongarch64",
            target_arch = "s390x"
        ))]
        const SO_PEERCRED: i32 = 17;

        #[cfg(any(target_arch = "powerpc", target_arch = "powerpc64"))]
        const SOL_SOCKET: i32 = 1;
        #[cfg(any(target_arch = "powerpc", target_arch = "powerpc64"))]
        const SO_PEERCRED: i32 = 21;

        #[cfg(any(target_arch = "mips", target_arch = "mips64"))]
        const SOL_SOCKET: i32 = 0xffff;
        #[cfg(any(target_arch = "mips", target_arch = "mips64"))]
        const SO_PEERCRED: i32 = 18;

        #[cfg(any(target_arch = "sparc", target_arch = "sparc64"))]
        const SOL_SOCKET: i32 = 0xffff;
        #[cfg(any(target_arch = "sparc", target_arch = "sparc64"))]
        const SO_PEERCRED: i32 = 0x0040;
        #[cfg(not(any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "aarch64",
            target_arch = "arm",
            target_arch = "riscv64",
            target_arch = "riscv32",
            target_arch = "loongarch64",
            target_arch = "s390x",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "mips",
            target_arch = "mips64",
            target_arch = "sparc",
            target_arch = "sparc64"
        )))]
        compile_error!("unsupported Linux/Android target_arch for SO_PEERCRED");

        unsafe extern "C" {
            fn getsockopt(
                sockfd: std::os::fd::RawFd,
                level: i32,
                optname: i32,
                optval: *mut c_void,
                optlen: *mut u32,
            ) -> i32;
        }

        let mut cred = Ucred {
            pid: 0,
            uid: u32::MAX,
            gid: u32::MAX,
        };
        let mut len = std::mem::size_of::<Ucred>() as u32;
        // SAFETY: valid open Unix socket fd and properly sized `Ucred` buffer.
        let rc = unsafe {
            getsockopt(
                stream.as_raw_fd(),
                SOL_SOCKET,
                SO_PEERCRED,
                (&mut cred as *mut Ucred).cast::<c_void>(),
                &mut len,
            )
        };
        if rc != 0 || (len as usize) != std::mem::size_of::<Ucred>() {
            return Err(format!(
                "getsockopt(SO_PEERCRED) failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(cred.uid)
    }

    fn verify_peer(stream: &UnixStream, expected_uid: u32) -> Result<(), String> {
        let actual = peer_uid(stream)?;
        if actual != expected_uid {
            return Err(format!(
                "refusing single-instance IPC from uid {actual} (expected {expected_uid})"
            ));
        }
        Ok(())
    }

    fn ensure_private_dir(dir: &Path, expected_uid: u32) -> Result<(), String> {
        match fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(format!("invalid single-instance dir {}", dir.display()));
                }
                if meta.uid() != expected_uid {
                    return Err(format!(
                        "single-instance dir {} owned by uid {} instead of {expected_uid}",
                        dir.display(),
                        meta.uid()
                    ));
                }
                fs::set_permissions(dir, Permissions::from_mode(0o700))
                    .map_err(|error| error.to_string())?;
                Ok(())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(dir)
                    .map_err(|err| err.to_string())?;
                let meta = fs::symlink_metadata(dir).map_err(|err| err.to_string())?;
                if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != expected_uid {
                    return Err(format!("unsafe single-instance dir {}", dir.display()));
                }
                fs::set_permissions(dir, Permissions::from_mode(0o700))
                    .map_err(|err| err.to_string())?;
                Ok(())
            }
            Err(error) => Err(error.to_string()),
        }
    }

    fn default_ipc_dir(euid: u32) -> Result<PathBuf, String> {
        let leaf = format!("epx-si-{euid}");
        let mut candidates = Vec::new();
        if let Some(xdg) = std::env::var_os("XDG_RUNTIME_DIR") {
            let path = PathBuf::from(xdg);
            if path.is_absolute() {
                candidates.push(path.join(&leaf));
            }
        }
        let tmp = std::env::temp_dir();
        if tmp.is_absolute() {
            candidates.push(tmp.join(&leaf));
        }
        candidates.push(PathBuf::from("/tmp").join(&leaf));

        for dir in candidates {
            let sock = dir.join("epx.sock");
            if sock.to_string_lossy().len() <= MAX_SUN_PATH_BYTES
                && ensure_private_dir(&dir, euid).is_ok()
            {
                return Ok(dir);
            }
        }
        Err("could not prepare private single-instance socket directory".to_owned())
    }

    fn read_framed_payload(stream: &mut UnixStream) -> Result<ActivationPayload, String> {
        let mut len_buf = [0u8; 4];
        stream
            .read_exact(&mut len_buf)
            .map_err(|error| error.to_string())?;
        let len = u32::from_le_bytes(len_buf) as usize;
        if len == 0 || len > MAX_IPC_PAYLOAD_BYTES {
            return Err(format!("single-instance frame length {len} out of bounds"));
        }
        let mut body = vec![0u8; len];
        stream
            .read_exact(&mut body)
            .map_err(|error| error.to_string())?;
        decode_payload(&body)
    }

    pub fn acquire_or_notify<F>(on_activate: F) -> Result<Option<Guard>, String>
    where
        F: Fn(Vec<String>, String) + Send + Sync + 'static,
    {
        let euid = current_euid();
        let dir = default_ipc_dir(euid)?;
        acquire_or_notify_in_dir(
            &dir,
            euid,
            ActivationPayload::from_current_process(),
            on_activate,
        )
    }

    pub(crate) fn acquire_or_notify_in_dir<F>(
        dir: &Path,
        expected_uid: u32,
        outbound: ActivationPayload,
        on_activate: F,
    ) -> Result<Option<Guard>, String>
    where
        F: Fn(Vec<String>, String) + Send + Sync + 'static,
    {
        ensure_private_dir(dir, expected_uid)?;
        let lock_path = dir.join("instance.lock");
        let sock_path = dir.join("epx.sock");

        let file = open_lock_file(&lock_path).map_err(|error| error.to_string())?;
        match FileLock::lock_file(file, LockMode::Exclusive, false) {
            Ok(lock) => {
                match fs::symlink_metadata(&sock_path) {
                    Ok(_) => {
                        fs::remove_file(&sock_path).map_err(|error| error.to_string())?;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.to_string()),
                }
                let listener = UnixListener::bind(&sock_path).map_err(|error| error.to_string())?;
                fs::set_permissions(&sock_path, Permissions::from_mode(0o600))
                    .map_err(|error| error.to_string())?;

                let cb = Arc::new(on_activate);
                let stopped = Arc::new(AtomicBool::new(false));
                let thread_stopped = Arc::clone(&stopped);
                let listener_thread = std::thread::Builder::new()
                    .name("epx-single-instance".to_owned())
                    .spawn(move || {
                        while !thread_stopped.load(Ordering::Acquire) {
                            match listener.accept() {
                                Ok((mut stream, _)) => {
                                    if thread_stopped.load(Ordering::Acquire) {
                                        break;
                                    }
                                    let _ = stream.set_read_timeout(Some(IPC_TIMEOUT));
                                    let _ = stream.set_write_timeout(Some(IPC_TIMEOUT));
                                    if verify_peer(&stream, expected_uid).is_err() {
                                        continue;
                                    }
                                    if let Ok(payload) = read_framed_payload(&mut stream) {
                                        let _ = stream.write_all(&[ACK]);
                                        let _ = stream.flush();
                                        drop(stream);
                                        cb(payload.args, payload.cwd);
                                    }
                                }
                                Err(error)
                                    if matches!(
                                        error.kind(),
                                        std::io::ErrorKind::Interrupted
                                            | std::io::ErrorKind::WouldBlock
                                            | std::io::ErrorKind::ConnectionAborted
                                            | std::io::ErrorKind::ConnectionReset
                                    ) =>
                                {
                                    continue;
                                }
                                Err(_) => break,
                            }
                        }
                    })
                    .map_err(|error| error.to_string())?;

                Ok(Some(Guard {
                    socket_path: sock_path,
                    stopped,
                    listener_thread: Some(listener_thread),
                    _lock: lock,
                }))
            }
            Err(LockError::WouldBlock) => {
                let framed = encode_frame(&outbound)?;
                let deadline = Instant::now() + Duration::from_millis(750);
                let mut stream = loop {
                    let meta = fs::symlink_metadata(&sock_path);
                    let safe_target = match meta {
                        Ok(m) => !m.file_type().is_symlink() && m.uid() == expected_uid,
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                        Err(e) => return Err(e.to_string()),
                    };
                    if safe_target {
                        match UnixStream::connect(&sock_path) {
                            Ok(s) => break s,
                            Err(e)
                                if matches!(
                                    e.kind(),
                                    std::io::ErrorKind::NotFound
                                        | std::io::ErrorKind::ConnectionRefused
                                ) && Instant::now() < deadline => {}
                            Err(e) => return Err(e.to_string()),
                        }
                    } else if Instant::now() >= deadline {
                        return Err("primary instance socket unavailable or unsafe".to_owned());
                    }
                    std::thread::sleep(Duration::from_millis(25));
                };
                let _ = stream.set_read_timeout(Some(IPC_TIMEOUT));
                let _ = stream.set_write_timeout(Some(IPC_TIMEOUT));
                verify_peer(&stream, expected_uid)?;
                stream.write_all(&framed).map_err(|e| e.to_string())?;
                stream.flush().map_err(|e| e.to_string())?;
                let mut ack = [0u8; 1];
                stream.read_exact(&mut ack).map_err(|e| e.to_string())?;
                if ack[0] != ACK {
                    return Err("invalid single-instance IPC acknowledgment".to_owned());
                }
                Ok(None)
            }
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{decode_payload, encode_frame, ActivationPayload, MAX_IPC_PAYLOAD_BYTES};
    use epx_crypto_lite::sha256::Sha256;
    use std::ffi::c_void;
    use std::io;
    use std::ptr;
    use std::time::{Duration, Instant};

    type HANDLE = *mut c_void;
    const INVALID_HANDLE_VALUE: HANDLE = (-1_isize) as HANDLE;
    const ERROR_ALREADY_EXISTS: i32 = 183;
    const ERROR_NO_DATA: i32 = 232;
    const ERROR_PIPE_NOT_CONNECTED: i32 = 233;
    const ERROR_PIPE_CONNECTED: i32 = 535;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_USER_CLASS: u32 = 1;
    const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
    const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
    const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
    const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    const PIPE_WAIT: u32 = 0x0000_0000;
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const OPEN_EXISTING: u32 = 3;
    const SDDL_REVISION_1: u32 = 1;
    const ACK: u8 = 0x01;

    #[repr(C)]
    struct SidAndAttributes {
        sid: *mut c_void,
        attributes: u32,
    }

    #[repr(C)]
    struct TokenUser {
        user: SidAndAttributes,
    }

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> HANDLE;
        fn CloseHandle(h_object: HANDLE) -> i32;
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
        fn CreateMutexW(
            lp_mutex_attributes: *const c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> HANDLE;
        fn CreateNamedPipeW(
            lp_name: *const u16,
            dw_open_mode: u32,
            dw_pipe_mode: u32,
            n_max_instances: u32,
            n_out_buffer_size: u32,
            n_in_buffer_size: u32,
            n_default_timeout: u32,
            lp_security_attributes: *const SecurityAttributes,
        ) -> HANDLE;
        fn ConnectNamedPipe(h_named_pipe: HANDLE, lp_overlapped: *mut c_void) -> i32;
        fn DisconnectNamedPipe(h_named_pipe: HANDLE) -> i32;
        fn FlushFileBuffers(h_file: HANDLE) -> i32;
        fn WaitNamedPipeW(lp_named_pipe_name: *const u16, n_time_out: u32) -> i32;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: HANDLE,
        ) -> HANDLE;
        fn ReadFile(
            h_file: HANDLE,
            lp_buffer: *mut u8,
            n_number_of_bytes_to_read: u32,
            lp_number_of_bytes_read: *mut u32,
            lp_overlapped: *mut c_void,
        ) -> i32;
        fn WriteFile(
            h_file: HANDLE,
            lp_buffer: *const u8,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut c_void,
        ) -> i32;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(
            process_handle: HANDLE,
            desired_access: u32,
            token_handle: *mut HANDLE,
        ) -> i32;
        fn GetTokenInformation(
            token_handle: HANDLE,
            token_information_class: u32,
            token_information: *mut u8,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        fn IsValidSid(p_sid: *mut c_void) -> i32;
        fn GetLengthSid(p_sid: *mut c_void) -> u32;
        fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string_security_descriptor: *const u16,
            string_sd_revision: u32,
            security_descriptor: *mut *mut c_void,
            security_descriptor_size: *mut u32,
        ) -> i32;
    }

    pub struct Guard {
        mutex: HANDLE,
    }

    // SAFETY: `mutex` is a kernel Win32 mutex handle owned exclusively until `Drop`.
    unsafe impl Send for Guard {}
    // SAFETY: `mutex` handle is never mutated concurrently after construction.
    unsafe impl Sync for Guard {}

    impl Drop for Guard {
        fn drop(&mut self) {
            if !self.mutex.is_null() {
                // SAFETY: `self.mutex` was opened by `CreateMutexW`.
                unsafe {
                    CloseHandle(self.mutex);
                }
            }
        }
    }

    struct OwnedHandle(HANDLE);
    // SAFETY: `OwnedHandle` uniquely owns a kernel Win32 handle until closed on drop.
    unsafe impl Send for OwnedHandle {}
    impl OwnedHandle {
        fn into_raw(mut self) -> HANDLE {
            let raw = self.0;
            self.0 = ptr::null_mut();
            raw
        }
    }
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                // SAFETY: owned kernel handle.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    struct LocalMem(*mut c_void);
    impl Drop for LocalMem {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: memory allocated by Windows `LocalAlloc`-family security API.
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    fn wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    fn current_user_sid_and_tag() -> Result<(String, String), String> {
        let mut token: HANDLE = ptr::null_mut();
        // SAFETY: querying current process token.
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
        if ok == 0 {
            return Err(format!(
                "OpenProcessToken failed: {}",
                io::Error::last_os_error()
            ));
        }
        let _token_guard = OwnedHandle(token);

        let mut needed: u32 = 0;
        // SAFETY: query required buffer size.
        unsafe {
            GetTokenInformation(token, TOKEN_USER_CLASS, ptr::null_mut(), 0, &mut needed);
        }
        let min_bytes = std::mem::size_of::<TokenUser>();
        if (needed as usize) < min_bytes || needed > 4096 {
            return Err("unexpected TokenUser buffer length".to_owned());
        }
        let word_len = (needed as usize).div_ceil(std::mem::size_of::<usize>());
        let mut buf = vec![0usize; word_len];
        // SAFETY: `buf` is `usize`-aligned (sufficient for `TokenUser`) and holds at least `needed` bytes.
        let ok = unsafe {
            GetTokenInformation(
                token,
                TOKEN_USER_CLASS,
                buf.as_mut_ptr().cast::<u8>(),
                needed,
                &mut needed,
            )
        };
        if ok == 0 || (needed as usize) < min_bytes {
            return Err(format!(
                "GetTokenInformation(TokenUser) failed: {}",
                io::Error::last_os_error()
            ));
        }
        // SAFETY: `buf` is aligned for `TokenUser` and initialized by `GetTokenInformation`.
        let token_user = unsafe { &*(buf.as_ptr().cast::<TokenUser>()) };
        let sid = token_user.user.sid;
        // SAFETY: `sid` points into `buf`.
        if unsafe { IsValidSid(sid) } == 0 {
            return Err("process user SID is invalid".to_owned());
        }
        // SAFETY: valid SID.
        let sid_len = unsafe { GetLengthSid(sid) } as usize;
        // SAFETY: `sid` has `sid_len` bytes inside `buf`.
        let sid_bytes = unsafe { std::slice::from_raw_parts(sid.cast::<u8>(), sid_len) };
        let tag = Sha256::digest_hex(sid_bytes)[..24].to_owned();

        let mut sid_ptr: *mut u16 = ptr::null_mut();
        // SAFETY: valid SID; output allocated by Windows `LocalAlloc`.
        if unsafe { ConvertSidToStringSidW(sid, &mut sid_ptr) } == 0 || sid_ptr.is_null() {
            return Err(format!(
                "ConvertSidToStringSidW failed: {}",
                io::Error::last_os_error()
            ));
        }
        let mut len = 0usize;
        // SAFETY: `sid_ptr` is NUL-terminated.
        unsafe {
            while *sid_ptr.add(len) != 0 && len < 256 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(sid_ptr, len);
            let sid_str = String::from_utf16_lossy(slice);
            LocalFree(sid_ptr.cast::<c_void>());
            Ok((sid_str, tag))
        }
    }

    fn read_exact_handle(handle: HANDLE, out: &mut [u8]) -> Result<(), String> {
        let mut offset = 0usize;
        while offset < out.len() {
            let mut read = 0u32;
            let remaining = (out.len() - offset) as u32;
            // SAFETY: valid handle and slice bounds.
            let ok = unsafe {
                ReadFile(
                    handle,
                    out[offset..].as_mut_ptr(),
                    remaining,
                    &mut read,
                    ptr::null_mut(),
                )
            };
            if ok == 0 || read == 0 {
                return Err(format!(
                    "pipe ReadFile failed: {}",
                    io::Error::last_os_error()
                ));
            }
            offset += read as usize;
        }
        Ok(())
    }

    fn write_all_handle(handle: HANDLE, data: &[u8]) -> Result<(), String> {
        let mut offset = 0usize;
        while offset < data.len() {
            let mut written = 0u32;
            let remaining = (data.len() - offset) as u32;
            // SAFETY: valid handle and slice bounds.
            let ok = unsafe {
                WriteFile(
                    handle,
                    data[offset..].as_ptr(),
                    remaining,
                    &mut written,
                    ptr::null_mut(),
                )
            };
            if ok == 0 || written == 0 {
                return Err(format!(
                    "pipe WriteFile failed: {}",
                    io::Error::last_os_error()
                ));
            }
            offset += written as usize;
        }
        Ok(())
    }

    pub fn acquire_or_notify<F>(on_activate: F) -> Result<Option<Guard>, String>
    where
        F: Fn(Vec<String>, String) + Send + Sync + 'static,
    {
        let (sid_str, tag) = current_user_sid_and_tag()?;
        let mutex_name = wide_nul(&format!("Local\\EasyProxy-si-{tag}"));
        let pipe_name_str = format!(r"\\.\pipe\EasyProxy-si-{tag}");
        let pipe_name = wide_nul(&pipe_name_str);

        let sddl = wide_nul(&format!("D:P(A;;GA;;;{sid_str})"));
        let mut sd: *mut c_void = ptr::null_mut();
        // SAFETY: converting valid SDDL string into Windows security descriptor.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                ptr::null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(format!(
                "ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {}",
                io::Error::last_os_error()
            ));
        }
        let _sd_guard = LocalMem(sd);
        let sa = SecurityAttributes {
            n_length: std::mem::size_of::<SecurityAttributes>() as u32,
            lp_security_descriptor: sd,
            b_inherit_handle: 0,
        };

        // SAFETY: `mutex_name` and `sa` are valid for call duration.
        let mutex =
            unsafe { CreateMutexW((&raw const sa).cast::<c_void>(), 0, mutex_name.as_ptr()) };
        if mutex.is_null() {
            return Err(format!(
                "CreateMutexW failed: {}",
                io::Error::last_os_error()
            ));
        }
        let mutex_guard = OwnedHandle(mutex);
        let last_err = io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or_default();
        if last_err == ERROR_ALREADY_EXISTS {
            drop(mutex_guard);
            let framed = encode_frame(&ActivationPayload::from_current_process())?;
            let deadline = Instant::now() + Duration::from_millis(1000);
            let pipe = loop {
                // SAFETY: `pipe_name` is NUL-terminated UTF-16.
                let handle = unsafe {
                    CreateFileW(
                        pipe_name.as_ptr(),
                        GENERIC_READ | GENERIC_WRITE,
                        0,
                        ptr::null(),
                        OPEN_EXISTING,
                        SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                        ptr::null_mut(),
                    )
                };
                if handle != INVALID_HANDLE_VALUE {
                    break OwnedHandle(handle);
                }
                if Instant::now() >= deadline {
                    return Err(format!(
                        "could not connect to primary EasyProxy pipe: {}",
                        io::Error::last_os_error()
                    ));
                }
                // SAFETY: valid NUL-terminated pipe name.
                unsafe {
                    WaitNamedPipeW(pipe_name.as_ptr(), 100);
                }
                std::thread::sleep(Duration::from_millis(25));
            };
            write_all_handle(pipe.0, &framed)?;
            let mut ack = [0u8; 1];
            read_exact_handle(pipe.0, &mut ack)?;
            if ack[0] != ACK {
                return Err("invalid single-instance pipe ack".to_owned());
            }
            return Ok(None);
        }

        // SAFETY: `pipe_name` and `sa` are valid for call duration.
        let pipe = unsafe {
            CreateNamedPipeW(
                pipe_name.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                1024,
                MAX_IPC_PAYLOAD_BYTES as u32 + 64,
                2000,
                &sa,
            )
        };
        drop(_sd_guard);
        if pipe == INVALID_HANDLE_VALUE {
            return Err(format!(
                "CreateNamedPipeW failed: {}",
                io::Error::last_os_error()
            ));
        }
        let pipe_guard = OwnedHandle(pipe);
        std::thread::Builder::new()
            .name("epx-single-instance".to_owned())
            .spawn(move || {
                let _pipe_guard = pipe_guard;
                loop {
                    let handle = _pipe_guard.0;
                    // SAFETY: `handle` stays open in `_pipe_guard` for thread lifetime.
                    let connected = unsafe { ConnectNamedPipe(handle, ptr::null_mut()) };
                    if connected == 0 {
                        let err = io::Error::last_os_error()
                            .raw_os_error()
                            .unwrap_or_default();
                        if err == ERROR_NO_DATA || err == ERROR_PIPE_NOT_CONNECTED {
                            // SAFETY: reset pipe state after transient disconnect before next client.
                            unsafe {
                                DisconnectNamedPipe(handle);
                            }
                            continue;
                        }
                        if err != ERROR_PIPE_CONNECTED {
                            break;
                        }
                    }
                    let mut received = None;
                    let mut len_buf = [0u8; 4];
                    if read_exact_handle(handle, &mut len_buf).is_ok() {
                        let len = u32::from_le_bytes(len_buf) as usize;
                        if len > 0 && len <= MAX_IPC_PAYLOAD_BYTES {
                            let mut body = vec![0u8; len];
                            if read_exact_handle(handle, &mut body).is_ok() {
                                if let Ok(payload) = decode_payload(&body) {
                                    let _ = write_all_handle(handle, &[ACK]);
                                    // SAFETY: flushing ack before resetting pipe state.
                                    unsafe {
                                        FlushFileBuffers(handle);
                                    }
                                    received = Some(payload);
                                }
                            }
                        }
                    }
                    // SAFETY: reset pipe state before invoking callback so new clients are not blocked.
                    unsafe {
                        DisconnectNamedPipe(handle);
                    }
                    if let Some(payload) = received {
                        on_activate(payload.args, payload.cwd);
                    }
                }
            })
            .map_err(|error| error.to_string())?;

        Ok(Some(Guard {
            mutex: mutex_guard.into_raw(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_codec_rejects_oversized_empty_and_overlong_argv() {
        let ok = ActivationPayload {
            args: vec!["epx".into(), "--deep-link".into()],
            cwd: "/tmp".into(),
        };
        let framed = encode_frame(&ok).unwrap();
        let decoded = decode_payload(&framed[4..]).unwrap();
        assert_eq!(decoded.args, ok.args);
        assert_eq!(decoded.cwd, ok.cwd);

        assert!(decode_payload(&[]).is_err());
        let too_big = vec![b'a'; MAX_IPC_PAYLOAD_BYTES + 1];
        assert!(decode_payload(&too_big).is_err());

        let too_many = ActivationPayload {
            args: vec!["x".into(); MAX_IPC_ARGS + 1],
            cwd: "/tmp".into(),
        };
        assert!(encode_frame(&too_many).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn unix_primary_receives_secondary_args_and_rejects_bad_frames() {
        use std::os::unix::net::UnixStream;
        use std::sync::mpsc;
        use std::time::{Duration, SystemTime, UNIX_EPOCH};

        unsafe extern "C" {
            fn geteuid() -> u32;
        }
        let uid = unsafe { geteuid() };
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::path::PathBuf::from(format!("/tmp/epx-si-test-{uid}-{unique}"));
        let (tx, rx) = mpsc::channel();
        let guard = platform::acquire_or_notify_in_dir(
            &dir,
            uid,
            ActivationPayload {
                args: vec!["primary".into()],
                cwd: "/".into(),
            },
            move |args, cwd| {
                let _ = tx.send((args, cwd));
            },
        )
        .unwrap()
        .expect("primary must hold lock");

        // Send a bogus oversized length header directly first — listener must ignore and stay alive.
        {
            use std::io::Write;
            let mut bad = UnixStream::connect(dir.join("epx.sock")).unwrap();
            bad.write_all(&((MAX_IPC_PAYLOAD_BYTES as u32) + 1).to_le_bytes())
                .unwrap();
        }

        // Now notify via secondary path.
        let secondary = platform::acquire_or_notify_in_dir(
            &dir,
            uid,
            ActivationPayload {
                args: vec!["easyproxy-desktop".into(), "easyproxy://usage".into()],
                cwd: "/work".into(),
            },
            |_, _| panic!("secondary must not receive callback"),
        )
        .unwrap();
        assert!(secondary.is_none());

        let (args, cwd) = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(args, vec!["easyproxy-desktop", "easyproxy://usage"]);
        assert_eq!(cwd, "/work");

        drop(guard);
        assert!(
            !dir.join("epx.sock").exists(),
            "Guard::drop must clean up socket"
        );

        // Re-acquiring after Guard::drop must succeed immediately in the same directory.
        let (tx2, rx2) = mpsc::channel();
        let guard2 = platform::acquire_or_notify_in_dir(
            &dir,
            uid,
            ActivationPayload {
                args: vec!["primary2".into()],
                cwd: "/".into(),
            },
            move |args, cwd| {
                let _ = tx2.send((args, cwd));
            },
        )
        .unwrap()
        .expect("re-acquire after drop must succeed");

        let secondary2 = platform::acquire_or_notify_in_dir(
            &dir,
            uid,
            ActivationPayload {
                args: vec!["easyproxy-desktop".into(), "--second".into()],
                cwd: "/work2".into(),
            },
            |_, _| panic!("secondary2 must not receive callback"),
        )
        .unwrap();
        assert!(secondary2.is_none());
        let (args2, cwd2) = rx2.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(args2, vec!["easyproxy-desktop", "--second"]);
        assert_eq!(cwd2, "/work2");

        drop(guard2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
