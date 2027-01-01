//! Runs that go on in one conversation, on a stand-in for the session manager
//! that keeps a tab's queue and writes the conversation's log as it does.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use chrono::Utc;
use serde_json::json;

use super::*;
use crate::automations::{complete_from_turn, dispatch, enforce_run_timeouts, fail_from_hook, mark_running_from_hook, message_held, recover_open_runs_except, AutomationTrigger};
use crate::session::{held::Item, SendOutcome};
use crate::sink::EventSink;

const SESSION: &str = "chosen";
const TAB: &str = "chosen-tab";
const PROMPT: &str = "Look at the open issues.";

#[derive(Clone)]
struct Chat {
    sink: Arc<crate::sink::BroadcastSink>,
    queue: Arc<Mutex<Queue>>,
    in_turn: Arc<AtomicBool>,
    stopped: Arc<Mutex<Vec<String>>>,
}

impl AutomationHost for Chat {
    fn sink(&self) -> Arc<dyn EventSink> { self.sink.clone() }
    fn sessions(&self) -> Result<crate::session::SessionManager> { bail!("a run that goes on makes no session") }
    fn execution_continues(&self, _: &str, _: &str) -> bool { false }
    // As the manager has it: a message that waits keeps the tab busy.
    fn with_quiescent_execution<T>(&self, _: &str, _: &str, _: Option<u64>, action: impl FnOnce() -> T) -> Option<T> {
        (!self.in_turn.load(Ordering::SeqCst) && self.queue.lock().unwrap().items.is_empty()).then(action)
    }
    fn with_current_turn<T>(&self, _: &str, _: &str, _: Option<u64>, action: impl FnOnce() -> T) -> Option<T> { Some(action()) }
    fn deferred_status(&self, _: &str, _: &str, _: bool) {}
    fn stop_session_tab(&self, _: &str, tab_id: &str) -> Result<()> {
        self.stopped.lock().unwrap().push(tab_id.into());
        Ok(())
    }
    fn queue_of(&self, _: &str, _: &str) -> Result<(u64, Queue)> {
        Ok((log().last().map_or(0, |event| event.seq), self.queue.lock().unwrap().clone()))
    }
    fn change_queue(&self, _: &str, _: &str, change: Change) -> Result<SendOutcome> {
        let events = match change {
            // As the manager has it for what no person sent: behind what waits, also when the agent is idle.
            Change::Enqueue { text, .. } if self.in_turn.load(Ordering::SeqCst) || !self.queue.lock().unwrap().items.is_empty() => {
                self.queue.lock().unwrap().items.push(item(&text, false));
                vec![self.note_queue()]
            }
            Change::Enqueue { text, .. } => {
                self.in_turn.store(true, Ordering::SeqCst);
                vec![said(&text)]
            }
            Change::Delete { id } => {
                self.queue.lock().unwrap().items.retain(|item| item.id != id);
                vec![self.note_queue()]
            }
            other => bail!("not used here: {other:?}"),
        };
        Ok(SendOutcome { queued: self.in_turn.load(Ordering::SeqCst), events, in_input: false })
    }
}

impl Chat {
    fn note_queue(&self) -> AgentEvent {
        let queue = self.queue.lock().unwrap().clone();
        publish(Payload::HeldQueue { queue })
    }

    /// A person sends `text`: it begins a turn, or waits behind the one there is.
    fn person_says(&self, text: &str) {
        if self.in_turn.swap(true, Ordering::SeqCst) {
            self.queue.lock().unwrap().items.push(item(text, true));
            self.note_queue();
        } else {
            said(text);
            mark_running_from_hook(self, SESSION, TAB);
        }
    }

    /// The turn ends, and its end is told.
    fn turn_ends(&self, words: &str) {
        self.turn_closes(TurnStatus::Ok, words);
        self.end_is_told(words);
    }
    fn turn_closes(&self, status: TurnStatus, words: &str) {
        self.in_turn.store(false, Ordering::SeqCst);
        publish(serde_json::from_value(json!({"type": "turn_completed", "status": status, "finalText": words})).unwrap());
    }
    fn end_is_told(&self, words: &str) {
        complete_from_turn(self, SESSION, TAB, Some(words.into()), 1);
    }

    /// The first message of the queue goes to the agent.
    fn next_goes_out(&self) {
        self.next_goes_out_unheard();
        mark_running_from_hook(self, SESSION, TAB);
    }
    /// As above, but nothing tells that a turn began.
    fn next_goes_out_unheard(&self) {
        let first = self.queue.lock().unwrap().items[0].clone();
        self.queue.lock().unwrap().sending = Some(first.id.clone());
        self.note_queue();
        said(&first.text);
        self.in_turn.store(true, Ordering::SeqCst);
        {
            let mut queue = self.queue.lock().unwrap();
            queue.sending = None;
            queue.items.retain(|item| item.id != first.id);
        }
        self.note_queue();
    }

    fn waits(&self) -> Vec<String> {
        self.queue.lock().unwrap().items.iter().map(|item| item.text.clone()).collect()
    }
}

fn item(text: &str, by_person: bool) -> Item {
    Item { id: uuid::Uuid::now_v7().to_string(), text: text.into(), images: Vec::new(), files: Vec::new(), replaces: None, by_person }
}

fn log() -> Vec<AgentEvent> {
    crate::store::read_lines(&crate::store::log_path(SESSION, TAB).unwrap()).unwrap()
}

fn publish(payload: Payload) -> AgentEvent {
    let event = AgentEvent {
        id: uuid::Uuid::now_v7().to_string(), session_id: SESSION.into(), tab_id: TAB.into(), harness: "claude".into(),
        seq: log().last().map_or(0, |event| event.seq) + 1, ts: index::now(), message_ts: None, prompt_request_id: None, subagent: None, payload,
    };
    crate::store::append_line(&crate::store::log_path(SESSION, TAB).unwrap(), &serde_json::to_string(&event).unwrap()).unwrap();
    event
}

fn said(text: &str) -> AgentEvent {
    publish(Payload::UserMessage { author: None, bot: None, text: text.into(), images: Vec::new(), files: Vec::new(), baseline: None, queued: false, cwd: None })
}

fn automation(id: &str) -> Automation {
    serde_json::from_value(json!({
        "id": id, "name": "Issues", "enabled": true, "projectPath": "/nonexistent-project", "harness": "claude", "prompt": PROMPT,
        "workspace": "session", "sessionId": SESSION, "reuseSession": true,
        "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "timezone": "UTC", "dtstart": "2026-09-01T09:00:00Z" },
        "nextRunAt": "2099-01-01T09:00:00Z", "created": "2026-09-01T00:00:00Z", "modified": "2026-09-01T00:00:00Z",
    }))
    .unwrap()
}

fn record(run: &AutomationRun) -> Handed {
    handed(&now(run)).unwrap()
}

fn chosen_session() -> index::SessionEntry {
    let at = index::now();
    serde_json::from_value(json!({
        "id": SESSION, "projectPath": "/nonexistent-project", "cwd": "/nonexistent-project", "title": "Issues", "created": at, "modified": at,
        "tabs": [{ "id": TAB, "harness": "claude", "created": at }],
    }))
    .unwrap()
}

fn chat(automations: &[Automation]) -> Chat {
    automation_store::save(automations).unwrap();
    index::save(&[chosen_session()]).unwrap();
    Chat {
        sink: Arc::new(crate::sink::BroadcastSink::new(64)),
        queue: Arc::default(),
        in_turn: Arc::default(),
        stopped: Arc::default(),
    }
}

fn run_now(chat: &Chat, automation: &Automation) -> AutomationRun {
    dispatch(chat, &automation.id, AutomationTrigger::Manual, None).unwrap()
}

fn now(run: &AutomationRun) -> AutomationRun {
    automation_store::list_runs(&run.automation_id).unwrap().into_iter().find(|value| value.run_id == run.run_id).unwrap()
}

fn outcome(run: &AutomationRun) -> (AutomationRunStatus, Option<String>) {
    let run = now(run);
    (run.status, run.final_message)
}

#[test]
fn every_run_goes_on_in_the_chosen_session() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    for words in ["Two are open.", "One is open."] {
        let run = run_now(&chat, &automation);
        assert_eq!((run.status, run.error.clone()), (AutomationRunStatus::Pending, None));
        mark_running_from_hook(&chat, SESSION, TAB);
        assert_eq!(now(&run).status, AutomationRunStatus::Running);
        chat.turn_ends(words);
        assert_eq!(outcome(&run), (AutomationRunStatus::Completed, Some(words.into())));
        assert_eq!((now(&run).session_id.as_deref(), now(&run).tab_id.as_deref()), (Some(SESSION), Some(TAB)));
    }
    assert_eq!(index::load().unwrap().len(), 1, "no run made a session of its own");
}

#[test]
fn a_message_waits_for_the_turn_there_and_the_run_ends_with_its_own() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let run = run_now(&chat, &automation);
    assert_eq!(chat.waits(), [PROMPT], "never a second turn beside the one there is");

    // The person's turn ends, or fails: neither is the run's.
    settle(&chat).unwrap();
    chat.turn_ends("The build is fixed.");
    fail_from_hook(&chat, SESSION, TAB, "The agent stopped.");
    settle(&chat).unwrap();
    assert_eq!(outcome(&run), (AutomationRunStatus::Pending, None));

    chat.next_goes_out();
    assert_eq!(now(&run).status, AutomationRunStatus::Running);
    chat.turn_ends("Two are open.");
    assert_eq!(outcome(&run), (AutomationRunStatus::Completed, Some("Two are open.".into())));
}

#[test]
fn a_run_ends_as_its_own_turn_did_when_another_message_goes_out_first() {
    let _home = crate::store::temp_home();
    for (status, words, wanted) in [
        (TurnStatus::Ok, "Two are open.", (AutomationRunStatus::Completed, Some("Two are open.".to_string()))),
        (TurnStatus::Error, "No network.", (AutomationRunStatus::Failed, None)),
        (TurnStatus::Aborted, "", (AutomationRunStatus::Cancelled, None)),
    ] {
        let automation = automation(&format!("auto-{status:?}").to_lowercase());
        let chat = chat(std::slice::from_ref(&automation));
        let run = run_now(&chat, &automation);
        mark_running_from_hook(&chat, SESSION, TAB);
        chat.person_says("And fix the build.");
        chat.turn_closes(status, words);
        chat.next_goes_out();
        assert_eq!(outcome(&run), wanted, "{status:?}");
        // What is told after it is about the person's turn.
        chat.turn_ends("The build is fixed.");
        assert_eq!(outcome(&run), wanted, "{status:?}");
    }
}

#[test]
fn a_run_that_was_put_off_keeps_the_words_of_its_own_turn() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    let run = run_now(&chat, &automation);
    mark_running_from_hook(&chat, SESSION, TAB);
    chat.person_says("And fix the build.");
    // Its end is told while the person's message still waits: that keeps the tab busy.
    chat.turn_ends("Two are open.");
    assert!(now(&run).deferred_completion.is_some());
    chat.next_goes_out();
    assert_eq!(outcome(&run), (AutomationRunStatus::Completed, Some("Two are open.".into())));
}

#[test]
fn two_automations_in_one_conversation_each_end_with_their_own_turn() {
    let _home = crate::store::temp_home();
    let (first, second) = (automation("auto-1"), automation("auto-2"));
    let chat = chat(&[first.clone(), second.clone()]);
    let one = run_now(&chat, &first);
    mark_running_from_hook(&chat, SESSION, TAB);
    let two = run_now(&chat, &second);
    chat.turn_closes(TurnStatus::Ok, "One.");
    chat.next_goes_out();
    chat.turn_ends("Two.");
    assert_eq!(outcome(&one), (AutomationRunStatus::Completed, Some("One.".into())));
    assert_eq!(outcome(&two), (AutomationRunStatus::Completed, Some("Two.".into())));
}

#[test]
fn a_message_that_waits_is_not_queued_twice() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let first = run_now(&chat, &automation);
    let second = run_now(&chat, &automation);
    assert_eq!((now(&second).status, now(&second).error.as_deref()), (AutomationRunStatus::Cancelled, Some(STILL_WAITING)));
    assert_eq!(chat.waits(), [PROMPT]);
    assert_eq!(now(&first).status, AutomationRunStatus::Pending);
}

#[test]
fn scheduled_times_that_pass_while_a_message_waits_are_one_row() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let first = run_now(&chat, &automation);
    let passed = || automation_store::list_runs(&automation.id).unwrap().into_iter().filter(|run| run.error.as_deref() == Some(STILL_WAITING)).map(|run| run.repeat_count).collect::<Vec<_>>();
    for times in 1..=3 {
        let counted = dispatch(&chat, &automation.id, AutomationTrigger::Scheduled, None).unwrap();
        assert_eq!((passed(), counted.repeat_count), (vec![times], times));
    }
    // What a person started is not counted with them.
    run_now(&chat, &automation);
    assert_eq!(passed(), [1, 3]);
    assert_eq!((now(&first).status, chat.waits()), (AutomationRunStatus::Pending, vec![PROMPT.to_string()]));
}

#[test]
fn a_message_a_person_changes_or_takes_out_of_the_queue_still_decides_its_run() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let changed = run_now(&chat, &automation);
    chat.queue.lock().unwrap().items[0].text = "Look at the closed issues.".into();
    chat.note_queue();
    settle(&chat).unwrap();
    assert_eq!(now(&changed).status, AutomationRunStatus::Pending);
    chat.turn_ends("The build is fixed.");
    chat.next_goes_out();
    chat.turn_ends("None is closed.");
    assert_eq!(outcome(&changed), (AutomationRunStatus::Completed, Some("None is closed.".into())));

    chat.person_says("Fix the tests.");
    let removed = run_now(&chat, &automation);
    chat.queue.lock().unwrap().items.clear();
    chat.note_queue();
    settle(&chat).unwrap();
    assert_eq!((now(&removed).status, now(&removed).error.as_deref()), (AutomationRunStatus::Cancelled, Some(WITHDRAWN)));
}

#[test]
fn a_session_that_is_gone_fails_the_run_and_says_so() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let waiting = run_now(&chat, &automation);
    index::save(&[]).unwrap();
    settle(&chat).unwrap();
    assert_eq!((now(&waiting).status, now(&waiting).error.as_deref()), (AutomationRunStatus::Failed, Some(GONE)));
    let next = run_now(&chat, &automation);
    assert_eq!((next.status, next.error.as_deref()), (AutomationRunStatus::Failed, Some(GONE)));
}

#[test]
fn a_time_limit_never_stops_someone_elses_turn() {
    let _home = crate::store::temp_home();
    let mut automation = automation("auto-1");
    automation.run_timeout_minutes = Some(15);
    let chat = chat(std::slice::from_ref(&automation));
    let late = || Utc::now() + chrono::TimeDelta::minutes(16);
    chat.person_says("Fix the build.");
    let run = run_now(&chat, &automation);
    assert!(enforce_run_timeouts(&chat, late()).unwrap().is_empty(), "its message still waits");

    chat.turn_ends("The build is fixed.");
    chat.next_goes_out();
    chat.turn_closes(TurnStatus::Ok, "Two are open.");
    // The next message goes out and nothing told the end of the run's turn.
    said("Fix the tests.");
    assert!(enforce_run_timeouts(&chat, late()).unwrap().is_empty());
    assert!(chat.stopped.lock().unwrap().is_empty());
    assert_eq!(outcome(&run), (AutomationRunStatus::Completed, Some("Two are open.".into())));

    // Its own turn is stopped as any run's is.
    chat.in_turn.store(false, Ordering::SeqCst);
    let slow = run_now(&chat, &automation);
    mark_running_from_hook(&chat, SESSION, TAB);
    assert_eq!(enforce_run_timeouts(&chat, late()).unwrap().len(), 1);
    assert_eq!(now(&slow).status, AutomationRunStatus::TimedOut);
    assert_eq!(*chat.stopped.lock().unwrap(), [TAB]);
}

#[test]
fn a_run_waits_again_when_the_agents_terminal_held_its_message() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    let run = run_now(&chat, &automation);
    let sent = log().last().unwrap().seq;
    publish(Payload::PromptWithdrawn { prompt_seq: sent, unconfirmed: false });
    chat.in_turn.store(false, Ordering::SeqCst);
    chat.queue.lock().unwrap().items.push(item(PROMPT, false));
    chat.note_queue();
    message_held(&chat, SESSION, TAB, "The agent asks something");
    settle(&chat).unwrap();
    assert_eq!(now(&run).status, AutomationRunStatus::Pending);
    // Answered: the message goes out.
    chat.next_goes_out();
    chat.turn_ends("Two are open.");
    assert_eq!(outcome(&run), (AutomationRunStatus::Completed, Some("Two are open.".into())));
}

#[test]
fn a_restart_takes_the_message_of_the_run_it_ends_out_of_the_queue() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let run = run_now(&chat, &automation);
    chat.person_says(PROMPT);
    recover_open_runs_except(&chat, &std::collections::HashSet::new());
    assert_eq!(now(&run).status, AutomationRunStatus::Failed);
    assert_eq!(chat.waits(), [PROMPT], "the person's own message stays, though it says the same");
    assert!(chat.queue.lock().unwrap().items[0].by_person);
}

#[test]
fn a_message_of_the_same_words_that_is_not_the_runs_stays_in_the_queue() {
    let _home = crate::store::temp_home();
    let (first, second) = (automation("auto-1"), automation("auto-2"));
    let chat = chat(&[first.clone(), second.clone()]);
    chat.person_says("Fix the build.");
    let one = run_now(&chat, &first);
    let two = run_now(&chat, &second);
    let of_two = record(&two).item;
    // The first one's message is gone from the queue, and nothing told it yet.
    let of_one = record(&one).item;
    chat.queue.lock().unwrap().items.retain(|item| Some(&item.id) != of_one.as_ref());
    take_back(&chat, &now(&one));
    assert_eq!(chat.queue.lock().unwrap().items.iter().map(|item| Some(item.id.clone())).collect::<Vec<_>>(), [of_two]);
}

#[test]
fn autopilot_starts_with_the_runs_own_turn_and_not_before() {
    let _home = crate::store::temp_home();
    let mut automation = automation("auto-1");
    automation.pipeline = Some(serde_json::from_value(json!({ "autoMerge": true, "resolveConflicts": true })).unwrap());
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let run = run_now(&chat, &automation);
    // A start would have failed the run: this host has no session manager to start one with.
    settle(&chat).unwrap();
    assert_eq!((now(&run).status, now(&run).error), (AutomationRunStatus::Pending, None));
    assert!(record(&run).autopilot);
    assert!(record(&run).text.starts_with(&format!("{PROMPT}\n\n---")), "the agent is told that TerminalX carries it on");
    chat.turn_ends("The build is fixed.");
    settle(&chat).unwrap();
    assert!(record(&run).autopilot);

    chat.next_goes_out();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while now(&run).error.is_none() {
        assert!(std::time::Instant::now() < deadline, "it was never started");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(now(&run).error.unwrap().starts_with("Autopilot could not start"));
    assert!(!record(&run).autopilot);
}

/// An automation with Autopilot whose message waits behind a person's turn, and then goes out without anything telling so.
fn unheard_with_autopilot() -> (Chat, AutomationRun) {
    let mut automation = automation("auto-1");
    automation.pipeline = Some(serde_json::from_value(json!({ "autoMerge": true })).unwrap());
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let run = run_now(&chat, &automation);
    chat.turn_ends("The build is fixed.");
    chat.next_goes_out_unheard();
    (chat, run)
}

#[test]
fn autopilot_starts_for_a_run_that_was_over_before_its_start_was_told() {
    let _home = crate::store::temp_home();
    let (chat, run) = unheard_with_autopilot();
    chat.turn_ends("Two are open.");
    assert_eq!(outcome(&run), (AutomationRunStatus::Completed, Some("Two are open.".into())));
    // It was tried: this host has no session manager to start one with. The run stays as it ended.
    assert!(now(&run).error.unwrap().starts_with("Autopilot could not start"));
    assert!(!record(&run).autopilot);
}

#[test]
fn autopilot_does_not_start_for_a_run_that_failed_or_whose_tab_is_in_another_turn() {
    let _home = crate::store::temp_home();
    let (chat, failed) = unheard_with_autopilot();
    chat.turn_closes(TurnStatus::Error, "No network.");
    fail_from_hook(&chat, SESSION, TAB, "No network.");
    assert_eq!((now(&failed).status, now(&failed).error), (AutomationRunStatus::Failed, Some(format!("No network. {NO_AUTOPILOT}"))));

    let (chat, passed) = unheard_with_autopilot();
    chat.turn_closes(TurnStatus::Ok, "Two are open.");
    chat.person_says("And fix the tests.");
    assert_eq!((now(&passed).status, now(&passed).error.as_deref()), (AutomationRunStatus::Completed, Some(NO_AUTOPILOT)));
}

#[test]
fn a_tab_that_has_an_autopilot_by_then_gets_no_second_one_and_the_run_goes_on() {
    let _home = crate::store::temp_home();
    let (chat, run) = unheard_with_autopilot();
    let at = index::now();
    crate::issue_pipeline::store::insert(&serde_json::from_value(json!({
        "id": "pipe-1", "projectPath": "/nonexistent-project", "branch": "raccoon/build",
        "author": { "sessionId": SESSION, "tabId": TAB }, "stage": "work", "state": "working", "maxRounds": 3, "created": at, "modified": at,
    }))
    .unwrap())
    .unwrap();
    assert!(crate::issue_pipeline::store::takes_part(SESSION, TAB));
    mark_running_from_hook(&chat, SESSION, TAB);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while record(&run).autopilot {
        assert!(std::time::Instant::now() < deadline, "nothing took the start");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    drop(STARTING.lock().unwrap());
    assert_eq!((now(&run).status, now(&run).error), (AutomationRunStatus::Running, None));
}

#[test]
fn a_run_says_while_the_queue_it_waits_in_is_paused() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    chat.person_says("Fix the build.");
    let run = run_now(&chat, &automation);
    let paused_after = |paused: bool, awaits_answer: bool| {
        {
            let mut queue = chat.queue.lock().unwrap();
            (queue.paused, queue.awaits_answer) = (paused, awaits_answer);
        }
        settle(&chat).unwrap();
        record(&run).paused
    };
    assert!(!paused_after(false, false));
    assert!(paused_after(true, false));
    assert!(!paused_after(true, true), "the tab itself asks for the person then");
    assert!(paused_after(true, false));
    assert!(!paused_after(false, false));
    assert_eq!(now(&run).status, AutomationRunStatus::Pending);
}

#[test]
fn the_tab_is_the_one_of_the_last_run_then_the_open_one_of_the_agent_named() {
    let _home = crate::store::temp_home();
    let automation = automation("auto-1");
    let chat = chat(std::slice::from_ref(&automation));
    let mut entry = chosen_session();
    let tab = |id: &str, harness: &str| serde_json::from_value::<index::TabEntry>(json!({ "id": id, "harness": harness, "created": index::now() })).unwrap();
    entry.tabs = vec![tab("other", "codex"), tab("closed", "claude"), tab(TAB, "claude")];
    entry.active_tab = Some(TAB.into());
    index::save(std::slice::from_ref(&entry)).unwrap();
    assert_eq!(target(&automation).unwrap().1, TAB);
    run_now(&chat, &automation);
    entry.active_tab = Some("other".into());
    index::save(std::slice::from_ref(&entry)).unwrap();
    assert_eq!(target(&automation).unwrap().1, TAB, "the conversation of the run before");
    entry.tabs.truncate(1);
    index::save(std::slice::from_ref(&entry)).unwrap();
    assert_eq!(target(&automation).unwrap().1, "other");
    entry.tabs.clear();
    index::save(&[entry]).unwrap();
    assert_eq!(target(&automation).unwrap_err().to_string(), NO_AGENT);
}
