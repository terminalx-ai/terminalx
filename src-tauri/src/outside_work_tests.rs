use serde_json::{json, Value};

use super::*;
use crate::automations::{new_run, AutomationRunStatus, AutomationTrigger};
use crate::store::index;

const ISSUE: &str = "https://github.com/acme/web/issues/7";

/// A session with the tabs `author`, `second` and `person`, with `change` made to it.
fn session(change: Value) -> SessionEntry {
    let tab = |id: &str| json!({"id": id, "harness": "claude", "created": index::now()});
    let mut entry = json!({
        "id": "s1", "title": "Dates", "created": index::now(), "modified": index::now(), "projectPath": "/work/web", "cwd": "/work/web",
        "tabs": [tab("author"), tab("second"), tab("person")],
    });
    for (key, value) in change.as_object().unwrap() { entry[key] = value.clone(); }
    serde_json::from_value(entry).unwrap()
}

/// The tabs of `entry` whose conversations began from outside text.
fn outside(entry: &SessionEntry) -> Vec<&str> {
    entry.tabs.iter().filter(|tab| began_outside(entry, tab)).map(|tab| tab.id.as_str()).collect()
}

/// An Autopilot run of `author`, whose reviewer is `second`.
fn autopilot() {
    let pipeline = json!({
        "id": "p1", "projectPath": "/work/web", "branch": "dates", "stage": "review", "state": "working", "maxRounds": 3,
        "author": {"sessionId": "s1", "tabId": "author"}, "reviewer": {"sessionId": "s1", "tabId": "second"},
        "created": index::now(), "modified": index::now(),
    });
    crate::issue_pipeline::store::insert(&serde_json::from_value(pipeline).unwrap()).unwrap();
}

/// A run of the automation `watch`, started by `trigger`, and what its session says of it.
fn run(trigger: AutomationTrigger) -> Value {
    let mut run = new_run("watch", trigger, None, AutomationRunStatus::Running);
    run.run_id = "run-1".into();
    run.tab_id = Some("author".into());
    crate::store::automations::insert_run(run).unwrap();
    json!({"id": "watch", "name": "Watch", "runId": "run-1", "runNumber": 1})
}

fn issue() -> Value {
    json!({"provider": "github", "id": "7", "identifier": "#7", "title": "Dates", "url": ISSUE})
}

#[test]
fn a_persons_own_conversation_is_ordinary_with_autopilot_and_with_an_issue() {
    let _home = crate::store::temp_home();
    assert!(outside(&session(json!({}))).is_empty());
    autopilot();
    assert!(outside(&session(json!({}))).is_empty(), "nor is the reviewer Autopilot opened for it");
    assert!(outside(&session(json!({"issue": issue()}))).is_empty(), "started on an issue by a person");
    assert!(outside(&session(json!({"issue": issue(), "issueWork": {"link": "manual"}}))).is_empty(), "linked to one later");
}

#[test]
fn a_run_of_a_persons_own_prompt_is_ordinary() {
    for trigger in [AutomationTrigger::Scheduled, AutomationTrigger::Manual] {
        let _home = crate::store::temp_home();
        autopilot();
        assert!(outside(&session(json!({"automation": run(trigger)}))).is_empty(), "{trigger:?}");
    }
}

#[test]
fn the_mark_decides_whatever_became_of_the_session() {
    let _home = crate::store::temp_home();
    let mut entry = session(json!({}));
    mark(&mut entry.tabs[0], &Source { kind: "github".into(), identifier: Some("#7".into()), url: Some(ISSUE.into()) });
    assert_eq!(outside(&entry), ["author"]);
    let saved: SessionEntry = serde_json::from_str(&serde_json::to_string(&entry).unwrap()).unwrap();
    assert_eq!(outside(&saved), ["author"], "after a restart");
    let source: Source = serde_json::from_value(saved.tabs[0].unknown[STARTED_FROM].clone()).unwrap();
    assert_eq!((source.identifier.as_deref(), source.url.as_deref()), (Some("#7"), Some(ISSUE)));
    entry.tabs[0].unknown.insert(STARTED_FROM.into(), json!(7));
    assert_eq!(outside(&entry), ["author"], "whatever is written in it");
}

#[test]
fn a_copy_and_a_tab_beside_it_have_the_mark_and_a_persons_new_tab_has_none() {
    let _home = crate::store::temp_home();
    let mut entry = session(json!({}));
    mark(&mut entry.tabs[0], &Source::event("event"));
    index::save(std::slice::from_ref(&entry)).unwrap();
    assert!(marked(&crate::session_fork::forked_tab(&entry.tabs[0], &index::now())));
    let new = crate::session_ops::NewTab { harness: "codex".into(), transport: Default::default(), model: String::new(), effort: None, permission_mode: None };
    let beside = crate::session_ops::add_tab_entry_beside("s1", &new, &entry.tabs[0]).unwrap();
    let own = crate::session_ops::add_tab_entry("s1", &new).unwrap();
    let after = index::get("s1").unwrap();
    assert_eq!(outside(&after), ["author", beside.id.as_str()]);
    assert!(!marked(after.tab(&own.id).unwrap()));
    let of_a_person = crate::session_ops::add_tab_entry_beside("s1", &new, &entry.tabs[2]).unwrap();
    assert!(!marked(&of_a_person));
}

#[test]
fn a_run_from_before_the_mark_is_known_by_what_started_it() {
    for trigger in [AutomationTrigger::Issue, AutomationTrigger::LinearIssue, AutomationTrigger::JiraIssue, AutomationTrigger::PullRequest, AutomationTrigger::Event] {
        let _home = crate::store::temp_home();
        let automation = run(trigger);
        assert_eq!(outside(&session(json!({"automation": automation}))), ["author"], "{trigger:?}");
        autopilot();
        assert_eq!(outside(&session(json!({"automation": automation}))), ["author", "second"], "{trigger:?}, with its reviewer");
        let touched = json!({"automation": automation, "issue": issue(), "issueWork": {"link": "manual"}, "cwd": "/work/elsewhere"});
        assert_eq!(outside(&session(touched)), ["author", "second"], "{trigger:?}, a person had a hand in it since");
    }
}

#[test]
fn a_run_that_is_no_longer_kept_is_known_by_its_issue() {
    let _home = crate::store::temp_home();
    let gone = json!({"id": "watch", "name": "Watch", "runId": "run-9", "runNumber": 9});
    assert_eq!(outside(&session(json!({"automation": gone, "issue": issue()}))), ["author"]);
    assert!(outside(&session(json!({"automation": gone}))).is_empty());
}

/// Listeners hear of the session with the mark on it: a window may open the
/// conversation at once.
#[test]
fn a_session_from_outside_has_the_mark_when_it_is_first_told_of() {
    let _home = crate::store::temp_home();
    let project = tempfile::tempdir().unwrap();
    let sink = crate::sink::BroadcastSink::new(16);
    let told = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let hears = told.clone();
    crate::sink::EventSink::listen(&sink, "session_created", Box::new(move |payload| hears.lock().unwrap().push(serde_json::from_str(payload).unwrap())));
    let request = || serde_json::from_value::<crate::session_ops::NewSession>(json!({"projectPath": project.path(), "useWorktree": false, "onMain": true, "tab": {"harness": "claude"}})).unwrap();
    let marked_one = crate::session_ops::create_session_from_outside(&sink, request(), &Source::pull_request(12, "https://github.com/acme/web/pull/12")).unwrap();
    let ordinary = crate::session_ops::create_session_blocking(&sink, request()).unwrap();
    assert!(marked(&marked_one.tabs[0]) && !marked(&ordinary.tabs[0]));
    let told = told.lock().unwrap();
    assert_eq!(told[0]["tabs"][0][STARTED_FROM], json!({"kind": "github", "identifier": "#12", "url": "https://github.com/acme/web/pull/12"}));
    assert!(told[1]["tabs"][0].get(STARTED_FROM).is_none());
}
