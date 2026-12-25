//! Switch to another agent automatically within the same session when the
//! active agent hits its usage / quota limit.
//!
//! Works alongside same-agent multi-account switching (`session_account_switch.rs`):
//! - If same-agent account switching is enabled and another account of the same
//!   agent has room, that handles the limit natively with zero handoff overhead.
//! - Otherwise (single account, switching off, non-Claude/Codex harness, or all
//!   accounts of the current agent exhausted), this module prepares the session's
//!   full continuation context (`continuation::prepare` + `continuation::build_prompt`),
//!   adds a new tab for the next available agent in `settings.agents.failover.chain`
//!   **inside the same session** (sharing the same workspace, branch, and files),
//!   switches active focus to it, and sends the handoff prompt so work resumes
//!   automatically from the last checkpoint.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::*;
use crate::store::settings::{AgentFailoverSettings, AgentFailoverTarget};

/// Delay after turn end so any turn-end bookkeeping or same-agent account switch
/// settles first.
const AFTER_TURN: Duration = Duration::from_millis(1_800);
/// Default cooldown for an agent that hit its quota without reporting a reset time.
pub const EXHAUSTED_COOLDOWN_MS: i64 = 30 * 60_000;
/// Cooldown for a fallback target that failed to start or receive the handoff.
pub const FAILED_TARGET_COOLDOWN_MS: i64 = 10 * 60_000;
/// Rolling window used to cap automatic switches per session (`max_hops`).
pub const HOP_WINDOW_MS: i64 = 30 * 60_000;
/// "No fallback agent available" is repeated in a tab no sooner than this.
const NONE_TOLD_AGAIN_MS: i64 = 30 * 60_000;
/// Switch log retention window.
pub const LOG_DAYS: i64 = 30;
pub const LOG_FILE: &str = "agent-failover-switches.jsonl";
/// Event emitted to desktop windows when automatic agent failover acts.
pub const FAILOVER_EVENT: &str = "agent_failover";

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Outcome recorded in the failover log and emitted to desktop windows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FailoverOutcome {
    /// Opened a new agent tab in the same session and handed off the conversation.
    Switched,
    /// No eligible fallback agent was available.
    NoneAvailable,
    /// Starting or handing off to a candidate fallback agent failed.
    Failed,
}

/// Live notification sent to desktop windows on `agent_failover`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailoverNotice {
    pub session_id: String,
    pub from_tab_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_tab_id: Option<String>,
    pub from_harness: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_model: Option<String>,
    pub outcome: FailoverOutcome,
    /// Human-readable status line shown in the tab and notification body.
    pub text: String,
    /// Whether the user's failover setting requests a notification.
    pub notify: bool,
}

/// One persisted line in `$TERMINALX_HOME/agent-failover-switches.jsonl`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailoverLogEntry {
    pub at: i64,
    pub session_id: String,
    pub from_tab_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub from_harness: String,
    pub from_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_model: Option<String>,
    pub outcome: FailoverOutcome,
    pub reason: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Exhausted {
    at: i64,
    resets_at: Option<i64>,
}

impl Exhausted {
    fn active(&self, now: i64) -> bool {
        match self.resets_at {
            Some(reset) => reset > now,
            None => now - self.at < EXHAUSTED_COOLDOWN_MS,
        }
    }
}

#[derive(Clone, Debug, Default)]
struct TabState {
    /// Tab observed a `UsageLimit` failure and is owed a failover check.
    limit_pending: bool,
    /// Optional reset deadline reported by the provider on the limit error.
    resets_at: Option<i64>,
    /// A failover attempt is currently running for this tab.
    in_flight: bool,
    /// This specific tab has already been handed off to a successor tab.
    handed_off: bool,
    /// Last time "no fallback available" was posted in this tab.
    none_told_at: Option<i64>,
}

/// In-memory state kept by `SessionManager` for cross-agent failover decisions.
#[derive(Debug, Default)]
pub(crate) struct Memory {
    tabs: HashMap<String, TabState>,
    exhausted: HashMap<String, Exhausted>,
    failed_targets: HashMap<(String, String), i64>,
    session_hops: HashMap<String, Vec<i64>>,
}

fn target_key(harness: &str, model: &str) -> (String, String) {
    (harness.to_ascii_lowercase(), model.trim().to_ascii_lowercase())
}

impl Memory {
    fn tab(&mut self, key: &str) -> &mut TabState {
        self.tabs.entry(key.to_string()).or_default()
    }

    pub(crate) fn mark_exhausted(&mut self, harness: &str, now: i64, resets_at: Option<i64>) {
        self.exhausted.insert(harness.to_ascii_lowercase(), Exhausted { at: now, resets_at });
    }

    pub(crate) fn clear_exhausted(&mut self, harness: &str) {
        self.exhausted.remove(&harness.to_ascii_lowercase());
    }

    pub(crate) fn is_exhausted(&self, harness: &str, now: i64) -> bool {
        self.exhausted
            .get(&harness.to_ascii_lowercase())
            .is_some_and(|ex| ex.active(now))
    }

    pub(crate) fn mark_failed(&mut self, harness: &str, model: &str, now: i64) {
        self.failed_targets.insert(target_key(harness, model), now);
    }

    pub(crate) fn is_failed(&self, harness: &str, model: &str, now: i64) -> bool {
        self.failed_targets
            .get(&target_key(harness, model))
            .is_some_and(|at| now - *at < FAILED_TARGET_COOLDOWN_MS)
    }

    pub(crate) fn recent_hops(&self, session_id: &str, now: i64) -> usize {
        self.session_hops
            .get(session_id)
            .map(|hops| hops.iter().filter(|at| now - **at < HOP_WINDOW_MS).count())
            .unwrap_or(0)
    }

    pub(crate) fn record_hop(&mut self, session_id: &str, now: i64) {
        let hops = self.session_hops.entry(session_id.to_string()).or_default();
        hops.retain(|at| now - *at < HOP_WINDOW_MS);
        hops.push(now);
    }

    pub(crate) fn prune(&mut self, now: i64) {
        self.exhausted.retain(|_, ex| ex.active(now));
        self.failed_targets.retain(|_, at| now - *at < FAILED_TARGET_COOLDOWN_MS);
        self.session_hops.retain(|_, hops| {
            hops.retain(|at| now - *at < HOP_WINDOW_MS);
            !hops.is_empty()
        });
    }
}

/// Pure decision returned by [`decide_target`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FailoverDecision {
    Switch(AgentFailoverTarget),
    HopLimitReached { hops: usize, max_hops: u32 },
    NoneAvailable { skipped_exhausted: usize, skipped_unavailable: usize },
}

/// Choose the next eligible fallback agent from `settings.chain` without side effects.
#[allow(clippy::too_many_arguments)]
pub fn decide_target(
    settings: &AgentFailoverSettings,
    current_harness: &str,
    current_model: &str,
    available_harnesses: &HashSet<String>,
    exhausted_by_usage: &HashSet<String>,
    memory: &Memory,
    session_id: &str,
    now: i64,
) -> FailoverDecision {
    let hops = memory.recent_hops(session_id, now);
    if hops >= settings.max_hops as usize {
        return FailoverDecision::HopLimitReached { hops, max_hops: settings.max_hops };
    }
    let current_lower = current_harness.to_ascii_lowercase();
    let current_model_lower = current_model.trim().to_ascii_lowercase();
    let mut skipped_exhausted = 0usize;
    let mut skipped_unavailable = 0usize;

    for target in &settings.chain {
        let id_lower = target.harness.to_ascii_lowercase();
        let target_model_lower = target.model.trim().to_ascii_lowercase();
        if id_lower.is_empty()
            || (id_lower == current_lower
                && (target_model_lower.is_empty() || target_model_lower == current_model_lower))
        {
            continue;
        }
        if !available_harnesses.contains(&id_lower) {
            skipped_unavailable += 1;
            continue;
        }
        if memory.is_exhausted(&id_lower, now)
            || memory.is_failed(&id_lower, &target.model, now)
            || exhausted_by_usage.contains(&id_lower)
        {
            skipped_exhausted += 1;
            continue;
        }
        return FailoverDecision::Switch(target.clone());
    }

    FailoverDecision::NoneAvailable { skipped_exhausted, skipped_unavailable }
}

// --------------------------------------------------------------------- log

pub fn log_path(root: &Path) -> PathBuf {
    root.join(LOG_FILE)
}

fn log_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    &LOCK
}

pub fn read_log_in(root: &Path, now: i64) -> Vec<FailoverLogEntry> {
    let Ok(text) = std::fs::read_to_string(log_path(root)) else {
        return Vec::new();
    };
    let horizon = now - LOG_DAYS * 24 * 60 * 60_000;
    text.lines()
        .filter_map(|line| serde_json::from_str::<FailoverLogEntry>(line).ok())
        .filter(|entry| entry.at >= horizon)
        .collect()
}

pub fn append_log_in(root: &Path, entry: &FailoverLogEntry) -> Result<()> {
    let _held = log_lock().lock().unwrap_or_else(|error| error.into_inner());
    let mut entries = read_log_in(root, entry.at);
    entries.push(entry.clone());
    let mut text = String::new();
    for item in &entries {
        text.push_str(&serde_json::to_string(item)?);
        text.push('\n');
    }
    crate::store::write_atomic(&log_path(root), text.as_bytes())
}

/// Failover log of this computer, newest first.
pub fn read_log(now: i64) -> Result<Vec<FailoverLogEntry>> {
    let mut entries = read_log_in(&crate::store::root()?, now);
    entries.reverse();
    Ok(entries)
}

pub fn append_log(entry: &FailoverLogEntry) {
    match crate::store::root() {
        Ok(root) => {
            if let Err(error) = append_log_in(&root, entry) {
                log::warn!("write the agent failover log: {error:#}");
            }
        }
        Err(error) => log::warn!("write the agent failover log: {error:#}"),
    }
}

fn target_display_label(target: &AgentFailoverTarget) -> String {
    let agent = crate::harness::agent_name(&target.harness);
    if target.model.trim().is_empty() {
        agent.into_owned()
    } else {
        format!("{agent} ({})", target.model.trim())
    }
}

/// Determine harnesses whose live polled usage snapshot shows 100% usage across
/// every known account (and no account with headroom).
fn exhausted_harnesses_from_usage(snapshot: &crate::status::usage::UsageSnapshot, now: i64) -> HashSet<String> {
    let mut out = HashSet::new();
    let window_full = |windows: &[crate::status::usage::UsageWindow]| -> bool {
        !windows.is_empty()
            && windows.iter().any(|w| {
                !w.stale
                    && w.used_percent >= 100.0
                    && w.resets_at.is_none_or(|reset| reset > now)
            })
    };

    // Multi-account entries take precedence when present for an agent.
    let mut by_agent: HashMap<String, Vec<bool>> = HashMap::new();
    for account in &snapshot.accounts {
        let key = account.agent.to_ascii_lowercase();
        let is_full = window_full(&account.usage.windows);
        by_agent.entry(key).or_default().push(is_full);
    }
    for (agent, flags) in &by_agent {
        if !flags.is_empty() && flags.iter().all(|full| *full) {
            out.insert(agent.clone());
        }
    }

    // Single-account primary windows (`snapshot.windows`) for agents not listed in `accounts`.
    let mut single: HashMap<String, Vec<crate::status::usage::UsageWindow>> = HashMap::new();
    for window in &snapshot.windows {
        let key = window.agent.to_ascii_lowercase();
        if by_agent.contains_key(&key) {
            continue;
        }
        single.entry(key).or_default().push(window.clone());
    }
    for (agent, windows) in single {
        if window_full(&windows) {
            out.insert(agent);
        }
    }
    out
}

impl SessionManager {
    fn failover_memory(&self) -> MutexGuard<'_, Memory> {
        self.agent_failover.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(super) fn is_failover_handed_off(&self, session_id: &str, tab_id: &str) -> bool {
        self.failover_memory()
            .tabs
            .get(&key_of(session_id, tab_id))
            .is_some_and(|t| t.handed_off)
    }

    pub(super) fn is_failover_active_or_handed_off(&self, session_id: &str, tab_id: &str) -> bool {
        self.failover_memory()
            .tabs
            .get(&key_of(session_id, tab_id))
            .is_some_and(|t| t.handed_off || t.in_flight)
    }

    /// Observe every main-tab payload under the tab's lock: record quota limits
    /// and schedule automatic failover once the turn closes.
    pub(super) fn agent_failover_observe(&self, rt: &TabRuntime, payload: &Payload) {
        let key = key_of(&rt.session_id, &rt.tab_id);
        let now = now_ms();
        match payload {
            Payload::UserMessage { queued: false, .. } => {
                let mut memory = self.failover_memory();
                let tab = memory.tab(&key);
                tab.limit_pending = false;
                tab.handed_off = false;
            }
            Payload::TurnCompleted { status: TurnStatus::Ok, auth_failed: false, .. } => {
                self.failover_memory().clear_exhausted(&rt.harness);
            }
            _ => {}
        }
        if recovery::failure(payload) == Some(RecoveryKind::UsageLimit) {
            let resets_at = match payload {
                Payload::RateLimited { resets_at, .. } => resets_at.and_then(|at| i64::try_from(at).ok()),
                _ => None,
            };
            {
                let mut memory = self.failover_memory();
                memory.mark_exhausted(&rt.harness, now, resets_at);
                let tab = memory.tab(&key);
                tab.limit_pending = true;
                tab.resets_at = resets_at;
            }
            if !rt.turn_open {
                self.agent_failover_soon(&rt.session_id, &rt.tab_id, false);
            }
        }
    }

    /// Called after a turn boundary closes: if the turn ended on a usage limit,
    /// kick off failover evaluation off the tab lock.
    pub(super) fn agent_failover_after_turn(&self, rt: &TabRuntime) {
        let key = key_of(&rt.session_id, &rt.tab_id);
        let pending = self.failover_memory().tabs.get(&key).is_some_and(|tab| tab.limit_pending);
        if pending {
            self.agent_failover_soon(&rt.session_id, &rt.tab_id, false);
        }
    }

    /// Called by `session_account_switch` when all same-agent accounts are out
    /// of room on a limit hit, so cross-agent failover takes over immediately.
    pub(super) fn agent_failover_after_accounts_exhausted(&self, session_id: &str, tab_id: &str) {
        let key = key_of(session_id, tab_id);
        {
            let mut memory = self.failover_memory();
            memory.tab(&key).limit_pending = true;
        }
        self.agent_failover_soon(session_id, tab_id, true);
    }

    fn agent_failover_soon(&self, session_id: &str, tab_id: &str, accounts_already_exhausted: bool) {
        if !crate::store::settings::load_arc().agents.failover.enabled {
            return;
        }
        let (manager, session, tab) = (self.clone(), session_id.to_string(), tab_id.to_string());
        std::thread::spawn(move || {
            if !accounts_already_exhausted {
                std::thread::sleep(AFTER_TURN);
            }
            manager.consider_agent_failover(&session, &tab, accounts_already_exhausted);
        });
    }

    /// Evaluate and execute cross-agent failover for `(session_id, tab_id)` if
    /// eligible. Safe to call directly from tests.
    pub(crate) fn consider_agent_failover(&self, session_id: &str, tab_id: &str, accounts_already_exhausted: bool) {
        if let Err(error) = self.try_agent_failover(session_id, tab_id, accounts_already_exhausted) {
            log::warn!("automatic agent failover of {session_id}/{tab_id}: {error:#}");
        }
    }

    fn try_agent_failover(
        &self,
        session_id: &str,
        tab_id: &str,
        accounts_already_exhausted: bool,
    ) -> Result<()> {
        let settings = crate::store::settings::load_arc().agents.failover.clone();
        if !settings.enabled || settings.chain.is_empty() {
            return Ok(());
        }
        let key = key_of(session_id, tab_id);
        let now = now_ms();

        // Guard against concurrent or duplicate failover attempts for the same tab.
        {
            let mut memory = self.failover_memory();
            memory.prune(now);
            let tab = memory.tab(&key);
            if !tab.limit_pending || tab.in_flight || tab.handed_off {
                return Ok(());
            }
            tab.in_flight = true;
        }
        let _in_flight = InFlightGuard { manager: self, key: key.clone() };

        let outcome = self.run_agent_failover(session_id, tab_id, &settings, accounts_already_exhausted)?;
        if matches!(outcome, FailoverRunOutcome::Completed) {
            self.failover_memory().tab(&key).limit_pending = false;
        }
        Ok(())
    }

    fn run_agent_failover(
        &self,
        session_id: &str,
        tab_id: &str,
        settings: &AgentFailoverSettings,
        accounts_already_exhausted: bool,
    ) -> Result<FailoverRunOutcome> {
        let key = key_of(session_id, tab_id);
        let entry = index::get(session_id)?;
        // Orchestration child sessions are managed by their orchestrator.
        if entry.parent.is_some() {
            return Ok(FailoverRunOutcome::Completed);
        }
        let Some(source_tab) = entry.tab(tab_id).cloned() else {
            return Ok(FailoverRunOutcome::Completed);
        };
        // Never switch plain terminals, hand-started CLIs, or swarm workers.
        if source_tab.is_terminal()
            || source_tab.by_hand()
            || source_tab.unknown.contains_key(crate::session_ops::TAB_SWARM_WORKER)
        {
            return Ok(FailoverRunOutcome::Completed);
        }

        // Check live runtime state: never interrupt an active turn, ask card, or stop/restart.
        let mut supports_same_agent_switch = false;
        if let Some(rt_arc) = self.tabs.lock().unwrap().get(&key).cloned() {
            let rt = rt_arc.lock().unwrap();
            let asking = !rt.pending.is_empty() || (rt.status == TabStatus::Waiting && rt.recovery.is_none());
            if rt.turn_open || asking || rt.stopping || rt.stop_in_flight || rt.restart_claim.is_some() {
                return Ok(FailoverRunOutcome::Deferred);
            }
            supports_same_agent_switch = matches!(rt.engine, Engine::Cli(_) | Engine::CodexStdio(_));
        }

        // If same-agent multi-account switching supports this tab's engine and
        // has NOT already reported NoneAvailable, let same-agent switching handle it.
        if !accounts_already_exhausted
            && supports_same_agent_switch
            && self.same_agent_account_switch_can_handle(&source_tab.harness, crate::session_ops::project_key(&entry))
        {
            return Ok(FailoverRunOutcome::Deferred);
        }

        let from_label = crate::harness::agent_name(&source_tab.harness).into_owned();
        let project_path = if !entry.project_path.trim().is_empty() {
            entry.project_path.as_str()
        } else {
            entry.cwd.as_str()
        };
        let source = FailoverSource {
            session_id,
            session_title: &entry.title,
            project_path,
            tab: &source_tab,
            from_label: &from_label,
        };

        let available: HashSet<String> = crate::harness::offered()
            .into_iter()
            .filter(|h| h.available)
            .map(|h| h.id.to_ascii_lowercase())
            .collect();

        // Try eligible targets in chain order; if a target fails to open or start,
        // it is marked failed and we move on to the next candidate in the chain.
        let max_attempts = settings.chain.len().max(1);
        for _ in 0..max_attempts {
            let now = now_ms();
            let exhausted_by_usage =
                exhausted_harnesses_from_usage(&self.status.usage.snapshot(&HashSet::new()), now);

            let decision = {
                let memory = self.failover_memory();
                decide_target(
                    settings,
                    &source.tab.harness,
                    &source.tab.model,
                    &available,
                    &exhausted_by_usage,
                    &memory,
                    session_id,
                    now,
                )
            };

            match decision {
                FailoverDecision::Switch(target) => {
                    match self.execute_failover_switch(&source, &target, settings)? {
                        SwitchOutcome::Switched => return Ok(FailoverRunOutcome::Completed),
                        SwitchOutcome::TryNext => continue,
                    }
                }
                FailoverDecision::HopLimitReached { max_hops, .. } => {
                    self.report_no_failover(
                        &source,
                        format!(
                            "Automatic agent failover paused: reached the limit of {max_hops} automatic switches in this session."
                        ),
                        settings.notify,
                    );
                    return Ok(FailoverRunOutcome::Completed);
                }
                FailoverDecision::NoneAvailable { skipped_exhausted, skipped_unavailable } => {
                    let text = if skipped_exhausted > 0 {
                        format!(
                            "{from_label} hit its usage limit, and no other configured fallback agent currently has quota available."
                        )
                    } else if skipped_unavailable > 0 {
                        format!(
                            "{from_label} hit its usage limit, and no other configured fallback agent is installed on this machine."
                        )
                    } else {
                        format!(
                            "{from_label} hit its usage limit, and no fallback agent is configured to take over."
                        )
                    };
                    self.report_no_failover(&source, text, settings.notify);
                    return Ok(FailoverRunOutcome::Completed);
                }
            }
        }

        self.report_no_failover(
            &source,
            format!("{from_label} hit its usage limit, and every configured fallback agent failed to take over."),
            settings.notify,
        );
        Ok(FailoverRunOutcome::Completed)
    }

    fn execute_failover_switch(
        &self,
        source: &FailoverSource<'_>,
        target: &AgentFailoverTarget,
        settings: &AgentFailoverSettings,
    ) -> Result<SwitchOutcome> {
        let session_id = source.session_id;
        let source_tab_id = &source.tab.id;
        let from_label = source.from_label;
        let to_label = target_display_label(target);
        let now = now_ms();

        // 1. Prepare full conversation context from the session.
        let context = crate::continuation::prepare(
            session_id,
            source_tab_id,
            self.tracked_transcript(session_id, source_tab_id),
            false,
        )?;
        let mode = crate::continuation::ContextMode::parse(&settings.context_mode);
        let shared_memory_note = crate::project_memory::render_summary(source.project_path, 4_000)
            .map(|summary| {
                format!(
                    "\n\nShared project memory (also accessible anytime via `memory_read`, `memory_search`, and `memory_write` MCP tools):\n{summary}"
                )
            })
            .unwrap_or_default();
        let failover_note = format!(
            "Automatic quota failover: {from_label} reached its usage limit mid-session. You ({to_label}) have been automatically switched in to continue the same session in this workspace from the last checkpoint. Pick up where {from_label} stopped without asking the user to repeat themselves.{shared_memory_note}"
        );
        let prompt = crate::continuation::build_prompt(&context, mode, Some(&failover_note))?;

        // 2. Create the new agent tab inside the SAME session, inheriting permission mode.
        let mut new_tab_req = crate::session_ops::NewTab {
            harness: target.harness.clone(),
            transport: index::AgentTransport::Pty,
            model: target.model.clone(),
            effort: target.effort.clone(),
            permission_mode: Some(source.tab.permission_mode.clone()),
        };
        crate::session_ops::select_default_chat_transport(&mut new_tab_req, false);
        let created = match self.add_tab_beside(session_id, &new_tab_req, source.tab) {
            Ok(tab) => tab,
            Err(error) => {
                log::warn!("automatic agent failover: failed adding {} tab in {session_id}: {error:#}", target.harness);
                self.failover_memory().mark_failed(&target.harness, &target.model, now);
                append_log(&source.log_entry(
                    now,
                    None,
                    Some((target, &to_label)),
                    FailoverOutcome::Failed,
                    format!("Could not open {to_label} tab"),
                ));
                return Ok(SwitchOutcome::TryNext);
            }
        };

        // Broadcast updated session so all windows see the new tab immediately.
        if let Ok(updated) = index::get(session_id) {
            self.sink.emit("session_updated", &updated);
        }

        // 3. Start the new agent and deliver the continuation prompt.
        let delivery = (|| -> Result<()> {
            self.ensure_started(session_id, &created.id)?;
            self.send_confirmed(session_id, &created.id, prompt)?;
            Ok(())
        })();

        if let Err(error) = delivery {
            log::warn!("automatic agent failover: failed starting/delivering to {}/{}: {error:#}", target.harness, created.id);
            // Clean up the newly created tab so a failed failover leaves no orphan tab behind.
            if let Err(close_err) = self.close_tab(session_id, &created.id) {
                log::warn!("automatic agent failover: failed cleaning up orphan tab {}: {close_err:#}", created.id);
            }
            self.failover_memory().mark_failed(&target.harness, &target.model, now);
            let fail_text = format!(
                "Automatic failover to {to_label} could not start or receive the handoff."
            );
            let _ = self.publish_external(
                session_id,
                source_tab_id,
                Payload::Status { text: fail_text, handoff: None },
            );
            append_log(&source.log_entry(
                now,
                Some(created.id),
                Some((target, &to_label)),
                FailoverOutcome::Failed,
                format!("{to_label} failed to take over the conversation"),
            ));
            return Ok(SwitchOutcome::TryNext);
        }

        // 4. Success: record hop, mark source tab handed off, cancel any pending auto-resume
        // timer on the source tab so work transferred to the replacement agent never double-runs.
        {
            let mut memory = self.failover_memory();
            memory.record_hop(session_id, now);
            let tab = memory.tab(&key_of(session_id, source_tab_id));
            tab.handed_off = true;
            tab.limit_pending = false;
        }
        let _ = self.auto_resume.cancel(session_id, source_tab_id, "superseded");
        let text = format!(
            "Switched automatically from {from_label} to {to_label}: {from_label} hit its usage limit."
        );
        let _ = self.publish_external(
            session_id,
            source_tab_id,
            Payload::Status { text: text.clone(), handoff: None },
        );
        append_log(&source.log_entry(
            now,
            Some(created.id.clone()),
            Some((target, &to_label)),
            FailoverOutcome::Switched,
            format!("{from_label} hit its usage limit"),
        ));
        self.sink.emit(
            FAILOVER_EVENT,
            &FailoverNotice {
                session_id: session_id.to_string(),
                from_tab_id: source_tab_id.clone(),
                to_tab_id: Some(created.id),
                from_harness: source.tab.harness.clone(),
                to_harness: Some(target.harness.clone()),
                to_model: (!target.model.is_empty()).then(|| target.model.clone()),
                outcome: FailoverOutcome::Switched,
                text,
                notify: settings.notify,
            },
        );
        Ok(SwitchOutcome::Switched)
    }

    fn report_no_failover(&self, source: &FailoverSource<'_>, text: String, notify: bool) {
        let key = key_of(source.session_id, &source.tab.id);
        let now = now_ms();
        {
            let mut memory = self.failover_memory();
            let tab = memory.tab(&key);
            if tab.none_told_at.is_some_and(|at| now - at < NONE_TOLD_AGAIN_MS) {
                return;
            }
            tab.none_told_at = Some(now);
        }
        let _ = self.publish_external(
            source.session_id,
            &source.tab.id,
            Payload::Status { text: text.clone(), handoff: None },
        );
        append_log(&source.log_entry(now, None, None, FailoverOutcome::NoneAvailable, text.clone()));
        self.sink.emit(
            FAILOVER_EVENT,
            &FailoverNotice {
                session_id: source.session_id.to_string(),
                from_tab_id: source.tab.id.clone(),
                to_tab_id: None,
                from_harness: source.tab.harness.clone(),
                to_harness: None,
                to_model: None,
                outcome: FailoverOutcome::NoneAvailable,
                text,
                notify,
            },
        );
    }
}

struct InFlightGuard<'a> {
    manager: &'a SessionManager,
    key: String,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.manager.failover_memory().tab(&self.key).in_flight = false;
    }
}

enum FailoverRunOutcome {
    Deferred,
    Completed,
}

enum SwitchOutcome {
    Switched,
    TryNext,
}

struct FailoverSource<'a> {
    session_id: &'a str,
    session_title: &'a str,
    project_path: &'a str,
    tab: &'a index::TabEntry,
    from_label: &'a str,
}

impl FailoverSource<'_> {
    fn log_entry(
        &self,
        at: i64,
        to_tab_id: Option<String>,
        target: Option<(&AgentFailoverTarget, &str)>,
        outcome: FailoverOutcome,
        reason: String,
    ) -> FailoverLogEntry {
        FailoverLogEntry {
            at,
            session_id: self.session_id.to_string(),
            from_tab_id: self.tab.id.clone(),
            to_tab_id,
            title: Some(self.session_title.to_string()),
            from_harness: self.tab.harness.clone(),
            from_label: self.from_label.to_string(),
            to_harness: target.map(|(t, _)| t.harness.clone()),
            to_label: target.map(|(_, label)| label.to_string()),
            to_model: target.and_then(|(t, _)| (!t.model.is_empty()).then(|| t.model.clone())),
            outcome,
            reason,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(harness: &str, model: &str) -> AgentFailoverTarget {
        AgentFailoverTarget { harness: harness.into(), model: model.into(), effort: None }
    }

    fn settings_with(chain: Vec<AgentFailoverTarget>, max_hops: u32) -> AgentFailoverSettings {
        AgentFailoverSettings {
            enabled: true,
            chain,
            context_mode: "full".into(),
            notify: true,
            max_hops,
        }
    }

    #[test]
    fn picks_first_available_non_exhausted_fallback_in_order() {
        let settings = settings_with(
            vec![target("claude", ""), target("codex", "gpt-5.4"), target("opencode", "ollama/qwen2.5-coder")],
            4,
        );
        let available: HashSet<String> = ["claude", "codex", "opencode"].into_iter().map(String::from).collect();
        let memory = Memory::default();
        let decision = decide_target(&settings, "claude", "", &available, &HashSet::new(), &memory, "s1", 10_000);
        assert_eq!(decision, FailoverDecision::Switch(target("codex", "gpt-5.4")));
    }

    #[test]
    fn skips_exhausted_failed_and_unavailable_targets() {
        let settings = settings_with(
            vec![target("codex", ""), target("gemini", ""), target("antigravity", ""), target("opencode", "")],
            4,
        );
        let available: HashSet<String> = ["claude", "codex", "antigravity", "opencode"].into_iter().map(String::from).collect();
        let mut memory = Memory::default();
        memory.mark_exhausted("codex", 10_000, Some(50_000));
        memory.mark_failed("antigravity", "", 10_000);
        // codex exhausted, gemini unavailable, antigravity recently failed -> picks opencode.
        let decision = decide_target(&settings, "claude", "", &available, &HashSet::new(), &memory, "s1", 20_000);
        assert_eq!(decision, FailoverDecision::Switch(target("opencode", "")));
    }

    #[test]
    fn supports_multiple_models_on_same_harness_when_first_model_fails() {
        let settings = settings_with(
            vec![target("opencode", "ollama/qwen3"), target("opencode", "ollama/llama3")],
            4,
        );
        let available: HashSet<String> = ["claude", "opencode"].into_iter().map(String::from).collect();
        let mut memory = Memory::default();
        memory.mark_failed("opencode", "ollama/qwen3", 10_000);
        let decision = decide_target(&settings, "claude", "", &available, &HashSet::new(), &memory, "s1", 20_000);
        assert_eq!(decision, FailoverDecision::Switch(target("opencode", "ollama/llama3")));
    }

    #[test]
    fn expired_reset_deadline_makes_agent_eligible_again() {
        let settings = settings_with(vec![target("codex", "")], 4);
        let available: HashSet<String> = ["claude", "codex"].into_iter().map(String::from).collect();
        let mut memory = Memory::default();
        memory.mark_exhausted("codex", 10_000, Some(30_000));
        assert!(matches!(
            decide_target(&settings, "claude", "", &available, &HashSet::new(), &memory, "s1", 25_000),
            FailoverDecision::NoneAvailable { skipped_exhausted: 1, .. }
        ));
        assert_eq!(
            decide_target(&settings, "claude", "", &available, &HashSet::new(), &memory, "s1", 35_000),
            FailoverDecision::Switch(target("codex", ""))
        );
    }

    #[test]
    fn enforces_max_hops_per_session_to_prevent_loops() {
        let settings = settings_with(vec![target("codex", ""), target("opencode", "")], 2);
        let available: HashSet<String> = ["claude", "codex", "opencode"].into_iter().map(String::from).collect();
        let mut memory = Memory::default();
        memory.record_hop("s1", 1_000);
        memory.record_hop("s1", 2_000);
        assert_eq!(
            decide_target(&settings, "claude", "", &available, &HashSet::new(), &memory, "s1", 5_000),
            FailoverDecision::HopLimitReached { hops: 2, max_hops: 2 }
        );
        // A different session is unaffected.
        assert_eq!(
            decide_target(&settings, "claude", "", &available, &HashSet::new(), &memory, "s2", 5_000),
            FailoverDecision::Switch(target("codex", ""))
        );
    }

    #[test]
    fn skips_harnesses_at_100_percent_in_live_usage_snapshot() {
        let settings = settings_with(vec![target("codex", ""), target("opencode", "")], 4);
        let available: HashSet<String> = ["claude", "codex", "opencode"].into_iter().map(String::from).collect();
        let mut snapshot = crate::status::usage::UsageSnapshot::default();
        snapshot.windows.push(crate::status::usage::UsageWindow {
            agent: "codex".into(),
            key: "five_hour".into(),
            label: "5h".into(),
            used_percent: 100.0,
            resets_at: Some(90_000),
            window_minutes: Some(300),
            updated_at: 10_000,
            stale: false,
            source: "app_server".into(),
            endpoint_running: true,
        });
        let exhausted = exhausted_harnesses_from_usage(&snapshot, 20_000);
        assert!(exhausted.contains("codex"));
        let decision = decide_target(&settings, "claude", "", &available, &exhausted, &Memory::default(), "s1", 20_000);
        assert_eq!(decision, FailoverDecision::Switch(target("opencode", "")));
    }

    #[test]
    fn failover_log_round_trips_and_prunes_old_entries() {
        let dir = tempfile::tempdir().unwrap();
        let now = 1_750_000_000_000i64;
        let stale = now - (LOG_DAYS + 2) * 24 * 60 * 60_000;
        let old_entry = FailoverLogEntry {
            at: stale,
            session_id: "s0".into(),
            from_tab_id: "t0".into(),
            to_tab_id: Some("t1".into()),
            title: Some("Old".into()),
            from_harness: "claude".into(),
            from_label: "Claude Code".into(),
            to_harness: Some("codex".into()),
            to_label: Some("Codex".into()),
            to_model: None,
            outcome: FailoverOutcome::Switched,
            reason: "Claude Code hit its usage limit".into(),
        };
        let fresh_entry = FailoverLogEntry { at: now, session_id: "s1".into(), ..old_entry.clone() };
        append_log_in(dir.path(), &old_entry).unwrap();
        append_log_in(dir.path(), &fresh_entry).unwrap();
        let entries = read_log_in(dir.path(), now);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].session_id, "s1");
    }
}
