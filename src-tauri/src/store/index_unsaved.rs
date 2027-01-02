//! Changes to a tab that must not get lost because one save failed.
//!
//! An agent does not wait for the disk: when it goes on, asks or finishes, the
//! app already says so, and nobody is there to press "Try again". When that
//! save fails (a full disk, a file held by another program) the list on the
//! disk and what is on screen part ways, and after a restart a chat may no
//! longer know which conversation it continues. So such a change is kept until
//! it is on the disk, and the windows are told meanwhile.
//!
//! A kept change is made before every change that comes after it, whoever makes
//! that one: each commit takes the kept ones in first ([`absorb`]). So a change
//! that waited never undoes a newer one.

use std::collections::{BTreeMap, BTreeSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use anyhow::Result;

use super::{commit, file_path, now, ClosedTab, TabEntry, TRANSACTION_TIMEOUT};

#[derive(Clone)]
struct Kept {
    /// Rises with every change that is kept.
    number: u64,
    path: PathBuf,
    session: String,
    tab: String,
    /// What it sets. A later change of the same thing takes its place, so that
    /// a disk that stays full does not fill the memory too.
    what: &'static str,
    change: Arc<dyn Fn(&mut TabEntry) + Send + Sync>,
}

#[derive(Default)]
struct State {
    kept: Vec<Kept>,
    last: u64,
    /// A thread tries again while anything is kept.
    trying: bool,
    /// Saves of each list that failed since the last that left nothing waiting.
    failures: BTreeMap<PathBuf, u32>,
}

static STATE: Mutex<State> = Mutex::new(State { kept: Vec::new(), last: 0, trying: false, failures: BTreeMap::new() });
/// Wakes the thread that tries again, for a test that does not wait.
static WAKE: Condvar = Condvar::new();
type Tell = Box<dyn Fn(Option<&str>) + Send + Sync>;
static TELL: OnceLock<Tell> = OnceLock::new();

const FIRST_RETRY: Duration = Duration::from_secs(1);
const LONGEST_RETRY: Duration = Duration::from_secs(30);

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Who is told that sessions cannot be saved, with the reason, and with `None`
/// once they are. Told again with every failed try after the first, for windows
/// opened since.
pub fn on_trouble(tell: impl Fn(Option<&str>) + Send + Sync + 'static) {
    let _ = TELL.set(Box::new(tell));
}

/// Said with the state held, so that "saved" never overtakes "not saved".
fn tell(_state: &State, problem: Option<&str>) {
    if let Some(tell) = TELL.get() { tell(problem); }
}

/// Change a tab, now or as soon as it can be saved. A tab that is gone needs no
/// change. `change` may run more than once: it only sets `what` it names.
pub fn keep_tab_change(session: &str, tab: &str, what: &'static str, change: impl Fn(&mut TabEntry) + Send + Sync + 'static) {
    let path = match file_path() {
        Ok(path) => path,
        Err(error) => return log::error!("a session's change could not be kept: {error:#}"),
    };
    {
        let mut state = state();
        state.last += 1;
        let number = state.last;
        state.kept.retain(|kept| !(kept.what == what && kept.tab == tab && kept.session == session && kept.path == path));
        state.kept.push(Kept { number, path: path.clone(), session: session.into(), tab: tab.into(), what, change: Arc::new(change) });
    }
    if let Err(error) = save(&path) { log::error!("a session's change could not be saved and is tried again: {error:#}"); }
}

/// Save that the agent of a tab goes on in its conversation `id`, or keep that
/// until it can be saved. With `first`, only when none is saved yet.
pub fn save_conversation(session: &str, tab: &str, id: &str, first: bool) {
    // Told with each turn, and nearly always the one that is saved: the list of
    // chats is not written for that. Not so while another one may still wait,
    // which this one has to take the place of.
    let saved = || {
        let (file, by_id) = super::load_cached().ok()?;
        let saved = file.sessions.get(*by_id.get(session)?)?.tab(tab)?.provider_session_id.as_deref()?;
        Some(first || saved == id)
    };
    if !has_kept() && saved() == Some(true) { return; }
    let id = id.to_owned();
    let what = if first { "first conversation" } else { "conversation" };
    keep_tab_change(session, tab, what, move |tab| {
        if !(first && tab.provider_session_id.is_some()) { tab.provider_session_id = Some(id.clone()); }
    });
}

/// Put what is kept on the disk now, or say why that cannot be done. For a
/// program about to end, or to hand over to another one.
pub fn save_kept() -> Result<()> {
    let paths: BTreeSet<_> = state().kept.iter().map(|kept| kept.path.clone()).collect();
    // Every one is tried, though one of them fails.
    paths.iter().map(|path| save(path)).fold(Ok(()), Result::and)
}

/// Whether anything still has to be saved.
pub fn has_kept() -> bool {
    !state().kept.is_empty()
}

fn save(path: &Path) -> Result<()> {
    let failures = || state().failures.get(path).copied();
    let before = failures();
    commit::kept_only(path, &path.with_extension("lock"), TRANSACTION_TIMEOUT).inspect_err(|error| {
        // A write that failed was counted where it failed; the lock that could
        // not be had, or the list that could not be read, is counted here.
        if failures() == before { failed(path, &format!("{error:#}")); }
    })
}

/// Make the kept changes in the index that came after `since`, and say up to
/// which one it holds them now.
pub(super) fn absorb(path: &Path, edit: &mut commit::Edit, since: u64) -> u64 {
    let kept: Vec<Kept> = state().kept.iter().filter(|kept| kept.number > since && kept.path == path).cloned().collect();
    let mut last = since;
    for Kept { number, session: session_id, tab: tab_id, change, .. } in kept {
        last = number;
        let Some(at) = edit.position(&session_id) else { continue };
        let is_closed = |closed: &ClosedTab| closed.session_id == session_id && closed.tab.id == tab_id;
        let tab = if edit.sessions()[at].tabs.iter().any(|tab| tab.id == tab_id) {
            let session = edit.session(at);
            session.modified = now();
            session.tab_mut(&tab_id).expect("seen above")
        } else if let Some(at) = edit.file().closed_tabs.iter().position(is_closed) {
            // Closed meanwhile, it can still be opened again as it was.
            &mut edit.closed_tabs()[at].tab
        } else {
            continue;
        };
        let before = tab.clone();
        tab.modified = now();
        if catch_unwind(AssertUnwindSafe(|| change(tab))).is_err() { *tab = before; }
    }
    last
}

/// The kept changes up to `last` are on the disk.
pub(super) fn saved(path: &Path, last: u64) {
    let mut state = state();
    let before = state.kept.len();
    state.kept.retain(|kept| kept.path != path || kept.number > last);
    if !state.kept.iter().any(|kept| kept.path == path) && state.failures.remove(path).is_some() && state.failures.is_empty() {
        log::info!("{before} change(s) to sessions that waited are saved");
        tell(&state, None);
    }
    // Wake the retry thread so it exits promptly instead of sleeping through its old backoff.
    if state.kept.is_empty() && state.trying {
        WAKE.notify_all();
    }
}

/// Saving failed. What is kept is tried again until nothing is left.
pub(super) fn failed(path: &Path, problem: &str) {
    let mut state = state();
    if !state.kept.iter().any(|kept| kept.path == path) { return; }
    let failures = state.failures.entry(path.to_owned()).or_default();
    *failures = failures.saturating_add(1);
    let again = *failures > 1;
    // The next try, a second later, often goes through: another program held
    // the file for a moment. Nobody has to hear of that.
    if again { tell(&state, Some(problem)); }
    if state.trying { return; }
    state.trying = std::thread::Builder::new().name("unsaved-sessions".into()).spawn(try_again).is_ok();
}

fn try_again() {
    /// Should this end in any way, the next failure starts another.
    struct Trying;
    impl Drop for Trying { fn drop(&mut self) { state().trying = false; } }
    let trying = Trying;
    let mut pause = FIRST_RETRY;
    loop {
        let mut state = state();
        if state.kept.is_empty() {
            // In one step with the look: a failure right after it starts another.
            state.trying = false;
            std::mem::forget(trying);
            return;
        }
        state = WAKE.wait_timeout(state, pause).unwrap_or_else(|e| e.into_inner()).0;
        if state.kept.is_empty() {
            // In one step with the look: a failure right after it starts another.
            state.trying = false;
            std::mem::forget(trying);
            return;
        }
        drop(state);
        let _ = save_kept();
        pause = (pause * 2).min(LONGEST_RETRY);
    }
}

#[cfg(test)]
mod tests {
    use super::super::{close_tab, get, reopen_tab, save as save_all, update_tab, SessionEntry, TabStatus};
    use super::*;

    fn home_with_a_tab() -> crate::store::TempHome {
        let home = crate::store::temp_home();
        let session: SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "s", "projectPath": "/repo", "cwd": "/repo", "title": "s", "created": "now", "modified": "now",
            "tabs": [{ "id": "t", "harness": "claude", "created": "now" }]
        })).unwrap();
        save_all(&[session]).unwrap();
        home
    }

    /// Only this test's own: others share the process, and leave some behind.
    fn waiting() -> usize {
        let path = file_path().unwrap();
        state().kept.iter().filter(|kept| kept.path == path).count()
    }

    fn save_now() -> Result<()> { save(&file_path().unwrap()) }

    /// A folder where the new file is written first: nothing can be saved.
    struct FullDisk(PathBuf);
    impl FullDisk {
        fn new() -> Self {
            let blocker = file_path().unwrap().with_extension(format!("tmp.{}", std::process::id()));
            std::fs::create_dir(&blocker).unwrap();
            Self(blocker)
        }
    }
    impl Drop for FullDisk { fn drop(&mut self) { std::fs::remove_dir(&self.0).unwrap(); } }

    #[test]
    fn a_change_that_could_not_be_saved_is_saved_with_the_next_one() {
        let _home = home_with_a_tab();
        let full = FullDisk::new();
        keep_tab_change("s", "t", "conversation", |tab| tab.provider_session_id = Some("first".into()));
        keep_tab_change("s", "t", "status", |tab| tab.status = TabStatus::InProgress);
        keep_tab_change("s", "t", "status", |tab| tab.status = TabStatus::Completed);
        assert!(save_now().is_err() && save_kept().is_err() && has_kept());
        assert_eq!(waiting(), 2, "a newer status takes the place of the one that waited");
        assert_eq!(get("s").unwrap().tabs[0].provider_session_id, None);
        drop(full);
        update_tab("s", "t", |tab| { tab.context_max = Some(7); Ok(()) }).unwrap();
        let tab = get("s").unwrap().tabs.remove(0);
        assert_eq!((tab.provider_session_id.as_deref(), tab.status, tab.context_max), (Some("first"), TabStatus::Completed, Some(7)));
        assert_eq!(waiting(), 0);
    }

    #[test]
    fn the_conversation_of_an_agent_is_saved_later_unless_there_is_a_newer_one() {
        let _home = home_with_a_tab();
        let conversation = || get("s").unwrap().tabs[0].provider_session_id.clone();
        let full = FullDisk::new();
        save_conversation("s", "t", "first", true);
        assert_eq!((conversation(), waiting()), (None, 1));
        drop(full);
        save_now().unwrap();
        assert_eq!((conversation().as_deref(), waiting()), (Some("first"), 0));

        // The first one saved stays where only a first one is offered.
        save_conversation("s", "t", "other", true);
        assert_eq!(conversation().as_deref(), Some("first"));

        // Back in the saved one before another could be saved: that one is not written over it later.
        let full = FullDisk::new();
        save_conversation("s", "t", "second", false);
        save_conversation("s", "t", "first", false);
        drop(full);
        save_now().unwrap();
        assert_eq!((conversation().as_deref(), waiting()), (Some("first"), 0));
    }

    #[test]
    fn a_change_that_waited_never_undoes_a_newer_one() {
        let _home = home_with_a_tab();
        let full = FullDisk::new();
        keep_tab_change("s", "t", "conversation", |tab| tab.provider_session_id = Some("old".into()));
        drop(full);
        update_tab("s", "t", |tab| { assert_eq!(tab.provider_session_id.as_deref(), Some("old")); tab.provider_session_id = Some("new".into()); Ok(()) }).unwrap();
        save_now().unwrap();
        assert_eq!(get("s").unwrap().tabs[0].provider_session_id.as_deref(), Some("new"));
    }

    #[test]
    fn a_tab_closed_while_its_change_waits_opens_again_with_it() {
        let _home = home_with_a_tab();
        update_tab("s", "t", |tab| { tab.provider_session_id = Some("old".into()); Ok(()) }).unwrap();
        let full = FullDisk::new();
        keep_tab_change("s", "t", "conversation", |tab| tab.provider_session_id = Some("new".into()));
        drop(full);
        close_tab("s", "t", true).unwrap();
        assert_eq!(reopen_tab("s", "t").unwrap().provider_session_id.as_deref(), Some("new"));
    }

    #[test]
    fn a_save_that_fails_once_is_counted_once_and_not_told() {
        let _home = home_with_a_tab();
        let failures = || state().failures.get(&file_path().unwrap()).copied();
        let full = FullDisk::new();
        keep_tab_change("s", "t", "status", |tab| tab.status = TabStatus::Completed);
        assert_eq!(failures(), Some(1), "the windows are told from the second failure on");
        save_now().unwrap_err();
        assert!(failures() >= Some(2));
        drop(full);
        save_now().unwrap();
        assert_eq!(failures(), None);
    }

    #[test]
    fn what_waits_is_tried_again_by_itself() {
        let _home = home_with_a_tab();
        let full = FullDisk::new();
        keep_tab_change("s", "t", "status", |tab| tab.status = TabStatus::Completed);
        drop(full);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while waiting() > 0 {
            assert!(std::time::Instant::now() < deadline, "nobody tried again");
            WAKE.notify_all();
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(get("s").unwrap().tabs[0].status, TabStatus::Completed);
    }

    #[test]
    fn a_change_to_a_tab_that_is_gone_does_not_wait() {
        let _home = crate::store::temp_home();
        save_all(&[]).unwrap();
        keep_tab_change("gone", "gone", "status", |_| unreachable!());
        assert_eq!(waiting(), 0);
    }

    #[test]
    fn recovery_wakes_and_stops_the_retry_thread_so_a_later_failure_starts_fresh() {
        let _home = home_with_a_tab();
        let full = FullDisk::new();
        keep_tab_change("s", "t", "status", |tab| tab.status = TabStatus::Completed);
        assert!(state().trying, "the first failure starts the retry thread");
        drop(full);
        // Recovered by a regular write while the retry thread is still sleeping.
        update_tab("s", "t", |tab| { tab.context_max = Some(1); Ok(()) }).unwrap();
        assert_eq!(waiting(), 0);
        let deadline = std::time::Instant::now() + Duration::from_millis(500);
        while state().trying {
            assert!(std::time::Instant::now() < deadline, "retry thread stayed asleep after external recovery");
            std::thread::sleep(Duration::from_millis(5));
        }
        // Recovered by the retry thread itself: it must also exit promptly instead of sleeping for the next backoff.
        let full = FullDisk::new();
        keep_tab_change("s", "t", "status", |tab| tab.status = TabStatus::InProgress);
        assert!(state().trying);
        drop(full);
        // A wake is lost while the thread does not wait yet, so it is woken until it has saved, and then no more.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while waiting() > 0 {
            assert!(std::time::Instant::now() < deadline, "nobody tried again");
            WAKE.notify_all();
            std::thread::sleep(Duration::from_millis(5));
        }
        let deadline = std::time::Instant::now() + Duration::from_millis(500);
        while state().trying {
            assert!(std::time::Instant::now() < deadline, "retry thread stayed asleep after self recovery");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(get("s").unwrap().tabs[0].status, TabStatus::InProgress);
    }
}
