//! The pipelines on disk: one JSON file, rewritten whole.
//!
//! Two kinds of writer share it. A stage step works on a copy for as long as
//! its network calls take and commits the result; the switches a reader flips
//! (merge automatically, stop) are written at once, without waiting for a
//! step. So a commit never writes the switches: it takes whatever is stored,
//! and a step about to merge reads them again first.

use std::collections::{BTreeSet, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::{Pipeline, Stage, State};

/// Finished pipelines kept for the record; ones still in flight are never dropped.
const RETENTION: usize = 200;
static WRITE_LOCK: Mutex<()> = Mutex::new(());
/// When each pipeline waiting on GitHub began to wait, as of the last read or
/// write, and whether only the time its workspace was awake counts.
static WAITING: Mutex<Vec<Wait>> = Mutex::new(Vec::new());

/// A wait that keeps a cloud workspace awake.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Wait {
    pub since: DateTime<Utc>,
    /// It is a ticket's ([`super::ticket::waited`]).
    pub ticket: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PipelineFile {
    #[serde(default)]
    pipelines: Vec<Pipeline>,
    /// Session identity outlives the bounded history, including replaced reviewers.
    #[serde(default)]
    reviewers: BTreeSet<String>,
}

impl PipelineFile {
    fn reviewer_sessions(&self) -> BTreeSet<String> {
        self.reviewers.iter().cloned().chain(self.pipelines.iter().filter_map(|pipeline| pipeline.reviewer.as_ref().filter(|reviewer| reviewer.session_id != pipeline.author.session_id).map(|reviewer| reviewer.session_id.clone()))).collect()
    }
}

fn file_path() -> Result<PathBuf> {
    Ok(crate::store::root()?.join("issue-pipelines.json"))
}

pub fn list() -> Result<Vec<Pipeline>> {
    let mut pipelines = crate::store::read_json::<PipelineFile>(&file_path()?)?.unwrap_or_default().pipelines;
    // Older builds could persist `standby: true` past `Stage::Work` (for example
    // while holding a conflict-resolution reservation). Normalize on load so the
    // poller, recovery, and UI never treat an active reservation as hidden standby.
    for pipeline in &mut pipelines {
        if pipeline.standby && pipeline.has_left_standby() {
            pipeline.stand_up();
        }
    }
    note_waiting(&pipelines);
    Ok(pipelines)
}

fn note_waiting(pipelines: &[Pipeline]) {
    let since = pipelines
        .iter()
        .filter(|pipeline| !pipeline.stopped)
        // A ticket's workspace sleeps while GitHub runs its checks, and while its automation is paused.
        .filter(|pipeline| !super::ticket::may_sleep(pipeline))
        .filter_map(|pipeline| Some(Wait { ticket: pipeline.ticket_run.is_some(), since: match pipeline.state {
            State::Waiting => waiting_since(pipeline),
            // A reviewer waiting on checks it started: they run in this workspace.
            State::Working if pipeline.stage == Stage::Review => pipeline.review_pending_since.as_deref().and_then(|at| DateTime::parse_from_rfc3339(at).ok()).map(|at| at.with_timezone(&Utc)),
            // So is a conflict resolver waiting on work it left running (#753).
            State::Working if pipeline.stage == Stage::Resolve => pipeline.resolution.as_ref().and_then(|resolution| resolution.waiting_since.as_deref()).and_then(|at| DateTime::parse_from_rfc3339(at).ok()).map(|at| at.with_timezone(&Utc)),
            _ => None,
        }? }))
        .collect();
    *WAITING.lock().unwrap_or_else(|error| error.into_inner()) = since;
}

/// When a pipeline began to wait on GitHub: for its checks, for a merge
/// GitHub took into a queue, or for a new head's checks to be listed. What
/// bounds the wait, whether or not GitHub can be read meanwhile.
pub fn waiting_since(pipeline: &Pipeline) -> Option<DateTime<Utc>> {
    let request = pipeline.merge_requested.as_ref().map(|request| request.at.as_str());
    // A branch that moved during a review is waited on from when it moved (#1018).
    let moved = pipeline.head_wait.as_ref().map(|wait| wait.since.as_str());
    // A CI-fix wait has its own start time; otherwise an old review_requested_at would expire it immediately.
    let ci_fix = pipeline.ci_fix.as_ref().and_then(|fix| fix.phase_since.as_deref());
    [moved, pipeline.waiting_since.as_deref(), ci_fix, request, pipeline.review_requested_at.as_deref(), Some(pipeline.modified.as_str())]
        .into_iter()
        .flatten()
        .find_map(|at| DateTime::parse_from_rfc3339(at).ok())
        .map(|at| at.with_timezone(&Utc))
}

/// When each pipeline waiting on GitHub (checks, mergeability, a merge
/// queue), or on its reviewer's or conflict resolver's own checks, began to wait.
pub fn waits() -> Vec<Wait> {
    WAITING.lock().unwrap_or_else(|error| error.into_inner()).clone()
}

fn write(pipelines: Vec<Pipeline>) -> Result<()> {
    // Read before replacing the history: insert may already have trimmed it,
    // and commit may have replaced a reviewer whose tab was deleted.
    let mut reviewers = crate::store::read_json::<PipelineFile>(&file_path()?)?.unwrap_or_default().reviewer_sessions();
    reviewers.extend(pipelines.iter().filter_map(|pipeline| pipeline.reviewer.as_ref().filter(|reviewer| reviewer.session_id != pipeline.author.session_id).map(|reviewer| reviewer.session_id.clone())));
    crate::store::write_json(&file_path()?, &PipelineFile { pipelines, reviewers })?;
    Ok(())
}

pub fn get(id: &str) -> Result<Pipeline> {
    list()?.into_iter().find(|pipeline| pipeline.id == id).ok_or_else(|| anyhow!("Autopilot run {id} not found"))
}

fn update<R>(change: impl FnOnce(&mut Vec<Pipeline>) -> Result<R>) -> Result<R> {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut pipelines = list()?;
    let out = change(&mut pipelines)?;
    note_waiting(&pipelines);
    write(pipelines)?;
    Ok(out)
}

fn finished(pipeline: &Pipeline) -> bool {
    pipeline.stopped || matches!(pipeline.state, State::Merged | State::Answered)
}

/// A stopped run whose pull request may still be open and has had CI fixes:
/// dropping it would start their count again.
fn counts(pipeline: &Pipeline) -> bool {
    pipeline.state != State::Merged && pipeline.reason != Some(super::StopReason::PullRequestClosed) && pipeline.ci_fix.as_ref().is_some_and(|fix| fix.round > 0)
}

/// Runs on standby are one per chat a person wrote in. Those whose session is
/// gone go, and past [`RETENTION`] the ones untouched for longest: the next
/// message in such a chat starts another. It would start with everything on, so
/// one with something switched off stays for as long as its session does.
fn trim_standby(pipelines: &mut Vec<Pipeline>, there: Option<&HashSet<String>>) {
    let newest = pipelines.last().map(|pipeline| pipeline.id.clone());
    let new = |pipeline: &Pipeline| Some(&pipeline.id) == newest.as_ref();
    if let Some(there) = there {
        pipelines.retain(|pipeline| !pipeline.standby || new(pipeline) || there.contains(&pipeline.author.session_id));
    }
    let mut waiting: Vec<(String, String)> = pipelines.iter()
        .filter(|pipeline| pipeline.standby && !new(pipeline) && !pipeline.stopped && pipeline.auto_merge && pipeline.resolve_conflicts)
        .map(|pipeline| (pipeline.modified.clone(), pipeline.id.clone())).collect();
    waiting.sort();
    waiting.truncate(waiting.len().saturating_sub(RETENTION));
    let old: HashSet<String> = waiting.into_iter().map(|(_, id)| id).collect();
    pipelines.retain(|pipeline| !old.contains(&pipeline.id));
}

pub fn insert(pipeline: &Pipeline) -> Result<()> {
    let there: Option<HashSet<String>> = crate::store::index::load().ok().map(|sessions| sessions.into_iter().map(|session| session.id).collect());
    update(|pipelines| {
        pipelines.push(pipeline.clone());
        trim_standby(pipelines, there.as_ref());
        // Stopped by a person in a session that is still there: without it the next message there would start another.
        // Only a session's newest run says that ([`for_session`]); the ones before it are history.
        let newest: std::collections::HashMap<String, String> = pipelines.iter().map(|pipeline| (pipeline.author.session_id.clone(), pipeline.id.clone())).collect();
        let kept = |pipeline: &Pipeline| pipeline.stopped && newest.get(&pipeline.author.session_id) == Some(&pipeline.id)
            && there.as_ref().is_some_and(|there| there.contains(&pipeline.author.session_id));
        let mut over = pipelines.iter().filter(|pipeline| finished(pipeline)).count().saturating_sub(RETENTION);
        pipelines.retain(|pipeline| {
            let drop = over > 0 && finished(pipeline) && !counts(pipeline) && !kept(pipeline);
            over -= usize::from(drop);
            !drop
        });
        Ok(())
    })
}

/// Commit a step's working copy. The switches are the stored ones: `working`
/// is brought up to date with them and left as written. `false` when the
/// step changed nothing, and then nothing is written either.
pub fn commit(working: &mut Pipeline) -> Result<bool> {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut pipelines = list()?;
    let stored = pipelines.iter_mut().find(|pipeline| pipeline.id == working.id).ok_or_else(|| anyhow!("Autopilot run {} not found", working.id))?;
    working.auto_merge = stored.auto_merge;
    working.resolve_conflicts = stored.resolve_conflicts;
    working.fix_checks = stored.fix_checks;
    working.rests = stored.rests;
    working.stopped = stored.stopped;
    // Asked for while this step ran, or already past Work: it does not go back to waiting.
    if !stored.standby || working.has_left_standby() { working.stand_up(); }
    working.trial = super::trial::Trial::merge(stored, working.trial.take());
    // Switches and their attribution are written immediately, while a stage
    // may still be working on an older copy. Keep that history too.
    for event in stored.events.iter().filter(|event| event.actor.is_some()) {
        if !working.events.contains(event) { working.events.push(event.clone()); }
    }
    working.events.sort_by(|a, b| a.at.cmp(&b.at));
    let over = working.events.len().saturating_sub(super::EVENT_LIMIT);
    working.events.drain(..over);
    working.modified = stored.modified.clone();
    if *stored == *working {
        return Ok(false);
    }
    working.modified = crate::store::index::now();
    *stored = working.clone();
    note_waiting(&pipelines);
    write(pipelines)?;
    Ok(true)
}

/// Flip a switch now, whatever step is running.
pub fn set_switches(id: &str, change: impl FnOnce(&mut Pipeline)) -> Result<Pipeline> {
    update(|pipelines| {
        let stored = pipelines.iter_mut().find(|pipeline| pipeline.id == id).ok_or_else(|| anyhow!("Autopilot run {id} not found"))?;
        let (stage, state) = (stored.stage, stored.state);
        change(stored);
        if stored.standby && stored.has_left_standby() { stored.stand_up(); }
        // Only the switches: a step in flight owns everything else.
        debug_assert!(stored.stage == stage && stored.state == state);
        // In Trial the switch is stored off, so a build that does not know
        // Trial cannot merge the run either.
        if super::in_trial(stored) { stored.auto_merge = false; }
        stored.modified = crate::store::index::now();
        Ok(stored.clone())
    })
}

/// Add a line about something that was asked for and refused. Nothing else
/// changes, not even when the run was last modified: asking must not make a
/// long-parked run look recent. The same line again is not added twice.
pub fn note_refusal(id: &str, event: super::Event) -> Result<Pipeline> {
    update(|pipelines| {
        let stored = pipelines.iter_mut().find(|pipeline| pipeline.id == id).ok_or_else(|| anyhow!("Autopilot run {id} not found"))?;
        if !stored.events.last().is_some_and(|last| last.message == event.message && last.actor == event.actor) {
            let over = (stored.events.len() + 1).saturating_sub(super::EVENT_LIMIT);
            stored.events.drain(..over);
            stored.events.push(event);
        }
        Ok(stored.clone())
    })
}

/// Add a line about how one of the run's agents was started. Nothing else
/// changes, and the same line is there once.
pub fn note_start(id: &str, kind: &str, message: &str) -> Result<Pipeline> {
    update(|pipelines| {
        let stored = pipelines.iter_mut().find(|pipeline| pipeline.id == id).ok_or_else(|| anyhow!("Autopilot run {id} not found"))?;
        if !stored.events.iter().any(|event| event.kind == kind && event.message == message) { stored.record(&crate::store::index::now(), kind, message); }
        Ok(stored.clone())
    })
}

/// Update the tracked branch name of an unpushed pipeline (`pr.is_none()`)
/// authored by `session_id` when TerminalX auto-renames its local branch, so
/// Autopilot stays in sync instead of flagging `WorkspaceMoved`.
pub fn rename_branch(session_id: &str, old_branch: &str, new_branch: &str) -> Result<bool> {
    update(|pipelines| {
        let mut changed = false;
        for pipeline in pipelines.iter_mut() {
            if pipeline.author.session_id == session_id
                && pipeline.branch == old_branch
                && pipeline.pr.is_none()
            {
                pipeline.branch = new_branch.to_string();
                pipeline.modified = crate::store::index::now();
                changed = true;
            }
        }
        Ok(changed)
    })
}

/// The pipeline a session takes part in, as its author or its reviewer.
/// The newest one, for a session whose earlier pipeline was replaced.
pub fn for_session(session_id: &str) -> Result<Option<Pipeline>> {
    Ok(list()?.into_iter().rev().find(|pipeline| pipeline.author.session_id == session_id || pipeline.reviewer.as_ref().is_some_and(|reviewer| reviewer.session_id == session_id) || pipeline.resolver.as_ref().is_some_and(|resolver| resolver.session_id == session_id)))
}

/// Whether a tab is the author or the reviewer of some pipeline. Asked on
/// every turn that ends anywhere, so it reads the store and nothing else.
pub fn takes_part(session_id: &str, tab_id: &str) -> bool {
    for_session(session_id).ok().flatten().is_some_and(|pipeline| pipeline.role_of(session_id, tab_id).is_some())
}

/// Whether a tab is the author, the reviewer or the conflict resolver of a
/// ticket this cloud workspace was made for: nobody sits in front of it. Not
/// a tab a person opened beside them.
pub fn works_on_a_ticket(session_id: &str, tab_id: &str) -> bool {
    for_session(session_id).ok().flatten().is_some_and(|pipeline| pipeline.ticket_run.is_some() && pipeline.role_of(session_id, tab_id).is_some())
}

/// As [`takes_part`], for a run that waits for what the tab reports. One on
/// standby waits for nothing, so the turn still counts for whoever else does.
pub fn is_waited_on(session_id: &str, tab_id: &str) -> bool {
    for_session(session_id).ok().flatten().is_some_and(|pipeline| !pipeline.standby && pipeline.role_of(session_id, tab_id).is_some())
}

/// Reviewers never own issue work, including after their pipeline stops.
pub fn reviewer_sessions() -> Result<HashSet<String>> {
    Ok(crate::store::read_json::<PipelineFile>(&file_path()?)?.unwrap_or_default().reviewer_sessions().into_iter().collect())
}
