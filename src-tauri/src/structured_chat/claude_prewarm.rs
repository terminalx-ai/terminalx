//! Standby Claude Code `stream-json` pre-warming pool.
//!
//! Pre-spawns a bounded number of standby `claude -p --input-format stream-json
//! --output-format stream-json ...` processes when the user starts typing in an
//! empty new-chat composer, completes the `initialize` control handshake before
//! Enter is pressed, and hands the initialized process directly to
//! [`crate::structured_chat::claude_stdio::ClaudeStdioDriver`] on claim.
//!
//! Strict resource bounds:
//! - Keyed by `(cwd, model, permission_mode, config_dir_hash)` so a standby
//!   process is only claimed on an exact launch-parameter match.
//! - Hard cap of 2 standby processes (`DEFAULT_CLAUDE_PREWARM_MAX_SLOTS = 2`).
//! - Short 15-second idle TTL (`DEFAULT_CLAUDE_PREWARM_IDLE_TTL = 15s`) with a
//!   lazy reaper thread that exits automatically once all slots are empty so
//!   idle memory stays at 0 MB.
//! - Immediate synchronous reap on TTL expiry, draft clear, parameter mismatch,
//!   or runtime shutdown so child processes are never orphaned.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::os_sandbox::{
    resolve_active_profile_for_workspace, wrap_std_command, SandboxEnforcement, SandboxGuard,
    SandboxLaunchContext, SecurityProfile,
};
use crate::structured_chat::claude_stdio::{
    build_claude_prewarm_command, map_claude_permission_mode,
};
use crate::structured_chat::provider::{StdioChild, StructuredSessionConfig};

/// Default idle time-to-live before a standby Claude process is reaped.
pub const DEFAULT_CLAUDE_PREWARM_IDLE_TTL: Duration = Duration::from_secs(15);

/// Maximum number of concurrent standby Claude processes retained in memory.
pub const DEFAULT_CLAUDE_PREWARM_MAX_SLOTS: usize = 2;

/// Maximum time to wait for Claude's `initialize` control handshake.
pub const DEFAULT_CLAUDE_PREWARM_INIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Maximum buffered pre-claim NDJSON lines retained per standby process.
const MAX_BUFFERED_STANDBY_LINES: usize = 64;

static INIT_REQUEST_SEQ: AtomicU64 = AtomicU64::new(1);

/// Build an outbound `initialize` `control_request` frame for Claude `stream-json`.
pub fn build_initialize_control_request(request_id: &str) -> Value {
    json!({
        "type": "control_request",
        "request_id": request_id,
        "request": {
            "subtype": "initialize",
        }
    })
}

/// Partition key identifying an exact compatible standby Claude process.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudePrewarmKey {
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub config_dir_hash: String,
    pub sandbox_profile_id: String,
    pub sandbox_enforcement: SandboxEnforcement,
}

impl ClaudePrewarmKey {
    /// Compute the deterministic standby key for a structured Claude session
    /// config using the workspace's active OS security profile.
    pub fn from_config(config: &StructuredSessionConfig) -> Self {
        let profile = resolve_active_profile_for_workspace(&config.cwd);
        Self::from_config_with_profile(config, &profile)
    }

    /// Compute the deterministic standby key for an explicit [`SecurityProfile`].
    pub fn from_config_with_profile(
        config: &StructuredSessionConfig,
        profile: &SecurityProfile,
    ) -> Self {
        let cwd = normalize_cwd(&config.cwd);
        let model = normalize_model(config.model.as_deref());
        let permission_mode = normalize_permission_mode(config.permission_mode.as_deref());
        let config_dir_hash = compute_config_dir_hash(config, profile);
        Self {
            cwd,
            model,
            permission_mode,
            config_dir_hash,
            sandbox_profile_id: profile.id.clone(),
            sandbox_enforcement: profile.enforcement,
        }
    }
}

fn normalize_cwd(cwd: &Path) -> PathBuf {
    std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf())
}

fn normalize_model(model: Option<&str>) -> Option<String> {
    model
        .map(str::trim)
        .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case("default"))
        .map(str::to_owned)
}

fn normalize_permission_mode(mode: Option<&str>) -> Option<String> {
    mode.map(str::trim)
        .filter(|m| !m.is_empty())
        .map(|m| map_claude_permission_mode(m).to_string())
}

fn compute_config_dir_hash(
    config: &StructuredSessionConfig,
    profile: &SecurityProfile,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"terminalx-claude-prewarm-v2\0");

    hash_field(&mut hasher, "sandbox_profile_id", &profile.id);
    hash_field(
        &mut hasher,
        "sandbox_enforcement",
        profile.enforcement.as_str(),
    );
    if let Ok(encoded_profile) = serde_json::to_vec(profile) {
        hasher.update(b"sandbox_profile:");
        hasher.update(Sha256::digest(&encoded_profile));
        hasher.update(b"\0");
    }

    let claude_config_dir = config
        .env
        .get("CLAUDE_CONFIG_DIR")
        .cloned()
        .or_else(|| std::env::var("CLAUDE_CONFIG_DIR").ok())
        .unwrap_or_default();
    hash_field(&mut hasher, "claude_config_dir", &claude_config_dir);

    let terminalx_home = config
        .env
        .get("TERMINALX_HOME")
        .cloned()
        .or_else(|| std::env::var("TERMINALX_HOME").ok())
        .unwrap_or_default();
    hash_field(&mut hasher, "terminalx_home", &terminalx_home);
    hash_field(&mut hasher, "account_key", &config.account_key);

    if let Some(binary) = config.binary.as_ref() {
        hash_field(&mut hasher, "binary", &binary.to_string_lossy());
    }
    if let Some(effort) = config.effort.as_deref().map(str::trim).filter(|e| !e.is_empty()) {
        hash_field(&mut hasher, "effort", effort);
    }
    for arg in &config.extra_args {
        hash_field(&mut hasher, "extra_arg", arg);
    }
    if let Some(route) = &config.custom_route {
        if let Some(pid) = route.provider_id.as_deref() {
            hash_field(&mut hasher, "route_provider", pid);
        }
        if let Some(url) = route.base_url.as_deref() {
            hash_field(&mut hasher, "route_base_url", url);
        }
        if let Some(m) = route.model.as_deref() {
            hash_field(&mut hasher, "route_model", m);
        }
        if let Some(k) = route.api_key.as_deref() {
            let key_digest = Sha256::digest(k.as_bytes());
            hasher.update(b"route_key_digest:");
            hasher.update(key_digest);
            hasher.update(b"\0");
        }
    }
    for (k, v) in &config.env {
        if k == "CLAUDE_CONFIG_DIR" || k == "TERMINALX_HOME" {
            continue;
        }
        let val_digest = Sha256::digest(v.as_bytes());
        hasher.update(b"env:");
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        hasher.update(val_digest);
        hasher.update(b"\0");
    }
    if !config.mcp_servers.is_empty() {
        if let Ok(encoded) = serde_json::to_vec(&config.mcp_servers) {
            hasher.update(b"mcp_servers:");
            hasher.update(Sha256::digest(&encoded));
            hasher.update(b"\0");
        }
    }

    hex_lower(&hasher.finalize())
}

fn hash_field(hasher: &mut Sha256, label: &str, value: &str) {
    hasher.update(label.as_bytes());
    hasher.update(b":");
    hasher.update(value.as_bytes());
    hasher.update(b"\0");
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Abstract handle for a standby Claude process so the pool can be tested with
/// both real OS processes and deterministic mocks.
pub trait StandbyProcess: Send + Sync + 'static {
    fn is_alive(&self) -> bool;
    fn is_initialized(&self) -> bool;
    fn retire(&self);
    fn retire_sync(&self, grace: Duration);
}

#[derive(Debug, Default)]
struct HandshakeState {
    ready: bool,
    failed: Option<String>,
    exited: bool,
    exit_code: Option<i32>,
    exit_stderr: String,
}

type AttachedLineHandler = Box<dyn Fn(String) + Send + Sync>;
type AttachedExitHandler = Box<dyn FnOnce(Option<i32>, String) + Send>;

enum StandbySinkMode {
    Standby {
        init_request_id: String,
        buffered_lines: Vec<String>,
        handshake: Arc<(Mutex<HandshakeState>, Condvar)>,
    },
    Attached {
        on_line: AttachedLineHandler,
        on_exit: Option<AttachedExitHandler>,
    },
}

/// Handed-off live standby process transferred to `ClaudeStdioDriver`.
pub struct ClaimedClaudeStandby {
    pub child: StdioChild,
    pub alive: Arc<AtomicBool>,
    pub buffered_lines: Vec<String>,
    pub init_session_id: Option<String>,
    /// Shared OS sandbox resource guard retained until the child exits.
    pub sandbox_guard: Arc<Mutex<Option<SandboxGuard>>>,
}

/// Live standby Claude CLI process that has completed `initialize` and is
/// waiting for an immediate first prompt claim.
pub struct ClaudeStandbyProcess {
    child: StdioChild,
    alive: Arc<AtomicBool>,
    initialized: Arc<AtomicBool>,
    init_session_id: Arc<Mutex<Option<String>>>,
    sink: Arc<Mutex<StandbySinkMode>>,
    sandbox_guard: Arc<Mutex<Option<SandboxGuard>>>,
}

impl ClaudeStandbyProcess {
    /// Spawn a standby Claude process from `config` wrapped with the workspace's
    /// active OS security profile and complete its `initialize` handshake before
    /// returning.
    pub fn spawn(
        config: &StructuredSessionConfig,
        init_timeout: Duration,
    ) -> anyhow::Result<Self> {
        let profile = resolve_active_profile_for_workspace(&config.cwd);
        Self::spawn_with_profile(config, &profile, init_timeout)
    }

    /// Spawn a standby Claude process from `config` under an explicit
    /// [`SecurityProfile`] and complete its `initialize` handshake before returning.
    pub fn spawn_with_profile(
        config: &StructuredSessionConfig,
        profile: &SecurityProfile,
        init_timeout: Duration,
    ) -> anyhow::Result<Self> {
        let cmd = build_claude_prewarm_command(config);
        let sandbox_ctx = SandboxLaunchContext::new(config.cwd.clone());
        let (wrapped_cmd, sandbox_guard) = wrap_std_command(cmd, profile, &sandbox_ctx)
            .map_err(|err| {
                anyhow::anyhow!("OS sandbox blocked Claude standby pre-warm launch: {err}")
            })?
            .into_parts();
        Self::spawn_with_command_and_guard(wrapped_cmd, sandbox_guard, init_timeout)
    }

    /// Spawn a standby Claude process from a prepared [`Command`] and wait up
    /// to `init_timeout` for the `initialize` control response or `system/init`.
    pub fn spawn_with_command(
        cmd: Command,
        init_timeout: Duration,
    ) -> anyhow::Result<Self> {
        Self::spawn_with_command_and_guard(cmd, None, init_timeout)
    }

    /// Spawn a standby Claude process from a prepared [`Command`] with an
    /// optional OS [`SandboxGuard`] retained until child exit.
    pub fn spawn_with_command_and_guard(
        mut cmd: Command,
        sandbox_guard: Option<SandboxGuard>,
        init_timeout: Duration,
    ) -> anyhow::Result<Self> {
        let req_seq = INIT_REQUEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let init_request_id = format!("tx-prewarm-init-{req_seq}");

        let alive = Arc::new(AtomicBool::new(true));
        let initialized = Arc::new(AtomicBool::new(false));
        let init_session_id = Arc::new(Mutex::new(None));
        let handshake = Arc::new((Mutex::new(HandshakeState::default()), Condvar::new()));
        let sandbox_guard_holder = Arc::new(Mutex::new(sandbox_guard));

        let sink = Arc::new(Mutex::new(StandbySinkMode::Standby {
            init_request_id: init_request_id.clone(),
            buffered_lines: Vec::new(),
            handshake: Arc::clone(&handshake),
        }));

        let sink_for_line = Arc::clone(&sink);
        let initialized_for_line = Arc::clone(&initialized);
        let init_sid_for_line = Arc::clone(&init_session_id);

        let sink_for_exit = Arc::clone(&sink);
        let alive_for_exit = Arc::clone(&alive);
        let guard_for_exit = Arc::clone(&sandbox_guard_holder);

        let child = StdioChild::spawn(
            &mut cmd,
            move |line| {
                let mut guard = sink_for_line.lock().unwrap_or_else(|e| e.into_inner());
                match &mut *guard {
                    StandbySinkMode::Standby {
                        init_request_id,
                        buffered_lines,
                        handshake,
                    } => {
                        let parsed = serde_json::from_str::<Value>(&line).ok();
                        let mut should_buffer = true;
                        if let Some(v) = parsed.as_ref() {
                            if let Some(sid) =
                                v["session_id"].as_str().filter(|s| !s.is_empty())
                            {
                                *init_sid_for_line
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner()) =
                                    Some(sid.to_string());
                            }
                            let frame_type = v["type"].as_str().unwrap_or("");
                            if frame_type == "control_response" {
                                let resp = &v["response"];
                                if resp["request_id"].as_str() == Some(init_request_id.as_str()) {
                                    should_buffer = false;
                                    let subtype = resp["subtype"].as_str().unwrap_or("");
                                    let (lock, cvar) = &**handshake;
                                    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                                    if subtype == "error" {
                                        let msg = resp["error"]
                                            .as_str()
                                            .unwrap_or("initialize rejected")
                                            .to_string();
                                        st.failed = Some(msg);
                                    } else {
                                        st.ready = true;
                                        initialized_for_line.store(true, Ordering::Release);
                                    }
                                    cvar.notify_all();
                                }
                            } else if frame_type == "system"
                                && matches!(
                                    v["subtype"].as_str(),
                                    Some("init" | "initialized")
                                )
                            {
                                let (lock, cvar) = &**handshake;
                                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                                st.ready = true;
                                initialized_for_line.store(true, Ordering::Release);
                                cvar.notify_all();
                            }
                        }
                        if should_buffer && buffered_lines.len() < MAX_BUFFERED_STANDBY_LINES {
                            buffered_lines.push(line);
                        }
                    }
                    StandbySinkMode::Attached { on_line, .. } => {
                        // Drop the sink lock only if needed? No — `AttachedLineHandler`
                        // only acquires parser/callback locks and never re-enters `sink`.
                        on_line(line);
                    }
                }
            },
            move |code, stderr| {
                alive_for_exit.store(false, Ordering::SeqCst);
                let exit_cb = {
                    let mut guard = sink_for_exit.lock().unwrap_or_else(|e| e.into_inner());
                    match &mut *guard {
                        StandbySinkMode::Standby { handshake, .. } => {
                            let (lock, cvar) = &**handshake;
                            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                            st.exited = true;
                            st.exit_code = code;
                            st.exit_stderr = stderr;
                            cvar.notify_all();
                            None
                        }
                        StandbySinkMode::Attached { on_exit, .. } => {
                            on_exit.take().map(|cb| (cb, stderr))
                        }
                    }
                };
                if let Some((cb, stderr_text)) = exit_cb {
                    cb(code, stderr_text);
                }
                let _ = guard_for_exit
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
            },
        )?;

        if let Some(ref mut guard) = *sandbox_guard_holder.lock().unwrap_or_else(|e| e.into_inner())
        {
            guard.on_child_spawned();
        }

        let init_frame = build_initialize_control_request(&init_request_id);
        if let Err(err) = child.stdin.write_json(&init_frame) {
            child.retire_sync(Duration::from_millis(200));
            let _ = sandbox_guard_holder
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            anyhow::bail!("failed to write Claude pre-warm initialize frame: {err}");
        }

        // Wait until initialize completes, fails, exits, or times out.
        let deadline = Instant::now() + init_timeout;
        let (lock, cvar) = &*handshake;
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if st.ready {
                break;
            }
            if let Some(err) = st.failed.clone() {
                drop(st);
                child.retire_sync(Duration::from_millis(200));
                let _ = sandbox_guard_holder
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                anyhow::bail!("Claude pre-warm initialize handshake failed: {err}");
            }
            if st.exited {
                let code = st.exit_code;
                let stderr = st.exit_stderr.clone();
                drop(st);
                child.retire_sync(Duration::from_millis(200));
                let _ = sandbox_guard_holder
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                anyhow::bail!(
                    "Claude pre-warm process exited before initialize (code={code:?}): {stderr}"
                );
            }
            let now = Instant::now();
            if now >= deadline {
                drop(st);
                child.retire_sync(Duration::from_millis(200));
                let _ = sandbox_guard_holder
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                anyhow::bail!(
                    "Claude pre-warm initialize handshake timed out after {}ms",
                    init_timeout.as_millis()
                );
            }
            let remaining = deadline.saturating_duration_since(now);
            let (next_st, _) = cvar
                .wait_timeout(st, remaining)
                .unwrap_or_else(|e| e.into_inner());
            st = next_st;
        }
        drop(st);

        Ok(Self {
            child,
            alive,
            initialized,
            init_session_id,
            sink,
            sandbox_guard: sandbox_guard_holder,
        })
    }

    pub fn pid(&self) -> u32 {
        self.child.pid
    }

    pub fn has_sandbox_guard(&self) -> bool {
        self.sandbox_guard
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    /// Atomically attach live `on_line` and `on_exit` handlers to this standby
    /// process and return its underlying [`StdioChild`] plus any buffered lines.
    pub fn attach<F, E>(self, on_line: F, on_exit: E) -> anyhow::Result<ClaimedClaudeStandby>
    where
        F: Fn(String) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let buffered_lines = {
            let mut guard = self.sink.lock().unwrap_or_else(|e| e.into_inner());
            if !self.alive.load(Ordering::SeqCst) || !self.child.is_alive() {
                anyhow::bail!("standby Claude process exited before claim");
            }
            let prev = std::mem::replace(
                &mut *guard,
                StandbySinkMode::Attached {
                    on_line: Box::new(on_line),
                    on_exit: Some(Box::new(on_exit)),
                },
            );
            match prev {
                StandbySinkMode::Standby { buffered_lines, .. } => buffered_lines,
                StandbySinkMode::Attached { .. } => {
                    anyhow::bail!("standby Claude process was already attached");
                }
            }
        };

        let init_session_id = self
            .init_session_id
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        Ok(ClaimedClaudeStandby {
            child: self.child,
            alive: self.alive,
            buffered_lines,
            init_session_id,
            sandbox_guard: self.sandbox_guard,
        })
    }
}

impl StandbyProcess for ClaudeStandbyProcess {
    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst) && self.child.is_alive()
    }

    fn is_initialized(&self) -> bool {
        self.initialized.load(Ordering::Acquire)
    }

    fn retire(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.child.retire();
    }

    fn retire_sync(&self, grace: Duration) {
        self.alive.store(false, Ordering::SeqCst);
        self.child.retire_sync(grace);
        let _ = self
            .sandbox_guard
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }
}

/// Outcome of a `prewarm_claude_standby` call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PrewarmOutcome {
    Spawned,
    AlreadyWarm,
    SkippedShutdown,
    Cancelled,
    SkippedCapacity,
}

/// Snapshot of standby pool telemetry for diagnostics and tests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudePrewarmStats {
    pub active_standby: usize,
    pub max_slots: usize,
    pub idle_ttl_ms: u64,
    pub spawned: u64,
    pub claims: u64,
    pub misses: u64,
    pub expired_reaps: u64,
    pub cancelled: u64,
    pub evicted: u64,
}

struct StandbyEntry<T> {
    process: T,
    last_touched: Instant,
}

#[derive(Debug, Clone, Copy)]
struct PendingSlot {
    reservation_id: u64,
    global_gen: u64,
    key_gen: u64,
    last_touched: Instant,
}

struct PoolInner<T> {
    entries: HashMap<ClaudePrewarmKey, StandbyEntry<T>>,
    pending: HashMap<ClaudePrewarmKey, PendingSlot>,
    /// Count of in-flight spawns (including cancelled ones still finishing
    /// initialization/retirement) so repeated cancellations can never exceed
    /// `max_slots` concurrent processes.
    in_flight_spawns: usize,
    next_reservation_id: u64,
    global_cancel_gen: u64,
    key_cancel_gens: HashMap<ClaudePrewarmKey, u64>,
    shutting_down: bool,
    reaper_running: bool,
    spawned: u64,
    claims: u64,
    misses: u64,
    expired_reaps: u64,
    cancelled: u64,
    evicted: u64,
}

struct PendingReservationGuard<'a, T: StandbyProcess> {
    state: &'a Arc<(Mutex<PoolInner<T>>, Condvar)>,
    key: ClaudePrewarmKey,
    reservation_id: u64,
    armed: bool,
}

impl<T: StandbyProcess> PendingReservationGuard<'_, T> {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl<T: StandbyProcess> Drop for PendingReservationGuard<'_, T> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let (lock, cvar) = &**self.state;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        inner.in_flight_spawns = inner.in_flight_spawns.saturating_sub(1);
        let matches = inner
            .pending
            .get(&self.key)
            .is_some_and(|slot| slot.reservation_id == self.reservation_id);
        if matches {
            inner.pending.remove(&self.key);
        }
        cvar.notify_all();
    }
}

/// Bounded, TTL-evicting standby pool for pre-warmed Claude processes.
pub struct ClaudePrewarmPool<T: StandbyProcess = ClaudeStandbyProcess> {
    max_slots: usize,
    idle_ttl: Duration,
    auto_reap: bool,
    state: Arc<(Mutex<PoolInner<T>>, Condvar)>,
}

impl<T: StandbyProcess> ClaudePrewarmPool<T> {
    pub fn new(max_slots: usize, idle_ttl: Duration) -> Self {
        Self::with_auto_reap(max_slots, idle_ttl, true)
    }

    pub fn with_auto_reap(max_slots: usize, idle_ttl: Duration, auto_reap: bool) -> Self {
        Self {
            max_slots: max_slots.max(1),
            idle_ttl,
            auto_reap,
            state: Arc::new((
                Mutex::new(PoolInner {
                    entries: HashMap::new(),
                    pending: HashMap::new(),
                    in_flight_spawns: 0,
                    next_reservation_id: 0,
                    global_cancel_gen: 0,
                    key_cancel_gens: HashMap::new(),
                    shutting_down: false,
                    reaper_running: false,
                    spawned: 0,
                    claims: 0,
                    misses: 0,
                    expired_reaps: 0,
                    cancelled: 0,
                    evicted: 0,
                }),
                Condvar::new(),
            )),
        }
    }

    pub fn max_slots(&self) -> usize {
        self.max_slots
    }

    pub fn idle_ttl(&self) -> Duration {
        self.idle_ttl
    }

    pub fn pending_count(&self) -> usize {
        let (lock, _) = &*self.state;
        lock.lock().unwrap_or_else(|e| e.into_inner()).pending.len()
    }

    /// Pre-warm a standby process for `key` if none is already live.
    pub fn prewarm_with<F>(&self, key: ClaudePrewarmKey, spawn: F) -> anyhow::Result<PrewarmOutcome>
    where
        F: FnOnce() -> anyhow::Result<T>,
    {
        self.prewarm_with_at(key, Instant::now(), spawn)
    }

    /// Deterministic clock variant of [`Self::prewarm_with`] for unit testing.
    pub fn prewarm_with_at<F>(
        &self,
        key: ClaudePrewarmKey,
        now: Instant,
        spawn: F,
    ) -> anyhow::Result<PrewarmOutcome>
    where
        F: FnOnce() -> anyhow::Result<T>,
    {
        let (reservation, pre_spawn_retire) = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            if inner.shutting_down {
                return Ok(PrewarmOutcome::SkippedShutdown);
            }
            let mut retired = Self::collect_expired(&mut inner, now, self.idle_ttl);
            if let Some(existing) = inner.entries.get_mut(&key) {
                if existing.process.is_alive() && existing.process.is_initialized() {
                    existing.last_touched = now;
                    cvar.notify_all();
                    drop(inner);
                    for p in retired {
                        p.retire();
                    }
                    return Ok(PrewarmOutcome::AlreadyWarm);
                } else if let Some(dead) = inner.entries.remove(&key) {
                    retired.push(dead.process);
                }
            }

            if let Some(pending_slot) = inner.pending.get_mut(&key) {
                pending_slot.last_touched = now;
                drop(inner);
                for p in retired {
                    p.retire();
                }
                return Ok(PrewarmOutcome::AlreadyWarm);
            }

            // Enforce `ready + in_flight_spawns < max_slots` BEFORE spawning by
            // evicting oldest ready entries first. If all slots are already
            // reserved by in-flight spawns (including cancelled spawns still
            // retiring), refuse to exceed `max_slots`.
            while inner.entries.len() + inner.in_flight_spawns >= self.max_slots {
                let oldest_key = inner
                    .entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.last_touched)
                    .map(|(k, _)| k.clone());
                let Some(evict_key) = oldest_key else {
                    drop(inner);
                    for p in retired {
                        p.retire();
                    }
                    return Ok(PrewarmOutcome::SkippedCapacity);
                };
                if let Some(old) = inner.entries.remove(&evict_key) {
                    inner.evicted += 1;
                    retired.push(old.process);
                }
            }

            inner.next_reservation_id = inner.next_reservation_id.wrapping_add(1).max(1);
            let slot = PendingSlot {
                reservation_id: inner.next_reservation_id,
                global_gen: inner.global_cancel_gen,
                key_gen: *inner.key_cancel_gens.get(&key).unwrap_or(&0),
                last_touched: now,
            };
            inner.in_flight_spawns += 1;
            inner.pending.insert(key.clone(), slot);
            cvar.notify_all();
            (slot, retired)
        };

        for p in pre_spawn_retire {
            p.retire();
        }

        // Ensure `in_flight_spawns` and the pending reservation stay held until
        // after any spawn error, cancellation, or retirement finishes.
        let mut reservation_guard = PendingReservationGuard {
            state: &self.state,
            key: key.clone(),
            reservation_id: reservation.reservation_id,
            armed: true,
        };

        // Spawn & complete handshake outside the pool lock so claim/cancel never block.
        let process = spawn()?;
        if !process.is_alive() || !process.is_initialized() {
            process.retire_sync(Duration::from_millis(200));
            drop(reservation_guard);
            anyhow::bail!("standby Claude process was not alive and initialized after spawn");
        }

        let mut to_retire_async: Vec<T> = Vec::new();
        let mut should_spawn_reaper = false;
        let outcome = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());

            let reservation_still_valid = inner
                .pending
                .get(&key)
                .is_some_and(|slot| slot.reservation_id == reservation.reservation_id);

            let key_gen_now = *inner.key_cancel_gens.get(&key).unwrap_or(&0);
            let invalidated = inner.shutting_down
                || !reservation_still_valid
                || inner.global_cancel_gen != reservation.global_gen
                || key_gen_now != reservation.key_gen;

            if invalidated {
                let outcome = if inner.shutting_down {
                    PrewarmOutcome::SkippedShutdown
                } else {
                    PrewarmOutcome::Cancelled
                };
                if reservation_still_valid {
                    inner.pending.remove(&key);
                }
                cvar.notify_all();
                drop(inner);
                // Keep `reservation_guard` armed until `retire_sync` finishes so
                // `in_flight_spawns` holds capacity until process cleanup completes.
                process.retire_sync(Duration::from_millis(200));
                drop(reservation_guard);
                return Ok(outcome);
            }

            if reservation_still_valid {
                inner.pending.remove(&key);
            }
            let other_in_flight = inner.in_flight_spawns.saturating_sub(1);

            to_retire_async.extend(Self::collect_expired(&mut inner, now, self.idle_ttl));

            if let Some(existing) = inner.entries.get_mut(&key) {
                if existing.process.is_alive() && existing.process.is_initialized() {
                    existing.last_touched = now;
                    inner.in_flight_spawns = other_in_flight;
                    reservation_guard.disarm();
                    to_retire_async.push(process);
                    cvar.notify_all();
                    PrewarmOutcome::AlreadyWarm
                } else {
                    if let Some(old) = inner.entries.remove(&key) {
                        to_retire_async.push(old.process);
                    }
                    inner.entries.insert(
                        key,
                        StandbyEntry {
                            process,
                            last_touched: now,
                        },
                    );
                    inner.in_flight_spawns = other_in_flight;
                    reservation_guard.disarm();
                    inner.spawned += 1;
                    if self.auto_reap && !inner.reaper_running {
                        inner.reaper_running = true;
                        should_spawn_reaper = true;
                    }
                    cvar.notify_all();
                    PrewarmOutcome::Spawned
                }
            } else {
                while inner.entries.len() + other_in_flight >= self.max_slots {
                    let oldest_key = inner
                        .entries
                        .iter()
                        .min_by_key(|(_, entry)| entry.last_touched)
                        .map(|(k, _)| k.clone());
                    let Some(evict_key) = oldest_key else {
                        break;
                    };
                    if let Some(old) = inner.entries.remove(&evict_key) {
                        inner.evicted += 1;
                        to_retire_async.push(old.process);
                    }
                }
                if inner.entries.len() + other_in_flight >= self.max_slots {
                    cvar.notify_all();
                    drop(inner);
                    process.retire_sync(Duration::from_millis(200));
                    drop(reservation_guard);
                    for p in to_retire_async {
                        p.retire();
                    }
                    return Ok(PrewarmOutcome::SkippedCapacity);
                }
                inner.entries.insert(
                    key,
                    StandbyEntry {
                        process,
                        last_touched: now,
                    },
                );
                inner.in_flight_spawns = other_in_flight;
                reservation_guard.disarm();
                inner.spawned += 1;
                if self.auto_reap && !inner.reaper_running {
                    inner.reaper_running = true;
                    should_spawn_reaper = true;
                }
                cvar.notify_all();
                PrewarmOutcome::Spawned
            }
        };

        for p in to_retire_async {
            p.retire();
        }
        if should_spawn_reaper {
            self.spawn_lazy_reaper();
        }
        Ok(outcome)
    }

    /// Claim an initialized, alive standby process matching `key` instantaneously.
    pub fn claim(&self, key: &ClaudePrewarmKey) -> Option<T> {
        self.claim_at(key, Instant::now())
    }

    /// Deterministic clock variant of [`Self::claim`].
    pub fn claim_at(&self, key: &ClaudePrewarmKey, now: Instant) -> Option<T> {
        let (claimed, retired) = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            let mut retired = Self::collect_expired(&mut inner, now, self.idle_ttl);
            let mut claimed = None;
            if let Some(entry) = inner.entries.remove(key) {
                if entry.process.is_alive() && entry.process.is_initialized() {
                    inner.claims += 1;
                    claimed = Some(entry.process);
                } else {
                    inner.expired_reaps += 1;
                    inner.misses += 1;
                    retired.push(entry.process);
                }
            } else {
                inner.misses += 1;
                // Cancel any in-flight standby spawn for this key so we don't
                // publish a stale warm process after the session already launched.
                if inner.pending.remove(key).is_some() {
                    let key_gen = inner.key_cancel_gens.entry(key.clone()).or_insert(0);
                    *key_gen = key_gen.wrapping_add(1);
                }
            }
            cvar.notify_all();
            (claimed, retired)
        };
        for p in retired {
            p.retire();
        }
        claimed
    }

    /// Immediately cancel and retire any ready or pending standby process matching `key`.
    pub fn cancel(&self, key: &ClaudePrewarmKey) -> bool {
        let (removed_ready, removed_pending) = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            let key_gen = inner.key_cancel_gens.entry(key.clone()).or_insert(0);
            *key_gen = key_gen.wrapping_add(1);
            let removed_ready = inner.entries.remove(key).map(|e| e.process);
            let removed_pending = inner.pending.remove(key).is_some();
            if removed_ready.is_some() || removed_pending {
                inner.cancelled += 1;
                cvar.notify_all();
            }
            if inner.key_cancel_gens.len() > 256 {
                let active_keys: std::collections::HashSet<ClaudePrewarmKey> = inner
                    .entries
                    .keys()
                    .chain(inner.pending.keys())
                    .cloned()
                    .collect();
                inner
                    .key_cancel_gens
                    .retain(|k, _| k == key || active_keys.contains(k));
            }
            (removed_ready, removed_pending)
        };
        if let Some(proc) = removed_ready {
            proc.retire();
            true
        } else {
            removed_pending
        }
    }

    /// Immediately cancel and retire every ready and pending standby process in the pool.
    pub fn cancel_all(&self) -> usize {
        let (removed, pending_count): (Vec<T>, usize) = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            inner.global_cancel_gen = inner.global_cancel_gen.wrapping_add(1);
            let pending_count = inner.pending.len();
            inner.pending.clear();
            let ready_count = inner.entries.len();
            let total = ready_count + pending_count;
            inner.cancelled += total as u64;
            let procs = inner.entries.drain().map(|(_, e)| e.process).collect();
            if total > 0 {
                cvar.notify_all();
            }
            (procs, pending_count)
        };
        let count = removed.len() + pending_count;
        for proc in removed {
            proc.retire();
        }
        count
    }

    /// Reap any expired or dead standby processes as of `now`.
    pub fn reap_expired_at(&self, now: Instant) -> usize {
        let retired = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            let retired = Self::collect_expired(&mut inner, now, self.idle_ttl);
            if !retired.is_empty() {
                cvar.notify_all();
            }
            retired
        };
        let count = retired.len();
        for proc in retired {
            proc.retire();
        }
        count
    }

    /// Synchronously terminate and reap all standby processes on shutdown.
    pub fn shutdown_sync(&self, grace: Duration) -> usize {
        let drained: Vec<T> = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            inner.shutting_down = true;
            inner.global_cancel_gen = inner.global_cancel_gen.wrapping_add(1);
            inner.pending.clear();
            let drained = inner.entries.drain().map(|(_, e)| e.process).collect();
            cvar.notify_all();
            drained
        };
        let count = drained.len();
        for proc in drained {
            proc.retire_sync(grace);
        }
        count
    }

    pub fn stats(&self) -> ClaudePrewarmStats {
        let (lock, _) = &*self.state;
        let inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        ClaudePrewarmStats {
            active_standby: inner.entries.len(),
            max_slots: self.max_slots,
            idle_ttl_ms: self.idle_ttl.as_millis() as u64,
            spawned: inner.spawned,
            claims: inner.claims,
            misses: inner.misses,
            expired_reaps: inner.expired_reaps,
            cancelled: inner.cancelled,
            evicted: inner.evicted,
        }
    }

    fn collect_expired(inner: &mut PoolInner<T>, now: Instant, idle_ttl: Duration) -> Vec<T> {
        let expired_keys: Vec<ClaudePrewarmKey> = inner
            .entries
            .iter()
            .filter_map(|(k, entry)| {
                let stale = now.saturating_duration_since(entry.last_touched) >= idle_ttl;
                let dead = !entry.process.is_alive();
                if stale || dead {
                    Some(k.clone())
                } else {
                    None
                }
            })
            .collect();
        let mut retired = Vec::with_capacity(expired_keys.len());
        for k in expired_keys {
            if let Some(entry) = inner.entries.remove(&k) {
                inner.expired_reaps += 1;
                retired.push(entry.process);
            }
        }
        retired
    }

    fn spawn_lazy_reaper(&self) {
        let state = Arc::clone(&self.state);
        let idle_ttl = self.idle_ttl;
        let _ = thread::Builder::new()
            .name("tx-claude-prewarm-reaper".into())
            .spawn(move || {
                let (lock, cvar) = &*state;
                loop {
                    let to_retire = {
                        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
                        loop {
                            if inner.shutting_down || inner.entries.is_empty() {
                                inner.reaper_running = false;
                                return;
                            }
                            let now = Instant::now();
                            let retired = Self::collect_expired(&mut inner, now, idle_ttl);
                            if !retired.is_empty() {
                                break retired;
                            }
                            let next_wait = inner
                                .entries
                                .values()
                                .map(|entry| {
                                    let elapsed = now.saturating_duration_since(entry.last_touched);
                                    idle_ttl.saturating_sub(elapsed)
                                })
                                .min()
                                .unwrap_or(idle_ttl)
                                .max(Duration::from_millis(25));
                            let (next_inner, _) = cvar
                                .wait_timeout(inner, next_wait)
                                .unwrap_or_else(|e| e.into_inner());
                            inner = next_inner;
                        }
                    };
                    for proc in to_retire {
                        proc.retire();
                    }
                }
            });
    }
}

impl Default for ClaudePrewarmPool<ClaudeStandbyProcess> {
    fn default() -> Self {
        Self::new(
            DEFAULT_CLAUDE_PREWARM_MAX_SLOTS,
            DEFAULT_CLAUDE_PREWARM_IDLE_TTL,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::structured_chat::provider::ProviderKind;
    use std::collections::BTreeMap;
    use std::sync::atomic::AtomicUsize;

    #[derive(Clone)]
    struct MockStandby {
        id: usize,
        alive: Arc<AtomicBool>,
        initialized: Arc<AtomicBool>,
        retired: Arc<AtomicUsize>,
    }

    impl MockStandby {
        fn new(id: usize) -> Self {
            Self {
                id,
                alive: Arc::new(AtomicBool::new(true)),
                initialized: Arc::new(AtomicBool::new(true)),
                retired: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    impl StandbyProcess for MockStandby {
        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }

        fn is_initialized(&self) -> bool {
            self.initialized.load(Ordering::SeqCst)
        }

        fn retire(&self) {
            self.alive.store(false, Ordering::SeqCst);
            self.retired.fetch_add(1, Ordering::SeqCst);
        }

        fn retire_sync(&self, _grace: Duration) {
            self.retire();
        }
    }

    fn key(cwd: &str, model: Option<&str>, mode: Option<&str>, hash: &str) -> ClaudePrewarmKey {
        ClaudePrewarmKey {
            cwd: PathBuf::from(cwd),
            model: model.map(str::to_owned),
            permission_mode: mode.map(str::to_owned),
            config_dir_hash: hash.to_string(),
            sandbox_profile_id: crate::os_sandbox::PRESET_UNRESTRICTED.to_string(),
            sandbox_enforcement: SandboxEnforcement::Off,
        }
    }

    #[test]
    fn key_distinguishes_cwd_model_permission_mode_and_config_dir() {
        let base = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Claude,
            cwd: PathBuf::from("/tmp"),
            binary: Some(PathBuf::from("/usr/local/bin/claude")),
            model: Some("claude-sonnet-4-6".into()),
            effort: None,
            permission_mode: Some("accept-edits".into()),
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };

        let k1 = ClaudePrewarmKey::from_config(&base);
        // Equivalent permission mode alias maps to the exact same key.
        let mut alias = base.clone();
        alias.permission_mode = Some("acceptEdits".into());
        assert_eq!(k1, ClaudePrewarmKey::from_config(&alias));

        // Different model produces a different key.
        let mut diff_model = base.clone();
        diff_model.model = Some("claude-opus-4-6".into());
        assert_ne!(k1, ClaudePrewarmKey::from_config(&diff_model));

        // Different permission mode produces a different key.
        let mut diff_mode = base.clone();
        diff_mode.permission_mode = Some("plan".into());
        assert_ne!(k1, ClaudePrewarmKey::from_config(&diff_mode));

        // Different CLAUDE_CONFIG_DIR changes config_dir_hash.
        let mut diff_cfg = base.clone();
        diff_cfg
            .env
            .insert("CLAUDE_CONFIG_DIR".into(), "/tmp/alt-claude-cfg".into());
        assert_ne!(k1.config_dir_hash, ClaudePrewarmKey::from_config(&diff_cfg).config_dir_hash);
    }

    #[test]
    fn pool_claims_exact_match_enforces_cap_ttl_cancel_and_shutdown() {
        let pool: ClaudePrewarmPool<MockStandby> =
            ClaudePrewarmPool::with_auto_reap(2, Duration::from_secs(15), false);
        let t0 = Instant::now();

        let k1 = key("/repo/a", Some("sonnet"), Some("default"), "h1");
        let k2 = key("/repo/b", Some("opus"), Some("plan"), "h1");
        let k3 = key("/repo/c", Some("haiku"), Some("default"), "h2");

        let m1 = MockStandby::new(1);
        let m2 = MockStandby::new(2);
        let m3 = MockStandby::new(3);

        // Pre-warm k1 -> Spawned; repeating k1 refreshes TTL without respawning.
        assert_eq!(
            pool.prewarm_with_at(k1.clone(), t0, || Ok(m1.clone()))
                .unwrap(),
            PrewarmOutcome::Spawned
        );
        assert_eq!(
            pool.prewarm_with_at(k1.clone(), t0 + Duration::from_secs(2), || {
                panic!("should not respawn already-warm key")
            })
            .unwrap(),
            PrewarmOutcome::AlreadyWarm
        );

        // Pre-warm k2 (fills cap=2).
        assert_eq!(
            pool.prewarm_with_at(k2.clone(), t0 + Duration::from_secs(3), || Ok(m2.clone()))
                .unwrap(),
            PrewarmOutcome::Spawned
        );
        assert_eq!(pool.stats().active_standby, 2);

        // Pre-warm k3 evicts oldest (k1, last touched at t0+2s) and retires it immediately.
        assert_eq!(
            pool.prewarm_with_at(k3.clone(), t0 + Duration::from_secs(4), || Ok(m3.clone()))
                .unwrap(),
            PrewarmOutcome::Spawned
        );
        assert_eq!(pool.stats().active_standby, 2);
        assert_eq!(pool.stats().evicted, 1);
        assert_eq!(m1.retired.load(Ordering::SeqCst), 1);

        // Exact match claim for k2 succeeds instantaneously.
        let claimed = pool.claim_at(&k2, t0 + Duration::from_secs(5)).unwrap();
        assert_eq!(claimed.id, 2);
        assert_eq!(pool.stats().claims, 1);
        assert_eq!(pool.stats().active_standby, 1);

        // Parameter mismatch misses without disturbing k3.
        let mismatch = key("/repo/c", Some("sonnet"), Some("default"), "h2");
        assert!(pool.claim_at(&mismatch, t0 + Duration::from_secs(5)).is_none());
        assert_eq!(pool.stats().misses, 1);
        assert_eq!(pool.stats().active_standby, 1);

        // TTL expiry at t0 + 19s (>= 15s after t0+4s) reaps k3 immediately.
        assert_eq!(pool.reap_expired_at(t0 + Duration::from_secs(19)), 1);
        assert_eq!(m3.retired.load(Ordering::SeqCst), 1);
        assert_eq!(pool.stats().active_standby, 0);

        // Cancel kills immediately.
        let m4 = MockStandby::new(4);
        pool.prewarm_with_at(k1.clone(), t0 + Duration::from_secs(20), || Ok(m4.clone()))
            .unwrap();
        assert!(pool.cancel(&k1));
        assert_eq!(m4.retired.load(Ordering::SeqCst), 1);
        assert_eq!(pool.stats().active_standby, 0);

        // Shutdown reaps all remaining and rejects further prewarms.
        let m5 = MockStandby::new(5);
        pool.prewarm_with_at(k2.clone(), t0 + Duration::from_secs(21), || Ok(m5.clone()))
            .unwrap();
        assert_eq!(pool.shutdown_sync(Duration::from_millis(50)), 1);
        assert_eq!(m5.retired.load(Ordering::SeqCst), 1);
        assert_eq!(
            pool.prewarm_with_at(k1, t0 + Duration::from_secs(22), || Ok(MockStandby::new(6)))
                .unwrap(),
            PrewarmOutcome::SkippedShutdown
        );
    }

    #[cfg(unix)]
    #[test]
    fn real_standby_claude_process_completes_initialize_handshake_and_claims_into_driver() {
        use crate::structured_chat::claude_stdio::ClaudeStdioDriver;
        use crate::structured_chat::provider::{StructuredEvent, StructuredProvider};
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("mock-claude.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"initialize"'*)
      req_id=$(printf '%s\n' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"commands":[]}}}\n' "$req_id"
      printf '{"type":"system","subtype":"init","session_id":"cl-prewarm-1","model":"claude-sonnet-4-6"}\n'
      ;;
    *'"type":"user"'*)
      printf '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Instant reply"}}}\n'
      printf '{"type":"result","subtype":"success","is_error":false,"result":"Instant reply"}\n'
      ;;
  esac
done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let cfg = StructuredSessionConfig {
            session_id: "s-prewarm".into(),
            tab_id: "t-prewarm".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(script.clone()),
            model: Some("claude-sonnet-4-6".into()),
            effort: None,
            permission_mode: Some("acceptEdits".into()),
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };

        let pool = ClaudePrewarmPool::new(2, Duration::from_secs(15));
        let key = ClaudePrewarmKey::from_config(&cfg);
        let outcome = pool
            .prewarm_with(key.clone(), || {
                ClaudeStandbyProcess::spawn(&cfg, Duration::from_secs(5))
            })
            .unwrap();
        assert_eq!(outcome, PrewarmOutcome::Spawned);

        let standby = pool.claim(&key).expect("standby must claim instantaneously");
        let standby_pid = standby.pid();

        let events: Arc<Mutex<Vec<StructuredEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_cb = Arc::clone(&events);
        let driver = ClaudeStdioDriver::attach_standby(
            standby,
            &cfg,
            move |ev| {
                events_cb.lock().unwrap().push(ev);
            },
            |_code, _stderr| {},
        )
        .unwrap();

        assert_eq!(driver.pid(), standby_pid);
        // The line that names the session follows the one that ends the handshake,
        // so it may be read only after the claim.
        let deadline = Instant::now() + Duration::from_secs(5);
        while driver.provider_session_id().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(15));
        }
        assert_eq!(driver.provider_session_id().as_deref(), Some("cl-prewarm-1"));

        driver.send_prompt("hello").unwrap();

        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let done = events.lock().unwrap().iter().any(|ev| {
                matches!(
                    ev,
                    StructuredEvent::TurnCompleted {
                        final_text: Some(text),
                        ..
                    } if text == "Instant reply"
                )
            });
            if done {
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for reply: {:?}", events.lock().unwrap());
            thread::sleep(Duration::from_millis(15));
        }

        driver.close_sync(Duration::from_millis(300)).unwrap();
        // Verify process is fully reaped (no orphan).
        let alive = unsafe { libc::kill(standby_pid as libc::pid_t, 0) == 0 };
        assert!(!alive, "standby process {standby_pid} must not leak after close_sync");
    }

    #[test]
    fn key_partitions_by_sandbox_profile_id_enforcement_and_rules() {
        let base = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Claude,
            cwd: PathBuf::from("/tmp"),
            binary: Some(PathBuf::from("/usr/local/bin/claude")),
            model: Some("claude-sonnet-4-6".into()),
            effort: None,
            permission_mode: Some("acceptEdits".into()),
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };

        let unrestricted = SecurityProfile::unrestricted();
        let strict = SecurityProfile::workspace_strict();
        let mut strict_warn = strict.clone();
        strict_warn.enforcement = SandboxEnforcement::Warn;
        let mut strict_edited = strict.clone();
        strict_edited.writable_paths.push("/tmp/extra-cache".into());

        let k_unrestricted = ClaudePrewarmKey::from_config_with_profile(&base, &unrestricted);
        let k_strict = ClaudePrewarmKey::from_config_with_profile(&base, &strict);
        let k_warn = ClaudePrewarmKey::from_config_with_profile(&base, &strict_warn);
        let k_edited = ClaudePrewarmKey::from_config_with_profile(&base, &strict_edited);

        assert_eq!(k_unrestricted.sandbox_profile_id, "unrestricted");
        assert_eq!(k_unrestricted.sandbox_enforcement, SandboxEnforcement::Off);
        assert_eq!(k_strict.sandbox_profile_id, "workspace-strict");
        assert_eq!(k_strict.sandbox_enforcement, SandboxEnforcement::Enforce);
        assert_eq!(k_warn.sandbox_enforcement, SandboxEnforcement::Warn);

        assert_ne!(k_unrestricted, k_strict);
        assert_ne!(k_strict, k_warn);
        assert_ne!(k_strict, k_edited);
    }

    #[test]
    fn spawn_with_profile_fails_closed_on_invalid_enforced_profile() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = StructuredSessionConfig {
            session_id: "s-bad-profile".into(),
            tab_id: "t-bad".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(PathBuf::from("/bin/sh")),
            model: Some("claude-sonnet-4-6".into()),
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };

        let mut bad_profile = SecurityProfile::workspace_strict();
        bad_profile.id = "INVALID ID WITH SPACES".into();
        bad_profile.enforcement = SandboxEnforcement::Enforce;

        let err = ClaudeStandbyProcess::spawn_with_profile(
            &cfg,
            &bad_profile,
            Duration::from_secs(1),
        )
        .err()
        .expect("invalid enforced security profile must fail closed on standby spawn");
        assert!(
            err.to_string().contains("OS sandbox blocked"),
            "unexpected error: {err}"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn spawn_with_profile_wraps_standby_with_seatbelt_and_retains_guard_through_claim() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("mock-claude-sandbox.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"initialize"'*)
      req_id=$(printf '%s\n' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"commands":[]}}}\n' "$req_id"
      printf '{"type":"system","subtype":"init","session_id":"cl-sb-1","model":"claude-sonnet-4-6"}\n'
      ;;
  esac
done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let cfg = StructuredSessionConfig {
            session_id: "s-sb".into(),
            tab_id: "t-sb".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(script),
            model: Some("claude-sonnet-4-6".into()),
            effort: None,
            permission_mode: Some("default".into()),
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };

        let profile = SecurityProfile::workspace_network();
        let standby =
            ClaudeStandbyProcess::spawn_with_profile(&cfg, &profile, Duration::from_secs(5))
                .expect("sandboxed standby should spawn cleanly under workspace-network");
        assert!(
            standby.has_sandbox_guard(),
            "standby process must retain OS SandboxGuard while warm"
        );

        let claimed = standby
            .attach(|_| {}, |_, _| {})
            .expect("attach should succeed");
        assert!(
            claimed.sandbox_guard.lock().unwrap().is_some(),
            "claimed standby must retain OS SandboxGuard while child is running"
        );
        claimed.child.retire_sync(Duration::from_millis(300));
    }

    #[test]
    fn cancel_during_inflight_spawn_retires_process_and_never_publishes_zombie() {
        use std::sync::Barrier;

        let pool = Arc::new(ClaudePrewarmPool::<MockStandby>::with_auto_reap(
            2,
            Duration::from_secs(15),
            false,
        ));
        let k1 = key("/repo/race", Some("sonnet"), Some("default"), "h-race");
        let entered_spawn = Arc::new(Barrier::new(2));
        let release_spawn = Arc::new(Barrier::new(2));
        let spawned_mock = MockStandby::new(42);

        let pool_bg = Arc::clone(&pool);
        let k1_bg = k1.clone();
        let entered_bg = Arc::clone(&entered_spawn);
        let release_bg = Arc::clone(&release_spawn);
        let mock_bg = spawned_mock.clone();

        let handle = thread::spawn(move || {
            pool_bg
                .prewarm_with(k1_bg, move || {
                    entered_bg.wait();
                    release_bg.wait();
                    Ok(mock_bg)
                })
                .unwrap()
        });

        // Wait until spawn is in flight with a pending reservation.
        entered_spawn.wait();
        assert_eq!(pool.pending_count(), 1);
        assert!(
            pool.cancel(&k1),
            "cancel must detect and invalidate pending spawn"
        );
        assert_eq!(pool.pending_count(), 0);

        // Let the in-flight spawn finish; it must retire immediately and not publish!
        release_spawn.wait();
        let outcome = handle.join().unwrap();
        assert_eq!(outcome, PrewarmOutcome::Cancelled);
        assert_eq!(spawned_mock.retired.load(Ordering::SeqCst), 1);
        assert_eq!(pool.stats().active_standby, 0);
        assert!(pool.claim(&k1).is_none());
    }

    #[test]
    fn concurrent_spawns_enforce_max_slots_bound_across_ready_and_pending() {
        use std::sync::Barrier;

        let pool = Arc::new(ClaudePrewarmPool::<MockStandby>::with_auto_reap(
            2,
            Duration::from_secs(15),
            false,
        ));
        let k1 = key("/repo/cap1", Some("sonnet"), Some("default"), "h1");
        let k2 = key("/repo/cap2", Some("sonnet"), Some("default"), "h2");
        let k3 = key("/repo/cap3", Some("sonnet"), Some("default"), "h3");

        let entered = Arc::new(Barrier::new(3));
        let release = Arc::new(Barrier::new(3));
        let spawn_calls = Arc::new(AtomicUsize::new(0));

        let spawn_one = |k: ClaudePrewarmKey, id: usize| {
            let p = Arc::clone(&pool);
            let e = Arc::clone(&entered);
            let r = Arc::clone(&release);
            let calls = Arc::clone(&spawn_calls);
            thread::spawn(move || {
                p.prewarm_with(k, move || {
                    calls.fetch_add(1, Ordering::SeqCst);
                    e.wait();
                    r.wait();
                    Ok(MockStandby::new(id))
                })
                .unwrap()
            })
        };

        let h1 = spawn_one(k1.clone(), 1);
        let h2 = spawn_one(k2.clone(), 2);

        // Wait until both slots are reserved as pending spawns.
        entered.wait();
        assert_eq!(pool.pending_count(), 2);

        // A 3rd distinct key MUST NOT bypass max_slots while 2 spawns are pending!
        let k3_outcome = pool
            .prewarm_with(k3.clone(), || {
                spawn_calls.fetch_add(1, Ordering::SeqCst);
                Ok(MockStandby::new(3))
            })
            .unwrap();
        assert_eq!(k3_outcome, PrewarmOutcome::SkippedCapacity);

        // A duplicate concurrent prewarm for k1 must also not double-spawn!
        let dup_outcome = pool
            .prewarm_with(k1.clone(), || {
                spawn_calls.fetch_add(1, Ordering::SeqCst);
                Ok(MockStandby::new(99))
            })
            .unwrap();
        assert_eq!(dup_outcome, PrewarmOutcome::AlreadyWarm);

        // Global cancel_all invalidates both pending spawns.
        assert_eq!(pool.cancel_all(), 2);
        release.wait();

        assert_eq!(h1.join().unwrap(), PrewarmOutcome::Cancelled);
        assert_eq!(h2.join().unwrap(), PrewarmOutcome::Cancelled);
        assert_eq!(spawn_calls.load(Ordering::SeqCst), 2);
        assert_eq!(pool.stats().active_standby, 0);
        assert_eq!(pool.pending_count(), 0);
    }
}
