//! Desktop lifecycle manager, optional local `cloudflared` HTTPS quick-tunnel
//! supervisor, and Tauri commands for the External MCP HTTP + OAuth 2.1 server
//! (Settings → MCP servers → Address, codes and log).
//!
//! Security invariants:
//! - Always binds strictly to loopback (`127.0.0.1:<port>`, `allow_remote = false`).
//! - Disabled by default; starts on app launch only when `settings.external_mcp.enabled` is true.
//! - Never auto-downloads `cloudflared`; only spawns an already-installed local binary
//!   when the user presses a button that says so ("Connect" for an app on the web, or
//!   "Start HTTPS Tunnel"), and always kills it on stop, disable, port change, or app exit.
//! - What outside apps may do is raised only by the person's own choice in this window, and
//!   for a sign-in only after they pressed the number its page shows ([`ExternalMcpManager::answer_sign_in`]).
//! - Static Bearer tokens are never persisted in `settings.json` and never returned by
//!   `external_mcp_status`; they are read on demand only when explicitly requested for copy.

use std::io::{BufRead, BufReader, Read};
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::mcp_http::{
    resolve_or_mint_http_token, rotate_persisted_http_token, spawn_http_server,
    validate_public_url, ExternalMcpRuntimeHandle, HttpMcpConfig,
};
use crate::mcp_oauth::{AuthorizedClientView, ConsentPinView, McpOAuthState, SignInRequestView};
use crate::mcp_policy::{McpAuditEntry, McpAuditLog, McpScopes};
use crate::mcp_server::ControlExecutor;
use crate::store::settings::{
    self, ExternalMcpSettings, ExternalMcpTokenAccess, MAX_EXTERNAL_MCP_PORT, MIN_EXTERNAL_MCP_PORT,
};
use crate::outside_apps::Access;
use crate::AppState;

/// Sent to the window when a sign-in asks or was answered, an app connected, or the address changed.
pub const CHANGED_EVENT: &str = "external_mcp_changed";

const TUNNEL_START_TIMEOUT: Duration = Duration::from_secs(20);
/// A new address is known everywhere only after a while; until then the app at the other end cannot find it.
const ADDRESS_TIMEOUT: Duration = Duration::from_secs(180);
const ADDRESS_RETRY: Duration = Duration::from_secs(3);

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
    /// The public address that has answered from outside, as far as this computer can tell.
    answering: Option<String>,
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

    /// From now on a sign-in asks in the window; `changed` tells it that there is something to show.
    pub fn ask_in_window(&self, changed: impl Fn() + Send + Sync + 'static) {
        self.oauth.ask_in_app(Arc::new(changed));
    }

    pub fn sign_in_waits(&self) -> bool {
        !self.oauth.sign_in_requests().is_empty()
    }

    /// The person's answer to a sign-in: `number` is the one they pressed, none when they refuse. An app is let in only
    /// with the number its page shows, and what it may do is what they chose here.
    pub async fn answer_sign_in(&self, id: &str, number: Option<u8>, access: Access) -> Result<()> {
        let waiting = self.oauth.sign_in_requests().into_iter().find(|request| request.id == id);
        let app = waiting.map(|request| request.client_name).unwrap_or_else(|| "An app".into());
        let audit = |allowed: bool, reason: Option<&str>| self.audit.record(app.clone(), "oauth", "sign-in", "Asked in TerminalX", allowed, reason.map(str::to_owned));
        let Some(number) = number else {
            audit(false, Some("Refused here"));
            return self.oauth.answer_sign_in(id, None).map_err(|error| anyhow::anyhow!(error.description));
        };
        if let Err(error) = self.oauth.check_sign_in_number(id, number) {
            audit(false, Some("Another number was pressed than its page shows"));
            bail!("{}", error.description);
        }
        let before = settings::load_arc().external_mcp.clone();
        let raised = allowing(&before, access);
        if raised.policy() != before.policy() {
            // Only this app was let do more. The apps that are connected already stay where they are, and so does the
            // token, in the same save.
            self.oauth.keep_connected_at(before.policy())?;
            save(&raised)?;
            self.sync_from_settings(&raised).await?;
        }
        let scopes = McpScopes { read: true, write: access.work, machines: access.machines, cloud: access.cloud };
        if let Err(error) = self.oauth.answer_sign_in(id, Some(scopes)) {
            // It ran out in the meantime, so nobody was let in and nothing more is allowed than before.
            save(&before)?;
            self.sync_from_settings(&before).await?;
            bail!("{}", error.description);
        }
        audit(true, None);
        Ok(())
    }

    /// Everything an app on the web needs to reach TerminalX: the server on, an `https` address, and that address
    /// answering. Returns once it does, which can take a minute or two for a new one. Nobody may do more because of
    /// it: what an app gets is decided when it signs in.
    pub async fn go_online(self: Arc<Self>) -> Result<ExternalMcpSettings> {
        let running = self.inner.lock().unwrap_or_else(|e| e.into_inner()).running.is_some();
        let mut cfg = settings::load_arc().external_mcp.clone();
        cfg.enabled = true;
        if !running {
            cfg.port = free_port(cfg.port);
        }
        save(&cfg)?;
        self.sync_from_settings(&cfg).await?;
        self.oauth.changed();
        // The address in effect, not the saved one: a tunnel that runs beside an own address stays, since apps are
        // connected through it, and the new app is given that one too.
        let base = match self.public_base() {
            Some(in_effect) => in_effect,
            None => {
                let manager = Arc::clone(&self);
                tokio::task::spawn_blocking(move || manager.start_tunnel()).await.context("start the address")??
            }
        };
        self.oauth.changed();
        let manager = Arc::clone(&self);
        tokio::task::spawn_blocking(move || manager.wait_for_address(&base)).await.context("wait for the address")??;
        self.oauth.changed();
        Ok(cfg)
    }

    fn public_base(&self) -> Option<String> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).running.as_ref().and_then(|running| running.handle.state.public_base_url())
    }

    fn wait_for_address(&self, base: &str) -> Result<()> {
        let started = Instant::now();
        loop {
            {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let current = guard.running.as_ref().map(|running| running.handle.state.effective_base_url());
                if guard.shutting_down || current.as_deref() != Some(base) {
                    bail!("The address was turned off before it answered.");
                }
            }
            if address_answers(base) {
                self.inner.lock().unwrap_or_else(|e| e.into_inner()).answering = Some(base.to_string());
                return Ok(());
            }
            if started.elapsed() >= ADDRESS_TIMEOUT {
                bail!("{base} was made, but it does not answer yet. That is usually a delay at Cloudflare or a network that blocks it. Try again in a few minutes, or connect an app on this computer, which needs no address.");
            }
            std::thread::sleep(ADDRESS_RETRY);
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
                    running.handle.state.set_token_access(token_scopes(cfg));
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
            token_access: token_scopes(cfg),
            token_file: token_file.clone(),
        };
        let executor = Arc::new(ControlExecutor::full_over_http());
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
        let oauth = Arc::clone(&self.oauth);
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
                // The address is gone: the window says so instead of showing it as if it worked.
                oauth.changed();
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
        let address_answers = guard.answering.is_some() && guard.answering == effective_base;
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
            address_answers,
            cloudflared_available: crate::binpath::resolve("cloudflared").is_some(),
            token_file_path,
            last_error,
            settings: cfg,
            active_pin: self.oauth.active_consent_pin(),
            sign_in_requests: self.oauth.sign_in_requests(),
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

/// `cfg` with at least `access` allowed, for an app that is let in with it. It never takes away what is allowed
/// already, and the token gets nothing of what is new.
fn allowing(cfg: &ExternalMcpSettings, access: Access) -> ExternalMcpSettings {
    let mut raised = ExternalMcpSettings {
        read_only: cfg.read_only && !access.work,
        allow_paired_machines: cfg.allow_paired_machines || access.machines,
        allow_cloud: cfg.allow_cloud || access.cloud,
        ..cfg.clone()
    };
    // What is still not allowed needs no limit of its own.
    raised.token = ExternalMcpTokenAccess {
        work: raised.read_only || (!cfg.read_only && cfg.token.work),
        machines: !raised.allow_paired_machines || (cfg.allow_paired_machines && cfg.token.machines),
        cloud: !raised.allow_cloud || (cfg.allow_cloud && cfg.token.cloud),
    };
    raised
}

/// The token's share after a person changed the switches in Settings: it gets what they switched on just now, and what
/// was on before stays as it was for it. A window that sends an old copy of the settings cannot widen it.
fn token_after(before: &ExternalMcpSettings, now: &ExternalMcpSettings) -> ExternalMcpTokenAccess {
    let share = |was_allowed: bool, allowed: bool, had: bool| !(was_allowed && allowed) || had;
    ExternalMcpTokenAccess {
        work: share(!before.read_only, !now.read_only, before.token.work),
        machines: share(before.allow_paired_machines, now.allow_paired_machines, before.token.machines),
        cloud: share(before.allow_cloud, now.allow_cloud, before.token.cloud),
    }
}

fn token_scopes(cfg: &ExternalMcpSettings) -> McpScopes {
    McpScopes { read: true, write: cfg.token.work, machines: cfg.token.machines, cloud: cfg.token.cloud }
}

fn save(cfg: &ExternalMcpSettings) -> Result<()> {
    validate_settings(cfg)?;
    let mut all = settings::load();
    if all.external_mcp != *cfg {
        all.external_mcp = cfg.clone();
        settings::save(&all)?;
    }
    Ok(())
}

/// `wanted` if nothing else listens there, or else the next free port after it.
fn free_port(wanted: u16) -> u16 {
    (wanted..=MAX_EXTERNAL_MCP_PORT)
        .take(50)
        .find(|port| std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, *port)).is_ok())
        .unwrap_or(wanted)
}

/// Whether TerminalX answers at `base`, asked the way an app on the web asks first. It must be this server: a page of
/// the tunnel's own, or of a network that asks to sign in, is no answer.
fn address_answers(base: &str) -> bool {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(8)).redirects(0).build();
    let Ok(response) = agent.get(&format!("{base}/.well-known/oauth-protected-resource")).call() else { return false };
    let mut text = String::new();
    if response.into_reader().take(64 * 1024).read_to_string(&mut text).is_err() {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(&text).is_ok_and(|found| found["resource"].as_str().is_some_and(|resource| resource.starts_with(base)))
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
    /// The public address was reached from this computer the way an app on the web reaches it.
    #[serde(default)]
    pub address_answers: bool,
    pub cloudflared_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub settings: ExternalMcpSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_pin: Option<ConsentPinView>,
    /// Apps that wait for this person's answer to a sign-in.
    #[serde(default)]
    pub sign_in_requests: Vec<SignInRequestView>,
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

    normalized.token = token_after(&settings::load_arc().external_mcp, &normalized);
    save(&normalized).map_err(|e| format!("{e:#}"))?;

    state
        .external_mcp
        .sync_from_settings(&normalized)
        .await
        .map_err(|e| format!("{e:#}"))?;

    Ok(state.external_mcp.status(normalized))
}

#[tauri::command]
pub async fn external_mcp_answer_sign_in(
    state: State<'_, AppState>,
    id: String,
    number: Option<u8>,
    access: Access,
) -> Result<ExternalMcpStatusView, String> {
    state.external_mcp.answer_sign_in(id.trim(), number, access).await.map_err(|e| format!("{e:#}"))?;
    Ok(state.external_mcp.status(settings::load_arc().external_mcp.clone()))
}

#[tauri::command]
pub async fn external_mcp_go_online(state: State<'_, AppState>) -> Result<ExternalMcpStatusView, String> {
    let cfg = Arc::clone(&state.external_mcp).go_online().await.map_err(|e| format!("{e:#}"))?;
    Ok(state.external_mcp.status(cfg))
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
    fn choosing_access_for_one_app_never_takes_it_from_another() {
        let none = Access::default();
        let start = ExternalMcpSettings::default();
        assert_eq!(allowing(&start, none), start);
        let work = allowing(&start, Access { work: true, ..none });
        assert!(!work.read_only && !work.allow_cloud);
        let both = allowing(&work, Access { machines: true, ..none });
        assert!(!both.read_only && both.allow_paired_machines && !both.allow_cloud);
    }

    #[test]
    fn the_token_gets_only_what_a_person_switches_on_by_hand() {
        let none = Access::default();
        let token = |cfg: &ExternalMcpSettings| cfg.policy().intersect_with_scopes(token_scopes(cfg));
        let start = ExternalMcpSettings::default();
        // An app is let in with everything, then another: the token still only looks.
        let work = allowing(&start, Access { work: true, ..none });
        let all = allowing(&work, Access { work: true, machines: true, cloud: true });
        assert_eq!(token(&all), start.policy());

        // Taking something away gives it nothing, and neither does an old copy of the settings.
        let mut less = ExternalMcpSettings { allow_cloud: false, token: ExternalMcpTokenAccess::default(), ..all.clone() };
        less.token = token_after(&all, &less);
        assert_eq!(token(&less), start.policy());

        // What is switched on by hand is for the token too, and for that alone.
        let mut by_hand = ExternalMcpSettings { allow_cloud: true, ..less.clone() };
        by_hand.token = token_after(&less, &by_hand);
        assert!(token(&by_hand).allow_cloud && token(&by_hand).read_only && !token(&by_hand).allow_paired_machines);

        // A token that was allowed something keeps it when an app gets more.
        let mut open = ExternalMcpSettings { read_only: false, ..start.clone() };
        open.token = token_after(&start, &open);
        let more = allowing(&open, Access { cloud: true, ..none });
        assert!(!token(&more).read_only && !token(&more).allow_cloud && more.allow_cloud);
    }

    #[test]
    fn a_taken_port_is_passed_over() {
        let taken = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = taken.local_addr().unwrap().port();
        assert_ne!(free_port(port), port);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_new_app_gets_the_running_tunnels_address_even_beside_an_own_one() {
        let manager = ExternalMcpManager { oauth: Arc::new(McpOAuthState::in_memory()), audit: Arc::new(McpAuditLog::new()), inner: Mutex::new(ManagerInner::default()) };
        assert_eq!(manager.public_base(), None, "nothing runs yet");
        let own = "https://mcp.example.com";
        let cfg = HttpMcpConfig {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST), port: 0, allow_remote: false, policy: ExternalMcpSettings::default().policy(), public_url: Some(format!("{own}/")),
            token: zeroize::Zeroizing::new("txmcp_test_token_with_enough_entropy_0123456789".into()), token_access: McpScopes::all(), token_file: None,
        };
        let handle = spawn_http_server(Arc::new(ControlExecutor::full_over_http()), cfg, Arc::clone(&manager.oauth), Arc::clone(&manager.audit)).await.unwrap();
        let state = Arc::clone(&handle.state);
        manager.inner.lock().unwrap().running = Some(RunningServer { port: handle.bound_addr.port(), handle, token_file: None });
        assert_eq!(manager.public_base().as_deref(), Some(own));

        // The tunnel is the address in effect. Waiting for the own one would end at once, every time.
        let tunnel = "https://quiet-raccoon-42.trycloudflare.com";
        state.set_public_url(Some(tunnel.into()));
        assert_eq!(manager.public_base().as_deref(), Some(tunnel));
        assert!(manager.wait_for_address(own).unwrap_err().to_string().contains("turned off"));

        // With no public address one is made, not waited for on this computer.
        state.set_public_url(None);
        assert_eq!(manager.public_base(), None);
        manager.stop_all();
    }

    #[test]
    fn an_address_answers_only_when_this_server_is_behind_it() {
        use std::io::Write;
        let serve = |body: String| {
            let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let body = body.replace("BASE", &base);
            std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = stream.read(&mut [0u8; 2048]);
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            });
            base
        };
        assert!(address_answers(&serve("{\"resource\":\"BASE/mcp\"}".into())));
        assert!(!address_answers(&serve("{\"resource\":\"https://other.example.com/mcp\"}".into())));
        assert!(!address_answers(&serve("<html>Sign in to the network</html>".into())));
        assert!(!address_answers("http://127.0.0.1:9"));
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
