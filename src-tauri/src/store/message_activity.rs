//! Message chronology, separate from mutable session metadata. The sidecar holds
//! message presence, verified times and scan progress, never message contents.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::index::{self, SessionEntry};
use crate::events::{AgentEvent, Delta, Payload};
use crate::sink::EventSink;
use anyhow::Result;
use serde::{Deserialize, Serialize};

static SCANNING: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(|| Mutex::new(HashSet::new()));
const FIELD: &str = "lastMessageAt";
const PRESENCE_FIELD: &str = "hasMessages";
const BATCH: usize = 128;
// Yield after this many bytes, at a record boundary (never split a message).
const BATCH_BYTES: u64 = 256 * 1024;
// Yield cooperatively during heavy cold backfill only after real disk work.
const BACKFILL_YIELD_TABS: usize = 64;
const FLUSH_DEBOUNCE: Duration = Duration::from_millis(500);
// Sized well above typical heavy accounts (hundreds to a few thousand sessions)
// so sequential `project_at` sweeps over all sessions do not thrash LRU.
const MAX_CACHE_ENTRIES: usize = 4096;

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Activity {
    last_message_at: Option<String>,
    tabs: BTreeMap<String, TabActivity>,
}
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TabActivity {
    #[serde(default)]
    log_file: Option<String>,
    last_message_at: Option<String>,
    #[serde(default)]
    has_messages: bool,
    // Old sidecars may have scanned the entire log without tracking presence.
    #[serde(default)]
    presence_scanned: bool,
    live: Flow,
    history: Flow,
    offset: u64,
}
#[derive(Default, Clone, Serialize, Deserialize, PartialEq)]
struct Flow {
    assistant: bool,
}

struct CachedActivity {
    activity: Arc<Activity>,
    disk_stamp: Option<super::FileStamp>,
    dirty: bool,
    dirty_since: Option<Instant>,
    generation: u64,
}

struct CacheNode {
    path: PathBuf,
    entry: CachedActivity,
    prev: Option<usize>,
    next: Option<usize>,
}

/// Bounded O(1) LRU cache backed by an arena doubly-linked list. Dirty entries
/// are tracked separately so flushes stay O(dirty) and evictions never drop
/// unflushed writes.
#[derive(Default)]
struct ActivityCache {
    by_path: HashMap<PathBuf, usize>,
    nodes: Vec<Option<CacheNode>>,
    free: Vec<usize>,
    head: Option<usize>,
    tail: Option<usize>,
    dirty: HashSet<usize>,
}

impl ActivityCache {
    fn unlink(&mut self, idx: usize) {
        let (prev, next) = {
            let node = self.nodes[idx].as_mut().expect("live cache node");
            let prev = node.prev.take();
            let next = node.next.take();
            (prev, next)
        };
        match prev {
            Some(p) => self.nodes[p].as_mut().expect("live prev node").next = next,
            None => self.head = next,
        }
        match next {
            Some(n) => self.nodes[n].as_mut().expect("live next node").prev = prev,
            None => self.tail = prev,
        }
    }

    fn push_front(&mut self, idx: usize) {
        let old_head = self.head;
        {
            let node = self.nodes[idx].as_mut().expect("live cache node");
            node.prev = None;
            node.next = old_head;
        }
        match old_head {
            Some(h) => self.nodes[h].as_mut().expect("live head node").prev = Some(idx),
            None => self.tail = Some(idx),
        }
        self.head = Some(idx);
    }

    fn touch(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        self.unlink(idx);
        self.push_front(idx);
    }

    fn get(&self, path: &Path) -> Option<&CachedActivity> {
        let idx = *self.by_path.get(path)?;
        Some(&self.nodes[idx].as_ref().expect("live cache node").entry)
    }

    fn get_mut_touched(&mut self, path: &Path) -> Option<(usize, &mut CachedActivity)> {
        let idx = *self.by_path.get(path)?;
        self.touch(idx);
        Some((idx, &mut self.nodes[idx].as_mut().expect("live cache node").entry))
    }

    fn set_dirty(&mut self, idx: usize, dirty: bool) {
        if let Some(node) = self.nodes.get_mut(idx).and_then(Option::as_mut) {
            node.entry.dirty = dirty;
            if dirty {
                self.dirty.insert(idx);
            } else {
                node.entry.dirty_since = None;
                self.dirty.remove(&idx);
            }
        }
    }

    fn evict_if_needed(&mut self, incoming: &Path) {
        if self.by_path.contains_key(incoming) || self.by_path.len() < MAX_CACHE_ENTRIES {
            return;
        }
        while self.by_path.len() >= MAX_CACHE_ENTRIES {
            if self.dirty.len() >= self.by_path.len() {
                break;
            }
            let mut cur = self.tail;
            let mut victim = None;
            while let Some(idx) = cur {
                let node = self.nodes[idx].as_ref().expect("live cache node");
                if !node.entry.dirty {
                    victim = Some(idx);
                    break;
                }
                cur = node.prev;
            }
            let Some(idx) = victim else {
                break;
            };
            self.unlink(idx);
            let removed = self.nodes[idx].take().expect("live cache node");
            self.by_path.remove(&removed.path);
            self.dirty.remove(&idx);
            self.free.push(idx);
        }
    }

    fn insert(&mut self, path: PathBuf, entry: CachedActivity) -> usize {
        let is_dirty = entry.dirty;
        if let Some(&idx) = self.by_path.get(&path) {
            self.nodes[idx].as_mut().expect("live cache node").entry = entry;
            if is_dirty {
                self.dirty.insert(idx);
            } else {
                self.dirty.remove(&idx);
            }
            self.touch(idx);
            return idx;
        }
        self.evict_if_needed(&path);
        let node = CacheNode {
            path: path.clone(),
            entry,
            prev: None,
            next: None,
        };
        let idx = if let Some(free_idx) = self.free.pop() {
            self.nodes[free_idx] = Some(node);
            free_idx
        } else {
            let idx = self.nodes.len();
            self.nodes.push(Some(node));
            idx
        };
        self.by_path.insert(path, idx);
        if is_dirty {
            self.dirty.insert(idx);
        }
        self.push_front(idx);
        idx
    }

    #[cfg(test)]
    fn clear(&mut self) {
        self.by_path.clear();
        self.nodes.clear();
        self.free.clear();
        self.dirty.clear();
        self.head = None;
        self.tail = None;
    }
}

static CACHE: LazyLock<Mutex<ActivityCache>> = LazyLock::new(Default::default);
static FLUSH_NOTIFY: LazyLock<(Mutex<u64>, Condvar)> =
    LazyLock::new(|| (Mutex::new(0), Condvar::new()));
static FLUSHER: OnceLock<()> = OnceLock::new();

#[cfg(test)]
thread_local! {
    static TEST_DISK_READS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
static TEST_BACKFILL_INDEX_READS: LazyLock<Mutex<HashMap<PathBuf, u64>>> =
    LazyLock::new(Default::default);

fn read_disk_activity(sidecar: &Path) -> Result<(Activity, Option<super::FileStamp>)> {
    #[cfg(test)]
    TEST_DISK_READS.with(|count| count.set(count.get() + 1));
    let stamp = super::file_stamp(sidecar)?;
    match stamp {
        Some(_) => match super::read_json_opt_or_quarantine::<Activity>(sidecar)? {
            Some(activity) => Ok((activity, stamp)),
            None => Ok((Activity::default(), super::file_stamp(sidecar)?)),
        },
        None => Ok((Activity::default(), None)),
    }
}

/// Read a session's activity from the in-memory cache, refreshing from disk
/// only on a cold miss or when the on-disk file changed externally.
fn read_cached(sidecar: &Path) -> Result<Arc<Activity>> {
    let cached = {
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, entry)) = cache.get_mut_touched(sidecar) {
            if entry.dirty {
                return Ok(Arc::clone(&entry.activity));
            }
            Some((entry.disk_stamp, Arc::clone(&entry.activity)))
        } else {
            None
        }
    };
    if let Some((saved_stamp, activity)) = cached {
        if super::file_stamp(sidecar)? == saved_stamp {
            return Ok(activity);
        }
    }
    let (activity, stamp) = read_disk_activity(sidecar)?;
    let activity = Arc::new(activity);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, existing)) = cache.get_mut_touched(sidecar) {
        if existing.dirty {
            return Ok(Arc::clone(&existing.activity));
        }
        existing.activity = Arc::clone(&activity);
        existing.disk_stamp = stamp;
    } else {
        cache.insert(
            sidecar.to_path_buf(),
            CachedActivity {
                activity: Arc::clone(&activity),
                disk_stamp: stamp,
                dirty: false,
                dirty_since: None,
                generation: 0,
            },
        );
    }
    Ok(activity)
}

fn write_sidecar(sidecar: &Path, activity: &Activity) -> Result<Option<super::FileStamp>> {
    // Guard against background flushes resurrecting a removed TempDir in tests.
    let home = sidecar.parent().and_then(Path::parent).and_then(Path::parent);
    if home.is_some_and(|dir| !dir.exists()) {
        return Ok(None);
    }
    if let Some(parent) = sidecar.parent() {
        super::ensure_dir(parent.to_path_buf())?;
    }
    // Sidecars are purely derived from append-only `.jsonl` logs and are
    // deterministically rebuilt if missing or quarantined after power loss.
    // Atomic rename preserves reader consistency without per-file fsync stalls.
    let bytes = serde_json::to_vec(activity)?;
    super::write_atomic_nosync(sidecar, &bytes)?;
    Ok(super::file_stamp(sidecar)?)
}

fn ensure_flusher() {
    FLUSHER.get_or_init(|| {
        let _ = std::thread::Builder::new()
            .name("message-activity-flush".into())
            .spawn(flusher_loop);
    });
}

fn notify_flusher() {
    ensure_flusher();
    let (lock, cvar) = &*FLUSH_NOTIFY;
    let mut seq = lock.lock().unwrap_or_else(|e| e.into_inner());
    *seq = seq.wrapping_add(1);
    cvar.notify_one();
}

fn flush_entries(only_due: bool) -> Option<Duration> {
    let now = Instant::now();
    let mut to_write = Vec::new();
    let mut next_wait: Option<Duration> = None;
    {
        let cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        for &idx in &cache.dirty {
            let Some(node) = cache.nodes.get(idx).and_then(Option::as_ref) else {
                continue;
            };
            let entry = &node.entry;
            if !entry.dirty {
                continue;
            }
            if only_due {
                let elapsed = entry.dirty_since.map_or(FLUSH_DEBOUNCE, |t| now.saturating_duration_since(t));
                if elapsed < FLUSH_DEBOUNCE {
                    let rem = FLUSH_DEBOUNCE - elapsed;
                    next_wait = Some(next_wait.map_or(rem, |cur| cur.min(rem)));
                    continue;
                }
            }
            to_write.push((node.path.clone(), Arc::clone(&entry.activity), entry.generation));
        }
    }
    for (path, activity, gen) in to_write {
        match write_sidecar(&path, &activity) {
            Ok(stamp) => {
                let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
                if let Some((idx, entry)) = cache.get_mut_touched(&path) {
                    if entry.generation == gen {
                        entry.disk_stamp = stamp;
                        cache.set_dirty(idx, false);
                    }
                }
            }
            Err(error) => {
                log::warn!("flush message activity {}: {error:#}", path.display());
            }
        }
    }
    next_wait
}

fn flusher_loop() {
    let (lock, cvar) = &*FLUSH_NOTIFY;
    let mut seen = *lock.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        let wait = flush_entries(true);
        let seq = lock.lock().unwrap_or_else(|e| e.into_inner());
        if *seq != seen {
            seen = *seq;
            continue;
        }
        match wait {
            Some(duration) => {
                let (guard, _) = cvar.wait_timeout(seq, duration).unwrap_or_else(|e| e.into_inner());
                seen = *guard;
            }
            None => {
                let guard = cvar.wait(seq).unwrap_or_else(|e| e.into_inner());
                seen = *guard;
            }
        }
    }
}

/// Flush all pending in-memory message activity updates to disk immediately.
#[allow(dead_code)]
pub fn flush() {
    let _ = flush_entries(false);
}

fn select_log(tab: &mut TabActivity, path: &Path) {
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned());
    let changed = tab.log_file.as_ref().is_some_and(|old| Some(old) != name.as_ref())
        || (tab.log_file.is_none() && name.as_ref().is_some_and(|name| name.contains(".reset-")));
    if changed { *tab = TabActivity::default(); }
    tab.log_file = name;
}

fn canonical(value: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| {
            time.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
}
fn advance(current: &mut Option<String>, incoming: Option<String>) -> bool {
    if let Some(incoming) = incoming {
        if current.as_ref().is_none_or(|old| &incoming > old) {
            *current = Some(incoming);
            return true;
        }
    }
    false
}
impl Flow {
    fn message(&mut self, event: &AgentEvent) -> bool {
        if event.subagent.is_some() {
            return false;
        }
        match &event.payload {
            Payload::TurnStarted { .. } => {
                self.assistant = false;
                false
            }
            Payload::UserMessage { queued, .. } => {
                if !queued {
                    self.assistant = false;
                }
                true
            }
            Payload::AssistantText { text, .. } | Payload::Delta(Delta::TextDelta { text, .. }) => {
                if text.is_empty() {
                    return false;
                }
                self.assistant = true;
                true
            }
            // Some harnesses send only a final answer. A completion that repeats
            // an already published answer is not another message.
            Payload::TurnCompleted { final_text, .. } => {
                let message =
                    !self.assistant && final_text.as_ref().is_some_and(|text| !text.is_empty());
                self.assistant = true;
                message
            }
            _ => false,
        }
    }
}
fn activity_path(root: &Path, session: &str) -> PathBuf {
    root.join("sessions")
        .join(session)
        .join("message-activity.json")
}
#[cfg(test)]
fn path(session: &str) -> Result<PathBuf> {
    Ok(activity_path(&super::root()?, session))
}
#[cfg(test)]
fn read(session: &str) -> Result<Activity> {
    Ok(super::read_json(&path(session)?)?.unwrap_or_default())
}

/// Use the index's forward-compatible metadata map, so older writers preserve
/// the optional projection. The sidecar remains authoritative across renames.
pub fn project(sessions: &mut [SessionEntry]) -> Result<()> {
    project_at(&super::root()?, sessions)
}
fn log_file_matches(tab: &index::TabEntry, saved: &TabActivity) -> bool {
    match tab.unknown.get("resetLogId").and_then(serde_json::Value::as_str) {
        Some(reset_id) => saved.log_file.as_deref().is_some_and(|name| {
            name.strip_prefix(tab.id.as_str())
                .and_then(|rest| rest.strip_prefix(".reset-"))
                .and_then(|rest| rest.strip_suffix(".jsonl"))
                == Some(reset_id)
        }),
        None => saved
            .log_file
            .as_deref()
            .is_none_or(|name| name.strip_prefix(tab.id.as_str()) == Some(".jsonl")),
    }
}

fn project_session(session: &mut SessionEntry, activity: &Activity) {
    if activity.tabs.is_empty() {
        if session.unknown.contains_key(FIELD) {
            project_time(&mut session.unknown, None);
        }
        return;
    }
    let mut has_messages = false;
    let mut latest: Option<&str> = None;
    // Closed tabs still count as conversation activity. Only a replaced
    // log's obsolete projection is excluded.
    for (id, saved) in &activity.tabs {
        let current = session
            .tabs
            .iter()
            .find(|tab| &tab.id == id)
            .is_none_or(|tab| log_file_matches(tab, saved));
        if !current {
            continue;
        }
        has_messages |= saved.has_messages;
        if let Some(time) = saved.last_message_at.as_deref() {
            if latest.is_none_or(|old| time > old) {
                latest = Some(time);
            }
        }
    }
    if has_messages {
        session.unknown.insert(PRESENCE_FIELD.into(), true.into());
    }
    if latest.is_some() || session.unknown.contains_key(FIELD) {
        project_time(&mut session.unknown, latest.map(str::to_owned));
    }
    for tab in &mut session.tabs {
        let Some(saved) = activity.tabs.get(&tab.id) else {
            continue;
        };
        if !log_file_matches(tab, saved) {
            continue;
        }
        if saved.has_messages {
            tab.unknown.insert(PRESENCE_FIELD.into(), true.into());
        }
        if let Some(time) = saved.last_message_at.as_deref() {
            project_time(&mut tab.unknown, Some(time.to_owned()));
        }
    }
}

fn project_at(root: &Path, sessions: &mut [SessionEntry]) -> Result<()> {
    if sessions.is_empty() {
        return Ok(());
    }
    let sessions_dir = root.join("sessions");

    enum Lookup {
        Ready(Arc<Activity>),
        CheckStamp {
            saved_stamp: Option<super::FileStamp>,
            activity: Arc<Activity>,
        },
        Miss,
    }

    let mut lookups = Vec::with_capacity(sessions.len());
    {
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let mut probe = sessions_dir.clone();
        for session in sessions.iter() {
            probe.push(&session.id);
            probe.push("message-activity.json");
            if let Some((_, entry)) = cache.get_mut_touched(&probe) {
                if entry.dirty {
                    lookups.push(Lookup::Ready(Arc::clone(&entry.activity)));
                } else {
                    lookups.push(Lookup::CheckStamp {
                        saved_stamp: entry.disk_stamp,
                        activity: Arc::clone(&entry.activity),
                    });
                }
            } else {
                lookups.push(Lookup::Miss);
            }
            probe.pop();
            probe.pop();
        }
    }

    let mut activities: Vec<Arc<Activity>> = Vec::with_capacity(sessions.len());
    let mut loaded: Vec<(usize, PathBuf, Arc<Activity>, Option<super::FileStamp>)> = Vec::new();
    let mut probe = sessions_dir;
    for (idx, lookup) in lookups.into_iter().enumerate() {
        match lookup {
            Lookup::Ready(activity) => activities.push(activity),
            Lookup::CheckStamp { saved_stamp, activity } => {
                probe.push(&sessions[idx].id);
                probe.push("message-activity.json");
                let same = super::file_stamp(&probe)? == saved_stamp;
                if same {
                    activities.push(activity);
                } else {
                    let (fresh, stamp) = read_disk_activity(&probe)?;
                    let fresh = Arc::new(fresh);
                    activities.push(Arc::clone(&fresh));
                    loaded.push((idx, probe.clone(), fresh, stamp));
                }
                probe.pop();
                probe.pop();
            }
            Lookup::Miss => {
                probe.push(&sessions[idx].id);
                probe.push("message-activity.json");
                let (fresh, stamp) = read_disk_activity(&probe)?;
                let fresh = Arc::new(fresh);
                activities.push(Arc::clone(&fresh));
                loaded.push((idx, probe.clone(), fresh, stamp));
                probe.pop();
                probe.pop();
            }
        }
    }

    if !loaded.is_empty() {
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        for (idx, path, activity, stamp) in loaded {
            if let Some((_, existing)) = cache.get_mut_touched(&path) {
                if existing.dirty {
                    activities[idx] = Arc::clone(&existing.activity);
                } else {
                    existing.activity = activity;
                    existing.disk_stamp = stamp;
                }
            } else {
                cache.insert(
                    path,
                    CachedActivity {
                        activity,
                        disk_stamp: stamp,
                        dirty: false,
                        dirty_since: None,
                        generation: 0,
                    },
                );
            }
        }
    }

    for (session, activity) in sessions.iter_mut().zip(activities) {
        project_session(session, &activity);
    }
    Ok(())
}

/// When the newest message in any of a session's tabs was written, as
/// [`project`] put it on the entry; `None` for an entry read without it, or
/// a session none of whose messages carried a time.
pub fn last_message_at(session: &SessionEntry) -> Option<chrono::DateTime<chrono::Utc>> {
    let time = session.unknown.get(FIELD)?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(time)
        .ok()
        .map(|time| time.with_timezone(&chrono::Utc))
}

fn project_time(metadata: &mut BTreeMap<String, serde_json::Value>, time: Option<String>) {
    let mut newest = metadata
        .get(FIELD)
        .and_then(|value| value.as_str())
        .and_then(canonical);
    advance(&mut newest, time);
    if let Some(time) = newest {
        metadata.insert(FIELD.into(), time.into());
    }
}

/// Publish when presence is first established or chronology advances. #600 pins streamed chunks to their
/// first text time; metadata and repeated chunks never produce list updates.
pub fn record(event: &AgentEvent) -> Result<Option<SessionEntry>> {
    if event.subagent.is_some()
        || !matches!(
            &event.payload,
            Payload::TurnStarted { .. }
                | Payload::UserMessage { .. }
                | Payload::AssistantText { .. }
                | Payload::Delta(Delta::TextDelta { .. })
                | Payload::TurnCompleted { .. }
        )
    {
        return Ok(None);
    }
    let root = super::root()?;
    let sidecar = activity_path(&root, &event.session_id);
    let log = super::log_path_in(&root, &event.session_id, &event.tab_id)?;

    // Ensure the session's activity is warm in memory (never holding CACHE across disk I/O).
    // Retry if a clean entry is evicted by another thread between the stamp check and re-lock.
    let (publish, should_flush) = loop {
        let needs_load = {
            let cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
            match cache.get(&sidecar) {
                Some(entry) if entry.dirty => None,
                Some(entry) => Some(Some(entry.disk_stamp)),
                None => Some(None),
            }
        };
        let loaded = match needs_load {
            None => None,
            Some(Some(saved_stamp)) if super::file_stamp(&sidecar)? == saved_stamp => None,
            Some(_) => Some(read_disk_activity(&sidecar)?),
        };

        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((disk_activity, disk_stamp)) = loaded {
            if let Some((_, entry)) = cache.get_mut_touched(&sidecar) {
                if !entry.dirty {
                    entry.activity = Arc::new(disk_activity);
                    entry.disk_stamp = disk_stamp;
                }
            } else {
                cache.insert(
                    sidecar.clone(),
                    CachedActivity {
                        activity: Arc::new(disk_activity),
                        disk_stamp,
                        dirty: false,
                        dirty_since: None,
                        generation: 0,
                    },
                );
            }
        }
        let Some((idx, entry)) = cache.get_mut_touched(&sidecar) else {
            continue;
        };
        let act = Arc::make_mut(&mut entry.activity);
        let tab = act.tabs.entry(event.tab_id.clone()).or_default();
        select_log(tab, &log);
        let before = tab.live.assistant;
        let message = tab.live.message(event);
        let time = message
            .then(|| event.message_ts.as_deref().and_then(canonical))
            .flatten();
        let presence_changed = message && !tab.has_messages;
        tab.has_messages |= message;
        let tab_changed = advance(&mut tab.last_message_at, time.clone()) || presence_changed;
        let flow_changed = before != tab.live.assistant;
        let changed = advance(&mut act.last_message_at, time);
        let mutated = changed || tab_changed || flow_changed;
        if mutated {
            entry.dirty_since.get_or_insert_with(Instant::now);
            entry.generation = entry.generation.wrapping_add(1);
            cache.set_dirty(idx, true);
        }
        break (changed || tab_changed, mutated);
    };
    if should_flush {
        notify_flusher();
    }
    if publish {
        Ok(Some(index::get(&event.session_id)?))
    } else {
        Ok(None)
    }
}

/// A reset selected a complete new log. Rebuild its small projection in one
/// write; a crash before this completes is detected by the log generation.
pub(crate) fn replaced(session: &str, tab_id: &str, events: &[AgentEvent]) -> Result<()> {
    let root = super::root()?;
    let sidecar = activity_path(&root, session);
    let log = super::log_path(session, tab_id)?;
    let mut tab = TabActivity::default();
    select_log(&mut tab, &log);
    tab.presence_scanned = true;
    for event in events {
        if tab.history.message(event) {
            tab.has_messages = true;
            advance(&mut tab.last_message_at, event.message_ts.as_deref().and_then(canonical));
        }
    }
    tab.offset = std::fs::metadata(log)?.len();
    let mut activity = (*read_cached(&sidecar)?).clone();
    activity.tabs.insert(tab_id.into(), tab);
    activity.last_message_at = activity.tabs.values().filter_map(|tab| tab.last_message_at.clone()).max();
    let stamp = write_sidecar(&sidecar, &activity)?;
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let gen = cache.get(&sidecar).map_or(1, |e| e.generation.wrapping_add(1));
    cache.insert(
        sidecar,
        CachedActivity {
            activity: Arc::new(activity),
            disk_stamp: stamp,
            dirty: false,
            dirty_since: None,
            generation: gen,
        },
    );
    Ok(())
}

struct ScanOutcome {
    changed: bool,
    more: bool,
    bytes_scanned: u64,
    worked: bool,
}

impl ScanOutcome {
    const fn noop() -> Self {
        Self {
            changed: false,
            more: false,
            bytes_scanned: 0,
            worked: false,
        }
    }
}

/// One bounded batch per tab; persistent offsets make later launches idempotent.
/// Read one record at a time, never a whole transcript. A partial trailing line
/// is retried after the writer finishes it; legacy `ts` is never promoted.
#[cfg(test)]
fn scan(session: &str, tab_id: &str) -> Result<(bool, bool)> {
    scan_at(&super::root()?, session, tab_id)
}
#[cfg(test)]
fn scan_at(root: &Path, session: &str, tab_id: &str) -> Result<(bool, bool)> {
    let log = super::log_path_in(root, session, tab_id)?;
    let outcome = scan_tab_at(root, session, tab_id, &log)?;
    Ok((outcome.changed, outcome.more))
}
fn scan_tab_at(root: &Path, session: &str, tab_id: &str, log: &Path) -> Result<ScanOutcome> {
    let sidecar = activity_path(root, session);
    let cached = read_cached(&sidecar)?;
    let meta_len = match std::fs::metadata(log) {
        Ok(meta) => meta.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ScanOutcome::noop());
        }
        Err(error) => return Err(error.into()),
    };
    if let Some(saved) = cached.tabs.get(tab_id) {
        let log_name_matches = match (&saved.log_file, log.file_name().and_then(|n| n.to_str())) {
            (Some(old), Some(cur)) => old == cur,
            (None, Some(cur)) => !cur.contains(".reset-"),
            _ => false,
        };
        if saved.presence_scanned && log_name_matches && saved.offset == meta_len {
            return Ok(ScanOutcome::noop());
        }
    }

    let mut activity = (*cached).clone();
    let tab = activity.tabs.entry(tab_id.into()).or_default();
    select_log(tab, log);
    let file = match File::open(log) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ScanOutcome::noop());
        }
        Err(error) => return Err(error.into()),
    };
    let length = file.metadata()?.len();
    let migrate_presence = !tab.presence_scanned;
    if migrate_presence {
        tab.offset = 0;
        tab.history = Flow::default();
        tab.presence_scanned = true;
    }
    if tab.offset == length {
        if migrate_presence {
            let scanned_tab = tab.clone();
            let (merged, gen) = merge_scanned_tab(&sidecar, tab_id, scanned_tab, activity);
            let stamp = write_sidecar(&sidecar, &merged)?;
            mark_sidecar_clean(&sidecar, gen, stamp);
            return Ok(ScanOutcome {
                changed: false,
                more: false,
                bytes_scanned: 0,
                worked: true,
            });
        }
        return Ok(ScanOutcome::noop());
    }
    if tab.offset > length {
        tab.offset = 0;
        tab.history = Flow::default();
    }
    let mut reader = BufReader::new(file);
    reader.seek(SeekFrom::Start(tab.offset))?;
    let mut line = Vec::new();
    let mut changed = false;
    let start = tab.offset;
    for _ in 0..BATCH {
        if tab.offset - start >= BATCH_BYTES {
            break;
        }
        line.clear();
        let bytes = reader.read_until(b'\n', &mut line)?;
        if bytes == 0 || !line.ends_with(b"\n") {
            break;
        }
        tab.offset += bytes as u64;
        if let Ok(event) = serde_json::from_slice::<AgentEvent>(&line) {
            if event.session_id != session || event.tab_id != tab_id {
                continue;
            }
            let message = tab.history.message(&event);
            changed |= message && !tab.has_messages;
            tab.has_messages |= message;
            let time = message
                .then(|| event.message_ts.as_deref().and_then(canonical))
                .flatten();
            changed |= advance(&mut tab.last_message_at, time);
        }
    }
    let bytes_scanned = tab.offset.saturating_sub(start);
    let scanned_tab = tab.clone();
    let more = scanned_tab.offset < length && line.ends_with(b"\n");
    // Merge scanned history fields back into the latest cached entry so concurrent
    // live `record()` updates to `live` or newer `last_message_at` are never lost.
    let (merged, gen, session_changed) =
        merge_scanned_tab_with_change(&sidecar, tab_id, scanned_tab, activity);
    changed |= session_changed;
    let stamp = write_sidecar(&sidecar, &merged)?;
    mark_sidecar_clean(&sidecar, gen, stamp);
    Ok(ScanOutcome {
        changed,
        more,
        bytes_scanned,
        worked: true,
    })
}

fn merge_scanned_tab(
    sidecar: &Path,
    tab_id: &str,
    scanned_tab: TabActivity,
    fallback: Activity,
) -> (Arc<Activity>, u64) {
    let (merged, gen, _) = merge_scanned_tab_with_change(sidecar, tab_id, scanned_tab, fallback);
    (merged, gen)
}

fn merge_scanned_tab_with_change(
    sidecar: &Path,
    tab_id: &str,
    scanned_tab: TabActivity,
    mut fallback: Activity,
) -> (Arc<Activity>, u64, bool) {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, entry)) = cache.get_mut_touched(sidecar) {
        let act = Arc::make_mut(&mut entry.activity);
        let live_tab = act.tabs.entry(tab_id.into()).or_default();
        if live_tab.log_file == scanned_tab.log_file {
            live_tab.history = scanned_tab.history;
            live_tab.offset = scanned_tab.offset;
            live_tab.presence_scanned = scanned_tab.presence_scanned;
            live_tab.has_messages |= scanned_tab.has_messages;
            advance(&mut live_tab.last_message_at, scanned_tab.last_message_at);
        } else {
            *live_tab = scanned_tab;
        }
        let tab_time = live_tab.last_message_at.clone();
        let session_changed = advance(&mut act.last_message_at, tab_time);
        entry.generation = entry.generation.wrapping_add(1);
        (Arc::clone(&entry.activity), entry.generation, session_changed)
    } else {
        let tab_time = scanned_tab.last_message_at.clone();
        let session_changed = advance(&mut fallback.last_message_at, tab_time);
        let arc = Arc::new(fallback);
        cache.insert(
            sidecar.to_path_buf(),
            CachedActivity {
                activity: Arc::clone(&arc),
                disk_stamp: None,
                dirty: true,
                dirty_since: Some(Instant::now()),
                generation: 1,
            },
        );
        (arc, 1, session_changed)
    }
}

fn mark_sidecar_clean(sidecar: &Path, gen: u64, stamp: Option<super::FileStamp>) {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((idx, entry)) = cache.get_mut_touched(sidecar) {
        if entry.generation == gen {
            entry.disk_stamp = stamp;
            cache.set_dirty(idx, false);
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionList {
    #[serde(default)]
    sessions: Vec<SessionEntry>,
    #[serde(default)]
    closed_tabs: Vec<index::ClosedTab>,
}

/// Stamp-validated snapshot of `sessions/index.json` scoped to one `backfill`
/// run so scanning N sessions reads the index once unless it actually changed.
struct IndexSnapshot {
    index_path: PathBuf,
    stamp: Option<super::FileStamp>,
    sessions: Vec<SessionEntry>,
    by_id: HashMap<String, usize>,
    closed_tabs: Vec<index::ClosedTab>,
    closed_by_key: HashMap<(String, String), usize>,
}

impl IndexSnapshot {
    fn load(root: &Path) -> Result<Self> {
        let mut snapshot = Self {
            index_path: root.join("sessions/index.json"),
            stamp: None,
            sessions: Vec::new(),
            by_id: HashMap::new(),
            closed_tabs: Vec::new(),
            closed_by_key: HashMap::new(),
        };
        snapshot.reload()?;
        Ok(snapshot)
    }

    fn reload(&mut self) -> Result<()> {
        // Sample the file stamp before reading so a concurrent write during
        // parsing only triggers one harmless reload on the next check.
        let stamp = super::file_stamp(&self.index_path)?;
        #[cfg(test)]
        {
            *TEST_BACKFILL_INDEX_READS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entry(self.index_path.clone())
                .or_insert(0) += 1;
        }
        let list: SessionList = super::read_json(&self.index_path)?.unwrap_or_default();
        self.by_id.clear();
        self.by_id.reserve(list.sessions.len());
        for (idx, session) in list.sessions.iter().enumerate() {
            self.by_id.insert(session.id.clone(), idx);
        }
        self.closed_by_key.clear();
        if !list.closed_tabs.is_empty() {
            self.closed_by_key.reserve(list.closed_tabs.len());
            for (idx, closed) in list.closed_tabs.iter().enumerate() {
                self.closed_by_key
                    .entry((closed.session_id.clone(), closed.tab.id.clone()))
                    .or_insert(idx);
            }
        }
        self.sessions = list.sessions;
        self.closed_tabs = list.closed_tabs;
        self.stamp = stamp;
        Ok(())
    }

    fn refresh_if_stale(&mut self) -> Result<()> {
        let current = super::file_stamp(&self.index_path)?;
        if current != self.stamp {
            self.reload()?;
        }
        Ok(())
    }

    fn log_path(&self, root: &Path, session_id: &str, tab_id: &str) -> Result<Option<PathBuf>> {
        let Some(&idx) = self.by_id.get(session_id) else {
            return Ok(None);
        };
        if let Some(tab) = self.sessions[idx].tabs.iter().find(|t| t.id == tab_id) {
            return super::log_path_for_tab(root, session_id, tab).map(Some);
        }
        if let Some(&cidx) = self
            .closed_by_key
            .get(&(session_id.to_owned(), tab_id.to_owned()))
        {
            return super::log_path_for_tab(root, session_id, &self.closed_tabs[cidx].tab)
                .map(Some);
        }
        Ok(None)
    }

    fn session_for_emit(&mut self, root: &Path, session_id: &str) -> Result<Option<SessionEntry>> {
        self.refresh_if_stale()?;
        let Some(&idx) = self.by_id.get(session_id) else {
            return Ok(None);
        };
        let mut entry = self.sessions[idx].clone();
        project_at(root, std::slice::from_mut(&mut entry))?;
        Ok(Some(entry))
    }
}

/// Local and remote list readers schedule the same migration. Work yields
/// between bounded batches; only small metadata and session updates cross IPC.
pub fn backfill(sink: Arc<dyn EventSink>) {
    let Ok(root) = super::root() else { return };
    if !SCANNING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(root.clone())
    {
        return;
    }
    std::thread::spawn(move || {
        let result = (|| -> Result<()> {
            let mut snapshot = IndexSnapshot::load(&root)?;
            let mut pending: Vec<_> = snapshot
                .sessions
                .iter()
                .flat_map(|session| {
                    session
                        .tabs
                        .iter()
                        .map(|tab| (session.id.clone(), tab.id.clone()))
                })
                .collect();
            pending.extend(
                snapshot
                    .closed_tabs
                    .iter()
                    .filter(|closed| snapshot.by_id.contains_key(&closed.session_id))
                    .map(|closed| (closed.session_id.clone(), closed.tab.id.clone())),
            );
            let mut bytes_since_yield = 0u64;
            let mut worked_since_yield = 0usize;
            while !pending.is_empty() {
                let mut next = Vec::new();
                for (session, tab) in pending {
                    if let Err(error) = snapshot.refresh_if_stale() {
                        log::warn!("backfill message activity: {error:#}");
                        continue;
                    }
                    let log = match snapshot.log_path(&root, &session, &tab) {
                        Ok(Some(log)) => log,
                        Ok(None) => continue,
                        Err(error) => {
                            log::warn!("backfill message activity: {error:#}");
                            continue;
                        }
                    };
                    match scan_tab_at(&root, &session, &tab, &log) {
                        Ok(outcome) => {
                            if outcome.changed {
                                match snapshot.session_for_emit(&root, &session) {
                                    Ok(Some(entry)) => sink.emit("session_updated", &entry),
                                    Ok(None) => {}
                                    Err(error) => {
                                        log::warn!("backfill message activity: {error:#}");
                                    }
                                }
                            }
                            if outcome.more {
                                next.push((session, tab));
                            }
                            if outcome.worked {
                                bytes_since_yield =
                                    bytes_since_yield.saturating_add(outcome.bytes_scanned);
                                worked_since_yield += 1;
                                if bytes_since_yield >= BATCH_BYTES
                                    || worked_since_yield >= BACKFILL_YIELD_TABS
                                {
                                    bytes_since_yield = 0;
                                    worked_since_yield = 0;
                                    std::thread::yield_now();
                                }
                            }
                        }
                        Err(error) => log::warn!("backfill message activity: {error:#}"),
                    }
                }
                pending = next;
                if !pending.is_empty() {
                    bytes_since_yield = 0;
                    worked_since_yield = 0;
                    std::thread::yield_now();
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            log::warn!("backfill message activity: {error:#}");
        }
        SCANNING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&root);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn seed() {
        let session: SessionEntry = serde_json::from_value(json!({
            "id":"synthetic", "projectPath":"/synthetic", "cwd":"/synthetic", "title":"Synthetic",
            "created":"2026-10-01T00:00:00Z", "modified":"2026-10-01T00:00:00Z",
            "tabs":[{"id":"tab", "harness":"claude", "created":"2026-10-01T00:00:00Z"}]
        }))
        .unwrap();
        index::save(&[session]).unwrap();
    }
    fn event(seq: u64, time: Option<&str>, payload: serde_json::Value) -> AgentEvent {
        serde_json::from_value(
            json!({"id":format!("e{seq}"), "sessionId":"synthetic", "tabId":"tab", "seq":seq,
            "harness":"claude", "ts":"2099-01-01T00:00:00Z", "messageTs":time, "payload":payload}),
        )
        .unwrap()
    }
    fn at(day: u32) -> String {
        format!("2026-10-{day:02}T00:00:00.000Z")
    }
    fn prompt(seq: u64, day: u32) -> AgentEvent {
        event(
            seq,
            Some(&at(day)),
            json!({"type":"user_message","text":"Synthetic prompt","queued":false}),
        )
    }
    fn reply(seq: u64, day: u32) -> AgentEvent {
        event(
            seq,
            Some(&at(day)),
            json!({"type":"assistant_text","text":"Synthetic reply"}),
        )
    }

    #[test]
    fn legacy_message_presence_survives_reading_without_a_verified_time() {
        let _home = super::super::temp_home();
        seed();
        let log = super::super::log_path("synthetic", "tab").unwrap();
        let legacy = event(
            1,
            None,
            json!({"type":"user_message","text":"Legacy prompt","queued":false}),
        );
        super::super::append_line(&log, &serde_json::to_string(&legacy).unwrap()).unwrap();
        // A pre-upgrade sidecar already scanned this log but could not verify its time.
        super::super::write_json(&path("synthetic").unwrap(), &json!({
            "lastMessageAt": null,
            "tabs": {"tab": {"lastMessageAt": null, "live": {"assistant": false},
                "history": {"assistant": false}, "offset": std::fs::metadata(&log).unwrap().len()}}
        })).unwrap();
        assert_eq!(scan("synthetic", "tab").unwrap(), (true, false));
        index::update_session("synthetic", |session| {
            session.tabs[0].status = index::TabStatus::Idle;
            Ok(())
        })
        .unwrap();
        let read = index::get("synthetic").unwrap();
        assert_eq!(read.unknown.get("hasMessages"), Some(&json!(true)));
        assert_eq!(read.tabs[0].unknown.get("hasMessages"), Some(&json!(true)));
        assert!(!read.unknown.contains_key(FIELD));
        assert!(!read.tabs[0].unknown.contains_key(FIELD));
        assert_eq!(scan("synthetic", "tab").unwrap(), (false, false));
    }

    #[test]
    fn live_legacy_messages_publish_presence_once_and_ignore_non_messages() {
        let _home = super::super::temp_home();
        seed();
        let mut child = reply(1, 1);
        child.subagent = Some(crate::events::SubagentRef {
            id: "child".into(),
            label: None,
        });
        assert!(record(&child).unwrap().is_none());
        assert!(record(&event(
            2,
            None,
            json!({"type":"turn_completed","status":"ok"})
        ))
        .unwrap()
        .is_none());
        assert!(
            record(&event(3, None, json!({"type":"assistant_text","text":""})))
                .unwrap()
                .is_none()
        );
        assert!(!index::get("synthetic")
            .unwrap()
            .unknown
            .contains_key(PRESENCE_FIELD));

        let message = event(
            4,
            None,
            json!({"type":"user_message","text":"Legacy prompt","queued":false}),
        );
        let published = record(&message).unwrap().unwrap();
        assert_eq!(published.unknown[PRESENCE_FIELD], true);
        assert_eq!(published.tabs[0].unknown[PRESENCE_FIELD], true);
        assert!(!published.unknown.contains_key(FIELD));
        assert!(record(&message).unwrap().is_none());
        flush();
        let saved = std::fs::read_to_string(path("synthetic").unwrap()).unwrap();
        assert!(!saved.contains("Legacy prompt"));
    }

    #[test]
    fn reset_log_rebuilds_message_activity_without_later_messages() {
        let _home = super::super::temp_home();
        seed();
        record(&prompt(1, 2)).unwrap();
        record(&reply(2, 9)).unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        index::update_tab("synthetic", "tab", |tab| {
            tab.unknown.insert("resetLogId".into(), id.into());
            Ok(())
        }).unwrap();
        assert!(!index::get("synthetic").unwrap().tabs[0].unknown.contains_key(FIELD));
        let log = super::super::log_path("synthetic", "tab").unwrap();
        super::super::append_line(&log, &serde_json::to_string(&prompt(1, 2)).unwrap()).unwrap();
        scan("synthetic", "tab").unwrap();
        assert_eq!(index::get("synthetic").unwrap().tabs[0].unknown[FIELD], at(2));
        record(&reply(3, 3)).unwrap();
        assert_eq!(index::get("synthetic").unwrap().tabs[0].unknown[FIELD], at(3));
    }

    #[test]
    fn messages_survive_metadata_edits_reload_and_out_of_order_events() {
        let _home = super::super::temp_home();
        seed();
        assert!(!index::get("synthetic").unwrap().unknown.contains_key(FIELD));
        assert!(record(&prompt(1, 2)).unwrap().is_some());
        // No selected tab or UI subscription is needed for a background answer.
        let updated = record(&reply(2, 4)).unwrap().unwrap();
        assert_eq!(updated.unknown[FIELD], at(4));
        assert_eq!(updated.modified, "2026-10-01T00:00:00Z");
        index::update_session("synthetic", |session| {
            session.title = "Renamed".into();
            session.active_tab = Some("tab".into());
            session.tabs[0].model = "synthetic-model".into();
            Ok(())
        })
        .unwrap();
        assert!(record(&prompt(3, 3)).unwrap().is_none());
        assert_eq!(index::get("synthetic").unwrap().unknown[FIELD], at(4));
        // After flush, a fresh disk read projects the same time.
        flush();
        assert_eq!(read("synthetic").unwrap().last_message_at, Some(at(4)));
        let saved = std::fs::read_to_string(path("synthetic").unwrap()).unwrap();
        assert!(!saved.contains("Synthetic prompt"));
        assert!(!saved.contains("Synthetic reply"));
    }

    #[test]
    fn title_backfill_on_restart_preserves_all_projected_message_times() {
        let _home = super::super::temp_home();
        seed();
        index::update(|sessions| {
            let mut other = sessions[0].clone();
            other.id = "other".into();
            other.created = at(2);
            other.tabs[0].title = Some("Existing title".into());
            sessions.push(other);
            Ok(())
        })
        .unwrap();
        for (id, day) in [("synthetic", 4), ("other", 3)] {
            let mut message = prompt(1, day);
            message.session_id = id.into();
            let log = super::super::log_path(id, "tab").unwrap();
            super::super::append_line(&log, &serde_json::to_string(&message).unwrap()).unwrap();
            assert_eq!(scan(id, "tab").unwrap(), (true, false));
        }
        super::super::conversation_titles::backfill().unwrap();
        index::update(|sessions| {
            sessions[0].tabs[0].title = None;
            Ok(())
        })
        .unwrap();

        // The startup list must retain persisted activity even when naming one
        // tab rewrites the raw index. No new message will repair the snapshot.
        let sessions = super::super::conversation_titles::backfill().unwrap();
        assert_eq!(
            sessions[0].tabs[0].title.as_deref(),
            Some("Synthetic prompt")
        );
        assert_eq!(sessions[1].tabs[0].title.as_deref(), Some("Existing title"));
        for (session, day) in sessions.iter().zip([4, 3]) {
            assert_eq!(session.unknown[FIELD], at(day));
            assert_eq!(session.tabs[0].unknown[FIELD], at(day));
            assert_eq!(session.modified, "2026-10-01T00:00:00Z");
            assert_eq!(scan(&session.id, "tab").unwrap(), (false, false));
        }
        let again = super::super::conversation_titles::backfill().unwrap();
        assert_eq!(
            serde_json::to_value(sessions).unwrap(),
            serde_json::to_value(again).unwrap()
        );
    }

    #[test]
    fn streaming_repeats_and_completion_do_not_bump_the_list() {
        let _home = super::super::temp_home();
        seed();
        record(&prompt(1, 1)).unwrap();
        let delta = json!({"type":"delta","delta":"text_delta","block":{"messageId":"answer","index":0},"text":"Synthetic"});
        assert!(record(&event(2, Some(&at(2)), delta.clone()))
            .unwrap()
            .is_some());
        flush();
        let saved = std::fs::read(path("synthetic").unwrap()).unwrap();
        for seq in 3..20 {
            assert!(record(&event(seq, Some(&at(2)), delta.clone()))
                .unwrap()
                .is_none());
        }
        flush();
        assert_eq!(std::fs::read(path("synthetic").unwrap()).unwrap(), saved);
        assert!(record(&reply(20, 2)).unwrap().is_none());
        let completed =
            json!({"type":"turn_completed","status":"ok","finalText":"Synthetic reply"});
        assert!(record(&event(21, Some(&at(9)), completed.clone()))
            .unwrap()
            .is_none());
        record(&prompt(22, 3)).unwrap();
        assert!(record(&event(23, Some(&at(4)), completed))
            .unwrap()
            .is_some());
        assert_eq!(index::get("synthetic").unwrap().unknown[FIELD], at(4));
    }

    #[test]
    fn backfill_is_batched_idempotent_and_never_uses_legacy_import_time() {
        let _home = super::super::temp_home();
        seed();
        let log = super::super::log_path("synthetic", "tab").unwrap();
        let legacy = event(
            1,
            None,
            json!({"type":"assistant_text","text":"Synthetic legacy"}),
        );
        for _ in 0..BATCH + 1 {
            super::super::append_line(&log, &serde_json::to_string(&legacy).unwrap()).unwrap();
        }
        assert_eq!(scan("synthetic", "tab").unwrap(), (true, true));
        assert!(!index::get("synthetic").unwrap().unknown.contains_key(FIELD));
        super::super::append_line(&log, &serde_json::to_string(&reply(2, 3)).unwrap()).unwrap();
        super::super::append_line(&log, &serde_json::to_string(&reply(3, 2)).unwrap()).unwrap();
        assert_eq!(scan("synthetic", "tab").unwrap(), (true, false));
        let saved = std::fs::read(path("synthetic").unwrap()).unwrap();
        assert_eq!(scan("synthetic", "tab").unwrap(), (false, false));
        assert_eq!(std::fs::read(path("synthetic").unwrap()).unwrap(), saved);
        assert_eq!(index::get("synthetic").unwrap().unknown[FIELD], at(3));
    }

    #[test]
    fn background_backfill_publishes_closed_tab_history_without_metadata_activity() {
        let _home = super::super::temp_home();
        seed();
        let log = super::super::log_path("synthetic", "tab").unwrap();
        super::super::append_line(&log, &serde_json::to_string(&reply(1, 3)).unwrap()).unwrap();
        index::close_tab("synthetic", "tab", true).unwrap();
        let modified = index::get("synthetic").unwrap().modified;
        let sink = Arc::new(crate::sink::BroadcastSink::new(8));
        let (tx, rx) = std::sync::mpsc::channel();
        sink.listen(
            "session_updated",
            Box::new(move |payload| {
                tx.send(serde_json::from_str::<SessionEntry>(payload).unwrap())
                    .unwrap();
            }),
        );
        backfill(sink);
        let published = rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap();
        assert_eq!(published.unknown[FIELD], at(3));
        assert_eq!(published.modified, modified);
        assert!(published.tabs.is_empty());
        assert_eq!(index::get("synthetic").unwrap().unknown[FIELD], at(3));
    }

    #[test]
    fn rejects_invalid_times_subagents_and_non_message_activity() {
        let _home = super::super::temp_home();
        seed();
        assert!(record(&event(
            1,
            Some("bad"),
            json!({"type":"assistant_text","text":"Synthetic"})
        ))
        .unwrap()
        .is_some());
        let mut subagent = reply(2, 3);
        subagent.subagent = Some(crate::events::SubagentRef {
            id: "child".into(),
            label: None,
        });
        assert!(record(&subagent).unwrap().is_none());
        assert!(record(&event(
            3,
            Some(&at(3)),
            json!({"type":"turn_completed","status":"ok"})
        ))
        .unwrap()
        .is_none());
        assert!(!index::get("synthetic").unwrap().unknown.contains_key(FIELD));
        assert_eq!(canonical("2026-10-02T04:00:00+04:00"), Some(at(2)));
    }

    #[test]
    fn streaming_deltas_hit_in_memory_cache_and_index_get_reads_only_requested_session() {
        let _home = super::super::temp_home();
        // Seed multiple sessions to verify index::get only projects the requested one.
        let sessions: Vec<SessionEntry> = ["s1", "s2", "s3", "s4"].iter().map(|id| {
            serde_json::from_value(json!({
                "id": id, "projectPath": "/synthetic", "cwd": "/synthetic", "title": id,
                "created": "2026-10-01T00:00:00Z", "modified": "2026-10-01T00:00:00Z",
                "tabs": [{"id": "tab", "harness": "claude", "created": "2026-10-01T00:00:00Z"}]
            })).unwrap()
        }).collect();
        index::save(&sessions).unwrap();

        TEST_DISK_READS.with(|c| c.set(0));
        let _ = index::get("s1").unwrap();
        assert_eq!(TEST_DISK_READS.with(|c| c.get()), 1, "index::get must only read the requested session's sidecar");

        // Record a prompt + 100 streaming text deltas: zero additional sidecar reads and no sync write storm.
        let mut p = prompt(1, 5);
        p.session_id = "s1".into();
        assert!(record(&p).unwrap().is_some());
        let delta = json!({"type":"delta","delta":"text_delta","block":{"messageId":"m","index":0},"text":"chunk"});
        let mut first_delta = event(2, Some(&at(6)), delta.clone());
        first_delta.session_id = "s1".into();
        assert!(record(&first_delta).unwrap().is_some());

        TEST_DISK_READS.with(|c| c.set(0));
        super::super::TEST_LOG_PATH_PARSES.with(|c| c.set(0));
        for seq in 3..103 {
            let mut ev = event(seq, Some(&at(6)), delta.clone());
            ev.session_id = "s1".into();
            assert!(record(&ev).unwrap().is_none());
        }
        assert_eq!(TEST_DISK_READS.with(|c| c.get()), 0, "streaming deltas must not re-read message-activity.json");
        assert_eq!(super::super::TEST_LOG_PATH_PARSES.with(|c| c.get()), 0, "streaming deltas must not re-parse index.json");

        // In-memory projection is immediately visible before flush.
        assert_eq!(index::get("s1").unwrap().unknown[FIELD], at(6));
        flush();
        assert_eq!(read("s1").unwrap().last_message_at, Some(at(6)));
    }

    #[test]
    fn record_handles_eviction_under_cache_pressure_without_panicking() {
        let _home = super::super::temp_home();
        seed();
        assert!(record(&prompt(1, 2)).unwrap().is_some());
        flush();

        // Populate more than MAX_CACHE_ENTRIES clean sessions so "synthetic" is evicted,
        // and race concurrent cache evictions against repeated record() calls.
        let root = super::super::root().unwrap();
        let pressure_root = root.clone();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_evictor = Arc::clone(&stop);
        let evictor = std::thread::spawn(move || {
            let mut i = 0usize;
            while !stop_evictor.load(std::sync::atomic::Ordering::Relaxed) {
                let sidecar = activity_path(&pressure_root, &format!("evict-{i}"));
                let _ = read_cached(&sidecar);
                i = (i + 1) % (MAX_CACHE_ENTRIES + 64);
            }
        });

        for i in 0..(MAX_CACHE_ENTRIES + 32) {
            let _ = read_cached(&activity_path(&root, &format!("fill-{i}")));
        }
        for seq in 2..40 {
            let _ = record(&reply(seq, 3 + (seq as u32 % 5))).unwrap();
            flush();
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        evictor.join().unwrap();

        flush();
        assert_eq!(index::get("synthetic").unwrap().unknown[FIELD], at(7));
        assert_eq!(read("synthetic").unwrap().last_message_at, Some(at(7)));
    }

    #[test]
    fn corrupt_sidecars_are_quarantined_and_healthy_sessions_load_intact() {
        let _home = super::super::temp_home();
        let make = |id: &str| -> SessionEntry {
            serde_json::from_value(json!({
                "id": id, "projectPath": "/synthetic", "cwd": "/synthetic", "title": id,
                "created": "2026-10-01T00:00:00Z", "modified": "2026-10-01T00:00:00Z",
                "tabs": [{"id": "tab", "harness": "claude", "created": "2026-10-01T00:00:00Z"}]
            }))
            .unwrap()
        };
        index::save(&[
            make("healthy"),
            make("corrupt-zero"),
            make("corrupt-nul"),
            make("corrupt-trunc"),
            make("corrupt-garbage"),
        ])
        .unwrap();

        let mut healthy_prompt = prompt(1, 5);
        healthy_prompt.session_id = "healthy".into();
        record(&healthy_prompt).unwrap();
        flush();

        let bad_cases: &[(&str, &[u8])] = &[
            ("corrupt-zero", b""),
            ("corrupt-nul", &[0u8; 16]),
            ("corrupt-trunc", b"{\"lastMessageAt\":\"2026-10-05"),
            ("corrupt-garbage", b"{bad json"),
        ];
        for (id, payload) in bad_cases {
            let p = path(id).unwrap();
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, payload).unwrap();
        }

        let sessions = index::load().unwrap();
        assert_eq!(sessions.len(), 5, "all sessions must still load");
        let healthy = sessions.iter().find(|s| s.id == "healthy").unwrap();
        assert_eq!(healthy.unknown.get(FIELD).and_then(|v| v.as_str()), Some(at(5).as_str()));
        assert_eq!(healthy.unknown.get(PRESENCE_FIELD).and_then(|v| v.as_bool()), Some(true));

        for (id, payload) in bad_cases {
            let p = path(id).unwrap();
            assert!(!p.exists(), "{id} corrupt sidecar should be moved aside");
            let backups: Vec<_> = std::fs::read_dir(p.parent().unwrap())
                .unwrap()
                .flatten()
                .map(|e| e.path())
                .filter(|entry| {
                    entry
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("message-activity.json.corrupt.") && n.ends_with(".bak"))
                })
                .collect();
            assert_eq!(backups.len(), 1, "{id} should have one quarantined backup");
            assert_eq!(std::fs::read(&backups[0]).unwrap(), *payload, "{id} backup must preserve bytes");
        }
    }

    fn wait_for_backfill(root: &Path) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while SCANNING.lock().unwrap_or_else(|e| e.into_inner()).contains(root) {
            assert!(Instant::now() < deadline, "backfill timed out");
            std::thread::sleep(Duration::from_micros(200));
        }
    }

    fn seed_sessions_with_logs(count: usize, day_for: impl Fn(usize) -> u32) -> Vec<SessionEntry> {
        let root = super::super::root().unwrap();
        let mut sessions = Vec::with_capacity(count);
        for i in 0..count {
            let id = format!("s-{i:04}");
            let session: SessionEntry = serde_json::from_value(json!({
                "id": id, "projectPath": "/synthetic", "cwd": "/synthetic", "title": format!("Session {i}"),
                "created": "2026-10-01T00:00:00Z", "modified": "2026-10-01T00:00:00Z",
                "tabs": [{"id": "tab", "harness": "claude", "created": "2026-10-01T00:00:00Z"}]
            }))
            .unwrap();
            let dir = root.join("sessions").join(&session.id);
            std::fs::create_dir_all(&dir).unwrap();
            let mut msg = reply(1, day_for(i));
            msg.session_id = session.id.clone();
            std::fs::write(
                dir.join("tab.jsonl"),
                format!("{}\n", serde_json::to_string(&msg).unwrap()),
            )
            .unwrap();
            sessions.push(session);
        }
        index::save(&sessions).unwrap();
        sessions
    }

    #[test]
    fn warm_noop_backfill_over_many_sessions_does_not_sleep_per_session() {
        let _home = super::super::temp_home();
        let root = super::super::root().unwrap();
        let count = 250;
        let _ = seed_sessions_with_logs(count, |i| 2 + (i % 20) as u32);

        let sink = Arc::new(crate::sink::BroadcastSink::new(16));
        backfill(sink.clone());
        wait_for_backfill(&root);

        let emitted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let emitted_c = Arc::clone(&emitted);
        let warm_sink = Arc::new(crate::sink::BroadcastSink::new(16));
        warm_sink.listen(
            "session_updated",
            Box::new(move |_| {
                emitted_c.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }),
        );

        let start = Instant::now();
        backfill(warm_sink);
        wait_for_backfill(&root);
        let elapsed = start.elapsed();

        assert_eq!(
            emitted.load(std::sync::atomic::Ordering::Relaxed),
            0,
            "warm backfill must not emit duplicate session updates"
        );
        // Before Fix B, 250 sessions slept 250 * 10ms = 2.5s unconditionally.
        assert!(
            elapsed < Duration::from_secs(2),
            "warm no-op backfill over {count} sessions took {elapsed:?} (expected < 2s)"
        );
    }

    #[test]
    fn cold_backfill_reads_index_once_and_emits_expected_activity() {
        let _home = super::super::temp_home();
        let root = super::super::root().unwrap();
        let count = 120;
        let _ = seed_sessions_with_logs(count, |i| 2 + (i % 20) as u32);
        let index_path = root.join("sessions/index.json");
        TEST_BACKFILL_INDEX_READS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&index_path);

        let emitted: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
        let emitted_c = Arc::clone(&emitted);
        let sink = Arc::new(crate::sink::BroadcastSink::new(16));
        sink.listen(
            "session_updated",
            Box::new(move |payload| {
                let entry: SessionEntry = serde_json::from_str(payload).unwrap();
                let time = entry.unknown[FIELD].as_str().unwrap().to_owned();
                emitted_c
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(entry.id, time);
            }),
        );

        backfill(sink);
        wait_for_backfill(&root);

        let reads = TEST_BACKFILL_INDEX_READS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&index_path)
            .copied()
            .unwrap_or(0);
        assert_eq!(
            reads, 1,
            "cold backfill over {count} sessions must read index.json once, not O(N) times"
        );

        let emitted = emitted.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(emitted.len(), count);
        for i in 0..count {
            let id = format!("s-{i:04}");
            let expected = at(2 + (i % 20) as u32);
            assert_eq!(emitted.get(&id), Some(&expected), "emitted timestamp for {id}");
            assert_eq!(index::get(&id).unwrap().unknown[FIELD], expected);
        }
    }

    #[test]
    fn corrupt_or_missing_sidecar_rebuilds_deterministically_from_jsonl() {
        let _home = super::super::temp_home();
        let root = super::super::root().unwrap();
        let _ = seed_sessions_with_logs(2, |i| if i == 0 { 7 } else { 11 });

        let sink = Arc::new(crate::sink::BroadcastSink::new(16));
        backfill(sink.clone());
        wait_for_backfill(&root);
        assert_eq!(index::get("s-0000").unwrap().unknown[FIELD], at(7));
        assert_eq!(index::get("s-0001").unwrap().unknown[FIELD], at(11));

        // Truncate s-0000's sidecar (simulating power-loss corruption) and delete s-0001's sidecar.
        let p0 = path("s-0000").unwrap();
        let p1 = path("s-0001").unwrap();
        std::fs::write(&p0, b"{\"lastMessageAt\":\"2026-10-07").unwrap();
        std::fs::remove_file(&p1).unwrap();
        CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();

        backfill(sink);
        wait_for_backfill(&root);

        assert_eq!(index::get("s-0000").unwrap().unknown[FIELD], at(7));
        assert_eq!(index::get("s-0000").unwrap().unknown[PRESENCE_FIELD], true);
        assert_eq!(index::get("s-0001").unwrap().unknown[FIELD], at(11));
        assert_eq!(index::get("s-0001").unwrap().unknown[PRESENCE_FIELD], true);
        assert_eq!(read("s-0000").unwrap().last_message_at, Some(at(7)));
        assert_eq!(read("s-0001").unwrap().last_message_at, Some(at(11)));
    }

    #[test]
    fn concurrent_record_and_session_deletion_mid_backfill_stay_consistent() {
        let _home = super::super::temp_home();
        let root = super::super::root().unwrap();
        let count = 120;
        let _ = seed_sessions_with_logs(count, |_| 5);

        // Pre-delete half of the tail sessions concurrently while backfill runs,
        // and record a newer live message on s-0000 and s-0050.
        let emitted = Arc::new(Mutex::new(Vec::<String>::new()));
        let emitted_c = Arc::clone(&emitted);
        let sink = Arc::new(crate::sink::BroadcastSink::new(16));
        sink.listen(
            "session_updated",
            Box::new(move |payload| {
                let entry: SessionEntry = serde_json::from_str(payload).unwrap();
                emitted_c
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(entry.id);
            }),
        );

        backfill(sink);

        // Record newer live messages on two sessions while backfill is running.
        for id in ["s-0000", "s-0050"] {
            let mut live = reply(99, 25);
            live.session_id = id.into();
            let _ = record(&live).unwrap();
        }
        // Delete sessions s-0080..s-0120 mid-backfill.
        index::update(|sessions| {
            sessions.retain(|s| {
                let idx: usize = s.id.strip_prefix("s-").unwrap().parse().unwrap();
                idx < 80
            });
            Ok(())
        })
        .unwrap();

        wait_for_backfill(&root);
        flush();

        // Live messages must never be clobbered or regressed by backfill.
        for id in ["s-0000", "s-0050"] {
            assert_eq!(index::get(id).unwrap().unknown[FIELD], at(25));
            assert_eq!(read(id).unwrap().last_message_at, Some(at(25)));
        }
        // Surviving sessions must all have their exact activity projected.
        for i in 1..80 {
            if i == 50 {
                continue;
            }
            let id = format!("s-{i:04}");
            assert_eq!(index::get(&id).unwrap().unknown[FIELD], at(5));
        }
        // After deletion is visible on disk, another backfill must never emit deleted sessions.
        let after_emitted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let after_c = Arc::clone(&after_emitted);
        let sink2 = Arc::new(crate::sink::BroadcastSink::new(16));
        sink2.listen(
            "session_updated",
            Box::new(move |_| {
                after_c.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }),
        );
        backfill(sink2);
        wait_for_backfill(&root);
        assert_eq!(after_emitted.load(std::sync::atomic::Ordering::Relaxed), 0);
    }

    #[test]
    fn lru_cache_eviction_stays_bounded_and_preserves_dirty_entries() {
        let _home = super::super::temp_home();
        let root = super::super::root().unwrap();
        seed();
        CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();

        // Make "synthetic" dirty (unflushed) and "hot-clean" recently touched.
        record(&prompt(1, 4)).unwrap();
        let hot_path = activity_path(&root, "hot-clean");
        let _ = read_cached(&hot_path).unwrap();

        // Insert MAX_CACHE_ENTRIES + 200 clean entries, touching hot-clean partway through.
        for i in 0..(MAX_CACHE_ENTRIES + 200) {
            if i == MAX_CACHE_ENTRIES / 2 {
                let _ = read_cached(&hot_path).unwrap();
            }
            let _ = read_cached(&activity_path(&root, &format!("lru-{i:05}"))).unwrap();
        }

        let cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert!(
            cache.by_path.len() <= MAX_CACHE_ENTRIES,
            "cache grew past MAX_CACHE_ENTRIES: {}",
            cache.by_path.len()
        );
        assert!(
            cache.by_path.contains_key(&activity_path(&root, "synthetic")),
            "dirty entry must never be evicted before flush"
        );
        assert!(
            !cache.by_path.contains_key(&activity_path(&root, "lru-00000")),
            "oldest clean entry must be evicted first"
        );
        assert!(
            cache.by_path.contains_key(&hot_path),
            "recently touched clean entry must survive LRU eviction"
        );
        drop(cache);
        flush();
    }
}
