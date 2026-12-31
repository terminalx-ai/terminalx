//! Entries of a chat's log that could not be saved: kept in memory, and written in their order as soon as saving works
//! again. Every write to such a log writes them first, and whoever reads the log gets them behind what is on the disk.
//! Besides them the link of a tab to its agent's own conversation: without it the agent starts anew after a restart.

use std::collections::{BTreeMap, VecDeque};
use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};

use super::index;

/// What is kept for one log. Past it the oldest go: a disk that stays full must not fill the memory too.
const MAX_BYTES: usize = 8 * 1024 * 1024;
/// A test says itself when it is tried again.
const TRY_AGAIN_EVERY: Duration = Duration::from_secs(if cfg!(test) { 3600 } else { 5 });

/// A chat at work gets many entries a second. With some kept, not each of them tries the disk again.
const NOT_BEFORE: Duration = Duration::from_secs(1);
/// What is kept goes out in pieces of about this size, each forgotten once it is written: a disk with a little room
/// takes a part, and a long one is not written anew each time it does not fit.
const PIECE_BYTES: usize = 1024 * 1024;

#[derive(Default)]
struct Kept {
    lines: VecDeque<String>,
    bytes: usize,
    waiting: Waiting,
    /// When the disk last refused it.
    refused: Option<Instant>,
}

/// That entries of a log wait to be saved, as a person is told it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Waiting {
    /// The last one could not be saved because the disk is full.
    pub full: bool,
    /// Some of them are gone: there were more than are kept.
    pub cut: bool,
}

struct State {
    logs: BTreeMap<PathBuf, Kept>,
    trying: bool,
}

/// The link of a tab that could not be saved.
#[derive(Clone, PartialEq, Eq)]
struct Link {
    /// What is saved for the tab instead. When that has changed, the link is older than it.
    was: Option<String>,
    id: String,
}

/// By session and tab. Held for a moment only, like [`STATE`]: never while a file is read or written.
static LINKS: Mutex<BTreeMap<(String, String), Link>> = Mutex::new(BTreeMap::new());
static STATE: Mutex<State> = Mutex::new(State { logs: BTreeMap::new(), trying: false });
/// How many logs there are in [`STATE`]: almost always none.
static LOGS: AtomicUsize = AtomicUsize::new(0);
/// One of these is held while a log is written, and while it is read with something kept for it, so that nothing moves
/// from memory to the disk meanwhile. A disk that hangs holds up the logs that share one, not every chat.
static WRITES: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|error| error.into_inner())
}

fn writes(path: &Path) -> MutexGuard<'static, ()> {
    let at = BuildHasherDefault::<DefaultHasher>::default().hash_one(path) as usize % WRITES.len();
    WRITES[at].lock().unwrap_or_else(|error| error.into_inner())
}

fn none() -> bool {
    LOGS.load(Ordering::SeqCst) == 0
}

impl Kept {
    fn push(&mut self, line: String, max: usize) {
        self.bytes += line.len();
        self.lines.push_back(line);
        while self.bytes > max && self.lines.len() > 1 {
            if let Some(oldest) = self.lines.pop_front() {
                self.bytes -= oldest.len();
                self.waiting.cut = true;
            }
        }
    }

    /// The oldest lines, about `max` bytes of them and at least one, and how many they are.
    fn piece(&self, max: usize) -> (String, usize) {
        let (mut piece, mut count) = (String::new(), 0);
        for line in &self.lines {
            if count > 0 {
                if piece.len() + line.len() >= max {
                    break;
                }
                piece.push('\n');
            }
            piece.push_str(line);
            count += 1;
        }
        (piece, count)
    }

    fn written(&mut self, count: usize) {
        self.bytes -= self.lines.drain(..count).map(|line| line.len()).sum::<usize>();
    }
}

impl State {
    fn forget(&mut self, path: &Path) {
        self.logs.remove(path);
        LOGS.store(self.logs.len(), Ordering::SeqCst);
    }

    fn start(&mut self) {
        if !self.trying {
            self.trying = std::thread::Builder::new().name("unsaved-entries".into()).spawn(try_again).is_ok();
        }
    }
}

/// Write what is kept for the log at `path`, oldest first. [`writes`] is held for it, so nothing is added meanwhile.
fn write_kept(path: &Path) -> Result<()> {
    if none() {
        return Ok(());
    }
    loop {
        let Some((piece, count)) = state().logs.get(path).map(|kept| kept.piece(PIECE_BYTES)) else { return Ok(()) };
        let written = super::append_raw(path, &piece, false);
        let mut state = state();
        let Some(kept) = state.logs.get_mut(path) else { return Ok(()) };
        if let Err(error) = written {
            kept.refused = Some(Instant::now());
            return Err(error);
        }
        kept.written(count);
        if kept.lines.is_empty() {
            state.forget(path);
            log::info!("saved what waited for {}", path.display());
            return Ok(());
        }
    }
}

/// Keep `line` too when the disk refused this log a moment ago. Returns whether it did.
fn keep_behind(path: &Path, line: &str) -> bool {
    if none() {
        return false;
    }
    let mut state = state();
    match state.logs.get_mut(path) {
        Some(kept) if kept.refused.is_some_and(|at| at.elapsed() < NOT_BEFORE) => {
            kept.push(line.to_owned(), MAX_BYTES);
            true
        }
        _ => false,
    }
}

/// Add `line` to the log at `path`, behind what is kept for it. When that cannot be saved, neither is this.
pub(super) fn append(path: &Path, line: &str, durable: bool) -> Result<()> {
    let _writes = writes(path);
    write_kept(path)?;
    super::append_raw(path, line, durable)
}

/// [`append`], keeping `line` when that fails, before anybody else can add to the log.
pub(super) fn append_or_keep(path: &Path, line: &str) {
    let _writes = writes(path);
    if keep_behind(path, line) {
        return;
    }
    if let Err(error) = write_kept(path).and_then(|()| super::append_raw(path, line, false)) {
        log::error!("append {}: {error:#}. It is kept and tried again.", path.display());
        // The second is a quota, which a person meets as a full disk.
        let full = error.downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::StorageFull || (cfg!(unix) && error.raw_os_error() == Some(122)));
        keep(path, line, full);
    }
}

/// Write what is kept for the log at `path` now, or say that it cannot be: for whoever takes the file as it is.
pub fn save_log(path: &Path) -> Result<()> {
    if none() {
        return Ok(());
    }
    let _writes = writes(path);
    write_kept(path).context("This chat can't be saved right now")
}

/// Run `read`, which looks at the log at `path`, and return what is kept for it besides, oldest first. Nothing moves
/// from here to the disk meanwhile.
pub fn with<T>(path: &Path, read: impl FnOnce() -> T) -> (T, Vec<String>) {
    if none() {
        return (read(), Vec::new());
    }
    let _writes = writes(path);
    let kept = state().logs.get(path).map(|kept| kept.lines.iter().cloned().collect()).unwrap_or_default();
    (read(), kept)
}

/// Whether entries of the log at `path` wait to be saved.
pub fn waiting(path: &Path) -> Option<Waiting> {
    if none() {
        return None;
    }
    state().logs.get(path).map(|kept| kept.waiting)
}

/// Keep `line`, which could not be added to the log at `path`; `full`, because the disk is.
pub(crate) fn keep(path: &Path, line: &str, full: bool) {
    let mut state = state();
    let kept = state.logs.entry(path.to_path_buf()).or_default();
    kept.waiting.full = full;
    kept.refused = Some(Instant::now());
    kept.push(line.to_owned(), MAX_BYTES);
    LOGS.store(state.logs.len(), Ordering::SeqCst);
    state.start();
}

/// Whether the chat of a log was deleted: the log is surely not there, and the list of chats, which is, does not name
/// it. Any other error is a disk that is away for a while.
fn deleted(path: &Path) -> bool {
    let Ok(root) = super::root() else { return false };
    let there = |path: &Path| path.try_exists().ok();
    if !path.starts_with(&root) || there(path) != Some(false) || there(&root.join("sessions").join("index.json")) != Some(true) {
        return false;
    }
    let name = |path: Option<&Path>| path.and_then(Path::file_name).and_then(|name| name.to_str()).map(str::to_owned);
    let (Some(session), Some(file)) = (name(path.parent()), name(Some(path))) else { return false };
    let tab = file.split('.').next().unwrap_or_default();
    let (Ok(sessions), Ok(tabs)) = (index::load(), index::tab_state()) else { return false };
    !sessions.iter().any(|entry| entry.id == session && entry.tab(tab).is_some())
        && !tabs.closed.iter().any(|closed| closed.session_id == session && closed.tab.id == tab)
}

fn links() -> MutexGuard<'static, BTreeMap<(String, String), Link>> {
    LINKS.lock().unwrap_or_else(|error| error.into_inner())
}

/// Save that the agent of a tab goes on in its conversation `id`, or keep that until it can be saved. With `first`,
/// only when none is saved yet.
pub fn save_link(session: &str, tab: &str, id: &str, first: bool) {
    // Told with each turn, and nearly always the one that is saved: the list of chats is not written for that.
    let kept = index::get(session).ok().and_then(|entry| entry.tab(tab).and_then(|tab| tab.provider_session_id.clone()));
    if kept.is_some_and(|kept| first || kept == id) {
        if !first {
            // The tab is back in it, so another one that still waits is the older.
            links().remove(&(session.to_owned(), tab.to_owned()));
        }
        return;
    }
    let saved = index::update_tab(session, tab, |tab| {
        if tab.provider_session_id.as_deref() != Some(id) && !(first && tab.provider_session_id.is_some()) {
            tab.provider_session_id = Some(id.to_owned());
        }
        Ok(())
    });
    let Err(error) = saved else { return };
    // Nothing to keep for a tab that is gone, nor what is saved already.
    let Some(was) = index::get(session).ok().and_then(|entry| entry.tab(tab).map(|tab| tab.provider_session_id.clone())) else { return };
    if was.as_deref() == Some(id) || (first && was.is_some()) {
        return;
    }
    log::error!("save the conversation of {session}/{tab}: {error:#}. It is kept and tried again.");
    links().insert((session.to_owned(), tab.to_owned()), Link { was, id: id.to_owned() });
    state().start();
}

fn write_links() {
    let kept: Vec<_> = links().iter().map(|(key, link)| (key.clone(), link.clone())).collect();
    for (key, link) in kept {
        // Told apart from an index that cannot be written: that one is tried again.
        let outdated = std::cell::Cell::new(false);
        let saved = index::update_tab(&key.0, &key.1, |tab| {
            if tab.provider_session_id != link.was {
                outdated.set(true);
                anyhow::bail!("another conversation was saved since");
            }
            tab.provider_session_id = Some(link.id.clone());
            Ok(())
        });
        let gone = || index::load().is_ok_and(|sessions| !sessions.iter().any(|entry| entry.id == key.0 && entry.tab(&key.1).is_some()));
        if saved.is_ok() || outdated.get() || gone() {
            let mut links = links();
            if links.get(&key) == Some(&link) {
                links.remove(&key);
            }
        }
    }
}

/// Try to save all that is kept, now: before the runtime ends, too. Returns whether nothing is kept any more.
pub fn save_now() -> bool {
    if !none() {
        let paths: Vec<PathBuf> = state().logs.keys().cloned().collect();
        for path in paths {
            if deleted(&path) {
                state().forget(&path);
            } else if let Err(error) = save_log(&path) {
                log::debug!("{}: {error:#}", path.display());
            }
        }
    }
    write_links();
    none() && links().is_empty()
}

/// Until nothing is kept any more.
fn try_again() {
    loop {
        std::thread::sleep(TRY_AGAIN_EVERY);
        save_now();
        let mut state = state();
        if state.logs.is_empty() && links().is_empty() {
            state.trying = false;
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{append_line, append_line_durable, last_seq, read_lines};
    use std::fs;

    fn line(seq: u64) -> String {
        format!("{{\"seq\":{seq}}}")
    }

    fn seqs(path: &Path) -> Vec<u64> {
        read_lines::<serde_json::Value>(path).unwrap().iter().map(|line| line["seq"].as_u64().unwrap()).collect()
    }

    /// The log's place in a folder like the chats', and a way to make every write to it fail and work again.
    fn log() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let chat = dir.path().join("sessions").join("chat");
        fs::create_dir_all(&chat).unwrap();
        let path = chat.join("tab.jsonl");
        (dir, path)
    }

    fn fail(path: &Path) {
        fs::rename(path.ancestors().nth(2).unwrap(), path.ancestors().nth(3).unwrap().join("away")).unwrap();
    }

    fn work(path: &Path) {
        fs::rename(path.ancestors().nth(3).unwrap().join("away"), path.ancestors().nth(2).unwrap()).unwrap();
    }

    #[test]
    fn what_cannot_be_saved_is_written_in_its_order_once_it_can() {
        let (_dir, path) = log();
        append_or_keep(&path, &line(1));
        fail(&path);
        append_or_keep(&path, &line(2));
        append_or_keep(&path, &line(3));
        assert!(append_line_durable(&path, &line(4)).is_err(), "it is told, and tries again itself");
        work(&path);
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 1, "still to be written");
        assert_eq!((seqs(&path), last_seq(&path).unwrap()), (vec![1, 2, 3], 3), "but read already");
        assert_eq!(waiting(&path), Some(Waiting { full: false, cut: false }), "a folder that is away is no full disk");
        let mut tail = crate::summaries::TailLines::open(&path).unwrap();
        let newest: Vec<String> = std::iter::from_fn(|| tail.next_line().unwrap()).collect();
        assert_eq!(newest, [line(3), line(2), line(1)]);

        append_line(&path, &line(5)).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), format!("{}\n{}\n{}\n{}\n", line(1), line(2), line(3), line(5)));
        assert_eq!((seqs(&path), waiting(&path)), (vec![1, 2, 3, 5], None), "once each");
    }

    /// The index can be read and not written.
    #[test]
    fn the_link_to_the_agents_conversation_is_saved_later_unless_there_is_a_newer_one() {
        let _home = crate::store::temp_home();
        let root = crate::store::root().unwrap();
        let session: index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "s", "projectPath": root, "cwd": root, "title": "T", "created": "now", "modified": "now",
            "tabs": [{ "id": "a", "harness": "claude", "model": "", "created": "now" }, { "id": "b", "harness": "claude", "model": "", "created": "now" }]
        }))
        .unwrap();
        index::save(std::slice::from_ref(&session)).unwrap();
        let link = |tab: &str| index::get("s").unwrap().tab(tab).unwrap().provider_session_id.clone();
        let in_the_way = crate::store::temp_path(&root.join("sessions").join("index.json"));
        let full = || fs::create_dir(&in_the_way).unwrap();
        let free = || fs::remove_dir(&in_the_way).unwrap();

        full();
        save_link("s", "a", "one", false);
        save_link("s", "b", "one", true);
        save_link("s", "gone", "one", false);
        assert_eq!((link("a"), links().len()), (None, 2));
        write_links();
        assert_eq!(links().len(), 2, "still full");
        free();
        save_link("s", "b", "two", false);
        write_links();
        assert_eq!((link("a").as_deref(), link("b").as_deref()), (Some("one"), Some("two")));
        assert!(links().is_empty());

        // The first one saved stays where only a first one is offered.
        save_link("s", "a", "other", true);
        assert_eq!(link("a").as_deref(), Some("one"));

        // The same one again, as with each turn, writes nothing.
        let writes = || index::TEST_WRITES.with(|writes| writes.get());
        let before = writes();
        save_link("s", "a", "one", false);
        assert_eq!(writes(), before);

        // Back in the saved one before another could be saved: that one is not written over it later.
        full();
        save_link("s", "a", "three", false);
        assert_eq!(links().len(), 1);
        save_link("s", "a", "one", false);
        free();
        write_links();
        assert_eq!((link("a").as_deref(), links().len()), (Some("one"), 0));
    }

    #[test]
    fn only_a_chat_that_was_deleted_loses_what_is_kept() {
        let _home = crate::store::temp_home();
        let root = crate::store::root().unwrap();
        let session: index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "s", "projectPath": root, "cwd": root, "title": "T", "created": "now", "modified": "now",
            "tabs": [{ "id": "t", "harness": "claude", "model": "", "created": "now" }]
        }))
        .unwrap();
        index::save(std::slice::from_ref(&session)).unwrap();
        let path = crate::store::log_path("s", "t").unwrap();
        keep(&path, &line(1), true);
        // Its folder does not answer, and the chat is still in the list.
        let (folder, away) = (path.parent().unwrap(), root.join("away"));
        fs::rename(folder, &away).unwrap();
        assert!(!save_now() && waiting(&path).is_some());
        assert!(save_log(&path).is_err());
        fs::rename(&away, folder).unwrap();
        save_log(&path).unwrap();
        assert_eq!(seqs(&path), [1]);

        keep(&path, &line(2), true);
        fs::remove_dir_all(folder).unwrap();
        // The list cannot be read: nobody knows.
        let list = root.join("sessions").join("index.json");
        fs::rename(&list, &away).unwrap();
        save_now();
        assert!(waiting(&path).is_some());
        fs::rename(&away, &list).unwrap();
        index::save(&[]).unwrap();
        save_now();
        assert!(waiting(&path).is_none() && !path.exists());
    }

    /// Writers of one log that is full and free in turns: every line once, each writer's in its order.
    #[test]
    fn many_writers_and_a_disk_that_comes_and_goes_lose_and_double_nothing() {
        let (_dir, path) = log();
        std::thread::scope(|scope| {
            for writer in 0..4u64 {
                let path = &path;
                scope.spawn(move || (0..50).for_each(|n| append_or_keep(path, &line(writer * 1000 + n))));
            }
            for _ in 0..20 {
                // On Windows it can't be moved in the moment it is written to.
                let (chats, away) = (path.ancestors().nth(2).unwrap(), path.ancestors().nth(3).unwrap().join("away"));
                if fs::rename(chats, &away).is_ok() {
                    std::thread::yield_now();
                    while fs::rename(&away, chats).is_err() {}
                }
                let _ = seqs(&path);
            }
        });
        save_log(&path).unwrap();
        let all = seqs(&path);
        for writer in 0..4 {
            let mine: Vec<u64> = all.iter().copied().filter(|seq| seq / 1000 == writer).collect();
            assert_eq!(mine, (writer * 1000..writer * 1000 + 50).collect::<Vec<_>>());
        }
    }

    #[test]
    fn a_disk_that_refused_is_not_asked_again_for_each_entry() {
        let (_dir, path) = log();
        fail(&path);
        append_or_keep(&path, &line(1));
        work(&path);
        state().logs.get_mut(&path).unwrap().refused = Some(Instant::now());
        append_or_keep(&path, &line(2));
        assert!(!path.exists(), "within the same moment it is only kept");
        state().logs.get_mut(&path).unwrap().refused = Instant::now().checked_sub(NOT_BEFORE);
        append_or_keep(&path, &line(3));
        assert_eq!(fs::read_to_string(&path).unwrap(), format!("{}\n{}\n{}\n", line(1), line(2), line(3)));
        assert!(waiting(&path).is_none());
    }

    #[test]
    fn what_is_kept_goes_out_in_pieces() {
        let mut kept = Kept::default();
        (1..=5).for_each(|seq| kept.push(line(seq), MAX_BYTES));
        assert_eq!(kept.piece(20), (format!("{}\n{}", line(1), line(2)), 2));
        kept.written(2);
        assert_eq!((kept.piece(1), kept.bytes), ((line(3), 1), 27), "at least one, however long");
        assert_eq!(kept.piece(MAX_BYTES).1, 3);

        // More than one piece, whole and in order.
        let (_dir, path) = log();
        let long = |seq: u64| format!("{{\"seq\":{seq},\"text\":\"{}\"}}", "x".repeat(PIECE_BYTES / 3));
        (1..=8).for_each(|seq| keep(&path, &long(seq), true));
        save_log(&path).unwrap();
        assert_eq!(seqs(&path), (1..=8).collect::<Vec<_>>());
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 8);
    }

    #[test]
    fn a_disk_that_stays_full_does_not_fill_the_memory() {
        let mut kept = Kept::default();
        for seq in 0..10 {
            kept.push(line(seq), 27);
        }
        assert_eq!(kept.lines, [line(7), line(8), line(9)]);
        assert!(kept.waiting.cut, "and it is said that some are gone");
        assert_eq!(kept.bytes, 27);
        kept.push("x".repeat(100), 27);
        assert_eq!(kept.lines.len(), 1, "the newest is kept, however long");
    }
}
