//! Starting and watching the runtime this app owns, plus cleanroom bundled CLI runner
//! replacing `tauri-plugin-shell`.

use crate::endpoint::ProxyEndpoint;
use std::{
    collections::VecDeque,
    ffi::{OsStr, OsString},
    io::{BufRead, BufReader, Read},
    path::PathBuf,
    process::{Command, Output, Stdio},
    sync::{Arc, Mutex},
};
use tauri::{
    async_runtime::{channel, Receiver, Sender},
    AppHandle, Manager,
};
use tokio::io::AsyncReadExt;

/// How much sidecar output the diagnostic keeps. Enough to carry a stack trace or a startup
/// refusal, bounded so a chatty runtime cannot grow the buffer for the life of the process.
const MAX_LINES: usize = 40;
const MAX_STREAM_LINE_BYTES: usize = 64 * 1024;
const MAX_COMMAND_OUTPUT_BYTES: u64 = 16 * 1024 * 1024;

/// The marker that tells the runtime this app waits on it (`DESKTOP_SUPERVISED_ENV` in
/// `src/lib/system-restart-contract.ts`). Under it a restart exits with
/// [`crate::supervisor::REQUESTED_RESTART_EXIT_CODE`] instead of spawning a detached replacement
/// this app could neither see nor stop, and the supervisor starts the replacement.
pub const SUPERVISED_ENV: &str = "EPX_DESKTOP_SUPERVISED";

/// Told which child ended, and how, once its exit is recorded.
pub type ExitHook = Arc<dyn Fn(u32, SidecarExit) + Send + Sync>;

/// Cleanroom replacement for `tauri_plugin_shell::ShellExt`.
pub trait ShellExt {
    fn shell(&self) -> SidecarShell<'_>;
}

impl ShellExt for AppHandle {
    fn shell(&self) -> SidecarShell<'_> {
        SidecarShell { app: self }
    }
}

pub struct SidecarShell<'a> {
    app: &'a AppHandle,
}

impl SidecarShell<'_> {
    pub fn sidecar(&self, name: &str) -> Result<SidecarCommand, String> {
        let program = resolve_sidecar_binary(self.app, name)?;
        Ok(SidecarCommand {
            program,
            args: Vec::new(),
            envs: Vec::new(),
        })
    }
}

pub struct SidecarCommand {
    program: PathBuf,
    args: Vec<OsString>,
    envs: Vec<(OsString, OsString)>,
}

impl SidecarCommand {
    pub fn args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.args
            .extend(args.into_iter().map(|s| s.as_ref().to_os_string()));
        self
    }

    pub fn env<K, V>(mut self, key: K, val: V) -> Self
    where
        K: AsRef<OsStr>,
        V: AsRef<OsStr>,
    {
        self.envs
            .push((key.as_ref().to_os_string(), val.as_ref().to_os_string()));
        self
    }

    pub fn spawn(self) -> Result<(Receiver<CommandEvent>, CommandChild), String> {
        let mut cmd = Command::new(&self.program);
        cmd.args(&self.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &self.envs {
            cmd.env(k, v);
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|error| error.to_string())?;
        let pid = child.id();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (tx, rx) = channel::<CommandEvent>(256);

        let tx_out = tx.clone();
        let stdout_thread =
            stdout.map(|pipe| std::thread::spawn(move || forward_lines(pipe, true, tx_out)));
        let tx_err = tx.clone();
        let stderr_thread =
            stderr.map(|pipe| std::thread::spawn(move || forward_lines(pipe, false, tx_err)));

        std::thread::spawn(move || {
            if let Some(handle) = stdout_thread {
                let _ = handle.join();
            }
            if let Some(handle) = stderr_thread {
                let _ = handle.join();
            }
            let payload = match child.wait() {
                Ok(status) => TerminatedPayload {
                    code: status.code(),
                    signal: exit_signal(&status),
                },
                Err(error) => {
                    let _ = tx.blocking_send(CommandEvent::Error(error.to_string()));
                    TerminatedPayload {
                        code: None,
                        signal: None,
                    }
                }
            };
            let _ = tx.blocking_send(CommandEvent::Terminated(payload));
        });

        Ok((rx, CommandChild { pid }))
    }

    pub async fn output(self) -> Result<Output, String> {
        struct ChildReaper(Option<tokio::process::Child>);

        impl Drop for ChildReaper {
            fn drop(&mut self) {
                if let Some(mut child) = self.0.take() {
                    if let Ok(handle) = tokio::runtime::Handle::try_current() {
                        handle.spawn(async move {
                            let _ = child.wait().await;
                        });
                    } else {
                        tauri::async_runtime::spawn(async move {
                            let _ = child.wait().await;
                        });
                    }
                }
            }
        }

        let mut cmd = tokio::process::Command::new(&self.program);
        cmd.args(&self.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &self.envs {
            cmd.env(k, v);
        }
        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut reaper = ChildReaper(Some(cmd.spawn().map_err(|error| error.to_string())?));
        let child = reaper.0.as_mut().expect("spawned child must exist");
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let read_out = async move {
            match stdout {
                Some(pipe) => read_bounded_async(pipe, MAX_COMMAND_OUTPUT_BYTES).await,
                None => Ok(Vec::new()),
            }
        };
        let read_err = async move {
            match stderr {
                Some(pipe) => read_bounded_async(pipe, MAX_COMMAND_OUTPUT_BYTES).await,
                None => Ok(Vec::new()),
            }
        };

        let out_task = tokio::spawn(read_out);
        let err_task = tokio::spawn(read_err);
        let status = match reaper
            .0
            .as_mut()
            .expect("spawned child must exist")
            .wait()
            .await
        {
            Ok(status) => {
                reaper.0 = None;
                status
            }
            Err(error) => {
                reaper.0 = None;
                return Err(error.to_string());
            }
        };
        let stdout = out_task.await.map_err(|error| error.to_string())??;
        let stderr = err_task.await.map_err(|error| error.to_string())??;
        Ok(Output {
            status,
            stdout,
            stderr,
        })
    }
}

async fn read_bounded_async<R: tokio::io::AsyncRead + Unpin>(
    reader: R,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    let mut limited = reader.take(max_bytes.saturating_add(1));
    let mut buf = Vec::new();
    limited
        .read_to_end(&mut buf)
        .await
        .map_err(|error| error.to_string())?;
    if (buf.len() as u64) > max_bytes {
        return Err(format!(
            "bundled CLI output exceeded {max_bytes} byte limit"
        ));
    }
    Ok(buf)
}

#[derive(Clone, Copy, Debug)]
pub struct CommandChild {
    pid: u32,
}

impl CommandChild {
    pub fn pid(&self) -> u32 {
        self.pid
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TerminatedPayload {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommandEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Error(String),
    Terminated(TerminatedPayload),
}

fn resolve_sidecar_binary(_app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!("invalid sidecar name: {name}"));
    }
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "current executable has no parent directory".to_owned())?;
    let file_name = if cfg!(target_os = "windows") {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };

    let mut candidates = vec![exe_dir.join(&file_name)];
    if exe_dir.file_name().is_some_and(|dir| dir == "deps") {
        if let Some(parent) = exe_dir.parent() {
            candidates.push(parent.join(&file_name));
        }
    }
    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }
    Err(format!(
        "sidecar executable '{file_name}' not found adjacent to {}",
        exe_dir.display()
    ))
}

#[cfg(unix)]
fn exit_signal(status: &std::process::ExitStatus) -> Option<i32> {
    use std::os::unix::process::ExitStatusExt;
    status.signal()
}

#[cfg(not(unix))]
fn exit_signal(_status: &std::process::ExitStatus) -> Option<i32> {
    None
}

fn forward_lines<R: Read>(pipe: R, is_stdout: bool, tx: Sender<CommandEvent>) {
    let mut reader = BufReader::new(pipe);
    let mut line = Vec::with_capacity(256);
    loop {
        line.clear();
        let mut total = 0usize;
        let mut hit_eof = false;
        loop {
            let chunk = match reader.fill_buf() {
                Ok([]) => {
                    hit_eof = true;
                    break;
                }
                Ok(buf) => buf,
                Err(error) => {
                    let _ = tx.blocking_send(CommandEvent::Error(error.to_string()));
                    return;
                }
            };
            let nl_pos = chunk.iter().position(|&b| b == b'\n');
            let take = nl_pos.map_or(chunk.len(), |idx| idx + 1);
            let room = MAX_STREAM_LINE_BYTES.saturating_sub(total);
            let append = take.min(room);
            if append > 0 {
                line.extend_from_slice(&chunk[..append]);
                total += append;
            }
            reader.consume(take);
            if nl_pos.is_some() {
                break;
            }
        }
        if line.is_empty() && hit_eof {
            break;
        }
        let event = if is_stdout {
            CommandEvent::Stdout(std::mem::take(&mut line))
        } else {
            CommandEvent::Stderr(std::mem::take(&mut line))
        };
        if tx.blocking_send(event).is_err() {
            break;
        }
        if hit_eof {
            break;
        }
    }
}

/// How the sidecar process ended.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SidecarExit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

impl SidecarExit {
    pub fn describe(&self) -> String {
        match (self.code, self.signal) {
            (Some(code), _) => format!("exit code {code}"),
            (None, Some(signal)) => format!("terminated by signal {signal}"),
            (None, None) => "exited without reporting a code".to_owned(),
        }
    }
}

/// One thing the spawned child told us.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SidecarEvent {
    Line(String),
    Exited(SidecarExit),
}

#[derive(Default)]
struct WatchInner {
    lines: VecDeque<String>,
    exit: Option<SidecarExit>,
}

impl WatchInner {
    fn record(&mut self, event: SidecarEvent) {
        match event {
            SidecarEvent::Line(line) => {
                let line = line.trim_end().to_owned();
                if line.is_empty() {
                    return;
                }
                if self.lines.len() == MAX_LINES {
                    self.lines.pop_front();
                }
                self.lines.push_back(line);
            }
            SidecarEvent::Exited(exit) => self.exit = Some(exit),
        }
    }
}

/// The consumed spawn event stream of the child this app started.
#[derive(Clone, Default)]
pub struct SidecarWatch {
    inner: Arc<Mutex<WatchInner>>,
    hook: Arc<Mutex<Option<ExitHook>>>,
    /// The child this view follows. Only a view made by [`SidecarWatch::for_child`] has one, and
    /// only such a view reports an exit to the hook: the record is shared across attempts, the pid
    /// is what tells the supervisor which attempt ended.
    pid: Option<u32>,
}

impl SidecarWatch {
    pub fn record(&self, event: SidecarEvent) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.record(event);
        }
    }

    pub fn on_exit(&self, hook: impl Fn(u32, SidecarExit) + Send + Sync + 'static) {
        if let Ok(mut slot) = self.hook.lock() {
            *slot = Some(Arc::new(hook));
        }
    }

    pub fn for_child(&self, pid: u32) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
            hook: Arc::clone(&self.hook),
            pid: Some(pid),
        }
    }

    pub fn deliver(&self, event: SidecarEvent) {
        self.record(event.clone());
        if let (Some(pid), SidecarEvent::Exited(exit)) = (self.pid, event) {
            let hook = self.hook.lock().ok().and_then(|slot| slot.clone());
            if let Some(hook) = hook {
                hook(pid, exit);
            }
        }
    }

    pub fn lines(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|inner| inner.lines.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn exit(&self) -> Option<SidecarExit> {
        self.inner.lock().ok().and_then(|inner| inner.exit)
    }

    /// Forget the previous attempt so a retry's diagnostic describes the retry.
    pub fn reset(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.lines.clear();
            inner.exit = None;
        }
    }

    /// Drain the spawn event stream into this record for as long as the child lives.
    pub fn follow(&self, mut events: Receiver<CommandEvent>) {
        let watch = self.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(event) = events.recv().await {
                if let Some(event) = translate(event) {
                    watch.deliver(event);
                }
            }
        });
    }
}

fn translate(event: CommandEvent) -> Option<SidecarEvent> {
    match event {
        CommandEvent::Stdout(bytes) | CommandEvent::Stderr(bytes) => Some(SidecarEvent::Line(
            String::from_utf8_lossy(&bytes).into_owned(),
        )),
        CommandEvent::Error(message) => Some(SidecarEvent::Line(format!("error: {message}"))),
        CommandEvent::Terminated(payload) => Some(SidecarEvent::Exited(SidecarExit {
            code: payload.code,
            signal: payload.signal,
        })),
    }
}

/// Start the bundled runtime and begin consuming what it says.
///
/// The port is still passed explicitly. D5 hands that resolution to the bundled CLI so a user on a
/// custom `config.port` is not started on a different one; this is the call site that changes when
/// lane A's resolve verb lands, and nothing else here depends on where the number came from.
pub fn start(
    app: &AppHandle,
    endpoint: ProxyEndpoint,
    watch: &SidecarWatch,
) -> Result<CommandChild, String> {
    let gui_dist = app
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?
        .join("gui")
        .join("dist");
    let mut command = app
        .shell()
        .sidecar("epx")?
        .args(["start", "--port", &endpoint.port.to_string()])
        .env("EASYPROXY_GUI_DIST", gui_dist)
        .env(SUPERVISED_ENV, "1");
    // The installer's opt-out could not be saved: keep this session from sending anything.
    if crate::installer_telemetry::sidecar_env_opt_out() {
        command = command.env("EPX_TELEMETRY", "0");
    }
    let (events, child) = crate::process_spawn::with_spawn(|| command.spawn())?;
    let watch = watch.for_child(child.pid());
    watch.follow(events);
    Ok(child)
}

#[cfg(test)]
mod tests {
    use super::{read_bounded_async, SidecarEvent, SidecarExit, SidecarWatch, MAX_LINES};
    #[cfg(unix)]
    use super::{CommandEvent, SidecarCommand, MAX_STREAM_LINE_BYTES};
    #[cfg(unix)]
    use std::ffi::OsString;
    #[cfg(unix)]
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    #[test]
    fn an_exit_reaches_the_hook_with_the_childs_pid_after_it_is_recorded() {
        let watch = SidecarWatch::default();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = watch.clone();
        let sink = seen.clone();
        watch.on_exit(move |pid, exit| {
            // Whatever the hook starts reads the exit it was told about.
            let recorded = record.exit().and_then(|exit| exit.code);
            sink.lock().unwrap().push((pid, exit.code, recorded));
        });
        // The shared record follows no child, so it names nobody to the hook.
        watch.deliver(SidecarEvent::Exited(SidecarExit {
            code: Some(1),
            signal: None,
        }));
        let child = watch.for_child(4242);
        child.deliver(SidecarEvent::Line("listening on 10100".into()));
        child.deliver(SidecarEvent::Exited(SidecarExit {
            code: Some(75),
            signal: None,
        }));
        assert_eq!(*seen.lock().unwrap(), vec![(4242, Some(75), Some(75))]);
        assert_eq!(watch.lines(), vec!["listening on 10100".to_owned()]);
    }

    #[test]
    fn the_exit_code_survives_the_event_stream() {
        let watch = SidecarWatch::default();
        watch.record(SidecarEvent::Line("listening on 10100".into()));
        watch.record(SidecarEvent::Exited(SidecarExit {
            code: Some(1),
            signal: None,
        }));
        assert_eq!(watch.exit().and_then(|exit| exit.code), Some(1));
        assert_eq!(watch.lines(), vec!["listening on 10100".to_owned()]);
    }

    #[test]
    fn output_is_bounded_and_keeps_the_end() {
        let watch = SidecarWatch::default();
        for index in 0..(MAX_LINES + 5) {
            watch.record(SidecarEvent::Line(format!("line {index}")));
        }
        let lines = watch.lines();
        assert_eq!(lines.len(), MAX_LINES);
        assert_eq!(lines.first().unwrap(), "line 5");
        assert_eq!(lines.last().unwrap(), &format!("line {}", MAX_LINES + 4));
    }

    #[test]
    fn blank_output_is_not_recorded_and_a_reset_forgets_the_attempt() {
        let watch = SidecarWatch::default();
        watch.record(SidecarEvent::Line("   \n".into()));
        assert!(watch.lines().is_empty());
        watch.record(SidecarEvent::Line("boom".into()));
        watch.record(SidecarEvent::Exited(SidecarExit {
            code: None,
            signal: Some(9),
        }));
        watch.reset();
        assert!(watch.lines().is_empty());
        assert!(watch.exit().is_none());
    }

    #[test]
    fn an_exit_reads_as_a_code_a_signal_or_neither() {
        assert_eq!(
            SidecarExit {
                code: Some(2),
                signal: None
            }
            .describe(),
            "exit code 2"
        );
        assert_eq!(
            SidecarExit {
                code: None,
                signal: Some(9)
            }
            .describe(),
            "terminated by signal 9"
        );
        assert_eq!(
            SidecarExit::default().describe(),
            "exited without reporting a code"
        );
    }

    #[test]
    fn read_bounded_async_enforces_byte_limit() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let ok = read_bounded_async(std::io::Cursor::new(vec![b'a'; 8]), 8)
                .await
                .unwrap();
            assert_eq!(ok.len(), 8);

            let err = read_bounded_async(std::io::Cursor::new(vec![b'a'; 9]), 8)
                .await
                .unwrap_err();
            assert!(err.contains("8 byte limit"), "unexpected err: {err}");
        });
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_command_spawn_streams_lines_and_caps_long_lines() {
        let cmd = SidecarCommand {
            program: PathBuf::from("/bin/sh"),
            args: vec![
                OsString::from("-c"),
                OsString::from(
                    "printf 'out1\\n'; printf 'err1\\n' >&2; head -c 70000 /dev/zero | tr '\\0' 'x'; printf '\\n'",
                ),
            ],
            envs: Vec::new(),
        };
        let (mut rx, child) = cmd.spawn().unwrap();
        assert!(child.pid() > 0);
        let mut stdout_chunks = Vec::new();
        let mut stderr_chunks = Vec::new();
        let mut exited = None;
        while let Some(ev) = rx.blocking_recv() {
            match ev {
                CommandEvent::Stdout(bytes) => stdout_chunks.push(bytes),
                CommandEvent::Stderr(bytes) => stderr_chunks.push(bytes),
                CommandEvent::Error(err) => panic!("unexpected stream error: {err}"),
                CommandEvent::Terminated(payload) => {
                    exited = Some(payload);
                    break;
                }
            }
        }
        assert_eq!(stdout_chunks.len(), 2);
        assert_eq!(stdout_chunks[0], b"out1\n");
        assert_eq!(stdout_chunks[1].len(), MAX_STREAM_LINE_BYTES);
        assert_eq!(stderr_chunks, vec![b"err1\n".to_vec()]);
        assert_eq!(exited.and_then(|p| p.code), Some(0));
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_command_output_captures_streams_and_does_not_kill_on_drop() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let out = SidecarCommand {
                program: PathBuf::from("/bin/sh"),
                args: vec![
                    OsString::from("-c"),
                    OsString::from("printf 'ok-out'; printf 'ok-err' >&2; exit 7"),
                ],
                envs: Vec::new(),
            }
            .output()
            .await
            .unwrap();
            assert_eq!(out.status.code(), Some(7));
            assert_eq!(out.stdout, b"ok-out");
            assert_eq!(out.stderr, b"ok-err");

            let marker = std::env::temp_dir().join(format!(
                "epx-sidecar-nokill-{}.txt",
                std::process::id()
            ));
            let marker_tmp = std::env::temp_dir().join(format!(
                "epx-sidecar-nokill-{}.tmp",
                std::process::id()
            ));
            let _ = std::fs::remove_file(&marker);
            let _ = std::fs::remove_file(&marker_tmp);
            let marker_arg = marker.to_string_lossy().into_owned();
            let marker_tmp_arg = marker_tmp.to_string_lossy().into_owned();
            let fut = SidecarCommand {
                program: PathBuf::from("/bin/sh"),
                args: vec![
                    OsString::from("-c"),
                    OsString::from(format!(
                        "sleep 0.15; printf 'survived' > \"{marker_tmp_arg}\" && mv \"{marker_tmp_arg}\" \"{marker_arg}\""
                    )),
                ],
                envs: Vec::new(),
            }
            .output();
            let timed = tokio::time::timeout(std::time::Duration::from_millis(30), fut).await;
            assert!(timed.is_err(), "future must time out before child sleeps");
            let mut contents = String::new();
            for _ in 0..200 {
                if let Ok(text) = std::fs::read_to_string(&marker) {
                    contents = text;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            let _ = std::fs::remove_file(&marker);
            let _ = std::fs::remove_file(&marker_tmp);
            assert_eq!(
                contents, "survived",
                "dropping output() must reap child without force-killing it"
            );
        });
    }
}
