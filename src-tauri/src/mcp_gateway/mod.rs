//! MCP Gateway subsystem:
//! - [`executor`]: Opt-in external Executor (`executor.sh`) MCP Gateway integration.
//! - [`security`]: Per-session HMAC-SHA256 bearer tokens (constant-time `subtle`
//!   verification) + strict `Host` & `Origin` anti-DNS-rebinding guards.
//! - [`pool`]: Shared refcounted upstream MCP server pool (HTTP/SSE/stdio
//!   multiplexing + idle TTL reaping + centralized OAuth PKCE refresh hook).
//! - [`approval`]: Server-side pending-addition approval state machine enforcing
//!   a 400 ms minimum arming delay (`min_arm_ms = 400`) against clickjacking.
//! - [`LoopbackMcpGateway`]: Loopback-only (`127.0.0.1:<ephemeral>`) Axum HTTP
//!   gateway tying all components together cleanly alongside `mcp_servers`.

pub mod approval;
pub mod executor;
pub mod pool;
pub mod security;

pub use executor::*;

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, State as AxumState};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::Router;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::mcp_gateway::approval::{
    AdditionDecision, ApprovalError, PendingAdditionProposal, PendingAdditionStore,
    PendingAdditionView, DEFAULT_APPROVAL_TTL_MS, DEFAULT_MIN_ARM_MS,
};
use crate::mcp_gateway::pool::{
    enforce_mcp_server_policy, McpPolicyDeniedError, PooledUpstreamSummary,
    SecurityProfileResolver, UpstreamMcpPool, UpstreamPoolStats, UpstreamServerSpec,
};
use crate::mcp_gateway::security::{
    validate_host_header, validate_origin_headers, IssuedSessionToken, SecurityError,
    SessionTokenAuthority, VerifiedSessionToken, DEFAULT_SESSION_TOKEN_TTL_MS,
};
use crate::workspace_rpc_uds::{RpcErrorData, WorkspaceRpcDispatcher};

const MAX_GATEWAY_BODY_BYTES: usize = 2 * 1024 * 1024;
/// Tauri event emitted whenever a new pending MCP server addition is queued.
pub const MCP_GATEWAY_PENDING_ADDITION_EVENT: &str = "mcp_gateway_pending_addition";

pub(crate) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackGatewayStatus {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_port: Option<u16>,
    pub active_tokens: usize,
    pub pending_additions: usize,
    pub min_arm_ms: u64,
    pub pool_stats: UpstreamPoolStats,
    pub upstreams: Vec<PooledUpstreamSummary>,
}

struct RunningLoopbackServer {
    addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
    cleanup_task: JoinHandle<()>,
}

#[derive(Clone)]
struct HttpRouterState {
    bound_port: u16,
    authority: Arc<SessionTokenAuthority>,
    pool: Arc<UpstreamMcpPool>,
    approvals: Arc<PendingAdditionStore>,
}

/// Centralized loopback-only (`127.0.0.1:<ephemeral>`) shared MCP gateway.
pub struct LoopbackMcpGateway {
    authority: Arc<SessionTokenAuthority>,
    pool: Arc<UpstreamMcpPool>,
    approvals: Arc<PendingAdditionStore>,
    running: Mutex<Option<RunningLoopbackServer>>,
}

impl Default for LoopbackMcpGateway {
    fn default() -> Self {
        Self::new()
    }
}

impl LoopbackMcpGateway {
    pub fn new() -> Self {
        Self::with_components(
            Arc::new(SessionTokenAuthority::new_random()),
            Arc::new(UpstreamMcpPool::default()),
            Arc::new(PendingAdditionStore::new(
                DEFAULT_MIN_ARM_MS,
                DEFAULT_APPROVAL_TTL_MS,
            )),
        )
    }

    pub fn with_components(
        authority: Arc<SessionTokenAuthority>,
        pool: Arc<UpstreamMcpPool>,
        approvals: Arc<PendingAdditionStore>,
    ) -> Self {
        Self {
            authority,
            pool,
            approvals,
            running: Mutex::new(None),
        }
    }

    pub fn authority(&self) -> &Arc<SessionTokenAuthority> {
        &self.authority
    }

    pub fn pool(&self) -> &Arc<UpstreamMcpPool> {
        &self.pool
    }

    pub fn approvals(&self) -> &Arc<PendingAdditionStore> {
        &self.approvals
    }

    /// Bind and start the loopback HTTP gateway on `127.0.0.1:0` (ephemeral
    /// loopback port). Safe to call multiple times; returns the active bound
    /// address if already running.
    pub async fn start(&self) -> Result<SocketAddr> {
        if let Some(existing) = self.bound_addr() {
            return Ok(existing);
        }

        #[cfg(all(feature = "desktop", not(test)))]
        {
            let _ = self.load_configured_upstreams();
        }

        let bind_addr = SocketAddr::from(([127, 0, 0, 1], 0));
        let listener = TcpListener::bind(bind_addr)
            .await
            .context("bind loopback MCP gateway on 127.0.0.1:0")?;
        let local_addr = listener.local_addr()?;
        anyhow::ensure!(
            local_addr.ip().is_loopback(),
            "loopback MCP gateway must bind strictly to a loopback IP"
        );

        let router_state = HttpRouterState {
            bound_port: local_addr.port(),
            authority: Arc::clone(&self.authority),
            pool: Arc::clone(&self.pool),
            approvals: Arc::clone(&self.approvals),
        };

        let app = Router::new()
            .route("/health", get(handle_health))
            .route("/status", get(handle_status))
            .route("/mcp/{server_id}", post(handle_mcp_rpc))
            .route("/mcp/{server_id}/lease", delete(handle_release_lease))
            .layer(DefaultBodyLimit::max(MAX_GATEWAY_BODY_BYTES))
            .with_state(router_state);

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let server = axum::serve(listener, app).with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            });
            if let Err(err) = server.await {
                log::warn!("loopback MCP gateway exited with error: {err}");
            }
        });

        let cleanup_authority = Arc::clone(&self.authority);
        let cleanup_pool = Arc::clone(&self.pool);
        let cleanup_approvals = Arc::clone(&self.approvals);
        let cleanup_interval = Duration::from_secs(5)
            .min((self.pool.idle_ttl() / 2).max(Duration::from_millis(50)));
        let cleanup_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(cleanup_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                let now_ms = now_epoch_ms();
                let now_instant = Instant::now();
                let expired_sessions = cleanup_authority.reap_expired_tokens(now_ms);
                for sid in expired_sessions {
                    let _ = cleanup_pool.release_all_for_session(&sid, now_instant);
                }
                let _ = cleanup_pool.reap_idle_at(now_instant);
                let _ = cleanup_approvals.prune(now_ms);
            }
        });

        let mut guard = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref() {
            let existing_addr = existing.addr;
            drop(guard);
            let _ = shutdown_tx.send(());
            task.abort();
            cleanup_task.abort();
            return Ok(existing_addr);
        }
        *guard = Some(RunningLoopbackServer {
            addr: local_addr,
            shutdown_tx: Some(shutdown_tx),
            task,
            cleanup_task,
        });
        Ok(local_addr)
    }

    /// Execute one deterministic lifecycle cleanup pass: reap expired session
    /// tokens, release leases for sessions with no remaining active token, reap
    /// idle stdio children, and prune expired/retention-elapsed approvals.
    /// Returns `(released_leases, reaped_stdio_children)`.
    pub fn run_cleanup_tick(&self, now_ms: u64, now_instant: Instant) -> (usize, usize) {
        let expired_sessions = self.authority.reap_expired_tokens(now_ms);
        let mut released_leases = 0;
        for sid in expired_sessions {
            released_leases += self.pool.release_all_for_session(&sid, now_instant);
        }
        let reaped_children = self.pool.reap_idle_at(now_instant);
        let _ = self.approvals.prune(now_ms);
        (released_leases, reaped_children)
    }

    /// Register a batch of pre-configured upstream specs (skipping any
    /// `server_id` already present or denied by security policy). Returns the
    /// number of newly registered upstreams.
    pub fn register_configured_upstreams(&self, specs: Vec<UpstreamServerSpec>) -> usize {
        let mut registered = 0;
        for spec in specs {
            if self.pool.has_server(&spec.server_id) {
                continue;
            }
            match self.register_upstream(spec) {
                Ok(()) => registered += 1,
                Err(err) => {
                    log::warn!("mcp_gateway: skipping configured upstream: {err}");
                }
            }
        }
        registered
    }

    /// Load and register configured MCP servers from TerminalX's local MCP
    /// registry (`crate::mcp_servers`).
    #[cfg(feature = "desktop")]
    pub fn load_configured_upstreams(&self) -> usize {
        let Ok(deps) = crate::mcp_servers::deps() else {
            return 0;
        };
        let Ok(listing) = crate::mcp_servers::list_in(&deps) else {
            return 0;
        };
        let mut specs = Vec::new();
        for row in listing.servers {
            if row.off || row.shadowed || row.offer.is_some() {
                continue;
            }
            let Ok(target) = crate::mcp_servers::parse_target(&row.target) else {
                continue;
            };
            let transport = match target {
                crate::mcp_servers::Target::Url(url) => pool::UpstreamTransport::Http {
                    url,
                    headers: std::collections::BTreeMap::new(),
                },
                crate::mcp_servers::Target::Command { command, args } => {
                    pool::UpstreamTransport::Stdio {
                        command,
                        args,
                        env: std::collections::BTreeMap::new(),
                        cwd: None,
                    }
                }
            };
            let registry_server_id = if matches!(
                row.auth,
                crate::mcp_servers::Auth::Oauth | crate::mcp_servers::Auth::Bearer
            ) {
                Some(row.key.clone())
            } else {
                None
            };
            specs.push(UpstreamServerSpec {
                server_id: row.name.clone(),
                name: row.name,
                transport,
                registry_server_id,
            });
        }
        self.register_configured_upstreams(specs)
    }

    fn security_profile_resolver(&self) -> &SecurityProfileResolver {
        self.pool.security_profile_resolver()
    }

    pub fn bound_addr(&self) -> Option<SocketAddr> {
        self.running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|r| r.addr)
    }

    pub fn endpoint_url(&self) -> Option<String> {
        self.bound_addr()
            .map(|addr| format!("http://127.0.0.1:{}", addr.port()))
    }

    /// Issue a per-session HMAC-SHA256 bearer token for `session_id`.
    pub fn issue_session_token(
        &self,
        session_id: &str,
        ttl_ms: Option<u64>,
    ) -> Result<IssuedSessionToken> {
        self.issue_session_token_for_workspace(session_id, None, ttl_ms)
    }

    /// Issue a per-session HMAC-SHA256 bearer token scoped to the session's
    /// authoritative workspace directory (resolved from `store::index` when the
    /// session exists, falling back to `workspace_dir` for ephemeral/test
    /// sessions) so per-project MCP security profile allowlists cannot be
    /// bypassed by omitting or spoofing a workspace parameter.
    pub fn issue_session_token_for_workspace(
        &self,
        session_id: &str,
        workspace_dir: Option<std::path::PathBuf>,
        ttl_ms: Option<u64>,
    ) -> Result<IssuedSessionToken> {
        let authoritative_workspace = crate::store::index::get(session_id)
            .ok()
            .filter(|entry| !entry.cwd.trim().is_empty())
            .map(|entry| std::path::PathBuf::from(entry.cwd))
            .or(workspace_dir);
        self.authority.issue_session_token_for_workspace(
            session_id,
            authoritative_workspace,
            ttl_ms.unwrap_or(DEFAULT_SESSION_TOKEN_TTL_MS),
            now_epoch_ms(),
        )
    }

    /// Revoke all gateway tokens for `session_id` and immediately release its
    /// pooled upstream leases.
    pub fn revoke_session(&self, session_id: &str) -> (usize, usize) {
        let revoked = self.authority.revoke_session(session_id);
        let released = self.pool.release_all_for_session(session_id, Instant::now());
        (revoked, released)
    }

    /// Register an upstream MCP server specification in the shared pool.
    pub fn register_upstream(&self, spec: UpstreamServerSpec) -> Result<()> {
        self.pool.register_server(spec)
    }

    /// Propose a new MCP server addition subject to the active security
    /// profile's MCP allowlist and the server-side 400 ms minimum arming delay
    /// before approval.
    pub fn propose_addition(
        &self,
        proposal: PendingAdditionProposal,
    ) -> std::result::Result<PendingAdditionView, ApprovalError> {
        let profile = (self.security_profile_resolver())(proposal.cwd.as_deref());
        enforce_mcp_server_policy(
            &profile,
            &proposal.name,
            proposal.server_id.as_deref(),
            "propose_addition",
        )
        .map_err(|err| ApprovalError::PolicyDenied(err.reason))?;
        self.approvals.propose(proposal, now_epoch_ms())
    }

    pub fn list_pending_additions(&self) -> Vec<PendingAdditionView> {
        self.approvals.list_pending(now_epoch_ms())
    }

    /// Decide a pending addition. On `Approve`, enforces security policy and
    /// immediately registers the proposal's immutable validated upstream spec
    /// in the shared pool so it is immediately usable by gateway requests.
    pub fn decide_addition(
        &self,
        approval_id: &str,
        decision: AdditionDecision,
    ) -> std::result::Result<PendingAdditionView, ApprovalError> {
        self.decide_addition_at(approval_id, decision, now_epoch_ms())
    }

    /// Deterministic clock variant of [`Self::decide_addition`] for tests.
    pub fn decide_addition_at(
        &self,
        approval_id: &str,
        decision: AdditionDecision,
        now_ms: u64,
    ) -> std::result::Result<PendingAdditionView, ApprovalError> {
        let resolver = self.security_profile_resolver();
        let (view, approved_spec) =
            self.approvals
                .decide_with_guard(approval_id, decision, now_ms, |spec| {
                    let workspace_dir = match &spec.transport {
                        pool::UpstreamTransport::Stdio { cwd, .. } => cwd.as_deref(),
                        pool::UpstreamTransport::Http { .. }
                        | pool::UpstreamTransport::Sse { .. } => None,
                    };
                    let profile = resolver(workspace_dir);
                    enforce_mcp_server_policy(
                        &profile,
                        &spec.name,
                        Some(&spec.server_id),
                        "approve_addition",
                    )
                    .map_err(|err| ApprovalError::PolicyDenied(err.reason))
                })?;

        if let Some(spec) = approved_spec {
            self.pool.register_server(spec).map_err(|err| {
                if let Some(denied) = err.downcast_ref::<McpPolicyDeniedError>() {
                    ApprovalError::PolicyDenied(denied.reason.clone())
                } else {
                    ApprovalError::InvalidProposal(format!(
                        "failed to register approved upstream: {err}"
                    ))
                }
            })?;
        }
        Ok(view)
    }

    pub fn status(&self) -> LoopbackGatewayStatus {
        let now = now_epoch_ms();
        let addr = self.bound_addr();
        LoopbackGatewayStatus {
            running: addr.is_some(),
            endpoint_url: addr.map(|a| format!("http://127.0.0.1:{}", a.port())),
            bound_port: addr.map(|a| a.port()),
            active_tokens: self.authority.active_token_count(now),
            pending_additions: self.approvals.list_pending(now).len(),
            min_arm_ms: self.approvals.min_arm_ms(),
            pool_stats: self.pool.stats(),
            upstreams: self.pool.summaries(),
        }
    }

    /// Stop the loopback HTTP listener and synchronously reap all pooled stdio
    /// upstream processes so zero child processes leak on exit.
    pub fn shutdown(&self) {
        let running = self
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(mut srv) = running {
            if let Some(tx) = srv.shutdown_tx.take() {
                let _ = tx.send(());
            }
            srv.task.abort();
            srv.cleanup_task.abort();
        }
        self.pool.shutdown_sync(Duration::from_millis(250));
    }
}

impl Drop for LoopbackMcpGateway {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// ------------------------------------------------------------------ Axum HTTP handlers

fn json_response(status: StatusCode, body: &Value) -> Response {
    let encoded = serde_json::to_string(body).unwrap_or_else(|_| "{}".to_string());
    (
        status,
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        encoded,
    )
        .into_response()
}

fn security_error_response(err: SecurityError) -> Response {
    json_response(
        err.http_status(),
        &json!({
            "error": {
                "code": err.code(),
                "message": err.to_string(),
            }
        }),
    )
}

fn authenticate_request(
    headers: &HeaderMap,
    state: &HttpRouterState,
) -> std::result::Result<VerifiedSessionToken, SecurityError> {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    validate_host_header(host, state.bound_port)?;

    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    let sec_fetch_site = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok());
    validate_origin_headers(origin, sec_fetch_site)?;

    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    state
        .authority
        .verify_authorization_header(authorization, now_epoch_ms())
}

async fn handle_health(
    AxumState(state): AxumState<HttpRouterState>,
    headers: HeaderMap,
) -> Response {
    let verified = match authenticate_request(&headers, &state) {
        Ok(tok) => tok,
        Err(err) => return security_error_response(err),
    };
    json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "sessionId": verified.session_id,
            "port": state.bound_port,
        }),
    )
}

async fn handle_status(
    AxumState(state): AxumState<HttpRouterState>,
    headers: HeaderMap,
) -> Response {
    if let Err(err) = authenticate_request(&headers, &state) {
        return security_error_response(err);
    }
    let now = now_epoch_ms();
    let status = LoopbackGatewayStatus {
        running: true,
        endpoint_url: Some(format!("http://127.0.0.1:{}", state.bound_port)),
        bound_port: Some(state.bound_port),
        active_tokens: state.authority.active_token_count(now),
        pending_additions: state.approvals.list_pending(now).len(),
        min_arm_ms: state.approvals.min_arm_ms(),
        pool_stats: state.pool.stats(),
        upstreams: state.pool.summaries(),
    };
    let val = serde_json::to_value(status).unwrap_or_else(|_| json!({}));
    json_response(StatusCode::OK, &val)
}

const MAX_JSON_NESTING_DEPTH: usize = 64;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct GatewayJsonRpcEnvelope {
    #[serde(default)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Option<Value>,
}

impl GatewayJsonRpcEnvelope {
    fn parse_validated(raw: &[u8]) -> std::result::Result<Value, String> {
        let text = std::str::from_utf8(raw).map_err(|e| format!("invalid UTF-8: {e}"))?;
        validate_json_nesting_depth(text, MAX_JSON_NESTING_DEPTH)?;
        let mut de = serde_json::Deserializer::from_str(text);
        let envelope =
            <Self as serde::Deserialize>::deserialize(&mut de).map_err(|e| e.to_string())?;
        de.end().map_err(|e| e.to_string())?;
        if envelope.method.trim().is_empty() {
            return Err("JSON-RPC method must not be empty".to_string());
        }
        let mut obj = serde_json::Map::new();
        obj.insert(
            "jsonrpc".to_string(),
            Value::String(envelope.jsonrpc.unwrap_or_else(|| "2.0".to_string())),
        );
        if let Some(id) = envelope.id {
            obj.insert("id".to_string(), id);
        }
        obj.insert("method".to_string(), Value::String(envelope.method));
        if let Some(params) = envelope.params {
            obj.insert("params".to_string(), params);
        }
        Ok(Value::Object(obj))
    }
}

fn validate_json_nesting_depth(text: &str, max_depth: usize) -> std::result::Result<(), String> {
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    for byte in text.bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > max_depth {
                    return Err(format!("JSON nesting depth exceeds limit ({max_depth})"));
                }
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
    }
    Ok(())
}

async fn handle_mcp_rpc(
    AxumState(state): AxumState<HttpRouterState>,
    AxumPath(server_id): AxumPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let verified = match authenticate_request(&headers, &state) {
        Ok(tok) => tok,
        Err(err) => return security_error_response(err),
    };
    if body.len() > MAX_GATEWAY_BODY_BYTES {
        return json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            &json!({
                "error": {
                    "code": "payload_too_large",
                    "message": "MCP JSON-RPC payload exceeds gateway limit",
                }
            }),
        );
    }
    let payload: Value = match GatewayJsonRpcEnvelope::parse_validated(&body) {
        Ok(v) => v,
        Err(err) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({
                    "error": {
                        "code": "invalid_json",
                        "message": format!("Invalid JSON-RPC payload: {err}"),
                    }
                }),
            );
        }
    };

    let pool = Arc::clone(&state.pool);
    let sid = verified.session_id;
    let session_workspace = verified.workspace_dir;
    let res = tokio::task::spawn_blocking(move || {
        pool.forward_json_rpc_for_workspace(
            &server_id,
            &sid,
            session_workspace.as_deref(),
            payload,
            Instant::now(),
        )
    })
    .await;

    match res {
        Ok(Ok(reply)) => json_response(StatusCode::OK, &reply),
        Ok(Err(err)) => {
            if let Some(denied) = err.downcast_ref::<McpPolicyDeniedError>() {
                json_response(
                    StatusCode::FORBIDDEN,
                    &json!({
                        "error": {
                            "code": "mcp_server_policy_denied",
                            "message": denied.reason,
                            "profileId": denied.profile_id,
                        }
                    }),
                )
            } else {
                json_response(
                    StatusCode::BAD_GATEWAY,
                    &json!({
                        "error": {
                            "code": "upstream_error",
                            "message": format!("{err:#}"),
                        }
                    }),
                )
            }
        }
        Err(err) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({
                "error": {
                    "code": "internal_error",
                    "message": format!("gateway worker failed: {err}"),
                }
            }),
        ),
    }
}

async fn handle_release_lease(
    AxumState(state): AxumState<HttpRouterState>,
    AxumPath(server_id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    let verified = match authenticate_request(&headers, &state) {
        Ok(tok) => tok,
        Err(err) => return security_error_response(err),
    };
    let remaining = state
        .pool
        .release(&server_id, &verified.session_id, Instant::now());
    json_response(
        StatusCode::OK,
        &json!({
            "released": true,
            "serverId": server_id,
            "sessionId": verified.session_id,
            "remainingRefcount": remaining,
        }),
    )
}

// ------------------------------------------------------------------ Workspace RPC integration

/// Register `mcpGateway.*` RPC handlers on a [`WorkspaceRpcDispatcher`] so
/// `local_runtime` / UDS RPC clients can inspect gateway status, issue/revoke
/// session tokens, and manage pending server additions with the 400 ms arming
/// guard.
pub fn register_workspace_rpc_handlers(
    dispatcher: &WorkspaceRpcDispatcher,
    gateway: Arc<LoopbackMcpGateway>,
) {
    {
        let gw = Arc::clone(&gateway);
        dispatcher.register_handler("mcpGateway.status", move |_params| {
            serde_json::to_value(gw.status())
                .map_err(|e| RpcErrorData::new("internal_error", e.to_string()))
        });
    }
    {
        let gw = Arc::clone(&gateway);
        dispatcher.register_handler("mcpGateway.issueSessionToken", move |params| {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let workspace_dir = params
                .get("workspaceDir")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(std::path::PathBuf::from);
            let ttl_ms = params.get("ttlMs").and_then(Value::as_u64);
            let issued = gw
                .issue_session_token_for_workspace(session_id, workspace_dir, ttl_ms)
                .map_err(|e| RpcErrorData::new("invalid_request", e.to_string()))?;
            serde_json::to_value(issued)
                .map_err(|e| RpcErrorData::new("internal_error", e.to_string()))
        });
    }
    {
        let gw = Arc::clone(&gateway);
        dispatcher.register_handler("mcpGateway.revokeSessionToken", move |params| {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let (revoked_tokens, released_leases) = gw.revoke_session(session_id);
            Ok(json!({
                "sessionId": session_id,
                "revokedTokens": revoked_tokens,
                "releasedLeases": released_leases,
            }))
        });
    }
    {
        let gw = Arc::clone(&gateway);
        dispatcher.register_handler("mcpGateway.proposeAddition", move |params| {
            let proposal: PendingAdditionProposal = serde_json::from_value(params.clone())
                .map_err(|e| RpcErrorData::new("invalid_request", format!("Invalid proposal: {e}")))?;
            let view = gw
                .propose_addition(proposal)
                .map_err(|e| RpcErrorData::new(e.code(), e.to_string()))?;
            serde_json::to_value(view)
                .map_err(|e| RpcErrorData::new("internal_error", e.to_string()))
        });
    }
    {
        let gw = Arc::clone(&gateway);
        dispatcher.register_handler("mcpGateway.listPendingAdditions", move |_params| {
            let pending = gw.list_pending_additions();
            serde_json::to_value(pending)
                .map_err(|e| RpcErrorData::new("internal_error", e.to_string()))
        });
    }
    {
        let gw = Arc::clone(&gateway);
        dispatcher.register_handler("mcpGateway.decideAddition", move |params| {
            let approval_id = params
                .get("approvalId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcErrorData::new("invalid_request", "approvalId is required"))?;
            let decision: AdditionDecision = params
                .get("decision")
                .cloned()
                .ok_or_else(|| RpcErrorData::new("invalid_request", "decision is required"))
                .and_then(|v| {
                    serde_json::from_value(v)
                        .map_err(|e| RpcErrorData::new("invalid_request", e.to_string()))
                })?;
            let view = gw
                .decide_addition(approval_id, decision)
                .map_err(|e| match &e {
                    ApprovalError::ArmingDelayNotElapsed {
                        remaining_ms,
                        min_arm_ms,
                    } => RpcErrorData::new(e.code(), e.to_string()).with_data(json!({
                        "remainingArmMs": remaining_ms,
                        "minArmMs": min_arm_ms,
                    })),
                    _ => RpcErrorData::new(e.code(), e.to_string()),
                })?;
            serde_json::to_value(view)
                .map_err(|e| RpcErrorData::new("internal_error", e.to_string()))
        });
    }
}

// ------------------------------------------------------------------ Tauri RPC commands (no UI chrome)

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_loopback_status(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
) -> Result<LoopbackGatewayStatus, String> {
    crate::commands::require_main_window(&window)?;
    Ok(state.mcp_gateway.status())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_issue_session_token(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    ttl_ms: Option<u64>,
    workspace_dir: Option<String>,
) -> Result<IssuedSessionToken, String> {
    crate::commands::require_main_window(&window)?;
    let gw = Arc::clone(&state.mcp_gateway);
    let _ = gw.start().await.map_err(|e| format!("{e:#}"))?;
    let ws = workspace_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from);
    gw.issue_session_token_for_workspace(&session_id, ws, ttl_ms)
        .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_revoke_session_token(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
) -> Result<Value, String> {
    crate::commands::require_main_window(&window)?;
    let (revoked_tokens, released_leases) = state.mcp_gateway.revoke_session(&session_id);
    Ok(json!({
        "sessionId": session_id,
        "revokedTokens": revoked_tokens,
        "releasedLeases": released_leases,
    }))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_propose_addition(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    proposal: PendingAdditionProposal,
) -> Result<PendingAdditionView, String> {
    use tauri::Emitter;
    crate::commands::require_main_window(&window)?;
    let view = state
        .mcp_gateway
        .propose_addition(proposal)
        .map_err(|e| e.to_string())?;
    let _ = app.emit(MCP_GATEWAY_PENDING_ADDITION_EVENT, &view);
    Ok(view)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_list_pending_additions(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<PendingAdditionView>, String> {
    crate::commands::require_main_window(&window)?;
    Ok(state.mcp_gateway.list_pending_additions())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_decide_addition(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    approval_id: String,
    decision: AdditionDecision,
) -> Result<PendingAdditionView, String> {
    crate::commands::require_main_window(&window)?;
    state
        .mcp_gateway
        .decide_addition(&approval_id, decision)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests;
