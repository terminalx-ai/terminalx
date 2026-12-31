//! Entries of a chat's log that could not be saved: kept in memory, and written in their order as soon as saving works
//! again. Every write to such a log writes them first, and whoever reads the log gets them behind what is on the disk.
//! Besides them the link of a tab to its agent's own conversation: without it the agent starts anew after a restart.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use anyhow::Result;

use super::index;

/// What is kept for one log. Past it the oldest go: a disk that stays full must not fill the memory too.
const MAX_BYTES: usize = 8 * 1024 * 1024;
/// A test says itself when it is tried again.
const TRY_AGAIN_EVERY: Duration = Duration::from_secs(if cfg!(test) { 3600 } else { 5 });

#[derive(Default)]
struct Kept {
    lines: VecDeque<String>,
    bytes: usize,
    /// The log was there: once it is not, its chat was deleted.
    existed: bool,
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

/// By session and tab. Never held while anything else is locked.
static LINKS: Mutex<BTreeMap<(String, String), Link>> = Mutex::new(BTreeMap::new());

static STATE: Mutex<State> = Mutex::new(State { logs: BTreeMap::new(), trying: false });
/// How many logs there are in [`STATE`]: almost always none, and then nobody waits for its lock.
static LOGS: AtomicUsize = AtomicUsize::new(0);

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|error| error.into_inner())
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
            }
        }
    }

    /// Write what is kept, oldest first. What was written before an error is not written again.
    fn write(&mut self, path: &Path) -> Result<()> {
        // The folder that holds the chats is there and the chat is not: deleted, not a disk that is away.
        let there = |up: usize| path.ancestors().nth(up).is_some_and(Path::exists);
        if there(2) && (!there(1) || self.existed && !there(0)) {
            *self = Self::default();
        }
        while let Some(line) = self.lines.front() {
            super::append_raw(path, line, false)?;
            self.bytes -= line.len();
            self.lines.pop_front();
        }
        Ok(())
    }
}

impl State {
    fn write(&mut self, path: &Path) -> Result<()> {
        if let Some(kept) = self.logs.get_mut(path) {
            kept.write(path)?;
            self.logs.remove(path);
            LOGS.store(self.logs.len(), Ordering::SeqCst);
        }
        Ok(())
    }
}

/// Run `write`, which adds to the log at `path`, behind what is kept for it. When that cannot be saved, neither is this.
pub(super) fn behind(path: &Path, write: impl FnOnce() -> Result<()>) -> Result<()> {
    if none() {
        return write();
    }
    let mut state = state();
    state.write(path)?;
    write()
}

/// Run `read`, which looks at the log at `path`, and return what is kept for it besides, oldest first. Nothing moves
/// from here to the disk meanwhile.
pub fn with<T>(path: &Path, read: impl FnOnce() -> T) -> (T, Vec<String>) {
    if none() {
        return (read(), Vec::new());
    }
    let state = state();
    let kept = state.logs.get(path).map(|kept| kept.lines.iter().cloned().collect()).unwrap_or_default();
    (read(), kept)
}

/// Keep `line`, which could not be added to the log at `path`.
pub(crate) fn keep(path: &Path, line: &str) {
    let mut state = state();
    let kept = state.logs.entry(path.to_path_buf()).or_insert_with(|| Kept { existed: path.exists(), ..Kept::default() });
    kept.push(line.to_owned(), MAX_BYTES);
    LOGS.store(state.logs.len(), Ordering::SeqCst);
    state.start();
}

fn links() -> MutexGuard<'static, BTreeMap<(String, String), Link>> {
    LINKS.lock().unwrap_or_else(|error| error.into_inner())
}

/// Save that the agent of a tab goes on in its conversation `id`, or keep that until it can be saved. With `first`,
/// only when none is saved yet.
pub fn save_link(session: &str, tab: &str, id: &str, first: bool) {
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

impl State {
    fn start(&mut self) {
        if !self.trying {
            self.trying = std::thread::Builder::new().name("unsaved-entries".into()).spawn(try_again).is_ok();
        }
    }
}

/// Try to save all that is kept, now: before the runtime ends, too.
pub fn save_now() {
    if !none() {
        let mut state = state();
        for path in state.logs.keys().cloned().collect::<Vec<_>>() {
            if state.write(&path).is_ok() {
                log::info!("saved what waited for {}", path.display());
            }
        }
    }
    write_links();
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
    use crate::store::{append_line, append_line_durable, append_or_keep, last_seq, read_lines};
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
        let mut tail = crate::summaries::TailLines::open(&path).unwrap();
        let newest: Vec<String> = std::iter::from_fn(|| tail.next_line().unwrap()).collect();
        assert_eq!(newest, [line(3), line(2), line(1)]);

        append_line(&path, &line(5)).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), format!("{}\n{}\n{}\n{}\n", line(1), line(2), line(3), line(5)));
        assert_eq!(seqs(&path), [1, 2, 3, 5], "once each");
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
    }

    #[test]
    fn a_deleted_chat_does_not_come_back() {
        let (_dir, path) = log();
        append_or_keep(&path, &line(1));
        fail(&path);
        append_or_keep(&path, &line(2));
        work(&path);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
        state().write(&path).unwrap();
        assert!(!path.exists());
        assert!(with(&path, || ()).1.is_empty());
    }

    #[test]
    fn a_disk_that_stays_full_does_not_fill_the_memory() {
        let mut kept = Kept::default();
        for seq in 0..10 {
            kept.push(line(seq), 27);
        }
        assert_eq!(kept.lines, [line(7), line(8), line(9)]);
        assert_eq!(kept.bytes, 27);
        kept.push("x".repeat(100), 27);
        assert_eq!(kept.lines.len(), 1, "the newest is kept, however long");
    }
}
