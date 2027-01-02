//! What reading the index copies: only what the reader asked for, however many
//! sessions there are.
use super::*;
use serde_json::json;

fn seed(count: usize) {
    let sessions: Vec<SessionEntry> = (0..count).map(|n| serde_json::from_value(json!({
        "id": format!("session-{n}"), "projectPath": "/repo", "cwd": "/repo", "title": format!("Chat {n}"),
        "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
        "tabs": [{ "id": format!("tab-{n}"), "harness": "claude", "created": "2026-01-01T00:00:00Z" }]
    })).unwrap()).collect();
    save(&sessions).unwrap();
}

/// How many sessions `read` copied, with what it returned.
fn copies<R>(read: impl FnOnce() -> R) -> (usize, R) {
    TEST_COPIES.with(|copies| copies.set(0));
    let result = read();
    (TEST_COPIES.with(std::cell::Cell::get), result)
}

fn message(session: &str, tab: &str) {
    let event = serde_json::from_value(json!({
        "id": "event", "harness": "claude", "seq": 1, "sessionId": session, "tabId": tab, "ts": "2026-02-03T04:05:06.000Z", "messageTs": "2026-02-03T04:05:06.000Z",
        "payload": { "type": "assistant_text", "id": "m", "text": "Done." }
    })).unwrap();
    crate::store::message_activity::record(&event).unwrap();
}

#[test]
fn what_is_kept_beside_the_sessions_is_read_without_copying_one() {
    let _home = crate::store::temp_home();
    seed(20);
    set_tab_layout("/repo", TabLayout { order: vec!["agent:tab-3".into()], ..Default::default() }).unwrap();
    set_sidebar_order(SidebarOrderPatch { custom: Some(true), ..Default::default() }).unwrap();
    close_tab("session-4", "tab-4", true).unwrap();
    let (copied, (tabs, order)) = copies(|| (tab_state().unwrap(), sidebar_order().unwrap()));
    assert_eq!((tabs.workspaces.len(), tabs.closed.len(), order.sessions.len()), (1, 1, 20));
    assert_eq!(copied, 0);
    assert_eq!(copies(|| (is_closed_tab("session-4", "tab-4").unwrap(), is_closed_tab("session-3", "tab-3").unwrap())), (0, (true, false)));
    assert_eq!(copies(|| local_sections::load().unwrap().sections.len()), (0, 0));
}

#[test]
fn a_look_at_every_session_copies_none_and_a_pick_copies_only_its_own() {
    let _home = crate::store::temp_home();
    seed(20);
    message("session-7", "tab-7");
    assert_eq!(copies(|| stored().unwrap().iter().filter(|session| session.title.ends_with('7')).count()), (0, 2));

    // Whatever way one is taken, it is as the whole list has it, message times and all.
    let whole = load().unwrap().remove(7);
    assert_eq!(whole.unknown["lastMessageAt"], "2026-02-03T04:05:06.000Z");
    assert_eq!(copies(|| get("session-7").unwrap()), (1, whole.clone()));
    assert_eq!(copies(|| find("session-7").unwrap()), (1, Some(whole.clone())));
    assert_eq!(copies(|| matching(|session| session.id == "session-7").unwrap()), (1, vec![whole]));

    assert_eq!(copies(|| find("gone").unwrap()), (0, None));
    assert!(get("gone").unwrap_err().to_string().contains("session gone not found"));
}

#[test]
fn a_look_keeps_what_it_saw_while_the_index_changes() {
    let _home = crate::store::temp_home();
    seed(2);
    let before = stored().unwrap();
    update_session("session-0", |session| { session.title = "Renamed".into(); Ok(()) }).unwrap();
    assert_eq!((before[0].title.as_str(), stored().unwrap()[0].title.as_str()), ("Chat 0", "Renamed"));
}

#[test]
fn stored_by_id_and_find_stored_avoid_scanning_or_hydrating_sidecars() {
    let _home = crate::store::temp_home();
    seed(20);
    message("session-7", "tab-7");

    // Borrowed O(1) lookup copies nothing and does not hydrate message-activity sidecars.
    let (copied, found_title) = copies(|| {
        let all = stored().unwrap();
        assert!(all.by_id("gone").is_none());
        let session = all.by_id("session-7").unwrap();
        assert!(!session.unknown.contains_key("lastMessageAt"));
        session.title.clone()
    });
    assert_eq!((copied, found_title.as_str()), (0, "Chat 7"));

    // Owned stored lookup copies only the single matched session and skips sidecars.
    let (copied, stored_one) = copies(|| find_stored("session-7").unwrap());
    let stored_one = stored_one.unwrap();
    assert_eq!(copied, 1);
    assert_eq!(stored_one.title, "Chat 7");
    assert!(!stored_one.unknown.contains_key("lastMessageAt"));
    assert_eq!(copies(|| find_stored("gone").unwrap()), (0, None));

    // Hydrated lookup still projects message-activity sidecars on demand.
    let hydrated = find("session-7").unwrap().unwrap();
    assert_eq!(hydrated.unknown["lastMessageAt"], "2026-02-03T04:05:06.000Z");
}

#[test]
fn idling_orphaned_tabs_skips_rewriting_index_when_boot_is_clean() {
    let _home = crate::store::temp_home();
    seed(10);
    let path = file_path().unwrap();
    let mtime_before = std::fs::metadata(&path).unwrap().modified().unwrap();
    let bytes_before = std::fs::read(&path).unwrap();

    TEST_WRITES.with(|writes| writes.set(0));
    let (copied, changed) = copies(|| {
        idle_orphaned_tabs_except(&Default::default(), &Default::default(), &Default::default(), &Default::default()).unwrap()
    });
    assert!(!changed);
    assert_eq!(copied, 0);
    assert_eq!(TEST_WRITES.with(std::cell::Cell::get), 0, "clean boot must not rewrite index.json");
    assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), mtime_before);
    assert_eq!(std::fs::read(&path).unwrap(), bytes_before);
}

#[test]
fn idling_orphaned_tabs_skips_write_when_only_handed_over_tabs_are_active_and_resets_orphans() {
    let _home = crate::store::temp_home();
    let aside = json!({ "until": null, "at": "2026-12-30T10:00:00Z" });
    let sessions: Vec<SessionEntry> = serde_json::from_value(json!([
        {
            "id": "lead", "projectPath": "/repo", "cwd": "/repo", "title": "Lead",
            "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
            "setAside": aside,
            "tabs": [{ "id": "lead-tab", "harness": "claude", "created": "2026-01-01T00:00:00Z", "status": "idle" }]
        },
        {
            "id": "child", "projectPath": "/repo", "cwd": "/repo", "title": "Child",
            "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
            "parent": { "sessionId": "lead" },
            "tabs": [{
                "id": "child-tab", "harness": "claude", "created": "2026-01-01T00:00:00Z",
                "status": "in_progress", "front": "by_hand", "pane": "followed:1"
            }]
        }
    ])).unwrap();
    save(&sessions).unwrap();

    // When the active tab and its pane are handed over, nothing is rewritten.
    let kept_tabs = std::collections::HashSet::from([("child".to_string(), "child-tab".to_string())]);
    let kept_panes = std::collections::HashSet::from(["followed:1".to_string()]);
    TEST_WRITES.with(|writes| writes.set(0));
    assert!(!idle_orphaned_tabs_except(&kept_tabs, &kept_panes, &Default::default(), &Default::default()).unwrap());
    assert_eq!(TEST_WRITES.with(std::cell::Cell::get), 0);

    // Without handover, the orphaned tab is idled, loses its pane, and brings back its parent.
    assert!(idle_orphaned_tabs_except(&Default::default(), &Default::default(), &Default::default(), &Default::default()).unwrap());
    assert_eq!(TEST_WRITES.with(std::cell::Cell::get), 1);
    let child = find_stored("child").unwrap().unwrap();
    assert_eq!(child.tabs[0].status, TabStatus::Idle);
    assert_eq!(child.tabs[0].follow.front, Front::Agent);
    assert_eq!(child.tabs[0].follow.pane, None);
    assert!(find_stored("lead").unwrap().unwrap().set_aside.is_none());

    // A second call after recovery is now clean and performs zero writes.
    TEST_WRITES.with(|writes| writes.set(0));
    assert!(!idle_orphaned_tabs_except(&Default::default(), &Default::default(), &Default::default(), &Default::default()).unwrap());
    assert_eq!(TEST_WRITES.with(std::cell::Cell::get), 0);
}

/// A chat that waits for somebody still does after a start, which writes nothing for it either. What had a time to go on
/// by itself has none, and a session whose turn may yet go on stays set aside.
#[test]
fn a_start_leaves_what_waits_and_takes_the_timers() {
    let _home = crate::store::temp_home();
    let sessions: Vec<SessionEntry> = serde_json::from_value(json!([
        { "id": "asks", "projectPath": "/repo", "cwd": "/repo", "title": "Asks", "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
          "tabs": [{ "id": "t", "harness": "claude", "created": "2026-01-01T00:00:00Z", "status": "waiting" }] },
        { "id": "timed", "projectPath": "/repo", "cwd": "/repo", "title": "Timed", "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
          "setAside": { "until": null, "at": "2026-12-30T10:00:00Z" },
          "tabs": [{ "id": "t", "harness": "claude", "created": "2026-01-01T00:00:00Z", "status": "in_progress" }] }
    ])).unwrap();
    save(&sessions).unwrap();
    let tab = |session: &str| std::collections::HashSet::from([(session.to_string(), "t".to_string())]);
    let start = || idle_orphaned_tabs_except(&Default::default(), &Default::default(), &tab("asks"), &tab("timed")).unwrap();
    assert!(start());
    assert_eq!(find_stored("asks").unwrap().unwrap().tabs[0].status, TabStatus::Waiting);
    let timed = find_stored("timed").unwrap().unwrap();
    assert_eq!((timed.tabs[0].status, timed.set_aside.is_some()), (TabStatus::Idle, true));
    TEST_WRITES.with(|writes| writes.set(0));
    assert!(!start());
    assert_eq!(TEST_WRITES.with(std::cell::Cell::get), 0, "what waits is not written again");

    update_tab("asks", "t", |tab| { tab.set_goes_on_at(Some(1)); Ok(()) }).unwrap();
    assert!(start());
    assert_eq!(find_stored("asks").unwrap().unwrap().tabs[0].goes_on_at(), None);
}
