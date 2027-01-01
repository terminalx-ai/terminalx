use std::sync::Arc;

use serde_json::json;

use super::cut_off::*;
use super::owner::TurnOwner;
use super::tests::{temp_store_path, MockDispatcher, RecordingSink};
use super::*;
use crate::events::AgentEvent;

const NOW: i64 = 1_800_000_000_000;

fn event(seq: u64, payload: serde_json::Value) -> AgentEvent {
    let ts = chrono::DateTime::from_timestamp_millis(NOW - 60_000 + seq as i64).unwrap().to_rfc3339();
    serde_json::from_value(json!({ "id": format!("e{seq}"), "sessionId": "s", "tabId": "t", "harness": "claude", "seq": seq, "ts": ts, "payload": payload })).unwrap()
}

fn started(seq: u64, call: &str, title: &str) -> AgentEvent {
    event(seq, json!({ "type": "tool_call_started", "callId": call, "name": "Bash", "toolType": "shell", "input": {}, "title": title }))
}

fn asked() -> Vec<AgentEvent> {
    vec![event(5, json!({ "type": "user_message", "text": "Release it" })), event(6, json!({ "type": "turn_started" }))]
}

fn left_open(events: &[AgentEvent], since: u64, now_ms: i64) -> Option<Vec<String>> { super::cut_off::left_open(events, since, now_ms, &Default::default()) }

fn request() -> ArmAutoResumeRequest {
    ArmAutoResumeRequest { session_id: "s".into(), tab_id: "t".into(), resets_at_ms: 0, window: None, is_swarm_worker: false, swarm_id: None, worker_name: None }
}

fn worker(path: Option<std::path::PathBuf>) -> (Arc<AutoResumeWorker>, Arc<MockDispatcher>) {
    let worker = AutoResumeWorker::new(path);
    let dispatcher = Arc::new(MockDispatcher::default());
    worker.attach_runtime(Arc::new(RecordingSink::default()), dispatcher.clone());
    (worker, dispatcher)
}

fn cut_off(cause: Cause) -> CutOff { CutOff { cause, unfinished: Vec::new() } }

#[test]
fn only_an_agent_that_lost_its_provider_was_cut_off() {
    let ended = |status: &str, detail: Option<&str>, text: Option<&str>, refused: bool| {
        serde_json::from_value::<Payload>(json!({ "type": "turn_completed", "status": status, "detail": detail, "finalText": text, "authFailed": refused })).unwrap()
    };
    for words in ["API Error: Connection error.", "stream disconnected before completion: error sending request for url", "request to https://example.com failed, reason: getaddrinfo ENOTFOUND", "The connection was lost. The process outcome is unknown."] {
        assert!(connection_lost(&ended("error", Some(words), None, false)), "{words}");
        assert!(connection_lost(&ended("error", None, Some(words), false)), "{words}");
        // Stopped by a person, ended well, or refused its sign-in.
        assert!(!connection_lost(&ended("aborted", Some(words), None, false)), "{words}");
        assert!(!connection_lost(&ended("ok", Some(words), None, false)), "{words}");
        assert!(!connection_lost(&ended("error", Some(words), None, true)), "{words}");
    }
    for words in ["You've hit your usage limit. Connection closed.", "OAuth token has expired: connection refused", "prompt is too long", "429 too many requests", "The agent exited unexpectedly (code 1).", "I cannot help with that.", ""] {
        assert!(!connection_lost(&ended("error", Some(words), None, false)), "{words}");
    }
    let reply = format!("{} The server said: connection reset.", "I looked at the logs. ".repeat(40));
    assert!(!connection_lost(&ended("error", None, Some(&reply), false)), "a reply about a connection");
}

#[test]
fn a_turn_is_open_only_while_its_transcript_shows_no_end() {
    let with = |more: Vec<AgentEvent>| [asked(), more].concat();
    assert_eq!(left_open(&with(vec![]), 5, NOW), Some(vec![]));
    // The runtime ends its agents on the way out, which is no end of the work.
    assert_eq!(left_open(&with(vec![event(7, json!({ "type": "turn_completed", "status": "aborted" }))]), 5, NOW), Some(vec![]));
    for status in ["ok", "error"] {
        assert_eq!(left_open(&with(vec![event(7, json!({ "type": "turn_completed", "status": status }))]), 5, NOW), None, "{status}");
    }
    let running = with(vec![
        started(7, "a", "cargo test"),
        event(8, json!({ "type": "tool_call_completed", "callId": "a", "result": { "text": "ok" } })),
        started(9, "b", "git push origin main\nsecond line"),
    ]);
    assert_eq!(left_open(&running, 5, NOW), Some(vec!["git push origin main".to_string()]));
    // Too long ago, and a mark whose message is not there.
    assert_eq!(left_open(&running, 5, NOW + TAKEN_UP_WITHIN_MS), None);
    assert_eq!(left_open(&running, 50, NOW), None);
    // It waits for the person: their answer goes on with it, not a word from here.
    let question = json!({ "type": "questions_asked", "requestId": "q", "toolUseId": "", "questions": [{ "question": "Ship it?", "multiSelect": false, "options": [], "freeText": true }] });
    let lapsed = json!({ "type": "permission_decided", "requestId": "q", "allowed": false, "label": "Lapsed", "automatic": true });
    let answered = json!({ "type": "permission_decided", "requestId": "q", "allowed": true, "label": "Answered", "automatic": false });
    assert_eq!(left_open(&with(vec![event(7, question.clone())]), 5, NOW), None);
    assert_eq!(left_open(&with(vec![event(7, question.clone()), event(8, lapsed)]), 5, NOW), None);
    assert_eq!(left_open(&with(vec![event(7, question), event(8, answered)]), 5, NOW), Some(vec![]));
}

/// As the agents report them: a chat in the window tells one call three times, not always with its command.
#[test]
fn each_call_that_may_have_run_is_named_once_and_none_that_was_not_allowed() {
    let call = |seq, id: &str, name: &str, input: serde_json::Value| event(seq, json!({ "type": "tool_call_started", "callId": id, "name": name, "toolType": "shell", "input": input }));
    let card = |seq, request: &str, id: &str| event(seq, json!({ "type": "permission_requested", "requestId": request, "toolUseId": id, "toolName": "Bash", "input": {}, "options": [] }));
    let decided = |seq, request: &str, allowed: bool, label: &str| event(seq, json!({ "type": "permission_decided", "requestId": request, "allowed": allowed, "label": label, "automatic": false }));
    let push = json!({ "command": "git push", "description": "Push it" });
    let told = |more: Vec<AgentEvent>| {
        let calls = vec![call(7, "a", "Bash", json!({})), call(8, "a", "Bash", push.clone()), call(9, "a", "Bash", json!({})), call(10, "b", "commandExecution", json!({ "command": "make release", "cwd": "/w" })), card(11, "r", "a")];
        let events = [asked(), calls, more].concat();
        unfinished(&events, &asking(&events))
    };
    let (first, second) = ("Bash git push", "make release");
    assert_eq!(told(vec![decided(12, "r", true, "Allow once")]), [first, second]);
    assert_eq!(told(vec![]), [second], "its card still waited");
    for label in ["Deny", "Cancelled"] { assert_eq!(told(vec![decided(12, "r", false, label)]), [second], "{label}"); }
    // The agent's own terminal took the question over: it may have been allowed there.
    assert_eq!(told(vec![decided(12, "r", false, "Lapsed")]), [first, second]);
    let done = |seq, id: &str| event(seq, json!({ "type": "tool_call_completed", "callId": id, "result": { "text": "ok" } }));
    assert_eq!(told(vec![decided(12, "r", true, "Allow once"), done(13, "a"), call(14, "a", "Bash", push.clone())]), [second], "told again after its end");
    let next = event(14, json!({ "type": "user_message", "text": "Once more" }));
    assert_eq!(told(vec![done(12, "a"), done(13, "b"), next, call(15, "b", "commandExecution", json!({ "command": "make release", "cwd": "/w" }))]), [second], "the same name in the next turn");
}

/// The chat may be opened before anybody asks what was cut off, by a window, a phone or a command: that writes the card
/// down as lapsed, with its call. What the agent is told is the same then.
#[test]
fn a_command_whose_card_was_open_at_the_end_is_not_named_whoever_read_the_chat_first() {
    let call = |seq, id: &str, input: serde_json::Value| event(seq, json!({ "type": "tool_call_started", "callId": id, "name": "commandExecution", "toolType": "other", "input": input }));
    let card = |seq, id: &str| event(seq, json!({ "type": "permission_requested", "requestId": format!("r-{id}"), "toolUseId": id, "toolName": "item/commandExecution/requestApproval", "input": { "command": "make release" }, "options": [] }));
    let lapsed = |seq, id: &str, call: Option<&str>| event(seq, json!({ "type": "permission_decided", "requestId": format!("r-{id}"), "toolUseId": call, "allowed": false, "label": "Lapsed", "automatic": true }));
    let told = |more: Vec<AgentEvent>| {
        let events = [asked(), vec![call(7, "a", json!("/bin/zsh -lc 'make release'")), card(8, "a")], more].concat();
        unfinished(&events, &asking(&events))
    };
    assert!(told(vec![]).is_empty(), "nobody opened it");
    assert!(told(vec![lapsed(9, "a", Some("a"))]).is_empty(), "opened first");
    // The agent's own terminal took the question over: it may have been allowed there. Codex in a window gives a
    // command as plain text.
    assert_eq!(told(vec![lapsed(9, "a", None)]), ["/bin/zsh -lc 'make release'"]);
    // An agent may count its calls anew: a card of an earlier turn says nothing of this one's command.
    let next = event(10, json!({ "type": "user_message", "text": "Once more" }));
    assert_eq!(told(vec![lapsed(9, "a", Some("a")), next.clone(), call(11, "a", json!({ "command": "make test" }))]), ["make test"]);
    assert_eq!(told(vec![next, call(11, "a", json!({ "command": "make test" }))]), ["make test"]);
}

/// Native Codex has every message queued, and says with the turn's start which one it answers.
#[test]
fn a_call_of_an_earlier_turn_is_not_named_again() {
    let message = |seq| event(seq, json!({ "type": "user_message", "text": "Go on", "queued": true }));
    let begun = |seq, prompt: Option<u64>| event(seq, json!({ "type": "turn_started", "promptSeq": prompt }));
    let call = |seq, id: &str| event(seq, json!({ "type": "tool_call_started", "callId": id, "name": "commandExecution", "toolType": "shell", "input": { "command": format!("make {id}") } }));
    let aborted = event(9, json!({ "type": "turn_completed", "status": "aborted" }));
    let earlier = vec![message(5), begun(6, Some(5)), call(7, "old"), aborted];
    let told = |later: Vec<AgentEvent>| unfinished(&[earlier.clone(), later].concat(), &Default::default());
    assert_eq!(told(vec![]), ["make old"], "it is the last turn");
    assert!(told(vec![message(10), begun(11, Some(10))]).is_empty());
    assert_eq!(told(vec![message(10), begun(11, Some(10)), call(12, "new")]), ["make new"]);
    let lost = event(13, json!({ "type": "turn_completed", "status": "error", "detail": "Connection error." }));
    assert_eq!(told(vec![message(10), begun(11, Some(10)), call(12, "new"), lost]), ["make new"], "over a lost connection");
    // A message sent into the turn ends nothing, and neither does its start told twice, or work that nobody asked for.
    assert_eq!(told(vec![message(10), begun(11, Some(10)), call(12, "new"), message(13), call(14, "more")]), ["make new", "make more"]);
    assert_eq!(told(vec![message(10), begun(11, Some(10)), call(12, "new"), begun(13, Some(10))]), ["make new"]);
    assert_eq!(told(vec![begun(11, None), call(12, "own")]), ["make old", "make own"]);
}

/// A command that its sandbox stopped has run already when Codex asks to run it without one.
#[test]
fn a_call_whose_card_came_while_it_ran_may_have_run() {
    let told = |card: serde_json::Value, decided: Option<&str>| {
        let mut events = asked();
        events.push(event(7, json!({ "type": "tool_call_started", "callId": "a", "name": "commandExecution", "toolType": "shell", "input": { "command": "make" } })));
        events.push(event(8, json!({ "type": "permission_requested", "requestId": "r", "toolUseId": "a", "toolName": "item/commandExecution/requestApproval", "input": card, "options": [] })));
        if let Some(label) = decided { events.push(event(9, json!({ "type": "permission_decided", "requestId": "r", "allowed": false, "label": label, "automatic": true }))); }
        unfinished(&events, &asking(&events))
    };
    for decided in [None, Some("Cancelled"), Some("Deny")] {
        for before in [json!({ "command": "make" }), json!({ "command": "make", "reason": "It needs the network", "approvalId": null })] {
            assert!(told(before.clone(), decided).is_empty(), "{before} {decided:?}");
        }
        for during in [json!({ "reason": "command failed; retry without sandbox?" }), json!({ "approvalId": "part" }), json!({ "networkApprovalContext": { "host": "example.com" } })] {
            assert_eq!(told(during.clone(), decided), ["make"], "{during} {decided:?}");
        }
    }
}

#[test]
fn the_agent_is_told_what_happened_and_what_may_have_run() {
    let (worker, sent) = worker(None);
    let unfinished = vec!["git push origin main".to_string()];
    worker.continue_cut_off(request(), CutOff { cause: Cause::Restarted, unfinished }, 0, worker.tab_revision("s", "t"), NOW).unwrap().unwrap();
    assert_eq!(worker.process_due(NOW + 9_000), 0, "not at once");
    assert_eq!(worker.process_due(NOW + 10_000), 1);
    assert_eq!(worker.process_due(NOW + 3_600_000), 0, "and never twice");
    let said = sent.sent.lock().unwrap()[0].2.clone();
    assert!(said.contains("restarted") && said.contains(AUTO_RESUME_PROMPT) && said.contains("- git push origin main") && said.contains("before you run it again"), "{said}");

    let entry = |cause, unfinished| { let mut entry = worker.get("s", "t").unwrap(); entry.cut_off = Some(CutOff { cause, unfinished }); entry };
    let lost = prompt(&entry(Cause::Disconnected, Vec::new()));
    assert!(lost.contains("connection was lost") && lost.contains("before you do it again"), "{lost}");
    let many = prompt(&entry(Cause::Restarted, (0..20).map(|n| format!("call {n}")).collect()));
    assert!(many.contains("- call 7\n- and 12 more") && !many.contains("call 8"), "{many}");
    // A limit's own timer says what it always said.
    let mut limit = worker.get("s", "t").unwrap();
    limit.cut_off = None;
    assert_eq!(prompt(&limit), AUTO_RESUME_PROMPT);
}

#[test]
fn it_tries_three_times_with_growing_pauses_and_then_leaves_it_to_a_person() {
    let (worker, sent) = worker(None);
    let mut now = NOW;
    let mut waits = Vec::new();
    for _ in 0..3 {
        let entry = worker.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, worker.tab_revision("s", "t"), now).unwrap().unwrap();
        waits.push(entry.resume_at_ms - now);
        now = entry.resume_at_ms;
        assert_eq!(worker.process_due(now), 1);
    }
    assert_eq!(waits, [10_000, 60_000, 300_000]);
    let last = worker.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, worker.tab_revision("s", "t"), now).unwrap().unwrap();
    assert_eq!(last.status, AutoResumeStatus::Exhausted);
    assert_eq!(worker.process_due(now + MAX_WAIT_MS), 0);
    assert_eq!(sent.sent.lock().unwrap().len(), 3);
    // A turn that ends well starts the count anew.
    worker.on_turn_succeeded_at("s", "t", now);
    assert_eq!(worker.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, worker.tab_revision("s", "t"), now).unwrap().unwrap().status, AutoResumeStatus::Armed);
}

#[test]
fn whoever_reports_the_end_of_a_turn_can_ask_whether_it_goes_on() {
    let (worker, sent) = worker(None);
    let cut = |now: i64| worker.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, worker.tab_revision("s", "t"), now).unwrap().unwrap();
    assert!(!worker.goes_on("s", "t"));
    // Whoever asks while it is being found out waits for the answer.
    let deciding = worker.deciding("s", "t");
    assert!(worker.goes_on("s", "t") && !worker.goes_on("s", "another"));
    let asking = { let worker = worker.clone(); std::thread::spawn(move || { worker.wait_until_decided("s", "t"); worker.goes_on("s", "t") }) };
    std::thread::sleep(Duration::from_millis(50));
    assert!(!asking.is_finished());
    let mut now = cut(NOW).resume_at_ms;
    drop(deciding);
    assert!(asking.join().unwrap(), "it goes on");
    // Looked at, and not set: the end is the end.
    drop(worker.deciding("s", "another"));
    worker.wait_until_decided("s", "another");
    assert!(!worker.goes_on("s", "another"));

    // Sent it is a turn like any other, and after the third try it is over.
    for _ in 0..3 {
        assert_eq!(worker.process_due(now), 1);
        assert!(!worker.goes_on("s", "t"));
        now = cut(now).resume_at_ms;
    }
    assert!(!worker.goes_on("s", "t"), "out of tries");
    assert_eq!(sent.timers.lock().unwrap().last().unwrap().0, AutoResumeStatus::Exhausted);
}

#[test]
fn a_timer_that_ends_without_a_turn_is_told() {
    let (worker, sent) = worker(None);
    let cut = || worker.continue_cut_off(request(), cut_off(Cause::Restarted), 0, worker.tab_revision("s", "t"), NOW).unwrap().unwrap();
    let last = || sent.timers.lock().unwrap().last().cloned().unwrap();
    cut();
    assert_eq!(last(), (AutoResumeStatus::Armed, None));
    worker.cancel("s", "t", "user_cancelled").unwrap();
    assert_eq!(last(), (AutoResumeStatus::Cancelled, Some("user_cancelled".into())));
    assert!(!worker.goes_on("s", "t"));
    let due = cut().resume_at_ms;
    *sent.fail_next.lock().unwrap() = true;
    worker.process_due(due);
    assert_eq!(last(), (AutoResumeStatus::Failed, None));
    // Neither is a turn that ended well afterwards, nor a limit's own timer.
    let known = sent.timers.lock().unwrap().len();
    worker.on_turn_succeeded("s", "t");
    worker.arm_at(ArmAutoResumeRequest { resets_at_ms: NOW, ..request() }, NOW).unwrap();
    assert!(worker.goes_on("s", "t") && !worker.cut_off_goes_on("s", "t"));
    worker.cancel("s", "t", "user_cancelled").unwrap();
    assert_eq!(sent.timers.lock().unwrap().len(), known);
}

/// After a try that did not help the next one waits longer, and after three it is a person's. All that was about one
/// message: with the next one it begins anew.
#[test]
fn the_tries_for_one_message_do_not_count_for_the_next() {
    let (worker, _) = worker(None);
    let cut = |now: i64| worker.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, worker.tab_revision("s", "t"), now).unwrap().unwrap();
    worker.note_own_turn("s", "t", 5);
    let (mut now, mut waits) = (NOW, Vec::new());
    for _ in 0..4 {
        let entry = cut(now);
        waits.push((entry.resume_at_ms - now, entry.status));
        now = entry.resume_at_ms;
        worker.process_due(now);
    }
    assert_eq!(waits[..3], [(10_000, AutoResumeStatus::Armed), (60_000, AutoResumeStatus::Armed), (300_000, AutoResumeStatus::Armed)]);
    assert_eq!(waits[3].1, AutoResumeStatus::Exhausted);
    worker.note_own_turn("s", "t", 50);
    assert!(worker.get("s", "t").is_none());
    let entry = cut(now);
    assert_eq!((entry.resume_at_ms - now, entry.status), (10_000, AutoResumeStatus::Armed));
    // A timer that runs is nobody's to forget here: writing ends it elsewhere.
    worker.note_own_turn("s", "t", 51);
    assert!(worker.goes_on("s", "t"));
}

#[test]
fn nothing_goes_on_after_a_person_stopped_all_agents() {
    // Ended by an update or a crash, each turn is taken up once.
    let path = temp_store_path("all-stopped");
    let (before, _) = worker(Some(path.clone()));
    before.note_own_turn("s", "t", 5);
    before.runtime_ends();
    let (after, _) = worker(Some(path.clone()));
    assert_eq!(after.take_cut_off_turns(|_, _| false).into_iter().map(|(session, tab, seq, _)| (session, tab, seq)).collect::<Vec<_>>(), [("s".to_string(), "t".to_string(), 5)]);

    // Stopped by a person: one at work, one that waited to go on, and one that begins while all are being stopped.
    after.note_own_turn("s", "t", 6);
    after.note_turn("s", "member", 8, &TurnOwner::Member { user: "member".into() });
    after.continue_cut_off(ArmAutoResumeRequest { tab_id: "waits".into(), ..request() }, cut_off(Cause::Disconnected), 0, after.tab_revision("s", "waits"), NOW).unwrap().unwrap();
    assert_eq!(after.all_stopped_by_a_person().into_iter().collect::<Vec<_>>(), ["s"]);
    after.note_own_turn("s", "late", 7);
    // What stopping each of them does afterwards changes nothing about it.
    after.runtime_ends();
    after.on_session_stopped("s", "t");
    let (next, sent) = worker(Some(path));
    assert!(next.take_cut_off_turns(|_, _| false).is_empty());
    assert_eq!(next.process_due(NOW + MAX_WAIT_MS), 0);
    assert!(sent.sent.lock().unwrap().is_empty());
    for tab in ["t", "waits", "member"] {
        let entry = next.get("s", tab).unwrap();
        assert_eq!((entry.status, entry.cancel_reason.as_deref()), (AutoResumeStatus::Cancelled, Some(ALL_STOPPED)), "{tab}");
        assert!(entry.cut_off.is_some() && !next.goes_on("s", tab), "{tab}");
    }
    assert!(next.get("s", "late").is_none());
}

#[test]
fn that_all_were_stopped_is_written_once_more_when_the_first_time_failed() {
    let path = temp_store_path("all-stopped-again");
    // Nothing can be written where a folder stands.
    std::fs::create_dir_all(&path).unwrap();
    let (before, _) = worker(Some(path.clone()));
    before.note_own_turn("s", "t", 5);
    before.all_stopped_by_a_person();
    std::fs::remove_dir(&path).unwrap();
    before.runtime_ends();
    let (after, _) = worker(Some(path));
    assert!(after.take_cut_off_turns(|_, _| false).is_empty());
    assert_eq!(after.get("s", "t").unwrap().cancel_reason.as_deref(), Some(ALL_STOPPED));
}

#[test]
fn a_stop_a_message_and_a_turn_of_its_own_go_before_it() {
    let (worker, _) = worker(None);
    let arm = || {
        let entry = worker.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, worker.tab_revision("s", "t"), NOW).unwrap().unwrap();
        assert!(entry.status.is_pending());
    };
    for (what, act) in [
        ("a stop", (|worker: &AutoResumeWorker| worker.on_session_stopped("s", "t")) as fn(&AutoResumeWorker)),
        ("a message", |worker| worker.on_manual_resume("s", "t")),
        ("a turn the agent began itself", |worker| worker.on_turn_started("s", "t")),
    ] {
        // Before the timer is there, and after.
        let seen = worker.tab_revision("s", "t");
        if what != "a turn the agent began itself" {
            act(&worker);
            assert_eq!(worker.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, seen, NOW).unwrap(), None, "{what}");
        }
        arm();
        act(&worker);
        assert_eq!(worker.process_due(NOW + MAX_WAIT_MS), 0, "{what}");
    }
}

#[test]
fn the_mark_of_a_running_turn_outlives_the_runtime_and_nothing_else() {
    let path = temp_store_path("own-turns");
    let taken = |turns: Vec<(String, String, u64, TurnOwner)>| turns.into_iter().map(|(session, tab, seq, owner)| {
        assert!(owner.is(&TurnOwner::Here));
        (session, tab, seq)
    }).collect::<Vec<_>>();
    let reopened = || taken(AutoResumeWorker::new(Some(path.clone())).take_cut_off_turns(|_, _| false));
    let running = || {
        let (worker, _) = worker(Some(path.clone()));
        worker.note_own_turn("s", "t", 5);
        worker.save_marks();
        worker
    };
    // The runtime was killed, or ended its agents on the way out: taken up once.
    drop(running());
    assert_eq!(reopened(), [("s".to_string(), "t".to_string(), 5)]);
    assert_eq!(reopened(), [], "once: a turn that ends the app each time is not tried for ever");
    let ending = running();
    ending.runtime_ends();
    ending.on_turn_over("s", "t");
    ending.on_session_stopped("s", "t");
    assert_eq!(reopened().len(), 1);

    // Ended, stopped, or no longer only the owner's.
    for (what, end) in [
        ("ended on an error or stopped", (|worker: &AutoResumeWorker| worker.on_turn_over("s", "t")) as fn(&AutoResumeWorker)),
        ("stopped", |worker| worker.on_session_stopped("s", "t")),
        ("another account", |worker| worker.on_account_switched("s", "t")),
        ("somebody else's input", |worker| drop(worker.cancel("s", "t", "superseded"))),
        ("ended well", |worker| { worker.on_turn_succeeded("s", "t"); worker.save_marks(); }),
    ] {
        end(&running());
        assert_eq!(reopened(), [], "{what}");
    }
    // The owner's next message into the turn changes nothing about whose it is.
    running().on_manual_resume("s", "t");
    assert_eq!(reopened().len(), 1);
    // One the runtime handed over goes on by itself, and keeps its mark.
    drop(running());
    assert_eq!(taken(AutoResumeWorker::new(Some(path.clone())).take_cut_off_turns(|_, tab| tab == "t")), []);
    assert_eq!(reopened().len(), 1);
    let _ = std::fs::remove_file(&path);
}

fn phone(device: &str) -> TurnOwner { TurnOwner::Phone { device: device.into(), mode: "default".into() } }
fn member(user: &str) -> TurnOwner { TurnOwner::Member { user: user.into() } }
fn guest(connection: &str) -> TurnOwner {
    TurnOwner::Guest(Box::new(crate::local_sharing::WritePermit { privacy: Default::default(), share_generation: "share".into(), connection_id: connection.into(), revision: 1, tab_epoch: 0 }))
}

#[test]
fn a_running_turn_is_marked_with_the_one_person_it_belongs_to() {
    let path = temp_store_path("others-turns");
    let marked = |owner: &TurnOwner| {
        let (worker, _) = worker(Some(path.clone()));
        worker.note_own_turn("s", "t", 4);
        worker.note_turn("s", "t", 5, owner);
        worker.save_marks();
    };
    let reopened = || AutoResumeWorker::new(Some(path.clone())).take_cut_off_turns(|_, _| false);
    for owner in [phone("p1"), member("u1")] {
        marked(&owner);
        let turns = reopened();
        assert_eq!((turns.len(), turns[0].2, turns[0].3.is(&owner)), (1, 5, true));
        assert!(!turns[0].3.is(&TurnOwner::Here));
        assert!(reopened().is_empty(), "taken once");
    }
    // A guest's right ends with the runtime, so nobody goes on in a guest's name after a restart,
    // and least of all in the name of whoever asked before.
    marked(&guest("c1"));
    assert!(reopened().is_empty());
    let _ = std::fs::remove_file(&path);
}

#[test]
fn a_mark_that_names_nobody_is_left_to_a_person_and_costs_no_other_mark() {
    let path = temp_store_path("unreadable-turns");
    let state = |own: serde_json::Value, other: serde_json::Value| std::fs::write(&path, serde_json::json!({ "version": 1, "entries": [], "dispatchedIds": [], "ownTurns": own, "otherTurns": other }).to_string()).unwrap();
    let reopened = || AutoResumeWorker::new(Some(path.clone())).take_cut_off_turns(|_, _| false).into_iter().map(|(session, ..)| session).collect::<Vec<_>>();
    let phones = serde_json::json!({ "seq": 5, "owner": { "from": "phone", "device": "p1", "mode": "default" } });
    state(serde_json::json!({ "here\0t": 3 }), serde_json::json!({
        "phone\0t": phones, "unknown\0t": { "seq": 5, "owner": { "from": "somewhere" } }, "nobody\0t": { "seq": 5 }, "broken\0t": 7,
    }));
    assert_eq!(reopened(), ["here", "phone"]);
    // Two marks for one turn say two different things.
    state(serde_json::json!({ "both\0t": 3 }), serde_json::json!({ "both\0t": phones }));
    assert!(reopened().is_empty());
    let _ = std::fs::remove_file(&path);
}

#[test]
fn only_the_same_person_in_the_same_place_leaves_a_turn_theirs() {
    let people = [TurnOwner::Here, phone("p1"), phone("p2"), member("u1"), member("u2"), guest("c1"), guest("c2")];
    for (a, one) in people.iter().enumerate() {
        for (b, other) in people.iter().enumerate() { assert_eq!(one.is(other), a == b, "{a} and {b}"); }
    }
}

#[test]
fn a_phone_goes_on_only_while_it_is_paired_and_may_write_in_the_same_mode() {
    let _home = crate::store::temp_home();
    let paired = |scope: &str| crate::store::write_json(&crate::store::root().unwrap().join("devices.json"), &serde_json::json!({ "devices": [{
        "id": "p1", "label": "Phone", "platform": "test", "token": "hash", "scope": scope, "bindingGeneration": 1, "createdAt": "2026-01-01T00:00:00Z",
    }] })).unwrap();
    let may = |device: &str, now: &str| super::owner::phone_may_go_on(device, "default", now).unwrap();
    assert!(!may("p1", "default"), "never paired");
    paired("driver");
    assert!(may("p1", "default"));
    assert!(!may("p2", "default"), "another phone");
    assert!(!may("p1", "bypassPermissions"), "it asked under other permissions");
    paired("viewer");
    assert!(!may("p1", "default"), "it may only read now");
    paired("driver");
    crate::phone::registry::DeviceRegistry.revoke("p1").unwrap();
    assert!(!may("p1", "default"), "removed");
    std::fs::write(crate::store::root().unwrap().join("devices.json"), "{").unwrap();
    assert!(super::owner::phone_may_go_on("p1", "default", "default").is_err(), "a list nobody can read lets nobody in");
}

/// What others wait for is still coming while a timer is set, or while it is not settled whether a turn that a restart
/// cut off is taken up. After that it is not, so nobody waits for ever.
#[test]
fn a_tab_goes_on_while_its_timer_is_set_or_its_cut_off_turn_is_not_settled() {
    let (limited, _) = worker(None);
    assert!(!limited.goes_on("s", "t"));
    limited.arm_at(ArmAutoResumeRequest { resets_at_ms: NOW + 3_600_000, ..request() }, NOW).unwrap();
    assert!(limited.goes_on("s", "t") && !limited.goes_on("s", "other"));
    limited.cancel("s", "t", "user_cancelled").unwrap();
    assert!(!limited.goes_on("s", "t"), "cancelled");

    // Tried as often as it may be.
    let (lost, _) = worker(None);
    let mut now = NOW;
    for _ in 0..3 {
        now = lost.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, lost.tab_revision("s", "t"), now).unwrap().unwrap().resume_at_ms;
        assert!(lost.goes_on("s", "t"));
        assert_eq!(lost.process_due(now), 1);
        assert!(!lost.goes_on("s", "t"), "sent: its turn says the rest");
    }
    lost.continue_cut_off(request(), cut_off(Cause::Disconnected), 0, lost.tab_revision("s", "t"), now).unwrap();
    assert!(!lost.goes_on("s", "t"), "used up");

    let path = temp_store_path("left-over");
    let restarted = || {
        // From nothing each time: a mark that was handed over is still in the file.
        let _ = std::fs::remove_file(&path);
        let (before, _) = worker(Some(path.clone()));
        before.note_own_turn("s", "t", 5);
        assert!(!before.goes_on("s", "t"), "a turn that runs is seen as one that runs");
        before.runtime_ends();
        drop(before);
        AutoResumeWorker::new(Some(path.clone()))
    };
    let next = restarted();
    assert!(next.goes_on("s", "t"), "before it is looked at");
    assert_eq!(next.take_cut_off_turns(|_, _| false).len(), 1);
    assert!(next.goes_on("s", "t"), "while its transcript is read");
    next.settled("s", "t");
    assert!(!next.goes_on("s", "t"), "it was not taken up");
    let handed_over = restarted();
    assert!(handed_over.take_cut_off_turns(|_, _| true).is_empty());
    assert!(!handed_over.goes_on("s", "t"), "handed over, it runs");
    let stopped = restarted();
    stopped.on_session_stopped("s", "t");
    assert!(!stopped.goes_on("s", "t"), "stopped before it was looked at");
    let _ = std::fs::remove_file(&path);
}
