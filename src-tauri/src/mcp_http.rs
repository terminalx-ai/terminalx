//! Streamable HTTP + OAuth 2.1 MCP server (`terminalx mcp http` and Desktop
//! Settings → MCP servers → Address, codes and log).
//!
//! Supports:
//! - Streamable HTTP MCP (`POST /mcp` JSON-RPC 2.0 single & batch, `GET /mcp`
//!   authenticated SSE keepalive stream, `DELETE /mcp` session termination).
//! - OAuth 2.1 with mandatory PKCE (`S256`), RFC 9728 Protected Resource
//!   Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client
//!   Registration, RFC 7009 Revocation, and a local 6-digit Consent PIN so
//!   ChatGPT web / Grok / remote clients cannot authorize without a person
//!   physically reading the rotating PIN in TerminalX.
//! - Static Bearer token authentication for local tools / Groq & OpenAI APIs.
//! - Live server policy enforcement (`read_only`, `allow_paired_machines`,
//!   `allow_cloud`) intersected with every caller's OAuth scopes.
//! - Redacted audit logging, fail-closed `Origin` checks, 4 MiB body limit,
//!   32-item batch cap, concurrency semaphore, and per-IP failure rate limits.

use std::collections::HashSet;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::mcp_oauth::{
    consent_csp_for_redirect, render_back_to_app_html, render_consent_html, render_gone_html, render_waiting_html, with_issuer, McpOAuthState,
    OAuthError, OpenedBy, PendingAuthorization, SignInProgress,
};
use crate::mcp_policy::{ExternalMcpPolicy, McpAuditLog, McpScopes};
use crate::mcp_server::{handle_json_value_with_mode, McpExposureMode, ToolExecutor};

pub const DEFAULT_HTTP_HOST: &str = "127.0.0.1";
pub const DEFAULT_HTTP_PORT: u16 = 7742;
pub const HTTP_TOKEN_ENV: &str = "TERMINALX_MCP_HTTP_TOKEN";
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_BATCH_SIZE: usize = 32;
const MAX_CONCURRENT_REQUESTS: usize = 16;
/// How long a waiting sign-in page is held before it is answered with itself: well under the time after which a
/// tunnel gives up on a silent answer.
const SIGN_IN_HOLD: Duration = Duration::from_secs(25);
const MAX_HELD_SIGN_INS: usize = 8;
const MAX_TRACKED_SESSIONS: usize = 1024;
const SESSION_ID_HEADER: &str = "mcp-session-id";

#[derive(Debug, Clone)]
pub struct HttpMcpConfig {
    pub host: IpAddr,
    pub port: u16,
    pub allow_remote: bool,
    pub policy: ExternalMcpPolicy,
    pub public_url: Option<String>,
    pub token: Zeroizing<String>,
    /// What the token may do at most, where that is less than `policy`.
    pub token_access: McpScopes,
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
        if let Some(url) = &self.public_url {
            validate_public_url(url)?;
        }
        Ok(())
    }

    pub fn addr(&self) -> SocketAddr {
        SocketAddr::new(self.host, self.port)
    }
}

/// Validate an optional user-configured public HTTPS base URL (e.g. Cloudflare
/// Tunnel or Tailscale Funnel) advertised in OAuth 2.1 discovery metadata.
pub fn validate_public_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        bail!("Public URL must not be empty.");
    }
    if trimmed.len() > 1024 || trimmed.chars().any(char::is_control) {
        bail!("Public URL is invalid.");
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| anyhow::anyhow!("Public URL is not a valid URL."))?;
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        bail!("Public URL must not contain credentials or a fragment.");
    }
    if parsed.scheme() != "https" {
        let is_loopback = parsed.scheme() == "http"
            && parsed
                .host()
                .is_some_and(|h| crate::mcp_policy::is_loopback_host(&h));
        if !is_loopback {
            bail!("Public URL must use https:// (http:// is allowed only for loopback).");
        }
    }
    if parsed.host().is_none() {
        bail!("Public URL must include a host.");
    }
    Ok(trimmed.to_string())
}

/// Load a bearer token from the named environment variable, or load/mint a
/// persistent owner-only (`0600`) token file at `$TERMINALX_HOME/run/mcp-http.token`.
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

/// Rotate the persisted static Bearer token atomically (`0o600`), invalidating old static tokens.
pub fn rotate_persisted_http_token() -> Result<(Zeroizing<String>, PathBuf)> {
    let dir = crate::store::ensure_dir(crate::store::root()?.join("run"))?;
    crate::private_fs::verify_dir(&dir, "TerminalX run directory")?;
    let path = dir.join("mcp-http.token");
    let minted = Zeroizing::new(crate::hooks::mint_token());
    crate::store::write_atomic(&path, minted.as_bytes())
        .with_context(|| format!("rotate MCP HTTP token at {}", path.display()))?;
    Ok((minted, path))
}

/// Shared live state for a running External MCP HTTP server (can be updated live from Settings).
pub struct ExternalMcpServerState {
    executor: Arc<dyn ToolExecutor>,
    policy: RwLock<ExternalMcpPolicy>,
    token: RwLock<Zeroizing<String>>,
    /// What the fixed token may do at most, where that is less than the policy.
    token_access: RwLock<McpScopes>,
    public_url: RwLock<Option<String>>,
    bind_url: RwLock<String>,
    allow_remote: bool,
    pub oauth: Arc<McpOAuthState>,
    pub audit: Arc<McpAuditLog>,
    concurrency: Arc<Semaphore>,
    held_sign_ins: Arc<Semaphore>,
    sessions: Mutex<HashSet<String>>,
    shutdown: CancellationToken,
}

impl ExternalMcpServerState {
    pub fn new(
        executor: Arc<dyn ToolExecutor>,
        config: &HttpMcpConfig,
        oauth: Arc<McpOAuthState>,
        audit: Arc<McpAuditLog>,
        shutdown: CancellationToken,
    ) -> Self {
        let bind_url = format!("http://{}:{}", config.host, config.port);
        Self {
            executor,
            policy: RwLock::new(config.policy),
            token: RwLock::new(config.token.clone()),
            token_access: RwLock::new(config.token_access),
            public_url: RwLock::new(
                config
                    .public_url
                    .as_deref()
                    .and_then(|u| validate_public_url(u).ok()),
            ),
            bind_url: RwLock::new(bind_url),
            allow_remote: config.allow_remote,
            oauth,
            audit,
            concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS)),
            held_sign_ins: Arc::new(Semaphore::new(MAX_HELD_SIGN_INS)),
            sessions: Mutex::new(HashSet::new()),
            shutdown,
        }
    }

    pub fn policy(&self) -> ExternalMcpPolicy {
        *self.policy.read().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_policy(&self, policy: ExternalMcpPolicy) {
        *self.policy.write().unwrap_or_else(|e| e.into_inner()) = policy;
    }

    pub fn set_token(&self, token: Zeroizing<String>) {
        *self.token.write().unwrap_or_else(|e| e.into_inner()) = token;
    }

    pub fn set_token_access(&self, access: McpScopes) {
        *self.token_access.write().unwrap_or_else(|e| e.into_inner()) = access;
    }

    /// What a sign-in can ask for. Where a person decides in TerminalX what each app gets, that is everything.
    fn offered(&self) -> ExternalMcpPolicy {
        if self.oauth.asks_in_app() { ExternalMcpPolicy::cli_full(false, true, true) } else { self.policy() }
    }

    pub fn set_public_url(&self, url: Option<String>) {
        let clean = url.and_then(|u| validate_public_url(&u).ok());
        *self.public_url.write().unwrap_or_else(|e| e.into_inner()) = clean;
    }

    pub fn set_bind_addr(&self, addr: SocketAddr) {
        *self.bind_url.write().unwrap_or_else(|e| e.into_inner()) = format!("http://{addr}");
    }

    /// The `https` address in effect: a running tunnel's, or else the person's own.
    pub fn public_base_url(&self) -> Option<String> {
        self.public_url.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn effective_base_url(&self) -> String {
        if let Some(public) = self.public_base_url() {
            return public;
        }
        self.bind_url.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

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

struct CallerIdentity {
    client_label: String,
    auth_kind: &'static str,
    effective_policy: ExternalMcpPolicy,
}

struct MaybeConnectInfo(Option<SocketAddr>);

impl<S: Send + Sync> axum::extract::FromRequestParts<S> for MaybeConnectInfo {
    type Rejection = Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &S,
    ) -> std::result::Result<Self, Self::Rejection> {
        Ok(Self(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|ConnectInfo(addr)| *addr),
        ))
    }
}

fn peer_ip(
    connect: MaybeConnectInfo,
    headers: &HeaderMap,
    state: &ExternalMcpServerState,
) -> IpAddr {
    let direct = connect
        .0
        .map(|addr| addr.ip())
        .unwrap_or(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));
    // When traffic arrives via a local HTTPS reverse proxy / cloudflared tunnel,
    // bucket per-IP rate limits by CF-Connecting-IP (strictly parsed) so remote
    // brute-force attempts cannot exhaust the 127.0.0.1 rate-limit bucket for local clients.
    if direct.is_loopback()
        && state
            .public_url
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    {
        if let Some(cf_ip) = headers
            .get("cf-connecting-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<IpAddr>().ok())
        {
            return cf_ip;
        }
    }
    direct
}

fn is_allowed_origin(origin: &str, allow_remote: bool, public_url: Option<&str>) -> bool {
    if allow_remote {
        return true;
    }
    let Ok(parsed) = url::Url::parse(origin) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    if let Some(pub_raw) = public_url {
        if let Ok(pub_parsed) = url::Url::parse(pub_raw) {
            if parsed.origin() == pub_parsed.origin() {
                return true;
            }
        }
    }
    parsed
        .host()
        .is_some_and(|h| crate::mcp_policy::is_loopback_host(&h))
}

fn check_origin(headers: &HeaderMap, state: &ExternalMcpServerState) -> Option<Response> {
    let pub_url = state
        .public_url
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    for raw_origin in headers.get_all(header::ORIGIN) {
        let allowed = raw_origin
            .to_str()
            .ok()
            .is_some_and(|origin| is_allowed_origin(origin, state.allow_remote, pub_url.as_deref()));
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
    None
}

fn authenticate_mcp(
    headers: &HeaderMap,
    state: &ExternalMcpServerState,
    ip: IpAddr,
) -> Result<CallerIdentity, Box<Response>> {
    if let Some(err) = check_origin(headers, state) {
        return Err(Box::new(err));
    }
    if state.oauth.is_rate_limited(ip) {
        return Err(Box::new((
            StatusCode::TOO_MANY_REQUESTS,
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::RETRY_AFTER, "60"),
            ],
            json!({ "error": "rate_limited", "message": "Too many failed authentication attempts. Retry after 60 seconds." }).to_string(),
        )
            .into_response()));
    }

    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or_default();

    let server_policy = state.policy();

    // 1. Try OAuth 2.1 access token (per-client scoped).
    if let Some(verified) = state.oauth.verify_access_token(bearer) {
        return Ok(CallerIdentity {
            client_label: verified.client_name,
            auth_kind: "oauth",
            effective_policy: server_policy.intersect_with_scopes(verified.scopes),
        });
    }

    // 2. Try static Bearer token (governed by live server policy).
    let static_token = state.token.read().unwrap_or_else(|e| e.into_inner()).clone();
    if crate::hooks::token_matches(static_token.as_str(), bearer) {
        return Ok(CallerIdentity {
            client_label: "Bearer token".into(),
            auth_kind: "bearer",
            effective_policy: server_policy.intersect_with_scopes(*state.token_access.read().unwrap_or_else(|e| e.into_inner())),
        });
    }

    state.oauth.record_failure(ip);
    let base = state.effective_base_url();
    let www_auth = format!(
        "Bearer realm=\"terminalx-mcp\", resource_metadata=\"{base}/.well-known/oauth-protected-resource\""
    );
    let mut resp = (
        StatusCode::UNAUTHORIZED,
        [(header::CONTENT_TYPE, "application/json")],
        json!({ "error": "unauthorized", "message": "Missing or invalid Bearer/OAuth token." }).to_string(),
    )
        .into_response();
    if let Ok(val) = HeaderValue::from_str(&www_auth) {
        resp.headers_mut().insert(header::WWW_AUTHENTICATE, val);
    }
    Err(Box::new(resp))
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

fn oauth_err_response(status: StatusCode, err: OAuthError) -> Response {
    json_response(
        status,
        json!({
            "error": err.code,
            "error_description": err.description,
        }),
        None,
    )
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

async fn handle_protected_resource_metadata(
    State(state): State<Arc<ExternalMcpServerState>>,
) -> Response {
    let base = state.effective_base_url();
    json_response(
        StatusCode::OK,
        McpOAuthState::protected_resource_metadata(&base, state.offered()),
        None,
    )
}

async fn handle_authorization_server_metadata(
    State(state): State<Arc<ExternalMcpServerState>>,
) -> Response {
    let base = state.effective_base_url();
    json_response(
        StatusCode::OK,
        McpOAuthState::authorization_server_metadata(&base, state.offered()),
        None,
    )
}

async fn handle_oauth_register(
    State(state): State<Arc<ExternalMcpServerState>>,
    connect: MaybeConnectInfo,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(err) = check_origin(&headers, &state) {
        return err;
    }
    let ip = peer_ip(connect, &headers, &state);
    if state.oauth.is_rate_limited(ip) {
        return oauth_err_response(
            StatusCode::TOO_MANY_REQUESTS,
            OAuthError::new("temporarily_unavailable", "Too many registration attempts."),
        );
    }
    // Require application/json Content-Type to prevent CORS-simple text/plain browser CSRF.
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));
    if !is_json {
        state.oauth.record_failure(ip);
        return oauth_err_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            OAuthError::new("invalid_client_metadata", "Content-Type must be application/json."),
        );
    }
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            state.oauth.record_failure(ip);
            return oauth_err_response(
                StatusCode::BAD_REQUEST,
                OAuthError::new("invalid_client_metadata", "Registration body must be valid JSON."),
            );
        }
    };
    let client_name = payload.get("client_name").and_then(Value::as_str);
    let redirect_uris: Vec<String> = payload
        .get("redirect_uris")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    match state.oauth.register_client(client_name, redirect_uris) {
        Ok(client) => json_response(
            StatusCode::CREATED,
            json!({
                "client_id": client.client_id,
                "client_name": client.client_name,
                "redirect_uris": client.redirect_uris,
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
            }),
            None,
        ),
        Err(err) => {
            state.oauth.record_failure(ip);
            oauth_err_response(StatusCode::BAD_REQUEST, err)
        }
    }
}

fn parse_query_map(raw: &str) -> std::collections::HashMap<String, String> {
    url::form_urlencoded::parse(raw.as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

fn html_consent_response(status: StatusCode, redirect_uri: &str, html: String) -> Response {
    let csp = consent_csp_for_redirect(redirect_uri);
    let mut resp = (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_FRAME_OPTIONS, "DENY"),
        ],
        html,
    )
        .into_response();
    if let Ok(val) = HeaderValue::from_str(&csp) {
        resp.headers_mut().insert(header::CONTENT_SECURITY_POLICY, val);
    }
    resp
}

/// Whether a request came in over the internet: through the public address, or anything else that passed it on.
fn from_outside(headers: &HeaderMap) -> bool {
    const PASSED_ON: [&str; 5] = ["cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-forwarded-host", "forwarded"];
    let host = headers.get(header::HOST).and_then(|value| value.to_str().ok()).and_then(|host| url::Url::parse(&format!("http://{host}")).ok());
    PASSED_ON.iter().any(|name| headers.contains_key(*name)) || !host.as_ref().and_then(|url| url.host()).is_some_and(|host| crate::mcp_policy::is_loopback_host(&host))
}

/// The cookie that ties a sign-in to the browser that opened it. Over `https` its name keeps any other site under the
/// same domain from setting it.
fn sign_in_cookie_name(outside: bool) -> &'static str {
    if outside { "__Host-terminalx_sign_in" } else { "terminalx_sign_in" }
}

fn sign_in_cookie(headers: &HeaderMap) -> Option<String> {
    let name = sign_in_cookie_name(from_outside(headers));
    headers.get_all(header::COOKIE).iter().filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(';')).find_map(|pair| {
        let (key, value) = pair.trim().split_once('=')?;
        (key == name && value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())).then(|| value.to_string())
    })
}

/// The sign-in `nonce` stands for, if this browser opened it.
fn own_sign_in(state: &ExternalMcpServerState, headers: &HeaderMap, nonce: &str) -> Option<PendingAuthorization> {
    state.oauth.pending_in_browser(nonce, &sign_in_cookie(headers)?)
}

fn sign_in_gone() -> Response {
    html_consent_response(StatusCode::GONE, "", render_gone_html())
}

/// The page a sign-in begins with: the number to press in TerminalX, or the form for the one-time code.
fn sign_in_page(pending: &PendingAuthorization, policy: ExternalMcpPolicy, again: u32) -> Response {
    let html = match &pending.prompt {
        Some(prompt) => render_waiting_html(pending, prompt.number(), again),
        None => render_consent_html(pending, policy, None),
    };
    html_consent_response(StatusCode::OK, &pending.redirect_uri, html)
}

/// Send the browser back to the app with the answer.
fn redirect_back(redirect: &str, issuer: &str, client_name: &str) -> Response {
    let target = with_issuer(redirect, issuer);
    if !(target.starts_with("https://") || target.starts_with("http://")) {
        return html_consent_response(StatusCode::OK, &target, render_back_to_app_html(client_name, &target));
    }
    let mut resp = StatusCode::FOUND.into_response();
    if let Ok(val) = HeaderValue::from_str(&target) {
        resp.headers_mut().insert(header::LOCATION, val);
    }
    resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

/// The waiting page asks here by itself. The answer is held until the person has answered in TerminalX, so the page
/// they look at stays still and goes on the moment they press the number.
async fn handle_oauth_wait(State(state): State<Arc<ExternalMcpServerState>>, headers: HeaderMap, uri: Uri) -> Response {
    let q = parse_query_map(uri.query().unwrap_or_default());
    let nonce = q.get("request").map(String::as_str).unwrap_or_default();
    let Some(pending) = own_sign_in(&state, &headers, nonce) else { return sign_in_gone() };
    let Ok(_held) = state.held_sign_ins.clone().try_acquire_owned() else { return sign_in_page(&pending, state.policy(), 5) };
    let until = tokio::time::Instant::now() + SIGN_IN_HOLD;
    loop {
        match state.oauth.sign_in_progress(nonce, state.policy()) {
            Ok(SignInProgress::Answered(redirect)) => return redirect_back(&redirect, &state.effective_base_url(), &pending.client_name),
            Ok(SignInProgress::Waiting) => {}
            Ok(SignInProgress::Gone) => {
                // The person asked for the one-time code in another tab, so this one shows that form too.
                return match state.oauth.pending_authorization(nonce) {
                    Some(pending) => sign_in_page(&pending, state.policy(), 1),
                    None => sign_in_gone(),
                };
            }
            Err(err) => return oauth_err_response(StatusCode::SERVICE_UNAVAILABLE, err),
        }
        if tokio::time::Instant::now() >= until || state.shutdown.is_cancelled() {
            return sign_in_page(&pending, state.policy(), 1);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// “Use a one-time code instead”, for a person who cannot get to the TerminalX window now.
async fn handle_oauth_use_code(State(state): State<Arc<ExternalMcpServerState>>, headers: HeaderMap, uri: Uri) -> Response {
    let q = parse_query_map(uri.query().unwrap_or_default());
    let nonce = q.get("request").map(String::as_str).unwrap_or_default();
    match own_sign_in(&state, &headers, nonce).and_then(|_| state.oauth.use_code_instead(nonce)) {
        Some(pending) => sign_in_page(&pending, state.policy(), 1),
        None => sign_in_gone(),
    }
}

async fn handle_oauth_authorize_get(
    State(state): State<Arc<ExternalMcpServerState>>,
    connect: MaybeConnectInfo,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let ip = peer_ip(connect, &headers, &state);
    if state.oauth.is_rate_limited(ip) {
        return oauth_err_response(
            StatusCode::TOO_MANY_REQUESTS,
            OAuthError::new("temporarily_unavailable", "Too many authorization attempts."),
        );
    }
    let q = parse_query_map(uri.query().unwrap_or_default());
    let client_id = q.get("client_id").map(String::as_str).unwrap_or_default();
    let redirect_uri = q.get("redirect_uri").map(String::as_str).unwrap_or_default();
    let response_type = q.get("response_type").map(String::as_str).unwrap_or_default();
    let code_challenge = q.get("code_challenge").map(String::as_str).unwrap_or_default();
    let code_challenge_method = q
        .get("code_challenge_method")
        .map(String::as_str)
        .unwrap_or_default();
    let scope = q.get("scope").map(String::as_str);
    let oauth_state = q.get("state").cloned();

    let policy = state.policy();
    let known = sign_in_cookie(&headers);
    let by = OpenedBy { browser: known.clone().unwrap_or_else(crate::hooks::mint_token), outside: from_outside(&headers) };
    match state.oauth.begin_authorize(
        client_id,
        redirect_uri,
        response_type,
        code_challenge,
        code_challenge_method,
        scope,
        oauth_state,
        policy,
        &by,
    ) {
        Ok(pending) => {
            let mut page = sign_in_page(&pending, policy, 1);
            if known.is_none() {
                let secure = if by.outside { "; Secure" } else { "" };
                let cookie = format!("{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600{secure}", sign_in_cookie_name(by.outside), by.browser);
                if let Ok(value) = HeaderValue::from_str(&cookie) {
                    page.headers_mut().insert(header::SET_COOKIE, value);
                }
            }
            page
        }
        Err(err) => {
            state.oauth.record_failure(ip);
            oauth_err_response(StatusCode::BAD_REQUEST, err)
        }
    }
}

async fn handle_oauth_authorize_post(
    State(state): State<Arc<ExternalMcpServerState>>,
    connect: MaybeConnectInfo,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(err) = check_origin(&headers, &state) {
        return err;
    }
    let ip = peer_ip(connect, &headers, &state);
    if state.oauth.is_rate_limited(ip) {
        return oauth_err_response(
            StatusCode::TOO_MANY_REQUESTS,
            OAuthError::new("temporarily_unavailable", "Too many failed consent attempts."),
        );
    }
    let form = parse_query_map(&String::from_utf8_lossy(&body));
    let csrf_nonce = form.get("csrf_nonce").map(String::as_str).unwrap_or_default();
    let pin = form.get("pin").map(String::as_str).unwrap_or_default();
    let approved = form.get("decision").map(String::as_str) == Some("approve");
    let chosen_scopes = McpScopes {
        read: true,
        write: form.get("scope_write").map(String::as_str) == Some("1"),
        machines: form.get("scope_machines").map(String::as_str) == Some("1"),
        cloud: form.get("scope_cloud").map(String::as_str) == Some("1"),
    };
    let policy = state.policy();
    let Some(pending) = own_sign_in(&state, &headers, csrf_nonce) else {
        state.oauth.record_failure(ip);
        return sign_in_gone();
    };
    let client_name = pending.client_name;
    match state
        .oauth
        .complete_authorize(csrf_nonce, pin, approved, chosen_scopes, policy)
    {
        Ok(redirect_url) => redirect_back(&redirect_url, &state.effective_base_url(), &client_name),
        Err(err) => {
            state.oauth.record_failure(ip);
            if err.code == "invalid_pin" {
                if let Some(pending) = state.oauth.pending_authorization(csrf_nonce) {
                    return html_consent_response(
                        StatusCode::BAD_REQUEST,
                        &pending.redirect_uri,
                        render_consent_html(&pending, policy, Some(&err.description)),
                    );
                }
            }
            oauth_err_response(StatusCode::BAD_REQUEST, err)
        }
    }
}

fn parse_token_params(headers: &HeaderMap, body: &[u8]) -> std::collections::HashMap<String, String> {
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));
    if is_json {
        if let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(body) {
            return map
                .into_iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
                .collect();
        }
    }
    parse_query_map(&String::from_utf8_lossy(body))
}

async fn handle_oauth_token(
    State(state): State<Arc<ExternalMcpServerState>>,
    connect: MaybeConnectInfo,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(err) = check_origin(&headers, &state) {
        return err;
    }
    let ip = peer_ip(connect, &headers, &state);
    if state.oauth.is_rate_limited(ip) {
        return oauth_err_response(
            StatusCode::TOO_MANY_REQUESTS,
            OAuthError::new("temporarily_unavailable", "Too many token failures."),
        );
    }
    let form = parse_token_params(&headers, &body);
    let grant_type = form.get("grant_type").map(String::as_str).unwrap_or_default();
    let policy = state.policy();
    let result = match grant_type {
        "authorization_code" => {
            let code = form.get("code").map(String::as_str).unwrap_or_default();
            let client_id = form.get("client_id").map(String::as_str).unwrap_or_default();
            let redirect_uri = form.get("redirect_uri").map(String::as_str).unwrap_or_default();
            let code_verifier = form.get("code_verifier").map(String::as_str).unwrap_or_default();
            state
                .oauth
                .exchange_code(code, client_id, redirect_uri, code_verifier, policy, &state.effective_base_url())
        }
        "refresh_token" => {
            let refresh = form.get("refresh_token").map(String::as_str).unwrap_or_default();
            let client_id = form.get("client_id").map(String::as_str);
            state.oauth.refresh_token(refresh, client_id, policy)
        }
        _ => Err(OAuthError::new(
            "unsupported_grant_type",
            "Only authorization_code and refresh_token grant types are supported.",
        )),
    };
    match result {
        Ok(tokens) => {
            let mut resp = json_response(
                StatusCode::OK,
                serde_json::to_value(tokens).unwrap_or_else(|_| json!({})),
                None,
            );
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp
        }
        Err(err) => {
            state.oauth.record_failure(ip);
            oauth_err_response(StatusCode::BAD_REQUEST, err)
        }
    }
}

async fn handle_oauth_revoke(
    State(state): State<Arc<ExternalMcpServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(err) = check_origin(&headers, &state) {
        return err;
    }
    let form = parse_token_params(&headers, &body);
    if let Some(token) = form.get("token") {
        state.oauth.revoke_token(token);
    }
    // RFC 7009: always return 200 OK even if the token was unknown.
    StatusCode::OK.into_response()
}

async fn handle_mcp_get(
    State(state): State<Arc<ExternalMcpServerState>>,
    connect: MaybeConnectInfo,
    headers: HeaderMap,
) -> Response {
    let ip = peer_ip(connect, &headers, &state);
    if let Err(err) = authenticate_mcp(&headers, &state, ip) {
        return *err;
    }
    let wants_sse = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.contains("text/event-stream"));
    if !wants_sse {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "POST, DELETE")],
            "Use POST /mcp for JSON-RPC requests, or GET /mcp with Accept: text/event-stream.",
        )
            .into_response();
    }
    let shutdown = state.shutdown.clone();
    let stream = futures_util::stream::unfold(
        (true, shutdown),
        |(first, shutdown)| async move {
            if first {
                return Some((
                    Ok::<Bytes, Infallible>(Bytes::from_static(b": terminalx-mcp-sse-ready\n\n")),
                    (false, shutdown),
                ));
            }
            tokio::select! {
                _ = shutdown.cancelled() => None,
                _ = tokio::time::sleep(Duration::from_secs(25)) => {
                    Some((
                        Ok::<Bytes, Infallible>(Bytes::from_static(b": keepalive\n\n")),
                        (false, shutdown),
                    ))
                }
            }
        },
    );
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

async fn handle_mcp_delete(
    State(state): State<Arc<ExternalMcpServerState>>,
    connect: MaybeConnectInfo,
    headers: HeaderMap,
) -> Response {
    let ip = peer_ip(connect, &headers, &state);
    if let Err(err) = authenticate_mcp(&headers, &state, ip) {
        return *err;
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

fn audit_jsonrpc_call(
    audit: &McpAuditLog,
    client_label: &str,
    auth_kind: &str,
    req: &Value,
    reply: &Option<Value>,
) {
    let Some(method) = req.get("method").and_then(Value::as_str) else {
        return;
    };
    let target = match method {
        "tools/call" => req
            .get("params")
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string(),
        "resources/read" => req
            .get("params")
            .and_then(|p| p.get("uri"))
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string(),
        _ => return,
    };
    let (allowed, reason) = match reply {
        Some(val) if val.get("error").is_some() => (
            false,
            val["error"]["message"].as_str().map(|s| s.chars().take(180).collect()),
        ),
        Some(val) if val.get("result").and_then(|r| r.get("isError")).and_then(Value::as_bool) == Some(true) => (
            false,
            val["result"]["content"][0]["text"]
                .as_str()
                .map(|s| s.chars().take(180).collect()),
        ),
        _ => (true, None),
    };
    audit.record(client_label, auth_kind, method, target, allowed, reason);
}

async fn handle_mcp_post(
    State(state): State<Arc<ExternalMcpServerState>>,
    connect: MaybeConnectInfo,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let ip = peer_ip(connect, &headers, &state);
    let caller = match authenticate_mcp(&headers, &state, ip) {
        Ok(id) => id,
        Err(err) => return *err,
    };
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
    let audit = Arc::clone(&state.audit);
    let mode = McpExposureMode::Full(caller.effective_policy);
    let client_label = caller.client_label;
    let auth_kind = caller.auth_kind;

    let result = tokio::task::spawn_blocking(move || match parsed {
        Value::Array(items) => {
            let mut replies = Vec::new();
            for item in items {
                let reply = handle_json_value_with_mode(executor.as_ref(), item.clone(), mode);
                audit_jsonrpc_call(&audit, &client_label, auth_kind, &item, &reply);
                if let Some(r) = reply {
                    replies.push(r);
                }
            }
            if replies.is_empty() {
                None
            } else {
                Some(Value::Array(replies))
            }
        }
        single => {
            let reply = handle_json_value_with_mode(executor.as_ref(), single.clone(), mode);
            audit_jsonrpc_call(&audit, &client_label, auth_kind, &single, &reply);
            reply
        }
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

/// Build the Axum router from an existing shared [`ExternalMcpServerState`].
pub fn router_with_state(state: Arc<ExternalMcpServerState>) -> Router {
    Router::new()
        .route("/health", get(handle_health))
        .route(
            "/.well-known/oauth-protected-resource",
            get(handle_protected_resource_metadata),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(handle_protected_resource_metadata),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(handle_authorization_server_metadata),
        )
        .route("/oauth/register", post(handle_oauth_register))
        .route(
            "/oauth/authorize",
            get(handle_oauth_authorize_get).post(handle_oauth_authorize_post),
        )
        .route("/oauth/authorize/wait", get(handle_oauth_wait))
        .route("/oauth/authorize/code", get(handle_oauth_use_code))
        .route("/oauth/token", post(handle_oauth_token))
        .route("/oauth/revoke", post(handle_oauth_revoke))
        .route(
            "/mcp",
            post(handle_mcp_post).get(handle_mcp_get).delete(handle_mcp_delete),
        )
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

/// Convenience router constructor for standalone CLI / tests.
pub fn router(executor: Arc<dyn ToolExecutor>, config: &HttpMcpConfig) -> Router {
    let state = Arc::new(ExternalMcpServerState::new(
        executor,
        config,
        Arc::new(McpOAuthState::in_memory()),
        Arc::new(McpAuditLog::new()),
        CancellationToken::new(),
    ));
    router_with_state(state)
}

/// Handle returned by [`spawn_http_server`] for live Desktop lifecycle management.
pub struct ExternalMcpRuntimeHandle {
    pub bound_addr: SocketAddr,
    pub state: Arc<ExternalMcpServerState>,
    shutdown: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}

impl ExternalMcpRuntimeHandle {
    pub fn stop(self) {
        self.shutdown.cancel();
        self.task.abort();
    }
}

/// Spawn the Streamable HTTP + OAuth 2.1 MCP server on the current Tokio runtime.
pub async fn spawn_http_server(
    executor: Arc<dyn ToolExecutor>,
    config: HttpMcpConfig,
    oauth: Arc<McpOAuthState>,
    audit: Arc<McpAuditLog>,
) -> Result<ExternalMcpRuntimeHandle> {
    config.validate()?;
    let listener = tokio::net::TcpListener::bind(config.addr())
        .await
        .with_context(|| format!("bind MCP HTTP server to {}", config.addr()))?;
    let bound_addr = listener.local_addr()?;
    let shutdown = CancellationToken::new();
    let state = Arc::new(ExternalMcpServerState::new(
        executor,
        &config,
        oauth,
        audit,
        shutdown.clone(),
    ));
    state.set_bind_addr(bound_addr);
    let app = router_with_state(Arc::clone(&state));
    let cancel = shutdown.clone();
    let task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            cancel.cancelled().await;
        })
        .await;
    });
    Ok(ExternalMcpRuntimeHandle {
        bound_addr,
        state,
        shutdown,
        task,
    })
}

/// Bind and serve the Streamable HTTP + OAuth 2.1 MCP server until shutdown (CLI entrypoint).
pub fn serve_http_blocking(executor: Arc<dyn ToolExecutor>, config: HttpMcpConfig) -> Result<()> {
    config.validate()?;
    let oauth = Arc::new(McpOAuthState::load_default()?);
    let audit = Arc::new(McpAuditLog::new());
    let pin = oauth.generate_consent_pin();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("create Tokio runtime for MCP HTTP server")?;
    rt.block_on(async move {
        let listener = tokio::net::TcpListener::bind(config.addr())
            .await
            .with_context(|| format!("bind MCP HTTP server to {}", config.addr()))?;
        let bound = listener.local_addr()?;
        let shutdown = CancellationToken::new();
        let state = Arc::new(ExternalMcpServerState::new(
            executor,
            &config,
            oauth,
            audit,
            shutdown,
        ));
        state.set_bind_addr(bound);
        eprintln!(
            "TerminalX MCP Streamable HTTP + OAuth 2.1 server listening on http://{bound}/mcp (readOnly={}, pairedMachines={}, cloud={})",
            config.policy.read_only,
            config.policy.allow_paired_machines,
            config.policy.allow_cloud
        );
        eprintln!("One-time code for the sign-in page (valid 5 min, single-use): {}", pin.pin);
        if let Some(path) = &config.token_file {
            eprintln!("Static Bearer token file: {}", path.display());
        } else {
            eprintln!("Static Bearer token loaded from environment.");
        }
        axum::serve(
            listener,
            router_with_state(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .context("serve MCP HTTP")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use sha2::{Digest, Sha256};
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
        let content_type = extra_headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
            .map(|(_, v)| *v)
            .unwrap_or("application/json");
        let mut req = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        if let Some(t) = token {
            req.push_str(&format!("Authorization: Bearer {t}\r\n"));
        }
        for (k, v) in extra_headers {
            if !k.eq_ignore_ascii_case("content-type") {
                req.push_str(&format!("{k}: {v}\r\n"));
            }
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
            policy: ExternalMcpPolicy::safe_default(),
            public_url: None,
            token: Zeroizing::new("0123456789abcdef0123456789abcdef".into()),
            token_access: McpScopes::all(),
            token_file: None,
        };
        assert!(bad_host.validate().is_err());

        let short_token = HttpMcpConfig {
            host: "127.0.0.1".parse().unwrap(),
            port: 7742,
            allow_remote: false,
            policy: ExternalMcpPolicy::safe_default(),
            public_url: None,
            token: Zeroizing::new("short".into()),
            token_access: McpScopes::all(),
            token_file: None,
        };
        assert!(short_token.validate().is_err());

        assert!(validate_public_url("http://example.com").is_err());
        assert!(validate_public_url("https://mcp.example.com/").is_ok());
    }

    /// The cookie an answer sets, as a browser sends it back.
    fn cookie_of(head: &str) -> String {
        let line = head.lines().find_map(|line| line.strip_prefix("set-cookie: ")).expect("the page sets its cookie");
        assert!(line.contains("HttpOnly") && line.contains("SameSite=Lax"), "{line}");
        line.split(';').next().unwrap().to_string()
    }

    /// A sign-in as an app starts it, up to the page a person sees: the page, the path it asks at, and the browser's cookie.
    async fn begin_sign_in(addr: SocketAddr, redirect: &str) -> (String, String, String) {
        let reg = json!({ "client_name": "ChatGPT", "redirect_uris": [redirect] }).to_string();
        let (_, _, body) = raw_http(addr, &post_req("/oauth/register", None, &[], &reg)).await;
        let client = serde_json::from_str::<Value>(&body).unwrap()["client_id"].as_str().unwrap().to_string();
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.extend_pairs([("client_id", client.as_str()), ("redirect_uri", redirect), ("response_type", "code"), ("code_challenge", &"c".repeat(43)), ("code_challenge_method", "S256"), ("state", "xyz")]);
        let (status, head, html) = raw_http(addr, &get_req(&format!("/oauth/authorize?{}", query.finish()), "")).await;
        assert_eq!(status, 200);
        let at = html.find("/oauth/authorize/wait?request=").expect("the page asks by itself");
        let wait = html[at..].split('"').next().unwrap().to_string();
        (html, wait, cookie_of(&head))
    }

    fn get_req(path: &str, cookie: &str) -> String {
        format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: {cookie}\r\nConnection: close\r\n\r\n")
    }

    async fn asking_server() -> (ExternalMcpRuntimeHandle, Arc<McpOAuthState>) {
        let oauth = Arc::new(McpOAuthState::in_memory());
        oauth.ask_in_app(Arc::new(|| {}));
        let cfg = HttpMcpConfig {
            host: "127.0.0.1".parse().unwrap(),
            port: 0,
            allow_remote: false,
            policy: ExternalMcpPolicy::cli_full(false, false, false),
            public_url: None,
            token: Zeroizing::new("txmcp_test_token_with_enough_entropy_0123456789".to_string()),
            token_access: McpScopes::all(),
            token_file: None,
        };
        let handle = spawn_http_server(Arc::new(StubExecutor::new()), cfg, oauth.clone(), Arc::new(McpAuditLog::new())).await.unwrap();
        (handle, oauth)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_sign_in_page_shows_a_number_and_goes_on_when_the_person_answers_in_terminalx() {
        let (handle, oauth) = asking_server().await;
        let addr = handle.bound_addr;
        let base = format!("http://{addr}");

        let (html, wait, cookie) = begin_sign_in(addr, "https://chatgpt.com/cb").await;
        let request = oauth.sign_in_requests().remove(0);
        let shown = html.split("data-number=\"").nth(1).unwrap().split('"').next().unwrap().parse::<u8>().unwrap();
        assert!(request.numbers.contains(&shown));
        assert!(!html.contains(&request.id), "the page is not told how the window names this sign-in");

        // The page is held until there is an answer, and then goes on at once.
        let asks = get_req(&wait, &cookie);
        let waiting = tokio::spawn(async move { raw_http(addr, &asks).await });
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!waiting.is_finished());
        oauth.check_sign_in_number(&request.id, shown).unwrap();
        oauth.answer_sign_in(&request.id, Some(McpScopes::read_only())).unwrap();
        let (status, head, _) = tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap().unwrap();
        assert_eq!(status, 302);
        let location = head.lines().find_map(|line| line.strip_prefix("location: ")).unwrap().to_string();
        let location = url::Url::parse(&location).unwrap();
        let has = |key: &str| location.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.to_string());
        assert!(has("code").is_some() && has("state").as_deref() == Some("xyz"));
        assert_eq!(has("iss"), Some(base), "the answer says which server gave it");
        // The same page again gets nothing more.
        assert_eq!(raw_http(addr, &get_req(&wait, &cookie)).await.0, 410);

        // Refused: the app is told so, with no code.
        let (_, wait, cookie) = begin_sign_in(addr, "https://chatgpt.com/cb").await;
        oauth.answer_sign_in(&oauth.sign_in_requests()[0].id, None).unwrap();
        let (status, head, _) = raw_http(addr, &get_req(&wait, &cookie)).await;
        assert!(status == 302 && head.contains("error=access_denied") && !head.contains("code="), "{head}");

        // An app with a link scheme of its own gets a page with a button: a browser may not follow such a link by itself.
        let (_, wait, cookie) = begin_sign_in(addr, "cursor://anysphere.cursor-mcp/oauth/callback").await;
        oauth.answer_sign_in(&oauth.sign_in_requests()[0].id, Some(McpScopes::read_only())).unwrap();
        let (status, _, html) = raw_http(addr, &get_req(&wait, &cookie)).await;
        assert!(status == 200 && html.contains("href=\"cursor://anysphere.cursor-mcp/oauth/callback?code="), "{html}");
        handle.stop();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_code_is_still_there_for_a_person_who_cannot_reach_the_window() {
        let (handle, oauth) = asking_server().await;
        let addr = handle.bound_addr;
        let (html, wait, cookie) = begin_sign_in(addr, "https://chatgpt.com/cb").await;
        assert!(html.contains("/oauth/authorize/code?request="));
        let (status, _, form) = raw_http(addr, &get_req(&wait.replace("/wait?", "/code?"), &cookie)).await;
        assert!(status == 200 && form.contains("name=\"pin\"") && !form.contains("http-equiv=\"refresh\""));
        assert!(oauth.sign_in_requests().is_empty(), "the window no longer asks");
        assert_eq!(raw_http(addr, &get_req("/oauth/authorize/wait?request=unknown", &cookie)).await.0, 410);
        handle.stop();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn only_the_browser_that_opened_a_sign_in_gets_its_answer() {
        let (handle, oauth) = asking_server().await;
        let addr = handle.bound_addr;
        let (_, wait, cookie) = begin_sign_in(addr, "https://chatgpt.com/cb").await;
        let request = oauth.sign_in_requests().remove(0);
        oauth.answer_sign_in(&request.id, Some(McpScopes::read_only())).unwrap();
        // Whoever else has the address of the waiting page learns nothing there, and does not use up the answer.
        let other = format!("terminalx_sign_in={}", "0".repeat(64));
        for stranger in ["", other.as_str()] {
            for path in [wait.clone(), wait.replace("/wait?", "/code?")] {
                let (status, head, _) = raw_http(addr, &get_req(&path, stranger)).await;
                assert!(status == 410 && !head.contains("code="), "{head}");
            }
        }
        let (status, head, _) = raw_http(addr, &get_req(&wait, &cookie)).await;
        assert!(status == 302 && head.contains("code="), "{head}");
        handle.stop();
    }

    #[test]
    fn a_request_that_was_passed_on_is_not_from_this_computer() {
        let headers = |pairs: &[(&'static str, &'static str)]| pairs.iter().map(|(name, value)| (header::HeaderName::from_static(name), HeaderValue::from_static(value))).collect::<HeaderMap>();
        assert!(!from_outside(&headers(&[("host", "127.0.0.1:7742")])));
        assert!(!from_outside(&headers(&[("host", "localhost:7742")])));
        assert!(from_outside(&headers(&[("host", "quiet-river.trycloudflare.com")])));
        assert!(from_outside(&headers(&[("host", "127.0.0.1:7742"), ("cf-connecting-ip", "203.0.113.9")])));
        assert!(from_outside(&headers(&[])));
        // Each of the two ways has a cookie of its own.
        let token = "a".repeat(64);
        let cookie: &'static str = Box::leak(format!("other=1; terminalx_sign_in={token}").into_boxed_str());
        assert_eq!(sign_in_cookie(&headers(&[("host", "127.0.0.1:7742"), ("cookie", cookie)])), Some(token));
        assert_eq!(sign_in_cookie(&headers(&[("host", "quiet-river.trycloudflare.com"), ("cookie", cookie)])), None);
    }

    #[tokio::test]
    async fn the_token_keeps_its_own_limit_when_apps_may_do_more() {
        let (handle, _) = asking_server().await;
        let state = &handle.state;
        let bearer: HeaderMap = [(header::AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {}", state.token.read().unwrap().as_str())).unwrap()), (header::HOST, HeaderValue::from_static("127.0.0.1"))].into_iter().collect();
        let ip = "127.0.0.1".parse().unwrap();
        assert!(!authenticate_mcp(&bearer, state, ip).ok().unwrap().effective_policy.read_only);
        state.set_token_access(McpScopes::read_only());
        assert!(authenticate_mcp(&bearer, state, ip).ok().unwrap().effective_policy.read_only);
        handle.stop();
    }

    #[tokio::test]
    async fn streamable_http_enforces_auth_origin_batch_limit_sessions_and_serves_full_mcp() {
        let token = Zeroizing::new("test-bearer-token-0123456789abcdef".to_string());
        let cfg = HttpMcpConfig {
            host: "127.0.0.1".parse().unwrap(),
            port: 0,
            allow_remote: false,
            policy: ExternalMcpPolicy::cli_full(false, false, false),
            public_url: Some("https://tx-mcp.example.com".into()),
            token: token.clone(),
            token_access: McpScopes::all(),
            token_file: None,
        };
        let exec = Arc::new(StubExecutor::new());
        let oauth = Arc::new(McpOAuthState::in_memory());
        let audit = Arc::new(McpAuditLog::new());
        let handle = spawn_http_server(exec.clone(), cfg, oauth.clone(), audit.clone())
            .await
            .unwrap();
        let addr = handle.bound_addr;

        // 1. Unauthenticated health check + OAuth well-known discovery succeed.
        let (status, _, body) = raw_http(
            addr,
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status, 200);
        let health: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(health["ok"], true);

        let (status, _, body) = raw_http(
            addr,
            "GET /.well-known/oauth-protected-resource HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status, 200);
        let prm: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(prm["resource"], "https://tx-mcp.example.com/mcp");
        assert_eq!(prm["scopes_supported"], json!(["mcp:read", "mcp:write"]));

        // 2. Unauthorized returns 401 with WWW-Authenticate resource_metadata discovery hint.
        let init_body = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}).to_string();
        let (status, head, _) = raw_http(addr, &post_req("/mcp", None, &[], &init_body)).await;
        assert_eq!(status, 401);
        assert!(head.contains("resource_metadata=\"https://tx-mcp.example.com/.well-known/oauth-protected-resource\""));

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

        // 4. Full OAuth 2.1 + PKCE + local Consent PIN flow over real HTTP (as ChatGPT web does!).
        let reg_body = json!({
            "client_name": "ChatGPT",
            "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"]
        })
        .to_string();
        // Cross-origin and non-JSON (CORS-simple text/plain) DCR requests are rejected.
        let (status, _, _) = raw_http(
            addr,
            &post_req("/oauth/register", None, &[("Origin", "https://evil.example")], &reg_body),
        )
        .await;
        assert_eq!(status, 403);
        let (status, _, _) = raw_http(
            addr,
            &post_req("/oauth/register", None, &[("Content-Type", "text/plain")], &reg_body),
        )
        .await;
        assert_eq!(status, 415);

        let (status, _, body) = raw_http(addr, &post_req("/oauth/register", None, &[], &reg_body)).await;
        assert_eq!(status, 201);
        let reg: Value = serde_json::from_str(&body).unwrap();
        let client_id = reg["client_id"].as_str().unwrap().to_string();

        let verifier = "chatgpt-pkce-verifier-with-plenty-of-entropy-0123456789abcdef";
        let mut hasher = Sha256::new();
        hasher.update(verifier.as_bytes());
        let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hasher.finalize());

        let auth_path = format!(
            "/oauth/authorize?client_id={client_id}&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fconnector_platform_oauth_redirect&response_type=code&code_challenge={challenge}&code_challenge_method=S256&scope=mcp%3Aread+mcp%3Amachines&state=xyz"
        );
        let (status, head, html) = raw_http(
            addr,
            &format!("GET {auth_path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
        )
        .await;
        assert_eq!(status, 200);
        let cookie = cookie_of(&head);
        let lower_head = head.to_ascii_lowercase();
        assert!(lower_head.contains("content-security-policy:"));
        assert!(lower_head.contains("form-action 'self' https://chatgpt.com"));
        assert!(html.contains("Let ChatGPT use TerminalX?"));
        assert!(html.contains("formnovalidate"));
        // Extract csrf_nonce from hidden input
        let marker = "name=\"csrf_nonce\" value=\"";
        let start = html.find(marker).unwrap() + marker.len();
        let end = html[start..].find('"').unwrap() + start;
        let csrf = &html[start..end];

        // Generate local 6-digit PIN; wrong PIN re-renders HTML with inline error banner.
        let pin = oauth.generate_consent_pin().pin;
        let wrong_pin = if pin == "000000" { "111111" } else { "000000" };
        let bad_form = format!("csrf_nonce={csrf}&pin={wrong_pin}&decision=approve");
        let (status, _, err_html) = raw_http(
            addr,
            &post_req(
                "/oauth/authorize",
                None,
                &[("Content-Type", "application/x-www-form-urlencoded"), ("Cookie", cookie.as_str())],
                &bad_form,
            ),
        )
        .await;
        assert_eq!(status, 400);
        assert!(err_html.contains("That one-time code is wrong or has expired"));

        // Submitting the valid PIN (even formatted with a space) succeeds with 302 redirect.
        let spaced_pin = format!("{}%20{}", &pin[..3], &pin[3..]);
        let form = format!("csrf_nonce={csrf}&pin={spaced_pin}&decision=approve");
        let (status, head, _) = raw_http(
            addr,
            &post_req(
                "/oauth/authorize",
                None,
                &[("Content-Type", "application/x-www-form-urlencoded"), ("Cookie", cookie.as_str())],
                &form,
            ),
        )
        .await;
        assert_eq!(status, 302);
        let location = head
            .lines()
            .find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("location")).map(|(_, v)| v.trim().to_string()))
            .unwrap();
        let loc_url = url::Url::parse(&location).unwrap();
        let code = loc_url.query_pairs().find(|(k, _)| k == "code").unwrap().1.to_string();

        // Exchange code for OAuth access token.
        let tok_form = format!(
            "grant_type=authorization_code&code={code}&client_id={client_id}&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fconnector_platform_oauth_redirect&code_verifier={verifier}"
        );
        let (status, _, body) = raw_http(
            addr,
            &post_req(
                "/oauth/token",
                None,
                &[("Content-Type", "application/x-www-form-urlencoded")],
                &tok_form,
            ),
        )
        .await;
        assert_eq!(status, 200);
        let tok: Value = serde_json::from_str(&body).unwrap();
        let oauth_token = tok["access_token"].as_str().unwrap().to_string();
        assert_eq!(tok["scope"], "mcp:read");

        // OAuth client with mcp:read ONLY can list sessions, CANNOT create sessions, CANNOT access paired machines!
        let list_body = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "sessions_list", "arguments": {}}}).to_string();
        let (status, _, body) = raw_http(addr, &post_req("/mcp", Some(&oauth_token), &[], &list_body)).await;
        assert_eq!(status, 200);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["result"]["isError"], false);

        let create_body = json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "sessions_create", "arguments": {"project": "api", "agent": "claude", "prompt": "hi"}}}).to_string();
        let (status, _, body) = raw_http(addr, &post_req("/mcp", Some(&oauth_token), &[], &create_body)).await;
        assert_eq!(status, 200);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["error"]["code"], -32602);

        // Even static Bearer token cannot access paired machines when allow_paired_machines=false!
        let machine_body = json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "sessions_list", "arguments": {"machine": "other-mac"}}}).to_string();
        let (status, _, body) = raw_http(addr, &post_req("/mcp", Some(token.as_str()), &[], &machine_body)).await;
        assert_eq!(status, 200);
        let machine_resp: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(machine_resp["error"]["code"], -32602);
        assert!(machine_resp["error"]["message"].as_str().unwrap().contains("paired machine"));

        // Audit log recorded all three calls (newest first) without secrets.
        let recent = audit.recent(10);
        assert_eq!(recent.len(), 3);
        assert!(!recent[0].allowed);
        assert_eq!(recent[2].client, "ChatGPT");
        assert_eq!(recent[2].auth_kind, "oauth");

        // 5. Authenticated GET /mcp with Accept: text/event-stream opens SSE stream.
        let mut sse = tokio::net::TcpStream::connect(addr).await.unwrap();
        sse.write_all(
            format!(
                "GET /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {oauth_token}\r\nAccept: text/event-stream\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        let mut chunk = [0u8; 512];
        let n = tokio::time::timeout(Duration::from_secs(2), sse.read(&mut chunk))
            .await
            .unwrap()
            .unwrap();
        let sse_text = String::from_utf8_lossy(&chunk[..n]);
        assert!(sse_text.contains("200 OK"));
        assert!(sse_text.to_ascii_lowercase().contains("text/event-stream"));
        drop(sse);

        // 6. Session tracking + DELETE /mcp revocation + oversized batch rejection.
        let (status, head, _) = raw_http(addr, &post_req("/mcp", Some(token.as_str()), &[], &init_body)).await;
        assert_eq!(status, 200);
        let sid = head
            .lines()
            .find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("mcp-session-id")).map(|(_, v)| v.trim().to_string()))
            .unwrap();
        let del_req = format!(
            "DELETE /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nMcp-Session-Id: {sid}\r\nConnection: close\r\n\r\n",
            token.as_str()
        );
        let (status, _, _) = raw_http(addr, &del_req).await;
        assert_eq!(status, 204);
        let (status, _, _) = raw_http(
            addr,
            &post_req("/mcp", Some(token.as_str()), &[("Mcp-Session-Id", &sid)], &list_body),
        )
        .await;
        assert_eq!(status, 404);

        let huge_batch: Vec<Value> = (0..=MAX_BATCH_SIZE)
            .map(|i| json!({"jsonrpc": "2.0", "id": i, "method": "ping"}))
            .collect();
        let (status, _, _) = raw_http(
            addr,
            &post_req("/mcp", Some(token.as_str()), &[], &Value::Array(huge_batch).to_string()),
        )
        .await;
        assert_eq!(status, 400);

        handle.stop();
    }
}
