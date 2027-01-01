//! The pipelines on disk: one JSON file, rewritten whole.
//!
//! Two kinds of writer share it. A stage step works on a copy for as long as
//! its network calls take and commits the result; the switches a reader flips
//! (merge automatically, stop) are written at once, without waiting for a
//! step. So a commit never writes the switches: it takes whatever is stored,
//! and a step about to merge reads them again first.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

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
/// Parsed `issue-pipelines.json` snapshot keyed by `(path, FileStamp)` so every
/// turn-end lookup on non-pipeline and pipeline tabs runs in O(1) without disk reads
/// or JSON parsing, and writes never double-read the file.
static CACHE: Mutex<Option<CachedStore>> = Mutex::new(None);

#[cfg(test)]
thread_local! {
    static TEST_DISK_READS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PipelineFileRef<'a> {
    pipelines: &'a [Pipeline],
    reviewers: &'a BTreeSet<String>,
}

impl PipelineFile {
    fn reviewer_sessions(&self) -> BTreeSet<String> {
        self.reviewers.iter().cloned().chain(self.pipelines.iter().filter_map(|pipeline| pipeline.reviewer.as_ref().filter(|reviewer| reviewer.session_id != pipeline.author.session_id).map(|reviewer| reviewer.session_id.clone()))).collect()
    }
}

struct CachedStore {
    path: PathBuf,
    stamp: Option<crate::store::FileStamp>,
    pipelines: Arc<Vec<Pipeline>>,
    reviewers: Arc<BTreeSet<String>>,
    /// Maps `pipeline.id` -> first matching index in `pipelines`.
    by_id: Arc<HashMap<String, usize>>,
    /// Maps author/reviewer/resolver `session_id` -> newest matching index in `pipelines`,
    /// matching [`for_session`]'s reverse scan.
    by_session: Arc<HashMap<String, usize>>,
}

impl CachedStore {
    fn build(
        path: PathBuf,
        stamp: Option<crate::store::FileStamp>,
        mut pipelines: Vec<Pipeline>,
        reviewers: BTreeSet<String>,
    ) -> Self {
        // Older builds could persist `standby: true` past `Stage::Work` (for example
        // while holding a conflict-resolution reservation). Normalize on load so the
        // poller, recovery, and UI never treat an active reservation as hidden standby.
        for pipeline in &mut pipelines {
            if pipeline.standby && pipeline.has_left_standby() {
                pipeline.stand_up();
            }
        }
        note_waiting(&pipelines);
        let mut by_id = HashMap::with_capacity(pipelines.len());
        let mut by_session = HashMap::with_capacity(pipelines.len() * 2);
        for (idx, pipeline) in pipelines.iter().enumerate() {
            by_id.entry(pipeline.id.clone()).or_insert(idx);
            by_session.insert(pipeline.author.session_id.clone(), idx);
            if let Some(reviewer) = &pipeline.reviewer {
                by_session.insert(reviewer.session_id.clone(), idx);
            }
            if let Some(resolver) = &pipeline.resolver {
                by_session.insert(resolver.session_id.clone(), idx);
            }
        }
        Self {
            path,
            stamp,
            pipelines: Arc::new(pipelines),
            reviewers: Arc::new(reviewers),
            by_id: Arc::new(by_id),
            by_session: Arc::new(by_session),
        }
    }
}

fn file_path() -> Result<PathBuf> {
    Ok(crate::store::root()?.join("issue-pipelines.json"))
}

fn with_cached_at<R>(path: &Path, f: impl FnOnce(&CachedStore) -> R) -> Result<R> {
    let stamp = crate::store::file_stamp(path)?;
    {
        let guard = CACHE.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(cached) = guard.as_ref() {
            if cached.path == path && cached.stamp == stamp {
                return Ok(f(cached));
            }
        }
    }
    let (pipelines, reviewers) = match stamp {
        None => (Vec::new(), BTreeSet::new()),
        Some(_) => {
            #[cfg(test)]
            TEST_DISK_READS.with(|reads| reads.set(reads.get() + 1));
            let file = match crate::store::read_json::<PipelineFile>(path) {
                Ok(file) => file.unwrap_or_default(),
                Err(error) => {
                    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.as_ref().is_some_and(|cached| cached.path == path) {
                        *guard = None;
                    }
                    return Err(error);
                }
            };
            let reviewers = file.reviewer_sessions();
            (file.pipelines, reviewers)
        }
    };
    let stamp_after = crate::store::file_stamp(path).ok().flatten();
    let cached = CachedStore::build(path.to_path_buf(), stamp, pipelines, reviewers);
    let out = f(&cached);
    if stamp_after == stamp {
        let mut guard = CACHE.lock().unwrap_or_else(|error| error.into_inner());
        *guard = Some(cached);
    }
    Ok(out)
}

fn with_cached<R>(f: impl FnOnce(&CachedStore) -> R) -> Result<R> {
    let path = file_path()?;
    with_cached_at(&path, f)
}

pub fn list() -> Result<Vec<Pipeline>> {
    with_cached(|cached| (*cached.pipelines).clone())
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

fn write_at(path: &Path, pipelines: Vec<Pipeline>, mut reviewers: BTreeSet<String>) -> Result<()> {
    reviewers.extend(pipelines.iter().filter_map(|pipeline| pipeline.reviewer.as_ref().filter(|reviewer| reviewer.session_id != pipeline.author.session_id).map(|reviewer| reviewer.session_id.clone())));
    let written = crate::store::write_json(path, &PipelineFileRef { pipelines: &pipelines, reviewers: &reviewers });
    if let Err(error) = written {
        let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|cached| cached.path == path) {
            *guard = None;
        }
        return Err(error);
    }
    let post_stamp = crate::store::file_stamp(path).ok().flatten();
    let cached = CachedStore::build(path.to_path_buf(), post_stamp, pipelines, reviewers);
    let mut guard = CACHE.lock().unwrap_or_else(|error| error.into_inner());
    *guard = post_stamp.map(|_| cached);
    Ok(())
}

pub fn get(id: &str) -> Result<Pipeline> {
    with_cached(|cached| cached.by_id.get(id).map(|&idx| cached.pipelines[idx].clone()))?
        .ok_or_else(|| anyhow!("Autopilot run {id} not found"))
}

fn update<R>(change: impl FnOnce(&mut Vec<Pipeline>) -> Result<R>) -> Result<R> {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let path = file_path()?;
    let (mut pipelines, reviewers) = with_cached_at(&path, |cached| ((*cached.pipelines).clone(), (*cached.reviewers).clone()))?;
    let out = change(&mut pipelines)?;
    write_at(&path, pipelines, reviewers)?;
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
    let there: Option<HashSet<String>> = crate::store::index::stored().ok().map(|sessions| sessions.iter().map(|session| session.id.clone()).collect());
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
    let path = file_path()?;
    let (mut pipelines, reviewers) = with_cached_at(&path, |cached| ((*cached.pipelines).clone(), (*cached.reviewers).clone()))?;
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
    write_at(&path, pipelines, reviewers)?;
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
    with_cached(|cached| cached.by_session.get(session_id).map(|&idx| cached.pipelines[idx].clone()))
}

/// Whether a tab is the author or the reviewer of some pipeline. Asked on
/// every turn that ends anywhere, so it reads the store and nothing else.
pub fn takes_part(session_id: &str, tab_id: &str) -> bool {
    with_cached(|cached| {
        cached
            .by_session
            .get(session_id)
            .is_some_and(|&idx| cached.pipelines[idx].role_of(session_id, tab_id).is_some())
    })
    .unwrap_or(false)
}

/// Whether a tab takes part in any pipeline and whether that pipeline actively
/// waits on it (not on standby), answered in a single cache lookup for turn hooks.
pub(super) fn tab_participation(session_id: &str, tab_id: &str) -> (bool, bool) {
    with_cached(|cached| {
        let Some(&idx) = cached.by_session.get(session_id) else {
            return (false, false);
        };
        let pipeline = &cached.pipelines[idx];
        let part = pipeline.role_of(session_id, tab_id).is_some();
        (part, part && !pipeline.standby)
    })
    .unwrap_or((false, false))
}

/// Whether a tab is the author, the reviewer or the conflict resolver of a
/// ticket this cloud workspace was made for: nobody sits in front of it. Not
/// a tab a person opened beside them.
pub fn works_on_a_ticket(session_id: &str, tab_id: &str) -> bool {
    with_cached(|cached| {
        cached.by_session.get(session_id).is_some_and(|&idx| {
            let pipeline = &cached.pipelines[idx];
            pipeline.ticket_run.is_some() && pipeline.role_of(session_id, tab_id).is_some()
        })
    })
    .unwrap_or(false)
}

/// As [`takes_part`], for a run that waits for what the tab reports. One on
/// standby waits for nothing, so the turn still counts for whoever else does.
pub fn is_waited_on(session_id: &str, tab_id: &str) -> bool {
    with_cached(|cached| {
        cached.by_session.get(session_id).is_some_and(|&idx| {
            let pipeline = &cached.pipelines[idx];
            !pipeline.standby && pipeline.role_of(session_id, tab_id).is_some()
        })
    })
    .unwrap_or(false)
}

/// Reviewers never own issue work, including after their pipeline stops.
pub fn reviewer_sessions() -> Result<HashSet<String>> {
    with_cached(|cached| cached.reviewers.iter().cloned().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disk_reads() -> u64 {
        TEST_DISK_READS.with(|reads| reads.get())
    }

    fn reset_disk_reads() {
        TEST_DISK_READS.with(|reads| reads.set(0));
    }

    fn sample_pipeline(id: &str, author_session: &str, reviewer_session: Option<&str>) -> Pipeline {
        let reviewer = reviewer_session.map(|sid| serde_json::json!({ "sessionId": sid, "tabId": "t-rev" }));
        serde_json::from_value(serde_json::json!({
            "id": id,
            "projectPath": "/workspace/repo",
            "branch": format!("raccoon/{id}"),
            "author": { "sessionId": author_session, "tabId": "t1" },
            "reviewer": reviewer,
            "stage": "work",
            "state": "working",
            "maxRounds": 3,
            "events": [],
            "created": "2026-10-18T00:00:00Z",
            "modified": "2026-10-18T00:00:00Z"
        }))
        .unwrap()
    }

    #[test]
    fn cache_serves_reads_from_memory_and_avoids_double_read_on_write() {
        let _home = crate::store::temp_home();
        reset_disk_reads();

        // Missing file: zero disk parses across every lookup.
        assert!(list().unwrap().is_empty());
        assert!(for_session("missing").unwrap().is_none());
        assert!(!takes_part("missing", "t1"));
        assert!(!is_waited_on("missing", "t1"));
        assert!(!works_on_a_ticket("missing", "t1"));
        assert!(reviewer_sessions().unwrap().is_empty());
        assert_eq!(disk_reads(), 0);

        // Insert + switch + commit all keep the cache warm without re-reading disk.
        let mut p1 = sample_pipeline("p1", "sess-1", None);
        p1.standby = true;
        insert(&p1).unwrap();
        assert_eq!(disk_reads(), 0);
        assert!(takes_part("sess-1", "t1"));
        assert!(!is_waited_on("sess-1", "t1"));
        assert_eq!(tab_participation("sess-1", "t1"), (true, false));
        assert_eq!(tab_participation("unrelated", "t1"), (false, false));

        // Wake p1 so trim_standby keeps it when p2 is inserted for the same session.
        set_switches("p1", |p| p.stand_up()).unwrap();
        assert!(is_waited_on("sess-1", "t1"));

        // Newer pipeline for the same session wins in for_session / by_session.
        let mut p2 = sample_pipeline("p2", "sess-1", Some("rev-2"));
        p2.ticket_run = Some(serde_json::from_value(serde_json::json!({
            "automationId": "a1",
            "runId": "r1"
        })).unwrap());
        insert(&p2).unwrap();
        assert_eq!(for_session("sess-1").unwrap().unwrap().id, "p2");
        assert!(is_waited_on("sess-1", "t1"));
        assert!(takes_part("rev-2", "t-rev"));
        assert!(works_on_a_ticket("sess-1", "t1"));
        assert_eq!(tab_participation("sess-1", "t1"), (true, true));
        assert_eq!(get("p1").unwrap().id, "p1");
        assert_eq!(get("p2").unwrap().id, "p2");

        // Switch mutation and commit never perform a redundant disk read.
        set_switches("p2", |p| p.auto_merge = true).unwrap();
        let mut working = get("p2").unwrap();
        working.note = Some("updated".into());
        assert!(commit(&mut working).unwrap());
        assert_eq!(get("p2").unwrap().note.as_deref(), Some("updated"));
        assert!(reviewer_sessions().unwrap().contains("rev-2"));
        assert_eq!(disk_reads(), 0, "warm writes and reads should not re-parse from disk");
    }

    #[test]
    fn external_disk_modification_deletion_and_corruption_invalidate_cache() {
        let _home = crate::store::temp_home();
        insert(&sample_pipeline("p1", "sess-1", Some("rev-1"))).unwrap();
        reset_disk_reads();
        assert!(takes_part("sess-1", "t1"));
        assert_eq!(disk_reads(), 0);

        // Simulate an external writer updating issue-pipelines.json atomically on disk.
        let path = file_path().unwrap();
        let mut external = sample_pipeline("p1", "sess-1", None);
        external.standby = true;
        let replacement = sample_pipeline("p2", "sess-2", Some("rev-2"));
        crate::store::write_json(
            &path,
            &PipelineFile {
                pipelines: vec![external, replacement],
                reviewers: BTreeSet::from(["rev-1".into(), "rev-2".into()]),
            },
        )
        .unwrap();

        assert!(!is_waited_on("sess-1", "t1"), "external edit must invalidate cached standby state");
        assert!(takes_part("sess-2", "t1"), "external edit must populate new session index");
        assert_eq!(disk_reads(), 1, "external edit triggers exactly one reload");
        assert_eq!(get("p2").unwrap().id, "p2");
        assert_eq!(disk_reads(), 1, "subsequent reads hit the refreshed cache");

        // Corrupt JSON surfaces as an error without poisoning the cache.
        std::fs::write(&path, "{not valid json").unwrap();
        assert!(list().is_err());
        assert!(get("p1").is_err());
        assert!(for_session("sess-1").is_err());
        assert!(!takes_part("sess-1", "t1"));
        assert!(!is_waited_on("sess-1", "t1"));
        assert!(!works_on_a_ticket("sess-1", "t1"));

        // Removing the file returns cleanly to an empty store.
        std::fs::remove_file(&path).unwrap();
        assert!(list().unwrap().is_empty());
        assert!(!takes_part("sess-1", "t1"));
        assert!(reviewer_sessions().unwrap().is_empty());
    }

    #[test]
    fn concurrent_reads_and_writes_stay_consistent() {
        let _home = crate::store::temp_home();
        for i in 0..20 {
            insert(&sample_pipeline(&format!("p-{i}"), &format!("sess-{i}"), None)).unwrap();
        }
        let writer = std::thread::spawn(|| {
            for i in 0..20 {
                set_switches(&format!("p-{i}"), |p| p.auto_merge = true).unwrap();
            }
        });
        let readers: Vec<_> = (0..4)
            .map(|_| {
                std::thread::spawn(|| {
                    for round in 0..50 {
                        let idx = round % 20;
                        assert!(takes_part(&format!("sess-{idx}"), "t1"));
                        assert!(!takes_part("unrelated", "t1"));
                        assert_eq!(list().unwrap().len(), 20);
                    }
                })
            })
            .collect();
        writer.join().unwrap();
        for reader in readers {
            reader.join().unwrap();
        }
        for i in 0..20 {
            assert!(get(&format!("p-{i}")).unwrap().auto_merge);
        }
    }
}
