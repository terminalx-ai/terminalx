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
