//! The durable reader queue and its real Stop-hook/PTY delivery path.
use super::*;
use crate::session::held::{Change, Queue};

fn change(rig: &Rig, change: Change) -> SendOutcome {
    rig.manager.change_held(SESSION, TAB, change).unwrap()
}
fn queue(rig: &Rig) -> Queue { rig.rt().lock().unwrap().held_queue.clone() }
fn enqueue(rig: &Rig, text: &str) {
    change(rig, Change::Enqueue { text: text.into(), images: Vec::new(), files: Vec::new(), send_now: false });
}
fn hook(rig: &Rig, event: &str, payload: Value) {
    let rt = rig.rt();
    let token = match &rt.lock().unwrap().engine { Engine::Cli(cli) => cli.origin.token.clone(), _ => panic!("CLI") };
    rig.manager.on_hook(HookFrame { session: SESSION.into(), tab: TAB.into(), token, event: event.into(), payload });
}
fn prompt(rig: &Rig, text: &str) {
    rig.wait("the prompt typed", || rig.typed().contains(text));
    hook(rig, "UserPromptSubmit", json!({"prompt":text}));
}
fn started() -> Rig {
    let rig = Rig::new(claude_tab(None), LISTENS);
    rig.manager.send(SESSION, TAB, "initial".into(), Vec::new()).unwrap();
    rig.up();
    prompt(&rig, "initial");
    rig
}

#[test]
fn stop_delivers_one_held_follow_up_per_finished_turn_in_tray_order() {
    let rig = started();
    for text in ["one", "two", "three"] { enqueue(&rig, text); }
    assert_eq!(queue(&rig).items.len(), 3);
    assert!(!rig.typed().contains("one"));
    assert_eq!(rig.said().iter().filter(|line| line.starts_with("user:")).count(), 1);
    for (index, text) in ["one", "two", "three"].into_iter().enumerate() {
        hook(&rig, "Stop", json!({}));
        prompt(&rig, text);
        rig.wait("exactly one removed", || queue(&rig).items.len() == 2 - index && queue(&rig).sending.is_none());
        assert_eq!(rig.said().iter().filter(|line| line.starts_with("user:")).count(), index + 2);
    }
}

#[test]
fn an_automation_that_goes_on_in_a_session_waits_in_its_queue_and_is_sent_after_the_turn() {
    use crate::automations::{dispatch, mark_running_from_hook, Automation, AutomationRunStatus, AutomationTrigger, RuntimeHost};
    use crate::store::automations as saved;

    let rig = started();
    let host = RuntimeHost { sink: Arc::new(crate::sink::BroadcastSink::new(16)), sessions: rig.manager.clone() };
    let automation: Automation = serde_json::from_value(json!({
        "id": "auto-1", "name": "Issues", "enabled": true, "projectPath": rig.checkout, "harness": "claude", "prompt": "Look at the issues.",
        "workspace": "session", "sessionId": SESSION, "reuseSession": true,
        "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "timezone": "UTC", "dtstart": "2026-09-01T09:00:00Z" },
        "nextRunAt": "2099-01-01T09:00:00Z", "created": "2026-09-01T00:00:00Z", "modified": "2026-09-01T00:00:00Z",
    })).unwrap();
    saved::save(&[automation]).unwrap();
    let sessions = index::load().unwrap().len();

    let run = dispatch(&host, "auto-1", AutomationTrigger::Manual, None).unwrap();
    assert_eq!((run.status, run.error), (AutomationRunStatus::Pending, None));
    assert_eq!(index::load().unwrap().len(), sessions, "it made no session of its own");
    assert_eq!(queue(&rig).items.iter().map(|item| (item.text.as_str(), item.by_person)).collect::<Vec<_>>(), [("Look at the issues.", false)]);
    assert!(!rig.typed().contains("Look at the issues."), "never into the turn there is");

    hook(&rig, "Stop", json!({}));
    prompt(&rig, "Look at the issues.");
    rig.wait("the message out of the queue", || queue(&rig).items.is_empty() && queue(&rig).sending.is_none());
    // The rig observes nothing, so what the hook tells is told here.
    mark_running_from_hook(&host, SESSION, TAB);
    assert_eq!(saved::list_runs("auto-1").unwrap()[0].status, AutomationRunStatus::Running);
}

#[test]
fn what_no_person_sent_never_goes_ahead_of_what_waits() {
    let rig = started();
    enqueue(&rig, "the person's");
    change(&rig, Change::Pause { paused: true });
    hook(&rig, "Stop", json!({}));
    assert!(!rig.rt().lock().unwrap().turn_open_for_prompts());
    let by_the_clock = Change::Enqueue { text: "by the clock".into(), images: Vec::new(), files: Vec::new(), send_now: false };
    let outcome = rig.manager.change_held_by(SESSION, TAB, by_the_clock, false).unwrap();
    assert!(outcome.queued);
    assert_eq!(queue(&rig).items.iter().map(|item| (item.text.as_str(), item.by_person)).collect::<Vec<_>>(), [("the person's", true), ("by the clock", false)]);
    assert!(queue(&rig).paused);
    assert!(!rig.typed().contains("by the clock"));

    change(&rig, Change::Pause { paused: false });
    prompt(&rig, "the person's");
    assert!(!rig.typed().contains("by the clock"));
    hook(&rig, "Stop", json!({}));
    prompt(&rig, "by the clock");
    rig.wait("both went out", || queue(&rig).items.is_empty() && queue(&rig).sending.is_none());
}

#[test]
fn structured_stdio_completion_releases_one_held_follow_up_in_order() {
    use crate::structured_chat::provider::{StructuredEvent, StructuredTurnStatus};

    // Drive the structured completion callback with the fixture's local
    // prompt sink so the real queue worker can deliver without a provider.
    let rig = started();
    enqueue(&rig, "first held");
    enqueue(&rig, "second held");
    rig.manager.handle_structured_stdio_event(
        &rig.rt(),
        SESSION,
        TAB,
        &StructuredEvent::TurnCompleted {
            turn_id: None,
            status: StructuredTurnStatus::Completed,
            final_text: None,
            usage: None,
        },
        &Mutex::new(String::new()),
    );
    prompt(&rig, "first held");
    rig.wait("first held message consumed", || queue(&rig).items.len() == 1);
    assert_eq!(queue(&rig).items[0].text, "second held");
    assert!(!rig.typed().contains("second held"));
}

#[test]
fn a_message_the_structured_agent_did_not_take_is_marked_as_not_sent() {
    let rig = started();
    let rt_arc = rig.rt();
    for steered in [false, true] {
        let seq = {
            let mut rt = rt_arc.lock().unwrap();
            rt.open_turn();
            let message = Payload::UserMessage { text: "go on".into(), author: None, bot: None, images: Vec::new(), queued: steered, files: Vec::new(), baseline: None, cwd: None };
            let seq = rig.manager.publish(&mut rt, message, None).seq;
            rig.manager.structured_prompt_undelivered(&mut rt, seq, steered, false);
            // The turn it was to start is over; one it was sent into goes on.
            assert_eq!(rt.turn_open, steered);
            seq
        };
        let events = rig.manager.load_events(SESSION, TAB).unwrap();
        assert!(events.iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == seq)));
    }
}

#[test]
fn a_held_follow_up_the_structured_agent_did_not_take_is_sent_again_from_the_queue_alone() {
    let rig = started();
    enqueue(&rig, "next");
    let rt_arc = rig.rt();
    let mut rt = rt_arc.lock().unwrap();
    rt.held_queue.sending = Some(rt.held_queue.items[0].id.clone());
    let mut undelivered = || {
        let message = Payload::UserMessage { text: "next".into(), author: None, bot: None, images: Vec::new(), queued: false, files: Vec::new(), baseline: None, cwd: None };
        let seq = rig.manager.publish(&mut rt, message, None).seq;
        rig.manager.structured_prompt_undelivered(&mut rt, seq, false, false);
        assert_eq!(rt.held_queue.items[0].replaces, Some(seq));
        seq
    };
    let first = undelivered();
    let second = undelivered();
    drop(rt);
    // Tried twice, it is one message in the chat.
    let events = rig.manager.load_events(SESSION, TAB).unwrap();
    assert!(events.iter().any(|event| matches!(event.payload, Payload::PromptJoined { prompt_seq, into_seq } if prompt_seq == first && into_seq == second)));
}

#[test]
fn the_newest_history_page_has_the_held_follow_ups_when_their_last_change_is_older() {
    let rig = started();
    enqueue(&rig, "then update the docs");
    {
        let rt_arc = rig.rt();
        let mut rt = rt_arc.lock().unwrap();
        for step in 0..=crate::session::DEFAULT_TAIL_MAX_EVENTS {
            rig.manager.publish(&mut rt, Payload::AssistantText { block: None, text: format!("step {step}") }, None);
        }
    }
    let page = rig.manager.load_events_tail(SESSION, TAB, None, None, true).unwrap();
    assert!(page.has_more_older);
    assert!(!page.events.iter().any(|event| matches!(event.payload, Payload::HeldQueue { .. })));
    let snapshot = page.held.expect("the newest page has the queue");
    assert_eq!(snapshot.held.items.iter().map(|item| item.text.as_str()).collect::<Vec<_>>(), ["then update the docs"]);
    assert!(snapshot.seq >= page.events.last().unwrap().seq);
    // An older page is about the past.
    let older = rig.manager.load_events_tail(SESSION, TAB, page.oldest_seq, None, true).unwrap();
    assert!(older.held.is_none());
}

#[test]
fn cli_queued_input_runs_before_held_follow_ups_without_pausing_the_app_queue() {
    let rig = started();
    // Enter under "now" types into the CLI; alternate Send holds in the app.
    // A prompt from another sender that the CLI queues has the same ordering.
    let sent = rig.manager.send(SESSION, TAB, "CLI first".into(), Vec::new()).unwrap();
    assert!(sent.queued);
    rig.wait("the CLI follow-up typed", || rig.typed().contains("CLI first"));
    for text in ["app second", "app third"] { enqueue(&rig, text); }
    let expected = queue(&rig);

    hook(&rig, "Stop", json!({}));
    assert!(matches!(&rig.rt().lock().unwrap().engine, Engine::Cli(cli) if !cli.held.is_empty()));
    // Exercise the worker before the next echo, independent of scheduling.
    rig.manager.deliver_held(SESSION, TAB).unwrap();
    assert_eq!(queue(&rig), expected);
    assert!(!rig.typed().contains("app second"));

    prompt(&rig, "CLI first");
    rig.cli_takes("CLI first", "CLI reply");
    rig.wait("the queued prompt's transcript echo", || matches!(&rig.rt().lock().unwrap().engine,
        Engine::Cli(cli) if cli.held.is_empty()));
    // Echoing the CLI prompt only starts its turn; it cannot deliver app input.
    rig.manager.deliver_held(SESSION, TAB).unwrap();
    assert_eq!(queue(&rig), expected);
    for (index, text) in ["app second", "app third"].into_iter().enumerate() {
        hook(&rig, "Stop", json!({}));
        prompt(&rig, text);
        rig.wait("one held item delivered", || queue(&rig).items.len() == 1 - index && queue(&rig).sending.is_none());
        assert!(!queue(&rig).paused);
        assert!(queue(&rig).error.is_none());
    }
}

#[test]
fn awaiting_cli_delivery_without_recovery_waits_for_the_next_finished_turn() {
    let rig = started();
    enqueue(&rig, "after CLI acceptance");
    change(&rig, Change::Pause { paused: true });
    hook(&rig, "Stop", json!({}));
    {
        let rt_arc = rig.rt();
        let mut rt = rt_arc.lock().unwrap();
        rt.held_queue.paused = false;
        if let Engine::Cli(cli) = &mut rt.engine { cli.awaiting_delivery = Some(1); }
    }
    let expected = queue(&rig);
    rig.manager.deliver_held(SESSION, TAB).unwrap();
    assert_eq!(queue(&rig), expected);
    assert!(!rig.typed().contains("after CLI acceptance"));
    hook(&rig, "UserPromptSubmit", json!({"prompt":"earlier CLI input"}));
    // Input typed into the CLI reaches the chat through its transcript, which
    // also opens the turn's close again (TurnTail::opened) for the Stop below.
    rig.cli_takes("earlier CLI input", "CLI reply");
    rig.wait("the CLI input's transcript record", || rig.said().iter().any(|line| line == "claude: CLI reply"));
    hook(&rig, "Stop", json!({}));
    prompt(&rig, "after CLI acceptance");
    rig.wait("held item delivered after acceptance", || queue(&rig).items.is_empty() && queue(&rig).sending.is_none());
    assert!(!queue(&rig).paused);
}

#[test]
fn cli_input_appearing_after_a_claim_releases_the_claim_without_pausing() {
    let rig = started();
    enqueue(&rig, "after the raced CLI input");
    change(&rig, Change::Pause { paused: true });
    hook(&rig, "Stop", json!({}));
    // Hold the normal send's sharing lock to let CLI state change between
    // the durable claim and its final send check, without sleeps or hooks.
    let sharing = rig.manager.sharing.lock().unwrap();
    rig.rt().lock().unwrap().held_queue.paused = false;
    let expected = queue(&rig);
    let manager = rig.manager.clone();
    let delivery = std::thread::spawn(move || manager.deliver_held(SESSION, TAB));
    rig.wait("the held delivery claim", || queue(&rig).sending.is_some());
    if let Engine::Cli(cli) = &mut rig.rt().lock().unwrap().engine { cli.awaiting_delivery = Some(1); }
    drop(sharing);
    delivery.join().unwrap().unwrap();
    assert_eq!(queue(&rig), expected);
    assert_eq!(Queue::restore(&store::log_path(SESSION, TAB).unwrap()).unwrap(), expected);
    assert!(!rig.typed().contains("after the raced CLI input"));
    hook(&rig, "UserPromptSubmit", json!({"prompt":"raced CLI input"}));
    // Input typed into the CLI reaches the chat through its transcript, which
    // also opens the turn's close again (TurnTail::opened) for the Stop below.
    rig.cli_takes("raced CLI input", "CLI reply");
    rig.wait("the CLI input's transcript record", || rig.said().iter().any(|line| line == "claude: CLI reply"));
    hook(&rig, "Stop", json!({}));
    prompt(&rig, "after the raced CLI input");
    rig.wait("held item delivered after the race", || queue(&rig).items.is_empty() && queue(&rig).sending.is_none());
    assert!(!queue(&rig).paused);
}

#[test]
fn cli_input_does_not_hide_recovery_or_an_explicit_retry_that_cannot_proceed() {
    for recovery in [false, true] {
        let rig = started();
        rig.manager.send(SESSION, TAB, "CLI first".into(), Vec::new()).unwrap();
        rig.wait("the CLI follow-up typed", || rig.typed().contains("CLI first"));
        enqueue(&rig, "held retry");
        hook(&rig, "Stop", json!({}));
        if recovery {
            rig.rt().lock().unwrap().recovery = Some(RecoveryKind::UsageLimit);
            rig.manager.deliver_held(SESSION, TAB).unwrap();
        } else {
            change(&rig, Change::SendNow { id: queue(&rig).items[0].id.clone() });
        }
        rig.wait("the delivery block's explanation", || queue(&rig).error.is_some());
        let blocked = queue(&rig);
        assert!(blocked.paused);
        assert!(blocked.next.is_none() && blocked.sending.is_none());
        assert!(blocked.error.unwrap().contains("Earlier messages are still in the agent's queue"));
        assert!(!rig.typed().contains("held retry"));
    }
}

#[test]
fn edits_reorder_delete_pause_and_attachments_survive_reloading_the_tab_log() {
    let rig = started();
    for text in ["one", "two", "three"] { enqueue(&rig, text); }
    let items = queue(&rig).items;
    change(&rig, Change::Pause { paused: true });
    change(&rig, Change::Edit { id: items[0].id.clone(), text: "corrected".into() });
    change(&rig, Change::Move { id: items[2].id.clone(), before_id: Some(items[0].id.clone()) });
    change(&rig, Change::Delete { id: items[1].id.clone() });
    change(&rig, Change::Enqueue { text: "look".into(), images: vec![ImageInput { media_type: "image/png".into(), data: "aW1hZ2U=".into(), name: Some("shot.png".into()) }], files: Vec::new(), send_now: false });
    let path = store::log_path(SESSION, TAB).unwrap();
    let restored = Queue::restore(&path).unwrap();
    assert_eq!(restored, queue(&rig));
    assert!(restored.paused);
    assert_eq!(restored.items.iter().map(|item| item.text.as_str()).collect::<Vec<_>>(), ["three", "corrected", "look"]);
    let image = unsent::image_input(&restored.items[2].images[0]).unwrap();
    assert_eq!((image.data.as_str(), image.name.as_deref()), ("aW1hZ2U=", Some("shot.png")));
    hook(&rig, "Stop", json!({}));
    // An explicit dispatch attempts the same eligibility check as the worker.
    rig.manager.deliver_held(SESSION, TAB).unwrap();
    assert_eq!(queue(&rig), restored);
    change(&rig, Change::Pause { paused: false });
    prompt(&rig, "three");
    rig.wait("resumed first item removed", || queue(&rig).items.len() == 2);
    assert_eq!(queue(&rig).items[0].text, "corrected");
    hook(&rig, "Stop", json!({}));
    prompt(&rig, "corrected");
    hook(&rig, "Stop", json!({}));
    rig.wait("attachment prompt recorded", || queue(&rig).items.is_empty());
    let events: Vec<AgentEvent> = store::read_lines(&path).unwrap();
    let images = events.iter().find_map(|event| match &event.payload {
        Payload::UserMessage { text, images, .. } if text == "look" => Some(images), _ => None,
    }).unwrap();
    assert_eq!(images.len(), 1);
    assert_eq!(unsent::image_input(&images[0]).unwrap().data, "aW1hZ2U=");
}

#[test]
fn a_failed_queue_write_never_acknowledges_or_changes_the_queue() {
    let rig = started();
    enqueue(&rig, "keep me");
    let original = queue(&rig);
    let rt = rig.rt();
    let path = rt.lock().unwrap().log_path.clone();
    // An unwritable target works even in CI running with broad permissions.
    rt.lock().unwrap().log_path = rig._dir.path().to_path_buf();
    assert!(rig.manager.change_held(SESSION, TAB, Change::Delete { id: original.items[0].id.clone() }).is_err());
    assert_eq!(queue(&rig), original);
    rt.lock().unwrap().log_path = path;
}

#[test]
fn a_claim_interrupted_by_restart_is_retained_and_paused_but_a_logged_send_is_not_repeated() {
    let rig = started();
    enqueue(&rig, "next");
    let mut claimed = queue(&rig);
    claimed.sending = Some(claimed.items[0].id.clone());
    claimed.next = claimed.sending.clone();
    rig.manager.save_held(&mut rig.rt().lock().unwrap(), claimed).unwrap();
    let path = store::log_path(SESSION, TAB).unwrap();
    let restored = Queue::restore(&path).unwrap();
    assert_eq!(restored.items.len(), 1);
    assert!(restored.paused && restored.sending.is_none() && restored.next.is_none());
    rig.manager.publish(&mut rig.rt().lock().unwrap(), Payload::UserMessage { text: "next".into(), author: None, bot: None, images: Vec::new(), queued: false, files: Vec::new(), baseline: None, cwd: None }, None);
    assert!(Queue::restore(&path).unwrap().items.is_empty());
}

#[test]
fn send_now_selects_the_requested_item_even_when_paused_and_hard_stop_keeps_the_rest() {
    let rig = started();
    for text in ["first", "chosen", "last"] { enqueue(&rig, text); }
    change(&rig, Change::Pause { paused: true });
    let id = queue(&rig).items[1].id.clone();
    change(&rig, Change::SendNow { id });
    // The stand-in reads Escape but has no interrupt hook: supply the same
    // aborted boundary a provider emits after it takes that Escape.
    rig.manager.close_open_turn(&mut rig.rt().lock().unwrap(), TurnStatus::Aborted, None);
    prompt(&rig, "chosen");
    rig.wait("chosen removed", || queue(&rig).items.len() == 2 && queue(&rig).sending.is_none());
    assert!(queue(&rig).paused);
    assert_eq!(queue(&rig).items.iter().map(|item| item.text.clone()).collect::<Vec<_>>(), ["first", "last"]);
    rig.manager.stop(SESSION, TAB).unwrap();
    assert_eq!(queue(&rig).items.len(), 2);
    assert!(queue(&rig).paused);
}

#[test]
fn reading_history_during_a_delivery_does_not_write_the_consumed_item_back() {
    let rig = started();
    enqueue(&rig, "next");
    let mut claimed = queue(&rig);
    claimed.sending = Some(claimed.items[0].id.clone());
    rig.manager.save_held(&mut rig.rt().lock().unwrap(), claimed).unwrap();
    rig.manager.publish(&mut rig.rt().lock().unwrap(), Payload::UserMessage { text: "next".into(), author: None, bot: None, images: Vec::new(), queued: false, files: Vec::new(), baseline: None, cwd: None }, None);
    let events = rig.manager.load_events(SESSION, TAB).unwrap();
    assert!(Queue::replay(&events).items.is_empty());
    assert!(Queue::restore(&store::log_path(SESSION, TAB).unwrap()).unwrap().items.is_empty());
}

#[test]
fn a_new_runtime_restores_held_messages_after_the_agent_has_stopped() {
    let rig = started();
    enqueue(&rig, "keep after restart");
    rig.manager.stop(SESSION, TAB).unwrap();
    let expected = queue(&rig);
    rig.manager.tabs.lock().unwrap().remove(&key_of(SESSION, TAB));
    let restored = queue(&rig);
    assert_eq!(restored, expected);
    assert!(restored.paused);
    assert_eq!(restored.items[0].text, "keep after restart");
}

#[test]
fn a_held_queue_keeps_an_unopened_session_out_of_the_idle_archive_after_restart() {
    let rig = started();
    enqueue(&rig, "still pending");
    rig.manager.stop(SESSION, TAB).unwrap();
    rig.manager.tabs.lock().unwrap().remove(&key_of(SESSION, TAB));
    let session = index::get(SESSION).unwrap();
    assert_eq!(crate::session_archive::busy(&rig.manager, &session, &[]), Some(crate::session_archive::Kept::Queued));
}

#[cfg(unix)]
#[test]
fn a_runtime_handover_waits_for_a_claimed_delivery_to_finish() {
    let rig = started();
    enqueue(&rig, "next");
    let mut claimed = queue(&rig);
    claimed.sending = Some(claimed.items[0].id.clone());
    rig.manager.save_held(&mut rig.rt().lock().unwrap(), claimed).unwrap();
    assert!(rig.manager.hold_tabs(Duration::from_secs(1), |_| ()).is_err());
}

#[test]
fn a_fresh_idle_prompt_sends_despite_a_paused_queue_or_recovery() {
    for recovery in [None, Some(RecoveryKind::Failed), Some(RecoveryKind::UsageLimit), Some(RecoveryKind::DeliveryUnconfirmed), Some(RecoveryKind::SignedOut)] {
        let rig = started();
        enqueue(&rig, "older held message");
        change(&rig, Change::Pause { paused: true });
        hook(&rig, "Stop", json!({}));
        let saved = queue(&rig);
        rig.rt().lock().unwrap().recovery = recovery;
        let outcome = change(&rig, Change::Enqueue {
            text: "fresh idle message".into(),
            images: vec![ImageInput { media_type: "image/png".into(), data: "aW1hZ2U=".into(), name: Some("shot.png".into()) }],
            files: Vec::new(),
            send_now: false,
        });
        assert!(!outcome.queued, "idle send with {recovery:?}");
        assert!(outcome.events.iter().any(|event| matches!(&event.payload,
            Payload::UserMessage { text, images, queued: false, .. } if text == "fresh idle message" && images.len() == 1)));
        assert_eq!(queue(&rig), saved, "the older paused queue stays intact");
        assert!(rig.rt().lock().unwrap().recovery.is_none());
    }
}

#[test]
fn the_first_prompt_is_sent_immediately_even_with_an_empty_paused_queue() {
    let rig = Rig::new(claude_tab(None), LISTENS);
    change(&rig, Change::Pause { paused: true });
    enqueue(&rig, "first prompt");
    rig.up();
    prompt(&rig, "first prompt");
    assert!(queue(&rig).items.is_empty());
}

#[test]
fn an_idle_send_that_meets_a_new_terminal_turn_is_held_at_the_final_send_lock() {
    let rig = started();
    let admission = crate::issue_pipeline::admission::lock_for(SESSION, TAB);
    let outcome = rig.manager.send_admitted(&admission, SESSION, TAB,
        PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: Some(false), mobile: None, shared_connection: None, author: None,
            agent: "arrived during turn".into(), display: "arrived during turn".into() },
        Vec::new(), None, crate::recovery_log::Origin::Composer).unwrap();
    assert!(outcome.queued);
    assert_eq!(queue(&rig).items[0].text, "arrived during turn");
    assert!(!rig.typed().contains("arrived during turn"));
}

#[test]
fn recovery_explains_why_delivery_is_paused_and_explicit_send_now_can_retry() {
    let rig = started();
    enqueue(&rig, "retry held");
    // Keep the boundary from dispatching until the recovery is in place.
    change(&rig, Change::Pause { paused: true });
    hook(&rig, "Stop", json!({}));
    {
        let rt_arc = rig.rt();
        let mut rt = rt_arc.lock().unwrap();
        rt.held_queue.paused = false;
        rt.recovery = Some(RecoveryKind::UsageLimit);
    }
    rig.manager.deliver_held(SESSION, TAB).unwrap();
    let blocked = queue(&rig);
    assert!(blocked.paused);
    assert!(blocked.error.as_deref().unwrap().contains("usage limit"));
    assert!(blocked.error.as_deref().unwrap().contains("Send now"));
    change(&rig, Change::SendNow { id: blocked.items[0].id.clone() });
    prompt(&rig, "retry held");
    rig.wait("explicit retry delivered", || queue(&rig).items.is_empty());
}

#[test]
fn resume_retries_recovery_but_unconfirmed_cli_input_explains_how_to_get_unstuck() {
    let rig = started();
    enqueue(&rig, "resume held");
    change(&rig, Change::Pause { paused: true });
    hook(&rig, "Stop", json!({}));
    {
        let rt_arc = rig.rt();
        let mut rt = rt_arc.lock().unwrap();
        rt.recovery = Some(RecoveryKind::DeliveryUnconfirmed);
        if let Engine::Cli(cli) = &mut rt.engine { cli.awaiting_delivery = Some(1); }
    }
    change(&rig, Change::Pause { paused: false });
    rig.wait("blocked explanation", || queue(&rig).error.is_some());
    assert!(queue(&rig).error.unwrap().contains("not confirmed an earlier message"));
    assert_eq!(queue(&rig).items.len(), 1);
    if let Engine::Cli(cli) = &mut rig.rt().lock().unwrap().engine { cli.awaiting_delivery = None; }
    change(&rig, Change::Pause { paused: false });
    prompt(&rig, "resume held");
    rig.wait("resumed recovery delivered", || queue(&rig).items.is_empty());
}

#[test]
fn a_paused_queue_does_not_keep_the_runtime_busy_but_a_claim_does() {
    let rig = started();
    enqueue(&rig, "durable");
    assert!(queue(&rig).keeps_runtime_busy());
    change(&rig, Change::Pause { paused: true });
    assert!(!queue(&rig).keeps_runtime_busy());
    let mut claimed = queue(&rig);
    claimed.sending = Some(claimed.items[0].id.clone());
    assert!(claimed.keeps_runtime_busy());
}

#[test]
fn a_failed_queue_reconciliation_write_does_not_hide_the_transcript() {
    let rig = started();
    enqueue(&rig, "still held");
    let rt_arc = rig.rt();
    let path = rt_arc.lock().unwrap().log_path.clone();
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.held_queue.paused = true;
        rt.log_path = rig._dir.path().to_path_buf();
    }
    let events = rig.manager.load_events(SESSION, TAB).unwrap();
    assert!(events.iter().any(|event| matches!(&event.payload, Payload::UserMessage { text, .. } if text == "initial")));
    assert!(queue(&rig).paused);
    assert!(Queue::replay(&events).paused);
    rt_arc.lock().unwrap().log_path = path;
}

#[test]
fn a_failed_delivery_claim_write_pauses_visibly_and_keeps_the_item() {
    let rig = started();
    enqueue(&rig, "keep on disk failure");
    change(&rig, Change::Pause { paused: true });
    hook(&rig, "Stop", json!({}));
    let rt_arc = rig.rt();
    let path = rt_arc.lock().unwrap().log_path.clone();
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.held_queue.paused = false;
        rt.log_path = rig._dir.path().to_path_buf();
    }
    assert!(rig.manager.deliver_held(SESSION, TAB).is_err());
    let held = queue(&rig);
    assert!(held.paused && held.sending.is_none());
    assert_eq!(held.items.len(), 1);
    assert!(held.error.unwrap().contains("Could not save the delivery claim"));
    assert!(!rig.typed().contains("keep on disk failure"));
    rt_arc.lock().unwrap().log_path = path;
}

#[test]
fn archive_uses_live_membership_and_invalidates_unopened_log_membership_after_an_edit() {
    let rig = started();
    enqueue(&rig, "pending archive");
    rig.manager.stop(SESSION, TAB).unwrap();
    assert!(rig.manager.has_held_queue(SESSION, TAB).unwrap());
    rig.manager.tabs.lock().unwrap().remove(&key_of(SESSION, TAB));
    assert!(rig.manager.has_held_queue(SESSION, TAB).unwrap());
    let id = queue(&rig).items[0].id.clone();
    change(&rig, Change::Delete { id });
    assert!(!rig.manager.has_held_queue(SESSION, TAB).unwrap());
    rig.manager.tabs.lock().unwrap().remove(&key_of(SESSION, TAB));
    assert!(!rig.manager.has_held_queue(SESSION, TAB).unwrap());
}

/// PRO-290: the same text sent without the claimed follow-up's files is not
/// that follow-up's delivery; with them it is.
#[test]
fn a_claimed_follow_up_with_files_is_matched_on_its_files_too() {
    let rig = started();
    enqueue(&rig, "next");
    let mut claimed = queue(&rig);
    let file = FileRef { path: "/h/attachments/s/k3f9qa/notes.md".into(), name: "notes.md".into(), media_type: None, size: None };
    claimed.items[0].files = vec![file.clone()];
    claimed.sending = Some(claimed.items[0].id.clone());
    rig.manager.save_held(&mut rig.rt().lock().unwrap(), claimed).unwrap();
    let message = |files: Vec<FileRef>| Payload::UserMessage { text: "next".into(), author: None, bot: None, images: Vec::new(), queued: false, files, baseline: None, cwd: None };
    rig.manager.publish(&mut rig.rt().lock().unwrap(), message(Vec::new()), None);
    assert_eq!(Queue::replay(&rig.manager.load_events(SESSION, TAB).unwrap()).items.len(), 1, "a message without the files is another send");
    rig.manager.publish(&mut rig.rt().lock().unwrap(), message(vec![file]), None);
    assert!(Queue::replay(&rig.manager.load_events(SESSION, TAB).unwrap()).items.is_empty(), "the delivery with its files consumes it");
}

/// The agent's turn is refused by its limit, which resets in three hours. Returns when the chat goes on.
fn meets_its_limit(rig: &Rig) -> i64 {
    let timers = rig.manager.auto_resume();
    let entry = timers.arm(crate::session_recovery::ArmAutoResumeRequest {
        session_id: SESSION.into(), tab_id: TAB.into(), resets_at_ms: chrono::Utc::now().timestamp_millis() + 3 * 60 * 60 * 1000,
        window: None, is_swarm_worker: false, swarm_id: None, worker_name: None,
    }).unwrap();
    let rt_arc = rig.rt();
    let mut rt = rt_arc.lock().unwrap();
    // A timer is set for a person's own turn only.
    rt.turn_local_owner_generation = Some(rt.turn_generation);
    rt.turn_open = false;
    rig.manager.needs_recovery(&mut rt, RecoveryKind::UsageLimit, crate::recovery_log::Source::Limit);
    entry.resume_at_ms
}
fn waits_until(rig: &Rig) -> Option<i64> { queue(rig).waits_for_limit.and_then(|wait| wait.until) }
fn texts(rig: &Rig) -> Vec<String> { queue(rig).items.into_iter().map(|item| item.text).collect() }

#[test]
fn a_queue_at_a_limit_goes_out_in_order_after_the_chat_went_on() {
    let rig = started();
    for text in ["then the tests", "then the change log"] { enqueue(&rig, text); }
    let until = meets_its_limit(&rig);
    rig.wait("the queue waits", || waits_until(&rig) == Some(until));
    assert!(!queue(&rig).paused);
    assert_eq!(queue(&rig).error, None);
    rig.manager.deliver_held(SESSION, TAB).unwrap();
    assert!(!rig.typed().contains("then the tests"), "nothing goes out before the time");

    assert_eq!(rig.manager.auto_resume().process_due(until - 1), 0);
    assert_eq!(rig.manager.auto_resume().process_due(until), 1);
    prompt(&rig, crate::session_recovery::AUTO_RESUME_PROMPT);
    rig.wait("no time is shown any more", || queue(&rig).waits_for_limit.is_none());
    assert!(!rig.typed().contains("then the tests"), "what was cut off comes first");
    for (left, text) in [(1, "then the tests"), (0, "then the change log")] {
        hook(&rig, "Stop", json!({}));
        prompt(&rig, text);
        rig.wait("one went out", || queue(&rig).items.len() == left && queue(&rig).sending.is_none());
        assert_eq!(rig.said().iter().filter(|line| line.contains(text)).count(), 1);
    }
}

#[test]
fn a_message_written_during_a_limit_joins_the_queue_and_leaves_the_timer() {
    let rig = started();
    let until = meets_its_limit(&rig);
    let sent = rig.manager.change_held(SESSION, TAB, Change::Enqueue { text: "write the notes".into(), images: Vec::new(), files: Vec::new(), send_now: false }).unwrap();
    assert!(sent.queued);
    assert_eq!((texts(&rig), waits_until(&rig)), (vec!["write the notes".to_string()], Some(until)));
    assert!(rig.manager.auto_resume().get(SESSION, TAB).unwrap().status.is_pending());
    assert!(!rig.typed().contains("write the notes"));

    // Chosen by the person, it goes to the agent now.
    change(&rig, Change::Enqueue { text: "on another model".into(), images: Vec::new(), files: Vec::new(), send_now: true });
    prompt(&rig, "on another model");
    assert!(!rig.manager.auto_resume().get(SESSION, TAB).unwrap().status.is_pending());
    assert_eq!(texts(&rig), ["write the notes"]);
}

#[test]
fn a_message_sent_again_during_a_limit_joins_the_queue_and_one_tried_again_does_not() {
    let rig = started();
    enqueue(&rig, "then the tests");
    // One the agent never took, before the turn that met the limit.
    let (lost, ran) = {
        let rt_arc = rig.rt();
        let mut rt = rt_arc.lock().unwrap();
        let says = |text: &str| -> Payload { serde_json::from_value(json!({ "type": "user_message", "text": text, "queued": false })).unwrap() };
        let lost = rig.manager.publish(&mut rt, says("write the notes"), None).seq;
        rig.manager.publish(&mut rt, Payload::PromptWithdrawn { prompt_seq: lost, unconfirmed: false }, None);
        (lost, rig.manager.publish(&mut rt, says("a turn that ran"), None).seq)
    };
    let until = meets_its_limit(&rig);
    rig.wait("the queue waits", || waits_until(&rig) == Some(until));

    assert!(rig.manager.resend_message(SESSION, TAB, lost, true).unwrap().queued);
    assert_eq!((texts(&rig), waits_until(&rig)), (vec!["then the tests".to_string(), "write the notes".into()], Some(until)));
    assert_eq!(queue(&rig).items[1].replaces, Some(lost), "its bubble in the chat goes with it");
    // Asked for from somewhere else too, it still goes out once.
    let error = rig.manager.resend_message(SESSION, TAB, lost, true).unwrap_err();
    assert!(error.to_string().contains("already waits"), "{error:#}");
    assert_eq!(texts(&rig).len(), 2);
    assert!(rig.manager.auto_resume().get(SESSION, TAB).unwrap().status.is_pending(), "the chat still goes on by itself");
    assert!(!rig.typed().contains("write the notes"));

    // "Retry" on a turn that ran is a person who tries the limit again.
    rig.manager.resend_message(SESSION, TAB, ran, true).unwrap();
    prompt(&rig, "a turn that ran");
    assert!(!rig.manager.auto_resume().get(SESSION, TAB).unwrap().status.is_pending());
}

#[test]
fn a_queue_held_by_the_person_does_not_go_with_the_limit() {
    let rig = started();
    enqueue(&rig, "held back");
    change(&rig, Change::Pause { paused: true });
    let before = queue(&rig);
    meets_its_limit(&rig);
    rig.manager.follow_limit_timer(SESSION, TAB).unwrap();
    assert_eq!(queue(&rig), before);
}

#[test]
fn taking_the_timer_away_holds_the_queue_too() {
    let rig = started();
    enqueue(&rig, "not tonight");
    let until = meets_its_limit(&rig);
    rig.wait("the queue waits", || waits_until(&rig) == Some(until));
    rig.manager.auto_resume().cancel(SESSION, TAB, "user_cancelled").unwrap();
    rig.wait("the queue is held", || queue(&rig).paused);
    assert_eq!((queue(&rig).waits_for_limit, texts(&rig)), (None, vec!["not tonight".to_string()]));
    assert!(!rig.typed().contains("not tonight"));
}

#[test]
fn a_snooze_keeps_the_queue_until_the_later_time() {
    let (rig, until) = waiting("after the break");
    let later = rig.manager.auto_resume().snooze(SESSION, TAB, None).unwrap().unwrap().resume_at_ms;
    assert!(later > until);
    rig.wait("the queue waits longer", || waits_until(&rig) == Some(later));
    assert_eq!(rig.manager.auto_resume().process_due(until), 0);
    rig.manager.deliver_held(SESSION, TAB).unwrap();
    assert!(!rig.typed().contains("after the break"), "nothing goes out at the old time");

    assert_eq!(rig.manager.auto_resume().process_due(later), 1);
    prompt(&rig, crate::session_recovery::AUTO_RESUME_PROMPT);
    rig.wait("no time is shown any more", || queue(&rig).waits_for_limit.is_none());
    hook(&rig, "Stop", json!({}));
    prompt(&rig, "after the break");
    rig.wait("it went out", || queue(&rig).items.is_empty());
    assert_eq!(rig.said().iter().filter(|line| line.contains("after the break")).count(), 1);
}

#[test]
fn a_limit_without_a_known_time_promises_none() {
    let rig = started();
    enqueue(&rig, "some day");
    {
        let rt_arc = rig.rt();
        let mut rt = rt_arc.lock().unwrap();
        rt.turn_open = false;
        rig.manager.needs_recovery(&mut rt, RecoveryKind::UsageLimit, crate::recovery_log::Source::Limit);
    }
    rig.wait("the queue is paused", || queue(&rig).paused);
    assert_eq!(queue(&rig).waits_for_limit, Some(crate::session::held::LimitWait { until: None }));
}

#[test]
fn a_queue_from_before_limits_were_noted_still_reads() {
    let old: Queue = serde_json::from_value(json!({"items":[],"paused":true})).unwrap();
    assert_eq!(old.waits_for_limit, None);
    assert!(serde_json::to_value(&old).unwrap().get("waitsForLimit").is_none());
}

fn waiting(text: &str) -> (Rig, i64) {
    let rig = started();
    enqueue(&rig, text);
    let until = meets_its_limit(&rig);
    rig.wait("the queue waits", || waits_until(&rig) == Some(until));
    (rig, until)
}

#[test]
fn a_chat_over_pipes_waits_for_its_limit_too() {
    use crate::structured_chat::provider::{StructuredEvent, StructuredTurnStatus};
    let rig = started();
    enqueue(&rig, "then the tests");
    let entry = rig.manager.auto_resume().arm(crate::session_recovery::ArmAutoResumeRequest {
        session_id: SESSION.into(), tab_id: TAB.into(), resets_at_ms: chrono::Utc::now().timestamp_millis() + 60 * 60 * 1000,
        window: None, is_swarm_worker: false, swarm_id: None, worker_name: None,
    }).unwrap();
    rig.manager.handle_structured_stdio_event(&rig.rt(), SESSION, TAB,
        &StructuredEvent::TurnCompleted { turn_id: None, status: StructuredTurnStatus::Failed, final_text: Some("You've hit your usage limit.".into()), usage: None }, &Mutex::new(String::new()));
    rig.wait("the queue waits", || waits_until(&rig) == Some(entry.resume_at_ms));
    // Nothing in such a chat holds a message back but the queue itself.
    rig.rt().lock().unwrap().recovery = None;
    rig.manager.auto_resume().cancel(SESSION, TAB, "account_switched").unwrap();
    rig.manager.follow_limit_timer(SESSION, TAB).unwrap();
    rig.manager.deliver_held(SESSION, TAB).unwrap();
    assert_eq!(texts(&rig), ["then the tests"]);
    assert!(!rig.typed().contains("then the tests"), "the account has not changed yet");
}

#[test]
fn a_change_of_account_lets_the_queue_go_only_once_it_is_through() {
    let (rig, _) = waiting("on the other account");
    let waited = rig.manager.queue_waits_for(SESSION, TAB);
    rig.manager.auto_resume().cancel(SESSION, TAB, "account_switched").unwrap();
    rig.manager.follow_limit_timer(SESSION, TAB).unwrap();
    assert!(waits_until(&rig).is_some() && !rig.typed().contains("on the other account"));
    rig.manager.queue_after_switch(SESSION, TAB, waited, true, true);
    prompt(&rig, "on the other account");
    rig.wait("it went out", || queue(&rig).items.is_empty());
    assert_eq!(rig.said().iter().filter(|line| line.contains("on the other account")).count(), 1);
}

#[test]
fn a_person_who_holds_or_stops_during_a_change_of_account_is_told_from_the_change_itself() {
    let (rig, _) = waiting("stays held");
    let word = || rig.manager.persons_word_on_queue(SESSION, TAB);
    let before = word();
    // As the change does it: the timer ends, and an agent that cannot restart in its terminal is stopped.
    rig.manager.auto_resume().cancel(SESSION, TAB, "account_switched").unwrap();
    rig.manager.follow_limit_timer(SESSION, TAB).unwrap();
    rig.manager.stop_now(SESSION, TAB).unwrap();
    assert_eq!(word(), before);
    change(&rig, Change::Pause { paused: true });
    assert_ne!(word(), before, "held");
    let held = word();
    rig.manager.stop(SESSION, TAB).unwrap();
    assert_ne!(word(), held, "stopped");
}

#[test]
fn a_change_of_account_that_failed_holds_the_queue() {
    let (rig, _) = waiting("stays here");
    let waited = rig.manager.queue_waits_for(SESSION, TAB);
    // Refused before anything happened: the timer stands, and so does the time.
    rig.manager.queue_after_switch(SESSION, TAB, waited, false, true);
    assert_eq!(queue(&rig).waits_for_limit, waited);
    rig.manager.auto_resume().cancel(SESSION, TAB, "account_switched").unwrap();
    rig.manager.queue_after_switch(SESSION, TAB, waited, false, true);
    assert!(queue(&rig).paused && waits_until(&rig).is_none());
    assert_eq!(texts(&rig), ["stays here"]);
}

#[test]
fn a_stop_holds_a_queue_that_waited_for_its_limit() {
    let (rig, _) = waiting("not after a stop");
    // As the stop leaves it for a moment: the timer is gone, the queue not yet paused.
    rig.manager.auto_resume().on_session_stopped(SESSION, TAB);
    rig.manager.follow_limit_timer(SESSION, TAB).unwrap();
    assert!(queue(&rig).paused);
    rig.manager.stop(SESSION, TAB).unwrap();
    assert_eq!((queue(&rig).paused, queue(&rig).waits_for_limit, texts(&rig)), (true, None, vec!["not after a stop".to_string()]));
    assert!(!rig.typed().contains("not after a stop"));
}

#[test]
fn a_time_that_is_over_does_not_keep_the_queue() {
    let (rig, until) = waiting("after the limit");
    assert_eq!(rig.manager.auto_resume().process_due(until), 1);
    prompt(&rig, crate::session_recovery::AUTO_RESUME_PROMPT);
    rig.wait("the timer is done", || queue(&rig).waits_for_limit.is_none());
    // A delivery that had read the timer before it fired.
    rig.manager.queue_waits_until(&mut rig.rt().lock().unwrap(), until);
    rig.manager.follow_limit_timer(SESSION, TAB).unwrap();
    assert_eq!(queue(&rig).waits_for_limit, None);
    hook(&rig, "Stop", json!({}));
    prompt(&rig, "after the limit");
    rig.wait("it went out", || queue(&rig).items.is_empty());
}

#[test]
fn a_new_message_joins_a_queue_the_person_holds_at_the_limit() {
    let (rig, _) = waiting("first");
    change(&rig, Change::Pause { paused: true });
    enqueue(&rig, "second");
    assert_eq!((queue(&rig).paused, queue(&rig).waits_for_limit, texts(&rig)), (true, None, vec!["first".to_string(), "second".to_string()]));
    assert!(rig.manager.auto_resume().get(SESSION, TAB).unwrap().status.is_pending(), "the chat itself still goes on");
    assert!(!rig.typed().contains("second"));
}

#[test]
fn a_queue_loaded_after_a_restart_names_no_time_and_stays() {
    let (rig, _) = waiting("kept over a restart");
    // Another start of the app: the tab is read from its log, and the timer waits for a person.
    rig.manager.auto_resume().cancel(SESSION, TAB, "restart_requires_confirmation").unwrap();
    rig.manager.tabs.lock().unwrap().remove(&key_of(SESSION, TAB));
    let loaded = queue(&rig);
    assert!(loaded.paused && loaded.error.is_some());
    assert_eq!(loaded.waits_for_limit, Some(crate::session::held::LimitWait { until: None }));
    assert_eq!(loaded.items[0].text, "kept over a restart");
}

#[test]
fn a_restart_with_an_approved_secret_gives_it_once_and_a_stop_gives_it_up() {
    let rig = started();
    let given = || rig.manager.secret_handles().given_to_tab(SESSION, TAB).len();
    rig.manager.approve_secret_for_test(SESSION, TAB, "first");
    assert_eq!(given(), 0, "a running agent does not get it");
    assert!(rig.manager.restart_with_approvals(SESSION, TAB).unwrap(), "it was started with it");
    assert!(rig.manager.is_running(SESSION, TAB));
    assert_eq!(given(), 1);
    assert!(rig.manager.restart_with_approvals(SESSION, TAB).unwrap_err().to_string().contains("no longer there"));
    assert!(rig.manager.is_running(SESSION, TAB), "nothing to give, so nothing is stopped");

    rig.manager.approve_secret_for_test(SESSION, TAB, "second");
    rig.manager.stop(SESSION, TAB).unwrap();
    assert!(rig.manager.restart_with_approvals(SESSION, TAB).is_err());
    assert!(!rig.manager.is_running(SESSION, TAB));
    assert_eq!(given(), 1, "the second was never given");
}
