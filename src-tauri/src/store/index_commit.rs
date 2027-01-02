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

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};

use super::{
    save_file_at, snapshot_session_reset_logs, transaction, unsaved, working_copy_at, workspace_ports, Base, ClosedTab, Dirty, IndexFile, PortsIndex,
    SessionEntry,
};

/// How long changes may keep joining one commit. Without an end, a stream of
/// them would hold the lock, and the first caller, for as long as it lasted.
const LONGEST_COMMIT: Duration = Duration::from_millis(25);

/// What became of a commit, for those who wait for it.
type Outcome = Mutex<Option<std::result::Result<(), Arc<str>>>>;

/// A commit that changes can still join.
struct Commit {
    /// The lock every process takes to write the index. Released by dropping it.
    _lock: File,
    file: IndexFile,
    base: Base,
    /// What of `file` is not on the disk yet.
    dirty: Dirty,
    /// How many callers have a change in `file` that is not on the disk yet.
    changes: usize,
    /// The last kept change ([`unsaved`]) that is in `file`.
    kept: u64,
    since: Instant,
    outcome: Arc<Outcome>,
}

impl Commit {
    fn begin(path: &Path, lock: &Path, deadline: Instant) -> Result<Self> {
        let lock = transaction::write_lock_until(lock, deadline)?;
        let (file, base) = working_copy_at(path)?;
        Ok(Self { _lock: lock, file, base, dirty: Dirty::default(), changes: 0, kept: 0, since: Instant::now(), outcome: Arc::default() })
    }

    /// Save, let go of the lock and say what became of it.
    fn finish(self, path: &Path) {
        let Self { _lock, file, base, dirty, kept, outcome, .. } = self;
        // Nothing changed, or every change failed: the file stays as it is.
        let saved = if dirty.any() { save_file_at(path, file, base, dirty).map_err(|error| format!("{error:#}")) } else { Ok(()) };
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
    run(path, lock, timeout, |_| Ok(Ok(())))
}

/// Apply `change` to the whole index. All of it is written out again, and all
/// of it is copied to go back to when others share the commit, so what happens
/// often goes through [`edit`].
pub(super) fn whole<R>(path: &Path, lock: &Path, timeout: Duration, change: impl FnOnce(&mut IndexFile) -> Result<R>) -> Result<R> {
    run(path, lock, timeout, |commit| {
        // The first change needs no copy to go back to: with nothing else in
        // it, a commit whose change failed is thrown away.
        let before = (commit.changes > 0).then(|| commit.file.clone());
        let places = (!commit.file.workspace_ports.is_empty()).then(|| workspace_ports::locations(&commit.file.sessions));
        let result = catch_unwind(AssertUnwindSafe(|| {
            let result = change(&mut commit.file)?;
            if let Some(places) = places { workspace_ports::relocate(&mut commit.file, &places); }
            Ok(result)
        }));
        if matches!(result, Ok(Ok(_))) {
            commit.dirty = Dirty::all();
        } else if let Some(before) = before {
            commit.file = before;
        }
        result
    })
}

/// The index as a change to some of it sees it. What it hands out to change is
/// what gets written, and what is put back when the change fails.
pub(super) struct Edit<'a> {
    file: &'a mut IndexFile,
    dirty: &'a mut Dirty,
    base: &'a Base,
    /// The sessions handed out, as they were.
    sessions: BTreeMap<usize, SessionEntry>,
    /// Everything beside the sessions, as it was, when others share the commit.
    rest: Option<IndexFile>,
    shared: bool,
    took_rest: bool,
    took_closed: bool,
    ports: Option<PortsIndex>,
}

impl<'a> Edit<'a> {
    fn new(commit: &'a mut Commit) -> Self {
        let Commit { file, dirty, base, changes, .. } = commit;
        Self { file, dirty, base, sessions: BTreeMap::new(), rest: None, shared: *changes > 0, took_rest: false, took_closed: false, ports: None }
    }

    pub(super) fn file(&self) -> &IndexFile { self.file }

    pub(super) fn sessions(&self) -> &[SessionEntry] { &self.file.sessions }

    /// Where the session with this id is.
    pub(super) fn position(&self, id: &str) -> Option<usize> {
        // No session has moved unless all of them may have.
        match self.base.snapshot.as_ref().filter(|_| !self.dirty.all) {
            Some(known) => known.by_id.get(id).copied(),
            None => self.file.sessions.iter().position(|session| session.id == id),
        }
    }

    /// A session, to change. Its id has to stay what it is.
    pub(super) fn session(&mut self, at: usize) -> &mut SessionEntry {
        let session = &mut self.file.sessions[at];
        self.sessions.entry(at).or_insert_with(|| session.clone());
        session
    }

    pub(super) fn session_by_id(&mut self, id: &str) -> Option<&mut SessionEntry> {
        self.position(id).map(|at| self.session(at))
    }

    /// What the file holds beside its sessions, to change. The sessions are
    /// there to be read, the closed tabs have [`Self::closed_tabs`] and the
    /// port blocks [`Self::port_blocks`].
    pub(super) fn rest(&mut self) -> &mut IndexFile {
        if self.shared && !self.took_rest {
            let sessions = std::mem::take(&mut self.file.sessions);
            self.rest = Some(self.file.clone());
            self.file.sessions = sessions;
        }
        self.took_rest = true;
        self.file
    }

    pub(super) fn closed_tabs(&mut self) -> &mut Vec<ClosedTab> {
        self.took_closed = true;
        &mut self.rest().closed_tabs
    }

    /// The lookup of port blocks that fits the file, when it was built before.
    pub(super) fn ports_index(&self) -> Option<Arc<OnceLock<workspace_ports::WorkspacePortsIndex>>> {
        if self.dirty.all { return None; }
        match &self.dirty.ports {
            PortsIndex::Same => self.base.snapshot.as_ref().map(|known| Arc::clone(&known.ports_index)),
            PortsIndex::New(index) => Some(Arc::clone(index)),
            PortsIndex::Gone => None,
        }
    }

    /// Set the port blocks, and the lookup that fits them from here on.
    pub(super) fn port_blocks(&mut self, blocks: BTreeMap<String, u16>, index: workspace_ports::WorkspacePortsIndex) {
        self.rest().workspace_ports = blocks;
        self.ports = Some(PortsIndex::New(Arc::new(OnceLock::from(index))));
    }

    /// Say in the commit what was changed.
    fn keep(&mut self) {
        for (at, before) in std::mem::take(&mut self.sessions) {
            if self.file.sessions[at] == before { continue; }
            self.dirty.sessions.insert(at);
            let session = &self.file.sessions[at];
            self.dirty.logs |= snapshot_session_reset_logs(session) != snapshot_session_reset_logs(&before);
            // Nobody does this. Were it done, no lookup by id would fit any more.
            self.dirty.all |= session.id != before.id;
            if session.cwd != before.cwd {
                let file = self.rest();
                workspace_ports::relocate_single(file, &before.cwd, at);
                self.ports = Some(PortsIndex::Gone);
            }
        }
        self.dirty.rest |= self.took_rest;
        self.dirty.logs |= self.took_closed;
        if let Some(ports) = self.ports.take() { self.dirty.ports = ports; }
    }

    fn undo(&mut self) {
        for (at, before) in std::mem::take(&mut self.sessions) { self.file.sessions[at] = before; }
        if let Some(mut rest) = self.rest.take() {
            rest.sessions = std::mem::take(&mut self.file.sessions);
            *self.file = rest;
        }
    }
}

/// Apply `change` to what it asks for. When that is nothing, or stays as it
/// was, nothing is saved for it.
pub(super) fn edit<R>(path: &Path, lock: &Path, timeout: Duration, change: impl FnOnce(&mut Edit) -> Result<R>) -> Result<R> {
    run(path, lock, timeout, |commit| {
        let mut edit = Edit::new(commit);
        let result = catch_unwind(AssertUnwindSafe(|| {
            let result = change(&mut edit)?;
            edit.keep();
            Ok(result)
        }));
        if !matches!(result, Ok(Ok(_))) { edit.undo(); }
        result
    })
}

/// Apply `change` to one session, or say `None` when there is no such session.
pub(super) fn one<R>(path: &Path, lock: &Path, timeout: Duration, id: &str, change: impl FnOnce(&mut SessionEntry) -> Result<R>) -> Result<Option<R>> {
    edit(path, lock, timeout, |edit| edit.session_by_id(id).map(change).transpose())
}

/// How long a change that is made waits to hear that it is saved.
const SAVED_WITHIN: Duration = if cfg!(test) { Duration::from_secs(5) } else { Duration::from_secs(30) };

/// Run `change` in the open commit, or in a new one, and return once it is on
/// the disk. `change` puts back what it did when it fails or panics.
fn run<R>(path: &Path, lock: &Path, timeout: Duration, change: impl FnOnce(&mut Commit) -> std::thread::Result<Result<R>>) -> Result<R> {
    let deadline = Instant::now() + timeout;
    let _nested = transaction::enter()?;
    let queue = queue(path);
    let mut turn = Turn::take(&queue, deadline)?;
    if turn.commit.is_none() { turn.commit = Some(Commit::begin(path, lock, deadline)?); }
    let commit = turn.commit.as_mut().expect("there is one: it was begun above");
    let since = commit.kept;
    let mut edit = Edit::new(commit);
    let kept = unsaved::absorb(path, &mut edit, since);
    edit.keep();
    if kept != since {
        commit.kept = kept;
        commit.changes += 1;
    }
    let result = change(commit);
    if matches!(result, Ok(Ok(_))) && commit.dirty.any() { commit.changes += 1; }
    #[cfg(test)]
    if let Some(hook) = super::TEST_BEFORE_SAVE.with(|hook| hook.borrow_mut().take()) { hook(); }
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
    result
}

#[cfg(test)]
#[path = "index_commit_tests.rs"]
mod tests;
