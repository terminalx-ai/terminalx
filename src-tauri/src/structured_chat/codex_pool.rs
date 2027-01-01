//! Pooled `codex app-server` stdio JSON-RPC manager.
//!
//! Keeps warm `codex app-server` processes keyed by
//! `(account_key, env_hash, provider_config_hash)`, eliminating Codex cold
//! starts (~6.5 s PTY startup -> near-instant pooled warm turn) for launches
//! with an identical spawn environment, while enforcing bounded pool size and
//! warm idle TTL eviction. The env hash covers the tab's TerminalX identity,
//! control token and ports, so a server is never shared across tab identities.
//!
//! Portions adapted from Orca `CodexSharedServerPool` (MIT License) and
//! MonoCode `provider/parked.rs` (MIT License).

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::structured_chat::provider::{
    apply_login_path, is_bypass_permission_mode, is_plan_permission_mode, looks_like_auth_error,
    resolve_command_binary, snapshot_remainder, ProviderCapabilities, ProviderKind, StdioChild,
    StructuredEvent, StructuredProvider, StructuredSessionConfig, StructuredTurnStatus,
    StructuredUsage, ToolCallStatus,
};
use crate::structured_chat::runtime_request::{
    ResponseCapability, RuntimeQuestionItem, RuntimeQuestionOption, RuntimeRequest,
    RuntimeRequestKind, RuntimeRequestResolution, RuntimeRequestStatus,
};

/// Default maximum warm `codex app-server` processes kept in the pool.
pub const DEFAULT_CODEX_POOL_MAX_SERVERS: usize = 5;
/// Default warm idle TTL before an unused pooled server is evicted.
pub const DEFAULT_CODEX_POOL_IDLE_TTL: Duration = Duration::from_secs(180);

/// Deterministic pool key partitioning shared `codex app-server` instances by
/// `(account_key, env_hash, provider_config_hash, sandbox_profile_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexPoolKey {
    pub account_key: String,
    pub env_hash: String,
    pub provider_config_hash: String,
    /// Active OS sandbox security profile ID so a warm Codex process spawned
    /// under `unrestricted` is never handed to a `workspace-strict` workspace
    /// (or vice-versa).
    #[serde(default)]
    pub sandbox_profile_id: String,
}

/// Environment variables that carry a tab's TerminalX identity, credentials,
/// permission scope or port allocation. A pooled `codex app-server` is spawned
/// once with the full environment of the tab that opened it, and every shell
/// command, MCP server and `terminalx` call it makes inherits that process
/// environment: the app-server protocol only takes `cwd`, model and
/// approval/sandbox policy per thread. These variables therefore must
/// partition the pool, so a tab never runs with another tab's session/tab id,
/// control token (minted per tab with its permission mode), hook socket, ports,
/// TerminalX home or PATH. [`hash_pool_env_map`] hashes the whole environment;
/// this list documents the identity-bearing subset and is checked by tests.
pub const TAB_IDENTITY_ENV_KEYS: &[&str] = &[
    "RACCOON_SESSION_ID",
    "RACCOON_TAB_ID",
    crate::hooks::SOCKET_ENV,
    crate::hooks::TOKEN_ENV,
    crate::hooks::CONTROL_SOCKET_ENV,
    crate::hooks::CONTROL_TOKEN_ENV,
    "TERMINALX_PORT",
    "TERMINALX_PORTS",
    "TERMINALX_HOME",
    "PATH",
];

impl CodexPoolKey {
    /// Derive a deterministic pool key from a structured session configuration.
    /// The whole spawn environment and the active OS sandbox security profile
    /// for `config.cwd` are part of the key (see [`TAB_IDENTITY_ENV_KEYS`]), so
    /// a warm server is only reused by a launch with matching identity, token,
    /// ports, provider settings, and OS sandbox profile.
    pub fn from_config(config: &StructuredSessionConfig) -> Self {
        let profile = crate::os_sandbox::resolve_active_profile_for_workspace(&config.cwd);
        Self::from_config_with_profile(config, &profile)
    }

    /// Derive a deterministic pool key using an explicit [`SecurityProfile`]
    /// (useful for tests and explicit profile resolution).
    pub fn from_config_with_profile(
        config: &StructuredSessionConfig,
        profile: &crate::os_sandbox::SecurityProfile,
    ) -> Self {
        let env_hash = hash_pool_env_map(&config.env);
        let resolved_bin = resolve_command_binary(config.binary.as_ref(), "codex");
        let provider_config_hash = hash_provider_config_with_sandbox(
            &resolved_bin.to_string_lossy(),
            &config.extra_args,
            config.ollama.as_ref(),
            profile,
            &config.cwd,
        );
        Self {
            account_key: config.account_key.clone(),
            env_hash,
            provider_config_hash,
            sandbox_profile_id: profile.id.clone(),
        }
    }
}

/// Stable SHA-256 hex hash of a sorted environment variable map.
pub fn hash_env_map(env: &BTreeMap<String, String>) -> String {
    let mut hasher = Sha256::new();
    for (k, v) in env {
        hasher.update(k.as_bytes());
        hasher.update([0]);
        hasher.update(v.as_bytes());
        hasher.update([0xff]);
    }
    hex_encode(&hasher.finalize())
}

/// Stable SHA-256 hex hash of the environment a pooled `codex app-server` is
/// spawned with. Every variable counts, including the per-tab identity ones in
/// [`TAB_IDENTITY_ENV_KEYS`], because the server process keeps that environment
/// for every thread it hosts.
pub fn hash_pool_env_map(env: &BTreeMap<String, String>) -> String {
    hash_env_map(env)
}

/// Stable SHA-256 hex hash of the provider launch configuration (binary, args,
/// optional local endpoint override).
pub fn hash_provider_config(
    binary: &str,
    extra_args: &[String],
    ollama: Option<&crate::structured_chat::provider::OllamaOverrideConfig>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(binary.as_bytes());
    hasher.update([0]);
    for arg in extra_args {
        hasher.update(arg.as_bytes());
        hasher.update([0]);
    }
    if let Some(o) = ollama {
        hasher.update(o.host.as_bytes());
        hasher.update([0]);
        if let Some(model) = &o.model {
            hasher.update(model.as_bytes());
        }
    }
    hex_encode(&hasher.finalize())
}

fn hash_provider_config_with_sandbox(
    binary: &str,
    extra_args: &[String],
    ollama: Option<&crate::structured_chat::provider::OllamaOverrideConfig>,
    profile: &crate::os_sandbox::SecurityProfile,
    cwd: &std::path::Path,
) -> String {
    let base = hash_provider_config(binary, extra_args, ollama);
    if profile.is_noop() {
        return base;
    }
    let mut hasher = Sha256::new();
    hasher.update(base.as_bytes());
    hasher.update([0]);
    hasher.update(profile.id.as_bytes());
    hasher.update([0]);
    if let Ok(encoded) = serde_json::to_vec(profile) {
        hasher.update(encoded);
        hasher.update([0]);
    }
    // Sandboxed processes bind the workspace directory as their writable root,
    // so never share a sandboxed Codex process across distinct workspace paths.
    let canonical_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    hasher.update(canonical_cwd.to_string_lossy().as_bytes());
    hex_encode(&hasher.finalize())
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Detect Codex `thread/resume` errors where the stored thread is missing or
/// corrupted so the driver can transparently fall back to a fresh `thread/start`.
pub fn recoverable_codex_resume(error_message: &str) -> bool {
    let lower = error_message.to_ascii_lowercase();
    lower.contains("thread not found")
        || lower.contains("no such thread")
        || lower.contains("unknown thread")
        || lower.contains("failed to load rollout")
        || lower.contains("corrupt")
        || lower.contains("missing rollout")
}

/// Build the `codex app-server` command for structured JSON-RPC stdio.
pub fn build_codex_app_server_command(config: &StructuredSessionConfig) -> Command {
    let binary = resolve_command_binary(config.binary.as_ref(), config.provider.default_binary());
    let mut cmd = crate::binpath::command_for(&binary);
    cmd.current_dir(&config.cwd);
    for arg in &config.extra_args {
        cmd.arg(arg);
    }
    cmd.arg("app-server");
    crate::structured_chat::provider::apply_config_env(&mut cmd, &config.env);
    apply_login_path(&mut cmd, &binary, &config.env);
    cmd
}

/// Diagnostic stats for [`CodexServerPool`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexPoolStats {
    pub total_servers: usize,
    pub active_servers: usize,
    pub idle_servers: usize,
    pub total_leases: usize,
    pub evicted_total: u64,
}

/// Handle representing one pooled `codex app-server` instance (generic over
/// backend `S` so pool sharing & eviction logic is 100% unit-testable without
/// spawning real binaries).
struct PoolEntry<S> {
    server_id: u64,
    server: Arc<S>,
    active_leases: usize,
    last_used: Instant,
    /// Optional ephemeral lent grant identity `(provider, grant_id)` attached to
    /// this pooled server for its entire lifetime (active or idle) so revocation
    /// selectively retires matching servers even after their tab has stopped.
    lent_grant: Option<(String, String)>,
}

/// Active lease checked out from [`CodexServerPool`].
pub struct PoolLease<S> {
    pub key: CodexPoolKey,
    pub server_id: u64,
    pub server: Arc<S>,
    pub reused: bool,
}

/// Thread-safe bounded warm LRU pool keyed by `(account_key, env_hash,
/// provider_config_hash)`.
pub struct CodexServerPool<S> {
    max_servers: usize,
    idle_ttl: Duration,
    next_server_id: AtomicU64,
    evicted_total: AtomicU64,
    entries: Mutex<HashMap<CodexPoolKey, PoolEntry<S>>>,
}

impl<S> CodexServerPool<S> {
    pub fn new(max_servers: usize, idle_ttl: Duration) -> Self {
        Self {
            max_servers: max_servers.max(1),
            idle_ttl,
            next_server_id: AtomicU64::new(1),
            evicted_total: AtomicU64::new(0),
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Acquire a warm pooled server for `key` (sharing an existing live server
    /// if present), or construct a new one via `spawn_fn`.
    ///
    /// Evicts expired idle servers first; if the pool is at capacity and a new
    /// key is requested, evicts the least-recently-used **idle** server
    /// (never evicting a server with active leases).
    pub fn acquire_at<F, A>(
        &self,
        key: CodexPoolKey,
        now: Instant,
        is_alive: A,
        spawn_fn: F,
    ) -> anyhow::Result<(PoolLease<S>, Vec<Arc<S>>)>
    where
        A: Fn(&S) -> bool,
        F: FnOnce() -> anyhow::Result<S>,
    {
        let mut evicted_servers = Vec::new();
        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            evicted_servers.extend(self.evict_locked(&mut guard, now, &is_alive));

            if let Some(entry) = guard.get_mut(&key) {
                if is_alive(&entry.server) {
                    entry.active_leases += 1;
                    entry.last_used = now;
                    return Ok((
                        PoolLease {
                            key,
                            server_id: entry.server_id,
                            server: Arc::clone(&entry.server),
                            reused: true,
                        },
                        evicted_servers,
                    ));
                }
                if let Some(dead) = guard.remove(&key) {
                    evicted_servers.push(dead.server);
                    self.evicted_total.fetch_add(1, Ordering::Relaxed);
                }
            }

            // If at capacity, evict oldest idle entry (active_leases == 0).
            while guard.len() >= self.max_servers {
                let oldest_idle_key = guard
                    .iter()
                    .filter(|(_, e)| e.active_leases == 0)
                    .min_by_key(|(_, e)| e.last_used)
                    .map(|(k, _)| k.clone());
                match oldest_idle_key {
                    Some(evict_key) => {
                        if let Some(removed) = guard.remove(&evict_key) {
                            evicted_servers.push(removed.server);
                            self.evicted_total.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    None => break,
                }
            }
        }

        let server = Arc::new(spawn_fn()?);
        let server_id = self.next_server_id.fetch_add(1, Ordering::Relaxed);
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            key.clone(),
            PoolEntry {
                server_id,
                server: Arc::clone(&server),
                active_leases: 1,
                last_used: now,
                lent_grant: None,
            },
        );
        Ok((
            PoolLease {
                key,
                server_id,
                server,
                reused: false,
            },
            evicted_servers,
        ))
    }

    /// Pre-warm an idle pooled server for `key` if none is currently alive in
    /// the pool and capacity permits. Does not take an active lease (`active_leases = 0`),
    /// so the next [`Self::acquire_at`] for `key` claims it with `reused == true`.
    /// Returns `Ok(true)` if a new server was spawned and inserted, `Ok(false)` if
    /// an alive server was already present or the pool is full of active servers.
    pub fn prewarm_at<F, A>(
        &self,
        key: CodexPoolKey,
        now: Instant,
        is_alive: A,
        spawn_fn: F,
    ) -> anyhow::Result<(bool, Vec<Arc<S>>)>
    where
        A: Fn(&S) -> bool,
        F: FnOnce() -> anyhow::Result<S>,
    {
        let mut evicted_servers = Vec::new();
        {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            evicted_servers.extend(self.evict_locked(&mut guard, now, &is_alive));
            if let Some(entry) = guard.get(&key) {
                if is_alive(&entry.server) {
                    return Ok((false, evicted_servers));
                }
            }
            if guard.len() >= self.max_servers {
                return Ok((false, evicted_servers));
            }
        }

        let server = Arc::new(spawn_fn()?);
        let server_id = self.next_server_id.fetch_add(1, Ordering::Relaxed);
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get(&key) {
            if is_alive(&existing.server) {
                // Another caller raced and populated this key first; retire our extra spawn.
                evicted_servers.push(server);
                return Ok((false, evicted_servers));
            }
        }
        if guard.len() >= self.max_servers {
            evicted_servers.push(server);
            return Ok((false, evicted_servers));
        }
        guard.insert(
            key,
            PoolEntry {
                server_id,
                server,
                active_leases: 0,
                last_used: now,
                lent_grant: None,
            },
        );
        Ok((true, evicted_servers))
    }

    /// Drain and return ONLY servers whose `CodexPoolKey` matches `pred`, preserving
    /// unrelated active or idle pooled Codex servers for other accounts/tabs.
    pub fn drain_matching<F>(&self, pred: F) -> Vec<Arc<S>>
    where
        F: Fn(&CodexPoolKey) -> bool,
    {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let matching_keys: Vec<CodexPoolKey> = guard
            .keys()
            .filter(|k| pred(k))
            .cloned()
            .collect();
        let mut drained = Vec::with_capacity(matching_keys.len());
        for k in matching_keys {
            if let Some(entry) = guard.remove(&k) {
                drained.push(entry.server);
            }
        }
        self.evicted_total
            .fetch_add(drained.len() as u64, Ordering::Relaxed);
        drained
    }

    /// Drain and return ONLY servers (active or idle) tagged with the given lent grant,
    /// preserving all unrelated Codex servers.
    pub fn drain_lent_grant(&self, provider: &str, grant_id: &str) -> Vec<Arc<S>> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let matching_keys: Vec<CodexPoolKey> = guard
            .iter()
            .filter(|(_, e)| {
                e.lent_grant
                    .as_ref()
                    .is_some_and(|(p, gid)| p == provider && gid == grant_id)
            })
            .map(|(k, _)| k.clone())
            .collect();
        let mut drained = Vec::with_capacity(matching_keys.len());
        for k in matching_keys {
            if let Some(entry) = guard.remove(&k) {
                drained.push(entry.server);
            }
        }
        self.evicted_total
            .fetch_add(drained.len() as u64, Ordering::Relaxed);
        drained
    }

    /// Drain and return every server in the pool (active and idle) for clean
    /// runtime shutdown.
    pub fn drain_all(&self) -> Vec<Arc<S>> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let drained: Vec<Arc<S>> = guard.drain().map(|(_, entry)| entry.server).collect();
        self.evicted_total
            .fetch_add(drained.len() as u64, Ordering::Relaxed);
        drained
    }

    /// Release a lease back to the warm idle pool.
    pub fn release_at(&self, key: &CodexPoolKey, server_id: u64, now: Instant) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get_mut(key) {
            if entry.server_id == server_id {
                entry.active_leases = entry.active_leases.saturating_sub(1);
                entry.last_used = now;
            }
        }
    }

    /// Evict all idle servers whose warm TTL has elapsed (or that have died).
    pub fn evict_idle_at<A>(&self, now: Instant, is_alive: A) -> Vec<Arc<S>>
    where
        A: Fn(&S) -> bool,
    {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        self.evict_locked(&mut guard, now, &is_alive)
    }

    fn evict_locked<A>(
        &self,
        guard: &mut HashMap<CodexPoolKey, PoolEntry<S>>,
        now: Instant,
        is_alive: &A,
    ) -> Vec<Arc<S>>
    where
        A: Fn(&S) -> bool,
    {
        let expired_keys: Vec<CodexPoolKey> = guard
            .iter()
            .filter(|(_, e)| {
                !is_alive(&e.server)
                    || (e.active_leases == 0
                        && now.saturating_duration_since(e.last_used) >= self.idle_ttl)
            })
            .map(|(k, _)| k.clone())
            .collect();

        let mut evicted = Vec::with_capacity(expired_keys.len());
        for k in expired_keys {
            if let Some(entry) = guard.remove(&k) {
                evicted.push(entry.server);
                self.evicted_total.fetch_add(1, Ordering::Relaxed);
            }
        }
        evicted
    }

    /// Snapshot every currently registered server in the pool along with its
    /// key, server ID, and active lease count.
    pub fn snapshot_entries(&self) -> Vec<(CodexPoolKey, u64, Arc<S>, usize)> {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(k, e)| (k.clone(), e.server_id, Arc::clone(&e.server), e.active_leases))
            .collect()
    }

    /// Insert an adopted live server into the pool after an in-place `exec()`
    /// handover, advancing `next_server_id` past `server_id`.
    pub fn insert_adopted(
        &self,
        key: CodexPoolKey,
        server_id: u64,
        server: Arc<S>,
        active_leases: usize,
        now: Instant,
    ) {
        let mut next = self.next_server_id.load(Ordering::Relaxed);
        while next <= server_id {
            match self.next_server_id.compare_exchange_weak(
                next,
                server_id.saturating_add(1),
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => next = actual,
            }
        }
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            key,
            PoolEntry {
                server_id,
                server,
                active_leases,
                last_used: now,
                lent_grant: None,
            },
        );
    }

    /// Acquire a lease pointing directly to an already-adopted server by `key`.
    pub fn lease_adopted(&self, key: &CodexPoolKey, now: Instant) -> Option<PoolLease<S>> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get_mut(key)?;
        entry.active_leases += 1;
        entry.last_used = now;
        Some(PoolLease {
            key: key.clone(),
            server_id: entry.server_id,
            server: Arc::clone(&entry.server),
            reused: true,
        })
    }

    /// Snapshot current pool statistics.
    pub fn stats(&self) -> CodexPoolStats {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let total_servers = guard.len();
        let active_servers = guard.values().filter(|e| e.active_leases > 0).count();
        let total_leases = guard.values().map(|e| e.active_leases).sum();
        CodexPoolStats {
            total_servers,
            active_servers,
            idle_servers: total_servers.saturating_sub(active_servers),
            total_leases,
            evicted_total: self.evicted_total.load(Ordering::Relaxed),
        }
    }
}

/// Output produced by [`CodexProtocol::parse_frame`].
#[derive(Debug, Default)]
pub struct CodexParseOutput {
    pub events: Vec<StructuredEvent>,
    pub outbound_frames: Vec<Value>,
    /// When a deferred Portfolio Manager prompt is flushed in `outbound_frames`,
    /// the `(session_id, tab_id)` that must still be authorized before writing to the wire.
    pub portfolio_guard_target: Option<(String, String)>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexMessage {
    text: String,
    committed: bool,
}

/// Serializable state snapshot of [`CodexProtocol`] carried across Unix `exec()` handover.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProtocolSnapshot {
    pub session_key: String,
    pub cwd: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub thread_id: Option<String>,
    pub active_turn_id: Option<String>,
    pub next_rpc_id: u64,
    pub pending_thread_req_id: Option<u64>,
    pub pending_turn_req_ids: Vec<u64>,
    pub pending_prompt: Option<(String, Vec<crate::structured_chat::provider::PromptImage>)>,
    #[serde(default)]
    pub pending_prompt_portfolio_manager: Option<(String, String)>,
    pub awaiting_completion: bool,
    messages: Vec<(String, CodexMessage)>,
    pub pending_requests: HashMap<String, (Value, String, Value)>,
    pub initialized: bool,
    /// Absent from a runtime that said nothing of the project's folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectSaid>,
}

/// Serializable state snapshot of a [`SharedCodexServer`] carried across Unix `exec()` handover.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexServerSnapshot {
    pub pool_key: CodexPoolKey,
    pub initialized: bool,
    pub queued: Vec<Value>,
    pub next_rpc_id: u64,
}

impl CodexMessage {
    // Deltas are transient. Persist a separate transcript block for each item,
    // even when Send now interrupts the turn before item/completed arrives.
    fn commit(&mut self, id: &str, out: &mut CodexParseOutput) {
        if self.committed || self.text.trim().is_empty() {
            return;
        }
        self.committed = true;
        out.events.push(StructuredEvent::AssistantMessage {
            text: self.text.clone(),
            block_id: Some(id.to_owned()),
        });
    }
}

/// Pure, unit-testable JSON-RPC protocol machine for `codex app-server`.
pub struct CodexProtocol {
    session_key: String,
    cwd: String,
    model: Option<String>,
    effort: Option<String>,
    permission_mode: Option<String>,
    thread_id: Option<String>,
    /// Monotonic counter incremented whenever `thread_id` changes so pooled
    /// listeners can re-index O(1) routing without allocating on every frame.
    thread_id_epoch: u64,
    active_turn_id: Option<String>,
    next_rpc_id: u64,
    shared_rpc_ids: Option<Arc<AtomicU64>>,
    pending_thread_req_id: Option<u64>,
    pending_turn_req_ids: std::collections::HashSet<u64>,
    pending_prompt: Option<(String, Vec<crate::structured_chat::provider::PromptImage>)>,
    pending_prompt_portfolio_manager: Option<(String, String)>,
    /// Includes a first prompt waiting for thread/start. An idle prewarm
    /// or an already completed turn must never fail when its server exits.
    awaiting_completion: bool,
    messages: indexmap::IndexMap<String, CodexMessage>,
    /// By the app's ids, each with Codex's own.
    pending_requests: HashMap<String, (Value, String, Value)>,
    /// Not handed over: after that Codex counts on, and what is open keeps its id.
    ask_ids: crate::harness::ask_ids::AskIds,
    initialized: bool,
    /// Set atomically under `protocol` lock by `PooledCodexDriver::close_internal`
    /// when a `turn/start` was submitted on a pooled server before `active_turn_id`
    /// arrived, so the EXISTING listener catches the `turnId` with zero gap, sends
    /// `turn/interrupt`, and self-unsubscribes.
    interrupt_on_turn_start: bool,
    project: Option<ProjectSaid>,
}

/// What its process was told of the project's folder (`codex::project`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSaid {
    said: String,
    home: Option<PathBuf>,
}

impl ProjectSaid {
    fn of(config: &StructuredSessionConfig) -> Option<Self> {
        let said = crate::harness::codex::project::said(&config.extra_args, &config.cwd)?.to_owned();
        Some(Self { said, home: crate::harness::codex::project::home_in(&config.env) })
    }
}

impl CodexProtocol {
    pub fn new(config: &StructuredSessionConfig) -> Self {
        Self::with_id_counter(config, None)
    }

    pub fn with_id_counter(
        config: &StructuredSessionConfig,
        shared_rpc_ids: Option<Arc<AtomicU64>>,
    ) -> Self {
        Self {
            session_key: format!("{}:{}", config.session_id, config.tab_id),
            cwd: config.cwd.to_string_lossy().into_owned(),
            model: config.model.clone(),
            effort: config.effort.clone(),
            permission_mode: config.permission_mode.clone(),
            thread_id: config.provider_session_id.clone(),
            thread_id_epoch: 0,
            active_turn_id: None,
            next_rpc_id: 1,
            shared_rpc_ids,
            pending_thread_req_id: None,
            pending_turn_req_ids: std::collections::HashSet::new(),
            pending_prompt: None,
            pending_prompt_portfolio_manager: None,
            awaiting_completion: false,
            messages: indexmap::IndexMap::new(),
            pending_requests: HashMap::new(),
            ask_ids: crate::harness::ask_ids::AskIds::fresh(),
            initialized: false,
            interrupt_on_turn_start: false,
            project: ProjectSaid::of(config),
        }
    }

    pub fn thread_id(&self) -> Option<&str> {
        self.thread_id.as_deref()
    }

    fn set_thread_id(&mut self, thread_id: Option<String>) {
        let normalized = thread_id.filter(|t| !t.is_empty());
        if self.thread_id != normalized {
            self.thread_id = normalized;
            self.thread_id_epoch = self.thread_id_epoch.wrapping_add(1);
        }
    }

    /// Whether a conversation begun now, in the process this one has, would
    /// find the project as that process was told it is. An open conversation
    /// keeps what it was started with; a new one reads the project's settings
    /// again.
    fn may_begin_anew(&self) -> bool {
        self.project.as_ref().is_none_or(|project| crate::harness::codex::project::still_says(std::path::Path::new(&self.cwd), project.home.as_deref(), &project.said))
    }

    /// The next prompt needs a new conversation, and a process of its own.
    fn needs_another_process(&self) -> bool {
        self.initialized && self.thread_id.is_none() && self.pending_thread_req_id.is_none() && !self.may_begin_anew()
    }

    pub fn active_turn_id(&self) -> Option<&str> {
        self.active_turn_id.as_deref()
    }

    fn has_confirmed_turn(&self) -> bool {
        self.awaiting_completion && self.active_turn_id().is_some_and(|id| !id.is_empty())
    }

    pub fn permission_mode(&self) -> Option<&str> {
        self.permission_mode.as_deref()
    }

    /// Export protocol state for in-place runtime handover.
    pub fn snapshot(&self) -> CodexProtocolSnapshot {
        CodexProtocolSnapshot {
            session_key: self.session_key.clone(),
            cwd: self.cwd.clone(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            permission_mode: self.permission_mode.clone(),
            thread_id: self.thread_id.clone(),
            active_turn_id: self.active_turn_id.clone(),
            next_rpc_id: self.next_rpc_id,
            pending_thread_req_id: self.pending_thread_req_id,
            pending_turn_req_ids: self.pending_turn_req_ids.iter().copied().collect(),
            pending_prompt: self.pending_prompt.clone(),
            pending_prompt_portfolio_manager: self.pending_prompt_portfolio_manager.clone(),
            awaiting_completion: self.awaiting_completion,
            messages: self
                .messages
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            pending_requests: self.pending_requests.clone(),
            initialized: self.initialized,
            project: self.project.clone(),
        }
    }

    /// Restore protocol state from a handover snapshot.
    pub fn from_snapshot(
        snap: CodexProtocolSnapshot,
        shared_rpc_ids: Option<Arc<AtomicU64>>,
    ) -> Self {
        Self {
            session_key: snap.session_key,
            cwd: snap.cwd,
            model: snap.model,
            effort: snap.effort,
            permission_mode: snap.permission_mode,
            thread_id: snap.thread_id,
            thread_id_epoch: 0,
            active_turn_id: snap.active_turn_id,
            next_rpc_id: snap.next_rpc_id,
            shared_rpc_ids,
            pending_thread_req_id: snap.pending_thread_req_id,
            pending_turn_req_ids: snap.pending_turn_req_ids.into_iter().collect(),
            pending_prompt: snap.pending_prompt,
            pending_prompt_portfolio_manager: snap.pending_prompt_portfolio_manager,
            awaiting_completion: snap.awaiting_completion,
            messages: snap.messages.into_iter().collect(),
            pending_requests: snap.pending_requests,
            ask_ids: crate::harness::ask_ids::AskIds::fresh(),
            initialized: snap.initialized,
            interrupt_on_turn_start: false,
            project: snap.project,
        }
    }

    /// Update the active permission mode live without restarting the pooled
    /// `codex app-server`. Subsequent `turn/start` requests immediately carry
    /// the updated `approvalPolicy` / `sandboxPolicy`, and any in-flight
    /// approval prompts are auto-approved while bypass mode is active.
    /// The model later turns are started on; none in particular when empty.
    pub fn set_model(&mut self, model: &str) {
        self.model = Some(model.trim()).filter(|model| !model.is_empty() && *model != "default").map(str::to_owned);
    }

    /// The effort later turns are started on; the model's own when `None`.
    pub fn set_effort(&mut self, effort: Option<&str>) {
        self.effort = effort.map(str::trim).filter(|effort| !effort.is_empty()).map(str::to_owned);
    }

    pub fn set_permission_mode(&mut self, mode: &str) {
        self.permission_mode = Some(mode.to_string());
    }

    fn alloc_id(&mut self) -> u64 {
        if let Some(shared) = &self.shared_rpc_ids {
            return shared.fetch_add(1, Ordering::Relaxed);
        }
        let id = self.next_rpc_id;
        self.next_rpc_id += 1;
        id
    }

    /// Build the initial `initialize` JSON-RPC request.
    pub fn build_initialize(&mut self) -> Value {
        let id = self.alloc_id();
        json!({
            "id": id,
            "method": "initialize",
            "params": {
                "clientInfo": {
                    "name": "terminalx",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "capabilities": {
                    "experimentalApi": true,
                }
            }
        })
    }

    /// Build a `thread/start` or `thread/resume` (with `excludeTurns: true`)
    /// JSON-RPC request.
    pub fn build_open_thread(&mut self, pending_prompt: Option<String>) -> Value {
        self.build_open_thread_with_images(pending_prompt.map(|p| (p, Vec::new())))
    }

    pub fn build_open_thread_with_images(
        &mut self,
        pending_prompt: Option<(String, Vec<crate::structured_chat::provider::PromptImage>)>,
    ) -> Value {
        if let Some(p) = pending_prompt {
            self.pending_prompt = Some(p);
        }
        let id = self.alloc_id();
        self.pending_thread_req_id = Some(id);
        let (approval_policy, sandbox_mode, _) = self.access_policy();
        let mut params = json!({
            "cwd": self.cwd,
            "approvalPolicy": approval_policy,
            "sandbox": sandbox_mode,
        });
        if let Some(model) = self.model.as_deref().filter(|m| !m.is_empty()) {
            params["model"] = json!(model);
        }
        let method = if let Some(tid) = self.thread_id.as_deref().filter(|t| !t.is_empty()) {
            params["threadId"] = json!(tid);
            params["excludeTurns"] = json!(true);
            "thread/resume"
        } else {
            "thread/start"
        };
        json!({
            "id": id,
            "method": method,
            "params": params,
        })
    }

    /// Build a `turn/start` JSON-RPC request for an already-open thread.
    pub fn build_turn_start(&mut self, prompt: &str) -> Option<Value> {
        self.build_turn_start_with_images(prompt, &[])
    }

    fn build_user_input(
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> Vec<Value> {
        let mut input: Vec<Value> = Vec::with_capacity(images.len() + 1);
        if !prompt.trim().is_empty() || images.is_empty() {
            input.push(json!({ "type": "text", "text": prompt }));
        }
        for img in images {
            if let Some(path) = img.path.as_deref().filter(|p| !p.is_empty()) {
                input.push(json!({ "type": "localImage", "path": path }));
            } else {
                input.push(json!({
                    "type": "image",
                    "url": format!("data:{};base64,{}", img.media_type, img.data),
                }));
            }
        }
        input
    }

    /// Build a `turn/start` JSON-RPC request with optional image inputs.
    pub fn build_turn_start_with_images(
        &mut self,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> Option<Value> {
        let thread_id = self.thread_id.as_deref()?.to_string();
        let id = self.alloc_id();
        self.pending_turn_req_ids.insert(id);
        let (approval_policy, _, sandbox_policy_type) = self.access_policy();
        let input = Self::build_user_input(prompt, images);
        let mut params = json!({
            "threadId": thread_id,
            "input": input,
            "approvalPolicy": approval_policy,
            "sandboxPolicy": { "type": sandbox_policy_type },
        });
        if let Some(model) = self.model.as_deref().filter(|m| !m.is_empty()) {
            params["model"] = json!(model);
        }
        if let Some(effort) = self.effort.as_deref().filter(|e| !e.is_empty()) {
            params["effort"] = json!(effort);
        }
        Some(json!({
            "id": id,
            "method": "turn/start",
            "params": params,
        }))
    }

    /// Build a `turn/steer` JSON-RPC request to inject a follow-up message
    /// immediately into the currently active Codex turn.
    pub fn build_turn_steer_with_images(
        &mut self,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> Option<Value> {
        let thread_id = self.thread_id.as_deref()?.to_string();
        let expected_turn_id = self.active_turn_id.as_deref()?.to_string();
        let id = self.alloc_id();
        self.pending_turn_req_ids.insert(id);
        let input = Self::build_user_input(prompt, images);
        Some(json!({
            "id": id,
            "method": "turn/steer",
            "params": {
                "threadId": thread_id,
                "expectedTurnId": expected_turn_id,
                "input": input,
            },
        }))
    }

    /// Build a clean structured `turn/interrupt` JSON-RPC request.
    pub fn build_turn_interrupt(&mut self) -> Option<Value> {
        let thread_id = self.thread_id.as_deref()?.to_string();
        let turn_id = self.active_turn_id.as_deref()?.to_string();
        let id = self.alloc_id();
        Some(json!({
            "id": id,
            "method": "turn/interrupt",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
            }
        }))
    }

    /// Build the JSON-RPC response frame answering a pending approval or
    /// `item/tool/requestUserInput` server request.
    pub fn build_request_response(
        &mut self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> Option<Value> {
        let (wire_id, method, request) = self.pending_requests.remove(request_id)?;
        Some(encode_codex_request_response(
            wire_id, &method, &request, resolution,
        ))
    }

    /// Returns `(approvalPolicy, thread SandboxMode, turn SandboxPolicy.type)`.
    /// Codex `thread/start` & `thread/resume` expect kebab-case `SandboxMode`
    /// strings, while `turn/start` `sandboxPolicy.type` expects camelCase
    /// `SandboxPolicy` variants (`dangerFullAccess`, `readOnly`, `workspaceWrite`).
    fn access_policy(&self) -> (&'static str, &'static str, &'static str) {
        let mode = self.permission_mode.as_deref().unwrap_or("default").trim();
        if is_bypass_permission_mode(mode) {
            ("never", "danger-full-access", "dangerFullAccess")
        } else if is_plan_permission_mode(mode) {
            ("never", "read-only", "readOnly")
        } else {
            ("on-request", "workspace-write", "workspaceWrite")
        }
    }

    /// Process stdout in order, including EOF. Only a tab that handed a
    /// prompt to this server and still expects a result needs a failure.
    pub(crate) fn receive(&mut self, frame: Option<&Value>, now_ms: u64) -> CodexParseOutput {
        let Some(frame) = frame else {
            let mut out = CodexParseOutput::default();
            if std::mem::take(&mut self.awaiting_completion) {
                out.events.push(StructuredEvent::TurnFailed {
                    turn_id: self.active_turn_id.take(),
                    message: "Codex exited before the turn finished.".into(),
                    recoverable: true,
                });
            }
            return out;
        };
        let parsed = self.parse_frame(frame, now_ms);
        if parsed.events.iter().any(|event| matches!(event,
            StructuredEvent::TurnCompleted { .. } | StructuredEvent::TurnFailed { .. }
            | StructuredEvent::AuthRequired { .. }
        )) {
            self.awaiting_completion = false;
            // A terminal error can arrive without turn/completed. Neither the
            // old ID nor a delayed start/steer response may confirm a later prompt.
            self.active_turn_id = None;
            self.pending_turn_req_ids.clear();
        }
        parsed
    }

    /// Process one incoming JSON-RPC frame from `codex app-server`.
    pub fn parse_frame(&mut self, v: &Value, now_ms: u64) -> CodexParseOutput {
        let mut out = CodexParseOutput::default();

        // 1. Handle JSON-RPC errors on responses.
        if let Some(error) = v.get("error").filter(|e| !e.is_null()) {
            let req_id = v["id"].as_u64();
            // When sharing a pooled server across multiple tabs, ignore error
            // responses belonging to another tab's RPC request id.
            if self.shared_rpc_ids.is_some() {
                if let Some(id) = req_id {
                    let is_ours = Some(id) == self.pending_thread_req_id
                        || self.pending_turn_req_ids.remove(&id);
                    if !is_ours {
                        return out;
                    }
                }
            }
            let msg = error["message"]
                .as_str()
                .unwrap_or("Codex RPC request failed")
                .to_string();
            if req_id.is_some()
                && req_id == self.pending_thread_req_id
                && self.thread_id.is_some()
                && recoverable_codex_resume(&msg)
            {
                // Automatic fresh-thread fallback when resuming a missing/corrupt thread!
                self.set_thread_id(None);
                if self.may_begin_anew() {
                    log::info!("Saved Codex thread could not be resumed; starting fresh thread");
                    out.outbound_frames.push(self.build_open_thread(None));
                    return out;
                }
                log::info!("Saved Codex thread could not be resumed; the next prompt starts another process");
            }
            if req_id.is_some() && req_id == self.pending_thread_req_id {
                // Answered, with a refusal: the next prompt asks for a thread
                // again instead of waiting for this one. The prompt that waited
                // failed with it.
                self.pending_thread_req_id = None;
                self.pending_prompt = None;
                self.pending_prompt_portfolio_manager = None;
            }
            if looks_like_auth_error(&msg) {
                out.events.push(StructuredEvent::AuthRequired {
                    provider: "codex".to_string(),
                    message: msg,
                    retry_attempts: 1,
                });
            } else {
                out.events.push(StructuredEvent::TurnFailed {
                    turn_id: self.active_turn_id.clone(),
                    message: msg,
                    recoverable: true,
                });
            }
            return out;
        }

        // 2. Handle JSON-RPC responses (initialize / thread/start / thread/resume / turn/start).
        if let Some(id) = v["id"].as_u64() {
            if v.get("result").is_some() && v.get("method").is_none() {
                if !self.initialized && id == 1 {
                    self.initialized = true;
                    out.outbound_frames.push(json!({ "method": "initialized" }));
                    out.outbound_frames.push(self.build_open_thread(None));
                    return out;
                }
                if Some(id) == self.pending_thread_req_id {
                    self.pending_thread_req_id = None;
                    if let Some(tid) = v["result"]["thread"]["id"].as_str() {
                        self.set_thread_id(Some(tid.to_string()));
                        let model = v["result"]["model"].as_str().map(str::to_owned);
                        out.events.push(StructuredEvent::TurnStarted {
                            turn_id: None,
                            provider_session_id: Some(tid.to_string()),
                            model,
                        });
                        if let Some((prompt, images)) = self.pending_prompt.take() {
                            let guard_target = self.pending_prompt_portfolio_manager.take();
                            if let Some(frame) = self.build_turn_start_with_images(&prompt, &images) {
                                out.portfolio_guard_target = guard_target;
                                out.outbound_frames.push(frame);
                            }
                        }
                    }
                    return out;
                }
                if self.pending_turn_req_ids.remove(&id) || self.shared_rpc_ids.is_none() {
                    if let Some(turn_id) = v["result"]["turn"]["id"]
                        .as_str()
                        .or_else(|| v["result"]["turnId"].as_str())
                    {
                        self.active_turn_id = Some(turn_id.to_string());
                    }
                }
                return out;
            }
        }

        // 3. Handle notifications & server requests.
        let method = v["method"].as_str().unwrap_or("");
        let p = &v["params"];

        // On a shared pooled server, drop thread-scoped notifications/requests
        // that belong to a different tab's thread.
        if let Some(frame_tid) = p["threadId"]
            .as_str()
            .or_else(|| p["turn"]["threadId"].as_str())
        {
            if self.thread_id.as_deref() != Some(frame_tid) {
                return out;
            }
        }

        match method {
            "currentTime/read" if v.get("id").is_some() => {
                out.outbound_frames.push(json!({
                    "id": v["id"],
                    "result": { "currentTimeAt": now_ms / 1000 },
                }));
            }
            "turn/started" => {
                self.messages.clear();
                let turn_id = p["turn"]["id"].as_str().map(str::to_owned);
                self.active_turn_id = turn_id.clone();
                out.events.push(StructuredEvent::TurnStarted {
                    turn_id,
                    provider_session_id: self.thread_id.clone(),
                    model: self.model.clone(),
                });
            }
            "turn/plan/updated" => {
                if let Some(events) = crate::harness::codex::plan::notification(p, self.active_turn_id.as_deref()) {
                    out.events.extend(events);
                }
            }
            "item/agentMessage/delta" => {
                let item_id = p["itemId"].as_str().unwrap_or("assistant").to_string();
                let delta = p["delta"].as_str().unwrap_or("");
                if !delta.is_empty() {
                    let message = self.messages.entry(item_id.clone()).or_default();
                    if message.committed {
                        return out;
                    }
                    message.text.push_str(delta);
                    out.events.push(StructuredEvent::TokenDelta {
                        text: delta.to_string(),
                        block_id: Some(item_id),
                    });
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                let delta = p["delta"].as_str().unwrap_or("");
                if !delta.is_empty() {
                    out.events.push(StructuredEvent::ThinkingDelta {
                        text: delta.to_string(),
                        block_id: p["itemId"].as_str().map(str::to_owned),
                    });
                }
            }
            "item/commandExecution/outputDelta" => {
                let call_id = p["itemId"].as_str().unwrap_or("").to_string();
                let chunk = p["delta"].as_str().unwrap_or("");
                if !call_id.is_empty() && !chunk.is_empty() {
                    out.events.push(StructuredEvent::CommandOutputDelta {
                        call_id,
                        chunk: chunk.to_string(),
                    });
                }
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let item_type = item["type"].as_str().unwrap_or("");
                let completed = method == "item/completed";
                if item_type == "agentMessage" && completed {
                    let item_id = item["id"].as_str().unwrap_or("assistant").to_string();
                    let full = item["text"].as_str().unwrap_or("");
                    let message = self.messages.entry(item_id.clone()).or_default();
                    if message.committed {
                        return out;
                    }
                    let rem = snapshot_remainder(&message.text, full);
                    if !rem.is_empty() {
                        out.events.push(StructuredEvent::TokenDelta {
                            text: rem.to_owned(),
                            block_id: Some(item_id.clone()),
                        });
                    }
                    if !full.is_empty() {
                        full.clone_into(&mut message.text);
                    }
                    message.commit(&item_id, &mut out);
                } else if matches!(
                    item_type,
                    "commandExecution"
                        | "fileChange"
                        | "mcpToolCall"
                        | "webSearch"
                        | "dynamicToolCall"
                ) {
                    let call_id = item["id"].as_str().unwrap_or("").to_string();
                    let name = item["tool"].as_str().unwrap_or(item_type).to_string();
                    let input = item
                        .get("command")
                        .or_else(|| item.get("arguments"))
                        .or_else(|| item.get("changes"))
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    if !completed {
                        out.events.push(StructuredEvent::ToolUse {
                            call_id,
                            name,
                            input,
                            status: ToolCallStatus::Running,
                        });
                    } else {
                        let output = item["aggregatedOutput"]
                            .as_str()
                            .or_else(|| item["output"].as_str())
                            .map(str::to_owned)
                            .unwrap_or_default();
                        let exit_code = item["exitCode"].as_i64().map(|c| c as i32);
                        let is_error = matches!(
                            item["status"].as_str(),
                            Some("failed" | "declined")
                        ) || exit_code.is_some_and(|c| c != 0);
                        out.events.push(StructuredEvent::ToolResult {
                            call_id,
                            output,
                            is_error,
                            exit_code,
                        });
                    }
                }
            }
            "thread/tokenUsage/updated" => {
                // Tracked on completion or status; no-op if zero.
            }
            "turn/completed" | "turn/aborted" => {
                // A queued follow-up may already be streaming on this thread
                // when a previous completion is replayed.
                if let Some(id) = p["turn"]["id"].as_str().or_else(|| p["turnId"].as_str()) {
                    if self.active_turn_id.as_deref() != Some(id) {
                        return out;
                    }
                }
                for (id, message) in &mut self.messages {
                    message.commit(id, &mut out);
                }
                let status_str = p["turn"]["status"].as_str().unwrap_or("completed");
                if status_str == "failed" {
                    let err_msg = p["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex turn failed")
                        .to_string();
                    if looks_like_auth_error(&err_msg) {
                        out.events.push(StructuredEvent::AuthRequired {
                            provider: "codex".to_string(),
                            message: err_msg,
                            retry_attempts: 1,
                        });
                    } else {
                        out.events.push(StructuredEvent::TurnFailed {
                            turn_id: self.active_turn_id.clone(),
                            message: err_msg,
                            recoverable: true,
                        });
                    }
                } else {
                    let status = if method == "turn/aborted"
                        || matches!(status_str, "interrupted" | "cancelled" | "canceled")
                    {
                        StructuredTurnStatus::Interrupted
                    } else {
                        StructuredTurnStatus::Completed
                    };
                    let usage = parse_codex_usage(&p["turn"]["usage"]);
                    out.events.push(StructuredEvent::TurnCompleted {
                        turn_id: self.active_turn_id.clone(),
                        status,
                        // Automation consumes the final answer, not the progress updates.
                        final_text: self.messages.values().rev()
                            .find(|message| message.committed)
                            .map(|message| message.text.clone()),
                        usage,
                    });
                }
                self.active_turn_id = None;
            }
            "error" => {
                let err_msg = p["error"]["message"]
                    .as_str()
                    .unwrap_or("Codex stream error")
                    .to_string();
                if p["willRetry"] == true {
                    out.events.push(StructuredEvent::Status { text: err_msg });
                } else if looks_like_auth_error(&err_msg) {
                    out.events.push(StructuredEvent::AuthRequired {
                        provider: "codex".to_string(),
                        message: err_msg,
                        retry_attempts: 1,
                    });
                } else {
                    out.events.push(StructuredEvent::TurnFailed {
                        turn_id: self.active_turn_id.clone(),
                        message: err_msg,
                        recoverable: true,
                    });
                }
            }
            "item/tool/requestUserInput" if v.get("id").is_some() => {
                let wire_id = v["id"].clone();
                let req_id = self.ask_ids.of(&wire_id);
                self.pending_requests
                    .insert(req_id.clone(), (wire_id, method.to_string(), p.clone()));
                let questions = parse_codex_questions(p);
                out.events.push(StructuredEvent::RuntimeRequest {
                    request: RuntimeRequest {
                        request_id: req_id,
                        session_key: self.session_key.clone(),
                        kind: RuntimeRequestKind::Question,
                        status: RuntimeRequestStatus::Pending,
                        capability: ResponseCapability::Live {
                            provider_session_id: self
                                .thread_id
                                .clone()
                                .unwrap_or_else(|| self.session_key.clone()),
                        },
                        title: "Codex needs your input".to_string(),
                        tool_name: Some("requestUserInput".to_string()),
                        tool_use_id: p["itemId"].as_str().map(str::to_owned),
                        input: p.clone(),
                        questions,
                        can_allow_session: false,
                        created_at_ms: now_ms,
                        resolved_at_ms: None,
                        cancel_reason: None,
                    },
                });
            }
            m if v.get("id").is_some()
                && (m.ends_with("/requestApproval")
                    || matches!(m, "execCommandApproval" | "applyPatchApproval")) =>
            {
                let wire_id = v["id"].clone();
                if self
                    .permission_mode
                    .as_deref()
                    .is_some_and(is_bypass_permission_mode)
                {
                    out.outbound_frames.push(encode_codex_request_response(
                        wire_id,
                        m,
                        p,
                        &RuntimeRequestResolution::AllowOnce,
                    ));
                    return out;
                }
                let req_id = self.ask_ids.of(&wire_id);
                self.pending_requests
                    .insert(req_id.clone(), (wire_id, m.to_string(), p.clone()));
                let title = if m.contains("fileChange") || m == "applyPatchApproval" {
                    "Allow file changes?"
                } else if m.contains("permissions") {
                    "Allow additional permissions?"
                } else {
                    "Allow this command?"
                };
                out.events.push(StructuredEvent::RuntimeRequest {
                    request: RuntimeRequest {
                        request_id: req_id,
                        session_key: self.session_key.clone(),
                        kind: RuntimeRequestKind::Approval,
                        status: RuntimeRequestStatus::Pending,
                        capability: ResponseCapability::Live {
                            provider_session_id: self
                                .thread_id
                                .clone()
                                .unwrap_or_else(|| self.session_key.clone()),
                        },
                        title: title.to_string(),
                        tool_name: Some(m.to_string()),
                        tool_use_id: p["itemId"].as_str().map(str::to_owned),
                        input: p.clone(),
                        questions: Vec::new(),
                        can_allow_session: m == "execCommandApproval" || m == "applyPatchApproval",
                        created_at_ms: now_ms,
                        resolved_at_ms: None,
                        cancel_reason: None,
                    },
                });
            }
            m if v.get("id").is_some() && !m.is_empty() => {
                // Never hang on an unrecognized server request.
                out.outbound_frames.push(json!({
                    "id": v["id"],
                    "error": {
                        "code": -32601,
                        "message": format!("Unsupported method: {m}"),
                    }
                }));
            }
            _ => {}
        }

        out
    }
}

fn encode_codex_request_response(
    wire_id: Value,
    method: &str,
    request: &Value,
    resolution: &RuntimeRequestResolution,
) -> Value {
    if method == "item/tool/requestUserInput" {
        let answers = match resolution {
            RuntimeRequestResolution::Answers { answers } => answers.clone(),
            _ => HashMap::new(),
        };
        let formatted: serde_json::Map<String, Value> = answers
            .into_iter()
            .map(|(k, v)| (k, json!({ "answers": [v] })))
            .collect();
        return json!({
            "id": wire_id,
            "result": { "answers": Value::Object(formatted) },
        });
    }

    let allow = matches!(
        resolution,
        RuntimeRequestResolution::AllowOnce | RuntimeRequestResolution::AllowSession
    );
    let session = matches!(resolution, RuntimeRequestResolution::AllowSession);
    let result = if method.contains("permissions") {
        json!({
            "permissions": if allow { request["permissions"].clone() } else { json!({}) },
            "scope": if session { "session" } else { "turn" },
        })
    } else if method == "execCommandApproval" || method == "applyPatchApproval" {
        json!({
            "decision": if !allow {
                "denied"
            } else if session {
                "approved_for_session"
            } else {
                "approved"
            }
        })
    } else {
        json!({
            "decision": if allow { "accept" } else { "decline" }
        })
    };
    json!({
        "id": wire_id,
        "result": result,
    })
}

fn parse_codex_questions(p: &Value) -> Vec<RuntimeQuestionItem> {
    p["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(idx, q)| {
            let options = q["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|o| {
                    o["label"].as_str().map(|label| RuntimeQuestionOption {
                        label: label.to_string(),
                        description: o["description"].as_str().map(str::to_owned),
                    })
                })
                .collect::<Vec<_>>();
            RuntimeQuestionItem {
                id: q["id"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("q{}", idx + 1)),
                prompt: q["question"]
                    .as_str()
                    .or_else(|| q["prompt"].as_str())
                    .unwrap_or("Question")
                    .to_string(),
                header: q["header"].as_str().map(str::to_owned),
                multi_select: q["multiSelect"].as_bool().unwrap_or(false),
                free_text: options.is_empty() || q["isOther"].as_bool().unwrap_or(false),
                options,
                secret: q["isSecret"].as_bool().unwrap_or(false),
            }
        })
        .collect()
}

fn parse_codex_usage(usage: &Value) -> Option<StructuredUsage> {
    if !usage.is_object() {
        return None;
    }
    Some(StructuredUsage {
        input_tokens: usage["inputTokens"].as_u64(),
        output_tokens: usage["outputTokens"].as_u64(),
        cache_read_tokens: usage["cachedInputTokens"].as_u64(),
        cache_write_tokens: usage["cacheWriteInputTokens"].as_u64(),
        context_used: usage["totalTokens"].as_u64(),
        context_window: None,
        cost_usd: None,
    })
}

struct ServerInitState {
    initialized: bool,
    queued: Vec<(Value, Option<Arc<AtomicBool>>)>,
}

/// None signals unexpected EOF after the last stdout frame was dispatched.
type RpcListener = Arc<dyn Fn(Option<&Value>) + Send + Sync>;

/// Extract the thread identifier used to route a Codex stdout notification or
/// server request directly to its owning tab listener(s).
///
/// Matches the exact filtering paths in [`CodexProtocol::parse_frame`]
/// (`params.threadId`, then `params.turn.threadId`) while returning `None`
/// for top-level JSON-RPC error frames and responses (frames without a
/// `method`) so request-id matching always sees them.
fn frame_thread_id(v: &Value) -> Option<&str> {
    if v.get("error").is_some_and(|e| !e.is_null()) {
        return None;
    }
    v.get("method").and_then(Value::as_str)?;
    let p = v.get("params")?;
    p.get("threadId")
        .and_then(Value::as_str)
        .or_else(|| {
            p.get("turn")
                .and_then(|t| t.get("threadId"))
                .and_then(Value::as_str)
        })
        .filter(|tid| !tid.is_empty())
}

struct RpcListenerEntry {
    cb: RpcListener,
    thread_id: Option<String>,
}

#[derive(Default)]
struct RpcListenerTable {
    entries: HashMap<u64, RpcListenerEntry>,
    by_thread: HashMap<String, Vec<u64>>,
    unbound: Vec<u64>,
}

enum DispatchTargets {
    None,
    One(RpcListener),
    Many(Vec<RpcListener>),
}

impl RpcListenerTable {
    fn insert(&mut self, id: u64, thread_id: Option<String>, cb: RpcListener) {
        if self.entries.contains_key(&id) {
            self.remove(id);
        }
        let thread_id = thread_id.filter(|t| !t.is_empty());
        if let Some(ref tid) = thread_id {
            self.by_thread.entry(tid.clone()).or_default().push(id);
        } else {
            self.unbound.push(id);
        }
        self.entries.insert(id, RpcListenerEntry { cb, thread_id });
    }

    fn set_thread(&mut self, id: u64, new_thread_id: Option<String>) {
        let new_thread_id = new_thread_id.filter(|t| !t.is_empty());
        let Some(entry) = self.entries.get_mut(&id) else {
            return;
        };
        if entry.thread_id == new_thread_id {
            return;
        }
        if let Some(old_tid) = entry.thread_id.take() {
            if let Some(ids) = self.by_thread.get_mut(&old_tid) {
                ids.retain(|&existing| existing != id);
                if ids.is_empty() {
                    self.by_thread.remove(&old_tid);
                }
            }
        } else {
            self.unbound.retain(|&existing| existing != id);
        }
        if let Some(ref tid) = new_thread_id {
            self.by_thread.entry(tid.clone()).or_default().push(id);
        } else {
            self.unbound.push(id);
        }
        entry.thread_id = new_thread_id;
    }

    fn remove(&mut self, id: u64) {
        let Some(entry) = self.entries.remove(&id) else {
            return;
        };
        if let Some(old_tid) = entry.thread_id {
            if let Some(ids) = self.by_thread.get_mut(&old_tid) {
                ids.retain(|&existing| existing != id);
                if ids.is_empty() {
                    self.by_thread.remove(&old_tid);
                }
            }
        } else {
            self.unbound.retain(|&existing| existing != id);
        }
    }

    fn drain_all(&mut self) -> Vec<RpcListener> {
        self.by_thread.clear();
        self.unbound.clear();
        self.entries.drain().map(|(_, entry)| entry.cb).collect()
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.by_thread.clear();
        self.unbound.clear();
    }

    fn collect_ids(&self, ids: &[u64]) -> DispatchTargets {
        match ids {
            [] => DispatchTargets::None,
            [id] => match self.entries.get(id) {
                Some(entry) => DispatchTargets::One(Arc::clone(&entry.cb)),
                None => DispatchTargets::None,
            },
            many => {
                let mut cbs = Vec::with_capacity(many.len());
                for id in many {
                    if let Some(entry) = self.entries.get(id) {
                        cbs.push(Arc::clone(&entry.cb));
                    }
                }
                match cbs.len() {
                    0 => DispatchTargets::None,
                    1 => DispatchTargets::One(cbs.pop().unwrap()),
                    _ => DispatchTargets::Many(cbs),
                }
            }
        }
    }

    fn collect_all(&self) -> DispatchTargets {
        match self.entries.len() {
            0 => DispatchTargets::None,
            1 => match self.entries.values().next() {
                Some(entry) => DispatchTargets::One(Arc::clone(&entry.cb)),
                None => DispatchTargets::None,
            },
            n => {
                let mut cbs = Vec::with_capacity(n);
                for entry in self.entries.values() {
                    cbs.push(Arc::clone(&entry.cb));
                }
                DispatchTargets::Many(cbs)
            }
        }
    }

    fn targets_for_frame(&self, frame: &Value) -> DispatchTargets {
        if let Some(tid) = frame_thread_id(frame) {
            if let Some(ids) = self.by_thread.get(tid) {
                return self.collect_ids(ids);
            }
            // Thread ID is not yet registered in `by_thread`: deliver only to
            // unbound subscribers (tabs still completing handshake or awaiting
            // thread assignment). Tabs already bound to a different threadId
            // would unconditionally drop this frame in `CodexProtocol::parse_frame`.
            return self.collect_ids(&self.unbound);
        }
        self.collect_all()
    }
}

#[derive(Default)]
struct RpcListenerRegistry {
    table: Mutex<RpcListenerTable>,
}

impl RpcListenerRegistry {
    fn insert(&self, id: u64, thread_id: Option<String>, cb: RpcListener) {
        self.table
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, thread_id, cb);
    }

    fn set_thread(&self, id: u64, thread_id: Option<String>) {
        self.table
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_thread(id, thread_id);
    }

    fn remove(&self, id: u64) {
        self.table
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }

    fn clear(&self) {
        self.table
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    fn dispatch_frame(&self, frame: &Value) {
        let targets = {
            let table = self.table.lock().unwrap_or_else(|e| e.into_inner());
            table.targets_for_frame(frame)
        };
        match targets {
            DispatchTargets::None => {}
            DispatchTargets::One(cb) => cb(Some(frame)),
            DispatchTargets::Many(cbs) => {
                for cb in cbs {
                    cb(Some(frame));
                }
            }
        }
    }

    fn dispatch_eof(&self) {
        let cbs = {
            let mut table = self.table.lock().unwrap_or_else(|e| e.into_inner());
            table.drain_all()
        };
        for cb in cbs {
            cb(None);
        }
    }
}

fn handle_codex_stdout_line(
    line: &str,
    init_state: &Mutex<ServerInitState>,
    stdin_slot: &Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>,
    listeners: &RpcListenerRegistry,
) {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return;
    };
    // Complete the one-time server `initialize` handshake (id == 1) and flush
    // any frames queued by tabs opened while booting. Check stdin availability
    // BEFORE dequeuing queued frames so nothing is ever dropped if stdin has
    // not been installed yet.
    if value["id"].as_u64() == Some(1) && value.get("method").is_none() {
        if let Some(stdin) = stdin_slot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            let flushed = {
                let mut st = init_state.lock().unwrap_or_else(|e| e.into_inner());
                if !st.initialized {
                    st.initialized = true;
                    Some(std::mem::take(&mut st.queued))
                } else {
                    None
                }
            };
            if let Some(queued) = flushed {
                let _ = stdin.write_json(&json!({ "method": "initialized" }));
                for (frame, cancel_flag) in queued {
                    if cancel_flag
                        .as_deref()
                        .is_some_and(|flag| flag.load(Ordering::Acquire))
                    {
                        continue;
                    }
                    if cancel_flag.is_some() {
                        let _ = stdin.write_json_guarded_with_cancel(
                            &frame,
                            None,
                            cancel_flag,
                        );
                    } else {
                        let _ = stdin.write_json(&frame);
                    }
                }
            }
        }
        return;
    }
    listeners.dispatch_frame(&value);
}

/// Shared live `codex app-server` child managed inside a [`CodexServerPool`].
///
/// Performs the JSON-RPC `initialize -> initialized` handshake once per server
/// process and allocates unique JSON-RPC request IDs across all multiplexed
/// tabs sharing this process. Outbound frames sent before `initialize` settles
/// are queued and flushed automatically on completion so callers never block.
pub struct SharedCodexServer {
    child: StdioChild,
    alive: Arc<AtomicBool>,
    init_state: Arc<Mutex<ServerInitState>>,
    rpc_ids: Arc<AtomicU64>,
    listeners: Arc<RpcListenerRegistry>,
    next_listener_id: AtomicU64,
}

impl SharedCodexServer {
    pub fn spawn(config: &StructuredSessionConfig) -> anyhow::Result<Self> {
        let cmd = build_codex_app_server_command(config);
        Self::spawn_with_command_for_cwd(&config.cwd, cmd)
    }

    pub fn spawn_with_command(cmd: Command) -> anyhow::Result<Self> {
        let cwd = cmd
            .get_current_dir()
            .map(std::path::Path::to_path_buf)
            .unwrap_or_else(|| {
                std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."))
            });
        Self::spawn_with_command_for_cwd(&cwd, cmd)
    }

    pub fn spawn_with_command_for_cwd(
        cwd: &std::path::Path,
        cmd: Command,
    ) -> anyhow::Result<Self> {
        let (mut cmd, sandbox_guard) =
            crate::structured_chat::provider::wrap_command_with_os_sandbox(cwd, cmd, "Codex")?;
        let alive = Arc::new(AtomicBool::new(true));
        let init_state = Arc::new(Mutex::new(ServerInitState {
            initialized: false,
            queued: Vec::new(),
        }));
        let listeners = Arc::new(RpcListenerRegistry::default());
        let stdin_slot: Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
            Arc::new(Mutex::new(None));

        let listeners_for_reader = Arc::clone(&listeners);
        let listeners_for_exit = Arc::clone(&listeners);
        let alive_for_exit = Arc::clone(&alive);
        let init_for_reader = Arc::clone(&init_state);
        let stdin_for_reader = Arc::clone(&stdin_slot);

        let child = StdioChild::spawn_paused_with_guard(
            &mut cmd,
            sandbox_guard,
            move |line| {
                handle_codex_stdout_line(
                    &line,
                    &init_for_reader,
                    &stdin_for_reader,
                    &listeners_for_reader,
                );
            },
            move |_code, _stderr| {
                // Pool eviction may have observed process death and cleared
                // alive before stdout drained. Still notify outstanding turns.
                alive_for_exit.store(false, Ordering::SeqCst);
                listeners_for_exit.dispatch_eof();
            },
        )?;

        *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.stdin.clone());
        child.resume_io();

        // Kick off `initialize` immediately so pre-warmed servers finish
        // booting before any tab claims them.
        let init_frame = json!({
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": {
                    "name": "terminalx",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "capabilities": {
                    "experimentalApi": true,
                }
            }
        });
        child.stdin.write_json(&init_frame)?;

        Ok(Self {
            child,
            alive,
            init_state,
            // Reserve id 1 for the server's own `initialize` handshake.
            rpc_ids: Arc::new(AtomicU64::new(2)),
            listeners,
            next_listener_id: AtomicU64::new(1),
        })
    }

    /// Re-attach to a live `codex app-server` child whose pipe descriptors
    /// survived Unix `exec()` handover.
    #[cfg(unix)]
    pub fn adopt(
        pipes: crate::structured_chat::provider::AdoptedStdioPipes,
        snapshot: CodexServerSnapshot,
    ) -> anyhow::Result<Self> {
        let server = Self::adopt_paused(pipes, snapshot)?;
        server.resume_adopted();
        Ok(server)
    }

    /// Re-attach to a live `codex app-server` child behind a closed I/O gate so
    /// all multiplexed [`PooledCodexDriver`] listeners and pending request
    /// tables can be subscribed before buffered stdout frames are dispatched.
    #[cfg(unix)]
    pub fn adopt_paused(
        pipes: crate::structured_chat::provider::AdoptedStdioPipes,
        snapshot: CodexServerSnapshot,
    ) -> anyhow::Result<Self> {
        let alive = Arc::new(AtomicBool::new(true));
        let init_state = Arc::new(Mutex::new(ServerInitState {
            initialized: snapshot.initialized,
            queued: snapshot.queued.into_iter().map(|f| (f, None)).collect(),
        }));
        let listeners = Arc::new(RpcListenerRegistry::default());
        let stdin_slot: Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
            Arc::new(Mutex::new(None));

        let listeners_for_reader = Arc::clone(&listeners);
        let listeners_for_exit = Arc::clone(&listeners);
        let alive_for_exit = Arc::clone(&alive);
        let init_for_reader = Arc::clone(&init_state);
        let stdin_for_reader = Arc::clone(&stdin_slot);

        let child = StdioChild::adopt_paused(
            pipes,
            move |line| {
                handle_codex_stdout_line(
                    &line,
                    &init_for_reader,
                    &stdin_for_reader,
                    &listeners_for_reader,
                );
            },
            move |_code, _stderr| {
                alive_for_exit.store(false, Ordering::SeqCst);
                listeners_for_exit.dispatch_eof();
            },
        )?;

        *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.stdin.clone());

        Ok(Self {
            child,
            alive,
            init_state,
            rpc_ids: Arc::new(AtomicU64::new(snapshot.next_rpc_id.max(2))),
            listeners,
            next_listener_id: AtomicU64::new(1),
        })
    }

    /// Release the initial pause gate installed by [`Self::adopt_paused`].
    #[cfg(unix)]
    pub fn resume_adopted(&self) {
        self.child.resume_io();
    }

    /// Underlying OS process ID of the `codex app-server` child.
    pub fn pid(&self) -> u32 {
        self.child.pid
    }

    /// Freeze this shared Codex server for Unix `exec()` handover.
    #[cfg(unix)]
    pub fn freeze_for_handover(
        &self,
        pool_key: CodexPoolKey,
        within: Duration,
    ) -> anyhow::Result<(
        crate::structured_chat::provider::FrozenStdioPipes,
        CodexServerSnapshot,
    )> {
        let pipes = self.child.freeze_for_handover(within)?;
        let st = self.init_state.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = CodexServerSnapshot {
            pool_key,
            initialized: st.initialized,
            queued: st
                .queued
                .iter()
                .filter(|(_, flag)| {
                    !flag
                        .as_deref()
                        .is_some_and(|f| f.load(Ordering::Acquire))
                })
                .map(|(frame, _)| frame.clone())
                .collect(),
            next_rpc_id: self.rpc_ids.load(Ordering::Relaxed),
        };
        Ok((pipes, snapshot))
    }

    /// Resume pipe I/O after a handover is cancelled or `exec()` fails.
    #[cfg(unix)]
    pub fn thaw_after_handover(&self) {
        self.child.thaw_after_handover();
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst) && self.child.is_alive()
    }

    pub fn is_initialized(&self) -> bool {
        self.init_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .initialized
    }

    pub fn rpc_id_counter(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.rpc_ids)
    }

    pub fn send(&self, frame: &Value) -> anyhow::Result<()> {
        self.child.stdin.write_json(frame)?;
        Ok(())
    }

    pub fn set_lent_grant(&self, grant: Option<(String, String)>) {
        self.child.stdin.set_lent_grant(grant);
    }

    pub fn send_guarded(
        &self,
        frame: &Value,
        portfolio_manager_target: Option<(&str, &str)>,
        driver_cancelled: Option<Arc<AtomicBool>>,
    ) -> anyhow::Result<()> {
        self.child.stdin.write_json_guarded_with_cancel(
            frame,
            portfolio_manager_target,
            driver_cancelled,
        )?;
        Ok(())
    }

    /// Send `frame` immediately if the server has finished `initialize`, or
    /// enqueue it to be flushed as soon as `initialize` completes.
    pub fn send_after_init(&self, frame: Value) -> anyhow::Result<()> {
        self.send_after_init_cancellable(frame, None)
    }

    pub fn send_after_init_cancellable(
        &self,
        frame: Value,
        driver_cancelled: Option<Arc<AtomicBool>>,
    ) -> anyhow::Result<()> {
        {
            let mut st = self.init_state.lock().unwrap_or_else(|e| e.into_inner());
            if !st.initialized {
                st.queued.push((frame, driver_cancelled));
                return Ok(());
            }
        }
        if driver_cancelled.is_some() {
            self.send_guarded(&frame, None, driver_cancelled)
        } else {
            self.send(&frame)
        }
    }

    fn alloc_listener_id(&self) -> u64 {
        self.next_listener_id.fetch_add(1, Ordering::Relaxed)
    }

    fn subscribe_with_id(&self, id: u64, thread_id: Option<String>, cb: RpcListener) {
        self.listeners.insert(id, thread_id, cb);
    }

    fn set_listener_thread(&self, id: u64, thread_id: Option<String>) {
        self.listeners.set_thread(id, thread_id);
    }

    pub fn unsubscribe(&self, id: u64) {
        self.listeners.remove(id);
    }

    pub fn retire(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.child.retire();
    }

    pub fn retire_sync(&self, grace: Duration) {
        self.alive.store(false, Ordering::SeqCst);
        // Runtime shutdown is intentional, unlike eviction of a dead child.
        self.listeners.clear();
        self.child.retire_sync(grace);
    }
}

/// Live pooled Codex structured chat driver implementing [`StructuredProvider`].
pub struct PooledCodexDriver {
    pool: Arc<CodexServerPool<SharedCodexServer>>,
    lease: PoolLease<SharedCodexServer>,
    listener_id: u64,
    protocol: Arc<Mutex<CodexProtocol>>,
    closed: Arc<AtomicBool>,
    /// Set BEFORE acquiring `protocol` in `close_internal()` so any in-flight
    /// guarded `TimeoutStdin` write held under `protocol` cancels immediately.
    cancel_writes: Arc<AtomicBool>,
    /// Dedicated unpooled server (used when isolated secrets or lent grants are
    /// injected so credentials never leak across tabs sharing the warm pool).
    dedicated: bool,
}

impl PooledCodexDriver {
    pub fn open<F>(
        pool: Arc<CodexServerPool<SharedCodexServer>>,
        config: &StructuredSessionConfig,
        on_event: F,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
    {
        let key = CodexPoolKey::from_config(config);
        let (lease, evicted) = pool.acquire_at(
            key,
            Instant::now(),
            |srv| srv.is_alive(),
            || SharedCodexServer::spawn(config),
        )?;
        for old in evicted {
            old.retire();
        }
        Self::attach_lease(pool, lease, config, on_event, false)
    }

    /// Opens a dedicated unpooled Codex app-server spawned from `cmd` (e.g.,
    /// when approved 1Password secret handles were injected into `cmd`). The
    /// server is retired on close rather than returned to the shared pool.
    pub fn open_dedicated<F>(
        pool: Arc<CodexServerPool<SharedCodexServer>>,
        config: &StructuredSessionConfig,
        cmd: Command,
        on_event: F,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
    {
        let server = Arc::new(SharedCodexServer::spawn_with_command_for_cwd(&config.cwd, cmd)?);
        let lease = PoolLease {
            key: CodexPoolKey::from_config(config),
            server_id: 0,
            server,
            reused: false,
        };
        Self::attach_lease(pool, lease, config, on_event, true)
    }

    fn attach_lease<F>(
        pool: Arc<CodexServerPool<SharedCodexServer>>,
        lease: PoolLease<SharedCodexServer>,
        config: &StructuredSessionConfig,
        on_event: F,
        dedicated: bool,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
    {
        let mut proto = CodexProtocol::with_id_counter(config, Some(lease.server.rpc_id_counter()));
        // Server owns the one-time `initialize -> initialized` handshake.
        proto.initialized = true;
        // Opened only while the project is as the launch says.
        if !proto.may_begin_anew() {
            if dedicated {
                lease.server.retire();
            } else {
                pool.release_at(&lease.key, lease.server_id, Instant::now());
            }
            anyhow::bail!("This project's Codex settings changed while the chat was starting. Send the message again.");
        }
        let initial_thread_id = proto.thread_id().map(str::to_owned);
        let open_thread_frame = proto.build_open_thread(None);
        let protocol = Arc::new(Mutex::new(proto));
        let closed = Arc::new(AtomicBool::new(false));
        let cancel_writes = Arc::new(AtomicBool::new(false));
        let listener_id = Self::subscribe_protocol_listener(
            &lease.server,
            &protocol,
            &closed,
            &cancel_writes,
            initial_thread_id,
            on_event,
        );

        // Eagerly open/resume the tab's thread right away (queued behind
        // `initialize` if the server is still booting) so the thread is
        // already ready when the user sends their first prompt.
        lease.server.send_after_init(open_thread_frame)?;

        Ok(Self {
            pool,
            lease,
            listener_id,
            protocol,
            closed,
            cancel_writes,
            dedicated,
        })
    }

    /// Re-attach a tab's Codex driver onto an adopted pooled server without
    /// re-sending `thread/start` or `thread/resume`.
    #[cfg(unix)]
    pub fn adopt<F>(
        pool: Arc<CodexServerPool<SharedCodexServer>>,
        lease: PoolLease<SharedCodexServer>,
        snapshot: CodexProtocolSnapshot,
        on_event: F,
    ) -> Self
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
    {
        let proto = CodexProtocol::from_snapshot(snapshot, Some(lease.server.rpc_id_counter()));
        let initial_thread_id = proto.thread_id().map(str::to_owned);
        let protocol = Arc::new(Mutex::new(proto));
        let closed = Arc::new(AtomicBool::new(false));
        let cancel_writes = Arc::new(AtomicBool::new(false));
        let listener_id = Self::subscribe_protocol_listener(
            &lease.server,
            &protocol,
            &closed,
            &cancel_writes,
            initial_thread_id,
            on_event,
        );

        Self {
            pool,
            lease,
            listener_id,
            protocol,
            closed,
            cancel_writes,
            dedicated: false,
        }
    }

    fn subscribe_protocol_listener<F>(
        server: &Arc<SharedCodexServer>,
        protocol: &Arc<Mutex<CodexProtocol>>,
        closed: &Arc<AtomicBool>,
        cancel_writes: &Arc<AtomicBool>,
        initial_thread_id: Option<String>,
        on_event: F,
    ) -> u64
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
    {
        let listener_id = server.alloc_listener_id();
        let proto_for_cb = Arc::clone(protocol);
        let closed_for_cb = Arc::clone(closed);
        let cancel_for_cb = Arc::clone(cancel_writes);
        let server_for_cb = Arc::clone(server);
        let on_event = Arc::new(on_event);

        server.subscribe_with_id(
            listener_id,
            initial_thread_id,
            Arc::new(move |frame| {
                let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                let (events, rebound_thread) = {
                    let mut p = proto_for_cb.lock().unwrap_or_else(|e| e.into_inner());
                    // Synchronize outbound callback frames with `close()` under the
                    // protocol lock so a Stop racing with `thread/start` completion
                    // can never transmit a queued `turn/start` after close, while an
                    // already-submitted early `turn/start` is interrupted with zero gap.
                    if closed_for_cb.load(Ordering::SeqCst) {
                        if p.interrupt_on_turn_start {
                            let Some(val) = frame else {
                                p.interrupt_on_turn_start = false;
                                drop(p);
                                server_for_cb.unsubscribe(listener_id);
                                return;
                            };
                            if let Some((thread_id, turn_id)) = Self::extract_early_turn_id(&p, val)
                            {
                                p.interrupt_on_turn_start = false;
                                let req_id =
                                    server_for_cb.rpc_id_counter().fetch_add(1, Ordering::Relaxed);
                                let _ = server_for_cb.send(&json!({
                                    "id": req_id,
                                    "method": "turn/interrupt",
                                    "params": {
                                        "threadId": thread_id,
                                        "turnId": turn_id,
                                    }
                                }));
                                drop(p);
                                server_for_cb.unsubscribe(listener_id);
                            }
                        }
                        return;
                    }
                    let prev_tid_epoch = p.thread_id_epoch;
                    let mut parsed = p.receive(frame, now_ms);
                    let rebound_thread = if p.thread_id_epoch != prev_tid_epoch {
                        Some(p.thread_id.clone())
                    } else {
                        None
                    };
                    for out_frame in parsed.outbound_frames {
                        let is_prompt_frame = matches!(
                            out_frame.get("method").and_then(Value::as_str),
                            Some("turn/start" | "turn/steer")
                        );
                        if is_prompt_frame {
                            let pm_target = parsed
                                .portfolio_guard_target
                                .as_ref()
                                .map(|(s, t)| (s.as_str(), t.as_str()));
                            if let Err(err) = server_for_cb.send_guarded(
                                &out_frame,
                                pm_target,
                                Some(Arc::clone(&cancel_for_cb)),
                            ) {
                                if let Some(req_id) = out_frame.get("id").and_then(Value::as_u64) {
                                    p.pending_turn_req_ids.remove(&req_id);
                                }
                                p.awaiting_completion = false;
                                parsed.events.push(StructuredEvent::TurnCompleted {
                                    turn_id: None,
                                    status: StructuredTurnStatus::Interrupted,
                                    final_text: Some(err.to_string()),
                                    usage: None,
                                });
                            }
                            continue;
                        }
                        let _ = server_for_cb.send(&out_frame);
                    }
                    (parsed.events, rebound_thread)
                };
                if let Some(new_tid) = rebound_thread {
                    server_for_cb.set_listener_thread(listener_id, new_tid);
                }
                for ev in events {
                    on_event(ev);
                }
            }),
        );
        listener_id
    }

    pub fn capabilities_static() -> ProviderCapabilities {
        ProviderCapabilities {
            provider: "codex".to_string(),
            transport: "codex_app_server_pooled_stdio".to_string(),
            token_streaming: true,
            thinking_streaming: true,
            structured_approvals: true,
            structured_questions: true,
            structured_cancel: true,
            pooled_server: true,
            ollama_override: true,
            uses_pty: false,
            supports_steering: true,
            supports_thinking_levels: true,
            supports_elicitation_forms: false,
            supports_subagents: false,
            supports_reactive_wakeups: false,
            supports_dynamic_models: true,
            supports_openrouter: true,
        }
    }

    fn extract_early_turn_id(p: &CodexProtocol, val: &Value) -> Option<(String, String)> {
        let thread_id = p.thread_id.as_deref()?;
        let turn_id = if val
            .get("id")
            .and_then(Value::as_u64)
            .is_some_and(|rid| p.pending_turn_req_ids.contains(&rid))
        {
            val.get("result")
                .and_then(|r| {
                    r.pointer("/turn/id")
                        .or_else(|| r.get("turnId"))
                        .or_else(|| r.get("turn_id"))
                })
                .and_then(Value::as_str)
                .map(str::to_string)
        } else if val.get("method").and_then(Value::as_str) == Some("turn/started") {
            let params = val.get("params");
            let tid_matches = params
                .and_then(|pr| {
                    pr.get("threadId")
                        .or_else(|| pr.get("thread_id"))
                        .or_else(|| pr.pointer("/thread/id"))
                })
                .and_then(Value::as_str)
                .is_none_or(|t| t == thread_id);
            if tid_matches {
                params
                    .and_then(|pr| {
                        pr.pointer("/turn/id")
                            .or_else(|| pr.get("turnId"))
                            .or_else(|| pr.get("turn_id"))
                    })
                    .and_then(Value::as_str)
                    .map(str::to_string)
            } else {
                None
            }
        } else {
            None
        }?;
        Some((thread_id.to_string(), turn_id))
    }

    fn has_process(&self) -> bool {
        !self.closed.load(Ordering::SeqCst) && self.lease.server.is_alive()
    }

    fn close_internal(&self, sync_grace: Option<Duration>) -> anyhow::Result<()> {
        // Signal any in-flight guarded `TimeoutStdin` write BEFORE waiting on
        // `self.protocol`, so a stalled write cancels immediately while keeping
        // `self.closed` + `p.interrupt_on_turn_start` atomic under `protocol`.
        self.cancel_writes.store(true, Ordering::SeqCst);
        let (interrupt_frame, keep_listener_for_early_interrupt) = {
            let mut p = self.protocol.lock().unwrap_or_else(|e| e.into_inner());
            if self.closed.swap(true, Ordering::SeqCst) {
                return Ok(());
            }
            p.pending_prompt = None;
            p.pending_prompt_portfolio_manager = None;
            let interrupt = p.build_turn_interrupt();
            let keep_listener = interrupt.is_none()
                && !self.dedicated
                && (p.awaiting_completion || !p.pending_turn_req_ids.is_empty())
                && p.thread_id.is_some();
            if keep_listener {
                // Armed atomically under `self.protocol` lock with `self.closed = true`
                // on the ALREADY-SUBSCRIBED listener: zero gap for `turn/started` frames!
                p.interrupt_on_turn_start = true;
            }
            (interrupt, keep_listener)
        };
        if let Some(frame) = interrupt_frame {
            let _ = self.lease.server.send(&frame);
        }
        if !keep_listener_for_early_interrupt {
            self.lease.server.unsubscribe(self.listener_id);
        }
        if self.dedicated {
            match sync_grace {
                Some(grace) => self.lease.server.retire_sync(grace),
                None => self.lease.server.retire(),
            }
        } else {
            self.pool
                .release_at(&self.lease.key, self.lease.server_id, Instant::now());
        }
        Ok(())
    }

    fn send_prompt_inner(
        &self,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
        portfolio_manager_target: Option<(&str, &str)>,
    ) -> anyhow::Result<()> {
        if let Some((session_id, tab_id)) = portfolio_manager_target {
            crate::store::workstreams::verify_live_portfolio_manager_tab(session_id, tab_id)?;
        }
        let mut p = self.protocol.lock().unwrap_or_else(|e| e.into_inner());
        // Pair admission with close() and exit under the protocol lock so a
        // Stop racing with an automatic continuation can never transmit after close.
        anyhow::ensure!(
            !self.closed.load(Ordering::SeqCst),
            "Codex session was closed before receiving the prompt."
        );
        anyhow::ensure!(
            self.lease.server.alive.load(Ordering::SeqCst),
            "Codex exited before receiving the prompt."
        );
        anyhow::ensure!(
            p.pending_prompt.is_none(),
            "Codex thread is still initializing a previous prompt; retry once the turn starts."
        );
        let owned_target =
            portfolio_manager_target.map(|(sid, tid)| (sid.to_string(), tid.to_string()));
        let prev_awaiting = p.awaiting_completion;
        p.awaiting_completion = true;
        let (frame, is_direct_prompt) = if p.pending_thread_req_id.is_some() {
            p.pending_prompt = Some((prompt.to_string(), images.to_vec()));
            p.pending_prompt_portfolio_manager = owned_target;
            return Ok(());
        } else if p.thread_id.is_some() && p.initialized {
            let f = if p.active_turn_id.is_some() {
                p.build_turn_steer_with_images(prompt, images)
                    .ok_or_else(|| anyhow::anyhow!("Codex active turn id unavailable"))?
            } else {
                p.build_turn_start_with_images(prompt, images)
                    .ok_or_else(|| anyhow::anyhow!("Codex thread id unavailable"))?
            };
            (f, true)
        } else if p.initialized {
            let f = p.build_open_thread_with_images(Some((prompt.to_string(), images.to_vec())));
            p.pending_prompt_portfolio_manager = owned_target;
            (f, false)
        } else {
            p.pending_prompt = Some((prompt.to_string(), images.to_vec()));
            p.pending_prompt_portfolio_manager = owned_target;
            return Ok(());
        };
        if is_direct_prompt {
            if let Err(err) = self.lease.server.send_guarded(
                &frame,
                portfolio_manager_target,
                Some(Arc::clone(&self.cancel_writes)),
            ) {
                if let Some(req_id) = frame.get("id").and_then(Value::as_u64) {
                    p.pending_turn_req_ids.remove(&req_id);
                }
                p.awaiting_completion = prev_awaiting || p.active_turn_id.is_some();
                return Err(err);
            }
            return Ok(());
        }
        self.lease
            .server
            .send_after_init_cancellable(frame, Some(Arc::clone(&self.cancel_writes)))
    }
}

impl StructuredProvider for PooledCodexDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Codex
    }

    fn capabilities(&self) -> ProviderCapabilities {
        Self::capabilities_static()
    }

    fn send_prompt(&self, prompt: &str) -> anyhow::Result<()> {
        self.send_prompt_with_images(prompt, &[])
    }

    fn send_prompt_with_images(
        &self,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> anyhow::Result<()> {
        self.send_prompt_inner(prompt, images, None)
    }

    fn send_portfolio_manager_prompt_with_images(
        &self,
        session_id: &str,
        tab_id: &str,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> anyhow::Result<()> {
        self.send_prompt_inner(prompt, images, Some((session_id, tab_id)))
    }

    fn respond_request(
        &self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> anyhow::Result<()> {
        let mut p = self.protocol.lock().unwrap_or_else(|e| e.into_inner());
        anyhow::ensure!(
            !self.closed.load(Ordering::SeqCst),
            "Codex session was closed before responding to runtime request."
        );
        let frame = p
            .build_request_response(request_id, resolution)
            .ok_or_else(|| anyhow::anyhow!("Codex runtime request '{request_id}' not open"))?;
        self.lease.server.send(&frame)
    }

    fn cancel_turn(&self) -> anyhow::Result<bool> {
        let frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_turn_interrupt();
        if let Some(frame) = frame {
            self.lease.server.send(&frame)?;
            return Ok(true);
        }
        Ok(false)
    }

    fn cancel_pending_writes(&self) {
        self.cancel_writes.store(true, Ordering::SeqCst);
    }

    fn set_lent_grant(&self, grant: Option<(String, String)>) {
        self.lease.server.set_lent_grant(grant);
    }

    fn close(&self) -> anyhow::Result<()> {
        self.close_internal(None)
    }

    fn close_sync(&self, grace: Duration) -> anyhow::Result<()> {
        self.close_internal(Some(grace))
    }

    fn set_permission_mode(&self, mode: &str) -> anyhow::Result<()> {
        self.protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_permission_mode(mode);
        Ok(())
    }

    /// Codex is told the model and effort with every turn it starts.
    fn set_model(&self, model: &str) -> anyhow::Result<()> {
        self.protocol.lock().unwrap_or_else(|e| e.into_inner()).set_model(model);
        Ok(())
    }

    fn set_effort(&self, effort: Option<&str>) -> anyhow::Result<()> {
        self.protocol.lock().unwrap_or_else(|e| e.into_inner()).set_effort(effort);
        Ok(())
    }

    fn provider_session_id(&self) -> Option<String> {
        self.protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .thread_id()
            .map(str::to_owned)
    }

    fn is_alive(&self) -> bool {
        self.has_process() && !self.protocol.lock().unwrap_or_else(|e| e.into_inner()).needs_another_process()
    }

    fn child_pid(&self) -> Option<u32> {
        self.has_process().then_some(self.lease.server.pid())
    }

    #[cfg(unix)]
    fn freeze_for_handover(
        &self,
        _within: Duration,
    ) -> anyhow::Result<crate::structured_chat::handover::FrozenProviderDriver> {
        if self.dedicated {
            anyhow::bail!("dedicated credential-scoped Codex server cannot be handed over");
        }
        let protocol = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();
        Ok(
            crate::structured_chat::handover::FrozenProviderDriver::PooledCodex {
                server_id: self.lease.server_id,
                pool_key: self.lease.key.clone(),
                protocol: Box::new(protocol),
            },
        )
    }

    fn has_confirmed_turn(&self) -> bool {
        self.protocol.lock().unwrap_or_else(|e| e.into_inner()).has_confirmed_turn()
    }
}

impl Drop for PooledCodexDriver {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeServer {
        name: String,
        alive: AtomicBool,
    }

    fn pool_key(account: &str, env: &str, cfg: &str) -> CodexPoolKey {
        CodexPoolKey {
            account_key: account.into(),
            env_hash: env.into(),
            provider_config_hash: cfg.into(),
            sandbox_profile_id: crate::os_sandbox::PRESET_UNRESTRICTED.into(),
        }
    }

    #[test]
    fn codex_pool_shares_same_key_and_isolates_different_keys() {
        let pool: CodexServerPool<FakeServer> =
            CodexServerPool::new(3, Duration::from_secs(60));
        let t0 = Instant::now();
        let k1 = pool_key("acct-a", "env-1", "cfg-1");
        let k2 = pool_key("acct-b", "env-1", "cfg-1");

        let (lease1, evicted1) = pool
            .acquire_at(k1.clone(), t0, |s| s.alive.load(Ordering::Relaxed), || {
                Ok(FakeServer {
                    name: "srv-a".into(),
                    alive: AtomicBool::new(true),
                })
            })
            .unwrap();
        assert!(!lease1.reused);
        assert!(evicted1.is_empty());

        // Second checkout on same key shares the exact same warm server!
        let (lease2, _) = pool
            .acquire_at(
                k1.clone(),
                t0 + Duration::from_secs(5),
                |s| s.alive.load(Ordering::Relaxed),
                || panic!("must not spawn duplicate server for identical key"),
            )
            .unwrap();
        assert!(lease2.reused);
        assert_eq!(lease1.server_id, lease2.server_id);
        assert_eq!(lease2.server.name, "srv-a");

        // Different account key spawns a distinct isolated server.
        let (lease3, _) = pool
            .acquire_at(
                k2.clone(),
                t0 + Duration::from_secs(6),
                |s| s.alive.load(Ordering::Relaxed),
                || {
                    Ok(FakeServer {
                        name: "srv-b".into(),
                        alive: AtomicBool::new(true),
                    })
                },
            )
            .unwrap();
        assert!(!lease3.reused);
        assert_ne!(lease1.server_id, lease3.server_id);

        let stats = pool.stats();
        assert_eq!(stats.total_servers, 2);
        assert_eq!(stats.active_servers, 2);
        assert_eq!(stats.total_leases, 3);
    }

    #[test]
    fn codex_pool_evicts_lru_idle_and_expired_servers_without_evicting_active() {
        let pool: CodexServerPool<FakeServer> =
            CodexServerPool::new(2, Duration::from_secs(30));
        let t0 = Instant::now();
        let k1 = pool_key("a1", "e1", "c1");
        let k2 = pool_key("a2", "e1", "c1");
        let k3 = pool_key("a3", "e1", "c1");

        let (l1, _) = pool
            .acquire_at(k1.clone(), t0, |s| s.alive.load(Ordering::Relaxed), || {
                Ok(FakeServer {
                    name: "srv-1".into(),
                    alive: AtomicBool::new(true),
                })
            })
            .unwrap();
        let (l2, _) = pool
            .acquire_at(
                k2.clone(),
                t0 + Duration::from_secs(2),
                |s| s.alive.load(Ordering::Relaxed),
                || {
                    Ok(FakeServer {
                        name: "srv-2".into(),
                        alive: AtomicBool::new(true),
                    })
                },
            )
            .unwrap();

        // Release l1 so k1 becomes idle; keep l2 active.
        pool.release_at(&k1, l1.server_id, t0 + Duration::from_secs(3));

        // Acquiring k3 at capacity evicts idle k1, never active k2.
        let (l3, evicted) = pool
            .acquire_at(
                k3.clone(),
                t0 + Duration::from_secs(5),
                |s| s.alive.load(Ordering::Relaxed),
                || {
                    Ok(FakeServer {
                        name: "srv-3".into(),
                        alive: AtomicBool::new(true),
                    })
                },
            )
            .unwrap();
        assert_eq!(evicted.len(), 1);
        assert_eq!(evicted[0].name, "srv-1");
        assert_eq!(pool.stats().total_servers, 2);

        // Release l3 and advance past TTL -> evict_idle_at evicts srv-3 while keeping active srv-2.
        pool.release_at(&k3, l3.server_id, t0 + Duration::from_secs(6));
        let ttl_evicted = pool.evict_idle_at(t0 + Duration::from_secs(40), |s| {
            s.alive.load(Ordering::Relaxed)
        });
        assert_eq!(ttl_evicted.len(), 1);
        assert_eq!(ttl_evicted[0].name, "srv-3");
        assert_eq!(pool.stats().total_servers, 1);
        assert_eq!(pool.stats().active_servers, 1);

        // Keep l2 alive through the test.
        pool.release_at(&k2, l2.server_id, t0 + Duration::from_secs(41));
    }

    #[test]
    fn a_codex_chat_starts_its_next_turn_on_the_model_and_effort_it_was_changed_to() {
        let mut cfg = crate::structured_chat::tests::stand_in_agent("s1", None);
        cfg.provider = ProviderKind::Codex;
        cfg.model = Some("gpt-5.4".into());
        cfg.effort = Some("high".into());
        // The driver a chat is given, over a process that answers nothing.
        let mut command = Command::new(cfg.binary.as_ref().unwrap());
        command.args(&cfg.extra_args);
        let pool = Arc::new(CodexServerPool::new(1, Duration::from_secs(60)));
        let driver = PooledCodexDriver::open_dedicated(pool, &cfg, command, |_| {}).unwrap();
        driver.protocol.lock().unwrap().thread_id = Some("th-1".into());
        let turn = || driver.protocol.lock().unwrap().build_turn_start("go").expect("a turn on an open thread")["params"].clone();
        let before = turn();
        assert_eq!((&before["model"], &before["effort"]), (&json!("gpt-5.4"), &json!("high")));
        driver.set_model("gpt-5.4-mini").unwrap();
        driver.set_effort(Some("low")).unwrap();
        let after = turn();
        assert_eq!((&after["model"], &after["effort"]), (&json!("gpt-5.4-mini"), &json!("low")));
        // None in particular: the provider's own default is not named.
        driver.set_model("").unwrap();
        driver.set_effort(None).unwrap();
        let default = turn();
        assert!(default.get("model").is_none() && default.get("effort").is_none(), "{default}");
        driver.close_sync(Duration::from_secs(2)).unwrap();
    }

    /// Two chats on one server: a refusal ends the wait of the chat that asked,
    /// and of no other.
    #[test]
    fn a_refused_thread_is_only_the_chats_that_asked_for_it() {
        let ids = Arc::new(AtomicU64::new(2));
        let chat = |tab: &str| {
            let mut cfg = crate::structured_chat::tests::stand_in_agent(tab, None);
            cfg.provider = ProviderKind::Codex;
            let mut chat = CodexProtocol::with_id_counter(&cfg, Some(Arc::clone(&ids)));
            chat.initialized = true;
            let asked = chat.build_open_thread(Some(format!("for {tab}")));
            (chat, asked["id"].clone())
        };
        let ((mut refused, id), (mut other, other_id)) = (chat("s1"), chat("s2"));
        let refusal = json!({ "id": id, "error": { "code": -32600, "message": "This model is not available" } });
        assert!(other.parse_frame(&refusal, 100).events.is_empty());
        let events = refused.parse_frame(&refusal, 100).events;
        assert!(matches!(&events[..], [StructuredEvent::TurnFailed { message, .. }] if message == "This model is not available"), "{events:?}");
        assert!(refused.pending_thread_req_id.is_none() && refused.pending_prompt.is_none(), "its next prompt asks again");
        assert!(other.pending_thread_req_id.is_some(), "the other still waits for its own answer");
        let opened = other.parse_frame(&json!({ "id": other_id, "result": { "thread": { "id": "th-2" } } }), 100);
        assert_eq!(opened.outbound_frames[0]["method"], "turn/start");
        assert!(opened.outbound_frames[0].to_string().contains("for s2"));
    }

    #[test]
    fn codex_protocol_handles_resume_fallback_streaming_and_interrupt() {
        let cfg = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Codex,
            cwd: "/tmp".into(),
            binary: None,
            model: Some("gpt-5.4".into()),
            effort: Some("high".into()),
            permission_mode: Some("acceptEdits".into()),
            provider_session_id: Some("corrupt-thread".into()),
            fork_from: None,
            account_key: "local".into(),
            env: Default::default(),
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
        let mut proto = CodexProtocol::new(&cfg);
        let init = proto.build_initialize();
        assert_eq!(init["method"], "initialize");

        // Initialize response opens thread/resume with excludeTurns=true.
        let r1 = proto.parse_frame(&json!({"id": 1, "result": {}}), 100);
        assert_eq!(r1.outbound_frames.len(), 2);
        assert_eq!(r1.outbound_frames[0]["method"], "initialized");
        assert_eq!(r1.outbound_frames[1]["method"], "thread/resume");
        assert_eq!(r1.outbound_frames[1]["params"]["excludeTurns"], true);

        // Corrupted thread resume error falls back automatically to thread/start!
        let r2 = proto.parse_frame(
            &json!({"id": 2, "error": {"message": "Thread not found: corrupt-thread"}}),
            110,
        );
        assert_eq!(r2.outbound_frames.len(), 1);
        assert_eq!(r2.outbound_frames[0]["method"], "thread/start");

        // Fresh thread opened.
        let r3 = proto.parse_frame(
            &json!({"id": 3, "result": {"thread": {"id": "th-fresh"}, "model": "gpt-5.4"}}),
            120,
        );
        assert_eq!(proto.thread_id(), Some("th-fresh"));
        assert!(matches!(
            r3.events.first(),
            Some(StructuredEvent::TurnStarted {
                provider_session_id: Some(ref tid),
                ..
            }) if tid == "th-fresh"
        ));

        // Token & command output streaming + turn interrupt.
        let _ = proto.parse_frame(
            &json!({"method": "turn/started", "params": {"turn": {"id": "turn-7"}}}),
            130,
        );
        let delta = proto.parse_frame(
            &json!({"method": "item/agentMessage/delta", "params": {"itemId": "m1", "delta": "Fixed it."}}),
            140,
        );
        assert_eq!(
            delta.events,
            vec![StructuredEvent::TokenDelta {
                text: "Fixed it.".into(),
                block_id: Some("m1".into()),
            }]
        );
        let cmd_out = proto.parse_frame(
            &json!({"method": "item/commandExecution/outputDelta", "params": {"itemId": "c1", "delta": "ok\n"}}),
            145,
        );
        assert_eq!(
            cmd_out.events,
            vec![StructuredEvent::CommandOutputDelta {
                call_id: "c1".into(),
                chunk: "ok\n".into(),
            }]
        );
        let interrupt = proto.build_turn_interrupt().expect("turn/interrupt frame");
        assert_eq!(interrupt["method"], "turn/interrupt");
        assert_eq!(interrupt["params"]["threadId"], "th-fresh");
        assert_eq!(interrupt["params"]["turnId"], "turn-7");
    }

    /// Codex numbers its requests from 0 in each process, and the chat remembers every one that was answered.
    #[test]
    fn a_request_of_a_new_codex_is_not_the_answered_one_with_its_number() {
        let asked = |proto: &mut CodexProtocol, frame: &Value| {
            let out = proto.parse_frame(frame, 0);
            let [StructuredEvent::RuntimeRequest { request }] = &out.events[..] else { panic!("{:?}", out.events) };
            request.request_id.clone()
        };
        for (method, params) in [
            ("item/commandExecution/requestApproval", json!({ "itemId": "c", "command": "make" })),
            ("item/tool/requestUserInput", json!({ "itemId": "q", "questions": [{ "id": "q1", "question": "Which?" }] })),
        ] {
            let frame = json!({ "id": 0, "method": method, "params": params });
            let ids = [(); 2].map(|()| {
                let mut proto = CodexProtocol::new(&identity_cfg("s", "t", "token", "1", "/tmp"));
                let id = asked(&mut proto, &frame);
                // Handed over to the next runtime, it is still answered by its id, under Codex's number.
                let mut proto = CodexProtocol::from_snapshot(proto.snapshot(), None);
                assert_eq!(proto.build_request_response(&id, &RuntimeRequestResolution::AllowOnce).unwrap()["id"], 0);
                id
            });
            assert_ne!(ids[0], ids[1], "{method}");
        }
    }

    #[test]
    fn codex_commits_each_message_once_and_reports_only_the_final_answer() {
        let mut proto = CodexProtocol::new(&identity_cfg("s", "t", "token", "1", "/tmp"));
        let mut events = Vec::new();
        for frame in [
            json!({"method":"turn/started","params":{"turn":{"id":"t1"}}}),
            json!({"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"Check"}}),
            json!({"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"ing."}}),
            json!({"method":"item/completed","params":{"item":{"type":"agentMessage","id":"a","text":"Checking."}}}),
            json!({"method":"item/completed","params":{"item":{"type":"agentMessage","id":"a","text":"Checking."}}}),
            json!({"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"late"}}),
            json!({"method":"item/completed","params":{"item":{"type":"agentMessage","id":"b","text":"Verified."}}}),
            json!({"method":"item/agentMessage/delta","params":{"itemId":"c","delta":"All"}}),
            json!({"method":"item/completed","params":{"item":{"type":"agentMessage","id":"c","text":"All done."}}}),
            json!({"method":"turn/completed","params":{"turn":{"id":"t1","status":"completed"}}}),
        ] {
            events.extend(proto.parse_frame(&frame, 0).events);
        }
        let messages: Vec<_> = events.iter().filter_map(|event| match event {
            StructuredEvent::AssistantMessage { block_id: Some(id), text } => Some((id.as_str(), text.as_str())),
            _ => None,
        }).collect();
        assert_eq!(messages, [("a", "Checking."), ("b", "Verified."), ("c", "All done.")]);
        assert!(matches!(events.last(), Some(StructuredEvent::TurnCompleted {
            final_text: Some(text), ..
        }) if text == "All done."));
    }

    #[test]
    fn codex_replayed_completion_does_not_finish_the_next_queued_turn() {
        let mut proto = CodexProtocol::new(&identity_cfg("s", "t", "token", "1", "/tmp"));
        let start = |id| json!({"method":"turn/started","params":{"turn":{"id":id}}});
        let finish = |id| json!({"method":"turn/completed","params":{"turn":{"id":id}}});
        let delta = |text| json!({"method":"item/agentMessage/delta","params":{"itemId":"m","delta":text}});
        proto.parse_frame(&start("a"), 0);
        proto.parse_frame(&finish("a"), 1);
        proto.parse_frame(&start("b"), 2);
        proto.parse_frame(&delta("Still "), 3);
        assert!(proto.parse_frame(&finish("a"), 4).events.is_empty());
        assert_eq!(proto.active_turn_id(), Some("b"));
        proto.parse_frame(&delta("here"), 5);
        let done = proto.parse_frame(&finish("b"), 6);
        assert!(matches!(done.events.as_slice(), [
            StructuredEvent::AssistantMessage { text, .. },
            StructuredEvent::TurnCompleted { turn_id: Some(id), .. }
        ] if text == "Still here" && id == "b"));
        assert!(proto.parse_frame(&finish("b"), 7).events.is_empty());
    }

    #[test]
    fn codex_interruption_commits_unfinished_output_before_the_next_turn() {
        let mut proto = CodexProtocol::new(&identity_cfg("s", "t", "token", "1", "/tmp"));
        proto.parse_frame(&json!({"method":"turn/started","params":{"turn":{"id":"old"}}}), 0);
        proto.parse_frame(&json!({"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"So far"}}), 1);
        let aborted = proto.parse_frame(&json!({"method":"turn/aborted","params":{}}), 2);
        assert!(matches!(aborted.events.as_slice(), [
            StructuredEvent::AssistantMessage { text, .. },
            StructuredEvent::TurnCompleted { status: StructuredTurnStatus::Interrupted, .. }
        ] if text == "So far"));
        proto.parse_frame(&json!({"method":"turn/started","params":{"turn":{"id":"new"}}}), 3);
        let next = proto.parse_frame(&json!({"method":"turn/completed","params":{}}), 4);
        assert!(matches!(next.events.as_slice(), [
            StructuredEvent::TurnCompleted { final_text: None, .. }
        ]));
    }

    #[test]
    fn codex_plan_snapshots_follow_only_the_active_turn() {
        let mut cfg = identity_cfg("s", "t", "token", "1", "/tmp");
        cfg.provider_session_id = Some("thread".into());
        let mut proto = CodexProtocol::new(&cfg);
        proto.parse_frame(&json!({"method":"turn/started","params":{"threadId":"thread","turn":{"id":"current"}}}), 1);
        let plan = |thread: &str, turn: &str| json!({"method":"turn/plan/updated","params":{
            "threadId":thread,"turnId":turn,"plan":[{"step":"Write tests","status":"inProgress"}]
        }});
        assert!(proto.parse_frame(&plan("other", "current"), 2).events.is_empty());
        assert!(proto.parse_frame(&plan("thread", "stale"), 3).events.is_empty());
        let snapshot = plan("thread", "current");
        let first = proto.parse_frame(&snapshot, 4);
        let second = proto.parse_frame(&snapshot, 5);
        assert!(matches!(first.events.as_slice(), [
            StructuredEvent::ToolUse { name, input, call_id, .. },
            StructuredEvent::ToolResult { call_id: finished, is_error: false, .. }
        ] if name == "update_plan" && input["plan"][0]["step"] == "Write tests" && call_id == finished));
        assert_ne!(first.events, second.events);
    }

    fn identity_cfg(
        session: &str,
        tab: &str,
        control_token: &str,
        port: &str,
        codex_home: &str,
    ) -> StructuredSessionConfig {
        let mut env = BTreeMap::new();
        env.insert("RACCOON_SESSION_ID".into(), session.into());
        env.insert("RACCOON_TAB_ID".into(), tab.into());
        env.insert(crate::hooks::SOCKET_ENV.into(), "/tmp/tx.sock".into());
        env.insert(crate::hooks::TOKEN_ENV.into(), format!("launch-{tab}"));
        env.insert(crate::hooks::CONTROL_SOCKET_ENV.into(), "/tmp/tx.sock".into());
        env.insert(crate::hooks::CONTROL_TOKEN_ENV.into(), control_token.into());
        env.insert("TERMINALX_PORT".into(), port.into());
        env.insert("TERMINALX_PORTS".into(), format!("web={port}"));
        env.insert("TERMINALX_HOME".into(), "/tmp/tx-home".into());
        env.insert("PATH".into(), "/usr/bin:/bin".into());
        env.insert("CODEX_HOME".into(), codex_home.into());
        StructuredSessionConfig {
            session_id: session.into(),
            tab_id: tab.into(),
            provider: ProviderKind::Codex,
            cwd: "/tmp/repo".into(),
            binary: Some("/usr/local/bin/codex".into()),
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env,
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        }
    }

    #[test]
    fn a_failed_turn_and_its_late_start_reply_cannot_confirm_the_next_prompt() {
        let mut cfg = identity_cfg("s", "t", "token", "1", "/tmp");
        cfg.provider_session_id = Some("thread".into());
        let mut p = CodexProtocol::with_id_counter(&cfg, Some(Arc::new(AtomicU64::new(2))));
        p.initialized = true;
        p.awaiting_completion = true;
        let first = p.build_turn_start("first").unwrap();
        p.receive(Some(&json!({"method":"turn/started","params":{"threadId":"thread","turn":{"id":"old"}}})), 1);
        assert!(p.has_confirmed_turn());
        p.receive(Some(&json!({"method":"error","params":{"threadId":"thread","willRetry":false,"error":{"message":"failed"}}})), 2);
        assert!(!p.awaiting_completion);
        assert_eq!(p.active_turn_id(), None);

        p.awaiting_completion = true;
        let next = p.build_turn_start("next").unwrap();
        assert!(!p.has_confirmed_turn());
        let reply = |request: &Value, id: &str| json!({"id":request["id"],"result":{"turn":{"id":id}}});
        p.receive(Some(&reply(&first, "old")), 3);
        assert!(!p.has_confirmed_turn());
        p.receive(Some(&reply(&next, "new")), 4);
        assert!(p.has_confirmed_turn());
    }

    #[test]
    fn codex_exit_only_fails_outstanding_turns_once() {
        let cfg = identity_cfg("sess", "tab", "ctrl", "20010", "/h/.codex");
        let mut idle = CodexProtocol::new(&cfg);
        idle.build_open_thread(None);
        assert!(idle.receive(None, 1).events.is_empty());

        for completed in [true, false] {
            let mut p = CodexProtocol::new(&cfg);
            p.awaiting_completion = true;
            p.receive(Some(&json!({"method":"turn/started","params":{"turn":{"id":"t"}}})), 2);
            if completed {
                p.receive(Some(&json!({"method":"turn/completed","params":{"turn":{"id":"t","status":"completed"}}})), 3);
                assert!(p.receive(None, 4).events.is_empty());
            } else {
                assert!(matches!(p.receive(None, 4).events.as_slice(),
                    [StructuredEvent::TurnFailed { turn_id: Some(id), .. }] if id == "t"));
            }
            assert!(p.receive(None, 5).events.is_empty());
        }
    }

    #[test]
    fn codex_pool_key_is_equal_for_identical_tab_identity() {
        let a = identity_cfg("sess-1", "tab-1", "ctrl-aaa", "20010", "/h/.codex");
        let b = identity_cfg("sess-1", "tab-1", "ctrl-aaa", "20010", "/h/.codex");
        assert_eq!(CodexPoolKey::from_config(&a), CodexPoolKey::from_config(&b));
    }

    #[test]
    fn codex_pool_key_differs_for_any_tab_identity_token_or_port_change() {
        let base = identity_cfg("sess-1", "tab-1", "ctrl-aaa", "20010", "/h/.codex");
        let base_key = CodexPoolKey::from_config(&base);

        let other_session = identity_cfg("sess-2", "tab-1", "ctrl-aaa", "20010", "/h/.codex");
        let other_tab = identity_cfg("sess-1", "tab-2", "ctrl-aaa", "20010", "/h/.codex");
        let other_token = identity_cfg("sess-1", "tab-1", "ctrl-bbb", "20010", "/h/.codex");
        let other_port = identity_cfg("sess-1", "tab-1", "ctrl-aaa", "20020", "/h/.codex");
        let other_home = identity_cfg("sess-1", "tab-1", "ctrl-aaa", "20010", "/h/.codex-work");
        for (label, cfg) in [
            ("session id", &other_session),
            ("tab id", &other_tab),
            ("control token", &other_token),
            ("port", &other_port),
            ("CODEX_HOME", &other_home),
        ] {
            assert_ne!(
                base_key,
                CodexPoolKey::from_config(cfg),
                "a different {label} must not share a pooled codex app-server"
            );
        }

        // Every identity-bearing variable partitions the pool on its own.
        for var in TAB_IDENTITY_ENV_KEYS {
            let mut changed = base.clone();
            changed
                .env
                .insert((*var).to_string(), format!("changed-{var}"));
            assert_ne!(
                base_key,
                CodexPoolKey::from_config(&changed),
                "{var} must be part of the codex pool key"
            );
            let mut removed = base.clone();
            removed.env.remove(*var);
            assert_ne!(
                base_key,
                CodexPoolKey::from_config(&removed),
                "a launch without {var} must not claim a server that has it"
            );
        }
    }

    #[test]
    fn identity_less_prewarm_is_never_claimed_by_a_tab() {
        let pool: CodexServerPool<FakeServer> =
            CodexServerPool::new(3, Duration::from_secs(60));
        let t0 = Instant::now();
        let mut bare = identity_cfg("prewarm", "codex", "", "", "/h/.codex");
        bare.env.clear();
        let (spawned, _) = pool
            .prewarm_at(
                CodexPoolKey::from_config(&bare),
                t0,
                |s| s.alive.load(Ordering::Relaxed),
                || {
                    Ok(FakeServer {
                        name: "bare".into(),
                        alive: AtomicBool::new(true),
                    })
                },
            )
            .unwrap();
        assert!(spawned);

        let tab = identity_cfg("sess-1", "tab-1", "ctrl-aaa", "20010", "/h/.codex");
        let (lease, _) = pool
            .acquire_at(
                CodexPoolKey::from_config(&tab),
                t0 + Duration::from_millis(1),
                |s| s.alive.load(Ordering::Relaxed),
                || {
                    Ok(FakeServer {
                        name: "tab-1".into(),
                        alive: AtomicBool::new(true),
                    })
                },
            )
            .unwrap();
        assert!(!lease.reused);
        assert_eq!(lease.server.name, "tab-1");
    }

    #[test]
    fn prewarm_makes_first_acquire_an_instant_reused_hit_and_drain_cleans_all() {
        let pool: CodexServerPool<FakeServer> =
            CodexServerPool::new(2, Duration::from_secs(60));
        let t0 = Instant::now();
        let key = pool_key("acct-default", "env-1", "cfg-1");

        let (spawned, evicted) = pool
            .prewarm_at(key.clone(), t0, |s| s.alive.load(Ordering::Relaxed), || {
                Ok(FakeServer {
                    name: "warm-srv".into(),
                    alive: AtomicBool::new(true),
                })
            })
            .unwrap();
        assert!(spawned);
        assert!(evicted.is_empty());
        assert_eq!(pool.stats().idle_servers, 1);
        assert_eq!(pool.stats().active_servers, 0);

        // Idempotent second prewarm does not spawn again.
        let (spawned2, _) = pool
            .prewarm_at(
                key.clone(),
                t0 + Duration::from_millis(5),
                |s| s.alive.load(Ordering::Relaxed),
                || panic!("prewarm must be idempotent when warm server is alive"),
            )
            .unwrap();
        assert!(!spawned2);

        // First real acquire claims the pre-warmed server instantly with reused == true.
        let t_claim = Instant::now();
        let (lease, _) = pool
            .acquire_at(
                key.clone(),
                t0 + Duration::from_millis(10),
                |s| s.alive.load(Ordering::Relaxed),
                || panic!("acquire must reuse pre-warmed server without cold spawn"),
            )
            .unwrap();
        assert!(lease.reused);
        assert_eq!(lease.server.name, "warm-srv");
        assert!(t_claim.elapsed() < Duration::from_millis(5));

        let drained = pool.drain_all();
        assert_eq!(drained.len(), 1);
        assert_eq!(pool.stats().total_servers, 0);
    }

    #[test]
    fn shared_codex_protocols_allocate_unique_ids_and_isolate_threads() {
        let shared_ids = Arc::new(AtomicU64::new(2));
        let make_cfg = |tab: &str| StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: tab.into(),
            provider: ProviderKind::Codex,
            cwd: "/tmp".into(),
            binary: None,
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: Default::default(),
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
        let mut p1 = CodexProtocol::with_id_counter(&make_cfg("t1"), Some(Arc::clone(&shared_ids)));
        let mut p2 = CodexProtocol::with_id_counter(&make_cfg("t2"), Some(Arc::clone(&shared_ids)));
        p1.initialized = true;
        p2.initialized = true;

        let open1 = p1.build_open_thread(None);
        let open2 = p2.build_open_thread(None);
        assert_ne!(open1["id"], open2["id"], "shared server RPC ids must never collide");

        let _ = p1.parse_frame(
            &json!({"id": open1["id"], "result": {"thread": {"id": "th-1"}}}),
            100,
        );
        let _ = p2.parse_frame(
            &json!({"id": open2["id"], "result": {"thread": {"id": "th-2"}}}),
            101,
        );

        // Delta addressed to th-2 must be ignored by p1 and delivered to p2.
        let delta_for_2 = json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": "th-2", "itemId": "m1", "delta": "hello tab 2" }
        });
        assert!(p1.parse_frame(&delta_for_2, 102).events.is_empty());
        assert_eq!(p2.parse_frame(&delta_for_2, 102).events.len(), 1);
    }

    #[test]
    fn codex_protocol_handles_all_bypass_variants_and_live_mid_session_toggle() {
        let make_cfg = |mode: &str| StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Codex,
            cwd: "/tmp".into(),
            binary: None,
            model: Some("gpt-5.4".into()),
            effort: None,
            permission_mode: Some(mode.into()),
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: Default::default(),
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

        for mode in [
            "bypassPermissions",
            "bypasspermissions",
            "bypass",
            "bypass_permissions",
            "bypass-permissions",
            "full-access",
            "full_access",
            "full",
            "yolo",
        ] {
            let mut proto = CodexProtocol::new(&make_cfg(mode));
            let open = proto.build_open_thread(None);
            assert_eq!(
                open["params"]["approvalPolicy"], "never",
                "mode {mode} must open Codex thread with approvalPolicy=never"
            );
            assert_eq!(
                open["params"]["sandbox"], "danger-full-access",
                "mode {mode} must open Codex thread with sandbox=danger-full-access"
            );
        }

        // Start in manual mode and toggle live to bypassPermissions and back.
        let mut proto = CodexProtocol::new(&make_cfg("manual"));
        proto.initialized = true;
        let open = proto.build_open_thread(None);
        assert_eq!(open["params"]["approvalPolicy"], "on-request");
        let _ = proto.parse_frame(
            &json!({"id": open["id"], "result": {"thread": {"id": "th-live"}}}),
            100,
        );

        let approval_req = json!({
            "id": "appr-1",
            "method": "item/commandExecution/requestApproval",
            "params": { "threadId": "th-live", "itemId": "cmd-1", "command": "cargo test" }
        });
        let user_input_req = json!({
            "id": "ask-1",
            "method": "item/tool/requestUserInput",
            "params": {
                "threadId": "th-live",
                "itemId": "q-1",
                "questions": [{ "id": "q1", "question": "Pick target?" }]
            }
        });

        // Manual mode prompts for command approval.
        let r_manual = proto.parse_frame(&approval_req, 101);
        assert!(r_manual.outbound_frames.is_empty());
        assert_eq!(r_manual.events.len(), 1);

        // Live toggle ON -> next turn/start uses never + camelCase dangerFullAccess, and
        // in-flight approval requests auto-approve immediately while questions still ask!
        proto.set_permission_mode("bypassPermissions");
        assert_eq!(proto.permission_mode(), Some("bypassPermissions"));
        let turn_bypass = proto.build_turn_start("Run tests").unwrap();
        assert_eq!(turn_bypass["params"]["approvalPolicy"], "never");
        assert_eq!(turn_bypass["params"]["sandboxPolicy"]["type"], "dangerFullAccess");

        let r_bypass = proto.parse_frame(&approval_req, 102);
        assert!(r_bypass.events.is_empty(), "bypass mode must auto-approve with zero prompts");
        assert_eq!(r_bypass.outbound_frames.len(), 1);
        assert_eq!(r_bypass.outbound_frames[0]["result"]["decision"], "accept");

        let r_q = proto.parse_frame(&user_input_req, 103);
        assert!(r_q.outbound_frames.is_empty(), "requestUserInput must still prompt in bypass mode");
        assert!(matches!(
            r_q.events.first(),
            Some(StructuredEvent::RuntimeRequest { request })
                if request.kind == RuntimeRequestKind::Question
        ));

        // Plan mode uses readOnly on turn/start and read-only on thread/start.
        proto.set_permission_mode("plan");
        let open_plan = proto.build_open_thread(None);
        assert_eq!(open_plan["params"]["sandbox"], "read-only");
        let turn_plan = proto.build_turn_start("Draft a plan").unwrap();
        assert_eq!(turn_plan["params"]["approvalPolicy"], "never");
        assert_eq!(turn_plan["params"]["sandboxPolicy"]["type"], "readOnly");

        // Live toggle OFF -> next turn/start returns to on-request + workspaceWrite and prompts again.
        proto.set_permission_mode("manual");
        let turn_manual = proto.build_turn_start("Check status").unwrap();
        assert_eq!(turn_manual["params"]["approvalPolicy"], "on-request");
        assert_eq!(turn_manual["params"]["sandboxPolicy"]["type"], "workspaceWrite");
        let r_off = proto.parse_frame(&approval_req, 104);
        assert_eq!(r_off.outbound_frames.len(), 0);
        assert_eq!(r_off.events.len(), 1);
    }

    #[test]
    fn codex_turn_steer_uses_active_turn_id_and_updates_from_response() {
        let cfg = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Codex,
            cwd: "/tmp".into(),
            binary: None,
            model: Some("gpt-5.4".into()),
            effort: None,
            permission_mode: Some("manual".into()),
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: Default::default(),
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
        let mut proto = CodexProtocol::new(&cfg);
        proto.initialized = true;
        let open = proto.build_open_thread(None);
        proto.parse_frame(
            &json!({"id": open["id"], "result": {"thread": {"id": "thr-steer"}}}),
            2,
        );
        proto.parse_frame(
            &json!({"method": "turn/started", "params": {"threadId": "thr-steer", "turn": {"id": "turn-42"}}}),
            3,
        );
        assert_eq!(proto.active_turn_id(), Some("turn-42"));

        let steer = proto
            .build_turn_steer_with_images("Focus on mobile tests first", &[])
            .expect("turn/steer frame");
        assert_eq!(steer["method"], "turn/steer");
        assert_eq!(steer["params"]["threadId"], "thr-steer");
        assert_eq!(steer["params"]["expectedTurnId"], "turn-42");
        assert_eq!(steer["params"]["input"][0]["type"], "text");
        assert_eq!(steer["params"]["input"][0]["text"], "Focus on mobile tests first");

        let steer_id = steer["id"].as_u64().unwrap();
        proto.parse_frame(&json!({"id": steer_id, "result": {"turnId": "turn-42"}}), 4);
        assert_eq!(proto.active_turn_id(), Some("turn-42"));
    }

    /// A chat whose process was told what holds of the project now.
    fn chat_in_a_project(cwd: &std::path::Path, home: &std::path::Path, thread: Option<&str>, mode: &str) -> StructuredSessionConfig {
        use crate::harness::codex::project;
        let mut config: StructuredSessionConfig = serde_json::from_value(json!({
            "sessionId": "s", "tabId": "t", "provider": "codex", "cwd": cwd, "providerSessionId": thread, "permissionMode": mode,
            "env": { "CODEX_HOME": home },
        })).unwrap();
        config.extra_args = project::arguments(cwd, Some(home), project::word(cwd, Some(home)));
        config
    }

    #[test]
    fn a_new_conversation_never_begins_in_a_process_that_was_told_otherwise_of_the_project() {
        let _store = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let (cwd, home) = (dir.path().join("work"), dir.path().join("home"));
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let config = chat_in_a_project(&cwd, &home, Some("lost"), "manual");
        let refused = |proto: &mut CodexProtocol| {
            let asked = proto.build_open_thread(None);
            assert_eq!(asked["method"], "thread/resume");
            proto.parse_frame(&json!({ "id": asked["id"], "error": { "message": "thread not found: lost" } }), 1)
        };
        let ready = || { let mut proto = CodexProtocol::new(&config); proto.initialized = true; proto };

        // As it was told: it goes on in the same process.
        let mut same = ready();
        assert_eq!(refused(&mut same).outbound_frames[0]["method"], "thread/start");

        let mut proto = ready();
        std::fs::create_dir(cwd.join(".codex")).unwrap();
        std::fs::write(cwd.join(".codex/config.toml"), "model = 'a'").unwrap();
        let out = refused(&mut proto);
        assert!(out.outbound_frames.is_empty(), "the project is no longer as it was told: {:?}", out.outbound_frames);
        assert!(matches!(out.events[..], [StructuredEvent::TurnFailed { recoverable: true, .. }]), "{:?}", out.events);
        assert!(proto.needs_another_process(), "so the next prompt starts one that is told anew");
        let handed_over = CodexProtocol::from_snapshot(serde_json::from_value(serde_json::to_value(proto.snapshot()).unwrap()).unwrap(), None);
        assert!(handed_over.needs_another_process(), "after an update of the app as well");
        // A conversation that is open keeps what it was started with.
        let mut open = ready();
        let asked = open.build_open_thread(None);
        open.parse_frame(&json!({ "id": asked["id"], "result": { "thread": { "id": "lost" } } }), 2);
        assert!(!open.needs_another_process());

        // The second chat in the folder is told anew, so it gets no warm process of the first.
        let second = chat_in_a_project(&cwd, &home, None, "manual");
        assert_ne!(CodexPoolKey::from_config(&config), CodexPoolKey::from_config(&second));
        let mut anew = CodexProtocol::new(&second);
        anew.initialized = true;
        assert!(!anew.needs_another_process());
    }

    #[cfg(unix)]
    #[test]
    fn nothing_is_opened_once_the_project_is_no_longer_what_the_launch_says() {
        let _store = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let (cwd, home) = (dir.path().join("work"), dir.path().join("home"));
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        // A process that takes what it is sent and answers nothing.
        let server = || { let mut cmd = Command::new("sleep"); cmd.arg("60"); SharedCodexServer::spawn_with_command_for_cwd(&cwd, cmd) };
        let pool = Arc::new(CodexServerPool::<SharedCodexServer>::new(4, Duration::from_secs(60)));
        let lease = |config: &StructuredSessionConfig| pool.acquire_at(CodexPoolKey::from_config(config), Instant::now(), |srv| srv.is_alive(), server).unwrap().0;

        for thread in [None, Some("kept")] {
            let config = chat_in_a_project(&cwd, &home, thread, "manual");
            let as_said = PooledCodexDriver::attach_lease(Arc::clone(&pool), lease(&config), &config, |_| {}, false).unwrap();
            as_said.close_internal(None).unwrap();

            std::fs::create_dir(cwd.join(".codex")).unwrap();
            std::fs::write(cwd.join(".codex/config.toml"), "model = 'a'").unwrap();
            let refused = PooledCodexDriver::attach_lease(Arc::clone(&pool), lease(&config), &config, |_| {}, false).err().expect("not opened");
            assert!(refused.to_string().contains("changed while the chat was starting"), "{refused}");
            let given_back = pool.evict_idle_at(Instant::now() + Duration::from_secs(24 * 3600), |srv| srv.is_alive());
            assert_eq!(given_back.len(), 1, "nobody holds the process any more");
            for old in given_back { old.retire(); }

            let own = PoolLease { key: CodexPoolKey::from_config(&config), server_id: 0, server: Arc::new(server().unwrap()), reused: false };
            let process = Arc::clone(&own.server);
            assert!(PooledCodexDriver::attach_lease(Arc::clone(&pool), own, &config, |_| {}, true).is_err());
            assert!(!process.is_alive(), "one of its own ends with it");
            std::fs::remove_dir_all(cwd.join(".codex")).unwrap();
        }
    }

    #[test]
    fn what_is_asked_and_the_sandbox_are_always_named() {
        // Whatever is said of the project's folder.
        let dir = tempfile::tempdir().unwrap();
        for mode in ["manual", "plan", "acceptEdits", "auto", "bypassPermissions", "", "something new"] {
            for thread in [None, Some("t")] {
                let mut proto = CodexProtocol::new(&chat_in_a_project(dir.path(), dir.path(), thread, mode));
                let open = proto.build_open_thread(None);
                for name in ["approvalPolicy", "sandbox"] { assert!(open["params"][name].as_str().is_some_and(|value| !value.is_empty()), "{mode:?} {thread:?}: {open}"); }
            }
        }
    }

    #[test]
    fn codex_pool_key_partitions_by_active_sandbox_profile_and_workspace() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let make_cfg = |cwd: std::path::PathBuf| StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Codex,
            cwd,
            binary: Some(std::path::PathBuf::from("/usr/local/bin/codex")),
            model: None,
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

        let cfg_a = make_cfg(dir_a.path().to_path_buf());
        let cfg_b = make_cfg(dir_b.path().to_path_buf());
        let unrestricted = crate::os_sandbox::SecurityProfile::unrestricted();
        let strict = crate::os_sandbox::SecurityProfile::workspace_strict();
        let network = crate::os_sandbox::SecurityProfile::workspace_network();

        let k_unrestricted = CodexPoolKey::from_config_with_profile(&cfg_a, &unrestricted);
        let k_strict_a = CodexPoolKey::from_config_with_profile(&cfg_a, &strict);
        let k_strict_b = CodexPoolKey::from_config_with_profile(&cfg_b, &strict);
        let k_network_a = CodexPoolKey::from_config_with_profile(&cfg_a, &network);

        assert_eq!(k_unrestricted.sandbox_profile_id, crate::os_sandbox::PRESET_UNRESTRICTED);
        assert_eq!(k_strict_a.sandbox_profile_id, crate::os_sandbox::PRESET_WORKSPACE_STRICT);
        assert_ne!(
            k_unrestricted, k_strict_a,
            "warm Codex server spawned under unrestricted must never match workspace-strict"
        );
        assert_ne!(
            k_strict_a, k_network_a,
            "distinct sandbox profiles must partition CodexPoolKey"
        );
        assert_ne!(
            k_strict_a, k_strict_b,
            "sandboxed Codex server bound to workspace A must never be handed to workspace B"
        );
    }

    #[test]
    fn frame_thread_id_extracts_notification_and_request_threads_without_misrouting_responses() {
        // Direct params.threadId on notifications and server requests.
        assert_eq!(
            frame_thread_id(&json!({
                "method": "item/agentMessage/delta",
                "params": { "threadId": "th-1", "itemId": "m1", "delta": "hi" }
            })),
            Some("th-1")
        );
        assert_eq!(
            frame_thread_id(&json!({
                "id": "appr-1",
                "method": "item/commandExecution/requestApproval",
                "params": { "threadId": "th-2", "itemId": "cmd-1" }
            })),
            Some("th-2")
        );
        // Nested params.turn.threadId fallback matching CodexProtocol::parse_frame.
        assert_eq!(
            frame_thread_id(&json!({
                "method": "turn/started",
                "params": { "turn": { "id": "turn-1", "threadId": "th-3" } }
            })),
            Some("th-3")
        );
        // Thread-scoped error notification (error is inside params, not top-level).
        assert_eq!(
            frame_thread_id(&json!({
                "method": "error",
                "params": { "threadId": "th-4", "error": { "message": "rate limit" } }
            })),
            Some("th-4")
        );
        // Empty threadId must fall back to broadcast rather than routing to "".
        assert_eq!(
            frame_thread_id(&json!({
                "method": "item/agentMessage/delta",
                "params": { "threadId": "", "turn": { "threadId": "th-5" } }
            })),
            None
        );
        // Threadless notifications and global server requests return None.
        assert_eq!(
            frame_thread_id(&json!({
                "id": "time-1",
                "method": "currentTime/read",
                "params": {}
            })),
            None
        );
        assert_eq!(
            frame_thread_id(&json!({
                "method": "turn/started",
                "params": { "turn": { "id": "turn-1" } }
            })),
            None
        );
        // JSON-RPC result and error responses must never route by params.threadId.
        assert_eq!(
            frame_thread_id(&json!({
                "id": 7,
                "result": { "thread": { "id": "th-7" } }
            })),
            None
        );
        assert_eq!(
            frame_thread_id(&json!({
                "id": 8,
                "error": { "code": -32600, "message": "boom" },
                "method": "ignored",
                "params": { "threadId": "th-8" }
            })),
            None
        );
    }

    #[test]
    fn codex_listener_registry_routes_targeted_frames_only_to_owning_tab() {
        let registry = RpcListenerRegistry::default();
        let hits: Vec<Arc<AtomicU64>> = (0..16).map(|_| Arc::new(AtomicU64::new(0))).collect();

        for (idx, counter) in hits.iter().enumerate() {
            let c = Arc::clone(counter);
            registry.insert(
                (idx + 1) as u64,
                Some(format!("th-{idx}")),
                Arc::new(move |frame| {
                    if frame.is_some() {
                        c.fetch_add(1, Ordering::Relaxed);
                    }
                }),
            );
        }

        // Targeted delta and turn.threadId frames hit ONLY tab 5 and tab 11.
        registry.dispatch_frame(&json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": "th-5", "itemId": "m1", "delta": "hello" }
        }));
        registry.dispatch_frame(&json!({
            "method": "turn/started",
            "params": { "turn": { "id": "t-11", "threadId": "th-11" } }
        }));

        for (idx, counter) in hits.iter().enumerate() {
            let expected = if idx == 5 || idx == 11 { 1 } else { 0 };
            assert_eq!(
                counter.load(Ordering::Relaxed),
                expected,
                "tab {idx} received unexpected targeted delivery"
            );
        }
    }

    #[test]
    fn codex_listener_registry_broadcasts_threadless_frames_and_eof_to_all_tabs() {
        let registry = RpcListenerRegistry::default();
        let frame_hits: Vec<Arc<AtomicU64>> = (0..8).map(|_| Arc::new(AtomicU64::new(0))).collect();
        let eof_hits: Vec<Arc<AtomicU64>> = (0..8).map(|_| Arc::new(AtomicU64::new(0))).collect();

        for idx in 0..8 {
            let fh = Arc::clone(&frame_hits[idx]);
            let eh = Arc::clone(&eof_hits[idx]);
            let tid = if idx < 6 {
                Some(format!("th-{idx}"))
            } else {
                None
            };
            registry.insert(
                (idx + 1) as u64,
                tid,
                Arc::new(move |frame| {
                    if frame.is_some() {
                        fh.fetch_add(1, Ordering::Relaxed);
                    } else {
                        eh.fetch_add(1, Ordering::Relaxed);
                    }
                }),
            );
        }

        // Global request, JSON-RPC response, and JSON-RPC error all reach every active tab.
        registry.dispatch_frame(&json!({ "id": "t1", "method": "currentTime/read", "params": {} }));
        registry.dispatch_frame(&json!({ "id": 9, "result": { "turn": { "id": "turn-9" } } }));
        registry.dispatch_frame(&json!({ "id": 10, "error": { "message": "failed" } }));

        for (idx, counter) in frame_hits.iter().enumerate() {
            assert_eq!(counter.load(Ordering::Relaxed), 3, "tab {idx} missed broadcast frame");
        }

        // EOF wakes every tab once and drains the registry cleanly.
        registry.dispatch_eof();
        for (idx, counter) in eof_hits.iter().enumerate() {
            assert_eq!(counter.load(Ordering::Relaxed), 1, "tab {idx} missed EOF");
        }
        let table = registry.table.lock().unwrap();
        assert!(table.entries.is_empty());
        assert!(table.by_thread.is_empty());
        assert!(table.unbound.is_empty());
    }

    #[test]
    fn codex_listener_registry_delivers_unknown_threads_to_unbound_tabs_and_rebinds_without_leaks() {
        let registry = Arc::new(RpcListenerRegistry::default());
        let bound_hits = Arc::new(AtomicU64::new(0));
        let unbound_hits = Arc::new(AtomicU64::new(0));

        let bh = Arc::clone(&bound_hits);
        registry.insert(
            1,
            Some("th-bound".into()),
            Arc::new(move |frame| {
                if frame.is_some() {
                    bh.fetch_add(1, Ordering::Relaxed);
                }
            }),
        );

        let uh = Arc::clone(&unbound_hits);
        registry.insert(
            2,
            None,
            Arc::new(move |frame| {
                if frame.is_some() {
                    uh.fetch_add(1, Ordering::Relaxed);
                }
            }),
        );

        // Unknown threadId reaches the unbound tab without waking unrelated bound tabs.
        registry.dispatch_frame(&json!({
            "method": "thread/started",
            "params": { "threadId": "th-brand-new" }
        }));
        assert_eq!(bound_hits.load(Ordering::Relaxed), 0);
        assert_eq!(unbound_hits.load(Ordering::Relaxed), 1);

        // Binding tab 2 to "th-brand-new" removes it from unbound and indexes it under by_thread.
        registry.set_thread(2, Some("th-brand-new".into()));
        {
            let table = registry.table.lock().unwrap();
            assert!(table.unbound.is_empty());
            assert_eq!(table.by_thread.get("th-brand-new").map(Vec::as_slice), Some(&[2][..]));
        }

        // Rebinding tab 2 from "th-brand-new" -> None -> "th-fresh" prunes the old key cleanly.
        registry.set_thread(2, None);
        {
            let table = registry.table.lock().unwrap();
            assert!(!table.by_thread.contains_key("th-brand-new"));
            assert_eq!(table.unbound, vec![2]);
        }
        registry.set_thread(2, Some("th-fresh".into()));
        {
            let table = registry.table.lock().unwrap();
            assert!(table.unbound.is_empty());
            assert!(!table.by_thread.contains_key("th-brand-new"));
            assert_eq!(table.by_thread.get("th-fresh").map(Vec::as_slice), Some(&[2][..]));
        }

        registry.dispatch_frame(&json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": "th-fresh", "itemId": "m1", "delta": "ok" }
        }));
        assert_eq!(bound_hits.load(Ordering::Relaxed), 0);
        assert_eq!(unbound_hits.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn codex_listener_registry_handles_shared_thread_reentrant_churn_and_protocol_rebind() {
        let registry = Arc::new(RpcListenerRegistry::default());
        let shared_ids = Arc::new(AtomicU64::new(2));

        // Two listeners temporarily observing the same threadId (e.g. closing tab awaiting
        // early turn/interrupt + new tab attached to the same thread).
        let tab_a_hits = Arc::new(AtomicU64::new(0));
        let tab_b_hits = Arc::new(AtomicU64::new(0));
        let reg_for_a = Arc::clone(&registry);
        let ah = Arc::clone(&tab_a_hits);
        registry.insert(
            10,
            Some("th-shared".into()),
            Arc::new(move |frame| {
                if frame.is_some() {
                    ah.fetch_add(1, Ordering::Relaxed);
                    // Re-entrant self-unsubscribe from inside dispatch must never deadlock.
                    reg_for_a.remove(10);
                }
            }),
        );
        let bh = Arc::clone(&tab_b_hits);
        registry.insert(
            11,
            Some("th-shared".into()),
            Arc::new(move |frame| {
                if frame.is_some() {
                    bh.fetch_add(1, Ordering::Relaxed);
                }
            }),
        );

        let delta = json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": "th-shared", "itemId": "m1", "delta": "x" }
        });
        registry.dispatch_frame(&delta);
        assert_eq!(tab_a_hits.load(Ordering::Relaxed), 1);
        assert_eq!(tab_b_hits.load(Ordering::Relaxed), 1);

        // After tab 10 self-unsubscribed, tab 11 continues receiving frames for th-shared.
        registry.dispatch_frame(&delta);
        assert_eq!(tab_a_hits.load(Ordering::Relaxed), 1);
        assert_eq!(tab_b_hits.load(Ordering::Relaxed), 2);
        registry.remove(11);
        assert!(!registry.table.lock().unwrap().by_thread.contains_key("th-shared"));

        // Full protocol rebind cycle: corrupt resume -> fresh thread -> targeted delta delivery,
        // while an unrelated tab on th-other receives zero targeted deltas from this tab.
        let mut cfg_rebind = identity_cfg("s1", "rebind", "tok", "20010", "/tmp");
        cfg_rebind.provider_session_id = Some("th-corrupt".into());
        let mut proto_rebind =
            CodexProtocol::with_id_counter(&cfg_rebind, Some(Arc::clone(&shared_ids)));
        proto_rebind.initialized = true;
        let open_req = proto_rebind.build_open_thread(None);
        let open_req_id = open_req["id"].as_u64().unwrap();
        let proto_rebind = Arc::new(Mutex::new(proto_rebind));
        let rebind_deltas = Arc::new(AtomicU64::new(0));

        let mut cfg_other = identity_cfg("s1", "other", "tok", "20010", "/tmp");
        cfg_other.provider_session_id = Some("th-other".into());
        let mut proto_other =
            CodexProtocol::with_id_counter(&cfg_other, Some(Arc::clone(&shared_ids)));
        proto_other.initialized = true;
        let proto_other = Arc::new(Mutex::new(proto_other));
        let other_calls = Arc::new(AtomicU64::new(0));

        let reg_cb = Arc::clone(&registry);
        let pr_cb = Arc::clone(&proto_rebind);
        let rd_cb = Arc::clone(&rebind_deltas);
        registry.insert(
            20,
            Some("th-corrupt".into()),
            Arc::new(move |frame| {
                let rebound = {
                    let mut p = pr_cb.lock().unwrap();
                    let epoch = p.thread_id_epoch;
                    let parsed = p.receive(frame, 100);
                    for ev in parsed.events {
                        if matches!(ev, StructuredEvent::TokenDelta { .. }) {
                            rd_cb.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    (p.thread_id_epoch != epoch).then(|| p.thread_id.clone())
                };
                if let Some(new_tid) = rebound {
                    reg_cb.set_thread(20, new_tid);
                }
            }),
        );

        let po_cb = Arc::clone(&proto_other);
        let oc_cb = Arc::clone(&other_calls);
        registry.insert(
            21,
            Some("th-other".into()),
            Arc::new(move |frame| {
                oc_cb.fetch_add(1, Ordering::Relaxed);
                let _ = po_cb.lock().unwrap().receive(frame, 100);
            }),
        );

        // 1) Corrupt thread resume error clears binding and starts fresh thread request.
        registry.dispatch_frame(&json!({
            "id": open_req_id,
            "error": { "message": "Thread not found: th-corrupt" }
        }));
        let fresh_req_id = proto_rebind.lock().unwrap().pending_thread_req_id.unwrap();
        assert!(!registry.table.lock().unwrap().by_thread.contains_key("th-corrupt"));
        assert_eq!(registry.table.lock().unwrap().unbound, vec![20]);

        // 2) Fresh thread/start response binds tab 20 to th-fresh.
        registry.dispatch_frame(&json!({
            "id": fresh_req_id,
            "result": { "thread": { "id": "th-fresh" } }
        }));
        assert_eq!(
            registry.table.lock().unwrap().by_thread.get("th-fresh").map(Vec::as_slice),
            Some(&[20][..])
        );

        // 3) Targeted deltas for th-fresh go ONLY to tab 20; tab 21 is never called.
        other_calls.store(0, Ordering::Relaxed);
        for _ in 0..50 {
            registry.dispatch_frame(&json!({
                "method": "item/agentMessage/delta",
                "params": { "threadId": "th-fresh", "itemId": "m1", "delta": "hi" }
            }));
        }
        assert_eq!(rebind_deltas.load(Ordering::Relaxed), 50);
        assert_eq!(other_calls.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn codex_listener_registry_survives_rapid_bind_rebind_and_unsubscribe_churn() {
        let registry = Arc::new(RpcListenerRegistry::default());
        let active_eof = Arc::new(AtomicU64::new(0));
        let total_hits = Arc::new(AtomicU64::new(0));
        for i in 0..32u64 {
            let eof_c = Arc::clone(&active_eof);
            let h_c = Arc::clone(&total_hits);
            registry.insert(
                i + 1,
                Some(format!("th-{i}")),
                Arc::new(move |frame| {
                    if frame.is_some() {
                        h_c.fetch_add(1, Ordering::Relaxed);
                    } else {
                        eof_c.fetch_add(1, Ordering::Relaxed);
                    }
                }),
            );
        }
        let unbound_eof = Arc::clone(&active_eof);
        let unbound_hits = Arc::new(AtomicU64::new(0));
        let uh_c = Arc::clone(&unbound_hits);
        registry.insert(
            1000,
            None,
            Arc::new(move |frame| {
                if frame.is_some() {
                    uh_c.fetch_add(1, Ordering::Relaxed);
                } else {
                    unbound_eof.fetch_add(1, Ordering::Relaxed);
                }
            }),
        );

        for step in 0..1_000usize {
            let tid = format!("th-{}", step % 32);
            registry.dispatch_frame(&json!({
                "method": "item/agentMessage/delta",
                "params": { "threadId": tid, "itemId": "m", "delta": "d" }
            }));
            if step % 25 == 0 {
                let transient_id = 2000 + step as u64;
                let h = Arc::clone(&total_hits);
                registry.insert(
                    transient_id,
                    None,
                    Arc::new(move |f| {
                        if f.is_some() {
                            h.fetch_add(1, Ordering::Relaxed);
                        }
                    }),
                );
                registry.set_thread(transient_id, Some(format!("th-churn-{step}")));
                registry.dispatch_frame(&json!({
                    "method": "item/agentMessage/delta",
                    "params": { "threadId": format!("th-churn-{step}"), "itemId": "m", "delta": "c" }
                }));
                registry.set_thread(transient_id, Some(format!("th-rebound-{step}")));
                registry.dispatch_frame(&json!({
                    "method": "item/agentMessage/delta",
                    "params": { "threadId": format!("th-rebound-{step}"), "itemId": "m", "delta": "r" }
                }));
                registry.remove(transient_id);
            }
        }

        {
            let table = registry.table.lock().unwrap();
            assert_eq!(table.entries.len(), 33);
            assert_eq!(table.by_thread.len(), 32);
            assert_eq!(table.unbound, vec![1000]);
        }

        registry.dispatch_eof();
        assert_eq!(active_eof.load(Ordering::Relaxed), 33);
        assert_eq!(unbound_hits.load(Ordering::Relaxed), 0);
        assert_eq!(total_hits.load(Ordering::Relaxed), 1_080);
    }

    #[cfg(unix)]
    #[test]
    fn pooled_codex_driver_routes_rebound_threads_and_wakes_active_turn_on_eof() {
        let dir = tempfile::tempdir().unwrap();
        // Minimal POSIX shell stand-in for `codex app-server`:
        // 1) answers initialize (id=1)
        // 2) refuses tab1's thread/resume (id=2) so tab1 falls back to thread/start (id=3 -> th-fresh)
        // 3) answers tab2's thread/start (id=4 -> th-two)
        // 4) on tab2's turn/start (id=5), streams deltas for both threads then exits (EOF)
        let script = r#"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"id":1,"result":{}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '%s\n' '{"id":2,"error":{"message":"Thread not found: th-corrupt"}}'
      ;;
    *'"id":3'*'"method":"thread/start"'*)
      printf '%s\n' '{"id":3,"result":{"thread":{"id":"th-fresh"}}}'
      ;;
    *'"id":4'*'"method":"thread/start"'*)
      printf '%s\n' '{"id":4,"result":{"thread":{"id":"th-two"}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"th-two","turn":{"id":"turn-2"}}}'
      printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"th-fresh","itemId":"m1","delta":"only-tab-1"}}'
      printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"th-two","itemId":"m2","delta":"only-tab-2"}}'
      exit 0
      ;;
  esac
done
"#;
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", script]);
        let server = Arc::new(
            SharedCodexServer::spawn_with_command_for_cwd(dir.path(), cmd).unwrap(),
        );
        let pool = Arc::new(CodexServerPool::<SharedCodexServer>::new(
            4,
            Duration::from_secs(60),
        ));

        let mut cfg1 = identity_cfg("s1", "t1", "tok", "20010", "/tmp");
        cfg1.cwd = dir.path().to_path_buf();
        cfg1.provider_session_id = Some("th-corrupt".into());
        let key = CodexPoolKey::from_config(&cfg1);

        let lease1 = PoolLease {
            key: key.clone(),
            server_id: 1,
            server: Arc::clone(&server),
            reused: false,
        };
        let tab1_events = Arc::new(Mutex::new(Vec::<StructuredEvent>::new()));
        let t1e = Arc::clone(&tab1_events);
        let driver1 = PooledCodexDriver::attach_lease(
            Arc::clone(&pool),
            lease1,
            &cfg1,
            move |ev| t1e.lock().unwrap().push(ev),
            false,
        )
        .unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while driver1.provider_session_id().as_deref() != Some("th-fresh") {
            assert!(Instant::now() < deadline, "tab1 did not rebind to th-fresh");
            std::thread::sleep(Duration::from_millis(5));
        }

        let mut cfg2 = cfg1.clone();
        cfg2.tab_id = "t2".into();
        cfg2.provider_session_id = None;
        let lease2 = PoolLease {
            key,
            server_id: 1,
            server: Arc::clone(&server),
            reused: true,
        };
        let tab2_events = Arc::new(Mutex::new(Vec::<StructuredEvent>::new()));
        let t2e = Arc::clone(&tab2_events);
        let driver2 = PooledCodexDriver::attach_lease(
            Arc::clone(&pool),
            lease2,
            &cfg2,
            move |ev| t2e.lock().unwrap().push(ev),
            false,
        )
        .unwrap();

        while driver2.provider_session_id().as_deref() != Some("th-two") {
            assert!(Instant::now() < deadline, "tab2 did not bind to th-two");
            std::thread::sleep(Duration::from_millis(5));
        }
        {
            let table = server.listeners.table.lock().unwrap();
            assert!(!table.by_thread.contains_key("th-corrupt"));
            assert!(table.by_thread.contains_key("th-fresh"));
            assert!(table.by_thread.contains_key("th-two"));
            assert!(table.unbound.is_empty());
        }

        driver2.send_prompt("hello").unwrap();

        while !tab2_events
            .lock()
            .unwrap()
            .iter()
            .any(|ev| matches!(ev, StructuredEvent::TurnFailed { .. }))
        {
            assert!(Instant::now() < deadline, "tab2 did not observe EOF TurnFailed");
            std::thread::sleep(Duration::from_millis(5));
        }

        let e1 = tab1_events.lock().unwrap().clone();
        let e2 = tab2_events.lock().unwrap().clone();
        assert!(
            e1.iter().any(|ev| matches!(ev, StructuredEvent::TokenDelta { text, .. } if text == "only-tab-1")),
            "tab1 missed th-fresh delta: {e1:?}"
        );
        assert!(
            !e1.iter().any(|ev| matches!(ev, StructuredEvent::TokenDelta { text, .. } if text == "only-tab-2")),
            "tab1 received tab2 delta: {e1:?}"
        );
        assert!(
            !e1.iter().any(|ev| matches!(ev, StructuredEvent::TurnFailed { .. })),
            "idle tab1 should not fail on EOF: {e1:?}"
        );
        assert!(
            e2.iter().any(|ev| matches!(ev, StructuredEvent::TokenDelta { text, .. } if text == "only-tab-2")),
            "tab2 missed th-two delta: {e2:?}"
        );
        assert!(
            !e2.iter().any(|ev| matches!(ev, StructuredEvent::TokenDelta { text, .. } if text == "only-tab-1")),
            "tab2 received tab1 delta: {e2:?}"
        );
    }
}
