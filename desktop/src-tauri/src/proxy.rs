//! Cleanroom loopback-only HTTP/1.1 management client replacing `reqwest`, `hmac`, `sha2`,
//! `base64`, and `uuid`.
//!
//! Only plain loopback HTTP to `127.0.0.1:<port>` is permitted: zero DNS resolution, zero TLS,
//! zero HTTP redirect following, and zero system/environment proxy resolution.

use crate::{
    auth::{Auth, RecordedRuntime},
    endpoint::ProxyEndpoint,
};
use epx_crypto_lite::{
    base64::encode_url_safe_no_pad, hmac::HmacSha256, random::fill_random_bytes, sha256::Sha256,
};
use serde_json::Value;
use std::{
    fmt,
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{timeout, timeout_at, Instant},
};

const DESKTOP_SNAPSHOT_PATH: &str = "/api/update/desktop-snapshot";
#[cfg(target_os = "macos")]
const ACCOUNT_SWITCH_BODY_LIMIT: usize = 1024;
#[cfg(target_os = "macos")]
const ACCOUNT_SWITCH_DIGEST_HEADER: &str = "x-easyproxy-account-switch-sha256";
const SNAPSHOT_DIGEST_HEADER: &str = "x-easyproxy-desktop-snapshot-sha256";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_RESPONSE_HEADER_BYTES: usize = 64 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StatusCode(pub u16);

impl StatusCode {
    pub const BAD_REQUEST: Self = Self(400);
    pub const UNAUTHORIZED: Self = Self(401);
    pub const NOT_FOUND: Self = Self(404);
    pub const CONFLICT: Self = Self(409);
    pub const PAYLOAD_TOO_LARGE: Self = Self(413);

    pub const fn as_u16(self) -> u16 {
        self.0
    }

    pub const fn is_success(self) -> bool {
        self.0 >= 200 && self.0 < 300
    }
}

impl fmt::Display for StatusCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Method(&'static str);

impl Method {
    pub const GET: Self = Self("GET");
    pub const PUT: Self = Self("PUT");
    const WRITE_SNAPSHOT: Self = Self("POST");

    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "method parser is exercised by transport unit tests"
        )
    )]
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, TransportError> {
        match bytes {
            b"GET" => Ok(Self::GET),
            b"PUT" => Ok(Self::PUT),
            b"POST" => Ok(Self::WRITE_SNAPSHOT),
            _ => Err(TransportError("unsupported method".to_owned())),
        }
    }
}

#[derive(Debug, Clone)]
pub struct TransportError(pub String);

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TransportError {}

#[derive(Clone, Debug)]
struct LocalRequest {
    method: Method,
    url: String,
    headers: Vec<(String, String)>,
    body: Option<Vec<u8>>,
}

impl LocalRequest {
    fn new(method: Method, url: String) -> Self {
        Self {
            method,
            url,
            headers: Vec::new(),
            body: None,
        }
    }

    fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    fn body(mut self, bytes: Vec<u8>) -> Self {
        self.body = Some(bytes);
        self
    }

    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "header lookup helper is used by transport unit tests"
        )
    )]
    fn header_value(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .rev()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

struct LocalResponse {
    status: StatusCode,
    body: Vec<u8>,
}

impl LocalResponse {
    fn status(&self) -> StatusCode {
        self.status
    }
}

/// Only the macOS native panel switches accounts; other builds carry none of this.
#[cfg(target_os = "macos")]
/// Which "set active account" route a native panel switch targets. The host chooses it from its
/// own provider sources; the panel only names a provider and an account, never a path or body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccountSwitchKind {
    /// `PUT /api/codex-auth/active` with `{accountId}`.
    Codex,
    /// `PUT /api/oauth/accounts/active` with `{provider, accountId}`.
    OAuth,
    /// `PUT /api/providers/keys/active` with `{name, id}`.
    ApiKey,
}

#[cfg(target_os = "macos")]
impl AccountSwitchKind {
    fn path(self) -> &'static str {
        match self {
            Self::Codex => "/api/codex-auth/active",
            Self::OAuth => "/api/oauth/accounts/active",
            Self::ApiKey => "/api/providers/keys/active",
        }
    }
}

/// Which instance answered, taken from the unauthenticated health body.
///
/// This is a discovery hint, not cryptographic proof of who holds the port. Management requests
/// carry a scoped capability keyed by the recorded runtime secret, never the reusable admin token.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeIdentity {
    pub pid: u32,
    pub port: u16,
}

/// The instance this client is bound to, and the binding it was bound under.
///
/// The generation moves every time the shell binds to a runtime. A request authorised under an
/// earlier binding is not authorised under this one, which is what stops an in-flight management
/// call from landing on a runtime the shell rebound to in between.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeBinding {
    pub identity: RuntimeIdentity,
    pub generation: u64,
}

#[derive(Clone)]
pub struct ProxyClient {
    user_agent: &'static str,
    endpoint: ProxyEndpoint,
    auth: Auth,
    binding: Arc<Mutex<Option<RuntimeBinding>>>,
    generations: Arc<Mutex<u64>>,
}

#[derive(Debug)]
pub enum ProxyError {
    Unreachable,
    Unauthorized,
    Http(StatusCode),
    Decode(TransportError),
    /// The listener answered, but not as the instance this client is bound to — a foreign service
    /// on the port, or a different process than the one the shell confirmed.
    Foreign,
}

impl ProxyError {
    /// Whether nothing is listening on the endpoint at all.
    ///
    /// This is the only error that says anything about the process behind the port. A timeout, an
    /// unauthorized reply or a body that will not parse all mean the listener answered or might
    /// still be there, and a stop that reads any of them as "gone" reports a drain that did not
    /// happen.
    pub fn is_unreachable(&self) -> bool {
        matches!(self, Self::Unreachable)
    }
}

/// Read the answering process's identity only when the body names this proxy and this port.
pub fn identity_from(body: &Value, addressed_port: u16) -> Option<RuntimeIdentity> {
    if body.get("service")?.as_str()? != "easyproxy" {
        return None;
    }
    let pid = u32::try_from(body.get("pid")?.as_u64()?).ok()?;
    let port = u16::try_from(body.get("port")?.as_u64()?).ok()?;
    if port != addressed_port {
        return None;
    }
    Some(RuntimeIdentity { pid, port })
}

impl ProxyClient {
    pub fn new(endpoint: ProxyEndpoint, auth: Auth) -> Result<Self, TransportError> {
        if endpoint.host != "127.0.0.1" {
            return Err(TransportError(format!(
                "refusing non-loopback endpoint host {}",
                endpoint.host
            )));
        }
        Ok(Self {
            user_agent: Auth::user_agent(),
            endpoint,
            auth,
            binding: Arc::new(Mutex::new(None)),
            generations: Arc::new(Mutex::new(0)),
        })
    }

    pub fn endpoint(&self) -> ProxyEndpoint {
        self.endpoint
    }

    fn slot<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
        lock.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Bind this client to an instance, and return the binding it is now on.
    pub fn bind(&self, identity: RuntimeIdentity) -> RuntimeBinding {
        let mut generations = Self::slot(&self.generations);
        *generations += 1;
        let binding = RuntimeBinding {
            identity,
            generation: *generations,
        };
        *Self::slot(&self.binding) = Some(binding);
        binding
    }

    pub fn binding(&self) -> Option<RuntimeBinding> {
        *Self::slot(&self.binding)
    }

    /// Ask the endpoint who it is, without sending anything secret.
    pub async fn identify(&self) -> Result<RuntimeIdentity, ProxyError> {
        let response = self.send(&Method::GET, "/healthz", None).await?;
        let body = decode(response).await?;
        identity_from(&body, self.endpoint.port).ok_or(ProxyError::Foreign)
    }

    pub async fn is_alive(&self) -> Result<Value, ProxyError> {
        self.get("/healthz").await
    }

    /// A health probe that cannot outlive the caller's deadline.
    ///
    /// The client's own timeout is per request and knows nothing about the budget the caller is
    /// working to. A probe started a moment before a deadline would otherwise overrun it by that
    /// whole timeout, which is how a stated 30-second startup ceiling quietly becomes 34.
    /// `None` means the deadline arrived first.
    pub async fn alive_within(&self, deadline: Instant) -> Option<Result<Value, ProxyError>> {
        timeout_at(deadline, self.is_alive()).await.ok()
    }

    pub async fn companion_settings(&self) -> Result<Value, ProxyError> {
        self.get("/api/companion/settings").await
    }

    pub async fn usage_summary(&self) -> Result<Value, ProxyError> {
        self.get("/api/usage?range=7d").await
    }

    pub async fn usage_today(&self) -> Result<Value, ProxyError> {
        self.get("/api/usage?range=today").await
    }

    pub async fn startup_health(&self) -> Result<Value, ProxyError> {
        self.get("/api/startup-health").await
    }

    pub async fn quotas(&self) -> Result<Value, ProxyError> {
        self.get("/api/provider-quotas").await
    }

    pub async fn timeline(&self, query: &str) -> Result<Value, ProxyError> {
        self.get(&format!("/api/usage/timeline?{query}")).await
    }

    pub async fn get(&self, path: &str) -> Result<Value, ProxyError> {
        self.request(Method::GET, path).await
    }

    /// Publish only these exact display-state bytes, without exposing the reusable admin token.
    pub async fn post_desktop_snapshot(&self, body: &Value) -> Result<(), ProxyError> {
        let body =
            serde_json::to_vec(body).map_err(|_| ProxyError::Http(StatusCode::BAD_REQUEST))?;
        if body.len() > 1024 {
            return Err(ProxyError::Http(StatusCode::PAYLOAD_TOO_LARGE));
        }
        let recorded = self.authorised_runtime()?;
        let headers =
            CapabilityHeaders::mint_snapshot(&recorded, &body).ok_or(ProxyError::Unauthorized)?;
        // Serialize once: the bytes hashed by mint_snapshot are the exact bytes sent on the wire.
        let request = LocalRequest::new(
            Method::WRITE_SNAPSHOT,
            self.endpoint.url(DESKTOP_SNAPSHOT_PATH),
        )
        .header("content-type", "application/json")
        .body(body);
        let response = self.dispatch(headers.apply(request)).await?;
        let _ = decode(response).await?;
        Ok(())
    }

    async fn request(&self, method: Method, path: &str) -> Result<Value, ProxyError> {
        let response = self.send(&method, path, None).await?;
        if response.status() == StatusCode::UNAUTHORIZED {
            let signed = signed_target(&self.endpoint.url(path)).ok_or(ProxyError::Unauthorized)?;
            let headers = self.authorised_capability(&method, &signed)?;
            let response = self.send(&method, path, Some(headers)).await?;
            return decode(response).await;
        }
        decode(response).await
    }

    #[cfg(target_os = "macos")]
    /// Switch a provider's active account through its existing management route, signed by a
    /// single-use grant bound to this exact body. The grant cannot authorize any other request.
    pub async fn put_account_switch(
        &self,
        kind: AccountSwitchKind,
        body: &Value,
    ) -> Result<Value, ProxyError> {
        let body =
            serde_json::to_vec(body).map_err(|_| ProxyError::Http(StatusCode::BAD_REQUEST))?;
        if body.len() > ACCOUNT_SWITCH_BODY_LIMIT {
            return Err(ProxyError::Http(StatusCode::PAYLOAD_TOO_LARGE));
        }
        let recorded = self.authorised_runtime()?;
        let headers = CapabilityHeaders::mint_account_switch(&recorded, kind, &body)
            .ok_or(ProxyError::Unauthorized)?;
        // Serialize once: the bytes hashed by mint_account_switch are the exact bytes sent.
        let request = LocalRequest::new(Method::PUT, self.endpoint.url(kind.path()))
            .header("content-type", "application/json")
            .body(body);
        let response = self.dispatch(headers.apply(request)).await?;
        decode(response).await
    }

    /// Mint one read grant, preserving the existing v1 method/path/query contract.
    fn authorised_capability(
        &self,
        method: &Method,
        path: &str,
    ) -> Result<CapabilityHeaders, ProxyError> {
        let recorded = self.authorised_runtime()?;
        CapabilityHeaders::mint(&recorded, method, path).ok_or(ProxyError::Unauthorized)
    }

    /// Re-confirm the recorded runtime for both read and snapshot grants.
    fn authorised_runtime(&self) -> Result<RecordedRuntime, ProxyError> {
        let Some(binding) = self.binding() else {
            return Err(ProxyError::Unauthorized);
        };
        let recorded = self
            .auth
            .runtime_identity()
            .ok_or(ProxyError::Unauthorized)?;
        if recorded.port != self.endpoint.port {
            return Err(ProxyError::Unauthorized);
        }
        if recorded.pid != binding.identity.pid || recorded.port != binding.identity.port {
            return Err(ProxyError::Foreign);
        }
        if self.binding() != Some(binding) {
            return Err(ProxyError::Foreign);
        }
        Ok(recorded)
    }

    async fn send(
        &self,
        method: &Method,
        path: &str,
        capability: Option<CapabilityHeaders>,
    ) -> Result<LocalResponse, ProxyError> {
        let mut request = LocalRequest::new(*method, self.endpoint.url(path));
        if let Some(headers) = capability {
            request = headers.apply(request);
        }
        self.dispatch(request).await
    }

    async fn dispatch(&self, request: LocalRequest) -> Result<LocalResponse, ProxyError> {
        if self.endpoint.host != "127.0.0.1" {
            return Err(ProxyError::Decode(TransportError(
                "refusing non-loopback endpoint".to_owned(),
            )));
        }
        let parsed = tauri::Url::parse(&request.url)
            .map_err(|error| ProxyError::Decode(TransportError(format!("invalid URL: {error}"))))?;
        if parsed.scheme() != "http"
            || parsed.host_str() != Some("127.0.0.1")
            || parsed.port_or_known_default() != Some(self.endpoint.port)
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(ProxyError::Decode(TransportError(
                "request URL leaves bound loopback endpoint".to_owned(),
            )));
        }
        let target = signed_target(&request.url).ok_or_else(|| {
            ProxyError::Decode(TransportError("missing loopback target".to_owned()))
        })?;
        validate_wire_target(&target)?;
        for (name, value) in &request.headers {
            validate_header_name(name)?;
            validate_wire_token(value)?;
        }

        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, self.endpoint.port));
        let wire = build_http_request(&request, &target, self.endpoint.port, self.user_agent);

        timeout(REQUEST_TIMEOUT, async move {
            let mut stream = TcpStream::connect(addr)
                .await
                .map_err(|_| ProxyError::Unreachable)?;
            let _ = stream.set_nodelay(true);
            stream
                .write_all(&wire)
                .await
                .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))?;
            stream
                .flush()
                .await
                .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))?;
            read_http_response(&mut stream).await
        })
        .await
        .map_err(|_| ProxyError::Decode(TransportError("loopback request timed out".to_owned())))?
    }
}

fn validate_wire_token(value: &str) -> Result<(), ProxyError> {
    if value
        .bytes()
        .any(|b| !b.is_ascii() || b < 0x20 || b == 0x7f)
    {
        return Err(ProxyError::Decode(TransportError(
            "HTTP wire token contains control character".to_owned(),
        )));
    }
    Ok(())
}

fn validate_wire_target(target: &str) -> Result<(), ProxyError> {
    if !target.starts_with('/')
        || target
            .bytes()
            .any(|b| !b.is_ascii() || b <= 0x20 || b == 0x7f)
    {
        return Err(ProxyError::Decode(TransportError(
            "HTTP request target contains invalid character".to_owned(),
        )));
    }
    Ok(())
}

fn validate_header_name(name: &str) -> Result<(), ProxyError> {
    let is_tchar = |b: u8| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#'
                    | b'$'
                    | b'%'
                    | b'&'
                    | b'\''
                    | b'*'
                    | b'+'
                    | b'-'
                    | b'.'
                    | b'^'
                    | b'_'
                    | b'`'
                    | b'|'
                    | b'~'
            )
    };
    if name.is_empty() || !name.bytes().all(is_tchar) {
        return Err(ProxyError::Decode(TransportError(
            "HTTP header name contains invalid character".to_owned(),
        )));
    }
    Ok(())
}

fn build_http_request(
    request: &LocalRequest,
    target: &str,
    port: u16,
    user_agent: &str,
) -> Vec<u8> {
    let mut head = format!(
        "{} {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUser-Agent: {user_agent}\r\nAccept: application/json\r\nConnection: close\r\n",
        request.method.0
    );
    for (name, value) in &request.headers {
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    if let Some(body) = &request.body {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("\r\n");
    let mut bytes = head.into_bytes();
    if let Some(body) = &request.body {
        bytes.extend_from_slice(body);
    }
    bytes
}

async fn read_http_response(stream: &mut TcpStream) -> Result<LocalResponse, ProxyError> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() >= MAX_RESPONSE_HEADER_BYTES {
            return Err(ProxyError::Decode(TransportError(
                "HTTP response headers exceeded 64 KiB cap".to_owned(),
            )));
        }
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))?;
        if n == 0 {
            return Err(ProxyError::Decode(TransportError(
                "unexpected EOF before HTTP response headers completed".to_owned(),
            )));
        }
        let next_len = buf.len().saturating_add(n);
        if next_len > MAX_RESPONSE_HEADER_BYTES {
            return Err(ProxyError::Decode(TransportError(
                "HTTP response headers exceeded 64 KiB cap".to_owned(),
            )));
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let head_bytes = &buf[..header_end];
    let head_str = std::str::from_utf8(head_bytes).map_err(|_| {
        ProxyError::Decode(TransportError(
            "HTTP response header is not UTF-8".to_owned(),
        ))
    })?;
    let (status, framing) = parse_response_head(head_str)?;
    let initial_body = buf[header_end + 4..].to_vec();

    let body = match framing {
        BodyFraming::None => Vec::new(),
        BodyFraming::ContentLength(expected) => {
            read_exact_bounded(stream, initial_body, expected).await?
        }
        BodyFraming::Chunked => read_chunked_bounded(stream, initial_body).await?,
        BodyFraming::UntilEof => read_eof_bounded(stream, initial_body).await?,
    };

    Ok(LocalResponse { status, body })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BodyFraming {
    None,
    ContentLength(usize),
    Chunked,
    UntilEof,
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_response_head(head: &str) -> Result<(StatusCode, BodyFraming), ProxyError> {
    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| ProxyError::Decode(TransportError("missing HTTP status line".to_owned())))?;
    let rest = status_line
        .strip_prefix("HTTP/1.1 ")
        .or_else(|| status_line.strip_prefix("HTTP/1.0 "))
        .ok_or_else(|| {
            ProxyError::Decode(TransportError("unsupported HTTP status line".to_owned()))
        })?;
    let code_str = rest.get(..3).ok_or_else(|| {
        ProxyError::Decode(TransportError("truncated HTTP status code".to_owned()))
    })?;
    let next_byte = rest.as_bytes().get(3).copied();
    if next_byte.is_some_and(|b| b != b' ') {
        return Err(ProxyError::Decode(TransportError(
            "invalid HTTP status separator".to_owned(),
        )));
    }
    if !code_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ProxyError::Decode(TransportError(
            "invalid HTTP status code".to_owned(),
        )));
    }
    let code: u16 = code_str
        .parse()
        .map_err(|_| ProxyError::Decode(TransportError("invalid HTTP status code".to_owned())))?;
    if !(100..=599).contains(&code) {
        return Err(ProxyError::Decode(TransportError(
            "HTTP status code out of range".to_owned(),
        )));
    }

    let mut content_length: Option<usize> = None;
    let mut has_chunked = false;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(ProxyError::Decode(TransportError(
                "malformed HTTP response header".to_owned(),
            )));
        };
        let name = name.trim();
        let value = value.trim();
        if name.eq_ignore_ascii_case("content-length") {
            if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ProxyError::Decode(TransportError(
                    "invalid Content-Length".to_owned(),
                )));
            }
            let parsed: usize = value.parse().map_err(|_| {
                ProxyError::Decode(TransportError("invalid Content-Length".to_owned()))
            })?;
            if parsed > MAX_RESPONSE_BODY_BYTES {
                return Err(ProxyError::Decode(TransportError(
                    "response Content-Length exceeds 16 MiB cap".to_owned(),
                )));
            }
            if content_length.is_some_and(|prev| prev != parsed) {
                return Err(ProxyError::Decode(TransportError(
                    "conflicting Content-Length headers".to_owned(),
                )));
            }
            content_length = Some(parsed);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            if !value.eq_ignore_ascii_case("chunked") {
                return Err(ProxyError::Decode(TransportError(
                    "unsupported Transfer-Encoding".to_owned(),
                )));
            }
            if has_chunked {
                return Err(ProxyError::Decode(TransportError(
                    "duplicate Transfer-Encoding header".to_owned(),
                )));
            }
            has_chunked = true;
        }
    }

    if has_chunked && content_length.is_some() {
        return Err(ProxyError::Decode(TransportError(
            "ambiguous Content-Length with Transfer-Encoding".to_owned(),
        )));
    }

    let framing = if matches!(code, 100..=199 | 204 | 304) {
        BodyFraming::None
    } else if has_chunked {
        BodyFraming::Chunked
    } else if let Some(len) = content_length {
        BodyFraming::ContentLength(len)
    } else {
        BodyFraming::UntilEof
    };

    Ok((StatusCode(code), framing))
}

async fn read_exact_bounded(
    stream: &mut TcpStream,
    mut body: Vec<u8>,
    expected: usize,
) -> Result<Vec<u8>, ProxyError> {
    if body.len() > expected {
        body.truncate(expected);
        return Ok(body);
    }
    body.reserve(expected.saturating_sub(body.len()).min(64 * 1024));
    let mut buf = [0u8; 8192];
    while body.len() < expected {
        let want = (expected - body.len()).min(buf.len());
        let n = stream
            .read(&mut buf[..want])
            .await
            .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))?;
        if n == 0 {
            return Err(ProxyError::Decode(TransportError(
                "unexpected EOF reading Content-Length body".to_owned(),
            )));
        }
        body.extend_from_slice(&buf[..n]);
    }
    Ok(body)
}

async fn read_eof_bounded(
    stream: &mut TcpStream,
    mut body: Vec<u8>,
) -> Result<Vec<u8>, ProxyError> {
    if body.len() > MAX_RESPONSE_BODY_BYTES {
        return Err(ProxyError::Decode(TransportError(
            "HTTP response body exceeded 16 MiB cap".to_owned(),
        )));
    }
    let mut chunk = [0u8; 8192];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))?;
        if n == 0 {
            break;
        }
        if body.len().saturating_add(n) > MAX_RESPONSE_BODY_BYTES {
            return Err(ProxyError::Decode(TransportError(
                "HTTP response body exceeded 16 MiB cap".to_owned(),
            )));
        }
        body.extend_from_slice(&chunk[..n]);
    }
    Ok(body)
}

async fn read_chunked_bounded(
    stream: &mut TcpStream,
    mut raw: Vec<u8>,
) -> Result<Vec<u8>, ProxyError> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    let mut scratch = [0u8; 4096];

    loop {
        let line_end = loop {
            if let Some(rel) = raw[cursor..].windows(2).position(|w| w == b"\r\n") {
                if rel > 1024 {
                    return Err(ProxyError::Decode(TransportError(
                        "HTTP chunk size line exceeded limit".to_owned(),
                    )));
                }
                break cursor + rel;
            }
            if raw.len() - cursor > 1024 {
                return Err(ProxyError::Decode(TransportError(
                    "HTTP chunk size line exceeded limit".to_owned(),
                )));
            }
            let n = stream
                .read(&mut scratch)
                .await
                .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))?;
            if n == 0 {
                return Err(ProxyError::Decode(TransportError(
                    "unexpected EOF in chunked header".to_owned(),
                )));
            }
            raw.extend_from_slice(&scratch[..n]);
        };

        let size_line = std::str::from_utf8(&raw[cursor..line_end]).map_err(|_| {
            ProxyError::Decode(TransportError("non-UTF-8 HTTP chunk size".to_owned()))
        })?;
        if !size_line.is_ascii() {
            return Err(ProxyError::Decode(TransportError(
                "non-ASCII HTTP chunk size".to_owned(),
            )));
        }
        let hex_part = size_line
            .split(';')
            .next()
            .unwrap_or("")
            .trim_end_matches([' ', '\t']);
        if hex_part.is_empty() || !hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(ProxyError::Decode(TransportError(
                "invalid HTTP chunk size".to_owned(),
            )));
        }
        let chunk_len = usize::from_str_radix(hex_part, 16).map_err(|_| {
            ProxyError::Decode(TransportError("invalid HTTP chunk size".to_owned()))
        })?;
        cursor = line_end + 2;

        if chunk_len == 0 {
            const MAX_TRAILER_BYTES: usize = 64 * 1024;
            let mut trailer_bytes = 0usize;
            loop {
                let trailer_end = loop {
                    if let Some(rel) = raw[cursor..].windows(2).position(|w| w == b"\r\n") {
                        if trailer_bytes.saturating_add(rel + 2) > MAX_TRAILER_BYTES {
                            return Err(ProxyError::Decode(TransportError(
                                "HTTP chunked trailer section exceeded limit".to_owned(),
                            )));
                        }
                        break cursor + rel;
                    }
                    if trailer_bytes.saturating_add(raw.len() - cursor) > MAX_TRAILER_BYTES {
                        return Err(ProxyError::Decode(TransportError(
                            "HTTP chunked trailer section exceeded limit".to_owned(),
                        )));
                    }
                    let n = stream
                        .read(&mut scratch)
                        .await
                        .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))?;
                    if n == 0 {
                        return Err(ProxyError::Decode(TransportError(
                            "unexpected EOF in HTTP chunked terminator".to_owned(),
                        )));
                    }
                    raw.extend_from_slice(&scratch[..n]);
                };
                if trailer_end == cursor {
                    return Ok(out);
                }
                let trailer_line =
                    std::str::from_utf8(&raw[cursor..trailer_end]).map_err(|_| {
                        ProxyError::Decode(TransportError("non-UTF-8 HTTP trailer".to_owned()))
                    })?;
                if !trailer_line.is_ascii()
                    || !trailer_line.contains(':')
                    || trailer_line
                        .bytes()
                        .any(|b| (b < 0x20 && b != b'\t') || b == 0x7f)
                {
                    return Err(ProxyError::Decode(TransportError(
                        "malformed HTTP chunked trailer".to_owned(),
                    )));
                }
                trailer_bytes = trailer_bytes.saturating_add((trailer_end - cursor) + 2);
                cursor = trailer_end + 2;
            }
        }
        if out.len().saturating_add(chunk_len) > MAX_RESPONSE_BODY_BYTES {
            return Err(ProxyError::Decode(TransportError(
                "chunked HTTP response exceeded 16 MiB cap".to_owned(),
            )));
        }

        let need_end = cursor
            .checked_add(chunk_len)
            .and_then(|v| v.checked_add(2))
            .ok_or_else(|| {
                ProxyError::Decode(TransportError("chunk length overflow".to_owned()))
            })?;
        while raw.len() < need_end {
            let n = stream
                .read(&mut scratch)
                .await
                .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))?;
            if n == 0 {
                return Err(ProxyError::Decode(TransportError(
                    "unexpected EOF inside HTTP chunk".to_owned(),
                )));
            }
            raw.extend_from_slice(&scratch[..n]);
        }

        if &raw[cursor + chunk_len..need_end] != b"\r\n" {
            return Err(ProxyError::Decode(TransportError(
                "missing CRLF after HTTP chunk".to_owned(),
            )));
        }
        out.extend_from_slice(&raw[cursor..cursor + chunk_len]);
        raw.drain(..need_end);
        cursor = 0;
    }
}

/// Encodes `application/x-www-form-urlencoded` key/value components matching `url::form_urlencoded`.
#[cfg(target_os = "macos")]
pub(crate) fn append_query_pair(out: &mut String, key: &str, value: &str) {
    if !out.is_empty() {
        out.push('&');
    }
    push_form_encoded(out, key);
    out.push('=');
    push_form_encoded(out, value);
}

#[cfg(target_os = "macos")]
fn push_form_encoded(out: &mut String, input: &str) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    for &b in input.as_bytes() {
        match b {
            b' ' => out.push('+'),
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => {
                out.push(b as char);
            }
            other => {
                out.push('%');
                out.push(HEX[(other >> 4) as usize] as char);
                out.push(HEX[(other & 0x0f) as usize] as char);
            }
        }
    }
}

/// A single-use read or body-bound snapshot grant, never a reusable management credential.
struct CapabilityHeaders {
    expected_pid: String,
    nonce: String,
    expires_at: String,
    capability: String,
    body_digest: Option<(&'static str, String)>,
}

impl CapabilityHeaders {
    /// Mint a GET grant using the unchanged local-management-read-v1 wire format.
    fn mint(recorded: &RecordedRuntime, method: &Method, path: &str) -> Option<Self> {
        if *method != Method::GET {
            return None;
        }
        let (nonce, expires_at) = fresh_capability_fields()?;
        Some(Self {
            expected_pid: recorded.pid.to_string(),
            capability: capability_mac(recorded, path, &nonce, expires_at)?,
            nonce,
            expires_at: expires_at.to_string(),
            body_digest: None,
        })
    }

    /// Mint only the bounded snapshot POST; its domain is distinct from every read grant.
    fn mint_snapshot(recorded: &RecordedRuntime, body: &[u8]) -> Option<Self> {
        if body.len() > 1024 {
            return None;
        }
        let (nonce, expires_at) = fresh_capability_fields()?;
        let body_digest = encode_url_safe_no_pad(&Sha256::digest(body));
        Some(Self {
            expected_pid: recorded.pid.to_string(),
            capability: snapshot_capability_mac(recorded, &nonce, expires_at, &body_digest)?,
            nonce,
            expires_at: expires_at.to_string(),
            body_digest: Some((SNAPSHOT_DIGEST_HEADER, body_digest)),
        })
    }

    #[cfg(target_os = "macos")]
    /// Mint only one account-switch PUT; its domain is distinct from read and snapshot grants.
    fn mint_account_switch(
        recorded: &RecordedRuntime,
        kind: AccountSwitchKind,
        body: &[u8],
    ) -> Option<Self> {
        if body.len() > ACCOUNT_SWITCH_BODY_LIMIT {
            return None;
        }
        let (nonce, expires_at) = fresh_capability_fields()?;
        let body_digest = encode_url_safe_no_pad(&Sha256::digest(body));
        Some(Self {
            expected_pid: recorded.pid.to_string(),
            capability: account_switch_capability_mac(
                recorded,
                kind,
                &nonce,
                expires_at,
                &body_digest,
            )?,
            nonce,
            expires_at: expires_at.to_string(),
            body_digest: Some((ACCOUNT_SWITCH_DIGEST_HEADER, body_digest)),
        })
    }

    /// Attach only scoped proof headers, shared by both transport paths.
    fn apply(self, request: LocalRequest) -> LocalRequest {
        let mut request = request
            .header("x-easyproxy-local-expected-pid", self.expected_pid)
            .header("x-easyproxy-local-nonce", self.nonce)
            .header("x-easyproxy-local-expires-at", self.expires_at)
            .header("x-easyproxy-local-capability", self.capability);
        if let Some((header, digest)) = self.body_digest {
            request = request.header(header, digest);
        }
        request
    }
}

/// Fresh randomness and a ten-second expiry for either scoped capability.
fn fresh_capability_fields() -> Option<(String, u64)> {
    let mut nonce_bytes = [0_u8; 32];
    fill_random_bytes(&mut nonce_bytes).ok()?;
    let expires_at = u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_millis(),
    )
    .ok()?
    .checked_add(10_000)?;
    Some((encode_url_safe_no_pad(&nonce_bytes), expires_at))
}

/// The signed half of a capability, split out so the wire format can be tested against a fixed
/// vector from the TypeScript implementation. `None` means the inputs cannot form a valid grant.
fn capability_mac(
    recorded: &RecordedRuntime,
    path: &str,
    nonce: &str,
    expires_at: u64,
) -> Option<String> {
    // The server keys the MAC with the Base64URL text's UTF-8 bytes, not the decoded secret.
    let mut mac = HmacSha256::new_from_slice(recorded.attestation_secret.as_bytes());
    mac.update(
        format!(
            "easyproxy-local-management-read-v1\n{nonce}\nGET\n{path}\n{}\n{}\n{expires_at}",
            recorded.pid, recorded.port
        )
        .as_bytes(),
    );
    Some(encode_url_safe_no_pad(&mac.finalize()))
}

/// The snapshot wire contract includes the exact body's SHA-256 digest.
fn snapshot_capability_mac(
    recorded: &RecordedRuntime,
    nonce: &str,
    expires_at: u64,
    body_digest: &str,
) -> Option<String> {
    let mut mac = HmacSha256::new_from_slice(recorded.attestation_secret.as_bytes());
    mac.update(
        format!(
            "easyproxy-local-desktop-snapshot-v1\n{nonce}\nPOST\n{DESKTOP_SNAPSHOT_PATH}\n{}\n{}\n{expires_at}\n{body_digest}",
            recorded.pid, recorded.port
        )
        .as_bytes(),
    );
    Some(encode_url_safe_no_pad(&mac.finalize()))
}

#[cfg(target_os = "macos")]
/// The account-switch wire contract binds the method, one of three constant paths, and the exact
/// body's SHA-256 digest (`src/lib/local-account-switch-capability.ts`).
fn account_switch_capability_mac(
    recorded: &RecordedRuntime,
    kind: AccountSwitchKind,
    nonce: &str,
    expires_at: u64,
    body_digest: &str,
) -> Option<String> {
    let mut mac = HmacSha256::new_from_slice(recorded.attestation_secret.as_bytes());
    mac.update(
        format!(
            "easyproxy-local-account-switch-v1\n{nonce}\nPUT\n{}\n{}\n{}\n{expires_at}\n{body_digest}",
            kind.path(),
            recorded.pid,
            recorded.port
        )
        .as_bytes(),
    );
    Some(encode_url_safe_no_pad(&mac.finalize()))
}

/// The request target the capability signs, derived from the parsed URL rather than the raw path
/// string. The server verifies `pathname + url.search`, which drops a bare `?` and keeps the
/// percent-encoding applied on the wire; signing the raw path would mismatch on both.
fn signed_target(url: &str) -> Option<String> {
    let url = tauri::Url::parse(url).ok()?;
    match url.query().filter(|query| !query.is_empty()) {
        Some(query) => Some(format!("{}?{query}", url.path())),
        None => Some(url.path().to_owned()),
    }
}

async fn decode(response: LocalResponse) -> Result<Value, ProxyError> {
    if response.status() == StatusCode::UNAUTHORIZED {
        return Err(ProxyError::Unauthorized);
    }
    if !response.status().is_success() {
        return Err(ProxyError::Http(response.status()));
    }
    serde_json::from_slice(&response.body)
        .map_err(|error| ProxyError::Decode(TransportError(error.to_string())))
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::{account_switch_capability_mac, AccountSwitchKind};
    use super::{
        build_http_request, capability_mac, identity_from, parse_response_head, signed_target,
        snapshot_capability_mac, BodyFraming, CapabilityHeaders, LocalRequest, Method, ProxyClient,
        ProxyError, RuntimeIdentity, StatusCode,
    };
    use crate::{
        auth::{Auth, RecordedRuntime},
        endpoint::ProxyEndpoint,
    };
    use serde_json::json;

    fn recorded_runtime() -> RecordedRuntime {
        RecordedRuntime {
            pid: 4242,
            port: 10100,
            attestation_secret: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc".into(), // nosemgrep: generic.secrets.security.detected-generic-secret.detected-generic-secret -- fixed test fixture, not a credential
        }
    }

    #[test]
    fn a_capability_matches_the_server_contract() {
        let headers =
            CapabilityHeaders::mint(&recorded_runtime(), &Method::GET, "/api/usage?range=7d")
                .expect("a mintable grant");
        assert_eq!(headers.expected_pid, "4242");
        assert_eq!(headers.nonce.len(), 43);
        assert_eq!(headers.capability.len(), 43);
        assert!(headers.expires_at.parse::<u64>().unwrap() > 0);
        let write = Method::from_bytes(b"POST").expect("a write method");
        assert!(CapabilityHeaders::mint(&recorded_runtime(), &write, "/api/usage").is_none());

        let capability = capability_mac(
            &recorded_runtime(),
            "/api/usage?range=7d",
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            1_700_000_010_000,
        )
        .expect("a signable grant");
        assert_eq!(capability, "tr4ByZogujLEdtka6ydHTetCFpEaCSr_Aod0GjmETmM");
        assert_eq!(
            capability_mac(
                &recorded_runtime(),
                "/api/system/memory",
                "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                1_700_000_010_000,
            )
            .as_deref(),
            Some("vkdOnEhklNCh-68hKA0FUV01cASZNyu8m7SiU_BNujA")
        );
    }

    #[test]
    fn a_snapshot_grant_binds_the_body_and_matches_the_server_contract() {
        let body = br#"{"sessionId":"test"}"#;
        let headers = CapabilityHeaders::mint_snapshot(&recorded_runtime(), body).unwrap();
        let digest = "5pREWDDMbj42QHj3DvVNrC54yVF7Vpd8cNj5c-z3rQ4";
        assert_eq!(
            headers
                .body_digest
                .as_ref()
                .map(|(_, digest)| digest.as_str()),
            Some(digest)
        );
        assert_eq!(headers.expected_pid, "4242");
        assert_eq!(
            snapshot_capability_mac(
                &recorded_runtime(),
                "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                1_700_000_010_000,
                digest,
            )
            .as_deref(),
            Some("TGxryR7sen6oAHAsP5m56_haCOZYMfwKxanapK32pU4")
        );
        assert!(CapabilityHeaders::mint_snapshot(&recorded_runtime(), &[0; 1025]).is_none());
        let request = headers
            .apply(LocalRequest::new(
                Method::WRITE_SNAPSHOT,
                "http://127.0.0.1:10100/api/update/desktop-snapshot".into(),
            ))
            .body(body.to_vec());
        assert!(request.header_value("x-easyproxy-api-key").is_none());
        assert!(request.header_value("authorization").is_none());
        assert_eq!(
            request.header_value("x-easyproxy-desktop-snapshot-sha256"),
            Some(digest)
        );
        assert_eq!(request.body.as_deref(), Some(body.as_slice()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_account_switch_grant_binds_route_and_body_and_matches_the_server_contract() {
        let nonce = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let vectors = [
            (
                AccountSwitchKind::Codex,
                r#"{"accountId":"acct-1"}"#,
                "TAvg-9rOZVklyLUY6FQ1afEc-hJ80OLD8qSKdKSrjh4",
                "lPZf41shiKTYO3_aZbV0x9gfwl71E-6RRouubEFVbxc",
            ),
            (
                AccountSwitchKind::OAuth,
                r#"{"provider":"anthropic","accountId":"acct-1"}"#,
                "AkfVPiY6XR2cClHqqApykOKZcdiTqwpkeVuBQDg3u5A",
                "z8X7kw274ssK4Jr0ICZnOnVnidnh9YDxvqXglb5YIP8",
            ),
            (
                AccountSwitchKind::ApiKey,
                r#"{"name":"xai","id":"key-1"}"#,
                "TwpvGp8TFleVkY5xRWSl_UMujQUbQMsk-P2oFvMvjjg",
                "kYgzYIQn1B0uhgWZa8yUS9_wEBdWeZHd1NhZaT-CSAc",
            ),
        ];
        for (kind, body, digest, mac) in vectors {
            let headers =
                CapabilityHeaders::mint_account_switch(&recorded_runtime(), kind, body.as_bytes())
                    .unwrap();
            assert_eq!(
                headers.body_digest,
                Some(("x-easyproxy-account-switch-sha256", digest.to_owned()))
            );
            assert_eq!(
                account_switch_capability_mac(
                    &recorded_runtime(),
                    kind,
                    nonce,
                    1_700_000_010_000,
                    digest
                )
                .as_deref(),
                Some(mac)
            );
        }
        assert_ne!(
            account_switch_capability_mac(
                &recorded_runtime(),
                AccountSwitchKind::Codex,
                nonce,
                1_700_000_010_000,
                "5pREWDDMbj42QHj3DvVNrC54yVF7Vpd8cNj5c-z3rQ4"
            ),
            snapshot_capability_mac(
                &recorded_runtime(),
                nonce,
                1_700_000_010_000,
                "5pREWDDMbj42QHj3DvVNrC54yVF7Vpd8cNj5c-z3rQ4"
            )
        );
        assert!(CapabilityHeaders::mint_account_switch(
            &recorded_runtime(),
            AccountSwitchKind::Codex,
            &[b' '; 1025]
        )
        .is_none());
        let body = br#"{"accountId":"acct-1"}"#;
        let request = CapabilityHeaders::mint_account_switch(
            &recorded_runtime(),
            AccountSwitchKind::Codex,
            body,
        )
        .unwrap()
        .apply(LocalRequest::new(
            Method::PUT,
            "http://127.0.0.1:10100/api/codex-auth/active".into(),
        ))
        .body(body.to_vec());
        assert!(request.header_value("x-easyproxy-api-key").is_none());
        assert!(request.header_value("authorization").is_none());
        assert!(request
            .header_value("x-easyproxy-desktop-snapshot-sha256")
            .is_none());
        assert_eq!(request.body.as_deref(), Some(body.as_slice()));
    }

    #[test]
    fn a_health_body_without_the_marker_is_not_this_proxy() {
        let body = json!({ "status": "ok", "pid": 42, "port": 10100 });
        assert!(identity_from(&body, 10100).is_none());
        let foreign = json!({ "service": "something-else", "pid": 42, "port": 10100 });
        assert!(identity_from(&foreign, 10100).is_none());
    }

    #[test]
    fn the_body_has_to_describe_the_listener_that_was_addressed() {
        let body = json!({ "service": "easyproxy", "pid": 42, "port": 10101 });
        assert!(identity_from(&body, 10100).is_none());
    }

    #[test]
    fn a_complete_body_identifies_the_instance() {
        let body = json!({ "service": "easyproxy", "version": "2.61.0", "pid": 42, "port": 10100 });
        assert_eq!(
            identity_from(&body, 10100),
            Some(RuntimeIdentity {
                pid: 42,
                port: 10100
            })
        );
    }

    #[test]
    fn a_body_missing_the_instance_facts_identifies_nothing() {
        assert!(identity_from(&json!({ "service": "easyproxy", "port": 10100 }), 10100).is_none());
        assert!(identity_from(&json!({ "service": "easyproxy", "pid": 42 }), 10100).is_none());
    }

    #[test]
    fn the_signed_target_matches_what_the_server_reconstructs() {
        assert_eq!(
            signed_target("http://127.0.0.1:10100/api/usage/timeline?").as_deref(),
            Some("/api/usage/timeline")
        );
        assert_eq!(
            signed_target("http://127.0.0.1:10100/api/usage/timeline?range=7d").as_deref(),
            Some("/api/usage/timeline?range=7d")
        );
        assert_eq!(
            signed_target("http://127.0.0.1:10100/api/usage/timeline?model=a b").as_deref(),
            Some("/api/usage/timeline?model=a%20b")
        );
        assert_eq!(signed_target("not a url"), None);
    }

    #[test]
    fn http_parser_rejects_smuggling_and_refuses_non_loopback_hosts() {
        assert!(ProxyClient::new(
            ProxyEndpoint {
                host: "example.com",
                port: 10100
            },
            Auth::new(std::path::PathBuf::from("/nonexistent"))
        )
        .is_err());

        let (status, framing) =
            parse_response_head("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n").unwrap();
        assert_eq!(status, StatusCode(200));
        assert_eq!(framing, BodyFraming::ContentLength(2));

        // Conflicting TE + CL rejected (RFC 9112 request/response smuggling guard).
        assert!(parse_response_head(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n"
        )
        .is_err());
        assert!(parse_response_head(
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 7\r\n"
        )
        .is_err());
        assert!(parse_response_head("HTTP/1.1 200 OK\r\nContent-Length: +5\r\n").is_err());
        assert!(parse_response_head(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n"
        )
        .is_err());

        let req = LocalRequest::new(Method::GET, "http://127.0.0.1:10100/healthz".into());
        let wire = String::from_utf8(build_http_request(
            &req,
            "/healthz",
            10100,
            "easyproxy-desktop/0.1",
        ))
        .unwrap();
        assert!(wire.starts_with("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:10100\r\n"));
        assert!(wire.contains("Connection: close\r\n"));
    }

    #[test]
    fn loopback_client_rejects_malformed_framing_and_injection() {
        tauri::async_runtime::block_on(async {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            use tokio::net::TcpListener;

            let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
                .await
                .unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                let cases = [
                    // 0: truncated final chunk without terminating CRLF
                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n".as_slice(),
                    // 1: plus-prefixed chunk size
                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n+5\r\nhello\r\n0\r\n\r\n".as_slice(),
                    // 2: valid chunked response with HTTP trailers + split terminator
                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n19\r\n{\"service\":\"easyproxy\",\"p\r\nf\r\nid\":9,\"port\":1}\r\n0\r\nX-Trailer: ok\r\n\r\n".as_slice(),
                    // 3: oversized Content-Length followed by early EOF
                    b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\nabc".as_slice(),
                ];
                for payload in cases {
                    let (mut sock, _) = listener.accept().await.unwrap();
                    let mut req = [0u8; 512];
                    let _ = sock.read(&mut req).await.unwrap();
                    sock.write_all(payload).await.unwrap();
                    let _ = sock.shutdown().await;
                }
            });

            let client = ProxyClient::new(
                ProxyEndpoint {
                    host: "127.0.0.1",
                    port,
                },
                Auth::new(std::path::PathBuf::from("/nonexistent")),
            )
            .unwrap();

            // 0: truncated 0\r\n must fail instead of returning Ok
            assert!(matches!(client.get("/a").await, Err(ProxyError::Decode(_))));
            // 1: +5 chunk size must fail
            assert!(matches!(client.get("/b").await, Err(ProxyError::Decode(_))));
            // 2: trailers + closing CRLF must succeed
            let ok = client.get("/c").await.unwrap();
            assert_eq!(ok["service"], "easyproxy");
            assert_eq!(ok["pid"], 9);
            assert_eq!(ok["port"], 1);
            // 3: oversized CL with early EOF must fail cleanly
            assert!(matches!(client.get("/d").await, Err(ProxyError::Decode(_))));

            // Injection & userinfo refusals happen before network connect.
            let bad_userinfo = LocalRequest::new(
                Method::GET,
                format!("http://user:pass@127.0.0.1:{port}/healthz"),
            );
            assert!(matches!(
                client.dispatch(bad_userinfo).await,
                Err(ProxyError::Decode(_))
            ));
            let mut bad_hdr =
                LocalRequest::new(Method::GET, format!("http://127.0.0.1:{port}/healthz"));
            bad_hdr.headers.push(("Bad: Header".into(), "x".into()));
            assert!(matches!(
                client.dispatch(bad_hdr).await,
                Err(ProxyError::Decode(_))
            ));

            server.await.unwrap();
        });
    }

    #[test]
    fn loopback_client_refuses_redirects_and_handles_chunked_and_connect_errors() {
        tauri::async_runtime::block_on(async {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            use tokio::net::TcpListener;

            let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
                .await
                .unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                for _ in 0..2 {
                    let (mut sock, _) = listener.accept().await.unwrap();
                    let mut req = [0u8; 1024];
                    let n = sock.read(&mut req).await.unwrap();
                    let req_str = String::from_utf8_lossy(&req[..n]);
                    if req_str.starts_with("GET /redirect ") {
                        sock.write_all(
                            b"HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\n\r\n",
                        )
                        .await
                        .unwrap();
                    } else {
                        let p1 = "{\"service\":\"easypr";
                        let p2 = "oxy\",\"pid\":42,\"port\":";
                        let p3 = format!("{port}}}");
                        let payload = format!(
                            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{p1}\r\n{:x}\r\n{p2}\r\n",
                            p1.len(),
                            p2.len(),
                        );
                        sock.write_all(payload.as_bytes()).await.unwrap();
                        let rest = format!("{:x}\r\n{p3}\r\n0\r\n\r\n", p3.len());
                        sock.write_all(rest.as_bytes()).await.unwrap();
                    }
                }
            });

            let client = ProxyClient::new(
                ProxyEndpoint {
                    host: "127.0.0.1",
                    port,
                },
                Auth::new(std::path::PathBuf::from("/nonexistent")),
            )
            .unwrap();

            match client.get("/redirect").await {
                Err(ProxyError::Http(StatusCode(302))) => {}
                other => panic!("expected 302 refusal without redirect, got {other:?}"),
            }

            let id = client.identify().await.unwrap();
            assert_eq!(id, RuntimeIdentity { pid: 42, port });
            server.await.unwrap();

            // Bound closed port -> Unreachable.
            let closed_listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
                .await
                .unwrap();
            let closed_port = closed_listener.local_addr().unwrap().port();
            drop(closed_listener);
            let closed_client = ProxyClient::new(
                ProxyEndpoint {
                    host: "127.0.0.1",
                    port: closed_port,
                },
                Auth::new(std::path::PathBuf::from("/nonexistent")),
            )
            .unwrap();
            assert!(matches!(
                closed_client.is_alive().await,
                Err(ProxyError::Unreachable)
            ));
        });
    }
}
