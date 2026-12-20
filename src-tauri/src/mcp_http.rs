//! Streamable HTTP MCP server (`terminalx mcp http`) for external agents.
//!
//! Exposes the full TerminalX MCP server over HTTP (MCP Streamable HTTP
//! transport) so external MCP clients that connect via URL (such as Grok,
//! Muse, web agents, or local HTTP tooling) can inspect and control TerminalX.
//!
//! Security defaults:
//! - Binds strictly to loopback (`127.0.0.1`) unless `allow_remote` is true.
//! - Requires `Authorization: Bearer <token>` verified in constant time.
//! - Rejects non-loopback or malformed `Origin` headers (fail-closed) to
//!   prevent DNS rebinding / CSRF.
//! - Limits request bodies to 4 MiB, caps JSON-RPC batches at 32 items, and
//!   bounds concurrent blocking tool calls with a semaphore.

use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use zeroize::Zeroizing;

use crate::mcp_server::{handle_json_value_with_mode, McpExposureMode, ToolExecutor};

pub const DEFAULT_HTTP_HOST: &str = "127.0.0.1";
pub const DEFAULT_HTTP_PORT: u16 = 7742;
pub const HTTP_TOKEN_ENV: &str = "TERMINALX_MCP_HTTP_TOKEN";
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_BATCH_SIZE: usize = 32;
const MAX_CONCURRENT_REQUESTS: usize = 16;
const MAX_TRACKED_SESSIONS: usize = 1024;
const SESSION_ID_HEADER: &str = "mcp-session-id";

#[derive(Debug, Clone)]
pub struct HttpMcpConfig {
    pub host: IpAddr,
    pub port: u16,
    pub allow_remote: bool,
    pub read_only: bool,
    pub token: Zeroizing<String>,
    pub token_file: Option<PathBuf>,
}

impl HttpMcpConfig {
    pub fn validate(&self) -> Result<()> {
        if !self.host.is_loopback() && !self.allow_remote {
            bail!(
                "Refusing to bind MCP HTTP server to non-loopback address {} without --allow-remote.",
                self.host
            );
        }
        if self.token.trim().len() < 16 {
            bail!("MCP HTTP bearer token must be at least 16 characters.");
        }
        Ok(())
    }

    pub fn addr(&self) -> SocketAddr {
        SocketAddr::new(self.host, self.port)
    }
}

/// Load a bearer token from the named environment variable, or load/mint a
/// persistent owner-only (`0600`) token file at `$TERMINALX_HOME/run/mcp-http.token`.
///
/// Refuses to follow symlinks or silently overwrite an insecure existing file:
/// if the token file already exists and fails `private_fs::read_secret` checks,
/// returns an error instead of truncating it.
pub fn resolve_or_mint_http_token(token_env: Option<&str>) -> Result<(Zeroizing<String>, Option<PathBuf>)> {
    let env_name = token_env.unwrap_or(HTTP_TOKEN_ENV);
    if let Ok(value) = std::env::var(env_name) {
        let trimmed = Zeroizing::new(value.trim().to_string());
        if !trimmed.is_empty() {
            return Ok((trimmed, None));
        }
    }
    let dir = crate::store::ensure_dir(crate::store::root()?.join("run"))?;
    crate::private_fs::verify_dir(&dir, "TerminalX run directory")?;
    let path = dir.join("mcp-http.token");
    match std::fs::symlink_metadata(&path) {
        Ok(_) => {
            let existing = crate::private_fs::read_secret(&path, 256, "MCP HTTP token")
                .with_context(|| {
                    format!(
                        "refusing to use or overwrite unsafe token file {}; remove it to mint a fresh private token",
                        path.display()
                    )
                })?;
            if existing.len() >= 32 {
                return Ok((existing, Some(path)));
            }
            bail!(
                "existing MCP HTTP token at {} is shorter than 32 characters; remove it to mint a fresh token",
                path.display()
            );
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(err).with_context(|| format!("inspect {}", path.display())),
    }
    let minted = Zeroizing::new(crate::hooks::mint_token());
    crate::store::write_atomic(&path, minted.as_bytes())
        .with_context(|| format!("write MCP HTTP token to {}", path.display()))?;
    Ok((minted, Some(path)))
}

struct AppState {
    executor: Arc<dyn ToolExecutor>,
    mode: McpExposureMode,
    token: Zeroizing<String>,
    allow_remote: bool,
    concurrency: Arc<Semaphore>,
    sessions: Mutex<HashSet<String>>,
}

impl AppState {
    fn register_session(&self, sid: String) -> String {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_TRACKED_SESSIONS {
            guard.clear();
        }
        guard.insert(sid.clone());
        sid
    }

    fn has_session(&self, sid: &str) -> bool {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(sid)
    }

    fn remove_session(&self, sid: &str) -> bool {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(sid)
    }
}

fn is_allowed_origin(origin: &str, allow_remote: bool) -> bool {
    if allow_remote {
        return true;
    }
    let Ok(parsed) = url::Url::parse(origin) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    match parsed.host() {
        Some(url::Host::Domain(host)) => {
            let lower = host.trim_end_matches('.').to_ascii_lowercase();
            lower == "localhost" || lower.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

fn check_auth_and_origin(headers: &HeaderMap, state: &AppState) -> Option<Response> {
    // Fail closed: inspect EVERY Origin header and reject non-UTF-8 or non-loopback origins.
    for raw_origin in headers.get_all(header::ORIGIN) {
        let allowed = raw_origin
            .to_str()
            .ok()
            .is_some_and(|origin| is_allowed_origin(origin, state.allow_remote));
        if !allowed {
            return Some(
                (
                    StatusCode::FORBIDDEN,
                    [(header::CONTENT_TYPE, "application/json")],
                    json!({ "error": "forbidden_origin", "message": "Cross-origin browser requests are not allowed." }).to_string(),
                )
                    .into_response(),
            );
        }
    }
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or_default();
    if !crate::hooks::token_matches(state.token.as_str(), bearer) {
        return Some(
            (
                StatusCode::UNAUTHORIZED,
                [
                    (header::CONTENT_TYPE, "application/json"),
                    (header::WWW_AUTHENTICATE, "Bearer realm=\"terminalx-mcp\""),
                ],
                json!({ "error": "unauthorized", "message": "Missing or invalid Bearer token." }).to_string(),
            )
                .into_response(),
        );
    }
    None
}

fn json_response(status: StatusCode, body: Value, session_id: Option<&str>) -> Response {
    let mut resp = (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response();
    if let Some(sid) = session_id {
        if let Ok(val) = HeaderValue::from_str(sid) {
            resp.headers_mut().insert(SESSION_ID_HEADER, val);
        }
    }
    resp
}

async fn handle_health() -> impl IntoResponse {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        json!({
            "ok": true,
            "server": crate::mcp_server::SERVER_NAME,
            "version": env!("CARGO_PKG_VERSION"),
            "transport": "streamable-http",
        })
        .to_string(),
    )
}

async fn handle_mcp_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(err) = check_auth_and_origin(&headers, &state) {
        return err;
    }
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST, DELETE")],
        "Use POST /mcp for JSON-RPC requests.",
    )
        .into_response()
}

async fn handle_mcp_delete(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(err) = check_auth_and_origin(&headers, &state) {
        return err;
    }
    let Some(sid) = headers
        .get(SESSION_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if state.remove_session(sid) {
        StatusCode::NO_CONTENT.into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    }
}

async fn handle_mcp_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(err) = check_auth_and_origin(&headers, &state) {
        return err;
    }
    if body.len() > MAX_BODY_BYTES {
        return json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": "Request payload exceeds 4 MiB limit." }
            }),
            None,
        );
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(err) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {err}") }
                }),
                None,
            );
        }
    };

    if let Value::Array(ref items) = parsed {
        if items.is_empty() {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32600, "message": "Invalid Request: empty batch" }
                }),
                None,
            );
        }
        if items.len() > MAX_BATCH_SIZE {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32600, "message": format!("Batch exceeds maximum size of {MAX_BATCH_SIZE} requests.") }
                }),
                None,
            );
        }
    }

    let incoming_sid = headers
        .get(SESSION_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let is_initialize = parsed.get("method").and_then(Value::as_str) == Some("initialize");

    // If the client sends an Mcp-Session-Id on a non-initialize call, verify it wasn't terminated.
    if !is_initialize {
        if let Some(ref sid) = incoming_sid {
            if !state.has_session(sid) {
                return json_response(
                    StatusCode::NOT_FOUND,
                    json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32000, "message": "Unknown or expired MCP session." }
                    }),
                    None,
                );
            }
        }
    }

    let response_sid = if is_initialize {
        Some(state.register_session(uuid::Uuid::new_v4().to_string()))
    } else {
        incoming_sid
    };

    let Ok(_permit) = state.concurrency.clone().try_acquire_owned() else {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32001, "message": "Too many concurrent MCP requests." }
            }),
            response_sid.as_deref(),
        );
    };

    let executor = Arc::clone(&state.executor);
    let mode = state.mode;

    let result = tokio::task::spawn_blocking(move || match parsed {
        Value::Array(items) => {
            let replies: Vec<Value> = items
                .into_iter()
                .filter_map(|item| handle_json_value_with_mode(executor.as_ref(), item, mode))
                .collect();
            if replies.is_empty() {
                None
            } else {
                Some(Value::Array(replies))
            }
        }
        single => handle_json_value_with_mode(executor.as_ref(), single, mode),
    })
    .await;

    match result {
        Ok(Some(payload)) => json_response(StatusCode::OK, payload, response_sid.as_deref()),
        Ok(None) => StatusCode::ACCEPTED.into_response(),
        Err(err) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32603, "message": format!("Internal server error: {err}") }
            }),
            response_sid.as_deref(),
        ),
    }
}

/// Build the Axum router for the Streamable HTTP MCP server.
pub fn router(executor: Arc<dyn ToolExecutor>, config: &HttpMcpConfig) -> Router {
    let state = Arc::new(AppState {
        executor,
        mode: McpExposureMode::Full {
            read_only: config.read_only,
        },
        token: config.token.clone(),
        allow_remote: config.allow_remote,
        concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS)),
        sessions: Mutex::new(HashSet::new()),
    });
    Router::new()
        .route("/health", get(handle_health))
        .route("/mcp", post(handle_mcp_post).get(handle_mcp_get).delete(handle_mcp_delete))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

/// Bind and serve the Streamable HTTP MCP server until shutdown.
pub fn serve_http_blocking(executor: Arc<dyn ToolExecutor>, config: HttpMcpConfig) -> Result<()> {
    config.validate()?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("create Tokio runtime for MCP HTTP server")?;
    rt.block_on(async move {
        let listener = tokio::net::TcpListener::bind(config.addr())
            .await
            .with_context(|| format!("bind MCP HTTP server to {}", config.addr()))?;
        let bound = listener.local_addr()?;
        eprintln!(
            "TerminalX MCP Streamable HTTP server listening on http://{bound}/mcp (mode: {})",
            if config.read_only { "full/read-only" } else { "full" }
        );
        if let Some(path) = &config.token_file {
            eprintln!("Bearer token file: {}", path.display());
        } else {
            eprintln!("Bearer token loaded from environment.");
        }
        axum::serve(listener, router(executor, &config))
            .await
            .context("serve MCP HTTP")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct StubExecutor {
        calls: Mutex<Vec<(String, Value)>>,
    }

    impl StubExecutor {
        fn new() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
            }
        }
    }

    impl ToolExecutor for StubExecutor {
        fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, crate::mcp_server::ToolError> {
            self.calls.lock().unwrap().push((name.to_string(), arguments.clone()));
            Ok(json!({ "tool": name, "args": arguments }))
        }
    }

    async fn raw_http(addr: SocketAddr, request: &str) -> (u16, String, String) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8(buf).unwrap();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        let status: u16 = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, head.to_string(), body.to_string())
    }

    fn post_req(path: &str, token: Option<&str>, extra_headers: &[(&str, &str)], body: &str) -> String {
        let mut req = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        if let Some(t) = token {
            req.push_str(&format!("Authorization: Bearer {t}\r\n"));
        }
        for (k, v) in extra_headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        req.push_str(body);
        req
    }

    #[test]
    fn config_rejects_non_loopback_without_allow_remote_and_short_tokens() {
        let bad_host = HttpMcpConfig {
            host: "0.0.0.0".parse().unwrap(),
            port: 7742,
            allow_remote: false,
            read_only: false,
            token: Zeroizing::new("0123456789abcdef0123456789abcdef".into()),
            token_file: None,
        };
        assert!(bad_host.validate().is_err());

        let short_token = HttpMcpConfig {
            host: "127.0.0.1".parse().unwrap(),
            port: 7742,
            allow_remote: false,
            read_only: false,
            token: Zeroizing::new("short".into()),
            token_file: None,
        };
        assert!(short_token.validate().is_err());
    }

    #[tokio::test]
    async fn streamable_http_enforces_auth_origin_batch_limit_sessions_and_serves_full_mcp() {
        let token = Zeroizing::new("test-bearer-token-0123456789abcdef".to_string());
        let cfg = HttpMcpConfig {
            host: "127.0.0.1".parse().unwrap(),
            port: 0,
            allow_remote: false,
            read_only: false,
            token: token.clone(),
            token_file: None,
        };
        let exec = Arc::new(StubExecutor::new());
        let app = router(exec.clone(), &cfg);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 1. Unauthenticated health check succeeds without leaking secrets.
        let (status, _, body) = raw_http(
            addr,
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status, 200);
        let health: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(health["ok"], true);
        assert_eq!(health["transport"], "streamable-http");

        // 2. Missing/wrong token is rejected with 401.
        let init_body = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}).to_string();
        let (status, _, _) = raw_http(addr, &post_req("/mcp", None, &[], &init_body)).await;
        assert_eq!(status, 401);
        let (status, _, _) = raw_http(addr, &post_req("/mcp", Some("wrong-token"), &[], &init_body)).await;
        assert_eq!(status, 401);

        // 3. Cross-origin (including second Origin header) is rejected with 403.
        let (status, _, _) = raw_http(
            addr,
            &post_req("/mcp", Some(token.as_str()), &[("Origin", "https://evil.example")], &init_body),
        )
        .await;
        assert_eq!(status, 403);
        let (status, _, _) = raw_http(
            addr,
            &post_req(
                "/mcp",
                Some(token.as_str()),
                &[("Origin", "http://localhost:3000"), ("Origin", "https://evil.example")],
                &init_body,
            ),
        )
        .await;
        assert_eq!(status, 403);

        // 4. Valid initialize returns 200 + Mcp-Session-Id + resources & tools capabilities.
        let (status, head, body) = raw_http(
            addr,
            &post_req("/mcp", Some(token.as_str()), &[("Origin", "http://localhost:3000")], &init_body),
        )
        .await;
        assert_eq!(status, 200);
        let sid = head
            .lines()
            .find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("mcp-session-id")).map(|(_, v)| v.trim().to_string()))
            .expect("Mcp-Session-Id header");
        let init_resp: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "terminalx");
        assert!(init_resp["result"]["capabilities"]["tools"].is_object());
        assert!(init_resp["result"]["capabilities"]["resources"].is_object());

        // 5. Notification returns 202 Accepted.
        let notif = json!({"jsonrpc": "2.0", "method": "notifications/initialized"}).to_string();
        let (status, _, _) = raw_http(
            addr,
            &post_req("/mcp", Some(token.as_str()), &[("Mcp-Session-Id", &sid)], &notif),
        )
        .await;
        assert_eq!(status, 202);

        // 6. Calling full-mode tool (`sessions_create`) works over HTTP.
        let call_body = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "sessions_create",
                "arguments": {"project": "api", "agent": "claude", "prompt": "Check tests"}
            }
        })
        .to_string();
        let (status, _, body) = raw_http(
            addr,
            &post_req("/mcp", Some(token.as_str()), &[("Mcp-Session-Id", &sid)], &call_body),
        )
        .await;
        assert_eq!(status, 200);
        let call_resp: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(call_resp["result"]["isError"], false);
        assert_eq!(call_resp["result"]["structuredContent"]["tool"], "sessions_create");

        // 7. Reading MCP resource (`terminalx://sessions`) works over HTTP.
        let res_body = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "resources/read",
            "params": { "uri": "terminalx://sessions" }
        })
        .to_string();
        let (status, _, body) = raw_http(addr, &post_req("/mcp", Some(token.as_str()), &[], &res_body)).await;
        assert_eq!(status, 200);
        let res_resp: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(res_resp["result"]["contents"][0]["uri"], "terminalx://sessions");
        assert_eq!(res_resp["result"]["contents"][0]["mimeType"], "application/json");

        // 8. Batch request returns batch JSON array; oversized batch is rejected with 400.
        let batch_body = json!([
            {"jsonrpc": "2.0", "id": 10, "method": "ping"},
            {"jsonrpc": "2.0", "id": 11, "method": "resources/list"}
        ])
        .to_string();
        let (status, _, body) = raw_http(addr, &post_req("/mcp", Some(token.as_str()), &[], &batch_body)).await;
        assert_eq!(status, 200);
        let batch_resp: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(batch_resp.as_array().unwrap().len(), 2);

        let huge_batch: Vec<Value> = (0..=MAX_BATCH_SIZE)
            .map(|i| json!({"jsonrpc": "2.0", "id": i, "method": "ping"}))
            .collect();
        let (status, _, _) = raw_http(
            addr,
            &post_req("/mcp", Some(token.as_str()), &[], &Value::Array(huge_batch).to_string()),
        )
        .await;
        assert_eq!(status, 400);

        // 9. DELETE /mcp terminates the session; subsequent calls with that session ID get 404.
        let del_req = format!(
            "DELETE /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nMcp-Session-Id: {sid}\r\nConnection: close\r\n\r\n",
            token.as_str()
        );
        let (status, _, _) = raw_http(addr, &del_req).await;
        assert_eq!(status, 204);
        let (status, _, _) = raw_http(
            addr,
            &post_req("/mcp", Some(token.as_str()), &[("Mcp-Session-Id", &sid)], &call_body),
        )
        .await;
        assert_eq!(status, 404);

        server.abort();
    }
}
