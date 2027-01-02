//! Protocol-unit inputs, not a simulated provider or live acceptance evidence.
//! Field contracts: official app-server docs; foreground emitter semantics:
//! rust-v0.164.0 core/compact.rs and compact_remote_v2_installation.rs.
use super::*;

fn client() -> Stdio { Stdio::new("/tmp/terminalx-stdio-contract".into(), "".into(), None, "auto".into(), None) }

fn wire(actions: &[Action]) -> Vec<Value> {
    actions.iter().filter_map(|a| match a { Action::Write(line) => Some(serde_json::from_str(&line.line).unwrap()), _ => None }).collect()
}

fn ready(text: &str) -> (Stdio, Vec<Action>) {
    let mut client = client();
    let start = wire(&client.start(text.into(), vec![]).unwrap());
    assert_eq!(start.len(), 1);
    assert_eq!(start[0]["method"], "initialize");
    let initialized = client.handle(&json!({"id": start[0]["id"], "result": {}}).to_string()).unwrap();
    let initialized = wire(&initialized);
    assert_eq!(initialized[0]["method"], "initialized");
    assert_eq!(initialized[1]["method"], "thread/start");
    let actions = client.handle(&json!({"id": initialized[1]["id"], "result": {"thread": {"id":"thread"}, "model":"gpt-6-astra"}}).to_string()).unwrap();
    (client, actions)
}

fn turn(client: &mut Stdio) -> Vec<Action> {
    client.handle(r#"{"method":"turn/started","params":{"threadId":"thread","turn":{"id":"turn"}}}"#).unwrap()
}

fn item(method: &str, thread: &str) -> String {
    json!({"method":method,"params":{"threadId":thread,"turnId":"turn","item":{"type":"contextCompaction","id":"compact"}}}).to_string()
}

#[test]
fn codex_stdio_handshake_resume_and_acceptance() {
    a_prompt_is_accepted_once_by_whichever_of_its_result_or_start_comes_first();
    a_refused_or_unanswered_prompt_stays_unaccepted_and_compaction_never_waits();
    the_real_thread_is_bound_before_the_first_prompt_write();
    a_known_thread_is_resumed_without_its_turns_before_the_first_prompt();
    a_resume_answered_with_another_thread_sends_no_prompt();
    codex_releases_from_the_verified_minimum_are_supported();
    duplicate_responses_never_replay_the_first_prompt();
    interrupt_during_handshake_fences_the_deferred_input();
}

#[test]
fn codex_stdio_compaction_exit_and_turn_lifecycle() {
    compact_command_is_never_a_user_input_or_a_model_turn();
    exit_closes_start_admission_but_preserves_buffered_completion();
    what_codex_wrote_before_it_exited_counts_until_it_is_read_out();
    a_prompt_is_never_written_until_its_first_byte_is_out();
    late_turn_start_response_cannot_reopen_a_completed_turn();
    errors_carry_evidence_without_fabricating_a_compaction_result();
    buffered_requests_after_exit_do_not_mask_positive_compaction_evidence();
    queued_interrupt_expires_with_its_turn_and_late_error_cannot_fail_next_turn();
    a_turn_refused_for_its_sign_in_ends_with_auth_failed();
}

#[test]
fn codex_stdio_approvals_and_permissions() {
    server_request_ids_are_separate_and_decisions_are_exact_and_single_use();
    a_request_of_a_new_process_is_not_the_answered_one_with_its_number();
    resolved_or_ended_requests_cannot_be_answered();
    unsupported_approval_extensions_fail_closed_without_an_allow();
    resolved_approval_revokes_its_queued_reply();
    every_terminal_turn_expires_visible_approval_cards();
}

#[test]
fn codex_stdio_streaming_reasoning_and_usage() {
    a_streamed_reply_is_previewed_piece_by_piece_and_committed_once();
    a_reasoning_summary_streams_as_thinking_and_is_committed_once();
    a_turn_that_ends_mid_reply_commits_what_it_streamed_once();
    a_reply_cut_off_by_the_connection_is_handed_over_once();
    turn_usage_normalizes_cached_input_and_ignores_late_or_repeated_counters();
    usage_model_follows_sent_overrides_and_null_keeps_the_threads_latest_model();
}

fn a_prompt_is_accepted_once_by_whichever_of_its_result_or_start_comes_first() {
    let accepted = |actions: &[Action]| actions.iter().filter(|action| matches!(action, Action::Accepted)).count();
    let (mut client, actions) = ready("hello");
    assert!(client.unaccepted());
    let result = json!({"id": wire(&actions)[0]["id"], "result": {"turn": {"id": "turn"}}}).to_string();
    assert_eq!(accepted(&client.handle(&result).unwrap()), 1);
    assert!(!client.unaccepted());
    assert_eq!(accepted(&turn(&mut client)), 0);

    let (mut client, actions) = ready("hello");
    let result = json!({"id": wire(&actions)[0]["id"], "result": {"turn": {"id": "turn"}}}).to_string();
    let started = turn(&mut client);
    assert!(matches!(started.first(), Some(Action::Accepted)), "taken before its turn is drawn");
    assert_eq!(accepted(&client.handle(&result).unwrap()), 0);
}

fn a_refused_or_unanswered_prompt_stays_unaccepted_and_compaction_never_waits() {
    let mut client = client();
    client.start("hello".into(), vec![]).unwrap();
    assert!(client.unaccepted(), "a prompt behind the handshake is not taken");
    let (mut client, actions) = ready("hello");
    let refused = json!({"id": wire(&actions)[0]["id"], "error": {"code": -32600, "message": "model not found"}}).to_string();
    assert!(client.handle(&refused).is_err());
    client.fail();
    assert!(client.unaccepted() && client.failed(), "a refused prompt was never received");
    let (client, _) = ready("/compact");
    assert!(!client.unaccepted());
}

fn the_real_thread_is_bound_before_the_first_prompt_write() {
    let (client, actions) = ready("hello");
    assert_eq!(client.thread.as_deref(), Some("thread"));
    assert!(matches!(actions.first(), Some(Action::ThreadReady(id)) if id == "thread"));
    let requests = wire(&actions);
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["method"], "turn/start");
    assert_eq!(requests[0]["params"]["threadId"], "thread");
    assert_eq!(requests[0]["params"]["input"][0]["text"], "hello");
}

fn a_known_thread_is_resumed_without_its_turns_before_the_first_prompt() {
    let mut client = Stdio::new("/tmp/terminalx-stdio-contract".into(), "".into(), None, "auto".into(), Some("thread".into()));
    let start = wire(&client.start("hello again".into(), vec![]).unwrap());
    let initialized = wire(&client.handle(&json!({"id": start[0]["id"], "result": {}}).to_string()).unwrap());
    assert_eq!(initialized[1]["method"], "thread/resume");
    let params = &initialized[1]["params"];
    assert_eq!((&params["threadId"], &params["excludeTurns"]), (&json!("thread"), &json!(true)));
    assert_eq!((&params["approvalPolicy"], &params["sandbox"], &params["cwd"]), (&json!("on-request"), &json!("workspace-write"), &json!("/tmp/terminalx-stdio-contract")));
    let actions = client.handle(&json!({"id": initialized[1]["id"], "result": {"thread": {"id":"thread"}, "model":"gpt-5.4"}}).to_string()).unwrap();
    assert!(matches!(actions.first(), Some(Action::ThreadReady(id)) if id == "thread"));
    let requests = wire(&actions);
    assert_eq!(requests[0]["method"], "turn/start");
    assert_eq!(requests[0]["params"]["input"][0]["text"], "hello again");
    assert!(matches!(&emitted(turn(&mut client))[..], [Payload::TurnStarted { model: Some(model), .. }] if model == "gpt-5.4"));
}

fn a_resume_answered_with_another_thread_sends_no_prompt() {
    let mut client = Stdio::new("/tmp/terminalx-stdio-contract".into(), "".into(), None, "auto".into(), Some("thread".into()));
    client.start("hello again".into(), vec![]).unwrap();
    client.handle(r#"{"id":1,"result":{}}"#).unwrap();
    let error = client.handle(r#"{"id":2,"result":{"thread":{"id":"other"}}}"#).unwrap_err();
    assert!(error.to_string().contains("different thread"), "{error:#}");
    assert!(client.thread.is_none() && !client.ready);
}

fn codex_releases_from_the_verified_minimum_are_supported() {
    for version in ["codex-cli 0.164.0", "codex-cli 0.166.0\n", "codex-cli 0.167.0-alpha.2", "codex-cli 1.0.0"] {
        assert!(supported(version), "{version}");
    }
    for version in ["codex-cli 0.163.9", "codex-cli 0.99.0", "codex 0.166.0", "codex-cli", "codex-cli 0.166", ""] {
        assert!(!supported(version), "{version}");
    }
}

fn duplicate_responses_never_replay_the_first_prompt() {
    let (mut client, _) = ready("hello");
    for id in [1, 2] {
        assert!(client.handle(&json!({"id":id,"result":{"thread":{"id":"other"}}}).to_string()).unwrap().is_empty());
    }
    assert_eq!(client.thread.as_deref(), Some("thread"));
}

fn interrupt_during_handshake_fences_the_deferred_input() {
    let mut client = client();
    client.start("must not send".into(), vec![]).unwrap();
    assert!(client.interrupt().is_err());
    assert!(client.blocked);
    assert!(client.handle(r#"{"id":1,"result":{}}"#).unwrap().is_empty());
    assert!(client.first.is_none());
}

fn compact_command_is_never_a_user_input_or_a_model_turn() {
    let (mut client, actions) = ready("/compact");
    let requests = wire(&actions);
    assert_eq!(requests[0]["method"], "thread/compact/start");
    assert!(requests[0]["params"].get("input").is_none());
    assert!(turn(&mut client).is_empty());
    let started = client.handle(&item("item/started", "thread")).unwrap();
    assert!(matches!(&started[..], [Action::Lifecycle(Observation::ItemStarted { item_id, .. })] if item_id == "compact"));
    let completed = client.handle(&item("item/completed", "thread")).unwrap();
    assert!(matches!(&completed[..], [Action::Lifecycle(Observation::ItemCompleted { .. })]));
    let ended = client.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}"#).unwrap();
    assert!(matches!(&ended[..], [Action::Lifecycle(Observation::TurnEnded { .. }), Action::CompactEnded]));
}

fn exit_closes_start_admission_but_preserves_buffered_completion() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    client.exited = true;
    assert!(client.handle(&item("item/started", "thread")).unwrap().is_empty());
    assert!(matches!(&client.handle(&item("item/completed", "thread")).unwrap()[..], [Action::Lifecycle(Observation::ItemCompleted { .. })]));
    assert!(client.handle(&item("item/completed", "another-thread")).unwrap().is_empty());
    assert!(client.prompt("never replay".into(), vec![]).is_err());
}

/// The process is seen to end before the last of its output is read.
fn what_codex_wrote_before_it_exited_counts_until_it_is_read_out() {
    let (mut client, actions) = ready("hello");
    let request = wire(&actions).remove(0);
    client.leave();
    assert!(client.unaccepted());
    let taken = client.handle(&json!({"id": request["id"], "result":{"turn":{"id":"turn"}}}).to_string()).unwrap();
    assert!(matches!(&taken[..], [Action::Accepted]));
    assert!(turn(&mut client).iter().any(|action| matches!(action, Action::Emit(Payload::TurnStarted { .. }))));
    assert!(client.handle(&approval()).unwrap().is_empty(), "nobody is left to be answered");
    let ended = client.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}"#).unwrap();
    assert!(ended.iter().any(|action| matches!(action, Action::Emit(Payload::TurnCompleted { status: TurnStatus::Ok, .. }))));
    assert!(client.prompt("never replay".into(), vec![]).is_err());
    client.read_out();
    client.leave();
    assert!(!client.unread() && turn(&mut client).is_empty());
}

/// Only a prompt of which nothing is out was certainly not received.
fn a_prompt_is_never_written_until_its_first_byte_is_out() {
    let (mut client, _) = ready("hello");
    assert!(!client.never_written(), "not handed to the writer");
    client.prompt_queued();
    assert!(client.never_written());
    client.prompt_begun();
    assert!(!client.never_written());
    client.prompt_queued();
    assert!(client.never_written());
    turn(&mut client);
    assert!(!client.never_written(), "a turn of Codex's own is what is lost then");
}

fn late_turn_start_response_cannot_reopen_a_completed_turn() {
    let (mut client, actions) = ready("hello");
    let request = wire(&actions).remove(0);
    turn(&mut client);
    client.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}"#).unwrap();
    client.handle(&json!({"id": request["id"], "result":{"turn":{"id":"turn"}}}).to_string()).unwrap();
    assert!(client.turn.is_none());
    assert_eq!(wire(&client.prompt("next".into(), vec![]).unwrap())[0]["method"], "turn/start");
}

fn approval() -> String {
    json!({"id":"server-request", "method":"item/commandExecution/requestApproval", "params":{"threadId":"thread","turnId":"turn","itemId":"command","command":"pwd","availableDecisions":["accept","decline","cancel"]}}).to_string()
}

/// Codex numbers its requests from 0 in each process, and the chat remembers every one that was answered.
fn a_request_of_a_new_process_is_not_the_answered_one_with_its_number() {
    let request = json!({"id":0,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread","turnId":"turn","itemId":"tool","command":"make"}}).to_string();
    let mut cards = Vec::new();
    for _ in 0..2 {
        let (mut client, _) = ready("hello");
        turn(&mut client);
        let actions = client.handle(&request).unwrap();
        let [Action::Emit(Payload::PermissionRequested { request_id, .. })] = &actions[..] else { panic!("approval card missing") };
        assert_eq!(wire(&client.answer(request_id, "allow").unwrap())[0]["id"], 0, "Codex hears its own number");
        let settled = client.handle(r#"{"method":"serverRequest/resolved","params":{"threadId":"thread","requestId":0}}"#).unwrap();
        assert!(matches!(&settled[..], [Action::Emit(Payload::PermissionDecided { request_id: settled, .. })] if settled == request_id));
        cards.push(request_id.clone());
    }
    assert_ne!(cards[0], cards[1]);
}

fn server_request_ids_are_separate_and_decisions_are_exact_and_single_use() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    let actions = client.handle(&approval()).unwrap();
    let [Action::Emit(Payload::PermissionRequested { request_id, .. })] = &actions[..] else { panic!("approval card missing") };
    assert!(client.answer(request_id, "acceptForSession").is_err());
    let response = wire(&client.answer(request_id, "allow").unwrap()).remove(0);
    assert_eq!(response["id"], "server-request");
    assert_eq!(response["result"]["decision"], "accept");
    assert!(client.answer(request_id, "allow").is_err());
    assert!(!client.pending.is_empty(), "server approval must not consume client request IDs");
}

/// A frame of an agent Codex started for this thread, as codex-cli 0.180.0 sent it: its start, its turn, its request
/// for approval and what follows.
fn of_an_agent(line: usize) -> &'static str { include_str!("fixtures/agent_approvals_0180.jsonl").lines().nth(line).unwrap() }

/// A client whose agent asks for approval: the client, and the card.
fn asked_by_an_agent() -> (Stdio, Payload) {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    for line in 0..3 { client.handle(of_an_agent(line)).unwrap(); }
    let mut actions = client.handle(of_an_agent(3)).unwrap();
    assert_eq!(actions.len(), 1, "{actions:?}");
    let Action::Emit(card) = actions.remove(0) else { panic!("approval card missing") };
    (client, card)
}

#[test]
fn an_agent_codex_started_asks_the_person_too() {
    for (option, decision) in [("allow", "accept"), ("deny", "decline")] {
        let (mut client, card) = asked_by_an_agent();
        let Payload::PermissionRequested { request_id, tool_name, input, agent_id, agent_type, .. } = card else { panic!("{card:?}") };
        assert_eq!((tool_name.as_str(), input["command"].as_str()), ("item/commandExecution/requestApproval", Some("/bin/zsh -lc 'touch /work/A'")));
        assert_eq!((agent_id.as_deref(), agent_type.as_deref()), (Some("agent-thread"), Some("one")), "the card says who asks");
        let actions = client.answer(&request_id, option).unwrap();
        let [Action::Write(frame)] = &actions[..] else { panic!("{actions:?}") };
        assert!(client.write_is_current(frame) && frame.approval() == Some((request_id.as_str(), option == "allow")));
        assert_eq!(wire(&actions), [json!({"id": 0, "result": {"decision": decision}})]);
        client.retire_write(frame, true);
        assert!(client.handle(of_an_agent(4)).unwrap().is_empty(), "an answered request is settled once");
        // It asks again, and is asked about again.
        assert!(matches!(&client.handle(of_an_agent(5)).unwrap()[..], [Action::Emit(Payload::PermissionRequested { .. })]));
    }
}

#[test]
fn an_agents_request_ends_with_whatever_asked_it() {
    let lapsed = |actions: &[Action]| actions.iter().filter(|action| matches!(action, Action::Emit(Payload::PermissionDecided { allowed: false, automatic: true, .. }))).count();
    // Codex settled it, or its agent's own turn ended.
    for line in [4, 7] {
        let (mut client, _) = asked_by_an_agent();
        let actions = client.handle(of_an_agent(line)).unwrap();
        assert_eq!((lapsed(&actions), actions.len()), (1, 1), "{actions:?}");
        assert!(client.asks.is_empty() && client.turn.is_some(), "the turn the person sees goes on");
    }
    // The turn the person sees ended before its agent's: nobody is asked any more, and the agent is not left waiting.
    let (mut client, _) = asked_by_an_agent();
    let actions = client.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"interrupted"}}}"#).unwrap();
    assert_eq!((lapsed(&actions), wire(&actions)), (1, vec![json!({"id": 0, "result": {"decision": "decline"}})]));
    let [frame] = &actions.iter().filter_map(|action| match action { Action::Write(frame) => Some(frame), _ => None }).collect::<Vec<_>>()[..] else { panic!("{actions:?}") };
    assert!(client.write_is_current(frame));
    // Nor is the person asked what comes after that.
    let actions = client.handle(of_an_agent(5)).unwrap();
    assert_eq!(wire(&actions), [json!({"id": 1, "result": {"decision": "decline"}})]);
    assert!(matches!(&actions[1], Action::Emit(Payload::Status { text, .. }) if text.contains("Nothing was approved")) && client.asks.is_empty());
}

#[test]
fn a_request_of_no_turn_the_person_sees_is_refused_and_the_connection_goes_on() {
    let request = |method: &str, thread: &str, turn: &str| json!({"id": "late", "method": method, "params": {"threadId": thread, "turnId": turn, "itemId": "command", "command": "pwd"}}).to_string();
    for (thread, of) in [("thread", "an earlier turn"), ("a stranger", "turn")] {
        let (mut client, _) = ready("hello");
        turn(&mut client);
        for method in ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"] {
            assert_eq!(wire(&client.handle(&request(method, thread, of)).unwrap()), [json!({"id": "late", "result": {"decision": "decline"}})]);
        }
        assert_eq!(wire(&client.handle(&request("item/tool/requestUserInput", thread, of)).unwrap())[0]["error"]["code"], -32601);
        assert!(client.asks.is_empty() && client.answers.is_empty() && client.turn.is_some());
    }
}

fn resolved_or_ended_requests_cannot_be_answered() {
    let (mut client, _) = ready("hello");
    let asked = client.ask_ids.of(&json!("server-request"));
    turn(&mut client);
    client.handle(&approval()).unwrap();
    client.handle(r#"{"method":"serverRequest/resolved","params":{"threadId":"thread","requestId":"server-request"}}"#).unwrap();
    assert!(client.answer(&asked, "allow").is_err());
    client.handle(&approval()).unwrap();
    client.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"interrupted"}}}"#).unwrap();
    assert!(client.answer(&asked, "allow").is_err());
}

fn errors_carry_evidence_without_fabricating_a_compaction_result() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    for retry in [true, false] {
        let actions = client.handle(&json!({"method":"error","params":{"threadId":"thread","turnId":"turn","willRetry":retry,"error":{"message":"provider failure"}}}).to_string()).unwrap();
        assert!(matches!(&actions[0], Action::Lifecycle(Observation::TurnError { will_retry, .. }) if *will_retry == retry));
        assert!(!actions.iter().any(|a| matches!(a, Action::Lifecycle(Observation::ItemCompleted { .. }))));
    }
}

fn unsupported_approval_extensions_fail_closed_without_an_allow() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    let actions = client.handle(r#"{"id":44,"method":"item/permissions/requestApproval","params":{"threadId":"thread","turnId":"turn","itemId":"permissions"}}"#).unwrap();
    let response = wire(&actions).remove(0);
    assert_eq!(response["error"]["code"], -32601);
    assert!(response.get("result").is_none());
    assert!(client.asks.is_empty());
}

fn buffered_requests_after_exit_do_not_mask_positive_compaction_evidence() {
    for failed in [false, true] {
        let (mut client, _) = ready("hello");
        turn(&mut client);
        client.handle(&item("item/started", "thread")).unwrap();
        if failed { client.fail(); } else { client.exited = true; }
        assert!(client.handle(&approval()).unwrap().is_empty());
        assert!(client.handle(&item("item/started", "thread")).unwrap().is_empty());
        assert!(matches!(&client.handle(&item("item/completed", "thread")).unwrap()[..], [Action::Lifecycle(Observation::ItemCompleted { .. })]));
    }
}

fn queued_interrupt_expires_with_its_turn_and_late_error_cannot_fail_next_turn() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    let mut actions = client.interrupt().unwrap();
    let Action::Write(frame) = actions.remove(0) else { panic!("interrupt frame missing") };
    assert!(client.write_is_current(&frame));
    let id = serde_json::from_str::<Value>(&frame.line).unwrap()["id"].clone();
    client.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}"#).unwrap();
    assert!(!client.write_is_current(&frame));
    client.retire_write(&frame, false);
    client.prompt("next".into(), vec![]).unwrap();
    assert!(client.handle(&json!({"id":id,"error":{"message":"turn no longer active"}}).to_string()).unwrap().is_empty());
    assert!(!client.blocked);
}

fn resolved_approval_revokes_its_queued_reply() {
    let (mut client, _) = ready("hello");
    let asked = client.ask_ids.of(&json!("server-request"));
    turn(&mut client);
    client.handle(&approval()).unwrap();
    let mut actions = client.answer(&asked, "allow").unwrap();
    let Action::Write(frame) = actions.remove(0) else { panic!("approval frame missing") };
    assert!(client.write_is_current(&frame));
    let resolution = r#"{"method":"serverRequest/resolved","params":{"threadId":"thread","requestId":"server-request"}}"#;
    let actions = client.handle(resolution).unwrap();
    assert!(matches!(&actions[..], [Action::Emit(Payload::PermissionDecided { request_id, allowed: false, automatic: true, label, .. })] if *request_id == asked && label == "Lapsed"));
    assert!(client.handle(resolution).unwrap().is_empty(), "duplicate resolution must not invent another decision");
    assert!(!client.write_is_current(&frame));
    client.retire_write(&frame, false);
    assert!(!client.blocked);
}

fn every_terminal_turn_expires_visible_approval_cards() {
    for status in ["completed", "failed", "interrupted"] {
        let (mut client, _) = ready("hello");
        let asked = client.ask_ids.of(&json!("server-request"));
        turn(&mut client);
        client.handle(&approval()).unwrap();
        let actions = client.handle(&json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":status}}}).to_string()).unwrap();
        let expired = actions.iter().position(|action| matches!(action, Action::Emit(Payload::PermissionDecided { request_id, allowed: false, .. }) if *request_id == asked)).unwrap();
        let completed = actions.iter().position(|action| matches!(action, Action::Emit(Payload::TurnCompleted { .. }))).unwrap();
        assert!(expired < completed, "cards expire before terminal status is published");
        assert!(client.asks.is_empty());
    }
}

/// #667: a failed turn whose model request Codex was refused for ends as a
/// refused sign-in; any other failure does not.
fn a_turn_refused_for_its_sign_in_ends_with_auth_failed() {
    let ended = |error: Value| {
        let (mut client, _) = ready("hello");
        turn(&mut client);
        let actions = client.handle(&json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"failed","error":error}}}).to_string()).unwrap();
        actions.into_iter().find_map(|action| match action { Action::Emit(Payload::TurnCompleted { auth_failed, final_text, .. }) => Some((auth_failed, final_text)), _ => None }).unwrap()
    };
    for refused in [
        json!({"message": "unexpected status 401 Unauthorized", "codexErrorInfo": "unauthorized"}),
        json!({"message": "request failed", "codexErrorInfo": {"responseStreamConnectionFailed": {"httpStatusCode": 401}}}),
        json!({"message": "account/read failed: workspace routing discovery unauthorized (401)"}),
        json!({"message": "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again."}),
    ] {
        assert!(ended(refused.clone()).0, "{refused}");
    }
    for other in [
        json!({"message": "stream disconnected before completion", "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": null}}}),
        json!({"message": "error sending request: connection refused", "codexErrorInfo": {"httpConnectionFailed": {"httpStatusCode": 503}}}),
        json!({"message": "You've hit your usage limit.", "codexErrorInfo": "usageLimitExceeded"}),
    ] {
        let (auth_failed, final_text) = ended(other.clone());
        assert!(!auth_failed, "{other}");
        assert_eq!(final_text.as_deref(), other["message"].as_str());
    }
    // A turn that ended well is never a refusal, whatever it says.
    let (mut client, _) = ready("hello");
    turn(&mut client);
    let actions = client.handle(r#"{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed","error":{"codexErrorInfo":"unauthorized"}}}}"#).unwrap();
    assert!(actions.iter().any(|action| matches!(action, Action::Emit(Payload::TurnCompleted { auth_failed: false, .. }))));
}

fn emitted(actions: Vec<Action>) -> Vec<Payload> {
    actions.into_iter().filter_map(|action| match action { Action::Emit(payload) => Some(payload), _ => None }).collect()
}

fn piece(method: &str, item: &str, delta: &str, part: i64) -> String {
    json!({"method":method,"params":{"threadId":"thread","turnId":"turn","itemId":item,"delta":delta,"summaryIndex":part}}).to_string()
}

fn completed(item: Value) -> String {
    json!({"method":"item/completed","params":{"threadId":"thread","turnId":"turn","completedAtMs":0,"item":item}}).to_string()
}

fn ended(status: &str) -> String {
    json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":status}}}).to_string()
}

/// #644: a reply arrives in many pieces. Each is a live preview of its block;
/// the reply is committed once, whole, when its item completes.
fn a_streamed_reply_is_previewed_piece_by_piece_and_committed_once() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    for text in ["One ", "reply, ", "streamed."] {
        let shown = emitted(client.handle(&piece("item/agentMessage/delta", "msg_2", text, 0)).unwrap());
        assert!(matches!(&shown[..], [Payload::Delta(Delta::TextDelta { block, text: preview })] if *block == super::block("msg_2") && preview == text), "{shown:?}");
    }
    assert!(emitted(client.handle(&piece("item/agentMessage/delta", "msg_2", "", 0)).unwrap()).is_empty(), "an empty piece shows nothing");
    let commit = completed(json!({"type":"agentMessage","id":"msg_2","text":"One reply, streamed."}));
    let told = emitted(client.handle(&commit).unwrap());
    assert!(matches!(&told[..], [Payload::AssistantText { block: Some(block), text }] if *block == super::block("msg_2") && text == "One reply, streamed."), "{told:?}");
    assert!(emitted(client.handle(&commit).unwrap()).is_empty(), "a repeated completion adds nothing");
    assert!(emitted(client.handle(&piece("item/agentMessage/delta", "msg_2", "late", 0)).unwrap()).is_empty(), "nor does a late piece");
    // A reply Codex did not stream is committed when it completes.
    let told = emitted(client.handle(&completed(json!({"type":"agentMessage","id":"msg_3","text":"Whole."}))).unwrap());
    assert!(matches!(&told[..], [Payload::AssistantText { text, .. }] if text == "Whole."), "{told:?}");
    let end = emitted(client.handle(&ended("completed")).unwrap());
    assert!(matches!(&end[..], [Payload::TurnCompleted { status: TurnStatus::Ok, .. }]), "nothing is committed twice: {end:?}");
}

/// A reasoning summary streams as thinking and is committed as one block, its
/// parts a paragraph apart in the preview as in the completed summary.
fn a_reasoning_summary_streams_as_thinking_and_is_committed_once() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    let mut preview = String::new();
    for (text, part) in [("Reading ", 0), ("the brief.", 0), ("Writing ", 1), ("the reply.", 1)] {
        let shown = emitted(client.handle(&piece("item/reasoning/summaryTextDelta", "rs_1", text, part)).unwrap());
        let [Payload::Delta(Delta::ThinkingDelta { block, text })] = &shown[..] else { panic!("no thinking preview: {shown:?}") };
        assert_eq!(*block, super::block("rs_1"));
        preview.push_str(text);
    }
    assert_eq!(preview, "Reading the brief.\n\nWriting the reply.");
    let told = emitted(client.handle(&completed(json!({"type":"reasoning","id":"rs_1","summary":["Reading the brief.","Writing the reply."],"content":[]}))).unwrap());
    assert!(matches!(&told[..], [Payload::Reasoning { block: Some(block), text }] if *block == super::block("rs_1") && *text == preview), "{told:?}");
    // Reasoning without a summary shows nothing.
    assert!(emitted(client.handle(&completed(json!({"type":"reasoning","id":"rs_2","summary":[],"content":["hidden"]}))).unwrap()).is_empty());
    assert!(matches!(&emitted(client.handle(&ended("completed")).unwrap())[..], [Payload::TurnCompleted { .. }]));
}

/// A turn that ends while a reply is still streaming, however it ends, keeps
/// what the reader saw: committed once, before the turn's end.
fn a_turn_that_ends_mid_reply_commits_what_it_streamed_once() {
    for status in ["completed", "interrupted", "failed"] {
        let (mut client, _) = ready("hello");
        turn(&mut client);
        client.handle(&piece("item/reasoning/summaryTextDelta", "rs_1", "Thinking", 0)).unwrap();
        for text in ["Half ", "a reply"] {
            client.handle(&piece("item/agentMessage/delta", "msg_2", text, 0)).unwrap();
        }
        let end = emitted(client.handle(&ended(status)).unwrap());
        assert!(matches!(&end[..], [
            Payload::Reasoning { block: Some(thought), text: thinking },
            Payload::AssistantText { block: Some(reply), text },
            Payload::TurnCompleted { .. },
        ] if *thought == super::block("rs_1") && thinking == "Thinking" && *reply == super::block("msg_2") && text == "Half a reply"), "{status}: {end:?}");
        assert!(emitted(client.handle(&completed(json!({"type":"agentMessage","id":"msg_2","text":"Half a reply, finished"}))).unwrap()).is_empty(), "{status}: a late completion adds nothing");
        assert!(client.unfinished().is_empty());
    }
}

/// A connection that ends mid-reply (Stop, a crash) leaves the session to
/// commit what streamed: once, however often it asks.
fn a_reply_cut_off_by_the_connection_is_handed_over_once() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    client.handle(&piece("item/agentMessage/delta", "msg_2", "Cut ", 0)).unwrap();
    client.handle(&piece("item/agentMessage/delta", "msg_2", "off", 0)).unwrap();
    client.exited = true;
    assert!(client.handle(&piece("item/agentMessage/delta", "msg_2", " after exit", 0)).unwrap().is_empty());
    let left = client.unfinished();
    assert!(matches!(&left[..], [Payload::AssistantText { block: Some(block), text }] if *block == super::block("msg_2") && text == "Cut off"), "{left:?}");
    assert!(client.unfinished().is_empty());
}

fn turn_usage_normalizes_cached_input_and_ignores_late_or_repeated_counters() {
    let (mut client, actions) = ready("hello");
    assert!(wire(&actions)[0]["params"]["model"].is_null(), "default selection stays implicit");
    turn(&mut client);
    let reading = |turn: &str, input, cached, output| json!({"method":"thread/tokenUsage/updated","params":{
        "threadId":"thread","turnId":turn,"tokenUsage":{
            "total":{"inputTokens":input,"cachedInputTokens":cached,"outputTokens":output,"totalTokens":input + output},
            "last":{"inputTokens":input,"cachedInputTokens":cached,"outputTokens":output,"totalTokens":input + output},
            "modelContextWindow":200000
        }
    }}).to_string();
    let mapped = emitted(client.handle(&reading("turn", 100u64, 80u64, 20u64)).unwrap());
    assert!(matches!(&mapped[..], [Payload::UsageUpdate(Usage { model: Some(model), input_tokens: Some(20), output_tokens: Some(20), cache_read_tokens: Some(80), cache_write_tokens: Some(0), cost_usd: Some(_), .. })] if model == "gpt-6-astra"));
    let repeated = emitted(client.handle(&reading("turn", 100, 80, 20)).unwrap());
    assert!(matches!(&repeated[..], [Payload::UsageUpdate(Usage { input_tokens: Some(20), output_tokens: Some(20), cache_read_tokens: Some(80), .. })]));
    assert!(emitted(client.handle(&reading("old-turn", 900, 800, 200)).unwrap()).is_empty());
    client.handle(&ended("completed")).unwrap();
    assert!(emitted(client.handle(&reading("turn", 100, 80, 20)).unwrap()).is_empty());
}

fn usage_model_follows_sent_overrides_and_null_keeps_the_threads_latest_model() {
    let (mut client, _) = ready("hello");
    turn(&mut client);
    client.handle(&ended("completed")).unwrap();

    client.set_model("gpt-5.4");
    let requests = wire(&client.prompt("next".into(), vec![]).unwrap());
    assert_eq!(requests[0]["params"]["model"], "gpt-5.4");
    // A setting change after submitting this prompt applies only to the next.
    client.set_model("gpt-6-astra");
    assert!(matches!(&emitted(turn(&mut client))[..], [Payload::TurnStarted { model: Some(model), .. }] if model == "gpt-5.4"));
    client.handle(&ended("completed")).unwrap();

    client.set_model("");
    let requests = wire(&client.prompt("continue".into(), vec![]).unwrap());
    assert!(requests[0]["params"]["model"].is_null());
    assert!(matches!(&emitted(turn(&mut client))[..], [Payload::TurnStarted { model: Some(model), .. }] if model == "gpt-5.4"));
    client.handle(&ended("completed")).unwrap();

    // An override withdrawn before writing never changes the thread's model.
    client.set_model("gpt-6-astra");
    let actions = client.prompt("withdrawn".into(), vec![]).unwrap();
    let Action::Write(frame) = &actions[0] else { panic!("expected prompt frame") };
    client.withdraw(frame);
    client.set_model("");
    client.prompt("continue again".into(), vec![]).unwrap();
    assert!(matches!(&emitted(turn(&mut client))[..], [Payload::TurnStarted { model: Some(model), .. }] if model == "gpt-5.4"));
}

#[test]
fn codex_plan_updates_emit_a_finished_checklist_and_ignore_other_turns() {
    let (mut client, _) = ready("work");
    turn(&mut client);
    let update = |id: &str| json!({"method":"turn/plan/updated","params":{"threadId":"thread","turnId":id,
        "plan":[{"step":"Verify","status":"inProgress"}]}}).to_string();
    assert!(client.handle(&update("old")).unwrap().is_empty());
    assert!(matches!(client.handle(&update("turn")).unwrap().as_slice(), [
        Action::Emit(Payload::ToolCallStarted { name, input, .. }),
        Action::Emit(Payload::ToolCallCompleted { .. })
    ] if name == "update_plan" && input["plan"][0]["step"] == "Verify"));
}

/// Recorded from codex-cli 0.180.0: it offers "accept", "accept and allow such
/// commands from now on" and "cancel". A plain "decline" is not among them and
/// is honoured all the same.
#[test]
fn a_command_approval_as_codex_sends_it_is_shown_and_answered_once() {
    let recorded = include_str!("fixtures/command_approvals_0180.jsonl");
    assert_eq!(recorded.lines().count(), 5);
    for request in recorded.lines() {
        for (option, decision) in [("allow", "accept"), ("deny", "decline")] {
            let (mut client, _) = ready("hello");
            turn(&mut client);
            let actions = client.handle(request).unwrap();
            let [Action::Emit(Payload::PermissionRequested { request_id, input, .. })] = &actions[..] else { panic!("no card for {request}") };
            assert_eq!(input["environmentId"], "local");
            let response = wire(&client.answer(request_id, option).unwrap()).remove(0);
            assert_eq!(response["result"], json!({"decision": decision}), "only this once, and nothing it proposes besides");
        }
    }
    // One that cannot be allowed once is not shown as if it could: it is declined, and the person is told.
    let (mut client, _) = ready("hello");
    turn(&mut client);
    let mut request: Value = serde_json::from_str(recorded.lines().next().unwrap()).unwrap();
    request["params"]["availableDecisions"] = json!(["acceptForSession", "cancel"]);
    let actions = client.handle(&request.to_string()).unwrap();
    assert_eq!(wire(&actions).remove(0)["result"], json!({"decision": "decline"}));
    assert!(matches!(&actions[1..], [Action::Emit(Payload::Status { text, .. })] if text.contains("Nothing was approved")));
    assert!(client.asks.is_empty());
}
