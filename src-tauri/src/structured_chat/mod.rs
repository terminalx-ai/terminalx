//! Structured-default chat engine for TerminalX (`PRO-606`).
//!
//! Pure-Rust engine shared by both desktop `raccoon` and headless
//! `terminalx-serve` (zero WebView/GUI dependencies). Routes default Chat
//! sessions over structured stdio:
//! - Claude Code persistent `stream-json` NDJSON (`claude_stdio`)
//! - Pooled `codex app-server` JSON-RPC (`codex_pool`)
//! - ACP stdio for OpenCode / Gemini / Pi + Ollama local endpoint override (`acp_stdio`)
//! - `ProviderRelaySpool` (`seq` + `acked_seq`) & unpersisted 16 KiB `CommandOutputHub` (`relay_spool`)
//! - Unified `RuntimeRequestStore` with `live -> message` recovery (`runtime_request`)

pub mod acp;
pub mod acp_stdio;
pub mod claude_prewarm;
pub mod claude_stdio;
pub mod codex_pool;
pub mod handover;
pub mod pi_rpc;
pub mod provider;
pub mod relay_spool;
pub mod runtime_request;
pub mod sidekick;
pub mod vendor_cloud;

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Condvar, Mutex,
};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::enterprise_secrets::{
    current_unix_ms, ApprovedSecretHandleStore, RedactedSecret, StreamingSecretScrubber,
};
use crate::store::settings::ExperimentalSettings;
use crate::structured_chat::acp::build_acp_command;
use crate::structured_chat::acp_stdio::AcpStdioDriver;
use crate::structured_chat::claude_prewarm::{
    ClaudePrewarmKey, ClaudePrewarmPool, ClaudePrewarmStats, ClaudeStandbyProcess, PrewarmOutcome,
    DEFAULT_CLAUDE_PREWARM_IDLE_TTL, DEFAULT_CLAUDE_PREWARM_INIT_TIMEOUT,
    DEFAULT_CLAUDE_PREWARM_MAX_SLOTS,
};
use crate::structured_chat::claude_stdio::{build_claude_command, ClaudeStdioDriver};
use crate::structured_chat::codex_pool::{
    build_codex_app_server_command, CodexPoolStats, CodexServerPool, PooledCodexDriver,
    SharedCodexServer, DEFAULT_CODEX_POOL_IDLE_TTL, DEFAULT_CODEX_POOL_MAX_SERVERS,
};
use crate::structured_chat::pi_rpc::{build_pi_command, PiRpcDriver};
use crate::structured_chat::vendor_cloud::{ClaudeCloudDriver, CodexCloudDriver};
use crate::structured_chat::provider::{
    PromptImage, ProviderCapabilities, ProviderKind, StructuredDecision, StructuredEvent,
    StructuredProvider, StructuredSessionConfig, StructuredTurnStatus,
};
use crate::structured_chat::relay_spool::{
    CommandOutputHub, CommandOutputSnapshot, ProviderRelaySpool, ReplayResult, SpooledEvent,
    SpoolCursorSnapshot,
};
use crate::structured_chat::runtime_request::{
    ResolutionDispatch, RuntimeRequest, RuntimeRequestResolution, RuntimeRequestStore,
};

/// Canonical key for a chat tab managed by [`StructuredChatEngine`].
pub fn tab_key(session_id: &str, tab_id: &str) -> String {
    format!("{session_id}:{tab_id}")
}

/// Compute the [`ClaudePrewarmKey`] for a Claude launch configuration.
///
/// Preserves the full launch environment (including per-tab identity and
/// hook/control tokens) so a standby process spawned without a tab's required
/// credentials is never claimed by a launch that needs them.
pub fn claude_prewarm_key_for_config(config: &StructuredSessionConfig) -> ClaudePrewarmKey {
    ClaudePrewarmKey::from_config(config)
}

/// Whether a new Chat tab should run on the structured stdio engine by default.
///
/// Default is `true` for all supported Chat providers whenever
/// `Settings → Experimental → Legacy PTY agent mode` is `false` (default OFF).
pub fn should_use_structured_default(harness: &str, experimental: &ExperimentalSettings) -> bool {
    if vendor_cloud::is_vendor_cloud_harness(harness) {
        return true;
    }
    if experimental.experimental_legacy_pty_agent {
        return false;
    }
    !harness.trim().is_empty()
}

/// Summary of the structured chat engine's capabilities and live pool state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineCapabilities {
    pub structured_default: bool,
    pub experimental_chat_terminal_handoff: bool,
    pub experimental_legacy_pty_agent: bool,
    pub providers: Vec<ProviderCapabilities>,
    pub codex_pool: CodexPoolStats,
    pub active_sessions: usize,
}

/// Summary returned when starting a structured chat session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredSessionInfo {
    pub session_key: String,
    pub provider: String,
    pub transport: String,
    pub provider_session_id: Option<String>,
    pub alive: bool,
    pub spool: SpoolCursorSnapshot,
    /// Monotonic engine entry identifier used for compare-and-swap cleanup and
    /// instance-pinned prompt delivery (never serialized over IPC).
    #[serde(skip)]
    pub instance_id: u64,
    /// True ONLY when this call spawned a brand-new driver instance; false when an
    /// already-live session entry was reused (so cancelled callers never kill someone
    /// else's replacement driver).
    #[serde(skip)]
    pub created_fresh: bool,
}

/// Lightweight per-tab state held inside `session::Engine::StructuredStdio`.
#[derive(Debug, Clone)]
pub struct TabStructuredState {
    pub session_key: String,
    pub provider: ProviderKind,
    pub provider_session_id: Option<String>,
}

type EventCallback = Arc<dyn Fn(&SpooledEvent) + Send + Sync>;

/// Callback invoked whenever an isolated Sidekick delegation turn completes.
pub type SidekickEventCallback =
    Arc<dyn Fn(&sidekick::SidekickDelegationCompletedEvent) + Send + Sync>;

struct StructuredSessionEntry {
    config: Mutex<StructuredSessionConfig>,
    driver: Mutex<Option<Arc<dyn StructuredProvider>>>,
    /// The model and effort the driver's process was started with. `config`
    /// moves on with the tab's settings; a process that only reads them at
    /// startup does not.
    started_with: Mutex<Option<(Option<String>, Option<String>)>>,
    spool: Arc<ProviderRelaySpool>,
    callback: Mutex<Option<EventCallback>>,
    last_activity: Mutex<Instant>,
    /// True once a child process for this session received injected credential
    /// environment variables and relies on its in-memory redaction snapshot.
    has_redaction_snapshot: AtomicBool,
    /// Set to true when `stop_session` removes this entry so an in-flight
    /// Sidekick prepass cannot subsequently respawn the Lead driver.
    stopped: AtomicBool,
    /// Active Sidekick prepass cancellation tokens for this session (signalled by
    /// `cancel_turn`, `cancel_pending_writes`, and `stop_session`). Stored as a
    /// `Vec` so overlapping prepasses never overwrite each other.
    active_sidekick_cancels: Mutex<Vec<Arc<AtomicBool>>>,
    /// Active Sidekick prepass provider drivers for this session so
    /// `cancel_entry_pending_writes` cancels every overlapping prepass before
    /// acquiring the delivery-lock fence.
    active_sidekick_drivers: Mutex<Vec<Arc<dyn StructuredProvider>>>,
    /// Immutable ephemeral lent grant identity `(provider, grant_id)` bound to this
    /// session entry at creation time. Transitions across grants (or between ordinary
    /// and lent sessions) always construct a fresh `StructuredSessionEntry`, guaranteeing
    /// that `lent_grant` and `config` can never diverge and stale retirements for an old
    /// grant can never terminate a replacement grant's session.
    lent_grant: Option<(String, String)>,
    /// Monotonic identifier unique to this entry instance.
    instance_id: u64,
    /// Set atomically when a non-prewarm foreground start claims or creates this
    /// entry so a racing prewarm teardown can never terminate an adopted driver.
    adopted_by_foreground: AtomicBool,
}

type StartGate = Arc<(Mutex<bool>, Condvar)>;

/// Unified pure-Rust structured chat engine orchestrator.
pub struct StructuredChatEngine {
    codex_pool: Arc<CodexServerPool<SharedCodexServer>>,
    claude_prewarm: Arc<ClaudePrewarmPool<ClaudeStandbyProcess>>,
    requests: Arc<RuntimeRequestStore>,
    command_outputs: Arc<CommandOutputHub>,
    secret_handles: Arc<ApprovedSecretHandleStore>,
    sidekick: Arc<sidekick::SidekickCoordinator>,
    sidekick_event_callback: Mutex<Option<SidekickEventCallback>>,
    sidekick_settings_override: Mutex<Option<sidekick::DualModelLoadoutSettings>>,
    sidekick_options_override: Mutex<Option<sidekick::SidekickExecutionOptions>>,
    sessions: Mutex<HashMap<String, Arc<StructuredSessionEntry>>>,
    next_instance_id: AtomicU64,
    /// Tracks structured sessions launched with an ephemeral lent grant
    /// `tab_key -> (session_id, tab_id, provider, grant_id)` so revocation,
    /// replacement, or expiration retires ONLY sessions still bound to that exact grant.
    lent_grants: Mutex<HashMap<String, (String, String, String, String)>>,
    /// Per-tab in-flight start gates so background pre-warming and foreground
    /// prompt sends coalesce instead of spawning duplicate child processes.
    starting: Mutex<HashMap<String, StartGate>>,
    #[cfg(unix)]
    draining: Mutex<Vec<crate::structured_chat::provider::DrainOnlyHandle>>,
    /// Set while handover preparation has quiesced new launches and frozen
    /// live readers so no new session can spawn until thaw or `exec()`.
    handover_frozen: AtomicBool,
    shutting_down: AtomicBool,
    prewarm_started: AtomicBool,
}

impl Default for StructuredChatEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl StructuredChatEngine {
    pub fn new() -> Self {
        Self::with_secret_handles(Arc::new(ApprovedSecretHandleStore::new()))
    }

    pub fn with_secret_handles(secret_handles: Arc<ApprovedSecretHandleStore>) -> Self {
        Self {
            codex_pool: Arc::new(CodexServerPool::new(
                DEFAULT_CODEX_POOL_MAX_SERVERS,
                DEFAULT_CODEX_POOL_IDLE_TTL,
            )),
            claude_prewarm: Arc::new(ClaudePrewarmPool::new(
                DEFAULT_CLAUDE_PREWARM_MAX_SLOTS,
                DEFAULT_CLAUDE_PREWARM_IDLE_TTL,
            )),
            requests: Arc::new(RuntimeRequestStore::new()),
            command_outputs: Arc::new(CommandOutputHub::default()),
            secret_handles,
            sidekick: Arc::new(sidekick::SidekickCoordinator::default()),
            sidekick_event_callback: Mutex::new(None),
            sidekick_settings_override: Mutex::new(None),
            sidekick_options_override: Mutex::new(None),
            sessions: Mutex::new(HashMap::new()),
            next_instance_id: AtomicU64::new(1),
            lent_grants: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashMap::new()),
            #[cfg(unix)]
            draining: Mutex::new(Vec::new()),
            handover_frozen: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            prewarm_started: AtomicBool::new(false),
        }
    }

    pub fn secret_handles(&self) -> &Arc<ApprovedSecretHandleStore> {
        &self.secret_handles
    }

    /// Verify that if `(session_id, tab_id)` is bound to a lent grant, it is still active.
    fn ensure_lent_grant_valid(&self, session_id: &str, tab_id: &str) -> anyhow::Result<()> {
        let key = tab_key(session_id, tab_id);
        let entry_binding = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .and_then(|e| e.lent_grant.clone());
        if let Some((provider, grant_id)) = entry_binding {
            if !crate::remote::auth_relay::is_lent_grant_active(&provider, &grant_id) {
                self.stop_session_if_lent_grant(session_id, tab_id, &provider, &grant_id);
                anyhow::bail!(
                    "Temporary lent credential for {provider} has expired or been revoked. Sign in again to continue."
                );
            }
            return Ok(());
        }
        let binding = self
            .lent_grants
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned();
        if let Some((_sid, _tid, provider, grant_id)) = binding {
            if !crate::remote::auth_relay::is_lent_grant_active(&provider, &grant_id) {
                self.stop_session_if_lent_grant(session_id, tab_id, &provider, &grant_id);
                anyhow::bail!(
                    "Temporary lent credential for {provider} has expired or been revoked. Sign in again to continue."
                );
            }
        }
        Ok(())
    }

    /// Return whether the currently registered entry for `(session_id, tab_id)`
    /// has `instance_id` AND has already been claimed by a foreground launch.
    pub fn is_adopted_by_foreground(
        &self,
        session_id: &str,
        tab_id: &str,
        instance_id: u64,
    ) -> bool {
        let key = tab_key(session_id, tab_id);
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .is_some_and(|e| {
                e.instance_id == instance_id && e.adopted_by_foreground.load(Ordering::SeqCst)
            })
    }

    /// Stop a prewarmed entry ONLY if it still has `instance_id` AND has NOT been
    /// adopted by a concurrent foreground launch (atomic under `self.sessions` lock).
    pub fn stop_prewarm_if_unadopted(&self, session_id: &str, tab_id: &str, instance_id: u64) {
        let key = tab_key(session_id, tab_id);
        let removed_entry = {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if map.get(&key).is_some_and(|e| {
                e.instance_id == instance_id && !e.adopted_by_foreground.load(Ordering::SeqCst)
            }) {
                map.remove(&key)
            } else {
                None
            }
        };
        if let Some(entry) = removed_entry {
            if let Some((ref provider, ref gid)) = entry.lent_grant {
                let mut lg_map = self.lent_grants.lock().unwrap_or_else(|e| e.into_inner());
                if lg_map
                    .get(&key)
                    .is_some_and(|(_, _, p, g)| p == provider && g == gid)
                {
                    lg_map.remove(&key);
                }
            }
            let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
            let _ = self
                .requests
                .cancel_session(&key, "session_stopped", now_ms);
            self.sidekick.reset_session(&key);
            for cancel_flag in entry
                .active_sidekick_cancels
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
            {
                cancel_flag.store(true, Ordering::SeqCst);
            }
            let driver = {
                let mut guard = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
                entry.stopped.store(true, Ordering::SeqCst);
                *entry.callback.lock().unwrap_or_else(|e| e.into_inner()) = None;
                guard.take()
            };
            if let Some(driver) = driver {
                let _ = driver.close();
            }
            self.secret_handles.revoke_for_tab(session_id, tab_id);
        }
    }

    /// Compare-and-swap stop by entry instance ID: stops `(session_id, tab_id)` ONLY
    /// if the currently registered entry still has `instance_id`, so a cancelled
    /// startup or queued dispatch can never terminate a newer replacement session.
    pub fn stop_session_if_instance(&self, session_id: &str, tab_id: &str, instance_id: u64) {
        let key = tab_key(session_id, tab_id);
        let matching = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .filter(|e| e.instance_id == instance_id)
            .cloned();
        if let Some(entry) = &matching {
            Self::cancel_entry_pending_writes(entry);
        }
        let removed_entry = {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if map.get(&key).is_some_and(|e| e.instance_id == instance_id) {
                map.remove(&key)
            } else {
                None
            }
        };
        if let Some(entry) = removed_entry {
            if let Some((ref provider, ref gid)) = entry.lent_grant {
                let mut lg_map = self.lent_grants.lock().unwrap_or_else(|e| e.into_inner());
                if lg_map
                    .get(&key)
                    .is_some_and(|(_, _, p, g)| p == provider && g == gid)
                {
                    lg_map.remove(&key);
                }
            }
            let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
            let _ = self
                .requests
                .cancel_session(&key, "session_stopped", now_ms);
            self.sidekick.reset_session(&key);
            for cancel_flag in entry
                .active_sidekick_cancels
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
            {
                cancel_flag.store(true, Ordering::SeqCst);
            }
            let driver = {
                let mut guard = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
                entry.stopped.store(true, Ordering::SeqCst);
                *entry.callback.lock().unwrap_or_else(|e| e.into_inner()) = None;
                guard.take()
            };
            if let Some(driver) = driver {
                let _ = driver.close();
            }
            self.secret_handles.revoke_for_tab(session_id, tab_id);
        }
    }

    /// Whether `request_id` is still `Pending` in [`RuntimeRequestStore`].
    /// Used by late structured event callbacks so a request cancelled by grant
    /// retirement or Stop is never reinserted into `TabRuntime.pending`.
    pub fn is_request_open(&self, request_id: &str) -> bool {
        self.requests.get(request_id).is_some_and(|r| {
            matches!(
                r.status,
                crate::structured_chat::runtime_request::RuntimeRequestStatus::Pending
            )
        })
    }

    /// Return the monotonic entry instance ID of the currently registered live
    /// session for `(session_id, tab_id)`, if any.
    pub fn current_instance_id(&self, session_id: &str, tab_id: &str) -> Option<u64> {
        let key = tab_key(session_id, tab_id);
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .filter(|e| !e.stopped.load(Ordering::SeqCst))
            .map(|e| e.instance_id)
    }

    /// Compare-and-swap stop: stops `(session_id, tab_id)` ONLY if the currently
    /// registered entry is still bound to `(provider, grant_id)`, so a delayed
    /// retirement for an older grant can never terminate a replacement grant's session.
    fn stop_session_if_lent_grant(
        &self,
        session_id: &str,
        tab_id: &str,
        provider: &str,
        grant_id: &str,
    ) {
        let key = tab_key(session_id, tab_id);
        {
            let mut lg_map = self.lent_grants.lock().unwrap_or_else(|e| e.into_inner());
            if lg_map
                .get(&key)
                .is_some_and(|(_, _, p, gid)| p == provider && gid == grant_id)
            {
                lg_map.remove(&key);
            }
        }
        let matching = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .filter(|e| {
                e.lent_grant
                    .as_ref()
                    .is_some_and(|(p, gid)| p == provider && gid == grant_id)
            })
            .cloned();
        if let Some(entry) = &matching {
            Self::cancel_entry_pending_writes(entry);
        }
        let removed_entry = {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let matches = map.get(&key).is_some_and(|e| {
                e.lent_grant
                    .as_ref()
                    .is_some_and(|(p, gid)| p == provider && gid == grant_id)
            });
            if matches {
                map.remove(&key)
            } else {
                None
            }
        };
        if let Some(entry) = removed_entry {
            let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
            let _ = self
                .requests
                .cancel_session(&key, "lent_grant_retired", now_ms);
            self.sidekick.reset_session(&key);
            for cancel_flag in entry
                .active_sidekick_cancels
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
            {
                cancel_flag.store(true, Ordering::SeqCst);
            }
            let driver = {
                let mut guard = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
                entry.stopped.store(true, Ordering::SeqCst);
                *entry.callback.lock().unwrap_or_else(|e| e.into_inner()) = None;
                guard.take()
            };
            if let Some(driver) = driver {
                let _ = driver.close();
            }
            self.secret_handles.revoke_for_tab(session_id, tab_id);
        }
    }

    /// Cancel any in-flight guarded stdin writes for all live sessions bound to
    /// `(provider, grant_id)` and wait on the delivery-lock fence without removing
    /// the session entries yet. Called before `TabRuntime` teardown so no driver
    /// can deliver during retirement and no queued dispatcher can observe a removed
    /// driver before `TabRuntime` advances `stop_rev`.
    pub fn cancel_pending_writes_for_lent_grant(&self, provider: &str, grant_id: &str) {
        let entries: Vec<Arc<StructuredSessionEntry>> = {
            let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            sessions
                .values()
                .filter(|entry| {
                    entry
                        .lent_grant
                        .as_ref()
                        .is_some_and(|(p, gid)| p == provider && gid == grant_id)
                })
                .cloned()
                .collect()
        };
        for entry in entries {
            Self::cancel_entry_pending_writes(&entry);
        }
        drop(crate::store::workstreams::lock_in_proc_delivery());
    }

    /// Immediately stop and remove ONLY structured sessions still bound to
    /// `(provider, grant_id)` (never clobbering replacement grants) and selectively
    /// retire any pooled Codex servers tagged with that grant.
    pub fn retire_lent_grant(&self, provider: &str, grant_id: &str) {
        let mut doomed_sessions: Vec<(String, String)> = Vec::new();
        {
            let mut map = self.lent_grants.lock().unwrap_or_else(|e| e.into_inner());
            let keys_to_remove: Vec<String> = map
                .iter()
                .filter(|(_, (_, _, p, gid))| p == provider && gid == grant_id)
                .map(|(k, _)| k.clone())
                .collect();
            for k in keys_to_remove {
                if let Some((sid, tid, _, _)) = map.remove(&k) {
                    doomed_sessions.push((sid, tid));
                }
            }
        }
        // Also scan live session entries directly in case retirement raced during startup.
        {
            let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            for entry in sessions.values() {
                if let Some((ref p, ref gid)) = entry.lent_grant {
                    if p == provider && gid == grant_id {
                        let cfg = entry.config.lock().unwrap_or_else(|e| e.into_inner());
                        let pair = (cfg.session_id.clone(), cfg.tab_id.clone());
                        if !doomed_sessions.contains(&pair) {
                            doomed_sessions.push(pair);
                        }
                    }
                }
            }
        }
        for (sid, tid) in doomed_sessions {
            self.stop_session_if_lent_grant(&sid, &tid, provider, grant_id);
        }
        if provider == "codex" {
            for srv in self.codex_pool.drain_lent_grant(provider, grant_id) {
                srv.retire_sync(Duration::from_millis(200));
            }
        }
        if provider == "claude" {
            let _ = self.claude_prewarm.cancel_all();
        }
    }

    pub fn sidekick(&self) -> &Arc<sidekick::SidekickCoordinator> {
        &self.sidekick
    }

    /// Register an optional in-process listener for completed Sidekick delegation events.
    pub fn set_sidekick_event_callback(&self, callback: Option<SidekickEventCallback>) {
        *self
            .sidekick_event_callback
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = callback;
    }

    /// Override the dual-model loadout settings read by `send_prompt` (primarily for tests).
    pub fn set_sidekick_settings_override(
        &self,
        settings: Option<sidekick::DualModelLoadoutSettings>,
    ) {
        *self
            .sidekick_settings_override
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = settings;
    }

    /// Override isolated Sidekick execution options (timeout / binary path, primarily for tests).
    pub fn set_sidekick_execution_options_override(
        &self,
        options: Option<sidekick::SidekickExecutionOptions>,
    ) {
        *self
            .sidekick_options_override
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = options;
    }

    fn resolve_sidekick_settings(&self) -> sidekick::DualModelLoadoutSettings {
        if let Some(override_settings) = self
            .sidekick_settings_override
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return override_settings;
        }
        #[cfg(test)]
        {
            sidekick::DualModelLoadoutSettings::default()
        }
        #[cfg(not(test))]
        {
            crate::store::settings::load_arc()
                .dual_model_loadouts
                .clone()
        }
    }

    fn resolve_sidekick_execution_options(&self) -> sidekick::SidekickExecutionOptions {
        self.sidekick_options_override
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or_default()
    }

    /// Plan an isolated Lead + Sidekick delegation turn using the active
    /// dual-model loadout settings.
    pub fn plan_sidekick_delegation(
        &self,
        task_kind: sidekick::DelegationTaskKind,
        prompt: &str,
        workspace_dir: Option<&str>,
        settings: &sidekick::DualModelLoadoutSettings,
    ) -> sidekick::SidekickExecutionPlan {
        self.sidekick
            .plan_delegation(task_kind, prompt, workspace_dir, settings)
    }

    /// Execute an isolated Sidekick subtask when `settings.enabled` is true and
    /// [`sidekick::classify_delegation_task`] routes `task_kind` to `Sidekick`.
    ///
    /// Guarantees:
    /// - Acquires a RAII [`sidekick::SidekickTurnPermit`] via `self.sidekick.try_acquire(...)`
    ///   and holds it until completion or teardown.
    /// - Enforces read-only `"plan"` permission mode whenever `read_only_sidekick == true`
    ///   and automatically denies any unexpected interactive approval requests.
    /// - Bounds execution with `options.timeout`, cancels on timeout, and synchronously
    ///   reaps the isolated Sidekick driver on exit.
    /// - Compacts raw output through [`sidekick::compact_sidekick_output`], records telemetry
    ///   via `self.sidekick.record_completion(...)`, and emits `"sidekick_delegation_completed"`
    ///   with zero `session_id` or secret cleartext logging.
    #[allow(clippy::too_many_arguments)]
    pub fn execute_sidekick_subtask(
        &self,
        session_id: &str,
        tab_id: &str,
        task_kind: sidekick::DelegationTaskKind,
        prompt: &str,
        cwd: PathBuf,
        settings: &sidekick::DualModelLoadoutSettings,
        options: sidekick::SidekickExecutionOptions,
    ) -> anyhow::Result<sidekick::SidekickExecutionOutcome> {
        self.execute_sidekick_subtask_with_cancel(
            session_id, tab_id, task_kind, prompt, cwd, settings, options, None, None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_sidekick_subtask_with_cancel(
        &self,
        session_id: &str,
        tab_id: &str,
        task_kind: sidekick::DelegationTaskKind,
        prompt: &str,
        cwd: PathBuf,
        settings: &sidekick::DualModelLoadoutSettings,
        options: sidekick::SidekickExecutionOptions,
        external_cancel: Option<Arc<AtomicBool>>,
        owner_entry: Option<Arc<StructuredSessionEntry>>,
    ) -> anyhow::Result<sidekick::SidekickExecutionOutcome> {
        let workspace_str = cwd.to_string_lossy().to_string();
        let plan =
            self.sidekick
                .plan_delegation(task_kind, prompt, Some(&workspace_str), settings);
        let session_key = tab_key(session_id, tab_id);

        if plan.decision.route != sidekick::DelegationRoute::Sidekick {
            if settings.enabled {
                self.sidekick.record_lead_turn(Some(&session_key));
                sidekick::record_desktop_lead_turn(Some(&session_key));
            }
            return Ok(sidekick::SidekickExecutionOutcome {
                plan,
                delegation: None,
            });
        }

        if self.shutting_down.load(Ordering::Acquire) {
            anyhow::bail!("structured chat engine is shutting down");
        }
        if self.handover_frozen.load(Ordering::SeqCst) {
            anyhow::bail!("structured chat engine is frozen for handover");
        }

        // Hold the RAII concurrency + session-turn permit for the full turn lifetime.
        let permit = self
            .sidekick
            .try_acquire(&session_key, plan.max_sidekick_turns)
            .map_err(|err| anyhow::anyhow!("{err}"))?;
        let turn_number = permit.turn_number();

        let sidekick_cfg = sidekick::build_sidekick_session_config(
            &plan,
            session_id,
            tab_id,
            cwd,
            turn_number,
            options.binary_override,
        );

        #[derive(Default)]
        struct SidekickTurnCollector {
            streamed_text: String,
            assistant_messages: Vec<String>,
            final_text: Option<String>,
            tool_outputs: Vec<String>,
            pending_denials: Vec<String>,
            done: bool,
            failed_message: Option<String>,
        }

        impl SidekickTurnCollector {
            fn assemble_raw_output(&self) -> String {
                let primary = if let Some(final_text) = self
                    .final_text
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    final_text.to_string()
                } else if !self.assistant_messages.is_empty() {
                    self.assistant_messages.join("\n")
                } else {
                    self.streamed_text.trim().to_string()
                };

                if self.tool_outputs.is_empty() {
                    return primary;
                }
                if primary.is_empty() {
                    return self.tool_outputs.join("\n");
                }
                format!("{primary}\n{}", self.tool_outputs.join("\n"))
            }
        }

        let collector = Arc::new((Mutex::new(SidekickTurnCollector::default()), Condvar::new()));
        let event_collector = Arc::clone(&collector);
        let event_scrub = Arc::clone(&self.secret_handles);
        let on_event = move |mut ev: StructuredEvent| {
            let now_ms = current_unix_ms();
            event_scrub.scrub_structured_event(&mut ev, &[], now_ms);
            let (lock, cvar) = &*event_collector;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            match ev {
                StructuredEvent::TokenDelta { text, .. } => {
                    state.streamed_text.push_str(&text);
                }
                StructuredEvent::AssistantMessage { text, .. } => {
                    if !text.trim().is_empty() {
                        state.assistant_messages.push(text);
                    }
                }
                StructuredEvent::ToolResult { output, .. } => {
                    if !output.trim().is_empty() {
                        state.tool_outputs.push(output);
                    }
                }
                StructuredEvent::RuntimeRequest { request } => {
                    state.pending_denials.push(request.request_id);
                    cvar.notify_all();
                }
                StructuredEvent::TurnCompleted {
                    final_text, status, ..
                } => {
                    if let Some(text) = final_text.filter(|t| !t.trim().is_empty()) {
                        state.final_text = Some(text);
                    }
                    if status == StructuredTurnStatus::Failed && state.failed_message.is_none() {
                        state.failed_message = Some("sidekick turn failed".to_string());
                    }
                    state.done = true;
                    cvar.notify_all();
                }
                StructuredEvent::TurnFailed { message, .. }
                | StructuredEvent::AuthRequired { message, .. } => {
                    state.failed_message = Some(message);
                    state.done = true;
                    cvar.notify_all();
                }
                StructuredEvent::ProviderExited { code, stderr } => {
                    if code.is_some_and(|c| c != 0) && state.failed_message.is_none() {
                        state.failed_message = Some(exit_reason(code, &stderr));
                    }
                    state.done = true;
                    cvar.notify_all();
                }
                _ => {}
            }
        };

        let exit_collector = Arc::clone(&collector);
        let exit_scrub = Arc::clone(&self.secret_handles);
        let on_exit = move |code: Option<i32>, stderr: String| {
            let now_ms = current_unix_ms();
            let scrubbed_stderr = exit_scrub.scrub_text(&stderr, &[], now_ms).scrubbed_text;
            let (lock, cvar) = &*exit_collector;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            if code.is_some_and(|c| c != 0) && state.failed_message.is_none() {
                state.failed_message = Some(exit_reason(code, &scrubbed_stderr));
            }
            state.done = true;
            cvar.notify_all();
        };

        let is_externally_cancelled = || {
            self.shutting_down.load(Ordering::Acquire)
                || external_cancel
                    .as_ref()
                    .is_some_and(|flag| flag.load(Ordering::SeqCst))
                || owner_entry
                    .as_ref()
                    .is_some_and(|entry| entry.stopped.load(Ordering::SeqCst))
        };
        if is_externally_cancelled() {
            anyhow::bail!("sidekick prepass cancelled before spawn");
        }

        let started_at = Instant::now();
        let driver = self.spawn_isolated_sidekick_driver(&sidekick_cfg, on_event, on_exit)?;

        struct SidekickDriverGuard {
            driver: Arc<dyn StructuredProvider>,
            owner_entry: Option<Arc<StructuredSessionEntry>>,
        }
        impl Drop for SidekickDriverGuard {
            fn drop(&mut self) {
                if let Some(entry) = &self.owner_entry {
                    let mut list = entry
                        .active_sidekick_drivers
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    list.retain(|d| !Arc::ptr_eq(d, &self.driver));
                }
                let _ = self.driver.close_sync(Duration::from_millis(250));
            }
        }
        let driver_guard = SidekickDriverGuard {
            driver: Arc::clone(&driver),
            owner_entry: owner_entry.clone(),
        };
        if let Some(entry) = &owner_entry {
            let mut list = entry
                .active_sidekick_drivers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if is_externally_cancelled() {
                anyhow::bail!("sidekick prepass cancelled before prompt delivery");
            }
            list.push(Arc::clone(&driver));
        } else if is_externally_cancelled() {
            anyhow::bail!("sidekick prepass cancelled before prompt delivery");
        }

        let wire_prompt = if plan.system_framing.is_empty() {
            plan.prompt_envelope.clone()
        } else {
            format!("{}\n\n{}", plan.system_framing, plan.prompt_envelope)
        };
        driver.send_prompt(&wire_prompt)?;

        let deadline = Instant::now() + options.timeout;
        let mut timed_out = false;
        let mut cancelled_by_shutdown = false;
        loop {
            let to_deny: Vec<String> = {
                let (lock, cvar) = &*collector;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                if !state.pending_denials.is_empty() {
                    std::mem::take(&mut state.pending_denials)
                } else if state.done {
                    break;
                } else if self.shutting_down.load(Ordering::Acquire)
                    || external_cancel
                        .as_ref()
                        .is_some_and(|flag| flag.load(Ordering::SeqCst))
                {
                    cancelled_by_shutdown = true;
                    break;
                } else {
                    let now = Instant::now();
                    if now >= deadline {
                        timed_out = true;
                        break;
                    }
                    let wait_for = deadline
                        .saturating_duration_since(now)
                        .min(Duration::from_millis(250));
                    let (mut next_state, _) = cvar
                        .wait_timeout(state, wait_for)
                        .unwrap_or_else(|e| e.into_inner());
                    std::mem::take(&mut next_state.pending_denials)
                }
            };
            for req_id in to_deny {
                let _ = driver.respond_request(
                    &req_id,
                    &RuntimeRequestResolution::Deny {
                        message: Some(
                            "Isolated Sidekick turn cannot request interactive approvals or mutations"
                                .to_string(),
                        ),
                    },
                );
            }
        }

        if timed_out {
            let _ = driver.cancel_turn();
            drop(driver_guard);
            drop(permit);
            anyhow::bail!(
                "isolated sidekick turn timed out after {}ms",
                options.timeout.as_millis()
            );
        }
        if cancelled_by_shutdown {
            let _ = driver.cancel_turn();
            drop(driver_guard);
            drop(permit);
            anyhow::bail!("isolated sidekick turn cancelled during shutdown");
        }

        // Explicitly close and reap the isolated Sidekick driver before finalizing.
        drop(driver_guard);

        let (raw_output, failed_message) = {
            let (lock, _) = &*collector;
            let state = lock.lock().unwrap_or_else(|e| e.into_inner());
            (state.assemble_raw_output(), state.failed_message.clone())
        };

        if raw_output.trim().is_empty() {
            drop(permit);
            if let Some(message) = failed_message {
                anyhow::bail!("isolated sidekick turn failed: {message}");
            }
            anyhow::bail!("isolated sidekick turn returned empty output");
        }

        let raw_chars = raw_output.chars().count();
        let compacted =
            self.sidekick
                .record_completion(Some(&session_key), &raw_output, plan.max_summary_chars);
        let summary_chars = compacted.summary.chars().count();
        sidekick::record_desktop_delegated_turn(
            Some(&session_key),
            compacted.raw_bytes,
            compacted.summary_bytes,
            raw_chars,
            summary_chars,
        );

        let findings = sidekick::extract_sidekick_findings(&compacted.summary, 6);
        let summary_headline = sidekick::format_sidekick_headline(
            plan.decision.effective_task_kind,
            compacted.summary_bytes,
            compacted.preserved_citations,
        );
        let duration_ms = started_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let event = sidekick::SidekickDelegationCompletedEvent {
            tab_id: tab_id.to_string(),
            profile_id: plan.profile_id.clone(),
            profile_name: plan.profile_name.clone(),
            task_kind: plan.decision.effective_task_kind,
            sidekick_harness: plan.sidekick.harness.clone(),
            sidekick_model: plan.sidekick.model.clone(),
            sidekick_route_provider: plan.sidekick.route_provider.clone(),
            turn_number,
            read_only_enforced: plan.read_only_enforced,
            summary_headline,
            raw_tokens: sidekick::estimate_tokens_from_chars(raw_chars),
            summary_tokens: sidekick::estimate_tokens_from_chars(summary_chars),
            duration_ms,
            findings,
            stats: self.sidekick.stats(),
            compacted,
        };

        if let Some(cb) = self
            .sidekick_event_callback
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            cb(&event);
        }
        sidekick::emit_sidekick_delegation_completed(&event);

        drop(permit);
        Ok(sidekick::SidekickExecutionOutcome {
            plan,
            delegation: Some(event),
        })
    }

    fn spawn_isolated_sidekick_driver(
        &self,
        config: &StructuredSessionConfig,
        on_event: impl Fn(StructuredEvent) + Send + Sync + 'static,
        on_exit: impl FnOnce(Option<i32>, String) + Send + 'static,
    ) -> anyhow::Result<Arc<dyn StructuredProvider>> {
        match &config.provider {
            ProviderKind::Claude => {
                let cmd = build_claude_command(config);
                let driver =
                    ClaudeStdioDriver::spawn_with_command(config, cmd, on_event, on_exit)?;
                Ok(Arc::new(driver))
            }
            ProviderKind::Codex => {
                drop(on_exit);
                let cmd = build_codex_app_server_command(config);
                let driver = PooledCodexDriver::open_dedicated(
                    Arc::clone(&self.codex_pool),
                    config,
                    cmd,
                    on_event,
                )?;
                Ok(Arc::new(driver))
            }
            ProviderKind::ClaudeCloud => {
                drop(on_exit);
                let driver = ClaudeCloudDriver::new(config.clone(), on_event)?;
                Ok(Arc::new(driver))
            }
            ProviderKind::CodexCloud => {
                drop(on_exit);
                let driver = CodexCloudDriver::new(config.clone(), on_event)?;
                Ok(Arc::new(driver))
            }
            ProviderKind::Pi => {
                let cmd = build_pi_command(config);
                let driver = PiRpcDriver::spawn_with_command(config, cmd, on_event, on_exit)?;
                Ok(Arc::new(driver))
            }
            _ => {
                let cmd = build_acp_command(config);
                let driver = AcpStdioDriver::spawn_with_command(config, cmd, on_event, on_exit)?;
                Ok(Arc::new(driver))
            }
        }
    }

    fn maybe_run_sidekick_prepass<'a>(
        &self,
        session_id: &str,
        tab_id: &str,
        prompt: &'a str,
        entry: &Arc<StructuredSessionEntry>,
    ) -> anyhow::Result<Cow<'a, str>> {
        let settings = self.resolve_sidekick_settings();
        if !settings.enabled {
            return Ok(Cow::Borrowed(prompt));
        }
        let task_kind = sidekick::infer_delegation_task_kind(prompt);
        let decision = sidekick::classify_delegation_task(task_kind, prompt, &settings);
        if decision.route != sidekick::DelegationRoute::Sidekick {
            let key = tab_key(session_id, tab_id);
            self.sidekick.record_lead_turn(Some(&key));
            sidekick::record_desktop_lead_turn(Some(&key));
            return Ok(Cow::Borrowed(prompt));
        }
        let cwd = entry
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cwd
            .clone();
        let options = self.resolve_sidekick_execution_options();
        let cancel_flag = Arc::new(AtomicBool::new(false));
        entry
            .active_sidekick_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(Arc::clone(&cancel_flag));
        struct ActiveSidekickCancelGuard<'g> {
            entry: &'g Arc<StructuredSessionEntry>,
            flag: Arc<AtomicBool>,
        }
        impl Drop for ActiveSidekickCancelGuard<'_> {
            fn drop(&mut self) {
                self.entry
                    .active_sidekick_cancels
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .retain(|f| !Arc::ptr_eq(f, &self.flag));
            }
        }
        let _cancel_guard = ActiveSidekickCancelGuard {
            entry,
            flag: Arc::clone(&cancel_flag),
        };
        if entry.stopped.load(Ordering::SeqCst) {
            anyhow::bail!("structured session stopped before sidekick prepass");
        }

        match self.execute_sidekick_subtask_with_cancel(
            session_id,
            tab_id,
            task_kind,
            prompt,
            cwd,
            &settings,
            options,
            Some(Arc::clone(&cancel_flag)),
            Some(Arc::clone(entry)),
        ) {
            Ok(outcome) => {
                if cancel_flag.load(Ordering::SeqCst) || entry.stopped.load(Ordering::SeqCst) {
                    anyhow::bail!("turn cancelled during sidekick prepass");
                }
                if let Some(delegation) = outcome.delegation {
                    Ok(Cow::Owned(sidekick::format_lead_handoff_prompt(prompt, &delegation)))
                } else {
                    Ok(Cow::Borrowed(prompt))
                }
            }
            Err(_) => {
                if cancel_flag.load(Ordering::SeqCst) || entry.stopped.load(Ordering::SeqCst) {
                    anyhow::bail!("turn cancelled during sidekick prepass");
                }
                let key = tab_key(session_id, tab_id);
                self.sidekick.record_lead_turn(Some(&key));
                sidekick::record_desktop_lead_turn(Some(&key));
                Ok(Cow::Borrowed(prompt))
            }
        }
    }

    /// Return global Lead + Sidekick token/quota savings telemetry.
    pub fn sidekick_stats(&self) -> sidekick::SidekickSavingsSnapshot {
        self.sidekick.stats()
    }

    pub fn codex_pool(&self) -> &Arc<CodexServerPool<SharedCodexServer>> {
        &self.codex_pool
    }

    pub fn claude_prewarm(&self) -> &Arc<ClaudePrewarmPool<ClaudeStandbyProcess>> {
        &self.claude_prewarm
    }

    /// Pre-warm a standby Claude Code `stream-json` process for a new-chat
    /// draft matching `config`, completing the `initialize` handshake before
    /// the user hits Enter.
    pub fn prewarm_claude_standby(
        &self,
        config: &StructuredSessionConfig,
    ) -> anyhow::Result<PrewarmOutcome> {
        if self.shutting_down.load(Ordering::Acquire) || self.handover_frozen.load(Ordering::SeqCst)
        {
            return Ok(PrewarmOutcome::SkippedShutdown);
        }
        if config.provider != ProviderKind::Claude || config.provider_session_id.is_some() {
            anyhow::bail!("standby pre-warm is only supported for new Claude sessions");
        }
        let key = claude_prewarm_key_for_config(config);
        let outcome = self.claude_prewarm.prewarm_with(key, || {
            ClaudeStandbyProcess::spawn(config, DEFAULT_CLAUDE_PREWARM_INIT_TIMEOUT)
        })?;
        if self.shutting_down.load(Ordering::Acquire) {
            self.claude_prewarm
                .shutdown_sync(Duration::from_millis(200));
            return Ok(PrewarmOutcome::SkippedShutdown);
        }
        Ok(outcome)
    }

    /// Cancel a specific standby Claude process (when `key` is `Some`) or all
    /// parked standby processes (when `key` is `None`).
    pub fn cancel_claude_prewarm(&self, key: Option<&ClaudePrewarmKey>) -> usize {
        match key {
            Some(k) => usize::from(self.claude_prewarm.cancel(k)),
            None => self.claude_prewarm.cancel_all(),
        }
    }

    pub fn claude_prewarm_stats(&self) -> ClaudePrewarmStats {
        self.claude_prewarm.stats()
    }

    pub fn requests(&self) -> &Arc<RuntimeRequestStore> {
        &self.requests
    }

    pub fn command_outputs(&self) -> &Arc<CommandOutputHub> {
        &self.command_outputs
    }

    /// Pre-warm a single idle `codex app-server` in the shared pool for
    /// `config` so the next Codex tab claims an already-booted, initialized
    /// process in sub-millisecond time.
    pub fn prewarm_codex_server(&self, config: &StructuredSessionConfig) -> anyhow::Result<bool> {
        if self.shutting_down.load(Ordering::Acquire) || self.handover_frozen.load(Ordering::SeqCst)
        {
            return Ok(false);
        }
        let key = crate::structured_chat::codex_pool::CodexPoolKey::from_config(config);
        let (spawned, evicted) = self.codex_pool.prewarm_at(
            key,
            Instant::now(),
            |srv| srv.is_alive(),
            || SharedCodexServer::spawn(config),
        )?;
        for old in evicted {
            old.retire();
        }
        if self.shutting_down.load(Ordering::Acquire) {
            for srv in self.codex_pool.drain_all() {
                srv.retire_sync(Duration::from_millis(200));
            }
            return Ok(false);
        }
        Ok(spawned)
    }

    /// Prime the Codex CLI in the background at app/runtime startup when Codex
    /// is already installed and authenticated, so the first Codex tab does not
    /// pay the one-time executable assessment and cold page cache.
    ///
    /// This deliberately does not park a pooled `codex app-server`: a pooled
    /// server keeps the environment it was spawned with for every thread it
    /// hosts, and a startup server has no tab identity (no session/tab id,
    /// control or hook token, ports or TerminalX home). Its pool key could never
    /// match a real tab's key, so it would only hold a process until the idle
    /// TTL. Tabs warm their own identity-scoped server through
    /// [`Self::start_session`] / [`Self::prewarm_codex_server`].
    /// Safe to call multiple times (idempotent); skipped during shutdown.
    pub fn prewarm_defaults_async(self: &Arc<Self>) {
        if self.shutting_down.load(Ordering::Acquire)
            || self.prewarm_started.swap(true, Ordering::AcqRel)
        {
            return;
        }
        let engine = Arc::clone(self);
        let _ = std::thread::Builder::new()
            .name("tx-structured-prewarm".into())
            .spawn(move || {
                engine.prime_default_codex_if_authenticated();
            });
    }

    fn prime_default_codex_if_authenticated(&self) {
        if self.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let Some(binary) = crate::binpath::resolve("codex") else {
            return;
        };
        let has_user_auth = crate::harness::codex::home::user_root()
            .is_some_and(|dir| dir.join("auth.json").is_file());
        let has_managed_auth = crate::store::root()
            .ok()
            .is_some_and(|root| root.join("codex").join("auth.json").is_file());
        let has_saved_key = crate::agent_keys::uses_saved_key("codex");
        if !has_user_auth && !has_managed_auth && !has_saved_key {
            return;
        }
        let mut cmd = crate::binpath::command_for(&binary);
        cmd.arg("--version")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        crate::structured_chat::provider::apply_login_path(
            &mut cmd,
            &binary,
            &std::collections::BTreeMap::new(),
        );
        if let Err(err) = cmd.status() {
            log::debug!("codex startup priming skipped: {err:#}");
        }
    }

    /// Start (or attach to an already-live) structured stdio session for a tab.
    /// Coalesces concurrent starts for the same tab (for example, a background
    /// pre-warm racing with the user's first prompt) so only one child process
    /// is ever spawned.
    pub fn start_session(
        &self,
        config: StructuredSessionConfig,
        on_event: Option<EventCallback>,
    ) -> anyhow::Result<StructuredSessionInfo> {
        self.start_session_inner(config, Vec::new(), on_event, None, false)
            .map(|opt| opt.expect("non-prewarm start always returns info"))
    }

    /// Start a structured stdio session bound atomically to an ephemeral lent grant
    /// (validating grant liveness both before spawning and before publishing the driver).
    pub fn start_session_with_lent_grant(
        &self,
        config: StructuredSessionConfig,
        on_event: Option<EventCallback>,
        lent_grant_id: Option<String>,
    ) -> anyhow::Result<StructuredSessionInfo> {
        self.start_session_inner(config, Vec::new(), on_event, lent_grant_id, false)
            .map(|opt| opt.expect("non-prewarm start always returns info"))
    }

    /// Background pre-warm helper: warms an idle/unstarted tab ONLY. If ANY non-stopped
    /// live driver already exists for this tab (ordinary or lent), returns `Ok(None)`
    /// immediately without ever closing or replacing the active foreground session.
    pub fn prewarm_session_with_lent_grant(
        &self,
        config: StructuredSessionConfig,
        on_event: Option<EventCallback>,
        lent_grant_id: Option<String>,
    ) -> anyhow::Result<Option<StructuredSessionInfo>> {
        self.start_session_inner(config, Vec::new(), on_event, lent_grant_id, true)
    }

    /// Start a structured stdio session while injecting any explicitly supplied
    /// `secret_handle_ids` plus any unconsumed handles bound to `(session_id, tab_id)`.
    pub fn start_session_with_secret_handles(
        &self,
        config: StructuredSessionConfig,
        secret_handle_ids: Vec<String>,
        on_event: Option<EventCallback>,
    ) -> anyhow::Result<StructuredSessionInfo> {
        self.start_session_inner(config, secret_handle_ids, on_event, None, false)
            .map(|opt| opt.expect("non-prewarm start always returns info"))
    }

    /// Atomically inspect and (when live and compatible) reuse an existing session entry
    /// under `self.sessions`, setting `adopted_by_foreground` before releasing the map lock
    /// so `stop_prewarm_if_unadopted` can never remove or close a driver that a foreground
    /// launch has just claimed.
    ///
    /// Returns:
    /// - `Ok(Some(None))` when `prewarm_only` observes an already-live session (caller must leave it untouched).
    /// - `Ok(Some(Some(info)))` when a compatible live driver was reused (and atomically adopted if `!prewarm_only`).
    /// - `Ok(None)` when no live compatible driver exists and the caller should proceed to spawn.
    fn try_reuse_live_entry(
        &self,
        key: &str,
        config: &StructuredSessionConfig,
        lent_binding: &Option<(String, String)>,
        on_event: &mut Option<EventCallback>,
        prewarm_only: bool,
    ) -> anyhow::Result<Option<Option<StructuredSessionInfo>>> {
        let mut expired_grant: Option<(String, String)> = None;
        let outcome = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = map.get(key) {
                if !entry.stopped.load(Ordering::SeqCst) {
                    if prewarm_only && Self::live_info(key, entry).is_some() {
                        // Never disturb or replace an already-live session from a late prewarm.
                        Some(None)
                    } else if entry.lent_grant == *lent_binding {
                        if let Some((provider, gid)) = lent_binding {
                            if !crate::remote::auth_relay::is_lent_grant_active(provider, gid) {
                                expired_grant = Some((provider.clone(), gid.clone()));
                                None
                            } else if let Some(info) = Self::live_info(key, entry) {
                                if !prewarm_only {
                                    entry.adopted_by_foreground.store(true, Ordering::SeqCst);
                                }
                                if let Some(cb) = on_event.take() {
                                    *entry.callback.lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some(cb);
                                }
                                Some(Some(info))
                            } else {
                                None
                            }
                        } else if let Some(info) = Self::live_info(key, entry) {
                            if !prewarm_only {
                                entry.adopted_by_foreground.store(true, Ordering::SeqCst);
                            }
                            if let Some(cb) = on_event.take() {
                                *entry.callback.lock().unwrap_or_else(|e| e.into_inner()) =
                                    Some(cb);
                            }
                            // Never mutate an already-live driver's permission mode on the
                            // fast reuse path (a stale/cancelled dispatcher carrying older
                            // settings must not overwrite a replacement's restrictive mode).
                            Some(Some(info))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some((provider, gid)) = expired_grant {
            self.stop_session_if_lent_grant(&config.session_id, &config.tab_id, &provider, &gid);
            anyhow::bail!(
                "Temporary lent credential for {provider} has expired or been revoked."
            );
        }
        Ok(outcome)
    }

    fn start_session_inner(
        &self,
        config: StructuredSessionConfig,
        secret_handle_ids: Vec<String>,
        mut on_event: Option<EventCallback>,
        lent_grant_id: Option<String>,
        prewarm_only: bool,
    ) -> anyhow::Result<Option<StructuredSessionInfo>> {
        if self.shutting_down.load(Ordering::Acquire) {
            anyhow::bail!("structured chat engine is shutting down");
        }
        if self.handover_frozen.load(Ordering::SeqCst) {
            anyhow::bail!("structured chat engine is frozen for handover");
        }
        // Compare strictly by `(provider, grant_id)` — never by per-launch env/token hashes —
        // so a late background prewarm for the same active grant reuses the foreground turn's
        // live driver instead of treating fresh launch tokens as a grant mismatch.
        let lent_binding: Option<(String, String)> =
            lent_grant_id.map(|gid| (config.provider.as_str().to_string(), gid));
        if let Some((ref provider, ref gid)) = lent_binding {
            if !crate::remote::auth_relay::is_lent_grant_active(provider, gid) {
                anyhow::bail!(
                    "Temporary lent credential for {provider} has expired or been revoked before session start."
                );
            }
        }
        if !secret_handle_ids.is_empty() {
            // Fail closed on invalid/expired/consumed/wrong-scope explicit handles
            // BEFORE creating or mutating any session entry or retiring a live driver.
            self.secret_handles
                .validate_and_check_handles_for_scope(
                    &config.session_id,
                    Some(&config.tab_id),
                    &secret_handle_ids,
                    current_unix_ms(),
                )
                .map_err(|err| anyhow::anyhow!("{err}"))?;
        }
        let key = tab_key(&config.session_id, &config.tab_id);

        // Fast path: atomically reuse an existing live driver under `self.sessions` ONLY
        // if it is not stopped, has no fresh explicit secret handles to inject, and its
        // immutable `(provider, grant_id)` identity matches `lent_binding`.
        if secret_handle_ids.is_empty() {
            if let Some(res) = self.try_reuse_live_entry(
                &key,
                &config,
                &lent_binding,
                &mut on_event,
                prewarm_only,
            )? {
                return Ok(res);
            }
        }

        // Single-flight gate per tab key: if another thread (e.g. tab-open
        // pre-warm) is currently spawning this tab's driver, wait for it and
        // reuse the resulting live driver ONLY if its lent grant identity matches.
        let gate = loop {
            let existing_gate = {
                let mut starting = self.starting.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(gate) = starting.get(&key) {
                    Some(Arc::clone(gate))
                } else {
                    let gate = Arc::new((Mutex::new(false), Condvar::new()));
                    starting.insert(key.clone(), Arc::clone(&gate));
                    break gate;
                }
            };
            if let Some(wait_gate) = existing_gate {
                let (lock, cvar) = &*wait_gate;
                let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
                while !*done {
                    done = cvar.wait(done).unwrap_or_else(|e| e.into_inner());
                }
                if secret_handle_ids.is_empty() {
                    if let Some(res) = self.try_reuse_live_entry(
                        &key,
                        &config,
                        &lent_binding,
                        &mut on_event,
                        prewarm_only,
                    )? {
                        return Ok(res);
                    }
                }
            }
        };

        struct StartGateGuard<'a> {
            engine: &'a StructuredChatEngine,
            key: String,
            gate: Arc<(Mutex<bool>, Condvar)>,
        }
        impl Drop for StartGateGuard<'_> {
            fn drop(&mut self) {
                self.engine
                    .starting
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&self.key);
                let (lock, cvar) = &*self.gate;
                *lock.lock().unwrap_or_else(|e| e.into_inner()) = true;
                cvar.notify_all();
            }
        }
        let _gate_guard = StartGateGuard {
            engine: self,
            key: key.clone(),
            gate,
        };

        // Dekker-ordered re-check after entering `starting` so `freeze_for_handover`
        // can never miss a concurrent launch and a launch can never slip past a freeze.
        if self.handover_frozen.load(Ordering::SeqCst) {
            anyhow::bail!("structured chat engine is frozen for handover");
        }
        if self.shutting_down.load(Ordering::Acquire) {
            anyhow::bail!("structured chat engine is shutting down");
        }

        // Re-check inside single-flight gate before creating or replacing the entry.
        if !secret_handle_ids.is_empty() {
            // Fail closed on invalid/expired/consumed/wrong-scope explicit handles
            // BEFORE retiring an existing healthy driver.
            self.secret_handles
                .validate_and_check_handles_for_scope(
                    &config.session_id,
                    Some(&config.tab_id),
                    &secret_handle_ids,
                    current_unix_ms(),
                )
                .map_err(|err| anyhow::anyhow!("{err}"))?;
        } else if let Some(res) = self.try_reuse_live_entry(
            &key,
            &config,
            &lent_binding,
            &mut on_event,
            prewarm_only,
        )? {
            return Ok(res);
        }

        // Revalidate incoming lent grant inside the single-flight gate BEFORE
        // closing any existing mismatched driver so a delayed startup for an
        // expired/revoked grant A can never terminate a healthy replacement grant B.
        if let Some((ref provider, ref gid)) = lent_binding {
            if !crate::remote::auth_relay::is_lent_grant_active(provider, gid) {
                anyhow::bail!(
                    "Temporary lent credential for {provider} has expired or been revoked before session start."
                );
            }
        }

        // Retire any existing driver BEFORE installing the fresh replacement entry,
        // marking the previous entry `stopped = true` under its driver lock so no
        // stale callback or instance ID can ever collide with the replacement driver.
        let prev_entry = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned();
        let preserved_spool = prev_entry.as_ref().and_then(|prev| {
            let was_stopped = prev.stopped.load(Ordering::SeqCst);
            let old_driver = {
                let mut guard = prev.driver.lock().unwrap_or_else(|e| e.into_inner());
                prev.stopped.store(true, Ordering::SeqCst);
                *prev.callback.lock().unwrap_or_else(|e| e.into_inner()) = None;
                guard.take()
            };
            if let Some(old_driver) = old_driver {
                let _ = old_driver.close_sync(Duration::from_millis(200));
            }
            (!was_stopped && prev.lent_grant == lent_binding).then(|| Arc::clone(&prev.spool))
        });

        // Always install a fresh `StructuredSessionEntry` with a new `instance_id` and
        // exact `adopted_by_foreground = !prewarm_only` when spawning a new driver.
        // This guarantees a prewarm replacing a dead foreground driver starts unadopted
        // (so `session.rs` publishes the replacement callback token) and can never share
        // an `instance_id` with an earlier stopped or exited driver.
        let entry = {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let instance_id = self.next_instance_id.fetch_add(1, Ordering::Relaxed);
            let fresh = Arc::new(StructuredSessionEntry {
                config: Mutex::new(config.clone()),
                driver: Mutex::new(None),
                started_with: Mutex::new(None),
                spool: preserved_spool.unwrap_or_else(|| Arc::new(ProviderRelaySpool::default())),
                callback: Mutex::new(on_event.clone()),
                last_activity: Mutex::new(Instant::now()),
                has_redaction_snapshot: AtomicBool::new(false),
                stopped: AtomicBool::new(false),
                active_sidekick_cancels: Mutex::new(Vec::new()),
                active_sidekick_drivers: Mutex::new(Vec::new()),
                lent_grant: lent_binding.clone(),
                instance_id,
                adopted_by_foreground: AtomicBool::new(!prewarm_only),
            });
            map.insert(key.clone(), Arc::clone(&fresh));
            fresh
        };
        {
            let mut lg_map = self.lent_grants.lock().unwrap_or_else(|e| e.into_inner());
            match &lent_binding {
                Some((provider, gid)) => {
                    lg_map.insert(
                        key.clone(),
                        (
                            config.session_id.clone(),
                            config.tab_id.clone(),
                            provider.clone(),
                            gid.clone(),
                        ),
                    );
                }
                None => {
                    lg_map.remove(&key);
                }
            }
        }
        // Dekker re-check after publishing `entry` + `lent_grants`: if revocation raced
        // before we registered above, `is_lent_grant_active` is already false.
        if let Some((ref provider, ref gid)) = lent_binding {
            if !crate::remote::auth_relay::is_lent_grant_active(provider, gid) {
                self.stop_session_if_lent_grant(
                    &config.session_id,
                    &config.tab_id,
                    provider,
                    gid,
                );
                anyhow::bail!(
                    "Temporary lent credential for {provider} has expired or been revoked before spawn."
                );
            }
        }

        let driver = self.spawn_driver(
            &key,
            &config,
            &secret_handle_ids,
            &entry,
            lent_binding.is_some(),
        )?;
        let caps = driver.capabilities();
        let provider_session_id = driver
            .provider_session_id()
            .or_else(|| config.provider_session_id.clone());

        // Atomic validation & publication synchronized under `entry.driver` lock with
        // `stop_session` / `stop_session_if_lent_grant`.
        let replaced = {
            let mut driver_guard = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
            let grant_still_active = match &lent_binding {
                Some((provider, gid)) => {
                    crate::remote::auth_relay::is_lent_grant_active(provider, gid)
                }
                None => true,
            };
            if self.shutting_down.load(Ordering::Acquire)
                || entry.stopped.load(Ordering::SeqCst)
                || !grant_still_active
            {
                drop(driver_guard);
                let _ = driver.close_sync(Duration::from_millis(200));
                if let Some((ref provider, ref gid)) = lent_binding {
                    self.stop_session_if_lent_grant(
                        &config.session_id,
                        &config.tab_id,
                        provider,
                        gid,
                    );
                    if provider == "codex" {
                        for srv in self.codex_pool.drain_lent_grant(provider, gid) {
                            srv.retire_sync(Duration::from_millis(200));
                        }
                    }
                } else {
                    let _ = self.stop_session(&config.session_id, &config.tab_id);
                }
                if self.shutting_down.load(Ordering::Acquire) {
                    anyhow::bail!("structured chat engine is shutting down");
                }
                anyhow::bail!(
                    "Temporary lent credential was revoked or expired during session start."
                );
            }
            *entry.started_with.lock().unwrap_or_else(|e| e.into_inner()) =
                Some((config.model.clone(), config.effort.clone()));
            driver_guard.replace(driver)
        };
        if let Some(prev) = replaced {
            let _ = prev.close_sync(Duration::from_millis(200));
        }

        Ok(Some(StructuredSessionInfo {
            session_key: key,
            provider: caps.provider,
            transport: caps.transport,
            provider_session_id,
            alive: true,
            spool: entry.spool.snapshot(),
            instance_id: entry.instance_id,
            created_fresh: true,
        }))
    }

    fn live_info(
        key: &str,
        entry: &StructuredSessionEntry,
    ) -> Option<StructuredSessionInfo> {
        let existing = entry
            .driver
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()?;
        if !existing.is_alive() {
            return None;
        }
        let caps = existing.capabilities();
        Some(StructuredSessionInfo {
            session_key: key.to_string(),
            provider: caps.provider,
            transport: caps.transport,
            provider_session_id: existing.provider_session_id(),
            alive: true,
            spool: entry.spool.snapshot(),
            instance_id: entry.instance_id,
            created_fresh: false,
        })
    }

    fn spawn_driver(
        &self,
        session_key: &str,
        config: &StructuredSessionConfig,
        secret_handle_ids: &[String],
        entry: &Arc<StructuredSessionEntry>,
        has_lent_grant: bool,
    ) -> anyhow::Result<Arc<dyn StructuredProvider>> {
        let now_ms = current_unix_ms();
        // Always validate explicit handles BEFORE selecting pooled vs dedicated Codex server.
        let has_handles_for_tab = self
            .secret_handles
            .validate_and_check_handles_for_scope(
                &config.session_id,
                Some(&config.tab_id),
                secret_handle_ids,
                now_ms,
            )
            .map_err(|err| anyhow::anyhow!("{err}"))?;
        // Lent-grant Codex sessions run on a dedicated unpooled server (just like
        // secret-injected sessions) so closing/stopping or revoking the grant
        // immediately terminates the process instead of leaving credentials in an idle pool.
        let use_dedicated_codex =
            config.provider == ProviderKind::Codex && (has_handles_for_tab || has_lent_grant);

        let mut prepared_cmd = match &config.provider {
            ProviderKind::Claude => Some(build_claude_command(config)),
            ProviderKind::Codex if use_dedicated_codex => {
                Some(build_codex_app_server_command(config))
            }
            ProviderKind::Codex | ProviderKind::ClaudeCloud | ProviderKind::CodexCloud => None,
            ProviderKind::Pi => Some(build_pi_command(config)),
            _ => Some(build_acp_command(config)),
        };

        let mut redaction_secrets: Vec<RedactedSecret> = if let Some(cmd) = prepared_cmd.as_mut() {
            let (_env_names, snapshot) = self
                .secret_handles
                .apply_bound_handles_to_command(
                    &config.session_id,
                    Some(&config.tab_id),
                    secret_handle_ids,
                    cmd,
                    now_ms,
                )
                .map_err(|err| anyhow::anyhow!("{err}"))?;
            snapshot
        } else {
            Vec::new()
        };
        // Always include ephemeral lent-grant secret env tokens (e.g. `CLAUDE_CODE_OAUTH_TOKEN`)
        // in the streaming output redaction snapshot so provider output, tool results, relay
        // spools, and persisted transcripts can never leak a borrowed OAuth token.
        if has_lent_grant {
            for (k, v) in &config.env {
                if v != crate::structured_chat::provider::ENV_UNSET_SENTINEL
                    && !v.trim().is_empty()
                    && crate::structured_chat::provider::is_secret_like_env_key(k)
                {
                    redaction_secrets.push(RedactedSecret::new(v.clone()));
                    self.secret_handles.register_redaction_secret_for_tab(
                        &config.session_id,
                        &config.tab_id,
                        k,
                        RedactedSecret::new(v.clone()),
                        60 * 60 * 1000,
                        now_ms,
                    );
                }
            }
            // Also register file-backed lent grant tokens (e.g. Codex `auth.json`
            // `access_token` + `id_token`) that are not passed via `config.env`.
            if let Some((ref provider, ref gid)) = entry.lent_grant {
                for secret in crate::remote::auth_relay::lent_grant_redaction_secrets(provider, gid) {
                    let copy = RedactedSecret::new(secret.expose_secret().to_string());
                    redaction_secrets.push(secret);
                    self.secret_handles.register_redaction_secret_for_tab(
                        &config.session_id,
                        &config.tab_id,
                        "LENT_OAUTH_TOKEN",
                        copy,
                        60 * 60 * 1000,
                        now_ms,
                    );
                }
            }
        }
        let injected_secrets: Arc<Vec<RedactedSecret>> = Arc::new(redaction_secrets);
        let has_injected_secrets = !injected_secrets.is_empty();
        entry
            .has_redaction_snapshot
            .store(has_injected_secrets, Ordering::Release);

        let (dispatch_event, on_exit) =
            self.build_event_handlers(session_key, entry, injected_secrets);

        match &config.provider {
            ProviderKind::Claude => {
                if !has_injected_secrets
                    && config.provider_session_id.is_none()
                    && config.fork_from.is_none()
                {
                    let prewarm_key = claude_prewarm_key_for_config(config);
                    if let Some(standby) = self.claude_prewarm.claim(&prewarm_key) {
                        let shared_dispatch = Arc::new(dispatch_event);
                        let shared_exit = Arc::new(Mutex::new(Some(on_exit)));
                        let d_try = Arc::clone(&shared_dispatch);
                        let e_try = Arc::clone(&shared_exit);
                        match ClaudeStdioDriver::attach_standby(
                            standby,
                            config,
                            move |ev| d_try(ev),
                            move |code, stderr| {
                                if let Some(cb) = e_try
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .take()
                                {
                                    cb(code, stderr);
                                }
                            },
                        ) {
                            Ok(driver) => return Ok(Arc::new(driver)),
                            Err(err) => {
                                log::debug!(
                                    "claude standby claim failed; falling back to fresh spawn: {err:#}"
                                );
                                let cmd = prepared_cmd.expect("prepared Claude command");
                                let d_fb = Arc::clone(&shared_dispatch);
                                let e_fb = Arc::clone(&shared_exit);
                                let driver = ClaudeStdioDriver::spawn_with_command(
                                    config,
                                    cmd,
                                    move |ev| d_fb(ev),
                                    move |code, stderr| {
                                        if let Some(cb) = e_fb
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .take()
                                        {
                                            cb(code, stderr);
                                        }
                                    },
                                )?;
                                return Ok(Arc::new(driver));
                            }
                        }
                    }
                }
                let cmd = prepared_cmd.expect("prepared Claude command");
                let driver = ClaudeStdioDriver::spawn_with_command(config, cmd, dispatch_event, on_exit)?;
                if let Some(grant) = entry.lent_grant.clone() {
                    driver.set_lent_grant(Some(grant));
                }
                Ok(Arc::new(driver))
            }
            ProviderKind::Codex => {
                let driver = if let Some(cmd) = prepared_cmd {
                    PooledCodexDriver::open_dedicated(
                        Arc::clone(&self.codex_pool),
                        config,
                        cmd,
                        dispatch_event,
                    )?
                } else {
                    PooledCodexDriver::open(Arc::clone(&self.codex_pool), config, dispatch_event)?
                };
                if let Some(grant) = entry.lent_grant.clone() {
                    driver.set_lent_grant(Some(grant));
                }
                Ok(Arc::new(driver))
            }
            ProviderKind::ClaudeCloud => {
                drop(on_exit);
                let driver = ClaudeCloudDriver::new(config.clone(), dispatch_event)?;
                Ok(Arc::new(driver))
            }
            ProviderKind::CodexCloud => {
                drop(on_exit);
                let driver = CodexCloudDriver::new(config.clone(), dispatch_event)?;
                Ok(Arc::new(driver))
            }
            ProviderKind::Pi => {
                let cmd = prepared_cmd.expect("prepared Pi command");
                let driver = PiRpcDriver::spawn_with_command(config, cmd, dispatch_event, on_exit)?;
                if let Some(grant) = entry.lent_grant.clone() {
                    driver.set_lent_grant(Some(grant));
                }
                Ok(Arc::new(driver))
            }
            _ => {
                let cmd = prepared_cmd.expect("prepared ACP command");
                let driver = AcpStdioDriver::spawn_with_command(config, cmd, dispatch_event, on_exit)?;
                if let Some(grant) = entry.lent_grant.clone() {
                    driver.set_lent_grant(Some(grant));
                }
                Ok(Arc::new(driver))
            }
        }
    }

    fn build_event_handlers(
        &self,
        session_key: &str,
        entry: &Arc<StructuredSessionEntry>,
        injected_secrets: Arc<Vec<RedactedSecret>>,
    ) -> (
        impl Fn(StructuredEvent) + Send + Sync + 'static,
        impl FnOnce(Option<i32>, String) + Send + 'static,
    ) {
        struct StreamScrubState {
            token_delta: StreamingSecretScrubber,
            thinking_delta: StreamingSecretScrubber,
            command_deltas: HashMap<String, StreamingSecretScrubber>,
            last_token_block: Option<String>,
            last_thinking_block: Option<String>,
        }
        impl StreamScrubState {
            fn new(base: &[RedactedSecret]) -> Self {
                Self {
                    token_delta: StreamingSecretScrubber::from_slice(base),
                    thinking_delta: StreamingSecretScrubber::from_slice(base),
                    command_deltas: HashMap::new(),
                    last_token_block: None,
                    last_thinking_block: None,
                }
            }
            fn refresh(&mut self, active: &[RedactedSecret]) {
                if active.is_empty() {
                    return;
                }
                let refs: Vec<&RedactedSecret> = active.iter().collect();
                self.token_delta.merge_secrets(&refs);
                self.thinking_delta.merge_secrets(&refs);
                for scrubber in self.command_deltas.values_mut() {
                    scrubber.merge_secrets(&refs);
                }
            }
        }
        let stream_scrub = Arc::new(Mutex::new(StreamScrubState::new(&injected_secrets)));

        let spool = Arc::clone(&entry.spool);
        let requests = Arc::clone(&self.requests);
        let outputs = Arc::clone(&self.command_outputs);
        let entry_ref = Arc::clone(entry);
        let sk_event = session_key.to_string();
        let scrub_store = Arc::clone(&self.secret_handles);
        let scrub_snapshot = Arc::clone(&injected_secrets);
        let stream_scrub_event = Arc::clone(&stream_scrub);

        let dispatch_event = move |mut ev: StructuredEvent| {
            // Drop any buffered stdout/stderr event emitted after this entry was
            // stopped, retired, or replaced so stale drivers can never register
            // requests or corrupt a replacement turn.
            if entry_ref.stopped.load(Ordering::SeqCst) {
                return;
            }
            let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
            let active_store_secrets = if scrub_store.has_scrub_targets() {
                scrub_store.snapshot_active_secrets(now_ms)
            } else {
                Vec::new()
            };
            let need_stream_scrub =
                !scrub_snapshot.is_empty() || !active_store_secrets.is_empty();

            let mut pre_emit: Vec<StructuredEvent> = Vec::new();
            let mut suppress_current = false;

            if need_stream_scrub {
                let mut st = stream_scrub_event
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                st.refresh(&active_store_secrets);

                match &mut ev {
                    StructuredEvent::TokenDelta { text, block_id } => {
                        if st.last_token_block != *block_id {
                            let flushed = st.token_delta.finish_str();
                            if !flushed.is_empty() {
                                pre_emit.push(StructuredEvent::TokenDelta {
                                    text: flushed,
                                    block_id: st.last_token_block.clone(),
                                });
                            }
                            st.last_token_block = block_id.clone();
                        }
                        if !text.is_empty() {
                            let safe = st.token_delta.push_str(text);
                            *text = safe;
                            if text.is_empty() {
                                suppress_current = true;
                            }
                        }
                    }
                    StructuredEvent::ThinkingDelta { text, block_id } => {
                        if st.last_thinking_block != *block_id {
                            let flushed = st.thinking_delta.finish_str();
                            if !flushed.is_empty() {
                                pre_emit.push(StructuredEvent::ThinkingDelta {
                                    text: flushed,
                                    block_id: st.last_thinking_block.clone(),
                                });
                            }
                            st.last_thinking_block = block_id.clone();
                        }
                        if !text.is_empty() {
                            let safe = st.thinking_delta.push_str(text);
                            *text = safe;
                            if text.is_empty() {
                                suppress_current = true;
                            }
                        }
                    }
                    StructuredEvent::CommandOutputDelta { call_id, chunk } => {
                        let base_ref: &[RedactedSecret] = &scrub_snapshot;
                        let scrubber = st
                            .command_deltas
                            .entry(call_id.clone())
                            .or_insert_with(|| {
                                let mut sc = StreamingSecretScrubber::from_slice(base_ref);
                                if !active_store_secrets.is_empty() {
                                    let refs: Vec<&RedactedSecret> =
                                        active_store_secrets.iter().collect();
                                    sc.merge_secrets(&refs);
                                }
                                sc
                            });
                        if !chunk.is_empty() {
                            let safe = scrubber.push_str(chunk);
                            *chunk = safe;
                            if chunk.is_empty() {
                                suppress_current = true;
                            }
                        }
                    }
                    StructuredEvent::ToolResult { call_id, .. } => {
                        if let Some(mut scrubber) = st.command_deltas.remove(call_id) {
                            let tail = scrubber.finish_str();
                            if !tail.is_empty() {
                                let cmd_key = CommandOutputHub::command_key(&sk_event, call_id);
                                outputs.append(&cmd_key, &tail);
                            }
                        }
                    }
                    StructuredEvent::AssistantMessage { .. }
                    | StructuredEvent::TurnCompleted { .. }
                    | StructuredEvent::TurnFailed { .. } => {
                        let tok_tail = st.token_delta.finish_str();
                        if !tok_tail.is_empty() {
                            pre_emit.push(StructuredEvent::TokenDelta {
                                text: tok_tail,
                                block_id: st.last_token_block.clone(),
                            });
                        }
                        let think_tail = st.thinking_delta.finish_str();
                        if !think_tail.is_empty() {
                            pre_emit.push(StructuredEvent::ThinkingDelta {
                                text: think_tail,
                                block_id: st.last_thinking_block.clone(),
                            });
                        }
                    }
                    _ => {}
                }
            }

            for mut buffered_ev in pre_emit {
                scrub_store.scrub_structured_event(&mut buffered_ev, &scrub_snapshot, now_ms);
                let spooled = spool.push(buffered_ev, now_ms);
                let cb = entry_ref.callback.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if let Some(cb) = cb {
                    cb(&spooled);
                }
            }

            if suppress_current {
                return;
            }

            scrub_store.scrub_structured_event(&mut ev, &scrub_snapshot, now_ms);
            if !matches!(
                ev,
                StructuredEvent::ConfigOptionsUpdated { .. }
                    | StructuredEvent::SlashCommandsUpdated { .. }
            ) {
                *entry_ref
                    .last_activity
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = Instant::now();
            }
            if entry_ref.stopped.load(Ordering::SeqCst) {
                return;
            }
            match &ev {
                StructuredEvent::CommandOutputDelta { call_id, chunk } => {
                    let cmd_key = CommandOutputHub::command_key(&sk_event, call_id);
                    outputs.append_quiet(&cmd_key, chunk);
                }
                StructuredEvent::ToolResult { call_id, .. } => {
                    let cmd_key = CommandOutputHub::command_key(&sk_event, call_id);
                    outputs.finish(&cmd_key);
                }
                StructuredEvent::RuntimeRequest { request } => {
                    requests.register(request.clone());
                }
                StructuredEvent::RuntimeRequestResolved { request_id, reason } => {
                    requests.cancel(
                        request_id,
                        reason.as_deref().unwrap_or("resolved_by_provider"),
                        now_ms,
                    );
                }
                StructuredEvent::TurnStarted {
                    provider_session_id: Some(psid),
                    ..
                } => {
                    entry_ref
                        .config
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .provider_session_id = Some(psid.clone());
                }
                _ => {}
            }

            // CommandOutputDelta stays unpersisted in CommandOutputHub; all
            // other structured events are sequenced into ProviderRelaySpool.
            if !matches!(ev, StructuredEvent::CommandOutputDelta { .. }) {
                if entry_ref.stopped.load(Ordering::SeqCst) {
                    return;
                }
                let spooled = spool.push(ev, now_ms);
                // Cloned out first: the callback must not run holding this lock (a callback
                // that ends the session takes `sessions`, which `start_session` holds
                // while it takes this one).
                let cb = entry_ref.callback.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if let Some(cb) = cb {
                    cb(&spooled);
                }
            }
        };

        let sk_exit = session_key.to_string();
        let reqs_exit = Arc::clone(&self.requests);
        let spool_exit = Arc::clone(&entry.spool);
        let outputs_exit = Arc::clone(&self.command_outputs);
        let entry_exit = Arc::clone(entry);
        let exit_scrub_store = Arc::clone(&self.secret_handles);
        let exit_scrub_snapshot = Arc::clone(&injected_secrets);
        let exit_stream_scrub = Arc::clone(&stream_scrub);

        let on_exit = move |code: Option<i32>, stderr: String| {
            if entry_exit.stopped.load(Ordering::SeqCst) {
                return;
            }
            let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
            // Flush any buffered streaming tails on EOF before emitting ProviderExited.
            {
                let mut st = exit_stream_scrub
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let tok_tail = st.token_delta.finish_str();
                if !tok_tail.is_empty() {
                    let mut ev = StructuredEvent::TokenDelta {
                        text: tok_tail,
                        block_id: st.last_token_block.clone(),
                    };
                    exit_scrub_store.scrub_structured_event(&mut ev, &exit_scrub_snapshot, now_ms);
                    let spooled = spool_exit.push(ev, now_ms);
                    let cb = entry_exit.callback.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(cb) = cb {
                        cb(&spooled);
                    }
                }
                let think_tail = st.thinking_delta.finish_str();
                if !think_tail.is_empty() {
                    let mut ev = StructuredEvent::ThinkingDelta {
                        text: think_tail,
                        block_id: st.last_thinking_block.clone(),
                    };
                    exit_scrub_store.scrub_structured_event(&mut ev, &exit_scrub_snapshot, now_ms);
                    let spooled = spool_exit.push(ev, now_ms);
                    let cb = entry_exit.callback.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(cb) = cb {
                        cb(&spooled);
                    }
                }
                for (call_id, mut scrubber) in st.command_deltas.drain() {
                    let tail = scrubber.finish_str();
                    if !tail.is_empty() {
                        let cmd_key = CommandOutputHub::command_key(&sk_exit, &call_id);
                        outputs_exit.append(&cmd_key, &tail);
                    }
                }
            }
            let stderr = exit_scrub_store
                .scrub_text(&stderr, &exit_scrub_snapshot, now_ms)
                .scrubbed_text;
            let psid = entry_exit
                .config
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .provider_session_id
                .clone()
                .unwrap_or_else(|| sk_exit.clone());
            let reason = exit_reason(code, &stderr);
            let recovery = reqs_exit.on_process_died(&psid, &reason, now_ms);
            // Also sweep any request stored under raw session_key fallback id.
            if psid != sk_exit {
                let _ = reqs_exit.on_process_died(&sk_exit, &reason, now_ms);
            }
            if !recovery.recovered_to_message.is_empty() {
                let spooled = spool_exit.push(
                    StructuredEvent::Status {
                        text: format!(
                            "Recovered {} pending question(s) for follow-up delivery after restart",
                            recovery.recovered_to_message.len()
                        ),
                    },
                    now_ms,
                );
                let cb = entry_exit.callback.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if let Some(cb) = cb {
                    cb(&spooled);
                }
            }
            // No code: this app ended the process itself (Stop, retire,
            // shutdown), which reports none; its own path says what happened.
            if code.is_some_and(|c| c != 0) {
                let spooled = spool_exit.push(StructuredEvent::ProviderExited { code, stderr }, now_ms);
                let cb = entry_exit.callback.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if let Some(cb) = cb {
                    cb(&spooled);
                }
            }
        };

        (dispatch_event, on_exit)
    }

    /// Whether the live structured session supports immediate mid-turn steering
    /// (e.g. Antigravity ACP, Codex `turn/steer`, Claude `stream-json`, Pi RPC).
    pub fn supports_steering(&self, session_id: &str, tab_id: &str) -> bool {
        let key = tab_key(session_id, tab_id);
        let entry = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned();
        entry.is_some_and(|e| {
            let guard = e.driver.lock().unwrap_or_else(|err| err.into_inner());
            guard
                .as_ref()
                .is_some_and(|d| d.is_alive() && d.capabilities().supports_steering)
        })
    }

    /// Send a prompt on an active structured session (auto-restarting the
    /// structured driver on its saved `provider_session_id` if it exited).
    pub fn send_prompt(&self, session_id: &str, tab_id: &str, prompt: &str) -> anyhow::Result<()> {
        self.send_prompt_with_images(session_id, tab_id, prompt, &[])
    }

    /// Send a prompt with optional image attachments on an active structured
    /// session (auto-restarting the structured driver if it exited).
    pub fn send_prompt_with_images(
        &self,
        session_id: &str,
        tab_id: &str,
        prompt: &str,
        images: &[PromptImage],
    ) -> anyhow::Result<()> {
        self.send_prompt_with_images_for_instance(session_id, tab_id, None, prompt, images)
    }

    /// Send a prompt pinned to an optional entry `expected_instance_id` so a
    /// cancelled queued dispatch can never deliver into a newer replacement session.
    pub fn send_prompt_with_images_for_instance(
        &self,
        session_id: &str,
        tab_id: &str,
        expected_instance_id: Option<u64>,
        prompt: &str,
        images: &[PromptImage],
    ) -> anyhow::Result<()> {
        self.send_prompt_with_images_for_instance_guarded(
            session_id,
            tab_id,
            expected_instance_id,
            None,
            prompt,
            images,
            false,
        )
    }

    /// Send a prompt pinned to an optional entry `expected_instance_id` and
    /// optional `expected_lent_grant_id` credential binding, optionally enforcing
    /// atomic Portfolio Manager authorization right up to the driver's physical
    /// wire write (and any deferred flush).
    #[allow(clippy::too_many_arguments)]
    pub fn send_prompt_with_images_for_instance_guarded(
        &self,
        session_id: &str,
        tab_id: &str,
        expected_instance_id: Option<u64>,
        expected_lent_grant_id: Option<Option<&str>>,
        prompt: &str,
        images: &[PromptImage],
        require_live_portfolio_manager: bool,
    ) -> anyhow::Result<()> {
        let key = tab_key(session_id, tab_id);
        // Fail closed before sending or respawning if this session was launched with
        // an ephemeral lent grant that has since been revoked, replaced, or expired.
        self.ensure_lent_grant_valid(session_id, tab_id)?;
        let entry = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("structured session '{key}' is not started"))?;
        if entry.stopped.load(Ordering::SeqCst) {
            anyhow::bail!("structured session '{key}' was stopped");
        }
        if expected_instance_id.is_some_and(|id| entry.instance_id != id) {
            anyhow::bail!("structured session '{key}' was replaced before delivery");
        }
        if let Some(expected_gid) = expected_lent_grant_id {
            let actual_gid = entry.lent_grant.as_ref().map(|(_, gid)| gid.as_str());
            if actual_gid != expected_gid {
                anyhow::bail!(
                    "structured session '{key}' credential binding changed before delivery"
                );
            }
        }

        let effective_prompt = if images.is_empty() && !require_live_portfolio_manager {
            self.maybe_run_sidekick_prepass(session_id, tab_id, prompt, &entry)?
        } else {
            Cow::Borrowed(prompt)
        };

        let driver = {
            let mut guard = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
            // Serialize lifecycle check with `stop_session` under `entry.driver`
            // so a concurrent stop can never race and allow a zombie Lead respawn.
            if entry.stopped.load(Ordering::SeqCst) {
                anyhow::bail!("structured session '{key}' was stopped");
            }
            let needs_spawn = guard.as_ref().is_none_or(|d| !d.is_alive());
            if needs_spawn {
                if let Some((ref provider, ref gid)) = entry.lent_grant {
                    if !crate::remote::auth_relay::is_lent_grant_active(provider, gid) {
                        anyhow::bail!(
                            "Temporary lent credential for {provider} has expired or been revoked."
                        );
                    }
                }
                let cfg = entry.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
                let fresh =
                    self.spawn_driver(&key, &cfg, &[], &entry, entry.lent_grant.is_some())?;
                // Revalidate grant liveness and entry lifecycle AFTER `spawn_driver`
                // while still holding `entry.driver` so revocation racing during spawn
                // closes `fresh` immediately instead of publishing and delivering a prompt.
                let revoked_during_spawn = entry.lent_grant.as_ref().is_some_and(|(p, gid)| {
                    !crate::remote::auth_relay::is_lent_grant_active(p, gid)
                });
                if self.shutting_down.load(Ordering::Acquire)
                    || entry.stopped.load(Ordering::SeqCst)
                    || revoked_during_spawn
                {
                    drop(guard);
                    let _ = fresh.close_sync(Duration::from_millis(200));
                    if let Some((ref provider, ref gid)) = entry.lent_grant {
                        self.stop_session_if_lent_grant(session_id, tab_id, provider, gid);
                    }
                    anyhow::bail!(
                        "Temporary lent credential was revoked or session stopped during respawn."
                    );
                }
                *guard = Some(Arc::clone(&fresh));
                fresh
            } else {
                Arc::clone(guard.as_ref().unwrap())
            }
        };
        if require_live_portfolio_manager {
            driver.send_portfolio_manager_prompt_with_images(
                session_id,
                tab_id,
                &effective_prompt,
                images,
            )
        } else {
            driver.send_prompt_with_images(&effective_prompt, images)
        }
    }

    /// Answer a pending approval or question request.
    ///
    /// If the request is `Live`, answers directly on the provider wire. If the
    /// originating process died while waiting for input (`live -> message`
    /// recovery), delivers the formatted answer as a follow-up prompt on the
    /// resumed structured session.
    pub fn respond_request(
        &self,
        session_id: &str,
        tab_id: &str,
        request_id: &str,
        decision: StructuredDecision,
    ) -> anyhow::Result<ResolutionDispatch> {
        self.ensure_lent_grant_valid(session_id, tab_id)?;
        let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
        if matches!(decision, StructuredDecision::Deny { .. }) {
            self.secret_handles.revoke_for_request(request_id);
        }
        let resolution: RuntimeRequestResolution = decision.into();
        let dispatch = self.requests.resolve(request_id, resolution.clone(), now_ms)?;
        let key = tab_key(session_id, tab_id);

        match &dispatch {
            ResolutionDispatch::Live { .. } => {
                let driver = self
                    .sessions
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&key)
                    .and_then(|e| e.driver.lock().unwrap_or_else(|e| e.into_inner()).clone())
                    .ok_or_else(|| anyhow::anyhow!("no active structured driver for '{key}'"))?;
                driver.respond_request(request_id, &resolution)?;
            }
            ResolutionDispatch::FollowUpMessage {
                formatted_message, ..
            } => {
                self.send_prompt(session_id, tab_id, formatted_message)?;
            }
        }
        Ok(dispatch)
    }

    /// Cancel an in-flight turn cleanly over structured protocol (zero PTY
    /// Ctrl-C / Esc keystroke injection).
    pub fn cancel_turn(&self, session_id: &str, tab_id: &str) -> anyhow::Result<bool> {
        let key = tab_key(session_id, tab_id);
        let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let _ = self
            .requests
            .cancel_session(&key, "cancelled_by_user", now_ms);

        let entry = match self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
        {
            Some(e) => e,
            None => return Ok(false),
        };
        let mut cancelled_sidekick = false;
        for cancel_flag in entry
            .active_sidekick_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
        {
            cancel_flag.store(true, Ordering::SeqCst);
            cancelled_sidekick = true;
        }
        let sidekicks: Vec<Arc<dyn StructuredProvider>> = entry
            .active_sidekick_drivers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for sidekick in sidekicks {
            sidekick.cancel_pending_writes();
            cancelled_sidekick = true;
        }
        if cancelled_sidekick {
            drop(crate::store::workstreams::lock_in_proc_delivery());
        }
        let driver = entry
            .driver
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        match driver {
            Some(d) => {
                let cancelled_lead = d.cancel_turn()?;
                Ok(cancelled_lead || cancelled_sidekick)
            }
            None => Ok(cancelled_sidekick),
        }
    }

    /// Update the active permission mode live for a structured session (updating
    /// both its saved launch config and any currently running provider driver
    /// without restarting the tab).
    pub fn set_permission_mode(
        &self,
        session_id: &str,
        tab_id: &str,
        mode: &str,
    ) -> anyhow::Result<bool> {
        let key = tab_key(session_id, tab_id);
        let entry = match self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
        {
            Some(e) => e,
            None => return Ok(false),
        };
        // Claude Code refuses this switch to Bypass as root, and says so to nobody
        // here. Taken on this side alone, it would allow every command the agent asks
        // about, so it is not taken, whichever way the mode came.
        let (claude, cwd) = {
            let config = entry.config.lock().unwrap_or_else(|e| e.into_inner());
            (config.provider == ProviderKind::Claude, config.cwd.clone())
        };
        let mode = claude
            .then(|| crate::harness::claude::root::instead_of(mode, &cwd, crate::harness::claude::root::Start::Pipes))
            .flatten()
            .unwrap_or(mode);
        entry
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .permission_mode = Some(mode.to_string());
        let driver = entry
            .driver
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(d) = driver {
            if d.is_alive() {
                d.set_permission_mode(mode)?;
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Update the active model live for a structured session (updating both its
    /// saved launch config and any currently running provider driver without
    /// restarting the tab).
    pub fn set_model(
        &self,
        session_id: &str,
        tab_id: &str,
        model: &str,
    ) -> anyhow::Result<bool> {
        let key = tab_key(session_id, tab_id);
        let entry = match self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
        {
            Some(e) => e,
            None => return Ok(false),
        };
        let trimmed = model.trim();
        entry
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .model = (!trimmed.is_empty() && trimmed != "default").then(|| trimmed.to_string());
        let driver = entry
            .driver
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(d) = driver {
            if d.is_alive() {
                d.set_model(model)?;
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether the tab's live agent was started with another model or effort
    /// than the tab has now, and cannot take the change while it runs: Claude
    /// Code reads both when it starts. The others name them on every turn or
    /// take them live, or could not pick their conversation up again (Pi).
    pub fn settings_outdated(&self, session_id: &str, tab_id: &str) -> bool {
        self.entry_of(session_id, tab_id).is_some_and(|entry| {
            let driver = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
            driver.as_ref().is_some_and(|driver| Self::is_outdated(&entry, driver))
        })
    }

    fn entry_of(&self, session_id: &str, tab_id: &str) -> Option<Arc<StructuredSessionEntry>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&tab_key(session_id, tab_id))
            .cloned()
    }

    /// Asked with `entry.driver` locked, so `driver` is the one `started_with`
    /// is about: both are set under it.
    fn is_outdated(entry: &StructuredSessionEntry, driver: &Arc<dyn StructuredProvider>) -> bool {
        if driver.kind() != ProviderKind::Claude || !driver.is_alive() {
            return false;
        }
        let Some(started_with) = entry.started_with.lock().unwrap_or_else(|e| e.into_inner()).clone() else { return false };
        let wanted = {
            let config = entry.config.lock().unwrap_or_else(|e| e.into_inner());
            (config.model.clone(), config.effort.clone())
        };
        // A launch and a change write "the default" differently.
        let same = |(model, effort): (Option<String>, Option<String>)| {
            let named = |value: Option<String>| value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty() && v != "default");
            (named(model), named(effort))
        };
        same(started_with) != same(wanted)
    }

    /// The process of the tab's own live agent. A pooled Codex server is
    /// shared by several tabs and so is nobody's own.
    pub fn own_child_pid(&self, session_id: &str, tab_id: &str) -> Option<u32> {
        let entry = self.entry_of(session_id, tab_id)?;
        let driver = entry.driver.lock().unwrap_or_else(|e| e.into_inner()).clone()?;
        (driver.kind() != ProviderKind::Codex && driver.is_alive()).then(|| driver.child_pid()).flatten()
    }

    /// End an idle agent [`Self::settings_outdated`] speaks of, so the next
    /// start resumes its conversation on the settings the tab has now. Waits
    /// for the process: the conversation is its own until it is gone. The
    /// caller makes sure nothing runs in it. True when one was ended.
    pub fn retire_outdated(&self, session_id: &str, tab_id: &str) -> bool {
        let Some(entry) = self.entry_of(session_id, tab_id) else { return false };
        // Judged and taken under one lock: an agent started meanwhile is on
        // the settings the tab has now, and stays.
        let outdated = {
            let mut driver = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
            if driver.as_ref().is_some_and(|driver| Self::is_outdated(&entry, driver)) { driver.take() } else { None }
        };
        let Some(driver) = outdated else { return false };
        if let Err(error) = driver.close_sync(Duration::from_secs(2)) {
            log::warn!("end the agent of tab {tab_id} to change its settings: {error:#}");
        }
        true
    }

    /// Update the active reasoning effort / thinking level live for a structured
    /// session (updating both its saved launch config and any currently running
    /// provider driver without restarting the tab).
    pub fn set_effort(
        &self,
        session_id: &str,
        tab_id: &str,
        effort: Option<&str>,
    ) -> anyhow::Result<bool> {
        let key = tab_key(session_id, tab_id);
        let entry = match self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
        {
            Some(e) => e,
            None => return Ok(false),
        };
        entry
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .effort = effort.map(str::trim).filter(|e| !e.is_empty()).map(str::to_owned);
        let driver = entry
            .driver
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(d) = driver {
            if d.is_alive() {
                d.set_effort(effort)?;
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn cancel_entry_pending_writes(entry: &StructuredSessionEntry) {
        entry.stopped.store(true, Ordering::SeqCst);
        for cancel_flag in entry
            .active_sidekick_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
        {
            cancel_flag.store(true, Ordering::SeqCst);
        }
        let driver = entry
            .driver
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .cloned();
        if let Some(driver) = driver {
            driver.cancel_pending_writes();
        }
        let sidekicks: Vec<Arc<dyn StructuredProvider>> = entry
            .active_sidekick_drivers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for sidekick in sidekicks {
            sidekick.cancel_pending_writes();
        }
    }

    /// Immediately signal any in-flight guarded stdin writes on `(session_id, tab_id)`
    /// to cancel without blocking on protocol locks. Called by Stop before publishing
    /// `TurnCompleted(Aborted)` so no stalled writer can deliver after Stop begins.
    pub fn cancel_pending_writes(&self, session_id: &str, tab_id: &str) {
        let key = tab_key(session_id, tab_id);
        let entry = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned();
        if let Some(entry) = entry {
            Self::cancel_entry_pending_writes(&entry);
        }
        // Unconditionally fence with any in-flight guarded writer in this
        // process currently inside its nonblocking check-and-write critical
        // section under `PORTFOLIO_DELIVERY_MUTEX` (acquired by both
        // `lock_in_proc_delivery()` and `lock_portfolio_delivery()`), without
        // waiting on any cross-process file lock: any writer already past its
        // cancellation check completes before Stop publishes `Aborted`, and any
        // writer acquiring the mutex afterward observes cancellation.
        drop(crate::store::workstreams::lock_in_proc_delivery());
    }

    /// Stop and remove a structured session cleanly.
    pub fn stop_session(&self, session_id: &str, tab_id: &str) -> anyhow::Result<()> {
        self.cancel_pending_writes(session_id, tab_id);
        let key = tab_key(session_id, tab_id);
        self.lent_grants
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let _ = self
            .requests
            .cancel_session(&key, "session_stopped", now_ms);
        self.secret_handles.revoke_for_tab(session_id, tab_id);
        self.sidekick.reset_session(&key);
        let entry = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        if let Some(entry) = entry {
            for cancel_flag in entry
                .active_sidekick_cancels
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
            {
                cancel_flag.store(true, Ordering::SeqCst);
            }
            let driver = {
                let mut guard = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
                entry.stopped.store(true, Ordering::SeqCst);
                *entry.callback.lock().unwrap_or_else(|e| e.into_inner()) = None;
                guard.take()
            };
            if let Some(driver) = driver {
                driver.close()?;
            }
        }
        Ok(())
    }

    /// Replay events strictly after `since_seq`, optionally advancing `acked_seq`.
    pub fn replay_events(
        &self,
        session_id: &str,
        tab_id: &str,
        since_seq: u64,
        ack_seq: Option<u64>,
    ) -> ReplayResult {
        let key = tab_key(session_id, tab_id);
        let entry = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned();
        match entry {
            Some(e) => {
                if let Some(ack) = ack_seq {
                    e.spool.ack(ack);
                }
                e.spool.replay_since(since_seq)
            }
            None => ReplayResult {
                events: Vec::new(),
                gap_detected: false,
                oldest_available_seq: None,
                head_seq: 0,
                acked_seq: 0,
            },
        }
    }

    /// Fetch the unpersisted 16 KiB live command output tail for a tool call.
    pub fn command_output(
        &self,
        session_id: &str,
        tab_id: &str,
        call_id: &str,
    ) -> Option<CommandOutputSnapshot> {
        let cmd_key = CommandOutputHub::command_key(&tab_key(session_id, tab_id), call_id);
        self.command_outputs.snapshot(&cmd_key)
    }

    /// Pending runtime requests for a session tab.
    pub fn pending_requests(&self, session_id: &str, tab_id: &str) -> Vec<RuntimeRequest> {
        self.requests
            .pending_for_session(&tab_key(session_id, tab_id))
    }

    /// Turn down every request the provider still waits on for this tab, one
    /// by one, without interrupting its turn: background tasks and subagents
    /// it runs keep running. A live request is denied on the provider's wire;
    /// one that cannot be answered there (no driver, or its process is gone)
    /// is cancelled. Returns the requests turned down.
    pub fn decline_pending_requests(&self, session_id: &str, tab_id: &str, reason: &str) -> Vec<String> {
        let mut declined = Vec::new();
        for request in self.pending_requests(session_id, tab_id) {
            let live = matches!(request.capability, crate::structured_chat::runtime_request::ResponseCapability::Live { .. });
            let answered = live
                && self
                    .respond_request(session_id, tab_id, &request.request_id, StructuredDecision::Deny { message: Some(reason.to_string()) })
                    .is_ok();
            if !answered {
                let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                self.requests.cancel(&request.request_id, "superseded_by_prompt", now_ms);
            }
            self.secret_handles.revoke_for_request(&request.request_id);
            declined.push(request.request_id);
        }
        declined
    }

    /// Record a request as a provider would, for tests.
    #[cfg(test)]
    pub(crate) fn register_request_for_tests(&self, request: RuntimeRequest) {
        self.requests.register(request);
    }

    fn driver(&self, session_id: &str, tab_id: &str) -> Option<Arc<dyn StructuredProvider>> {
        let key = tab_key(session_id, tab_id);
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .and_then(|e| e.driver.lock().unwrap_or_else(|e| e.into_inner()).clone())
    }

    /// Check whether a structured session driver is currently alive and not stopped.
    pub fn is_alive(&self, session_id: &str, tab_id: &str) -> bool {
        let key = tab_key(session_id, tab_id);
        let entry = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned();
        let Some(entry) = entry else {
            return false;
        };
        if entry.stopped.load(Ordering::SeqCst) {
            return false;
        }
        let alive = entry
            .driver
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|d| d.is_alive());
        alive
    }

    /// Whether `token` is the secret (`RACCOON_HOOK_TOKEN`) the tab's agent was started with. The one of an earlier
    /// start proves nothing, and neither does any once the agent has ended.
    pub(crate) fn runs_with_token(&self, session_id: &str, tab_id: &str, token: &str) -> bool {
        let Some(entry) = self.entry_of(session_id, tab_id).filter(|entry| !entry.stopped.load(Ordering::SeqCst)) else { return false };
        // The environment of an entry never changes: another start makes another entry.
        let known = entry.config.lock().unwrap_or_else(|e| e.into_inner()).env.get(crate::hooks::TOKEN_ENV).cloned();
        if !known.is_some_and(|known| crate::hooks::token_matches(&known, token)) { return false; }
        let alive = entry.driver.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|driver| driver.is_alive());
        alive
    }

    /// Stands a live agent, started with `token`, in the tab's place.
    #[cfg(test)]
    pub(crate) fn install_for_tests(&self, session_id: &str, tab_id: &str, token: &str) {
        struct Running;
        impl StructuredProvider for Running {
            fn kind(&self) -> ProviderKind { ProviderKind::Claude }
            fn capabilities(&self) -> ProviderCapabilities { unimplemented!("not asked in these tests") }
            fn send_prompt(&self, _prompt: &str) -> anyhow::Result<()> { Ok(()) }
            fn respond_request(&self, _request_id: &str, _resolution: &RuntimeRequestResolution) -> anyhow::Result<()> { Ok(()) }
            fn cancel_turn(&self) -> anyhow::Result<bool> { Ok(false) }
            fn close(&self) -> anyhow::Result<()> { Ok(()) }
            fn provider_session_id(&self) -> Option<String> { None }
            fn is_alive(&self) -> bool { true }
        }
        let config = StructuredSessionConfig {
            session_id: session_id.into(), tab_id: tab_id.into(), provider: ProviderKind::Claude, cwd: PathBuf::new(), binary: None,
            model: None, effort: None, permission_mode: None, provider_session_id: None, fork_from: None, account_key: "local".into(),
            env: [(crate::hooks::TOKEN_ENV.to_string(), token.to_string())].into(), extra_args: Vec::new(), ollama: None, custom_route: None,
            auth_method: None, api_key: None, gcp_project: None, gcp_location: None, system_prompt_append: None, mcp_servers: Vec::new(),
        };
        let driver: Arc<dyn StructuredProvider> = Arc::new(Running);
        let entry = Arc::new(StructuredSessionEntry {
            config: Mutex::new(config),
            driver: Mutex::new(Some(driver)),
            started_with: Mutex::new(None),
            spool: Arc::new(ProviderRelaySpool::default()),
            callback: Mutex::new(None),
            last_activity: Mutex::new(Instant::now()),
            has_redaction_snapshot: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            active_sidekick_cancels: Mutex::new(Vec::new()),
            active_sidekick_drivers: Mutex::new(Vec::new()),
            lent_grant: None,
            instance_id: self.next_instance_id.fetch_add(1, Ordering::Relaxed),
            adopted_by_foreground: AtomicBool::new(true),
        });
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(tab_key(session_id, tab_id), entry);
    }

    /// The process a structured session runs in, while it is alive.
    #[cfg(unix)]
    pub(crate) fn child_pid(&self, session_id: &str, tab_id: &str) -> Option<u32> {
        self.driver(session_id, tab_id)?.child_pid()
    }

    /// Returns whether this structured session carries an in-memory credential
    /// redaction snapshot or has active scoped credential handles. Such sessions
    /// MUST NEVER be handed over across `exec()`.
    pub fn session_has_redaction_guard(&self, session_id: &str, tab_id: &str) -> bool {
        let key = tab_key(session_id, tab_id);
        let entry_flagged = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .is_some_and(|entry| entry.has_redaction_snapshot.load(Ordering::Acquire));
        if entry_flagged {
            return true;
        }
        self.secret_handles.has_active_redaction_scope(
            session_id,
            Some(tab_id),
            current_unix_ms(),
        )
    }

    /// Returns whether this structured session is eligible for Unix `exec()`
    /// handover. Sessions carrying an in-memory credential redaction snapshot,
    /// active scoped credential handles, or explicit credential-bearing
    /// configuration (`api_key`, secret-like env vars, custom route keys, or
    /// MCP server auth headers/secrets) are ineligible so secrets are never
    /// written to handover JSON on disk.
    pub fn is_session_handover_eligible(&self, session_id: &str, tab_id: &str) -> bool {
        if self.session_has_redaction_guard(session_id, tab_id) {
            return false;
        }
        let key = tab_key(session_id, tab_id);
        let cfg = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .map(|entry| entry.config.lock().unwrap_or_else(|e| e.into_inner()).clone());
        cfg.is_none_or(|c| crate::structured_chat::provider::is_handover_eligible(&c))
    }

    /// Return all live child PIDs currently owned by structured sessions,
    /// pooled Codex servers, and active `drain_only` compatibility drains.
    pub fn live_pids(&self) -> Vec<u32> {
        let mut pids = std::collections::HashSet::new();
        let entries: Vec<Arc<StructuredSessionEntry>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        for entry in entries {
            if let Some(driver) = entry
                .driver
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                if let Some(pid) = driver.child_pid() {
                    pids.insert(pid);
                }
            }
        }
        for (_, _, server, _) in self.codex_pool.snapshot_entries() {
            if server.is_alive() {
                pids.insert(server.pid());
            }
        }
        #[cfg(unix)]
        {
            let mut drains = self.draining.lock().unwrap_or_else(|e| e.into_inner());
            drains.retain(|handle| handle.is_active());
            for handle in drains.iter() {
                pids.insert(handle.pid);
            }
        }
        let mut out: Vec<u32> = pids.into_iter().collect();
        out.sort_unstable();
        out
    }

    /// Number of forward-compatible `drain_only` children still draining to EOF.
    pub fn active_drain_count(&self) -> usize {
        #[cfg(unix)]
        {
            let mut drains = self.draining.lock().unwrap_or_else(|e| e.into_inner());
            drains.retain(|handle| handle.is_active());
            drains.len()
        }
        #[cfg(not(unix))]
        {
            0
        }
    }

    /// Freeze all live structured agents and pooled Codex servers for Unix
    /// `exec()` handover. Quiesces new launches before draining readers so
    /// callers can run this BEFORE acquiring tab mutexes (preventing freeze /
    /// tab-lock deadlocks). Refuses with [`handover::UnadoptableStructuredSessions`]
    /// if any live session holds a credential redaction snapshot, active scoped
    /// credential handle, or explicit credential-bearing configuration.
    #[cfg(unix)]
    pub fn freeze_for_handover(
        &self,
        within: Duration,
    ) -> anyhow::Result<handover::FrozenStructuredRuntime> {
        self.freeze_for_handover_leaving(within, &std::collections::HashSet::new())
    }

    /// [`Self::freeze_for_handover`], leaving out the sessions named in
    /// `leave`: idle ones the record must not carry. Nothing about them, nor
    /// about the pooled server that serves one, is read into the record;
    /// [`Self::retire_left_behind`] ends them just before the exec.
    #[cfg(unix)]
    pub(crate) fn freeze_for_handover_leaving(
        &self,
        within: Duration,
        leave: &std::collections::HashSet<String>,
    ) -> anyhow::Result<handover::FrozenStructuredRuntime> {
        self.handover_frozen.store(true, Ordering::SeqCst);

        let result = (|| -> anyhow::Result<handover::FrozenStructuredRuntime> {
            if !self
                .starting
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_empty()
            {
                anyhow::bail!("A structured agent is starting");
            }
            if self.active_drain_count() > 0 {
                anyhow::bail!("A compatibility-drained structured agent is still finishing");
            }

            let left_pids = self.left_behind_pids(leave);
            let entries: Vec<(String, Arc<StructuredSessionEntry>)> = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter(|(k, _)| !leave.contains(*k))
                .map(|(k, v)| (k.clone(), Arc::clone(v)))
                .collect();

            // Security invariant: refuse to freeze any live session carrying a
            // redaction snapshot, active credential scope, or explicit
            // credential-bearing configuration that cannot safely be persisted
            // without writing secrets to disk.
            let mut ineligible_count = 0usize;
            for (_, entry) in &entries {
                let alive = entry
                    .driver
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_ref()
                    .is_some_and(|d| d.is_alive());
                if !alive {
                    continue;
                }
                let cfg = entry.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if entry.has_redaction_snapshot.load(Ordering::Acquire)
                    || self.secret_handles.has_active_redaction_scope(
                        &cfg.session_id,
                        Some(&cfg.tab_id),
                        current_unix_ms(),
                    )
                    || !crate::structured_chat::provider::is_handover_eligible(&cfg)
                {
                    ineligible_count += 1;
                }
            }
            if ineligible_count > 0 {
                return Err(handover::UnadoptableStructuredSessions(ineligible_count).into());
            }

            let pool_entries = self.codex_pool.snapshot_entries();
            let mut frozen = handover::FrozenStructuredRuntime::default();
            let mut frozen_servers: Vec<Arc<SharedCodexServer>> = Vec::new();
            let mut frozen_drivers: Vec<Arc<dyn StructuredProvider>> = Vec::new();

            let outcome = (|| -> anyhow::Result<()> {
                for (pool_key, server_id, server, _) in &pool_entries {
                    if !server.is_alive() || left_pids.contains(&server.pid()) {
                        continue;
                    }
                    let (pipes, snapshot) = server.freeze_for_handover(pool_key.clone(), within)?;
                    frozen_servers.push(Arc::clone(server));
                    frozen.codex_servers.push(handover::FrozenCodexServer {
                        server_id: *server_id,
                        pipes,
                        snapshot,
                    });
                }

                for (session_key, entry) in &entries {
                    let Some(driver) = entry
                        .driver
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    else {
                        continue;
                    };
                    if !driver.is_alive() {
                        continue;
                    }
                    let frozen_driver = driver.freeze_for_handover(within)?;
                    frozen_drivers.push(Arc::clone(&driver));
                    let cfg = entry.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let handover_cfg = handover::HandoverSessionConfig::from_session_config(&cfg);
                    let spool = entry.spool.export_handover();
                    let pending_requests = self.requests.pending_for_session(session_key);
                    let active_turn = driver.has_confirmed_turn();
                    frozen.sessions.push(handover::FrozenStructuredSession {
                        session_id: cfg.session_id.clone(),
                        tab_id: cfg.tab_id.clone(),
                        session_key: session_key.clone(),
                        provider: cfg.provider.as_str().to_string(),
                        config: handover_cfg,
                        spool,
                        pending_requests,
                        active_turn,
                        driver: frozen_driver,
                    });
                }
                Ok(())
            })();

            if let Err(err) = outcome {
                for driver in frozen_drivers {
                    driver.thaw_after_handover();
                }
                for server in frozen_servers {
                    server.thaw_after_handover();
                }
                return Err(err);
            }
            Ok(frozen)
        })();

        if result.is_err() {
            self.handover_frozen.store(false, Ordering::SeqCst);
        }
        result
    }

    #[cfg(unix)]
    fn left_behind_drivers(
        &self,
        leave: &std::collections::HashSet<String>,
    ) -> Vec<Arc<dyn StructuredProvider>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|(key, _)| leave.contains(*key))
            .filter_map(|(_, entry)| {
                entry
                    .driver
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
            })
            .collect()
    }

    #[cfg(unix)]
    fn left_behind_pids(
        &self,
        leave: &std::collections::HashSet<String>,
    ) -> std::collections::HashSet<u32> {
        self.left_behind_drivers(leave)
            .iter()
            .filter_map(|driver| driver.child_pid())
            .collect()
    }

    /// End the idle sessions a handover leaves behind, so none outlives the
    /// exec holding credentials nothing redacts any more. Each picks up its
    /// conversation again with its next message. All at once: every tab is
    /// held still meanwhile.
    #[cfg(unix)]
    pub(crate) fn retire_left_behind(
        &self,
        leave: &std::collections::HashSet<String>,
        grace: Duration,
    ) {
        let drivers = self.left_behind_drivers(leave);
        let pids = self.left_behind_pids(leave);
        let servers = self.codex_pool.snapshot_entries();
        std::thread::scope(|scope| {
            for driver in &drivers {
                scope.spawn(move || {
                    let _ = driver.close_sync(grace);
                });
            }
            for (_, _, server, _) in servers.iter().filter(|(_, _, server, _)| pids.contains(&server.pid())) {
                scope.spawn(move || server.retire_sync(grace));
            }
        });
    }

    /// Resume pipe I/O on all live structured drivers and pooled servers and
    /// unquiesce launches when a handover is aborted or `exec()` fails.
    #[cfg(unix)]
    pub fn thaw_after_handover(&self) {
        let entries: Vec<Arc<StructuredSessionEntry>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        for entry in entries {
            if let Some(driver) = entry
                .driver
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                driver.thaw_after_handover();
            }
        }
        for (_, _, server, _) in self.codex_pool.snapshot_entries() {
            server.thaw_after_handover();
        }
        self.handover_frozen.store(false, Ordering::SeqCst);
    }

    /// Re-attach handed-over structured agents and pooled Codex servers after
    /// Unix `exec()`. Any record with an unrecognized or future schema version
    /// enters `drain_only` mode so its child finishes cleanly without being killed.
    #[cfg(unix)]
    pub fn adopt_from_handover<T, F>(
        &self,
        servers: Vec<handover::StructuredCodexServerEnvelope>,
        sessions: Vec<handover::StructuredAgentEnvelope>,
        take_fd: T,
        make_callback: F,
    ) -> anyhow::Result<handover::StructuredAdoptionReport>
    where
        T: FnMut(std::os::fd::RawFd) -> anyhow::Result<std::os::fd::OwnedFd>,
        F: FnMut(&str, &str) -> Option<EventCallback>,
    {
        self.adopt_from_handover_with_forced_drains(
            servers,
            sessions,
            &std::collections::HashSet::new(),
            take_fd,
            make_callback,
        )
    }

    /// Variant of [`Self::adopt_from_handover`] that also forces any session
    /// keys in `force_drain_sessions` (e.g. tabs whose outer structured tab
    /// metadata contained an unrecognized future variant) into `drain_only`
    /// mode. Handles adoption errors per envelope so one failed envelope never
    /// aborts adoption of remaining servers or sessions, and holds all adopted
    /// readers behind a closed pause gate until every server, listener,
    /// session, and pending request table is installed.
    #[cfg(unix)]
    pub fn adopt_from_handover_with_forced_drains<T, F>(
        &self,
        servers: Vec<handover::StructuredCodexServerEnvelope>,
        sessions: Vec<handover::StructuredAgentEnvelope>,
        force_drain_sessions: &std::collections::HashSet<String>,
        mut take_fd: T,
        mut make_callback: F,
    ) -> anyhow::Result<handover::StructuredAdoptionReport>
    where
        T: FnMut(std::os::fd::RawFd) -> anyhow::Result<std::os::fd::OwnedFd>,
        F: FnMut(&str, &str) -> Option<EventCallback>,
    {
        use crate::structured_chat::handover::{
            decode_agent_envelope, decode_codex_server_envelope, DecodedCodexServer,
            DecodedStructuredAgent, StructuredDriverPayloadV1,
        };
        use crate::structured_chat::provider::{spawn_drain_only, AdoptedStdioPipes};
        use crate::structured_chat::relay_spool::{
            DEFAULT_SPOOL_MAX_BYTES, DEFAULT_SPOOL_MAX_EVENTS,
        };

        let mut report = handover::StructuredAdoptionReport::default();
        let mut adopted_servers: HashMap<u64, crate::structured_chat::codex_pool::CodexPoolKey> =
            HashMap::new();
        let mut servers_to_resume: Vec<Arc<SharedCodexServer>> = Vec::new();
        let mut drivers_to_resume: Vec<Arc<dyn StructuredProvider>> = Vec::new();

        let take_pipe_triple = |take_fd: &mut T,
                                pipes: &handover::StructuredPipeFds|
         -> anyhow::Result<(
            std::os::fd::OwnedFd,
            std::os::fd::OwnedFd,
            std::os::fd::OwnedFd,
        )> {
            // Take all three descriptors independently so none remain stranded
            // in the caller's map if an earlier FD lookup fails.
            let stdin = take_fd(pipes.stdin_fd);
            let stdout = take_fd(pipes.stdout_fd);
            let stderr = take_fd(pipes.stderr_fd);
            Ok((stdin?, stdout?, stderr?))
        };

        let reap_abandoned_pid = |pid: u32| {
            if pid == 0 {
                return;
            }
            let pid_i32 = pid as libc::pid_t;
            unsafe {
                let _ = libc::kill(pid_i32, libc::SIGKILL);
                let mut status: libc::c_int = 0;
                for _ in 0..20 {
                    let res = libc::waitpid(pid_i32, &mut status, libc::WNOHANG);
                    if res != 0 {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        };

        for srv_env in servers {
            let pid = srv_env.pipes.pid;
            let (stdin, stdout, stderr) = match take_pipe_triple(&mut take_fd, &srv_env.pipes) {
                Ok(fds) => fds,
                Err(err) => {
                    log::error!(
                        "handover_adopt_codex_server_fd_failed server_id={} pid={}: {err:#}",
                        srv_env.server_id,
                        pid
                    );
                    reap_abandoned_pid(pid);
                    continue;
                }
            };
            match decode_codex_server_envelope(&srv_env) {
                DecodedCodexServer::V1(payload) => {
                    let pool_key = payload.server.pool_key.clone();
                    let pipes = AdoptedStdioPipes {
                        pid,
                        stdin,
                        stdout,
                        stderr,
                        pending_stdout: payload.pending_stdout,
                        stderr_tail: payload.stderr_tail,
                    };
                    match SharedCodexServer::adopt_paused(pipes, payload.server) {
                        Ok(server) => {
                            let server = Arc::new(server);
                            self.codex_pool.insert_adopted(
                                pool_key.clone(),
                                srv_env.server_id,
                                Arc::clone(&server),
                                0,
                                Instant::now(),
                            );
                            adopted_servers.insert(srv_env.server_id, pool_key);
                            servers_to_resume.push(server);
                        }
                        Err(err) => {
                            log::error!(
                                "handover_adopt_codex_server_failed server_id={} pid={}: {err:#}",
                                srv_env.server_id,
                                pid
                            );
                        }
                    }
                }
                DecodedCodexServer::DrainOnly { reason } => {
                    log::warn!(
                        "handover_codex_server_drain_only server_id={} pid={}: {reason}",
                        srv_env.server_id,
                        pid
                    );
                    match spawn_drain_only(pid, stdin, stdout, stderr, |outcome| {
                        log::info!(
                            "handover_drain_only_completed kind=codex_server pid={} exit={:?} stdout_bytes={} stderr_bytes={}",
                            outcome.pid,
                            outcome.exit_code,
                            outcome.stdout_bytes,
                            outcome.stderr_bytes
                        );
                    }) {
                        Ok(handle) => {
                            self.draining
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push(handle.clone());
                            report.drained_servers.push(handle);
                        }
                        Err(err) => {
                            log::error!(
                                "handover_codex_server_drain_spawn_failed server_id={} pid={}: {err:#}",
                                srv_env.server_id,
                                pid
                            );
                        }
                    }
                }
            }
        }

        for sess_env in sessions {
            let fallback_key = if !sess_env.session_key.is_empty() {
                sess_env.session_key.clone()
            } else {
                tab_key(&sess_env.session_id, &sess_env.tab_id)
            };
            let decoded = if force_drain_sessions.contains(&fallback_key) {
                DecodedStructuredAgent::DrainOnly {
                    reason: "outer tab structured metadata was unrecognized".to_string(),
                }
            } else {
                decode_agent_envelope(&sess_env)
            };
            match decoded {
                DecodedStructuredAgent::V1(payload) => {
                    let payload = *payload;
                    let session_cfg = payload.config.into_session_config();
                    let session_id = session_cfg.session_id.clone();
                    let tab_id = session_cfg.tab_id.clone();
                    let key = tab_key(&session_id, &tab_id);
                    if force_drain_sessions.contains(&key) {
                        log::warn!(
                            "handover_agent_drain_only provider={} reason=tab_metadata_unrecognized",
                            session_cfg.provider.as_str()
                        );
                        if let Some(raw_pipes) = sess_env.pipes {
                            let pid = raw_pipes.pid;
                            match take_pipe_triple(&mut take_fd, &raw_pipes) {
                                Ok((stdin, stdout, stderr)) => {
                                    match spawn_drain_only(pid, stdin, stdout, stderr, |outcome| {
                                        log::info!(
                                            "handover_drain_only_completed kind=agent pid={} exit={:?} stdout_bytes={} stderr_bytes={}",
                                            outcome.pid,
                                            outcome.exit_code,
                                            outcome.stdout_bytes,
                                            outcome.stderr_bytes
                                        );
                                    }) {
                                        Ok(handle) => {
                                            self.draining
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner())
                                                .push(handle.clone());
                                            report.drained_sessions.insert(key, handle);
                                        }
                                        Err(err) => {
                                            log::error!(
                                                "handover_agent_drain_spawn_failed pid={pid}: {err:#}"
                                            );
                                        }
                                    }
                                }
                                Err(err) => {
                                    log::error!(
                                        "handover_agent_drain_fd_failed pid={pid}: {err:#}"
                                    );
                                    reap_abandoned_pid(pid);
                                }
                            }
                        }
                        continue;
                    }
                    let callback = make_callback(&session_id, &tab_id);
                    let spool = Arc::new(ProviderRelaySpool::from_handover(
                        payload.spool,
                        DEFAULT_SPOOL_MAX_EVENTS,
                        DEFAULT_SPOOL_MAX_BYTES,
                    ));
                    let instance_id = self.next_instance_id.fetch_add(1, Ordering::Relaxed);
                    let entry = Arc::new(StructuredSessionEntry {
                        config: Mutex::new(session_cfg.clone()),
                        driver: Mutex::new(None),
                        started_with: Mutex::new(Some((session_cfg.model.clone(), session_cfg.effort.clone()))),
                        spool,
                        callback: Mutex::new(callback),
                        last_activity: Mutex::new(Instant::now()),
                        has_redaction_snapshot: AtomicBool::new(false),
                        stopped: AtomicBool::new(false),
                        active_sidekick_cancels: Mutex::new(Vec::new()),
                        active_sidekick_drivers: Mutex::new(Vec::new()),
                        lent_grant: None,
                        instance_id,
                        adopted_by_foreground: AtomicBool::new(true),
                    });

                    let (dispatch_event, on_exit) =
                        self.build_event_handlers(&key, &entry, Arc::new(Vec::new()));

                    let provider_name = session_cfg.provider.as_str().to_string();
                    let envelope_pid = sess_env.pipes.as_ref().map(|p| p.pid);
                    let adopted_driver: anyhow::Result<Option<(Arc<dyn StructuredProvider>, bool)>> =
                        match payload.driver {
                            StructuredDriverPayloadV1::Claude { parser } => {
                                if let Some(raw_pipes) = sess_env.pipes {
                                    match take_pipe_triple(&mut take_fd, &raw_pipes) {
                                        Ok((stdin, stdout, stderr)) => {
                                            let pipes = AdoptedStdioPipes {
                                                pid: raw_pipes.pid,
                                                stdin,
                                                stdout,
                                                stderr,
                                                pending_stdout: payload.pending_stdout,
                                                stderr_tail: payload.stderr_tail,
                                            };
                                            ClaudeStdioDriver::adopt_paused(
                                                pipes,
                                                *parser,
                                                dispatch_event,
                                                on_exit,
                                            )
                                            .map(|d| {
                                                Some((Arc::new(d) as Arc<dyn StructuredProvider>, true))
                                            })
                                        }
                                        Err(err) => Err(err),
                                    }
                                } else {
                                    Err(anyhow::anyhow!(
                                        "missing pipe FDs for Claude structured session"
                                    ))
                                }
                            }
                            StructuredDriverPayloadV1::Pi { protocol } => {
                                if let Some(raw_pipes) = sess_env.pipes {
                                    match take_pipe_triple(&mut take_fd, &raw_pipes) {
                                        Ok((stdin, stdout, stderr)) => {
                                            let pipes = AdoptedStdioPipes {
                                                pid: raw_pipes.pid,
                                                stdin,
                                                stdout,
                                                stderr,
                                                pending_stdout: payload.pending_stdout,
                                                stderr_tail: payload.stderr_tail,
                                            };
                                            PiRpcDriver::adopt_paused(
                                                pipes,
                                                protocol,
                                                dispatch_event,
                                                on_exit,
                                            )
                                            .map(|d| {
                                                Some((Arc::new(d) as Arc<dyn StructuredProvider>, true))
                                            })
                                        }
                                        Err(err) => Err(err),
                                    }
                                } else {
                                    Err(anyhow::anyhow!(
                                        "missing pipe FDs for Pi structured session"
                                    ))
                                }
                            }
                            StructuredDriverPayloadV1::Acp { protocol } => {
                                if let Some(raw_pipes) = sess_env.pipes {
                                    match take_pipe_triple(&mut take_fd, &raw_pipes) {
                                        Ok((stdin, stdout, stderr)) => {
                                            let pipes = AdoptedStdioPipes {
                                                pid: raw_pipes.pid,
                                                stdin,
                                                stdout,
                                                stderr,
                                                pending_stdout: payload.pending_stdout,
                                                stderr_tail: payload.stderr_tail,
                                            };
                                            AcpStdioDriver::adopt_paused(
                                                &session_cfg,
                                                pipes,
                                                *protocol,
                                                dispatch_event,
                                                on_exit,
                                            )
                                            .map(|d| {
                                                Some((Arc::new(d) as Arc<dyn StructuredProvider>, true))
                                            })
                                        }
                                        Err(err) => Err(err),
                                    }
                                } else {
                                    Err(anyhow::anyhow!(
                                        "missing pipe FDs for ACP structured session"
                                    ))
                                }
                            }
                            StructuredDriverPayloadV1::PooledCodex {
                                server_id,
                                pool_key,
                                protocol,
                            } => {
                                if let Some(adopted_key) = adopted_servers.get(&server_id) {
                                    let lookup = if adopted_key == &pool_key {
                                        adopted_key
                                    } else {
                                        &pool_key
                                    };
                                    if let Some(lease) =
                                        self.codex_pool.lease_adopted(lookup, Instant::now())
                                    {
                                        let driver = PooledCodexDriver::adopt(
                                            Arc::clone(&self.codex_pool),
                                            lease,
                                            *protocol,
                                            dispatch_event,
                                        );
                                        Ok(Some((
                                            Arc::new(driver) as Arc<dyn StructuredProvider>,
                                            false,
                                        )))
                                    } else {
                                        Ok(None)
                                    }
                                } else {
                                    // Parent pooled server entered drain_only mode or failed adoption.
                                    Ok(None)
                                }
                            }
                        };

                    match adopted_driver {
                        Ok(Some((driver, standalone_paused))) => {
                            for req in payload.pending_requests {
                                self.requests.register(req);
                            }
                            *entry.driver.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(Arc::clone(&driver));
                            self.sessions
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .insert(key.clone(), entry);
                            if standalone_paused {
                                drivers_to_resume.push(driver);
                            }
                            report.adopted_sessions.insert(key);
                        }
                        Ok(None) => {
                            log::warn!(
                                "handover_adopt_codex_session_detached provider={provider_name}"
                            );
                        }
                        Err(err) => {
                            log::error!(
                                "handover_adopt_session_failed provider={provider_name} pid={envelope_pid:?}: {err:#}"
                            );
                            if let Some(pid) = envelope_pid {
                                reap_abandoned_pid(pid);
                            }
                        }
                    }
                }
                DecodedStructuredAgent::DrainOnly { reason } => {
                    let provider_label = if sess_env.provider.is_empty() {
                        "unknown"
                    } else {
                        sess_env.provider.as_str()
                    };
                    let envelope_pid = sess_env.pipes.as_ref().map(|p| p.pid);
                    log::warn!(
                        "handover_agent_drain_only provider={provider_label} pid={envelope_pid:?}: {reason}"
                    );
                    if let Some(raw_pipes) = sess_env.pipes {
                        let pid = raw_pipes.pid;
                        match take_pipe_triple(&mut take_fd, &raw_pipes) {
                            Ok((stdin, stdout, stderr)) => {
                                match spawn_drain_only(pid, stdin, stdout, stderr, |outcome| {
                                    log::info!(
                                        "handover_drain_only_completed kind=agent pid={} exit={:?} stdout_bytes={} stderr_bytes={}",
                                        outcome.pid,
                                        outcome.exit_code,
                                        outcome.stdout_bytes,
                                        outcome.stderr_bytes
                                    );
                                }) {
                                    Ok(handle) => {
                                        self.draining
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .push(handle.clone());
                                        report.drained_sessions.insert(fallback_key, handle);
                                    }
                                    Err(err) => {
                                        log::error!(
                                            "handover_agent_drain_spawn_failed provider={provider_label} pid={pid}: {err:#}"
                                        );
                                    }
                                }
                            }
                            Err(err) => {
                                log::error!(
                                    "handover_agent_drain_fd_failed provider={provider_label} pid={pid}: {err:#}"
                                );
                            }
                        }
                    }
                }
            }
        }

        // Release all adopted reader gates ONLY after every server, listener,
        // session entry, and pending request table has been installed so zero
        // buffered deltas, approvals, completions, or init frames are dropped.
        for driver in drivers_to_resume {
            driver.resume_adopted();
        }
        for server in servers_to_resume {
            server.resume_adopted();
        }

        Ok(report)
    }

    pub(crate) fn has_confirmed_live_turn(&self, session_id: &str, tab_id: &str) -> bool {
        self.driver(session_id, tab_id)
            .is_some_and(|d| d.is_alive() && d.has_confirmed_turn())
    }

    /// See [`StructuredProvider::end_idle_turn`].
    pub(crate) fn end_idle_turn(&self, session_id: &str, tab_id: &str) -> bool {
        self.driver(session_id, tab_id).is_some_and(|d| d.end_idle_turn())
    }

    /// Last instant a live structured event (including unpersisted
    /// `CommandOutputDelta` chunks) was observed for this tab.
    pub fn last_activity(&self, session_id: &str, tab_id: &str) -> Option<Instant> {
        let key = tab_key(session_id, tab_id);
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .map(|e| *e.last_activity.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Query engine capabilities and experimental flags.
    pub fn capabilities(&self, experimental: &ExperimentalSettings) -> EngineCapabilities {
        let active_sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        let mut providers = Vec::with_capacity(ProviderKind::built_ins().len());
        for kind in ProviderKind::built_ins() {
            let cap = match kind {
                ProviderKind::Claude => ClaudeStdioDriver::capabilities_static(),
                ProviderKind::Codex => PooledCodexDriver::capabilities_static(),
                ProviderKind::ClaudeCloud => ClaudeCloudDriver::capabilities_static(),
                ProviderKind::CodexCloud => CodexCloudDriver::capabilities_static(),
                ProviderKind::Pi => PiRpcDriver::capabilities_static(),
                other => AcpStdioDriver::capabilities_static(&other),
            };
            providers.push(cap);
        }
        EngineCapabilities {
            structured_default: !experimental.experimental_legacy_pty_agent,
            experimental_chat_terminal_handoff: experimental.experimental_chat_terminal_handoff,
            experimental_legacy_pty_agent: experimental.experimental_legacy_pty_agent,
            providers,
            codex_pool: self.codex_pool.stats(),
            active_sessions,
        }
    }

    /// Shut down all active structured sessions and synchronously reap all
    /// pooled servers so zero child processes are orphaned on runtime exit.
    pub fn shutdown_all(&self) {
        self.shutting_down.store(true, Ordering::Release);
        let grace = Duration::from_millis(250);
        let entries: Vec<Arc<StructuredSessionEntry>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, v)| v)
            .collect();
        for entry in entries {
            let driver = {
                let mut guard = entry.driver.lock().unwrap_or_else(|e| e.into_inner());
                entry.stopped.store(true, Ordering::SeqCst);
                *entry.callback.lock().unwrap_or_else(|e| e.into_inner()) = None;
                guard.take()
            };
            if let Some(driver) = driver {
                let _ = driver.close_sync(grace);
            }
        }
        for srv in self.codex_pool.drain_all() {
            srv.retire_sync(grace);
        }
        self.claude_prewarm.shutdown_sync(grace);
        self.secret_handles.revoke_all();
    }
}

/// Convert a [`StructuredEvent`] into Raccoon's native [`crate::events::Payload`]
/// list so structured chat tabs flow directly into the existing transcript,
/// sidebar status, and approval/question UI cards.
/// Said once when the agent process was stopped before its turn ended: the
/// runtime restarting, the machine shutting down, or a `kill`. The provider
/// saved the conversation, so the next message resumes it.
pub const STOPPED_TURN_NOTICE: &str = "The agent process was stopped before this turn finished. \
     Its saved conversation resumes when you send the next message.";

/// Whether an exit says a stop signal ended the process: the `128 + signal` a
/// CLI exits with after SIGHUP, SIGINT or SIGTERM. SIGKILL (137) stays a
/// failure: it is most often the system out of memory.
pub fn stopped_by_signal(code: Option<i32>) -> bool {
    matches!(code, Some(129 | 130 | 143))
}

/// How a provider exit reads in the chat's error detail.
fn exit_reason(code: Option<i32>, stderr: &str) -> String {
    match code {
        Some(0) => "provider process exited".to_string(),
        Some(c) if c < 0 && !stderr.is_empty() => format!("provider process terminated unexpectedly: {stderr}"),
        Some(c) if c < 0 => "provider process terminated unexpectedly".to_string(),
        Some(c) if !stderr.is_empty() => format!("provider exited ({c}): {stderr}"),
        Some(c) => format!("provider exited ({c})"),
        None => "provider process terminated".to_string(),
    }
}

pub fn structured_event_to_payloads(event: &StructuredEvent) -> Vec<crate::events::Payload> {
    use crate::events::{
        BlockRef, Delta, Payload, PermissionOption, PermissionOptionKind, Question, QuestionOption,
        ToolResult, ToolType, TurnStatus, Usage,
    };
    use crate::structured_chat::runtime_request::RuntimeRequestKind;

    match event {
        StructuredEvent::TokenDelta { text, block_id } => vec![Payload::Delta(Delta::TextDelta {
            block: BlockRef {
                message_id: block_id.clone().unwrap_or_else(|| "structured".into()),
                index: 0,
            },
            text: text.clone(),
        })],
        StructuredEvent::AssistantMessage { text, block_id } => vec![Payload::AssistantText {
            block: block_id.as_ref().map(|id| BlockRef {
                message_id: id.clone(),
                index: 0,
            }),
            text: text.clone(),
        }],
        StructuredEvent::ThinkingDelta { text, block_id } => {
            vec![Payload::Delta(Delta::ThinkingDelta {
                block: BlockRef {
                    message_id: block_id.clone().unwrap_or_else(|| "structured".into()),
                    index: 0,
                },
                text: text.clone(),
            })]
        }
        StructuredEvent::ToolUse {
            call_id,
            name,
            input,
            ..
        } => vec![Payload::ToolCallStarted {
            call_id: call_id.clone(),
            name: name.clone(),
            tool_type: ToolType::from_tool_name(name),
            input: input.clone(),
            title: None,
        }],
        StructuredEvent::ToolResult {
            call_id,
            output,
            is_error,
            exit_code,
        } => vec![Payload::ToolCallCompleted {
            call_id: call_id.clone(),
            result: ToolResult {
                text: output.clone(),
                is_error: *is_error,
                structured: None,
                exit_code: *exit_code,
                images: Vec::new(),
                safety_check: None,
            },
        }],
        StructuredEvent::CommandOutputDelta { .. } => Vec::new(),
        StructuredEvent::RuntimeRequest { request } => match request.kind {
            RuntimeRequestKind::Question => vec![Payload::QuestionsAsked {
                request_id: request.request_id.clone(),
                tool_use_id: request
                    .tool_use_id
                    .clone()
                    .unwrap_or_else(|| request.request_id.clone()),
                questions: request
                    .questions
                    .iter()
                    .map(|q| Question {
                        question: q.prompt.clone(),
                        header: q.header.clone(),
                        multi_select: q.multi_select,
                        options: q
                            .options
                            .iter()
                            .map(|o| QuestionOption {
                                label: o.label.clone(),
                                description: o.description.clone(),
                            })
                            .collect(),
                        free_text: q.free_text,
                        secret: q.secret,
                    })
                    .collect(),
            }],
            RuntimeRequestKind::Approval | RuntimeRequestKind::Secret => {
                let mut options = vec![PermissionOption {
                    id: "allow".into(),
                    label: "Allow".into(),
                    kind: PermissionOptionKind::AllowOnce,
                }];
                if request.can_allow_session {
                    options.push(PermissionOption {
                        id: "allow_session".into(),
                        label: "Allow for session".into(),
                        kind: PermissionOptionKind::AllowSession,
                    });
                }
                options.push(PermissionOption {
                    id: "deny".into(),
                    label: "Deny".into(),
                    kind: PermissionOptionKind::Deny,
                });
                vec![Payload::PermissionRequested {
                    request_id: request.request_id.clone(),
                    tool_use_id: request
                        .tool_use_id
                        .clone()
                        .unwrap_or_else(|| request.request_id.clone()),
                    tool_name: request
                        .tool_name
                        .clone()
                        .unwrap_or_else(|| "Tool".into()),
                    input: request.input.clone(),
                    cwd: None,
                    title: Some(request.title.clone()),
                    description: None,
                    reason: None,
                    agent_id: None,
                    agent_type: None,
                    options,
                }]
            }
        },
        StructuredEvent::RuntimeRequestResolved { request_id, reason } => {
            vec![Payload::PermissionDecided {
                request_id: request_id.clone(),
                tool_use_id: None,
                allowed: false,
                label: reason.clone().unwrap_or_else(|| "Resolved".into()),
                automatic: true,
            }]
        }
        StructuredEvent::TurnStarted {
            provider_session_id,
            model,
            ..
        } => vec![Payload::TurnStarted {
            model: model.clone(),
            provider_session_id: provider_session_id.clone(),
            prompt_seq: None,
            started_by: None,
            initiating_prompt: None,
        }],
        StructuredEvent::TurnCompleted {
            status,
            final_text,
            usage,
            ..
        } => vec![Payload::TurnCompleted {
            status: match status {
                StructuredTurnStatus::Completed => TurnStatus::Ok,
                StructuredTurnStatus::Interrupted => TurnStatus::Aborted,
                StructuredTurnStatus::Failed => TurnStatus::Error,
            },
            final_text: final_text.clone(),
            usage: usage.as_ref().map(|u| Usage {
                input_tokens: u.input_tokens,
                output_tokens: u.output_tokens,
                cache_read_tokens: u.cache_read_tokens,
                cache_write_tokens: u.cache_write_tokens,
                duration_ms: None,
                context_used: u.context_used,
                context_max: u.context_window,
                cost_usd: u.cost_usd,
                model: None,
                effort: None,
                fast: None,
            }),
            duration_ms: None,
            head: None,
            auth_failed: false,
            detail: None,
        }],
        StructuredEvent::TurnFailed { message, .. } => vec![
            Payload::Error {
                message: message.clone(),
                fatal: false,
                detail: None,
            },
            Payload::TurnCompleted {
                status: TurnStatus::Error,
                final_text: None,
                usage: None,
                duration_ms: None,
                head: None,
                auth_failed: crate::recovery::sign_in_refused(message),
                detail: Some(message.clone()),
            },
        ],
        // A stop signal is not the agent failing: the runtime restarting, the
        // machine shutting down or a `kill` ended it. The turn stops, and the
        // reader is told once, after it (not folded away inside it), that the
        // saved conversation resumes.
        StructuredEvent::ProviderExited { code, .. } if stopped_by_signal(*code) => vec![
            Payload::TurnCompleted {
                status: TurnStatus::Aborted,
                final_text: None,
                usage: None,
                duration_ms: None,
                head: None,
                auth_failed: false,
                // For a swarm or an automation that ran the turn: why it ended.
                // The code only; stderr stays out of the chat.
                detail: Some(exit_reason(*code, "")),
            },
            Payload::Status {
                text: STOPPED_TURN_NOTICE.to_string(),
                handoff: None,
            },
        ],
        StructuredEvent::ProviderExited { code: Some(0), .. } => Vec::new(),
        StructuredEvent::ProviderExited { code, stderr } => {
            let message = exit_reason(*code, stderr);
            vec![
                Payload::Error {
                    message: message.clone(),
                    fatal: false,
                    detail: None,
                },
                Payload::TurnCompleted {
                    status: TurnStatus::Error,
                    final_text: None,
                    usage: None,
                    duration_ms: None,
                    head: None,
                    auth_failed: false,
                    detail: Some(message),
                },
            ]
        }
        StructuredEvent::AuthRequired { message, .. } => vec![
            Payload::Recovery {
                kind: Some(crate::recovery::RecoveryKind::SignedOut),
            },
            Payload::TurnCompleted {
                status: TurnStatus::Error,
                final_text: None,
                usage: None,
                duration_ms: None,
                head: None,
                auth_failed: true,
                detail: Some(message.clone()),
            },
        ],
        StructuredEvent::Status { text } => vec![Payload::Status {
            text: text.clone(),
            handoff: None,
        }],
        // The session publishes a single snapshot after reconciling tool and task IDs.
        StructuredEvent::BackgroundTask { .. } => Vec::new(),
        StructuredEvent::SubagentUpdate {
            child_id,
            label,
            state,
            tokens,
            error,
        } => {
            let name = label.as_deref().unwrap_or(child_id.as_str());
            let mut summary = format!("Subagent {name}: {state:?}");
            if let Some(t) = tokens {
                summary.push_str(&format!(" ({t} tokens)"));
            }
            if let Some(err) = error {
                summary.push_str(&format!(" — {err}"));
            }
            vec![Payload::Status {
                text: summary,
                handoff: None,
            }]
        }
        // Whose they are is said where they are published.
        StructuredEvent::OfSubagent { event, .. } => structured_event_to_payloads(event),
        StructuredEvent::ConfigOptionsUpdated { .. }
        | StructuredEvent::SlashCommandsUpdated { .. } => Vec::new(),
        StructuredEvent::RetryNotice { cause } => vec![Payload::Status {
            text: format!("Provider retrying: {cause}"),
            handoff: None,
        }],
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn structured_is_default_unless_legacy_pty_flag_is_on() {
        let default_exp = ExperimentalSettings::default();
        assert!(!default_exp.experimental_chat_terminal_handoff);
        assert!(!default_exp.experimental_legacy_pty_agent);
        assert!(should_use_structured_default("claude", &default_exp));
        assert!(should_use_structured_default("codex", &default_exp));
        assert!(should_use_structured_default("opencode", &default_exp));

        let legacy_on = ExperimentalSettings {
            experimental_legacy_pty_agent: true,
            ..Default::default()
        };
        assert!(!should_use_structured_default("claude", &legacy_on));
        assert!(!should_use_structured_default("codex", &legacy_on));
    }

    #[test]
    fn engine_capabilities_report_zero_pty_for_all_structured_providers() {
        let engine = StructuredChatEngine::new();
        let caps = engine.capabilities(&ExperimentalSettings::default());
        assert!(caps.structured_default);
        assert!(!caps.experimental_chat_terminal_handoff);
        assert!(!caps.experimental_legacy_pty_agent);
        assert!(caps.providers.len() >= 5);
        for p in &caps.providers {
            assert!(!p.uses_pty, "provider {} must not use PTY", p.provider);
            // What runs in the vendor's own cloud answers in whole messages, and Claude's does not list stopping a turn as its own.
            let cloud = [ProviderKind::ClaudeCloud, ProviderKind::CodexCloud].iter().any(|kind| kind.as_str() == p.provider);
            assert_eq!(p.token_streaming, !cloud, "provider {}", p.provider);
            assert_eq!(p.structured_cancel, p.provider != ProviderKind::ClaudeCloud.as_str(), "provider {}", p.provider);
        }
        assert!(caps
            .providers
            .iter()
            .any(|p| p.provider == "codex" && p.pooled_server));
        assert!(caps
            .providers
            .iter()
            .any(|p| p.provider == "opencode" && p.ollama_override));
    }

    #[cfg(unix)]
    #[test]
    fn live_claude_stdio_roundtrip_streams_and_approves_without_pty() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir().unwrap();
        let fake_claude = dir.path().join("fake-claude.sh");
        // Emits init, token delta, control_request, waits for control_response, then result.
        std::fs::write(
            &fake_claude,
            r#"#!/bin/sh
echo '{"type":"system","subtype":"init","session_id":"cl-test-1","model":"claude-sonnet-4-6"}'
while IFS= read -r line; do
  case "$line" in
    *'"type":"user"'*)
      echo '{"type":"stream_event","event":{"type":"message_start"}}'
      echo '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Working... "}}}'
      echo '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"tu-1","input":{"command":"echo hi"}}}'
      ;;
    *'"type":"control_response"'*)
      echo '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done!"}}}'
      echo '{"type":"result","subtype":"success","is_error":false,"result":"Working... Done!"}'
      exit 0
      ;;
  esac
done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake_claude, std::fs::Permissions::from_mode(0o755)).unwrap();

        let engine = StructuredChatEngine::new();
        let cfg = StructuredSessionConfig {
            session_id: "s-live".into(),
            tab_id: "t-live".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(fake_claude),
            model: Some("claude-sonnet-4-6".into()),
            effort: None,
            permission_mode: Some("default".into()),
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

        let info = engine.start_session(cfg, None).unwrap();
        assert_eq!(info.transport, "claude_stream_json_stdio");
        engine.send_prompt("s-live", "t-live", "Say hi").unwrap();

        // Wait until the approval control_request arrives in the spool.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if !engine.pending_requests("s-live", "t-live").is_empty() {
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for control_request");
            std::thread::sleep(Duration::from_millis(20));
        }

        // Approve over live wire!
        let dispatch = engine
            .respond_request("s-live", "t-live", "req-1", StructuredDecision::AllowOnce)
            .unwrap();
        assert!(matches!(dispatch, ResolutionDispatch::Live { .. }));

        // Wait for TurnCompleted in the relay spool.
        let mut saw_completed = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let replay = engine.replay_events("s-live", "t-live", 0, None);
            if replay
                .events
                .iter()
                .any(|e| matches!(e.event, StructuredEvent::TurnCompleted { .. }))
            {
                saw_completed = true;
                let tokens: String = replay
                    .events
                    .iter()
                    .filter_map(|e| match &e.event {
                        StructuredEvent::TokenDelta { text, .. } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect();
                assert_eq!(tokens, "Working... Done!");
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(saw_completed, "expected TurnCompleted after approval");
        engine.stop_session("s-live", "t-live").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn prewarmed_codex_pool_claims_instantly_and_shutdown_reaps_zero_orphans() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pids.log");
        let fake_codex = dir.path().join("fake-codex.sh");
        // Records its PID on every spawn, replies to initialize & thread/start,
        // and stays running until terminated so shutdown reaping is verified.
        std::fs::write(
            &fake_codex,
            format!(
                r#"#!/bin/sh
echo "$$" >> "{}"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"id":1,"result":{{"serverInfo":{{"name":"fake-codex"}}}}}}'
      ;;
    *'"method":"thread/start"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      echo "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"th-$id\"}}}}}}"
      ;;
  esac
done
sleep 60
"#,
                pid_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_codex, std::fs::Permissions::from_mode(0o755)).unwrap();

        let make_cfg = |tab_id: &str| {
            let mut env = std::collections::BTreeMap::new();
            env.insert("RACCOON_TAB_ID".into(), tab_id.into());
            env.insert(crate::hooks::TOKEN_ENV.into(), format!("tok-{tab_id}"));
            StructuredSessionConfig {
                session_id: "s-warm".into(),
                tab_id: tab_id.into(),
                provider: ProviderKind::Codex,
                cwd: dir.path().to_path_buf(),
                binary: Some(fake_codex.clone()),
                model: None,
                effort: None,
                permission_mode: Some("default".into()),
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
        };

        let engine = StructuredChatEngine::new();
        assert!(engine.prewarm_codex_server(&make_cfg("tab-1")).unwrap());
        assert_eq!(engine.codex_pool().stats().idle_servers, 1);

        // The tab whose identity the warm server carries claims it in ms.
        let t0 = Instant::now();
        let info1 = engine.start_session(make_cfg("tab-1"), None).unwrap();
        let claim_elapsed = t0.elapsed();
        assert!(info1.alive);
        assert!(
            claim_elapsed < Duration::from_millis(200),
            "claiming pre-warmed codex server took {claim_elapsed:?}"
        );
        assert_eq!(engine.codex_pool().stats().total_servers, 1);

        // A tab with a different identity/token gets its own server: it must
        // never run inside tab-1's process environment.
        let info2 = engine.start_session(make_cfg("tab-2"), None).unwrap();
        assert!(info2.alive);
        assert_eq!(engine.codex_pool().stats().total_servers, 2);
        assert_eq!(engine.codex_pool().stats().total_leases, 2);

        // Wait briefly for the spawned script to record its PID, then shut down cleanly.
        let deadline = Instant::now() + Duration::from_secs(2);
        let pids: Vec<i32> = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                let parsed: Vec<i32> = text
                    .lines()
                    .filter_map(|l| l.trim().parse::<i32>().ok())
                    .collect();
                if parsed.len() >= 2 {
                    break parsed;
                }
            }
            assert!(Instant::now() < deadline, "fake codex did not write pids");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(pids.len(), 2, "one codex server per tab identity, no extra cold spawn");

        engine.shutdown_all();
        assert_eq!(engine.codex_pool().stats().total_servers, 0);

        // Verify every child process is completely gone (zero orphans).
        for pid in pids {
            let alive = unsafe { libc::kill(pid, 0) == 0 };
            assert!(!alive, "pooled codex process {pid} leaked after shutdown_all()");
        }
    }

    #[cfg(unix)]
    #[test]
    fn live_acp_neon_mid_session_bypass_toggle_auto_approves_without_restart() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("agy-pids.log");
        let fake_agy = dir.path().join("fake-agy.sh");
        // Fake `agy acp` server that records its PID, completes ACP handshake,
        // sends a `session/request_permission` on each prompt, waits for the
        // client's response, and completes the turn.
        std::fs::write(
            &fake_agy,
            format!(
                r#"#!/bin/sh
echo "$$" >> "{}"
turn=0
prompt_id=0
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":2,"agentInfo":{{"name":"agy-fake","version":"1.5.17"}},"agentCapabilities":{{}},"authMethods":[]}}}}'
      ;;
    *'"method":"session/new"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"sessionId\":\"agy-live-ses\",\"modes\":{{\"currentModeId\":\"default\",\"availableModes\":[{{\"id\":\"default\"}},{{\"id\":\"auto\"}}]}}}}}}"
      ;;
    *'"method":"session/set_config_option"'*|*'"method":"session/set_mode"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{}}}}"
      ;;
    *'"method":"session/prompt"'*)
      turn=$((turn + 1))
      prompt_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      echo "{{\"jsonrpc\":\"2.0\",\"id\":\"perm-$turn\",\"method\":\"session/request_permission\",\"params\":{{\"toolCall\":{{\"toolCallId\":\"call-$turn\",\"kind\":\"execute\",\"title\":\"Run step $turn\"}},\"options\":[{{\"optionId\":\"allow_once_opt\",\"name\":\"Allow once\",\"kind\":\"allow_once\"}},{{\"optionId\":\"reject_once_opt\",\"name\":\"Reject\",\"kind\":\"reject_once\"}}]}}}}"
      ;;
    *'"outcome":"selected"'*)
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$prompt_id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
                pid_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o755)).unwrap();

        let engine = StructuredChatEngine::new();
        let cfg = StructuredSessionConfig {
            session_id: "s-neon".into(),
            tab_id: "t-neon".into(),
            provider: ProviderKind::Antigravity,
            cwd: dir.path().to_path_buf(),
            binary: Some(fake_agy),
            model: Some("gemini-4-neon".into()),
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

        engine.start_session(cfg, None).unwrap();

        // Turn 1 (manual mode): permission prompt must surface to user.
        engine.send_prompt("s-neon", "t-neon", "Run turn 1").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if !engine.pending_requests("s-neon", "t-neon").is_empty() {
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for manual permission prompt");
            std::thread::sleep(Duration::from_millis(20));
        }
        let asked = engine.pending_requests("s-neon", "t-neon").remove(0).request_id;
        engine
            .respond_request("s-neon", "t-neon", &asked, StructuredDecision::AllowOnce)
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let completed = engine
                .replay_events("s-neon", "t-neon", 0, None)
                .events
                .iter()
                .filter(|e| matches!(e.event, StructuredEvent::TurnCompleted { .. }))
                .count();
            if completed >= 1 {
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for turn 1 completion");
            std::thread::sleep(Duration::from_millis(20));
        }

        // Toggle Bypass mode ON live mid-session (without restarting the child!).
        assert!(engine
            .set_permission_mode("s-neon", "t-neon", "bypassPermissions")
            .unwrap());

        // Turn 2 (bypass mode): permission request must auto-approve with ZERO UI prompts!
        engine.send_prompt("s-neon", "t-neon", "Run turn 2").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            assert!(
                engine.pending_requests("s-neon", "t-neon").is_empty(),
                "turn 2 in bypass mode must never surface a pending permission prompt"
            );
            let completed = engine
                .replay_events("s-neon", "t-neon", 0, None)
                .events
                .iter()
                .filter(|e| matches!(e.event, StructuredEvent::TurnCompleted { .. }))
                .count();
            if completed >= 2 {
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for turn 2 auto-approval");
            std::thread::sleep(Duration::from_millis(20));
        }

        // Verify the exact same child PID served both turns (zero restart).
        let pids: Vec<String> = std::fs::read_to_string(&pid_file)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect();
        assert_eq!(pids.len(), 1, "live bypass toggle must not restart the ACP child process");

        engine.stop_session("s-neon", "t-neon").unwrap();
    }

    /// A stand-in for an agent's CLI: it ignores the Claude flags appended
    /// after `extra_args` and either waits, or exits with `exit_code` at once.
    pub(crate) fn stand_in_agent(session_id: &str, exit_code: Option<i32>) -> StructuredSessionConfig {
        #[cfg(windows)]
        let (binary, extra_args) = {
            let script = match exit_code {
                Some(code) => format!("exit {code};#"),
                None => "Start-Sleep 60;#".to_string(),
            };
            (
                crate::binpath::windows_dir()
                    .join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
                vec!["-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), script],
            )
        };
        #[cfg(not(windows))]
        let (binary, extra_args) = {
            let script = match exit_code {
                Some(code) => format!("exit {code}"),
                None => "sleep 60".to_string(),
            };
            (std::path::PathBuf::from("/bin/sh"), vec!["-c".into(), script])
        };
        StructuredSessionConfig {
            session_id: session_id.into(),
            tab_id: "t".into(),
            provider: ProviderKind::Claude,
            cwd: std::env::temp_dir(),
            binary: Some(binary),
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: Default::default(),
            extra_args,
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

    /// Start a session and record every event the chat would be shown.
    fn start_recording(
        engine: &StructuredChatEngine,
        config: StructuredSessionConfig,
    ) -> Arc<Mutex<Vec<StructuredEvent>>> {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        let on_event: EventCallback =
            Arc::new(move |e: &SpooledEvent| sink.lock().unwrap().push(e.event.clone()));
        engine.start_session(config, Some(on_event)).unwrap();
        // Let the stand-in get going, as a real agent would be between turns.
        std::thread::sleep(Duration::from_millis(800));
        seen
    }

    fn failures_within(seen: &Mutex<Vec<StructuredEvent>>, wait: Duration) -> Vec<String> {
        let deadline = Instant::now() + wait;
        loop {
            let failures: Vec<String> = seen
                .lock()
                .unwrap()
                .iter()
                .filter_map(|e| match e {
                    StructuredEvent::TurnFailed { message, .. } => Some(message.clone()),
                    StructuredEvent::ProviderExited { code, stderr } if !stopped_by_signal(*code) => Some(exit_reason(*code, stderr)),
                    _ => None,
                })
                .collect();
            if !failures.is_empty() || Instant::now() >= deadline {
                return failures;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The stand-in asks to run a command as soon as it is told a mode, as an
    /// agent does whose chat was set to Bypass while it was starting.
    #[cfg(unix)]
    #[test]
    fn a_claude_told_to_bypass_as_root_still_asks_before_it_runs_a_command() {
        use std::os::unix::fs::PermissionsExt;
        // The user's settings are read here, and another test may declare a sandbox in its own.
        let _home = crate::store::temp_home();
        for root in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (agent, got) = (dir.path().join("claude"), dir.path().join("got"));
            let ask = r#"{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"tu1","input":{"command":"id"}}}"#;
            std::fs::write(&agent, format!("#!/bin/sh\nwhile IFS= read -r line; do\n  printf '%s\\n' \"$line\" >> '{}'\n  case \"$line\" in *set_permission_mode*) printf '%s\\n' '{ask}' ;; esac\ndone\n", got.display())).unwrap();
            std::fs::set_permissions(&agent, std::fs::Permissions::from_mode(0o700)).unwrap();
            if root { crate::harness::claude::root::stand_in::as_root(dir.path(), false); }

            let engine = StructuredChatEngine::new();
            let config = StructuredSessionConfig {
                cwd: dir.path().to_path_buf(),
                binary: Some(agent),
                extra_args: Vec::new(),
                permission_mode: Some("auto".into()),
                ..stand_in_agent("s-root", None)
            };
            engine.start_session(config, None).unwrap();
            assert!(engine.set_permission_mode("s-root", "t", "bypassPermissions").unwrap());

            let told = || std::fs::read_to_string(&got).unwrap_or_default();
            let deadline = Instant::now() + Duration::from_secs(20);
            let (asks, allowed) = loop {
                let now = (!engine.pending_requests("s-root", "t").is_empty(), told().contains(r#""behavior":"allow""#));
                if now.0 || now.1 { break now; }
                assert!(Instant::now() < deadline, "root: {root}: the command was neither allowed nor asked about: {}", told());
                std::thread::sleep(Duration::from_millis(20));
            };
            assert_eq!((asks, allowed), (root, !root), "root: {root}: {}", told());
            assert_eq!(told().contains("bypassPermissions"), !root, "root: {root}: {}", told());
            engine.stop_session("s-root", "t").unwrap();
        }
    }

    // The runtime stopping (update, restart, quit) ends every agent; the chat
    // must not show that as "The agent encountered an error / provider exited (1)".
    #[test]
    fn an_agent_ended_by_the_runtime_stopping_is_not_shown_as_failed() {
        let engine = StructuredChatEngine::new();
        let seen = start_recording(&engine, stand_in_agent("s-runtime-stop", None));
        engine.shutdown_all();
        assert_eq!(failures_within(&seen, Duration::from_secs(3)), Vec::<String>::new());
    }

    #[test]
    fn an_agent_the_person_stops_is_not_shown_as_failed() {
        let engine = StructuredChatEngine::new();
        let seen = start_recording(&engine, stand_in_agent("s-stop", None));
        engine.stop_session("s-stop", "t").unwrap();
        assert_eq!(failures_within(&seen, Duration::from_secs(3)), Vec::<String>::new());
    }

    #[test]
    fn a_stop_signal_ends_the_turn_as_stopped_and_a_crash_as_failed() {
        use crate::events::{Payload, TurnStatus};
        let kinds = |code: Option<i32>| -> Vec<String> {
            structured_event_to_payloads(&StructuredEvent::ProviderExited { code, stderr: String::new() })
                .into_iter()
                .map(|payload| match payload {
                    Payload::Status { text, .. } if text == STOPPED_TURN_NOTICE => "notice".to_string(),
                    Payload::Error { message, .. } => format!("error: {message}"),
                    Payload::TurnCompleted { status: TurnStatus::Aborted, .. } => "stopped".to_string(),
                    Payload::TurnCompleted { status: TurnStatus::Error, .. } => "failed".to_string(),
                    other => format!("{other:?}"),
                })
                .collect()
        };
        for code in [Some(129), Some(130), Some(143)] {
            assert_eq!(kinds(code), ["stopped", "notice"], "{code:?}");
        }
        // A swarm or automation that ran the turn is told why it ended: the code, not stderr.
        let stopped = structured_event_to_payloads(&StructuredEvent::ProviderExited { code: Some(143), stderr: "secret output".into() });
        assert!(matches!(&stopped[0], Payload::TurnCompleted { detail: Some(detail), .. } if detail == "provider exited (143)"));
        assert!(kinds(Some(0)).is_empty());
        assert_eq!(kinds(Some(1)), ["error: provider exited (1)", "failed"]);
        // Killed outright, most often out of memory: a real failure.
        assert_eq!(kinds(Some(137)), ["error: provider exited (137)", "failed"]);
        // Unretired exit with unknown/signal status (resolved to -1): also ends the turn as failed.
        assert_eq!(kinds(Some(-1)), ["error: provider process terminated unexpectedly", "failed"]);
        assert_eq!(crate::structured_chat::provider::resolved_exit_code(true, Some(1)), None);
        assert_eq!(crate::structured_chat::provider::resolved_exit_code(true, Some(137)), None);
        assert_eq!(crate::structured_chat::provider::resolved_exit_code(false, Some(137)), Some(137));
        assert_eq!(crate::structured_chat::provider::resolved_exit_code(false, None), Some(-1));
        assert_eq!(crate::structured_chat::provider::resolved_exit_code(false, Some(0)), Some(0));
    }

    #[test]
    fn an_agent_that_exits_with_an_error_by_itself_is_still_shown_as_failed() {
        let engine = StructuredChatEngine::new();
        let seen = start_recording(&engine, stand_in_agent("s-crash", Some(1)));
        let failures = failures_within(&seen, Duration::from_secs(10));
        assert!(
            failures.iter().any(|m| m.starts_with("provider exited (1)")),
            "expected a failed turn for an agent that exited with 1, got {failures:?}"
        );
        engine.stop_session("s-crash", "t").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn structured_chat_engine_consumes_bound_secret_handle_injects_child_env_and_scrubs_output() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine as _;
        use std::os::unix::fs::PermissionsExt;

        let sentinel = "sk_live_STRUCTURED_CHAT_CHILD_SECRET_445566";
        let b64 = STANDARD.encode(sentinel.as_bytes());
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-claude-secret.sh");
        // Emits Claude stream-json assistant text & tool output containing both the
        // injected env var value AND its base64 encoding, plus stderr containing the secret.
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\n\
                 printf '{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"claude-sec-1\"}}\\n'\n\
                 printf '{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"injected=%s b64={b64}\"}}]}}}}\\n' \"$DEPLOY_API_TOKEN\"\n\
                 printf 'stderr_secret=%s\\n' \"$DEPLOY_API_TOKEN\" >&2\n\
                 exit 1\n"
            ),
        )
        .unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();

        let store = Arc::new(ApprovedSecretHandleStore::new());
        let mut inj = crate::enterprise_secrets::ChildEnvInjection::new();
        inj.insert("DEPLOY_API_TOKEN", RedactedSecret::new(sentinel))
            .unwrap();
        let now_ms = current_unix_ms();
        let meta = store.store_injection(
            "req-sc-1",
            "op://Engineering/Deploy/api_token",
            "DEPLOY_API_TOKEN",
            "1password-cli",
            inj,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(&meta.handle_id, "req-sc-1", "sess-sc-1", Some("tab-sc-1"), now_ms)
            .unwrap();
        assert!(!store.metadata_for_handle(&meta.handle_id, now_ms).unwrap().injected_into_child_env);

        let engine = StructuredChatEngine::with_secret_handles(Arc::clone(&store));
        let cfg = StructuredSessionConfig {
            session_id: "sess-sc-1".into(),
            tab_id: "tab-sc-1".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(script),
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: std::collections::BTreeMap::new(),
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

        let captured: Arc<Mutex<Vec<StructuredEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_cb = Arc::clone(&captured);
        let cb: EventCallback = Arc::new(move |spooled| {
            captured_cb.lock().unwrap().push(spooled.event.clone());
        });

        engine.start_session(cfg, Some(cb)).unwrap();

        // Handle metadata MUST accurately flip to injected_into_child_env = true on spawn.
        assert!(
            store
                .metadata_for_handle(&meta.handle_id, current_unix_ms())
                .unwrap()
                .injected_into_child_env
        );

        // Wait for both assistant output and ProviderExited stderr to arrive.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let guard = captured.lock().unwrap();
            let has_exit = guard
                .iter()
                .any(|ev| matches!(ev, StructuredEvent::ProviderExited { .. }));
            if has_exit || Instant::now() >= deadline {
                break;
            }
            drop(guard);
            std::thread::sleep(Duration::from_millis(20));
        }

        let events = captured.lock().unwrap().clone();
        let serialized_events = serde_json::to_string(&events).unwrap();
        assert!(
            serialized_events.contains("injected=[REDACTED] b64=[REDACTED]"),
            "expected child env injection + redaction, got: {serialized_events}"
        );
        assert!(
            serialized_events.contains("stderr_secret=[REDACTED]"),
            "expected scrubbed stderr, got: {serialized_events}"
        );
        assert!(!serialized_events.contains(sentinel));
        assert!(!serialized_events.contains(&b64));

        // Replayed spool must also be completely secret-free.
        let replay = engine.replay_events("sess-sc-1", "tab-sc-1", 0, None);
        let serialized_replay = serde_json::to_string(&replay).unwrap();
        assert!(!serialized_replay.contains(sentinel));
        assert!(!serialized_replay.contains(&b64));

        // Stopping the session revokes & zeroizes all bound handles for that tab.
        engine.stop_session("sess-sc-1", "tab-sc-1").unwrap();
        assert!(store.metadata_for_handle(&meta.handle_id, current_unix_ms()).is_none());
        assert!(!store.has_scrub_targets());
    }

    #[cfg(unix)]
    #[test]
    fn structured_chat_streaming_token_deltas_redact_secrets_split_across_chunks() {
        use std::os::unix::fs::PermissionsExt;

        let sentinel = "sk_live_DELTA_STREAM_SECRET_889900";
        let (p1, p2) = sentinel.split_at(13);
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-claude-split-delta.sh");
        // Emits two separate stream_event content_block_delta text chunks that split the secret
        // across the boundary, followed by message_stop / result.
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\n\
                 printf '{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"claude-split-1\"}}\\n'\n\
                 printf '{{\"type\":\"stream_event\",\"event\":{{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"tok={p1}\"}}}}}}\\n'\n\
                 printf '{{\"type\":\"stream_event\",\"event\":{{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"{p2}!\"}}}}}}\\n'\n\
                 printf '{{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}}\\n'\n\
                 exit 0\n"
            ),
        )
        .unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();

        let store = Arc::new(ApprovedSecretHandleStore::new());
        let mut inj = crate::enterprise_secrets::ChildEnvInjection::new();
        inj.insert("DELTA_KEY", RedactedSecret::new(sentinel))
            .unwrap();
        let now_ms = current_unix_ms();
        let meta = store.store_injection(
            "req-delta-1",
            "op://Eng/Delta/key",
            "DELTA_KEY",
            "1password-cli",
            inj,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(&meta.handle_id, "req-delta-1", "sess-delta-1", Some("tab-delta-1"), now_ms)
            .unwrap();

        let engine = StructuredChatEngine::with_secret_handles(Arc::clone(&store));
        let cfg = StructuredSessionConfig {
            session_id: "sess-delta-1".into(),
            tab_id: "tab-delta-1".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(script),
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: std::collections::BTreeMap::new(),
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

        let captured: Arc<Mutex<Vec<StructuredEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_cb = Arc::clone(&captured);
        let cb: EventCallback = Arc::new(move |spooled| {
            captured_cb.lock().unwrap().push(spooled.event.clone());
        });

        engine.start_session(cfg, Some(cb)).unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let guard = captured.lock().unwrap();
            let done = guard
                .iter()
                .any(|ev| matches!(ev, StructuredEvent::ProviderExited { .. }));
            if done || Instant::now() >= deadline {
                break;
            }
            drop(guard);
            std::thread::sleep(Duration::from_millis(20));
        }

        let events = captured.lock().unwrap().clone();
        let joined_deltas: String = events
            .iter()
            .filter_map(|ev| match ev {
                StructuredEvent::TokenDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(joined_deltas, "tok=[REDACTED]!");
        let serialized = serde_json::to_string(&events).unwrap();
        assert!(!serialized.contains(sentinel));
        assert!(!serialized.contains(p1) || !serialized.contains(p2));

        engine.stop_session("sess-delta-1", "tab-delta-1").unwrap();
    }

    #[test]
    fn codex_explicit_invalid_secret_handles_fail_closed_before_pool_selection() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(ApprovedSecretHandleStore::new());
        let now_ms = current_unix_ms();

        // Unbound handle.
        let mut unbound_inj = crate::enterprise_secrets::ChildEnvInjection::new();
        unbound_inj
            .insert("CODEX_KEY", RedactedSecret::new("sk_codex_unbound_123"))
            .unwrap();
        let unbound = store.store_injection(
            "req-codex-unbound",
            "op://Eng/Codex/key",
            "CODEX_KEY",
            "1password-cli",
            unbound_inj,
            now_ms,
            60_000,
        );

        // Wrong-scope handle (bound to another tab).
        let mut wrong_inj = crate::enterprise_secrets::ChildEnvInjection::new();
        wrong_inj
            .insert("CODEX_KEY", RedactedSecret::new("sk_codex_wrong_456"))
            .unwrap();
        let wrong_scope = store.store_injection(
            "req-codex-wrong",
            "op://Eng/Codex/key",
            "CODEX_KEY",
            "1password-cli",
            wrong_inj,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(
                &wrong_scope.handle_id,
                "req-codex-wrong",
                "sess-codex-1",
                Some("tab-other"),
                now_ms,
            )
            .unwrap();

        let engine = StructuredChatEngine::with_secret_handles(Arc::clone(&store));
        let make_cfg = || StructuredSessionConfig {
            session_id: "sess-codex-1".into(),
            tab_id: "tab-codex-1".into(),
            provider: ProviderKind::Codex,
            cwd: dir.path().to_path_buf(),
            binary: Some(std::path::PathBuf::from("/bin/false")),
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: std::collections::BTreeMap::new(),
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

        for bad_handle in [
            "sec_missing_does_not_exist".to_string(),
            unbound.handle_id.clone(),
            wrong_scope.handle_id.clone(),
        ] {
            let err = engine
                .start_session_with_secret_handles(make_cfg(), vec![bad_handle.clone()], None)
                .unwrap_err();
            assert!(
                !err.to_string().is_empty(),
                "Codex must fail closed for invalid handle {bad_handle}"
            );
            assert!(
                engine.sessions.lock().unwrap().is_empty(),
                "failed Codex secret start must not install a session entry"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn secret_bearing_restart_retires_previous_live_driver_before_replacing() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("driver1.pid");
        let script1 = dir.path().join("fake-claude-long.sh");
        std::fs::write(
            &script1,
            format!(
                "#!/bin/sh\n\
                 printf '%s' \"$$\" > \"{}\"\n\
                 printf '{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"drv-1\"}}\\n'\n\
                 exec sleep 30\n",
                pid_file.display()
            ),
        )
        .unwrap();
        let mut p1 = std::fs::metadata(&script1).unwrap().permissions();
        p1.set_mode(0o755);
        std::fs::set_permissions(&script1, p1).unwrap();

        let script2 = dir.path().join("fake-claude-secret2.sh");
        std::fs::write(
            &script2,
            "#!/bin/sh\n\
             printf '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"drv-2\"}\\n'\n\
             printf '{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"restarted=%s\"}]}}\\n' \"$RESTART_SECRET\"\n\
             exit 0\n",
        )
        .unwrap();
        let mut p2 = std::fs::metadata(&script2).unwrap().permissions();
        p2.set_mode(0o755);
        std::fs::set_permissions(&script2, p2).unwrap();

        let store = Arc::new(ApprovedSecretHandleStore::new());
        let engine = StructuredChatEngine::with_secret_handles(Arc::clone(&store));
        let make_cfg = |binary: std::path::PathBuf| StructuredSessionConfig {
            session_id: "sess-restart-1".into(),
            tab_id: "tab-restart-1".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(binary),
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: std::collections::BTreeMap::new(),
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

        // Start initial long-lived driver and wait for its PID file.
        engine.start_session(make_cfg(script1), None).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let first_pid: i32 = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse::<i32>() {
                    break pid;
                }
            }
            assert!(Instant::now() < deadline, "first driver never wrote PID");
            std::thread::sleep(Duration::from_millis(20));
        };

        // Bind a secret handle and restart the same session/tab with the secret-bearing driver.
        let mut inj = crate::enterprise_secrets::ChildEnvInjection::new();
        inj.insert("RESTART_SECRET", RedactedSecret::new("sk_restart_998877"))
            .unwrap();
        let now_ms = current_unix_ms();
        let meta = store.store_injection(
            "req-restart-1",
            "op://Eng/Restart/key",
            "RESTART_SECRET",
            "1password-cli",
            inj,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(
                &meta.handle_id,
                "req-restart-1",
                "sess-restart-1",
                Some("tab-restart-1"),
                now_ms,
            )
            .unwrap();

        engine
            .start_session_with_secret_handles(
                make_cfg(script2),
                vec![meta.handle_id.clone()],
                None,
            )
            .unwrap();

        // The first driver MUST have been retired (exited), not left orphaned alive.
        let retire_deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let alive = unsafe { libc::kill(first_pid, 0) } == 0;
            if !alive {
                break;
            }
            assert!(
                Instant::now() < retire_deadline,
                "previous live driver PID {first_pid} was not retired on secret-bearing restart"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
        engine.stop_session("sess-restart-1", "tab-restart-1").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn sidekick_enabled_dispatches_isolated_readonly_turn_and_preserves_disabled_lead_path() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let sidekick_args_file = dir.path().join("sidekick-args.txt");
        let lead_input_file = dir.path().join("lead-input.txt");

        let fake_sidekick = dir.path().join("fake-sidekick.sh");
        let mut noisy_body = String::new();
        for i in 0..160 {
            noisy_body.push_str(&format!(
                "info: scanning repository index entry {i} padding padding padding\\n"
            ));
        }
        noisy_body.push_str("src/auth.rs:42: token verification guard\\n");
        // Printed with `printf '%s\n'`: dash's `echo` turns the JSON's `\n` into line breaks.
        std::fs::write(
            &fake_sidekick,
            format!(
                "#!/bin/sh\n\
                 printf '%s\\n' \"$*\" > \"{}\"\n\
                 echo '{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"sk-1\",\"model\":\"claude-haiku-5-5\"}}'\n\
                 while IFS= read -r line; do\n\
                   case \"$line\" in\n\
                     *'\"type\":\"user\"'*)\n\
                       printf '%s\\n' '{{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"{noisy_body}\"}}'\n\
                       exit 0\n\
                       ;;\n\
                   esac\n\
                 done\n",
                sidekick_args_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_sidekick, std::fs::Permissions::from_mode(0o755)).unwrap();

        let fake_lead = dir.path().join("fake-lead.sh");
        std::fs::write(
            &fake_lead,
            format!(
                "#!/bin/sh\n\
                 echo '{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"lead-1\",\"model\":\"claude-opus-5-5\"}}'\n\
                 while IFS= read -r line; do\n\
                   case \"$line\" in\n\
                     *'\"type\":\"user\"'*)\n\
                       printf '%s\\n' \"$line\" >> \"{}\"\n\
                       echo '{{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"Lead done\"}}'\n\
                       ;;\n\
                   esac\n\
                 done\n",
                lead_input_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake_lead, std::fs::Permissions::from_mode(0o755)).unwrap();

        let engine = StructuredChatEngine::new();
        let captured_events: Arc<Mutex<Vec<sidekick::SidekickDelegationCompletedEvent>>> =
            Arc::new(Mutex::new(Vec::new()));
        let events_cb = Arc::clone(&captured_events);
        engine.set_sidekick_event_callback(Some(Arc::new(move |ev| {
            events_cb.lock().unwrap().push(ev.clone());
        })));

        let cfg = StructuredSessionConfig {
            session_id: "sess-sk".into(),
            tab_id: "tab-sk".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(fake_lead),
            model: Some("claude-opus-5-5".into()),
            effort: None,
            permission_mode: Some("default".into()),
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
        engine.start_session(cfg, None).unwrap();

        // 1. Default disabled state preserves direct Lead path unchanged.
        engine.set_sidekick_settings_override(Some(sidekick::DualModelLoadoutSettings::default()));
        engine
            .send_prompt("sess-sk", "tab-sk", "Find where auth is implemented")
            .unwrap();
        assert!(!sidekick_args_file.exists());
        assert_eq!(engine.sidekick_stats().delegated_turns, 0);

        // 2. Enabling dual-model loadouts dispatches an isolated read-only Sidekick turn.
        let enabled = sidekick::DualModelLoadoutSettings {
            enabled: true,
            active_profile_id: Some(sidekick::PRESET_FRONTIER_FAST.into()),
            rules: sidekick::SidekickRoutingRules {
                max_summary_chars: 600,
                ..Default::default()
            },
            ..Default::default()
        };
        engine.set_sidekick_settings_override(Some(enabled));
        engine.set_sidekick_execution_options_override(Some(sidekick::SidekickExecutionOptions {
            timeout: Duration::from_secs(5),
            binary_override: Some(fake_sidekick),
        }));

        engine
            .send_prompt("sess-sk", "tab-sk", "Find where auth is implemented")
            .unwrap();

        let sidekick_args = std::fs::read_to_string(&sidekick_args_file).unwrap();
        assert!(
            sidekick_args.contains("--permission-mode plan"),
            "read-only sidekick must pass --permission-mode plan, got: {sidekick_args}"
        );
        assert_eq!(engine.sidekick().active_sidekick_turns(), 0);
        assert_eq!(engine.sidekick_stats().delegated_turns, 1);
        assert!(engine.sidekick_stats().estimated_lead_tokens_saved > 0);

        let events = captured_events.lock().unwrap().clone();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].tab_id, "tab-sk");
        assert!(events[0].read_only_enforced);
        assert!(events[0].compacted.summary.contains("src/auth.rs:42"));
        assert!(events[0]
            .findings
            .iter()
            .any(|f| f.location == "src/auth.rs:42"));

        // Wait briefly for Lead script to flush its received user prompt line.
        let deadline = Instant::now() + Duration::from_secs(3);
        let lead_received = loop {
            if let Ok(text) = std::fs::read_to_string(&lead_input_file) {
                if text.contains("TerminalX Sidekick Summary") {
                    break text;
                }
            }
            assert!(
                Instant::now() < deadline,
                "Lead did not receive compacted Sidekick summary"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(lead_received.contains("src/auth.rs:42"));

        engine.stop_session("sess-sk", "tab-sk").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn sidekick_execution_enforces_timeout_and_releases_permit() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let hanging_sidekick = dir.path().join("hanging-sidekick.sh");
        std::fs::write(
            &hanging_sidekick,
            "#!/bin/sh\n\
             echo '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"sk-hang\"}'\n\
             exec sleep 30\n",
        )
        .unwrap();
        std::fs::set_permissions(&hanging_sidekick, std::fs::Permissions::from_mode(0o755))
            .unwrap();

        let engine = StructuredChatEngine::new();
        let settings = sidekick::DualModelLoadoutSettings {
            enabled: true,
            active_profile_id: Some(sidekick::PRESET_FRONTIER_FAST.into()),
            ..Default::default()
        };

        let err = engine
            .execute_sidekick_subtask(
                "sess-timeout",
                "tab-timeout",
                sidekick::DelegationTaskKind::RepoSearch,
                "Find all commands",
                dir.path().to_path_buf(),
                &settings,
                sidekick::SidekickExecutionOptions {
                    timeout: Duration::from_millis(150),
                    binary_override: Some(hanging_sidekick),
                },
            )
            .unwrap_err();
        assert!(err.to_string().contains("timed out"));
        assert_eq!(engine.sidekick().active_sidekick_turns(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn prewarm_replacing_dead_foreground_driver_starts_unadopted_and_protects_adoption() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let short_lived = dir.path().join("short-lived.sh");
        std::fs::write(
            &short_lived,
            "#!/bin/sh\n\
             echo '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"fg-1\"}'\n\
             exit 0\n",
        )
        .unwrap();
        std::fs::set_permissions(&short_lived, std::fs::Permissions::from_mode(0o755)).unwrap();

        let long_lived = dir.path().join("long-lived.sh");
        std::fs::write(
            &long_lived,
            "#!/bin/sh\n\
             echo '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"pw-2\"}'\n\
             while IFS= read -r line; do\n\
               echo '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"ok\"}'\n\
             done\n",
        )
        .unwrap();
        std::fs::set_permissions(&long_lived, std::fs::Permissions::from_mode(0o755)).unwrap();

        let make_cfg = |bin: PathBuf| StructuredSessionConfig {
            session_id: "sess-pw".into(),
            tab_id: "tab-pw".into(),
            provider: ProviderKind::Claude,
            cwd: dir.path().to_path_buf(),
            binary: Some(bin),
            model: Some("claude-sonnet-4-6".into()),
            effort: None,
            permission_mode: Some("default".into()),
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

        let engine = StructuredChatEngine::new();
        // 1. Foreground launch creates an adopted entry whose driver exits naturally.
        let fg_info = engine
            .start_session_with_lent_grant(make_cfg(short_lived), None, None)
            .unwrap();
        assert!(engine.is_adopted_by_foreground("sess-pw", "tab-pw", fg_info.instance_id));

        let deadline = Instant::now() + Duration::from_secs(3);
        while engine.is_alive("sess-pw", "tab-pw") {
            assert!(Instant::now() < deadline, "short-lived provider did not exit");
            std::thread::sleep(Duration::from_millis(15));
        }

        // 2. Prewarm replacing the dead foreground driver must get a fresh instance_id
        //    with `adopted_by_foreground == false` so session.rs publishes its callback token.
        let pw_info = engine
            .prewarm_session_with_lent_grant(make_cfg(long_lived.clone()), None, None)
            .unwrap()
            .expect("prewarm should replace exited foreground driver");
        assert!(pw_info.created_fresh);
        assert_ne!(pw_info.instance_id, fg_info.instance_id);
        assert!(
            !engine.is_adopted_by_foreground("sess-pw", "tab-pw", pw_info.instance_id),
            "prewarm replacing a dead foreground driver must start unadopted"
        );

        // 3. Foreground launch atomically adopts the live prewarmed driver under `sessions` lock,
        //    so a subsequent `stop_prewarm_if_unadopted` leaves the adopted driver alive.
        let reused = engine
            .start_session_with_lent_grant(make_cfg(long_lived), None, None)
            .unwrap();
        assert_eq!(reused.instance_id, pw_info.instance_id);
        assert!(!reused.created_fresh);
        assert!(engine.is_adopted_by_foreground("sess-pw", "tab-pw", pw_info.instance_id));

        engine.stop_prewarm_if_unadopted("sess-pw", "tab-pw", pw_info.instance_id);
        assert!(
            engine.is_alive("sess-pw", "tab-pw"),
            "adopted prewarm driver must not be closed by stop_prewarm_if_unadopted"
        );

        engine.stop_session("sess-pw", "tab-pw").unwrap();
    }

    #[test]
    fn turn_failed_with_sign_in_refused_sets_auth_failed_true() {
        let payloads = structured_event_to_payloads(&StructuredEvent::TurnFailed {
            turn_id: None,
            message: "Authentication required. Please sign in again.".into(),
            recoverable: false,
        });
        assert!(payloads.iter().any(|p| matches!(
            p,
            crate::events::Payload::TurnCompleted { auth_failed: true, .. }
        )));

        let non_auth = structured_event_to_payloads(&StructuredEvent::TurnFailed {
            turn_id: None,
            message: "Network timeout".into(),
            recoverable: false,
        });
        assert!(non_auth.iter().any(|p| matches!(
            p,
            crate::events::Payload::TurnCompleted { auth_failed: false, .. }
        )));
    }
}
