//! Automatic usage-limit and rate-limit recovery worker.
//!
//! Detects structured `usage_limit` / rate-limit errors carrying a reset
//! timestamp (`resetsAt`, `resetAt`, `retry-after`, etc.) on active sessions
//! and Swarm workers, and arms an idempotent, user-cancellable, snoozable
//! auto-resume timer:
//! - Wait duration is strictly capped at 24 hours (`MAX_WAIT_MS`).
//! - Retry budget is strictly bounded per turn/window (`MAX_AUTO_RESUMES_PER_WINDOW`).
//! - Every armed entry carries a persistent idempotent `dispatch_id` recorded
//!   on disk before dispatch so restarts never double-fire.
//! - Dispatches `"Continue where you left off."` once the reset window passes
//!   unless cancelled, snoozed, manually resumed, or account-switched.
//!
//! A turn that a lost connection or a restart cut off goes on by the same
//! timer: see [`cut_off`].

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use chrono::DateTime;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::events::{Payload, TurnStatus};
use crate::recovery::RecoveryKind;
use crate::sink::EventSink;

#[cfg(feature = "desktop")]
pub mod commands;
pub mod cut_off;
pub mod owner;

#[cfg(test)]
mod cut_off_tests;
#[cfg(test)]
mod tests;

/// Exact prompt sent automatically once a rate-limit reset window passes.
pub const AUTO_RESUME_PROMPT: &str = "Continue where you left off.";
/// Tauri / EventSink event emitted whenever an auto-resume timer changes state.
pub const SESSION_AUTO_RESUME_EVENT: &str = "session_auto_resume_changed";
/// Maximum allowed wait duration before auto-resume fires (24 hours).
pub const MAX_WAIT_MS: i64 = 24 * 60 * 60 * 1000;
/// Small safety buffer added past a provider reset timestamp for clock skew.
pub const RESET_SKEW_BUFFER_MS: i64 = 2_000;
/// Default user snooze increment (15 minutes).
pub const DEFAULT_SNOOZE_MS: i64 = 15 * 60 * 1000;
/// Minimum user snooze increment (1 minute).
pub const MIN_SNOOZE_MS: i64 = 60 * 1000;
/// Maximum automatic resumes allowed per turn/window before requiring user action.
pub const MAX_AUTO_RESUMES_PER_WINDOW: u32 = 3;
/// Persisted ring buffer of already-dispatched idempotent IDs.
pub const MAX_DISPATCHED_HISTORY: usize = 256;
/// Persistence filename under TerminalX home directory.
pub const STORE_FILE: &str = "session-auto-resume.json";
/// Tolerance when treating a repeated rate-limit event as the same reset window.
const SAME_WINDOW_TOLERANCE_MS: i64 = 5_000;

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn entry_key(session_id: &str, tab_id: &str) -> String {
    format!("{session_id}\0{tab_id}")
}

/// Lifecycle state of an auto-resume timer for a single `(session_id, tab_id)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AutoResumeStatus {
    Armed,
    Snoozed,
    Dispatching,
    Dispatched,
    Cancelled,
    Exhausted,
    Failed,
}

impl AutoResumeStatus {
    pub fn is_pending(self) -> bool {
        matches!(self, Self::Armed | Self::Snoozed)
    }
}

/// Extracted rate-limit reset metadata from an agent event payload.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitReset {
    pub resets_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
    pub source: String,
}

/// Request to arm an automatic resume timer for a session tab or Swarm worker.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArmAutoResumeRequest {
    pub session_id: String,
    pub tab_id: String,
    pub resets_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
    #[serde(default)]
    pub is_swarm_worker: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarm_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_name: Option<String>,
}

/// Serializable state of one session/tab auto-resume entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoResumeEntry {
    pub session_id: String,
    pub tab_id: String,
    /// Persistent idempotent receipt identifier ensuring restarts never double-fire.
    pub dispatch_id: String,
    pub status: AutoResumeStatus,
    /// Original reset timestamp reported by the provider (epoch ms).
    pub resets_at_ms: i64,
    /// Scheduled dispatch timestamp (epoch ms) after skew buffer, cap, or snooze.
    pub resume_at_ms: i64,
    pub armed_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
    pub capped: bool,
    pub attempts_used: u32,
    pub max_attempts: u32,
    pub snooze_count: u32,
    pub is_swarm_worker: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarm_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Set for a turn that was cut off, and not for one that met a limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cut_off: Option<cut_off::CutOff>,
}

/// Live change event published over `SESSION_AUTO_RESUME_EVENT`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoResumeEvent {
    pub action: String,
    pub entry: AutoResumeEntry,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedState {
    version: u32,
    entries: Vec<AutoResumeEntry>,
    dispatched_ids: Vec<String>,
    /// The turns that run now and that the owner of this computer started, each with its message.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    own_turns: HashMap<String, u64>,
    /// The turns that run now and that somebody else may have asked for, each
    /// with who. Apart from `own_turns`, whose shape older versions read, and
    /// each read by itself: one that says nothing readable is left to a person.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    other_turns: HashMap<String, serde_json::Value>,
}

/// Runtime callback that actually sends the auto-resume prompt to a tab or Swarm worker.
pub trait AutoResumeDispatcher: Send + Sync + 'static {
    fn dispatch_auto_resume(&self, entry: &AutoResumeEntry, prompt: &str) -> Result<()>;
    /// The tab's timer was set, moved, taken away or used: [`AutoResumeWorker::goes_on_at`] may say something else.
    /// Called with no lock of the worker held, and maybe with the tab's own: it must not wait for a tab.
    fn timer_changed(&self, _entry: &AutoResumeEntry) {}

    /// The timer of a turn that was cut off was set, or came to an end: `entry` says how. Called
    /// with the tab's lock held at times, so whoever needs more than a word does it elsewhere.
    fn cut_off_timer(&self, _entry: &AutoResumeEntry) {}
}

/// Normalize an epoch timestamp that may be expressed in seconds or milliseconds.
pub fn normalize_epoch_ms(raw: i64) -> Option<i64> {
    if raw <= 0 {
        return None;
    }
    // Epoch seconds (e.g. 1_791_745_200) vs milliseconds (e.g. 1_791_745_200_000).
    let ms = if raw < 10_000_000_000 {
        raw.checked_mul(1_000)?
    } else {
        raw
    };
    // Sanity floor: 2020-01-01T00:00:00Z in ms.
    if ms < 1_577_836_800_000 {
        return None;
    }
    Some(ms)
}

/// Parse a structured or semi-structured rate-limit reset timestamp from provider error text.
///
/// Recognizes:
/// - `resetsAt` / `resetAt` / `resets_at` / `reset_at` (epoch seconds, epoch ms, or RFC3339/ISO-8601)
/// - `retry-after-ms` / `retry_after_ms` / `retryAfterMs`
/// - `retry-after` / `retry_after` / `retryAfter` (relative seconds or HTTP/ISO date)
pub fn parse_reset_timestamp_from_text(text: &str, now_ms: i64) -> Option<i64> {
    use std::sync::OnceLock;

    static RESET_ISO_RE: OnceLock<Regex> = OnceLock::new();
    static RESET_NUM_RE: OnceLock<Regex> = OnceLock::new();
    static RETRY_AFTER_MS_RE: OnceLock<Regex> = OnceLock::new();
    static RETRY_AFTER_SEC_RE: OnceLock<Regex> = OnceLock::new();

    let iso_re = RESET_ISO_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(?:"?(?:resets?[_-]?at)"?\s*[:=]\s*"?)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))"#,
        )
        .expect("valid iso reset regex")
    });
    if let Some(caps) = iso_re.captures(text) {
        if let Ok(dt) = DateTime::parse_from_rfc3339(&caps[1]) {
            return Some(dt.timestamp_millis());
        }
    }

    let num_re = RESET_NUM_RE.get_or_init(|| {
        Regex::new(r#"(?i)(?:"?(?:resets?[_-]?at)"?\s*[:=]\s*"?)(\d{9,16})\b"#)
            .expect("valid numeric reset regex")
    });
    if let Some(caps) = num_re.captures(text) {
        if let Ok(raw) = caps[1].parse::<i64>() {
            if let Some(ms) = normalize_epoch_ms(raw) {
                return Some(ms);
            }
        }
    }

    let retry_ms_re = RETRY_AFTER_MS_RE.get_or_init(|| {
        Regex::new(r#"(?i)(?:"?retry[_-]?after[_-]?ms"?\s*[:=]\s*"?)(\d{1,10})\b"#)
            .expect("valid retry-after-ms regex")
    });
    if let Some(caps) = retry_ms_re.captures(text) {
        if let Ok(delta) = caps[1].parse::<i64>() {
            if delta > 0 {
                return now_ms.checked_add(delta.min(MAX_WAIT_MS));
            }
        }
    }

    let retry_sec_re = RETRY_AFTER_SEC_RE.get_or_init(|| {
        Regex::new(r#"(?i)(?:"?retry[_-]?after"?\s*[:=]\s*"?)(\d{1,7})(?:\s*(?:s|sec|secs|seconds))?\b"#)
            .expect("valid retry-after regex")
    });
    if let Some(caps) = retry_sec_re.captures(text) {
        if let Ok(secs) = caps[1].parse::<i64>() {
            if secs > 0 {
                let delta = secs.saturating_mul(1_000).min(MAX_WAIT_MS);
                return now_ms.checked_add(delta);
            }
        }
    }

    clock_reset(text, now_ms)
}

/// The time Codex names in words when a plan's limit is reached: "try again at 8:18 PM", or, on another day, "try again
/// at Dec 31st, 2026 8:18 PM", by this computer's clock. It leaves the seconds out, so the end of that minute is meant.
fn clock_reset(text: &str, now_ms: i64) -> Option<i64> {
    use chrono::{Local, NaiveDate, TimeZone};
    static CLOCK_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let clock = CLOCK_RE.get_or_init(|| {
        Regex::new(r"(?i)\btry again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2})\s([ap])m\b").expect("valid clock regex")
    });
    let said = clock.captures(text)?;
    let hour: u32 = said[4].parse().ok().filter(|hour| (1..=12).contains(hour))?;
    let afternoon = said[6].eq_ignore_ascii_case("p");
    let day = match (said.get(1), said.get(2), said.get(3)) {
        (Some(month), Some(day), Some(year)) => NaiveDate::parse_from_str(&format!("{} {} {}", month.as_str(), day.as_str(), year.as_str()), "%b %d %Y").ok()?,
        _ => Local.timestamp_millis_opt(now_ms).single()?.date_naive(),
    };
    let minute = day.and_hms_opt(hour % 12 + if afternoon { 12 } else { 0 }, said[5].parse().ok()?, 0)?;
    Some(Local.from_local_datetime(&minute).earliest()?.timestamp_millis() + 60_000)
}

/// Extract a structured usage-limit / rate-limit reset timestamp from a runtime event payload.
pub fn extract_rate_limit_reset(payload: &Payload, now_ms: i64) -> Option<RateLimitReset> {
    match payload {
        Payload::RateLimited {
            status,
            resets_at,
            window,
            message,
        } => {
            if let Some(raw) = *resets_at {
                let raw_i64 = i64::try_from(raw).ok()?;
                let resets_at_ms = normalize_epoch_ms(raw_i64)?;
                // Only auto-arm when rejected or when a reset timestamp is explicitly attached to a hard stop.
                if status.as_deref() == Some("allowed_warning") {
                    return None;
                }
                return Some(RateLimitReset {
                    resets_at_ms,
                    window: window.clone(),
                    source: "rate_limited".to_string(),
                });
            }
            if status.as_deref() == Some("rejected") {
                if let Some(msg) = message.as_deref() {
                    if let Some(resets_at_ms) = parse_reset_timestamp_from_text(msg, now_ms) {
                        return Some(RateLimitReset {
                            resets_at_ms,
                            window: window.clone(),
                            source: "rate_limited_message".to_string(),
                        });
                    }
                }
            }
            None
        }
        Payload::Error { message, .. } => {
            let kind = RecoveryKind::classify(message);
            if !matches!(kind, RecoveryKind::UsageLimit | RecoveryKind::Capacity) {
                return None;
            }
            let resets_at_ms = parse_reset_timestamp_from_text(message, now_ms)?;
            Some(RateLimitReset {
                resets_at_ms,
                window: None,
                source: "error_payload".to_string(),
            })
        }
        Payload::TurnCompleted {
            status: TurnStatus::Error,
            final_text,
            detail,
            ..
        } => {
            let mut combined = String::new();
            if let Some(text) = final_text.as_deref() {
                combined.push_str(text);
            }
            if let Some(d) = detail.as_deref() {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(d);
            }
            if combined.trim().is_empty() {
                return None;
            }
            let kind = RecoveryKind::classify(&combined);
            if !matches!(kind, RecoveryKind::UsageLimit | RecoveryKind::Capacity) {
                return None;
            }
            let resets_at_ms = parse_reset_timestamp_from_text(&combined, now_ms)?;
            Some(RateLimitReset {
                resets_at_ms,
                window: None,
                source: "turn_completed_error".to_string(),
            })
        }
        _ => None,
    }
}

/// Allowlisted cancellation reasons so caller-controlled text never reaches logs or persisted state.
pub fn normalize_cancel_reason(raw: &str) -> &'static str {
    match raw.trim() {
        "user_cancelled" => "user_cancelled",
        "manual_resume" => "manual_resume",
        "account_switched" => "account_switched",
        "session_stopped" => "session_stopped",
        "tab_closed" => "tab_closed",
        "superseded" => "superseded",
        cut_off::ALL_STOPPED => cut_off::ALL_STOPPED,
        "restart_requires_confirmation" => "restart_requires_confirmation",
        _ => "user_cancelled",
    }
}

struct WorkerState {
    entries: HashMap<String, AutoResumeEntry>,
    dispatched_order: VecDeque<String>,
    dispatched_set: HashSet<String>,
    /// Active `(tab_key, dispatch_id)` currently inside `dispatch_auto_resume` so the
    /// synthetic user message produced by our own dispatch does not self-cancel the entry.
    self_dispatching: HashMap<String, String>,
    /// Monotonically increasing state revision to prevent out-of-order disk overwrites.
    revision: u64,
    /// Set when a cancellation or clear failed durable disk write so the worker retries
    /// durable persistence and refuses all future dispatches until storage recovers.
    dirty_persist: bool,
    /// Per-tab monotonic invalidation counter incremented on Stop, account switch,
    /// manual send, and turn completion EVEN when no timer exists yet, fencing any
    /// racing asynchronous arming thread from installing a stale timer.
    tab_invalidation_rev: HashMap<String, u64>,
    /// See [`AutoResumeWorker::note_own_turn`].
    own_turns: HashMap<String, u64>,
    /// The same, of a person who is not at this computer.
    other_turns: HashMap<String, owner::OtherTurn>,
    /// `own_turns` or `other_turns` changed since it was written.
    marks_unsaved: bool,
    /// See [`AutoResumeWorker::deciding`]: how often each tab is being decided on.
    deciding: HashMap<String, usize>,
    /// The marks the runtime before this one left, until it is settled whether
    /// their turns go on ([`AutoResumeWorker::goes_on`]).
    left_over: HashSet<String>,
}

impl WorkerState {
    fn empty() -> Self {
        Self {
            entries: HashMap::new(),
            dispatched_order: VecDeque::new(),
            dispatched_set: HashSet::new(),
            self_dispatching: HashMap::new(),
            revision: 0,
            dirty_persist: false,
            tab_invalidation_rev: HashMap::new(),
            own_turns: HashMap::new(),
            other_turns: HashMap::new(),
            marks_unsaved: false,
            deciding: HashMap::new(),
            left_over: HashSet::new(),
        }
    }

    fn bump_tab_rev(&mut self, key: &str) {
        let rev = self.tab_invalidation_rev.entry(key.to_string()).or_insert(0);
        *rev = rev.saturating_add(1);
    }

    fn record_dispatched_id(&mut self, dispatch_id: &str) {
        if self.dispatched_set.insert(dispatch_id.to_string()) {
            self.dispatched_order.push_back(dispatch_id.to_string());
            while self.dispatched_order.len() > MAX_DISPATCHED_HISTORY {
                if let Some(evicted) = self.dispatched_order.pop_front() {
                    self.dispatched_set.remove(&evicted);
                }
            }
        }
    }

    fn next_snapshot_persisted(&mut self) -> (u64, PersistedState) {
        self.revision = self.revision.saturating_add(1);
        let mut entries: Vec<AutoResumeEntry> = self.entries.values().cloned().collect();
        entries.sort_by_key(|entry| entry.resume_at_ms);
        (
            self.revision,
            PersistedState {
                version: 1,
                entries,
                dispatched_ids: self.dispatched_order.iter().cloned().collect(),
                own_turns: self.own_turns.clone(),
                other_turns: self.other_turns.iter().filter_map(|(key, turn)| Some((key.clone(), serde_json::to_value(turn).ok()?))).collect(),
            },
        )
    }

    fn next_due_ms(&self) -> Option<i64> {
        self.entries
            .values()
            .filter(|entry| entry.status.is_pending())
            .map(|entry| entry.resume_at_ms)
            .min()
    }
}

/// Persistent, idempotent background worker managing usage-limit auto-resume timers.
pub struct AutoResumeWorker {
    state: Mutex<WorkerState>,
    /// Serializes disk writes and tracks the highest persisted revision so stale
    /// snapshots can never overwrite newer cancellations or dispatches.
    persist_gate: Mutex<u64>,
    wake: Condvar,
    store_path: Option<PathBuf>,
    /// In production (`open_default()`), durable receipt persistence is mandatory:
    /// if the storage root could not be resolved, dispatch fails closed rather than
    /// silently running in memory and risking double-fire across restarts.
    require_durable: bool,
    sink: Mutex<Option<Arc<dyn EventSink>>>,
    dispatcher: Mutex<Option<Arc<dyn AutoResumeDispatcher>>>,
    shutdown: AtomicBool,
    loop_started: AtomicBool,
    /// The runtime ends: see [`Self::runtime_ends`].
    ending: AtomicBool,
    /// A person stopped all agents: see [`Self::all_stopped_by_a_person`].
    all_stopped: AtomicBool,
}

impl AutoResumeWorker {
    /// Create a production worker backed by `$TERMINALX_HOME/session-auto-resume.json`
    /// with fail-closed durability enforcement.
    pub fn open_default() -> Arc<Self> {
        let path = crate::store::root().ok().map(|dir| dir.join(STORE_FILE));
        Self::new_with_durability(path, true)
    }

    /// Create a worker with an explicit persistence file path (or `None` for in-memory tests).
    pub fn new(store_path: Option<PathBuf>) -> Arc<Self> {
        let require_durable = store_path.is_some();
        Self::new_with_durability(store_path, require_durable)
    }

    fn new_with_durability(store_path: Option<PathBuf>, require_durable: bool) -> Arc<Self> {
        let state = store_path
            .as_deref()
            .and_then(load_persisted)
            .unwrap_or_else(WorkerState::empty);
        Arc::new(Self {
            state: Mutex::new(state),
            persist_gate: Mutex::new(0),
            wake: Condvar::new(),
            store_path,
            require_durable,
            sink: Mutex::new(None),
            dispatcher: Mutex::new(None),
            shutdown: AtomicBool::new(false),
            loop_started: AtomicBool::new(false),
            ending: AtomicBool::new(false),
            all_stopped: AtomicBool::new(false),
        })
    }

    /// Wire the event sink and prompt dispatcher (called once by `SessionManager`).
    pub fn attach_runtime(
        &self,
        sink: Arc<dyn EventSink>,
        dispatcher: Arc<dyn AutoResumeDispatcher>,
    ) {
        *self.sink.lock().unwrap_or_else(|e| e.into_inner()) = Some(sink);
        *self.dispatcher.lock().unwrap_or_else(|e| e.into_inner()) = Some(dispatcher);
        self.wake.notify_all();
    }

    /// Detach runtime handles during shutdown so dropped managers never remain alive in a reference cycle.
    pub fn detach_runtime(&self) {
        *self.dispatcher.lock().unwrap_or_else(|e| e.into_inner()) = None;
        *self.sink.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.wake.notify_all();
    }

    /// Start the background deadline loop (idempotent: only one thread spawns).
    pub fn start_background_loop(self: &Arc<Self>) {
        if self.loop_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak = Arc::downgrade(self);
        let _ = std::thread::Builder::new()
            .name("session-auto-resume".to_string())
            .spawn(move || {
                while let Some(worker) = weak.upgrade() {
                    if worker.shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    worker.save_marks();
                    let now = now_epoch_ms();
                    let _ = worker.process_due(now);
                    let guard = worker.state.lock().unwrap_or_else(|e| e.into_inner());
                    if worker.shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    let wait = match guard.next_due_ms() {
                        Some(due) => {
                            let remaining = (due - now_epoch_ms()).max(50);
                            Duration::from_millis(remaining.min(30_000) as u64)
                        }
                        None => Duration::from_secs(30),
                    };
                    let _ = worker.wake.wait_timeout(guard, wait);
                }
            });
    }

    /// Stop the background loop cleanly and detach runtime references.
    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.detach_runtime();
    }

    /// When a turn that was cut off goes on by itself in this tab. Not for a
    /// usage limit: that takes hours, and the person may want another account.
    pub fn goes_on_at(&self, session_id: &str, tab_id: &str) -> Option<i64> {
        let entry = self.get(session_id, tab_id)?;
        (entry.cut_off.is_some() && (entry.status.is_pending() || entry.status == AutoResumeStatus::Dispatching)).then_some(entry.resume_at_ms)
    }

    fn emit(&self, action: &str, entry: &AutoResumeEntry) {
        let dispatcher = self.dispatcher.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(dispatcher) = &dispatcher { dispatcher.timer_changed(entry); }
        let sink = self.sink.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(sink) = sink {
            sink.emit(
                SESSION_AUTO_RESUME_EVENT,
                &AutoResumeEvent {
                    action: action.to_string(),
                    entry: entry.clone(),
                },
            );
        }
        // Cleared after a turn that ended well, it says how an earlier one went.
        if let Some(dispatcher) = dispatcher.filter(|_| entry.cut_off.is_some() && action != "cleared") { dispatcher.cut_off_timer(entry); }
    }

    /// Persist `snapshot` only if its revision is strictly newer than the last persisted
    /// revision, returning an error if durable disk persistence fails or if production
    /// storage is unavailable (fail-closed).
    fn persist_snapshot_durable(&self, rev: u64, snapshot: &PersistedState) -> Result<()> {
        let Some(path) = self.store_path.as_deref() else {
            if self.require_durable {
                anyhow::bail!("auto-resume durable storage path is unavailable");
            }
            return Ok(());
        };
        let mut last_rev = self.persist_gate.lock().unwrap_or_else(|e| e.into_inner());
        if rev <= *last_rev {
            return Ok(());
        }
        write_persisted_atomic(path, snapshot)?;
        *last_rev = rev;
        Ok(())
    }

    /// Revalidate right at tab-send admission that `dispatch_id` is still the active
    /// `Dispatching` claim and was not cancelled or superseded between claim and send.
    pub fn confirm_dispatch_active(&self, session_id: &str, tab_id: &str, dispatch_id: &str) -> bool {
        let key = entry_key(session_id, tab_id);
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.dirty_persist {
            return false;
        }
        state.entries.get(&key).is_some_and(|current| {
            current.dispatch_id == dispatch_id && current.status == AutoResumeStatus::Dispatching
        })
    }

    /// Check after async PTY writer handoff that `dispatch_id` has NOT been cancelled
    /// or superseded. Accepts both `Dispatching` (in-flight) and `Dispatched` (accepted
    /// by scheduler while the async PTY writer finishes typing/submitting Enter), AND
    /// enforces `expected_tab_rev` so manual cancellations racing after `Dispatched`
    /// always withdraw Enter submission and retries.
    pub fn confirm_dispatch_not_cancelled(
        &self,
        session_id: &str,
        tab_id: &str,
        dispatch_id: &str,
        expected_tab_rev: u64,
    ) -> bool {
        let key = entry_key(session_id, tab_id);
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.dirty_persist {
            return false;
        }
        if state.tab_invalidation_rev.get(&key).copied().unwrap_or(0) != expected_tab_rev {
            return false;
        }
        state.entries.get(&key).is_some_and(|current| {
            current.dispatch_id == dispatch_id
                && matches!(
                    current.status,
                    AutoResumeStatus::Dispatching | AutoResumeStatus::Dispatched
                )
        })
    }

    fn persist_snapshot(&self, rev: u64, snapshot: &PersistedState) {
        if let Err(err) = self.persist_snapshot_durable(rev, snapshot) {
            self.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .dirty_persist = true;
            log::warn!("session_recovery: failed persisting auto-resume state: {err:#}");
        }
    }

    fn flush_dirty_persist(&self) -> bool {
        let pending = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if !state.dirty_persist {
                return true;
            }
            Some(state.next_snapshot_persisted())
        };
        if let Some((rev, snap)) = pending {
            match self.persist_snapshot_durable(rev, &snap) {
                Ok(()) => {
                    let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if state.revision == rev {
                        state.dirty_persist = false;
                    }
                    true
                }
                Err(err) => {
                    log::warn!("session_recovery: durable persistence still failing; blocking auto-resume dispatch: {err:#}");
                    false
                }
            }
        } else {
            true
        }
    }

    /// Read the current per-tab invalidation revision (incremented on Stop, account
    /// switch, manual send, and clean completion) so async arming can fence against
    /// cancellations that occurred before a timer existed.
    pub fn tab_revision(&self, session_id: &str, tab_id: &str) -> u64 {
        let key = entry_key(session_id, tab_id);
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tab_invalidation_rev
            .get(&key)
            .copied()
            .unwrap_or(0)
    }

    /// Arm an automatic resume timer for `(session_id, tab_id)` at `resets_at_ms`.
    pub fn arm(&self, req: ArmAutoResumeRequest) -> Result<AutoResumeEntry, String> {
        self.arm_at(req, now_epoch_ms())
    }

    /// Conditional arm used by off-lock observers: silently skips arming (`Ok(None)`)
    /// if a concurrent Stop, account switch, or manual send advanced the tab's
    /// invalidation revision past `expected_rev`.
    pub fn arm_if_revision(
        &self,
        req: ArmAutoResumeRequest,
        expected_rev: u64,
        now_ms: i64,
    ) -> Result<Option<AutoResumeEntry>, String> {
        self.arm_at_inner(req, Some(expected_rev), now_ms, None)
    }

    /// Deterministic clock variant of [`Self::arm`] used by unit tests and runtime callers.
    pub fn arm_at(
        &self,
        req: ArmAutoResumeRequest,
        now_ms: i64,
    ) -> Result<AutoResumeEntry, String> {
        self.arm_at_inner(req, None, now_ms, None)?
            .ok_or_else(|| "auto-resume arming superseded".to_string())
    }

    fn arm_at_inner(
        &self,
        req: ArmAutoResumeRequest,
        expected_rev: Option<u64>,
        now_ms: i64,
        cut_off: Option<cut_off::CutOff>,
    ) -> Result<Option<AutoResumeEntry>, String> {
        if req.session_id.trim().is_empty() || req.tab_id.trim().is_empty() {
            return Err("session_id and tab_id are required".to_string());
        }
        let resets_at_ms = normalize_epoch_ms(req.resets_at_ms)
            .ok_or_else(|| "invalid reset timestamp".to_string())?;
        let raw_target = resets_at_ms.saturating_add(RESET_SKEW_BUFFER_MS);
        let max_target = now_ms.saturating_add(MAX_WAIT_MS);
        let capped = raw_target > max_target;
        let resume_at_ms = raw_target.min(max_target).max(now_ms.saturating_add(1_000));

        let key = entry_key(&req.session_id, &req.tab_id);
        let (previous, entry, action, snapshot_rev, snapshot) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(want_rev) = expected_rev {
                let current_rev = state.tab_invalidation_rev.get(&key).copied().unwrap_or(0);
                if current_rev != want_rev {
                    return Ok(None);
                }
            }
            let mut prior_attempts = 0u32;
            let previous = state.entries.get(&key).cloned();

            if let Some(existing) = state.entries.get(&key) {
                prior_attempts = existing.attempts_used;
                // Idempotent re-arm for the same reset window while pending: keep existing
                // dispatch_id and snooze state intact so repeated rate-limit events do not churn.
                if existing.status.is_pending()
                    && (existing.resets_at_ms - resets_at_ms).abs() <= SAME_WINDOW_TOLERANCE_MS
                {
                    return Ok(Some(existing.clone()));
                }
            }

            if prior_attempts >= MAX_AUTO_RESUMES_PER_WINDOW {
                let exhausted = AutoResumeEntry {
                    session_id: req.session_id,
                    tab_id: req.tab_id,
                    dispatch_id: format!("ar-exhausted-{}", uuid::Uuid::new_v4().simple()),
                    status: AutoResumeStatus::Exhausted,
                    resets_at_ms,
                    resume_at_ms,
                    armed_at_ms: now_ms,
                    updated_at_ms: now_ms,
                    window: req.window,
                    capped,
                    attempts_used: prior_attempts,
                    max_attempts: MAX_AUTO_RESUMES_PER_WINDOW,
                    snooze_count: 0,
                    is_swarm_worker: req.is_swarm_worker,
                    swarm_id: req.swarm_id,
                    worker_name: req.worker_name,
                    cancel_reason: None,
                    last_error: Some(
                        "Automatic resume budget reached for this turn window.".to_string(),
                    ),
                    cut_off,
                };
                state.entries.insert(key.clone(), exhausted.clone());
                let (rev, snap) = state.next_snapshot_persisted();
                (previous, exhausted, "exhausted", rev, snap)
            } else {
                let armed = AutoResumeEntry {
                    session_id: req.session_id,
                    tab_id: req.tab_id,
                    dispatch_id: format!("ar-{}", uuid::Uuid::new_v4().simple()),
                    status: AutoResumeStatus::Armed,
                    resets_at_ms,
                    resume_at_ms,
                    armed_at_ms: now_ms,
                    updated_at_ms: now_ms,
                    window: req.window,
                    capped,
                    attempts_used: prior_attempts,
                    max_attempts: MAX_AUTO_RESUMES_PER_WINDOW,
                    snooze_count: 0,
                    is_swarm_worker: req.is_swarm_worker,
                    swarm_id: req.swarm_id,
                    worker_name: req.worker_name,
                    cancel_reason: None,
                    last_error: None,
                    cut_off,
                };
                state.entries.insert(key.clone(), armed.clone());
                let (rev, snap) = state.next_snapshot_persisted();
                (previous, armed, "armed", rev, snap)
            }
        };

        if let Err(err) = self.persist_snapshot_durable(snapshot_rev, &snapshot) {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            // Roll back ONLY if no concurrent cancellation, snooze, or completion advanced
            // the state revision or mutated this entry while disk persistence was in flight.
            let unchanged = state.revision == snapshot_rev
                && state
                    .entries
                    .get(&key)
                    .is_some_and(|e| e.dispatch_id == entry.dispatch_id && e.status == entry.status);
            if unchanged {
                if let Some(prev) = previous {
                    state.entries.insert(key, prev);
                } else {
                    state.entries.remove(&key);
                }
            } else {
                // Another transition (e.g. cancellation) superseded this arm; never restore
                // the predecessor over it, and force a durable flush before future dispatches.
                state.dirty_persist = true;
            }
            return Err(format!("Failed to persist auto-resume timer: {err}"));
        }
        self.wake.notify_all();
        self.emit(action, &entry);
        log::info!(
            "session_recovery: auto-resume state={action} wait_ms={} attempt={}/{} swarm_worker={}",
            (entry.resume_at_ms - now_ms).max(0),
            entry.attempts_used,
            entry.max_attempts,
            entry.is_swarm_worker,
        );
        Ok(Some(entry))
    }

    /// Snooze a pending auto-resume timer by `snooze_ms` (default 15m, clamped 1m..=24h).
    pub fn snooze(
        &self,
        session_id: &str,
        tab_id: &str,
        snooze_ms: Option<i64>,
    ) -> Result<Option<AutoResumeEntry>, String> {
        self.snooze_at(session_id, tab_id, snooze_ms, now_epoch_ms())
    }

    pub fn snooze_at(
        &self,
        session_id: &str,
        tab_id: &str,
        snooze_ms: Option<i64>,
        now_ms: i64,
    ) -> Result<Option<AutoResumeEntry>, String> {
        let delta = snooze_ms
            .unwrap_or(DEFAULT_SNOOZE_MS)
            .clamp(MIN_SNOOZE_MS, MAX_WAIT_MS);
        let key = entry_key(session_id, tab_id);
        let updated = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(existing) = state.entries.get_mut(&key) else {
                return Ok(None);
            };
            if !existing.status.is_pending() {
                return Ok(Some(existing.clone()));
            }
            let previous = existing.clone();
            let max_target = now_ms.saturating_add(MAX_WAIT_MS);
            let next_target = existing.resume_at_ms.max(now_ms).saturating_add(delta);
            existing.capped = next_target > max_target;
            existing.resume_at_ms = next_target.min(max_target);
            existing.status = AutoResumeStatus::Snoozed;
            existing.snooze_count = existing.snooze_count.saturating_add(1);
            existing.updated_at_ms = now_ms;
            let cloned = existing.clone();
            let (rev, snap) = state.next_snapshot_persisted();
            (previous, cloned, rev, snap)
        };
        if let Err(err) = self.persist_snapshot_durable(updated.2, &updated.3) {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state
                .entries
                .get(&key)
                .is_some_and(|e| e.dispatch_id == updated.1.dispatch_id && e.updated_at_ms == updated.1.updated_at_ms)
            {
                state.entries.insert(key, updated.0);
            }
            return Err(format!("Failed to persist auto-resume snooze: {err}"));
        }
        self.wake.notify_all();
        self.emit("snoozed", &updated.1);
        log::info!(
            "session_recovery: snoozed auto-resume (snooze_count={}, wait_ms={})",
            updated.1.snooze_count,
            (updated.1.resume_at_ms - now_ms).max(0),
        );
        Ok(Some(updated.1))
    }

    /// Cancel an active auto-resume timer for `(session_id, tab_id)`.
    pub fn cancel(
        &self,
        session_id: &str,
        tab_id: &str,
        reason: &str,
    ) -> Result<Option<AutoResumeEntry>, String> {
        self.cancel_at(session_id, tab_id, reason, now_epoch_ms())
    }

    pub fn cancel_at(
        &self,
        session_id: &str,
        tab_id: &str,
        reason: &str,
        now_ms: i64,
    ) -> Result<Option<AutoResumeEntry>, String> {
        let safe_reason = normalize_cancel_reason(reason);
        let key = entry_key(session_id, tab_id);
        // The owner's next message is no word against the turn it may go into.
        if safe_reason != "manual_resume" { self.forget_own_turn(session_id, tab_id, true); }
        let cancelled = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            // Always advance the tab invalidation revision EVEN when no timer exists yet,
            // fencing any in-flight async arming observer from installing a stale timer.
            state.bump_tab_rev(&key);
            let Some(existing) = state.entries.get_mut(&key) else {
                return Ok(None);
            };
            // Allow cancelling both pending AND in-flight `Dispatching` entries so
            // manual resumes/stops racing pre-dispatch persistence always win.
            if !existing.status.is_pending() && existing.status != AutoResumeStatus::Dispatching {
                return Ok(Some(existing.clone()));
            }
            let previous = existing.clone();
            existing.status = AutoResumeStatus::Cancelled;
            existing.cancel_reason = Some(safe_reason.to_string());
            existing.updated_at_ms = now_ms;
            let cloned = existing.clone();
            let (rev, snap) = state.next_snapshot_persisted();
            (previous, cloned, rev, snap)
        };
        // NEVER roll back an in-memory cancellation back to Armed/Dispatching when disk
        // persistence fails: keep the timer suppressed immediately, record `dirty_persist`
        // so the worker retries durable persistence and blocks all future dispatches until
        // storage recovers, and still report the durability error to direct callers.
        if let Err(err) = self.persist_snapshot_durable(cancelled.2, &cancelled.3) {
            self.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .dirty_persist = true;
            self.wake.notify_all();
            self.emit("cancelled", &cancelled.1);
            log::warn!(
                "session_recovery: cancelled auto-resume in memory (reason={safe_reason}) but durable persist failed; blocking dispatches until flush succeeds: {err:#}"
            );
            return Err(format!("Failed to persist auto-resume cancellation: {err}"));
        }
        self.wake.notify_all();
        self.emit("cancelled", &cancelled.1);
        log::info!("session_recovery: cancelled auto-resume (reason={safe_reason})");
        Ok(Some(cancelled.1))
    }

    /// Called when the user manually sends a message to `(session_id, tab_id)`.
    /// Ignored if the message is our own in-flight auto-resume dispatch.
    pub fn on_manual_resume(&self, session_id: &str, tab_id: &str) {
        self.on_manual_resume_at(session_id, tab_id, now_epoch_ms());
    }

    pub fn on_manual_resume_at(&self, session_id: &str, tab_id: &str, now_ms: i64) {
        let key = entry_key(session_id, tab_id);
        let is_self = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .self_dispatching
            .contains_key(&key);
        if is_self {
            return;
        }
        let _ = self.cancel_at(session_id, tab_id, "manual_resume", now_ms);
    }

    /// Called when the tab switches accounts so a stale timer never fires on the new account.
    pub fn on_account_switched(&self, session_id: &str, tab_id: &str) {
        let _ = self.cancel_at(session_id, tab_id, "account_switched", now_epoch_ms());
    }

    /// Called when the user stops or closes the tab/session.
    pub fn on_session_stopped(&self, session_id: &str, tab_id: &str) {
        let _ = self.cancel_at(session_id, tab_id, "session_stopped", now_epoch_ms());
    }

    /// Called when a turn finishes cleanly (`TurnStatus::Ok`), resetting the per-turn budget.
    pub fn on_turn_succeeded(&self, session_id: &str, tab_id: &str) {
        self.on_turn_succeeded_at(session_id, tab_id, now_epoch_ms());
    }

    pub fn on_turn_succeeded_at(&self, session_id: &str, tab_id: &str, now_ms: i64) {
        let key = entry_key(session_id, tab_id);
        self.forget_own_turn(session_id, tab_id, false);
        let cleared = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.bump_tab_rev(&key);
            let Some(mut removed) = state.entries.remove(&key) else {
                return;
            };
            removed.updated_at_ms = now_ms;
            let (rev, snap) = state.next_snapshot_persisted();
            (removed, rev, snap)
        };
        self.persist_snapshot(cleared.1, &cleared.2);
        self.emit("cleared", &cleared.0);
    }

    /// Query the current auto-resume entry for `(session_id, tab_id)`, if any.
    pub fn get(&self, session_id: &str, tab_id: &str) -> Option<AutoResumeEntry> {
        let key = entry_key(session_id, tab_id);
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .get(&key)
            .cloned()
    }

    /// List all tracked auto-resume entries ordered by scheduled fire time.
    pub fn list(&self) -> Vec<AutoResumeEntry> {
        let mut entries: Vec<AutoResumeEntry> = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .values()
            .cloned()
            .collect();
        entries.sort_by_key(|entry| entry.resume_at_ms);
        entries
    }

    /// Process every due pending timer at `now_ms`.
    ///
    /// Claims ONE due entry immediately before dispatch, requires durable receipt
    /// persistence before sending (refusing dispatch if durable persistence fails),
    /// re-checks `dispatch_id` and cancellation immediately before send, and only
    /// updates completion if the exact same `dispatch_id` is still active.
    pub fn process_due(&self, now_ms: i64) -> usize {
        let dispatcher = self
            .dispatcher
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let Some(dispatcher) = dispatcher else {
            return 0;
        };

        // Fail closed if an earlier cancellation/clear could not be persisted durably.
        if !self.flush_dirty_persist() {
            return 0;
        }

        let mut dispatched_count = 0usize;
        let mut visited_keys: HashSet<String> = HashSet::new();

        loop {
            // Claim ONE due entry immediately before dispatch so blocking on one
            // tab never suppresses manual cancellation on another tab.
            let next_claim: Option<(String, AutoResumeEntry, u64, PersistedState)> = {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                let candidate_key = state
                    .entries
                    .iter()
                    .filter(|(k, entry)| {
                        !visited_keys.contains(*k)
                            && entry.status.is_pending()
                            && entry.resume_at_ms <= now_ms
                    })
                    .min_by_key(|(_, entry)| entry.resume_at_ms)
                    .map(|(k, _)| k.clone());

                let Some(key) = candidate_key else {
                    break;
                };
                visited_keys.insert(key.clone());

                let already_dispatched = state
                    .entries
                    .get(&key)
                    .is_some_and(|e| state.dispatched_set.contains(&e.dispatch_id));
                if already_dispatched {
                    if let Some(entry) = state.entries.get_mut(&key) {
                        entry.status = AutoResumeStatus::Dispatched;
                        entry.updated_at_ms = now_ms;
                    }
                    None
                } else {
                    let dispatch_id = match state.entries.get_mut(&key) {
                        Some(entry) => {
                            entry.status = AutoResumeStatus::Dispatching;
                            entry.updated_at_ms = now_ms;
                            entry.dispatch_id.clone()
                        }
                        None => continue,
                    };
                    // Record receipt BEFORE sending so restart never double-fires.
                    state.record_dispatched_id(&dispatch_id);
                    let entry_clone = state.entries.get(&key).cloned().expect("claimed entry");
                    let (rev, snap) = state.next_snapshot_persisted();
                    Some((key, entry_clone, rev, snap))
                }
            };

            let Some((key, entry, pre_rev, pre_snap)) = next_claim else {
                continue;
            };

            // Durable pre-dispatch persistence is mandatory: if writing the receipt fails,
            // do NOT dispatch so a subsequent restart can never double-fire.
            if let Err(err) = self.persist_snapshot_durable(pre_rev, &pre_snap) {
                log::warn!("session_recovery: aborting auto-resume dispatch because durable claim persistence failed: {err:#}");
                let failed_update = {
                    let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(current) = state.entries.get_mut(&key) {
                        if current.dispatch_id == entry.dispatch_id
                            && current.status == AutoResumeStatus::Dispatching
                        {
                            current.status = AutoResumeStatus::Failed;
                            current.updated_at_ms = now_ms;
                            current.last_error = Some("Failed to persist auto-resume receipt before dispatch.".to_string());
                            Some(current.clone())
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                };
                if let Some(failed_entry) = failed_update {
                    self.emit("failed", &failed_entry);
                }
                continue;
            }

            // Revalidate immediately before entering `dispatch_auto_resume`: if cancelled
            // or replaced by a newer timer while persisting, skip dispatch cleanly.
            let admitted = {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                let still_current = state.entries.get(&key).is_some_and(|current| {
                    current.dispatch_id == entry.dispatch_id
                        && current.status == AutoResumeStatus::Dispatching
                });
                if still_current {
                    state
                        .self_dispatching
                        .insert(key.clone(), entry.dispatch_id.clone());
                }
                still_current
            };
            if !admitted {
                continue;
            }

            self.emit("dispatching", &entry);

            let result = dispatcher.dispatch_auto_resume(&entry, &cut_off::prompt(&entry));

            let completion = {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if state.self_dispatching.get(&key) == Some(&entry.dispatch_id) {
                    state.self_dispatching.remove(&key);
                }
                let updated = if let Some(current) = state.entries.get_mut(&key) {
                    if current.dispatch_id == entry.dispatch_id
                        && current.status == AutoResumeStatus::Dispatching
                    {
                        current.updated_at_ms = now_ms;
                        match &result {
                            Ok(()) => {
                                current.status = AutoResumeStatus::Dispatched;
                                current.attempts_used = current.attempts_used.saturating_add(1);
                                current.last_error = None;
                            }
                            Err(err) => {
                                current.status = AutoResumeStatus::Failed;
                                current.attempts_used = current.attempts_used.saturating_add(1);
                                current.last_error =
                                    Some(crate::recovery::redact(&err.to_string()));
                            }
                        }
                        Some(current.clone())
                    } else {
                        None
                    }
                } else {
                    None
                };
                updated.map(|final_entry| {
                    let (rev, snap) = state.next_snapshot_persisted();
                    (final_entry, rev, snap)
                })
            };

            if let Some((final_entry, post_rev, post_snap)) = completion {
                let action = if result.is_ok() {
                    "dispatched"
                } else {
                    "failed"
                };
                self.persist_snapshot(post_rev, &post_snap);
                self.emit(action, &final_entry);
                if result.is_ok() {
                    dispatched_count += 1;
                    log::info!(
                        "session_recovery: auto-resume dispatched (attempt={}/{}, swarm_worker={})",
                        final_entry.attempts_used,
                        final_entry.max_attempts,
                        final_entry.is_swarm_worker,
                    );
                } else {
                    log::warn!(
                        "session_recovery: auto-resume dispatch failed (attempt={}/{})",
                        final_entry.attempts_used,
                        final_entry.max_attempts,
                    );
                }
            }
        }

        dispatched_count
    }
}

fn load_persisted(path: &Path) -> Option<WorkerState> {
    let raw = std::fs::read_to_string(path).ok()?;
    let persisted: PersistedState = serde_json::from_str(&raw).ok()?;
    let mut state = WorkerState::empty();
    state.own_turns = persisted.own_turns;
    state.other_turns = persisted.other_turns.into_iter().filter_map(|(key, turn)| Some((key, serde_json::from_value(turn).ok()?))).collect();
    state.left_over = state.own_turns.keys().chain(state.other_turns.keys()).cloned().collect();
    for id in persisted.dispatched_ids {
        state.record_dispatched_id(&id);
    }
    for mut entry in persisted.entries {
        // Any entry that was already recorded in dispatched_ids or caught mid-dispatch
        // before a crash is finalized as Dispatched so a restart NEVER double-fires it.
        if entry.status == AutoResumeStatus::Dispatching
            || (entry.status.is_pending() && state.dispatched_set.contains(&entry.dispatch_id))
        {
            // Caught in the middle, it was a try all the same: one that ends the app each time must not be tried for ever.
            if entry.status == AutoResumeStatus::Dispatching { entry.attempts_used = entry.attempts_used.saturating_add(1); }
            entry.status = AutoResumeStatus::Dispatched;
        } else if entry.status.is_pending() {
            // Original sender permits/authority cannot be reconstructed safely across a
            // process restart; require explicit owner confirmation instead of firing blindly.
            entry.status = AutoResumeStatus::Cancelled;
            entry.cancel_reason = Some("restart_requires_confirmation".to_string());
            entry.last_error = Some(
                "App restarted before timer elapsed; confirm manually to resume.".to_string(),
            );
        }
        let key = entry_key(&entry.session_id, &entry.tab_id);
        state.entries.insert(key, entry);
    }
    Some(state)
}

fn write_persisted_atomic(path: &Path, state: &PersistedState) -> Result<()> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("json.tmp.{}", uuid::Uuid::new_v4().simple()));
    let bytes = serde_json::to_vec_pretty(state)?;
    {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        let dir = std::fs::File::open(parent)?;
        dir.sync_all()?;
    }
    Ok(())
}
