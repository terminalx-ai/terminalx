//! Desktop lifecycle manager, optional local `cloudflared` HTTPS quick-tunnel
//! supervisor, and Tauri commands for the External MCP HTTP + OAuth 2.1 server
//! (Settings → MCP servers → Let other apps use TerminalX).
//!
//! Security invariants:
//! - Always binds strictly to loopback (`127.0.0.1:<port>`, `allow_remote = false`).
//! - Disabled by default; starts on app launch only when `settings.external_mcp.enabled` is true.
//! - Never auto-downloads `cloudflared`; only spawns an already-installed local binary
//!   when the user explicitly clicks "Start HTTPS Tunnel", and always kills it on stop,
//!   disable, port change, or app exit.
//! - Static Bearer tokens are never persisted in `settings.json` and never returned by
//!   `external_mcp_status`; they are read on demand only when explicitly requested for copy.

use std::io::{BufRead, BufReader};
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::mcp_http::{
    resolve_or_mint_http_token, rotate_persisted_http_token, spawn_http_server,
    validate_public_url, ExternalMcpRuntimeHandle, HttpMcpConfig,
};
use crate::mcp_oauth::{AuthorizedClientView, ConsentPinView, McpOAuthState};
use crate::mcp_policy::{McpAuditEntry, McpAuditLog};
use crate::mcp_server::ControlExecutor;
use crate::store::settings::{
    self, ExternalMcpSettings, MAX_EXTERNAL_MCP_PORT, MIN_EXTERNAL_MCP_PORT,
};
use crate::AppState;

const TUNNEL_START_TIMEOUT: Duration = Duration::from_secs(20);

struct RunningServer {
    port: u16,
    handle: ExternalMcpRuntimeHandle,
    token_file: Option<PathBuf>,
}

struct ManagedTunnel {
    child: Arc<Mutex<Option<Child>>>,
    public_url: String,
}

fn kill_child_handle(handle: &Arc<Mutex<Option<Child>>>) {
    if let Some(mut child) = handle.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl ManagedTunnel {
    fn stop(&self) {
        kill_child_handle(&self.child);
    }

    fn is_alive(&self) -> bool {
        let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => false,
        }
    }
}

impl Drop for ManagedTunnel {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Default)]
struct ManagerInner {
    running: Option<RunningServer>,
    tunnel: Option<ManagedTunnel>,
    starting_tunnel: Option<Arc<Mutex<Option<Child>>>>,
    shutting_down: bool,
    last_error: Option<String>,
}

/// Shared Desktop supervisor for the External MCP HTTP + OAuth 2.1 server.
pub struct ExternalMcpManager {
    oauth: Arc<McpOAuthState>,
    audit: Arc<McpAuditLog>,
    inner: Mutex<ManagerInner>,
}

impl Default for ExternalMcpManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ExternalMcpManager {
    pub fn new() -> Self {
        let oauth = match McpOAuthState::load_default() {
            Ok(state) => Arc::new(state),
            Err(err) => {
                log::warn!("external MCP OAuth store unavailable, using in-memory store: {err:#}");
                Arc::new(McpOAuthState::in_memory())
            }
        };
        Self {
            oauth,
            audit: Arc::new(McpAuditLog::new()),
            inner: Mutex::new(ManagerInner::default()),
        }
    }

    /// Synchronize the live HTTP server (and tunnel) with `cfg`.
    pub async fn sync_from_settings(&self, cfg: &ExternalMcpSettings) -> Result<()> {
        validate_settings(cfg)?;

        if !cfg.enabled {
            self.stop_all();
            return Ok(());
        }

        // Fast path: already running on the requested port — update live policy & public URL.
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let active_tunnel_url = if let Some(t) = guard.tunnel.as_mut() {
                if t.is_alive() {
                    Some(t.public_url.clone())
                } else {
                    guard.tunnel = None;
                    None
                }
            } else {
                None
            };
            if let Some(running) = guard.running.as_ref() {
                if running.port == cfg.port {
                    running.handle.state.set_policy(cfg.policy());
                    let effective_public = active_tunnel_url.or_else(|| cfg.public_url.clone());
                    running.handle.state.set_public_url(effective_public);
                    guard.last_error = None;
                    return Ok(());
                }
            }
        }

        // Port changed or server wasn't running: stop any old server/tunnel first.
        self.stop_all();

        let (token, token_file) = resolve_or_mint_http_token(None)?;
        let http_cfg = HttpMcpConfig {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: cfg.port,
            allow_remote: false,
            policy: cfg.policy(),
            public_url: cfg.public_url.clone(),
            token,
            token_file: token_file.clone(),
        };
        let executor = Arc::new(ControlExecutor::full_from_env());
        match spawn_http_server(
            executor,
            http_cfg,
            Arc::clone(&self.oauth),
            Arc::clone(&self.audit),
        )
        .await
        {
            Ok(handle) => {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.running = Some(RunningServer {
                    port: cfg.port,
                    handle,
                    token_file,
                });
                guard.last_error = None;
                Ok(())
            }
            Err(err) => {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.last_error = Some(format!("{err:#}"));
                Err(err)
            }
        }
    }

    /// Stop both any running/starting `cloudflared` tunnel and the local HTTP server.
    pub fn stop_all(&self) {
        let (old_running, old_tunnel, old_starting) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.last_error = None;
            (
                guard.running.take(),
                guard.tunnel.take(),
                guard.starting_tunnel.take(),
            )
        };
        if let Some(starting) = old_starting {
            kill_child_handle(&starting);
        }
        if let Some(tunnel) = old_tunnel {
            tunnel.stop();
        }
        if let Some(running) = old_running {
            running.handle.stop();
        }
    }

    /// Clean shutdown hook invoked on app exit / main window teardown.
    pub fn shutdown(&self) {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.shutting_down = true;
        }
        self.stop_all();
    }

    pub fn generate_consent_pin(&self) -> ConsentPinView {
        self.oauth.generate_consent_pin()
    }

    pub fn rotate_token(&self) -> Result<PathBuf> {
        let (new_token, path) = rotate_persisted_http_token()?;
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(running) = guard.running.as_mut() {
            running.handle.state.set_token(new_token);
            running.token_file = Some(path.clone());
        }
        Ok(path)
    }

    pub fn revoke_client(&self, client_id: &str) -> Result<bool> {
        Ok(self.oauth.revoke_client(client_id))
    }

    pub fn revoke_all_clients(&self) -> Result<usize> {
        Ok(self.oauth.revoke_all_clients())
    }

    pub fn clear_audit(&self) {
        self.audit.clear();
    }

    /// Start an opt-in local `cloudflared` quick tunnel forwarding to `127.0.0.1:<port>`.
    pub fn start_tunnel(&self) -> Result<String> {
        let cloudflared = crate::binpath::resolve("cloudflared").ok_or_else(|| {
            anyhow::anyhow!(
                "cloudflared was not found on PATH. Install it (for example: brew install cloudflared) or configure a custom HTTPS Public URL."
            )
        })?;

        let target_port = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.shutting_down {
                bail!("TerminalX is shutting down.");
            }
            if let Some(tunnel) = guard.tunnel.as_ref() {
                if tunnel.is_alive() {
                    return Ok(tunnel.public_url.clone());
                }
            }
            guard.tunnel = None;
            if guard.starting_tunnel.is_some() {
                bail!("An HTTPS tunnel is already starting.");
            }
            let Some(running) = guard.running.as_ref() else {
                bail!("Enable and start the External MCP Server before starting an HTTPS tunnel.");
            };
            running.handle.bound_addr.port()
        };

        let target_url = format!("http://127.0.0.1:{target_port}");
        let mut cmd = Command::new(&cloudflared);
        cmd.args(["tunnel", "--no-autoupdate", "--url", &target_url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd
            .spawn()
            .with_context(|| format!("start cloudflared ({})", cloudflared.display()))?;
        let stderr = child
            .stderr
            .take()
            .context("capture cloudflared stderr for tunnel URL")?;

        // Track the spawned child IMMEDIATELY so shutdown()/stop_tunnel() kills it
        // even if triggered while waiting for cloudflared to print its URL.
        let child_handle = Arc::new(Mutex::new(Some(child)));
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.shutting_down || guard.running.is_none() {
                drop(guard);
                kill_child_handle(&child_handle);
                bail!("External MCP Server stopped while the HTTPS tunnel was starting.");
            }
            guard.starting_tunnel = Some(Arc::clone(&child_handle));
        }

        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        std::thread::Builder::new()
            .name("tx-external-mcp-tunnel".into())
            .spawn(move || {
                let mut tx = Some(tx);
                let mut last_lines = Vec::new();
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    if let Some(url) = extract_trycloudflare_url(&line) {
                        if let Some(sender) = tx.take() {
                            let _ = sender.send(Ok(url));
                        }
                    } else if tx.is_some() {
                        if last_lines.len() >= 8 {
                            last_lines.remove(0);
                        }
                        last_lines.push(line);
                    }
                    // Continue draining stderr until process exit so cloudflared never blocks.
                }
                if let Some(sender) = tx.take() {
                    let detail = last_lines.join(" | ");
                    let _ = sender.send(Err(if detail.is_empty() {
                        "cloudflared exited before reporting a tunnel URL.".into()
                    } else {
                        format!("cloudflared exited before reporting a tunnel URL: {detail}")
                    }));
                }
            })
            .context("spawn cloudflared reader thread")?;

        let public_url = match rx.recv_timeout(TUNNEL_START_TIMEOUT) {
            Ok(Ok(url)) => url,
            Ok(Err(detail)) => {
                {
                    let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    guard.starting_tunnel = None;
                }
                kill_child_handle(&child_handle);
                bail!("{detail}");
            }
            Err(_) => {
                {
                    let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    guard.starting_tunnel = None;
                }
                kill_child_handle(&child_handle);
                bail!("Timed out waiting for cloudflared to assign an https://*.trycloudflare.com URL.");
            }
        };

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.starting_tunnel = None;
        if guard.shutting_down {
            drop(guard);
            kill_child_handle(&child_handle);
            bail!("TerminalX is shutting down.");
        }
        let Some(running) = guard.running.as_ref() else {
            drop(guard);
            kill_child_handle(&child_handle);
            bail!("External MCP Server stopped while the HTTPS tunnel was starting.");
        };
        if running.handle.bound_addr.port() != target_port {
            drop(guard);
            kill_child_handle(&child_handle);
            bail!("External MCP Server port changed while the HTTPS tunnel was starting.");
        }
        let still_alive = child_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_mut()
            .is_some_and(|c| matches!(c.try_wait(), Ok(None)));
        if !still_alive {
            drop(guard);
            kill_child_handle(&child_handle);
            bail!("HTTPS tunnel was cancelled during startup.");
        }
        running.handle.state.set_public_url(Some(public_url.clone()));
        guard.tunnel = Some(ManagedTunnel {
            child: child_handle,
            public_url: public_url.clone(),
        });
        guard.last_error = None;
        Ok(public_url)
    }

    /// Stop the managed `cloudflared` tunnel and restore any user-configured `public_url`.
    pub fn stop_tunnel(&self, fallback_public_url: Option<String>) {
        let (old_tunnel, old_starting) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let old = guard.tunnel.take();
            let starting = guard.starting_tunnel.take();
            if let Some(running) = guard.running.as_ref() {
                running.handle.state.set_public_url(fallback_public_url);
            }
            (old, starting)
        };
        if let Some(starting) = old_starting {
            kill_child_handle(&starting);
        }
        if let Some(tunnel) = old_tunnel {
            tunnel.stop();
        }
    }

    pub fn status(&self, cfg: ExternalMcpSettings) -> ExternalMcpStatusView {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        // Clean up any tunnel that died unexpectedly.
        if let Some(tunnel) = guard.tunnel.as_mut() {
            if !tunnel.is_alive() {
                guard.tunnel = None;
                if let Some(running) = guard.running.as_ref() {
                    running.handle.state.set_public_url(cfg.public_url.clone());
                }
            }
        }
        let running = guard.running.is_some();
        let bind_base = guard
            .running
            .as_ref()
            .map(|r| format!("http://{}", r.handle.bound_addr));
        let effective_base = guard
            .running
            .as_ref()
            .map(|r| r.handle.state.effective_base_url());
        let tunnel_url = guard.tunnel.as_ref().map(|t| t.public_url.clone());
        let tunnel_running = tunnel_url.is_some();
        let token_file_path = guard
            .running
            .as_ref()
            .and_then(|r| r.token_file.as_ref())
            .map(|p| p.display().to_string())
            .or_else(|| {
                crate::store::root()
                    .ok()
                    .map(|r| r.join("run").join("mcp-http.token").display().to_string())
            });
        let last_error = guard.last_error.clone();
        drop(guard);

        let bind_url = bind_base.as_ref().map(|b| format!("{b}/mcp"));
        let effective_url = effective_base.as_ref().map(|b| format!("{b}/mcp"));
        let oauth_metadata_url = effective_base
            .as_ref()
            .map(|b| format!("{b}/.well-known/oauth-protected-resource"));

        ExternalMcpStatusView {
            running,
            bind_url,
            effective_url,
            oauth_metadata_url,
            tunnel_running,
            tunnel_url,
            cloudflared_available: crate::binpath::resolve("cloudflared").is_some(),
            token_file_path,
            last_error,
            settings: cfg,
            active_pin: self.oauth.active_consent_pin(),
            authorized_clients: self.oauth.list_authorized_clients(),
            recent_audit: self.audit.recent(50),
        }
    }

    pub fn client_config(
        &self,
        cfg: &ExternalMcpSettings,
        include_token: bool,
    ) -> Result<ExternalMcpClientSnippets> {
        let status = self.status(cfg.clone());
        let effective_url = status
            .effective_url
            .unwrap_or_else(|| format!("http://127.0.0.1:{}/mcp", cfg.port));

        let mut stdio_args = vec!["mcp".to_string(), "--full".to_string()];
        if cfg.read_only {
            stdio_args.push("--read-only".into());
        }
        if cfg.allow_paired_machines {
            stdio_args.push("--allow-machines".into());
        }
        if cfg.allow_cloud {
            stdio_args.push("--allow-cloud".into());
        }

        let stdio_json = serde_json::to_string_pretty(&serde_json::json!({
            "mcpServers": {
                "terminalx": {
                    "command": "terminalx",
                    "args": stdio_args
                }
            }
        }))?;

        let bearer_token = if include_token {
            let (tok, _) = resolve_or_mint_http_token(None)?;
            Some((*tok).clone())
        } else {
            None
        };
        let auth_header_value = bearer_token
            .as_deref()
            .map(|t| format!("Bearer {t}"))
            .unwrap_or_else(|| "Bearer $TERMINALX_MCP_HTTP_TOKEN".into());

        let http_json = serde_json::to_string_pretty(&serde_json::json!({
            "mcpServers": {
                "terminalx": {
                    "type": "streamable-http",
                    "url": effective_url,
                    "headers": {
                        "Authorization": auth_header_value
                    }
                }
            }
        }))?;

        let responses_api_json = serde_json::to_string_pretty(&serde_json::json!({
            "tools": [
                {
                    "type": "mcp",
                    "server_label": "terminalx",
                    "server_url": effective_url,
                    "headers": {
                        "Authorization": auth_header_value
                    },
                    "require_approval": "always"
                }
            ]
        }))?;

        Ok(ExternalMcpClientSnippets {
            mcp_url: effective_url,
            stdio_json,
            http_json,
            responses_api_json,
            bearer_token,
        })
    }
}

/// Validate `ExternalMcpSettings` before saving or applying.
pub fn validate_settings(cfg: &ExternalMcpSettings) -> Result<()> {
    if cfg.port < MIN_EXTERNAL_MCP_PORT {
        bail!("External MCP port must be between {MIN_EXTERNAL_MCP_PORT} and {MAX_EXTERNAL_MCP_PORT}.");
    }
    if let Some(raw_url) = cfg.public_url.as_deref() {
        validate_public_url(raw_url)?;
    }
    Ok(())
}

/// Parse a `https://<label>.trycloudflare.com` quick-tunnel URL from a `cloudflared` stderr line.
pub(crate) fn extract_trycloudflare_url(line: &str) -> Option<String> {
    for token in line.split_whitespace() {
        let candidate = token.trim_matches(|c: char| matches!(c, '|' | '"' | '\'' | '(' | ')' | '[' | ']' | ','));
        if !candidate.starts_with("https://") {
            continue;
        }
        let Ok(parsed) = url::Url::parse(candidate) else {
            continue;
        };
        if parsed.scheme() != "https"
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            continue;
        }
        if let Some(url::Host::Domain(host)) = parsed.host() {
            let lower = host.to_ascii_lowercase();
            if let Some(sub) = lower.strip_suffix(".trycloudflare.com") {
                if !sub.is_empty()
                    && !sub.contains('.')
                    && sub.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    let clean = format!("https://{lower}");
                    if validate_public_url(&clean).is_ok() {
                        return Some(clean);
                    }
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpStatusView {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bind_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth_metadata_url: Option<String>,
    pub tunnel_running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tunnel_url: Option<String>,
    pub cloudflared_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub settings: ExternalMcpSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_pin: Option<ConsentPinView>,
    pub authorized_clients: Vec<AuthorizedClientView>,
    pub recent_audit: Vec<McpAuditEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpClientSnippets {
    pub mcp_url: String,
    pub stdio_json: String,
    pub http_json: String,
    pub responses_api_json: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearer_token: Option<String>,
}

#[tauri::command]
pub async fn external_mcp_status(state: State<'_, AppState>) -> Result<ExternalMcpStatusView, String> {
    let cfg = settings::load_arc().external_mcp.clone();
    Ok(state.external_mcp.status(cfg))
}

#[tauri::command]
pub async fn external_mcp_update_settings(
    state: State<'_, AppState>,
    settings_input: ExternalMcpSettings,
) -> Result<ExternalMcpStatusView, String> {
    let mut normalized = settings_input;
    normalized.public_url = normalized
        .public_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('/').to_string());
    validate_settings(&normalized).map_err(|e| format!("{e:#}"))?;

    let mut all = settings::load();
    all.external_mcp = normalized.clone();
    settings::save(&all).map_err(|e| format!("{e:#}"))?;

    state
        .external_mcp
        .sync_from_settings(&normalized)
        .await
        .map_err(|e| format!("{e:#}"))?;

    Ok(state.external_mcp.status(normalized))
}

#[tauri::command]
pub async fn external_mcp_generate_consent_pin(
    state: State<'_, AppState>,
) -> Result<ExternalMcpStatusView, String> {
    let _ = state.external_mcp.generate_consent_pin();
    let cfg = settings::load_arc().external_mcp.clone();
    Ok(state.external_mcp.status(cfg))
}

#[tauri::command]
pub async fn external_mcp_rotate_token(
    state: State<'_, AppState>,
) -> Result<ExternalMcpStatusView, String> {
    state
        .external_mcp
        .rotate_token()
        .map_err(|e| format!("{e:#}"))?;
    let cfg = settings::load_arc().external_mcp.clone();
    Ok(state.external_mcp.status(cfg))
}

#[tauri::command]
pub async fn external_mcp_revoke_client(
    state: State<'_, AppState>,
    client_id: String,
) -> Result<ExternalMcpStatusView, String> {
    state
        .external_mcp
        .revoke_client(client_id.trim())
        .map_err(|e| format!("{e:#}"))?;
    let cfg = settings::load_arc().external_mcp.clone();
    Ok(state.external_mcp.status(cfg))
}

#[tauri::command]
pub async fn external_mcp_revoke_all_clients(
    state: State<'_, AppState>,
) -> Result<ExternalMcpStatusView, String> {
    state
        .external_mcp
        .revoke_all_clients()
        .map_err(|e| format!("{e:#}"))?;
    let cfg = settings::load_arc().external_mcp.clone();
    Ok(state.external_mcp.status(cfg))
}

#[tauri::command]
pub async fn external_mcp_clear_audit(
    state: State<'_, AppState>,
) -> Result<ExternalMcpStatusView, String> {
    state.external_mcp.clear_audit();
    let cfg = settings::load_arc().external_mcp.clone();
    Ok(state.external_mcp.status(cfg))
}

#[tauri::command]
pub async fn external_mcp_tunnel_start(
    state: State<'_, AppState>,
) -> Result<ExternalMcpStatusView, String> {
    let mgr = Arc::clone(&state.external_mcp);
    tokio::task::spawn_blocking(move || mgr.start_tunnel())
        .await
        .map_err(|e| format!("tunnel task failed: {e}"))?
        .map_err(|e| format!("{e:#}"))?;
    let cfg = settings::load_arc().external_mcp.clone();
    Ok(state.external_mcp.status(cfg))
}

#[tauri::command]
pub async fn external_mcp_tunnel_stop(
    state: State<'_, AppState>,
) -> Result<ExternalMcpStatusView, String> {
    let cfg = settings::load_arc().external_mcp.clone();
    let mgr = Arc::clone(&state.external_mcp);
    let fallback = cfg.public_url.clone();
    tokio::task::spawn_blocking(move || mgr.stop_tunnel(fallback))
        .await
        .map_err(|e| format!("tunnel stop failed: {e}"))?;
    Ok(state.external_mcp.status(cfg))
}

#[tauri::command]
pub async fn external_mcp_client_config(
    state: State<'_, AppState>,
    include_token: Option<bool>,
) -> Result<ExternalMcpClientSnippets, String> {
    let cfg = settings::load_arc().external_mcp.clone();
    state
        .external_mcp
        .client_config(&cfg, include_token.unwrap_or(false))
        .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_valid_trycloudflare_url_only() {
        assert_eq!(
            extract_trycloudflare_url("2026-12-21T10:00:00Z INF |  https://quiet-raccoon-42.trycloudflare.com  |"),
            Some("https://quiet-raccoon-42.trycloudflare.com".into())
        );
        assert_eq!(
            extract_trycloudflare_url("http://quiet-raccoon-42.trycloudflare.com"),
            None
        );
        assert_eq!(
            extract_trycloudflare_url("https://evil.example.com/trycloudflare.com"),
            None
        );
        assert_eq!(
            extract_trycloudflare_url("https://a.b.trycloudflare.com"),
            None
        );
        assert_eq!(
            extract_trycloudflare_url("https://user:pass@quiet-raccoon-42.trycloudflare.com"),
            None
        );
    }

    #[test]
    fn validates_settings_port_and_public_url() {
        let mut cfg = ExternalMcpSettings::default();
        assert!(validate_settings(&cfg).is_ok());

        cfg.port = 80;
        assert!(validate_settings(&cfg).is_err());

        cfg.port = 7742;
        cfg.public_url = Some("https://mcp.example.com".into());
        assert!(validate_settings(&cfg).is_ok());

        cfg.public_url = Some("http://mcp.example.com".into());
        assert!(validate_settings(&cfg).is_err());
    }

    #[test]
    fn client_config_never_embeds_raw_token_unless_explicitly_requested() {
        let mgr = ExternalMcpManager::new();
        let cfg = ExternalMcpSettings::default();
        let snippets = mgr.client_config(&cfg, false).unwrap();
        assert!(snippets.bearer_token.is_none());
        assert!(snippets.http_json.contains("$TERMINALX_MCP_HTTP_TOKEN"));
        assert!(snippets.stdio_json.contains("--read-only"));
        assert!(!snippets.stdio_json.contains("--allow-machines"));
        assert!(!snippets.stdio_json.contains("--allow-cloud"));
    }
}
