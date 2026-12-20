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
}

impl ClaudePrewarmKey {
    /// Compute the deterministic standby key for a structured Claude session config.
    pub fn from_config(config: &StructuredSessionConfig) -> Self {
        let cwd = normalize_cwd(&config.cwd);
        let model = normalize_model(config.model.as_deref());
        let permission_mode = normalize_permission_mode(config.permission_mode.as_deref());
        let config_dir_hash = compute_config_dir_hash(config);
        Self {
            cwd,
            model,
            permission_mode,
            config_dir_hash,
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

fn compute_config_dir_hash(config: &StructuredSessionConfig) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"terminalx-claude-prewarm-v1\0");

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
}

/// Live standby Claude CLI process that has completed `initialize` and is
/// waiting for an immediate first prompt claim.
pub struct ClaudeStandbyProcess {
    child: StdioChild,
    alive: Arc<AtomicBool>,
    initialized: Arc<AtomicBool>,
    init_session_id: Arc<Mutex<Option<String>>>,
    sink: Arc<Mutex<StandbySinkMode>>,
}

impl ClaudeStandbyProcess {
    /// Spawn a standby Claude process from `config` and complete its
    /// `initialize` handshake before returning.
    pub fn spawn(
        config: &StructuredSessionConfig,
        init_timeout: Duration,
    ) -> anyhow::Result<Self> {
        let cmd = build_claude_prewarm_command(config);
        Self::spawn_with_command(cmd, init_timeout)
    }

    /// Spawn a standby Claude process from a prepared [`Command`] and wait up
    /// to `init_timeout` for the `initialize` control response or `system/init`.
    pub fn spawn_with_command(
        mut cmd: Command,
        init_timeout: Duration,
    ) -> anyhow::Result<Self> {
        let req_seq = INIT_REQUEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let init_request_id = format!("tx-prewarm-init-{req_seq}");

        let alive = Arc::new(AtomicBool::new(true));
        let initialized = Arc::new(AtomicBool::new(false));
        let init_session_id = Arc::new(Mutex::new(None));
        let handshake = Arc::new((Mutex::new(HandshakeState::default()), Condvar::new()));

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
            },
        )?;

        let init_frame = build_initialize_control_request(&init_request_id);
        if let Err(err) = child.stdin.write_json(&init_frame) {
            child.retire_sync(Duration::from_millis(200));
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
                anyhow::bail!("Claude pre-warm initialize handshake failed: {err}");
            }
            if st.exited {
                let code = st.exit_code;
                let stderr = st.exit_stderr.clone();
                drop(st);
                child.retire_sync(Duration::from_millis(200));
                anyhow::bail!(
                    "Claude pre-warm process exited before initialize (code={code:?}): {stderr}"
                );
            }
            let now = Instant::now();
            if now >= deadline {
                drop(st);
                child.retire_sync(Duration::from_millis(200));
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
        })
    }

    pub fn pid(&self) -> u32 {
        self.child.pid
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
    }
}

/// Outcome of a `prewarm_claude_standby` call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PrewarmOutcome {
    Spawned,
    AlreadyWarm,
    SkippedShutdown,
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

struct PoolInner<T> {
    entries: HashMap<ClaudePrewarmKey, StandbyEntry<T>>,
    shutting_down: bool,
    reaper_running: bool,
    spawned: u64,
    claims: u64,
    misses: u64,
    expired_reaps: u64,
    cancelled: u64,
    evicted: u64,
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
        let expired_to_retire = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            if inner.shutting_down {
                return Ok(PrewarmOutcome::SkippedShutdown);
            }
            let retired = Self::collect_expired(&mut inner, now, self.idle_ttl);
            if let Some(existing) = inner.entries.get_mut(&key) {
                if existing.process.is_alive() && existing.process.is_initialized() {
                    existing.last_touched = now;
                    cvar.notify_all();
                    drop(inner);
                    for p in retired {
                        p.retire();
                    }
                    return Ok(PrewarmOutcome::AlreadyWarm);
                }
            }
            retired
        };
        for p in expired_to_retire {
            p.retire();
        }

        // Spawn & complete handshake outside the pool lock so claim/cancel never block.
        let process = spawn()?;
        if !process.is_alive() || !process.is_initialized() {
            process.retire_sync(Duration::from_millis(200));
            anyhow::bail!("standby Claude process was not alive and initialized after spawn");
        }

        let mut to_retire_async: Vec<T> = Vec::new();
        let mut should_spawn_reaper = false;
        let outcome = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            if inner.shutting_down {
                drop(inner);
                process.retire_sync(Duration::from_millis(200));
                return Ok(PrewarmOutcome::SkippedShutdown);
            }

            to_retire_async.extend(Self::collect_expired(&mut inner, now, self.idle_ttl));

            if let Some(existing) = inner.entries.get_mut(&key) {
                if existing.process.is_alive() && existing.process.is_initialized() {
                    existing.last_touched = now;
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
                    inner.spawned += 1;
                    cvar.notify_all();
                    PrewarmOutcome::Spawned
                }
            } else {
                while inner.entries.len() >= self.max_slots {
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
                inner.entries.insert(
                    key,
                    StandbyEntry {
                        process,
                        last_touched: now,
                    },
                );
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
            }
            cvar.notify_all();
            (claimed, retired)
        };
        for p in retired {
            p.retire();
        }
        claimed
    }

    /// Immediately cancel and retire any standby process matching `key`.
    pub fn cancel(&self, key: &ClaudePrewarmKey) -> bool {
        let removed = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            let removed = inner.entries.remove(key).map(|e| e.process);
            if removed.is_some() {
                inner.cancelled += 1;
                cvar.notify_all();
            }
            removed
        };
        if let Some(proc) = removed {
            proc.retire();
            true
        } else {
            false
        }
    }

    /// Immediately cancel and retire every standby process in the pool.
    pub fn cancel_all(&self) -> usize {
        let removed: Vec<T> = {
            let (lock, cvar) = &*self.state;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            let count = inner.entries.len();
            inner.cancelled += count as u64;
            let procs = inner.entries.drain().map(|(_, e)| e.process).collect();
            if count > 0 {
                cvar.notify_all();
            }
            procs
        };
        let count = removed.len();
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
    use crate::structured_chat::provider::{ProviderKind, StructuredEvent, StructuredProvider};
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
}
