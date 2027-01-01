//! The last good copy of the session index, put back when the index cannot be read.
//!
//! The index is one file, and every chat hangs on it: without it the sidebar is empty although each
//! chat's log is still there. The copy lies outside `sessions/`, whose entries are taken for sessions.
//!
//! It is not written with every change, as the index is: only when a session or a tab was added or
//! removed, or a chat was set aside or brought back, and otherwise with the first change of a process and then at most once in [`EVERY`]. So
//! the chats in it are complete, and a title in it can be that much older.

use std::hash::{Hash, Hasher};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::*;

const EVERY: Duration = Duration::from_secs(5 * 60);
const COPY: &str = "sessions-index-copy.json";
const NOTICE: &str = "sessions-index-notice.json";
/// A reader waits this long to put the list right. One that holds the lock itself waits in vain, and
/// then shows the copy without writing.
const REPAIR_WAIT: Duration = Duration::from_secs(2);

/// What became of a damaged session index, for the window to say once.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ListNotice {
    /// The last good copy was put back. False: there was none, and the list began empty.
    pub restored: bool,
    /// Where the damaged file is now.
    pub set_aside: String,
}

/// The copy this process wrote last.
struct Kept {
    copy: PathBuf,
    at: Instant,
    sessions: u64,
}

static KEPT: Mutex<Option<Kept>> = Mutex::new(None);

fn beside(index: &Path, name: &str) -> Option<PathBuf> {
    Some(index.parent()?.parent()?.join(name))
}

/// Keeps `file`, just written as the index, when the copy is due. The caller holds the index's lock.
/// Reuses `bytes` already serialized for `index.json` to avoid re-serializing and extra pretty-print size.
/// The index is saved whether or not this works.
pub(super) fn keep(index: &Path, file: &IndexFile, bytes: &[u8]) {
    let Some(copy) = beside(index, COPY) else { return };
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    for session in &file.sessions {
        session.id.hash(&mut hasher);
        // A chat brought back from "later" would be hidden again by an older copy.
        session.set_aside.as_ref().map(|aside| (&aside.at, &aside.until)).hash(&mut hasher);
        // Each tab is a conversation. The count keeps one session's tabs apart from the next session.
        session.tabs.len().hash(&mut hasher);
        for tab in &session.tabs {
            tab.id.hash(&mut hasher);
        }
    }
    let sessions = hasher.finish();
    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    if kept.as_ref().is_some_and(|kept| kept.copy == copy && kept.sessions == sessions && kept.at.elapsed() < EVERY) {
        return;
    }
    match crate::store::write_atomic_bytes(&copy, bytes, false) {
        Ok(()) => *kept = Some(Kept { copy, at: Instant::now(), sessions }),
        Err(error) => log::warn!("keep a copy of the session list: {error:#}"),
    }
}

/// The copy, when it can be read and holds a session. When `can_quarantine` is true (caller holds
/// the index write lock), a damaged copy is set aside.
fn good_copy(index: &Path, can_quarantine: bool) -> Option<IndexFile> {
    let copy = beside(index, COPY)?;
    let bytes = std::fs::read(&copy).ok()?;
    match serde_json::from_slice::<IndexFile>(&bytes) {
        Ok(file) => (!file.sessions.is_empty()).then_some(file),
        Err(error) => {
            if can_quarantine {
                crate::store::quarantine_corrupt_file(&copy, &error.to_string());
            }
            None
        }
    }
}

/// The index, for a reader. A missing one is an empty list. A damaged one is set aside, and the last
/// good copy takes its place; without a copy the list begins empty. The second value is what the file
/// holds, and `None` while that is not this list: then the next read tries again.
pub(super) fn read(index: &Path) -> Result<(IndexFile, Option<Vec<u8>>)> {
    let damage = match std::fs::read(index) {
        Ok(bytes) => match serde_json::from_slice::<IndexFile>(&bytes) {
            Ok(file) => return Ok((file, Some(bytes))),
            Err(error) => error.to_string(),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((IndexFile::default(), Some(Vec::new()))),
        Err(error) => return Err(error.into()),
    };
    let lock = transaction::write_lock(&index.with_extension("lock"), REPAIR_WAIT);
    // Another process may have put it right, or written it anew, while this one waited.
    if let Ok(bytes) = std::fs::read(index) {
        if let Ok(file) = serde_json::from_slice::<IndexFile>(&bytes) {
            return Ok((file, Some(bytes)));
        }
    }
    let has_lock = lock.is_ok();
    if let Some(file) = good_copy(index, has_lock) {
        if let Err(error) = lock.and_then(|_lock| put_back(index, &file)) {
            log::warn!("the session list is damaged and shown from its copy: {error:#}");
        }
        // Another process may write as soon as the lock is let go of, so the next read looks what is there.
        return Ok((file, None));
    }
    // Only quarantine `index` while holding its write lock so a concurrent writer's fresh index is never moved aside.
    if let Ok(_lock) = lock {
        if let Some(aside) = crate::store::quarantine_corrupt_file(index, &damage) {
            note(index, false, &aside);
        }
    } else {
        log::warn!("the session list is damaged and busy; showing empty list without modifying disk");
    }
    Ok((IndexFile::default(), None))
}

/// The last good copy, put back over an index that lost all its content. Read as it is, such a file
/// is an empty list, and the change about to be made would be saved as the whole list. The caller
/// holds the index's lock.
pub(super) fn emptied(index: &Path) -> Result<Option<IndexFile>> {
    if !std::fs::metadata(index).is_ok_and(|metadata| metadata.len() == 0) {
        return Ok(None);
    }
    let Some(file) = good_copy(index, true) else { return Ok(None) };
    put_back(index, &file)?;
    Ok(Some(file))
}

/// The file to read the list's raw content from: the index, or the copy while a damaged index waits
/// for whoever holds its lock.
pub(in crate::store) fn readable_at(index: &Path) -> Result<PathBuf> {
    let (_, raw) = read(index)?;
    if raw.is_none() && index.exists() && !matches!(crate::store::read_json::<IndexFile>(index), Ok(Some(_))) {
        if let Some(copy) = beside(index, COPY).filter(|copy| copy.exists()) {
            return Ok(copy);
        }
    }
    Ok(index.to_path_buf())
}

/// The damaged file is copied aside and then replaced in one step, so no other process ever finds
/// the index missing.
fn put_back(index: &Path, file: &IndexFile) -> Result<()> {
    let aside = crate::store::copy_corrupt_file(index)?;
    crate::store::write_json(index, file)?;
    log::warn!("the session list was damaged; its last good copy was put back, and the damaged file is {}", aside.display());
    note(index, true, &aside);
    Ok(())
}

/// Kept in a file: the runtime may put the list right before there is a window to say so.
fn note(index: &Path, restored: bool, aside: &Path) {
    let Some(path) = beside(index, NOTICE) else { return };
    let notice = ListNotice { restored, set_aside: aside.display().to_string() };
    if let Err(error) = crate::store::write_json(&path, &notice) {
        log::warn!("note what became of the session list: {error:#}");
    }
}

/// What became of a damaged list since this was last asked.
pub fn take_notice() -> Result<Option<ListNotice>> {
    let path = crate::store::root()?.join(NOTICE);
    let notice = crate::store::read_json_opt_or_quarantine::<ListNotice>(&path)?;
    if notice.is_some() {
        std::fs::remove_file(&path)?;
    }
    Ok(notice)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, title: &str) -> SessionEntry {
        serde_json::from_value(serde_json::json!({
            "id": id, "projectPath": "/fixture", "cwd": "/fixture", "title": title,
            "created": "before", "modified": "before", "tabs": [],
        }))
        .unwrap()
    }

    fn ids(sessions: &[SessionEntry]) -> Vec<&str> {
        sessions.iter().map(|session| session.id.as_str()).collect()
    }

    fn copy() -> PathBuf {
        crate::store::root().unwrap().join(COPY)
    }

    fn copied() -> Vec<SessionEntry> {
        crate::store::read_json::<IndexFile>(&copy()).unwrap().unwrap().sessions
    }

    #[test]
    fn a_damaged_list_comes_back_from_its_last_good_copy_and_the_damaged_file_is_kept() {
        for damage in [&[0u8; 64][..], &b""[..], &b"{\"sessions\":[{\"id\":\"a\""[..]] {
            let _home = crate::store::temp_home();
            save(&[session("a", "First"), session("b", "Second")]).unwrap();
            let index = file_path().unwrap();
            std::fs::write(&index, damage).unwrap();

            assert_eq!(ids(&load().unwrap()), ["a", "b"]);
            // The index itself is whole again, for whoever reads it next.
            assert_eq!(crate::store::read_json::<IndexFile>(&index).unwrap().unwrap().sessions.len(), 2);
            let notice = take_notice().unwrap().unwrap();
            assert!(notice.restored);
            assert_eq!(std::fs::read(&notice.set_aside).unwrap(), damage);
            assert_eq!(take_notice().unwrap(), None, "it is said once");
        }
    }

    #[test]
    fn the_copy_is_written_for_a_new_or_removed_session_and_not_with_every_change() {
        let _home = crate::store::temp_home();
        save(&[session("a", "First")]).unwrap();
        for title in ["Second", "Third"] {
            update_session("a", |session| { session.title = title.into(); Ok(()) }).unwrap();
        }
        assert_eq!(get("a").unwrap().title, "Third");
        assert_eq!(copied()[0].title, "First");
        update(|sessions| { sessions.push(session("b", "New")); Ok(()) }).unwrap();
        assert_eq!(ids(&copied()), ["a", "b"]);
        assert_eq!(copied()[0].title, "Third");
        // A session that was deleted is not kept in the copy either.
        update(|sessions| { sessions.retain(|session| session.id == "b"); Ok(()) }).unwrap();
        assert_eq!(ids(&copied()), ["b"]);
    }

    #[test]
    fn a_list_that_could_not_be_put_right_is_put_right_by_a_later_read() {
        let _home = crate::store::temp_home();
        save(&[session("a", "First")]).unwrap();
        let index = file_path().unwrap();
        let held = transaction::write_lock(&index.with_extension("lock"), Duration::ZERO).unwrap();
        std::fs::write(&index, [0u8; 64]).unwrap();
        // Somebody else holds the lock: the chats are shown, and the damaged file is still there.
        assert_eq!(ids(&load().unwrap()), ["a"]);
        assert_eq!(std::fs::read(&index).unwrap(), [0u8; 64]);
        drop(held);
        assert_eq!(ids(&load().unwrap()), ["a"]);
        assert_eq!(crate::store::read_json::<IndexFile>(&index).unwrap().unwrap().sessions.len(), 1);
        update_session("a", |session| { session.title = "Changed".into(); Ok(()) }).unwrap();
        assert_eq!(get("a").unwrap().title, "Changed");
    }

    #[test]
    fn a_chat_brought_back_is_not_hidden_again_by_the_copy() {
        let _home = crate::store::temp_home();
        let mut aside = session("a", "First");
        aside.set_aside = Some(SetAside { until: None, at: "2026-01-01T00:00:00Z".into() });
        save(&[aside]).unwrap();
        assert!(copied()[0].set_aside.is_some());
        update_session("a", |session| { session.set_aside = None; Ok(()) }).unwrap();
        assert!(copied()[0].set_aside.is_none());
    }

    #[test]
    fn a_new_tab_is_in_the_copy_at_once() {
        let _home = crate::store::temp_home();
        save(&[session("a", "First")]).unwrap();
        update_session("a", |session| {
            session.tabs.push(serde_json::from_value(serde_json::json!({ "id": "tab", "harness": "claude", "created": "before" }))?);
            Ok(())
        })
        .unwrap();
        std::fs::write(file_path().unwrap(), [0u8; 64]).unwrap();
        assert_eq!(load().unwrap()[0].tabs[0].id, "tab");
    }

    #[test]
    fn a_change_to_an_emptied_list_does_not_save_an_empty_list() {
        let _home = crate::store::temp_home();
        save(&[session("a", "First"), session("b", "Second")]).unwrap();
        std::fs::write(file_path().unwrap(), b"").unwrap();
        update_session("a", |session| { session.title = "Changed".into(); Ok(()) }).unwrap();
        let sessions = load().unwrap();
        assert_eq!(ids(&sessions), ["a", "b"]);
        assert_eq!(sessions[0].title, "Changed");
        assert!(take_notice().unwrap().unwrap().restored);
    }

    #[test]
    fn a_reader_of_the_raw_list_does_not_move_it_away_before_the_copy_is_put_back() {
        let _home = crate::store::temp_home();
        save(&[session("a", "First")]).unwrap();
        std::fs::write(file_path().unwrap(), [0u8; 32]).unwrap();
        crate::store::log_path("a", "tab").unwrap();
        assert_eq!(ids(&load().unwrap()), ["a"]);
    }

    #[test]
    fn without_a_copy_the_list_begins_empty_and_says_where_the_damaged_file_is() {
        let _home = crate::store::temp_home();
        save(&[session("a", "First")]).unwrap();
        // The copy is damaged too: it is set aside as well.
        std::fs::write(copy(), [0u8; 8]).unwrap();
        std::fs::write(file_path().unwrap(), b"{corrupt").unwrap();
        assert!(load().unwrap().is_empty());
        let notice = take_notice().unwrap().unwrap();
        assert!(!notice.restored);
        assert_eq!(std::fs::read(notice.set_aside).unwrap(), b"{corrupt");
        assert!(!copy().exists());
    }

    #[test]
    fn a_damaged_list_is_never_quarantined_without_holding_the_write_lock() {
        let _home = crate::store::temp_home();
        let index = file_path().unwrap();
        std::fs::create_dir_all(index.parent().unwrap()).unwrap();
        std::fs::write(&index, b"{corrupt").unwrap();
        let _held = transaction::write_lock(&index.with_extension("lock"), Duration::from_secs(1)).unwrap();
        let (file, raw) = read(&index).unwrap();
        assert!(file.sessions.is_empty());
        assert!(raw.is_none());
        // The file stays untouched on disk while another writer holds the lock.
        assert_eq!(std::fs::read(&index).unwrap(), b"{corrupt");
        assert!(take_notice().unwrap().is_none());
    }
}
