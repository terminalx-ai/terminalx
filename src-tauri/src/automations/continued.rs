//! Runs that go on in one conversation ("Same conversation each run").
//!
//! Such a run makes no session: its prompt goes to the agent tab of the
//! session its automation names, and waits in that tab's queue while the
//! agent is in a turn. The session is not the run's own, so nothing on it says
//! which run a turn belongs to. The run keeps where the conversation was when
//! its prompt was handed over, and the conversation's own log says which
//! message began its turn, how that turn ended, and whether another message
//! came after it. A turn from before never ends it, and neither does a later one.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use super::{emit_run, end_run, mark_running, start_autopilot, untrack_deferred, update_summary_for_run, upkeep, Automation, AutomationHost, AutomationRun, AutomationRunStatus, AutomationWorkspace};
use crate::events::{AgentEvent, Payload, TurnStatus};
use crate::session::held::{Change, Queue};
use crate::store::{automations as automation_store, index};

/// The run record's key for [`Handed`].
const KEY: &str = "continued";

const GONE: &str = "The session this automation goes on in is gone. Choose another session, or a new worktree for each run.";
const REMOVED: &str = "The workspace of the session this automation goes on in was removed. Choose another session, or a new worktree for each run.";
const NO_AGENT: &str = "The session this automation goes on in has no agent tab. Open one there, or choose another session.";
const NO_AUTOPILOT: &str = "Autopilot did not start for it. Turn it on in the session to have this work carried on.";
const WITHDRAWN: &str = "Its message was taken out of the session's queue before the agent got it.";
/// Why a run is left out while the message of the one before still waits.
pub(super) const STILL_WAITING: &str = "Skipped: the message of the run before still waits in the session's queue.";

/// How a run's prompt was handed to a conversation that was already there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handed {
    /// The conversation's last event before.
    after: u64,
    text: String,
    /// Its place in the tab's queue, when it had to wait there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    item: Option<String>,
    /// The message that began the run's turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    message: Option<u64>,
    /// Autopilot is still to start, with that turn.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    autopilot: bool,
    /// The queue it waits in is paused, so nothing goes on until a person resumes it. The window says so once.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    paused: bool,
}

fn handed(run: &AutomationRun) -> Option<Handed> {
    serde_json::from_value(run.unknown.get(KEY)?.clone()).ok()
}

fn keep(run: &mut AutomationRun, handed: &Handed) -> Result<()> {
    run.unknown.insert(KEY.into(), serde_json::to_value(handed)?);
    Ok(())
}

/// The held message of a run. Only one whose id is not known is known by its text, and then never one a person wrote.
fn held_item(queue: &Queue, record: &Handed) -> Option<String> {
    queue.items.iter().find(|item| match &record.item {
        Some(id) => item.id == *id,
        None => !item.by_person && item.text == record.text,
    })
    .map(|item| item.id.clone())
}

pub(super) fn is_continued(automation: &Automation) -> bool {
    automation.workspace == AutomationWorkspace::Session && automation.reuse_session
}

/// Whether the run's own turn has not begun, as far as its record says.
pub(super) fn waiting(run: &AutomationRun) -> bool {
    handed(run).is_some_and(|record| record.message.is_none() || run.status == AutomationRunStatus::Pending)
}

/// Whether the message of another run of the automation still waits: one more
/// would only put the same message in the queue again.
pub(super) fn one_waits(automation: &Automation, run: &AutomationRun) -> Result<bool> {
    Ok(automation_store::list_active_runs(&automation.id)?.iter().any(|other| {
        other.run_id != run.run_id && !other.status.is_terminal() && handed(other).is_some_and(|record| record.message.is_none())
    }))
}

/// The session and agent tab the automation goes on in: the tab its last run
/// was in while it is there, else the one of the agent it names, the open one first.
pub(super) fn target(automation: &Automation) -> Result<(index::SessionEntry, String)> {
    let id = automation.session_id.as_deref().context(GONE)?;
    let entry = index::load()?.into_iter().find(|entry| entry.id == id).context(GONE)?;
    if entry.worktree_removed {
        bail!(REMOVED);
    }
    let last = automation_store::list_runs(&automation.id)?
        .into_iter()
        .find(|run| run.unknown.contains_key(KEY) && run.session_id.as_deref() == Some(id))
        .and_then(|run| run.tab_id);
    let agents: Vec<&index::TabEntry> = entry.tabs.iter().filter(|tab| !tab.is_terminal()).collect();
    let is_open = |tab: &index::TabEntry| entry.active_tab.as_deref() == Some(tab.id.as_str());
    let is_named = |tab: &index::TabEntry| tab.harness == automation.harness;
    let find = |wanted: &dyn Fn(&index::TabEntry) -> bool| agents.iter().copied().find(|tab| wanted(tab));
    let tab = find(&|tab| last.as_deref() == Some(tab.id.as_str()))
        .or_else(|| find(&|tab| is_named(tab) && is_open(tab)))
        .or_else(|| find(&|tab| is_named(tab)))
        .or_else(|| find(&|tab| is_open(tab)))
        .or_else(|| find(&|_| true))
        .map(|tab| tab.id.clone())
        .context(NO_AGENT)?;
    Ok((entry, tab))
}

/// The runs whose prompt is being handed over right now: what became of it is
/// not written yet, so [`settle`] leaves them alone.
static SENDING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

fn sending() -> MutexGuard<'static, BTreeSet<String>> {
    SENDING.lock().unwrap_or_else(|error| error.into_inner())
}

struct Sending(String);

impl Drop for Sending {
    fn drop(&mut self) {
        sending().remove(&self.0);
    }
}

/// Hand `prompt` to the conversation: sent when its agent is idle, held in the
/// tab's queue as a follow-up is while the agent is in a turn. What finds the
/// run's turn is written first: the agent can answer before the send returns.
pub(super) fn send(app: &impl AutomationHost, run: &AutomationRun, session_id: &str, tab_id: &str, prompt: String, autopilot: bool) -> Result<()> {
    sending().insert(run.run_id.clone());
    let _sending = Sending(run.run_id.clone());
    let record = Handed { after: app.queue_of(session_id, tab_id)?.0, text: prompt.clone(), item: None, message: None, autopilot, paused: false };
    automation_store::replace_run(&run.automation_id, &run.run_id, |run| keep(run, &record))?;
    track(&run.automation_id, &run.run_id);
    let sent = app.change_queue(session_id, tab_id, Change::Enqueue { text: prompt, images: Vec::new(), files: Vec::new(), send_now: false })?;
    let message = sent.events.iter().find(|event| matches!(event.payload, Payload::UserMessage { .. })).map(|event| event.seq);
    let item = sent.events.iter().rev().find_map(|event| match &event.payload {
        Payload::HeldQueue { queue } => queue.items.iter().rev().find(|item| item.text == record.text).map(|item| item.id.clone()),
        _ => None,
    });
    let handed_over = automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
        // Its turn may have been found meanwhile.
        let mut now = handed(run).unwrap_or(record);
        now.message = message.or(now.message);
        now.item = item;
        keep(run, &now)
    })?;
    // A window that stops the run needs to know whether its message still waits.
    emit_run(app, &handed_over);
    if autopilot {
        begin_autopilot(app, run);
    }
    Ok(())
}

/// Take the start of its Autopilot off a run whose turn has begun: whoever gets the run here is the only one to act on it.
fn claim_autopilot(run: &AutomationRun, note: impl FnOnce(&mut AutomationRun)) -> Option<AutomationRun> {
    let mut claimed = false;
    let run = automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
        let Some(mut record) = handed(run).filter(|record| record.autopilot && record.message.is_some()) else { return Ok(()) };
        record.autopilot = false;
        claimed = true;
        note(run);
        keep(run, &record)
    });
    run.ok().filter(|_| claimed)
}

fn say_not_started(run: &mut AutomationRun) {
    run.error = Some(match run.error.take() {
        Some(error) => format!("{error} {NO_AUTOPILOT}"),
        None => NO_AUTOPILOT.into(),
    });
}

/// Held while Autopilot starts, so that the end of a very short turn is told only once there is a run to hear it.
static STARTING: Mutex<()> = Mutex::new(());

/// Start the Autopilot a run asked for, once, when its own turn has begun. Not from a sender's thread: starting it
/// waits for the checkout.
fn begin_autopilot(app: &impl AutomationHost, run: &AutomationRun) {
    let _starting = STARTING.lock().unwrap_or_else(|error| error.into_inner());
    let failed = |run: &AutomationRun| run.status.is_terminal() && run.status != AutomationRunStatus::Completed;
    let Some(run) = claim_autopilot(run, |run| if failed(run) { say_not_started(run) }) else { return };
    if failed(&run) {
        return emit_run(app, &run);
    }
    let (Some(session_id), Some(tab_id)) = (run.session_id.as_deref(), run.tab_id.as_deref()) else { return };
    // Another run's, or a person's, that came while the message waited carries this work on as well.
    if crate::issue_pipeline::store::takes_part(session_id, tab_id) {
        return;
    }
    let started = automation_store::get(&run.automation_id).and_then(|automation| start_autopilot(app, &automation, session_id, tab_id));
    let Err(error) = started else { return };
    let why = format!("Autopilot could not start, so nothing carries this work on: {error:#}");
    end_run(app, &run.automation_id, &run.run_id, index::get(session_id).ok(), &why, AutomationRunStatus::Failed);
    // One that had ended stays as it ended, and says so as well.
    let noted = automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
        run.error.get_or_insert(why);
        Ok(())
    });
    if let Ok(run) = noted {
        emit_run(app, &run);
    }
}

/// The run's turn ended well. A very short one can end before anything told that it began, and its Autopilot starts now:
/// the turn's end is told to Autopilot after this.
pub(super) fn completed(app: &impl AutomationHost, run: &AutomationRun) {
    let Some(record) = handed(run) else { return };
    if record.autopilot {
        begin_autopilot(app, run);
    } else {
        // It may be starting on another thread.
        drop(STARTING.lock().unwrap_or_else(|error| error.into_inner()));
    }
}

/// The run ended, and its Autopilot is not to start any more: it failed or was stopped, or the turn in its tab is
/// someone else's by now. The run says so.
pub(super) fn leave_autopilot(app: &impl AutomationHost, run: &AutomationRun) {
    if handed(run).is_none_or(|record| !record.autopilot) {
        return;
    }
    if let Some(run) = claim_autopilot(run, say_not_started) {
        emit_run(app, &run);
    }
}

/// A turn began in the tab: conclude passed runs, start Autopilot for the current
/// continued run if requested, and return its `AutomationRef` in a single log pass.
pub(super) fn turn_began(app: &impl AutomationHost, session_id: &str, tab_id: &str) -> Option<index::AutomationRef> {
    let entries = in_tab(session_id, tab_id)?;
    let mut current_run: Option<(u64, AutomationRun)> = None;
    for (run, place) in entries {
        if let Some((status, words)) = place.as_ref().filter(|p| p.passed).and_then(|p| p.ended.as_ref()) {
            let entry = index::get(session_id).ok();
            match status {
                TurnStatus::Ok => complete(app, run, words.clone()),
                TurnStatus::Error => end_run(app, &run.automation_id, &run.run_id, entry, words.as_deref().unwrap_or("The automation turn failed."), AutomationRunStatus::Failed),
                TurnStatus::Aborted => end_run(app, &run.automation_id, &run.run_id, entry, "The automation agent was stopped.", AutomationRunStatus::Cancelled),
            }
            continue;
        }
        if place.as_ref().is_none_or(|p| !p.passed) {
            if let Some(message) = handed(&run).and_then(|record| record.message) {
                if current_run.as_ref().is_none_or(|(best, _)| message > *best) {
                    current_run = Some((message, run));
                }
            }
        }
    }
    let (_, run) = current_run?;
    if handed(&run).is_some_and(|record| record.autopilot) {
        let app = app.clone();
        let autopilot_run = run.clone();
        let spawned = std::thread::Builder::new().name("automation-autopilot".into()).spawn(move || begin_autopilot(&app, &autopilot_run));
        if let Err(error) = spawned {
            // `settle` starts it a moment later.
            log::warn!("start Autopilot with its run: {error}");
        }
    }
    let name = automation_store::get(&run.automation_id).map(|automation| automation.name).unwrap_or_default();
    Some(index::AutomationRef { id: run.automation_id, name, run_id: run.run_id, run_number: run.run_number })
}

/// The runs still going in a conversation of someone's, so that a turn's end
/// reads no run history while there are none. Read once per store. Each keeps
/// how long the conversation's log was when [`settle`] last read it.
type Open = Option<(PathBuf, BTreeMap<(String, String), u64>)>;
static OPEN: Mutex<Open> = Mutex::new(None);

fn open() -> MutexGuard<'static, Open> {
    OPEN.lock().unwrap_or_else(|error| error.into_inner())
}

fn track(automation_id: &str, run_id: &str) {
    let Ok(root) = crate::store::root() else { return };
    if let Some((_, runs)) = open().as_mut().filter(|(of, _)| *of == root) {
        runs.insert((automation_id.to_owned(), run_id.to_owned()), 0);
    }
}

fn open_runs() -> Result<Vec<AutomationRun>> {
    let root = crate::store::root()?;
    let going = |run: &AutomationRun| !run.status.is_terminal() && run.unknown.contains_key(KEY);
    // Snapshot keys under the lock so disk I/O never runs while holding `OPEN`.
    let keys: Option<Vec<(String, String)>> = {
        let open = open();
        open.as_ref()
            .filter(|(of, _)| *of == root)
            .map(|(_, known)| known.keys().cloned().collect())
    };
    let keys = match keys {
        Some(keys) => keys,
        None => {
            let mut found = BTreeMap::new();
            for automation in automation_store::list()? {
                for run in automation_store::list_active_runs_in(&root, &automation.id)?.iter().filter(|r| going(r)) {
                    found.insert((run.automation_id.clone(), run.run_id.clone()), 0);
                }
            }
            let mut open = open();
            match open.as_mut().filter(|(of, _)| *of == root) {
                Some((_, existing)) => {
                    for (k, v) in found {
                        existing.entry(k).or_insert(v);
                    }
                    existing.keys().cloned().collect()
                }
                None => {
                    let list: Vec<_> = found.keys().cloned().collect();
                    *open = Some((root.clone(), found));
                    list
                }
            }
        }
    };
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    // Query each automation once through the stamp-validated active-runs cache.
    let mut by_automation: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (automation_id, run_id) in &keys {
        by_automation.entry(automation_id.as_str()).or_default().push(run_id.as_str());
    }
    let mut found = Vec::new();
    let mut stale = Vec::new();
    for (automation_id, run_ids) in by_automation {
        let active = automation_store::list_active_runs_in(&root, automation_id)?;
        for run_id in run_ids {
            match active.iter().find(|run| run.run_id == run_id && going(run)) {
                Some(run) => found.push(run.clone()),
                None => stale.push((automation_id.to_owned(), run_id.to_owned())),
            }
        }
    }
    if !stale.is_empty() {
        if let Some((_, known)) = open().as_mut().filter(|(of, _)| *of == root) {
            for key in stale {
                known.remove(&key);
            }
        }
    }
    Ok(found)
}

/// Where a run's own turn is in the conversation.
#[derive(Debug, PartialEq, Eq)]
struct Place {
    /// The message that began it.
    message: u64,
    /// How it ended, and the agent's last words.
    ended: Option<(TurnStatus, Option<String>)>,
    /// Another message came after its end: the turn there now is not the run's.
    passed: bool,
}

fn place(record: &Handed, events: &[AgentEvent]) -> Option<Place> {
    let events = || events.iter().filter(|event| event.subagent.is_none());
    // Shown in the chat, but the agent never got it.
    let withdrawn: BTreeSet<u64> = events()
        .filter_map(|event| match &event.payload { Payload::PromptWithdrawn { prompt_seq, .. } => Some(*prompt_seq), _ => None })
        .collect();
    let mut message = record.message.filter(|seq| !withdrawn.contains(seq));
    if message.is_none() {
        // What is being delivered out of the queue, when that is the run's.
        let mut delivering: Option<&str> = None;
        for event in events().filter(|event| event.seq > record.after) {
            match &event.payload {
                Payload::HeldQueue { queue } => {
                    delivering = queue.items.iter()
                        .find(|item| queue.sending.as_ref() == Some(&item.id) && record.item.as_ref() == Some(&item.id))
                        .map(|item| item.text.as_str());
                }
                Payload::UserMessage { text, .. } if !withdrawn.contains(&event.seq) => {
                    // A person may have changed its words in the queue; by its id it is still the run's.
                    let ours = if record.item.is_some() { delivering == Some(text.as_str()) } else { text.trim() == record.text.trim() };
                    if ours {
                        message = Some(event.seq);
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    let message = message?;
    let mut place = Place { message, ended: None, passed: false };
    for event in events().filter(|event| event.seq > message) {
        match &event.payload {
            Payload::TurnCompleted { status, final_text, .. } if place.ended.is_none() => place.ended = Some((*status, final_text.clone())),
            Payload::UserMessage { .. } if place.ended.is_some() && !withdrawn.contains(&event.seq) => {
                place.passed = true;
                break;
            }
            _ => {}
        }
    }
    Some(place)
}

fn log_of(session_id: &str, tab_id: &str) -> Option<PathBuf> {
    let entry = index::get(session_id).ok()?;
    crate::store::log_path_for_tab(&crate::store::root().ok()?, session_id, entry.tab(tab_id)?).ok()
}

/// Read only the tail of a conversation log needed to cover events after `min_after`,
/// and deserialize only the four payload kinds [`place`] inspects.
fn read_continued_events(path: &std::path::Path, min_after: u64) -> Result<Vec<AgentEvent>> {
    use std::io::{Read, Seek, SeekFrom};
    #[derive(Deserialize)]
    struct Numbered {
        seq: u64,
    }
    let (opened, kept) = crate::store::unsaved::with(path, || std::fs::File::open(path));
    let mut buf = Vec::new();
    match opened {
        Ok(mut file) => {
            let len = file.metadata()?.len();
            if len > 0 {
                let mut window = 64 * 1024u64;
                loop {
                    let from = len.saturating_sub(window);
                    buf.clear();
                    file.seek(SeekFrom::Start(from))?;
                    file.by_ref().take(len - from).read_to_end(&mut buf)?;
                    if from == 0 {
                        break;
                    }
                    // Skip the possibly cut-in-half first line when starting mid-file.
                    let start = buf.iter().position(|&b| b == b'\n').map_or(buf.len(), |i| i + 1);
                    let first_seq = buf[start..]
                        .split(|&b| b == b'\n')
                        .find(|line| !line.trim_ascii().is_empty())
                        .and_then(|line| serde_json::from_slice::<Numbered>(line).ok())
                        .map(|n| n.seq);
                    if first_seq.is_some_and(|seq| seq <= min_after) {
                        buf.drain(..start);
                        break;
                    }
                    window = window.saturating_mul(4).min(len);
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let relevant = |line: &[u8]| {
        let Ok(s) = std::str::from_utf8(line) else { return false };
        s.contains("\"user_message\"")
            || s.contains("\"turn_completed\"")
            || s.contains("\"held_queue\"")
            || s.contains("\"prompt_withdrawn\"")
    };
    let mut out = Vec::new();
    for line in buf.split(|&b| b == b'\n').chain(kept.iter().map(|line| line.as_bytes())) {
        if line.trim_ascii().is_empty() || !relevant(line) {
            continue;
        }
        if let Ok(event) = serde_json::from_slice::<AgentEvent>(line) {
            out.push(event);
        }
    }
    Ok(out)
}

/// The runs still going in this tab, each with its turn, noted once it is
/// found. `None` when the conversation cannot be read.
fn in_tab(session_id: &str, tab_id: &str) -> Option<Vec<(AutomationRun, Option<Place>)>> {
    let mut runs = open_runs().map_err(|error| log::warn!("runs that go on in a conversation: {error:#}")).ok()?;
    runs.retain(|run| run.session_id.as_deref() == Some(session_id) && run.tab_id.as_deref() == Some(tab_id));
    if runs.is_empty() {
        return Some(Vec::new());
    }
    let min_after = runs
        .iter()
        .filter_map(handed)
        .map(|record| record.after.min(record.message.unwrap_or(u64::MAX)))
        .min()
        .unwrap_or(0);
    let events = read_continued_events(&log_of(session_id, tab_id)?, min_after).ok()?;
    Some(runs.into_iter().filter_map(|run| {
        let record = handed(&run)?;
        let place = place(&record, &events);
        let run = match place.as_ref().map(|place| place.message).filter(|found| record.message != Some(*found)) {
            Some(found) => automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
                let mut now = handed(run).unwrap_or(record);
                now.message = Some(found);
                now.paused = false;
                keep(run, &now)
            })
            .ok()?,
            None => run,
        };
        Some((run, place))
    })
    .collect())
}

/// The run whose turn it is in this tab, when the turn is one of a run that goes on in it.
fn current(session_id: &str, tab_id: &str) -> Option<AutomationRun> {
    in_tab(session_id, tab_id)?
        .into_iter()
        .filter(|(_, place)| place.as_ref().is_none_or(|place| !place.passed))
        .filter_map(|(run, _)| Some((handed(&run)?.message?, run)))
        .max_by_key(|(message, _)| *message)
        .map(|(_, run)| run)
}

pub(super) fn run_in(session_id: &str, tab_id: &str) -> Option<index::AutomationRef> {
    let run = current(session_id, tab_id)?;
    let name = automation_store::get(&run.automation_id).map(|automation| automation.name).unwrap_or_default();
    Some(index::AutomationRef { id: run.automation_id, name, run_id: run.run_id, run_number: run.run_number })
}

/// Another turn began in the tab: end the runs whose own turn was before it, as
/// that turn ended. The next message can go out before the end of a turn is
/// told, and then nothing else would end its run.
pub(super) fn conclude_passed(app: &impl AutomationHost, session_id: &str, tab_id: &str) {
    for (run, place) in in_tab(session_id, tab_id).unwrap_or_default() {
        let Some((status, words)) = place.filter(|place| place.passed).and_then(|place| place.ended) else { continue };
        let entry = index::get(session_id).ok();
        match status {
            TurnStatus::Ok => complete(app, run, words),
            TurnStatus::Error => end_run(app, &run.automation_id, &run.run_id, entry, words.as_deref().unwrap_or("The automation turn failed."), AutomationRunStatus::Failed),
            TurnStatus::Aborted => end_run(app, &run.automation_id, &run.run_id, entry, "The automation agent was stopped.", AutomationRunStatus::Cancelled),
        }
    }
}

fn complete(app: &impl AutomationHost, run: AutomationRun, words: Option<String>) {
    let mut ended_at = None;
    let Ok(run) = automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
        if !run.status.is_terminal() {
            let at = index::now();
            run.status = AutomationRunStatus::Completed;
            run.ended_at = Some(at.clone());
            run.final_message = run.deferred_completion.take().and_then(|deferred| deferred.message).or(words);
            ended_at = Some(at);
        }
        Ok(())
    }) else { return };
    emit_run(app, &run);
    if let Some(at) = ended_at {
        // The tab's own status is left alone: it is the next turn's now.
        untrack_deferred(&run.automation_id, &run.run_id);
        update_summary_for_run(app, &run.automation_id, &run, &at);
        upkeep::ended(app, &run);
        leave_autopilot(app, &run);
    }
}

/// End the run if its own turn is over and another began in the conversation. Whether it was.
pub(super) fn ended_before(app: &impl AutomationHost, run: &AutomationRun) -> bool {
    let (Some(_), Some(session_id), Some(tab_id)) = (handed(run), run.session_id.as_deref(), run.tab_id.as_deref()) else { return false };
    conclude_passed(app, session_id, tab_id);
    automation_store::list_runs(&run.automation_id).is_ok_and(|runs| runs.iter().any(|now| now.run_id == run.run_id && now.status.is_terminal()))
}

/// The agent's terminal asks something, so the message that began the run's
/// turn went back into the tab's queue: the run waits there with it again.
/// Whether there was such a run.
pub(super) fn held_back(session_id: &str, tab_id: &str) -> bool {
    let Some(run) = current(session_id, tab_id) else { return false };
    automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
        let Some(mut record) = handed(run) else { return Ok(()) };
        // It is another item now.
        (record.item, record.message) = (None, None);
        keep(run, &record)
    })
    .is_ok()
}

/// A run that ends with the runtime takes its message with it: sent later, it
/// would be a turn of no run, beside the message of the next one.
pub(super) fn take_back(app: &impl AutomationHost, run: &AutomationRun) {
    let (Some(record), Some(session_id), Some(tab_id)) = (handed(run).filter(|record| record.message.is_none()), run.session_id.as_deref(), run.tab_id.as_deref()) else { return };
    let taken = app.queue_of(session_id, tab_id).and_then(|(_, queue)| match held_item(&queue, &record) {
        Some(id) => app.change_queue(session_id, tab_id, Change::Delete { id }).map(drop),
        None => Ok(()),
    });
    if let Err(error) = taken {
        log::warn!("automation {} run {}: take its message out of the queue: {error:#}", run.automation_id, run.run_id);
    }
}

fn note_paused(app: &impl AutomationHost, run: &AutomationRun, record: &Handed, paused: bool) {
    if record.paused == paused { return; }
    let noted = automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
        let Some(mut record) = handed(run).filter(|record| record.message.is_none()) else { return Ok(()) };
        record.paused = paused;
        keep(run, &record)
    });
    match noted {
        Ok(run) => emit_run(app, &run),
        Err(error) => log::warn!("automation {} run {}: note that its queue is paused: {error:#}", run.automation_id, run.run_id),
    }
}

/// End the runs no turn will end: their session or tab is gone, or a person
/// took the message out of the queue. And note what no hook told.
pub(super) fn settle(app: &impl AutomationHost) -> Result<()> {
    let runs = open_runs()?;
    if runs.is_empty() {
        return Ok(());
    }
    let sessions = index::load()?;
    for run in runs {
        let (Some(record), Some(session_id), Some(tab_id)) = (handed(&run), run.session_id.clone(), run.tab_id.clone()) else { continue };
        if sending().contains(&run.run_id) {
            continue;
        }
        let entry = sessions.iter().find(|entry| entry.id == session_id).cloned();
        if entry.as_ref().is_none_or(|entry| entry.tab(&tab_id).is_none()) {
            end_run(app, &run.automation_id, &run.run_id, entry, GONE, AutomationRunStatus::Failed);
            continue;
        }
        if record.message.is_none() {
            // The queue lets go of a message only once it is in the conversation, so it is asked first.
            let Ok((_, queue)) = app.queue_of(&session_id, &tab_id) else { continue };
            if held_item(&queue, &record).is_some() {
                // While the terminal asks something, the tab itself asks for the person.
                note_paused(app, &run, &record, queue.paused && !queue.awaits_answer);
                continue;
            }
            // One the agent's terminal held back is a new item with the old one's words, until `held_back` hears of it.
            if queue.items.iter().any(|item| item.replaces.is_some() && item.text == record.text) {
                continue;
            }
            let Some(there) = in_tab(&session_id, &tab_id) else { continue };
            if !there.iter().any(|(other, place)| other.run_id == run.run_id && place.is_some()) {
                end_run(app, &run.automation_id, &run.run_id, entry, WITHDRAWN, AutomationRunStatus::Cancelled);
                continue;
            }
        }
        if run.status == AutomationRunStatus::Pending {
            mark_running(app, &run.automation_id, &run.run_id);
        }
        if record.autopilot {
            begin_autopilot(app, &run);
        }
        // One whose turn ended with work left running, while the conversation goes on. Read only when there is more of it.
        if run.deferred_completion.is_some() {
            let length = log_of(&session_id, &tab_id).and_then(|path| std::fs::metadata(path).ok()).map_or(0, |file| file.len());
            let key = (run.automation_id.clone(), run.run_id.clone());
            let read = open().as_mut().and_then(|(_, runs)| runs.get_mut(&key).map(|seen| std::mem::replace(seen, length)));
            if read != Some(length) {
                conclude_passed(app, &session_id, &tab_id);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "continued_tests.rs"]
mod tests;
