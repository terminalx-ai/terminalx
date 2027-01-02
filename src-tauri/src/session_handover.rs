//! A runtime's agent tabs, handed to the runtime that replaces it (#765).
//!
//! The processes go over with the runtime's process itself: an agent's CLI
//! runs in a terminal the handover carries (`pty::handover`), and its hooks
//! dial a socket that goes on listening (`hooks::Bridge`). What goes over here
//! is what the runtime knows of each tab: how far its transcript has been
//! read, the turn it has open, the prompts waiting for it, the cards waiting
//! on someone, and how far the chat's log has got. With that, the runtime
//! that takes over follows each CLI on from exactly where this one stopped.
//!
//! The tabs are held still while they are read, and stay held until this
//! process is the new runtime: no prompt is being typed, no transcript read
//! and no tab changed in between. What is about to settle (a CLI starting or
//! stopping, a prompt on its way into a CLI) is waited for. What this format
//! cannot carry, an agent driven over its standard input and output, is
//! named, for the reader to be asked about.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::retire::{Work, WorkKind};
use super::*;

/// Milliseconds since `at`.
fn ago(at: Instant) -> u64 {
    u64::try_from(at.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// The moment `ms` before now.
fn back(ms: u64) -> Instant {
    let now = Instant::now();
    now.checked_sub(Duration::from_millis(ms)).unwrap_or(now)
}

/// Milliseconds from now until `at`, negative once it has passed.
fn until(at: Instant) -> i64 {
    let now = Instant::now();
    match at.checked_duration_since(now) {
        Some(left) => i64::try_from(left.as_millis()).unwrap_or(i64::MAX),
        None => -i64::try_from(now.duration_since(at).as_millis()).unwrap_or(i64::MAX),
    }
}

/// The moment `ms` from now, or before now when negative.
fn at(ms: i64) -> Instant {
    if ms >= 0 { Instant::now() + Duration::from_millis(ms.unsigned_abs()) } else { back(ms.unsigned_abs()) }
}

/// One agent tab as it is handed over.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TabRecord {
    pub session_id: String,
    pub tab_id: String,
    pub harness: String,
    /// The sequence number of the tab's last event, published or not.
    pub seq: u64,
    pub status: TabStatus,
    #[serde(default)]
    pub pending: Vec<AskRecord>,
    #[serde(default)]
    pub queued: Vec<PendingMessage>,
    #[serde(default)]
    pub portfolio_manager_prompts: Vec<u64>,
    #[serde(default)]
    pub held_queue: held::Queue,
    #[serde(default)]
    pub turn_open: bool,
    #[serde(default)]
    pub turn_generation: u64,
    #[serde(default)]
    pub turn_opener: Option<(String, String)>,
    #[serde(default)]
    pub turn_by_command: bool,
    #[serde(default)]
    pub signed_out_in_turn: bool,
    #[serde(default)]
    pub pending_api_error: Option<[u8; 32]>,
    #[serde(default)]
    pub provider_diagnostics: Vec<([u8; 32], RecoveryKind)>,
    #[serde(default)]
    pub compact_completed: bool,
    #[serde(default)]
    pub compact_boundary_at: Option<String>,
    #[serde(default)]
    pub turn_started_ms: Option<u64>,
    #[serde(default)]
    pub turn_usage: crate::harness::metrics::CompletedUsage,
    #[serde(default)]
    pub last_activity_ms: u64,
    #[serde(default)]
    pub recovery: Option<RecoveryKind>,
    #[serde(default)]
    pub stalled_ms: Option<u64>,
    #[serde(default)]
    pub agent_worked_in_turn: bool,
    #[serde(default)]
    pub reported_mode_to_judge: Option<String>,
    #[serde(default)]
    pub message_times: HashMap<String, String>,
    /// Where a CLI the tab no longer has, or one started by hand in its
    /// terminal, had been read to: one started by hand is followed on from
    /// there once the new runtime finds it in front of its terminal again.
    #[serde(default)]
    pub left_at: Option<(PathBuf, u64)>,
    /// The app's own CLI in the tab's terminal, when it is running.
    #[serde(default)]
    pub cli: Option<CliRecord>,
    /// Live structured stdio tab state carried across Unix `exec()` handover.
    /// Stored as an opaque JSON value and decoded per-tab so an unrecognized
    /// future provider or task-call variant degrades that tab cleanly to
    /// `drain_only` instead of failing deserialization of the entire handover
    /// record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured: Option<serde_json::Value>,
    /// The tab's open and last warning (#815), so the next runtime goes on
    /// with the same incident rather than starting a second one for it.
    #[serde(default)]
    pub incidents: Option<crate::recovery_log::Handed>,
}

impl TabRecord {
    /// Decode per-tab structured handover metadata independently of the outer
    /// handover record. Returns `None` if absent or if it contains an unknown
    /// future provider/task-call schema variant (triggering clean `drain_only`
    /// fallback for that tab).
    pub(crate) fn decode_structured(&self) -> Option<StructuredTabRecord> {
        let raw = self.structured.as_ref()?;
        match serde_json::from_value::<StructuredTabRecord>(raw.clone()) {
            Ok(decoded) => Some(decoded),
            Err(err) => {
                log::warn!(
                    "handover_tab_structured_metadata_unrecognized (degrading tab to drain_only): {err}"
                );
                None
            }
        }
    }
}

/// Per-tab metadata for an adoptable `Engine::StructuredStdio` tab.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StructuredTabRecord {
    pub session_key: String,
    pub provider: crate::structured_chat::provider::ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default)]
    pub bg_tasks: HashMap<String, crate::events::BackgroundTask>,
    #[serde(default)]
    pub active_subagents: HashSet<String>,
    #[serde(default)]
    pub task_calls: HashMap<String, StructuredTaskCall>,
    /// Accumulated assistant response text streamed during an open mid-turn
    /// handover (critical for delta-only providers such as Pi).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub accumulated_assistant_text: String,
}

/// A permission or question card waiting on someone.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AskRecord {
    pub request_id: String,
    pub tool_use_id: String,
    pub tool_name: String,
    pub input: Value,
    #[serde(default)]
    pub suggestions: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_command: Option<String>,
}

/// The app's CLI in a tab, as the tab drives it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliRecord {
    /// `claude` or `codex`.
    pub kind: String,
    pub mode: String,
    pub pane_id: String,
    pub launched_ms: u64,
    #[serde(default)]
    pub restart_when_idle: bool,
    #[serde(default)]
    pub settings_asked_ms: Option<u64>,
    #[serde(default)]
    pub launched_for: Option<Settings>,
    #[serde(default)]
    pub status_names_model: bool,
    #[serde(default)]
    pub status_context_max: Option<u64>,
    #[serde(default)]
    pub settings_command_is_ours: bool,
    pub announces_start: bool,
    /// How long ago the CLI said it was up, once it has.
    #[serde(default)]
    pub ready_ms: Option<u64>,
    #[serde(default)]
    pub recorded: bool,
    pub tail: TailRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<claude::background::WatchRecord>,
    #[serde(default)]
    pub echoed: Vec<EchoRecord>,
    #[serde(default)]
    pub held: Vec<u64>,
    #[serde(default)]
    pub prompts: Vec<PromptRecord>,
    #[serde(default)]
    pub input: InputRecord,
    #[serde(default)]
    pub resend_after_abort: Option<u64>,
    #[serde(default)]
    pub codex_interrupt_hooks_owed: usize,
    #[serde(default)]
    pub codex_prompt_starts_turn: bool,
    #[serde(default)]
    pub awaiting_delivery: Option<u64>,
    #[serde(default)]
    pub delivery_sent_ms: Option<u64>,
    /// Milliseconds until the deadline, negative once it has passed.
    #[serde(default)]
    pub accept_in_ms: Option<i64>,
    #[serde(default)]
    pub nudge_in_ms: Option<i64>,
    #[serde(default)]
    pub nudges_left: u32,
    #[serde(default)]
    pub entered_ms: Option<u64>,
    /// The cards a hook of this CLI waits on, with the hook's name.
    #[serde(default)]
    pub decisions: Vec<(String, String)>,
    #[serde(default)]
    pub turn_tail: TurnTailRecord,
    #[serde(default)]
    pub transcript_turn: Option<String>,
    #[serde(default)]
    pub transcript_end_owed: bool,
    pub command: String,
    /// The secret this launch's hooks show, and where its transcript may be.
    pub token: String,
    pub transcript_root: PathBuf,
    #[serde(default)]
    pub conversation: Option<crate::hooks::ConversationFile>,
}

/// Where a transcript has been read to.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TailRecord {
    /// Empty while the CLI has yet to say which file it writes (Codex).
    pub path: PathBuf,
    /// How far every complete record has been read.
    pub offset: u64,
    /// Where reading the file began: what came before is not this CLI's.
    pub began: u64,
    #[serde(default)]
    pub carried: Vec<String>,
    #[serde(default)]
    pub usage: crate::harness::metrics::TurnUsage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EchoRecord {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub collaboration_required: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub portfolio_manager_required: bool,
    pub text: String,
    pub image_count: usize,
    pub sent_ms: u64,
    pub typing: bool,
    pub submitted: bool,
    pub queued: bool,
    pub command: bool,
    pub seq: u64,
    pub overtaken: bool,
    pub continuation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PromptRecord {
    pub uuid: String,
    pub parent: Option<String>,
    pub seq: u64,
    pub text: String,
    pub worked_on: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InputRecord {
    pub waiting: bool,
    pub marks: Vec<u64>,
    pub made_waiting: bool,
    pub stops: u64,
    /// What the marks wait on is a question the CLI drew, not text in its box (PRO-462).
    #[serde(default)]
    pub choice: bool,
    /// A question the CLI drew in its own screen, as the chat was told of it (PRO-460).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen_prompt: Option<tui::ScreenPrompt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen_prompt_was: Option<crate::store::index::TabStatus>,
    #[serde(default)]
    pub box_seen: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnTailRecord {
    pub said: Option<String>,
    pub anticipated: Vec<String>,
    pub closed: bool,
    #[serde(default)]
    pub prompt_due: bool,
}

impl Default for TurnTailRecord {
    fn default() -> Self {
        let (said, anticipated, closed, prompt_due) = tui::TurnTail::default().parts();
        Self { said, anticipated, closed, prompt_due }
    }
}

/// A card a handed-over hook waits on: the tab, the card, and the hook's name.
pub(crate) struct Wait {
    pub tab: Arc<Mutex<TabRuntime>>,
    pub ask: AskRecord,
    pub gate: String,
}

/// The labels a turn may be opened under, by which a record names them.
const OPENERS: &[&str] = &[
    "session", "hook", "composer", "hook_user_prompt_submit", "transcript_task_started", "transcript_turn_started",
    "transcript_prompt_sent_again", "transcript_queued_prompt", "transcript_user_message",
    "prompt", "slash_command", "compact_command", "pre_tool_use", "post_tool_use",
];

fn label(name: &str) -> Option<&'static str> {
    OPENERS.iter().copied().find(|known| *known == name)
}

fn mark_name(mark: tui::TurnMark) -> &'static str {
    match mark {
        tui::TurnMark::Opened => "opened",
        tui::TurnMark::Ended => "ended",
        tui::TurnMark::Aborted => "aborted",
    }
}

fn mark_of(name: &str) -> Option<tui::TurnMark> {
    match name {
        "opened" => Some(tui::TurnMark::Opened),
        "ended" => Some(tui::TurnMark::Ended),
        "aborted" => Some(tui::TurnMark::Aborted),
        _ => None,
    }
}

fn kind_name(kind: CliKind) -> &'static str {
    match kind {
        CliKind::Claude => "claude",
        CliKind::Codex => "codex",
    }
}

/// The CLIs a record of this format may name.
pub(crate) fn cli_kind(name: &str) -> Option<CliKind> {
    match name {
        "claude" => Some(CliKind::Claude),
        "codex" => Some(CliKind::Codex),
        _ => None,
    }
}

/// Every agent tab, read while each is held still.
pub(crate) struct Held {
    pub tabs: Vec<TabRecord>,
    /// What this format cannot carry, which goes only if it is stopped first.
    pub unadoptable: Vec<Work>,
    /// The cards a hook waits on, in every tab, by request id. A card is
    /// answered or withdrawn only under its tab's lock, by taking its sender
    /// from the tab, so a hook parked on a card not among these has been
    /// answered, and has yet to wake (`hooks::Bridge::take`).
    pub awaited: HashSet<String>,
}

/// What keeps a handover waiting: something about to settle.
#[derive(Debug)]
pub(crate) struct Unsettled(pub String);

impl std::fmt::Display for Unsettled {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(&self.0)
    }
}

impl std::error::Error for Unsettled {}

/// How often a lock some other work holds is tried again.
const RETRY: Duration = Duration::from_millis(10);
/// How long the tabs are given to say what a handover cannot carry.
const PLAN_WITHIN: Duration = Duration::from_secs(2);

/// `lock` as soon as it is free, until `deadline`: never waiting on it, since
/// whoever holds it may be waiting on something this already holds.
fn take<'a, T>(lock: &'a Mutex<T>, deadline: Instant, what: &str) -> Result<MutexGuard<'a, T>> {
    loop {
        match lock.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) if Instant::now() < deadline => std::thread::sleep(RETRY),
            Err(std::sync::TryLockError::WouldBlock) => return Err(Unsettled(format!("{what} is busy")).into()),
        }
    }
}

/// The process table, read once and only when an idle agent asks for it.
#[derive(Default)]
#[cfg_attr(not(unix), allow(dead_code))]
struct ProcessTable(std::cell::OnceCell<Option<Vec<crate::local_runtime::idle::Process>>>);

#[cfg(unix)]
impl ProcessTable {
    /// Whether the agent whose process is `root` still runs something its tools
    /// started, its MCP and language servers aside. A table that cannot be read
    /// says it does.
    fn working(&self, root: u32) -> bool {
        self.0
            .get_or_init(|| {
                crate::local_runtime::idle::processes()
                    .inspect_err(|error| log::warn!("read the process table for the runtime's handover: {error:#}"))
                    .ok()
            })
            .as_ref()
            .is_none_or(|table| crate::local_runtime::idle::working(table, root))
    }
}

impl SessionManager {
    /// What goes on in the agents' tabs now: a turn, a question to the
    /// reader, a prompt not yet given. A handover carries all of it. An
    /// update nobody asked for waits for it all the same.
    pub(crate) fn at_work(&self) -> Vec<Work> {
        let tabs: Vec<_> = self.tabs.lock().unwrap().values().cloned().collect();
        let deadline = Instant::now() + PLAN_WITHIN;
        tabs.iter()
            .filter_map(|tab| {
                // One held up elsewhere is being started, given a prompt or
                // stopped: what cannot be looked at counts as work.
                let Ok(tab) = take(tab, deadline, "An agent tab") else {
                    let title = Some("An agent that is just being started, given a prompt or stopped".into());
                    return Some(Work { kind: WorkKind::Prompt, session_id: None, tab_id: None, harness: None, title, pane: None });
                };
                let rt = &*tab;
                let kind = if rt.turn_open || !rt.pending.is_empty() || !rt.structured_active_subagents.is_empty() {
                    WorkKind::Turn
                } else if !rt.queued.is_empty() || rt.stop_in_flight || rt.restart_claim.is_some() {
                    WorkKind::Prompt
                } else {
                    return None;
                };
                Some(Work::of(kind, rt))
            })
            .collect()
    }

    /// The agents this format cannot hand over now, by name: one driven over
    /// its standard input and output, while it has work. Read without
    /// holding anything, to ask about before a handover begins.
    pub(crate) fn unadoptable(&self) -> Vec<Work> {
        let tabs: Vec<_> = self.tabs.lock().unwrap().values().cloned().collect();
        // A tab held up elsewhere is not waited on for long: the handover
        // itself finds out whether it comes to rest.
        let deadline = Instant::now() + PLAN_WITHIN;
        let table = ProcessTable::default();
        let mut work: Vec<Work> = tabs.iter().filter_map(|tab| self.unadoptable_tab(&*take(tab, deadline, "An agent tab").ok()?, &table)).collect();
        // Secret-bearing PTY panes cannot be handed over because replacement runtimes
        // must never adopt a live pane without its in-memory redaction snapshot.
        work.extend(self.terminals.secret_bearing_work().into_iter().map(|(id, title)| Work {
            kind: WorkKind::Terminal,
            session_id: None,
            tab_id: None,
            harness: None,
            title: Some(title),
            pane: Some(id),
        }));
        // Supervised Linux terminals, agents' included, by title: named for
        // the reader but never by a session and tab, so Update now does not
        // stop them. The handover waits until they have ended (#467).
        #[cfg(target_os = "linux")]
        work.extend(self.terminals.supervised_work().into_iter().map(|launch| Work { kind: WorkKind::Terminal, session_id: None, tab_id: None, harness: None, title: Some(launch.title), pane: Some(launch.id) }));
        work
    }

    #[cfg_attr(not(unix), allow(unused_variables))]
    fn unadoptable_tab(&self, rt: &TabRuntime, table: &ProcessTable) -> Option<Work> {
        // Keep this exhaustive so every new transport has to decide how its
        // live work survives exec. Both planning and the locked check use it.
        let kind = match &rt.engine {
            Engine::Cli(_) | Engine::None => return None,
            Engine::StructuredStdio(_) => {
                #[cfg(unix)]
                {
                    let alive = self.structured_chat.is_alive(&rt.session_id, &rt.tab_id);
                    // Security invariant: never hand over structured sessions that hold
                    // injected credential redaction snapshots, active credential handles,
                    // or explicit credential-bearing configuration.
                    if !self
                        .structured_chat
                        .is_session_handover_eligible(&rt.session_id, &rt.tab_id)
                    {
                        // An idle one is left behind instead of asked about, when
                        // that cuts nothing short (`left_behind`).
                        match rt.structured_work() {
                            Some(kind) => kind,
                            None if alive && !self.ends_unnoticed(rt, table) => WorkKind::Processes,
                            None => return None,
                        }
                    } else if alive {
                        // Live, non-credential structured stdio sessions carry their
                        // pipe FDs and relay spool across Unix exec().
                        return None;
                    } else {
                        // No live driver in StructuredChatEngine to hand over: protect
                        // any remaining tab work (e.g. background tasks or subagents).
                        rt.structured_work()?
                    }
                }
                #[cfg(not(unix))]
                {
                    rt.structured_work()?
                }
            }
            Engine::CodexStdio(_) | Engine::Acp(_) | Engine::OpenCode(_) => {
                // A drained leader can leave descendants behind. These native
                // process groups are not among the PTYs the record carries.
                if !rt.child_pid.is_some_and(crate::harness::host::group_or_process_alive) { return None; }
                if rt.turn_open || matches!(rt.status, TabStatus::InProgress | TabStatus::Waiting) { WorkKind::Turn } else { WorkKind::Processes }
            }
        };
        Some(Work::of(kind, rt))
    }

    /// The live structured sessions a handover leaves out of its record and
    /// ends: idle, and not to be carried over ([`Self::unadoptable_tab`]).
    /// One that starts work after this is refused once the tabs are held.
    #[cfg(unix)]
    pub(crate) fn left_behind(&self, within: Duration) -> Result<HashSet<String>> {
        let deadline = Instant::now() + within;
        let tabs: Vec<_> = self.tabs.lock().unwrap().values().cloned().collect();
        let table = ProcessTable::default();
        let mut left = HashSet::new();
        for tab in &tabs {
            let rt = take(tab, deadline, "An agent tab")?;
            let Engine::StructuredStdio(state) = &rt.engine else { continue };
            if rt.structured_work().is_none() && self.leaves_behind(&rt) && self.ends_unnoticed(&rt, &table) {
                left.insert(state.session_key.clone());
            }
        }
        Ok(left)
    }

    /// Whether ending an idle structured session's process cuts nothing
    /// short. Its next message must pick the conversation up in a new process,
    /// as after an app restart: its provider's id for it is saved, or nothing
    /// was said in it yet. And nothing its tools started may still run, which
    /// would end with its process group.
    #[cfg(unix)]
    fn ends_unnoticed(&self, rt: &TabRuntime, table: &ProcessTable) -> bool {
        let resumes = rt.seq == 0
            || index::get(&rt.session_id)
                .is_ok_and(|entry| entry.tab(&rt.tab_id).is_some_and(|tab| tab.provider_session_id.is_some()));
        resumes && self.structured_chat.child_pid(&rt.session_id, &rt.tab_id).is_none_or(|pid| !table.working(pid))
    }

    /// Whether a live structured session must not be carried over.
    #[cfg(unix)]
    fn leaves_behind(&self, rt: &TabRuntime) -> bool {
        self.structured_chat.is_alive(&rt.session_id, &rt.tab_id)
            && !self.structured_chat.is_session_handover_eligible(&rt.session_id, &rt.tab_id)
    }

    /// Hold every tab still, read each, and give `then` what was read; the
    /// tabs stay held until `then` returns, which in a handover it does not.
    /// Nothing is held for longer than `within` waiting for the rest: what
    /// is about to settle fails with [`Unsettled`], to be tried again.
    pub(crate) fn hold_tabs<R>(&self, within: Duration, then: impl FnOnce(Held) -> R) -> Result<R> {
        let deadline = Instant::now() + within;
        // What is about to settle is waited for a moment, with nothing of
        // this held: a prompt on its way, an agent starting or stopping.
        // With many tabs one of them is often at such a moment. Not for
        // long, as the caller holds every hook still meanwhile: a handover
        // that picks its moment looks for another one instead.
        let patient = Instant::now() + within.min(Duration::from_secs(1));
        loop {
            let _unsettled: anyhow::Error = 'attempt: {
            // The value, or, unsettled with time left, out of the attempt:
            // every lock it took is let go of before the wait, or whoever
            // is to settle things could not.
            macro_rules! settled {
                ($read:expr) => {
                    match $read {
                        Ok(read) => read,
                        Err(error) if error.is::<Unsettled>() && Instant::now() < patient => break 'attempt error,
                        Err(error) => return Err(error),
                    }
                };
            }
            let mut runtimes: Vec<(String, Arc<Mutex<TabRuntime>>)> = self.tabs.lock().unwrap().iter().map(|(key, rt)| (key.clone(), rt.clone())).collect();
            runtimes.sort_by(|a, b| a.0.cmp(&b.0));
            let writers: Vec<Arc<PaneWriter>> = self.writers.lock().unwrap().values().cloned().collect();
            // Whoever types into a pane holds its writer and then its tab, so
            // the writers come first; then each transcript reader, which holds
            // its tail and then its tab; then the tabs.
            let mut typing = Vec::with_capacity(writers.len());
            for writer in &writers {
                typing.push(settled!(take(&writer.typing, deadline, "A prompt being typed into an agent")));
            }
            let mut tails: Vec<Arc<tui::Tail>> = Vec::new();
            for (_, rt) in &runtimes {
                if let Engine::Cli(p) = &settled!(take(rt, deadline, "An agent tab")).engine {
                    tails.push(p.tail.clone());
                }
            }
            let mut reading = Vec::with_capacity(tails.len());
            for tail in &tails {
                reading.push(settled!(take(&tail.application, deadline, "An agent's transcript")));
            }
            let mut held = Vec::with_capacity(runtimes.len());
            for (_, rt) in &runtimes {
                held.push(settled!(take(rt, deadline, "An agent tab")));
            }
            // A CLI started or restarted between reading the tails and holding
            // the tabs follows a tail that is not held.
            let unheld = held.iter().any(|rt| matches!(&rt.engine, Engine::Cli(p) if !tails.iter().any(|tail| Arc::ptr_eq(tail, &p.tail))));
            if unheld {
                settled!(Err::<(), anyhow::Error>(Unsettled("An agent was starting".into()).into()));
            }
            // A prompt handed a place in a pane's line before its writer was
            // held would be typed by a thread that does not go over.
            for writer in self.writers.lock().unwrap().values() {
                let turns = writer.turns.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if turns.serving < turns.next {
                    settled!(Err::<(), anyhow::Error>(Unsettled("A prompt is on its way into an agent".into()).into()));
                }
            }
            if self.mobile.has_pending() {
                settled!(Err::<(), anyhow::Error>(Unsettled("A prompt from a phone is on its way".into()).into()));
            }
            // A tab still stopping was refused above. The processes a stop could
            // not confirm gone (`stop_pids`, `session_stop_pids`, kept for good
            // when one ignores its signals) lead process groups the terminals
            // hand over as their own (`pty::Frozen::groups`), which Stop All
            // ends; waiting for them could hold every handover off for good.
            let awaited = held.iter().filter_map(|rt| match &rt.engine {
                Engine::Cli(p) => Some(p.decisions.keys().cloned()),
                _ => None,
            }).flatten().collect();
            let mut records = Vec::new();
            let mut unadoptable = Vec::new();
            let table = ProcessTable::default();
            for rt in &held {
                if let Some(work) = self.unadoptable_tab(rt, &table) {
                    unadoptable.push(work);
                    continue;
                }
                if let Some(record) = settled!(self.tab_record(rt)) {
                    records.push(record);
                }
            }
            // A tab made meanwhile is one nothing runs in yet: none can start
            // a CLI while the terminals are frozen.
            return Ok(then(Held { tabs: records, unadoptable, awaited }));
            };
            std::thread::sleep(RETRY * 5);
        }
    }

    /// What about a tab is about to change, which a handover waits for.
    fn tab_unsettled(rt: &TabRuntime) -> Option<String> {
        let name = || format!("{}/{}", rt.session_id, rt.tab_id);
        if rt.held_queue.sending.is_some() {
            return Some(format!("A held follow-up in {} is being delivered", name()));
        }
        if rt.stopping || rt.stop_in_flight || rt.restart_claim.is_some() || rt.stdio_starting || rt.automation_completions_in_flight != 0 {
            return Some(format!("The agent in {} is starting or stopping", name()));
        }
        if !rt.compaction.is_idle() {
            return Some(format!("The agent in {} has compaction state that cannot be handed over", name()));
        }
        None
    }

    /// What a handover begun now would wait for among the tabs, read without
    /// holding anything or waiting on any lock: a tab or a pane busy this
    /// instant is passed over, as holding the tabs waits for it anyway. A
    /// handover that picks its moment asks this first, so that it holds
    /// everything still only when that is likely to succeed at once.
    pub(crate) fn unsettled_now(&self) -> Option<String> {
        let writers: Vec<Arc<PaneWriter>> = self.writers.lock().unwrap().values().cloned().collect();
        for writer in &writers {
            if matches!(writer.typing.try_lock(), Err(std::sync::TryLockError::WouldBlock)) {
                return Some("A prompt is being typed into an agent".into());
            }
            let turns = writer.turns.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if turns.serving < turns.next {
                return Some("A prompt is on its way into an agent".into());
            }
        }
        if self.mobile.has_pending() {
            return Some("A prompt from a phone is on its way".into());
        }
        let tabs: Vec<_> = self.tabs.lock().unwrap().values().cloned().collect();
        tabs.iter().find_map(|tab| match tab.try_lock() {
            Ok(rt) => Self::tab_unsettled(&rt),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => Self::tab_unsettled(&poisoned.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => None,
        })
    }

    /// One held tab as it goes over, or nothing when it holds nothing to
    /// carry. Fails with [`Unsettled`] while it is about to change.
    fn tab_record(&self, rt: &TabRuntime) -> Result<Option<TabRecord>> {
        if let Some(unsettled) = Self::tab_unsettled(rt) {
            return Err(Unsettled(unsettled).into());
        }
        let mut record = TabRecord {
            session_id: rt.session_id.clone(),
            tab_id: rt.tab_id.clone(),
            harness: rt.harness.clone(),
            seq: rt.seq,
            status: rt.status,
            pending: rt.pending.iter().map(|(id, ask)| AskRecord {
                request_id: id.clone(), tool_use_id: ask.tool_use_id.clone(), tool_name: ask.tool_name.clone(), input: ask.input.clone(), suggestions: ask.suggestions.clone(),
                session_command: match &rt.engine {
                    Engine::Cli(p) => p.decisions.get(id).and_then(|d| d.session_command.clone()),
                    _ => None,
                },
            }).collect(),
            queued: rt.queued.clone(),
            portfolio_manager_prompts: rt.portfolio_manager_prompts.iter().copied().collect(),
            held_queue: rt.held_queue.clone(),
            turn_open: rt.turn_open,
            turn_generation: rt.turn_generation,
            turn_opener: rt.turn_opener.map(|(source, kind)| (source.to_string(), kind.to_string())),
            turn_by_command: rt.turn_by_command,
            signed_out_in_turn: rt.signed_out_in_turn,
            pending_api_error: rt.pending_api_error,
            provider_diagnostics: rt.provider_diagnostics.iter().map(|(hash, kind)| (*hash, *kind)).collect(),
            compact_completed: rt.compact_completed,
            compact_boundary_at: rt.compact_boundary_at.map(|at| at.to_rfc3339()),
            turn_started_ms: rt.turn_started_at.map(|at| ActiveInstant::now().saturating_duration_since(at).as_millis() as u64),
            turn_usage: rt.turn_usage.clone(),
            last_activity_ms: ago(rt.last_activity),
            recovery: rt.recovery,
            stalled_ms: rt.stalled_at.map(ago),
            agent_worked_in_turn: rt.agent_worked_in_turn,
            reported_mode_to_judge: rt.reported_mode_to_judge.clone(),
            message_times: rt.message_times.clone(),
            left_at: rt.left_at.clone(),
            cli: None,
            structured: None,
            incidents: Some(rt.incidents.handed()),
        };
        if let Engine::StructuredStdio(state) = &rt.engine {
            #[cfg(unix)]
            if self.structured_chat.is_alive(&rt.session_id, &rt.tab_id) && !self.leaves_behind(rt) {
                record.structured = Some(serde_json::to_value(StructuredTabRecord {
                    session_key: state.session_key.clone(),
                    provider: state.provider.clone(),
                    provider_session_id: state.provider_session_id.clone(),
                    bg_tasks: rt.structured_bg_tasks.clone(),
                    active_subagents: rt.structured_active_subagents.clone(),
                    task_calls: rt.structured_task_calls.clone(),
                    accumulated_assistant_text: self
                        .take_structured_accumulated_text(&rt.session_id, &rt.tab_id),
                })?);
                return Ok(Some(record));
            }
            #[cfg(not(unix))]
            let _ = state;
        }
        let Engine::Cli(p) = &rt.engine else {
            // Nothing runs for it: only what is waiting goes over.
            let waiting = !record.held_queue.items.is_empty() || !record.queued.is_empty() || record.left_at.is_some();
            return Ok(waiting.then_some(record));
        };
        let (path, offset, began, carried) = p.tail.position();
        if p.by_hand.is_some() {
            // The reader's own CLI runs in a terminal that goes over as it
            // is; the runtime that takes over finds it there again.
            record.left_at = (!path.as_os_str().is_empty()).then_some((path, offset));
            return Ok(Some(record));
        }
        if !self.terminals.is_running(&p.pane_id) {
            return Ok(Some(record));
        }
        let (said, anticipated, closed, prompt_due) = p.turn_tail.parts();
        record.cli = Some(CliRecord {
            kind: kind_name(p.harness).into(),
            mode: p.mode.clone(),
            pane_id: p.pane_id.clone(),
            launched_ms: ago(p.launched_at),
            restart_when_idle: p.restart_when_idle,
            settings_asked_ms: p.settings_asked_at.map(ago),
            launched_for: p.launched_for.clone(),
            status_names_model: p.status_names_model,
            status_context_max: p.status_context_max,
            settings_command_is_ours: p.settings_command_is_ours,
            announces_start: p.ready.announces_start(),
            ready_ms: p.ready.since().map(|since| u64::try_from(since.as_millis()).unwrap_or(u64::MAX)),
            recorded: p.recorded,
            tail: TailRecord { path, offset, began, carried: carried.into_iter().collect(), usage: p.tail.usage() },
            background: match &rt.background {
                Some(watch) => Some(watch.try_lock().map_err(|_| Unsettled("Background work is being read".into()))?.handover()),
                None => None,
            },
            echoed: p.echoed.iter().map(|echo| EchoRecord {
                collaboration_required: echo.collaboration_required, portfolio_manager_required: echo.portfolio_manager_required, text: echo.text.clone(), image_count: echo.image_count, sent_ms: ago(echo.sent_at), typing: echo.typing, submitted: echo.submitted,
                queued: echo.queued, command: echo.command, seq: echo.seq, overtaken: echo.overtaken, continuation: echo.continuation,
            }).collect(),
            held: p.held.clone(),
            prompts: p.prompts.0.iter().map(|prompt| PromptRecord {
                uuid: prompt.lineage.uuid.clone(), parent: prompt.lineage.parent.clone(), seq: prompt.seq, text: prompt.text.clone(), worked_on: prompt.worked_on,
            }).collect(),
            input: InputRecord {
                waiting: p.input.waiting, marks: p.input.marks.clone(), made_waiting: p.input.made_waiting, stops: p.input.stops, choice: p.input.choice,
                screen_prompt: p.input.prompt.shown.clone(), screen_prompt_was: p.input.prompt.was, box_seen: p.input.prompt.box_seen,
            },
            resend_after_abort: p.resend_after_abort,
            codex_interrupt_hooks_owed: p.codex_interrupt_hooks_owed,
            codex_prompt_starts_turn: p.codex_prompt_starts_turn,
            awaiting_delivery: p.awaiting_delivery,
            delivery_sent_ms: p.delivery_sent_at.map(ago),
            accept_in_ms: p.accept_by.map(until),
            nudge_in_ms: p.nudge_by.map(until),
            nudges_left: p.nudges_left,
            entered_ms: p.entered_at.map(ago),
            decisions: p.decisions.iter().map(|(id, sender)| (id.clone(), sender.gate.clone())).collect(),
            turn_tail: TurnTailRecord { said, anticipated, closed, prompt_due },
            transcript_turn: p.transcript_turn.map(|mark| mark_name(mark).to_string()),
            transcript_end_owed: p.transcript_end_owed,
            command: p.command.clone(),
            token: p.origin.token.clone(),
            transcript_root: p.origin.transcript_root.clone(),
            conversation: p.origin.conversation.clone(),
        });
        Ok(Some(record))
    }

    /// Take over a tab the runtime this one replaced handed over, before
    /// anything is served: its CLI goes on in its terminal (already adopted),
    /// followed from where the record says. Returns the cards the CLI's
    /// hooks wait on, for their waits to go on here ([`Self::resume_decision`]).
    #[cfg_attr(unix, allow(dead_code))]
    pub(crate) fn adopt_tab(&self, record: TabRecord) -> Result<Vec<Wait>> {
        self.adopt_tab_with_structured(record, &HashSet::new())
    }

    /// Variant of [`Self::adopt_tab`] that also re-attaches `Engine::StructuredStdio`
    /// tabs whose live stdio pipes are being adopted in `adoptable_structured`.
    pub(crate) fn adopt_tab_with_structured(
        &self,
        record: TabRecord,
        adoptable_structured: &HashSet<String>,
    ) -> Result<Vec<Wait>> {
        let structured_decoded = record.decode_structured();
        let rt_arc = self.runtime(&record.session_id, &record.tab_id)?;
        let mut rt = rt_arc.lock().unwrap();
        rt.collaboration_prompts.clear();
        rt.collaboration_settings.clear();
        rt.collaboration_stance = None;
        rt.stdio_launch_permit = None;
        rt.seq = rt.seq.max(record.seq);
        rt.status = record.status;
        rt.pending = record.pending.iter().map(|ask| (ask.request_id.clone(), PendingAsk {
            tool_use_id: ask.tool_use_id.clone(), tool_name: ask.tool_name.clone(), input: ask.input.clone(), suggestions: ask.suggestions.clone(),
        })).collect();
        rt.queued = record.queued;
        rt.portfolio_manager_prompts = record.portfolio_manager_prompts.into_iter().collect();
        rt.held_queue = record.held_queue;
        self.note_held_start(&rt);
        rt.turn_open = record.turn_open;
        rt.turn_generation = record.turn_generation;
        rt.turn_opener = record.turn_opener.as_ref().and_then(|(source, kind)| Some((label(source)?, label(kind)?)));
        rt.turn_by_command = record.turn_by_command;
        rt.signed_out_in_turn = record.signed_out_in_turn;
        rt.pending_api_error = record.pending_api_error;
        rt.provider_diagnostics = record.provider_diagnostics.iter().copied().collect();
        if let Some(hash) = record.pending_api_error {
            rt.provider_diagnostics.entry(hash).or_insert(RecoveryKind::Failed);
        }
        rt.compact_completed = record.compact_completed;
        rt.compact_boundary_at = record.compact_boundary_at.as_deref().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
        rt.turn_started_at = record.turn_started_ms.map(|ms| {
            ActiveInstant::now()
                .checked_sub(Duration::from_millis(ms))
                .unwrap_or_else(ActiveInstant::now)
        });
        rt.turn_usage = record.turn_usage;
        rt.last_activity = back(record.last_activity_ms);
        rt.recovery = record.recovery;
        rt.recovery_since = record.recovery.map(|_| Instant::now());
        rt.failure_told = told_failed(&rt);
        rt.stalled_at = record.stalled_ms.map(back);
        rt.agent_worked_in_turn = record.agent_worked_in_turn;
        let handed = record.incidents.clone();
        rt.incident(|incidents, ctx| incidents.adopt(ctx, handed));
        rt.reported_mode_to_judge = record.reported_mode_to_judge;
        rt.message_times = record.message_times;
        rt.left_at = record.left_at;
        if let Some(structured) = structured_decoded {
            if adoptable_structured.contains(&structured.session_key) {
                rt.engine = Engine::StructuredStdio(crate::structured_chat::TabStructuredState {
                    session_key: structured.session_key,
                    provider: structured.provider,
                    provider_session_id: structured.provider_session_id,
                });
                rt.structured_bg_tasks = structured.bg_tasks;
                rt.structured_active_subagents = structured.active_subagents;
                rt.structured_task_calls = structured.task_calls;
                self.restore_structured_accumulated_text(
                    &record.session_id,
                    &record.tab_id,
                    structured.accumulated_assistant_text,
                );
                return Ok(Vec::new());
            }
        }
        let Some(cli) = record.cli else {
            // A CLI started by hand hands over with `cli: None` and `left_at: Some(...)`;
            // its terminal stays live and is followed again on the next poll.
            if rt.left_at.is_none() {
                self.settle_unadopted_tab_locked(&mut rt);
            }
            return Ok(Vec::new());
        };
        let kind = cli_kind(&cli.kind).with_context(|| format!("no CLI called {}", cli.kind))?;
        anyhow::ensure!(self.terminals.is_live(&cli.pane_id), "its terminal {} was not handed over", cli.pane_id);
        let (decode, marker) = follow::decoders(kind);
        let tail = Arc::new(tui::Tail::resumed(cli.tail.path, cli.tail.offset, cli.tail.began, decode, cli.tail.carried.into_iter().collect::<HashSet<_>>()).with_usage(cli.tail.usage).marking(marker));
        // Preserve acknowledgments and partial records with the cursor. An
        // older owner has no snapshot, so keep its conservative replay path.
        rt.background = (kind == CliKind::Claude).then(|| Arc::new(Mutex::new(match cli.background {
            Some(background) => claude::background::Watch::from_handover(tail.clone(), background),
            None => claude::background::Watch::new(tail.clone()),
        })));
        let generation = self.starts.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let pane = cli.pane_id.clone();
        let asks: HashMap<String, AskRecord> = record.pending.into_iter().map(|ask| (ask.request_id.clone(), ask)).collect();
        let decisions: Vec<(AskRecord, String)> = cli.decisions.iter().filter_map(|(id, gate)| Some((asks.get(id)?.clone(), gate.clone()))).collect();
        // A transferred live launch has no fresh native stance witness and
        // cannot clear a prior raw-terminal taint by producing a late report.
        rt.collaboration_raw = Some(tail.clone());
        rt.engine = Engine::Cli(CliTab {
            usage_account: (kind == CliKind::Claude).then(crate::status::usage::claude_account_identity).flatten(),
            harness: kind,
            mode: cli.mode,
            pane_id: cli.pane_id,
            generation,
            launched_at: back(cli.launched_ms),
            restart_when_idle: cli.restart_when_idle,
            settings_asked_at: cli.settings_asked_ms.map(back),
            launched_for: cli.launched_for,
            status_names_model: cli.status_names_model,
            status_context_max: cli.status_context_max,
            settings_command_is_ours: cli.settings_command_is_ours,
            ready: Arc::new(tui::Ready::restored(cli.announces_start, cli.ready_ms.map(Duration::from_millis))),
            recorded: cli.recorded,
            tail: tail.clone(),
            echoed: cli.echoed.into_iter().map(|echo| ComposerEcho {
                collaboration_required: echo.collaboration_required, portfolio_manager_required: echo.portfolio_manager_required, text: echo.text, image_count: echo.image_count, sent_at: back(echo.sent_ms), receipt: None, typing: echo.typing, submitted: echo.submitted,
                queued: echo.queued, command: echo.command, seq: echo.seq, overtaken: echo.overtaken, continuation: echo.continuation,
            }).collect(),
            // Not carried over: what lapsed before the handover is not waited on.
            lapsed: Default::default(),
            held: cli.held,
            prompts: RecordedPrompts(cli.prompts.into_iter().map(|prompt| RecordedPrompt {
                lineage: tui::Lineage { uuid: prompt.uuid, parent: prompt.parent }, seq: prompt.seq, text: prompt.text, worked_on: prompt.worked_on,
            }).collect()),
            input: InputBox { waiting: cli.input.waiting, marks: cli.input.marks, made_waiting: cli.input.made_waiting, stops: cli.input.stops, choice: cli.input.choice, prompt: ScreenPromptState {
                shown: cli.input.screen_prompt, was: cli.input.screen_prompt_was, box_seen: cli.input.box_seen, unread_passes: 0, candidate: None,
            } },
            resend_after_abort: cli.resend_after_abort,
            codex_interrupt_hooks_owed: cli.codex_interrupt_hooks_owed,
            codex_prompt_starts_turn: cli.codex_prompt_starts_turn,
            awaiting_delivery: cli.awaiting_delivery,
            delivery_sent_at: cli.delivery_sent_ms.map(back),
            accept_by: cli.accept_in_ms.map(at),
            nudge_by: cli.nudge_in_ms.map(at),
            nudges_left: cli.nudges_left,
            entered_at: cli.entered_ms.map(back),
            decisions: HashMap::new(),
            turn_tail: tui::TurnTail::from_parts(cli.turn_tail.said, cli.turn_tail.anticipated, cli.turn_tail.closed, cli.turn_tail.prompt_due),
            transcript_turn: cli.transcript_turn.as_deref().and_then(mark_of),
            transcript_end_owed: cli.transcript_end_owed,
            command: cli.command,
            origin: Origin { token: cli.token, transcript_root: cli.transcript_root, conversation: cli.conversation },
            by_hand: None,
        });
        drop(rt);
        self.follow_transcript(&rt_arc, tail, pane, generation);
        Ok(decisions.into_iter().map(|(ask, gate)| Wait { tab: rt_arc.clone(), ask, gate }).collect())
    }

    /// Cleanly settle a tab that has no live adopted agent process (lapsed
    /// pending asks, withdrawn queued prompts, aborted open turn, cleared
    /// structured state, `Engine::None`, and idle status) so failed or
    /// `drain_only` adoptions never leave ghost open turns or permission cards.
    fn settle_unadopted_tab_locked(&self, rt: &mut TabRuntime) {
        self.clear_pending_asks(rt, "Lapsed");
        let already_withdrawn: HashSet<u64> = store::read_lines::<AgentEvent>(&rt.log_path)
            .unwrap_or_default()
            .into_iter()
            .filter(|ev| ev.subagent.is_none())
            .filter_map(|ev| match ev.payload {
                Payload::PromptWithdrawn { prompt_seq, .. } => Some(prompt_seq),
                _ => None,
            })
            .collect();
        for pending in std::mem::take(&mut rt.queued) {
            self.with_provider_state(rt, |state| state.queue.cancel(pending.seq, &pending.message.id));
            rt.stdio_followups.authorities.remove(&pending.seq);
            // Avoid emitting a duplicate `PromptWithdrawn` if `runtime_loading`
            // already withdrew this seq when loading the log.
            if !already_withdrawn.contains(&pending.seq) {
                self.publish(
                    rt,
                    Payload::PromptWithdrawn {
                        prompt_seq: pending.seq,
                        unconfirmed: false,
                    },
                    None,
                );
            }
        }
        self.abort_open_turn_directly(rt);
        rt.engine = Engine::None;
        rt.structured_bg_tasks.clear();
        rt.structured_active_subagents.clear();
        rt.structured_task_calls.clear();
        self.clear_structured_accumulated_text(&rt.session_id, &rt.tab_id);
        if matches!(rt.status, TabStatus::InProgress | TabStatus::Waiting) && rt.recovery.is_none() {
            self.set_status(rt, TabStatus::Idle);
        }
    }

    /// Reconcile every tab restored as `Engine::StructuredStdio` against the
    /// set of session keys actually adopted by [`Self::adopt_structured_handover`].
    /// Any tab whose live structured driver failed to adopt is settled with
    /// lapsed-turn cleanup so zero ghost sessions or orphaned permission cards
    /// remain.
    pub(crate) fn reconcile_adopted_structured_tabs(
        &self,
        adopted_sessions: &HashSet<String>,
    ) -> usize {
        let runtimes: Vec<Arc<Mutex<TabRuntime>>> = self
            .tabs
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        let mut reconciled = 0usize;
        for rt_arc in runtimes {
            let mut rt = rt_arc.lock().unwrap();
            let missing_driver = match &rt.engine {
                Engine::StructuredStdio(state) => !adopted_sessions.contains(&state.session_key),
                _ => false,
            };
            if missing_driver {
                self.settle_unadopted_tab_locked(&mut rt);
                reconciled += 1;
            }
        }
        reconciled
    }

    /// Re-attach handed-over live structured agents and pooled Codex servers
    /// into [`Self::structured_chat`], wiring each adopted session directly to
    /// its already-adopted tab runtime callback.
    #[cfg(unix)]
    #[allow(dead_code)]
    pub(crate) fn adopt_structured_handover<T>(
        &self,
        servers: Vec<crate::structured_chat::handover::StructuredCodexServerEnvelope>,
        sessions: Vec<crate::structured_chat::handover::StructuredAgentEnvelope>,
        take_fd: T,
    ) -> Result<crate::structured_chat::handover::StructuredAdoptionReport>
    where
        T: FnMut(std::os::fd::RawFd) -> Result<std::os::fd::OwnedFd>,
    {
        self.adopt_structured_handover_with_forced_drains(
            servers,
            sessions,
            &HashSet::new(),
            take_fd,
        )
    }

    /// Variant of [`Self::adopt_structured_handover`] that also degrades any
    /// session keys in `force_drain_sessions` (e.g. tabs with unrecognized
    /// outer structured metadata) directly into `drain_only` mode.
    #[cfg(unix)]
    pub(crate) fn adopt_structured_handover_with_forced_drains<T>(
        &self,
        servers: Vec<crate::structured_chat::handover::StructuredCodexServerEnvelope>,
        sessions: Vec<crate::structured_chat::handover::StructuredAgentEnvelope>,
        force_drain_sessions: &HashSet<String>,
        take_fd: T,
    ) -> Result<crate::structured_chat::handover::StructuredAdoptionReport>
    where
        T: FnMut(std::os::fd::RawFd) -> Result<std::os::fd::OwnedFd>,
    {
        self.structured_chat
            .adopt_from_handover_with_forced_drains(
                servers,
                sessions,
                force_drain_sessions,
                take_fd,
                |session_id, tab_id| {
                    let rt_arc = self.runtime(session_id, tab_id).ok()?;
                    Some(self.structured_event_callback(&rt_arc, session_id, tab_id))
                },
            )
    }

    /// Wait on, here, for the decision a handed-over hook was waiting for,
    /// on the connection that hook still holds open (`stream`), and reply to
    /// it there as it would have been replied to (#765).
    pub(crate) fn resume_decision(&self, bridge: &crate::hooks::Bridge, wait: Wait, stream: std::os::unix::net::UnixStream) {
        let Wait { tab: rt_arc, ask, gate } = wait;
        let (tx, rx) = std::sync::mpsc::channel::<QueuedDecision>();
        let local_owner = crate::local_runtime::permissions::enabled();
        let (kind, token, generation) = {
            let mut rt = rt_arc.lock().unwrap();
            let Engine::Cli(p) = &mut rt.engine else { return };
            let caller = match stream.try_clone() {
                Ok(connection) if local_owner => crate::hooks::Caller::of(Arc::new(connection)),
                _ => crate::hooks::Caller::default(),
            };
            let session_command = ask.session_command.clone().filter(|key| {
                (p.harness != CliKind::Codex || gate == "PreToolUse")
                    && crate::harness::read_only::session_input(&ask.tool_name, &ask.input, key).is_some()
            });
            p.decisions.insert(ask.request_id.clone(), DecisionSender { sender: tx, caller, gate: gate.clone(), session_command });
            (p.harness, p.origin.token.clone(), p.generation)
        };
        let manager = self.clone();
        bridge.resume(stream, move || {
            let _waiter = if local_owner {
                match crate::local_runtime::permissions::Permit::acquire() {
                    Some(permit) => Some(permit),
                    None => return reply_for(kind, &gate, Decision::Deny),
                }
            } else { None };
            let waiting = Waiting { kind, gate, request_id: ask.request_id, local_owner };
            manager.await_decision(&rt_arc, waiting, rx, |rt| matches!(&rt.engine, Engine::Cli(p) if p.generation == generation && p.origin.token == token))
        });
    }
}

#[cfg(all(test, unix))]
mod structured_handover_tests {
    use super::*;
    use serde_json::json;

    fn test_manager() -> (SessionManager, store::TempHome) {
        let home = store::temp_home();
        let manager = SessionManager::new(
            Arc::new(crate::sink::BroadcastSink::new(256)),
            Arc::new(crate::sink::NoObserver),
            Arc::new(Host::new()),
            Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()),
            Arc::new(Default::default()),
            crate::hooks::prepare_control().unwrap(),
        );
        let dir = store::root().unwrap().join("work");
        std::fs::create_dir_all(&dir).unwrap();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": "s-struct",
            "projectPath": dir,
            "cwd": dir,
            "title": "Structured Handover",
            "created": index::now(),
            "modified": index::now(),
            "tabs": [
                { "id": "t-adopt", "harness": "claude", "permissionMode": "default", "created": index::now() },
                { "id": "t-guard", "harness": "claude", "permissionMode": "default", "created": index::now() }
            ]
        }))
        .unwrap();
        index::save(&[entry]).unwrap();
        (manager, home)
    }

    #[test]
    fn adoptable_structured_tab_does_not_block_handover_while_credential_guarded_tab_does() {
        use std::collections::BTreeMap;
        use std::os::unix::fs::PermissionsExt;
        use crate::enterprise_secrets::{current_unix_ms, ChildEnvInjection, RedactedSecret};
        use crate::structured_chat::provider::{ProviderKind, StructuredSessionConfig};
        use crate::structured_chat::TabStructuredState;

        let (manager, _home) = test_manager();
        let dir = store::root().unwrap().join("work");
        let script = dir.join("fake-structured-claude");
        std::fs::write(
            &script,
            "#!/bin/sh\nprintf '%s\\n' '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"cl-1\"}'\nsleep 30\n",
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let make_cfg = |tab_id: &str| StructuredSessionConfig {
            session_id: "s-struct".into(),
            tab_id: tab_id.into(),
            provider: ProviderKind::Claude,
            cwd: dir.clone(),
            binary: Some(script.clone()),
            model: None,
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

        // Tab 1: live adoptable StructuredStdio mid-turn (no credentials).
        manager
            .structured_chat
            .start_session(make_cfg("t-adopt"), None)
            .unwrap();
        let rt_adopt = manager.runtime("s-struct", "t-adopt").unwrap();
        {
            let mut rt = rt_adopt.lock().unwrap();
            rt.turn_open = true;
            rt.status = TabStatus::InProgress;
            rt.engine = Engine::StructuredStdio(TabStructuredState {
                session_key: "s-struct:t-adopt".into(),
                provider: ProviderKind::Claude,
                provider_session_id: Some("cl-1".into()),
            });
        }
        assert!(
            manager.unadoptable().is_empty(),
            "live adoptable StructuredStdio tab must not block handover on Unix"
        );

        // Tab 2: live StructuredStdio tab carrying an active credential redaction scope.
        let mut inj = ChildEnvInjection::new();
        inj.insert("SECRET_API_KEY", RedactedSecret::new("top-secret-token-123"))
            .unwrap();
        let now = current_unix_ms();
        let meta = manager.structured_chat.secret_handles().store_injection(
            "req-1",
            "op://Vault/Item/token",
            "SECRET_API_KEY",
            "test-provider",
            inj,
            now,
            60_000,
        );
        manager
            .structured_chat
            .secret_handles()
            .bind_handle_to_scope(&meta.handle_id, "req-1", "s-struct", Some("t-guard"), now)
            .unwrap();
        manager
            .structured_chat
            .start_session_with_secret_handles(make_cfg("t-guard"), vec![meta.handle_id], None)
            .unwrap();
        let rt_guard = manager.runtime("s-struct", "t-guard").unwrap();
        {
            let mut rt = rt_guard.lock().unwrap();
            rt.turn_open = true;
            rt.status = TabStatus::InProgress;
            rt.engine = Engine::StructuredStdio(TabStructuredState {
                session_key: "s-struct:t-guard".into(),
                provider: ProviderKind::Claude,
                provider_session_id: Some("cl-2".into()),
            });
        }

        let blockers = manager.unadoptable();
        assert_eq!(blockers.len(), 1);
        assert_eq!(blockers[0].session_id.as_deref(), Some("s-struct"));
        assert_eq!(blockers[0].tab_id.as_deref(), Some("t-guard"));
        assert_eq!(blockers[0].kind, WorkKind::Turn);

        manager.structured_chat.shutdown_all();
    }

    /// Every chat launched with arguments is one the record may not carry.
    /// Idle, it neither blocks the handover nor is written to it: it is left
    /// behind and ended. Working, it still refuses the handover.
    #[test]
    fn an_idle_chat_that_cannot_be_carried_is_left_behind_and_a_working_one_refuses() {
        use std::os::unix::fs::PermissionsExt;
        use crate::structured_chat::provider::{ProviderKind, StructuredSessionConfig};
        use crate::structured_chat::TabStructuredState;

        let (manager, _home) = test_manager();
        let dir = store::root().unwrap().join("work");
        let script = dir.join("fake-structured-claude");
        std::fs::write(&script, "#!/bin/sh\nprintf '%s\\n' '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"cl-1\"}'\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let config = StructuredSessionConfig {
            session_id: "s-struct".into(),
            tab_id: "t-guard".into(),
            provider: ProviderKind::Claude,
            cwd: dir.clone(),
            binary: Some(script),
            model: None,
            effort: None,
            permission_mode: Some("default".into()),
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: Default::default(),
            extra_args: vec!["--append-system-prompt".into(), "Share progress.".into()],
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };
        manager.structured_chat.start_session(config, None).unwrap();
        let runtime = manager.runtime("s-struct", "t-guard").unwrap();
        let working = |open: bool| {
            let mut rt = runtime.lock().unwrap();
            rt.turn_open = open;
            rt.status = if open { TabStatus::InProgress } else { TabStatus::Idle };
            rt.engine = Engine::StructuredStdio(TabStructuredState {
                session_key: "s-struct:t-guard".into(),
                provider: ProviderKind::Claude,
                provider_session_id: Some("cl-1".into()),
            });
        };
        let within = Duration::from_secs(10);

        working(true);
        assert_eq!(manager.unadoptable().iter().map(|work| work.kind).collect::<Vec<_>>(), [WorkKind::Turn]);
        let left = manager.left_behind(within).unwrap();
        assert!(left.is_empty(), "a working chat is never left behind");
        assert!(manager.structured_chat.freeze_for_handover_leaving(within, &left).is_err());

        // Idle, but nothing saved says which conversation it is: its next
        // message would start another, so it still has to be asked about.
        working(false);
        runtime.lock().unwrap().seq = 3;
        assert_eq!(manager.unadoptable().iter().map(|work| work.kind).collect::<Vec<_>>(), [WorkKind::Processes]);
        assert!(manager.left_behind(within).unwrap().is_empty());
        index::update_tab("s-struct", "t-guard", |tab| {
            tab.provider_session_id = Some("cl-1".into());
            Ok(())
        })
        .unwrap();

        assert!(manager.unadoptable().is_empty(), "an idle chat needs no stopping");
        let left = manager.left_behind(within).unwrap();
        assert_eq!(left, HashSet::from(["s-struct:t-guard".to_string()]));
        let frozen = manager.structured_chat.freeze_for_handover_leaving(within, &left).unwrap();
        assert!(frozen.sessions.is_empty() && frozen.codex_servers.is_empty());

        // A send that came after it was judged idle: the status is what a send
        // sets first, before its turn is open. Held still, the tab is read again.
        runtime.lock().unwrap().status = TabStatus::InProgress;
        let refused = manager.hold_tabs(within, |held| held.unadoptable.iter().map(|work| work.kind).collect::<Vec<_>>()).unwrap();
        assert_eq!(refused, [WorkKind::Turn], "the turn about to open is not cut off");
        runtime.lock().unwrap().status = TabStatus::Idle;

        // What waits for the reader to send it goes over without the process.
        let waiting: held::Queue = serde_json::from_value(json!({ "items": [{ "id": "h1", "text": "then this", "images": [] }], "paused": true })).unwrap();
        runtime.lock().unwrap().held_queue = waiting.clone();
        manager
            .hold_tabs(within, |held| {
                assert!(held.unadoptable.is_empty());
                assert_eq!(held.tabs.len(), 1);
                assert_eq!(held.tabs[0].held_queue, waiting);
                assert!(held.tabs[0].structured.is_none() && held.tabs[0].cli.is_none(), "no process of it is recorded");
                manager.structured_chat.retire_left_behind(&left, Duration::from_secs(2));
            })
            .unwrap();
        assert!(manager.structured_chat.live_pids().is_empty(), "it does not outlive the exec");
        manager.structured_chat.thaw_after_handover();
        manager.structured_chat.shutdown_all();
    }

    /// A real agent process, sent to as the reader sends. What its tools left
    /// running keeps an idle chat from being left behind; its own helpers do
    /// not. When the exec then fails, the runtime goes on, and the next message
    /// resumes the same conversation in a new process.
    #[test]
    fn a_chat_whose_tools_left_something_running_is_kept_and_one_left_behind_resumes_when_the_exec_fails() {
        use std::os::unix::fs::PermissionsExt;

        let (manager, _home) = test_manager();
        let dir = store::root().unwrap().join("work");
        index::update_tab("s-struct", "t-guard", |tab| {
            tab.transport = index::AgentTransport::StructuredStdio;
            Ok(())
        })
        .unwrap();
        // Names its own conversation unless told which to resume, as Claude
        // does, keeps a helper of its own as an MCP server is, and does what
        // each message asks. In dash where there is one: it leaves what died in
        // the background unreaped while it waits for input.
        let script = dir.join("claude");
        std::fs::write(
            &script,
            r#"#!SHELL
here=${0%/*}
id=; was=
for arg in "$@"; do
  [ "$was" = --resume ] && id=$arg
  was=$arg
done
if [ -n "$id" ]; then echo "resume $id" >> "$here/launches"
else id=5f0c2a4e-0d3b-4c55-9a51-7f1f0a6f2b11; echo "start $id" >> "$here/launches"; fi
sleep 300 &
printf '{"type":"system","subtype":"init","session_id":"%s","model":"claude-opus-5-5"}\n' "$id"
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  case "$line" in
    *'in a shell'*) sh -c 'sleep 300 & echo $$ > "$0/left"; wait' "$here" & ;;
    *'outliving its shell'*) sh -c 'sleep 300 & echo $! > "$0/left"' "$here" ;;
  esac
  printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"Done"}'
done
"#
            .replace("SHELL", if std::path::Path::new("/bin/dash").exists() { "/bin/dash" } else { "/bin/sh" }),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _program = crate::harness::claude::pty::claude_program_for_tests(script);

        let within = Duration::from_secs(30);
        let turns = || {
            let events = store::read_lines::<AgentEvent>(&store::log_path("s-struct", "t-guard").unwrap()).unwrap_or_default();
            events.iter().filter(|event| matches!(event.payload, Payload::TurnCompleted { status: TurnStatus::Ok, .. })).count()
        };
        let until = |what: &str, done: &dyn Fn() -> bool| {
            let deadline = Instant::now() + within;
            while !done() {
                assert!(Instant::now() < deadline, "{what}");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let say = |text: &str| {
            let before = turns();
            manager.send("s-struct", "t-guard", text.into(), Vec::new()).unwrap();
            until(text, &|| turns() == before + 1 && manager.runtime("s-struct", "t-guard").unwrap().lock().unwrap().structured_work().is_none());
        };
        let blockers = || manager.unadoptable().iter().map(|work| work.kind).collect::<Vec<_>>();
        let key = HashSet::from(["s-struct:t-guard".to_string()]);

        say("hello");
        assert_eq!(blockers(), [], "its own helper is not work");
        assert_eq!(manager.left_behind(within).unwrap(), key);

        for asked in ["start a server in a shell", "start a server outliving its shell"] {
            say(asked);
            let left = dir.join("left");
            until("the server's pid", &|| std::fs::read_to_string(&left).is_ok_and(|pid| pid.ends_with('\n')));
            let server: libc::pid_t = std::fs::read_to_string(&left).unwrap().trim().parse().unwrap();
            assert_eq!(blockers(), [WorkKind::Processes], "{asked}");
            assert!(manager.left_behind(within).unwrap().is_empty(), "{asked}");
            // Judged idle just before it started, it is still found once held.
            let held = manager.hold_tabs(within, |held| held.unadoptable.iter().map(|work| work.kind).collect::<Vec<_>>()).unwrap();
            assert_eq!(held, [WorkKind::Processes], "{asked}");
            // SAFETY: the fixture's own process.
            assert_eq!(unsafe { libc::kill(server, 0) }, 0, "looking stops nothing");
            let below = || -> Vec<u32> {
                let table = crate::local_runtime::idle::processes().unwrap();
                table.iter().filter(|process| process.parent == server as u32).map(|process| process.pid).collect()
            };
            let its_own = below();
            // SAFETY: as above.
            unsafe { libc::kill(server, libc::SIGKILL) };
            // What it ran itself outlives it, and is still work.
            until("the server to have died", &|| below().is_empty());
            // The shell stays in the table, dead: its own agent never reaps it.
            if asked.ends_with("in a shell") {
                assert!(!its_own.is_empty());
                assert!(crate::local_runtime::idle::processes().unwrap().iter().any(|process| process.pid == server as u32 && process.dead));
            }
            for pid in its_own {
                assert_eq!(blockers(), [WorkKind::Processes], "{asked}");
                // SAFETY: as above.
                unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
            }
            std::fs::remove_file(&left).unwrap();
            until("the server to be gone", &|| blockers().is_empty());
        }

        // The handover goes ahead as far as the exec, which fails.
        let id = index::get("s-struct").unwrap().tab("t-guard").unwrap().provider_session_id.clone().unwrap();
        let transcript = crate::harness::claude::transcript::transcript_in(&crate::agent_data::claude_projects_root().unwrap(), &dir.to_string_lossy(), &id);
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(&transcript, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();
        let left = manager.left_behind(within).unwrap();
        assert_eq!(left, key);
        drop(manager.structured_chat.freeze_for_handover_leaving(within, &left).unwrap());
        manager
            .hold_tabs(within, |held| {
                assert!(held.unadoptable.is_empty());
                manager.structured_chat.retire_left_behind(&left, Duration::from_secs(2));
            })
            .unwrap();
        manager.structured_chat.thaw_after_handover();
        assert!(manager.structured_chat.live_pids().is_empty());

        say("go on");
        let launches = std::fs::read_to_string(dir.join("launches")).unwrap();
        assert_eq!(launches.lines().collect::<Vec<_>>(), [format!("start {id}"), format!("resume {id}")]);
        let events = store::read_lines::<AgentEvent>(&store::log_path("s-struct", "t-guard").unwrap()).unwrap();
        assert!(!events.iter().any(|event| matches!(event.payload, Payload::Error { .. } | Payload::Recovery { kind: Some(_) })), "{events:?}");
        manager.structured_chat.shutdown_all();
    }

    #[test]
    fn adopt_tab_with_structured_preserves_open_turn_and_settles_unadopted_tab() {
        use crate::structured_chat::provider::ProviderKind;

        let (manager, _home) = test_manager();

        let make_record = |tab_id: &str| TabRecord {
            session_id: "s-struct".into(),
            tab_id: tab_id.into(),
            harness: "claude".into(),
            seq: 12,
            status: TabStatus::InProgress,
            pending: Vec::new(),
            queued: Vec::new(),
            portfolio_manager_prompts: Vec::new(),
            held_queue: Default::default(),
            turn_open: true,
            turn_generation: 3,
            turn_opener: None,
            turn_by_command: false,
            signed_out_in_turn: false,
            pending_api_error: None,
            provider_diagnostics: Vec::new(),
            compact_completed: false,
            compact_boundary_at: None,
            turn_started_ms: Some(500),
            turn_usage: Default::default(),
            last_activity_ms: 100,
            recovery: None,
            stalled_ms: None,
            agent_worked_in_turn: false,
            reported_mode_to_judge: None,
            message_times: HashMap::new(),
            left_at: None,
            cli: None,
            structured: Some(
                serde_json::to_value(StructuredTabRecord {
                    session_key: format!("s-struct:{tab_id}"),
                    provider: ProviderKind::Claude,
                    provider_session_id: Some("cl-live".into()),
                    bg_tasks: HashMap::new(),
                    active_subagents: ["sub-1".to_string()].into_iter().collect(),
                    task_calls: HashMap::new(),
                    accumulated_assistant_text: String::new(),
                })
                .unwrap(),
            ),
            incidents: None,
        };

        let adoptable: HashSet<String> = ["s-struct:t-adopt".to_string()].into_iter().collect();
        manager
            .adopt_tab_with_structured(make_record("t-adopt"), &adoptable)
            .unwrap();
        {
            let rt = manager.runtime("s-struct", "t-adopt").unwrap();
            let rt = rt.lock().unwrap();
            assert!(rt.turn_open, "adopted structured tab keeps its live open turn");
            assert_eq!(rt.status, TabStatus::InProgress);
            assert!(matches!(rt.engine, Engine::StructuredStdio(_)));
            assert!(rt.structured_active_subagents.contains("sub-1"));
        }

        // Unadopted (e.g. drain_only fallback) tab settles cleanly instead of wedging.
        manager
            .adopt_tab_with_structured(make_record("t-guard"), &adoptable)
            .unwrap();
        {
            let rt = manager.runtime("s-struct", "t-guard").unwrap();
            let rt = rt.lock().unwrap();
            assert!(!rt.turn_open, "drain_only tab must not remain wedged mid-turn");
            assert_eq!(rt.status, TabStatus::Idle);
            assert!(matches!(rt.engine, Engine::None));
        }
    }

    #[test]
    fn pi_mid_turn_handover_preserves_accumulated_assistant_text() {
        use std::collections::BTreeMap;
        use std::os::fd::{AsRawFd, OwnedFd, RawFd};
        use std::os::unix::fs::PermissionsExt;
        use crate::structured_chat::provider::{ProviderKind, StructuredSessionConfig};
        use crate::structured_chat::TabStructuredState;

        let (old_manager, _home) = test_manager();
        let dir = store::root().unwrap().join("work");
        let gate = dir.join("pi_release_turn");
        let script = dir.join("fake-pi-handover");
        std::fs::write(
            &script,
            format!(
                r#"#!/bin/sh
printf '%s\n' '{{"type":"agent_start","sessionId":"pi-live-1"}}'
printf '%s\n' '{{"type":"message_update","assistantMessageEvent":{{"type":"text_delta","delta":"Part 1: hello "}}}}'
while [ ! -f "{gate}" ]; do sleep 0.02; done
printf '%s\n' '{{"type":"message_update","assistantMessageEvent":{{"type":"text_delta","delta":"Part 2: world!"}}}}'
printf '%s\n' '{{"type":"agent_end","usage":{{"input":10,"output":20}}}}'
sleep 5
"#,
                gate = gate.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let rt_old = old_manager.runtime("s-struct", "t-adopt").unwrap();
        {
            let mut rt = rt_old.lock().unwrap();
            rt.turn_open = true;
            rt.status = TabStatus::InProgress;
            rt.engine = Engine::StructuredStdio(TabStructuredState {
                session_key: "s-struct:t-adopt".into(),
                provider: ProviderKind::Pi,
                provider_session_id: None,
            });
        }
        let cb = old_manager.structured_event_callback(&rt_old, "s-struct", "t-adopt");
        let cfg = StructuredSessionConfig {
            session_id: "s-struct".into(),
            tab_id: "t-adopt".into(),
            provider: ProviderKind::Pi,
            cwd: dir.clone(),
            binary: Some(script),
            model: None,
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
        old_manager
            .structured_chat
            .start_session(cfg, Some(cb))
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(10);
        while old_manager.take_structured_accumulated_text("s-struct", "t-adopt")
            != "Part 1: hello "
        {
            assert!(Instant::now() < deadline, "timed out waiting for pre-handover Pi delta");
            std::thread::sleep(Duration::from_millis(20));
        }

        // Freeze structured engine BEFORE locking tabs (deadlock-free ordering).
        let frozen = old_manager
            .structured_chat
            .freeze_for_handover(Duration::from_secs(5))
            .unwrap();
        let tab_rec = {
            let rt = rt_old.lock().unwrap();
            old_manager.tab_record(&rt).unwrap().expect("tab record")
        };
        let decoded_meta = tab_rec.decode_structured().expect("decoded structured metadata");
        assert_eq!(decoded_meta.accumulated_assistant_text, "Part 1: hello ");

        let mut owned_fds: HashMap<RawFd, OwnedFd> = HashMap::new();
        let (srv_envs, agent_envs) = frozen
            .into_envelopes(|fd| {
                let raw = fd.as_raw_fd();
                owned_fds.insert(raw, fd);
                raw
            })
            .unwrap();

        // Adopt into a fresh SessionManager (simulating post-exec runtime).
        let new_manager = SessionManager::new(
            Arc::new(crate::sink::BroadcastSink::new(256)),
            Arc::new(crate::sink::NoObserver),
            Arc::new(Host::new()),
            Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()),
            Arc::new(Default::default()),
            crate::hooks::prepare_control().unwrap(),
        );
        let adoptable: HashSet<String> = ["s-struct:t-adopt".to_string()].into_iter().collect();
        new_manager
            .adopt_tab_with_structured(tab_rec, &adoptable)
            .unwrap();
        let rt_new = new_manager.runtime("s-struct", "t-adopt").unwrap();
        assert_eq!(
            new_manager.take_structured_accumulated_text("s-struct", "t-adopt"),
            "Part 1: hello ",
            "accumulated Pi assistant text must be restored before releasing adopted readers"
        );

        let report = new_manager
            .adopt_structured_handover(srv_envs, agent_envs, |fd| {
                owned_fds
                    .remove(&fd)
                    .ok_or_else(|| anyhow::anyhow!("missing fd {fd}"))
            })
            .unwrap();
        assert!(report.adopted_sessions.contains("s-struct:t-adopt"));

        // Release the second half of the Pi turn and verify full text lands in TurnCompleted.
        std::fs::write(&gate, b"go").unwrap();
        let log_path = rt_new.lock().unwrap().log_path.clone();
        let deadline = Instant::now() + Duration::from_secs(10);
        let final_text = loop {
            let found = store::read_lines::<AgentEvent>(&log_path)
                .unwrap_or_default()
                .into_iter()
                .find_map(|ev| match ev.payload {
                    Payload::TurnCompleted { final_text, .. } => final_text,
                    _ => None,
                });
            if let Some(text) = found {
                break text;
            }
            assert!(Instant::now() < deadline, "timed out waiting for Pi TurnCompleted");
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(
            final_text, "Part 1: hello Part 2: world!",
            "mid-turn Pi handover must preserve both pre-handover and post-handover assistant text"
        );

        new_manager.structured_chat.shutdown_all();
        std::mem::forget(old_manager);
    }

    #[test]
    fn reconcile_adopted_structured_tabs_cleans_up_ghost_turns_and_asks() {
        use crate::structured_chat::provider::ProviderKind;

        let (manager, _home) = test_manager();
        let record = TabRecord {
            session_id: "s-struct".into(),
            tab_id: "t-adopt".into(),
            harness: "claude".into(),
            seq: 20,
            status: TabStatus::Waiting,
            pending: vec![AskRecord {
                request_id: "req-ghost-1".into(),
                tool_use_id: "tu-ghost-1".into(),
                tool_name: "Bash".into(),
                input: json!({ "command": "echo hi" }),
                suggestions: Vec::new(),
                session_command: None,
            }],
            queued: Vec::new(),
            portfolio_manager_prompts: Vec::new(),
            held_queue: Default::default(),
            turn_open: true,
            turn_generation: 2,
            turn_opener: None,
            turn_by_command: false,
            signed_out_in_turn: false,
            pending_api_error: None,
            provider_diagnostics: Vec::new(),
            compact_completed: false,
            compact_boundary_at: None,
            turn_started_ms: Some(250),
            turn_usage: Default::default(),
            last_activity_ms: 50,
            recovery: None,
            stalled_ms: None,
            agent_worked_in_turn: false,
            reported_mode_to_judge: None,
            message_times: HashMap::new(),
            left_at: None,
            cli: None,
            structured: Some(
                serde_json::to_value(StructuredTabRecord {
                    session_key: "s-struct:t-adopt".into(),
                    provider: ProviderKind::Claude,
                    provider_session_id: Some("cl-ghost".into()),
                    bg_tasks: HashMap::new(),
                    active_subagents: ["sub-ghost".to_string()].into_iter().collect(),
                    task_calls: HashMap::new(),
                    accumulated_assistant_text: "partial".into(),
                })
                .unwrap(),
            ),
            incidents: None,
        };

        let adoptable: HashSet<String> = ["s-struct:t-adopt".to_string()].into_iter().collect();
        manager
            .adopt_tab_with_structured(record, &adoptable)
            .unwrap();
        // Simulate adoption failure: driver did not land in `report.adopted_sessions`.
        let reconciled = manager.reconcile_adopted_structured_tabs(&HashSet::new());
        assert_eq!(reconciled, 1);

        let rt = manager.runtime("s-struct", "t-adopt").unwrap();
        let rt = rt.lock().unwrap();
        assert!(!rt.turn_open, "failed adoption must not leave ghost open turn");
        assert!(rt.pending.is_empty(), "failed adoption must clear orphaned permission asks");
        assert_eq!(rt.status, TabStatus::Idle);
        assert!(matches!(rt.engine, Engine::None));
        assert!(rt.structured_active_subagents.is_empty());
        assert!(manager
            .take_structured_accumulated_text("s-struct", "t-adopt")
            .is_empty());
    }

    #[test]
    fn unknown_future_structured_tab_metadata_decodes_record_and_degrades_to_drain_only() {
        let (manager, _home) = test_manager();
        // Simulate a handover record written by a newer runtime with an unknown
        // future provider and an unknown future task-call variant.
        let future_tab_json = json!({
            "sessionId": "s-struct",
            "tabId": "t-adopt",
            "harness": "future-agent",
            "seq": 42,
            "status": "in_progress",
            "turnOpen": true,
            "turnGeneration": 5,
            "structured": {
                "sessionKey": "s-struct:t-adopt",
                "provider": "future_quantum_provider_v9",
                "taskCalls": {
                    "call-1": { "futureUnknownTaskCallKind": { "foo": 123 } }
                }
            }
        });

        let tab_record: TabRecord = serde_json::from_value(future_tab_json)
            .expect("outer TabRecord deserialization must succeed despite unknown structured metadata");
        assert!(
            tab_record.structured.is_some(),
            "opaque structured metadata JSON should be preserved on TabRecord"
        );
        assert!(
            tab_record.decode_structured().is_none(),
            "unknown future structured metadata must degrade cleanly via decode_structured() -> None"
        );

        let adoptable: HashSet<String> = ["s-struct:t-adopt".to_string()].into_iter().collect();
        manager
            .adopt_tab_with_structured(tab_record, &adoptable)
            .unwrap();
        let rt = manager.runtime("s-struct", "t-adopt").unwrap();
        let rt = rt.lock().unwrap();
        assert!(!rt.turn_open, "degraded tab must not stay wedged open");
        assert_eq!(rt.status, TabStatus::Idle);
        assert!(matches!(rt.engine, Engine::None));
    }

    #[test]
    fn prewarm_claude_config_matches_real_session_launch_key_and_is_claimed() {
        use std::os::unix::fs::PermissionsExt;

        let (manager, _home) = test_manager();
        let dir = store::root().unwrap().join("work");
        let fake_claude = dir.join("fake-claude-prewarm");
        std::fs::write(
            &fake_claude,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"subtype":"initialize"'*)
      req_id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s"}}\n' "$req_id"
      printf '%s\n' '{"type":"system","subtype":"init","session_id":"cl-prewarm-1"}'
      ;;
  esac
done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake_claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _override = crate::harness::claude::pty::claude_program_for_tests(fake_claude);

        let entry = index::get("s-struct").unwrap();
        let tab = entry.tab("t-adopt").unwrap().clone();
        let rt_arc = manager.runtime("s-struct", "t-adopt").unwrap();

        let prewarm_cfg = manager.prepare_claude_prewarm_config(
            dir.to_str().unwrap(),
            (!tab.model.is_empty()).then(|| tab.model.clone()),
            Some(tab.permission_mode.clone()),
            tab.effort.clone(),
            None,
        );
        let (_, _, launch_cfg, _) = manager.prepare_structured_stdio_launch(&rt_arc, &entry, &tab);

        assert_eq!(prewarm_cfg.binary, launch_cfg.binary);
        assert_eq!(prewarm_cfg.permission_mode, launch_cfg.permission_mode);
        assert_eq!(prewarm_cfg.account_key, launch_cfg.account_key);
        // Because `launch_cfg` carries per-tab control/hook tokens that an
        // identity-less standby process does not have in its OS environment,
        // `claude_prewarm_key_for_config` must NOT match them (preventing a
        // tab from claiming a standby process missing its control credentials).
        assert_ne!(
            crate::structured_chat::claude_prewarm_key_for_config(&prewarm_cfg),
            crate::structured_chat::claude_prewarm_key_for_config(&launch_cfg),
            "identity-less standby must not match a launch requiring per-tab control credentials"
        );

        // When a launch shares the exact same environment as the prewarm config,
        // the keys match and claim hits instantaneously.
        let matching_launch_cfg = prewarm_cfg.clone();
        assert_eq!(
            crate::structured_chat::claude_prewarm_key_for_config(&prewarm_cfg),
            crate::structured_chat::claude_prewarm_key_for_config(&matching_launch_cfg),
        );

        let (outcome, stats_before) = manager
            .prewarm_claude_standby(
                dir.to_str().unwrap(),
                (!tab.model.is_empty()).then(|| tab.model.clone()),
                Some(tab.permission_mode.clone()),
                tab.effort.clone(),
                None,
            )
            .expect("prewarm standby claude");
        assert_eq!(
            outcome,
            crate::structured_chat::claude_prewarm::PrewarmOutcome::Spawned
        );
        assert_eq!(stats_before.active_standby, 1);

        // A launch requiring per-tab control credentials must NOT claim the
        // identity-less standby process; it spawns fresh with its real env.
        manager
            .structured_chat
            .start_session(launch_cfg, None)
            .expect("start claude session with tab credentials");
        let stats_mid = manager.structured_chat.claude_prewarm_stats();
        assert_eq!(
            stats_mid.claims, 0,
            "launch with distinct per-tab control credentials must not claim identity-less standby"
        );
        assert_eq!(stats_mid.active_standby, 1);

        // A launch whose environment matches the standby claims it instantaneously.
        let mut claim_cfg = matching_launch_cfg;
        claim_cfg.session_id = "s-match".into();
        claim_cfg.tab_id = "t-match".into();
        manager
            .structured_chat
            .start_session(claim_cfg, None)
            .expect("start claude session claiming matching standby");
        let stats_after = manager.structured_chat.claude_prewarm_stats();
        assert_eq!(stats_after.claims, 1, "matching launch must claim pre-warmed standby process");
        assert_eq!(stats_after.active_standby, 0);

        manager.structured_chat.shutdown_all();
    }

    #[test]
    fn handover_freeze_before_hold_tabs_avoids_reader_tab_lock_deadlock() {
        use std::collections::BTreeMap;
        use std::os::unix::fs::PermissionsExt;
        use crate::structured_chat::provider::{ProviderKind, StructuredSessionConfig};
        use crate::structured_chat::TabStructuredState;

        let (manager, _home) = test_manager();
        let dir = store::root().unwrap().join("work");
        // Continuously emit deltas so the stdout reader thread is actively
        // calling `handle_structured_stdio_event` (which locks `TabRuntime`).
        let script = dir.join("fake-claude-chatty");
        std::fs::write(
            &script,
            r#"#!/bin/sh
printf '%s\n' '{"type":"system","subtype":"init","session_id":"cl-chatty"}'
printf '%s\n' '{"type":"stream_event","event":{"type":"message_start"}}'
i=0
while [ $i -lt 500 ]; do
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}}'
  i=$((i + 1))
  sleep 0.005
done
sleep 5
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let rt_arc = manager.runtime("s-struct", "t-adopt").unwrap();
        {
            let mut rt = rt_arc.lock().unwrap();
            rt.turn_open = true;
            rt.status = TabStatus::InProgress;
            rt.engine = Engine::StructuredStdio(TabStructuredState {
                session_key: "s-struct:t-adopt".into(),
                provider: ProviderKind::Claude,
                provider_session_id: None,
            });
        }
        let cb = manager.structured_event_callback(&rt_arc, "s-struct", "t-adopt");
        let cfg = StructuredSessionConfig {
            session_id: "s-struct".into(),
            tab_id: "t-adopt".into(),
            provider: ProviderKind::Claude,
            cwd: dir,
            binary: Some(script),
            model: None,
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
        manager.structured_chat.start_session(cfg, Some(cb)).unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while manager
            .take_structured_accumulated_text("s-struct", "t-adopt")
            .len()
            < 3
        {
            assert!(Instant::now() < deadline, "waiting for chatty reader deltas");
            std::thread::sleep(Duration::from_millis(10));
        }

        // Freeze structured engine BEFORE holding tab locks (exact ordering used in `hand_over`).
        let frozen = manager
            .structured_chat
            .freeze_for_handover(Duration::from_secs(3))
            .expect("freeze before hold_tabs must complete cleanly without deadlock");
        assert_eq!(frozen.sessions.len(), 1);

        // New launches must be quiesced while frozen.
        let quiesced_err = manager
            .structured_chat
            .start_session(
                StructuredSessionConfig {
                    session_id: "s-struct".into(),
                    tab_id: "t-guard".into(),
                    provider: ProviderKind::Claude,
                    cwd: store::root().unwrap().join("work"),
                    binary: None,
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
                },
                None,
            )
            .expect_err("new launches must be quiesced while handover freeze is held");
        assert!(quiesced_err.to_string().contains("frozen for handover"));

        // Now `hold_tabs` acquires all tab locks while readers are already paused.
        let tab_count = manager
            .hold_tabs(Duration::from_secs(3), |held| held.tabs.len())
            .expect("hold_tabs after freeze must succeed without deadlock");
        assert!(tab_count >= 1);

        drop(frozen);
        manager.structured_chat.thaw_after_handover();

        // After thaw, deltas resume flowing into the tab.
        let before_len = manager
            .take_structured_accumulated_text("s-struct", "t-adopt")
            .len();
        let deadline = Instant::now() + Duration::from_secs(5);
        while manager
            .take_structured_accumulated_text("s-struct", "t-adopt")
            .len()
            == before_len
        {
            assert!(Instant::now() < deadline, "reader must resume flowing after thaw");
            std::thread::sleep(Duration::from_millis(15));
        }

        manager.structured_chat.shutdown_all();
    }
}
