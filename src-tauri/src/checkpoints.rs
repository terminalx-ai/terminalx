//! Durable turn checkpoints, review decisions and one-shot revert context.
use crate::{
    events::Payload,
    git::{self, checkpoints::{self as trees, bytes::Snapshot}},
    store::{self, index},
};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Mutex,
};

// Sends may publish checkpoint events, so this is separate from the store lock.
type SendLocks = Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<()>>>>;
static SEND_LOCKS: std::sync::LazyLock<SendLocks> = std::sync::LazyLock::new(Mutex::default);
pub fn send_lock(session: &str, tab: &str) -> std::sync::Arc<Mutex<()>> {
    SEND_LOCKS.lock().unwrap().entry(format!("{session}/{tab}")).or_default().clone()
}
pub(crate) fn workspace_locked<T>(cwd: &str, f: impl FnOnce() -> Result<T>) -> Result<T> {
    use sha2::{Digest, Sha256};
    // The desktop and runtime must share a lock, including different sessions
    // in one checkout, without making unrelated workspaces wait for a snapshot.
    let workspace = root(cwd).unwrap_or_else(|_| cwd.to_string());
    let key = format!("{:x}", Sha256::digest(workspace.as_bytes()));
    store::transaction::run(&store::root()?.join(format!("checkpoints-{key}.lock")), std::time::Duration::from_secs(30), f)
}
fn locked<T>(session: &str, f: impl FnOnce() -> Result<T>) -> Result<T> {
    workspace_locked(&index::get(session)?.cwd, f)
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct State {
    #[serde(default)]
    repository: Option<String>,
    turns: Vec<Checkpoint>,
    #[serde(default)]
    notes: Vec<Note>,
    #[serde(default)]
    sent_notes: std::collections::BTreeMap<u64, Vec<Note>>,
    /// The files the last chat reset replaced, for its one level of Undo.
    #[serde(default)]
    reset: Option<ResetBackup>,
    /// The record that was here before could not be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    damaged: Option<Damaged>,
    /// Turns with an edge that could not be saved, by their sequence number.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    failed: std::collections::BTreeMap<u64, Edge>,
    /// Those of `failed` that a reset cut off, as [`Checkpoint::abandoned`].
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    failed_abandoned: BTreeSet<u64>,
    /// When this chat worked with no picture of it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    unpictured: Vec<Unpictured>,
}

/// Work whose beginning could not be saved: which files it changed is not
/// known, only when it was. The chats beside it must ask before an Undo.
#[derive(Clone, Serialize, Deserialize)]
struct Unpictured {
    /// As [`Damaged::cwd`].
    cwd: String,
    from: i64,
    /// Until that turn ended or the next picture was taken. None while it may still go on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    until: Option<i64>,
}

/// A record that could not be read, as a computer that stops can leave it: the
/// turns it held are not known any more, only that they were before `at`.
#[derive(Clone, Serialize, Deserialize)]
struct Damaged {
    at: i64,
    /// The checkout the chat was in. Empty when Git did not say, and then it
    /// may have been any.
    cwd: String,
    /// The damaged file still stands there; [`save`] sets it aside.
    #[serde(skip)]
    in_place: bool,
}

/// Whether something in the checkout `known`, empty where that is not known, may have been in `cwd`.
fn may_be_in(known: &str, cwd: &str) -> bool {
    known.is_empty() || known == cwd
}

/// Which of a turn's two snapshots could not be saved.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Edge {
    Start,
    End,
}

const LOST_RECORD: &str = "This turn can't be undone. Its undo record was damaged, probably when the computer stopped.";

impl Edge {
    fn reason(self) -> &'static str {
        match self {
            Self::Start => "This turn can't be undone. Its files couldn't be saved when it began.",
            Self::End => "This turn can't be undone. Its files couldn't be saved when it ended.",
        }
    }
}

impl State {
    /// In place of a record that cannot be read.
    fn damaged(cwd: String) -> Self {
        Self { damaged: Some(Damaged { at: chrono::Utc::now().timestamp_micros(), cwd, in_place: true }), ..Self::default() }
    }

    fn is_about(&self, cwd: &str) -> bool {
        self.turns.iter().any(|turn| turn.cwd == cwd)
            || self.damaged.as_ref().is_some_and(|damaged| may_be_in(&damaged.cwd, cwd))
            || self.unpictured.iter().any(|work| may_be_in(&work.cwd, cwd))
    }

    /// Whether a turn this record does not know the files of, or no longer
    /// knows, may have worked while `turn` did, or after it.
    fn lost_beside(&self, turn: &Checkpoint) -> bool {
        let reaches = |cwd: &str, until: Option<i64>| {
            may_be_in(cwd, &turn.cwd) && until.is_none_or(|until| turn.started_at.is_none_or(|began| began <= until))
        };
        self.damaged.as_ref().is_some_and(|damaged| reaches(&damaged.cwd, Some(damaged.at)))
            || self.unpictured.iter().any(|work| reaches(&work.cwd, work.until))
    }

    /// Work without a picture is over: its turn ended, or a picture was taken.
    fn pictured_again(&mut self, at: i64) {
        for work in self.unpictured.iter_mut().filter(|work| work.until.is_none()) {
            work.until = Some(at);
        }
    }

    /// Why the files as the turn up to `end_seq` left them are not known. The
    /// last turn that is known would be an earlier one, with older files.
    fn why_no_end(&self, end_seq: u64) -> Option<&'static str> {
        let known = self.turns.iter().rev().find(|turn| turn.seq <= end_seq && !turn.abandoned).map(|turn| turn.seq);
        let failed = self.failed.range(..=end_seq).rev().find(|(seq, _)| !self.failed_abandoned.contains(*seq));
        match failed {
            Some((seq, edge)) if known.is_none_or(|known| *seq > known) => Some(edge.reason()),
            _ if known.is_none() => self.why_unrecorded(end_seq),
            _ => None,
        }
    }

    /// Why nothing is kept for the turn `seq`, where that is known.
    fn why_unrecorded(&self, seq: u64) -> Option<&'static str> {
        if let Some(edge) = self.failed.get(&seq) {
            return Some(edge.reason());
        }
        let before_all = self.turns.iter().map(|turn| turn.seq).min().is_none_or(|first| seq < first);
        (self.damaged.is_some() && before_all).then_some(LOST_RECORD)
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Note {
    id: String,
    text: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    seq: u64,
    pub number: usize,
    cwd: String,
    start: String,
    index: Option<String>,
    end: Option<String>,
    end_index: Option<String>,
    pub reviewed: bool,
    pub undone: bool,
    pub files: Vec<git::ChangedFile>,
    #[serde(default)]
    started_at: Option<i64>,
    #[serde(default)]
    ended_at: Option<i64>,
    /// Retained even when a concurrent conversation is subsequently deleted.
    #[serde(default)]
    concurrent_paths: BTreeSet<String>,
    /// A concurrent turn had incomplete evidence; all of this turn's paths overlap.
    #[serde(default)]
    concurrent_unknown: bool,
    #[serde(default)]
    backup: Option<Backup>,
    #[serde(default)]
    pub restored: bool,
    #[serde(default)]
    pub backup_ref: Option<String>,
    #[serde(default)]
    pub unavailable_reason: Option<String>,
    /// Cut off by a chat reset: no longer part of the conversation, so its
    /// files are not this chat's own when a later reset plans what to restore.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    abandoned: bool,
    /// The exact bytes beside `start` and `end` (see [`Snapshot`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    start_kept: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    end_kept: Option<String>,
    /// Read, never saved: how many more turns in this checkout an unreviewed
    /// turn's Undo lasts, when that is few (see [`get`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in: Option<usize>,
    /// Read, never saved: nothing is kept for this turn, and
    /// `unavailable_reason` says why. Its files are not known here.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unrecorded: bool,
    /// Over without an end snapshot: the runtime it ran in ended under it, and
    /// nobody went on with it (see [`close_orphans`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    closed: bool,
}

/// Within how many turns of expiring an unreviewed turn's card says so.
const EXPIRY_WARNING_TURNS: usize = 5;
/// Upper bound on completed turns retained in a tab's `checkpoints-<tab>.json`
/// so long-lived tabs do not grow state files unboundedly (retention keeps 50 groups).
const MAX_STORED_TURNS: usize = 200;

fn prune_turns(state: &mut State) {
    while state.turns.len() > MAX_STORED_TURNS {
        let Some(oldest_completed) = state.turns.iter().position(|t| !t.open()) else {
            break;
        };
        state.turns.remove(oldest_completed);
    }
    while state.sent_notes.len() > MAX_STORED_TURNS {
        state.sent_notes.pop_first();
    }
    while state.failed.len() > MAX_STORED_TURNS {
        state.failed.pop_first();
    }
    let too_many = state.unpictured.len().saturating_sub(MAX_STORED_TURNS);
    state.unpictured.drain(..too_many);
}

impl Checkpoint {
    /// Whether the turn may still be running. Having no end snapshot does not
    /// say so by itself: see `closed`.
    fn open(&self) -> bool {
        self.end.is_none() && !self.closed
    }

    /// A turn of which nothing is kept, for its card to say why.
    fn unrecorded(seq: u64, reason: &str) -> Self {
        Self {
            seq, number: 0, cwd: String::new(), start: String::new(), index: None, end: None, end_index: None,
            reviewed: false, undone: false, files: Vec::new(), started_at: None, ended_at: None,
            concurrent_paths: BTreeSet::new(), concurrent_unknown: false, backup: None, restored: false, backup_ref: None,
            unavailable_reason: Some(reason.into()), abandoned: false, start_kept: None, end_kept: None, expires_in: None,
            unrecorded: true, closed: false,
        }
    }

    fn start_snapshot(&self) -> Snapshot {
        Snapshot::new(self.start.clone(), self.start_kept.clone())
    }

    fn end_snapshot(&self) -> Option<Snapshot> {
        self.end.clone().map(|end| Snapshot::new(end, self.end_kept.clone()))
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Backup {
    tree: String,
    index: String,
    note_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kept: Option<String>,
}

pub struct Completed {
    pub seq: u64,
    pub base: String,
    pub head: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoResult {
    pub overlap: Vec<String>,
    pub token: String,
    pub undone: bool,
    pub backup_ref: Option<String>,
}

fn file(session: &str, tab: &str) -> Result<PathBuf> {
    trees::reference(session, tab, "start")?;
    Ok(store::root()?.join("sessions").join(session).join(format!("checkpoints-{tab}.json")))
}
/// A tab's record. One that cannot be read counts as lost, and is no error: an
/// error here would stop every message to the chat. Reading changes nothing;
/// the file is set aside when the record is next saved.
fn load(session: &str, tab: &str) -> Result<State> {
    match std::fs::read(file(session, tab)?) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            log::warn!("the undo record of tab {tab} cannot be read: {error}");
            State::damaged(index::get(session).and_then(|entry| root(&entry.cwd)).unwrap_or_default())
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
        Err(e) => Err(e.into()),
    }
}
const META_CACHE_CAP: usize = 16_384;
const STATE_CACHE_CAP: usize = 1_024;
const STORE_INDEX_CAP: usize = 8;

#[cfg(test)]
thread_local! {
    static TEST_JSON_PARSES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    static TEST_DIR_READS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Bounded LRU map backed by a hash table plus monotonic access-tick order.
/// Evicts only the single oldest entry at capacity so crossing the cap never
/// triggers a full-cache wipe cliff.
struct LruMap<K, V> {
    cap: usize,
    tick: u64,
    map: std::collections::HashMap<K, (V, u64)>,
    order: BTreeMap<u64, K>,
}

impl<K: Eq + std::hash::Hash + Clone, V> LruMap<K, V> {
    fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(1),
            tick: 0,
            map: std::collections::HashMap::new(),
            order: BTreeMap::new(),
        }
    }

    fn next_tick(&mut self) -> u64 {
        self.tick = self.tick.wrapping_add(1);
        if self.tick == 0 {
            self.recompact_ticks();
            self.tick = (self.order.len() as u64) + 1;
        }
        self.tick
    }

    fn recompact_ticks(&mut self) {
        let keys: Vec<K> = self.order.values().cloned().collect();
        self.order.clear();
        for (idx, key) in keys.into_iter().enumerate() {
            let tick = (idx as u64) + 1;
            if let Some((_, entry_tick)) = self.map.get_mut(&key) {
                *entry_tick = tick;
                self.order.insert(tick, key);
            }
        }
    }

    fn get_mut(&mut self, key: &K) -> Option<&mut V> {
        let old_tick = self.map.get(key)?.1;
        let new_tick = self.next_tick();
        self.order.remove(&old_tick);
        self.order.insert(new_tick, key.clone());
        let entry = self.map.get_mut(key)?;
        entry.1 = new_tick;
        Some(&mut entry.0)
    }

    fn insert(&mut self, key: K, value: V) {
        let new_tick = self.next_tick();
        if let Some((existing, old_tick)) = self.map.get_mut(&key) {
            self.order.remove(old_tick);
            *existing = value;
            *old_tick = new_tick;
            self.order.insert(new_tick, key);
            return;
        }
        while self.map.len() >= self.cap {
            if let Some((_, victim)) = self.order.pop_first() {
                self.map.remove(&victim);
            } else {
                break;
            }
        }
        self.order.insert(new_tick, key.clone());
        self.map.insert(key, (value, new_tick));
    }

    fn remove(&mut self, key: &K) -> Option<V> {
        let (value, tick) = self.map.remove(key)?;
        self.order.remove(&tick);
        Some(value)
    }

    #[cfg(test)]
    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.tick = 0;
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.map.len()
    }
}

struct CachedCheckpoint {
    stamp: store::FileStamp,
    state: std::sync::Arc<State>,
}

#[derive(Clone)]
struct CachedFileMeta {
    stamp: store::FileStamp,
    kind: FileMetaKind,
}

#[derive(Clone)]
enum FileMetaKind {
    /// Summary extracted from a successfully parsed [`State`].
    Parsed {
        /// Deduplicated non-empty workspace paths referenced by `turns`, `damaged`, or `unpictured`.
        cwds: Vec<String>,
        /// True when `damaged` or `unpictured` has an empty wildcard `cwd` (matches every workspace).
        wildcard: bool,
    },
    /// Raw file scanned without JSON deserialization: guaranteed to contain no
    /// `"damaged"`, `"unpictured"`, `\u`, `\/`, or any workspace in `not_about`.
    /// Valid only when `!may_stand_in(session.cwd, cwd)`.
    SkippedNotAbout {
        not_about: BTreeSet<String>,
    },
}

impl FileMetaKind {
    fn from_state(state: &State) -> Self {
        let mut cwds: Vec<String> = Vec::new();
        let mut wildcard = false;
        for turn in &state.turns {
            if !turn.cwd.is_empty() && !cwds.iter().any(|existing| existing == &turn.cwd) {
                cwds.push(turn.cwd.clone());
            }
        }
        let mut push_cwd = |cwd: &str| {
            if cwd.is_empty() {
                wildcard = true;
            } else if !cwds.iter().any(|existing| existing == cwd) {
                cwds.push(cwd.to_string());
            }
        };
        if let Some(damaged) = &state.damaged {
            push_cwd(&damaged.cwd);
        }
        for work in &state.unpictured {
            push_cwd(&work.cwd);
        }
        Self::Parsed { cwds, wildcard }
    }

    fn is_about(&self, cwd: &str, session_may_stand_in: bool) -> Option<bool> {
        match self {
            Self::Parsed { cwds, wildcard } => Some(*wildcard || cwds.iter().any(|c| c == cwd)),
            Self::SkippedNotAbout { not_about } => {
                if !session_may_stand_in && not_about.contains(cwd) {
                    Some(false)
                } else {
                    None
                }
            }
        }
    }

    fn is_wildcard(&self) -> bool {
        matches!(self, Self::Parsed { wildcard: true, .. })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct IndexKey {
    stamp: Option<store::FileStamp>,
    revision: u64,
    wildcard_stamp: Option<store::FileStamp>,
}

struct IndexedSession {
    cwd: String,
    dir_stamp: Option<store::FileStamp>,
    tabs: Vec<String>,
    dir_scanned: bool,
}

struct WorkspaceIndex {
    /// Sessions whose `session.cwd` passed [`may_stand_in`] or whose checkpoints referenced `cwd`.
    candidate_sessions: BTreeSet<String>,
    /// Sessions whose `session.cwd` passed [`may_stand_in`] (used by [`retention_state`]).
    inside_candidates: BTreeSet<String>,
    /// Sessions added or whose `cwd` changed since this workspace was last synced.
    pending_sessions: BTreeSet<String>,
    synced_key: IndexKey,
}

#[derive(Default)]
struct StoreIndex {
    index_key: Option<IndexKey>,
    session_id_cwds: Vec<(String, String)>,
    sessions: std::collections::HashMap<String, IndexedSession>,
    wildcard_sessions: BTreeSet<String>,
    corrupt_sessions: BTreeSet<String>,
    workspaces: std::collections::HashMap<String, WorkspaceIndex>,
}

impl StoreIndex {
    fn sync_sessions(&mut self, key: IndexKey, entries: &[index::SessionEntry]) -> Result<()> {
        // Cross-process wildcard write invalidates workspace candidate lists so
        // every workspace rescans once and discovers the wildcard session.
        if self.index_key.is_some_and(|prev| prev.wildcard_stamp != key.wildcard_stamp) {
            self.workspaces.clear();
        }
        if self.index_key == Some(key) {
            return Ok(());
        }
        let same_id_cwds = self.index_key.is_some()
            && self.session_id_cwds.len() == entries.len()
            && self
                .session_id_cwds
                .iter()
                .zip(entries.iter())
                .all(|((id, cwd), s)| *id == s.id && *cwd == s.cwd);
        if same_id_cwds {
            self.index_key = Some(key);
            for ws in self.workspaces.values_mut() {
                if ws.pending_sessions.is_empty() {
                    ws.synced_key = key;
                }
            }
            return Ok(());
        }

        // Validate every session id before mutating the index, matching the original error behavior.
        for session in entries {
            trees::reference(&session.id, "validate", "start")?;
        }

        let live_ids: std::collections::HashSet<&str> = entries.iter().map(|s| s.id.as_str()).collect();
        let removed: Vec<String> = self
            .sessions
            .keys()
            .filter(|id| !live_ids.contains(id.as_str()))
            .cloned()
            .collect();
        for id in &removed {
            self.sessions.remove(id);
            self.wildcard_sessions.remove(id);
            self.corrupt_sessions.remove(id);
            for ws in self.workspaces.values_mut() {
                ws.candidate_sessions.remove(id);
                ws.inside_candidates.remove(id);
                ws.pending_sessions.remove(id);
            }
        }

        let mut changed_ids: Vec<String> = Vec::new();
        for session in entries {
            match self.sessions.get_mut(&session.id) {
                Some(existing) if existing.cwd == session.cwd => {}
                Some(existing) => {
                    existing.cwd = session.cwd.clone();
                    changed_ids.push(session.id.clone());
                }
                None => {
                    self.sessions.insert(
                        session.id.clone(),
                        IndexedSession {
                            cwd: session.cwd.clone(),
                            dir_stamp: None,
                            tabs: Vec::new(),
                            dir_scanned: false,
                        },
                    );
                    changed_ids.push(session.id.clone());
                }
            }
        }

        for id in &changed_ids {
            for ws in self.workspaces.values_mut() {
                ws.inside_candidates.remove(id);
                ws.pending_sessions.insert(id.clone());
            }
        }
        self.session_id_cwds = entries.iter().map(|s| (s.id.clone(), s.cwd.clone())).collect();
        self.index_key = Some(key);
        Ok(())
    }
}

struct CheckpointCache {
    meta: LruMap<PathBuf, CachedFileMeta>,
    states: LruMap<PathBuf, CachedCheckpoint>,
    stores: LruMap<PathBuf, StoreIndex>,
}

impl CheckpointCache {
    fn new() -> Self {
        Self {
            meta: LruMap::new(META_CACHE_CAP),
            states: LruMap::new(STATE_CACHE_CAP),
            stores: LruMap::new(STORE_INDEX_CAP),
        }
    }

    #[cfg(test)]
    fn clear(&mut self) {
        self.meta.clear();
        self.states.clear();
        self.stores.clear();
    }

    fn remove_path(&mut self, path: &PathBuf) {
        self.meta.remove(path);
        self.states.remove(path);
    }
}

static CHECKPOINT_CACHE: std::sync::LazyLock<std::sync::Mutex<CheckpointCache>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(CheckpointCache::new()));

fn wildcard_stamp_path(store_root: &Path) -> PathBuf {
    store_root.join("checkpoints-wildcard.stamp")
}

fn touch_wildcard_stamp(store_root: &Path) {
    static WILDCARD_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = WILDCARD_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let ts = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
    let payload = format!("{}:{ts}:{seq}", std::process::id());
    let _ = store::write_atomic_nosync(&wildcard_stamp_path(store_root), payload.as_bytes());
}

fn cache_put_checkpoint(store_root: &Path, session: &str, tab: &str, path: PathBuf, state: State) {
    let Ok(Some(stamp)) = store::file_stamp(&path) else {
        CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).remove_path(&path);
        return;
    };
    let meta_kind = FileMetaKind::from_state(&state);
    let wildcard_transition = if meta_kind.is_wildcard() {
        let stamp_path = wildcard_stamp_path(store_root);
        let prev = store::file_stamp(&stamp_path).ok().flatten();
        touch_wildcard_stamp(store_root);
        let next = store::file_stamp(&stamp_path).ok().flatten();
        Some((prev, next))
    } else {
        None
    };
    let state = std::sync::Arc::new(state);
    let mut cache = CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.meta.insert(path.clone(), CachedFileMeta { stamp, kind: meta_kind.clone() });
    cache.states.insert(path, CachedCheckpoint { stamp, state });
    if let Some(store_idx) = cache.stores.get_mut(&store_root.to_path_buf()) {
        if let Some(indexed) = store_idx.sessions.get_mut(session) {
            if !indexed.tabs.iter().any(|existing| existing == tab) {
                indexed.tabs.push(tab.to_string());
            }
            // Leave `dir_stamp` unchanged so any file another process created
            // in the same directory is still discovered on the next check.
        }
        if let FileMetaKind::Parsed { cwds, wildcard } = meta_kind {
            if wildcard {
                store_idx.wildcard_sessions.insert(session.to_string());
                if let Some((prev, next)) = wildcard_transition {
                    if let Some(key) = store_idx.index_key.as_mut() {
                        if key.wildcard_stamp == prev {
                            key.wildcard_stamp = next;
                            for ws in store_idx.workspaces.values_mut() {
                                ws.synced_key.wildcard_stamp = next;
                            }
                        }
                    }
                }
            }
            for cwd in cwds {
                if let Some(ws) = store_idx.workspaces.get_mut(&cwd) {
                    ws.candidate_sessions.insert(session.to_string());
                }
            }
        }
    }
}

fn save(session: &str, tab: &str, state: &State) -> Result<()> {
    let store_root = store::root()?;
    trees::reference(session, tab, "start")?;
    let path = store_root.join("sessions").join(session).join(format!("checkpoints-{tab}.json"));
    store::ensure_dir(path.parent().unwrap().to_path_buf())?;
    let mut state = state.clone();
    let mut aside = None;
    if let Some(damaged) = state.damaged.as_mut().filter(|damaged| damaged.in_place) {
        // Copied, not moved: with no file there, nobody would know any more that turns were lost.
        if is_damaged(&path)? {
            aside = Some(store::copy_corrupt_file(&path)?);
        }
        damaged.in_place = false;
    }
    if let Err(error) = store::write_json(&path, &state) {
        // The damaged one still stands and is copied again next time.
        if let Some(aside) = aside {
            let _ = std::fs::remove_file(aside);
        }
        return Err(error);
    }
    cache_put_checkpoint(&store_root, session, tab, path, state);
    Ok(())
}
/// Why a restore point that was made is not there any more.
const EXPIRED: &str = "This checkpoint has expired under the workspace retention limit.";

/// Whether the record at `path` cannot be read now.
fn is_damaged(path: &Path) -> Result<bool> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice::<State>(&bytes).is_err()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// Save another chat's record. A chat that has moved to another checkout
/// writes its own under that one's lock: one it has put in the place of a
/// damaged one since `state` was read is left alone.
fn save_beside(session: &str, tab: &str, state: &State) -> Result<()> {
    if state.damaged.as_ref().is_some_and(|damaged| damaged.in_place) && !is_damaged(&file(session, tab)?)? {
        return Ok(());
    }
    save(session, tab, state)
}
fn root(cwd: &str) -> Result<String> {
    Ok(crate::git::path_line(&git::run(Path::new(cwd), &["rev-parse", "--show-toplevel"])?).into())
}
fn root_and_common_dir(cwd: &str) -> Result<(String, String)> {
    let raw = git::run(Path::new(cwd), &["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])?;
    let mut lines = raw.split('\n');
    let top = crate::git::path_line(lines.next().context("missing checkout root")?).into();
    let common = crate::git::path_line(lines.next().context("missing git common dir")?).into();
    Ok((top, common))
}
fn index_tree(cwd: &Path) -> Result<String> {
    Ok(git::run(cwd, &[trees::refs::DURABLE_OBJECTS, &["write-tree"]].concat())?.trim().into())
}

fn file_paths(turn: &Checkpoint) -> BTreeSet<String> {
    turn.files
        .iter()
        .flat_map(|f| std::iter::once(f.path.clone()).chain(f.old_path.clone()))
        .collect()
}

/// Atomic state files include closed tabs; the index includes archived sessions.
fn workspace_states(cwd: &str) -> Result<Vec<(String, String, State)>> {
    Ok(workspace_states_and_inside_candidates(cwd)?.0)
}

struct SessionPlan {
    id: String,
    cwd: String,
    dir_stamp: Option<store::FileStamp>,
    tabs: Vec<String>,
    dir_scanned: bool,
    was_inside: bool,
    evaluate_inside: bool,
}

type WorkspaceStates = Vec<(String, String, State)>;
type InsideCandidates = Vec<(String, String)>;

enum FileCheck {
    HitAbout(std::sync::Arc<State>),
    HitNotAbout,
    Miss,
}

fn read_session_tabs(session_dir: &Path, session_id: &str) -> Result<(Option<store::FileStamp>, Vec<String>, bool)> {
    let stamp_before = store::file_stamp(session_dir)?;
    #[cfg(test)]
    TEST_DIR_READS.with(|count| count.set(count.get() + 1));
    let entries = match std::fs::read_dir(session_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let stamp_after = store::file_stamp(session_dir).ok().flatten();
            return Ok((None, Vec::new(), stamp_before.is_none() && stamp_after.is_none()));
        }
        Err(error) => return Err(error.into()),
    };
    let mut tabs = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(tab) = name.strip_prefix("checkpoints-").and_then(|n| n.strip_suffix(".json")) else {
            continue;
        };
        trees::reference(session_id, tab, "start")?;
        tabs.push(tab.to_string());
    }
    let stamp_after = store::file_stamp(session_dir).ok().flatten();
    let stable = stamp_before.is_some() && stamp_before == stamp_after;
    Ok((stamp_after, tabs, stable))
}

/// Fast pre-check matching the non-Git prefix of [`stands_in`].
/// Returns `false` only when `stands_in(candidate, cwd)` is guaranteed to return `Some(false)`.
fn may_stand_in(candidate: &str, cwd: &str) -> bool {
    let Ok(folder) = crate::paths::canonicalize(candidate) else {
        return false;
    };
    if !folder.starts_with(cwd) {
        return false;
    }
    let own = folder
        .ancestors()
        .take_while(|above| *above != Path::new(cwd))
        .find(|above| above.join(".git").exists());
    !own.is_some_and(is_repository_top)
}

fn contains_str(bytes: &[u8], text: Option<&str>, needle: &str) -> bool {
    match text {
        Some(s) => s.contains(needle),
        None => contains(bytes, needle.as_bytes()),
    }
}

fn workspace_states_and_inside_candidates(cwd: &str) -> Result<(WorkspaceStates, InsideCandidates)> {
    let store_root = store::root()?;
    let sessions_dir = store_root.join("sessions");
    let wildcard_stamp = store::file_stamp(&wildcard_stamp_path(&store_root)).ok().flatten();

    let (current_key, full_scan, plan, existing_inside) = index::with_cached_sessions(|_index_path, index_stamp, index_rev, entries| {
        if entries.is_empty() && index_stamp.is_none() {
            CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).stores.remove(&store_root);
            return Ok((None, false, Vec::new(), Vec::new()));
        }
        let key = IndexKey {
            stamp: index_stamp,
            revision: index_rev,
            wildcard_stamp,
        };
        let mut cache = CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let store_idx = match cache.stores.get_mut(&store_root) {
            Some(existing) => existing,
            None => {
                cache.stores.insert(store_root.clone(), StoreIndex::default());
                cache.stores.get_mut(&store_root).expect("just inserted")
            }
        };
        store_idx.sync_sessions(key, entries)?;

        let (full_scan, ids_to_visit, pending_set, existing_inside_ids): (
            bool,
            Vec<String>,
            BTreeSet<String>,
            BTreeSet<String>,
        ) = match store_idx.workspaces.get(cwd) {
            Some(ws) => {
                let mut visit: BTreeSet<String> = ws.candidate_sessions.clone();
                visit.extend(ws.pending_sessions.iter().cloned());
                visit.extend(store_idx.wildcard_sessions.iter().cloned());
                visit.extend(store_idx.corrupt_sessions.iter().cloned());
                (
                    false,
                    visit.into_iter().collect(),
                    ws.pending_sessions.clone(),
                    ws.inside_candidates.clone(),
                )
            }
            None => (
                true,
                store_idx.session_id_cwds.iter().map(|(id, _)| id.clone()).collect(),
                BTreeSet::new(),
                BTreeSet::new(),
            ),
        };

        let mut plan = Vec::with_capacity(ids_to_visit.len());
        for id in ids_to_visit {
            if let Some(s) = store_idx.sessions.get(&id) {
                let was_inside = existing_inside_ids.contains(&id);
                let evaluate_inside = full_scan || pending_set.contains(&id);
                plan.push(SessionPlan {
                    id,
                    cwd: s.cwd.clone(),
                    dir_stamp: s.dir_stamp,
                    tabs: s.tabs.clone(),
                    dir_scanned: s.dir_scanned,
                    was_inside,
                    evaluate_inside,
                });
            }
        }
        let existing_inside: Vec<(String, String)> = existing_inside_ids
            .into_iter()
            .filter_map(|id| store_idx.sessions.get(&id).map(|s| (id, s.cwd.clone())))
            .collect();
        Ok((Some(key), full_scan, plan, existing_inside))
    })?;

    let Some(current_key) = current_key else {
        return Ok((Vec::new(), Vec::new()));
    };

    let wanted = serde_json::to_string(cwd)?;
    let mut inside_git = workspace_folders(cwd);
    let mut may_inside_memo: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    let mut states = Vec::new();

    struct SessionOutcome {
        id: String,
        cwd: String,
        dir_update: Option<(Option<store::FileStamp>, Vec<String>, bool)>,
        evaluated_inside: Option<bool>,
        matched_cwd: bool,
        has_wildcard: bool,
        has_corrupt: bool,
        extra_cwds: Vec<String>,
    }

    let mut outcomes = Vec::with_capacity(plan.len());
    let mut meta_updates: Vec<(PathBuf, CachedFileMeta)> = Vec::new();
    let mut state_updates: Vec<(PathBuf, CachedCheckpoint)> = Vec::new();
    let mut removed_paths: Vec<PathBuf> = Vec::new();

    for item in plan {
        let session_may_stand_in = if item.evaluate_inside {
            if let Some(&known) = may_inside_memo.get(&item.cwd) {
                known
            } else {
                let res = may_stand_in(&item.cwd, cwd);
                may_inside_memo.insert(item.cwd.clone(), res);
                res
            }
        } else {
            item.was_inside
        };

        let session_dir = sessions_dir.join(&item.id);
        let current_dir_stamp = store::file_stamp(&session_dir)?;
        let (tabs, dir_update) = if item.dir_scanned && current_dir_stamp == item.dir_stamp {
            (item.tabs, None)
        } else {
            let (new_stamp, new_tabs, stable) = read_session_tabs(&session_dir, &item.id)?;
            (new_tabs.clone(), Some((new_stamp, new_tabs, stable)))
        };

        let mut matched_cwd = false;
        let mut has_wildcard = false;
        let mut has_corrupt = false;
        let mut extra_cwds: Vec<String> = Vec::new();

        for tab in &tabs {
            let path = session_dir.join(format!("checkpoints-{tab}.json"));
            let stamp_before = store::file_stamp(&path).ok().flatten();
            let Some(stamp_before) = stamp_before else {
                removed_paths.push(path);
                continue;
            };

            let cached_check = {
                let mut cache = CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(meta) = cache.meta.get_mut(&path).filter(|m| m.stamp == stamp_before).cloned() {
                    if meta.kind.is_wildcard() {
                        has_wildcard = true;
                    }
                    match meta.kind.is_about(cwd, session_may_stand_in) {
                        Some(false) => FileCheck::HitNotAbout,
                        Some(true) => {
                            if let Some(cached) = cache.states.get_mut(&path).filter(|c| c.stamp == stamp_before) {
                                FileCheck::HitAbout(std::sync::Arc::clone(&cached.state))
                            } else {
                                FileCheck::Miss
                            }
                        }
                        None => FileCheck::Miss,
                    }
                } else {
                    FileCheck::Miss
                }
            };

            match cached_check {
                FileCheck::HitAbout(state) => {
                    matched_cwd = true;
                    states.push((item.id.clone(), tab.clone(), (*state).clone()));
                    continue;
                }
                FileCheck::HitNotAbout => {
                    continue;
                }
                FileCheck::Miss => {}
            }

            let bytes = match std::fs::read(&path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    removed_paths.push(path);
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            let stamp_after = store::file_stamp(&path).ok().flatten();
            let stable_stamp = (stamp_after == Some(stamp_before)).then_some(stamp_before);

            let text = std::str::from_utf8(&bytes).ok();
            let named = may_name_in(&bytes, text, &wanted);
            let needs_parse = named
                || session_may_stand_in
                || contains_str(&bytes, text, "\\/")
                || contains_str(&bytes, text, "\"damaged\"")
                || contains_str(&bytes, text, "\"unpictured\"");

            if !needs_parse {
                // Proven equivalent to parsing: valid JSON without `wanted`, `\u`, `\/`,
                // `"damaged"`, or `"unpictured"` cannot satisfy `State::is_about(cwd)`, and
                // corrupt JSON with `!named && !may_stand_in(session.cwd, cwd)` is skipped.
                if let Some(stamp) = stable_stamp {
                    let mut not_about = BTreeSet::new();
                    not_about.insert(cwd.to_string());
                    meta_updates.push((path, CachedFileMeta { stamp, kind: FileMetaKind::SkippedNotAbout { not_about } }));
                }
                continue;
            }

            #[cfg(test)]
            TEST_JSON_PARSES.with(|count| count.set(count.get() + 1));

            let state = match serde_json::from_slice::<State>(&bytes) {
                Ok(parsed) => {
                    let meta_kind = FileMetaKind::from_state(&parsed);
                    if let FileMetaKind::Parsed { cwds, wildcard } = &meta_kind {
                        if *wildcard {
                            has_wildcard = true;
                        }
                        for c in cwds {
                            if c != cwd && !extra_cwds.iter().any(|existing| existing == c) {
                                extra_cwds.push(c.clone());
                            }
                        }
                    }
                    if let Some(stamp) = stable_stamp {
                        meta_updates.push((path.clone(), CachedFileMeta { stamp, kind: meta_kind }));
                        state_updates.push((path, CachedCheckpoint { stamp, state: std::sync::Arc::new(parsed.clone()) }));
                    }
                    parsed
                }
                // Another chat's record that cannot be read stops nothing here,
                // but what it did in this checkout is not known any more.
                Err(_) => {
                    has_corrupt = true;
                    removed_paths.push(path);
                    if named || inside_git(&item.cwd) {
                        State::damaged(cwd.to_string())
                    } else {
                        continue;
                    }
                }
            };
            if state.is_about(cwd) {
                matched_cwd = true;
                states.push((item.id.clone(), tab.clone(), state));
            }
        }

        outcomes.push(SessionOutcome {
            id: item.id,
            cwd: item.cwd,
            dir_update,
            evaluated_inside: item.evaluate_inside.then_some(session_may_stand_in),
            matched_cwd,
            has_wildcard,
            has_corrupt,
            extra_cwds,
        });
    }

    // Build the final `inside_candidates` list for `retention_state`.
    let mut inside_map: BTreeMap<String, String> = if full_scan {
        BTreeMap::new()
    } else {
        existing_inside.into_iter().collect()
    };
    for out in &outcomes {
        if let Some(is_in) = out.evaluated_inside {
            if is_in {
                inside_map.insert(out.id.clone(), out.cwd.clone());
            } else {
                inside_map.remove(&out.id);
            }
        }
    }
    let inside_sessions: Vec<(String, String)> = inside_map.into_iter().collect();

    // Commit per-file cache updates and, if `index_key` is still unchanged, workspace index updates.
    {
        let mut cache = CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        for path in removed_paths {
            cache.remove_path(&path);
        }
        for (path, new_meta) in meta_updates {
            let merged = match (cache.meta.get_mut(&path), new_meta.kind) {
                (
                    Some(existing),
                    FileMetaKind::SkippedNotAbout { not_about },
                ) if existing.stamp == new_meta.stamp => match &mut existing.kind {
                    FileMetaKind::Parsed { .. } => None,
                    FileMetaKind::SkippedNotAbout { not_about: prev } => {
                        prev.extend(not_about);
                        None
                    }
                },
                (_, kind) => Some(CachedFileMeta { stamp: new_meta.stamp, kind }),
            };
            if let Some(entry) = merged {
                cache.meta.insert(path, entry);
            }
        }
        for (path, state_entry) in state_updates {
            cache.states.insert(path, state_entry);
        }

        if let Some(store_idx) = cache.stores.get_mut(&store_root) {
            if store_idx.index_key == Some(current_key) {
                for out in &outcomes {
                    if let Some((dir_stamp, tabs, stable)) = &out.dir_update {
                        if let Some(indexed) = store_idx.sessions.get_mut(&out.id) {
                            if *stable {
                                indexed.dir_stamp = *dir_stamp;
                                indexed.tabs = tabs.clone();
                                indexed.dir_scanned = true;
                            } else {
                                indexed.dir_scanned = false;
                            }
                        }
                    }
                    if out.has_wildcard {
                        store_idx.wildcard_sessions.insert(out.id.clone());
                    } else {
                        store_idx.wildcard_sessions.remove(&out.id);
                    }
                    if out.has_corrupt {
                        store_idx.corrupt_sessions.insert(out.id.clone());
                    } else {
                        store_idx.corrupt_sessions.remove(&out.id);
                    }
                    for other_cwd in &out.extra_cwds {
                        if let Some(other_ws) = store_idx.workspaces.get_mut(other_cwd) {
                            other_ws.candidate_sessions.insert(out.id.clone());
                        }
                    }
                }

                let ws = store_idx.workspaces.entry(cwd.to_string()).or_insert_with(|| WorkspaceIndex {
                    candidate_sessions: BTreeSet::new(),
                    inside_candidates: BTreeSet::new(),
                    pending_sessions: BTreeSet::new(),
                    synced_key: current_key,
                });
                if full_scan {
                    ws.candidate_sessions.clear();
                    ws.inside_candidates.clear();
                    ws.pending_sessions.clear();
                }
                for out in outcomes {
                    ws.pending_sessions.remove(&out.id);
                    if let Some(is_in) = out.evaluated_inside {
                        if is_in {
                            ws.inside_candidates.insert(out.id.clone());
                        } else {
                            ws.inside_candidates.remove(&out.id);
                        }
                    }
                    let is_in_ws = ws.inside_candidates.contains(&out.id);
                    if is_in_ws || out.matched_cwd {
                        ws.candidate_sessions.insert(out.id);
                    } else {
                        ws.candidate_sessions.remove(&out.id);
                    }
                }
                ws.synced_key = current_key;
            }
        }
    }

    Ok((states, inside_sessions))
}

/// Whether a checkpoint file can hold a turn in the workspace whose path is
/// `encoded` as a JSON string. `serde_json` writes these files and writes a
/// given string the same way every time, so a file naming that workspace
/// holds those exact bytes. A file with a `\u` escape was written some other
/// way, where the same path could be spelled differently: it may, and is read.
fn may_name_in(bytes: &[u8], text: Option<&str>, encoded: &str) -> bool {
    contains_str(bytes, text, encoded) || contains_str(bytes, text, "\\u")
}

#[cfg(test)]
fn may_name(bytes: &[u8], encoded: &str) -> bool {
    may_name_in(bytes, std::str::from_utf8(bytes).ok(), encoded)
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    needle.is_empty() || haystack.windows(needle.len()).any(|window| window == needle)
}

pub(crate) struct RetentionState {
    pub owned: BTreeSet<String>,
    /// When the turn of each owned group began. A turn from before that was
    /// written down is older than all that say it.
    pub began: std::collections::BTreeMap<String, i64>,
    pub protected: BTreeSet<String>,
    pub discard_prefixes: Vec<String>,
    pub running: bool,
}

/// One read per batch of refs, under the workspace lock. Protect the complete
/// overlap window, not just the active turn: newer completed turns may include
/// the active agent's edits, and must remain available for its eventual diff.
pub(crate) fn retention_state(cwd: &str) -> Result<RetentionState> {
    let (states, inside_sessions) = workspace_states_and_inside_candidates(cwd)?;
    let oldest_running = states
        .iter()
        .flat_map(|(_, _, state)| &state.turns)
        .filter(|turn| turn.cwd == cwd && turn.open())
        .map(|turn| turn.started_at.unwrap_or(i64::MIN))
        .min();
    let mut owned = BTreeSet::new();
    let mut began = std::collections::BTreeMap::new();
    let mut protected = BTreeSet::new();
    for (session, tab, state) in states {
        for turn in state.turns.iter().filter(|turn| turn.cwd == cwd) {
            let name = trees::reference(&session, &format!("{tab}-{}", turn.seq), "start")?;
            let group = name.trim_end_matches("/start").to_string();
            if turn.open()
                || oldest_running.is_some_and(|oldest| turn.started_at.unwrap_or(i64::MAX) >= oldest || turn.ended_at.unwrap_or(i64::MAX) >= oldest)
            {
                protected.insert(group.clone());
            }
            began.insert(group.clone(), turn.started_at.unwrap_or(i64::MIN));
            owned.insert(group);
        }
    }
    let mut inside = workspace_folders(cwd);
    let discard_prefixes = inside_sessions
        .iter()
        .filter(|(_, session_cwd)| inside(session_cwd))
        .map(|(session_id, _)| format!("refs/raccoon-checkpoints/{session_id}/discard-"))
        .collect();
    Ok(RetentionState {
        owned,
        began,
        protected,
        discard_prefixes,
        running: oldest_running.is_some(),
    })
}

/// Missing refs are uncertain even if their objects have not been collected yet.
/// Never interpret a lost/unfinished checkpoint's empty file list as no edits.
fn uncertain(session: &str, tab: &str, turn: &Checkpoint) -> Result<bool> {
    uncertain_by(tab, turn, |id, edge| trees::exists(Path::new(&turn.cwd), session, id, edge))
}

fn uncertain_by(tab: &str, turn: &Checkpoint, exists: impl Fn(&str, &str) -> Result<bool>) -> Result<bool> {
    let id = format!("{tab}-{}", turn.seq);
    Ok(turn.end.is_none() || turn.unavailable_reason.is_some() || !exists(&id, "start")? || !exists(&id, "end")?)
}

fn not_before(peer: &Checkpoint, target: &Checkpoint) -> bool {
    match (peer.ended_at, target.started_at) {
        (Some(end), Some(start)) => end >= start,
        _ => true,
    }
}
fn concurrent(peer: &Checkpoint, target: &Checkpoint) -> bool {
    not_before(peer, target) && not_before(target, peer)
}

/// Save evidence on both sides before either conversation can be removed.
///
/// This runs under the workspace lock, which the next message waits for. So Git is asked once for
/// all conversations, and one whose record already holds the evidence is not written again: a turn
/// that never ended is concurrent with every later one, and there can be many.
fn remember_concurrent(session: &str, tab: &str, turn: &mut Checkpoint) -> Result<()> {
    let own_paths = file_paths(turn);
    let target = turn.clone();
    let cwd = Path::new(&target.cwd);
    let listing = std::cell::OnceCell::new();
    let uncertain = |owner: &str, tab: &str, turn: &Checkpoint| {
        uncertain_by(tab, turn, |id, edge| listing.get_or_init(|| trees::pinned(cwd)).exists(cwd, owner, id, edge))
    };
    let unknown = uncertain(session, tab, turn)?;
    for (owner, peer_tab, mut state) in workspace_states(&turn.cwd)? {
        if owner == session && peer_tab == tab {
            continue;
        }
        // `state` is what the file holds. In place of one that cannot be read it is saved now, so
        // that only the turns up to this one are unsure of it, and not every later one.
        let mut changed = state.damaged.as_ref().is_some_and(|damaged| damaged.in_place);
        turn.concurrent_unknown |= state.lost_beside(&target);
        for peer in state.turns.iter_mut().filter(|p| p.cwd == target.cwd && concurrent(p, &target)) {
            if unknown {
                changed |= !std::mem::replace(&mut peer.concurrent_unknown, true);
            } else {
                for path in &own_paths {
                    changed |= peer.concurrent_paths.insert(path.clone());
                }
            }
            if uncertain(&owner, &peer_tab, peer)? {
                turn.concurrent_unknown = true;
            } else {
                turn.concurrent_paths.extend(file_paths(peer));
            }
        }
        if changed {
            save_beside(&owner, &peer_tab, &state)?;
        }
    }
    Ok(())
}

/// A file whose line endings alone changed is in no tree diff, but it is one
/// of the turn's changes: listed so it can be reviewed and undone.
fn add_ending_only_changes(turn: &mut Checkpoint, end: &Snapshot) -> Result<()> {
    let listed = file_paths(turn);
    for path in trees::bytes::changed_paths(Path::new(&turn.cwd), &turn.start_snapshot(), end)? {
        if !listed.contains(&path) {
            turn.files.push(git::ChangedFile { path, old_path: None, blob_hash: None, status: git::ChangeStatus::Modified, additions: 0, deletions: 0 });
        }
    }
    Ok(())
}

fn finish(session: &str, tab: &str, turn: &mut Checkpoint) -> Result<()> {
    let checkout = PathBuf::from(&turn.cwd);
    let cwd = checkout.as_path();
    let end = git::exact_snapshot(cwd)?;
    let end_index = index_tree(cwd).ok();
    let id = format!("{tab}-{}", turn.seq);
    if trees::exists(cwd, session, &id, "start")? {
        turn.files = git::changes_between(cwd, &turn.start, Some(&end.tree))?;
        add_ending_only_changes(turn, &end)?;
        let staging: Vec<(&str, &str)> = end_index.iter().map(|index| ("end-index", index.as_str())).collect();
        trees::pin_exact(cwd, session, &id, &[("end", &end)], &staging)?;
    } else {
        // An old version or external cleanup may have removed the ref. Keep a
        // best-effort summary, but propagate uncertainty even if the diff works.
        turn.files = git::changes_between(cwd, &turn.start, Some(&end.tree)).unwrap_or_default();
        turn.unavailable_reason
            .get_or_insert_with(|| trees::why_gone(cwd, session, &id, &["start"], EXPIRED));
    }
    turn.end_kept = end.kept;
    turn.end = Some(end.tree);
    turn.end_index = end_index;
    turn.ended_at = Some(chrono::Utc::now().timestamp_micros());
    remember_concurrent(session, tab, turn)?;
    Ok(())
}

/// Called by the one publication path, including CLI-originated and queued turns.
/// A provider's acknowledgement of an already-open prompt does not start a second checkpoint.
pub fn observe(session: &str, tab: &str, seq: u64, payload: &mut Payload) -> Result<Option<Completed>> {
    let edge = match payload {
        Payload::UserMessage { queued: false, .. } | Payload::TurnStarted { .. } => Edge::Start,
        Payload::TurnCompleted { .. } => Edge::End,
        _ => return Ok(None),
    };
    let began = chrono::Utc::now().timestamp_micros();
    let result = observe_edge(session, tab, seq, payload);
    if result.is_err() {
        // The turn's card says so: Undo would be missing without a word otherwise.
        if let Err(error) = remember_failure(session, tab, seq, edge, payload, began) {
            log::warn!("write down that a checkpoint of tab {tab} failed: {error:#}");
        }
    }
    result
}

/// Whether `payload` begins a turn, where one is `open` or not: a provider's word that it took the message does not.
fn begins(payload: &Payload, open: bool) -> bool {
    match payload {
        Payload::UserMessage { queued: false, .. } => true,
        Payload::TurnStarted { prompt_seq, started_by, .. } => !open || prompt_seq.is_some() || started_by.is_some(),
        _ => false,
    }
}

fn remember_failure(session: &str, tab: &str, seq: u64, edge: Edge, payload: &Payload, began: i64) -> Result<()> {
    locked(session, || {
        let mut state = load(session, tab)?;
        if edge == Edge::Start && !begins(payload, state.turns.last().is_some_and(Checkpoint::open)) {
            return Ok(());
        }
        // A turn still open could not be ended either, also when it is the beginning of the next one that
        // failed. The next message ends it with whatever the files are then: not what this turn left.
        if let Some(turn) = state.turns.last_mut().filter(|turn| turn.open()) {
            turn.unavailable_reason = Some(Edge::End.reason().into());
            state.failed.insert(turn.seq, Edge::End);
        }
        match edge {
            Edge::Start => {
                state.failed.insert(seq, edge);
                let cwd = index::get(session).and_then(|entry| root(&entry.cwd)).unwrap_or_default();
                state.unpictured.push(Unpictured { cwd, from: began, until: None });
            }
            Edge::End => state.pictured_again(chrono::Utc::now().timestamp_micros()),
        }
        prune_turns(&mut state);
        save(session, tab, &state)
    })
}

fn observe_edge(session: &str, tab: &str, seq: u64, payload: &mut Payload) -> Result<Option<Completed>> {
    crate::git_limiter::with_lane(crate::git_limiter::GitLane::Checkpoint, || {
        locked(session, || {
        let entry = index::get(session)?;
        if !git::is_repo(Path::new(&entry.cwd)) {
            return Ok(None);
        }
        let (cwd, common_dir) = root_and_common_dir(&entry.cwd)?;
        let mut state = load(session, tab)?;
        state.repository = Some(common_dir);
        let mut completed = None;
        let active = state.turns.last().filter(|t| t.open());
        if begins(payload, active.is_some()) {
            if let Some(turn) = state.turns.last_mut().filter(|t| t.open()) {
                // Its agent is gone since the last runtime, and this end holds whatever was done to
                // the files since, by the person too: Undo asks first.
                turn.concurrent_unknown |= left_over(session, tab, turn);
                finish(session, tab, turn)?;
            }
            // A prepared composer baseline can precede another tab's edits. Capture
            // here so the recorded interval covers precisely this checkout snapshot.
            let now = chrono::Utc::now().timestamp_micros();
            let started_at = Some(now);
            state.pictured_again(now);
            let snapshot = git::exact_snapshot(Path::new(&cwd))?;
            let index = index_tree(Path::new(&cwd)).ok();
            let id = format!("{tab}-{seq}");
            let staging: Vec<(&str, &str)> = index.iter().map(|index| ("index", index.as_str())).collect();
            trees::pin_exact(Path::new(&cwd), session, &id, &[("start", &snapshot)], &staging)?;
            let Snapshot { tree: start, kept: start_kept } = snapshot;
            if let Payload::UserMessage { baseline, .. } = payload {
                *baseline = Some(start.clone());
            }
            state.turns.push(Checkpoint {
                seq,
                number: state.turns.last().map_or(1, |t| t.number + 1),
                cwd,
                start,
                index,
                end: None,
                end_index: None,
                reviewed: false,
                undone: false,
                files: Vec::new(),
                started_at,
                ended_at: None,
                concurrent_paths: BTreeSet::new(),
                concurrent_unknown: false,
                backup: None,
                restored: false,
                backup_ref: None,
                unavailable_reason: None,
                abandoned: false,
                start_kept,
                end_kept: None,
                expires_in: None,
                unrecorded: false,
                closed: false,
            });
        } else if let Payload::TurnCompleted { head, .. } = payload {
            state.pictured_again(chrono::Utc::now().timestamp_micros());
            if let Some(turn) = state.turns.last_mut().filter(|t| t.open()) {
                // As above: an agent that begins by itself ends here what the last runtime left open.
                turn.concurrent_unknown |= left_over(session, tab, turn);
                finish(session, tab, turn)?;
                *head = turn.end.clone();
                if turn.unavailable_reason.is_none() {
                    completed = Some(Completed {
                        seq: turn.seq,
                        base: turn.start.clone(),
                        head: turn.end.clone().unwrap(),
                    });
                }
            }
        } else {
            return Ok(None);
        }
        prune_turns(&mut state);
        save(session, tab, &state)?;
        Ok(completed)
    })
    })
}

pub fn get(session: &str, tab: &str, seq: u64) -> Result<Option<Checkpoint>> {
    // Metadata is atomically replaced. Card reads must not wait behind Git snapshots.
    let mut state = load(session, tab)?;
    let Some(at) = state.turns.iter().position(|t| t.seq == seq && t.end.is_some()) else {
        return Ok(state.why_unrecorded(seq).map(|reason| Checkpoint::unrecorded(seq, reason)));
    };
    let mut turn = Some(state.turns.swap_remove(at));
    if let Some(turn) = &mut turn {
        let id = format!("{tab}-{seq}");
        if !trees::exists(Path::new(&turn.cwd), session, &id, "start")? || !trees::exists(Path::new(&turn.cwd), session, &id, "end")? {
            let why = trees::why_gone(Path::new(&turn.cwd), session, &id, &["start", "end"], EXPIRED);
            turn.unavailable_reason.get_or_insert(why);
        }
        // An unreviewed turn's Undo is about to go: say so while it can still be used.
        // Not knowing only leaves the warning out; the card still reads.
        turn.expires_in = if !turn.reviewed && !turn.undone && turn.unavailable_reason.is_none() {
            trees::turns_left(Path::new(&turn.cwd), session, &id).ok().flatten().filter(|left| *left <= EXPIRY_WARNING_TURNS)
        } else {
            None
        };
        turn.backup_ref = if turn.undone && backup_is_there(session, turn, &id)? {
            Some(trees::reference(session, &id, "before-undo")?)
        } else {
            None
        };
    }
    Ok(turn)
}

pub fn keep(session: &str, tab: &str, seq: u64) -> Result<()> {
    locked(session, || {
        let mut state = load(session, tab)?;
        let turn = state
            .turns
            .iter_mut()
            .find(|t| t.seq == seq && t.end.is_some())
            .ok_or_else(|| anyhow::anyhow!("Checkpoint unavailable"))?;
        turn.reviewed = true;
        save(session, tab, &state)
    })
}

/// Whether the folder `candidate` belongs to the checkout `cwd`. None when Git
/// did not answer, which is no word about the folder.
fn stands_in(candidate: &str, cwd: &str) -> Option<bool> {
    let Ok(folder) = crate::paths::canonicalize(candidate) else { return Some(false) };
    if !folder.starts_with(cwd) {
        return Some(false);
    }
    // A repository of its own below the checkout, as the worktrees the app
    // makes inside a project are: a no that needs no Git, and there can be many.
    // Only a no is told this way, since Git decides what a `.git` is worth.
    let own = folder.ancestors().take_while(|above| *above != Path::new(cwd)).find(|above| above.join(".git").exists());
    if own.is_some_and(is_repository_top) {
        return Some(false);
    }
    root(candidate).ok().map(|root| root == cwd)
}

/// Whether the `.git` in `folder` is one Git would take: a file that points to
/// a Git directory that is there, or a directory with a HEAD. Git walks past
/// anything else, and the folder then belongs to the checkout above.
fn is_repository_top(folder: &Path) -> bool {
    let git = folder.join(".git");
    if git.is_dir() {
        return git.join("HEAD").is_file() && git.join("objects").is_dir() && git.join("refs").is_dir();
    }
    std::fs::read_to_string(&git).is_ok_and(|text| {
        text.strip_prefix("gitdir: ").is_some_and(|target| folder.join(crate::git::path_line(target)).join("HEAD").is_file())
    })
}

/// [`stands_in`] for a walk over many chats: Git is asked once for each
/// folder, not for each chat in it. Only what Git said is remembered: where it
/// did not answer, the next chat there asks again. And only for one walk: a
/// folder can get a repository of its own later.
fn workspace_folders(cwd: &str) -> impl FnMut(&str) -> bool + '_ {
    remembered(move |candidate| stands_in(candidate, cwd))
}

fn remembered(mut ask: impl FnMut(&str) -> Option<bool>) -> impl FnMut(&str) -> bool {
    let mut known = std::collections::HashMap::<String, bool>::new();
    move |candidate| {
        if let Some(inside) = known.get(candidate) {
            return *inside;
        }
        let said = ask(candidate);
        if let Some(inside) = said {
            known.insert(candidate.to_string(), inside);
        }
        said == Some(true)
    }
}
fn idle(cwd: &str, allow_waiting: bool) -> Result<()> {
    idle_except(cwd, allow_waiting, None)
}

fn idle_except(cwd: &str, allow_waiting: bool, ignore: Option<(&str, &str)>) -> Result<()> {
    let mut inside = workspace_folders(cwd);
    for session in index::stored()?.iter() {
        if session
            .tabs
            .iter()
            .any(|t| {
                let ignored = ignore.is_some_and(|(s, tab)| session.id == s && t.id == tab);
                !ignored
                    && (t.status == index::TabStatus::InProgress
                        || (!allow_waiting && t.status == index::TabStatus::Waiting))
            })
            && inside(&session.cwd)
        {
            bail!("Wait for the agents in this workspace to finish before reverting files.");
        }
    }
    Ok(())
}
fn note(paths: &[String], number: Option<usize>) -> Note {
    let files = paths
        .iter()
        .map(|p| serde_json::to_string(p).unwrap_or_default())
        .collect::<Vec<_>>()
        .join(", ");
    let from = number.map(|n| format!(" from turn {n}")).unwrap_or_default();
    Note {
        id: uuid::Uuid::new_v4().to_string(),
        text: format!("The user reverted {files}{from}."),
    }
}

pub fn undo(session: &str, tab: &str, seq: u64, confirmed: Option<&str>) -> Result<UndoResult> {
    locked(session, || {
        let mut state = load(session, tab)?;
        let at = state
            .turns
            .iter()
            .position(|t| t.seq == seq && t.end.is_some())
            .ok_or_else(|| anyhow::anyhow!("Checkpoint unavailable"))?;
        let turn = &state.turns[at];
        if let Some(reason) = &turn.unavailable_reason {
            bail!(reason.clone());
        }
        if turn.reviewed {
            bail!("This turn has already been reviewed.");
        }
        if root(&index::get(session)?.cwd)? != turn.cwd {
            bail!("This checkpoint belongs to a workspace that is no longer attached.");
        }
        idle(&turn.cwd, false)?;
        let id = format!("{tab}-{seq}");
        if !trees::exists(Path::new(&turn.cwd), session, &id, "start")? || !trees::exists(Path::new(&turn.cwd), session, &id, "end")? {
            bail!(trees::why_gone(Path::new(&turn.cwd), session, &id, &["start", "end"], EXPIRED));
        }
        let cwd = Path::new(&turn.cwd);
        let start_index = turn.index.as_deref().ok_or_else(|| {
            anyhow::anyhow!(
                "This turn started with unresolved Git conflicts. Its checkpoint is retained, but automatic Undo cannot restore the conflicted index."
            )
        })?;
        let (start, end) = (turn.start_snapshot(), turn.end_snapshot().unwrap());
        let paths = trees::exact_paths(cwd, &start, &end)?;
        let now = trees::current(cwd, &paths)?;
        let now_index = index_tree(cwd)?;
        let token = format!("{}:{now_index}", now.identity());
        let mut changed = trees::exact_paths(cwd, &end, &now)?;
        changed.extend(trees::paths(cwd, turn.end_index.as_deref().unwrap_or(start_index), &now_index)?);
        changed.extend(turn.concurrent_paths.iter().cloned());
        if turn.concurrent_unknown {
            changed.extend(paths.iter().cloned());
        }
        for later in &state.turns[at + 1..] {
            changed.extend(file_paths(later));
            if uncertain(session, tab, later)? {
                changed.extend(paths.iter().cloned());
            }
        }
        // Whole-checkout snapshots include other agents' work already present at end.
        // Include every conversation in this checkout, including closed tabs and turns
        // spanning either boundary. Unknown legacy timestamps are treated conservatively.
        for (owner, peer_tab, peer_state) in workspace_states(&turn.cwd)? {
            if owner == session && peer_tab == tab {
                continue;
            }
            if peer_state.lost_beside(turn) {
                changed.extend(paths.iter().cloned());
            }
            for peer in peer_state.turns.iter().filter(|peer| peer.cwd == turn.cwd && not_before(peer, turn)) {
                changed.extend(file_paths(peer));
                if uncertain(&owner, &peer_tab, peer)? {
                    changed.extend(paths.iter().cloned());
                }
            }
        }
        let overlap: Vec<_> = paths.iter().filter(|p| changed.contains(p)).cloned().collect();
        if !overlap.is_empty() && confirmed != Some(token.as_str()) {
            return Ok(UndoResult {
                overlap,
                token,
                undone: false,
                backup_ref: None,
            });
        }
        // Retain the current contents too, so an I/O error never makes them unreachable.
        let id = format!("{tab}-{seq}");
        trees::pin_exact(cwd, session, &id, &[("before-undo", &now)], &[("before-undo-index", &now_index)])?;
        trees::restore_with_backup(cwd, &start, start_index, &paths, &now, &now_index)?;
        let number = turn.number;
        let revert_note = note(&paths, Some(number));
        let backup_ref = trees::reference(session, &id, "before-undo")?;
        state.turns[at].reviewed = true;
        state.turns[at].undone = true;
        state.turns[at].backup = Some(Backup {
            tree: now.tree,
            index: now_index,
            note_id: revert_note.id.clone(),
            kept: now.kept,
        });
        state.turns[at].backup_ref = Some(backup_ref.clone());
        state.notes.push(revert_note);
        save(session, tab, &state)?;
        Ok(UndoResult {
            overlap: Vec::new(),
            token,
            undone: true,
            backup_ref: Some(backup_ref),
        })
    })
}

/// Discard from the displayed base (HEAD for Uncommitted). Notify each conversation
/// that edited the file; a file with no turn provenance is described without inventing one.
pub fn discard(cwd: &str, path: &str, base: Option<&str>, old_path: Option<&str>) -> Result<()> {
    workspace_locked(cwd, || {
        let cwd = root(cwd)?;
        idle(&cwd, true)?;
        let p = Path::new(&cwd);
        let base = base.map(String::from).map(Ok).unwrap_or_else(|| git::head_tree(p))?;
        let paths: Vec<_> = std::iter::once(path.to_string()).chain(old_path.map(String::from)).collect();
        let before = trees::current(p, &paths)?;
        let before_index = index_tree(p)?;
        // Read all affected metadata before modifying files, so a record that cannot be opened fails
        // safely. A damaged one stops nothing: whether that chat edited the file is not known then, so
        // its agent is told as well, until the chat has a turn again.
        let mut affected = Vec::new();
        let mut backup_owner = None;
        let mut inside = workspace_folders(&cwd);
        for session in index::stored()?.iter() {
            if !inside(&session.cwd) {
                continue;
            }
            backup_owner.get_or_insert_with(|| session.id.clone());
            for tab in &session.tabs {
                let state = load(&session.id, &tab.id)?;
                let mut number = None;
                for turn in state.turns.iter().rev().filter(|t| t.cwd == cwd) {
                    let changed = if turn.end.is_none() && trees::exists(p, &session.id, &format!("{}-{}", tab.id, turn.seq), "start")? {
                        // Waiting turns have not populated their final file list yet.
                        trees::exact_paths(p, &turn.start_snapshot(), &before)?.into_iter().collect()
                    } else {
                        file_paths(turn)
                    };
                    if paths.iter().any(|path| changed.contains(path)) {
                        number = Some(turn.number);
                        break;
                    }
                }
                let lost = state.turns.is_empty() && state.damaged.as_ref().is_some_and(|damaged| may_be_in(&damaged.cwd, &cwd));
                if number.is_some() || lost {
                    affected.push((session.id.clone(), tab.id.clone(), state, number));
                }
            }
        }
        if let Some(session) = &backup_owner {
            // One bounded recovery slot, rather than an unbounded ref pair per discard.
            let id = "discard-backup";
            trees::pin_exact(p, session, id, &[("start", &before)], &[("index", &before_index)])?;
        }
        // A displayed base is a tree alone: its files are what a checkout of it writes.
        trees::restore_with_backup(p, &Snapshot::as_git_writes(base.clone()), &base, &paths, &before, &before_index)?;
        if let Some(session) = &backup_owner {
            trees::prune_turn(p, session, "discard-backup")?;
        }
        for (session, tab, mut state, number) in affected {
            state.notes.push(note(&paths, number));
            save(&session, &tab, &state)?;
        }
        Ok(())
    })
}

/// What Undo pins before it writes. A turn undone again uses the same names.
const UNDO_BACKUP: &[&str] = &["before-undo", "before-undo-index", "before-undo-bytes"];

/// Whether the files `turn`'s Undo replaced can still be put back: the refs hold
/// what its record names. A record from before it named them has only the refs,
/// which say nothing any more once one of them was damaged.
fn backup_is_there(session: &str, turn: &Checkpoint, id: &str) -> Result<bool> {
    let cwd = Path::new(&turn.cwd);
    match &turn.backup {
        Some(backup) => Ok(trees::holds(cwd, session, id, "before-undo", &backup.tree) && trees::holds(cwd, session, id, "before-undo-index", &backup.index)),
        None => Ok(!trees::was_damaged(cwd, session, id, UNDO_BACKUP) && trees::exists(cwd, session, id, "before-undo")? && trees::exists(cwd, session, id, "before-undo-index")?),
    }
}

/// Restore only the paths Undo replaced, retaining the same overlap protection.
pub fn restore_undo(session: &str, tab: &str, seq: u64, confirmed: Option<&str>) -> Result<UndoResult> {
    locked(session, || {
        let mut state = load(session, tab)?;
        let at = state
            .turns
            .iter()
            .position(|t| t.seq == seq)
            .ok_or_else(|| anyhow::anyhow!("Checkpoint unavailable"))?;
        let turn = &state.turns[at];
        if !turn.undone {
            bail!("This turn has not been undone.");
        }
        let id = format!("{tab}-{seq}");
        if !backup_is_there(session, turn, &id)? {
            bail!(trees::why_gone(Path::new(&turn.cwd), session, &id, UNDO_BACKUP, "The Undo backup has expired under the workspace retention limit."));
        }
        let backup = match turn.backup.clone() {
            Some(backup) => backup,
            None => {
                let expected = note(&file_paths(turn).into_iter().collect::<Vec<_>>(), Some(turn.number)).text;
                Backup {
                    tree: git::run(Path::new(&turn.cwd), &["rev-parse", &trees::reference(session, &id, "before-undo")?])?
                        .trim()
                        .into(),
                    index: git::run(Path::new(&turn.cwd), &["rev-parse", &trees::reference(session, &id, "before-undo-index")?])?
                        .trim()
                        .into(),
                    note_id: state.notes.iter().find(|n| n.text == expected).map(|n| n.id.clone()).unwrap_or_default(),
                    kept: trees::pinned_kept(Path::new(&turn.cwd), session, &id, "before-undo"),
                }
            }
        };
        if root(&index::get(session)?.cwd)? != turn.cwd {
            bail!("This checkpoint belongs to another workspace.");
        }
        idle(&turn.cwd, false)?;
        let cwd = Path::new(&turn.cwd);
        let paths: Vec<_> = file_paths(turn).into_iter().collect();
        let index = turn.index.as_deref().ok_or_else(|| anyhow::anyhow!("The original index is unavailable."))?;
        let now = trees::current(cwd, &paths)?;
        let now_index = index_tree(cwd)?;
        let token = format!("restore:{}:{now_index}", now.identity());
        let mut changed = trees::exact_paths(cwd, &turn.start_snapshot(), &now)?;
        changed.extend(trees::paths(cwd, index, &now_index)?);
        let overlap: Vec<_> = paths.iter().filter(|p| changed.contains(p)).cloned().collect();
        if !overlap.is_empty() && confirmed != Some(token.as_str()) {
            return Ok(UndoResult {
                overlap,
                token,
                undone: false,
                backup_ref: None,
            });
        }
        trees::pin_exact(cwd, session, &id, &[("before-restore", &now)], &[("before-restore-index", &now_index)])?;
        trees::restore_with_backup(cwd, &Snapshot::new(backup.tree.clone(), backup.kept.clone()), &backup.index, &paths, &now, &now_index)?;
        let number = turn.number;
        state.turns[at].undone = false;
        state.turns[at].restored = true;
        state.turns[at].backup_ref = None;
        let pending = state.notes.iter().any(|n| n.id == backup.note_id);
        state.notes.retain(|n| n.id != backup.note_id);
        for notes in state.sent_notes.values_mut() {
            notes.retain(|n| n.id != backup.note_id);
        }
        if !pending {
            let mut restored = note(&paths, Some(number));
            restored.text = restored.text.replacen("The user reverted", "The user restored the files Undo removed:", 1);
            state.notes.push(restored);
        }
        save(session, tab, &state)?;
        Ok(UndoResult {
            overlap: Vec::new(),
            token,
            undone: true,
            backup_ref: None,
        })
    })
}

/// The files a chat reset replaced, kept for that reset's one level of Undo.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetBackup {
    /// The reset's backup id (the tab's `resetBackupId`).
    generation: String,
    cwd: String,
    paths: Vec<String>,
    /// The files and staging before the reset, pinned as `before-reset`.
    tree: String,
    index: String,
    /// What the reset wrote, so Undo can tell later edits apart.
    restored_tree: String,
    restored_index: String,
    /// The exact bytes beside `tree` and `restored_tree` (see [`Snapshot`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kept: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    restored_kept: Option<String>,
}

/// Which edge of the target turn a chat reset cuts at.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ResetBoundary {
    /// Cut strictly before the target turn (`seq < end_seq`, reverting files to `turn.start` + `turn.index`).
    BeforeTurn,
    /// Cut after the target turn completes (`seq <= end_seq`, reverting files to `turn.end` + `turn.end_index`).
    #[default]
    AfterTurn,
}

/// Per-file diff entry for a dry-run chat reset preview (`current -> target`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResetPreviewFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: git::ChangeStatus,
    pub additions: u32,
    pub deletions: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<bool>,
}

/// What restoring files for a chat reset (or its Undo) will change. Read-only.
pub struct ResetPlan {
    pub cwd: String,
    pub paths: Vec<String>,
    /// Per-file diff in `current -> target` direction for preview UIs.
    pub files: Vec<ResetPreviewFile>,
    /// Paths that something other than this chat's later turns changed:
    /// other tabs or sessions in the checkout, or edits by hand.
    pub overlap: Vec<String>,
    token: String,
    target: Snapshot,
    index: String,
    undo: bool,
}

/// A completed file restore, so a failed conversation commit can put the files back.
pub struct ResetApplied {
    cwd: String,
    pub paths: Vec<String>,
    target: Snapshot,
    index: String,
    before: Snapshot,
    before_index: String,
    previous: Option<ResetBackup>,
}

fn reset_group(tab: &str) -> String {
    format!("{tab}-reset")
}

/// The Git working tree a session's checkpoints are taken in.
pub fn workspace_root(cwd: &str) -> Result<String> {
    root(cwd)
}

/// A peer turn that ran or ended after `turn` ended: its edits are not in `turn`'s end tree.
fn after_end(peer: &Checkpoint, turn: &Checkpoint) -> bool {
    match (peer.ended_at, turn.ended_at) {
        (Some(peer_end), Some(end)) => peer_end >= end,
        _ => true,
    }
}

/// Plan putting the checkout back to the END of the turn a chat reset cuts at
/// (the last checkpoint that starts at or before `end_seq`).
#[allow(dead_code)]
pub fn plan_reset(session: &str, tab: &str, end_seq: u64) -> Result<ResetPlan> {
    plan_reset_with_boundary(session, tab, end_seq, ResetBoundary::AfterTurn)
}

/// Plan putting the checkout back to either the START (`BeforeTurn`) or END
/// (`AfterTurn`) of the target turn's checkpoint.
pub fn plan_reset_with_boundary(
    session: &str,
    tab: &str,
    end_seq: u64,
    boundary: ResetBoundary,
) -> Result<ResetPlan> {
    plan_reset_internal(session, tab, end_seq, boundary, false)
}

/// Read-only preview plan that tolerates this tab currently running so a
/// confirmation dialog can display the exact file diff before stopping it.
pub fn plan_reset_for_preview(
    session: &str,
    tab: &str,
    end_seq: u64,
    boundary: ResetBoundary,
) -> Result<ResetPlan> {
    plan_reset_internal(session, tab, end_seq, boundary, true)
}

fn plan_reset_internal(
    session: &str,
    tab: &str,
    end_seq: u64,
    boundary: ResetBoundary,
    allow_self_running: bool,
) -> Result<ResetPlan> {
    locked(session, || {
        let entry_cwd = index::get(session)?.cwd;
        if !git::is_repo(Path::new(&entry_cwd)) {
            bail!("Files can't be reset: this chat's folder is not a Git repository. Nothing was reset.");
        }
        let state = load(session, tab)?;
        let missing = "This turn has no saved file checkpoint. Reset the chat without files.";
        let why = match boundary {
            ResetBoundary::AfterTurn => state.why_no_end(end_seq),
            ResetBoundary::BeforeTurn if state.turns.iter().all(|turn| turn.seq != end_seq) => state.why_unrecorded(end_seq),
            ResetBoundary::BeforeTurn => None,
        };
        if let Some(reason) = why {
            bail!("{reason} Reset the chat without files.");
        }
        let at = match boundary {
            ResetBoundary::AfterTurn => state
                .turns
                .iter()
                .rposition(|t| t.seq <= end_seq && !t.abandoned)
                .ok_or_else(|| anyhow::anyhow!(missing))?,
            ResetBoundary::BeforeTurn => state
                .turns
                .iter()
                .position(|t| !t.abandoned && t.seq == end_seq)
                .ok_or_else(|| anyhow::anyhow!(missing))?,
        };
        let turn = &state.turns[at];
        // What is not known is how the turn left the files. How it found them is asked below.
        if let (ResetBoundary::AfterTurn, Some(reason)) = (boundary, &turn.unavailable_reason) {
            bail!("{reason} Reset the chat without files.");
        }
        if root(&entry_cwd)? != turn.cwd {
            bail!("This checkpoint belongs to a workspace that is no longer attached.");
        }
        idle_except(&turn.cwd, false, allow_self_running.then_some((session, tab)))?;
        let cwd = Path::new(&turn.cwd);
        let id = format!("{tab}-{}", turn.seq);
        let (target, target_index) = match boundary {
            ResetBoundary::AfterTurn => {
                let Some(end) = turn.end_snapshot() else { bail!(missing) };
                if !trees::exists(cwd, session, &id, "end")? {
                    bail!("{} Reset the chat without files.", trees::why_gone(cwd, session, &id, &["end"], EXPIRED));
                }
                let end_index = turn.end_index.clone().ok_or_else(|| {
                    anyhow::anyhow!("This turn ended with unresolved Git conflicts, so its files can't be reset automatically. Reset the chat without files.")
                })?;
                (end, end_index)
            }
            ResetBoundary::BeforeTurn => {
                if !trees::exists(cwd, session, &id, "start")? {
                    bail!("{} Reset the chat without files.", trees::why_gone(cwd, session, &id, &["start"], EXPIRED));
                }
                let start_index = turn.index.clone().ok_or_else(|| {
                    anyhow::anyhow!("This turn started with unresolved Git conflicts, so its files can't be reset automatically. Reset the chat without files.")
                })?;
                (turn.start_snapshot(), start_index)
            }
        };
        let snapshot = git::exact_snapshot(cwd)?;
        let now_index = index_tree(cwd)?;
        let mut paths: BTreeSet<String> = trees::exact_paths(cwd, &target, &snapshot)?.into_iter().collect();
        paths.extend(trees::paths(cwd, &target_index, &now_index)?);
        let paths: Vec<String> = paths.into_iter().collect();
        let now = trees::current(cwd, &paths)?;
        let mut files = Vec::new();
        let mut seen_paths = BTreeSet::new();
        if !paths.is_empty() {
            for (changed_file, binary) in git::changes_between_with_binary(cwd, &now.tree, Some(&target.tree))? {
                seen_paths.insert(changed_file.path.clone());
                if let Some(old) = &changed_file.old_path {
                    seen_paths.insert(old.clone());
                }
                files.push(ResetPreviewFile {
                    path: changed_file.path,
                    old_path: changed_file.old_path,
                    status: changed_file.status,
                    additions: changed_file.additions,
                    deletions: changed_file.deletions,
                    binary: binary.then_some(true),
                });
            }
            for path in &paths {
                if !seen_paths.contains(path) {
                    files.push(ResetPreviewFile {
                        path: path.clone(),
                        old_path: None,
                        status: git::ChangeStatus::Modified,
                        additions: 0,
                        deletions: 0,
                        binary: None,
                    });
                }
            }
        }
        // This chat's removed turns account for their own files, as each last
        // left them. Everything else (other conversations in the checkout,
        // turns an earlier reset cut off, edits by hand, including edits to a
        // file after the last turn that touched it) needs confirmation.
        let mut own = BTreeSet::new();
        let mut live_owned = BTreeSet::new();
        let mut last_end: BTreeMap<String, (Option<Snapshot>, Option<String>)> = BTreeMap::new();
        let mut others = BTreeSet::new();
        let mut unknown = false;
        let cut_start = match boundary {
            ResetBoundary::AfterTurn => at + 1,
            ResetBoundary::BeforeTurn => at,
        };
        let last_idx = state.turns.len().saturating_sub(1);
        for (offset, later) in state.turns[cut_start..].iter().enumerate() {
            if later.abandoned {
                continue;
            }
            let global_idx = cut_start + offset;
            if allow_self_running
                && global_idx == last_idx
                && later.open()
                && trees::exists(cwd, session, &format!("{tab}-{}", later.seq), "start")?
            {
                let mut live_paths = trees::exact_paths(cwd, &later.start_snapshot(), &snapshot)?;
                live_paths.extend(trees::paths(cwd, later.index.as_deref().unwrap_or(&target_index), &now_index)?);
                for path in live_paths {
                    own.insert(path.clone());
                    live_owned.insert(path);
                }
                others.extend(later.concurrent_paths.iter().cloned());
                unknown |= later.concurrent_unknown;
                continue;
            }
            for path in file_paths(later) {
                last_end.insert(path.clone(), (later.end_snapshot(), later.end_index.clone()));
                own.insert(path);
            }
            others.extend(later.concurrent_paths.iter().cloned());
            unknown |= later.concurrent_unknown || uncertain(session, tab, later)?;
        }
        let mut by_end: BTreeMap<(Option<Snapshot>, Option<String>), Vec<&String>> = BTreeMap::new();
        for path in paths.iter().filter(|p| own.contains(*p) && !live_owned.contains(*p)) {
            if let Some(end_entry) = last_end.get(path) {
                by_end.entry(end_entry.clone()).or_default().push(path);
            }
        }
        let mut drifted = BTreeSet::new();
        for ((end, end_index), group) in by_end {
            let changed = match (end, end_index) {
                (Some(end), Some(end_index)) => trees::exact_paths(cwd, &end, &now)
                    .and_then(|mut changed| { changed.extend(trees::paths(cwd, &end_index, &now_index)?); Ok(changed) })
                    .ok()
                    .map(|changed| changed.into_iter().collect::<BTreeSet<_>>()),
                // An unfinished or conflicted end (or an expired one): nothing to compare with.
                _ => None,
            };
            drifted.extend(group.into_iter().filter(|p| changed.as_ref().is_none_or(|c| c.contains(*p))).cloned());
        }
        for (owner, peer_tab, peer_state) in workspace_states(&turn.cwd)? {
            if owner == session && peer_tab == tab {
                continue;
            }
            unknown |= peer_state.lost_beside(turn);
            for peer in peer_state.turns.iter().filter(|peer| {
                peer.cwd == turn.cwd
                    && match boundary {
                        ResetBoundary::AfterTurn => after_end(peer, turn),
                        ResetBoundary::BeforeTurn => not_before(peer, turn),
                    }
            }) {
                others.extend(file_paths(peer));
                unknown |= uncertain(&owner, &peer_tab, peer)?;
            }
        }
        let overlap = paths.iter().filter(|p| unknown || others.contains(*p) || !own.contains(*p) || drifted.contains(*p)).cloned().collect();
        let token_prefix = match boundary {
            ResetBoundary::AfterTurn => "reset",
            ResetBoundary::BeforeTurn => "reset-before",
        };
        Ok(ResetPlan {
            cwd: turn.cwd.clone(),
            token: format!("{token_prefix}:{}:{target_index}:{}:{now_index}", target.identity(), now.identity()),
            paths,
            files,
            overlap,
            target,
            index: target_index,
            undo: false,
        })
    })
}

/// A legacy session can identify its original registration through its saved
/// attachment or an earlier filesystem observation in checkpoint metadata.
/// Retention of the snapshot trees is separate from checkout identity.
pub(crate) fn legacy_fork_workspace(
    src: &index::SessionEntry, project: &Path, common: &Path, branch: &str,
) -> Option<(PathBuf, PathBuf)> {
    let cwd = Path::new(&src.cwd);
    if let (Some(recorded), Ok(created)) = (src.checkout_root(), chrono::DateTime::parse_from_rfc3339(&src.created)) {
        let root = Path::new(recorded);
        let observed = created.into();
        if let Some(relative) = git::worktree_identity::legacy_project_unchanged(project, common, observed)
            .and_then(|()| git::worktree_identity::legacy_missing_cwd(common, root, cwd, branch, observed))
        {
            return Some((root.to_path_buf(), relative));
        }
    }
    let mut verified = None;
    for tab in &src.tabs {
        let Ok(state) = load(&src.id, &tab.id) else { continue };
        if state.repository.as_deref().map(Path::new) != Some(common) {
            continue;
        }
        for turn in state.turns.iter().rev() {
            let root = Path::new(&turn.cwd);
            if turn.abandoned
                || src.checkout_root().is_some_and(|recorded| Path::new(recorded) != root)
                || verified.as_ref().is_some_and(|(previous, _): &(PathBuf, PathBuf)| previous == root)
            {
                continue;
            }
            let Some(observed) = turn.started_at.and_then(chrono::DateTime::from_timestamp_micros) else { continue };
            let Some(relative) = git::worktree_identity::legacy_missing_cwd(common, root, cwd, branch, observed.into()) else { continue };
            let id = format!("{}-{}", tab.id, turn.seq);
            let reference = trees::reference(&src.id, &id, "start").ok()?;
            let pinned = git::run(project, &["rev-parse", "--verify", "--quiet", &reference]).ok();
            match pinned.as_deref() {
                Some(tree) if tree.trim() == turn.start => {}
                None if git::worktree_identity::legacy_project_unchanged(project, common, observed.into()).is_some() => {}
                _ => continue,
            }
            if verified.as_ref().is_some_and(|(previous, _): &(PathBuf, PathBuf)| previous != root) {
                return None;
            }
            verified = Some((root.to_path_buf(), relative));
        }
    }
    verified
}

/// The checkout's files and staging at the end of the turn a fork starts from
/// (PRO-379), as tree ids in the session's repository, while they are kept.
pub fn turn_end(session: &str, tab: &str, end_seq: u64, verified_checkout: Option<(&Path, &Path)>) -> Result<(Snapshot, String)> {
    let read = || {
        let state = load(session, tab)?;
        let missing = "This turn has no saved file checkpoint.";
        if let Some(reason) = state.why_no_end(end_seq) {
            bail!("{reason}");
        }
        let turn = state.turns.iter().rev().find(|t| t.seq <= end_seq && !t.abandoned).ok_or_else(|| anyhow::anyhow!(missing))?;
        // First: a turn whose end could not be saved has none until the next message, and says why.
        if let Some(reason) = &turn.unavailable_reason {
            bail!("{reason}");
        }
        let end = turn.end_snapshot().ok_or_else(|| anyhow::anyhow!(missing))?;
        let id = format!("{tab}-{}", turn.seq);
        if let Some((source_root, destination)) = verified_checkout {
            let repository = git::common_dir(destination);
            if Path::new(&turn.cwd) != source_root
                || repository.is_none()
                || repository.as_deref() != state.repository.as_deref().map(Path::new)
            {
                bail!("This turn's file checkpoint could not be verified in the source repository.");
            }
            let end_index = turn.end_index.clone().ok_or_else(|| anyhow::anyhow!("This turn ended with unresolved Git conflicts."))?;
            let mut pins = vec![("end", end.tree.as_str()), ("end-index", end_index.as_str())];
            pins.extend(end.kept_bytes().map(|kept| ("end-bytes", kept)));
            for (edge, expected) in pins {
                let reference = trees::reference(session, &id, edge)?;
                let pinned = git::run(destination, &["rev-parse", "--verify", "--quiet", &reference]).ok();
                if pinned.as_deref().map(str::trim) != Some(expected) {
                    bail!("This turn's saved file checkpoint is unavailable in the source repository.");
                }
            }
            return Ok((end, end_index));
        }
        if !trees::exists(Path::new(&turn.cwd), session, &id, "end")? {
            bail!(trees::why_gone(Path::new(&turn.cwd), session, &id, &["end"], "This turn's file checkpoint has expired under the workspace retention limit."));
        }
        let end_index = turn.end_index.clone().ok_or_else(|| anyhow::anyhow!("This turn ended with unresolved Git conflicts."))?;
        Ok((end, end_index))
    };
    if let Some((source_root, _)) = verified_checkout {
        workspace_locked(source_root.to_str().context("The source checkout path is unavailable.")?, read)
    } else {
        locked(session, read)
    }
}

/// Put a fresh checkout's files and staging at a turn's end (see [`turn_end`]).
/// Only for a worktree made for the fork: whatever it held is replaced.
pub fn check_out_turn(cwd: &str, end: &Snapshot, index: &str) -> Result<()> {
    let cwd = Path::new(cwd);
    git::run(cwd, &["read-tree", "--reset", "-u", &end.tree])?;
    trees::bytes::put_back_all(cwd, end)?;
    git::run(cwd, &["read-tree", index])?;
    Ok(())
}

/// Whether the reset `generation` restored files, so its Undo puts them back.
pub fn reset_has_files(session: &str, tab: &str, generation: &str) -> bool {
    load(session, tab).is_ok_and(|state| state.reset.is_some_and(|backup| backup.generation == generation))
}

/// Plan restoring the files the reset `generation` replaced. None when that
/// reset left the files alone.
pub fn plan_reset_undo(session: &str, tab: &str, generation: &str) -> Result<Option<ResetPlan>> {
    locked(session, || {
        let Some(backup) = load(session, tab)?.reset.filter(|backup| backup.generation == generation) else {
            return Ok(None);
        };
        if root(&index::get(session)?.cwd)? != backup.cwd {
            bail!("The files saved before the reset belong to a workspace that is no longer attached.");
        }
        idle(&backup.cwd, false)?;
        let cwd = Path::new(&backup.cwd);
        let group = reset_group(tab);
        if !trees::holds(cwd, session, &group, "before-reset", &backup.tree) || !trees::holds(cwd, session, &group, "before-reset-index", &backup.index) {
            let why = trees::why_gone(cwd, session, &group, &["before-reset", "before-reset-index"], "The files saved before the reset have expired under the workspace retention limit.");
            bail!("{why} Nothing was undone.");
        }
        let now = trees::current(cwd, &backup.paths)?;
        let now_index = index_tree(cwd)?;
        let restored = Snapshot::new(backup.restored_tree.clone(), backup.restored_kept.clone());
        let mut changed: BTreeSet<String> = trees::exact_paths(cwd, &restored, &now)?.into_iter().collect();
        changed.extend(trees::paths(cwd, &backup.restored_index, &now_index)?);
        let overlap = backup.paths.iter().filter(|p| changed.contains(*p)).cloned().collect();
        let target = Snapshot::new(backup.tree, backup.kept);
        Ok(Some(ResetPlan {
            token: format!("undo-reset:{}:{}:{}:{now_index}", target.identity(), backup.index, now.identity()),
            cwd: backup.cwd,
            paths: backup.paths,
            files: Vec::new(),
            overlap,
            target,
            index: backup.index,
            undo: true,
        }))
    })
}

impl ResetPlan {
    /// Names exactly this plan, and the checkout as it was when it was made.
    pub fn token(&self) -> &str {
        &self.token
    }
}

/// A reset that overlaps other changes is refused with the list and the
/// plan's token; only a request that hands back that token, with nothing
/// changed since, confirms it. Nothing is remembered between requests, so a
/// cancelled dialog or another window's plain request never counts as consent.
pub fn confirm_overlap(plan: &ResetPlan, confirmed: Option<&str>) -> bool {
    plan.overlap.is_empty() || confirmed == Some(plan.token.as_str())
}

/// After a reset or its Undo: the turns whose prompt is not in the
/// conversation that remains are abandoned, and the ones that are are live.
pub fn sync_live_turns(session: &str, tab: &str, live: &std::collections::HashSet<u64>) -> Result<()> {
    locked(session, || {
        let mut state = load(session, tab)?;
        let mut changed = false;
        for turn in &mut state.turns {
            let abandoned = !live.contains(&turn.seq);
            changed |= turn.abandoned != abandoned;
            turn.abandoned = abandoned;
        }
        let cut_off: BTreeSet<u64> = state.failed.keys().copied().filter(|seq| !live.contains(seq)).collect();
        changed |= state.failed_abandoned != cut_off;
        state.failed_abandoned = cut_off;
        if changed { save(session, tab, &state) } else { Ok(()) }
    })
}

/// Write the planned files and staging, keeping what they replace for Undo.
/// Refuses if anything in the checkout changed since the plan was made.
pub fn apply_reset(session: &str, tab: &str, plan: &ResetPlan, generation: &str) -> Result<ResetApplied> {
    locked(session, || {
        let cwd = Path::new(&plan.cwd);
        let now = trees::current(cwd, &plan.paths)?;
        let now_index = index_tree(cwd)?;
        if !plan.token.ends_with(&format!(":{}:{now_index}", now.identity())) {
            bail!("Files changed during reset. Nothing was reset; try again.");
        }
        let mut state = load(session, tab)?;
        let previous = state.reset.clone();
        let edges = if plan.undo { ["before-undo", "before-undo-index"] } else { ["before-reset", "before-reset-index"] };
        // Retain the current contents first, so an I/O error never makes them unreachable.
        trees::pin_exact(cwd, session, &reset_group(tab), &[(edges[0], &now)], &[(edges[1], &now_index)])?;
        trees::restore_with_backup(cwd, &plan.target, &plan.index, &plan.paths, &now, &now_index)?;
        state.reset = (!plan.undo).then(|| ResetBackup {
            generation: generation.into(),
            cwd: plan.cwd.clone(),
            paths: plan.paths.clone(),
            tree: now.tree.clone(),
            index: now_index.clone(),
            restored_tree: plan.target.tree.clone(),
            restored_index: plan.index.clone(),
            kept: now.kept.clone(),
            restored_kept: plan.target.kept.clone(),
        });
        let applied = ResetApplied {
            cwd: plan.cwd.clone(),
            paths: plan.paths.clone(),
            target: plan.target.clone(),
            index: plan.index.clone(),
            before: now,
            before_index: now_index,
            previous,
        };
        if let Err(error) = save(session, tab, &state) {
            trees::restore_with_backup(cwd, &applied.before, &applied.before_index, &applied.paths, &applied.target, &applied.index)?;
            return Err(error);
        }
        Ok(applied)
    })
}

/// Put back the files `apply_reset` replaced, when the chat itself could not be reset.
pub fn revert_reset(session: &str, tab: &str, applied: &ResetApplied) -> Result<()> {
    locked(session, || {
        let cwd = Path::new(&applied.cwd);
        trees::restore_with_backup(cwd, &applied.before, &applied.before_index, &applied.paths, &applied.target, &applied.index)?;
        let mut state = load(session, tab)?;
        state.reset = applied.previous.clone();
        save(session, tab, &state)
    })
}

/// Keep retry context outside the user's visible message.
pub fn acknowledge_sent(session: &str, tab: &str, seq: u64, notes: &[Note]) -> Result<()> {
    if notes.is_empty() {
        return Ok(());
    }
    locked(session, || {
        let mut state = load(session, tab)?;
        state.sent_notes.insert(seq, notes.to_vec());
        while state.sent_notes.len() > 50 {
            state.sent_notes.pop_first();
        }
        state.notes.retain(|n| !notes.iter().any(|sent| sent.id == n.id));
        save(session, tab, &state)
    })
}

pub fn sent_context(session: &str, tab: &str, seq: u64) -> Result<String> {
    Ok(load(session, tab)?.sent_notes.get(&seq).map(|notes| context(notes)).unwrap_or_default())
}
pub fn requeue_sent(session: &str, tab: &str, seq: u64) -> Result<()> {
    locked(session, || {
        let mut state = load(session, tab)?;
        for note in state.sent_notes.get(&seq).cloned().unwrap_or_default() {
            if !state.notes.iter().any(|n| n.id == note.id) {
                state.notes.push(note);
            }
        }
        save(session, tab, &state)
    })
}

pub fn pending(session: &str, tab: &str) -> Result<Vec<Note>> {
    let _waiting = MessageWaits::new();
    locked(session, || Ok(load(session, tab)?.notes))
}

static MESSAGES_WAITING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// A message stands before a workspace's lock.
struct MessageWaits;

impl MessageWaits {
    fn new() -> Self {
        MESSAGES_WAITING.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Self
    }
}

impl Drop for MessageWaits {
    fn drop(&mut self) {
        MESSAGES_WAITING.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Whether a message of this process waits for a workspace: what can wait lets it go first.
pub(crate) fn message_waits() -> bool {
    MESSAGES_WAITING.load(std::sync::atomic::Ordering::SeqCst) > 0
}

/// When this runtime began, and the tabs whose agents run on from the one before it.
struct RuntimeStart {
    /// In microseconds.
    at: i64,
    kept: std::collections::HashSet<(String, String)>,
}

#[cfg(not(test))]
static RUNTIME_START: std::sync::OnceLock<RuntimeStart> = std::sync::OnceLock::new();
#[cfg(test)]
thread_local! {
    static RUNTIME_START: std::cell::RefCell<Option<RuntimeStart>> = const { std::cell::RefCell::new(None) };
}

/// A runtime begins to serve this data, before anything in it can begin a turn.
/// `kept` are the tabs whose agents run on. Says when that was, in microseconds.
pub(crate) fn runtime_starts(kept: std::collections::HashSet<(String, String)>) -> i64 {
    let at = chrono::Utc::now().timestamp_micros();
    let start = RuntimeStart { at, kept };
    #[cfg(not(test))]
    let _ = RUNTIME_START.set(start);
    #[cfg(test)]
    RUNTIME_START.with(|known| *known.borrow_mut() = Some(start));
    at
}

/// Whether the runtime before this one left `turn` open, and nobody runs on with it.
fn left_over(session: &str, tab: &str, turn: &Checkpoint) -> bool {
    let since = |start: &RuntimeStart| turn.open() && began_before(turn, start.at) && !start.kept.contains(&(session.to_string(), tab.to_string()));
    #[cfg(not(test))]
    {
        RUNTIME_START.get().is_some_and(since)
    }
    #[cfg(test)]
    {
        RUNTIME_START.with(|start| start.borrow().as_ref().is_some_and(since))
    }
}

fn began_before(turn: &Checkpoint, at: i64) -> bool {
    turn.started_at.is_none_or(|began| began < at)
}

/// What [`close_orphans`] did.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Closed {
    /// The checkouts in which turns were closed.
    pub checkouts: BTreeSet<String>,
    /// The tabs left open because they go on by themselves, or may.
    pub waiting: BTreeSet<(String, String)>,
}

/// What a record still holds open from before `started`.
fn open_since_before(state: &State, started: i64) -> bool {
    state.turns.iter().any(|turn| turn.open() && began_before(turn, started)) || state.unpictured.iter().any(|work| work.until.is_none() && work.from < started)
}

/// After the runtime started at `started` (microseconds): close what the one
/// before it left open. Its agents ended with it, so a turn that began before
/// then and is still open has no one left to end it. Until it is closed, every
/// later turn in the checkout counts as having run beside it: Undo asks each
/// time, and no old checkpoint is let go.
///
/// Such a turn gets no end snapshot: the files may have been changed since, by
/// whoever. It cannot be undone, and its card says why. A turn that began
/// after `started` is never touched. `kept` are the tabs whose agents run on,
/// `goes_on` says of a tab that it takes its turn up again.
pub(crate) fn close_orphans(started: i64, kept: impl Fn(&str, &str) -> bool, goes_on: impl Fn(&str, &str) -> bool) -> Result<Closed> {
    let mut left = BTreeSet::new();
    let directory = store::root()?.join("sessions");
    for session in index::stored()?.iter() {
        let entries = match std::fs::read_dir(directory.join(&session.id)) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        // Closed tabs too: their turns count in the checkout like any other.
        for entry in entries {
            let name = entry?.file_name();
            let name = name.to_string_lossy();
            let Some(tab) = name.strip_prefix("checkpoints-").and_then(|name| name.strip_suffix(".json")) else { continue };
            if !kept(&session.id, tab) && load(&session.id, tab).is_ok_and(|state| open_since_before(&state, started)) {
                left.insert((session.id.clone(), tab.to_string()));
            }
        }
    }
    Ok(close_tabs(started, left, goes_on))
}

/// [`close_orphans`] for `tabs` alone: those that waited to go on, looked at again.
pub(crate) fn close_tabs(started: i64, tabs: BTreeSet<(String, String)>, goes_on: impl Fn(&str, &str) -> bool) -> Closed {
    let mut closed = Closed::default();
    for (session, tab) in tabs {
        if goes_on(&session, &tab) {
            closed.waiting.insert((session, tab));
            continue;
        }
        let done = locked(&session, || {
            let mut state = load(&session, &tab)?;
            if !open_since_before(&state, started) {
                return Ok(());
            }
            let State { turns, failed, unpictured, .. } = &mut state;
            for turn in turns.iter_mut().filter(|turn| turn.open() && began_before(turn, started)) {
                turn.closed = true;
                turn.ended_at = Some(started);
                turn.unavailable_reason = Some(Edge::End.reason().into());
                failed.insert(turn.seq, Edge::End);
                closed.checkouts.insert(turn.cwd.clone());
            }
            for work in unpictured.iter_mut().filter(|work| work.until.is_none() && work.from < started) {
                work.until = Some(started);
            }
            prune_turns(&mut state);
            save(&session, &tab, &state)
        });
        // One that cannot be written must not leave the others open.
        if let Err(error) = done {
            log::warn!("close the turn tab {tab} left open: {error:#}");
        }
    }
    closed
}
pub fn context(notes: &[Note]) -> String {
    notes.iter().map(|n| n.text.as_str()).collect::<Vec<_>>().join("\n")
}
pub fn acknowledge(session: &str, tab: &str, notes: &[Note]) -> Result<()> {
    locked(session, || {
        if notes.is_empty() {
            return Ok(());
        }
        let mut state = load(session, tab)?;
        state.notes.retain(|n| !notes.iter().any(|sent| sent.id == n.id));
        save(session, tab, &state)
    })
}

pub fn prune(session: &index::SessionEntry) -> Result<()> {
    workspace_locked(&session.cwd, || {
        // Git stores these refs in the common directory, which outlives a removed worktree.
        // Keep its location even for quick chats, which have no project_path fallback.
        let mut repositories = std::collections::BTreeSet::new();
        let mut metadata = Vec::new();
        // Closed tabs can still own refs. Their metadata goes with the workspace too.
        trees::reference(&session.id, "validate", "start")?;
        let entries = match std::fs::read_dir(store::root()?.join("sessions").join(&session.id)) {
            Ok(entries) => Some(entries),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        for entry in entries.into_iter().flatten() {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let Some(tab) = name.strip_prefix("checkpoints-").and_then(|name| name.strip_suffix(".json")) else {
                continue;
            };
            // One that cannot be read must not keep the conversation from being deleted.
            let mut state = load(&session.id, tab)?;
            // What it did without saying which files, it may have done beside any of the others then.
            // Said once for each folder, from the first to the last of it: each time reads every record there,
            // and what lies between is only asked about too often.
            let now = chrono::Utc::now().timestamp_micros();
            let lost = state.damaged.take().map(|damaged| (damaged.cwd, i64::MIN, damaged.at));
            let unpictured = std::mem::take(&mut state.unpictured).into_iter().map(|work| (work.cwd, work.from, work.until.unwrap_or(now)));
            let mut spans: std::collections::BTreeMap<String, (i64, i64)> = std::collections::BTreeMap::new();
            for (cwd, began, ended) in lost.into_iter().chain(unpictured) {
                let span = spans.entry(cwd).or_insert((began, ended));
                *span = (span.0.min(began), span.1.max(ended));
            }
            for (cwd, (began, ended)) in spans {
                // The conversation may be out of the index already, so its folder is taken from here.
                let cwd = if cwd.is_empty() { root(&session.cwd).unwrap_or_default() } else { cwd };
                if !cwd.is_empty() {
                    let mut turn = Checkpoint::unrecorded(0, LOST_RECORD);
                    (turn.cwd, turn.started_at, turn.ended_at) = (cwd, Some(began), Some(ended));
                    remember_concurrent(&session.id, tab, &mut turn)?;
                }
            }
            // Deleting a conversation can remove a running checkpoint without a
            // TurnCompleted event. Preserve that uncertainty before its evidence goes.
            for turn in state.turns.iter_mut().filter(|turn| turn.end.is_none()) {
                remember_concurrent(&session.id, tab, turn)?;
            }
            if let Some(repository) = state.repository {
                repositories.insert(repository);
            }
            metadata.push(entry.path());
        }
        for cwd in [&session.cwd, &session.project_path] {
            if let Ok(common) = git::run(Path::new(cwd), &["rev-parse", "--path-format=absolute", "--git-common-dir"]) {
                repositories.insert(crate::git::path_line(&common).into());
            }
        }
        for repository in repositories {
            if Path::new(&repository).exists() {
                trees::prune(Path::new(&repository), &session.id)?;
            }
        }
        for path in metadata {
            match std::fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).remove_path(&path);
        }
        Ok(())
    })
}

#[cfg(test)]
#[path = "checkpoints_tests.rs"]
mod reset_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::TurnStatus;

    #[test]
    fn a_checkpoint_file_of_another_workspace_is_skipped_unread() {
        let file = |cwd: &str| serde_json::to_vec_pretty(&serde_json::json!({ "turns": [{ "cwd": cwd, "number": 1 }] })).unwrap();
        let here = serde_json::to_string("/work/app").unwrap();
        assert!(may_name(&file("/work/app"), &here));
        assert!(!may_name(&file("/work/other"), &here), "another workspace's file is not parsed");
        assert!(!may_name(b"{\"turns\":[]}", &here), "nor an empty one");
    }

    #[test]
    fn a_workspace_path_needing_json_escapes_is_still_matched() {
        let file = |cwd: &str| serde_json::to_vec(&serde_json::json!({ "turns": [{ "cwd": cwd }] })).unwrap();
        for cwd in [r"D:\repos\app","/work/a \"quoted\" name", "/work/naïve/ünïcode", "/work/tab\there"] {
            assert!(may_name(&file(cwd), &serde_json::to_string(cwd).unwrap()), "{cwd}");
        }
        // Written some other way, with the same path escaped: read rather than skipped.
        assert!(may_name(br#"{"turns":[{"cwd":"/work/na\u00efve"}]}"#, &serde_json::to_string("/work/naïve").unwrap()));
    }

    pub(super) fn fixture() -> (tempfile::TempDir, index::SessionEntry) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        git::run(p, &["init", "-q", "-b", "main"]).unwrap();
        git::run(p, &["config", "core.autocrlf", "false"]).unwrap();
        git::run(p, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(p, &["config", "user.name", "Test"]).unwrap();
        std::fs::write(p.join("a.txt"), "initial\n").unwrap();
        git::run(p, &["add", "."]).unwrap();
        git::run(p, &["commit", "-qm", "Initial"]).unwrap();
        let session = crate::session_ops::create_quick_chat_entry(crate::session_ops::NewQuickChat {
            cwd: Some(p.to_str().unwrap().into()),
            tab: Some(crate::session_ops::NewTab {
                transport: Default::default(),
                harness: "claude".into(),
                model: String::new(),
                effort: None,
                permission_mode: None,
            }),
            ..Default::default()
        })
        .unwrap();
        (dir, session)
    }
    pub(super) fn prompt(queued: bool) -> Payload {
        Payload::UserMessage {
            author: None, bot: None,
            text: "Change it".into(),
            images: vec![],
            files: Vec::new(),
            baseline: None,
            queued,
            cwd: None,
        }
    }
    fn started(prompt_seq: Option<u64>, auto: bool) -> Payload {
        Payload::TurnStarted {
            model: None,
            provider_session_id: None,
            prompt_seq,
            started_by: auto.then(|| "Scheduled task".into()),
            initiating_prompt: None,
        }
    }
    pub(super) fn done() -> Payload {
        Payload::TurnCompleted {
            status: TurnStatus::Ok,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: false,
            detail: None,
        }
    }
    fn observe_at(session: &index::SessionEntry, seq: u64, mut event: Payload) {
        observe(&session.id, &session.tabs[0].id, seq, &mut event).unwrap();
    }

    #[test]
    fn captures_composer_queued_and_cli_started_turns_and_prunes_refs() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        observe_at(&session, 2, started(None, false)); // provider acknowledgement
        std::fs::write(repo.path().join("a.txt"), "first\n").unwrap();
        observe_at(&session, 3, prompt(true));
        observe_at(&session, 4, done());
        observe_at(&session, 5, started(Some(3), false));
        std::fs::write(repo.path().join("a.txt"), "queued\n").unwrap();
        observe_at(&session, 6, done());
        observe_at(&session, 7, started(None, true));
        std::fs::write(repo.path().join("new.txt"), "autonomous\n").unwrap();
        observe_at(&session, 8, done());
        let state = load(&session.id, tab).unwrap();
        assert_eq!(state.turns.iter().map(|t| t.seq).collect::<Vec<_>>(), vec![1, 5, 7]);
        assert_eq!(state.turns[2].number, 3);
        git::run(repo.path(), &["gc", "--prune=now"]).unwrap();
        for turn in &state.turns {
            for (edge, tree) in [("start", &turn.start), ("end", turn.end.as_ref().unwrap())] {
                let name = trees::reference(&session.id, &format!("{tab}-{}", turn.seq), edge).unwrap();
                assert_eq!(git::run(repo.path(), &["rev-parse", &name]).unwrap().trim(), tree);
                git::run(repo.path(), &["cat-file", "-e", tree]).unwrap();
            }
        }
        prune(&session).unwrap();
        assert!(git::run(repo.path(), &["for-each-ref", "refs/raccoon-checkpoints"]).unwrap().is_empty());
        assert!(get(&session.id, tab, 1).unwrap().is_none());
    }

    #[test]
    fn a_ledger_a_crash_left_unreadable_is_built_anew_and_no_checkpoint_is_lost() {
        let _home = store::temp_home();
        let zeros: fn(&[u8]) -> Vec<u8> = |good| vec![0; good.len()];
        let cut_off: fn(&[u8]) -> Vec<u8> = |good| good[..good.len() / 2].to_vec();
        let empty: fn(&[u8]) -> Vec<u8> = |_| Vec::new();
        for broken in [zeros, cut_off, empty] {
            let (repo, session) = fixture();
            let tab = &session.tabs[0].id;
            let turn = |seq: u64| {
                observe_at(&session, seq, prompt(false));
                std::fs::write(repo.path().join("a.txt"), format!("{seq}\n")).unwrap();
                observe_at(&session, seq + 1, done());
            };
            // By name the oldest comes last: "…-100", "…-20", "…-5".
            for seq in [5, 20, 100] {
                turn(seq);
            }
            let ledger = repo.path().join(".git/raccoon-checkpoint-retention.json");
            let bytes = broken(&std::fs::read(&ledger).unwrap());
            std::fs::write(&ledger, &bytes).unwrap();

            // Reading a card needs no ledger, and leaves it alone.
            assert!(get(&session.id, tab, 100).unwrap().unwrap().unavailable_reason.is_none());
            assert_eq!(std::fs::read(&ledger).unwrap(), bytes);

            turn(200);
            let there = |seq: u64| ["start", "end"].iter().all(|edge| trees::exists(repo.path(), &session.id, &format!("{tab}-{seq}"), edge).unwrap());
            assert!([5, 20, 100, 200].into_iter().all(there), "the new checkpoint is there, and so are the old ones");
            let aside: Vec<_> = std::fs::read_dir(repo.path().join(".git")).unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| path.file_name().unwrap().to_string_lossy().starts_with("raccoon-checkpoint-retention.json.corrupt."))
                .collect();
            assert_eq!(aside.len(), 1);
            assert_eq!(std::fs::read(&aside[0]).unwrap(), bytes, "set aside as it was");

            // The limit still takes the oldest first.
            trees::enforce_retention(repo.path(), 2, u64::MAX).unwrap();
            assert_eq!([5, 20, 100, 200].map(there), [false, false, true, true]);
            assert!(undo(&session.id, tab, 200, None).unwrap().undone);
            assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "100\n");
        }
    }

    #[test]
    fn an_older_backup_that_comes_back_after_a_power_cut_is_not_restored() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (p, tab) = (repo.path(), &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        std::fs::write(p.join("a.txt"), "edited\n").unwrap();
        observe_at(&session, 2, done());
        assert!(undo(&session.id, tab, 1, None).unwrap().undone);
        assert!(get(&session.id, tab, 1).unwrap().unwrap().backup_ref.is_some());
        let undone = std::fs::read(p.join("a.txt")).unwrap();
        // Another value of the same name in packed-refs, and the newest one emptied.
        let name = trees::reference(&session.id, &format!("{tab}-1"), "before-undo").unwrap();
        let saved = git::run(p, &["rev-parse", &name]).unwrap().trim().to_string();
        git::run(p, &["update-ref", &name, "HEAD^{tree}"]).unwrap();
        git::run(p, &["pack-refs", "--all"]).unwrap();
        git::run(p, &["update-ref", &name, &saved]).unwrap();
        std::fs::write(p.join(".git").join(&name), [0; 41]).unwrap();
        assert_eq!(trees::refs::set_aside_unreadable(&git::common_dir(p).unwrap()), [name]);

        assert!(get(&session.id, tab, 1).unwrap().unwrap().backup_ref.is_none());
        let error = restore_undo(&session.id, tab, 1, None).err().unwrap().to_string();
        assert!(error.contains("damaged when the computer stopped"), "{error}");
        assert_eq!(std::fs::read(p.join("a.txt")).unwrap(), undone);
    }

    #[test]
    fn a_turn_the_last_runtime_left_open_is_closed_and_undo_stops_asking_because_of_it() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        let (id, tab) = (&session.id, &session.tabs[0].id);
        let (peer_id, peer_tab) = (&peer.id, &peer.tabs[0].id);
        let edit = |chat: &index::SessionEntry, seq: u64, file: &str| {
            observe_at(chat, seq, prompt(false));
            std::fs::write(repo.path().join(file), format!("{seq}\n")).unwrap();
            observe_at(chat, seq + 1, done());
        };
        observe_at(&peer, 1, prompt(false));
        edit(&session, 1, "beside.txt");
        assert!(retention_state(&root(&session.cwd).unwrap()).unwrap().running);

        let started = chrono::Utc::now().timestamp_micros();
        let nobody = |_: &str, _: &str| false;
        let closed = close_orphans(started, nobody, nobody).unwrap();
        assert_eq!(closed, Closed { checkouts: BTreeSet::from([root(&session.cwd).unwrap()]), ..Closed::default() });
        assert_eq!(close_orphans(started, nobody, nobody).unwrap(), Closed::default(), "once is enough");
        assert!(!retention_state(&root(&session.cwd).unwrap()).unwrap().running);
        assert_eq!(why_not(peer_id, peer_tab, 1).as_deref(), Some(Edge::End.reason()));

        edit(&session, 3, "after.txt");
        assert!(undo(id, tab, 3, None).unwrap().undone, "a turn after the start is sure of its files");
        assert_eq!(undo(id, tab, 1, None).unwrap().overlap, ["beside.txt"], "one that ran beside it still asks");

        // The next message does not give it an end: these are not the files it left.
        std::fs::write(repo.path().join("mine.txt"), "mine\n").unwrap();
        edit(&peer, 5, "peer.txt");
        let state = load(peer_id, peer_tab).unwrap();
        assert_eq!(state.turns.iter().map(|turn| (turn.seq, turn.end.is_some())).collect::<Vec<_>>(), [(1, false), (5, true)]);
        assert_eq!(why_not(peer_id, peer_tab, 1).as_deref(), Some(Edge::End.reason()));
        assert!(undo(peer_id, peer_tab, 5, None).unwrap().undone);
    }

    #[test]
    fn a_turn_whose_agent_runs_or_goes_on_is_left_open() {
        let _home = store::temp_home();
        let (_repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        let is_open = || load(id, tab).unwrap().turns[0].open();
        let (all, nobody) = (|_: &str, _: &str| true, |_: &str, _: &str| false);
        let before = chrono::Utc::now().timestamp_micros();
        observe_at(&session, 1, prompt(false));
        assert_eq!(close_orphans(before, nobody, nobody).unwrap(), Closed::default());
        assert!(is_open(), "it began after the start");

        let started = chrono::Utc::now().timestamp_micros();
        assert_eq!(close_orphans(started, all, nobody).unwrap(), Closed::default());
        assert!(is_open(), "its agent was handed over");
        let waiting = close_orphans(started, nobody, all).unwrap().waiting;
        assert_eq!(waiting, BTreeSet::from([(id.clone(), tab.clone())]));
        assert!(is_open(), "it goes on by itself");
        assert_eq!(close_tabs(started, waiting.clone(), all).waiting, waiting, "and is still waited for at the next look");
        assert!(is_open());
        assert_eq!(close_tabs(started, waiting, nobody).waiting, BTreeSet::new());
        assert!(!is_open(), "it did not go on after all");
    }

    #[test]
    fn undo_asks_for_a_turn_that_a_message_ended_after_a_restart_whether_or_not_it_was_closed_by_then() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        // Nothing has been closed yet. The person works on before the next message, their own or the one
        // that goes on, and the turn's end holds that too.
        runtime_starts(Default::default());
        std::fs::write(repo.path().join("mine.txt"), "mine\n").unwrap();
        observe_at(&session, 3, prompt(false));
        std::fs::write(repo.path().join("b.txt"), "went on\n").unwrap();
        observe_at(&session, 4, done());
        assert_eq!(why_not(id, tab, 1), None, "it can be undone");
        let asks = undo(id, tab, 1, None).unwrap();
        assert!(!asks.undone);
        assert_eq!(asks.overlap, ["a.txt", "mine.txt"]);
        assert!(undo(id, tab, 3, None).unwrap().undone, "the turn it went on with is sure");

        // One whose agent was handed over never stopped: its end is its own.
        observe_at(&session, 5, prompt(false));
        std::fs::write(repo.path().join("c.txt"), "agent\n").unwrap();
        runtime_starts([(id.clone(), tab.clone())].into());
        observe_at(&session, 7, prompt(false));
        observe_at(&session, 8, done());
        assert!(undo(id, tab, 5, None).unwrap().undone);
    }

    #[test]
    fn undo_asks_for_a_turn_that_ended_without_a_message_after_a_restart() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        runtime_starts(Default::default());
        std::fs::write(repo.path().join("mine.txt"), "mine\n").unwrap();
        // The agent began by itself, and its end is the end of the turn that was left open.
        observe_at(&session, 2, done());
        let asks = undo(id, tab, 1, None).unwrap();
        assert!(!asks.undone);
        assert_eq!(asks.overlap, ["a.txt", "mine.txt"]);
        assert_eq!(std::fs::read_to_string(repo.path().join("mine.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn a_chat_can_be_reset_to_before_a_turn_that_was_closed() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "half done\n").unwrap();
        close_orphans(chrono::Utc::now().timestamp_micros(), |_, _| false, |_, _| false).unwrap();
        let after = plan_reset_with_boundary(id, tab, 1, ResetBoundary::AfterTurn).err().unwrap().to_string();
        assert!(after.starts_with(Edge::End.reason()), "{after}");
        let before = plan_reset_with_boundary(id, tab, 1, ResetBoundary::BeforeTurn).unwrap();
        assert_eq!(before.overlap, ["a.txt"], "it asks first: whose edit that is, is not known");
        apply_reset(id, tab, &before, "generation").unwrap();
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "initial\n");
    }

    #[test]
    fn work_without_a_checkpoint_that_the_last_runtime_left_is_over_too() {
        let _home = store::temp_home();
        let (_repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        observe_at(&session, 2, done());
        let mut state = load(id, tab).unwrap();
        let cwd = state.turns[0].cwd.clone();
        state.unpictured.push(Unpictured { cwd, from: 1, until: None });
        save(id, tab, &state).unwrap();
        let started = chrono::Utc::now().timestamp_micros();
        close_orphans(started, |_, _| false, |_, _| false).unwrap();
        assert_eq!(load(id, tab).unwrap().unpictured[0].until, Some(started));
    }

    /// What a computer that stops can leave of a file: zeros, or its first half.
    fn damage(session: &str, tab: &str, zeros: bool) -> Vec<u8> {
        let path = file(session, tab).unwrap();
        let good = std::fs::read(&path).unwrap();
        let bytes = if zeros { vec![0; good.len()] } else { good[..good.len() / 2].to_vec() };
        std::fs::write(&path, &bytes).unwrap();
        bytes
    }

    fn why_not(session: &str, tab: &str, seq: u64) -> Option<String> {
        let turn = get(session, tab, seq).unwrap().unwrap();
        assert_eq!(turn.unrecorded, turn.files.is_empty());
        turn.unavailable_reason
    }

    #[test]
    fn a_chat_whose_undo_record_is_damaged_goes_on_and_says_which_turns_are_lost() {
        let _home = store::temp_home();
        for zeros in [true, false] {
            let (repo, session) = fixture();
            let (id, tab) = (&session.id, &session.tabs[0].id);
            observe_at(&session, 1, prompt(false));
            std::fs::write(repo.path().join("a.txt"), "first\n").unwrap();
            observe_at(&session, 2, done());
            let bytes = damage(id, tab, zeros);

            assert!(pending(id, tab).unwrap().is_empty(), "the next message asks this first");
            assert_eq!(why_not(id, tab, 1).as_deref(), Some(LOST_RECORD));
            assert_eq!(std::fs::read(file(id, tab).unwrap()).unwrap(), bytes, "reading leaves the file alone");

            observe_at(&session, 3, prompt(false));
            std::fs::write(repo.path().join("a.txt"), "second\n").unwrap();
            observe_at(&session, 4, done());
            assert_eq!(why_not(id, tab, 3), None);
            assert_eq!(why_not(id, tab, 1).as_deref(), Some(LOST_RECORD), "still said once a new record stands");
            assert!(undo(id, tab, 3, None).unwrap().undone);
            assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "first\n");
            assert!(get(id, tab, 9).unwrap().is_none(), "a later turn that is not known is not called lost");

            let aside: Vec<_> = std::fs::read_dir(file(id, tab).unwrap().parent().unwrap()).unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| path.to_string_lossy().contains(".json.corrupt."))
                .collect();
            assert_eq!(aside.len(), 1);
            assert_eq!(std::fs::read(&aside[0]).unwrap(), bytes, "set aside as it was");
        }
    }

    #[test]
    fn undo_asks_when_the_record_of_another_chat_here_is_damaged_but_only_for_turns_of_that_time() {
        let _home = store::temp_home();
        for zeros in [true, false] {
            let (repo, session) = fixture();
            let peer = second_tab(&session, true);
            let (id, tab) = (&session.id, &session.tabs[0].id);
            observe_at(&peer, 1, prompt(false));
            observe_at(&session, 1, prompt(false));
            std::fs::write(repo.path().join("a.txt"), "both\n").unwrap();
            observe_at(&peer, 2, done());
            damage(&peer.id, &peer.tabs[0].id, zeros);
            observe_at(&session, 2, done());

            observe_at(&session, 3, prompt(false));
            std::fs::write(repo.path().join("b.txt"), "alone\n").unwrap();
            observe_at(&session, 4, done());
            assert!(undo(id, tab, 3, None).unwrap().undone, "a turn after the damage was found is sure of its files");

            let first = undo(id, tab, 1, None).unwrap();
            assert!(!first.undone);
            assert_eq!(first.overlap, ["a.txt"]);
            assert_eq!(why_not(&peer.id, &peer.tabs[0].id, 1).as_deref(), Some(LOST_RECORD));
        }
    }

    #[test]
    fn a_damaged_undo_record_still_stands_when_no_new_one_can_be_written() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&peer, 1, prompt(false));
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "both\n").unwrap();
        observe_at(&peer, 2, done());
        observe_at(&session, 2, done());
        let bytes = damage(&peer.id, &peer.tabs[0].id, true);
        let path = file(&peer.id, &peer.tabs[0].id).unwrap();
        // A folder where the new record is written first, as a full disk would refuse it.
        let next = path.with_extension(format!("tmp.{}", std::process::id()));
        std::fs::create_dir(&next).unwrap();
        assert!(observe(&peer.id, &peer.tabs[0].id, 3, &mut prompt(false)).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let copies = || std::fs::read_dir(path.parent().unwrap()).unwrap().filter(|entry| entry.as_ref().unwrap().file_name().to_string_lossy().contains(".corrupt.")).count();
        assert_eq!(copies(), 0, "a copy for each try would fill the disk");
        assert_eq!(undo(id, tab, 1, None).unwrap().overlap, ["a.txt"], "what was lost there is still known");

        std::fs::remove_dir(&next).unwrap();
        observe_at(&peer, 4, prompt(false));
        assert_eq!(copies(), 1);
        assert_eq!(why_not(&peer.id, &peer.tabs[0].id, 1).as_deref(), Some(LOST_RECORD));
    }

    #[test]
    fn a_damaged_undo_record_whose_folder_is_not_known_makes_undo_ask_everywhere_until_then() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "both\n").unwrap();
        observe_at(&session, 2, done());
        // Saved while Git did not answer.
        let lost = Damaged { at: chrono::Utc::now().timestamp_micros(), cwd: String::new(), in_place: false };
        save(&peer.id, &peer.tabs[0].id, &State { damaged: Some(lost), ..State::default() }).unwrap();
        observe_at(&session, 3, prompt(false));
        std::fs::write(repo.path().join("b.txt"), "alone\n").unwrap();
        observe_at(&session, 4, done());

        for read_from_disk in [false, true] {
            if read_from_disk { CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear(); }
            assert_eq!(undo(id, tab, 1, None).unwrap().overlap, ["a.txt"]);
        }
        assert!(undo(id, tab, 3, None).unwrap().undone, "not for ever");
    }

    #[test]
    fn a_chat_with_a_damaged_undo_record_can_be_deleted_and_undo_beside_it_still_asks() {
        let _home = store::temp_home();
        for zeros in [true, false] {
            let (repo, session) = fixture();
            let peer = second_tab(&session, true);
            let (id, tab) = (&session.id, &session.tabs[0].id);
            observe_at(&peer, 1, prompt(false));
            observe_at(&session, 1, prompt(false));
            std::fs::write(repo.path().join("a.txt"), "both\n").unwrap();
            damage(&peer.id, &peer.tabs[0].id, zeros);
            crate::session_ops::remove_session_entries(std::slice::from_ref(&peer)).unwrap();
            observe_at(&session, 2, done());
            assert_eq!(undo(id, tab, 1, None).unwrap().overlap, ["a.txt"]);
        }
    }

    #[test]
    fn a_turn_whose_files_could_not_be_saved_says_so() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        let (index, kept) = (repo.path().join(".git/index"), repo.path().join(".git/index-kept"));
        // A folder in the index's place: Git still knows the checkout, but no snapshot can be taken.
        let fails = |seq: u64, mut event: Payload| {
            std::fs::rename(&index, &kept).unwrap();
            std::fs::create_dir(&index).unwrap();
            assert!(observe(id, tab, seq, &mut event).is_err());
            std::fs::remove_dir(&index).unwrap();
            std::fs::rename(&kept, &index).unwrap();
        };
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "first\n").unwrap();
        fails(2, done());
        assert_eq!(why_not(id, tab, 1).as_deref(), Some(Edge::End.reason()));

        std::fs::write(repo.path().join("a.txt"), "mine\n").unwrap();
        observe_at(&session, 3, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "second\n").unwrap();
        observe_at(&session, 4, done());
        assert_eq!(why_not(id, tab, 1).as_deref(), Some(Edge::End.reason()), "the next message ended it, with edits that are not its own");
        assert!(undo(id, tab, 1, None).is_err());
        assert_eq!(why_not(id, tab, 3), None);
        assert!(undo(id, tab, 3, None).unwrap().undone);

        fails(5, prompt(false));
        observe_at(&session, 6, done());
        assert_eq!(why_not(id, tab, 5).as_deref(), Some(Edge::Start.reason()));
    }

    /// An event whose picture fails: with a folder in the index's place Git still knows the checkout.
    fn fails_at(repo: &Path, session: &index::SessionEntry, seq: u64, mut event: Payload) {
        let (index, kept) = (repo.join(".git/index"), repo.join(".git/index-kept"));
        std::fs::rename(&index, &kept).unwrap();
        std::fs::create_dir(&index).unwrap();
        assert!(observe(&session.id, &session.tabs[0].id, seq, &mut event).is_err());
        std::fs::remove_dir(&index).unwrap();
        std::fs::rename(&kept, &index).unwrap();
    }

    #[test]
    fn undo_asks_beside_a_turn_whose_beginning_could_not_be_saved_until_that_turn_is_over() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        fails_at(repo.path(), &peer, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "the other chat's\n").unwrap();
        observe_at(&session, 2, done());
        assert_eq!(undo(id, tab, 1, None).unwrap().overlap, ["a.txt"]);

        // Over once that turn has ended.
        observe_at(&peer, 2, done());
        observe_at(&session, 3, prompt(false));
        std::fs::write(repo.path().join("b.txt"), "alone\n").unwrap();
        observe_at(&session, 4, done());
        assert!(undo(id, tab, 3, None).unwrap().undone);

        // Deleted with its chat, it is still known to the one beside it.
        observe_at(&session, 5, prompt(false));
        fails_at(repo.path(), &peer, 5, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "the other chat's again\n").unwrap();
        crate::session_ops::remove_session_entries(std::slice::from_ref(&peer)).unwrap();
        observe_at(&session, 6, done());
        assert_eq!(undo(id, tab, 5, None).unwrap().overlap, ["a.txt"]);
    }

    #[test]
    fn a_turn_still_open_when_the_next_beginning_fails_is_not_undone_with_the_work_of_both() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "first\n").unwrap();
        fails_at(repo.path(), &session, 3, prompt(false));
        std::fs::write(repo.path().join("b.txt"), "second\n").unwrap();
        observe_at(&session, 4, done());
        assert_eq!(why_not(id, tab, 1).as_deref(), Some(Edge::End.reason()));
        assert!(undo(id, tab, 1, None).is_err());
        assert_eq!(why_not(id, tab, 3).as_deref(), Some(Edge::Start.reason()));

        // A message later all is as usual.
        observe_at(&session, 5, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "third\n").unwrap();
        observe_at(&session, 6, done());
        assert!(undo(id, tab, 5, None).unwrap().undone);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "first\n");

        // The provider's word that it took a message begins nothing, so nothing failed with it.
        observe_at(&session, 7, prompt(false));
        remember_failure(id, tab, 8, Edge::Start, &started(None, false), 0).unwrap();
        std::fs::write(repo.path().join("a.txt"), "fourth\n").unwrap();
        observe_at(&session, 9, done());
        assert_eq!(why_not(id, tab, 7), None);
        assert!(get(id, tab, 8).unwrap().is_none());
    }

    #[test]
    fn a_fork_or_a_reset_after_a_turn_without_a_picture_does_not_take_the_turn_before() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "first\n").unwrap();
        observe_at(&session, 2, done());
        fails_at(repo.path(), &session, 3, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "second\n").unwrap();
        observe_at(&session, 4, done());
        let fork = |end_seq: u64| turn_end(id, tab, end_seq, None).map(|_| ()).map_err(|error| error.to_string());
        let reset = |end_seq: u64, boundary: ResetBoundary| plan_reset_with_boundary(id, tab, end_seq, boundary).map(|_| ()).map_err(|error| error.to_string());
        let why = Edge::Start.reason();
        assert_eq!(fork(4).unwrap_err(), why);
        assert_eq!(reset(4, ResetBoundary::AfterTurn).unwrap_err(), format!("{why} Reset the chat without files."));
        assert_eq!(reset(3, ResetBoundary::BeforeTurn).unwrap_err(), format!("{why} Reset the chat without files."));
        assert!(fork(2).is_ok() && reset(2, ResetBoundary::AfterTurn).is_ok(), "the turn before is as good as ever");

        // Cut off by a reset it is in no one's way, and it is again once the reset is taken back.
        sync_live_turns(id, tab, &[1].into()).unwrap();
        assert!(fork(4).is_ok());
        sync_live_turns(id, tab, &[1, 3].into()).unwrap();
        assert!(fork(4).is_err());
        // The next turn has its own picture.
        observe_at(&session, 5, prompt(false));
        observe_at(&session, 6, done());
        assert!(fork(6).is_ok());
        // One whose end failed says so at once, not only after the next message.
        observe_at(&session, 7, prompt(false));
        fails_at(repo.path(), &session, 8, done());
        assert_eq!(fork(8).unwrap_err(), Edge::End.reason());
    }

    #[test]
    fn deleting_a_chat_asks_git_as_often_after_many_turns_without_a_picture_as_after_one() {
        let _home = store::temp_home();
        let starts = |failed: u64| {
            let (repo, session) = fixture();
            let peer = second_tab(&session, true);
            observe_at(&session, 1, prompt(false));
            std::fs::write(repo.path().join("a.txt"), "both\n").unwrap();
            for seq in 0..failed {
                fails_at(repo.path(), &peer, 2 * seq + 1, prompt(false));
                observe_at(&peer, 2 * seq + 2, done());
            }
            observe_at(&session, 2, done());
            git::take_starts_for_test();
            prune(&peer).unwrap();
            let starts = git::take_starts_for_test();
            assert!(load(&session.id, &session.tabs[0].id).unwrap().turns[0].concurrent_unknown);
            starts
        };
        // What Git is asked once for the whole process is asked here.
        starts(1);
        assert_eq!(starts(5), starts(1));
    }

    #[test]
    fn a_record_that_became_good_again_is_not_set_aside_by_the_chat_beside_it() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        let peer_tab = &peer.tabs[0].id;
        observe_at(&peer, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "theirs\n").unwrap();
        observe_at(&peer, 2, done());
        let path = file(&peer.id, peer_tab).unwrap();
        let good = std::fs::read(&path).unwrap();
        damage(&peer.id, peer_tab, true);
        let cwd = root(&session.cwd).unwrap();
        let (_, _, state) = workspace_states(&cwd).unwrap().into_iter().find(|(owner, _, _)| *owner == peer.id).unwrap();
        // Written meanwhile by its own chat, from another checkout.
        std::fs::write(&path, &good).unwrap();
        save_beside(&peer.id, peer_tab, &state).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), good);
        // Still damaged, it is replaced.
        damage(&peer.id, peer_tab, true);
        save_beside(&peer.id, peer_tab, &state).unwrap();
        assert!(!is_damaged(&path).unwrap());
    }

    #[test]
    fn a_list_built_anew_drops_turns_from_before_times_were_kept_first() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        let turn = |seq: u64| {
            observe_at(&session, seq, prompt(false));
            std::fs::write(repo.path().join("a.txt"), format!("{seq}\n")).unwrap();
            observe_at(&session, seq + 1, done());
        };
        for seq in [5, 20, 100] { turn(seq); }
        let mut state = load(&session.id, tab).unwrap();
        state.turns[0].started_at = None;
        save(&session.id, tab, &state).unwrap();
        std::fs::write(repo.path().join(".git/raccoon-checkpoint-retention.json"), []).unwrap();
        turn(200);
        trees::enforce_retention(repo.path(), 2, u64::MAX).unwrap();
        let there = |seq: u64| trees::exists(repo.path(), &session.id, &format!("{tab}-{seq}"), "end").unwrap();
        assert_eq!([5, 20, 100, 200].map(there), [false, false, true, true]);
    }

    #[test]
    fn a_discard_is_told_to_a_chat_that_lost_its_record_until_it_has_a_turn_again() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (id, tab) = (&session.id, &session.tabs[0].id);
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "the agent's\n").unwrap();
        observe_at(&session, 2, done());
        damage(id, tab, true);
        discard(&session.cwd, "a.txt", None, None).unwrap();
        assert_eq!(context(&pending(id, tab).unwrap()), "The user reverted \"a.txt\".");
        observe_at(&session, 3, prompt(false));
        std::fs::write(repo.path().join("b.txt"), "later\n").unwrap();
        observe_at(&session, 4, done());
        std::fs::write(repo.path().join("a.txt"), "by hand\n").unwrap();
        discard(&session.cwd, "a.txt", None, None).unwrap();
        assert_eq!(pending(id, tab).unwrap().len(), 1);
    }

    #[test]
    fn latest_undo_is_exact_and_notes_survive_reload_and_are_acknowledged_once() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "changed\n").unwrap();
        observe_at(&session, 2, done());
        assert!(undo(&session.id, tab, 1, None).unwrap().undone);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "initial\n");
        assert!(get(&session.id, tab, 1).unwrap().unwrap().reviewed);
        let notes = pending(&session.id, tab).unwrap();
        assert_eq!(context(&notes), "The user reverted \"a.txt\" from turn 1.");
        assert_eq!(
            pending(&session.id, tab).unwrap().len(),
            1,
            "reading does not consume context on failed admission"
        );
        acknowledge(&session.id, tab, &notes).unwrap();
        acknowledge(&session.id, tab, &notes).unwrap();
        assert!(pending(&session.id, tab).unwrap().is_empty());
    }

    #[test]
    fn overlap_never_changes_files_until_confirmed_and_a_stale_confirmation_is_refused() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "first\n").unwrap();
        observe_at(&session, 2, done());
        observe_at(&session, 3, started(None, true));
        std::fs::write(repo.path().join("a.txt"), "later\n").unwrap();
        observe_at(&session, 4, done());
        let preview = undo(&session.id, tab, 1, None).unwrap();
        assert_eq!(preview.overlap, vec!["a.txt"]);
        assert!(!preview.undone);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "later\n");
        assert!(pending(&session.id, tab).unwrap().is_empty());
        std::fs::write(repo.path().join("a.txt"), "user edit\n").unwrap();
        let stale = undo(&session.id, tab, 1, Some(&preview.token)).unwrap();
        assert!(!stale.undone);
        assert!(undo(&session.id, tab, 1, Some(&stale.token)).unwrap().undone);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "initial\n");
    }

    #[test]
    fn keep_is_durable_and_discard_queues_provenance_without_consuming_other_notes() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "first\n").unwrap();
        observe_at(&session, 2, done());
        keep(&session.id, tab, 1).unwrap();
        assert!(get(&session.id, tab, 1).unwrap().unwrap().reviewed);
        assert!(undo(&session.id, tab, 1, None).is_err());
        discard(repo.path().to_str().unwrap(), "a.txt", None, None).unwrap();
        let first = pending(&session.id, tab).unwrap();
        assert!(context(&first).contains("from turn 1"));
        std::fs::write(repo.path().join("new.txt"), "user\n").unwrap();
        discard(repo.path().to_str().unwrap(), "new.txt", None, None).unwrap();
        assert!(!repo.path().join("new.txt").exists());
        acknowledge(&session.id, tab, &first).unwrap();
        assert!(pending(&session.id, tab).unwrap().is_empty(), "a user-created file has no agent provenance");
    }
    #[test]
    fn ignored_files_still_trigger_overlap_when_the_user_recreates_them() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let p = repo.path();
        let tab = &session.tabs[0].id;
        std::fs::write(p.join("before.txt"), "before\n").unwrap();
        observe_at(&session, 1, prompt(false));
        std::fs::remove_file(p.join("before.txt")).unwrap();
        std::fs::write(p.join(".gitignore"), "before.txt\n").unwrap();
        observe_at(&session, 2, done());
        std::fs::write(p.join("before.txt"), "user recreated\n").unwrap();
        let preview = undo(&session.id, tab, 1, None).unwrap();
        assert!(!preview.undone);
        assert!(preview.overlap.contains(&"before.txt".to_string()));
        assert_eq!(std::fs::read_to_string(p.join("before.txt")).unwrap(), "user recreated\n");
    }

    #[test]
    fn pruning_a_removed_worktree_uses_the_saved_common_git_directory() {
        let _home = store::temp_home();
        let (repo, mut session) = fixture();
        let worktrees = tempfile::tempdir().unwrap();
        let wt = worktrees.path().join("work");
        git::run(repo.path(), &["worktree", "add", "-q", "-b", "work", wt.to_str().unwrap()]).unwrap();
        session.cwd = wt.to_str().unwrap().to_string();
        index::update(|entries| {
            entries.iter_mut().find(|e| e.id == session.id).unwrap().cwd = session.cwd.clone();
            Ok(())
        })
        .unwrap();
        observe_at(&session, 1, prompt(false));
        observe_at(&session, 2, done());
        git::run(repo.path(), &["worktree", "remove", wt.to_str().unwrap()]).unwrap();
        prune(&session).unwrap();
        assert!(git::run(repo.path(), &["for-each-ref", "refs/raccoon-checkpoints"]).unwrap().is_empty());
    }
    pub(super) fn second_tab(session: &index::SessionEntry, other_session: bool) -> index::SessionEntry {
        let tab = crate::session_ops::NewTab {
            transport: Default::default(),
            harness: "claude".into(),
            model: String::new(),
            effort: None,
            permission_mode: None,
        };
        if other_session {
            crate::session_ops::create_quick_chat_entry(crate::session_ops::NewQuickChat {
                cwd: Some(session.cwd.clone()),
                tab: Some(tab),
                ..Default::default()
            })
            .unwrap()
        } else {
            let added = crate::session_ops::add_tab_entry(&session.id, &tab).unwrap();
            let mut peer = session.clone();
            peer.tabs = vec![added];
            peer
        }
    }

    #[test]
    fn concurrent_sibling_and_other_session_edits_need_confirmation_and_can_be_recovered() {
        let _home = store::temp_home();
        for other_session in [false, true] {
            let (repo, session) = fixture();
            let peer = second_tab(&session, other_session);
            let tab = &session.tabs[0].id;
            observe_at(&session, 1, prompt(false));
            std::fs::write(repo.path().join("a.txt"), "first agent\n").unwrap();
            observe_at(&peer, 1, prompt(false));
            std::fs::write(repo.path().join("b.txt"), "second agent\n").unwrap();
            observe_at(&peer, 2, done());
            // Even removing the other conversation before the first finishes must
            // not erase evidence that its work was included in the first snapshot.
            if other_session {
                crate::session_ops::remove_session_entries(std::slice::from_ref(&peer)).unwrap();
            }
            observe_at(&session, 2, done());
            let preview = undo(&session.id, tab, 1, None).unwrap();
            assert!(!preview.undone);
            assert!(preview.overlap.contains(&"b.txt".into()), "{other_session}");
            assert_eq!(std::fs::read_to_string(repo.path().join("b.txt")).unwrap(), "second agent\n");
            assert!(pending(&session.id, tab).unwrap().is_empty());
            let undone = undo(&session.id, tab, 1, Some(&preview.token)).unwrap();
            assert!(undone.undone);
            assert!(get(&session.id, tab, 1).unwrap().unwrap().backup_ref.is_some());
            assert!(!repo.path().join("b.txt").exists());
            assert!(restore_undo(&session.id, tab, 1, None).unwrap().undone);
            assert_eq!(std::fs::read_to_string(repo.path().join("b.txt")).unwrap(), "second agent\n");
            assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "first agent\n");
            assert!(pending(&session.id, tab).unwrap().is_empty(), "an unsent revert note is cancelled by recovery");
        }
    }

    #[test]
    fn peer_turn_spanning_both_boundaries_is_reported_but_earlier_turns_are_not() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        let tab = &session.tabs[0].id;
        observe_at(&peer, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "earlier\n").unwrap();
        observe_at(&peer, 2, done());
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "first\n").unwrap();
        observe_at(&session, 2, done());
        assert!(undo(&session.id, tab, 1, None).unwrap().undone, "an earlier nonoverlapping peer is harmless");
        observe_at(&peer, 3, prompt(false));
        observe_at(&session, 3, prompt(false));
        std::fs::write(repo.path().join("b.txt"), "peer work\n").unwrap();
        observe_at(&session, 4, done());
        observe_at(&peer, 4, done());
        let preview = undo(&session.id, tab, 3, None).unwrap();
        assert!(!preview.undone);
        assert!(preview.overlap.contains(&"b.txt".into()));
    }

    #[test]
    fn backup_recovery_rechecks_newer_edits_and_stale_confirmations() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "staged agent\n").unwrap();
        git::run(repo.path(), &["add", "a.txt"]).unwrap();
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        observe_at(&session, 2, done());
        undo(&session.id, tab, 1, None).unwrap();
        // Existing Undo backups from before backup metadata was introduced remain recoverable.
        let mut state = load(&session.id, tab).unwrap();
        state.turns[0].backup = None;
        save(&session.id, tab, &state).unwrap();
        std::fs::write(repo.path().join("a.txt"), "later user\n").unwrap();
        let preview = restore_undo(&session.id, tab, 1, None).unwrap();
        assert!(!preview.undone);
        std::fs::write(repo.path().join("a.txt"), "newest user\n").unwrap();
        let stale = restore_undo(&session.id, tab, 1, Some(&preview.token)).unwrap();
        assert!(!stale.undone);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "newest user\n");
        assert!(restore_undo(&session.id, tab, 1, Some(&stale.token)).unwrap().undone);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "agent\n");
        assert_eq!(git::run(repo.path(), &["show", ":a.txt"]).unwrap(), "staged agent\n");
    }

    #[test]
    fn discard_allows_waiting_agents_and_only_notifies_conversations_with_provenance() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, false);
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        observe_at(&session, 2, done());
        index::update_tab(&session.id, &peer.tabs[0].id, |t| {
            t.status = index::TabStatus::Waiting;
            Ok(())
        })
        .unwrap();
        discard(repo.path().to_str().unwrap(), "a.txt", None, None).unwrap();
        assert_eq!(pending(&session.id, tab).unwrap().len(), 1);
        assert!(pending(&peer.id, &peer.tabs[0].id).unwrap().is_empty());
        let notes = pending(&session.id, tab).unwrap();
        acknowledge_sent(&session.id, tab, 3, &notes).unwrap();
        assert!(pending(&session.id, tab).unwrap().is_empty());
        assert!(sent_context(&session.id, tab, 3).unwrap().contains("from turn 1"));
        requeue_sent(&session.id, tab, 3).unwrap();
        requeue_sent(&session.id, tab, 3).unwrap();
        assert_eq!(pending(&session.id, tab).unwrap().len(), 1);
    }

    #[test]
    fn discard_attributes_edits_from_an_unfinished_waiting_turn() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        index::update_tab(&session.id, tab, |t| {
            t.status = index::TabStatus::Waiting;
            Ok(())
        })
        .unwrap();
        discard(repo.path().to_str().unwrap(), "a.txt", None, None).unwrap();
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "initial\n");
        assert!(context(&pending(&session.id, tab).unwrap()).contains("from turn 1"));
    }

    #[test]
    fn restoring_a_delivered_undo_note_queues_a_correction_and_removes_stale_retry_context() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        observe_at(&session, 2, done());
        undo(&session.id, tab, 1, None).unwrap();
        let notes = pending(&session.id, tab).unwrap();
        acknowledge_sent(&session.id, tab, 3, &notes).unwrap();
        restore_undo(&session.id, tab, 1, None).unwrap();
        assert!(context(&pending(&session.id, tab).unwrap()).contains("restored the files Undo removed"));
        assert!(sent_context(&session.id, tab, 3).unwrap().is_empty());
    }

    #[test]
    fn expiring_a_long_running_turn_does_not_prevent_future_checkpoints() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        trees::prune_turn(repo.path(), &session.id, &format!("{tab}-1")).unwrap();
        observe_at(&session, 2, done());
        assert!(get(&session.id, tab, 1).unwrap().unwrap().unavailable_reason.is_some());
        observe_at(&session, 3, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        observe_at(&session, 4, done());
        assert!(undo(&session.id, tab, 3, None).unwrap().undone);
    }

    #[test]
    fn expired_checkpoints_keep_their_summary_but_cannot_restore_unpinned_trees() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("a.txt"), "agent\n").unwrap();
        observe_at(&session, 2, done());
        trees::prune_turn(repo.path(), &session.id, &format!("{tab}-1")).unwrap();
        assert!(get(&session.id, tab, 1).unwrap().unwrap().unavailable_reason.is_some());
        assert!(undo(&session.id, tab, 1, None).is_err());
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "agent\n");
    }

    #[test]
    fn retention_protects_running_turns_and_newer_completed_turns_until_the_window_closes() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        let tab = &session.tabs[0].id;
        let peer_tab = &peer.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        observe_at(&session, 2, done()); // eligible, before the oldest running turn
        observe_at(&session, 3, prompt(false));
        observe_at(&peer, 1, prompt(false));
        std::fs::write(repo.path().join("b.txt"), "concurrent work\n").unwrap();
        observe_at(&peer, 2, done());
        observe_at(&peer, 3, prompt(false));
        observe_at(&peer, 4, done());
        // Both count and byte pressure must preserve A and every newer checkpoint,
        // including completed turns, even when that exceeds the configured limits.
        trees::enforce_retention(repo.path(), 1, 0).unwrap();
        assert!(!trees::exists(repo.path(), &session.id, &format!("{tab}-1"), "start").unwrap());
        for (owner, id) in [
            (&session.id, format!("{tab}-3")),
            (&peer.id, format!("{peer_tab}-1")),
            (&peer.id, format!("{peer_tab}-3")),
        ] {
            assert!(trees::exists(repo.path(), owner, &id, "start").unwrap());
        }
        git::run(repo.path(), &["gc", "--prune=now"]).unwrap();
        observe_at(&session, 4, done());
        let completed = get(&session.id, tab, 3).unwrap().unwrap();
        assert!(completed.unavailable_reason.is_none());
        assert!(file_paths(&completed).contains("b.txt"));
        // Once the interval is closed, retention resumes and evicts whole groups.
        trees::enforce_retention(repo.path(), 1, u64::MAX).unwrap();
        assert!(trees::exists(repo.path(), &session.id, &format!("{tab}-3"), "end").unwrap());
        assert!(!trees::exists(repo.path(), &peer.id, &format!("{peer_tab}-1"), "start").unwrap());
        assert!(!trees::exists(repo.path(), &peer.id, &format!("{peer_tab}-3"), "end").unwrap());
    }

    #[test]
    fn a_peer_checkpoint_lost_mid_turn_requires_confirmation_even_after_gc_or_session_deletion() {
        let _home = store::temp_home();
        for (other_session, collect) in [(false, false), (false, true), (true, true)] {
            let (repo, session) = fixture();
            let peer = second_tab(&session, other_session);
            let tab = &session.tabs[0].id;
            let peer_tab = &peer.tabs[0].id;
            // Make the peer's start tree unreachable from both HEAD and the target
            // turn, so GC really removes the evidence rather than leaving a diff.
            std::fs::write(repo.path().join("before.txt"), "only in peer start\n").unwrap();
            observe_at(&peer, 1, prompt(false));
            let start = load(&peer.id, peer_tab).unwrap().turns[0].start.clone();
            std::fs::remove_file(repo.path().join("before.txt")).unwrap();
            observe_at(&session, 1, prompt(false));
            std::fs::write(repo.path().join("b.txt"), "peer work\n").unwrap();
            trees::prune_turn(repo.path(), &peer.id, &format!("{peer_tab}-1")).unwrap();
            if collect {
                git::run(repo.path(), &["gc", "--prune=now"]).unwrap();
                assert!(git::run(repo.path(), &["cat-file", "-e", &start]).is_err());
            }
            observe_at(&peer, 2, done());
            let lost = load(&peer.id, peer_tab).unwrap();
            assert_eq!(lost.turns[0].files.is_empty(), collect);
            assert!(lost.turns[0].unavailable_reason.is_some());
            if other_session {
                crate::session_ops::remove_session_entries(std::slice::from_ref(&peer)).unwrap();
            }
            observe_at(&session, 2, done());
            let preview = undo(&session.id, tab, 1, None).unwrap();
            assert!(!preview.undone);
            assert_eq!(preview.overlap, vec!["b.txt"]);
            assert_eq!(std::fs::read_to_string(repo.path().join("b.txt")).unwrap(), "peer work\n");
            assert!(pending(&session.id, tab).unwrap().is_empty());
            assert!(undo(&session.id, tab, 1, Some(&preview.token)).unwrap().undone);
            assert!(!repo.path().join("b.txt").exists());
            assert!(restore_undo(&session.id, tab, 1, None).unwrap().undone);
            assert_eq!(std::fs::read_to_string(repo.path().join("b.txt")).unwrap(), "peer work\n");
        }
    }

    #[test]
    fn losing_a_completed_peers_refs_is_uncertain_even_with_an_empty_file_list() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, false);
        let tab = &session.tabs[0].id;
        observe_at(&session, 1, prompt(false));
        observe_at(&peer, 1, prompt(false));
        observe_at(&peer, 2, done());
        std::fs::write(repo.path().join("a.txt"), "target edit\n").unwrap();
        observe_at(&session, 2, done());
        trees::prune_turn(repo.path(), &peer.id, &format!("{}-1", peer.tabs[0].id)).unwrap();
        let preview = undo(&session.id, tab, 1, None).unwrap();
        assert!(!preview.undone);
        assert_eq!(preview.overlap, vec!["a.txt"]);
        assert_eq!(std::fs::read_to_string(repo.path().join("a.txt")).unwrap(), "target edit\n");
    }

    #[test]
    fn another_chats_record_is_written_only_when_something_in_it_changes() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        let (tab, peer_tab) = (&session.tabs[0].id, &peer.tabs[0].id);
        // It never ended: the app was closed in the middle of it.
        observe_at(&peer, 1, prompt(false));
        let record = file(&peer.id, peer_tab).unwrap();
        let long_ago = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        // Whether a turn of the first chat that edits `name` writes the other one's record.
        let turn_writes = |seq: u64, name: &str| {
            observe_at(&session, seq, prompt(false));
            std::fs::write(repo.path().join(name), format!("turn {seq}\n")).unwrap();
            std::fs::File::options().write(true).open(&record).unwrap().set_modified(long_ago).unwrap();
            observe_at(&session, seq + 1, done());
            std::fs::metadata(&record).unwrap().modified().unwrap() != long_ago
        };
        let known = || load(&peer.id, peer_tab).unwrap().turns[0].concurrent_paths.iter().cloned().collect::<Vec<_>>();
        assert!(turn_writes(1, "a.txt"));
        assert_eq!(known(), ["a.txt"]);
        assert!(!turn_writes(3, "a.txt"), "it knows of that file already");
        assert!(turn_writes(5, "b.txt"));
        assert_eq!(known(), ["a.txt", "b.txt"]);
        // Undo asks because of the open turn, whether its record was written or not.
        let preview = undo(&session.id, tab, 5, None).unwrap();
        assert!(!preview.undone);
        assert_eq!(preview.overlap, ["b.txt"]);
    }

    #[test]
    fn the_end_of_a_turn_starts_git_as_often_with_many_chats_as_with_one() {
        let _home = store::temp_home();
        let starts = |chats: usize| {
            let (repo, session) = fixture();
            observe_at(&session, 1, prompt(false));
            for _ in 0..chats {
                let peer = second_tab(&session, true);
                observe_at(&peer, 1, prompt(false));
                observe_at(&peer, 2, done());
            }
            std::fs::write(repo.path().join("a.txt"), "edited\n").unwrap();
            git::take_starts_for_test();
            observe_at(&session, 2, done());
            let starts = git::take_starts_for_test();
            let turn = load(&session.id, &session.tabs[0].id).unwrap().turns.remove(0);
            assert!(!turn.concurrent_unknown, "every picture is there");
            starts
        };
        // What Git is asked once for the whole process is asked here.
        starts(1);
        assert_eq!(starts(5), starts(1));
    }

    /// A chat of its own in `folder`.
    fn chat_in(session: &index::SessionEntry, folder: &Path) -> index::SessionEntry {
        second_tab(&index::SessionEntry { cwd: folder.to_str().unwrap().into(), ..session.clone() }, true)
    }

    #[test]
    fn a_picture_starts_git_as_often_with_many_chats_in_the_folder_as_with_one() {
        let _home = store::temp_home();
        let starts = |chats: usize| {
            let (repo, session) = fixture();
            let below = repo.path().join("below");
            std::fs::create_dir(&below).unwrap();
            // None of them has done anything: they only stand here, or in a folder below.
            for _ in 0..chats {
                chat_in(&session, repo.path());
                chat_in(&session, &below);
            }
            git::take_starts_for_test();
            observe_at(&session, 1, prompt(false));
            git::take_starts_for_test()
        };
        // What Git is asked once for the whole process is asked here.
        starts(1);
        assert_eq!(starts(5), starts(1));
    }

    #[test]
    fn a_picture_starts_git_as_often_with_many_worktrees_in_the_project_as_with_one() {
        let _home = store::temp_home();
        let starts = |worktrees: usize| {
            let (repo, session) = fixture();
            for i in 0..worktrees {
                let folder = repo.path().join(".raccoon/worktrees").join(format!("wt-{i}"));
                git::run(repo.path(), &["worktree", "add", "-q", "-b", &format!("wt-{i}"), folder.to_str().unwrap()]).unwrap();
                std::fs::create_dir(folder.join("below")).unwrap();
                chat_in(&session, &folder);
                chat_in(&session, &folder.join("below"));
            }
            git::take_starts_for_test();
            observe_at(&session, 1, prompt(false));
            git::take_starts_for_test()
        };
        // What Git is asked once for the whole process is asked here.
        starts(1);
        assert_eq!(starts(5), starts(1));
    }

    #[test]
    fn where_git_gave_no_answer_the_next_chat_there_asks_again() {
        let mut answers = [None, Some(true), Some(false)].into_iter();
        let mut inside = remembered(|_| answers.next().unwrap());
        assert!(!inside("here"), "no answer is no yes");
        assert!(inside("here"), "asked again");
        assert!(inside("here"), "and remembered");
        assert!(!inside("there"));
        assert!(!inside("there"), "a no is remembered too");
    }

    #[test]
    fn a_chat_belongs_to_the_checkout_its_folder_is_in() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let (below, nested, gone) = (repo.path().join("below"), repo.path().join("nested"), repo.path().join("gone"));
        for folder in [&below, &nested, &gone] {
            std::fs::create_dir(folder).unwrap();
        }
        git::run(&nested, &["init", "-q", "-b", "main"]).unwrap();
        // With a commit: Git takes no picture of a folder that holds a repository without one.
        git::run(&nested, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "Nested"]).unwrap();
        // Git walks past a `.git` that is none, and so does this.
        let odd = repo.path().join("odd");
        std::fs::create_dir_all(odd.join(".git")).unwrap();
        let odd = chat_in(&session, &odd);
        let [below, nested, gone_chat] = [&below, &nested, &gone].map(|folder| chat_in(&session, folder));
        std::fs::remove_dir(&gone).unwrap();

        let here = root(&session.cwd).unwrap();
        let mut inside = workspace_folders(&here);
        // Twice each: what was found out holds for the next chat there.
        for _ in 0..2 {
            assert!(inside(&session.cwd));
            assert!(inside(&below.cwd));
            assert!(inside(&odd.cwd));
            assert!(!inside(&nested.cwd), "a repository of its own");
            assert!(!inside(&gone_chat.cwd));
        }
        let prefix = |chat: &index::SessionEntry| format!("refs/raccoon-checkpoints/{}/discard-", chat.id);
        let discards: BTreeSet<_> = retention_state(&here).unwrap().discard_prefixes.into_iter().collect();
        assert_eq!(discards, BTreeSet::from([prefix(&session), prefix(&below), prefix(&odd)]));
        observe_at(&session, 1, prompt(false));
    }

    #[test]
    fn a_picture_whose_content_is_lost_is_no_evidence() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        observe_at(&session, 1, prompt(false));
        observe_at(&peer, 1, prompt(false));
        observe_at(&peer, 2, done());
        let name = trees::reference(&peer.id, &format!("{}-1", peer.tabs[0].id), "end").unwrap();
        std::fs::write(repo.path().join(".git").join(name), format!("{}\n", "1".repeat(40))).unwrap();
        observe_at(&session, 2, done());
        assert!(load(&session.id, &session.tabs[0].id).unwrap().turns[0].concurrent_unknown);
    }

    #[test]
    fn reading_checkpoint_metadata_does_not_create_session_directories() {
        let _home = store::temp_home();
        let (_repo, session) = fixture();
        let directory = store::root().unwrap().join("sessions").join(&session.id);
        if directory.exists() {
            std::fs::remove_dir_all(&directory).unwrap();
        }
        assert!(get(&session.id, &session.tabs[0].id, 1).unwrap().is_none());
        assert!(workspace_states(&session.cwd).unwrap().is_empty());
        assert!(retention_state(&session.cwd).unwrap().owned.is_empty());
        assert!(!directory.exists());
    }

    #[test]
    fn deleting_a_running_peer_preserves_uncertainty_before_removing_its_checkpoint() {
        let _home = store::temp_home();
        let (repo, session) = fixture();
        let peer = second_tab(&session, true);
        observe_at(&peer, 1, prompt(false));
        observe_at(&session, 1, prompt(false));
        std::fs::write(repo.path().join("b.txt"), "peer work\n").unwrap();
        crate::session_ops::remove_session_entries(std::slice::from_ref(&peer)).unwrap();
        observe_at(&session, 2, done());
        let preview = undo(&session.id, &session.tabs[0].id, 1, None).unwrap();
        assert!(!preview.undone);
        assert_eq!(preview.overlap, vec!["b.txt"]);
        assert_eq!(std::fs::read_to_string(repo.path().join("b.txt")).unwrap(), "peer work\n");
    }

    #[cfg_attr(windows, ignore = "Windows does not allow a file name that ends in a space")]
    #[test]
    fn root_keeps_a_checkout_name_that_ends_in_a_space() {
        let dir = tempfile::tempdir().unwrap();
        let work = dir.path().join("work ");
        crate::git::run(dir.path(), &["init", "-q", work.to_str().unwrap()]).unwrap();
        assert_eq!(crate::paths::canonicalize(root(work.to_str().unwrap()).unwrap()).unwrap(), crate::paths::canonicalize(&work).unwrap());
    }

    #[test]
    fn prune_turns_caps_completed_turns_and_preserves_active_turn_and_numbering() {
        let mut state = State::default();
        for i in 1..=(MAX_STORED_TURNS + 25) {
            state.turns.push(Checkpoint {
                seq: i as u64,
                number: i,
                cwd: "/repo".into(),
                start: "0".repeat(40),
                index: None,
                end: Some("1".repeat(40)),
                end_index: None,
                reviewed: false,
                undone: false,
                files: Vec::new(),
                started_at: Some(i as i64),
                ended_at: Some(i as i64 + 1),
                concurrent_paths: BTreeSet::new(),
                concurrent_unknown: false,
                backup: None,
                restored: false,
                backup_ref: None,
                unavailable_reason: None,
                abandoned: false,
                start_kept: None,
                end_kept: None,
                expires_in: None,
                unrecorded: false,
                closed: false,
            });
            state.sent_notes.insert(i as u64, vec![Note { id: format!("n{i}"), text: "note".into() }]);
        }
        // Append an active unfinished turn at the end.
        let active_number = state.turns.last().unwrap().number + 1;
        state.turns.push(Checkpoint {
            seq: 9999,
            number: active_number,
            cwd: "/repo".into(),
            start: "2".repeat(40),
            index: None,
            end: None,
            end_index: None,
            reviewed: false,
            undone: false,
            files: Vec::new(),
            started_at: Some(9999),
            ended_at: None,
            concurrent_paths: BTreeSet::new(),
            concurrent_unknown: false,
            backup: None,
            restored: false,
            backup_ref: None,
            unavailable_reason: None,
            abandoned: false,
            start_kept: None,
            end_kept: None,
            expires_in: None,
            unrecorded: false,
            closed: false,
        });

        prune_turns(&mut state);
        assert_eq!(state.turns.len(), MAX_STORED_TURNS);
        assert_eq!(state.sent_notes.len(), MAX_STORED_TURNS);
        assert!(state.turns.last().unwrap().end.is_none(), "active turn must be preserved");
        assert_eq!(state.turns.last().unwrap().number, active_number);
        assert_eq!(state.turns.last().map_or(1, |t| t.number + 1), active_number + 1);
    }

    fn take_test_json_parses() -> u64 {
        TEST_JSON_PARSES.with(|count| count.replace(0))
    }

    fn take_test_dir_reads() -> u64 {
        TEST_DIR_READS.with(|count| count.replace(0))
    }

    fn synthetic_state(cwd: &str, turns: usize, salt: usize) -> State {
        let mut state = State {
            repository: Some(format!("{cwd}/.git")),
            ..State::default()
        };
        for t in 1..=turns {
            state.turns.push(Checkpoint {
                seq: (t * 2 - 1) as u64,
                number: t,
                cwd: cwd.to_string(),
                start: format!("{:040x}", salt * 1000 + t * 2),
                index: Some(format!("{:040x}", salt * 1000 + t * 2 + 1)),
                end: Some(format!("{:040x}", salt * 1000 + t * 2 + 2)),
                end_index: Some(format!("{:040x}", salt * 1000 + t * 2 + 3)),
                reviewed: t < turns,
                undone: false,
                files: vec![git::ChangedFile {
                    path: format!("src/mod_{salt}/turn_{t}.rs"),
                    old_path: None,
                    blob_hash: Some(format!("{:040x}", salt * 10000 + t)),
                    status: git::ChangeStatus::Modified,
                    additions: 5,
                    deletions: 2,
                }],
                started_at: Some(1_700_000_000_000_000 + (t as i64) * 10_000_000),
                ended_at: Some(1_700_000_000_000_000 + (t as i64) * 10_000_000 + 5_000_000),
                concurrent_paths: BTreeSet::new(),
                concurrent_unknown: false,
                backup: None,
                restored: false,
                backup_ref: None,
                unavailable_reason: None,
                abandoned: false,
                start_kept: None,
                end_kept: None,
                expires_in: None,
                unrecorded: false,
                closed: false,
            });
        }
        state
    }

    fn seed_many_sessions(
        total_sessions: usize,
        matching_sessions: usize,
        turns_per_file: usize,
    ) -> (tempfile::TempDir, String, Vec<index::SessionEntry>) {
        let dir = tempfile::tempdir().unwrap();
        let active_repo = dir.path().join("active-repo");
        std::fs::create_dir_all(&active_repo).unwrap();
        git::run(&active_repo, &["init", "-q", "-b", "main"]).unwrap();
        git::run(&active_repo, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(&active_repo, &["config", "user.name", "Test"]).unwrap();
        std::fs::write(active_repo.join("a.txt"), "init\n").unwrap();
        git::run(&active_repo, &["add", "."]).unwrap();
        git::run(&active_repo, &["commit", "-qm", "init"]).unwrap();
        let active_cwd = root(active_repo.to_str().unwrap()).unwrap();

        let other_root = dir.path().join("others");
        std::fs::create_dir_all(&other_root).unwrap();

        let template = crate::session_ops::create_quick_chat_entry(crate::session_ops::NewQuickChat {
            cwd: Some(active_cwd.clone()),
            tab: Some(crate::session_ops::NewTab {
                transport: Default::default(),
                harness: "claude".into(),
                model: String::new(),
                effort: None,
                permission_mode: None,
            }),
            ..Default::default()
        })
        .unwrap();

        let sessions_dir = store::sessions_dir().unwrap();
        let mut entries = Vec::with_capacity(total_sessions);
        for i in 0..total_sessions {
            let sid = format!("s-{i:05}");
            let tab_id = format!("t-{i:05}");
            let cwd = if i < matching_sessions {
                active_cwd.clone()
            } else {
                format!("{}/workspace-{i:05}", other_root.display())
            };
            let mut entry = template.clone();
            entry.id = sid.clone();
            entry.project_path = cwd.clone();
            entry.cwd = cwd.clone();
            entry.tabs[0].id = tab_id.clone();
            entry.active_tab = Some(tab_id.clone());
            entries.push(entry);

            let sdir = sessions_dir.join(&sid);
            std::fs::create_dir_all(&sdir).unwrap();
            let state = synthetic_state(&cwd, turns_per_file, i);
            std::fs::write(
                sdir.join(format!("checkpoints-{tab_id}.json")),
                serde_json::to_vec(&state).unwrap(),
            )
            .unwrap();
        }
        index::save(&entries).unwrap();
        (dir, active_cwd, entries)
    }

    #[test]
    fn lru_map_evicts_only_the_oldest_entry_without_wiping_the_cache() {
        let mut map = LruMap::new(3);
        map.insert("a", 1);
        map.insert("b", 2);
        map.insert("c", 3);
        assert_eq!(*map.get_mut(&"a").unwrap(), 1);
        map.insert("d", 4);
        assert_eq!(map.len(), 3);
        assert!(map.get_mut(&"b").is_none(), "least recently used entry evicted");
        assert_eq!(*map.get_mut(&"a").unwrap(), 1);
        assert_eq!(*map.get_mut(&"c").unwrap(), 3);
        assert_eq!(*map.get_mut(&"d").unwrap(), 4);
    }

    #[test]
    fn more_than_1100_checkpoint_files_do_not_trigger_a_cache_wipe_cliff() {
        let _home = store::temp_home();
        let (_dir, active_cwd, entries) = seed_many_sessions(1_200, 3, 2);
        CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();
        take_test_json_parses();
        take_test_dir_reads();

        // Cold scan: only the 3 matching sessions should be deserialized; the 1,197 unrelated files are cold-skipped.
        let cold = workspace_states(&active_cwd).unwrap();
        assert_eq!(cold.len(), 3);
        assert_eq!(take_test_json_parses(), 3, "unrelated checkpoint files must not be parsed on cold scan");
        assert_eq!(take_test_dir_reads(), 1_200);
        {
            let cache = CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            assert_eq!(cache.meta.len(), 1_200, "all 1,200 files stay indexed in the metadata tier without wiping");
            assert_eq!(cache.states.len(), 3, "only parsed workspace states occupy the full-state tier");
        }

        // Warm scans: zero JSON parses and zero directory enumerations.
        for _ in 0..5 {
            let warm = workspace_states(&active_cwd).unwrap();
            assert_eq!(warm.len(), 3);
        }
        assert_eq!(take_test_json_parses(), 0, "warm scans must hit cache with zero parses");
        assert_eq!(take_test_dir_reads(), 0, "warm scans must not call read_dir on unchanged directories");

        // Saving the active tab and updating tab status in index.json keeps the warm hit rate at 100% with zero parses.
        let mut active = load(&entries[0].id, &entries[0].tabs[0].id).unwrap();
        for turn in 0..3 {
            active.turns[0].reviewed = turn % 2 == 0;
            save(&entries[0].id, &entries[0].tabs[0].id, &active).unwrap();
            index::update_tab(&entries[0].id, &entries[0].tabs[0].id, |t| {
                t.status = if turn % 2 == 0 { index::TabStatus::InProgress } else { index::TabStatus::Completed };
                Ok(())
            })
            .unwrap();
            let res = workspace_states(&active_cwd).unwrap();
            assert_eq!(res.len(), 3);
        }
        assert_eq!(take_test_json_parses(), 0, "save() populates cache so subsequent turns parse zero files");
        assert!(take_test_dir_reads() <= 3, "only the saved active session directory is re-checked, never the 1,197 unrelated ones");
    }

    #[test]
    fn external_create_modify_corrupt_and_delete_are_observed_immediately() {
        let _home = store::temp_home();
        let (_dir, active_cwd, entries) = seed_many_sessions(20, 3, 1);
        CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();
        assert_eq!(workspace_states(&active_cwd).unwrap().len(), 3);

        // External file creation in a matching session directory.
        let ext_path = store::sessions_dir().unwrap().join(&entries[1].id).join("checkpoints-ext-tab.json");
        let mut ext_state = synthetic_state(&active_cwd, 1, 777);
        std::fs::write(&ext_path, serde_json::to_vec(&ext_state).unwrap()).unwrap();
        let after_create = workspace_states(&active_cwd).unwrap();
        assert_eq!(after_create.len(), 4);
        assert!(after_create.iter().any(|(s, t, st)| s == &entries[1].id && t == "ext-tab" && st.turns.len() == 1));

        // External in-place modification (same filename, updated contents).
        ext_state.turns.push(synthetic_state(&active_cwd, 2, 778).turns.pop().unwrap());
        std::fs::write(&ext_path, serde_json::to_vec(&ext_state).unwrap()).unwrap();
        let after_modify = workspace_states(&active_cwd).unwrap();
        assert!(after_modify.iter().any(|(s, t, st)| s == &entries[1].id && t == "ext-tab" && st.turns.len() == 2));

        // External in-place corruption turns it into a damaged state immediately.
        std::fs::write(&ext_path, b"{truncated").unwrap();
        let after_corrupt = workspace_states(&active_cwd).unwrap();
        assert!(after_corrupt.iter().any(|(s, t, st)| s == &entries[1].id && t == "ext-tab" && st.damaged.is_some()));

        // External deletion removes it immediately.
        std::fs::remove_file(&ext_path).unwrap();
        let after_delete = workspace_states(&active_cwd).unwrap();
        assert_eq!(after_delete.len(), 3);
        assert!(!after_delete.iter().any(|(_, t, _)| t == "ext-tab"));

        // External cross-process wildcard write (damaged with empty cwd + wildcard stamp touched).
        let other_path = store::sessions_dir()
            .unwrap()
            .join(&entries[10].id)
            .join(format!("checkpoints-{}.json", entries[10].tabs[0].id));
        let wildcard_state = State {
            damaged: Some(Damaged { at: 42, cwd: String::new(), in_place: false }),
            ..State::default()
        };
        std::fs::write(&other_path, serde_json::to_vec(&wildcard_state).unwrap()).unwrap();
        touch_wildcard_stamp(&store::root().unwrap());
        let after_wildcard = workspace_states(&active_cwd).unwrap();
        assert_eq!(after_wildcard.len(), 4);
        assert!(after_wildcard.iter().any(|(s, _, st)| s == &entries[10].id && st.damaged.is_some()));

        // Moving a session's cwd away in index.json keeps its historical checkpoint in workspace_states
        // while excluding it from retention_state discard_prefixes.
        index::update(|all| {
            all.iter_mut().find(|s| s.id == entries[2].id).unwrap().cwd = "/moved/elsewhere".into();
            Ok(())
        })
        .unwrap();
        let after_move = workspace_states(&active_cwd).unwrap();
        assert!(after_move.iter().any(|(s, _, _)| s == &entries[2].id), "moved session still reports its turn in the old workspace");
        let ret = retention_state(&active_cwd).unwrap();
        assert!(
            !ret.discard_prefixes.iter().any(|p| p.contains(&entries[2].id)),
            "moved session must no longer receive discard prefixes for the old workspace"
        );
    }

    #[test]
    fn cold_scan_skip_matches_full_deserialization_across_edge_cases() {
        let _home = store::temp_home();
        let (dir, active_cwd, mut entries) = seed_many_sessions(12, 2, 1);
        let sessions_dir = store::sessions_dir().unwrap();
        let write_raw = |entry: &index::SessionEntry, bytes: &[u8]| {
            let p = sessions_dir
                .join(&entry.id)
                .join(format!("checkpoints-{}.json", entry.tabs[0].id));
            std::fs::write(p, bytes).unwrap();
        };

        // 0: normal matching session (already seeded)
        // 1: corrupt JSON inside active_cwd -> must produce State::damaged
        write_raw(&entries[1], b"\x00\x00\x00\xffcorrupt");
        // 2: unrelated session with \u-escaped active_cwd -> must be parsed and matched
        let escaped_u = active_cwd.replacen('/', "\\u002f", 1);
        write_raw(
            &entries[2],
            format!(
                r#"{{"turns":[{{"seq":1,"number":1,"cwd":"{escaped_u}","start":"aaaa","index":null,"end":"bbbb","endIndex":null,"reviewed":false,"undone":false,"files":[]}}]}}"#
            )
            .as_bytes(),
        );
        // 3: unrelated session with \/-escaped active_cwd -> must be parsed and matched
        let escaped_slash = active_cwd.replacen('/', "\\/", 1);
        write_raw(
            &entries[3],
            format!(
                r#"{{"turns":[{{"seq":1,"number":1,"cwd":"{escaped_slash}","start":"aaaa","index":null,"end":"bbbb","endIndex":null,"reviewed":false,"undone":false,"files":[]}}]}}"#
            )
            .as_bytes(),
        );
        // 4: unrelated session with wildcard damaged (empty cwd) -> must be parsed and matched
        write_raw(
            &entries[4],
            &serde_json::to_vec(&State {
                damaged: Some(Damaged { at: 10, cwd: String::new(), in_place: false }),
                ..State::default()
            })
            .unwrap(),
        );
        // 5: unrelated session with wildcard unpictured (empty cwd) -> must be parsed and matched
        write_raw(
            &entries[5],
            &serde_json::to_vec(&State {
                unpictured: vec![Unpictured { cwd: String::new(), from: 10, until: None }],
                ..State::default()
            })
            .unwrap(),
        );
        // 6: unrelated session with corrupt JSON naming active_cwd -> must produce State::damaged
        write_raw(&entries[6], format!("corrupt {} tail", serde_json::to_string(&active_cwd).unwrap()).as_bytes());
        // 7: unrelated session with corrupt non-UTF-8 JSON NOT naming active_cwd -> must be skipped
        write_raw(&entries[7], b"\xff\xfe\x00not json");
        // 8..11: normal unrelated sessions -> must be cold-skipped without JSON parsing!
        // Symlinked session pointing to active_cwd with corrupt JSON -> must produce State::damaged
        #[cfg(unix)]
        {
            let link = dir.path().join("linked-active");
            std::os::unix::fs::symlink(dir.path().join("active-repo"), &link).unwrap();
            let mut sym = entries[0].clone();
            sym.id = "s-sym".into();
            sym.cwd = link.to_string_lossy().into_owned();
            sym.tabs[0].id = "t-sym".into();
            let sdir = sessions_dir.join(&sym.id);
            std::fs::create_dir_all(&sdir).unwrap();
            std::fs::write(sdir.join("checkpoints-t-sym.json"), b"broken").unwrap();
            entries.push(sym);
            index::save(&entries).unwrap();
        }
        #[cfg(not(unix))]
        let _ = &dir;

        // Reference full-deserialization walk (no skip optimization, no cache).
        let wanted = serde_json::to_string(&active_cwd).unwrap();
        let mut inside = workspace_folders(&active_cwd);
        let mut expected: BTreeMap<(String, String), (Vec<u64>, bool, usize)> = BTreeMap::new();
        for session in &entries {
            let tab = &session.tabs[0].id;
            let bytes = std::fs::read(sessions_dir.join(&session.id).join(format!("checkpoints-{tab}.json"))).unwrap();
            let named = may_name(&bytes, &wanted);
            let state = match serde_json::from_slice::<State>(&bytes) {
                Ok(parsed) => parsed,
                Err(_) if named || inside(&session.cwd) => State::damaged(active_cwd.clone()),
                Err(_) => continue,
            };
            if state.is_about(&active_cwd) {
                expected.insert(
                    (session.id.clone(), tab.clone()),
                    (
                        state.turns.iter().map(|t| t.seq).collect(),
                        state.damaged.is_some(),
                        state.unpictured.len(),
                    ),
                );
            }
        }

        CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();
        take_test_json_parses();
        let actual_vec = workspace_states(&active_cwd).unwrap();
        let parses = take_test_json_parses();

        let actual: BTreeMap<(String, String), (Vec<u64>, bool, usize)> = actual_vec
            .into_iter()
            .map(|(s, t, st)| {
                (
                    (s, t),
                    (
                        st.turns.iter().map(|turn| turn.seq).collect(),
                        st.damaged.is_some(),
                        st.unpictured.len(),
                    ),
                )
            })
            .collect();

        assert_eq!(actual, expected, "cold-scan skip must produce the exact same result as full parsing");
        // Sessions 7, 8, 9, 10, 11 (5 unrelated files) must NOT have been parsed!
        assert_eq!(
            parses,
            (entries.len() - 5) as u64,
            "unrelated files without damaged/unpictured/escapes must skip JSON parsing"
        );
    }

    #[test]
    fn switching_terminalx_home_does_not_leak_cached_checkpoints() {
        let home_a = store::temp_home();
        let (_dir_a, cwd_a, entries_a) = seed_many_sessions(5, 2, 1);
        let res_a = workspace_states(&cwd_a).unwrap();
        assert_eq!(res_a.len(), 2);
        let ids_a: BTreeSet<String> = res_a.into_iter().map(|(id, _, _)| id).collect();
        assert!(ids_a.contains(&entries_a[0].id));

        // Switch TERMINALX_HOME while holding the temp_home lock: fresh empty home must see nothing from home_a.
        let dir_b = tempfile::tempdir().unwrap();
        let prev_home = std::env::var("TERMINALX_HOME").unwrap();
        std::env::set_var("TERMINALX_HOME", dir_b.path());
        assert!(
            workspace_states(&cwd_a).unwrap().is_empty(),
            "switching to an empty TERMINALX_HOME must not leak cached states from the previous home"
        );

        // Populate home_b with a different session in the SAME workspace path cwd_a.
        let mut entry_b = entries_a[0].clone();
        entry_b.id = "home-b-only".into();
        entry_b.tabs[0].id = "tab-b".into();
        let sdir_b = store::sessions_dir().unwrap().join(&entry_b.id);
        std::fs::create_dir_all(&sdir_b).unwrap();
        std::fs::write(
            sdir_b.join("checkpoints-tab-b.json"),
            serde_json::to_vec(&synthetic_state(&cwd_a, 1, 99)).unwrap(),
        )
        .unwrap();
        index::save(&[entry_b]).unwrap();

        let res_b = workspace_states(&cwd_a).unwrap();
        assert_eq!(res_b.len(), 1);
        assert_eq!(res_b[0].0, "home-b-only");

        // Switching back to home_a restores home_a's sessions without leaking home_b.
        std::env::set_var("TERMINALX_HOME", &prev_home);
        let res_a_again = workspace_states(&cwd_a).unwrap();
        let ids_a_again: BTreeSet<String> = res_a_again.into_iter().map(|(id, _, _)| id).collect();
        assert_eq!(ids_a_again, ids_a);
        drop(home_a);
    }

    #[test]
    fn concurrent_writers_and_readers_stay_consistent() {
        let _home = store::temp_home();
        let (_dir, active_cwd, entries) = seed_many_sessions(20, 4, 2);
        CHECKPOINT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();
        assert_eq!(workspace_states(&active_cwd).unwrap().len(), 4);

        std::thread::scope(|scope| {
            for (idx, entry) in entries.iter().enumerate().take(4) {
                let cwd = active_cwd.clone();
                let sid = entry.id.clone();
                let tab = entry.tabs[0].id.clone();
                scope.spawn(move || {
                    for iter in 0..15usize {
                        let mut st = synthetic_state(&cwd, 2, idx * 100 + iter);
                        st.turns[0].reviewed = iter % 2 == 0;
                        save(&sid, &tab, &st).unwrap();
                        let res = workspace_states(&cwd).unwrap();
                        assert_eq!(res.len(), 4);
                    }
                });
            }
        });

        let final_states = workspace_states(&active_cwd).unwrap();
        assert_eq!(final_states.len(), 4);
    }
}
