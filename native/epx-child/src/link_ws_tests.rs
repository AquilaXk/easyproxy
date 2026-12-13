use super::*;
use crate::http_wire::HttpResponseHead;

#[test]
fn sha1_and_accept_follow_rfc_6455() {
    assert_eq!(
        websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
    let empty = sha1(b"");
    assert_eq!(
        crate::platform::hex_encode(&empty),
        "da39a3ee5e6b4b0d3255bfef95601890afd80709"
    );
    let abc = sha1(b"abc");
    assert_eq!(
        crate::platform::hex_encode(&abc),
        "a9993e364706816aba3e25717850c26c9cd0d89d"
    );
    let long = sha1(&vec![b'a'; 1_000_000]);
    assert_eq!(
        crate::platform::hex_encode(&long),
        "34aa973cd4c4daa4f61eeb2bdbad27316534016f"
    );
}

fn req(headers: &[(&str, &str)]) -> HttpRequestHead {
    HttpRequestHead {
        method: "GET".into(),
        target: "/v1/responses".into(),
        path: "/v1/responses".into(),
        query: String::new(),
        headers: headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
    }
}

const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";

#[test]
fn codex_handshake_validation() {
    let good = req(&[
        ("Host", "127.0.0.1"),
        ("Upgrade", "websocket"),
        ("Connection", "keep-alive, Upgrade"),
        ("Sec-WebSocket-Version", "13"),
        ("Sec-WebSocket-Key", KEY),
    ]);
    assert_eq!(codex_handshake_key(&good).as_deref(), Some(KEY));
    let mut q = good.clone();
    q.query = "a=1".into();
    assert!(codex_handshake_key(&q).is_none());
    for drop in [
        "Upgrade",
        "Connection",
        "Sec-WebSocket-Version",
        "Sec-WebSocket-Key",
    ] {
        let mut r = good.clone();
        r.headers.retain(|(k, _)| k != drop);
        assert!(codex_handshake_key(&r).is_none(), "{drop}");
    }
    let mut dup = good.clone();
    dup.headers.push(("Sec-WebSocket-Key".into(), KEY.into()));
    assert!(codex_handshake_key(&dup).is_none());
    let mut body = good.clone();
    body.headers.push(("Content-Length".into(), "0".into()));
    assert!(codex_handshake_key(&body).is_none());
    let mut short = good.clone();
    short.headers.retain(|(k, _)| k != "Sec-WebSocket-Key");
    short
        .headers
        .push(("Sec-WebSocket-Key".into(), "c2hvcnQ=".into()));
    assert!(codex_handshake_key(&short).is_none());
}

#[test]
fn forwarded_headers_drop_handshake_credentials_and_nominated() {
    let headers: Vec<(String, String)> = [
        ("Host", "127.0.0.1:10100"),
        ("Upgrade", "websocket"),
        ("Connection", "Upgrade, x-private"),
        ("x-private", "1"),
        ("Sec-WebSocket-Key", KEY),
        ("Sec-WebSocket-Version", "13"),
        ("Sec-WebSocket-Extensions", "permessage-deflate"),
        ("Origin", "http://127.0.0.1"),
        ("Authorization", "Bearer codex"),
        ("x-api-key", "k"),
        ("Cookie", "c"),
        ("x-easyproxy-link-session", "n"),
        ("x-easyproxy-link-turn", "t"),
        ("thread-id", "thread-1"),
        ("Keep-Alive", "5"),
        ("Accept-Encoding", "gzip"),
        ("OpenAI-Beta", "responses_websockets=2026"),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let out = forward_upgrade_headers(&headers).unwrap();
    let names: Vec<&str> = out.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(names, vec!["thread-id", "OpenAI-Beta"]);
    let mut dup_host = headers.clone();
    dup_host.push(("Host".into(), "x".into()));
    assert!(forward_upgrade_headers(&dup_host).is_none());
    assert!(forward_upgrade_headers(&[("x".into(), "a\r\nb".into())]).is_none());
}

#[test]
fn home_101_validation() {
    let ok = |extra: &[(&str, &str)], omit: &str| {
        let mut headers: Vec<(String, String)> = vec![
            ("Upgrade".into(), "websocket".into()),
            ("Connection".into(), "Upgrade".into()),
            ("Sec-WebSocket-Accept".into(), websocket_accept(KEY)),
        ];
        headers.retain(|(k, _)| k != omit);
        headers.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        valid_home_upgrade(
            &HttpResponseHead {
                status: 101,
                reason: "Switching Protocols".into(),
                headers,
            },
            KEY,
        )
    };
    assert!(ok(&[], ""));
    assert!(!ok(&[], "Upgrade"));
    assert!(!ok(&[], "Connection"));
    assert!(!ok(&[], "Sec-WebSocket-Accept"));
    assert!(!ok(
        &[("Sec-WebSocket-Extensions", "permessage-deflate")],
        ""
    ));
    assert!(!ok(&[("Sec-WebSocket-Protocol", "x")], ""));
    let wrong = HttpResponseHead {
        status: 101,
        reason: String::new(),
        headers: vec![
            ("Upgrade".into(), "websocket".into()),
            ("Connection".into(), "Upgrade".into()),
            ("Sec-WebSocket-Accept".into(), websocket_accept("other")),
        ],
    };
    assert!(!valid_home_upgrade(&wrong, KEY));
    let plain = HttpResponseHead {
        status: 200,
        reason: String::new(),
        headers: vec![],
    };
    assert!(!valid_home_upgrade(&plain, KEY));
}

#[test]
fn relayed_close_codes() {
    assert_eq!(relay_code(Some(4401)), 4401);
    assert_eq!(relay_code(Some(1012)), 1012);
    assert_eq!(relay_code(None), 1011);
    assert_eq!(relay_code(Some(1006)), 1011);
}

/// A Home that takes one byte per write call while time passes.
struct Trickle {
    clock: std::rc::Rc<std::cell::Cell<u64>>,
    timeouts: Vec<Duration>,
    written: usize,
}

impl Write for Trickle {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.clock.set(self.clock.get() + 1);
        self.written += 1;
        Ok(buf.len().min(1))
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl crate::relay::TimedWrite for Trickle {
    fn set_write_timeout_left(&mut self, left: Duration) -> std::io::Result<()> {
        self.timeouts.push(left);
        Ok(())
    }
}

#[test]
fn a_setup_write_ends_at_the_absolute_deadline_however_the_home_drains() {
    let base = Instant::now();
    let clock = std::rc::Rc::new(std::cell::Cell::new(0u64));
    let mut home = Trickle {
        clock: std::rc::Rc::clone(&clock),
        timeouts: Vec::new(),
        written: 0,
    };
    let now = || base + Duration::from_secs(clock.get());
    let err = crate::relay::write_all_before(
        &mut home,
        &[b'h'; 20],
        base + Duration::from_secs(8),
        Duration::from_secs(30),
        &now,
    )
    .unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
    assert_eq!(home.written, 8, "no write starts after the deadline");
    let expected: Vec<Duration> = (1..=8).rev().map(Duration::from_secs).collect();
    assert_eq!(
        home.timeouts, expected,
        "each write gets only the time left"
    );
    // The per-call cap still applies when the deadline is far away.
    clock.set(0);
    home.timeouts.clear();
    crate::relay::write_all_before(
        &mut home,
        b"ok",
        base + Duration::from_secs(600),
        Duration::from_secs(10),
        &now,
    )
    .unwrap();
    assert_eq!(home.timeouts, vec![Duration::from_secs(10); 2]);
}

// ---- relay tests: a mock Home and a Codex-shaped client on real loopback sockets, in process ----

use crate::http_wire::read_request_head;
use crate::link_ws_advert::ws_state_proof;
use crate::platform::SecretBytes;
use crate::relay_auth::{compute_relay_proof, token_fingerprint_hex};
use std::net::{SocketAddr, TcpListener};
use std::sync::mpsc;

// One lock with the advertisement tests: both update the process-wide advertisement table.
use crate::link_ws_advert::TEST_LOCK as SERIAL;
pub(super) static FAIL_SPAWN: AtomicBool = AtomicBool::new(false);
pub(super) static FAIL_101: AtomicBool = AtomicBool::new(false);
static BEFORE_START: Mutex<Option<fn()>> = Mutex::new(None);
static BEFORE_101: Mutex<Option<fn()>> = Mutex::new(None);
/// Armed by a test: the next claiming terminal caller reports here, then waits for the release.
static CLAIM_GATE: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>> = Mutex::new(None);
/// Armed by a test: the next data write reports here once it holds its leg's write lock and has passed its
/// upgraded and closing checks, just before its bytes are written.
static DATA_LOCKED: Mutex<Option<mpsc::Sender<()>>> = Mutex::new(None);

pub(super) fn before_start() {
    let hook = *lock(&BEFORE_START);
    if let Some(f) = hook {
        f();
    }
}

pub(super) fn before_101() {
    let hook = *lock(&BEFORE_101);
    if let Some(f) = hook {
        f();
    }
}

/// The claim a stop makes on each registered socket (without the reaper drain that follows it in
/// stop_all), run on the worker just before its local 101.
fn stop_claims_before_the_101() {
    let (m, _) = registry();
    lock(m).stopping = true;
    let shared = only_socket();
    terminate(
        &shared,
        CloseAction::Frame(1001, "link websocket stopping".into()),
        CloseAction::Frame(1001, String::new()),
    );
}

#[test]
fn a_stop_claim_before_the_local_101_leaves_it_unwritten_and_codex_gets_no_frame() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    *lock(&BEFORE_101) = Some(stop_claims_before_the_101);
    let s = session(home_port, test_limits(), "", &[]);
    *lock(&BEFORE_101) = None;
    // No frame precedes the 101: with only the claim, Codex's connection is intact and gets the 426.
    assert_eq!(
        s.status, 426,
        "Codex gets an HTTP answer, never a close frame first"
    );
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Stopping));
    let mut home = homes.recv().unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1001), String::new())]
    );
    wait_all_released();
    reset_registry();
}

static REAL_STOP: Mutex<Option<thread::JoinHandle<()>>> = Mutex::new(None);

/// The real stop_all, from another thread, once it has claimed this socket (before the worker's 101).
fn real_stop_before_the_101() {
    let shared = only_socket();
    *lock(&REAL_STOP) = Some(thread::spawn(stop_all));
    let mut st = lock(&shared.state);
    while st.lifecycle == Lifecycle::Registered {
        st = shared.cv.wait(st).unwrap_or_else(|e| e.into_inner());
    }
}

#[test]
fn a_real_stop_before_the_local_101_gives_codex_the_426_at_best_and_never_a_frame_or_a_hang() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, _homes) = mock_home(HomeMode::Advertise);
    *lock(&BEFORE_101) = Some(real_stop_before_the_101);
    let s = session(home_port, test_limits(), "", &[]);
    *lock(&BEFORE_101) = None;
    // The stop also shuts Codex's connection down, so the 426 is best effort: an HTTP 426 or nothing.
    assert!(
        s.status == 426 || (s.status == 0 && s.response.is_empty()),
        "status {} {}",
        s.status,
        s.response
    );
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Stopping));
    lock(&REAL_STOP).take().unwrap().join().unwrap();
    wait_all_released();
    reset_registry();
}

/// Armed by a test: the reader of this leg panics on its next text message.
pub(super) static PANIC_IN: Mutex<Option<Leg>> = Mutex::new(None);

pub(super) fn maybe_panic(leg: Leg) {
    let armed = {
        let mut slot = lock(&PANIC_IN);
        if *slot == Some(leg) {
            slot.take()
        } else {
            None
        }
    };
    if armed.is_some() {
        panic!("panic injected by a test");
    }
}

#[test]
fn a_panic_in_the_worker_unregisters_the_socket_and_frees_its_slot() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    assert_eq!(s.status, 101);
    let mut home = homes.recv().unwrap();
    *lock(&PANIC_IN) = Some(Leg::Codex);
    s.codex.write_all(&client_frame(1, b"boom")).unwrap();
    assert!(s.worker.join().is_err(), "the worker panicked");
    assert!(
        lock(&registry().0).sockets.is_empty(),
        "the socket was unregistered on unwind"
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![]
    );
    wait_all_released();
}

#[test]
fn a_panic_in_the_home_reader_ends_the_socket_and_the_worker_returns() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    assert_eq!(s.status, 101);
    let mut home = homes.recv().unwrap();
    *lock(&PANIC_IN) = Some(Leg::Home);
    home.stream.write_all(&server_frame(1, b"boom")).unwrap();
    assert!(
        s.worker.join().unwrap().is_ok(),
        "the worker ended instead of waiting for the spawned thread"
    );
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![]
    );
    wait_all_released();
}

pub(super) fn after_claim() {
    let gate = lock(&CLAIM_GATE).take();
    if let Some((reached, release)) = gate {
        let _ = reached.send(());
        let _ = release.recv();
    }
}

pub(super) fn data_locked() {
    if let Some(tx) = lock(&DATA_LOCKED).take() {
        let _ = tx.send(());
    }
}

/// The one registered socket (tests run one session at a time).
fn only_socket() -> Arc<SocketShared> {
    let (m, _) = registry();
    let r = lock(m);
    assert_eq!(r.sockets.len(), 1);
    r.sockets.values().next().cloned().unwrap()
}

fn reaper_holds(token: u64) -> bool {
    lock(&reaper().inner)
        .entries
        .iter()
        .any(|(t, _, _)| *t == token)
}

const TOKEN: &str = "epx-link-ws-test-token-0123456789";
const KEY_ID: &str = "ws-key";
const LINK_ID: &str = "lnk_0123456789abcdef";

fn reset_registry() {
    let (m, _) = registry();
    let mut r = lock(m);
    r.stopping = false;
}

fn wait_all_released() {
    let (m, cv) = registry();
    let mut r = lock(m);
    while r.open != 0 || r.setting_up != 0 {
        r = cv.wait(r).unwrap_or_else(|e| e.into_inner());
    }
}

fn test_limits() -> Limits {
    Limits {
        setup: Duration::from_secs(3),
        close_bound: Duration::from_millis(300),
        ..LIMITS
    }
}

#[derive(Clone, Copy, PartialEq)]
enum HomeMode {
    Advertise,
    Silent,
    Refuse,
    WrongAccept,
    Hold,
}

struct HomeSide {
    stream: TcpStream,
    request: HttpRequestHead,
    leftover: Vec<u8>,
}

/// A mock Home: relay-auth v2 on each connection, then an upgrade on the same connection.
fn mock_home(mode: HomeMode) -> (u16, mpsc::Receiver<HomeSide>) {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(stream) = conn else { return };
            cap_loopback_buffers(&stream);
            let tx = tx.clone();
            thread::spawn(move || home_connection(stream, mode, tx));
        }
    });
    (port, rx)
}

fn home_connection(stream: TcpStream, mode: HomeMode, tx: mpsc::Sender<HomeSide>) {
    let fp = token_fingerprint_hex(TOKEN);
    let mut writer = stream.try_clone().unwrap();
    let mut reader = BufReader::new(stream);
    let Ok(pre) = read_request_head(&mut reader) else {
        return;
    };
    let param = |name: &str| {
        pre.query
            .split('&')
            .find_map(|kv| kv.strip_prefix(&format!("{name}=")))
            .unwrap_or("")
            .to_owned()
    };
    let nonce = param("nonce");
    if compute_relay_proof(&fp, "caller", KEY_ID, LINK_ID, &nonce).as_deref()
        != Some(param("proof").as_str())
    {
        let _ = writer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
        return;
    }
    let mut answer = format!(
        "HTTP/1.1 204 No Content\r\nx-easyproxy-link-proof: {}\r\n",
        compute_relay_proof(&fp, "listener", KEY_ID, LINK_ID, &nonce).unwrap()
    );
    if mode != HomeMode::Silent {
        answer.push_str(&format!(
            "x-easyproxy-link-ws-state: on\r\nx-easyproxy-link-ws-proof: {}\r\n",
            ws_state_proof(&fp, KEY_ID, LINK_ID, &nonce).unwrap()
        ));
    }
    answer.push_str("\r\n");
    writer.write_all(answer.as_bytes()).unwrap();
    let Ok(up) = read_request_head(&mut reader) else {
        return;
    };
    let key = up
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("sec-websocket-key"))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    match mode {
        HomeMode::Refuse => {
            let _ = writer.write_all(b"HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n");
            return;
        }
        HomeMode::Hold => {
            let leftover = reader.buffer().to_vec();
            let _ = tx.send(HomeSide {
                stream: writer,
                request: up,
                leftover,
            });
            return;
        }
        _ => {}
    }
    let accept = if mode == HomeMode::WrongAccept {
        websocket_accept("other")
    } else {
        websocket_accept(&key)
    };
    writer.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes()).unwrap();
    let leftover = reader.buffer().to_vec();
    let _ = tx.send(HomeSide {
        stream: writer,
        request: up,
        leftover,
    });
}

fn creds() -> RelayCredentials {
    RelayCredentials {
        api_key_id: KEY_ID.into(),
        link_id: LINK_ID.into(),
        token_fingerprint: token_fingerprint_hex(TOKEN),
        raw_token: SecretBytes::new(TOKEN.as_bytes().to_vec()),
    }
}

/// Reads frames off a raw socket (either role) until `count` events arrived or the connection ended.
fn read_events(
    stream: &mut TcpStream,
    role: Role,
    leftover: &[u8],
    count: usize,
) -> Vec<FrameEvent> {
    let mut reader = FrameReader::new(role, 16 * MIB, 4096);
    let mut events = Vec::new();
    let _ = reader.push(leftover, &mut events);
    let mut buf = vec![0u8; 64 * KIB];
    while events.len() < count {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if reader.push(&buf[..n], &mut events).is_err() {
                    break;
                }
            }
        }
    }
    events
}

fn client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mask = [9, 8, 7, 6];
    let mut body = payload.to_vec();
    mask_in_place(&mut body, mask);
    [
        frame_header_bytes(opcode, payload.len(), Some(mask)).as_slice(),
        body.as_slice(),
    ]
    .concat()
}

fn server_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    [
        frame_header_bytes(opcode, payload.len(), None).as_slice(),
        payload,
    ]
    .concat()
}

struct Session {
    codex: TcpStream,
    codex_leftover: Vec<u8>,
    status: u16,
    response: String,
    worker: thread::JoinHandle<Result<(), Fallback>>,
}

/// A Child worker serving one upgrade, and Codex's connection to it. `first` is sent with the head.
fn session(home_port: u16, limits: Limits, extra: &str, first: &[u8]) -> Session {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
    let port = listener.local_addr().unwrap().port();
    let worker = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        cap_loopback_buffers(&stream);
        let mut writer = stream.try_clone().unwrap();
        let mut reader = BufReader::new(DeadlineStream::new(stream, None, Duration::from_secs(1)));
        let req = read_request_head(&mut reader).unwrap();
        let result = open(&mut reader, &mut writer, &req, home_port, creds(), limits);
        if result.is_err() {
            let _ = write_upgrade_required(&mut writer);
        }
        result
    });
    let mut codex = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).unwrap();
    cap_loopback_buffers(&codex);
    let head = format!(
        "GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {KEY}\r\nAuthorization: Bearer codex-own\r\nthread-id: thread-1\r\n{extra}\r\n"
    );
    codex.write_all(&[head.as_bytes(), first].concat()).unwrap();
    let mut reader = BufReader::new(codex.try_clone().unwrap());
    let Ok(resp) = read_response_head(&mut reader) else {
        // The Child ended the connection without an answer.
        return Session {
            codex,
            codex_leftover: Vec::new(),
            status: 0,
            response: String::new(),
            worker,
        };
    };
    let leftover = reader.buffer().to_vec();
    let response = resp
        .headers
        .iter()
        .map(|(k, v)| format!("{}: {v}", k.to_ascii_lowercase()))
        .collect::<Vec<_>>()
        .join("\n");
    Session {
        codex,
        codex_leftover: leftover,
        status: resp.status,
        response,
        worker,
    }
}

#[test]
fn relays_text_both_ways_with_the_link_key_and_the_coalesced_first_frame() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let first = client_frame(1, br#"{"type":"response.create"}"#);
    let mut s = session(home_port, test_limits(), "", &first);
    assert_eq!(s.status, 101);
    assert!(
        s.response
            .contains("x-codex-websocket-max-message-bytes: 8388608")
    );
    assert!(
        s.response
            .contains(&format!("sec-websocket-accept: {}", websocket_accept(KEY)))
    );
    let mut home = homes.recv().unwrap();
    let header = |n: &str| {
        home.request
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(n))
            .map(|(_, v)| v.clone())
    };
    assert_eq!(
        header("authorization").as_deref(),
        Some(format!("Bearer {TOKEN}").as_str())
    );
    assert_eq!(header("thread-id").as_deref(), Some("thread-1"));
    assert!(header("x-easyproxy-link-session").is_some());
    assert!(header("origin").is_none() && header("sec-websocket-extensions").is_none());
    let got = read_events(&mut home.stream, Role::FromClient, &home.leftover, 1);
    assert_eq!(
        got,
        vec![FrameEvent::Text(r#"{"type":"response.create"}"#.into())]
    );
    home.stream
        .write_all(&server_frame(1, b"from-home"))
        .unwrap();
    let back = read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1);
    assert_eq!(back, vec![FrameEvent::Text("from-home".into())]);
    s.codex
        .write_all(&client_frame(8, &close_payload(Some(1000), "")))
        .unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &[], 1),
        vec![FrameEvent::Close(Some(1000), String::new())]
    );
    home.stream
        .write_all(&server_frame(8, &close_payload(Some(1000), "")))
        .unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn a_failed_local_101_aborts_the_home_thread_and_cuts_the_home_connection() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    FAIL_101.store(true, Ordering::SeqCst);
    let s = session(home_port, test_limits(), "", &[]);
    assert_eq!(s.status, 0, "nothing is written after a failed 101");
    assert_eq!(s.worker.join().unwrap(), Ok(()));
    let mut home = homes.recv().unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![],
        "the Home connection ends without a close frame"
    );
    wait_all_released();
}

#[test]
fn a_close_claim_keeps_its_deadline_through_the_workers_cleanup() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    // A close bound that cannot fire during the test: only retirement can remove the entry.
    let limits = Limits {
        close_bound: Duration::from_secs(120),
        ..test_limits()
    };
    let s = session(home_port, limits, "", &[]);
    assert_eq!(s.status, 101);
    let home = homes.recv().unwrap();
    let shared = only_socket();
    let (reached_tx, reached) = mpsc::channel();
    let (release, release_rx) = mpsc::channel();
    *lock(&CLAIM_GATE) = Some((reached_tx, release_rx));
    let closer = {
        let shared = Arc::clone(&shared);
        thread::spawn(move || {
            terminate(
                &shared,
                CloseAction::Frame(1001, String::new()),
                CloseAction::Frame(1001, String::new()),
            );
        })
    };
    reached.recv().unwrap();
    // Between the claim and the first close write, both peers leave and the worker cleans up.
    home.stream.shutdown(Shutdown::Both).unwrap();
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    let token = {
        let st = lock(&shared.state);
        assert!(st.cleanup_done);
        assert_eq!(st.close_io, 1);
        st.close_token
            .expect("the claimed close keeps its deadline")
    };
    assert!(
        reaper_holds(token),
        "cleanup did not retire a claimed close entry"
    );
    release.send(()).unwrap();
    closer.join().unwrap();
    assert!(lock(&shared.state).close_token.is_none());
    assert!(
        !reaper_holds(token),
        "the last close caller retires the entry"
    );
    drop(shared);
    wait_all_released();
}

#[test]
fn a_close_behind_a_blocked_data_write_returns_at_the_close_deadline() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    // Default stall (300 s) and data (600 s) bounds: only the 300 ms close deadline can end this.
    let s = session(home_port, test_limits(), "", &[]);
    let _home = homes.recv().unwrap();
    let shared = only_socket();
    let (locked_tx, locked) = mpsc::channel();
    *lock(&DATA_LOCKED) = Some(locked_tx);
    let writer = {
        let shared = Arc::clone(&shared);
        // Codex never reads: 64 MiB cannot fit in the loopback buffers, so this write blocks.
        thread::spawn(move || write_frame(&shared, Leg::Codex, 1, vec![b'w'; 64 * MIB], Kind::Data))
    };
    locked.recv().unwrap();
    let started = Instant::now();
    terminate(
        &shared,
        CloseAction::Frame(1001, String::new()),
        CloseAction::Frame(1001, String::new()),
    );
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(30),
        "the close waited {elapsed:?} behind the data write"
    );
    assert!(writer.join().unwrap().is_err());
    assert!(s.worker.join().unwrap().is_ok());
    drop(s.codex);
    drop(shared);
    wait_all_released();
}

#[test]
fn maximum_messages_cross_in_both_directions_at_once() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let l = test_limits();
    let mut s = session(home_port, l, "", &[]);
    let mut home = homes.recv().unwrap();
    let up = "u".repeat(l.local_message);
    let down = "d".repeat(l.home_message);
    let mut codex_writer = s.codex.try_clone().unwrap();
    let up_frame = client_frame(1, up.as_bytes());
    let codex_send = thread::spawn(move || codex_writer.write_all(&up_frame).is_ok());
    let mut home_writer = home.stream.try_clone().unwrap();
    let down_frame = server_frame(1, down.as_bytes());
    let home_send = thread::spawn(move || home_writer.write_all(&down_frame).is_ok());
    let mut home_stream = home.stream.try_clone().unwrap();
    let leftover = std::mem::take(&mut home.leftover);
    let home_read =
        thread::spawn(move || read_events(&mut home_stream, Role::FromClient, &leftover, 1));
    let at_codex = read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1);
    let at_home = home_read.join().unwrap();
    assert!(codex_send.join().unwrap() && home_send.join().unwrap());
    assert_eq!(at_codex, vec![FrameEvent::Text(down)]);
    assert_eq!(at_home, vec![FrameEvent::Text(up)]);
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn pings_during_large_messages_get_whole_pongs_between_frames() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let home = homes.recv().unwrap();
    // Codex holds off reading while the Home sends large messages and Codex pings repeatedly.
    let mut home_writer = home.stream.try_clone().unwrap();
    let big = server_frame(1, &vec![b'm'; MIB]);
    let home_send = thread::spawn(move || {
        for _ in 0..3 {
            home_writer.write_all(&big).unwrap();
        }
    });
    let pings: Vec<u8> = (0..100u8).flat_map(|i| client_frame(9, &[i])).collect();
    s.codex.write_all(&pings).unwrap();
    let events = read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 103);
    home_send.join().unwrap();
    let texts: Vec<usize> = events
        .iter()
        .filter_map(|e| match e {
            FrameEvent::Text(t) => Some(t.len()),
            _ => None,
        })
        .collect();
    let pongs: Vec<Vec<u8>> = events
        .iter()
        .filter_map(|e| match e {
            FrameEvent::Pong(p) => Some(p.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(texts, vec![MIB; 3]);
    assert_eq!(pongs, (0..100u8).map(|i| vec![i]).collect::<Vec<_>>());
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn codex_lost_while_a_write_to_it_is_blocked_ends_both_legs() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    // Default write bounds: only Codex's departure can end this promptly.
    let s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    let (locked_tx, locked) = mpsc::channel();
    *lock(&DATA_LOCKED) = Some(locked_tx);
    let mut home_writer = home.stream.try_clone().unwrap();
    let flood = thread::spawn(move || {
        let message = server_frame(1, &vec![b'f'; MIB]);
        for _ in 0..64 {
            if home_writer.write_all(&message).is_err() {
                return;
            }
        }
    });
    locked.recv().unwrap();
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    let mut rest = vec![0u8; 64 * KIB];
    loop {
        match home.stream.read(&mut rest) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
    // The flood is this test's own writer and may be blocked on a socket the Child has already shut down;
    // shutting our end wakes it at once (otherwise it waits for the kernel to drop the orphaned connection).
    let _ = home.stream.shutdown(Shutdown::Both);
    let _ = flood.join();
    wait_all_released();
}

#[test]
fn stop_with_writes_blocked_both_ways_on_several_sockets_ends() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut sessions = Vec::new();
    let mut floods = Vec::new();
    for _ in 0..3 {
        // Default write bounds; neither peer reads, both send.
        let s = session(home_port, test_limits(), "", &[]);
        assert_eq!(s.status, 101);
        let home = homes.recv().unwrap();
        let mut codex_writer = s.codex.try_clone().unwrap();
        floods.push(thread::spawn(move || {
            let message = client_frame(1, &vec![b'c'; MIB]);
            for _ in 0..64 {
                if codex_writer.write_all(&message).is_err() {
                    return;
                }
            }
        }));
        let mut home_writer = home.stream.try_clone().unwrap();
        floods.push(thread::spawn(move || {
            let message = server_frame(1, &vec![b'h'; MIB]);
            for _ in 0..64 {
                if home_writer.write_all(&message).is_err() {
                    return;
                }
            }
        }));
        sessions.push((s, home));
    }
    let started = Instant::now();
    stop_all();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(30),
        "stop took {elapsed:?} with writes blocked"
    );
    for (s, home) in sessions {
        assert!(s.worker.join().unwrap().is_ok());
        // The floods are this test's own writers: shutting our ends wakes them at once.
        let _ = home.stream.shutdown(Shutdown::Both);
        let _ = s.codex.shutdown(Shutdown::Both);
    }
    for f in floods {
        let _ = f.join();
    }
    wait_all_released();
    reset_registry();
}

#[test]
fn a_home_that_does_not_advertise_refuses_or_answers_a_broken_101_gets_426() {
    let _serial = lock(&SERIAL);
    reset_registry();
    for (mode, why) in [
        (HomeMode::Silent, Fallback::NotAdvertised),
        (HomeMode::Refuse, Fallback::HomeRefused),
        (HomeMode::WrongAccept, Fallback::HomeRefused),
    ] {
        let (home_port, _homes) = mock_home(mode);
        let s = session(home_port, test_limits(), "", &[]);
        assert_eq!(s.status, 426);
        assert_eq!(s.worker.join().unwrap(), Err(why));
    }
    let s = session(1, test_limits(), "", &[]);
    assert_eq!(s.status, 426);
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Preflight));
    let (home_port, _homes) = mock_home(HomeMode::Advertise);
    let s = session(
        home_port,
        test_limits(),
        "Origin: http://127.0.0.1\r\n",
        &[],
    );
    assert_eq!(s.status, 426);
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Origin));
    wait_all_released();
}

#[test]
fn binary_closes_both_legs_with_1003() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    s.codex.write_all(&client_frame(2, &[1, 2, 3])).unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(
            Some(1003),
            "binary messages are not relayed".into()
        )]
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1003), String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn codex_close_without_status_and_codex_drop_reach_the_home_as_such() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    s.codex.write_all(&client_frame(8, &[])).unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(None, String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    // Codex gone without a close frame: the Home connection ends without one.
    let s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![]
    );
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn home_close_codes_are_relayed_and_a_dropped_home_is_1011() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    for code in [4401u16, 1012, 1013, 1014] {
        let mut s = session(home_port, test_limits(), "", &[]);
        let mut home = homes.recv().unwrap();
        home.stream
            .write_all(&server_frame(8, &close_payload(Some(code), "bye")))
            .unwrap();
        assert_eq!(
            read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
            vec![FrameEvent::Close(Some(code), "bye".into())]
        );
        assert_eq!(
            read_events(&mut home.stream, Role::FromClient, &[], 1),
            vec![FrameEvent::Close(Some(code), String::new())]
        );
        assert!(s.worker.join().unwrap().is_ok());
    }
    let mut s = session(home_port, test_limits(), "", &[]);
    let home = homes.recv().unwrap();
    home.stream.shutdown(Shutdown::Both).unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(
            Some(1011),
            "home connection ended".into()
        )]
    );
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn a_home_message_over_the_limit_closes_codex_1011_and_the_home_1009() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(
        home_port,
        Limits {
            home_message: 1024,
            ..test_limits()
        },
        "",
        &[],
    );
    let mut home = homes.recv().unwrap();
    home.stream
        .write_all(&server_frame(1, &[b'y'; 2048]))
        .unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(Some(1011), "home message refused".into())]
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1009), String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn caps_refuse_and_a_slot_returns_only_after_the_home_connection_closed() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let one = Limits {
        open_sockets: 1,
        ..test_limits()
    };
    let mut first = session(home_port, one, "", &[]);
    let mut home = homes.recv().unwrap();
    let second = session(home_port, one, "", &[]);
    assert_eq!(second.status, 426);
    assert_eq!(second.worker.join().unwrap(), Err(Fallback::Cap));
    // Codex closes; the Home never answers: the slot is held until the close bound shuts it down.
    first
        .codex
        .write_all(&client_frame(8, &close_payload(Some(1000), "")))
        .unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1000), String::new())]
    );
    let mut rest = [0u8; 16];
    assert_eq!(
        home.stream.read(&mut rest).unwrap_or(0),
        0,
        "the Child ends the Home connection at the close bound"
    );
    assert!(first.worker.join().unwrap().is_ok());
    wait_all_released();
    let mem = Limits {
        memory_budget: 0,
        ..test_limits()
    };
    let refused = session(home_port, mem, "", &[]);
    assert_eq!(refused.worker.join().unwrap(), Err(Fallback::Cap));
}

#[test]
fn the_setup_deadline_ends_a_held_upgrade() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Hold);
    let s = session(
        home_port,
        Limits {
            setup: Duration::from_millis(300),
            ..test_limits()
        },
        "",
        &[],
    );
    assert_eq!(s.status, 426);
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::HomeRefused));
    drop(homes);
    wait_all_released();
}

#[test]
fn stop_closes_open_sockets_with_1001_and_refuses_new_ones() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    stop_all();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(
            Some(1001),
            "link websocket stopping".into()
        )]
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1001), String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    let after = session(home_port, test_limits(), "", &[]);
    assert_eq!(after.worker.join().unwrap(), Err(Fallback::Cap));
    reset_registry();
}

#[test]
fn pings_are_answered_per_hop() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    home.stream.write_all(&server_frame(9, b"hp")).unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Pong(b"hp".to_vec())]
    );
    s.codex.write_all(&client_frame(9, b"cp")).unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Pong(b"cp".to_vec())]
    );
    home.stream.write_all(&server_frame(1, b"after")).unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &[], 1),
        vec![FrameEvent::Text("after".into())]
    );
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn a_codex_that_stops_reading_is_disconnected_by_the_write_bounds() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let limits = Limits {
        stall: Duration::from_millis(200),
        data_operation: Duration::from_millis(400),
        ..test_limits()
    };
    let s = session(home_port, limits, "", &[]);
    let home = homes.recv().unwrap();
    let mut writer = home.stream.try_clone().unwrap();
    let flood = thread::spawn(move || {
        let message = server_frame(1, &vec![b'z'; MIB]);
        for _ in 0..64 {
            if writer.write_all(&message).is_err() {
                return;
            }
        }
    });
    // Codex never reads: the write toward it stalls, the operation bound shuts both legs down.
    assert!(s.worker.join().unwrap().is_ok());
    // The flood is this test's own writer and may be blocked on a socket the Child has already shut down;
    // shutting our end wakes it at once (otherwise it waits for the kernel to drop the orphaned connection).
    let _ = home.stream.shutdown(Shutdown::Both);
    let _ = flood.join();
    drop(s.codex);
    wait_all_released();
}

#[test]
fn a_home_close_while_the_worker_is_blocked_writing_ends_within_the_close_bound() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    // The Home stops reading; Codex floods until the worker blocks writing to the Home.
    let mut codex_writer = s.codex.try_clone().unwrap();
    let flood = thread::spawn(move || {
        let message = client_frame(1, &vec![b'q'; MIB]);
        for _ in 0..64 {
            if codex_writer.write_all(&message).is_err() {
                return;
            }
        }
    });
    home.stream
        .write_all(&server_frame(8, &close_payload(Some(4000), "home")))
        .unwrap();
    let events = read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1);
    assert_eq!(events, vec![FrameEvent::Close(Some(4000), "home".into())]);
    assert!(s.worker.join().unwrap().is_ok());
    // The flood is this test's own writer and may be blocked on a socket the Child has already shut down;
    // shutting our end wakes it at once (otherwise it waits for the kernel to drop the orphaned connection).
    let _ = s.codex.shutdown(Shutdown::Both);
    let _ = flood.join();
    wait_all_released();
}

#[test]
fn a_stop_between_the_101_and_the_start_aborts_and_releases_the_home_thread() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    *lock(&BEFORE_START) = Some(stop_all_without_join);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    assert_eq!(s.status, 101);
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(
            Some(1001),
            "link websocket stopping".into()
        )]
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1001), String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    *lock(&BEFORE_START) = None;
    wait_all_released();
    reset_registry();
}

/// The registry half of stop_all (used inside the start hook, where joining the reaper would wait on this socket).
fn stop_all_without_join() {
    let (m, _) = registry();
    lock(m).stopping = true;
}

/// `stop_owned_daemon` (detach, restart, sync) waits 3 s for the port to close; the link WebSocket's share
/// of a stop must leave room for the listener to close and the process to exit.
const DETACH_WAIT: Duration = Duration::from_secs(3);

#[test]
fn a_stop_with_a_codex_that_does_not_read_ends_well_inside_detachs_wait() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    // The default limits: a 5 s close bound, 300 s stall, 600 s data operations.
    let s = session(home_port, LIMITS, "", &[]);
    assert_eq!(s.status, 101);
    let _home = homes.recv().unwrap();
    let shared = only_socket();
    let (locked_tx, locked) = mpsc::channel();
    *lock(&DATA_LOCKED) = Some(locked_tx);
    // Codex never reads; a large message holds Codex's write lock, so the stop's 1001 cannot be written.
    let writer = {
        let shared = Arc::clone(&shared);
        thread::spawn(move || write_frame(&shared, Leg::Codex, 1, vec![b's'; 64 * MIB], Kind::Data))
    };
    locked.recv().unwrap();
    drop(shared);
    let started = Instant::now();
    stop_all();
    let elapsed = started.elapsed();
    assert!(
        elapsed < DETACH_WAIT - Duration::from_secs(1),
        "stop took {elapsed:?}; detach gives up after {DETACH_WAIT:?}"
    );
    assert!(writer.join().unwrap().is_err());
    assert!(s.worker.join().unwrap().is_ok());
    drop(s.codex);
    wait_all_released();
    reset_registry();
}

#[cfg(windows)]
pub(super) fn cap_loopback_buffers(stream: &TcpStream) {
    use std::os::windows::io::AsRawSocket;
    #[link(name = "ws2_32")]
    unsafe extern "system" {
        fn setsockopt(
            s: std::os::windows::io::RawSocket,
            level: i32,
            optname: i32,
            optval: *const u8,
            optlen: i32,
        ) -> i32;
    }
    const SOL_SOCKET: i32 = 0xffff;
    const SO_SNDBUF: i32 = 0x1001;
    const SO_RCVBUF: i32 = 0x1002;
    let bytes: i32 = (64 * KIB) as i32;
    let ptr = std::ptr::from_ref(&bytes).cast::<u8>();
    let len = std::mem::size_of::<i32>() as i32;
    let raw = stream.as_raw_socket();
    // SAFETY: `raw` is a live `TcpStream` socket and `ptr` points to a valid `i32`.
    unsafe {
        let _ = setsockopt(raw, SOL_SOCKET, SO_SNDBUF, ptr, len);
        let _ = setsockopt(raw, SOL_SOCKET, SO_RCVBUF, ptr, len);
    }
}

#[cfg(not(windows))]
fn cap_loopback_buffers(_stream: &TcpStream) {}

#[test]
fn a_failed_thread_spawn_answers_426_and_closes_the_home_connection() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    FAIL_SPAWN.store(true, Ordering::SeqCst);
    let s = session(home_port, test_limits(), "", &[]);
    assert_eq!(s.status, 426);
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Unavailable));
    let mut home = homes.recv().unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![]
    );
    wait_all_released();
}
