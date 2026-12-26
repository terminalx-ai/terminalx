//! The tickets this installation has taken, on disk: `ticket-claims.json`.
//!
//! A run row or a session can be deleted while its claim is still held, so
//! what is held is kept here and not on them. Both the window (a start by
//! hand) and the background runtime write it, under one lock across processes.
//!
//! An entry is written as soon as the service grants the claim, before the
//! run exists, and goes only once the service has been told how it ended. A
//! crash anywhere between leaves an entry the next look settles, never a
//! ticket held for work nobody does.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::client::{Installation, Outcome};
use super::{parse, stamp, Ticket, LEASE};
use crate::automations::{carrying, claim_of, report_under_way, AutomationRun, AutomationRunStatus, Carriers, Claim};
use crate::issue_pipeline::{engine, Pipeline, State};
use crate::store::{automations as automation_store, index};

const LOCK_WAIT: Duration = Duration::from_secs(10);
/// A claim whose run or session does not appear within this was cut off by a crash.
const STARTS_WITHIN: TimeDelta = TimeDelta::minutes(15);
/// An agent at work this long has done something, whatever becomes of its run.
const WORKED_FOR: TimeDelta = TimeDelta::minutes(10);
/// A session by hand left alone this long is not working on its ticket, as
/// far as anyone else can tell (`work_claims::claims::FORGET_AFTER_SECONDS`).
const LEFT_ALONE_AFTER: TimeDelta = TimeDelta::hours(24);
/// How long a repository nobody connected is not asked about again. Short:
/// until then its tickets start here without asking, and once somebody did
/// connect it, a cloud machine may take the same ones.
const NOT_CONNECTED_FOR: TimeDelta = TimeDelta::minutes(15);

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct File {
    /// This installation, as the service knows it: random, and never the
    /// computer's name.
    holder_id: String,
    claims: Vec<Entry>,
    /// The repositories the service knew nothing of, in lower case, and when it said so.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    not_connected: BTreeMap<String, String>,
    /// The service refused the key, and there is no new one yet: whoever was
    /// signed in is not any more, without having signed out here.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    key_refused: bool,
    #[serde(flatten)]
    unknown: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RunRef {
    pub automation_id: String,
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    pub id: String,
    #[serde(flatten)]
    pub ticket: Ticket,
    /// The claim at the service. None: the work goes on (or may) without one,
    /// since the service did not answer, or it was let go of for now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_id: Option<String>,
    /// The automation run it is for, once there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<RunRef>,
    /// Taken by a person, for a session on this ticket.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub by_hand: bool,
    /// Work was done on the ticket here: a session came, where it was taken by
    /// hand, or an automation's agent got somewhere ([`worked`]). Kept, since
    /// neither can be told afterwards: a deleted session leaves nothing, and a
    /// run cut off by a crash ends only when the app starts again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub begun: bool,
    pub taken_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renewed_at: Option<String>,
    /// How the work ended, noted where the ticket is let go of here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub over: Option<Outcome>,
    /// The service said no when asked again: it is not asked for this work any more.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refused: bool,
    #[serde(default)]
    pub failures: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<String>,
}

impl Entry {
    /// When the service ends the claim by itself, unless it is renewed.
    pub fn lapses_at(&self) -> Option<DateTime<Utc>> {
        parse(self.renewed_at.as_deref()).or_else(|| parse(Some(&self.taken_at))).map(|at| at + LEASE)
    }
}

fn path() -> Result<PathBuf> {
    Ok(crate::store::root()?.join("ticket-claims.json"))
}

pub(super) fn locked<T>(work: impl FnOnce() -> Result<T>) -> Result<T> {
    crate::store::transaction::run(&crate::store::root()?.join("ticket-claims.lock"), LOCK_WAIT, work)
}

fn change<T>(edit: impl FnOnce(&mut File) -> T) -> Result<T> {
    locked(|| {
        let path = path()?;
        // A damaged file is set aside: its claims lapse, and nothing here stops for it.
        let mut file: File = crate::store::read_json_or_quarantine(&path)?;
        let out = edit(&mut file);
        crate::store::write_json(&path, &file)?;
        Ok(out)
    })
}

/// Whether this version can read `bytes` as the claims.
pub(super) fn readable(bytes: &[u8]) -> bool {
    serde_json::from_slice::<File>(bytes).is_ok()
}

pub(super) fn entries() -> Vec<Entry> {
    path().and_then(|path| crate::store::read_json::<File>(&path)).ok().flatten().unwrap_or_default().claims
}

/// This installation's id, made at first use.
pub(super) fn holder_id() -> Result<String> {
    let saved = crate::store::read_json::<File>(&path()?).ok().flatten().map(|file| file.holder_id).filter(|id| !id.is_empty());
    match saved {
        Some(id) => Ok(id),
        None => change(|file| {
            if file.holder_id.is_empty() {
                file.holder_id = uuid::Uuid::new_v4().to_string();
            }
            file.holder_id.clone()
        }),
    }
}

/// Who asks: the id, and the name `work_claims` shows for this computer.
/// Teammates see that name on a taken ticket, so a person who does not share
/// their work status with the team keeps it to themselves.
pub(super) fn installation() -> Result<Installation> {
    let id = holder_id()?;
    let shared = crate::store::settings::load().work_status.share_with_team;
    let label = if shared { crate::machine_name::current().name } else { "Computer".into() };
    Ok(Installation { id, label })
}

fn said_lately(told: &str, now: DateTime<Utc>) -> bool {
    parse(Some(told)).is_some_and(|told| (TimeDelta::zero()..NOT_CONNECTED_FOR).contains(&(now - told)))
}

/// Whether the service said lately that nobody connected this repository, so
/// that its name need not be sent again for every ticket in it.
pub(super) fn not_connected(repository: &str, now: DateTime<Utc>) -> bool {
    let read = path().and_then(|path| crate::store::read_json::<File>(&path)).ok().flatten().unwrap_or_default();
    read.not_connected.get(&repository.to_ascii_lowercase()).is_some_and(|told| said_lately(told, now))
}

/// What the service said of a repository. That one is connected is worth
/// writing only where it takes back what was said before.
pub(super) fn note_connected(repository: &str, connected: bool, now: DateTime<Utc>) -> Result<()> {
    if connected && !not_connected(repository, now) {
        return Ok(());
    }
    change(|file| {
        file.not_connected.retain(|_, told| said_lately(told, now));
        let repository = repository.to_ascii_lowercase();
        if connected {
            file.not_connected.remove(&repository);
        } else {
            file.not_connected.insert(repository, stamp(now));
        }
    })
}

/// Whether the key was refused and none has come since.
pub(super) fn key_refused() -> bool {
    path().and_then(|path| crate::store::read_json::<File>(&path)).ok().flatten().is_some_and(|file| file.key_refused)
}

pub(super) fn note_key_refused(refused: bool) -> Result<()> {
    if key_refused() == refused {
        return Ok(());
    }
    change(|file| file.key_refused = refused)
}

/// Somebody signed in, whose organizations may have connected other repositories.
pub(super) fn forget_not_connected() -> Result<()> {
    change(|file| file.not_connected.clear())
}

pub(super) fn add(ticket: &Ticket, claim_id: Option<String>, by_hand: bool, now: DateTime<Utc>) -> Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let entry = Entry {
        id: id.clone(),
        ticket: ticket.clone(),
        renewed_at: claim_id.as_ref().map(|_| stamp(now)),
        claim_id,
        run: None,
        by_hand,
        begun: false,
        taken_at: stamp(now),
        over: None,
        refused: false,
        failures: 0,
        retry_at: None,
    };
    change(|file| {
        // Started by hand again: the same work, not a second one.
        file.claims.retain(|other| !(by_hand && other.by_hand && other.ticket == entry.ticket));
        file.claims.push(entry);
    })?;
    Ok(id)
}

pub(super) fn edit(id: &str, change_entry: impl FnOnce(&mut Entry)) -> Result<()> {
    change(|file| {
        if let Some(entry) = file.claims.iter_mut().find(|entry| entry.id == id) {
            change_entry(entry);
        }
    })
}

pub(super) fn remove(id: &str) -> Result<()> {
    change(|file| file.claims.retain(|entry| entry.id != id))
}

/// Note how a run's work ended. The first word stands: what a report or a
/// deletion says after a merge does not undo it.
pub(super) fn over(automation_id: &str, run_id: &str, outcome: Outcome) -> Result<()> {
    let its = |entry: &Entry| entry.over.is_none() && entry.run.as_ref().is_some_and(|run| run.automation_id == automation_id && run.run_id == run_id);
    if !entries().iter().any(its) {
        return Ok(());
    }
    change(|file| {
        for entry in file.claims.iter_mut().filter(|entry| its(entry)) {
            entry.over = Some(outcome);
            entry.retry_at = None;
        }
    })
}

/// Whether `session` works on the entry's ticket since it was taken. One put
/// away before that is earlier work, and says nothing of this.
fn came_for(entry: &Entry, session: &index::SessionEntry) -> bool {
    let since = || parse(Some(&session.created)).zip(parse(Some(&entry.taken_at))).is_some_and(|(created, taken)| created >= taken);
    session.issue.as_ref().and_then(Ticket::of).is_some_and(|ticket| ticket == entry.ticket) && (!session.archived || since())
}

/// Whether an automation's agent got somewhere: its first turn is done and
/// only what it left running goes on, or it has been in it for a while. One
/// that waits for a sign-in is not in a turn, however long its run lasts.
fn worked(run: &AutomationRun, now: DateTime<Utc>) -> bool {
    let long = parse(run.started_at.as_deref()).is_some_and(|at| now - at >= WORKED_FOR);
    run.deferred_completion.is_some() || (run.status == AutomationRunStatus::Running && long)
}

/// How the work an entry is for stands now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Standing {
    Open,
    /// Nobody is at it, and the ticket may start elsewhere; a person may still take it up again here.
    LetGo(Outcome),
    Over(Outcome),
}

/// What the entries are read against, each file read once a look. What cannot
/// be read is not the same as gone: the entry then stands as it did.
#[derive(Default)]
pub(super) struct View {
    runs: BTreeMap<String, Option<Log>>,
    sessions: Option<Option<Vec<index::SessionEntry>>>,
    pipelines: Option<Option<Vec<Pipeline>>>,
}

/// An automation's runs, and what they are read against.
struct Log {
    runs: Vec<AutomationRun>,
    carriers: Carriers,
    /// Whether it writes on its GitHub issues when a run ends.
    reports: bool,
}

impl View {
    pub fn standing(&mut self, entry: &Entry, now: DateTime<Utc>) -> Standing {
        if let Some(outcome) = entry.over {
            // What is still to be written on the ticket about it is this work's
            // doing too. Once it is, or cannot be, the run waits on nothing.
            let telling = entry.run.as_ref().is_some_and(|run| self.log(run).is_some_and(|log| log.runs.iter().any(|value| value.run_id == run.run_id && value.awaits_pipeline.is_some())));
            return if telling { Standing::Open } else { Standing::Over(outcome) };
        }
        let fresh = parse(Some(&entry.taken_at)).is_some_and(|at| now - at < STARTS_WITHIN);
        match &entry.run {
            Some(run) => self.run(entry, run, now),
            None if entry.by_hand => self.by_hand(entry, fresh, now),
            None if fresh => Standing::Open,
            None => Standing::Over(Outcome::Failed),
        }
    }

    fn log(&mut self, run: &RunRef) -> Option<&Log> {
        let read = || {
            let runs = automation_store::list_runs(&run.automation_id).ok()?;
            let carriers = carrying(&runs).ok()?;
            let reports = automation_store::get(&run.automation_id).is_ok_and(|automation| automation.issue_trigger.is_some());
            Some(Log { runs, carriers, reports })
        };
        self.runs.entry(run.automation_id.clone()).or_insert_with(read).as_ref()
    }

    fn run(&mut self, entry: &Entry, run: &RunRef, now: DateTime<Utc>) -> Standing {
        let Some(Log { runs, carriers, reports }) = self.log(run) else { return Standing::Open };
        // Its automation was deleted, and its history with it.
        let Some(run) = runs.iter().find(|value| value.run_id == run.run_id) else { return Standing::Over(Outcome::Stopped) };
        if !run.status.is_terminal() {
            // Held for a person after all: approved, it is taken again with a
            // run of its own. Nobody worked on it, so others may have it.
            let waits = run.unknown.get("awaitingHumanApproval").and_then(Value::as_bool).unwrap_or(false);
            return if waits { Standing::Over(Outcome::Failed) } else { Standing::Open };
        }
        // Given back only once its report is written, as the ticket is kept
        // busy here: whoever has it next would take our comment for news.
        if *reports && report_under_way(run, now) {
            return Standing::Open;
        }
        // `failed` leaves the ticket to the next one at once, so it is only for
        // a computer that could not work on it: no session, a worktree that
        // fails, an agent that is not signed in. What an agent did here is not
        // done again elsewhere before somebody changes the ticket. The run
        // itself still says that it failed.
        let badly = if entry.begun { Outcome::Stopped } else { Outcome::Failed };
        match (claim_of(run, carriers), &run.awaits_pipeline) {
            (Claim::Held, _) => Standing::Open,
            (_, Some(awaited)) => {
                // Parked on a question, or stopped by a person: work was done,
                // and an answer here takes it up again. So it waits elsewhere
                // too until the ticket changes, or it would be done a second time beside this.
                // Stopping the agent ends the run and leaves its pipeline as
                // it was, so the run is asked too: what a person just stopped
                // must not start again somewhere else.
                let with_a_person = run.status == AutomationRunStatus::Cancelled || carriers.pipelines.iter().any(|pipeline| pipeline.id == *awaited && (pipeline.stopped || matches!(pipeline.state, State::Stopped | State::NeedsYou)));
                Standing::LetGo(if with_a_person { Outcome::Stopped } else { badly })
            }
            (_, None) => Standing::Over(match run.status {
                AutomationRunStatus::Completed => Outcome::Done,
                // Without a session no agent was stopped: the automation was
                // turned off, or deleted, before one started.
                AutomationRunStatus::Cancelled if run.session_id.is_some() => Outcome::Stopped,
                _ => badly,
            }),
        }
    }

    /// Whether work on the ticket can be seen now, to be kept as [`Entry::begun`].
    pub fn has_begun(&mut self, entry: &Entry, now: DateTime<Utc>) -> bool {
        match &entry.run {
            Some(run) => self.log(run).and_then(|log| log.runs.iter().find(|value| value.run_id == run.run_id)).is_some_and(|run| worked(run, now)),
            None => entry.by_hand && self.has_session(entry),
        }
    }

    /// Whether a session on the ticket is there now that this claim was taken for.
    fn has_session(&mut self, entry: &Entry) -> bool {
        let sessions = self.sessions.get_or_insert_with(|| index::load().ok());
        sessions.iter().flatten().any(|session| came_for(entry, session))
    }

    fn by_hand(&mut self, entry: &Entry, fresh: bool, now: DateTime<Utc>) -> Standing {
        let sessions = self.sessions.get_or_insert_with(|| index::load().ok());
        let pipelines = self.pipelines.get_or_insert_with(|| crate::issue_pipeline::store::list().ok());
        let (Some(sessions), Some(pipelines)) = (sessions, pipelines) else { return Standing::Open };
        let its = |issue: &Option<index::IssueRef>| issue.as_ref().and_then(Ticket::of).is_some_and(|ticket| ticket == entry.ticket);
        // One from before is how earlier work on the ticket ended.
        let begun = |at: &str| parse(Some(at)).zip(parse(Some(&entry.taken_at))).is_some_and(|(at, taken)| at >= taken);
        if let Some(pipeline) = pipelines.iter().filter(|pipeline| its(&pipeline.issue) && begun(&pipeline.created)).max_by(|a, b| a.created.cmp(&b.created)) {
            match engine::landed(pipeline) {
                Some(true) => return Standing::Over(Outcome::Merged),
                Some(false) => return Standing::Over(Outcome::Closed),
                None if pipeline.pr.is_some() => return Standing::Open,
                None => {}
            }
        }
        let here: Vec<_> = sessions.iter().filter(|session| !session.archived && its(&session.issue)).collect();
        if here.is_empty() {
            return match (entry.begun || sessions.iter().any(|session| came_for(entry, session)), fresh) {
                (_, true) => Standing::Open,
                // A person put the work away.
                (true, _) => Standing::Over(Outcome::Stopped),
                // The session was never made. Nobody worked on the ticket, so
                // it must stay open to others: `stopped` would close it to them.
                (false, _) => Standing::Over(Outcome::Failed),
            };
        }
        let at_work = here.iter().any(|session| {
            session.tabs.iter().any(|tab| matches!(tab.status, index::TabStatus::InProgress | index::TabStatus::Waiting))
                || std::iter::once(&session.modified).chain(session.tabs.iter().map(|tab| &tab.modified)).filter_map(|at| parse(Some(at))).any(|at| now - at < LEFT_ALONE_AFTER)
        });
        if at_work { Standing::Open } else { Standing::LetGo(Outcome::Stopped) }
    }
}
