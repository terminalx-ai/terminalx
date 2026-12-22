//! Sleep/wake reconnect hardening, pending RPC failure signaling, idempotent
//! remote Swarm wake re-pokes, and cross-platform (Windows/Linux) safety helpers.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Bounded post-sleep liveness check timeout (fail fast on half-open sockets).
pub const WAKE_LIVENESS_TIMEOUT: Duration = Duration::from_secs(3);
/// Total post-sleep route probe budget before falling back to the next tier.
pub const WAKE_PROBE_BUDGET: Duration = Duration::from_secs(8);
/// Deduplication window for simultaneous sleep-wake + network-interface bursts.
pub const WAKE_DEBOUNCE_WINDOW: Duration = Duration::from_millis(1_500);
/// Silence duration after which an unacknowledged socket is considered stale.
pub const STALE_SOCKET_SILENCE_MS: u64 = 45_000;
/// Maximum automatic re-poke attempts for an orphaned remote Swarm wake.
pub const MAX_WAKE_REPOKE_ATTEMPTS: u32 = 3;
/// Maximum age of an orphaned Swarm wake eligible for re-poke on reconnect (10 min).
pub const ORPHAN_WAKE_TTL_MS: u64 = 10 * 60 * 1_000;

/// Compute a tightened deadline for an in-flight liveness check upon system wake.
///
/// If a periodic check was already running with a longer timeout (e.g. 10s),
/// this clamps it down to `now + WAKE_LIVENESS_TIMEOUT` (3s) so stale sockets
/// fail quickly instead of hanging across sleep/wake.
pub fn bounded_wake_check_deadline(existing: Option<Instant>, now: Instant) -> Instant {
    let wake_cap = now + WAKE_LIVENESS_TIMEOUT;
    match existing {
        Some(deadline) => deadline.min(wake_cap),
        None => wake_cap,
    }
}

/// Returns `true` when a socket should be treated as stale after wake or extended silence.
pub fn is_socket_stale(last_rx_ms: u64, woke_at_ms: Option<u64>, now_ms: u64) -> bool {
    if let Some(woke_at) = woke_at_ms {
        if woke_at >= last_rx_ms {
            return true;
        }
    }
    now_ms.saturating_sub(last_rx_ms) >= STALE_SOCKET_SILENCE_MS
}

/// Deduplicates rapid wake + interface-change bursts into monotonic wake epochs.
#[derive(Debug, Default)]
pub struct WakeDebounce {
    last_wake: Option<Instant>,
    epoch: u64,
}

impl WakeDebounce {
    /// Record a wake or network transition. Returns `Some(epoch)` when callers
    /// should trigger a fresh probe, or `None` when suppressed inside the
    /// debounce window after an already-triggered wake.
    pub fn record(&mut self, is_system_wake: bool, now: Instant) -> Option<u64> {
        if let Some(prev) = self.last_wake {
            if !is_system_wake && now.saturating_duration_since(prev) < WAKE_DEBOUNCE_WINDOW {
                return None;
            }
            if is_system_wake && now.saturating_duration_since(prev) < Duration::from_millis(250) {
                return None;
            }
        }
        self.last_wake = Some(now);
        self.epoch = self.epoch.saturating_add(1);
        Some(self.epoch)
    }

    pub fn current_epoch(&self) -> u64 {
        self.epoch
    }
}

// ---------------------------------------------------------------- Pending RPC tracking

/// An in-flight RPC request tracked so link drops or sleep/wake never leave it hanging.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRpcEntry {
    pub request_id: String,
    pub method: String,
    pub peer_id: u64,
    pub link_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    pub started_at_ms: u64,
    pub deadline_ms: u64,
}

/// Clean failure/retry signal produced when an in-flight RPC is aborted by disconnect or wake.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRpcFailure {
    pub request_id: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    pub retryable: bool,
    pub reason: String,
}

// ---------------------------------------------------------------- Idempotent Swarm wake tracking

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SwarmWakeStatus {
    InFlight,
    Acknowledged,
    Orphaned,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmWakeRecord {
    pub swarm_id: String,
    pub worker_name: String,
    pub through_seq: u64,
    pub peer_id: u64,
    pub status: SwarmWakeStatus,
    pub started_at_ms: u64,
    pub attempts: u32,
}

/// Decision returned by [`WakeReconnectCoordinator::begin_swarm_wake`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WakeDispatchDecision {
    /// Proceed with waking the worker.
    Dispatch,
    /// Identical `(swarm_id, worker_name, through_seq)` wake is already active or completed.
    Deduplicated,
    /// Exceeded bounded re-poke attempts.
    BudgetExhausted,
}

/// Summary returned when a peer disconnects so callers can fail pending RPCs cleanly
/// and track orphaned Swarm wakes for reconnect re-pokes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DisconnectRecoveryReport {
    pub failed_rpcs: Vec<PendingRpcFailure>,
    pub orphaned_wakes: Vec<SwarmWakeRecord>,
}

struct CoordinatorInner {
    pending_rpcs: HashMap<String, PendingRpcEntry>,
    swarm_wakes: HashMap<(String, String, u64), SwarmWakeRecord>,
    /// Bounded set of recently disconnected peer IDs so concurrent `begin_swarm_wake`
    /// calls racing with `on_peer_disconnected` immediately create `Orphaned` records.
    disconnected_peers: std::collections::VecDeque<u64>,
}

/// Coordinates pending RPC failure signaling and idempotent Swarm wake recovery across
/// peer disconnects and post-sleep reconnects.
#[derive(Clone, Default)]
pub struct WakeReconnectCoordinator {
    inner: std::sync::Arc<Mutex<CoordinatorInner>>,
}

impl Default for CoordinatorInner {
    fn default() -> Self {
        Self {
            pending_rpcs: HashMap::new(),
            swarm_wakes: HashMap::new(),
            disconnected_peers: std::collections::VecDeque::new(),
        }
    }
}

impl WakeReconnectCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    /// Track a newly received/sent RPC request until completion, timeout, or peer disconnect.
    pub fn register_pending_rpc(&self, entry: PendingRpcEntry) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_rpcs
            .insert(entry.request_id.clone(), entry);
    }

    /// Mark a tracked RPC request completed cleanly.
    pub fn complete_pending_rpc(&self, request_id: &str) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_rpcs
            .remove(request_id)
            .is_some()
    }

    /// Fail every pending RPC request whose deadline has passed.
    pub fn evict_expired_rpcs(&self, now_ms: u64) -> Vec<PendingRpcFailure> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let expired_ids: Vec<String> = inner
            .pending_rpcs
            .iter()
            .filter(|(_, entry)| entry.deadline_ms <= now_ms)
            .map(|(id, _)| id.clone())
            .collect();
        expired_ids
            .into_iter()
            .filter_map(|id| inner.pending_rpcs.remove(&id))
            .map(|entry| PendingRpcFailure {
                request_id: entry.request_id,
                method: entry.method,
                idempotency_key: entry.idempotency_key,
                retryable: true,
                reason: "rpc_wake_probe_timeout".to_string(),
            })
            .collect()
    }

    /// Fail every pending RPC tied to a stale link generation after wake/promotion.
    pub fn fail_stale_link_rpcs(&self, stale_link_generation: u64, reason: &str) -> Vec<PendingRpcFailure> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let stale_ids: Vec<String> = inner
            .pending_rpcs
            .iter()
            .filter(|(_, entry)| entry.link_generation == stale_link_generation)
            .map(|(id, _)| id.clone())
            .collect();
        stale_ids
            .into_iter()
            .filter_map(|id| inner.pending_rpcs.remove(&id))
            .map(|entry| PendingRpcFailure {
                request_id: entry.request_id,
                method: entry.method,
                idempotency_key: entry.idempotency_key,
                retryable: true,
                reason: reason.to_string(),
            })
            .collect()
    }

    /// Begin or deduplicate a remote Swarm wake for `(swarm_id, worker_name, through_seq)`.
    pub fn begin_swarm_wake(
        &self,
        swarm_id: &str,
        worker_name: &str,
        through_seq: u64,
        peer_id: u64,
        now_ms: u64,
    ) -> WakeDispatchDecision {
        self.begin_swarm_wake_checked(swarm_id, worker_name, through_seq, peer_id, false, now_ms)
    }

    /// Begin or deduplicate a remote Swarm wake while synchronizing with peer disconnect state.
    /// If `peer_gone` is true OR `peer_id` already completed `on_peer_disconnected`, the wake
    /// record is inserted/marked `Orphaned` immediately so reconnect recovery never misses it.
    pub fn begin_swarm_wake_checked(
        &self,
        swarm_id: &str,
        worker_name: &str,
        through_seq: u64,
        peer_id: u64,
        peer_gone: bool,
        now_ms: u64,
    ) -> WakeDispatchDecision {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let is_disconnected = peer_gone || inner.disconnected_peers.contains(&peer_id);
        let initial_status = if is_disconnected {
            SwarmWakeStatus::Orphaned
        } else {
            SwarmWakeStatus::InFlight
        };
        let key = (swarm_id.to_string(), worker_name.to_string(), through_seq);
        if let Some(existing) = inner.swarm_wakes.get_mut(&key) {
            match existing.status {
                SwarmWakeStatus::Acknowledged => {
                    return WakeDispatchDecision::Deduplicated;
                }
                SwarmWakeStatus::InFlight => {
                    if is_disconnected && existing.peer_id == peer_id {
                        existing.status = SwarmWakeStatus::Orphaned;
                    }
                    return WakeDispatchDecision::Deduplicated;
                }
                SwarmWakeStatus::Orphaned => {
                    if is_disconnected {
                        return WakeDispatchDecision::Deduplicated;
                    }
                    if existing.attempts >= MAX_WAKE_REPOKE_ATTEMPTS {
                        return WakeDispatchDecision::BudgetExhausted;
                    }
                    existing.status = SwarmWakeStatus::InFlight;
                    existing.peer_id = peer_id;
                    existing.started_at_ms = now_ms;
                    existing.attempts = existing.attempts.saturating_add(1);
                    return WakeDispatchDecision::Dispatch;
                }
            }
        }
        inner.swarm_wakes.insert(
            key,
            SwarmWakeRecord {
                swarm_id: swarm_id.to_string(),
                worker_name: worker_name.to_string(),
                through_seq,
                peer_id,
                status: initial_status,
                started_at_ms: now_ms,
                attempts: 1,
            },
        );
        WakeDispatchDecision::Dispatch
    }

    /// Mark a remote Swarm wake acknowledged so future reconnects never double-poke it,
    /// bounding retained acknowledged records so long-running servers never grow unbounded.
    pub fn ack_swarm_wake(&self, swarm_id: &str, worker_name: &str, through_seq: u64) {
        const MAX_ACKED_WAKES: usize = 512;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = (swarm_id.to_string(), worker_name.to_string(), through_seq);
        if let Some(record) = inner.swarm_wakes.get_mut(&key) {
            record.status = SwarmWakeStatus::Acknowledged;
        }
        let acked_count = inner
            .swarm_wakes
            .values()
            .filter(|w| w.status == SwarmWakeStatus::Acknowledged)
            .count();
        if acked_count > MAX_ACKED_WAKES {
            let mut acked: Vec<((String, String, u64), u64)> = inner
                .swarm_wakes
                .iter()
                .filter(|(_, w)| w.status == SwarmWakeStatus::Acknowledged)
                .map(|(k, w)| (k.clone(), w.started_at_ms))
                .collect();
            acked.sort_by_key(|(_, ts)| *ts);
            let remove_n = acked_count - MAX_ACKED_WAKES;
            for (k, _) in acked.into_iter().take(remove_n) {
                inner.swarm_wakes.remove(&k);
            }
        }
    }

    /// Handle peer disconnect: cleanly fail all pending RPCs for `peer_id` and mark
    /// any in-flight Swarm wakes from that peer as `Orphaned` for idempotent re-poke.
    pub fn on_peer_disconnected(&self, peer_id: u64, reason: &str) -> DisconnectRecoveryReport {
        const MAX_DISCONNECTED_PEERS: usize = 2048;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.disconnected_peers.contains(&peer_id) {
            inner.disconnected_peers.push_back(peer_id);
            while inner.disconnected_peers.len() > MAX_DISCONNECTED_PEERS {
                inner.disconnected_peers.pop_front();
            }
        }
        let rpc_ids: Vec<String> = inner
            .pending_rpcs
            .iter()
            .filter(|(_, entry)| entry.peer_id == peer_id)
            .map(|(id, _)| id.clone())
            .collect();
        let failed_rpcs: Vec<PendingRpcFailure> = rpc_ids
            .into_iter()
            .filter_map(|id| inner.pending_rpcs.remove(&id))
            .map(|entry| PendingRpcFailure {
                request_id: entry.request_id,
                method: entry.method,
                idempotency_key: entry.idempotency_key,
                retryable: true,
                reason: reason.to_string(),
            })
            .collect();

        let mut orphaned_wakes = Vec::new();
        for wake in inner.swarm_wakes.values_mut() {
            if wake.peer_id == peer_id && wake.status == SwarmWakeStatus::InFlight {
                wake.status = SwarmWakeStatus::Orphaned;
                orphaned_wakes.push(wake.clone());
            }
        }
        DisconnectRecoveryReport {
            failed_rpcs,
            orphaned_wakes,
        }
    }

    /// Return orphaned Swarm wakes still within TTL so a reconnected peer can re-poke
    /// them idempotently without leaving parked workers stranded after sleep/wake.
    pub fn collect_orphaned_wakes(&self, now_ms: u64) -> Vec<SwarmWakeRecord> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.swarm_wakes.retain(|_, wake| {
            wake.status != SwarmWakeStatus::Orphaned
                || now_ms.saturating_sub(wake.started_at_ms) <= ORPHAN_WAKE_TTL_MS
        });
        let mut wakes: Vec<SwarmWakeRecord> = inner
            .swarm_wakes
            .values()
            .filter(|wake| {
                wake.status == SwarmWakeStatus::Orphaned
                    && wake.attempts < MAX_WAKE_REPOKE_ATTEMPTS
            })
            .cloned()
            .collect();
        wakes.sort_by_key(|w| w.through_seq);
        wakes
    }

    pub fn pending_rpc_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_rpcs
            .len()
    }
}

// ---------------------------------------------------------------- Cross-platform helpers (Windows & Linux)

/// Quote a single argument safely for Windows `CommandLineToArgvW` command construction.
///
/// Rejects NUL, CR, and LF bytes which cannot be safely represented across Windows
/// process argument boundaries.
pub fn quote_win32_arg(arg: &str) -> Result<String, String> {
    if arg.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return Err("Windows command argument contains forbidden control characters".to_string());
    }
    if arg.is_empty() {
        return Ok("\"\"".to_string());
    }
    let needs_quotes = arg
        .bytes()
        .any(|b| matches!(b, b' ' | b'\t' | b'"' | b'&' | b'|' | b'<' | b'>' | b'^' | b'%'));
    if !needs_quotes {
        return Ok(arg.to_string());
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            // Escape all preceding backslashes plus the quote itself.
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    // Escape trailing backslashes before closing quote.
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    Ok(out)
}

/// Normalize and validate a Windows (`win32`) filesystem path (drive-letter or UNC)
/// for SSH identity files, config paths, and workspace roots.
pub fn normalize_win32_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Windows path cannot be empty".to_string());
    }
    if trimmed.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return Err("Windows path contains forbidden control characters".to_string());
    }
    if trimmed.starts_with(r"\\?\") {
        let rest = &trimmed[4..];
        return Ok(format!(r"\\?\{}", rest.replace('/', r"\")));
    }
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        let rest = trimmed.trim_start_matches(['\\', '/']);
        if rest.is_empty() {
            return Err("UNC path must specify a server and share".to_string());
        }
        return Ok(format!(r"\\{}", rest.replace('/', r"\")));
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = (bytes[0] as char).to_ascii_uppercase();
        let rest = trimmed[2..].replace('/', r"\");
        return Ok(format!("{drive}:{rest}"));
    }
    Ok(trimmed.replace('/', r"\"))
}

/// Build a direct Windows OpenSSH argv vector (never invoking `cmd.exe /C`) with
/// normalized identity/config paths and validated arguments.
pub fn build_win32_ssh_tunnel_argv(
    ssh_exe: &str,
    target: &str,
    ssh_port: Option<u16>,
    identity_file: Option<&str>,
    config_path: Option<&str>,
    local_port: u16,
    remote_port: u16,
) -> Result<Vec<String>, String> {
    if ssh_exe.trim().is_empty() {
        return Err("SSH executable path is required".to_string());
    }
    let exe = normalize_win32_path(ssh_exe)?;
    let trimmed_target = target.trim();
    if trimmed_target.is_empty() || trimmed_target.starts_with('-') {
        return Err("invalid SSH target".to_string());
    }
    if trimmed_target
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err("SSH target contains whitespace or control characters".to_string());
    }
    if remote_port == 0 {
        return Err("remote port must be non-zero".to_string());
    }
    let mut argv = vec![
        exe,
        "-N".to_string(),
        "-T".to_string(),
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=yes".to_string(),
        "-o".to_string(),
        "ForwardAgent=no".to_string(),
        "-o".to_string(),
        "ExitOnForwardFailure=yes".to_string(),
        "-o".to_string(),
        "ServerAliveInterval=15".to_string(),
        "-o".to_string(),
        "ServerAliveCountMax=3".to_string(),
    ];
    if let Some(port) = ssh_port {
        if port == 0 {
            return Err("SSH port must be non-zero".to_string());
        }
        argv.push("-p".to_string());
        argv.push(port.to_string());
    }
    if let Some(cfg) = config_path.filter(|s| !s.trim().is_empty()) {
        argv.push("-F".to_string());
        argv.push(normalize_win32_path(cfg)?);
    }
    if let Some(identity) = identity_file.filter(|s| !s.trim().is_empty()) {
        argv.push("-i".to_string());
        argv.push(normalize_win32_path(identity)?);
        argv.push("-o".to_string());
        argv.push("IdentitiesOnly=yes".to_string());
    }
    argv.push("-L".to_string());
    argv.push(format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"));
    argv.push("--".to_string());
    argv.push(trimmed_target.to_string());
    Ok(argv)
}

/// Detected Linux display server environment for OAuth browser launch & fallback.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LinuxDisplayKind {
    Wayland,
    X11,
    Headless,
}

/// Captured Linux display & architecture environment variables (pure struct for deterministic testing).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LinuxDisplayEnv {
    pub arch: String,
    pub wayland_display: Option<String>,
    pub x11_display: Option<String>,
    pub xdg_session_type: Option<String>,
    pub browser_env: Option<String>,
}

impl LinuxDisplayEnv {
    pub fn display_kind(&self) -> LinuxDisplayKind {
        let has_wayland = self
            .wayland_display
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty());
        let has_x11 = self
            .x11_display
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty());
        let session = self
            .xdg_session_type
            .as_deref()
            .map(str::trim)
            .unwrap_or("");
        if has_wayland || (session.eq_ignore_ascii_case("wayland") && has_x11) {
            LinuxDisplayKind::Wayland
        } else if has_x11 {
            LinuxDisplayKind::X11
        } else {
            LinuxDisplayKind::Headless
        }
    }
}

/// Resolved Linux browser open strategy for inline OAuth / re-auth recovery.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LinuxBrowserLaunchPlan {
    OpenCommand {
        program: String,
        args: Vec<String>,
        display_kind: LinuxDisplayKind,
    },
    HeadlessFallback {
        reason: String,
        url: String,
    },
}

fn is_safe_oauth_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw.trim()) else {
        return false;
    };
    match parsed.scheme() {
        "https" => parsed.host_str().is_some(),
        "http" => matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "::1")),
        _ => false,
    }
}

/// Resolve how to open an OAuth URL safely on Linux (`x86_64`/Wayland/X11/headless).
///
/// - Rejects non-HTTPS (except loopback HTTP) URLs.
/// - On Wayland or X11, selects `$BROWSER` (if present and safe), `xdg-open`, or `gio open`.
/// - On headless servers (neither `WAYLAND_DISPLAY` nor `DISPLAY`, or no opener binary),
///   returns `HeadlessFallback` cleanly so the UI surfaces a copyable URL / device code
///   instead of hanging or crashing on missing display sockets.
pub fn resolve_linux_browser_launch(
    env: &LinuxDisplayEnv,
    url: &str,
    available_bins: &[&str],
) -> Result<LinuxBrowserLaunchPlan, String> {
    let trimmed = url.trim();
    if !is_safe_oauth_url(trimmed) {
        return Err("Refusing to open non-HTTPS OAuth URL".to_string());
    }

    let display_kind = env.display_kind();
    if display_kind == LinuxDisplayKind::Headless {
        return Ok(LinuxBrowserLaunchPlan::HeadlessFallback {
            reason: "No Wayland or X11 display detected; copy the sign-in link to continue."
                .to_string(),
            url: trimmed.to_string(),
        });
    }

    if let Some(browser) = env
        .browser_env
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty() && !b.bytes().any(|c| c.is_ascii_whitespace() || c.is_ascii_control()))
    {
        if available_bins.is_empty() || available_bins.contains(&browser) {
            return Ok(LinuxBrowserLaunchPlan::OpenCommand {
                program: browser.to_string(),
                args: vec![trimmed.to_string()],
                display_kind,
            });
        }
    }

    if available_bins.contains(&"xdg-open") {
        return Ok(LinuxBrowserLaunchPlan::OpenCommand {
            program: "xdg-open".to_string(),
            args: vec![trimmed.to_string()],
            display_kind,
        });
    }
    if available_bins.contains(&"gio") {
        return Ok(LinuxBrowserLaunchPlan::OpenCommand {
            program: "gio".to_string(),
            args: vec!["open".to_string(), trimmed.to_string()],
            display_kind,
        });
    }

    Ok(LinuxBrowserLaunchPlan::HeadlessFallback {
        reason: "No Linux desktop browser opener (xdg-open/gio) is installed; copy the sign-in link to continue.".to_string(),
        url: trimmed.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wake_tightens_inflight_check_deadline_and_detects_stale_sockets() {
        let now = Instant::now();
        let long_pre_sleep = now + Duration::from_secs(10);
        let tightened = bounded_wake_check_deadline(Some(long_pre_sleep), now);
        assert_eq!(tightened, now + WAKE_LIVENESS_TIMEOUT);

        // Already-shorter deadline is preserved.
        let shorter = now + Duration::from_secs(1);
        assert_eq!(bounded_wake_check_deadline(Some(shorter), now), shorter);

        // Wake after last received frame marks socket stale immediately.
        assert!(is_socket_stale(10_000, Some(10_500), 10_600));
        // Fresh frame received after wake is healthy.
        assert!(!is_socket_stale(11_000, Some(10_500), 12_000));
        // Extended silence past threshold is stale even without wake.
        assert!(is_socket_stale(10_000, None, 10_000 + STALE_SOCKET_SILENCE_MS));
    }

    #[test]
    fn wake_debounce_coalesces_network_burst_after_system_wake() {
        let mut debounce = WakeDebounce::default();
        let t0 = Instant::now();
        assert_eq!(debounce.record(true, t0), Some(1));
        // Immediate network interface jitter within 1.5s is suppressed.
        assert_eq!(debounce.record(false, t0 + Duration::from_millis(400)), None);
        // After debounce window, network change triggers a new epoch.
        assert_eq!(debounce.record(false, t0 + Duration::from_secs(2)), Some(2));
    }

    #[test]
    fn coordinator_fails_pending_rpcs_and_repokes_orphaned_swarm_wakes_idempotently() {
        let coord = WakeReconnectCoordinator::new();
        coord.register_pending_rpc(PendingRpcEntry {
            request_id: "req-1".into(),
            method: "session.send".into(),
            peer_id: 7,
            link_generation: 1,
            idempotency_key: Some("idem-1".into()),
            started_at_ms: 1_000,
            deadline_ms: 11_000,
        });
        coord.register_pending_rpc(PendingRpcEntry {
            request_id: "req-2".into(),
            method: "machine.describe".into(),
            peer_id: 8,
            link_generation: 2,
            idempotency_key: None,
            started_at_ms: 1_000,
            deadline_ms: 11_000,
        });

        // Begin Swarm wake on peer 7.
        assert_eq!(
            coord.begin_swarm_wake("swarm-a", "worker-1", 42, 7, 1_500),
            WakeDispatchDecision::Dispatch
        );
        // Duplicate while in-flight is deduplicated.
        assert_eq!(
            coord.begin_swarm_wake("swarm-a", "worker-1", 42, 7, 1_600),
            WakeDispatchDecision::Deduplicated
        );

        // Peer 7 drops across sleep: pending RPC fails cleanly and wake becomes Orphaned.
        let report = coord.on_peer_disconnected(7, "wake_disconnect");
        assert_eq!(report.failed_rpcs.len(), 1);
        assert_eq!(report.failed_rpcs[0].request_id, "req-1");
        assert!(report.failed_rpcs[0].retryable);
        assert_eq!(report.orphaned_wakes.len(), 1);
        assert_eq!(report.orphaned_wakes[0].status, SwarmWakeStatus::Orphaned);
        assert_eq!(coord.pending_rpc_count(), 1);

        // Reconnect discovers orphaned wake and re-pokes it cleanly once.
        let orphaned = coord.collect_orphaned_wakes(2_500);
        assert_eq!(orphaned.len(), 1);
        assert_eq!(
            coord.begin_swarm_wake("swarm-a", "worker-1", 42, 9, 2_600),
            WakeDispatchDecision::Dispatch
        );
        coord.ack_swarm_wake("swarm-a", "worker-1", 42);
        // After ack, future reconnects never double-poke the same wake.
        assert_eq!(
            coord.begin_swarm_wake("swarm-a", "worker-1", 42, 10, 3_000),
            WakeDispatchDecision::Deduplicated
        );
        assert!(coord.collect_orphaned_wakes(3_100).is_empty());

        // Expired pending RPCs on other peers are evicted cleanly without hanging.
        let expired = coord.evict_expired_rpcs(12_000);
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].request_id, "req-2");
    }

    #[test]
    fn win32_path_normalization_quoting_and_ssh_argv_construction() {
        // Quoting spaces, embedded quotes, trailing backslashes, and shell metacharacters.
        assert_eq!(quote_win32_arg("plain").unwrap(), "plain");
        assert_eq!(
            quote_win32_arg(r#"C:\Program Files\OpenSSH\ssh.exe"#).unwrap(),
            r#""C:\Program Files\OpenSSH\ssh.exe""#
        );
        assert_eq!(
            quote_win32_arg(r#"C:\Users\Alice\keys\"#).unwrap(),
            r#"C:\Users\Alice\keys\"#
        );
        assert_eq!(
            quote_win32_arg(r#"C:\Users\Alice Smith\keys\"#).unwrap(),
            r#""C:\Users\Alice Smith\keys\\""#
        );
        assert_eq!(
            quote_win32_arg(r#"arg "with" quotes & pipes"#).unwrap(),
            r#""arg \"with\" quotes & pipes""#
        );
        assert!(quote_win32_arg("bad\ninjection").is_err());
        assert!(quote_win32_arg("bad\0nul").is_err());

        // Drive-letter and UNC path normalization.
        assert_eq!(
            normalize_win32_path("c:/Users/Alice/.ssh/id_ed25519").unwrap(),
            r"C:\Users\Alice\.ssh\id_ed25519"
        );
        assert_eq!(
            normalize_win32_path("//fileserver/team/ssh_config").unwrap(),
            r"\\fileserver\team\ssh_config"
        );
        assert_eq!(
            normalize_win32_path(r"\\?\C:/Program Files/OpenSSH/ssh.exe").unwrap(),
            r"\\?\C:\Program Files\OpenSSH\ssh.exe"
        );

        // Direct argv construction (no cmd.exe /C shell wrapper).
        let argv = build_win32_ssh_tunnel_argv(
            r"C:/Windows/System32/OpenSSH/ssh.exe",
            "dev@10.0.0.15",
            Some(2222),
            Some("c:/Users/Alice/.ssh/id_ed25519"),
            Some("c:/Users/Alice/.ssh/config"),
            51234,
            6768,
        )
        .unwrap();
        assert_eq!(argv[0], r"C:\Windows\System32\OpenSSH\ssh.exe");
        assert!(argv.contains(&"BatchMode=yes".to_string()));
        assert!(argv.contains(&"StrictHostKeyChecking=yes".to_string()));
        assert!(argv.contains(&"ForwardAgent=no".to_string()));
        assert!(argv.contains(&"IdentitiesOnly=yes".to_string()));
        assert!(argv.contains(&r"C:\Users\Alice\.ssh\id_ed25519".to_string()));
        assert!(argv.contains(&"127.0.0.1:51234:127.0.0.1:6768".to_string()));
        assert_eq!(argv.last().map(String::as_str), Some("dev@10.0.0.15"));
        // Reject option-like targets on win32.
        assert!(build_win32_ssh_tunnel_argv("ssh.exe", "-oProxyCommand=calc", None, None, None, 5000, 6768).is_err());
    }

    #[test]
    fn linux_x86_64_wayland_x11_and_headless_browser_fallbacks() {
        let oauth_url = "https://auth.example.com/oauth/authorize?state=abc";

        // Wayland desktop prefers xdg-open with Wayland display kind.
        let wayland_env = LinuxDisplayEnv {
            arch: "x86_64".into(),
            wayland_display: Some("wayland-0".into()),
            x11_display: Some(":0".into()),
            xdg_session_type: Some("wayland".into()),
            browser_env: None,
        };
        assert_eq!(wayland_env.display_kind(), LinuxDisplayKind::Wayland);
        assert_eq!(
            resolve_linux_browser_launch(&wayland_env, oauth_url, &["xdg-open", "gio"]).unwrap(),
            LinuxBrowserLaunchPlan::OpenCommand {
                program: "xdg-open".into(),
                args: vec![oauth_url.into()],
                display_kind: LinuxDisplayKind::Wayland,
            }
        );

        // X11 desktop falls back to gio when xdg-open is absent.
        let x11_env = LinuxDisplayEnv {
            arch: "x86_64".into(),
            wayland_display: None,
            x11_display: Some(":1".into()),
            xdg_session_type: Some("x11".into()),
            browser_env: None,
        };
        assert_eq!(x11_env.display_kind(), LinuxDisplayKind::X11);
        assert_eq!(
            resolve_linux_browser_launch(&x11_env, oauth_url, &["gio"]).unwrap(),
            LinuxBrowserLaunchPlan::OpenCommand {
                program: "gio".into(),
                args: vec!["open".into(), oauth_url.into()],
                display_kind: LinuxDisplayKind::X11,
            }
        );

        // Explicit $BROWSER respected on X11 when binary is available.
        let browser_env = LinuxDisplayEnv {
            browser_env: Some("firefox".into()),
            ..x11_env.clone()
        };
        assert_eq!(
            resolve_linux_browser_launch(&browser_env, oauth_url, &["firefox", "xdg-open"]).unwrap(),
            LinuxBrowserLaunchPlan::OpenCommand {
                program: "firefox".into(),
                args: vec![oauth_url.into()],
                display_kind: LinuxDisplayKind::X11,
            }
        );

        // Headless Linux x86_64 server cleanly returns HeadlessFallback instead of failing.
        let headless_env = LinuxDisplayEnv {
            arch: "x86_64".into(),
            wayland_display: None,
            x11_display: None,
            xdg_session_type: Some("tty".into()),
            browser_env: None,
        };
        assert_eq!(headless_env.display_kind(), LinuxDisplayKind::Headless);
        match resolve_linux_browser_launch(&headless_env, oauth_url, &["xdg-open"]).unwrap() {
            LinuxBrowserLaunchPlan::HeadlessFallback { url, .. } => assert_eq!(url, oauth_url),
            other => panic!("expected HeadlessFallback, got {other:?}"),
        }

        // Unsafe non-HTTPS schemes are rejected even on desktop displays.
        assert!(resolve_linux_browser_launch(&wayland_env, "javascript:alert(1)", &["xdg-open"]).is_err());
        assert!(resolve_linux_browser_launch(&wayland_env, "file:///etc/passwd", &["xdg-open"]).is_err());
    }
}
