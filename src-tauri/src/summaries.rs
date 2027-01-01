//! What a session was last saying, for the agent dashboard.
//!
//! A dashboard card wants three short strings per session: the reader's last
//! prompt, the agent's last reply, and — when the tab is waiting — what it is
//! waiting on. All three live near the end of a tab's log, which is
//! append-only JSONL and can run to megabytes after a long session. So the
//! reader walks the file **backwards** in 64 KB blocks and stops as soon as it
//! has what a card shows; opening the dashboard on fifty sessions then costs
//! about one block per tab rather than fifty whole transcripts.

use std::borrow::Borrow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::hash::Hash;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use anyhow::Result;
use serde::Serialize;
use serde_json::Value;

use crate::store::{self, index};
use crate::store::index::{SessionEntry, TabEntry, TabStatus};

/// How much is pulled from the file per seek. One block holds hundreds of
/// events, so the common case is a single read.
const BLOCK: u64 = 64 * 1024;
/// A log with no user message in its last few megabytes gets no snippet
/// rather than a full scan; nothing on a card is worth reading 100 MB for.
const MAX_SCAN: u64 = 4 * 1024 * 1024;
/// Snippets are drawn on one truncated line, so the wire carries a line's worth.
const SNIPPET_CHARS: usize = 200;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub tab_id: String,
    pub last_prompt: Option<String>,
    pub last_reply: Option<String>,
    /// The pending permission or question, set only for a waiting tab.
    pub waiting_on: Option<String>,
    pub updated_at: String,
}

/// Whole lines from the end of a file, newest first.
///
/// Reads fixed-size blocks backwards in a single pass: bytes from the current
/// block are scanned once, and lines spanning multiple blocks accumulate chunks
/// without quadratic copying or rescanning (P-60).
pub struct TailLines {
    /// None where there is no file yet, and all there is waits to be saved.
    file: Option<fs::File>,
    /// Offset of the earliest byte read; the next block is taken from before it.
    start: u64,
    /// Current block buffer; unread bytes occupy `block[..cursor]`.
    block: Vec<u8>,
    cursor: usize,
    /// Complete earlier-read suffix chunks belonging to a single line spanning
    /// multiple blocks, stored newest-chunk-first (reversed when assembled).
    tail_chunks: Vec<Vec<u8>>,
    scanned: u64,
    max_scan: Option<u64>,
    /// What waits to be saved behind the end of the file, oldest first.
    unsaved: Vec<Arc<str>>,
}

impl TailLines {
    pub fn open(path: &Path) -> io::Result<Self> {
        Self::open_with_limit(path, Some(MAX_SCAN))
    }

    /// Transcript paging uses the same backwards block primitive without the
    /// dashboard's scan cap: an explicit "load earlier" must be able to walk
    /// all the way to the first turn.
    pub fn open_unbounded(path: &Path) -> io::Result<Self> {
        Self::open_with_limit(path, None)
    }

    /// Open for backwards line iteration starting at byte `offset` (clamped to
    /// the file's length) so cursor-based tail paging can seek directly to a
    /// line boundary instead of re-reading from EOF.
    pub fn open_at_offset(path: &Path, offset: u64) -> io::Result<Self> {
        let (file, end, unsaved) = Self::open_end(path)?;
        let start = offset.min(end);
        Ok(Self {
            file,
            start,
            block: Vec::new(),
            cursor: 0,
            tail_chunks: Vec::new(),
            scanned: 0,
            max_scan: None,
            unsaved,
        })
    }

    fn open_end(path: &Path) -> io::Result<(Option<fs::File>, u64, Vec<Arc<str>>)> {
        let (opened, unsaved) = crate::store::unsaved::with(path, || {
            let file = fs::File::open(path)?;
            let end = file.metadata()?.len();
            Ok::<_, io::Error>((file, end))
        });
        match opened {
            Ok((file, end)) => Ok((Some(file), end, unsaved)),
            Err(error) if error.kind() == io::ErrorKind::NotFound && !unsaved.is_empty() => Ok((None, 0, unsaved)),
            Err(error) => Err(error),
        }
    }

    fn open_with_limit(path: &Path, max_scan: Option<u64>) -> io::Result<Self> {
        let (file, start, unsaved) = Self::open_end(path)?;
        Ok(Self {
            file,
            start,
            block: Vec::new(),
            cursor: 0,
            tail_chunks: Vec::new(),
            scanned: 0,
            max_scan,
            unsaved,
        })
    }

    fn assemble_line_parts(head: &[u8], tail_chunks: &mut Vec<Vec<u8>>) -> Option<String> {
        if tail_chunks.is_empty() {
            if head.is_empty() {
                return None;
            }
            return Some(String::from_utf8_lossy(head).into_owned());
        }
        let total = head.len() + tail_chunks.iter().map(Vec::len).sum::<usize>();
        if total == 0 {
            tail_chunks.clear();
            return None;
        }
        let mut combined = Vec::with_capacity(total);
        combined.extend_from_slice(head);
        for chunk in tail_chunks.drain(..).rev() {
            combined.extend_from_slice(&chunk);
        }
        Some(String::from_utf8_lossy(&combined).into_owned())
    }

    /// The next line counting back from the end, or `None` at the start of the
    /// file or once the scan cap is reached. Blank lines are skipped.
    pub fn next_line(&mut self) -> io::Result<Option<String>> {
        if let Some(line) = self.unsaved.pop() {
            return Ok(Some(line.to_string()));
        }
        loop {
            if let Some(i) = self.block[..self.cursor].iter().rposition(|b| *b == b'\n') {
                let end = self.cursor;
                self.cursor = i;
                if let Some(line) = Self::assemble_line_parts(&self.block[i + 1..end], &mut self.tail_chunks) {
                    return Ok(Some(line));
                }
                continue;
            }
            if self.cursor > 0 {
                let mut carry = std::mem::take(&mut self.block);
                carry.truncate(self.cursor);
                self.cursor = 0;
                self.tail_chunks.push(carry);
            }
            if self.start == 0 || self.max_scan.is_some_and(|limit| self.scanned >= limit) {
                if self.tail_chunks.is_empty() {
                    return Ok(None);
                }
                return Ok(Self::assemble_line_parts(&[], &mut self.tail_chunks));
            }
            let remaining = self
                .max_scan
                .map(|limit| limit.saturating_sub(self.scanned))
                .unwrap_or(self.start);
            let take = BLOCK.min(self.start).min(remaining);
            self.start -= take;
            self.block.resize(take as usize, 0);
            if let Some(file) = &mut self.file {
                file.seek(SeekFrom::Start(self.start))?;
                file.read_exact(&mut self.block)?;
            }
            self.cursor = take as usize;
            self.scanned += take;
        }
    }
}

/// Something said, with when it was said. The stamp is what lets lines from
/// different tabs of one session be ordered against each other.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Said {
    pub text: String,
    pub ts: String,
}

/// What a card shows, read from one tab's log.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LogTail {
    pub last_prompt: Option<Said>,
    pub last_reply: Option<Said>,
    pub waiting_on: Option<String>,
}

impl LogTail {
    fn wants_more(&self, waiting: bool) -> bool {
        self.last_prompt.is_none() || self.last_reply.is_none() || (waiting && self.waiting_on.is_none())
    }
}

/// Keep whichever line was said later. Stamps are RFC 3339 in UTC, so they
/// compare as strings; a line with no stamp only wins an empty slot.
fn keep_newer(slot: &mut Option<Said>, found: Option<Said>) {
    if let Some(f) = found {
        if slot.as_ref().is_none_or(|cur| cur.ts <= f.ts) {
            *slot = Some(f);
        }
    }
}

/// O(1) bounded LRU cache backed by an index-linked list so large accounts
/// never suffer O(N) eviction scans or unbounded memory growth.
struct LruNode<K, V> {
    key: K,
    value: V,
    prev: Option<usize>,
    next: Option<usize>,
}

struct LruCache<K, V> {
    cap: usize,
    map: HashMap<K, usize>,
    nodes: Vec<Option<LruNode<K, V>>>,
    free: Vec<usize>,
    head: Option<usize>,
    tail: Option<usize>,
}

impl<K: Eq + Hash + Clone, V> LruCache<K, V> {
    fn new(cap: usize) -> Self {
        Self {
            cap,
            map: HashMap::new(),
            nodes: Vec::new(),
            free: Vec::new(),
            head: None,
            tail: None,
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.map.len()
    }

    fn detach(&mut self, idx: usize) {
        let (prev, next) = {
            let node = self.nodes[idx].as_mut().expect("lru node present");
            (node.prev.take(), node.next.take())
        };
        if let Some(p) = prev {
            self.nodes[p].as_mut().expect("lru prev present").next = next;
        } else {
            self.head = next;
        }
        if let Some(n) = next {
            self.nodes[n].as_mut().expect("lru next present").prev = prev;
        } else {
            self.tail = prev;
        }
    }

    fn push_front(&mut self, idx: usize) {
        let old_head = self.head;
        {
            let node = self.nodes[idx].as_mut().expect("lru node present");
            node.prev = None;
            node.next = old_head;
        }
        if let Some(h) = old_head {
            self.nodes[h].as_mut().expect("lru head present").prev = Some(idx);
        } else {
            self.tail = Some(idx);
        }
        self.head = Some(idx);
    }

    fn move_to_front(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        self.detach(idx);
        self.push_front(idx);
    }

    fn get_mut<Q>(&mut self, key: &Q) -> Option<&mut V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let &idx = self.map.get(key)?;
        self.move_to_front(idx);
        self.nodes[idx].as_mut().map(|node| &mut node.value)
    }

    fn insert(&mut self, key: K, value: V) {
        if self.cap == 0 {
            return;
        }
        if let Some(&idx) = self.map.get(&key) {
            if let Some(node) = self.nodes[idx].as_mut() {
                node.value = value;
            }
            self.move_to_front(idx);
            return;
        }
        if self.map.len() >= self.cap {
            if let Some(oldest) = self.tail {
                self.detach(oldest);
                if let Some(evicted) = self.nodes[oldest].take() {
                    self.map.remove(&evicted.key);
                }
                self.free.push(oldest);
            }
        }
        let node = LruNode {
            key: key.clone(),
            value,
            prev: None,
            next: None,
        };
        let idx = if let Some(slot) = self.free.pop() {
            self.nodes[slot] = Some(node);
            slot
        } else {
            let slot = self.nodes.len();
            self.nodes.push(Some(node));
            slot
        };
        self.map.insert(key, idx);
        self.push_front(idx);
    }

    fn remove<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let idx = self.map.remove(key)?;
        self.detach(idx);
        let removed = self.nodes[idx].take()?;
        self.free.push(idx);
        Some(removed.value)
    }
}

/// Maximum number of tab tail summaries retained in memory. Each entry stores
/// only tiny truncated snippet strings (never raw 4 MiB buffers), so 4,096
/// entries stay under a few megabytes while covering large accounts without
/// LRU thrashing.
const MAX_TAIL_READS: usize = 4096;

struct CachedTail {
    stamp: store::FileStamp,
    /// True when `tail.waiting_on` was evaluated for this stamp.
    with_waiting: bool,
    tail: LogTail,
}

static TAIL_CACHE: LazyLock<Mutex<LruCache<PathBuf, CachedTail>>> =
    LazyLock::new(|| Mutex::new(LruCache::new(MAX_TAIL_READS)));

#[cfg(test)]
thread_local! {
    static TEST_TAIL_DISK_READS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Read the tail of `path`. `waiting` says whether the tab is parked on an
/// ask; when it is not, the ask bookkeeping is skipped entirely.
///
/// Results are cached per `(path, FileStamp)` so unchanged logs never re-open
/// or re-scan up to 4 MiB from disk on repeated dashboard or phone polls.
pub fn read_log_tail(path: &Path, waiting: bool) -> LogTail {
    // The newest are not in the file, whose stamp says nothing of them.
    if store::unsaved::waiting(path).is_some() {
        return read_log_tail_uncached(path, waiting).0;
    }
    let stamp_before = match store::file_stamp(path) {
        Ok(Some(stamp)) => stamp,
        Ok(None) => {
            TAIL_CACHE
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(path);
            return LogTail::default();
        }
        Err(_) => return read_log_tail_uncached(path, waiting).0,
    };
    {
        let mut cache = TAIL_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = cache.get_mut(path) {
            if entry.stamp == stamp_before {
                if !waiting {
                    return LogTail {
                        last_prompt: entry.tail.last_prompt.clone(),
                        last_reply: entry.tail.last_reply.clone(),
                        waiting_on: None,
                    };
                }
                if entry.with_waiting {
                    return entry.tail.clone();
                }
            }
        }
    }
    let (tail, cacheable) = read_log_tail_uncached(path, waiting);
    if cacheable && store::unsaved::waiting(path).is_none() && store::file_stamp(path).ok().flatten() == Some(stamp_before) {
        TAIL_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                path.to_path_buf(),
                CachedTail {
                    stamp: stamp_before,
                    with_waiting: waiting,
                    tail: tail.clone(),
                },
            );
    }
    tail
}

fn read_log_tail_uncached(path: &Path, waiting: bool) -> (LogTail, bool) {
    #[cfg(test)]
    TEST_TAIL_DISK_READS.with(|reads| reads.set(reads.get() + 1));
    let mut out = LogTail::default();
    let mut tail = match TailLines::open(path) {
        Ok(t) => t,
        Err(e) => {
            if e.kind() != io::ErrorKind::NotFound {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("log");
                log::warn!("summary tail {name}: {e}");
            }
            return (out, false);
        }
    };
    // Asks are closed by a `permission_decided` carrying their request id, and
    // that decision is written after the ask, so walking backwards means every
    // answered id is already known by the time its request comes past.
    let mut decided: HashSet<String> = HashSet::new();
    let mut recovery_seen = false;
    let mut cacheable = true;
    while out.wants_more(waiting) {
        let line = match tail.next_line() {
            Ok(Some(l)) => l,
            Ok(None) => break,
            Err(e) => {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("log");
                log::warn!("summary tail {name}: {e}");
                cacheable = false;
                break;
            }
        };
        // Fast prefilter before full JSON Value parsing: skips large tool outputs,
        // usage updates, and reasoning events that cannot affect dashboard summaries.
        let relevant = line.contains("\"user_message\"")
            || line.contains("\"assistant_text\"")
            || (waiting
                && (line.contains("\"recovery\"")
                    || line.contains("\"permission_decided\"")
                    || line.contains("\"permission_requested\"")
                    || line.contains("\"questions_asked\"")));
        if !relevant {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        // Subagent chatter is not what the session said to the reader.
        if v.get("subagent").is_some_and(|s| !s.is_null()) {
            continue;
        }
        let Some(payload) = v.get("payload") else { continue };
        let ts = || v.get("ts").and_then(Value::as_str).unwrap_or_default().to_string();
        match payload.get("type").and_then(Value::as_str).unwrap_or_default() {
            "user_message" if out.last_prompt.is_none() => {
                out.last_prompt = said(payload.get("text").and_then(Value::as_str).unwrap_or_default(), ts());
            }
            "assistant_text" if out.last_reply.is_none() => {
                out.last_reply = said(payload.get("text").and_then(Value::as_str).unwrap_or_default(), ts());
            }
            "recovery" if waiting && !recovery_seen => {
                recovery_seen = true;
                if out.waiting_on.is_none() {
                    if let Ok(kind) = serde_json::from_value::<crate::recovery::RecoveryKind>(payload["kind"].clone()) {
                        out.waiting_on = Some(kind.message().into());
                    }
                }
            }
            "permission_decided" if waiting => {
                if let Some(id) = payload.get("requestId").and_then(Value::as_str) {
                    decided.insert(id.to_string());
                }
            }
            kind @ ("permission_requested" | "questions_asked") if waiting && out.waiting_on.is_none() => {
                let id = payload.get("requestId").and_then(Value::as_str).unwrap_or_default();
                if !decided.contains(id) {
                    out.waiting_on = if kind == "permission_requested" { permission_title(payload) } else { question_title(payload) };
                }
            }
            _ => {}
        }
    }
    (out, cacheable)
}

/// A permission summary never includes commands, provider titles or paths.
fn permission_title(payload: &Value) -> Option<String> {
    let action = match payload["toolName"].as_str().unwrap_or_default() {
        "Bash" | "shell" => "run a command",
        "Read" => "read a file",
        "Edit" | "MultiEdit" | "Write" | "apply_patch" => "change files",
        "WebFetch" | "WebSearch" => "access the web",
        _ => "use a tool",
    };
    Some(format!("Permission to {action}"))
}

/// The card line for a question form: its header, else the first question.
fn question_title(payload: &Value) -> Option<String> {
    let first = payload.get("questions").and_then(Value::as_array).and_then(|q| q.first())?;
    first
        .get("question")
        .and_then(Value::as_str)
        .and_then(snippet)
        .or_else(|| first.get("header").and_then(Value::as_str).and_then(snippet))
}

fn said(text: &str, ts: String) -> Option<Said> {
    snippet(text).map(|text| Said { text, ts })
}

/// One line's worth of text: whitespace collapsed, capped, empty means none.
fn snippet(text: &str) -> Option<String> {
    let mut out = String::new();
    let mut chars = 0usize;
    for word in text.split_whitespace() {
        if chars >= SNIPPET_CHARS {
            out.push('…');
            return Some(out);
        }
        if !out.is_empty() {
            out.push(' ');
            chars += 1;
        }
        for c in word.chars() {
            if chars >= SNIPPET_CHARS {
                out.push('…');
                return Some(out);
            }
            out.push(c);
            chars += 1;
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// The tab a card speaks for: whichever one explains the session's status, so
/// a waiting tab's question is never hidden behind a quiet active tab.
fn card_tab(s: &SessionEntry) -> Option<&TabEntry> {
    let by_status = |want: TabStatus| s.tabs.iter().find(|t| t.status == want);
    by_status(TabStatus::Waiting)
        .or_else(|| by_status(TabStatus::InProgress))
        .or_else(|| s.active_tab.as_ref().and_then(|id| s.tab(id)))
        .or_else(|| s.tabs.iter().max_by(|a, b| a.modified.cmp(&b.modified)))
}

/// The name each tab goes by once one has been made for it, by tab id, for
/// a list that shows a session's tabs (the phone's). A tab the reader named
/// is left out: its own title stands. So is one nothing has been made for
/// yet, which goes by its own title, the first words of its first request.
///
/// A session of one tab is named for that tab, so the tab takes the
/// session's title, as `session_ops::adopt_agent_title` gives it on the Mac
/// once the agent has titled the conversation. A tab beside others takes the
/// name the Mac makes for a session (`session_names::chosen_name`): from
/// the conversation it holds now, a ticket named in its first request, else
/// the title its agent gave it, else the request's first clause.
pub fn generated_tab_titles(session: &SessionEntry) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let [tab] = session.tabs.as_slice() {
        let title = session.title.trim();
        if !tab.follow.title_pinned && !crate::session_ops::is_placeholder_title(session) {
            out.insert(tab.id.clone(), title.to_string());
        }
        return out;
    }
    let Ok(root) = store::root() else {
        return out;
    };
    for tab in session.tabs.iter().filter(|tab| !tab.follow.title_pinned) {
        let first = store::log_path_for_tab(&root, &session.id, tab)
            .ok()
            .and_then(|path| cached_first_request(&path, tab.follow.conversation.as_deref()))
            .unwrap_or_default();
        let agent_title = (tab.harness == "claude")
            .then_some(tab.provider_session_id.as_deref())
            .flatten()
            .and_then(|id| crate::agent_data::locate_claude(tab, &session.cwd, id))
            .and_then(|path| cached_agent_title(&path));
        let request = store::conversation_titles::title_request(&first);
        if let Some(title) = crate::session_names::chosen_name(&request, agent_title) {
            out.insert(tab.id.clone(), title);
        }
    }
    out
}

/// A file as it stood when it was read: length, mtime, and (on Unix) inode and
/// ctime, so same-size replacements invalidate cleanly.
type Stamp = store::FileStamp;

fn stamp(path: &Path) -> Option<Stamp> {
    store::file_stamp(path).ok().flatten()
}

/// Sized for accounts with thousands of tabs without hitting the old 512-entry
/// LRU thrashing cliff while keeping memory bounded to small title strings.
const MAX_NAME_READS: usize = 4096;

/// What was read for each tab's name, kept for the next list: the phone asks
/// for one on every change, and reading each transcript's tail again would
/// cost megabytes a time for names that seldom change. Bounded with O(1) LRU
/// eviction so prompt strings are never retained unboundedly (P-60).
type NameRequestKey = (PathBuf, Option<String>);
type NameRequestEntry = Result<String, Stamp>;

struct NameReads {
    /// By log and conversation: `first_request` or negative-cached `Stamp`.
    requests: LruCache<NameRequestKey, NameRequestEntry>,
    /// By transcript: `(stamp, ai_title)`.
    titles: LruCache<PathBuf, (Stamp, Option<String>)>,
}

impl Default for NameReads {
    fn default() -> Self {
        Self {
            requests: LruCache::new(MAX_NAME_READS),
            titles: LruCache::new(MAX_NAME_READS),
        }
    }
}

impl NameReads {
    fn insert_request(&mut self, key: NameRequestKey, value: NameRequestEntry) {
        self.requests.insert(key, value);
    }

    fn insert_title(&mut self, key: PathBuf, stamp: Stamp, title: Option<String>) {
        self.titles.insert(key, (stamp, title));
    }
}

static NAME_READS: LazyLock<Mutex<NameReads>> = LazyLock::new(Default::default);

/// [`first_request`], read once a conversation has one, and otherwise again
/// only when its log has grown.
fn cached_first_request(path: &Path, conversation: Option<&str>) -> Option<String> {
    // Nothing found is not remembered by a file that does not change while the request waits to be saved.
    if store::unsaved::waiting(path).is_some() {
        return first_request(path, conversation);
    }
    let key = (path.to_path_buf(), conversation.map(String::from));
    let now = stamp(path)?;
    {
        let mut cache = NAME_READS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = cache.requests.get_mut(&key) {
            match entry {
                Ok(found) => return Some(found.clone()),
                Err(seen) if *seen == now => return None,
                Err(_) => {}
            }
        }
    }
    let found = first_request(path, conversation);
    if found.is_some() || stamp(path) == Some(now) {
        NAME_READS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert_request(key, found.clone().ok_or(now));
    }
    found
}

/// The title Claude gave a conversation, read again only when its transcript has changed.
fn cached_agent_title(path: &Path) -> Option<String> {
    let now = stamp(path)?;
    {
        let mut cache = NAME_READS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((seen, title)) = cache.titles.get_mut(path) {
            if *seen == now {
                return title.clone();
            }
        }
    }
    let title = crate::harness::claude::transcript::ai_title(path);
    if stamp(path) == Some(now) {
        NAME_READS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert_title(path.to_path_buf(), now, title.clone());
    }
    title
}

/// The first top-level request of the conversation a tab holds now, read
/// forwards: `conversation` is its marker in the log, absent for the one the
/// tab began with. This runs on every list the phone asks for, so only the
/// head of a log is read: a conversation that begins further in than that
/// gets no name here, and its tab keeps its own title.
fn first_request(path: &Path, conversation: Option<&str>) -> Option<String> {
    let mut under: Option<String> = None;
    for line in crate::store::log_lines(path, MAX_SCAN).ok()? {
        if !line.contains(r#""type":"user_message""#) && !line.contains(r#""type":"conversation""#) {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
        if event.get("subagent").is_some_and(|value| !value.is_null()) {
            continue;
        }
        let payload = &event["payload"];
        if payload["type"] == "conversation" {
            under = payload["id"].as_str().map(String::from);
        } else if under.as_deref() == conversation && payload["type"] == "user_message" {
            if let Some(text) = payload["text"].as_str().filter(|text| !text.trim().is_empty()) {
                return Some(text.to_string());
            }
        }
    }
    None
}

fn collect_iter<'a>(sessions: impl Iterator<Item = &'a SessionEntry>) -> Result<Vec<SessionSummary>> {
    let root = store::root()?;
    let mut out = Vec::new();
    for s in sessions {
        let Some(card) = card_tab(s) else { continue };
        // Every tab is tailed, not only the one the card speaks for. A session
        // often holds an older tab with the whole conversation beside a newer
        // one barely started, and the card should show what was last said
        // wherever it was said. Each tail stops as soon as it has its lines, and
        // unchanged logs hit the FileStamp tail cache with zero disk reads.
        let mut merged = LogTail::default();
        for tab in &s.tabs {
            let path = store::log_path_for_tab(&root, &s.id, tab)?;
            let tail = read_log_tail(&path, tab.status == TabStatus::Waiting);
            keep_newer(&mut merged.last_prompt, tail.last_prompt);
            keep_newer(&mut merged.last_reply, tail.last_reply);
            // Only a waiting tab yields one, and a session shows the first.
            if merged.waiting_on.is_none() {
                let by_restart = tab.cut_off_by_restart() && tail.waiting_on.as_deref() == Some(crate::recovery::RecoveryKind::Disconnected.message());
                merged.waiting_on = if by_restart { Some(crate::recovery::CUT_OFF_BY_RESTART.into()) } else { tail.waiting_on };
            }
        }
        out.push(SessionSummary {
            session_id: s.id.clone(),
            tab_id: card.id.clone(),
            last_prompt: merged.last_prompt.map(|l| l.text),
            last_reply: merged.last_reply.map(|l| l.text),
            waiting_on: merged.waiting_on,
            updated_at: if card.modified.is_empty() { s.modified.clone() } else { card.modified.clone() },
        });
    }
    Ok(out)
}

/// Summaries for the given already-loaded sessions, avoiding a redundant index
/// reload and skipping archived or unrequested sessions completely.
pub fn collect_for_sessions(sessions: &[SessionEntry]) -> Result<Vec<SessionSummary>> {
    collect_iter(sessions.iter())
}

/// Summaries for the given sessions, or for every session when `None`.
pub fn collect(session_ids: Option<Vec<String>>) -> Result<Vec<SessionSummary>> {
    let sessions = index::stored()?;
    match session_ids {
        None => collect_iter(sessions.iter()),
        Some(ids) => {
            let wanted: HashSet<String> = ids.into_iter().collect();
            collect_iter(sessions.iter().filter(|s| wanted.contains(&s.id)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, lines: &[String]) {
        fs::write(path, format!("{}\n", lines.join("\n"))).unwrap();
    }

    #[test]
    fn tail_reader_walks_a_file_backwards_across_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        // 500 lines of ~300 bytes is several 64 KB blocks, so this exercises
        // the join of a line split across a block boundary.
        let lines: Vec<String> = (1..=500).map(|i| format!("{i} {}", "x".repeat(300))).collect();
        write(&p, &lines);
        let mut tail = TailLines::open(&p).unwrap();
        let mut seen = Vec::new();
        while let Some(l) = tail.next_line().unwrap() {
            seen.push(l);
        }
        assert_eq!(seen.len(), 500);
        assert_eq!(seen[0], lines[499]);
        assert_eq!(seen[499], lines[0]);
        assert!(tail.next_line().unwrap().is_none());
    }

    #[test]
    fn tail_reader_handles_no_trailing_newline_and_blank_lines() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        fs::write(&p, "first\n\n\nlast").unwrap();
        let mut tail = TailLines::open(&p).unwrap();
        assert_eq!(tail.next_line().unwrap().as_deref(), Some("last"));
        assert_eq!(tail.next_line().unwrap().as_deref(), Some("first"));
        assert!(tail.next_line().unwrap().is_none());
    }

    #[test]
    fn missing_file_reads_as_nothing() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_log_tail(&dir.path().join("gone.jsonl"), true), LogTail::default());
    }

    fn event_at(ts: &str, payload: serde_json::Value) -> String {
        serde_json::json!({ "id": "e", "sessionId": "s", "tabId": "t", "harness": "claude", "seq": 1, "ts": ts, "payload": payload }).to_string()
    }

    fn event(payload: serde_json::Value) -> String {
        event_at("2026-01-01T00:00:00.000Z", payload)
    }

    fn text(said: &Option<Said>) -> Option<&str> {
        said.as_ref().map(|s| s.text.as_str())
    }

    #[test]
    fn tail_takes_the_last_prompt_and_reply_and_ignores_subagents() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        let mut sub = serde_json::from_str::<Value>(&event(serde_json::json!({"type": "assistant_text", "text": "from a subagent"}))).unwrap();
        sub["subagent"] = serde_json::json!({ "id": "a1" });
        write(
            &p,
            &[
                event(serde_json::json!({"type": "user_message", "text": "first ask"})),
                event(serde_json::json!({"type": "assistant_text", "text": "first answer"})),
                event(serde_json::json!({"type": "user_message", "text": "  now   fix\nthe  build  "})),
                sub.to_string(),
                event(serde_json::json!({"type": "assistant_text", "text": "Fixed the build."})),
                event(serde_json::json!({"type": "turn_completed", "status": "ok"})),
            ],
        );
        let tail = read_log_tail(&p, false);
        assert_eq!(text(&tail.last_prompt), Some("now fix the build"));
        assert_eq!(text(&tail.last_reply), Some("Fixed the build."));
        assert!(tail.waiting_on.is_none());
    }

    #[test]
    fn long_replies_are_capped() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        write(
            &p,
            &[
                event(serde_json::json!({"type": "user_message", "text": "go"})),
                event(serde_json::json!({"type": "assistant_text", "text": "word ".repeat(200)})),
            ],
        );
        let reply = read_log_tail(&p, false).last_reply.unwrap().text;
        assert_eq!(reply.chars().count(), SNIPPET_CHARS + 1); // the cap plus its ellipsis
        assert!(reply.ends_with('…'));
    }

    #[test]
    fn waiting_on_is_the_newest_unanswered_ask() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        write(
            &p,
            &[
                event(serde_json::json!({"type": "user_message", "text": "go"})),
                event(serde_json::json!({"type": "permission_requested", "requestId": "r1", "toolUseId": "u1", "toolName": "Bash", "input": {}, "title": "Run the tests", "options": []})),
                event(serde_json::json!({"type": "permission_decided", "requestId": "r1", "allowed": true, "label": "Allow"})),
                event(serde_json::json!({"type": "assistant_text", "text": "Tests pass."})),
                event(serde_json::json!({"type": "questions_asked", "requestId": "r2", "toolUseId": "u2", "questions": [{"question": "Which database?", "options": []}]})),
            ],
        );
        let tail = read_log_tail(&p, true);
        assert_eq!(tail.waiting_on.as_deref(), Some("Which database?"));
        // An answered ask is not what anyone is waiting on.
        assert_eq!(read_log_tail(&p, true).waiting_on.as_deref(), Some("Which database?"));
        // And when the tab is not waiting the asks are not read at all.
        assert!(read_log_tail(&p, false).waiting_on.is_none());
    }

    #[test]
    fn an_answered_ask_leaves_nothing_pending() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        write(
            &p,
            &[
                event(serde_json::json!({"type": "user_message", "text": "go"})),
                event(serde_json::json!({"type": "permission_requested", "requestId": "r1", "toolUseId": "u1", "toolName": "Bash", "input": {}, "options": []})),
                event(serde_json::json!({"type": "permission_decided", "requestId": "r1", "allowed": true, "label": "Allow"})),
            ],
        );
        assert!(read_log_tail(&p, true).waiting_on.is_none());
    }

    #[test]
    fn permission_summaries_describe_the_action_without_provider_details() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        write(
            &p,
            &[event(serde_json::json!({"type": "permission_requested", "requestId": "r1", "toolUseId": "u1", "toolName": "Bash", "input": {}, "options": []}))],
        );
        assert_eq!(read_log_tail(&p, true).waiting_on.as_deref(), Some("Permission to run a command"));
    }

    #[test]
    fn recovery_summary_uses_safe_messages_and_respects_clear_events() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        write(&p, &[event(serde_json::json!({"type": "recovery", "kind": "capacity"}))]);
        assert_eq!(read_log_tail(&p, true).waiting_on.as_deref(), Some(crate::recovery::RecoveryKind::Capacity.message()));
        write(&p, &[
            event(serde_json::json!({"type": "recovery", "kind": "capacity"})),
            event(serde_json::json!({"type": "recovery", "kind": null})),
        ]);
        assert!(read_log_tail(&p, true).waiting_on.is_none());
        assert!(read_log_tail(&p, false).waiting_on.is_none());
    }

    fn a_tab(id: &str, status: TabStatus) -> TabEntry {
        TabEntry { marked_unread: false, transport: Default::default(),
            id: id.into(),
            harness: "claude".into(),
            title: None,
            model: String::new(),
            effort: None, requested_model: None, requested_effort: None, requested_permission_mode: None, request_privacy: Default::default(),
            permission_mode: "auto".into(),
            provider_session_id: None,
            status,
            created: index::now(),
            modified: index::now(),
            context_used: None,
            context_max: None,
            fork_from: None, continuation: None, parked: false, usage: None,
            follow: Default::default(),
            unknown: Default::default(),
        }
    }

    /// The first tab is the active one, as a session's own tab strip has it.
    fn a_session(id: &str, tabs: Vec<TabEntry>) -> SessionEntry {
        SessionEntry {
            auto_pr: Default::default(),
            id: id.into(),
            kind: crate::store::index::SessionKind::Project,
            project_path: "/p".into(),
            cwd: "/p".into(),
            worktree_name: None,
            branch: None,
            base_ref: None,
            worktree_base: None,
            worktree_removed: false,
            removed_workspace: None,
            issue: None,
            issue_work: Default::default(),
            automation: None,
            title: "t".into(),
            created: index::now(),
            modified: index::now(),
            archived: false,
            archive: Default::default(),
            pinned: false,
            manual_status: Default::default(), set_aside: None,
            active_tab: tabs.first().map(|t| t.id.clone()),
            link: None,
            parent: None,
            tabs,
            unknown: Default::default(),
        }
    }

    const WORKER_PROMPT: &str = "You are a worker in a run led by another session. Fix the login timeout in the auth module, then report.";

    #[test]
    fn a_lone_tab_takes_its_sessions_title_unless_the_reader_named_it() {
        let mut tab = a_tab("only", TabStatus::Idle);
        tab.title = Some("You are a worker in a run led".into());
        let mut session = a_session("s1", vec![tab]);
        session.title = "Tabs show the generated title".into();
        assert_eq!(generated_tab_titles(&session).get("only").map(String::as_str), Some("Tabs show the generated title"));

        session.title = "New session".into();
        assert!(generated_tab_titles(&session).is_empty(), "a placeholder is no title");

        session.unknown.insert("bot".into(), serde_json::json!({"id": "b1", "home": false}));
        session.title = "Chat with Tony Stark".into();
        assert!(generated_tab_titles(&session).is_empty(), "a bot chat placeholder is no title");

        session.title = "Hand-off from Tony Stark: Check the runner".into();
        assert_eq!(generated_tab_titles(&session).get("only").map(String::as_str), Some("Hand-off from Tony Stark: Check the runner"));

        session.unknown.insert("bot".into(), serde_json::json!({"id": "b1", "home": true}));
        session.title = "Home chat".into();
        assert_eq!(generated_tab_titles(&session).get("only").map(String::as_str), Some("Home chat"));

        session.unknown.clear();
        session.title = "Tabs show the generated title".into();
        session.tabs[0].follow.title_pinned = true;
        session.tabs[0].title = Some("Mine".into());
        assert!(generated_tab_titles(&session).is_empty(), "the reader's own title stands");
    }

    #[test]
    fn tabs_beside_others_are_named_from_the_conversation_they_hold() {
        let _home = store::temp_home();
        let mut worker = a_tab("worker", TabStatus::Idle);
        worker.harness = "codex".into();
        worker.title = Some("You are a worker in a run led".into());
        let mut moved = a_tab("moved", TabStatus::Idle);
        moved.harness = "codex".into();
        moved.follow.conversation = Some("c2".into());
        let mut named = a_tab("named", TabStatus::Idle);
        named.follow.title_pinned = true;
        named.title = Some("Reviewer".into());
        let quiet = a_tab("quiet", TabStatus::Idle);
        let session = a_session("s1", vec![worker, moved, named, quiet]);
        write(&store::log_path("s1", "worker").unwrap(), &[
            event(serde_json::json!({"type": "user_message", "text": WORKER_PROMPT})),
            event(serde_json::json!({"type": "user_message", "text": "Now implement PRO-9: something else entirely. Do it today."})),
        ]);
        write(&store::log_path("s1", "moved").unwrap(), &[
            event(serde_json::json!({"type": "user_message", "text": "Implement PRO-1: the first thing. Then report back to me."})),
            event(serde_json::json!({"type": "conversation", "id": "c2"})),
            event(serde_json::json!({"type": "user_message", "text": "Implement PRO-123: short generated names. Read the code first and then change it."})),
        ]);
        write(&store::log_path("s1", "named").unwrap(), &[event(serde_json::json!({"type": "user_message", "text": WORKER_PROMPT}))]);

        let titles = generated_tab_titles(&session);
        assert_eq!(titles.get("worker").map(String::as_str), crate::session_names::generated_name(WORKER_PROMPT).as_deref());
        assert!(!titles["worker"].starts_with("You are"), "the role preamble is not the name: {}", titles["worker"]);
        assert_eq!(titles.get("moved").map(String::as_str), Some("PRO-123 Short generated names"));
        assert!(!titles.contains_key("named"));
        assert!(!titles.contains_key("quiet"), "nothing said yet, nothing made");
    }

    #[test]
    fn name_reads_are_kept_until_the_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("tab.jsonl");
        write(&log, &[event(serde_json::json!({"type": "assistant_message", "text": "Hello"}))]);
        assert_eq!(cached_first_request(&log, None), None, "nothing asked yet");
        // The log grew: it is read again, and the request found.
        write(&log, &[
            event(serde_json::json!({"type": "assistant_message", "text": "Hello"})),
            event(serde_json::json!({"type": "user_message", "text": WORKER_PROMPT})),
        ]);
        assert_eq!(cached_first_request(&log, None).as_deref(), Some(WORKER_PROMPT));
        // Once found, a conversation's first request is never read again.
        fs::remove_file(&log).unwrap();
        write(&log, &[event(serde_json::json!({"type": "user_message", "text": "Something else, much later on. And more."}))]);
        assert_eq!(cached_first_request(&log, None).as_deref(), Some(WORKER_PROMPT));
        // Another conversation in the same log is its own read.
        assert_eq!(cached_first_request(&log, Some("c2")), None);

        let transcript = dir.path().join("claude.jsonl");
        assert_eq!(cached_agent_title(&transcript), None, "no transcript yet");
        let title = |text: &str| serde_json::json!({"type": "ai-title", "aiTitle": text}).to_string();
        write(&transcript, &[title("Fix the login")]);
        assert_eq!(cached_agent_title(&transcript).as_deref(), Some("Fix the login"));
        // The agent titled it again as the talk moved on.
        write(&transcript, &[title("Fix the login"), title("Fix the login timeout")]);
        assert_eq!(cached_agent_title(&transcript).as_deref(), Some("Fix the login timeout"));
    }

    #[test]
    fn collect_picks_the_waiting_tab_and_skips_unasked_sessions() {
        let _home = store::temp_home();
        let s = a_session("s1", vec![a_tab("t1", TabStatus::Idle), a_tab("t2", TabStatus::Waiting)]);
        let mut other = s.clone();
        other.id = "s2".into();
        index::save(&[s, other]).unwrap();
        write(
            &store::log_path("s1", "t2").unwrap(),
            &[event(serde_json::json!({"type": "permission_requested", "requestId": "r1", "toolUseId": "u1", "toolName": "Bash", "input": {}, "title": "Delete the branch", "options": []}))],
        );

        let all = collect(None).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].tab_id, "t2");
        assert_eq!(all[0].waiting_on.as_deref(), Some("Permission to run a command"));

        let one = collect(Some(vec!["s2".into()])).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].session_id, "s2");
        assert!(one[0].waiting_on.is_none());
    }

    #[test]
    fn a_quiet_active_tab_borrows_the_text_from_the_tab_that_spoke() {
        let _home = store::temp_home();
        // The real shape this fixes: a new active tab holding two bookkeeping
        // lines beside an older tab that holds the whole conversation.
        index::save(&[a_session("s1", vec![a_tab("new", TabStatus::Idle), a_tab("old", TabStatus::Idle)])]).unwrap();
        write(
            &store::log_path("s1", "new").unwrap(),
            &[
                event_at("2026-03-02T00:00:00.000Z", serde_json::json!({"type": "settings_changed", "model": "opus"})),
                event_at("2026-03-02T00:00:01.000Z", serde_json::json!({"type": "status", "text": "ready"})),
            ],
        );
        write(
            &store::log_path("s1", "old").unwrap(),
            &[
                event_at("2026-03-01T00:00:00.000Z", serde_json::json!({"type": "user_message", "text": "ship the parser"})),
                event_at("2026-03-01T00:00:05.000Z", serde_json::json!({"type": "assistant_text", "text": "Parser shipped."})),
            ],
        );

        let out = collect(None).unwrap();
        assert_eq!(out[0].tab_id, "new"); // the card still speaks for the active tab
        assert_eq!(out[0].last_prompt.as_deref(), Some("ship the parser"));
        assert_eq!(out[0].last_reply.as_deref(), Some("Parser shipped."));
    }

    #[test]
    fn the_newer_line_wins_when_both_tabs_spoke() {
        let _home = store::temp_home();
        index::save(&[a_session("s1", vec![a_tab("t1", TabStatus::Idle), a_tab("t2", TabStatus::Idle)])]).unwrap();
        write(
            &store::log_path("s1", "t1").unwrap(),
            &[
                event_at("2026-03-01T00:00:00.000Z", serde_json::json!({"type": "user_message", "text": "older ask"})),
                event_at("2026-03-01T00:00:01.000Z", serde_json::json!({"type": "assistant_text", "text": "older answer"})),
            ],
        );
        write(
            &store::log_path("s1", "t2").unwrap(),
            &[
                event_at("2026-03-03T00:00:00.000Z", serde_json::json!({"type": "user_message", "text": "newer ask"})),
                event_at("2026-03-03T00:00:01.000Z", serde_json::json!({"type": "assistant_text", "text": "newer answer"})),
            ],
        );

        let out = collect(None).unwrap();
        assert_eq!(out[0].last_prompt.as_deref(), Some("newer ask"));
        assert_eq!(out[0].last_reply.as_deref(), Some("newer answer"));
    }

    #[test]
    fn tail_lines_reads_multi_block_single_line_linearly_and_bounds_name_reads_p60() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("huge-line.jsonl");
        let big = "a".repeat((BLOCK as usize) * 3 + 123);
        write(&p, &["first".into(), big.clone(), "last".into()]);
        let mut tail = TailLines::open(&p).unwrap();
        assert_eq!(tail.next_line().unwrap().as_deref(), Some("last"));
        assert_eq!(tail.next_line().unwrap().as_deref(), Some(big.as_str()));
        assert_eq!(tail.next_line().unwrap().as_deref(), Some("first"));
        assert!(tail.next_line().unwrap().is_none());

        // LRU cap on NameReads keeps memory bounded.
        let sample_stamp = stamp(&p).unwrap();
        let mut cache = NameReads::default();
        for i in 0..(MAX_NAME_READS + 50) {
            cache.insert_request(
                (PathBuf::from(format!("/tmp/log-{i}.jsonl")), None),
                Ok(format!("prompt {i}")),
            );
            cache.insert_title(
                PathBuf::from(format!("/tmp/tr-{i}.jsonl")),
                sample_stamp,
                Some(format!("title {i}")),
            );
        }
        assert_eq!(cache.requests.len(), MAX_NAME_READS);
        assert_eq!(cache.titles.len(), MAX_NAME_READS);
    }

    fn tail_disk_reads() -> u64 {
        TEST_TAIL_DISK_READS.with(|reads| reads.get())
    }

    fn reset_tail_disk_reads() {
        TEST_TAIL_DISK_READS.with(|reads| reads.set(0));
    }

    #[test]
    fn lru_cache_evicts_least_recently_used_and_handles_updates_and_removals() {
        let mut cache: LruCache<u32, &'static str> = LruCache::new(3);
        cache.insert(1, "a");
        cache.insert(2, "b");
        cache.insert(3, "c");
        // Touch 1 so 2 becomes the oldest.
        assert_eq!(cache.get_mut(&1).copied(), Some("a"));
        cache.insert(4, "d");
        assert_eq!(cache.len(), 3);
        assert!(cache.get_mut(&2).is_none(), "least recently used entry should be evicted");
        assert_eq!(cache.get_mut(&1).copied(), Some("a"));
        assert_eq!(cache.get_mut(&3).copied(), Some("c"));
        assert_eq!(cache.get_mut(&4).copied(), Some("d"));

        // Updating an existing key promotes it without changing length.
        cache.insert(1, "a2");
        assert_eq!(cache.len(), 3);
        assert_eq!(cache.get_mut(&1).copied(), Some("a2"));

        // Removing head, middle, and tail leaves an empty cache and reuses freed slots.
        assert_eq!(cache.remove(&1), Some("a2"));
        assert_eq!(cache.remove(&4), Some("d"));
        assert_eq!(cache.remove(&3), Some("c"));
        assert_eq!(cache.len(), 0);
        cache.insert(9, "z");
        assert_eq!(cache.get_mut(&9).copied(), Some("z"));
    }

    #[test]
    fn tail_cache_reuses_unchanged_logs_and_invalidates_on_append_truncation_and_deletion() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        write(
            &p,
            &[
                event_at("2026-03-01T00:00:00Z", serde_json::json!({"type": "user_message", "text": "hello"})),
                event_at("2026-03-01T00:00:01Z", serde_json::json!({"type": "assistant_text", "text": "first reply"})),
                event_at("2026-03-01T00:00:02Z", serde_json::json!({"type": "questions_asked", "requestId": "q1", "toolUseId": "u1", "questions": [{"question": "Continue?", "options": []}]})),
            ],
        );

        reset_tail_disk_reads();
        let first = read_log_tail(&p, false);
        assert_eq!(text(&first.last_reply), Some("first reply"));
        assert!(first.waiting_on.is_none());
        assert_eq!(tail_disk_reads(), 1);

        // Unchanged non-waiting read hits cache with zero disk reads.
        let second = read_log_tail(&p, false);
        assert_eq!(second, first);
        assert_eq!(tail_disk_reads(), 1);

        // Upgrading to waiting=true scans once, then serves both waiting=true and waiting=false from cache.
        let waiting = read_log_tail(&p, true);
        assert_eq!(waiting.waiting_on.as_deref(), Some("Continue?"));
        assert_eq!(tail_disk_reads(), 2);
        assert_eq!(read_log_tail(&p, true), waiting);
        assert!(read_log_tail(&p, false).waiting_on.is_none());
        assert_eq!(tail_disk_reads(), 2);

        // Appending a new turn invalidates FileStamp immediately.
        let mut f = fs::OpenOptions::new().append(true).open(&p).unwrap();
        writeln!(f, "{}", event_at("2026-03-01T00:00:05Z", serde_json::json!({"type": "assistant_text", "text": "second reply"}))).unwrap();
        drop(f);
        let appended = read_log_tail(&p, false);
        assert_eq!(text(&appended.last_reply), Some("second reply"));
        assert_eq!(tail_disk_reads(), 3);

        // Truncating / replacing with a shorter file invalidates FileStamp.
        write(&p, &[event_at("2026-03-01T00:00:00Z", serde_json::json!({"type": "user_message", "text": "short"}))]);
        let truncated = read_log_tail(&p, false);
        assert_eq!(text(&truncated.last_prompt), Some("short"));
        assert!(truncated.last_reply.is_none());
        assert_eq!(tail_disk_reads(), 4);

        // Deleting the file clears the cached entry without reading disk.
        fs::remove_file(&p).unwrap();
        assert_eq!(read_log_tail(&p, true), LogTail::default());
        assert_eq!(tail_disk_reads(), 4);

        // Directory / unreadable path does not cache an error and degrades to empty.
        assert_eq!(read_log_tail(dir.path(), false), LogTail::default());
    }

    #[test]
    fn tail_and_name_caches_handle_large_accounts_past_512_tabs_and_skip_unrequested() {
        use std::io::Write;

        let _home = store::temp_home();
        let prompt = "Implement PRO-555: keep large accounts fast. Read the code and add tests.";
        let base_lines = [
            event_at("2026-03-01T00:00:00Z", serde_json::json!({"type": "user_message", "text": prompt})),
            event_at("2026-03-01T00:00:01Z", serde_json::json!({"type": "assistant_text", "text": "Done."})),
        ];

        // 300 active 2-tab sessions (600 tabs > old 512 LRU cliff) + 50 archived sessions.
        let mut sessions = Vec::with_capacity(350);
        for i in 0..300 {
            let sid = format!("active-{i:04}");
            let mut t1 = a_tab("t1", TabStatus::Idle);
            t1.harness = "codex".into();
            let mut t2 = a_tab("t2", TabStatus::Idle);
            t2.harness = "codex".into();
            write(&store::log_path(&sid, "t1").unwrap(), &base_lines);
            write(&store::log_path(&sid, "t2").unwrap(), &base_lines);
            sessions.push(a_session(&sid, vec![t1, t2]));
        }
        for i in 0..50 {
            let sid = format!("archived-{i:04}");
            let mut t1 = a_tab("t1", TabStatus::Idle);
            t1.harness = "codex".into();
            let mut s = a_session(&sid, vec![t1]);
            s.archived = true;
            write(&store::log_path(&sid, "t1").unwrap(), &base_lines);
            sessions.push(s);
        }
        index::save(&sessions).unwrap();

        // collect_for_sessions on only active sessions never touches archived logs.
        let active: Vec<SessionEntry> = sessions.iter().filter(|s| !s.archived).cloned().collect();
        reset_tail_disk_reads();
        let active_summaries = collect_for_sessions(&active).unwrap();
        assert_eq!(active_summaries.len(), 300);
        assert_eq!(tail_disk_reads(), 600, "only the 600 active tabs should be read");

        // Second pass across all 600 tabs (> old 512 cliff) performs zero disk reads.
        let repeat = collect_for_sessions(&active).unwrap();
        assert_eq!(repeat.len(), 300);
        assert_eq!(tail_disk_reads(), 600, "all 600 active tabs should stay warm past the old 512 cliff");

        // Appending to one tab triggers exactly one disk read on the next collect.
        let mutated = store::log_path("active-0000", "t1").unwrap();
        let mut f = fs::OpenOptions::new().append(true).open(&mutated).unwrap();
        writeln!(f, "{}", event_at("2026-03-02T00:00:00Z", serde_json::json!({"type": "assistant_text", "text": "Fresh reply"}))).unwrap();
        drop(f);
        let after_append = collect_for_sessions(&active).unwrap();
        assert_eq!(after_append[0].last_reply.as_deref(), Some("Fresh reply"));
        assert_eq!(tail_disk_reads(), 601, "only the single mutated tab should be re-read");

        // NameReads also holds >512 tabs without thrashing.
        for s in &active {
            let titles = generated_tab_titles(s);
            assert_eq!(titles.len(), 2);
        }
    }

    #[test]
    fn concurrent_collect_calls_are_safe_and_observe_appends() {
        use std::io::Write;

        let _home = store::temp_home();
        let s = a_session("s1", vec![a_tab("t1", TabStatus::Idle)]);
        index::save(&[s]).unwrap();
        let log_path = store::log_path("s1", "t1").unwrap();
        write(
            &log_path,
            &[
                event_at("2026-03-01T00:00:00Z", serde_json::json!({"type": "user_message", "text": "start"})),
                event_at("2026-03-01T00:00:01Z", serde_json::json!({"type": "assistant_text", "text": "reply-0"})),
            ],
        );

        let writer_path = log_path.clone();
        let writer = std::thread::spawn(move || {
            for i in 1..=20 {
                let mut f = fs::OpenOptions::new().append(true).open(&writer_path).unwrap();
                writeln!(
                    f,
                    "{}",
                    event_at(
                        &format!("2026-03-01T00:01:{i:02}Z"),
                        serde_json::json!({"type": "assistant_text", "text": format!("reply-{i}")})
                    )
                )
                .unwrap();
            }
        });
        let readers: Vec<_> = (0..4)
            .map(|_| {
                std::thread::spawn(|| {
                    for _ in 0..30 {
                        let res = collect(None).unwrap();
                        assert_eq!(res.len(), 1);
                        assert!(res[0].last_reply.as_deref().is_some_and(|r| r.starts_with("reply-")));
                    }
                })
            })
            .collect();
        writer.join().unwrap();
        for reader in readers {
            reader.join().unwrap();
        }
        let final_res = collect(None).unwrap();
        assert_eq!(final_res[0].last_reply.as_deref(), Some("reply-20"));
    }
}
