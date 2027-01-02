//! Turns that were cut off through nobody's choice: the connection to the
//! provider was lost, or the runtime ended under the agent. The session goes
//! on by itself, on the same timer, with the same limit and the same way to
//! stop it as one that waits for a usage limit to reset ([`super`]).
//!
//! What keeps that safe:
//! - A turn goes on in the name of the one person who asked for it, and only
//!   while that person may still ask for it here ([`super::owner`]). While it
//!   runs it has a mark on disk that says whose it is
//!   ([`AutoResumeWorker::note_turn`]). Its end, a stop, another account and
//!   anybody else's input take the mark away; the end of the runtime does not.
//! - Whoever may stop the agent may stop this: Stop takes the timer with it.
//! - Two computers never go on with one turn. The mark is on the computer
//!   whose runtime ran the agent and nowhere else, it is taken once, and a
//!   session that was handed to another computer takes no message here.
//! - Work that an automation, a run or a bot's own duty reports on does not:
//!   it counts as failed by then. Nor does a paused bot's.
//! - After a restart the mark is not enough: the transcript must show that the
//!   turn never ended ([`left_open`]), and the agent must have had its message
//!   (`unsent::took`): into an empty conversation "go on" does nothing, and
//!   the work looks finished.
//! - The agent is told what happened, and which calls had started without a
//!   result ([`prompt`]). Nothing is run again on its behalf.
//! - A turn that ends well starts the count anew. After three tries in a row
//!   that did not, it is a person's.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::owner::{OtherTurn, TurnOwner};
use super::{entry_key, now_epoch_ms, ArmAutoResumeRequest, AutoResumeEntry, AutoResumeStatus, AutoResumeWorker, AUTO_RESUME_PROMPT, MAX_AUTO_RESUMES_PER_WINDOW, RESET_SKEW_BUFFER_MS};
use crate::events::{AgentEvent, Payload, TurnStatus};
use crate::recovery::RecoveryKind;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Cause {
    /// The agent lost its provider.
    Disconnected,
    /// TerminalX, or the computer, ended while the agent worked.
    Restarted,
}

/// A turn that was cut off, as its session is asked to go on with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CutOff {
    pub cause: Cause,
    /// The calls that had started and whose result nobody has seen.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unfinished: Vec<String>,
}

/// How long the session is left alone before it goes on, by how many tries
/// did not help: a lost network is often back in seconds, or not for a while.
const WAITS_MS: [i64; 3] = [10_000, 60_000, 300_000];
/// Between the sessions a restart cut off, so that they do not all start at once.
const APART_MS: i64 = 5_000;
/// What was cut off longer ago is not taken up by itself: the person has moved on, or the checkout has.
pub const TAKEN_UP_WITHIN_MS: i64 = 12 * 60 * 60 * 1000;
/// How many unfinished calls the agent is told of, and how much of each.
const NAMED: usize = 8;
const NAME_CHARS: usize = 200;

/// Whether a turn ended because the agent lost its provider. Only what an
/// agent says of its own request counts, in the few words it has for it: a
/// limit, a refused sign-in and a full context are errors that asking again
/// does not mend, and a reply that is about a connection is no lost one.
pub fn connection_lost(payload: &Payload) -> bool {
    const SIGNS: &[&str] = &[
        "connection error", "connection lost", "connection was lost", "connection closed", "connection reset", "connection refused", "lost connection",
        "network error", "network is unreachable", "network connection", "fetch failed", "stream disconnected", "disconnected before", "socket hang up", "socket connection was closed",
        "econnreset", "econnrefused", "enotfound", "enetunreach", "unable to connect", "could not connect", "error sending request", "broken pipe",
    ];
    const MOST: usize = 400;
    let Payload::TurnCompleted { status: TurnStatus::Error, final_text, detail, auth_failed: false, .. } = payload else { return false };
    [detail, final_text].into_iter().flatten().any(|text| {
        let words = text.to_ascii_lowercase();
        text.chars().count() <= MOST
            && SIGNS.iter().any(|sign| words.contains(sign))
            && !matches!(RecoveryKind::classify(text), RecoveryKind::SignedOut | RecoveryKind::UsageLimit | RecoveryKind::ContextLimit | RecoveryKind::Capacity)
    })
}

fn named(name: &str, title: Option<&str>, input: &serde_json::Value) -> String {
    let title = title.map(str::trim).filter(|title| !title.is_empty()).map(str::to_owned);
    // Native Codex's own word for a command says nothing beside the command.
    // In a window's chat the command is all there is of the input.
    let command = || input["command"].as_str().or(input.as_str()).filter(|_| name == "commandExecution").map(str::to_owned);
    let said = title.or_else(command).unwrap_or_else(|| crate::harness::claude::mapper::tool_title(name, input));
    let line = crate::recovery::redact(said.lines().next().unwrap_or(name));
    if line.chars().count() <= NAME_CHARS { return line; }
    line.chars().take(NAME_CHARS - 1).chain(std::iter::once('…')).collect()
}

/// Why a session does not go on by itself after a person stopped all agents.
pub const ALL_STOPPED: &str = "all_stopped";

/// Whether a card with this `input` stands before anything of its call has run. Codex also asks in the middle of one:
/// to run a command again outside the sandbox that stopped it, for a network address, or for a program it starts. The
/// two fields and the sentence are taken from the text of its program (0.180) and were never recorded.
fn asks_before_it_runs(input: &serde_json::Value) -> bool {
    input["approvalId"].is_null() && input["networkApprovalContext"].is_null() && input["reason"] != "command failed; retry without sandbox?"
}

/// The message a turn answers, where `event` begins one: a turn begins with its message, or says which queued one it
/// answers. Said again of the same, it goes on.
fn begins(event: &AgentEvent) -> Option<u64> {
    match &event.payload {
        _ if event.subagent.is_some() => None,
        Payload::UserMessage { queued: false, .. } => Some(event.seq),
        Payload::TurnStarted { prompt_seq, .. } => *prompt_seq,
        _ => None,
    }
}

/// The calls of the last turn that wait for somebody's permission at the end of `events`. Whoever opens the transcript
/// after the runtime ended notes such a card as lapsed, with its call: it still waited when the agent ended. One that
/// the agent's own terminal took over, where it may be given, lapsed without naming a call.
pub fn asking(events: &[AgentEvent]) -> HashSet<String> {
    let mut open: HashMap<&str, &str> = HashMap::new();
    let mut answers = None;
    for event in events {
        let message = begins(event);
        if message.is_some() && message != answers { (answers, open) = (message, HashMap::new()); }
        match &event.payload {
            Payload::PermissionDecided { label, tool_use_id: Some(_), .. } if label == "Lapsed" => {}
            Payload::PermissionRequested { request_id, tool_use_id, input, .. } if asks_before_it_runs(input) => { open.insert(request_id, tool_use_id); }
            Payload::PermissionRequested { request_id, .. } => { open.remove(request_id.as_str()); }
            Payload::PermissionDecided { request_id, .. } => { open.remove(request_id.as_str()); }
            _ => {}
        }
    }
    open.into_values().filter(|call| !call.is_empty()).map(str::to_owned).collect()
}

/// The calls of the last turn that have no result, the first one first, each once and as it was last told in full. Not those
/// that certainly never ran: their permission was refused, or still waited for ([`asking`]) when the agent ended.
pub fn unfinished(events: &[AgentEvent], asking: &HashSet<String>) -> Vec<String> {
    let mut open: Vec<(&str, String)> = Vec::new();
    let waiting = || asking.iter().map(String::as_str).collect::<HashSet<&str>>();
    let mut over = waiting();
    let mut cards: HashMap<&str, &str> = HashMap::new();
    let mut answers = None;
    for event in events {
        let message = begins(event);
        if message.is_some() && message != answers {
            // An agent may count its calls anew in each turn.
            (answers, open, over) = (message, Vec::new(), waiting());
        }
        match &event.payload {
            Payload::ToolCallStarted { call_id, name, title, input, .. } if !over.contains(call_id.as_str()) => {
                let name = named(name, title.as_deref(), input);
                match open.iter_mut().find(|(id, _)| id == call_id) {
                    Some(told) if input.as_object().is_none_or(|input| !input.is_empty()) => told.1 = name,
                    Some(_) => {}
                    None => open.push((call_id, name)),
                }
            }
            Payload::ToolCallCompleted { call_id, .. } => { over.insert(call_id); }
            Payload::PermissionRequested { request_id, tool_use_id, input, .. } if asks_before_it_runs(input) => { cards.insert(request_id, tool_use_id); }
            Payload::PermissionRequested { request_id, .. } => { cards.remove(request_id.as_str()); }
            Payload::PermissionDecided { request_id, allowed: false, label, .. } if label != "Lapsed" => {
                if let Some(call) = cards.get(request_id.as_str()).copied().filter(|call| !call.is_empty()) { over.insert(call); }
            }
            _ => {}
        }
        open.retain(|(id, _)| !over.contains(id));
    }
    open.into_iter().map(|(_, name)| name).collect()
}

/// What the end of a transcript says of the turn that began with the message
/// `since`: its unfinished calls when nothing ended it, `None` when it ended,
/// waits for the person's own answer, or was cut off too long ago. An end as
/// stopped is the runtime's own on its way out: one a person asked for took
/// the mark away. `asking`: see [`unfinished`].
pub fn left_open(events: &[AgentEvent], since: u64, now_ms: i64, asking: &HashSet<String>) -> Option<Vec<String>> {
    let own = || events.iter().filter(|event| event.subagent.is_none() && event.seq >= since);
    if own().any(|event| matches!(event.payload, Payload::TurnCompleted { status: TurnStatus::Ok | TurnStatus::Error, .. })) { return None; }
    let last = events.last().filter(|event| event.seq >= since)?;
    let at = chrono::DateTime::parse_from_rfc3339(&last.ts).ok()?.timestamp_millis();
    if now_ms.saturating_sub(at) > TAKEN_UP_WITHIN_MS { return None; }
    // A question nobody answered: the answer goes on with the work, and it can still be given.
    let mut asked: Vec<&str> = Vec::new();
    for event in own() {
        match &event.payload {
            Payload::QuestionsAsked { request_id, .. } => asked.push(request_id),
            Payload::PermissionDecided { request_id, label, .. } if label != "Lapsed" && label != "Cancelled" => asked.retain(|id| id != request_id),
            Payload::AssistantText { .. } | Payload::ToolCallStarted { .. } => asked.clear(),
            _ => {}
        }
    }
    asked.is_empty().then(|| unfinished(events, asking))
}

/// What the agent is sent: that it was cut off, by what, and what may have
/// happened without it hearing of it.
pub fn prompt(entry: &AutoResumeEntry) -> String {
    let Some(cut_off) = &entry.cut_off else { return AUTO_RESUME_PROMPT.to_string() };
    let what = what_happened(cut_off.cause);
    if cut_off.unfinished.is_empty() {
        return format!("{what} {AUTO_RESUME_PROMPT} If you had started something whose result you have not seen, look at what it did before you do it again.");
    }
    let mut calls: Vec<String> = cut_off.unfinished.iter().take(NAMED).map(|call| format!("- {call}")).collect();
    if cut_off.unfinished.len() > NAMED { calls.push(format!("- and {} more", cut_off.unfinished.len() - NAMED)); }
    format!("{what} {AUTO_RESUME_PROMPT}\n\nThese had started, and how they ended is not known. They may have run to the end, or not at all. Look at what each one did before you run it again:\n{}", calls.join("\n"))
}

/// Whether `text` is what a session was sent to go on ([`prompt`]), and nobody's own words.
pub fn own_words(text: &str) -> bool {
    text.starts_with(AUTO_RESUME_PROMPT) || [Cause::Disconnected, Cause::Restarted].iter().any(|cause| text.starts_with(what_happened(*cause)))
}

fn what_happened(cause: Cause) -> &'static str {
    match cause {
        Cause::Disconnected => "The connection was lost in the middle of your last turn, and TerminalX sends this by itself.",
        Cause::Restarted => "TerminalX was restarted in the middle of your last turn, and sends this by itself.",
    }
}

/// The tabs whose turn ran when the runtime before this one ended, and which may go on: read before this one has a
/// worker of its own.
pub fn marked() -> HashSet<(String, String)> {
    let Some(state) = crate::store::root().ok().and_then(|root| super::load_persisted(&root.join(super::STORE_FILE))) else { return HashSet::new() };
    // One marked as two people's is nobody's to go on with ([`AutoResumeWorker::take_cut_off_turns`]).
    state.left_over.iter().filter(|key| !(state.own_turns.contains_key(*key) && state.other_turns.contains_key(*key))).filter_map(|key| key.split_once('\0').map(|(session, tab)| (session.to_string(), tab.to_string()))).collect()
}

/// Whether a turn that was cut off goes on is being looked at, until this is dropped.
pub struct Deciding {
    worker: Arc<AutoResumeWorker>,
    key: String,
}

impl Drop for Deciding {
    fn drop(&mut self) {
        let mut state = self.worker.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = state.deciding.get_mut(&self.key) {
            *count -= 1;
            if *count == 0 { state.deciding.remove(&self.key); }
        }
        drop(state);
        self.worker.wake.notify_all();
    }
}

impl AutoResumeEntry {
    /// The timer ended, and only a person can go on from here. Not one that ended because somebody wrote, the agent
    /// went on without it, or its tab was stopped.
    pub fn gave_up(&self) -> bool {
        match self.status {
            AutoResumeStatus::Exhausted | AutoResumeStatus::Failed => true,
            AutoResumeStatus::Cancelled => matches!(self.cancel_reason.as_deref(), Some("user_cancelled" | "restart_requires_confirmation")),
            _ => false,
        }
    }
}

impl AutoResumeWorker {
    /// Taken where a turn is seen to be cut off, before anybody hears of its end: whether it goes
    /// on is found out elsewhere, and whoever reports the end waits for that.
    pub fn deciding(self: &Arc<Self>, session_id: &str, tab_id: &str) -> Deciding {
        let key = entry_key(session_id, tab_id);
        *self.state.lock().unwrap_or_else(|e| e.into_inner()).deciding.entry(key.clone()).or_insert(0) += 1;
        Deciding { worker: Arc::clone(self), key }
    }

    /// Wait until nobody is [`Self::deciding`] on this tab. Never with a tab's lock held: the decision needs it.
    pub fn wait_until_decided(&self, session_id: &str, tab_id: &str) {
        let key = entry_key(session_id, tab_id);
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        drop(self.wake.wait_while(state, |state| state.deciding.contains_key(&key)).unwrap_or_else(|e| e.into_inner()));
    }

    /// Whether this tab waits to go on by itself with a turn that was cut off, or may yet turn out to.
    /// Unlike [`Self::goes_on`], a usage-limit timer does not count: its end is not reported through
    /// [`super::AutoResumeDispatcher::cut_off_timer`].
    pub fn cut_off_goes_on(&self, session_id: &str, tab_id: &str) -> bool {
        let key = entry_key(session_id, tab_id);
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.deciding.contains_key(&key)
            || state.entries.get(&key).is_some_and(|entry| entry.cut_off.is_some() && (entry.status.is_pending() || entry.status == AutoResumeStatus::Dispatching))
    }

    /// [`Self::cut_off_goes_on`], or it is still open since the start whether it does: reading the log of such a chat
    /// says already that it waits, before its timer is set. Until then it wants nobody.
    pub fn may_yet_go_on(&self, session_id: &str, tab_id: &str) -> bool {
        // Let go of before the other question, which takes the same lock.
        let open = self.state.lock().unwrap_or_else(|e| e.into_inner()).left_over.contains(&entry_key(session_id, tab_id));
        open || self.cut_off_goes_on(session_id, tab_id)
    }

    /// Have a session go on with a turn that was cut off, after a pause that
    /// grows with each try that did not help. `place` keeps the sessions of
    /// one restart apart. Fenced like [`Self::arm_if_revision`].
    pub fn continue_cut_off(&self, mut req: ArmAutoResumeRequest, cut_off: CutOff, place: usize, expected_rev: u64, now_ms: i64) -> Result<Option<AutoResumeEntry>, String> {
        let tried = self.get(&req.session_id, &req.tab_id).map_or(0, |entry| entry.attempts_used) as usize;
        let wait = WAITS_MS[tried.min(WAITS_MS.len() - 1)] + APART_MS * i64::try_from(place).unwrap_or(i64::MAX / APART_MS);
        req.resets_at_ms = now_ms.saturating_add(wait).saturating_sub(RESET_SKEW_BUFFER_MS);
        self.arm_at_inner(req, Some(expected_rev), now_ms, Some(cut_off))
    }

    /// The agent began another turn without being asked: it goes on, and
    /// needs no word from here. Only for a turn that was cut off: a limit
    /// stands whatever the agent tries.
    pub fn on_turn_started(&self, session_id: &str, tab_id: &str) {
        if self.get(session_id, tab_id).is_some_and(|entry| entry.status.is_pending() && entry.cut_off.is_some()) {
            let _ = self.cancel(session_id, tab_id, "superseded");
        }
    }

    // ---- the mark of a turn that runs ------------------------------------

    /// A turn the owner of this computer started, with the message `seq`, runs
    /// in this tab. Written by the background loop: the send does not wait.
    pub fn note_own_turn(&self, session_id: &str, tab_id: &str, seq: u64) { self.note_turn(session_id, tab_id, seq, &TurnOwner::Here); }

    /// [`Self::note_own_turn`], of the turn `owner` asked for. A tab has one
    /// turn, so one mark: a guest's, which is not kept, still takes the place
    /// of the one before.
    pub fn note_turn(&self, session_id: &str, tab_id: &str, seq: u64, owner: &TurnOwner) {
        let key = entry_key(session_id, tab_id);
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        // Asked with the lock held, or one that begins just then would be noted after all others were taken.
        if self.all_stopped.load(Ordering::SeqCst) { return; }
        state.own_turns.remove(&key);
        state.other_turns.remove(&key);
        if matches!(owner, TurnOwner::Here) { state.own_turns.insert(key.clone(), seq); }
        else if let Some(turn) = OtherTurn::of(seq, owner) { state.other_turns.insert(key.clone(), turn); }
        state.marks_unsaved = true;
        // Another message than the one it went on with: the tries that did not help were for that one. Not where this
        // is such a try itself. Those after a usage limit count for the limit, whatever is sent meanwhile.
        let over = !state.self_dispatching.contains_key(&key)
            && state.entries.get(&key).is_some_and(|entry| entry.cut_off.is_some() && !entry.status.is_pending() && entry.status != AutoResumeStatus::Dispatching);
        let forgotten = if over { state.entries.remove(&key) } else { None };
        drop(state);
        self.wake.notify_all();
        if let Some(mut entry) = forgotten {
            entry.updated_at_ms = now_epoch_ms();
            self.emit("cleared", &entry);
        }
    }

    /// The turn is over, or no longer only the owner's. `at_once`: somebody
    /// stopped it, which must be on disk before anything else can end.
    pub(crate) fn forget_own_turn(&self, session_id: &str, tab_id: &str, at_once: bool) {
        if self.ending.load(Ordering::SeqCst) { return; }
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let key = entry_key(session_id, tab_id);
            state.left_over.remove(&key);
            let (own, other) = (state.own_turns.remove(&key), state.other_turns.remove(&key));
            if own.is_none() && other.is_none() { return; }
            state.marks_unsaved = true;
        }
        if at_once { self.save_marks(); }
        self.wake.notify_all();
    }

    /// A turn ended on an error, or was stopped.
    pub fn on_turn_over(&self, session_id: &str, tab_id: &str) { self.forget_own_turn(session_id, tab_id, true); }

    /// The runtime ends, and its agents with it. From here on their ends say
    /// nothing about what anybody wanted: the marks stay as they are.
    pub fn runtime_ends(&self) {
        self.save_marks();
        self.ending.store(true, Ordering::SeqCst);
    }

    /// A person stopped all agents, which is no restart: nothing goes on by
    /// itself at the next start, and each chat that was at work can say why.
    /// On disk before any agent ends, so that it holds however the stop goes.
    /// Returns the sessions that would have gone on.
    pub fn all_stopped_by_a_person(&self) -> std::collections::BTreeSet<String> {
        let now = now_epoch_ms();
        self.all_stopped.store(true, Ordering::SeqCst);
        let mut stopped = std::collections::BTreeSet::new();
        let (rev, snapshot) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let (own, other) = (std::mem::take(&mut state.own_turns), std::mem::take(&mut state.other_turns));
            let working: Vec<String> = own.into_keys().chain(other.into_keys()).collect();
            state.left_over.clear();
            state.marks_unsaved = false;
            for (key, entry) in state.entries.iter_mut() {
                if !entry.status.is_pending() && entry.status != AutoResumeStatus::Dispatching { continue; }
                entry.status = AutoResumeStatus::Cancelled;
                entry.cancel_reason = Some(ALL_STOPPED.into());
                entry.updated_at_ms = now;
                stopped.insert(entry.session_id.clone());
                log::debug!("session_recovery: {} does not go on: all agents were stopped", key.replace('\0', "/"));
            }
            for key in working {
                state.bump_tab_rev(&key);
                let Some((session_id, tab_id)) = key.split_once('\0') else { continue };
                stopped.insert(session_id.to_string());
                let entry = AutoResumeEntry {
                    session_id: session_id.into(), tab_id: tab_id.into(), dispatch_id: format!("ar-stopped-{}", uuid::Uuid::new_v4().simple()),
                    status: AutoResumeStatus::Cancelled, resets_at_ms: now, resume_at_ms: now, armed_at_ms: now, updated_at_ms: now, window: None, capped: false,
                    attempts_used: 0, max_attempts: MAX_AUTO_RESUMES_PER_WINDOW, snooze_count: 0, is_swarm_worker: false, swarm_id: None, worker_name: None,
                    cancel_reason: Some(ALL_STOPPED.into()), last_error: None, cut_off: Some(CutOff { cause: Cause::Restarted, unfinished: Vec::new() }),
                };
                state.entries.insert(key, entry);
            }
            state.next_snapshot_persisted()
        };
        if let Err(error) = self.persist_snapshot_durable(rev, &snapshot) {
            // Tried once more as the runtime ends ([`Self::runtime_ends`]).
            self.state.lock().unwrap_or_else(|e| e.into_inner()).marks_unsaved = true;
            log::warn!("session_recovery: that all agents were stopped could not be written down: {error:#}");
        }
        stopped
    }

    /// Write the marks when they changed. Tried again by the next round of the loop when it fails.
    pub(super) fn save_marks(&self) {
        let (rev, snapshot) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if !state.marks_unsaved { return; }
            state.marks_unsaved = false;
            state.next_snapshot_persisted()
        };
        if let Err(error) = self.persist_snapshot_durable(rev, &snapshot) {
            self.state.lock().unwrap_or_else(|e| e.into_inner()).marks_unsaved = true;
            log::warn!("session_recovery: which turns run could not be written down: {error:#}");
        }
    }

    /// The turns that ran when the runtime before this one ended, and that
    /// are none of `kept`, which it handed over: each once, so that one that
    /// ends this runtime as well is not taken up for ever. Each counts as one
    /// that may go on until [`Self::settled`] is told of it.
    pub fn take_cut_off_turns(&self, kept: impl Fn(&str, &str) -> bool) -> Vec<(String, String, u64, TurnOwner)> {
        let taken: BTreeMap<String, (u64, TurnOwner)> = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let gone: Vec<String> = state.own_turns.keys().chain(state.other_turns.keys()).filter(|key| key.split_once('\0').is_none_or(|(session, tab)| !kept(session, tab))).cloned().collect();
            state.marks_unsaved |= !gone.is_empty();
            // The turns that were handed over run: nothing is to be settled about them.
            state.left_over.retain(|key| gone.contains(key));
            gone.into_iter().filter_map(|key| {
                let turn = match (state.own_turns.remove(&key), state.other_turns.remove(&key)) {
                    (Some(seq), None) => (seq, TurnOwner::Here),
                    (None, Some(turn)) => (turn.seq, turn.into_owner()),
                    // Marked as two people's, by a version that knows one of the marks only: nobody's, and nobody waits for it.
                    _ => { state.left_over.remove(&key); return None; }
                };
                Some((key, turn))
            }).collect()
        };
        self.save_marks();
        taken.into_iter().filter_map(|(key, (seq, owner))| key.split_once('\0').map(|(session, tab)| (session.to_string(), tab.to_string(), seq, owner))).collect()
    }

    /// Whether a turn that was cut off goes on now or does not is decided:
    /// from here on its timer says so, or that there is none.
    pub fn settled(&self, session_id: &str, tab_id: &str) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).left_over.remove(&entry_key(session_id, tab_id));
    }

    /// Whether this tab, though nothing runs in it now, is to go on by itself:
    /// its timer is set or being sent, or it is not settled yet whether a turn
    /// the last restart cut off is taken up. A timer that was cancelled, used
    /// up or has failed is none: then it is somebody else's to go on with.
    pub fn goes_on(&self, session_id: &str, tab_id: &str) -> bool {
        let key = entry_key(session_id, tab_id);
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.left_over.contains(&key)
            || state.deciding.contains_key(&key)
            || state.entries.get(&key).is_some_and(|entry| entry.status.is_pending() || entry.status == AutoResumeStatus::Dispatching)
    }

    /// The mark of a turn as the runtime before this one left it, for tests of
    /// a session manager: under test it opens no store to read one from.
    #[cfg(test)]
    pub(crate) fn leave_cut_off_for_tests(&self, session_id: &str, tab_id: &str, seq: u64) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let key = entry_key(session_id, tab_id);
        state.left_over.insert(key.clone());
        state.own_turns.insert(key, seq);
    }

    pub(crate) fn now() -> i64 { now_epoch_ms() }
}
