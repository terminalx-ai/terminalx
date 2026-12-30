use super::*;
use crate::events::{SubagentRef, TurnStatus};

fn block(index: u32) -> BlockRef {
    BlockRef { message_id: "m1".into(), index }
}

fn event(seq: u64, payload: Payload) -> AgentEvent {
    AgentEvent {
        id: format!("e{seq}"),
        session_id: "s1".into(),
        tab_id: "t1".into(),
        harness: "claude".into(),
        seq,
        ts: "2026-01-01T00:00:00Z".into(),
        message_ts: Some(format!("time {seq}")),
        prompt_request_id: None,
        subagent: None,
        payload,
    }
}

fn text(index: u32, text: &str) -> Payload {
    Payload::Delta(Delta::TextDelta { block: block(index), text: text.into() })
}

fn thinking(index: u32, text: &str) -> Payload {
    Payload::Delta(Delta::ThinkingDelta { block: block(index), text: text.into() })
}

fn after(payloads: impl IntoIterator<Item = Payload>) -> Running {
    let mut running = Running::default();
    for (at, payload) in payloads.into_iter().enumerate() {
        running.note(&event(at as u64 + 1, payload));
    }
    running
}

fn shown(running: &Running) -> Vec<(LiveKind, String)> {
    running.clone().hand_over(0, |_| {}).blocks.into_iter().map(|block| (block.kind, block.text)).collect()
}

fn turn_end() -> Payload {
    serde_json::from_value(serde_json::json!({ "type": "turn_completed", "status": TurnStatus::Ok })).unwrap()
}

fn user_message(queued: bool) -> Payload {
    serde_json::from_value(serde_json::json!({ "type": "user_message", "text": "next", "queued": queued })).unwrap()
}

#[test]
fn ten_pieces_are_one_text_with_the_time_of_the_first() {
    let live = after((0..10).map(|piece| text(0, &format!("{piece} ")))).hand_over(10, |_| {});
    assert_eq!(live.seq, 10);
    assert_eq!(live.blocks.len(), 1);
    assert_eq!(live.blocks[0].text, "0 1 2 3 4 5 6 7 8 9 ");
    assert_eq!(live.blocks[0].message_ts.as_deref(), Some("time 1"));
    assert!(!live.blocks[0].cut);
}

#[test]
fn a_finished_block_goes_and_another_stays() {
    let mut running = after([text(0, "first"), text(1, "second")]);
    running.note(&event(3, Payload::AssistantText { block: Some(block(0)), text: "first".into() }));
    assert_eq!(shown(&running), [(LiveKind::Text, "second".into())]);
    // An agent that does not say which block it finished has finished them all.
    running.note(&event(4, Payload::AssistantText { block: None, text: "second".into() }));
    assert!(shown(&running).is_empty());
}

#[test]
fn text_stays_when_its_block_stops_until_the_finished_text_is_saved() {
    let running = after([text(0, "whole"), Payload::Delta(Delta::BlockStop { block: block(0) })]);
    assert_eq!(shown(&running), [(LiveKind::Text, "whole".into())]);
}

#[test]
fn thinking_goes_when_the_agent_writes_calls_a_tool_or_stops_thinking() {
    let begun = after([thinking(0, "hm")]);
    assert_eq!(shown(&begun), [(LiveKind::Thinking, "hm".into())]);
    for next in [
        Payload::Delta(Delta::BlockStop { block: block(0) }),
        Payload::Delta(Delta::BlockStart { block: block(1), block_type: "tool_use".into() }),
        Payload::Delta(Delta::InputDelta { block: block(1), partial_json: "{".into() }),
        Payload::Reasoning { block: Some(block(0)), text: "hm".into() },
    ] {
        let mut running = begun.clone();
        running.note(&event(2, next));
        assert!(shown(&running).is_empty());
    }
    let mut running = begun;
    running.note(&event(2, text(1, "so")));
    assert_eq!(shown(&running), [(LiveKind::Text, "so".into())]);
}

#[test]
fn a_turn_end_and_a_new_message_drop_all_but_a_queued_message_does_not() {
    for (next, left) in [(turn_end(), 0), (user_message(false), 0), (user_message(true), 1)] {
        let mut running = after([text(0, "half")]);
        running.note(&event(2, next));
        assert_eq!(shown(&running).len(), left);
    }
}

#[test]
fn a_subagent_neither_adds_nor_ends_anything() {
    let mut running = after([text(0, "main")]);
    for payload in [text(0, " other"), Payload::AssistantText { block: None, text: "other".into() }, turn_end()] {
        let mut from_subagent = event(2, payload);
        from_subagent.subagent = Some(SubagentRef { id: "a1".into(), label: None });
        running.note(&from_subagent);
    }
    assert_eq!(shown(&running), [(LiveKind::Text, "main".into())]);
}

#[test]
fn a_long_answer_keeps_its_end_within_the_limit() {
    let mut running = Running::default();
    let piece = "é".repeat(500);
    for seq in 1..=1000 {
        running.note(&event(seq, text(0, &piece)));
        assert!(total(&running.blocks) <= TRIM_AT_BYTES);
    }
    running.note(&event(1001, text(0, "the end")));
    let live = running.hand_over(1001, |_| {});
    assert!(live.blocks[0].cut);
    assert!(live.blocks[0].text.ends_with("ééthe end"));
    assert!(live.blocks[0].text.len() <= MAX_LIVE_BYTES);
    assert!(live.blocks[0].text.len() > MAX_LIVE_BYTES - 16);
}

#[test]
fn a_secret_in_two_pieces_is_taken_out_of_the_joined_text() {
    let live = after([text(0, "key made-up-"), text(0, "secret done")]).hand_over(2, |text| *text = text.replace("made-up-secret", "[hidden]"));
    assert_eq!(live.blocks[0].text, "key [hidden] done");
}

#[test]
fn what_the_cut_leaves_of_a_secret_is_not_handed_over() {
    let secret = "made-up-secret";
    // The cut falls into the middle of the secret: its end begins the kept part.
    let kept = MAX_LIVE_BYTES + MARGIN_BYTES;
    let tail = "x".repeat(kept - 6);
    let head = "y".repeat(TRIM_AT_BYTES);
    let running = after([text(0, &format!("{head}{secret}{tail}"))]);
    assert!(running.blocks[0].text.starts_with("secret"));
    let live = running.hand_over(1, |text| *text = text.replace(secret, "[hidden]"));
    assert!(!live.blocks[0].text.contains("secret"));
}

#[test]
fn text_that_grows_on_the_wire_is_kept_to_the_frame() {
    let live = after([text(0, &"\u{1}".repeat(10_000))]).hand_over(1, |_| {}).bounded(20_000);
    assert!(serde_json::to_vec(&live).unwrap().len() <= 20_000);
    assert!(live.blocks[0].cut && !live.blocks[0].text.is_empty());
    assert!(live.bounded(10).blocks.is_empty());
}

#[test]
fn the_wire_names_are_the_ones_the_window_reads() {
    let live = after([text(0, "a")]).hand_over(7, |_| {});
    assert_eq!(
        serde_json::to_value(&live).unwrap(),
        serde_json::json!({ "seq": 7, "blocks": [{ "block": { "messageId": "m1", "index": 0 }, "kind": "text", "text": "a", "messageTs": "time 1" }] })
    );
}
