//! Many changes to the index, one save.
//!
//! The index is one file, and every change to a session has to be on the disk
//! before the change is reported as made. Saving it once per change makes
//! fifty agents that finish together wait for fifty rewrites of every
//! session. So the changes that arrive while a save is due share it: each runs
//! alone, in turn, on the same working copy, and the last one in saves for all
//! of them. A caller still returns only after its change is on the disk, and
//! still sees every change made before its own.
//!
//! What a change may rely on is what it could before:
//! - The cross-process lock is held from the first change of a commit to its
//!   save. Other processes, older versions among them, see whole commits.
//! - A change that fails or panics leaves nothing behind, and takes nothing
//!   from the others in its commit.
//! - When the save fails, every change in it fails, and none of it is made.
//! - One exception: a caller that hears nothing of its save for 30 seconds gets
//!   an error that says so, and its change may still be saved after that. That
//!   takes a disk that stands still, or a change that broke the rule below.
//!
//! What it may not do: take a lock that a caller holds while it waits here,
//! such as a tab's runtime. That caller waits for the save, and the save for
//! this change. And a change that reads the index through `load` or `get`
//! instead of what it is given misses those made before it in the same commit.

use std::collections::HashMap;
use std::fs::File;
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};

use super::{load_for_update_at, snapshot_session_reset_logs, transaction, unsaved, workspace_ports, IndexFile, OpenIndex, SerializeDelta, SessionEntry, Touched};

/// How long changes may keep joining one commit. Without an end, a stream of
/// them would hold the lock, and the first caller, for as long as it lasted.
const LONGEST_COMMIT: Duration = Duration::from_millis(25);

/// What became of a commit, for those who wait for it.
type Outcome = Mutex<Option<std::result::Result<(), Arc<str>>>>;

/// A commit that changes can still join.
struct Commit {
    /// The lock every process takes to write the index. Released by dropping it.
    _lock: File,
    open: OpenIndex,
    /// Changes in `open` that are not on the disk yet.
    changes: usize,
    /// The last kept change ([`unsaved`]) that is in `open`.
    kept: u64,
    since: Instant,
    outcome: Arc<Outcome>,
}

impl Commit {
    fn begin(path: &Path, lock: &Path, deadline: Instant) -> Result<Self> {
        let lock = transaction::write_lock_until(lock, deadline)?;
        let open = load_for_update_at(path)?;
        Ok(Self { _lock: lock, open, changes: 0, kept: 0, since: Instant::now(), outcome: Arc::default() })
    }

    /// Save, let go of the lock and say what became of it.
    fn finish(self, path: &Path) {
        let Self { _lock, open, changes, kept, outcome, .. } = self;
        // Nothing changed, or every change failed: the file stays as it is.
        let saved = if changes == 0 { Ok(()) } else { open.save_at(path).map_err(|error| format!("{error:#}")) };
        // Before the lock is let go of: the next commit must not take in again
        // what this one saved, over what someone else changed since.
        match &saved {
            Ok(()) => unsaved::saved(path, kept),
            Err(problem) => unsaved::failed(path, problem),
        }
        settle(&outcome, saved.map_err(Arc::from));
    }
}

fn settle(outcome: &Outcome, saved: std::result::Result<(), Arc<str>>) {
    *outcome.lock().unwrap_or_else(|e| e.into_inner()) = Some(saved);
}

#[derive(Default)]
struct State {
    /// Someone runs a change or saves.
    running: bool,
    /// Callers that wait for their turn. An unsaved commit is left open only
    /// while there is one: the last of them saves it.
    waiting: usize,
    commit: Option<Commit>,
}

/// Where the changes to one index meet.
#[derive(Default)]
struct Queue {
    state: Mutex<State>,
    turn: Condvar,
    settled: Condvar,
}

impl Queue {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// One queue for each index file: there is one, but a test has one per home.
static QUEUES: LazyLock<Mutex<HashMap<PathBuf, Arc<Queue>>>> = LazyLock::new(Default::default);

fn queue(path: &Path) -> Arc<Queue> {
    let mut queues = QUEUES.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(queues.entry(path.to_path_buf()).or_default())
}

/// This caller's turn: nobody else changes or saves until it is dropped.
struct Turn<'a> {
    queue: &'a Queue,
    commit: Option<Commit>,
    /// The next one may already have its turn: this one touches nothing more.
    over: bool,
}

impl<'a> Turn<'a> {
    fn take(queue: &'a Queue, deadline: Instant) -> Result<Self> {
        let mut state = queue.state();
        state.waiting += 1;
        // A turn that is free is taken even after the deadline: the one before
        // may have left its commit to this caller.
        while state.running {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                state.waiting -= 1;
                bail!("timed out waiting for the store transaction lock; no changes were written");
            }
            state = queue.turn.wait_timeout(state, left).unwrap_or_else(|e| e.into_inner()).0;
        }
        state.waiting -= 1;
        state.running = true;
        let commit = state.commit.take();
        Ok(Self { queue, commit, over: false })
    }

    /// Leave the commit to whoever waits, or save it.
    fn end(mut self, path: &Path) {
        if let Some(commit) = self.commit.take() {
            let mut state = self.queue.state();
            if state.waiting > 0 && commit.since.elapsed() < LONGEST_COMMIT {
                // In one step with letting go of the turn. In between, the one
                // it is left to could give up waiting, and nobody would save it.
                state.commit = Some(commit);
                state.running = false;
                self.over = true;
                self.queue.turn.notify_one();
            } else {
                drop(state);
                self.commit = Some(commit);
                self.save(path);
            }
        }
    }

    fn save(&mut self, path: &Path) {
        let Some(commit) = self.commit.take() else { return };
        let outcome = Arc::clone(&commit.outcome);
        // A panic here would leave everyone who joined waiting for good.
        if let Err(panic) = catch_unwind(AssertUnwindSafe(|| commit.finish(path))) {
            settle(&outcome, Err("saving the sessions stopped unexpectedly".into()));
            resume_unwind(panic);
        }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        if self.over { return; }
        // Still here only when something panicked outside a change.
        if let Some(commit) = self.commit.take() {
            settle(&commit.outcome, Err("changing the sessions stopped unexpectedly".into()));
        }
        self.queue.state().running = false;
        self.queue.turn.notify_one();
        self.queue.settled.notify_all();
    }
}

/// Save the changes that are kept, and nothing else.
pub(super) fn kept_only(path: &Path, lock: &Path, timeout: Duration) -> Result<()> {
    run(path, lock, timeout, |_| Ok(Ok(Change::Nothing(()))))
}

/// What a change did.
enum Change<R> { Something(R), Nothing(R) }

/// Apply `change` to the whole index.
pub(super) fn whole<R>(path: &Path, lock: &Path, timeout: Duration, change: impl FnOnce(&mut IndexFile) -> Result<R>) -> Result<R> {
    part(path, lock, timeout, |open| {
        let places = (!open.file.workspace_ports.is_empty()).then(|| workspace_ports::locations(&open.file.sessions));
        let result = change(&mut open.file)?;
        if let Some(places) = places { workspace_ports::relocate(&mut open.file, &places); }
        Ok((result, Touched { delta: SerializeDelta::Full, ports: None, reset_logs: true }))
    })
}

/// Apply a change that says what it touched, so that only that is written out
/// anew. When that is nothing, nothing is saved for it.
pub(super) fn part<R>(path: &Path, lock: &Path, timeout: Duration, change: impl FnOnce(&mut OpenIndex) -> Result<(R, Touched)>) -> Result<R> {
    run(path, lock, timeout, |commit| {
        // The first change needs no copy to go back to: with nothing else in
        // it, a commit whose change failed is thrown away.
        let before = (commit.changes > 0).then(|| commit.open.file.clone());
        match catch_unwind(AssertUnwindSafe(|| change(&mut commit.open))) {
            Ok(Ok((result, touched))) => {
                if matches!(&touched.delta, SerializeDelta::Sessions(at) if at.is_empty()) { return Ok(Ok(Change::Nothing(result))); }
                commit.open.touch(touched);
                Ok(Ok(Change::Something(result)))
            }
            failed => {
                if let Some(before) = before { commit.open.file = before; }
                Ok(Err(failed?.err().expect("the change that went well is above")))
            }
        }
    })
}

/// Apply `change` to one session, or say `None` when there is no such session.
/// Only that session is copied to go back to: this is what happens often.
pub(super) fn one<R>(path: &Path, lock: &Path, timeout: Duration, id: &str, change: impl FnOnce(&mut SessionEntry) -> Result<R>) -> Result<Option<R>> {
    let changed = run(path, lock, timeout, |commit| {
        let open = &mut commit.open;
        let Some(at) = open.index_of(id) else { return Ok(Err(None)) };
        let session = &mut open.file.sessions[at];
        let before = session.clone();
        let result = catch_unwind(AssertUnwindSafe(|| change(session)));
        if !matches!(result, Ok(Ok(_))) {
            *session = before;
            return result.map(|result| result.map(Change::Something).map_err(Some));
        }
        let reset_logs = snapshot_session_reset_logs(session) != snapshot_session_reset_logs(&before);
        let (renamed, moved) = (session.id != before.id, session.cwd != before.cwd);
        if moved { workspace_ports::relocate_single(&mut open.file, &before.cwd, at); }
        open.touch(Touched {
            delta: if renamed { SerializeDelta::Full } else if moved { SerializeDelta::SessionsAndTail(vec![at]) } else { SerializeDelta::Sessions(vec![at]) },
            // Looked up anew: this session's folder is another one now.
            ports: moved.then(Default::default),
            reset_logs: reset_logs || renamed,
        });
        result.map(|result| result.map(Change::Something).map_err(Some))
    });
    match changed {
        Ok(result) => Ok(Some(result)),
        Err(None) => Ok(None),
        Err(Some(error)) => Err(error),
    }
}

/// How long a change that is made waits to hear that it is saved.
const SAVED_WITHIN: Duration = if cfg!(test) { Duration::from_secs(5) } else { Duration::from_secs(30) };

/// Run `change` in the open commit, or in a new one, and return once it is on
/// the disk. `change` puts back what it did when it fails or panics.
fn run<R, E: From<anyhow::Error>>(
    path: &Path,
    lock: &Path,
    timeout: Duration,
    change: impl FnOnce(&mut Commit) -> std::thread::Result<std::result::Result<Change<R>, E>>,
) -> std::result::Result<R, E> {
    let deadline = Instant::now() + timeout;
    let _nested = transaction::enter()?;
    let queue = queue(path);
    let mut turn = Turn::take(&queue, deadline)?;
    if turn.commit.is_none() { turn.commit = Some(Commit::begin(path, lock, deadline)?); }
    let commit = turn.commit.as_mut().expect("there is one: it was begun above");
    let kept = unsaved::absorb(path, &mut commit.open, commit.kept);
    if kept != commit.kept {
        commit.kept = kept;
        commit.changes += 1;
    }
    let result = change(commit);
    if matches!(result, Ok(Ok(Change::Something(_)))) { commit.changes += 1; }
    // With nothing in it, there is no save to wait for. With something, even
    // "there is no such session" may rest on a change that is not saved yet.
    let outcome = (commit.changes > 0).then(|| Arc::clone(&commit.outcome));
    if outcome.is_none() { turn.commit = None; }
    turn.end(path);
    // Not `deadline`: the change is made, and giving up now would leave it
    // unknown whether it was saved.
    let patience = Instant::now() + SAVED_WITHIN;
    let saved = outcome.map_or(Ok(()), |outcome| {
        let mut state = queue.state();
        loop {
            if let Some(saved) = outcome.lock().unwrap_or_else(|e| e.into_inner()).clone() { return saved; }
            // Whoever came last is still making its change. That takes no time,
            // unless it waits for something this caller holds: then this error
            // is what lets both go on.
            let left = patience.saturating_duration_since(Instant::now());
            if left.is_zero() { return Err("a session change is still being saved; whether it was is not known yet".into()); }
            state = queue.settled.wait_timeout(state, left).unwrap_or_else(|e| e.into_inner()).0;
        }
    });
    let result = match result {
        Ok(result) => result,
        Err(panic) => resume_unwind(panic),
    };
    saved.map_err(|error| anyhow!("{error}"))?;
    result.map(|(Change::Something(result) | Change::Nothing(result))| result)
}

#[cfg(test)]
#[path = "index_commit_tests.rs"]
mod tests;
