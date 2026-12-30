//! Shared upstream MCP connection & process pool.
//!
//! Multiplexes HTTP, SSE, and stdio MCP upstream servers across all attached
//! agent sessions instead of spawning `N` duplicate upstream processes per tab:
//! - Refcounted per `(server_id, session_id)` lease set.
//! - Idle TTL reaping (`DEFAULT_UPSTREAM_IDLE_TTL = 60s`) that shuts down
//!   unused stdio upstreams cleanly with zero leaked child processes.
//! - Centralized OAuth PKCE bearer-token injection and single-flight 401
//!   refresh retry integrated with `crate::mcp_servers`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::os_sandbox::{
    evaluate_mcp_server, PolicyAction, PolicyDecision, SecurityProfile, PRESET_UNRESTRICTED,
};

/// Default idle TTL before an unreferenced pooled upstream is reaped.
pub const DEFAULT_UPSTREAM_IDLE_TTL: Duration = Duration::from_secs(60);

/// Default per-request RPC timeout for pooled stdio and HTTP upstreams.
pub const DEFAULT_UPSTREAM_RPC_TIMEOUT: Duration = Duration::from_secs(30);

const MAX_HTTP_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;

/// Pluggable security profile resolver for MCP server policy enforcement.
pub type SecurityProfileResolver =
    Arc<dyn Fn(Option<&Path>) -> SecurityProfile + Send + Sync>;

/// Production resolver loading the active [`SecurityProfile`] from user settings.
pub fn default_security_profile_resolver() -> SecurityProfileResolver {
    Arc::new(|workspace_dir| {
        let settings = crate::store::settings::load();
        match workspace_dir {
            Some(dir) => settings.security_profiles.resolve_for_workspace(dir),
            None => {
                let default_id = settings.security_profiles.default_profile.as_str();
                settings
                    .security_profiles
                    .resolve_by_id(default_id)
                    .or_else(|| settings.security_profiles.resolve_by_id(PRESET_UNRESTRICTED))
                    .unwrap_or_else(SecurityProfile::unrestricted)
            }
        }
    })
}

/// Typed policy denial error surfaced when `os_sandbox::evaluate_mcp_server`
/// returns [`PolicyAction::Deny`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("mcp_server_policy_denied: {reason}")]
pub struct McpPolicyDeniedError {
    pub profile_id: String,
    pub server_name: String,
    pub reason: String,
}

/// Enforce `os_sandbox::evaluate_mcp_server` for an upstream MCP server.
///
/// Checks `server_name` (and if denied, checks `alternate_id` when distinct so
/// allowlists matching either display name or server_id work cleanly). Fails
/// closed on [`PolicyAction::Deny`] and emits a non-sensitive diagnostic
/// warning on [`PolicyAction::Warn`].
pub(crate) fn enforce_mcp_server_policy(
    profile: &SecurityProfile,
    server_name: &str,
    alternate_id: Option<&str>,
    action_label: &str,
) -> std::result::Result<(), McpPolicyDeniedError> {
    let primary_name = server_name.trim();
    let candidate = if primary_name.is_empty() {
        alternate_id.unwrap_or("").trim()
    } else {
        primary_name
    };
    let mut decision: PolicyDecision = evaluate_mcp_server(profile, candidate);
    if decision.action != PolicyAction::Allow {
        if let Some(alt) = alternate_id
            .map(str::trim)
            .filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case(candidate))
        {
            let alt_decision = evaluate_mcp_server(profile, alt);
            if alt_decision.action == PolicyAction::Allow {
                decision = alt_decision;
            }
        }
    }

    match decision.action {
        PolicyAction::Allow => Ok(()),
        PolicyAction::Warn => {
            log::warn!(
                "mcp_gateway: policy warning action={} profile={} rule={} server={}",
                action_label,
                decision.profile_id,
                decision.rule,
                candidate
            );
            Ok(())
        }
        PolicyAction::Deny => Err(McpPolicyDeniedError {
            profile_id: decision.profile_id,
            server_name: candidate.to_string(),
            reason: decision.reason,
        }),
    }
}

fn canonical_jsonrpc_id(id: &Value) -> Option<String> {
    match id {
        Value::String(_) | Value::Number(_) => serde_json::to_string(id).ok(),
        _ => None,
    }
}

type InFlightIdMap = Arc<Mutex<HashMap<(String, String), u64>>>;

struct InFlightIdGuard {
    map: InFlightIdMap,
    key: (String, String),
    wire_id: u64,
}

impl Drop for InFlightIdGuard {
    fn drop(&mut self) {
        let mut guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if guard.get(&self.key) == Some(&self.wire_id) {
            guard.remove(&self.key);
        }
    }
}

/// Transport configuration for a pooled upstream MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UpstreamTransport {
    Http {
        url: String,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<String, String>,
    },
    Sse {
        url: String,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<String, String>,
    },
    Stdio {
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<PathBuf>,
    },
}

/// Specification of an upstream MCP server registered with the gateway pool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamServerSpec {
    pub server_id: String,
    pub name: String,
    pub transport: UpstreamTransport,
    /// Optional `mcp_servers` registry entry identifier (e.g. `"local/abc123"`)
    /// enabling centralized OAuth PKCE token injection and automatic refresh on
    /// expiry/401.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "oauthServerKey"
    )]
    pub registry_server_id: Option<String>,
}

/// Centralized OAuth PKCE bearer-token provider hook.
///
/// Implementations MUST verify that `destination_url` matches the registered
/// endpoint for `registry_id` before resolving or refreshing bearer credentials.
pub trait OAuthTokenProvider: Send + Sync {
    fn resolve_token(
        &self,
        registry_id: &str,
        destination_url: &str,
        force_refresh: bool,
    ) -> Result<Option<String>>;
}

/// Production OAuth provider delegating directly to `crate::mcp_servers`.
pub struct McpServersOAuthProvider;

impl OAuthTokenProvider for McpServersOAuthProvider {
    fn resolve_token(
        &self,
        registry_id: &str,
        destination_url: &str,
        force_refresh: bool,
    ) -> Result<Option<String>> {
        #[cfg(feature = "desktop")]
        {
            crate::mcp_servers::resolve_gateway_bearer_token(
                registry_id,
                destination_url,
                force_refresh,
            )
        }
        #[cfg(not(feature = "desktop"))]
        {
            let _ = (registry_id, destination_url, force_refresh);
            Ok(None)
        }
    }
}

/// Raw HTTP response returned by an upstream MCP HTTP/SSE endpoint.
#[derive(Debug, Clone)]
pub struct UpstreamHttpResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

/// Abstraction over HTTP transport so unit tests can mock HTTP/SSE upstreams
/// and OAuth 401 refresh flows deterministically without network access.
pub trait UpstreamHttpClient: Send + Sync {
    fn post_json(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> Result<UpstreamHttpResponse>;
}

/// Production `ureq`-based HTTP client for remote/local MCP HTTP & SSE upstreams.
pub struct UreqUpstreamHttpClient {
    agent: ureq::Agent,
}

impl Default for UreqUpstreamHttpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl UreqUpstreamHttpClient {
    pub fn new() -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(DEFAULT_UPSTREAM_RPC_TIMEOUT)
            .timeout_write(Duration::from_secs(10))
            .build();
        Self { agent }
    }
}

impl UpstreamHttpClient for UreqUpstreamHttpClient {
    fn post_json(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> Result<UpstreamHttpResponse> {
        let mut req = self
            .agent
            .post(url)
            .set("Content-Type", "application/json")
            .set("Accept", "application/json, text/event-stream");
        for (name, value) in headers {
            req = req.set(name, value);
        }
        let response = match req.send_bytes(body) {
            Ok(resp) => resp,
            Err(ureq::Error::Status(_, resp)) => resp,
            Err(ureq::Error::Transport(err)) => return Err(anyhow!("upstream transport error: {err}")),
        };
        let status = response.status();
        let content_type = response.header("content-type").map(str::to_owned);
        let mut out = Vec::new();
        response
            .into_reader()
            .take(MAX_HTTP_RESPONSE_BYTES)
            .read_to_end(&mut out)
            .context("read upstream MCP HTTP body")?;
        Ok(UpstreamHttpResponse {
            status,
            content_type,
            body: out,
        })
    }
}

// ------------------------------------------------------------------ multiplexed stdio upstream

type PendingMap = Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>;

/// Single shared stdio MCP upstream child multiplexed across multiple sessions
/// by rewriting/correlating outbound JSON-RPC `id`s and isolating
/// `notifications/cancelled` per `(session_id, client_request_id)`.
pub struct StdioUpstreamProcess {
    pid: u32,
    alive: Arc<AtomicBool>,
    child: Arc<Mutex<Child>>,
    stdin_tx: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    pending: PendingMap,
    in_flight: InFlightIdMap,
    next_wire_id: AtomicU64,
}

impl StdioUpstreamProcess {
    pub fn spawn(
        command: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
        cwd: Option<&PathBuf>,
    ) -> Result<Self> {
        let mut cmd = crate::binpath::command_for(command);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        for (k, v) in env {
            cmd.env(k, v);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                cmd.pre_exec(|| {
                    let _ = libc::setpgid(0, 0);
                    Ok(())
                });
            }
        }

        let mut child = cmd
            .spawn()
            .with_context(|| format!("spawn pooled MCP stdio upstream '{command}'"))?;
        let pid = child.id();
        let mut raw_stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("failed to capture stdio MCP upstream stdin"))?;
        let raw_stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("failed to capture stdio MCP upstream stdout"))?;

        let (stdin_tx, stdin_rx) = mpsc::channel::<Vec<u8>>();
        thread::Builder::new()
            .name(format!("tx-mcp-stdio-in-{pid}"))
            .spawn(move || {
                while let Ok(bytes) = stdin_rx.recv() {
                    if raw_stdin.write_all(&bytes).is_err() || raw_stdin.flush().is_err() {
                        break;
                    }
                }
            })?;

        let alive = Arc::new(AtomicBool::new(true));
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let in_flight: InFlightIdMap = Arc::new(Mutex::new(HashMap::new()));
        let alive_reader = Arc::clone(&alive);
        let pending_reader = Arc::clone(&pending);
        let in_flight_reader = Arc::clone(&in_flight);
        let child_arc = Arc::new(Mutex::new(child));
        let child_reader = Arc::clone(&child_arc);

        thread::Builder::new()
            .name(format!("tx-mcp-stdio-out-{pid}"))
            .spawn(move || {
                let mut reader = BufReader::new(raw_stdout);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
                                continue;
                            };
                            if let Some(wire_id) = frame.get("id").and_then(Value::as_u64) {
                                let waiter = pending_reader
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&wire_id);
                                if let Some(tx) = waiter {
                                    let _ = tx.send(frame);
                                }
                            }
                        }
                    }
                }
                alive_reader.store(false, Ordering::SeqCst);
                pending_reader
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clear();
                in_flight_reader
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clear();
                if let Ok(mut guard) = child_reader.lock() {
                    let _ = guard.wait();
                }
            })?;

        Ok(Self {
            pid,
            alive,
            child: child_arc,
            stdin_tx: Mutex::new(Some(stdin_tx)),
            pending,
            in_flight,
            next_wire_id: AtomicU64::new(1),
        })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn is_alive(&self) -> bool {
        if !self.alive.load(Ordering::SeqCst) {
            return false;
        }
        let Ok(mut guard) = self.child.try_lock() else {
            return true;
        };
        matches!(guard.try_wait(), Ok(None))
    }

    /// Multiplex one JSON-RPC request for `session_id` through this shared stdio
    /// child, rewriting the outbound `id`, isolating `notifications/cancelled`
    /// by `(session_id, client_request_id)`, and restoring the caller's
    /// original `id` on the returned response.
    pub fn call(&self, session_id: &str, mut payload: Value, timeout: Duration) -> Result<Value> {
        if !self.is_alive() {
            bail!("pooled stdio MCP upstream has exited");
        }
        let original_id = payload.get("id").cloned();
        let is_notification = original_id.is_none();

        if is_notification
            && payload.get("method").and_then(Value::as_str) == Some("notifications/cancelled")
        {
            let Some(client_req_id) = payload
                .get("params")
                .and_then(|p| p.get("requestId"))
                .and_then(canonical_jsonrpc_id)
            else {
                // Drop malformed cancellation without forwarding.
                return Ok(json!({ "jsonrpc": "2.0", "result": null }));
            };
            let mapped_wire_id = self
                .in_flight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&(session_id.to_string(), client_req_id))
                .copied();
            let Some(wire_id) = mapped_wire_id else {
                // Unknown or cross-session cancellation: drop silently!
                return Ok(json!({ "jsonrpc": "2.0", "result": null }));
            };
            if let Some(params) = payload.get_mut("params").and_then(Value::as_object_mut) {
                params.insert("requestId".to_string(), json!(wire_id));
            }
            let mut encoded = serde_json::to_vec(&payload)?;
            encoded.push(b'\n');
            self.stdin_tx
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .ok_or_else(|| anyhow!("pooled stdio MCP upstream stdin closed"))
                .and_then(|tx| {
                    tx.send(encoded)
                        .map_err(|_| anyhow!("pooled stdio MCP upstream stdin closed"))
                })?;
            return Ok(json!({ "jsonrpc": "2.0", "result": null }));
        }

        let (wire_id, rx_opt, _in_flight_guard) = if is_notification {
            (None, None, None)
        } else {
            let wid = self.next_wire_id.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = mpsc::channel();
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(wid, tx);
            let in_flight_guard = original_id
                .as_ref()
                .and_then(canonical_jsonrpc_id)
                .map(|cid| {
                    let key = (session_id.to_string(), cid);
                    self.in_flight
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(key.clone(), wid);
                    InFlightIdGuard {
                        map: Arc::clone(&self.in_flight),
                        key,
                        wire_id: wid,
                    }
                });
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("id".to_string(), json!(wid));
            }
            (Some(wid), Some(rx), in_flight_guard)
        };

        let mut encoded = serde_json::to_vec(&payload)?;
        encoded.push(b'\n');
        let send_res = self
            .stdin_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .ok_or_else(|| anyhow!("pooled stdio MCP upstream stdin closed"))
            .and_then(|tx| {
                tx.send(encoded)
                    .map_err(|_| anyhow!("pooled stdio MCP upstream stdin closed"))
            });
        if let Err(err) = send_res {
            if let Some(wid) = wire_id {
                self.pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&wid);
            }
            return Err(err);
        }

        let Some(rx) = rx_opt else {
            return Ok(json!({ "jsonrpc": "2.0", "result": null }));
        };

        let mut response = match rx.recv_timeout(timeout) {
            Ok(resp) => resp,
            Err(err) => {
                if let Some(wid) = wire_id {
                    self.pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&wid);
                }
                bail!("pooled stdio MCP upstream response failed: {err}");
            }
        };

        if let (Some(orig), Some(obj)) = (original_id, response.as_object_mut()) {
            obj.insert("id".to_string(), orig);
        }
        Ok(response)
    }

    pub fn retire_sync(&self, grace: Duration) {
        self.alive.store(false, Ordering::SeqCst);
        self.stdin_tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();

        let deadline = Instant::now() + grace;
        let poll = Duration::from_millis(10);
        while Instant::now() < deadline {
            if let Ok(mut guard) = self.child.try_lock() {
                if matches!(guard.try_wait(), Ok(Some(_))) {
                    return;
                }
            }
            thread::sleep(poll);
        }

        #[cfg(unix)]
        unsafe {
            let _ = libc::kill(-(self.pid as libc::pid_t), libc::SIGKILL);
            let _ = libc::kill(self.pid as libc::pid_t, libc::SIGKILL);
        }
        if let Ok(mut guard) = self.child.try_lock() {
            let _ = guard.kill();
            let _ = guard.wait();
        }
    }
}

// ------------------------------------------------------------------ shared pool

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PooledUpstreamSummary {
    pub server_id: String,
    pub name: String,
    pub transport_kind: String,
    pub refcount: usize,
    pub stdio_running: bool,
    pub stdio_pid: Option<u32>,
    pub total_requests: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamPoolStats {
    pub registered_servers: usize,
    pub live_stdio_processes: usize,
    pub total_session_leases: usize,
    pub total_requests: u64,
    pub stdio_spawns: u64,
    pub oauth_refresh_retries: u64,
    pub idle_reaps: u64,
}

struct PooledEntry {
    spec: UpstreamServerSpec,
    sessions: BTreeSet<String>,
    idle_since: Option<Instant>,
    stdio: Option<Arc<StdioUpstreamProcess>>,
    http_in_flight: InFlightIdMap,
    next_http_wire_id: Arc<AtomicU64>,
    total_requests: u64,
}

struct PoolInner {
    entries: HashMap<String, PooledEntry>,
    total_requests: u64,
    stdio_spawns: u64,
    oauth_refresh_retries: u64,
    idle_reaps: u64,
}

/// Shared upstream MCP server pool multiplexing HTTP, SSE, and stdio servers
/// across sessions with refcounting, idle reaping, security policy enforcement,
/// and centralized OAuth refresh.
pub struct UpstreamMcpPool {
    idle_ttl: Duration,
    rpc_timeout: Duration,
    http_client: Arc<dyn UpstreamHttpClient>,
    oauth_provider: Arc<dyn OAuthTokenProvider>,
    security_profile_resolver: SecurityProfileResolver,
    inner: Mutex<PoolInner>,
}

impl Default for UpstreamMcpPool {
    fn default() -> Self {
        Self::new(
            DEFAULT_UPSTREAM_IDLE_TTL,
            Arc::new(UreqUpstreamHttpClient::new()),
            Arc::new(McpServersOAuthProvider),
        )
    }
}

impl UpstreamMcpPool {
    pub fn new(
        idle_ttl: Duration,
        http_client: Arc<dyn UpstreamHttpClient>,
        oauth_provider: Arc<dyn OAuthTokenProvider>,
    ) -> Self {
        Self::with_security_profile_resolver(
            idle_ttl,
            http_client,
            oauth_provider,
            default_security_profile_resolver(),
        )
    }

    pub fn with_security_profile_resolver(
        idle_ttl: Duration,
        http_client: Arc<dyn UpstreamHttpClient>,
        oauth_provider: Arc<dyn OAuthTokenProvider>,
        security_profile_resolver: SecurityProfileResolver,
    ) -> Self {
        Self {
            idle_ttl,
            rpc_timeout: DEFAULT_UPSTREAM_RPC_TIMEOUT,
            http_client,
            oauth_provider,
            security_profile_resolver,
            inner: Mutex::new(PoolInner {
                entries: HashMap::new(),
                total_requests: 0,
                stdio_spawns: 0,
                oauth_refresh_retries: 0,
                idle_reaps: 0,
            }),
        }
    }

    pub fn idle_ttl(&self) -> Duration {
        self.idle_ttl
    }

    pub fn security_profile_resolver(&self) -> &SecurityProfileResolver {
        &self.security_profile_resolver
    }

    pub fn has_server(&self, server_id: &str) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .contains_key(server_id)
    }

    fn enforce_spec_policy(
        &self,
        spec: &UpstreamServerSpec,
        session_workspace: Option<&Path>,
        action_label: &str,
    ) -> Result<()> {
        let workspace_dir = session_workspace.or(match &spec.transport {
            UpstreamTransport::Stdio { cwd, .. } => cwd.as_deref(),
            UpstreamTransport::Http { .. } | UpstreamTransport::Sse { .. } => None,
        });
        let profile = (self.security_profile_resolver)(workspace_dir);
        enforce_mcp_server_policy(&profile, &spec.name, Some(&spec.server_id), action_label)
            .map_err(anyhow::Error::new)
    }

    /// Register or update an upstream MCP server specification in the pool,
    /// enforcing the active OS security profile's MCP server allowlist.
    pub fn register_server(&self, spec: UpstreamServerSpec) -> Result<()> {
        let server_id = spec.server_id.trim();
        anyhow::ensure!(!server_id.is_empty(), "upstream server_id cannot be empty");
        self.enforce_spec_policy(&spec, None, "register_upstream")?;
        let old_stdio = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = inner.entries.get_mut(server_id) {
                let transport_changed = existing.spec.transport != spec.transport;
                existing.spec = spec;
                if transport_changed {
                    existing.stdio.take()
                } else {
                    None
                }
            } else {
                inner.entries.insert(
                    server_id.to_string(),
                    PooledEntry {
                        spec,
                        sessions: BTreeSet::new(),
                        idle_since: None,
                        stdio: None,
                        http_in_flight: Arc::new(Mutex::new(HashMap::new())),
                        next_http_wire_id: Arc::new(AtomicU64::new(1)),
                        total_requests: 0,
                    },
                );
                None
            }
        };
        if let Some(proc) = old_stdio {
            proc.retire_sync(Duration::from_millis(200));
        }
        Ok(())
    }

    /// Remove a server from the pool and reap its stdio process if running.
    pub fn unregister_server(&self, server_id: &str) -> bool {
        let removed = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .remove(server_id);
        if let Some(entry) = removed {
            if let Some(proc) = entry.stdio {
                proc.retire_sync(Duration::from_millis(200));
            }
            true
        } else {
            false
        }
    }

    /// Acquire a refcounted session lease on `server_id`. For `Stdio` upstreams,
    /// spawns one shared process on the first session and reuses it for all
    /// subsequent sessions. Rolls back the session lease if spawning fails.
    pub fn acquire(&self, server_id: &str, session_id: &str, now: Instant) -> Result<usize> {
        self.acquire_with_lease_flag(server_id, session_id, now)
            .map(|(refcount, _)| refcount)
    }

    fn acquire_with_lease_flag(
        &self,
        server_id: &str,
        session_id: &str,
        now: Instant,
    ) -> Result<(usize, bool)> {
        let (needs_spawn, spawn_spec, newly_acquired, prev_idle_since) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let entry = inner
                .entries
                .get_mut(server_id)
                .ok_or_else(|| anyhow!("unknown MCP upstream server '{server_id}'"))?;
            let newly_acquired = entry.sessions.insert(session_id.to_string());
            let prev_idle_since = entry.idle_since.take();
            let live_stdio = entry.stdio.as_ref().is_some_and(|p| p.is_alive());
            let needs_spawn =
                matches!(entry.spec.transport, UpstreamTransport::Stdio { .. }) && !live_stdio;
            let refcount = entry.sessions.len();
            if !needs_spawn {
                return Ok((refcount, newly_acquired));
            }
            (
                true,
                entry.spec.transport.clone(),
                newly_acquired,
                prev_idle_since,
            )
        };

        if needs_spawn {
            let UpstreamTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } = spawn_spec
            else {
                unreachable!();
            };
            let proc = match StdioUpstreamProcess::spawn(&command, &args, &env, cwd.as_ref()) {
                Ok(p) => Arc::new(p),
                Err(err) => {
                    if newly_acquired {
                        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(entry) = inner.entries.get_mut(server_id) {
                            entry.sessions.remove(session_id);
                            if entry.sessions.is_empty() {
                                entry.idle_since = prev_idle_since.or(Some(now));
                            }
                        }
                    }
                    return Err(err);
                }
            };
            let mut redundant: Option<Arc<StdioUpstreamProcess>> = None;
            let refcount = {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let (spawned_new, refcount) = {
                    let Some(entry) = inner.entries.get_mut(server_id) else {
                        drop(inner);
                        proc.retire_sync(Duration::from_millis(200));
                        bail!("MCP upstream server '{server_id}' was unregistered during spawn");
                    };
                    let spawned_new = if entry.stdio.as_ref().is_some_and(|p| p.is_alive()) {
                        redundant = Some(proc);
                        false
                    } else {
                        if let Some(dead) = entry.stdio.replace(proc) {
                            redundant = Some(dead);
                        }
                        true
                    };
                    if entry.sessions.is_empty() {
                        entry.idle_since = Some(now);
                    }
                    (spawned_new, entry.sessions.len())
                };
                if spawned_new {
                    inner.stdio_spawns += 1;
                }
                refcount
            };
            if let Some(extra) = redundant {
                extra.retire_sync(Duration::from_millis(200));
            }
            return Ok((refcount, newly_acquired));
        }
        Ok((0, newly_acquired))
    }

    /// Release a session's lease on `server_id`. When refcount hits 0, starts
    /// the idle TTL timer.
    pub fn release(&self, server_id: &str, session_id: &str, now: Instant) -> usize {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = inner.entries.get_mut(server_id) else {
            return 0;
        };
        entry.sessions.remove(session_id);
        if entry.sessions.is_empty() {
            entry.idle_since = Some(now);
        }
        entry.sessions.len()
    }

    /// Release all upstream leases held by `session_id` (e.g. on token revocation).
    pub fn release_all_for_session(&self, session_id: &str, now: Instant) -> usize {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut released = 0;
        for entry in inner.entries.values_mut() {
            if entry.sessions.remove(session_id) {
                released += 1;
                if entry.sessions.is_empty() {
                    entry.idle_since = Some(now);
                }
            }
        }
        released
    }

    /// Reap all idle stdio processes whose refcount is 0 for at least `idle_ttl`.
    pub fn reap_idle_at(&self, now: Instant) -> usize {
        let to_retire: Vec<Arc<StdioUpstreamProcess>> = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let mut retired = Vec::new();
            for entry in inner.entries.values_mut() {
                if !entry.sessions.is_empty() {
                    continue;
                }
                let expired = entry
                    .idle_since
                    .is_some_and(|since| now.saturating_duration_since(since) >= self.idle_ttl);
                if expired {
                    if let Some(proc) = entry.stdio.take() {
                        retired.push(proc);
                    }
                    entry.idle_since = None;
                }
            }
            inner.idle_reaps += retired.len() as u64;
            retired
        };
        let count = to_retire.len();
        for proc in to_retire {
            proc.retire_sync(Duration::from_millis(200));
        }
        count
    }

    /// Forward one JSON-RPC payload for `session_id` through the pooled upstream
    /// `server_id`, enforcing the active security profile's MCP allowlist.
    pub fn forward_json_rpc(
        &self,
        server_id: &str,
        session_id: &str,
        payload: Value,
        now: Instant,
    ) -> Result<Value> {
        self.forward_json_rpc_for_workspace(server_id, session_id, None, payload, now)
    }

    /// Forward one JSON-RPC payload for `session_id` with explicit session
    /// workspace scoping so per-project MCP allowlists are enforced on every
    /// dispatch regardless of the upstream's own `cwd`.
    pub fn forward_json_rpc_for_workspace(
        &self,
        server_id: &str,
        session_id: &str,
        session_workspace: Option<&Path>,
        payload: Value,
        now: Instant,
    ) -> Result<Value> {
        let spec_for_policy = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner
                .entries
                .get(server_id)
                .map(|e| e.spec.clone())
                .ok_or_else(|| anyhow!("unknown MCP upstream server '{server_id}'"))?
        };
        self.enforce_spec_policy(&spec_for_policy, session_workspace, "upstream_dispatch")?;

        let (_, newly_acquired) = self.acquire_with_lease_flag(server_id, session_id, now)?;

        let (spec, stdio_proc, http_in_flight, next_http_wire_id) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.total_requests += 1;
            let entry = inner
                .entries
                .get_mut(server_id)
                .ok_or_else(|| anyhow!("unknown MCP upstream server '{server_id}'"))?;
            entry.total_requests += 1;
            (
                entry.spec.clone(),
                entry.stdio.clone(),
                Arc::clone(&entry.http_in_flight),
                Arc::clone(&entry.next_http_wire_id),
            )
        };

        let result = match &spec.transport {
            UpstreamTransport::Stdio { .. } => {
                let proc = stdio_proc
                    .ok_or_else(|| anyhow!("pooled stdio upstream '{server_id}' is not running"))?;
                proc.call(session_id, payload, self.rpc_timeout)
            }
            UpstreamTransport::Http { url, headers } | UpstreamTransport::Sse { url, headers } => {
                self.forward_http_with_oauth(
                    session_id,
                    url,
                    headers,
                    spec.registry_server_id.as_deref(),
                    payload,
                    &http_in_flight,
                    &next_http_wire_id,
                )
            }
        };

        if result.is_err() && newly_acquired {
            self.release(server_id, session_id, now);
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    fn forward_http_with_oauth(
        &self,
        session_id: &str,
        url: &str,
        static_headers: &BTreeMap<String, String>,
        registry_server_id: Option<&str>,
        mut payload: Value,
        http_in_flight: &InFlightIdMap,
        next_http_wire_id: &AtomicU64,
    ) -> Result<Value> {
        let original_id = payload.get("id").cloned();
        let is_notification = original_id.is_none();

        if is_notification
            && payload.get("method").and_then(Value::as_str) == Some("notifications/cancelled")
        {
            let Some(client_req_id) = payload
                .get("params")
                .and_then(|p| p.get("requestId"))
                .and_then(canonical_jsonrpc_id)
            else {
                return Ok(json!({ "jsonrpc": "2.0", "result": null }));
            };
            let mapped_wire_id = http_in_flight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&(session_id.to_string(), client_req_id))
                .copied();
            let Some(wire_id) = mapped_wire_id else {
                // Unknown or cross-session cancellation: drop silently!
                return Ok(json!({ "jsonrpc": "2.0", "result": null }));
            };
            if let Some(params) = payload.get_mut("params").and_then(Value::as_object_mut) {
                params.insert("requestId".to_string(), json!(wire_id));
            }
        }

        let _in_flight_guard = if !is_notification {
            let wid = next_http_wire_id.fetch_add(1, Ordering::Relaxed);
            let guard = original_id
                .as_ref()
                .and_then(canonical_jsonrpc_id)
                .map(|cid| {
                    let key = (session_id.to_string(), cid);
                    http_in_flight
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(key.clone(), wid);
                    InFlightIdGuard {
                        map: Arc::clone(http_in_flight),
                        key,
                        wire_id: wid,
                    }
                });
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("id".to_string(), json!(wid));
            }
            guard
        } else {
            None
        };

        let body = serde_json::to_vec(&payload)?;
        let build_headers = |bearer: Option<String>| -> Vec<(String, String)> {
            let mut hdrs: Vec<(String, String)> = static_headers
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            if let Some(tok) = bearer {
                hdrs.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
                hdrs.push(("Authorization".to_string(), format!("Bearer {tok}")));
            }
            hdrs
        };

        let initial_token = match registry_server_id {
            Some(id) => self.oauth_provider.resolve_token(id, url, false)?,
            None => None,
        };
        let mut resp = self
            .http_client
            .post_json(url, &build_headers(initial_token), &body)?;

        // Centralized single-flight 401 refresh retry for OAuth-backed upstreams.
        if resp.status == 401 {
            if let Some(id) = registry_server_id {
                self.inner
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .oauth_refresh_retries += 1;
                if let Some(refreshed) = self.oauth_provider.resolve_token(id, url, true)? {
                    resp = self
                        .http_client
                        .post_json(url, &build_headers(Some(refreshed)), &body)?;
                }
            }
        }

        if !(200..300).contains(&resp.status) {
            bail!("upstream MCP server returned HTTP {}", resp.status);
        }

        let body_is_empty = resp.body.iter().all(|b| b.is_ascii_whitespace());
        if is_notification {
            if resp.status == 204 || (matches!(resp.status, 200 | 202) && body_is_empty) {
                return Ok(json!({ "jsonrpc": "2.0", "result": null }));
            }
            if resp.status == 202 {
                return Ok(
                    parse_mcp_http_or_sse_body(&resp.body, resp.content_type.as_deref())
                        .unwrap_or_else(|_| json!({ "jsonrpc": "2.0", "result": null })),
                );
            }
        }

        let mut parsed = parse_mcp_http_or_sse_body(&resp.body, resp.content_type.as_deref())?;
        if let (Some(orig), Some(obj)) = (original_id, parsed.as_object_mut()) {
            obj.insert("id".to_string(), orig);
        }
        Ok(parsed)
    }

    pub fn summaries(&self) -> Vec<PooledUpstreamSummary> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<PooledUpstreamSummary> = inner
            .entries
            .values()
            .map(|e| PooledUpstreamSummary {
                server_id: e.spec.server_id.clone(),
                name: e.spec.name.clone(),
                transport_kind: match e.spec.transport {
                    UpstreamTransport::Http { .. } => "http".into(),
                    UpstreamTransport::Sse { .. } => "sse".into(),
                    UpstreamTransport::Stdio { .. } => "stdio".into(),
                },
                refcount: e.sessions.len(),
                stdio_running: e.stdio.as_ref().is_some_and(|p| p.is_alive()),
                stdio_pid: e.stdio.as_ref().map(|p| p.pid()),
                total_requests: e.total_requests,
            })
            .collect();
        out.sort_by(|a, b| a.server_id.cmp(&b.server_id));
        out
    }

    pub fn stats(&self) -> UpstreamPoolStats {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let live_stdio_processes = inner
            .entries
            .values()
            .filter(|e| e.stdio.as_ref().is_some_and(|p| p.is_alive()))
            .count();
        let total_session_leases = inner.entries.values().map(|e| e.sessions.len()).sum();
        UpstreamPoolStats {
            registered_servers: inner.entries.len(),
            live_stdio_processes,
            total_session_leases,
            total_requests: inner.total_requests,
            stdio_spawns: inner.stdio_spawns,
            oauth_refresh_retries: inner.oauth_refresh_retries,
            idle_reaps: inner.idle_reaps,
        }
    }

    /// Synchronously terminate all running pooled stdio processes on shutdown.
    pub fn shutdown_sync(&self, grace: Duration) -> usize {
        let procs: Vec<Arc<StdioUpstreamProcess>> = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner
                .entries
                .values_mut()
                .filter_map(|e| {
                    e.sessions.clear();
                    e.idle_since = None;
                    e.http_in_flight
                        .lock()
                        .unwrap_or_else(|err| err.into_inner())
                        .clear();
                    e.stdio.take()
                })
                .collect()
        };
        let count = procs.len();
        for proc in procs {
            proc.retire_sync(grace);
        }
        count
    }
}

/// Decode either a plain `application/json` body or an SSE (`text/event-stream`)
/// `data: {...}` response payload returned by an MCP upstream server.
pub fn parse_mcp_http_or_sse_body(body: &[u8], content_type: Option<&str>) -> Result<Value> {
    let is_sse = content_type
        .map(|ct| ct.to_ascii_lowercase().contains("text/event-stream"))
        .unwrap_or(false);
    if !is_sse {
        if let Ok(val) = serde_json::from_slice::<Value>(body) {
            return Ok(val);
        }
    }
    let text = std::str::from_utf8(body).context("upstream MCP response was not valid UTF-8")?;
    let mut last_json: Option<Value> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(data) = trimmed.strip_prefix("data:") {
            let payload = data.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(payload) {
                last_json = Some(val);
            }
        }
    }
    last_json.ok_or_else(|| anyhow!("upstream MCP response contained no JSON-RPC payload"))
}
