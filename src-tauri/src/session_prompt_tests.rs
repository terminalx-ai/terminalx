//! Whose prompt it is, and how many times the chat is told (#250).
//!
//! A prompt reaches a PTY-first tab one of two ways. The composer publishes
//! what it sends and then types it; the CLI's own record of it arrives later
//! and must not be drawn again. A prompt typed straight into the terminal
//! view never touches the composer, so the CLI's record is the only one
//! there will ever be and must be drawn. Either way the chat gets exactly one
//! `user_message`, ahead of the reply to it.
//!
//! Every test runs against both CLIs, each writing its own record shapes:
//! Claude Code's as of 2.1.287, Codex's as of 0.153.4.
use super::*;

const BOTH: [CliKind; 2] = [CliKind::Claude, CliKind::Codex];

fn sign_in_gate_retains_prompt_and_cancels_delivery_timers() {
    let rig = Rig::of(CliKind::Codex, "");
    rig.compose("keep this prompt", 0);
    let (tx, rx) = std::sync::mpsc::channel();
    assert!(!rig.manager.prepare_prompt(&mut rig.rt.lock().unwrap(), Readiness::Blocked(codex::pty::SIGN_IN_REQUIRED), Some(&tx)));
    assert!(rx.try_recv().unwrap().unwrap_err().contains("prepared prompt is retained"));
    assert_eq!(rig.status(), TabStatus::Waiting);
    assert_eq!(rig.banner(), Some(RecoveryKind::SignedOut));
    assert!(!rig.turn_open());
    assert!(!rig.delivery_pending());
    rig.advance(std::time::Duration::from_secs(45));
    rig.tick();
    assert_eq!(rig.banner(), Some(RecoveryKind::SignedOut), "delivery timeout must not replace a known sign-in gate");
    let rt = rig.rt.lock().unwrap();
    let Engine::Cli(cli) = &rt.engine else { panic!("expected CLI") };
    assert!(cli.accept_by.is_none());
    assert!(cli.nudge_by.is_none());
    assert!(!cli.echoed.back().unwrap().submitted, "nothing was typed into the sign-in menu");
}

/// What each CLI writes into its transcript, cut down to what the decoders
/// read. Escape prompt text so fixtures can include paste tags and newlines.
struct Cli(CliKind);

impl Cli {
    /// A prompt the CLI took while idle: the start of a turn.
    fn prompt(&self, text: &str) -> String {
        let encoded = serde_json::to_string(text).unwrap();
        let escaped = &encoded[1..encoded.len() - 1];
        match self.0 {
            CliKind::Claude => format!(
                r#"{{"parentUuid":null,"isSidechain":false,"type":"user","uuid":"u-{escaped}","userType":"external","cwd":"/w","sessionId":"s","origin":{{"kind":"human"}},"message":{{"role":"user","content":"{escaped}"}}}}
"#
            ),
            CliKind::Codex => format!(
                r#"{{"type":"event_msg","payload":{{"type":"task_started","turn_id":"t-{escaped}"}}}}
{}"#,
                self.steer(text)
            ),
        }
    }

    /// A prompt the CLI took while a turn was running. Codex writes the same
    /// item it writes for any prompt; Claude Code writes an attachment and no
    /// `user` record at all.
    fn steer(&self, text: &str) -> String {
        let encoded = serde_json::to_string(text).unwrap();
        let escaped = &encoded[1..encoded.len() - 1];
        match self.0 {
            CliKind::Claude => format!(
                r#"{{"parentUuid":"a","isSidechain":false,"attachment":{{"type":"queued_command","prompt":"{escaped}","source_uuid":"s-{escaped}","commandMode":"prompt","origin":{{"kind":"human"}},"humanTurn":true}},"type":"attachment","uuid":"q-{escaped}","userType":"external","cwd":"/w","sessionId":"s"}}
"#
            ),
            CliKind::Codex => format!(
                r#"{{"type":"event_msg","payload":{{"type":"item_completed","item":{{"type":"UserMessage","id":"user-{escaped}","content":[{{"type":"text","text":"{escaped}","text_elements":[]}}]}}}}}}
"#
            ),
        }
    }

    fn reply(&self, text: &str) -> String {
        match self.0 {
            CliKind::Claude => format!(
                r#"{{"parentUuid":"u","isSidechain":false,"type":"assistant","uuid":"a-{text}","cwd":"/w","sessionId":"s","message":{{"id":"m-{text}","role":"assistant","content":[{{"type":"text","text":"{text}"}}]}}}}
"#
            ),
            CliKind::Codex => format!(
                r#"{{"type":"event_msg","payload":{{"type":"item_completed","item":{{"type":"AgentMessage","id":"assistant-{text}","content":[{{"type":"Text","text":"{text}"}}],"phase":"final_answer"}}}}}}
"#
            ),
        }
    }

    /// How each CLI labels a pasted image in the prompt it records.
    fn with_image(&self, text: &str) -> String {
        match self.0 {
            CliKind::Claude => format!("[Image #1]{text}"),
            CliKind::Codex => format!("[Image #1] {text}"),
        }
    }
}

impl Rig {
    fn compose_confirmed(&self, text: &str) -> std::sync::mpsc::Receiver<std::result::Result<(), String>> {
        let (tx, rx) = std::sync::mpsc::channel();
        let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: None, mobile: None, shared_connection: None, author: None, agent: text.into(), display: text.into() };
        self.manager.record_composer_prompt(&mut self.rt.lock().unwrap(), &prompt, Vec::new(), self._dir.path().to_str().unwrap(), Some(tx));
        rx
    }

    fn submitted(&self) {
        if let Engine::Cli(p) = &mut self.rt.lock().unwrap().engine {
            p.echoed.back_mut().unwrap().submitted = true;
        }
    }

    /// The production decision after the readiness wait gives up. No clock
    /// sleep or real CLI is needed to exercise the timed-out send path.
    fn readiness_times_out(&self) {
        assert!(self.manager.prepare_prompt(&mut self.rt.lock().unwrap(), Readiness::TimedOut, None));
        self.stamp();
    }

    fn delivery_pending(&self) -> bool {
        matches!(&self.rt.lock().unwrap().engine, Engine::Cli(p) if p.awaiting_delivery.is_some())
    }

    fn cli(&self) -> Cli {
        match &self.rt.lock().unwrap().engine {
            Engine::Cli(p) => Cli(p.harness),
            _ => unreachable!("the rig's tab is a CLI"),
        }
    }

    /// The composer's half of a send: everything `send` does short of
    /// starting the CLI and typing. Says whether the prompt was queued.
    fn compose(&self, text: &str, images: usize) -> bool {
        let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: None, mobile: None, shared_connection: None, author: None, agent: text.into(), display: text.into() };
        let images = (0..images).map(|i| ImageRef { url: format!("attachments/s/{i}.png"), media_type: Some("image/png".into()), name: None }).collect();
        let cwd = self._dir.path().to_string_lossy().into_owned();
        let queued = self.manager.record_composer_prompt(&mut self.rt.lock().unwrap(), &prompt, images, &cwd, None).1;
        self.stamp();
        queued
    }

    /// The CLI takes a prompt, however it got there, and replies to it.
    fn cli_takes(&self, prompt: &str) {
        self.hook("UserPromptSubmit", json!({ "prompt": prompt }));
        self.append(&self.cli().prompt(prompt));
    }

    fn cli_replies(&self, reply: &str) {
        self.append(&self.cli().reply(reply));
        self.hook("Stop", json!({ "last_assistant_message": reply }));
    }

    /// The conversation as the chat is told it: every prompt, reply and turn
    /// end, and each queued prompt the CLI took mid-turn, in the order they
    /// were published.
    fn told(&self) -> Vec<String> {
        let events = self.events();
        events
            .iter()
            .filter_map(|e| match &e.payload {
                Payload::UserMessage { text, queued: false, .. } => Some(format!("user: {text}")),
                Payload::UserMessage { text, queued: true, .. } => Some(format!("queued: {text}")),
                Payload::PromptAbsorbed { prompt_seq } => Some(format!("taken: {}", queued_text(&events, *prompt_seq))),
                Payload::AssistantText { text, .. } => Some(format!("reply: {text}")),
                Payload::TurnCompleted { .. } => Some("end".to_string()),
                _ => None,
            })
            .collect()
    }

    /// The composer `seq`s of the prompts the tab would type again for a
    /// "Send now".
    fn held(&self) -> Vec<u64> {
        match &self.rt.lock().unwrap().engine {
            Engine::Cli(p) => p.held.clone(),
            _ => Vec::new(),
        }
    }

    /// The `seq` of the queued message the reader sent as `text`.
    fn queued_seq(&self, text: &str) -> u64 {
        self.events()
            .iter()
            .find(|e| matches!(&e.payload, Payload::UserMessage { text: sent, queued: true, .. } if sent == text))
            .unwrap_or_else(|| panic!("no queued message {text:?}"))
            .seq
    }
}

/// The text of the queued message published under `seq`.
fn queued_text(events: &[AgentEvent], seq: u64) -> String {
    events
        .iter()
        .find(|e| e.seq == seq)
        .and_then(|e| match &e.payload {
            Payload::UserMessage { text, queued: true, .. } => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_else(|| format!("no queued message at {seq}"))
}

fn revoked_sharing_cancels_the_waiting_writer_without_stalling_the_host_tab() {
    let rig = Rig::new();
    rig.compose("Undelivered guest input", 0);
    let (ready, seq) = {
        let rt = rig.rt.lock().unwrap();
        let Engine::Cli(cli) = &rt.engine else { unreachable!() };
        (cli.ready.clone(), cli.awaiting_delivery.unwrap())
    };
    // No share survives: this is the delayed writer after the kill switch.
    let permit = crate::local_sharing::WritePermit { privacy:Default::default(), share_generation: String::new(), connection_id: "removed".into(), revision: 0, tab_epoch: 0 };
    rig.manager.type_prompt(&rig.rt, &rig.pane, "Undelivered guest input".into(), vec![], PromptDelivery {
        collaboration: None, mobile: None, ready: Some(ready), seq: Some(seq), queued: false, receipt: None, shared: Some((permit, SESSION.into(), TAB.into(), seq)), stops: 0, ..Default::default()
    });
    let deadline = Instant::now() + Duration::from_secs(2);
    while rig.delivery_pending() && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(5)); }
    let writer = rig.manager.writers.lock().unwrap().get(&rig.pane).unwrap().clone();
    let _finished = writer.lock().unwrap();
    let rt = rig.rt.lock().unwrap();
    assert!(!rt.turn_open);
    assert_eq!(rt.status, TabStatus::Idle);
    assert!(rt.recovery.is_none());
    assert!(matches!(&rt.engine, Engine::Cli(cli) if cli.awaiting_delivery.is_none() && cli.echoed.is_empty()));
}

fn timed_out_readiness_then_delivery_never_publishes_a_startup_warning() {
    for kind in BOTH {
        for hook_first in [false, true] {
            let rig = Rig::of(kind, "");
            rig.compose("implement the change", 0);
            rig.readiness_times_out();
            assert!(rig.delivery_pending());
            assert_eq!(rig.kinds(), ["user_message"]);
            if hook_first {
                rig.hook("UserPromptSubmit", json!({ "prompt": "implement the change" }));
                assert!(!rig.delivery_pending(), "a turn hook confirms delivery without waiting for the file");
            }
            let record = match kind {
                CliKind::Claude => rig.cli().prompt("implement the change"),
                CliKind::Codex => rig.cli().steer("implement the change"),
            };
            rig.append(&record);
            assert!(!rig.delivery_pending(), "{kind:?}: the matching transcript prompt confirms delivery");
            rig.append(&rig.cli().reply("working on it"));
            for step in 0..6 {
                rig.advance(PATIENCE.stall / 2);
                rig.pane_prints(&format!("working step {step}"));
                rig.tick();
            }
            assert_eq!(rig.status(), TabStatus::InProgress);
            assert_eq!(rig.banner(), None);
            assert_eq!(rig.told(), ["user: implement the change", "reply: working on it"]);
            assert!(!rig.kinds().iter().any(|k| k == "status" || k == "recovery"));
        }
    }
}

fn timed_out_readiness_with_only_live_terminal_activity_never_warns() {
    let rig = Rig::of(CliKind::Codex, "");
    rig.compose("a long task", 0);
    rig.readiness_times_out();
    // Even with hooks and transcript unavailable, terminal activity is
    // enough to withhold a delivery doubt or timeout.
    for step in 0..6 {
        rig.advance(PATIENCE.stall / 2);
        rig.pane_prints(&format!("task output {step}"));
        rig.tick();
    }
    assert_eq!(rig.status(), TabStatus::InProgress);
    assert_eq!(rig.kinds(), ["user_message"]);
}

fn an_unconfirmed_prompt_gets_one_recoverable_warning_and_late_evidence_clears_it() {
    for evidence in ["echo", "hook", "session", "reply", "task", "reasoning", "terminal"] {
        let rig = Rig::of(CliKind::Codex, "");
        rig.compose("a missed prompt", 0);
        rig.readiness_times_out();
        rig.advance(PATIENCE.stall - MOMENT);
        rig.tick();
        assert_eq!(rig.banner(), None);
        rig.advance(MOMENT);
        rig.tick();
        rig.tick();
        assert_eq!(rig.banner(), Some(RecoveryKind::DeliveryUnconfirmed));
        assert_eq!(rig.status(), TabStatus::Waiting);
        assert_eq!(rig.kinds(), ["user_message", "recovery"], "one message, with no timeout alongside it");
        match evidence {
            "echo" => rig.append(&rig.cli().steer("a missed prompt")),
            "hook" => rig.hook("PostToolUse", json!({})),
            "session" => rig.hook("SessionStart", json!({})),
            "reply" => rig.append(&rig.cli().reply("got it")),
            "task" => rig.append("{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"t\"}}\n"),
            "reasoning" => rig.append("{\"type\":\"event_msg\",\"payload\":{\"type\":\"item_completed\",\"item\":{\"type\":\"Reasoning\",\"id\":\"r\",\"summary_text\":[\"Thinking about the task\"]}}}\n"),
            "terminal" => {
                rig.advance(MOMENT);
                rig.pane_prints("running command output");
                rig.tick();
            }
            _ => unreachable!(),
        }
        assert_eq!(rig.banner(), None, "{evidence}: reload must not resurrect the warning");
        assert_eq!(rig.status(), TabStatus::InProgress, "{evidence}");
        if evidence != "terminal" {
            assert!(!rig.delivery_pending(), "{evidence}: later silence must not become another delivery doubt");
        }
    }
}

fn confirmed_delivery_followed_by_silence_is_a_stall_not_a_delivery_doubt() {
    let rig = Rig::of(CliKind::Codex, "");
    rig.compose("accepted then stalled", 0);
    rig.readiness_times_out();
    rig.append(&rig.cli().prompt("accepted then stalled"));
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.banner(), Some(RecoveryKind::Timeout));
}

fn a_ready_cli_has_not_yet_confirmed_the_prompt() {
    let rig = Rig::of(CliKind::Claude, "");
    rig.compose("not received", 0);
    rig.hook("SessionStart", json!({}));
    assert!(rig.delivery_pending());
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.banner(), Some(RecoveryKind::DeliveryUnconfirmed));
}

fn readiness_timeout_still_retains_a_continuation_instead_of_sending_it_blindly() {
    let rig = Rig::of(CliKind::Codex, "");
    rig.compose("prepared continuation", 0);
    let (tx, rx) = std::sync::mpsc::channel();
    assert!(!rig.manager.prepare_prompt(&mut rig.rt.lock().unwrap(), Readiness::TimedOut, Some(&tx)));
    assert!(rx.try_recv().unwrap().unwrap_err().contains("Context was not sent"));
    assert_eq!(rig.status(), TabStatus::Idle);
    assert!(!rig.turn_open());
    assert_eq!(rig.kinds(), ["user_message"]);
}

fn continuation_submit_hook_confirms_before_the_transcript_and_keeps_echo_deduplication() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let receipt = rig.compose_confirmed("continue work");
        rig.submitted();
        // Hooks identify the submission even when the provider rewrites the text.
        rig.hook("UserPromptSubmit", json!({ "prompt": "provider reformatted the prompt" }));
        assert_eq!(receipt.try_recv().unwrap(), Ok(()));
        rig.hook("UserPromptSubmit", json!({}));
        assert!(receipt.try_recv().is_err(), "confirmation is sent only once");
        rig.append(&rig.cli().prompt("<pasted_content id=\"1\">\ncontinue   work\n</pasted_content id=\"1\">"));
        assert_eq!(rig.told(), ["user: continue work"]);
    }
}

fn continuation_submit_hook_skips_a_receipt_whose_waiter_timed_out() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let expired = rig.compose_confirmed("old prompt");
        rig.submitted();
        drop(expired);
        rig.hook("Stop", json!({}));
        let receipt = rig.compose_confirmed("continue work");
        rig.submitted();
        rig.hook("UserPromptSubmit", json!({}));
        assert_eq!(receipt.try_recv().unwrap(), Ok(()));
    }
}

fn continuation_echo_confirms_wrapped_and_reflowed_long_prompts_without_hooks() {
    let text = format!("Continue work {} Keep history unchanged", "historical context ".repeat(1000));
    for kind in BOTH {
        for echoed in [
            format!("<pasted_content id=\"1\">\n{text}\n</pasted_content>"),
            format!("<pasted_content id=\"1\">\n{text}\n</pasted_content id=\"1\">"),
            text.replace(' ', " \r\n\t"),
        ] {
            let rig = Rig::of(kind, "");
            let receipt = rig.compose_confirmed(&text);
            rig.submitted();
            rig.append(&rig.cli().prompt(&echoed));
            assert_eq!(receipt.try_recv().unwrap(), Ok(()));
            assert_eq!(rig.told(), [format!("user: {text}")]);
        }
    }
}

fn continuation_without_submission_or_provider_acceptance_stays_unconfirmed() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let receipt = rig.compose_confirmed("continue work");
        assert!(rig.turn_open(), "the optimistic app turn is already open");
        rig.hook("SessionStart", json!({}));
        rig.hook("UserPromptSubmit", json!({}));
        assert_eq!(receipt.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty));
        rig.submitted();
        rig.manager.on_hook(HookFrame {
            session: SESSION.into(), tab: TAB.into(), token: "old launch token".into(),
            event: "UserPromptSubmit".into(), payload: json!({}),
        });
        rig.hook("SessionStart", json!({}));
        rig.append(&rig.cli().prompt("unrelated terminal prompt"));
        assert_eq!(receipt.recv_timeout(std::time::Duration::ZERO), Err(std::sync::mpsc::RecvTimeoutError::Timeout));
        assert_eq!(rig.told(), ["user: continue work", "user: unrelated terminal prompt"]);
    }
}

impl Rig {
    /// The Enter of the newest composer prompt has been written, now: what
    /// `type_prompt` records once its last byte is in the pane.
    fn enter_written(&self) {
        if let Engine::Cli(p) = &mut self.rt.lock().unwrap().engine {
            p.echoed.back_mut().unwrap().submitted = true;
            if p.awaiting_delivery.is_some() {
                p.accept_by = Some(self.now.get() + tui::ACCEPT_TIMEOUT);
            }
        }
    }

    /// The stages the tab's diagnostics recorded, in order, and the file.
    fn delivery_stages(&self) -> (Vec<String>, String) {
        let file = std::fs::read_to_string(self._dir.path().join("tab.diagnostics.jsonl")).unwrap_or_default();
        let stages = file
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .filter(|line| line["type"] == "prompt_delivery")
            .map(|line| line["stage"].as_str().unwrap_or("").to_string())
            .collect();
        (stages, file)
    }
}

/// The report (#403): the message is in the CLI's input and the agent never
/// starts. Writing the Enter proves nothing, and neither does the pane
/// drawing — the paste appearing in the composer is a draw. An idle CLI that
/// was given a prompt acknowledges it at once, so one that has not within
/// seconds gets the reader told, not five minutes of "Working".
fn a_submitted_prompt_the_cli_never_acknowledges_is_flagged_within_seconds() {
    for kind in BOTH {
        for evidence in ["hook", "echo"] {
            let rig = Rig::of(kind, "");
            rig.compose("a stranded prompt", 0);
            rig.enter_written();
            rig.pane_draws();
            rig.advance(tui::ACCEPT_TIMEOUT - MOMENT);
            rig.tick();
            assert_eq!(rig.banner(), None, "{kind:?}: still within the time an acknowledgement takes");
            assert_eq!(rig.status(), TabStatus::InProgress);

            rig.advance(MOMENT);
            rig.pane_draws();
            rig.tick();
            assert_eq!(rig.banner(), Some(RecoveryKind::DeliveryUnconfirmed), "{kind:?}");
            assert_eq!(rig.status(), TabStatus::Waiting);
            // The pane drawing again is not the CLI taking the prompt.
            rig.advance(MOMENT);
            rig.pane_draws();
            rig.tick();
            assert_eq!(rig.banner(), Some(RecoveryKind::DeliveryUnconfirmed), "{kind:?}: a redraw does not take it back");
            // Told once, and nothing sent again: the prompt is the reader's to
            // submit or recall, wherever it now is.
            assert_eq!(rig.kinds(), ["user_message", "recovery"], "{kind:?}");
            assert_eq!(rig.told(), ["user: a stranded prompt"]);
            assert!(rig.delivery_pending());

            // The reader presses Enter in the terminal; the CLI takes it.
            match evidence {
                "hook" => rig.hook("UserPromptSubmit", json!({ "prompt": "a stranded prompt" })),
                _ => rig.append(&match kind {
                    CliKind::Claude => rig.cli().prompt("a stranded prompt"),
                    CliKind::Codex => rig.cli().steer("a stranded prompt"),
                }),
            }
            assert_eq!(rig.banner(), None, "{kind:?}, {evidence}");
            assert_eq!(rig.status(), TabStatus::InProgress, "{kind:?}, {evidence}");
            assert!(!rig.delivery_pending());
            assert_eq!(rig.told(), ["user: a stranded prompt"], "{kind:?}, {evidence}: still one message");
            let (stages, _) = rig.delivery_stages();
            assert_eq!(stages, ["unconfirmed", "accepted"], "{kind:?}, {evidence}");
        }
    }
}

fn a_prompt_acknowledged_in_time_is_never_flagged() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("taken at once", 0);
        rig.enter_written();
        rig.advance(tui::ACCEPT_TIMEOUT / 2);
        rig.hook("UserPromptSubmit", json!({ "prompt": "taken at once" }));
        for _ in 0..4 {
            rig.advance(tui::ACCEPT_TIMEOUT);
            rig.pane_draws();
            rig.tick();
        }
        assert_eq!(rig.banner(), None, "{kind:?}");
        assert_eq!(rig.status(), TabStatus::InProgress, "{kind:?}");
        assert_eq!(rig.kinds(), ["user_message"], "{kind:?}");
    }
}

/// A follow-up sent while a turn runs is the CLI's to hold. If the turn ends
/// and the CLI still has not taken it, it may be sitting in the CLI's input:
/// the reader is told. When the CLI does take it, however late, its record
/// is that message (#1284): the Queued card becomes the turn's prompt, never
/// a card left waiting beside a second bubble of the same words.
fn a_queued_prompt_the_cli_never_takes_is_flagged_once_its_turn_is_over() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("start", 0);
        rig.cli_takes("start");
        assert!(rig.compose("and then this", 0));
        rig.enter_written();
        rig.tick();
        assert_eq!(rig.banner(), None, "{kind:?}: held behind a running turn is where it belongs");
        rig.cli_replies("one");
        rig.tick();
        assert_eq!(rig.banner(), None, "{kind:?}: the CLI has a moment to take it");

        rig.advance(QUEUED_ECHO_GRACE + Duration::from_secs(60));
        rig.tick();
        rig.tick();
        assert_eq!(rig.banner(), Some(RecoveryKind::DeliveryUnconfirmed), "{kind:?}");
        assert_eq!(rig.kinds().iter().filter(|k| *k == "recovery").count(), 1, "{kind:?}: said once");
        assert_eq!(rig.told(), ["user: start", "queued: and then this", "reply: one", "end"], "{kind:?}: nothing sent again");

        rig.cli_takes("and then this");
        rig.cli_replies("two");
        assert_eq!(rig.banner(), None, "{kind:?}");
        assert_eq!(rig.told(), ["user: start", "queued: and then this", "reply: one", "end", "reply: two", "end"], "{kind:?}: one message, and its reply");
        assert_eq!(rig.taken_as_prompts(), ["and then this"], "{kind:?}: the card is the next turn's prompt");
    }
}

/// #1284, on a native Codex tab: a follow-up queued behind a turn whose wait
/// ran out — the tab saw the turn end, and the CLI went on holding the
/// message — and that Codex then takes and answers, one turn after another.
/// The chat had kept the Queued card, drawn a second bubble of the same
/// words as a prompt typed into the terminal, and lost track of the turns
/// after it. Taken late, it is still the reader's message: the card clears
/// into the turn that answers it, and every reply after it is drawn.
fn a_queued_codex_follow_up_taken_after_its_wait_ran_out_is_one_message_and_every_reply_is_drawn() {
    let rig = Rig::of(CliKind::Codex, "");
    rig.compose("start", 0);
    rig.cli_takes("start");
    assert!(rig.compose("check the tests", 0));
    rig.enter_written();
    rig.cli_replies("one");
    rig.advance(QUEUED_ECHO_GRACE + Duration::from_secs(60));
    rig.tick();
    rig.tick();
    let queued = rig.queued_seq("check the tests");

    rig.cli_takes("check the tests");
    rig.cli_replies("the tests pass");
    assert!(!rig.compose("check the tests", 0), "the CLI is idle: sent again, it starts a turn");
    rig.cli_takes("check the tests");
    rig.cli_replies("still passing");
    assert!(!rig.compose("thanks", 0));
    rig.cli_takes("thanks");
    rig.cli_replies("welcome");

    assert_eq!(rig.banner(), None);
    assert_eq!(rig.told(), [
        "user: start", "queued: check the tests", "reply: one", "end",
        "reply: the tests pass", "end",
        "user: check the tests", "reply: still passing", "end",
        "user: thanks", "reply: welcome", "end",
    ]);
    assert!(rig.events().iter().any(|e| matches!(e.payload, Payload::TurnStarted { prompt_seq: Some(seq), .. } if seq == queued)), "the card is cleared into the turn that answers it");
    // The lapsed message is matched once: the same words sent again are a
    // message of their own.
    assert_eq!(rig.taken_as_prompts(), ["check the tests"]);
}

impl Rig {
    /// A follow-up queued behind a turn that ends without the CLI taking
    /// it, left waiting until its wait runs out (#1284). Its `seq`.
    fn queue_and_lapse(&self, text: &str) -> u64 {
        self.compose("start", 0);
        self.cli_takes("start");
        assert!(self.compose(text, 0));
        self.enter_written();
        self.cli_replies("one");
        self.advance(QUEUED_ECHO_GRACE + Duration::from_secs(60));
        self.tick();
        self.tick();
        assert_eq!(self.banner(), Some(RecoveryKind::DeliveryUnconfirmed));
        self.queued_seq(text)
    }

    /// The `seq` of the message each turn was started for, in order.
    fn turn_prompt_seqs(&self) -> Vec<u64> {
        self.events().iter().filter_map(|e| match e.payload { Payload::TurnStarted { prompt_seq, .. } => prompt_seq, _ => None }).collect()
    }
}

/// #1335: a queued prompt lapses, the CLI had discarded it, and the reader
/// sends the same words again from the composer. The CLI takes that one;
/// the lapsed card is not owed those words any more. The same words typed
/// into the terminal after are a message of their own, never the old
/// card's.
fn words_sent_again_from_the_composer_retire_the_lapsed_prompt_they_repeat() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let lapsed = rig.queue_and_lapse("check the tests");

        assert!(!rig.compose("check the tests", 0), "{kind:?}: the CLI is idle: sent again, it starts a turn");
        rig.cli_takes("check the tests");
        rig.cli_replies("they pass");
        rig.cli_takes("check the tests");
        rig.cli_replies("still passing");

        assert_eq!(rig.told(), [
            "user: start", "queued: check the tests", "reply: one", "end",
            "user: check the tests", "reply: they pass", "end",
            "user: check the tests", "reply: still passing", "end",
        ], "{kind:?}: the prompt typed in the terminal is drawn as its own message");
        assert!(!rig.turn_prompt_seqs().contains(&lapsed), "{kind:?}: no turn is the lapsed card's");
    }
}

/// #1335: a queued prompt lapses, and the conversation changes under the
/// tab — a `/clear` opens a new transcript, which the hooks name. A prompt
/// there with the lapsed one's words belongs to the new conversation.
fn a_lapsed_prompt_is_not_matched_in_the_conversation_after_a_reset() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let lapsed = rig.queue_and_lapse("check the tests");

        let cleared = rig.transcript.with_file_name("after-clear.jsonl");
        std::fs::write(&cleared, "").unwrap();
        rig.tail.retarget(&cleared);
        rig.hook("UserPromptSubmit", json!({ "prompt": "check the tests" }));
        {
            use std::io::Write;
            std::fs::OpenOptions::new().append(true).open(&cleared).unwrap().write_all(rig.cli().prompt("check the tests").as_bytes()).unwrap();
        }
        rig.manager.pump(&rig.rt, &rig.tail);

        assert_eq!(rig.told()[4..], ["user: check the tests"], "{kind:?}: a message of the new conversation");
        assert!(!rig.turn_prompt_seqs().contains(&lapsed), "{kind:?}: no turn is the lapsed card's");
    }
}

/// #1335, beside the two above: with nothing sent again and the
/// conversation unchanged, a late take is still the lapsed message (#1284).
fn a_lapsed_prompt_taken_late_in_its_own_conversation_is_still_that_message() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let lapsed = rig.queue_and_lapse("check the tests");
        rig.cli_takes("check the tests");
        rig.cli_replies("they pass");
        assert_eq!(rig.told(), ["user: start", "queued: check the tests", "reply: one", "end", "reply: they pass", "end"], "{kind:?}");
        assert!(rig.turn_prompt_seqs().contains(&lapsed), "{kind:?}: the card is cleared into the turn that answers it");
    }
}

impl Rig {
    /// The `seq`s of the messages the chat was told were withdrawn with
    /// their delivery unconfirmed.
    fn unconfirmed_seqs(&self) -> Vec<u64> {
        self.events().iter().filter_map(|e| match e.payload { Payload::PromptWithdrawn { prompt_seq, unconfirmed: true } => Some(prompt_seq), _ => None }).collect()
    }
}

/// #1385: the same words sent again reach the CLI inside a longer prompt,
/// or changed by an idle CLI. That record is the new message's, so the
/// lapsed one with those words is retired all the same: the same words
/// typed into the terminal after are a message of their own, never the old
/// card's.
fn words_sent_again_and_recorded_joined_or_changed_retire_the_lapsed_prompt() {
    for recorded in ["check the tests and then run lint", "check all of the tests"] {
        let kind = CliKind::Claude;
        let rig = Rig::of(kind, "");
        let lapsed = rig.queue_and_lapse("check the tests");

        assert!(!rig.compose("check the tests", 0), "{kind:?}: the CLI is idle: sent again, it starts a turn");
        rig.enter_written();
        rig.append(&rig.cli().prompt(recorded));
        rig.cli_replies("they pass");
        rig.cli_takes("check the tests");
        rig.cli_replies("still passing");

        assert_eq!(rig.told()[4..], [
            "user: check the tests", "reply: they pass", "end",
            "user: check the tests", "reply: still passing", "end",
        ], "{kind:?}, {recorded}: the prompt typed in the terminal is drawn as its own message");
        assert!(!rig.turn_prompt_seqs().contains(&lapsed), "{kind:?}, {recorded}: no turn is the lapsed card's");
    }
}

/// #1385 review: the resend said more than the lapsed prompt, and an idle
/// CLI recorded it as the lapsed prompt's words. The record was the new
/// message's, so the lapsed one is retired by the record as before: the
/// same words typed into the terminal after are a message of their own.
fn a_resend_recorded_as_the_lapsed_prompts_words_retires_it() {
    let rig = Rig::of(CliKind::Claude, "");
    let lapsed = rig.queue_and_lapse("check the tests");

    assert!(!rig.compose("check the tests please", 0));
    rig.enter_written();
    rig.append(&rig.cli().prompt("check the tests"));
    rig.cli_replies("they pass");
    rig.cli_takes("check the tests");
    rig.cli_replies("still passing");

    assert_eq!(rig.told()[4..], [
        "user: check the tests please", "reply: they pass", "end",
        "user: check the tests", "reply: still passing", "end",
    ], "the prompt typed in the terminal is drawn as its own message");
    assert!(!rig.turn_prompt_seqs().contains(&lapsed), "no turn is the lapsed card's");
}

/// #1385 on Codex, which delivers prompts queued together as one record:
/// the same words sent again go in such a batch, and retire the lapsed
/// prompt they repeat as surely as a record of their own would.
fn words_sent_again_and_delivered_in_a_codex_batch_retire_the_lapsed_prompt() {
    let rig = Rig::of(CliKind::Codex, "");
    let lapsed = rig.queue_and_lapse("check the tests");

    assert!(!rig.compose("look around", 0));
    rig.cli_takes("look around");
    assert!(rig.compose("check the tests", 0));
    rig.enter_written();
    assert!(rig.compose("and run lint", 0));
    rig.enter_written();
    rig.append(&rig.cli().steer("check the tests\nand run lint"));
    rig.cli_replies("they pass");
    rig.cli_takes("check the tests");
    rig.cli_replies("still passing");

    assert_eq!(rig.told().iter().filter(|line| *line == "user: check the tests").count(), 1, "the prompt typed in the terminal is drawn as its own message");
    assert!(!rig.turn_prompt_seqs().contains(&lapsed), "no turn is the lapsed card's");
}

/// #1386: a queued prompt lapses, the reader sends the same words again,
/// and two records with those words follow: the CLI may have taken the
/// lapsed one after all, before or after the new one, or the second may be
/// typed in the terminal. Words cannot tell which. Each record is drawn as
/// what the agent received; the new message is matched to one; the lapsed
/// card is told its delivery was not confirmed, neither left Queued nor
/// handed a record that may be another prompt's.
fn a_lapsed_prompt_and_the_same_words_sent_again_leave_the_lapsed_delivery_unconfirmed() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let lapsed = rig.queue_and_lapse("check the tests");

        assert!(!rig.compose("check the tests", 0), "{kind:?}");
        rig.enter_written();
        rig.cli_takes("check the tests");
        assert_eq!(rig.unconfirmed_seqs(), [lapsed], "{kind:?}: the card says its delivery was not confirmed");
        rig.cli_replies("they pass");
        rig.cli_takes("check the tests");
        rig.cli_replies("still passing");

        assert_eq!(rig.told()[4..], [
            "user: check the tests", "reply: they pass", "end",
            "user: check the tests", "reply: still passing", "end",
        ], "{kind:?}: both records are drawn");
        assert!(!rig.turn_prompt_seqs().contains(&lapsed), "{kind:?}: neither is certified as the lapsed card's");
        assert_eq!(rig.unconfirmed_seqs(), [lapsed], "{kind:?}: said once");
        assert_eq!(rig.banner(), None, "{kind:?}");
    }
}

/// #1386, the other order: the CLI takes the lapsed prompt before the same
/// words are sent again. Its record is that message, and the words sent
/// after are a message of their own, with nothing left unconfirmed.
fn a_lapsed_prompt_taken_before_the_same_words_are_sent_again_is_that_message() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let lapsed = rig.queue_and_lapse("check the tests");
        rig.cli_takes("check the tests");
        rig.cli_replies("they pass");
        assert!(!rig.compose("check the tests", 0), "{kind:?}");
        rig.enter_written();
        rig.cli_takes("check the tests");
        rig.cli_replies("still passing");

        assert_eq!(rig.told()[4..], ["reply: they pass", "end", "user: check the tests", "reply: still passing", "end"], "{kind:?}");
        assert_eq!(rig.turn_prompt_seqs().iter().filter(|seq| **seq == lapsed).count(), 1, "{kind:?}: the card is cleared into the turn that answers it");
        assert!(rig.unconfirmed_seqs().is_empty(), "{kind:?}");
    }
}

/// #1386 across a reset: the same words sent again in the conversation a
/// `/clear` opened say nothing of the lapsed card, which belongs to the one
/// before.
fn the_same_words_sent_again_after_a_reset_leave_the_lapsed_card_alone() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let lapsed = rig.queue_and_lapse("check the tests");

        let cleared = rig.transcript.with_file_name("after-clear.jsonl");
        std::fs::write(&cleared, "").unwrap();
        rig.tail.retarget(&cleared);
        assert!(!rig.compose("check the tests", 0), "{kind:?}");
        rig.enter_written();
        rig.hook("UserPromptSubmit", json!({ "prompt": "check the tests" }));
        {
            use std::io::Write;
            std::fs::OpenOptions::new().append(true).open(&cleared).unwrap().write_all(rig.cli().prompt("check the tests").as_bytes()).unwrap();
        }
        rig.manager.pump(&rig.rt, &rig.tail);

        assert_eq!(rig.told()[4..], ["user: check the tests"], "{kind:?}: one message, of the new conversation");
        assert!(!rig.turn_prompt_seqs().contains(&lapsed), "{kind:?}");
        assert!(rig.unconfirmed_seqs().is_empty(), "{kind:?}: the new conversation says nothing of the old card");
    }
}

fn a_queued_prompt_the_cli_takes_is_never_flagged() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("start", 0);
        rig.cli_takes("start");
        assert!(rig.compose("while you are at it", 0));
        rig.enter_written();
        rig.append(&rig.cli().steer("while you are at it"));
        rig.cli_replies("both");
        rig.advance(QUEUED_ECHO_GRACE + Duration::from_secs(60));
        rig.tick();
        assert_eq!(rig.banner(), None, "{kind:?}");
        assert!(!rig.kinds().iter().any(|k| k == "recovery"), "{kind:?}");
    }
}

impl Rig {
    /// Run `script` in the tab's pane, in place of the CLI, once it has
    /// said `CLI-IS-UP`.
    #[cfg(unix)]
    fn run_in_pane(&self, script: &str) {
        self.run_in_pane_sized(script, 80, 24);
    }

    /// [`Self::run_in_pane`], in a terminal `cols` by `rows`: the size a
    /// recording of a real CLI's screen was made at.
    #[cfg(unix)]
    fn run_in_pane_sized(&self, script: &str, cols: u16, rows: u16) {
        let path = self._dir.path().join("cli.sh");
        std::fs::write(&path, script).unwrap();
        let sink = Arc::new(crate::sink::BroadcastSink::new(256));
        let command = format!("sh '{}'", path.display());
        let spec = pty::PaneSpec { cwd: self._dir.path().to_str().unwrap(), cols, rows, command: Some(&command), env: &[] };
        self.manager.terminals.spawn(sink, &self.pane, spec).unwrap();
        self.pane_says(&["CLI-IS-UP"]);
    }

    /// Wait until the chat has been told `said`, as [`Self::said`] puts it.
    #[cfg(unix)]
    fn chat_says(&self, said: &str) {
        let deadline = Instant::now() + Duration::from_secs(120);
        while !self.said().iter().any(|line| line == said) {
            assert!(Instant::now() < deadline, "the chat was never told {said:?}: {:?}", self.said());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Whether the pane has printed `needle`, by now.
    #[cfg(unix)]
    fn pane_has_said(&self, needle: &str) -> bool {
        String::from_utf8_lossy(&self.manager.terminals.read_output(&self.pane).unwrap_or_default()).contains(needle)
    }

    /// Wait until the pane has printed one of `needles`, and say which.
    #[cfg(unix)]
    fn pane_says(&self, needles: &[&str]) -> String {
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            let seen = String::from_utf8_lossy(&self.manager.terminals.read_output(&self.pane).unwrap_or_default()).into_owned();
            if let Some(found) = needles.iter().find(|needle| seen.contains(**needle)) {
                return found.to_string();
            }
            assert!(Instant::now() < deadline, "the pane never said any of {needles:?}: {seen:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Type the newest composer prompt into the pane as `send` would, its
    /// CLI having said it is up.
    #[cfg(unix)]
    fn type_composed(&self, text: &str) -> u64 {
        let (ready, seq, stops) = {
            let rt = self.rt.lock().unwrap();
            let Engine::Cli(cli) = &rt.engine else { unreachable!() };
            (cli.ready.clone(), cli.awaiting_delivery.unwrap(), cli.input.stops)
        };
        ready.mark();
        self.manager.type_prompt(&self.rt, &self.pane, text.into(), vec![], PromptDelivery { collaboration: None, mobile: None, ready: Some(ready), seq: Some(seq), queued: false, receipt: None, shared: None, stops, ..Default::default() });
        seq
    }

    /// Wait for the writer to let go of the pane: the typing is over.
    #[cfg(unix)]
    fn typed(&self) {
        let writer = self.manager.writers.lock().unwrap().get(&self.pane).unwrap().clone();
        drop(writer.lock().unwrap());
    }
}

/// The regression for delayed paste processing, against a real pane.
///
/// The program in the pane stands in for a CLI that is busy when the prompt
/// arrives: it does not look at its input for a second and a half, then
/// reads whatever is there in one gulp. Like the TUIs this was written
/// against, it takes a carriage return that arrives in the same read as the
/// paste for part of the paste, and only one read on its own for Enter; and
/// it shows the paste it read before it reads anything more.
///
/// A fixed pause between the two writes loses to that: both are waiting by
/// the time the program reads, and the prompt is left in its input. The
/// Enter has to wait for the paste to have been *read*. Nothing here is
/// timed against the fix — the program is slow for far longer than any pause
/// the writer takes, and says which of the two it saw.
#[cfg(unix)]
#[test]
fn an_enter_is_not_written_until_a_busy_cli_has_read_the_paste() {
    const PROMPT: &str = "synthetic prompt for a busy cli";
    let rig = Rig::of(CliKind::Claude, "");
    rig.run_in_pane(
        r#"stty raw -echo
printf 'CLI-IS-UP'
sleep 1.5
first=$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')
case "$first" in
  *'[201~\r'*) printf 'PROMPT-LEFT-IN-INPUT' ;;
  *'[201~') printf 'PASTE-SHOWN'; dd bs=1 count=1 2>/dev/null | od -An -c | grep -q '\\r' && printf 'PROMPT-SUBMITTED' ;;
  *) printf 'UNEXPECTED-INPUT' ;;
esac
sleep 600
"#,
    );
    rig.compose(PROMPT, 0);
    rig.type_composed(PROMPT);
    assert_eq!(rig.pane_says(&["PROMPT-SUBMITTED", "PROMPT-LEFT-IN-INPUT", "UNEXPECTED-INPUT"]), "PROMPT-SUBMITTED");
    rig.typed();
    // Every stage is on record with its timing, and none of the prompt is.
    let (stages, file) = rig.delivery_stages();
    assert_eq!(stages, ["ready", "body_written", "submit_written"]);
    assert!(file.contains(r#""paste":"read""#), "{file}");
    assert!(file.contains(r#""drawn":true"#), "{file}");
    assert!(!file.contains("synthetic") && !file.contains(rig._dir.path().to_str().unwrap()), "{file}");

    // An Enter the program read is still not a prompt the agent took. This
    // one never says so, and the reader hears about it.
    assert!(rig.delivery_pending());
    assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(cli) if cli.accept_by.is_some()));
    rig.advance(Duration::from_secs(600));
    rig.tick();
    assert_eq!(rig.banner(), Some(RecoveryKind::DeliveryUnconfirmed));
    assert_eq!(rig.told(), [format!("user: {PROMPT}")]);
}

/// The regression for #662, against a real pane: a CLI that has read the
/// paste is not yet done with it. One that had been up for a second and a
/// half was given a 6 KB handoff, read it, and lost the Enter that came a
/// quarter of a second later; nothing it drew said so.
///
/// The program in the pane reads the paste and then takes a second over it,
/// drawing nothing, before it looks for more. If the Enter is already there
/// by then, it came before the CLI showed the paste. Like the CLIs, it then
/// draws the paste, and only after that reads the Enter that sends it.
#[cfg(unix)]
#[test]
fn an_enter_is_not_written_until_the_cli_has_drawn_the_paste_it_read() {
    const PROMPT: &str = "synthetic prompt for a cli still taking it in";
    let rig = Rig::of(CliKind::Claude, "");
    rig.run_in_pane(
        r#"stty raw -echo
printf 'CLI-IS-UP'
got=''
while :; do
  got="$got$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')"
  case "$got" in
    *'[201~') break ;;
    *'[201~'*) printf 'ENTER-WITH-PASTE'; sleep 600 ;;
  esac
done
sleep 1
stty min 0 time 0
early=$(dd bs=1 count=1 2>/dev/null | od -An -c | tr -d ' \n')
if [ -n "$early" ]; then printf 'ENTER-BEFORE-DRAW'; sleep 600; fi
stty min 1 time 0
printf 'PASTE-SHOWN'
dd bs=1 count=1 2>/dev/null | od -An -c | grep -q '\\r' && printf 'PROMPT-SUBMITTED'
sleep 600
"#,
    );
    rig.compose(PROMPT, 0);
    rig.type_composed(PROMPT);
    assert_eq!(rig.pane_says(&["PROMPT-SUBMITTED", "ENTER-BEFORE-DRAW", "ENTER-WITH-PASTE"]), "PROMPT-SUBMITTED");
    rig.typed();
    let (stages, file) = rig.delivery_stages();
    assert_eq!(stages, ["ready", "body_written", "submit_written"]);
    assert!(file.contains(r#""paste":"read""#) && file.contains(r#""drawn":true"#), "{file}");
}

/// A continuation's Enter is written again until the CLI acknowledges it,
/// as any prompt's is (#662). Only the deadline is not the tab's: whoever
/// sent the continuation hears what became of it through its receipt.
fn a_continuations_enter_is_nudged_but_the_tab_sets_it_no_deadline() {
    for (receipted, deadline) in [(true, false), (false, true)] {
        let rig = Rig::of(CliKind::Claude, "");
        let _receipt = if receipted { Some(rig.compose_confirmed("continue work")) } else { rig.compose("continue work", 0); None };
        let seq = rig.awaited();
        SessionManager::submit_composer_prompt(&rig.rt, Some(seq), receipted.then_some(seq), true, |_| false, |_| Ok(())).unwrap();
        let rt = rig.rt.lock().unwrap();
        let Engine::Cli(p) = &rt.engine else { unreachable!() };
        assert_eq!((p.accept_by.is_some(), p.nudge_by.is_some(), p.nudges_left, p.entered_at.is_some()), (deadline, true, tui::NUDGES, true), "receipted: {receipted}");
    }
}

impl Rig {
    /// The prompt the tab is waiting for the CLI to acknowledge.
    fn awaited(&self) -> u64 {
        match &self.rt.lock().unwrap().engine {
            Engine::Cli(p) => p.awaiting_delivery.expect("a prompt is awaited"),
            _ => unreachable!("the rig's tab is a CLI"),
        }
    }

    /// The Enter for the newest prompt went in at `at`; `nudges` more are
    /// to come, the next one at `next`.
    fn entered(&self, at: Instant, nudges: u32, next: Option<Instant>) {
        if let Engine::Cli(p) = &mut self.rt.lock().unwrap().engine {
            p.echoed.back_mut().unwrap().submitted = true;
            p.entered_at = Some(at);
            p.nudges_left = nudges;
            p.nudge_by = next;
        }
    }
}

const QUICK: ReceiptWait = ReceiptWait {
    after_enter: Duration::from_millis(300),
    limit: Duration::from_secs(60),
    poll: Duration::from_millis(10),
};

/// The wait for a handoff's receipt follows its delivery, not a clock
/// started when it was sent (#662). It used to be 90 s from the send,
/// whatever happened in them: a handoff one Enter short of delivered spun
/// the dialog for the whole of it.
fn a_continuations_receipt_is_waited_for_until_well_after_its_last_enter() {
    let rig = Rig::of(CliKind::Claude, "");
    let receipt = rig.compose_confirmed("continue work");
    let seq = rig.awaited();
    // Typed, its Enter written and no nudge left: the wait ends `after_enter`
    // past that Enter, nowhere near the limit.
    rig.entered(Instant::now(), 0, None);
    let waited = Instant::now();
    assert_eq!(rig.manager.await_receipt(&rig.rt, seq, &receipt, QUICK), Receipt::Unconfirmed);
    assert!(waited.elapsed() < QUICK.limit / 2, "{:?}", waited.elapsed());

    // What the receipt says ends the wait the moment it is said.
    let (said, heard) = std::sync::mpsc::channel();
    said.send(Ok(())).unwrap();
    assert_eq!(rig.manager.await_receipt(&rig.rt, seq, &heard, ReceiptWait::DEFAULT), Receipt::Delivered);
    let (said, heard) = std::sync::mpsc::channel();
    said.send(Err("The new session did not become ready.".into())).unwrap();
    assert_eq!(rig.manager.await_receipt(&rig.rt, seq, &heard, ReceiptWait::DEFAULT), Receipt::Failed("The new session did not become ready.".into()));
    // Nothing left to send it is nothing to wait for.
    let (said, heard) = std::sync::mpsc::channel::<std::result::Result<(), String>>();
    drop(said);
    assert_eq!(rig.manager.await_receipt(&rig.rt, seq, &heard, ReceiptWait::DEFAULT), Receipt::Unconfirmed);
}

/// A handoff's nudges are its waiter's to write as they fall due, and the
/// wait runs on from the last of them.
fn a_continuations_waiter_writes_its_nudges_and_waits_on_from_the_last() {
    let rig = Rig::of(CliKind::Claude, "").with_pane();
    let receipt = rig.compose_confirmed("continue work");
    let seq = rig.awaited();
    let typed = Instant::now();
    rig.entered(typed, 1, Some(typed));
    assert_eq!(rig.manager.await_receipt(&rig.rt, seq, &receipt, QUICK), Receipt::Unconfirmed);
    let (stages, file) = rig.delivery_stages();
    assert_eq!(stages, ["nudged"], "{file}");
    assert!(file.contains(r#""written":true"#) && file.contains(r#""by":"app""#), "{file}");
    let rt = rig.rt.lock().unwrap();
    let Engine::Cli(p) = &rt.engine else { unreachable!() };
    assert!(p.entered_at.is_some_and(|nudged| nudged > typed), "the wait ran on from the nudge");
    assert_eq!((p.nudges_left, p.nudge_by), (0, None));
}

/// What the pane shows when nothing was heard for a handoff, read off a
/// pane that drew what Claude Code 2.1.314 draws for a paste in its input.
#[cfg(unix)]
#[test]
fn a_handoff_nobody_confirmed_is_seen_in_the_input_and_said_to_be_there() {
    for (drawn, in_input) in [(&include_bytes!("harness/claude/fixtures/pasted_composer.bin")[..], true), (&b"> continue the work"[..], false)] {
        let rig = Rig::of(CliKind::Claude, "");
        let output = rig._dir.path().join("drawn.bin");
        std::fs::write(&output, drawn).unwrap();
        rig.run_in_pane(&format!("printf 'CLI-IS-UP'; cat '{}'; printf 'DRAWN'; cat >/dev/null", output.display()));
        rig.pane_says(&["DRAWN"]);
        let _receipt = rig.compose_confirmed("continue work");
        let seq = rig.awaited();
        let seen = rig.manager.unconfirmed_continuation(&rig.rt, seq);
        assert_eq!(seen, Some(Unconfirmed { agent: "Claude Code", unread: 0, in_input }));
        let (stages, file) = rig.delivery_stages();
        assert_eq!(stages, ["unconfirmed"]);
        assert!(file.contains(&format!(r#""in_input":{in_input}"#)), "{file}");
    }
}

/// A handoff in the input is no failure: the dialog is told it is there.
/// A CLI not reading its input never got it, and anything else cannot be
/// told apart from a failure.
fn a_handoff_nobody_confirmed_is_answered_by_what_its_pane_shows() {
    let outcome = || SendOutcome { queued: false, events: Vec::new(), in_input: false };
    let seen = |unread, in_input| Some(Unconfirmed { agent: "Claude Code", unread, in_input });
    assert!(answer_unconfirmed(seen(0, true), outcome()).unwrap().in_input);
    let stopped = answer_unconfirmed(seen(1, true), outcome()).unwrap_err().to_string();
    assert!(stopped.contains("Claude Code has stopped reading its input"), "{stopped}");
    for unknown in [seen(0, false), None] {
        let error = answer_unconfirmed(unknown, outcome()).unwrap_err().to_string();
        assert!(error.contains("could not be confirmed") && error.contains("prepared prompt is retained"), "{error}");
    }
    // A plain send never says it.
    assert!(!serde_json::to_string(&outcome()).unwrap().contains("inInput"));
    assert!(serde_json::to_string(&SendOutcome { in_input: true, ..outcome() }).unwrap().contains(r#""inInput":true"#));
}

impl Rig {
    /// The queued messages the log says a later turn was started by.
    fn taken_as_prompts(&self) -> Vec<String> {
        let events = self.events();
        events
            .iter()
            .filter_map(|e| match &e.payload {
                Payload::TurnStarted { prompt_seq: Some(seq), .. } => Some(queued_text(&events, *seq)),
                _ => None,
            })
            .collect()
    }

    /// The reader stops the turn: Escape in the CLI.
    fn interrupt(&self) {
        match self.cli().0 {
            CliKind::Claude => self.append(
                r#"{"parentUuid":"u","isSidechain":false,"type":"user","uuid":"int","cwd":"/w","sessionId":"s","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}
"#,
            ),
            CliKind::Codex => self.hook("Interrupt", json!({})),
        }
    }
}

/// The report: the reader types into the agent's own prompt in the terminal
/// view. The composer never sees it, so nothing was published when it was
/// sent, and the CLI's record is all there is.
fn a_prompt_typed_in_the_terminal_is_one_message_ahead_of_its_reply() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.cli_takes("typed in the terminal");
        assert_eq!(rig.told(), ["user: typed in the terminal"], "{kind:?}: there as soon as the CLI records it, not when the turn ends");
        assert_eq!(rig.status(), TabStatus::InProgress);
        rig.cli_replies("done");

        assert_eq!(rig.told(), ["user: typed in the terminal", "reply: done", "end"], "{kind:?}");
        assert_eq!(rig.status(), TabStatus::Completed);
        // Nothing the composer adds: the chat has to draw it from its text.
        let events = rig.events();
        let Payload::UserMessage { images, baseline, .. } = &events[0].payload else { panic!("{kind:?}: {:?}", events[0].payload) };
        assert!(images.is_empty() && baseline.is_none());
    }
}

fn a_prompt_sent_from_the_composer_is_one_message_not_two() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        assert!(!rig.compose("from the composer", 0));
        // The CLI's own record of the same prompt, a moment later.
        rig.cli_takes("from the composer");
        rig.cli_replies("done");
        assert_eq!(rig.told(), ["user: from the composer", "reply: done", "end"], "{kind:?}");

        // With an image the CLI records its own label in front of the text.
        assert!(!rig.compose("look at this", 1));
        rig.cli_takes(&rig.cli().with_image("look at this"));
        rig.cli_replies("seen");
        assert_eq!(rig.told()[3..], ["user: look at this", "reply: seen", "end"], "{kind:?}");
        let events = rig.events();
        let pictured = events.iter().filter(|e| matches!(&e.payload, Payload::UserMessage { images, .. } if images.len() == 1)).count();
        assert_eq!(pictured, 1, "{kind:?}: the composer's copy, with the image, is the one kept");
    }
}

/// An image and files sent with nothing typed (PRO-290): the agent is handed
/// only the block of paths, and the CLI records its image label in front of
/// it. That record is the composer message's echo, not a second message.
fn an_image_and_files_with_no_text_are_one_message_with_its_files() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let files = vec![FileRef { path: "/h/attachments/s/k3f9qa/notes.md".into(), name: "notes.md".into(), media_type: None, size: None }];
        let agent = crate::attachments::with_block("", &files);
        let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: files.clone(), hold_if_busy: None, mobile: None, shared_connection: None, author: None, agent: agent.clone(), display: String::new() };
        let image = vec![ImageRef { url: "attachments/s/0.png".into(), media_type: Some("image/png".into()), name: None }];
        let cwd = rig._dir.path().to_string_lossy().into_owned();
        assert!(!rig.manager.record_composer_prompt(&mut rig.rt.lock().unwrap(), &prompt, image, &cwd, None).1);
        rig.stamp();
        rig.cli_takes(&rig.cli().with_image(&agent));
        rig.cli_replies("seen");
        assert_eq!(rig.told(), ["user: ", "reply: seen", "end"], "{kind:?}: one message, not the raw paths again");
        let events = rig.events();
        let prompts: Vec<_> = events.iter().filter_map(|e| match &e.payload { Payload::UserMessage { images, files, .. } => Some((images.len(), files.clone())), _ => None }).collect();
        assert_eq!(prompts, [(1, files)], "{kind:?}: the composer's copy, with its image and files, is the one kept");
    }
}

fn a_composer_prompt_and_then_a_terminal_prompt_are_two_messages_in_order() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("first from the composer", 0);
        rig.cli_takes("first from the composer");
        rig.cli_replies("one");
        rig.cli_takes("second from the terminal");
        rig.cli_replies("two");
        // And the same words again, typed this time: the composer's echo was
        // used up by the composer's own send, so this one is not swallowed.
        rig.cli_takes("first from the composer");
        rig.cli_replies("three");
        assert_eq!(
            rig.told(),
            [
                "user: first from the composer",
                "reply: one",
                "end",
                "user: second from the terminal",
                "reply: two",
                "end",
                "user: first from the composer",
                "reply: three",
                "end",
            ],
            "{kind:?}"
        );
    }
}

/// A prompt typed into the terminal while a turn runs. Claude Code records
/// it as a `queued_command` attachment and never as a `user` record, which
/// is why it was missing from the chat; Codex records the usual item.
fn a_prompt_typed_in_the_terminal_mid_turn_is_one_message() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.cli_takes("start");
        rig.append(&rig.cli().steer("and one more thing"));
        assert!(rig.turn_open());
        rig.cli_replies("both");
        assert_eq!(rig.told(), ["user: start", "user: and one more thing", "reply: both", "end"], "{kind:?}");
        assert_eq!(rig.status(), TabStatus::Completed);
    }
}

/// A composer prompt sent while a turn runs is published as queued, and the
/// CLI holds it. When the CLI takes it mid-turn, its record is the message
/// the composer already published — it used to be drawn again as a new turn.
/// The chat is told it was taken, there and then (#551): it had gone on
/// showing it as waiting, and folded it away with the tool calls once the
/// turn was over.
fn a_queued_composer_prompt_the_cli_takes_mid_turn_is_one_message() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("start", 0);
        rig.cli_takes("start");
        assert!(rig.compose("while you are at it", 0), "{kind:?}: a turn is running, so it is queued");
        let seq = rig.queued_seq("while you are at it");
        assert_eq!(rig.held(), [seq], "{kind:?}: waiting, so it can still be sent now");

        rig.append(&rig.cli().steer("while you are at it"));
        assert_eq!(rig.told(), ["user: start", "queued: while you are at it", "taken: while you are at it"], "{kind:?}");
        assert!(rig.held().is_empty(), "{kind:?}: the CLI has it; nothing is left to send now");

        // A "Send now" that crossed the take: the turn goes on, and nothing is typed again.
        assert!(rig.manager.send_queued_now(SESSION, TAB, seq).is_ok(), "{kind:?}");
        assert!(rig.turn_open(), "{kind:?}: not interrupted");
        assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if p.resend_after_abort.is_none()), "{kind:?}");

        rig.cli_replies("both");
        assert_eq!(rig.told(), ["user: start", "queued: while you are at it", "taken: while you are at it", "reply: both", "end"], "{kind:?}");
        assert!(rig.taken_as_prompts().is_empty(), "{kind:?}: taken within the turn, it starts no turn of its own");
    }
}

impl Rig {
    /// A pane that takes whatever is typed into it and draws nothing, for a
    /// test where the tab types a prompt again.
    fn with_pane(self) -> Self {
        let sink = Arc::new(crate::sink::BroadcastSink::new(256));
        let spec = pty::PaneSpec { cwd: self._dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sh -c 'cat > /dev/null'"), env: &[] };
        self.manager.terminals.spawn(sink, &self.pane, spec).unwrap();
        self
    }
}

/// Codex owns its pending input. Escape advances that queue itself; an
/// interrupt acknowledgement is not permission to paste any of it again.
fn send_now_preserves_the_provider_queue_until_acceptance() {
    for kind in BOTH {
        let rig = Rig::of(kind, "").with_pane();
        rig.compose("start", 0);
        rig.cli_takes("start");
        rig.compose("Please summarize progress before continuing.", 0);
        rig.compose("Then list the remaining steps.", 0);
        let first = rig.queued_seq("Please summarize progress before continuing.");
        let second = rig.queued_seq("Then list the remaining steps.");

        rig.manager.send_queued_now(SESSION, TAB, second).unwrap();
        rig.manager.send_queued_now(SESSION, TAB, first).unwrap();
        assert_eq!(rig.observer.interrupts.load(std::sync::atomic::Ordering::SeqCst), 1);
        rig.manager.send_queued_now(SESSION, TAB, second).unwrap();
        rig.interrupt();
        assert_eq!(rig.held(), [first, second], "only provider acceptance removes pending messages");
        assert!(!rig.turn_open(), "writing Escape alone does not prove a continuation started");

        rig.cli_takes("Please summarize progress before continuing.");
        assert_eq!(rig.status(), TabStatus::InProgress);
        assert_eq!(rig.taken_as_prompts(), ["Please summarize progress before continuing."]);
        assert_eq!(rig.held(), [second]);
        rig.append(&rig.cli().steer("Then list the remaining steps."));
        assert!(rig.held().is_empty());
        assert_eq!(rig.events().iter().filter(|e| matches!(e.payload, Payload::UserMessage { .. })).count(), 3);
        rig.manager.send_queued_now(SESSION, TAB, second).unwrap();
        assert_eq!(rig.observer.interrupts.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}

fn send_now_flushes_an_acceptance_already_on_disk_before_interrupting() {
    use std::io::Write;
    for kind in BOTH {
        let rig = Rig::of(kind, "").with_pane();
        rig.compose("start", 0);
        rig.cli_takes("start");
        rig.compose("Please summarize progress before continuing.", 0);
        let seq = rig.queued_seq("Please summarize progress before continuing.");
        std::fs::OpenOptions::new().append(true).open(&rig.transcript).unwrap()
            .write_all(rig.cli().steer("Please summarize progress before continuing.").as_bytes()).unwrap();
        rig.manager.send_queued_now(SESSION, TAB, seq).unwrap();
        assert!(rig.held().is_empty());
        assert!(rig.turn_open());
        assert_eq!(rig.observer.interrupts.load(std::sync::atomic::Ordering::SeqCst), 0);
    }
}

fn failed_send_now_retains_pending_messages_and_allows_a_retry() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("start", 0);
        rig.cli_takes("start");
        rig.compose("Please summarize progress before continuing.", 0);
        let seq = rig.queued_seq("Please summarize progress before continuing.");
        assert!(rig.manager.send_queued_now(SESSION, TAB, seq).is_err());
        assert_eq!(rig.held(), [seq]);
        assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if p.resend_after_abort.is_none()));
        let rig = rig.with_pane();
        rig.manager.send_queued_now(SESSION, TAB, seq).unwrap();
        assert_eq!(rig.held(), [seq]);
        assert_eq!(rig.observer.interrupts.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}

/// A poll can read the old turn's abort and the provider's continuation
/// before the Interrupt hook reaches the app. That hook must not close the
/// continuation or leave an accepted instruction marked pending.
fn codex_continuation_read_before_interrupt_acknowledgement_stays_working() {
    for hook_at in 0..4 {
        let rig = Rig::of(CliKind::Codex, "").with_pane();
        rig.compose("start", 0);
        rig.cli_takes("start");
        rig.compose("Please summarize progress before continuing.", 0);
        let seq = rig.queued_seq("Please summarize progress before continuing.");
        rig.manager.send_queued_now(SESSION, TAB, seq).unwrap();
        let abort = r#"{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"t-start","reason":"interrupted"}}"#;
        if hook_at == 0 { rig.hook("Interrupt", json!({})); }
        if hook_at == 3 {
            // All records land in one poll, then the old hook arrives.
            rig.append(&format!("{abort}\n{}", rig.cli().prompt("Please summarize progress before continuing.")));
        } else {
            rig.append(&format!("{abort}\n"));
            if hook_at == 1 { rig.hook("Interrupt", json!({})); }
            rig.append("{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"next\"}}\n");
            if hook_at == 2 { rig.hook("Interrupt", json!({})); }
            rig.append(&rig.cli().steer("Please summarize progress before continuing."));
        }
        if hook_at == 3 { rig.hook("Interrupt", json!({})); }
        assert!(rig.turn_open(), "hook position {hook_at}");
        assert_eq!(rig.status(), TabStatus::InProgress, "hook position {hook_at}");
        assert!(rig.held().is_empty());
        assert_eq!(rig.taken_as_prompts(), ["Please summarize progress before continuing."]);
        assert_eq!(rig.events().iter().filter(|e| matches!(e.payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })).count(), 1);
        rig.cli_replies("Synthetic progress summary.");
        assert_eq!(rig.status(), TabStatus::Completed);
    }
}

/// A completion owed to Stop belongs to A, not to the abort of B that
/// follows it. Exercise every partition of the four boundaries into reads.
fn codex_owed_completion_precedes_abort_and_continuation_in_record_order() {
    let boundaries = [
        r#"{"type":"event_msg","payload":{"type":"task_complete","turn_id":"A"}}"#,
        r#"{"type":"event_msg","payload":{"type":"task_started","turn_id":"B"}}"#,
        r#"{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"B","reason":"interrupted"}}"#,
        r#"{"type":"event_msg","payload":{"type":"task_started","turn_id":"C"}}"#,
    ];
    for split in 0..8 {
        let rig = Rig::of(CliKind::Codex, "");
        rig.compose("A", 0);
        rig.cli_takes("A");
        rig.cli_replies("A finished before its completion record");
        assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if p.transcript_end_owed));
        let mut batch = String::new();
        for (i, record) in boundaries.iter().enumerate() {
            batch.push_str(record);
            batch.push('\n');
            if i == 3 || split & (1 << i) != 0 {
                rig.append(&batch);
                batch.clear();
            }
        }
        assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p)
            if !p.transcript_end_owed && p.codex_interrupt_hooks_owed == 1), "partition {split}");
        assert_eq!(rig.events().iter().filter(|e| matches!(e.payload,
            Payload::TurnCompleted { status: TurnStatus::Aborted, .. })).count(), 1);
        rig.hook("Interrupt", json!({}));
        assert!(rig.turn_open(), "C survives B's delayed hook, partition {split}");
        assert_eq!(rig.status(), TabStatus::InProgress);
    }
}

/// Force the poll reader to pause after draining an abort. A concurrent
/// reader must not apply the captured continuation and acceptance ahead of it.
fn codex_readers_serialize_drain_through_application() {
    use std::io::Write;
    for serialized in [false, true] {
        let rig = Rig::of(CliKind::Codex, "");
        let records: Vec<&str> = include_str!("harness/codex/fixtures/queued_escape.jsonl").lines().collect();
        rig.compose("TX627_START Bare TUI queue probe.", 0);
        rig.append(&format!("{}\n{}\n", records[0], records[1]));
        for text in ["TX627_FOLLOW_1 Please summarize progress before continuing.", "TX627_FOLLOW_2 Then list remaining steps."] {
            rig.compose(text, 0);
            rig.submitted();
        }
        let seqs = rig.held();
        let append = |text: &str| {
            std::fs::OpenOptions::new().append(true).open(&rig.transcript).unwrap().write_all(text.as_bytes()).unwrap();
        };
        append(&format!("{}\n", records[2]));
        let (drained_tx, drained_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let manager = rig.manager.clone();
        let rt = rig.rt.clone();
        let tail = rig.tail.clone();
        let first = std::thread::spawn(move || {
            let read = || {
                let records = tail.drain_records();
                drained_tx.send(()).unwrap();
                resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                records
            };
            if serialized {
                manager.pump_read_from(&rt, &tail, read);
            } else {
                // Negative control: the former production ordering advanced
                // the cursor before acquiring the runtime lock.
                manager.pump_read(&rt, &tail, read());
            }
        });
        drained_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        append(&format!("{}\n", records[3..5].join("\n")));
        let (blocked_tx, blocked_rx) = std::sync::mpsc::channel();
        let (applied_tx, applied_rx) = std::sync::mpsc::channel();
        let manager = rig.manager.clone();
        let rt = rig.rt.clone();
        let tail = rig.tail.clone();
        let second = std::thread::spawn(move || {
            assert!(rt.try_lock().is_ok(), "paused transcript I/O must not hold runtime");
            blocked_tx.send(matches!(tail.application.try_lock(), Err(std::sync::TryLockError::WouldBlock))).unwrap();
            manager.pump(&rt, &tail);
            // This approval belongs to the continuation, never the old abort.
            manager.apply(&mut rt.lock().unwrap(), Payload::PermissionRequested {
                cwd: None,
                request_id: "continuation-approval".into(), tool_use_id: "next-tool".into(), tool_name: "Bash".into(),
                input: json!({ "command": "ls" }), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
            }, None);
            applied_tx.send(()).unwrap();
        });
        assert_eq!(blocked_rx.recv_timeout(Duration::from_secs(10)).unwrap(), serialized);
        if !serialized { applied_rx.recv_timeout(Duration::from_secs(10)).unwrap(); }
        resume_tx.send(()).unwrap();
        first.join().unwrap();
        second.join().unwrap();
        assert_eq!(rig.turn_open(), serialized, "old read ordering closes the continuation");
        assert_eq!(rig.rt.lock().unwrap().pending.contains_key("continuation-approval"), serialized,
            "old read ordering cancels the continuation's permission");
        assert!(rig.held().is_empty());
        for seq in seqs {
            assert_eq!(rig.events().iter().filter(|e| matches!(e.payload,
                Payload::TurnStarted { prompt_seq: Some(id), .. } | Payload::PromptAbsorbed { prompt_seq: id } if id == seq)).count(), 1);
        }
        if serialized {
            rig.hook("Interrupt", json!({}));
            assert!(rig.turn_open());
            assert!(rig.rt.lock().unwrap().pending.contains_key("continuation-approval"));
            assert_eq!(rig.status(), TabStatus::Waiting);
        }
    }
}

/// Policy reconciliation takes sharing after application. A blocked policy
/// check must not retain either runtime or the transcript application gate.
fn transcript_application_gate_is_released_before_policy_reconciliation() {
    use std::io::Write;
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        std::fs::OpenOptions::new().append(true).open(&rig.transcript).unwrap()
            .write_all(rig.cli().prompt("policy reconciliation probe").as_bytes()).unwrap();
        rig.rt.lock().unwrap().reported_mode_to_judge = Some("default".into());
        let sharing = rig.manager.sharing.lock().unwrap();
        let (read_tx, read_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let manager = rig.manager.clone();
        let rt = rig.rt.clone();
        let tail = rig.tail.clone();
        let reader = std::thread::spawn(move || {
            manager.pump_read_from(&rt, &tail, || {
                let records = tail.drain_records();
                read_tx.send(()).unwrap();
                records
            });
            done_tx.send(()).unwrap();
        });
        read_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match rig.tail.application.try_lock() {
                Ok(_guard) => break,
                Err(std::sync::TryLockError::WouldBlock) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(1)),
                _ => panic!("policy reconciliation must release the application gate before waiting for sharing"),
            }
        }
        let rt = loop {
            match rig.rt.try_lock() {
                Ok(rt) => break rt,
                Err(std::sync::TryLockError::WouldBlock) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(1)),
                _ => panic!("policy reconciliation must release runtime before waiting for sharing"),
            }
        };
        assert!(rt.reported_mode_to_judge.is_some());
        drop(rt);
        assert!(matches!(done_rx.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty)));
        drop(sharing);
        reader.join().unwrap();
        done_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    }
}

/// Captured from Codex 0.153.4 in the assigned macOS guest with the local
/// Responses fixture server: Escape combines both pending prompts into one
/// provider UserMessage. Neither composer identity may remain pending.
fn real_codex_escape_capture_acknowledges_the_whole_combined_queue() {
    let rig = Rig::of(CliKind::Codex, "").with_pane();
    let records: Vec<&str> = include_str!("harness/codex/fixtures/queued_escape.jsonl").lines().collect();
    rig.compose("TX627_START Bare TUI queue probe.", 0);
    rig.append(&format!("{}\n{}\n", records[0], records[1]));
    let first_text = "TX627_FOLLOW_1 Please summarize progress before continuing.";
    let second_text = "TX627_FOLLOW_2 Then list remaining steps.";
    rig.compose(first_text, 0);
    rig.submitted();
    rig.compose(second_text, 0);
    rig.submitted();
    let first = rig.queued_seq(first_text);
    let second = rig.queued_seq(second_text);
    let third_text = "TX627_FOLLOW_3 Preserve this later instruction.";
    rig.compose(third_text, 0);
    rig.submitted();
    let third = rig.queued_seq(third_text);
    rig.manager.send_queued_now(SESSION, TAB, second).unwrap();
    rig.append(&format!("{}\n", records[2..5].join("\n")));
    rig.hook("Interrupt", json!({}));
    assert_eq!(rig.status(), TabStatus::InProgress);
    assert_eq!(rig.held(), [third], "only identities named by the combined acceptance are removed");
    assert_eq!(rig.taken_as_prompts(), [first_text]);
    let events = rig.events();
    assert!(events.iter().any(|e| matches!(e.payload, Payload::TurnStarted { prompt_seq: Some(seq), .. } if seq == first)));
    assert!(events.iter().any(|e| matches!(e.payload, Payload::PromptAbsorbed { prompt_seq } if prompt_seq == second)));
    assert_eq!(events.iter().filter(|e| matches!(e.payload, Payload::UserMessage { .. })).count(), 4, "no duplicate combined prompt");
    rig.append(&rig.cli().steer(third_text));
    assert!(rig.held().is_empty());
}

/// The real captured batch can reach the tail between Enter and its writer's
/// bookkeeping. Synchronize that exact point without relying on thread timing.
fn codex_batch_acceptance_cannot_overtake_enter_publication() {
    use std::io::Write;
    for atomic in [false, true] {
        let rig = Rig::of(CliKind::Codex, "").with_pane();
        let records: Vec<&str> = include_str!("harness/codex/fixtures/queued_escape.jsonl").lines().collect();
        rig.compose("TX627_START Bare TUI queue probe.", 0);
        rig.append(&format!("{}\n{}\n", records[0], records[1]));
        rig.compose("TX627_FOLLOW_1 Please summarize progress before continuing.", 0);
        rig.submitted();
        rig.compose("TX627_FOLLOW_2 Then list remaining steps.", 0);
        let seqs = rig.held();
        let second = seqs[1];
        let acceptance = format!("{}\n", records[2..5].join("\n"));
        let (written_tx, written_rx) = std::sync::mpsc::channel();
        let (blocked_tx, blocked_rx) = std::sync::mpsc::channel();
        let (pumped_tx, pumped_rx) = std::sync::mpsc::channel();
        let manager = rig.manager.clone();
        let rt = rig.rt.clone();
        let tail = rig.tail.clone();
        let transcript = rig.transcript.clone();
        let reader = std::thread::spawn(move || {
            written_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            std::fs::OpenOptions::new().append(true).open(transcript).unwrap().write_all(acceptance.as_bytes()).unwrap();
            let blocked = matches!(rt.try_lock(), Err(std::sync::TryLockError::WouldBlock));
            blocked_tx.send(blocked).unwrap();
            manager.pump(&rt, &tail);
            pumped_tx.send(()).unwrap();
        });
        let write = || -> Result<()> {
            rig.manager.terminals.write(&rig.pane, tui::SUBMIT)?;
            written_tx.send(()).unwrap();
            let blocked = blocked_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            if !blocked {
                // Negative control: force the old write-before-lock ordering
                // to consume the acceptance before submitted can be published.
                pumped_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            }
            Ok(())
        };
        if atomic {
            SessionManager::submit_composer_prompt(&rig.rt, Some(second), None, false, |_| false, |_| write()).unwrap();
        } else {
            write().unwrap();
            SessionManager::submit_composer_prompt(&rig.rt, Some(second), None, false, |_| false, |_| Ok(())).unwrap();
        }
        reader.join().unwrap();
        let events = rig.events();
        let prompts = events.iter().filter(|e| matches!(e.payload, Payload::UserMessage { .. })).count();
        if atomic {
            assert!(rig.held().is_empty(), "both written identities are accepted by the first read");
            assert_eq!(prompts, 3, "no duplicate combined prompt");
            for seq in seqs {
                assert_eq!(events.iter().filter(|e| matches!(e.payload, Payload::TurnStarted { prompt_seq: Some(id), .. } | Payload::PromptAbsorbed { prompt_seq: id } if id == seq)).count(), 1);
            }
        } else {
            assert_eq!(rig.held(), seqs, "the old ordering loses the only acceptance record");
            assert_eq!(prompts, 4, "negative control reproduces the duplicate combined prompt");
        }
    }
}

fn failed_enter_never_arms_delivery_and_receipt_only_enter_keeps_its_identity() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let receipt = rig.compose_confirmed("continue work");
        let seq = match &rig.rt.lock().unwrap().engine { Engine::Cli(p) => p.echoed.back().unwrap().seq, _ => unreachable!() };
        let snapshot = || {
            let rt = rig.rt.lock().unwrap();
            let Engine::Cli(p) = &rt.engine else { unreachable!() };
            (p.echoed.back().unwrap().seq, p.echoed.back().unwrap().submitted, p.accept_by, p.nudge_by)
        };
        let before = snapshot();
        assert_eq!(before.0, seq);
        assert!(SessionManager::submit_composer_prompt(&rig.rt, Some(seq), Some(seq), true, |_| false, |_| Err(anyhow!("synthetic Enter failure"))).is_err());
        assert_eq!(snapshot(), before, "failed Enter leaves identities and deadlines unarmed");
        assert!(matches!(receipt.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty)));
        SessionManager::submit_composer_prompt(&rig.rt, None, Some(seq), false, |_| false, |_| Ok(())).unwrap();
        assert!(snapshot().1, "a receipt-only constructor still arms its own identity");
        rig.cli_takes("continue work");
        assert_eq!(receipt.try_recv().unwrap(), Ok(()));
    }
}

fn codex_batch_acknowledgement_requires_the_exact_written_fifo() {
    let queue = |texts: &[&str]| -> std::collections::VecDeque<ComposerEcho> {
        texts.iter().enumerate().map(|(i, text)| ComposerEcho {
            queued: true, submitted: true, seq: i as u64 + 1,
            ..ComposerEcho::new((*text).into(), 0)
        }).collect()
    };
    let message = |text: &str| Payload::UserMessage { author: None, bot: None, text: text.into(), images: Vec::new(), files: Vec::new(), baseline: None, queued: false, cwd: None };
    let mut repeated = queue(&["same", "same", "later"]);
    let accepted = consume_codex_queue_echo(&mut repeated, &message("same\nsame"));
    assert_eq!(accepted.iter().map(|echo| echo.seq).collect::<Vec<_>>(), [1, 2]);
    assert_eq!(repeated.iter().map(|echo| echo.seq).collect::<Vec<_>>(), [3]);
    assert!(consume_codex_queue_echo(&mut repeated, &message("same\nsame")).is_empty(), "duplicate acceptance cannot consume a later identity");

    for unmatched in ["first line\nsecond lines", "second\nlines\nfirst\nline", "first\nline\nsecond", "first\nline\nsecond\nlines\nextra"] {
        let mut pending = queue(&["first\nline", "second\nlines"]);
        assert!(consume_codex_queue_echo(&mut pending, &message(unmatched)).is_empty());
        assert_eq!(pending.len(), 2, "unmatched content must not acknowledge a batch");
    }
    let mut multiline = queue(&["first\nline", "second\nlines"]);
    assert_eq!(consume_codex_queue_echo(&mut multiline, &message("first\nline\nsecond\nlines")).len(), 2);
    assert!(multiline.is_empty());

    let mut unwritten = queue(&["first", "second"]);
    unwritten[1].submitted = false;
    assert!(consume_codex_queue_echo(&mut unwritten, &message("first\nsecond")).is_empty());
    assert_eq!(unwritten.len(), 2);
    let mut images = queue(&["first", "second"]);
    images[0].image_count = 1;
    assert!(consume_codex_queue_echo(&mut images, &message("[Image #1] first\nsecond")).is_empty(), "unverified batch attachment representation stays pending");
    assert_eq!(images.len(), 2);
    assert_eq!(consume_codex_queue_echo(&mut images, &message("[Image #1] first"))[0].seq, 1, "single-image acceptance keeps the established matching rule");
    assert_eq!(images[0].seq, 2);
}

/// A "Send now" that crosses a take the tab has not read yet: the CLI wrote
/// that it took the message mid-turn just before the Escape went in. That
/// record is still the take, not the prompt typed again: the turn it is read
/// in is not over, and nothing has been typed. Read as the retyped prompt,
/// it opened a turn inside the running one, which never closed.
///
/// What else was queued is not typed again either. The CLI still holds it,
/// and stopped with a message queued it sends that at once as its next
/// prompt ("Escape interrupts; only Stop ends the process" in PTY-FIRST.md);
/// typed again as well, it would go to the agent twice.
fn a_send_now_that_crosses_an_unread_mid_turn_take_is_still_that_take() {
    for kind in BOTH {
        let rig = Rig::of(kind, "").with_pane();
        rig.compose("start", 0);
        rig.cli_takes("start");
        assert!(rig.compose("use staging", 0) && rig.compose("then deploy", 0), "{kind:?}");
        let (chosen, other) = (rig.queued_seq("use staging"), rig.queued_seq("then deploy"));

        rig.manager.send_queued_now(SESSION, TAB, chosen).unwrap();
        rig.append(&rig.cli().steer("use staging"));
        assert!(rig.turn_open(), "{kind:?}");
        assert!(rig.taken_as_prompts().is_empty(), "{kind:?}: no turn of its own inside the running one");
        assert_eq!(rig.told(), ["user: start", "queued: use staging", "queued: then deploy", "taken: use staging"], "{kind:?}");

        // The Escape still stops the turn, and nothing is typed again to open another.
        rig.interrupt();
        assert!(!rig.turn_open(), "{kind:?}");
        assert_eq!(rig.held(), [other], "{kind:?}: still the CLI's to send");

        rig.cli_takes("then deploy");
        assert_eq!(rig.taken_as_prompts(), ["then deploy"], "{kind:?}: its record starts the next turn, as behind any stopped turn");
        assert!(rig.held().is_empty(), "{kind:?}");
        assert_eq!(rig.told(), ["user: start", "queued: use staging", "queued: then deploy", "taken: use staging", "end"], "{kind:?}: each message once");
    }
}

/// The CLI can also hold a queued prompt until the turn is over and take it
/// as the next turn's. Still one message, and the turn it starts closes like
/// any other — whether the `UserPromptSubmit` hook or the record of the
/// prompt is heard first. The hook opens the turn but not the latch that
/// lets `Stop` close it; with the record dropped as an echo, nothing did, and
/// the turn stayed "Working" with its reply outside any turn.
fn a_queued_composer_prompt_the_cli_takes_after_the_turn_starts_the_next_one() {
    for kind in BOTH {
        for hook_first in [true, false] {
            let case = format!("{kind:?}, {}", if hook_first { "the hook and then the record" } else { "the record alone" });
            let rig = Rig::of(kind, "");
            rig.compose("start", 0);
            rig.cli_takes("start");
            assert!(rig.compose("then this", 0));
            rig.cli_replies("one");
            assert!(!rig.turn_open(), "{case}");
            assert!(rig.taken_as_prompts().is_empty(), "{case}: still only queued");

            if hook_first {
                rig.cli_takes("then this");
            } else {
                rig.append(&rig.cli().prompt("then this"));
            }
            assert!(rig.turn_open(), "{case}");
            assert_eq!(rig.status(), TabStatus::InProgress, "{case}");
            assert_eq!(rig.taken_as_prompts(), ["then this"], "{case}: the log says which message the new turn answers");
            assert!(rig.held().is_empty(), "{case}: it is the new turn's prompt, not one still to send");

            rig.cli_replies("two");
            assert_eq!(rig.told(), ["user: start", "queued: then this", "reply: one", "end", "reply: two", "end"], "{case}");
            assert_eq!(rig.completed_turns(), 2, "{case}");
            assert!(!rig.turn_open(), "{case}");
            assert_eq!(rig.status(), TabStatus::Completed, "{case}: finished and unread, as after any turn");
        }
    }
}

/// Two messages wait. The first starts the next turn, which its hook opened
/// already; the second is read inside that turn and starts none.
fn of_two_queued_prompts_only_the_first_starts_the_turn_a_hook_opened() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("start", 0);
        rig.cli_takes("start");
        assert!(rig.compose("first", 0) && rig.compose("second", 0), "{kind:?}");
        rig.cli_replies("one");

        rig.cli_takes("first");
        rig.append(&rig.cli().steer("second"));
        assert_eq!(rig.taken_as_prompts(), ["first"], "{kind:?}");
        assert!(rig.held().is_empty(), "{kind:?}");
        rig.cli_replies("two");
        assert!(!rig.turn_open(), "{kind:?}: `Stop` closes it");
        assert_eq!(rig.completed_turns(), 2, "{kind:?}");
        assert_eq!(rig.told(), ["user: start", "queued: first", "queued: second", "reply: one", "end", "taken: second", "reply: two", "end"], "{kind:?}");
    }
}

/// A hook told of a prompt that was never recorded. The turn after it is
/// started by its own message, and one sent into that turn starts none.
fn a_prompt_that_was_never_recorded_is_not_owed_by_the_next_turn() {
    let rig = Rig::of(CliKind::Claude, "");
    rig.hook("UserPromptSubmit", json!({ "prompt": "never recorded" }));
    rig.hook("Stop", json!({ "last_assistant_message": "one" }));
    assert!(!rig.turn_open(), "`Stop` closes a turn without a recorded prompt");

    assert!(!rig.compose("start", 0));
    rig.cli_takes("start");
    assert!(rig.compose("into it", 0));
    rig.append(&rig.cli().steer("into it"));
    assert!(rig.taken_as_prompts().is_empty());
    assert_eq!(rig.told().last().unwrap(), "taken: into it");
}

/// The reader queues a prompt from the composer and presses Escape. Both
/// CLIs stop the turn and send what was queued at once, as their next prompt
/// (#427; Claude Code 2.1.296 writes the interruption and then the prompt,
/// Codex 0.153.4 says "Model interrupted to submit steer instructions"). It
/// is the message the reader already sees as queued, so it becomes the
/// prompt of the next turn rather than being drawn a second time.
fn a_queued_prompt_the_cli_sends_once_its_turn_was_stopped_starts_the_next_turn() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("start", 0);
        rig.cli_takes("start");
        assert!(rig.compose("continue", 0));
        rig.enter_written();
        rig.interrupt();
        assert!(!rig.turn_open(), "{kind:?}");

        rig.cli_takes("continue");
        assert!(rig.turn_open(), "{kind:?}");
        assert_eq!(rig.status(), TabStatus::InProgress, "{kind:?}");
        rig.cli_replies("continuing");
        assert_eq!(rig.told(), ["user: start", "queued: continue", "end", "reply: continuing", "end"], "{kind:?}: one message, not two");
        assert_eq!(rig.taken_as_prompts(), ["continue"], "{kind:?}");
        rig.advance(QUEUED_ECHO_GRACE + Duration::from_secs(60));
        rig.tick();
        assert_eq!(rig.banner(), None, "{kind:?}");
    }
}

/// Found in the app, with Codex: the message had been queued for a minute
/// behind a reply that was still streaming when Escape was pressed. Nothing
/// is written to the transcript while a reply streams, and the turn was
/// closed by the `Interrupt` hook with nothing new to read, so the wait for
/// the queued message, counted from when it was sent, had already run out.
/// The tab said delivery could not be confirmed and then drew the message a
/// second time when the CLI sent it. The wait starts when the turn ends.
fn a_prompt_queued_long_before_its_turn_was_stopped_is_still_expected() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("start", 0);
        rig.cli_takes("start");
        assert!(rig.compose("continue", 0));
        rig.enter_written();
        // Queued five minutes ago, and the transcript has been quiet since.
        if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine {
            p.echoed.back_mut().unwrap().sent_at = Instant::now() - Duration::from_secs(300);
        }
        rig.interrupt();
        rig.tick();
        assert_eq!(rig.banner(), None, "{kind:?}: the CLI has a moment to send it, counted from now");
        assert!(!rig.kinds().iter().any(|k| k == "recovery"), "{kind:?}");

        rig.cli_takes("continue");
        rig.cli_replies("continuing");
        assert_eq!(rig.told(), ["user: start", "queued: continue", "end", "reply: continuing", "end"], "{kind:?}: one message, not two");
        assert_eq!(rig.taken_as_prompts(), ["continue"], "{kind:?}");
    }
}

/// A CLI that keeps what was queued in its own input when its turn is
/// stopped (as Claude Code did before it sent it): the reader is told the
/// message was not sent. When it is sent from there after all, it is that
/// message (#1284), not a second one beside a card that never clears.
fn a_queued_prompt_the_cli_kept_back_when_its_turn_was_stopped_is_flagged_and_still_that_message_when_sent() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("start", 0);
        rig.cli_takes("start");
        assert!(rig.compose("continue", 0));
        rig.enter_written();
        rig.interrupt();
        rig.tick();
        assert_eq!(rig.banner(), None, "{kind:?}: the CLI has a moment to send it");

        rig.advance(QUEUED_ECHO_GRACE + Duration::from_secs(60));
        rig.tick();
        rig.tick();
        assert_eq!(rig.banner(), Some(RecoveryKind::DeliveryUnconfirmed), "{kind:?}: not silently dropped");
        assert_eq!(rig.kinds().iter().filter(|k| *k == "recovery").count(), 1, "{kind:?}: said once");
        assert_eq!(rig.told(), ["user: start", "queued: continue", "end"], "{kind:?}: nothing sent again");

        rig.cli_takes("continue");
        rig.cli_replies("continuing");
        assert_eq!(rig.banner(), None, "{kind:?}");
        assert_eq!(rig.told(), ["user: start", "queued: continue", "end", "reply: continuing", "end"], "{kind:?}");
        assert_eq!(rig.taken_as_prompts(), ["continue"], "{kind:?}");
    }
}

/// A composer prompt the CLI is slow to record — a long start, a busy
/// machine — is still that prompt when the record lands, however late.
fn a_composer_prompt_recorded_long_after_it_was_sent_is_still_one_message() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.compose("slow to land", 0);
        // Sent longer ago than any echo is kept once no turn is running.
        if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine {
            for prompt in p.echoed.iter_mut() {
                prompt.sent_at = Instant::now().checked_sub(COMPOSER_ECHO_TTL * 2).unwrap_or(prompt.sent_at);
            }
        }
        rig.cli_takes("slow to land");
        rig.cli_replies("got it");
        assert_eq!(rig.told(), ["user: slow to land", "reply: got it", "end"], "{kind:?}");
    }
}

/// A tab opened on a conversation that already has a history follows the
/// transcript from where it stands: the old prompts are in the tab's log
/// already and are not published a second time.
fn a_resumed_conversation_s_old_prompts_are_not_told_again() {
    for kind in BOTH {
        let cli = Cli(kind);
        let history = format!("{}{}{}{}", cli.prompt("an old prompt"), cli.reply("an old reply"), cli.prompt("another"), cli.reply("and its reply"));
        let rig = Rig::of(kind, &history);
        rig.manager.pump(&rig.rt, &rig.tail);
        assert!(rig.told().is_empty(), "{kind:?}: {:?}", rig.told());

        rig.cli_takes("a new prompt in the terminal");
        rig.cli_replies("a new reply");
        assert_eq!(rig.told(), ["user: a new prompt in the terminal", "reply: a new reply", "end"], "{kind:?}");

        // A second resume, at the file's new length, starts as quietly.
        // (One rig at a time: each holds the test home.)
        let written = std::fs::read_to_string(&rig.transcript).unwrap();
        drop(rig);
        let again = Rig::of(kind, &written);
        again.manager.pump(&again.rt, &again.tail);
        assert!(again.told().is_empty(), "{kind:?}");
    }
}

/// What happened in the report. The workspace had been renamed, so the tab
/// derived its transcript's folder from a path the conversation had never
/// been run in; Claude Code went on writing where the conversation began.
/// Every hook named that file and was refused for being outside the tab's
/// folder, so the tail read nothing: no prompt typed in the terminal, no
/// turn end. The replies still showed, because the `Stop` hook carries one.
fn a_conversation_the_cli_keeps_in_another_folder_is_still_heard() {
    let rig = Rig::of(CliKind::Claude, "");
    let cli = Cli(CliKind::Claude);
    let projects = rig._dir.path().join("projects");
    let (derived, kept) = (projects.join("-w-renamed"), projects.join("-w-original"));
    std::fs::create_dir_all(&derived).unwrap();
    std::fs::create_dir_all(&kept).unwrap();
    let transcript = kept.join("conversation.jsonl");
    std::fs::write(&transcript, format!("{}{}", cli.prompt("before the rename"), cli.reply("an old reply"))).unwrap();
    let write = |records: &str| {
        use std::io::Write;
        std::fs::OpenOptions::new().append(true).open(&transcript).unwrap().write_all(records.as_bytes()).unwrap();
    };
    let named = |path: &Path| json!({ "transcript_path": path.to_str().unwrap() });
    let follow = |own: Option<crate::hooks::ConversationFile>| {
        if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine {
            p.origin.transcript_root = derived.clone();
            p.origin.conversation = own;
        }
        rig.tail.retarget(&derived.join("conversation.jsonl"));
    };

    // As it was: the file the hooks name is not one this tab may follow.
    follow(None);
    rig.hook("SessionStart", named(&transcript));
    rig.hook("UserPromptSubmit", named(&transcript));
    write(&cli.prompt("typed in the terminal"));
    write(&cli.reply("the reply"));
    rig.hook("Stop", json!({ "transcript_path": transcript.to_str().unwrap(), "last_assistant_message": "the reply" }));
    assert_eq!(rig.told(), ["reply: the reply", "end"], "the reply with no question; `Stop` ends the turn its hook opened");
    assert!(!rig.turn_open());

    // The tab knows its own conversation by name, in the folder it is in.
    follow(Some(crate::hooks::ConversationFile::new(projects.clone(), "conversation.jsonl".into())));
    rig.hook("SessionStart", named(&transcript));
    assert_eq!(rig.tail.path(), transcript);
    assert_eq!(rig.told(), ["reply: the reply", "end"], "what the file already held is history, not news");

    rig.hook("UserPromptSubmit", named(&transcript));
    write(&cli.prompt("typed after the fix"));
    write(&cli.reply("heard"));
    rig.hook("Stop", json!({ "transcript_path": transcript.to_str().unwrap(), "last_assistant_message": "heard" }));
    assert_eq!(rig.told()[2..], ["user: typed after the fix", "reply: heard", "end"]);
    assert!(!rig.turn_open());

    // Another checkout's conversations are not this tab's, in two frames or
    // in one: naming this conversation's id in their folder, where no such
    // file is, hands nothing over.
    let victim = projects.join("-w-victim");
    std::fs::create_dir_all(&victim).unwrap();
    let theirs = victim.join("their-conversation.jsonl");
    std::fs::write(&theirs, format!("{}{}", cli.prompt("their private prompt"), cli.reply("their private reply"))).unwrap();
    rig.hook("SessionStart", named(&victim.join("conversation.jsonl")));
    rig.hook("SessionStart", named(&theirs));
    rig.hook("Stop", named(&theirs));
    assert_eq!(rig.tail.path(), transcript);
    // Nor is a neighbour of this conversation in the folder it is kept in,
    // unless the CLI announces it as the file it has just opened.
    let neighbour = kept.join("neighbour.jsonl");
    std::fs::write(&neighbour, cli.prompt("a neighbour's prompt")).unwrap();
    rig.hook("UserPromptSubmit", named(&neighbour));
    assert_eq!(rig.tail.path(), transcript);
    assert_eq!(rig.told().len(), 5, "nothing of anyone else's was read out: {:?}", rig.told());

    // A `/clear` starts a new file. Whichever of the two folders the CLI
    // opens it in — beside the old file, or under the checkout as it is
    // named now — it is this tab's, and the other folder stays so too.
    for cleared in [kept.join("after-clear.jsonl"), derived.join("after-another-clear.jsonl")] {
        std::fs::write(&cleared, "").unwrap();
        rig.hook("SessionStart", named(&cleared));
        assert_eq!(rig.tail.path(), cleared);
        rig.hook("UserPromptSubmit", named(&cleared));
        std::fs::write(&cleared, cli.prompt("after a clear")).unwrap();
        rig.manager.pump(&rig.rt, &rig.tail);
        rig.hook("Stop", named(&cleared));
    }
    assert_eq!(rig.told()[5..], ["user: after a clear", "end", "user: after a clear", "end"]);
    rig.hook("Stop", named(&transcript));
    assert_eq!(rig.tail.path(), transcript, "and the conversation it began with still is");
}

/// A launch that finds the conversation's file under another folder follows
/// it from the start, with the folder derived from the checkout still
/// allowed beside it.
fn a_launch_adopts_the_folder_its_conversation_is_found_in() {
    let dir = tempfile::tempdir().unwrap();
    let projects = dir.path().join("projects");
    let (began, now) = ("/w/original", "/w/renamed");
    let kept = claude::transcript::transcript_in(&projects, began, "abc");
    std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
    std::fs::write(&kept, "{}\n").unwrap();
    let derived = claude::transcript::transcript_in(&projects, now, "abc");
    std::fs::create_dir_all(derived.parent().unwrap()).unwrap();

    let path = claude::transcript::locate_in(&projects, now, "abc");
    assert_eq!(path, kept);
    let mut conversation = crate::hooks::ConversationFile::new(projects.clone(), "abc.jsonl".into());
    assert!(conversation.adopt(&path));
    let mut origin = Origin { token: crate::hooks::mint_token(), transcript_root: derived.parent().unwrap().to_path_buf(), conversation: Some(conversation) };
    let frame = |event: &str, path: &Path| HookFrame { tab: TAB.into(), session: SESSION.into(), token: String::new(), event: event.into(), payload: json!({ "transcript_path": path.to_str().unwrap() }) };

    assert_eq!(origin.transcript(&frame("Stop", &kept)), Some(kept.as_path()));
    for cleared in [kept.with_file_name("new.jsonl"), derived.with_file_name("new.jsonl")] {
        assert_eq!(origin.transcript(&frame("SessionStart", &cleared)), Some(cleared.as_path()), "{}", cleared.display());
    }
}

/// A slash command typed in the terminal reads as it was typed, once; what
/// it printed is not a message. One the app typed for itself (the model
/// picker's `/model`) is nobody's message at all.
fn a_slash_command_is_shown_as_typed_and_the_app_s_own_is_not_shown() {
    let rig = Rig::of(CliKind::Claude, "");
    let record = |content: &str| {
        format!(
            r#"{{"parentUuid":"a","isSidechain":false,"type":"user","uuid":"c-{}","userType":"external","cwd":"/w","sessionId":"s","message":{{"role":"user","content":"{content}"}}}}
"#,
            content.len()
        )
    };
    let model = |args: &str| record(&format!(r"<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>{args}</command-args>"));
    let printed = record("<local-command-stdout>Set model to opus</local-command-stdout>");

    rig.append(&model("opus"));
    rig.append(&printed);
    assert_eq!(rig.told(), ["user: /model opus"]);

    // Sent from the composer, the CLI's record is the composer's message.
    rig.hook("Stop", json!({}));
    rig.compose("/model sonnet", 0);
    rig.append(&model("sonnet"));
    rig.append(&printed);
    assert_eq!(rig.told()[1..], ["end", "user: /model sonnet"]);

    // Typed by the app when the reader picks a model: recorded by the CLI
    // with or without the argument, and drawn in neither case.
    for recorded in ["haiku", ""] {
        if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine {
            rig.manager.type_command(p, &rig.rt, "/model haiku".into(), None);
        }
        rig.append(&model(recorded));
        rig.append(&printed);
    }
    assert_eq!(rig.told().len(), 3, "{:?}", rig.told());
}

impl Rig {
    /// Put the open turn's start `by` further back, as if that long had passed.
    fn turn_began_earlier(&self, by: Duration) {
        let mut rt = self.rt.lock().unwrap();
        rt.turn_started_at = Some(rt.turn_started_at.expect("a turn is open") - by);
    }

    /// How long the last turn to end was said to have taken.
    fn last_turn_took(&self) -> Duration {
        let ms = self.events().iter().rev().find_map(|e| match &e.payload {
            Payload::TurnCompleted { duration_ms, .. } => Some(duration_ms.expect("a turn with a start has a duration")),
            _ => None,
        });
        Duration::from_millis(ms.expect("a turn ended"))
    }
}

/// Found in a cloud acceptance pass: a driver sent `/help` from the composer,
/// which the CLI answers on its own screen with no prompt record and no
/// `Stop`, so the turn it opened stayed open. A one-second prompt typed into
/// the terminal minutes later then said "Worked for 5m 27s": its hook and its
/// record found a turn open and kept that turn's start.
fn a_prompt_after_a_command_that_never_ends_counts_its_own_time() {
    const LONG_AGO: Duration = Duration::from_secs(5 * 60);
    for kind in BOTH {
        for record_first in [false, true] {
            let case = format!("{kind:?}, {}", if record_first { "the record and then the hook" } else { "the hook and then the record" });
            let rig = Rig::of(kind, "");
            assert!(!rig.compose("/help", 0), "{case}");
            assert!(rig.turn_open(), "{case}");
            rig.turn_began_earlier(LONG_AGO);

            if record_first {
                rig.append(&rig.cli().prompt("typed in the terminal"));
                rig.hook("UserPromptSubmit", json!({ "prompt": "typed in the terminal" }));
            } else {
                rig.cli_takes("typed in the terminal");
            }
            rig.cli_replies("done");
            assert!(rig.last_turn_took() < LONG_AGO, "{case}: {:?}", rig.last_turn_took());

            // From the composer, it is a prompt of its own, not one queued
            // behind a turn that is not running.
            rig.compose("/help", 0);
            rig.turn_began_earlier(LONG_AGO);
            assert!(!rig.compose("from the composer", 0), "{case}");
            rig.cli_takes("from the composer");
            rig.cli_replies("done again");
            assert!(rig.last_turn_took() < LONG_AGO, "{case}: {:?}", rig.last_turn_took());
        }
    }
}

/// What the fix must leave alone: a turn that is working keeps its start
/// through its own hooks and through a prompt typed into it mid-turn.
fn a_running_turn_keeps_its_start_through_its_hooks_and_a_mid_turn_prompt() {
    const LONG_AGO: Duration = Duration::from_secs(5 * 60);
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        rig.cli_takes("start");
        rig.turn_began_earlier(LONG_AGO);
        // Codex asks the reader about every tool at `PreToolUse`.
        let tool_hook = if kind == CliKind::Claude { "PreToolUse" } else { "PostToolUse" };
        rig.hook(tool_hook, json!({ "tool_name": "Bash", "tool_input": { "command": "ls" }, "tool_use_id": "t1" }));
        rig.hook("PostToolUse", json!({ "tool_name": "Bash", "tool_input": { "command": "ls" }, "tool_use_id": "t1" }));
        rig.append(&rig.cli().steer("and one more thing"));
        rig.cli_replies("both");
        assert!(rig.last_turn_took() >= LONG_AGO, "{kind:?}: {:?}", rig.last_turn_took());

        // A command that does work of its own is a turn like any other.
        assert!(!rig.compose("/review the last commit", 0));
        rig.turn_began_earlier(LONG_AGO);
        rig.hook("UserPromptSubmit", json!({ "prompt": "/review the last commit" }));
        rig.hook(tool_hook, json!({ "tool_name": "Bash", "tool_input": { "command": "git show" }, "tool_use_id": "t2" }));
        rig.append(&rig.cli().steer("look at the tests too"));
        rig.cli_replies("reviewed");
        assert!(rig.last_turn_took() >= LONG_AGO, "{kind:?}: {:?}", rig.last_turn_took());
    }
}

/// Escape, from the chat and from the agent's own terminal (#427): the same
/// rig and the same two CLIs, and a headless tab beside them.
#[path = "session_interrupt_tests.rs"]
mod interrupts;

/// Turns the agent starts itself, and a message sent while one runs (#540).
#[path = "session_self_started_tests.rs"]
mod self_started;

/// A drained read belongs to its launch, not to the tab slot that survives it.
fn drained_old_launch_cannot_settle_successor() {
    use std::io::Write;
    for replace in [false, true] {
        let rig = Rig::of(CliKind::Codex, "");
        rig.compose("old turn", 0);
        rig.cli_takes("old turn");
        let captured = include_str!("harness/codex/fixtures/queued_escape.jsonl").lines().nth(2).unwrap();
        std::fs::OpenOptions::new().append(true).open(&rig.transcript).unwrap().write_all(format!("{captured}\n").as_bytes()).unwrap();
        let (drained_tx, drained_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let manager = rig.manager.clone();
        let rt = rig.rt.clone();
        let tail = rig.tail.clone();
        let reader = std::thread::spawn(move || manager.pump_read_from(&rt, &tail, || {
            let records = tail.drain_records();
            drained_tx.send(()).unwrap();
            resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            records
        }));
        drained_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        if replace {
            let mut rt = rig.rt.lock().unwrap();
            let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
            p.tail = Arc::new(tui::Tail::unknown(codex::rollout::decode_line).marking(codex::rollout::decode_marked));
            p.generation += 1;
            p.origin.token = crate::hooks::mint_token();
            p.echoed.clear();
            p.turn_tail = Default::default();
            p.turn_tail.opened();
            rt.turn_open = false;
            rt.open_turn();
        }
        let receipt = rig.compose_confirmed("successor receipt");
        rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::PermissionRequested {
            cwd: None,
            request_id: "successor-approval".into(), tool_use_id: "successor-tool".into(), tool_name: "Bash".into(),
            input: json!({"command":"ls"}), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
        }, None);
        let before = {
            let mut rt = rig.rt.lock().unwrap();
            rt.last_activity = Instant::now() - Duration::from_secs(300);
            rt.stalled_at = Some(rt.last_activity);
            (rt.last_activity, rt.stalled_at, rt.seq)
        };
        resume_tx.send(()).unwrap();
        reader.join().unwrap();
        let rt = rig.rt.lock().unwrap();
        assert_eq!(rt.turn_open, replace, "same-launch abort closes; old-launch abort must not");
        assert_eq!(rt.pending.contains_key("successor-approval"), replace);
        if replace {
            assert_eq!((rt.last_activity, rt.stalled_at, rt.seq), before);
            assert_eq!(rt.status, TabStatus::Waiting);
            assert!(matches!(receipt.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty)));
            assert!(matches!(&rt.engine, Engine::Cli(p) if p.codex_interrupt_hooks_owed == 0));
        }
    }
}

/// Authentication before a wait does not authorize mutation after replacement.
fn old_hooks_cannot_mutate_successor_after_pump() {
    for event in ["Interrupt", "Stop", "SessionEnd", "Notification", "SessionStart", "PermissionRequest"] {
        for replace in [false, true] {
            let rig = Rig::of(CliKind::Codex, "");
            rig.compose("active turn", 0);
            rig.cli_takes("active turn");
            let input = json!({"command":"ls", "workdir":"/workspace/app"});
            let frame = HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: event.into(),
                payload: json!({"notification_type":"permission_prompt", "tool_name":"Bash", "tool_input":input, "last_assistant_message": if event == "Stop" { Some("old reply") } else { None }}) };
            let (paused_tx, paused_rx) = std::sync::mpsc::channel();
            let (resume_tx, resume_rx) = std::sync::mpsc::channel();
            let manager = rig.manager.clone();
            let worker = std::thread::spawn(move || manager.on_hook_pumping(frame, |rt, tail| {
                manager.pump(rt, tail);
                paused_tx.send(()).unwrap();
                resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            }));
            paused_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            let ready = Arc::new(tui::Ready::new(true));
            {
                let mut rt = rig.rt.lock().unwrap();
                let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
                if replace {
                    p.tail = Arc::new(tui::Tail::unknown(codex::rollout::decode_line));
                    p.generation += 1;
                    p.origin.token = crate::hooks::mint_token();
                }
                p.ready = ready.clone();
            }
            let receipt = rig.compose_confirmed("still awaiting acceptance");
            rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::PermissionRequested {
                cwd: None,
                request_id: "retained".into(), tool_use_id: "tool".into(), tool_name: "Bash".into(),
                input: json!({"command":"ls"}), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
            }, None);
            // Notification must not turn a successor from Working to Waiting.
            if event == "Notification" { rig.rt.lock().unwrap().status = TabStatus::InProgress; }
            let before = {
                let rt = rig.rt.lock().unwrap();
                (rt.last_activity, rt.status, rt.seq)
            };
            resume_tx.send(()).unwrap();
            if event == "PermissionRequest" && !replace {
                // The launch that asked is still the tab's: its hook asks on a card of its own.
                rig.manager.respond_permission(SESSION, TAB, &new_card(&rig, "retained"), "allow").unwrap();
            }
            let reply = worker.join().unwrap();
            if replace {
                let rt = rig.rt.lock().unwrap();
                assert!(rt.turn_open, "{event}");
                assert!(rt.pending.contains_key("retained"), "{event}");
                assert_eq!((rt.last_activity, rt.status, rt.seq), before, "{event}");
                assert!(matches!(receipt.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty)), "{event}");
                assert!(rig.observer.completed.lock().unwrap().is_empty(), "{event}");
                assert_ne!(reply, reply_for(CliKind::Codex, "PermissionRequest", Decision::Allow));
            } else {
                match event {
                    "Stop" | "Interrupt" | "SessionEnd" => assert!(!rig.turn_open(), "{event}"),
                    "Notification" => assert_eq!(rig.status(), TabStatus::Waiting),
                    "PermissionRequest" => assert_eq!(reply, reply_for(CliKind::Codex, "PermissionRequest", Decision::Allow)),
                    _ => {}
                }
            }
            if event == "SessionStart" {
                std::thread::sleep(tui::READY_SETTLE + Duration::from_millis(1));
                assert_eq!(ready.settled(), !replace);
            }
        }
    }
}

fn delayed_provider_id_persistence_belongs_to_its_launch() {
    for replace in [false, true] {
        let rig = Rig::of(CliKind::Codex, "");
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(), "title":"test",
            "created":index::now(), "modified":index::now(),
            "tabs":[{"id":TAB,"harness":"codex","providerSessionId":"successor-id","created":index::now(),"modified":index::now()}]
        })).unwrap();
        index::save(&[entry]).unwrap();
        let (paused_tx, paused_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let rt = rig.rt.clone();
        let tail = rig.tail.clone();
        let worker = std::thread::spawn(move || {
            paused_tx.send(()).unwrap();
            resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            SessionManager::persist_provider_session(&rt, &tail, "old-id".into());
        });
        paused_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        if replace {
            let mut rt = rig.rt.lock().unwrap();
            let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
            p.tail = Arc::new(tui::Tail::unknown(codex::rollout::decode_line));
            p.generation += 1;
            p.origin.token = crate::hooks::mint_token();
        }
        resume_tx.send(()).unwrap();
        worker.join().unwrap();
        assert_eq!(index::get(SESSION).unwrap().tab(TAB).unwrap().provider_session_id.as_deref(), Some(if replace {"successor-id"} else {"old-id"}));
    }
}

fn stale_stop_reply_cannot_fabricate_successor_output() {
    let rig = Rig::of(CliKind::Codex, "");
    rig.compose("successor", 0);
    {
        let mut rt = rig.rt.lock().unwrap();
        let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
        p.tail = Arc::new(tui::Tail::unknown(codex::rollout::decode_line));
    }
    let before = rig.events();
    rig.manager.settle_reply(&rig.rt, &rig.tail, Some("old hook reply"));
    assert_eq!(rig.events(), before);
    assert!(rig.turn_open());
}

/// The card a hook files after `known`, once it has filed it.
fn new_card(rig: &Rig, known: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(card) = rig.rt.lock().unwrap().pending.keys().find(|id| *id != known).cloned() { return card; }
        assert!(Instant::now() < deadline, "the hook must file a card");
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// A permission hook that waited while its launch was replaced asks for
/// nothing in the successor: no card is filed for it, and it is not allowed.
fn a_delayed_permission_hook_asks_only_for_its_own_launch() {
    for replace in [false, true] {
        let rig = Rig::of(CliKind::Codex, "");
        let input = json!({"command":"ls", "workdir":"/workspace/app"});
        let frame = HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PermissionRequest".into(),
            payload: json!({"tool_name":"Bash","tool_input":input}) };
        let (paused_tx, paused_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let manager = rig.manager.clone();
        let rt = rig.rt.clone();
        let worker = std::thread::spawn(move || {
            paused_tx.send(()).unwrap();
            resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            manager.ask_permission(&rt, &frame, CliKind::Codex)
        });
        paused_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        {
            let mut rt = rig.rt.lock().unwrap();
            let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
            if replace {
                p.tail = Arc::new(tui::Tail::unknown(codex::rollout::decode_line));
                p.generation += 1;
                p.origin.token = crate::hooks::mint_token();
            }
        }
        resume_tx.send(()).unwrap();
        if !replace {
            rig.manager.respond_permission(SESSION, TAB, &new_card(&rig, ""), "allow").unwrap();
        }
        let reply = worker.join().unwrap();
        assert_eq!(reply == reply_for(CliKind::Codex, "PermissionRequest", Decision::Allow), !replace);
        assert!(rig.rt.lock().unwrap().pending.is_empty());
    }
}

/// The former worker captured only tab ids; resolving them after dispatch
/// selected and stopped the replacement instead of the launch that requested it.
fn restart_dispatch_is_bound_to_the_original_launch() {
    for (replace, fenced) in [(false, true), (true, false), (true, true)] {
        let rig = Rig::on(CliKind::Codex, "", None);
        let spec = || pty::PaneSpec { cwd: rig._dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 300"), env: &[] };
        rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, spec()).unwrap();
        let (paused_tx, paused_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let manager = rig.manager.clone();
        let rt = rig.rt.clone();
        let expected = rig.tail.clone();
        let worker = std::thread::spawn(move || {
            paused_tx.send(()).unwrap();
            resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            if !fenced {
                // Actual old worker dispatch: resolve the tab by ids at execution.
                // Stopping below prevents this control from launching a real CLI.
                assert!(manager.restart_for_settings(SESSION, TAB).is_err());
                return false;
            }
            let Some(work) = manager.begin_restart_launch(&rt, &expected).unwrap() else { return false };
            let exited = work.process.as_ref().is_none_or(|process| process.wait(RESTART_WAIT));
            let guard = manager.claim_restart_completion(&rt, &work, exited).unwrap();
            let claimed = guard.is_some();
            drop(guard);
            claimed
        });
        paused_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        if replace {
            let mut rt = rig.rt.lock().unwrap();
            let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
            p.tail = Arc::new(tui::Tail::unknown(codex::rollout::decode_line));
            p.generation += 1;
            p.origin.token = crate::hooks::mint_token();
            // This is a real replacement process in the same pane slot.
            rig.manager.terminals.respawn(rig.manager.sink.clone(), &rig.pane, spec()).unwrap();
            rt.stopping = !fenced;
        }
        let successor_pid = rig.manager.terminals.pid(&rig.pane).unwrap();
        resume_tx.send(()).unwrap();
        let claimed = worker.join().unwrap();
        let survived = rig.manager.terminals.is_running(&rig.pane);
        let still_cli = matches!(rig.rt.lock().unwrap().engine, Engine::Cli(_));
        // Clean up before assertions, including the discriminating old-order case.
        rig.manager.terminals.kill_and_wait(&rig.pane, RESTART_WAIT);
        rig.manager.terminals.stop_owned_groups(RESTART_WAIT);
        assert_eq!(claimed, !replace);
        assert_eq!(survived, replace && fenced, "old tab-id dispatch stops the successor pid {successor_pid}");
        assert_eq!(still_cli, replace && fenced);
    }
}

fn restart_completion_cannot_take_a_replaced_or_cancelled_slot() {
    for replacement in ["none", "engine", "stop", "pane", "claim"] {
        let rig = Rig::on(CliKind::Codex, "", None);
        let spec = || pty::PaneSpec { cwd: rig._dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 300"), env: &[] };
        rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, spec()).unwrap();
        let work = rig.manager.begin_restart_launch(&rig.rt, &rig.tail).unwrap().unwrap();
        assert!(rig.manager.has_background_work(), "a pending restart prevents idle exit");
        let (waited_tx, waited_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let manager = rig.manager.clone();
        let rt = rig.rt.clone();
        let worker = std::thread::spawn(move || {
            let exited = work.process.as_ref().is_none_or(|process| process.wait(RESTART_WAIT));
            assert!(exited);
            waited_tx.send(()).unwrap();
            resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            let guard = manager.claim_restart_completion(&rt, &work, exited).unwrap();
            let claimed = guard.is_some();
            drop(guard);
            claimed
        });
        waited_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(rig.rt.try_lock().is_ok(), "process waits must release runtime");
        {
            let mut rt = rig.rt.lock().unwrap();
            match replacement {
                "engine" => {
                    rt.engine = Engine::OpenCode(opencode::OpenCode::new(1, "/unused", None, None, "manual"));
                    rt.open_turn();
                    rig.manager.apply(&mut rt, Payload::PermissionRequested {
                        cwd: None,
                        request_id: "successor".into(), tool_use_id: "tool".into(), tool_name: "Bash".into(),
                        input: json!({"command":"ls"}), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
                    }, None);
                }
                "stop" => { rig.manager.release_cli(&mut rt); }
                "claim" => { rt.restart_claim = Some(Arc::new(tui::Tail::unknown(codex::rollout::decode_line))); }
                "pane" => { rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, spec()).unwrap(); }
                _ => {}
            }
        }
        let before = rig.events();
        resume_tx.send(()).unwrap();
        let claimed = worker.join().unwrap();
        let successor_running = rig.manager.terminals.is_running(&rig.pane);
        rig.manager.terminals.kill_and_wait(&rig.pane, RESTART_WAIT);
        rig.manager.terminals.stop_owned_groups(RESTART_WAIT);
        assert_eq!(claimed, replacement == "none", "{replacement}");
        assert_eq!(rig.events(), before, "{replacement}: finishing old work must not publish into a successor");
        if replacement == "engine" {
            let rt = rig.rt.lock().unwrap();
            assert!(rt.turn_open && rt.pending.contains_key("successor"));
            assert_eq!(rt.status, TabStatus::Waiting);
        }
        if replacement == "pane" { assert!(successor_running); }
    }
}

fn delayed_idle_restart_defers_to_new_work_on_the_same_launch() {
    for (state, fenced) in [("idle", true), ("turn", false), ("turn", true), ("cancelled", true), ("stop", true)] {
        let rig = Rig::on(CliKind::Codex, "", Some("low"));
        // Restart admission reads the pending edit and its provenance from
        // the saved tab. A runtime flag alone is no longer pending work.
        index::update_tab(SESSION, TAB, |tab| {
            tab.requested_effort = Some("high".into());
            Ok(())
        }).unwrap();
        let spec = pty::PaneSpec { cwd: rig._dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 300"), env: &[] };
        rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, spec).unwrap();
        if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine { p.restart_when_idle = true; }
        let (paused_tx, paused_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let (manager, rt, tail) = (rig.manager.clone(), rig.rt.clone(), rig.tail.clone());
        let worker = std::thread::spawn(move || {
            paused_tx.send(()).unwrap();
            resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            // The old worker validated only tail identity, even if this same
            // launch had since accepted a new turn. Keep that actual path as
            // a discriminating control, stopping before real CLI startup.
            let work = if fenced { manager.begin_idle_restart_launch(&rt, &tail) }
                else { manager.begin_restart_launch(&rt, &tail).unwrap() };
            if let Some(work) = work {
                assert!(work.process.as_ref().is_none_or(|process| process.wait(RESTART_WAIT)));
                true
            } else { false }
        });
        paused_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let receipt = if state == "turn" {
            let receipt = rig.compose_confirmed("new work on the same launch");
            rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::PermissionRequested {
                cwd: None,
                request_id: "same-launch-approval".into(), tool_use_id: "tool".into(), tool_name: "Bash".into(),
                input: json!({"command":"ls"}), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
            }, None);
            Some(receipt)
        } else { None };
        {
            let mut rt = rig.rt.lock().unwrap();
            if state == "cancelled" {
                if let Engine::Cli(p) = &mut rt.engine { p.restart_when_idle = false; }
            }
            if state == "stop" { rt.stopping = true; }
        }
        let before = rig.events();
        resume_tx.send(()).unwrap();
        let reserved = worker.join().unwrap();
        let survived = rig.manager.terminals.is_running(&rig.pane);
        let (open, pending, due) = {
            let rt = rig.rt.lock().unwrap();
            (rt.turn_open, rt.pending.contains_key("same-launch-approval"),
                matches!(&rt.engine, Engine::Cli(p) if p.restart_when_idle))
        };
        rig.manager.terminals.kill_and_wait(&rig.pane, RESTART_WAIT);
        rig.manager.terminals.stop_owned_groups(RESTART_WAIT);
        assert_eq!(reserved, state == "idle" || !fenced, "{state}/{fenced}");
        assert_eq!(survived, !reserved, "{state}/{fenced}");
        if !reserved { assert_eq!(rig.events(), before); }
        if state == "turn" {
            assert_eq!(open, fenced);
            assert_eq!(pending, fenced);
            assert_eq!(due, fenced, "deferred settings remain due for the next idle boundary");
            if fenced {
                assert!(matches!(receipt.unwrap().try_recv(), Err(std::sync::mpsc::TryRecvError::Empty)));
                // When that new turn finishes, the same pending restart can
                // reserve the slot; deferral must not silently cancel it.
                rig.rt.lock().unwrap().turn_open = false;
                assert!(rig.manager.begin_idle_restart_launch(&rig.rt, &rig.tail).is_some());
            }
        }
    }
}

fn failed_restart_wait_blocks_only_its_unchanged_claim() {
    for replaced in [false, true] {
        let rig = Rig::of(CliKind::Codex, "");
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
            "title": "restart failure", "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": "codex", "created": index::now() }]
        })).unwrap();
        index::save(&[entry]).unwrap();
        let work = rig.manager.begin_restart_launch(&rig.rt, &rig.tail).unwrap().unwrap();
        let successor = Arc::new(tui::Tail::unknown(codex::rollout::decode_line));
        if replaced {
            let mut rt = rig.rt.lock().unwrap();
            rt.restart_claim = Some(successor.clone());
            rt.engine = Engine::OpenCode(opencode::OpenCode::new(1, "/unused", None, None, "manual"));
            rt.open_turn();
            rig.manager.apply(&mut rt, Payload::PermissionRequested {
                cwd: None,
                request_id: "successor".into(), tool_use_id: "tool".into(), tool_name: "Bash".into(),
                input: json!({"command":"ls"}), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
            }, None);
        }
        let before = rig.events();
        // Deliberately supply a failed exit confirmation, independently of
        // OS timing: the continuation must never turn that into a new launch.
        let refused = match rig.manager.claim_restart_completion(&rig.rt, &work, false) {
            Ok(None) => false,
            Ok(Some(_)) => panic!("an unconfirmed process exit must never grant startup"),
            Err(error) => { assert!(error.to_string().contains("exit could not be confirmed")); true }
        };
        assert_eq!(refused, !replaced);
        {
            let rt = rig.rt.lock().unwrap();
            if replaced {
                assert!(!rt.stopping && rt.turn_open && rt.pending.contains_key("successor"));
                assert!(rt.recovery.is_none());
                assert!(rt.restart_claim.as_ref().is_some_and(|claim| Arc::ptr_eq(claim, &successor)));
            } else {
                assert!(rt.stopping && matches!(rt.engine, Engine::None));
                assert_eq!(rt.recovery, Some(RecoveryKind::Disconnected));
                assert_eq!(rt.status, TabStatus::Waiting);
                assert!(rt.restart_claim.is_none());
            }
        }
        if replaced { assert_eq!(rig.events(), before); }
        if !replaced {
            let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: None, mobile: None, agent: "must not start".into(), display: "must not start".into(), author: None, shared_connection: None };
            let error = rig.manager.send_impl(SESSION, TAB, prompt, vec![], None).expect_err("failed shutdown refuses new work");
            assert!(error.to_string().contains("Stop has not confirmed local process exit"), "unexpected internal refusal: {error:#}");
            assert_eq!(rig.rt.lock().unwrap().recovery, Some(RecoveryKind::Disconnected));
            // The public adapter deliberately normalizes internal failures.
            // Check its existing contract separately, without expecting the
            // internal guard's text to pass through that boundary unchanged.
            let public = rig.manager.send(SESSION, TAB, "must not start".into(), vec![]).expect_err("public send also refuses new work");
            assert_eq!(public.to_string(), RecoveryKind::Failed.message(), "unexpected public refusal: {public:#}");
            assert!(!rig.manager.terminals.is_running(&rig.pane));
            assert!(rig.rt.lock().unwrap().stopping);
            assert!(!rig.events().iter().any(|event| matches!(&event.payload, Payload::UserMessage { text, .. } if text == "must not start")));
        }
    }
}

// ---- #722: a queued message spliced into the prompt Claude Code put back in its input box

/// The incident's two messages, as sent.
const DROPPED: &str = "so I want you to understand this scenario and create a proper issue with expected behavior";
const QUEUED: &str = "and same is happening when I am clicking any of the old sessions related that toolquant.";

/// A message sent while the first waits on the input box.
#[cfg(unix)]
const LATER: &str = "and run the linter after that";

/// A prompt as Claude Code 2.1.316 records it: chained to the record before
/// it by `parentUuid` (cut down from a pty recording of the incident).
fn recorded(uuid: &str, parent: &str, text: &str) -> String {
    let content = serde_json::to_string(text).unwrap();
    format!(
        r#"{{"parentUuid":"{parent}","isSidechain":false,"type":"user","message":{{"role":"user","content":{content}}},"uuid":"{uuid}","timestamp":"2026-11-01T19:47:51.463Z","origin":{{"kind":"human"}},"promptSource":"typed","turnOrigin":"human","userType":"external","cwd":"/w","sessionId":"s","version":"2.1.316"}}
"#
    )
}

/// The agent's reply to the record `parent`.
fn answered(uuid: &str, parent: &str, text: &str) -> String {
    format!(
        r#"{{"parentUuid":"{parent}","isSidechain":false,"type":"assistant","uuid":"{uuid}","cwd":"/w","sessionId":"s","message":{{"id":"m-{uuid}","role":"assistant","content":[{{"type":"text","text":"{text}"}}]}}}}
"#
    )
}

impl Rig {
    /// What the chat was told, the marks on its messages included.
    fn said(&self) -> Vec<String> {
        let events = self.events();
        let text = |seq: u64| {
            events.iter().find(|e| e.seq == seq).and_then(|e| match &e.payload {
                Payload::UserMessage { text, .. } => Some(text.clone()),
                _ => None,
            }).unwrap_or_else(|| format!("no message at {seq}"))
        };
        events
            .iter()
            .filter_map(|e| match &e.payload {
                Payload::UserMessage { text, queued: false, .. } => Some(format!("user: {text}")),
                Payload::UserMessage { text, queued: true, .. } => Some(format!("queued: {text}")),
                Payload::PromptReplaced { prompt_seq } => Some(format!("replaced: {}", text(*prompt_seq))),
                Payload::PromptChanged { prompt_seq, text: received } => Some(format!("changed: {} -> {received}", text(*prompt_seq))),
                Payload::PromptAbsorbed { prompt_seq } => Some(format!("taken: {}", text(*prompt_seq))),
                Payload::TurnStarted { prompt_seq: Some(seq), .. } => Some(format!("turn for: {}", text(*seq))),
                Payload::InputOccupied { prompt_seq, occupied, .. } => Some(format!("{} {}", if *occupied { "waiting:" } else { "typed:" }, text(*prompt_seq))),
                Payload::PromptJoined { prompt_seq, into_seq } => Some(format!("joined: {} -> {}", text(*prompt_seq), text(*into_seq))),
                Payload::PromptWithdrawn { prompt_seq, .. } => Some(format!("withdrawn: {}", text(*prompt_seq))),
                Payload::AssistantText { text, .. } => Some(format!("reply: {text}")),
                _ => None,
            })
            .collect()
    }

    /// The reader's message `text`, sent from the composer, typed and taken
    /// by Claude Code as the record `uuid` that follows `parent`.
    fn delivered(&self, text: &str, uuid: &str, parent: &str) -> u64 {
        assert!(!self.compose(text, 0), "sent while idle");
        self.submitted();
        let seq = self.awaited();
        self.hook("UserPromptSubmit", json!({ "prompt": text }));
        self.append(&recorded(uuid, parent, text));
        assert!(!self.delivery_pending());
        seq
    }
}

/// Test 1 of #722, against a real pane drawing what Claude Code 2.1.316
/// drew: a prompt put back in its input box, wrapped over three rows, after
/// its turn was dropped before any reply. The app used to type Ctrl+U, the
/// queued message and Enter into it: Ctrl+U took the last row only, and the
/// Enter sent the rest of the dropped prompt with the message glued on.
///
/// Now nothing is typed while the box holds anything, and the chat says why.
/// The program in the pane watches for a keystroke until the chat has said
/// the message is waiting; then, as the reader sending what is in the box
/// from the terminal would, it draws the box empty, and only then may the
/// message go in, with no Ctrl+U before it. Nothing in it is timed. A
/// second message sent meanwhile waits behind the first, is said to, and
/// follows it.
#[cfg(unix)]
#[test]
fn a_queued_message_is_never_typed_into_a_prompt_put_back_in_the_input_box() {
    let rig = Rig::of(CliKind::Claude, "");
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/claude/fixtures");
    let told = rig._dir.path().join("told-it-is-waiting");
    rig.run_in_pane_sized(
        &format!(
            r#"stty raw -echo
printf '\033]0;CLI-IS-UP\007'
cat '{restored}'
printf '\033]0;RESTORED\007'
stty min 0 time 1
while :; do
  early=$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')
  if [ -n "$early" ]; then printf '\033]0;TYPED-INTO-RESTORED\007'; sleep 600; fi
  if [ -e '{told}' ]; then break; fi
done
printf '\033[2J\033[H'
cat '{emptied}'
printf '\033]0;BOX-EMPTIED\007'
stty min 1 time 0
got=''
while :; do
  got="$got$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')"
  case "$got" in *'[201~'*'[201~'*'\r'*) break ;; esac
done
case "$got" in *025*) printf '\033]0;CLEARED-A-ROW\007' ;; *) printf '\033]0;PROMPT-SUBMITTED\007' ;; esac
sleep 600
"#,
            restored = fixtures.join("composer_restored.bin").display(),
            emptied = fixtures.join("composer_working.bin").display(),
            told = told.display(),
        ),
        110,
        40,
    );
    rig.pane_says(&["RESTORED"]);
    // A turn is open: the reader's next message is queued behind it.
    rig.delivered(DROPPED, "p1", "a0");
    assert!(rig.compose(QUEUED, 0), "sent behind the running turn");
    let seq = rig.queued_seq(QUEUED);
    let ready = match &rig.rt.lock().unwrap().engine {
        Engine::Cli(cli) => cli.ready.clone(),
        _ => unreachable!(),
    };
    ready.mark();
    rig.manager.type_prompt(&rig.rt, &rig.pane, QUEUED.into(), vec![], PromptDelivery { collaboration: None, mobile: None, ready: Some(ready.clone()), seq: Some(seq), queued: true, receipt: None, shared: None, stops: 0, ..Default::default() });

    // The chat says the message is waiting, and why.
    rig.chat_says(&format!("waiting: {QUEUED}"));
    assert!(!rig.pane_has_said("TYPED-INTO-RESTORED"), "nothing is typed into a box that holds a prompt");
    // One sent meanwhile waits behind it, and is said to at once.
    assert!(rig.compose(LATER, 0));
    assert!(rig.said().ends_with(&[format!("queued: {LATER}"), format!("waiting: {LATER}")]), "{:?}", rig.said());
    let later = rig.queued_seq(LATER);
    rig.manager.type_prompt(&rig.rt, &rig.pane, LATER.into(), vec![], PromptDelivery { collaboration: None, mobile: None, ready: Some(ready.clone()), seq: Some(later), queued: true, receipt: None, shared: None, stops: 0, ..Default::default() });
    std::fs::write(&told, b"").unwrap();
    assert_eq!(rig.pane_says(&["BOX-EMPTIED", "TYPED-INTO-RESTORED"]), "BOX-EMPTIED", "nothing is typed into a box that holds a prompt");
    assert_eq!(rig.pane_says(&["PROMPT-SUBMITTED", "CLEARED-A-ROW"]), "PROMPT-SUBMITTED", "an empty box needs no Ctrl+U");
    rig.typed();
    let (stages, file) = rig.delivery_stages();
    assert_eq!(stages, ["accepted", "ready", "input_occupied", "body_written", "submit_written", "ready", "body_written", "submit_written"], "{file}");
    assert!(file.contains(r#""input":"cleared""#) && file.contains(r#""input":"empty""#), "{file}");
    assert!(!file.contains("scenario") && !file.contains("toolquant") && !file.contains("lint"), "the diagnostics hold no prompt text: {file}");
    assert_eq!(
        rig.said(),
        [
            format!("user: {DROPPED}"),
            format!("queued: {QUEUED}"),
            format!("waiting: {QUEUED}"),
            format!("queued: {LATER}"),
            format!("waiting: {LATER}"),
            format!("typed: {QUEUED}"),
            format!("typed: {LATER}"),
        ]
    );
}

/// PRO-462, against a real pane drawing what Codex 0.169.0 drew: resumed in
/// a folder other than the one its session last recorded, it asks at
/// start-up which working directory to use, a list of choices drawn where
/// its input box goes. The message that resumed the tab is not typed into
/// that question, where its Enter would pick the selected option, and the
/// chat says the agent is asking something rather than that its box has text
/// in it. Once the question is answered in the terminal, the message goes in
/// without anything more from the reader.
#[cfg(unix)]
#[test]
fn a_message_held_up_by_codexs_own_question_says_so_and_goes_in_once_it_is_answered() {
    let rig = Rig::of(CliKind::Codex, "");
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/codex/fixtures");
    let answered = rig._dir.path().join("answered");
    rig.run_in_pane_sized(
        &format!(
            r#"stty raw -echo
printf '\033]0;CLI-IS-UP\007'
cat '{question}'
printf '\033]0;ASKED\007'
stty min 0 time 1
while :; do
  early=$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')
  if [ -n "$early" ]; then printf '\033]0;TYPED-INTO-QUESTION\007'; sleep 600; fi
  if [ -e '{answered}' ]; then break; fi
done
printf '\033[2J\033[H'
cat '{idle}'
printf '\033]0;ANSWERED\007'
stty min 1 time 0
got=''
while :; do
  got="$got$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')"
  case "$got" in *'[201~'*'\r'*) break ;; esac
done
printf '\033]0;PROMPT-SUBMITTED\007'
sleep 600
"#,
            question = fixtures.join("resume_cwd_question.bin").display(),
            idle = fixtures.join("composer_idle.bin").display(),
            answered = answered.display(),
        ),
        300,
        40,
    );
    rig.pane_says(&["ASKED"]);
    assert!(!rig.compose("hello", 0), "sent while idle");
    let seq = rig.type_composed("hello");
    rig.chat_says("waiting: hello");
    let choices = |events: Vec<AgentEvent>| events.into_iter().filter_map(|e| match e.payload {
        Payload::InputOccupied { prompt_seq, occupied: true, choice } if prompt_seq == seq => Some(choice),
        _ => None,
    }).collect::<Vec<_>>();
    assert_eq!(choices(rig.events()), [true], "said to wait on a question, not on text in the box");
    assert!(!rig.pane_has_said("TYPED-INTO-QUESTION"), "nothing is typed into the question");

    std::fs::write(&answered, b"").unwrap();
    assert_eq!(rig.pane_says(&["PROMPT-SUBMITTED", "TYPED-INTO-QUESTION"]), "PROMPT-SUBMITTED", "the message goes in once the question is answered");
    rig.typed();
    rig.chat_says("typed: hello");
}

/// A session that a bot or another agent started has nobody at its terminal.
/// Recorded from codex-cli 0.180.0: in a new folder it asks whether to trust
/// it, before it takes the first message.
///
/// The message is kept, the chat shows the question in its own words, whoever
/// started the session is told once, and no key is typed. Resume says what is
/// in the way instead of running into it again. Once a person has answered in
/// the chat, the message goes in by itself.
#[cfg(unix)]
#[test]
fn a_message_held_at_codexs_folder_question_goes_in_by_itself_once_a_person_has_answered() {
    struct ResetTimeout;
    impl Drop for ResetTimeout {
        fn drop(&mut self) {
            INPUT_OCCUPIED_TIMEOUT_FOR_TESTS.store(u64::MAX, std::sync::atomic::Ordering::SeqCst);
        }
    }
    let rig = Rig::of(CliKind::Codex, "");
    // Only now: the rig is what keeps the other tests that set it waiting.
    INPUT_OCCUPIED_TIMEOUT_FOR_TESTS.store(1_500, std::sync::atomic::Ordering::SeqCst);
    let _reset = ResetTimeout;
    let session = |id: &str, tab: &str, parent: serde_json::Value| -> index::SessionEntry {
        serde_json::from_value(json!({
            "id": id, "projectPath": rig._dir.path(), "cwd": rig._dir.path(), "title": id, "created": index::now(), "modified": index::now(), "parent": parent,
            "tabs": [{ "id": tab, "harness": "codex", "permissionMode": "default", "created": index::now() }],
        })).unwrap()
    };
    let mut held_one = session(SESSION, TAB, json!({ "sessionId": "the-starter", "tabId": "its-tab" }));
    // The rig's pane is this tab's: a send finds its agent running.
    held_one.tabs[0].follow.pane = Some(rig.pane.clone());
    index::save(&[session("the-starter", "its-tab", json!(null)), held_one]).unwrap();
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/codex/fixtures");
    rig.run_in_pane_sized(
        &format!(
            r#"stty raw -echo
printf '\033]0;CLI-IS-UP\007'
cat '{question}'
printf '\033]0;ASKED\007'
key=$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')
if [ "$key" != '\r' ]; then printf '\033]0;TYPED-INTO-QUESTION\007'; sleep 600; fi
printf '\033[2J\033[H'
cat '{idle}'
printf '\033]0;ANSWERED\007'
got=''
while :; do
  got="$got$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')"
  case "$got" in *'[201~'*'\r'*) break ;; esac
done
printf '\033]0;PROMPT-SUBMITTED\007'
sleep 600
"#,
            question = fixtures.join("trust_question.bin").display(),
            idle = fixtures.join("composer_idle.bin").display(),
        ),
        120,
        40,
    );
    rig.pane_says(&["ASKED"]);
    assert!(!rig.compose("do the work", 0), "sent while idle");
    let seq = rig.type_composed("do the work");
    let deadline = Instant::now() + Duration::from_secs(60);
    let held = || rig.observer.held.lock().unwrap().clone();
    let told = || STARTERS_TOLD.lock().unwrap().iter().filter(|(session, ..)| session == "the-starter").cloned().collect::<Vec<_>>();
    while told().is_empty() {
        assert!(Instant::now() < deadline, "the starter was never told: {:?}", rig.said());
        std::thread::sleep(MOMENT);
    }
    assert_eq!(held(), ["Its terminal asks \"Trust this folder?\""]);
    let (_, tab, text) = told().remove(0);
    assert_eq!(tab, "its-tab");
    assert!(text.contains(SESSION) && text.contains("Trust this folder?") && text.contains("Do not answer it for them"), "{text}");

    let queue = || rig.rt.lock().unwrap().held_queue.clone();
    assert!(queue().paused && queue().awaits_answer, "{:?}", queue());
    assert_eq!((queue().items.len(), queue().items[0].replaces), (1, Some(seq)));
    assert!(queue().error.unwrap().contains("Trust this folder?"));
    let look = || rig.manager.watch_screen_prompt(&mut rig.rt.lock().unwrap(), Some(Instant::now()), Some(Duration::from_secs(5)));
    look();
    assert_eq!(rig.rt.lock().unwrap().status, TabStatus::Waiting, "it needs a person");
    let shown = rig.events().into_iter().rev().find_map(|event| match event.payload { Payload::TerminalPrompt { prompt } => Some(prompt), _ => None }).flatten().expect("the question is in the chat");
    assert_eq!((shown.title.as_deref(), shown.options.len()), (Some("Folder access"), 2));

    let starts = || rig.manager.held_starts_now();
    assert_eq!(starts(), [crate::session::held::HeldStart { session_id: SESSION.into(), tab_id: TAB.into(), question: Some("Trust this folder?".into()) }]);

    // Tried again it would only wait and be held again.
    let refused = rig.manager.change_held(SESSION, TAB, crate::session::held::Change::Pause { paused: false }).unwrap_err().to_string();
    assert!(refused.contains("Trust this folder?"), "{refused}");
    assert!(queue().awaits_answer && queue().paused && !rig.pane_has_said("TYPED-INTO-QUESTION"));

    // The person answers in the chat.
    rig.manager.answer_terminal_prompt(SESSION, TAB, &shown.id, Some(0)).unwrap();
    assert_eq!(rig.pane_says(&["ANSWERED", "TYPED-INTO-QUESTION"]), "ANSWERED");
    while !rig.pane_has_said("PROMPT-SUBMITTED") {
        assert!(Instant::now() < deadline, "the message never went in: {:?} {:?} {}", queue(), rig.said(), rig.delivery_stages().1);
        look();
        std::thread::sleep(MOMENT);
    }
    while !queue().items.is_empty() {
        assert!(Instant::now() < deadline, "{:?}", queue());
        std::thread::sleep(MOMENT);
    }
    assert!(!queue().paused && !queue().awaits_answer && starts().is_empty());
    assert_eq!(told().len(), 1, "told once");
    assert!(!store::configuration::is_agent_trusted(rig._dir.path()), "their answer to Codex is not kept as ours");
}

#[cfg(unix)]
#[test]
fn permanently_occupied_input_box_times_out_and_moves_prompt_to_held_queue() {
    struct ResetTimeout;
    impl Drop for ResetTimeout {
        fn drop(&mut self) {
            INPUT_OCCUPIED_TIMEOUT_FOR_TESTS.store(u64::MAX, std::sync::atomic::Ordering::SeqCst);
        }
    }
    let rig = Rig::of(CliKind::Codex, "");
    // Only now: the rig is what keeps the other tests that set it waiting.
    INPUT_OCCUPIED_TIMEOUT_FOR_TESTS.store(1_500, std::sync::atomic::Ordering::SeqCst);
    let _reset = ResetTimeout;
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/codex/fixtures");
    rig.run_in_pane_sized(
        &format!(
            r#"stty raw -echo
printf '\033]0;CLI-IS-UP\007'
cat '{question}'
printf '\033]0;STUCK\007'
sleep 600
"#,
            question = fixtures.join("composer_holding.bin").display(),
        ),
        110,
        40,
    );
    rig.pane_says(&["STUCK"]);
    assert!(!rig.compose("bounded prompt", 0), "sent while idle");
    let seq = rig.type_composed("bounded prompt");

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        let rt = rig.rt.lock().unwrap();
        if !rt.held_queue.items.is_empty() && rt.held_queue.paused {
            break;
        }
        drop(rt);
        std::thread::sleep(Duration::from_millis(50));
    }
    let rt = rig.rt.lock().unwrap();
    assert_eq!(
        rt.recovery,
        None,
        "moving an untyped prompt to the paused held queue must not stack a contradictory DeliveryUnconfirmed banner"
    );
    assert_eq!(rt.status, TabStatus::Idle, "withdrawn prompt settles idle rather than locking the composer in waiting: {:?}", rt.held_queue);
    assert!(rt.held_queue.paused, "fallback held queue must be paused");
    assert!(rt.held_queue.error.as_deref().is_some_and(|e| e.contains("input box stayed occupied")));
    assert_eq!(rt.held_queue.items.len(), 1);
    assert_eq!(rt.held_queue.items[0].text, "bounded prompt");
    assert_eq!(rt.held_queue.items[0].replaces, Some(seq));
    assert!(!rt.held_queue.awaits_answer, "the text is a person's to send or clear");
    drop(rt);
    // Whoever waits for the turn this message was for is told, once the tab is let go.
    let held = || rig.observer.held.lock().unwrap().clone();
    while held().is_empty() && Instant::now() < deadline { std::thread::sleep(MOMENT); }
    assert_eq!(held(), ["Its terminal's input box holds other text"]);

    // Deleting the last paused/errored held item clears the stale error and pause state.
    let item_id = rig.rt.lock().unwrap().held_queue.items[0].id.clone();
    rig.manager.change_held(SESSION, TAB, crate::session::held::Change::Delete { id: item_id }).unwrap();
    let rt = rig.rt.lock().unwrap();
    assert!(rt.held_queue.items.is_empty());
    assert!(!rt.held_queue.paused, "deleting the last held item clears pause");
    assert_eq!(rt.held_queue.error, None, "deleting the last held item clears the timeout error");
    drop(rt);

    // A slash command cannot move to the held queue, so it still falls back to DeliveryUnconfirmed.
    assert!(!rig.compose("/compact", 0), "sent slash command while idle");
    let _slash_seq = rig.type_composed("/compact");
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        let rt = rig.rt.lock().unwrap();
        if rt.recovery == Some(RecoveryKind::DeliveryUnconfirmed) {
            break;
        }
        drop(rt);
        std::thread::sleep(Duration::from_millis(50));
    }
    let rt = rig.rt.lock().unwrap();
    assert_eq!(rt.recovery, Some(RecoveryKind::DeliveryUnconfirmed), "unheld slash command still surfaces recovery");
    assert!(rt.held_queue.items.is_empty(), "slash command is not placed in held queue");
    assert_eq!(held().len(), 1, "nothing is held of it, so nobody is told so");
}

/// A first screen that is no list of choices. The reader of a chat is told and
/// sends again. A ticket's agent has no reader: Claude Code's message is held,
/// and its pipeline hears what the screen says. Whoever's tab it is and
/// whichever CLI, no key goes into such a screen.
#[cfg(unix)]
#[test]
fn a_first_screen_that_is_no_list_of_choices_gets_no_key_and_holds_a_tickets_message() {
    struct ResetTimeout;
    impl Drop for ResetTimeout {
        fn drop(&mut self) {
            INPUT_OCCUPIED_TIMEOUT_FOR_TESTS.store(u64::MAX, std::sync::atomic::Ordering::SeqCst);
        }
    }
    for (kind, screen, held) in [
        (CliKind::Claude, "Select login method:\\r\\n", &["the ticket"][..]),
        (CliKind::Codex, "> 1. Sign in with ChatGPT\\r\\n  2. Sign in with Device Code\\r\\n  3. Provide your own API key\\r\\n\\r\\n  Press enter to continue\\r\\n", &[][..]),
    ] {
        let rig = Rig::of(kind, "");
        INPUT_OCCUPIED_TIMEOUT_FOR_TESTS.store(500, std::sync::atomic::Ordering::SeqCst);
        let _reset = ResetTimeout;
        rig.run_in_pane(&format!("stty raw -echo\nprintf 'CLI-IS-UP\\r\\n{screen}'\ndd bs=1 count=1 >/dev/null 2>&1\nprintf 'A-KEY-CAME'\nsleep 600\n"));
        let send = |text: &str| {
            assert!(!rig.compose(text, 0));
            let (ready, seq, stops) = {
                let rt = rig.rt.lock().unwrap();
                let Engine::Cli(cli) = &rt.engine else { unreachable!() };
                (cli.ready.clone(), cli.awaiting_delivery.unwrap(), cli.input.stops)
            };
            rig.manager.type_prompt(&rig.rt, &rig.pane, text.into(), vec![], PromptDelivery { ready: Some(ready), seq: Some(seq), stops, ..Default::default() });
            // Its turn is over once it was not typed, whether it is held or not.
            let deadline = Instant::now() + Duration::from_secs(60);
            while rig.rt.lock().unwrap().turn_open {
                assert!(Instant::now() < deadline, "{kind:?}: {text:?} was typed, or waits for ever: {:?}", rig.said());
                std::thread::sleep(MOMENT);
            }
            rig.rt.lock().unwrap().held_queue.items.iter().map(|item| item.text.clone()).collect::<Vec<_>>()
        };
        assert!(send("a reader's message").is_empty());

        let pipeline = json!({
            "id": "p1", "projectPath": "/work", "branch": "terminalx/ticket-12", "stage": "work", "state": "working", "maxRounds": 3, "cloud": true,
            "author": { "sessionId": SESSION, "tabId": TAB }, "ticketRun": { "runId": "csr_1", "verified": true, "mergeMethod": "squash" },
            "created": index::now(), "modified": index::now(),
        });
        crate::issue_pipeline::store::insert(&serde_json::from_value(pipeline).unwrap()).unwrap();
        assert_eq!(send("the ticket"), held);
        let deadline = Instant::now() + Duration::from_secs(10);
        while !held.is_empty() && rig.observer.held.lock().unwrap().is_empty() && Instant::now() < deadline { std::thread::sleep(MOMENT); }
        let told: Vec<_> = held.iter().map(|_| "Its terminal asks \"Select login method\"").collect();
        assert_eq!(*rig.observer.held.lock().unwrap(), told);
        assert!(!rig.pane_has_said("A-KEY-CAME"), "a key went into the first screen");
        assert_ne!(rig.rt.lock().unwrap().recovery, Some(RecoveryKind::DeliveryUnconfirmed));
    }
}

/// The tab is an automation's run for a ticket on this computer, in the
/// worktree it was given: nobody sits in front of that either.
#[cfg(unix)]
fn on_a_ticket_of_this_computer(project: &Path) {
    let worktree = project.join("worktrees/fix-dates");
    std::fs::create_dir_all(&worktree).unwrap();
    let run = json!({ "runId": "run-1", "runNumber": 1, "automationId": "watch", "trigger": "issue", "status": "running", "sessionId": SESSION, "tabId": TAB, "worktreeName": "fix-dates" });
    store::automations::insert_run(serde_json::from_value(run).unwrap()).unwrap();
    let entry = json!({
        "id": SESSION, "title": "#7 Dates", "created": index::now(), "modified": index::now(), "projectPath": project, "cwd": worktree, "worktreeName": "fix-dates",
        "issue": { "provider": "github", "id": "7", "identifier": "#7", "title": "Dates", "url": "https://github.com/acme/web/issues/7" },
        "automation": { "id": "watch", "name": "Watch", "runId": "run-1", "runNumber": 1 },
        "tabs": [{ "id": TAB, "harness": "claude", "created": index::now() }],
    });
    index::update(|sessions| {
        sessions.retain(|session| session.id != SESSION);
        sessions.push(serde_json::from_value(entry.clone()).unwrap());
        Ok(())
    })
    .unwrap();
}

/// The tab works on a ticket: nobody sits in front of it.
#[cfg(unix)]
fn on_a_ticket() {
    let pipeline = json!({
        "id": "p1", "projectPath": "/work", "branch": "terminalx/ticket-12", "stage": "work", "state": "working", "maxRounds": 3, "cloud": true,
        "author": { "sessionId": SESSION, "tabId": TAB }, "ticketRun": { "runId": "csr_1", "verified": true, "mergeMethod": "squash" },
        "created": index::now(), "modified": index::now(),
    });
    crate::issue_pipeline::store::insert(&serde_json::from_value(pipeline).unwrap()).unwrap();
}

/// A first screen nobody foresaw, in words nobody knows and with no list. Our
/// Enter would answer whatever it asks.
#[cfg(unix)]
#[test]
fn a_tickets_message_is_not_typed_into_a_first_screen_nobody_knows() {
    struct ResetTimeout;
    impl Drop for ResetTimeout {
        fn drop(&mut self) {
            INPUT_OCCUPIED_TIMEOUT_FOR_TESTS.store(u64::MAX, std::sync::atomic::Ordering::SeqCst);
        }
    }
    for in_the_cloud in [true, false] {
        let rig = Rig::of(CliKind::Claude, "");
        INPUT_OCCUPIED_TIMEOUT_FOR_TESTS.store(500, std::sync::atomic::Ordering::SeqCst);
        let _reset = ResetTimeout;
        if in_the_cloud { on_a_ticket() } else { on_a_ticket_of_this_computer(&rig._dir.path().canonicalize().unwrap()) }
        rig.run_in_pane("stty raw -echo\nprintf 'CLI-IS-UP\\r\\nOur terms have changed. Press Enter to accept them.\\r\\n'\ndd bs=1 count=1 >/dev/null 2>&1\nprintf 'A-KEY-CAME'\nsleep 600\n");
        assert!(!rig.compose("the ticket", 0));
        let (ready, seq, stops) = {
            let rt = rig.rt.lock().unwrap();
            let Engine::Cli(cli) = &rt.engine else { unreachable!() };
            (cli.ready.clone(), cli.awaiting_delivery.unwrap(), cli.input.stops)
        };
        rig.manager.type_prompt(&rig.rt, &rig.pane, "the ticket".into(), vec![], PromptDelivery { ready: Some(ready), seq: Some(seq), stops, ..Default::default() });
        let deadline = Instant::now() + Duration::from_secs(60);
        while rig.observer.held.lock().unwrap().is_empty() {
            assert!(Instant::now() < deadline, "nobody was told: {:?}", rig.said());
            std::thread::sleep(MOMENT);
        }
        assert_eq!(*rig.observer.held.lock().unwrap(), ["Its terminal waits for an answer"]);
        assert_eq!(rig.rt.lock().unwrap().held_queue.items.iter().map(|item| item.text.clone()).collect::<Vec<_>>(), ["the ticket"]);
        assert!(!rig.pane_has_said("A-KEY-CAME"), "a key went into it");
    }
}

/// A machine with too much to do: the CLI is there, and says so late.
#[cfg(unix)]
#[test]
fn a_tickets_message_waits_for_a_cli_that_is_slow_to_say_it_is_up_and_is_typed_once() {
    let rig = Rig::of(CliKind::Claude, "");
    on_a_ticket();
    rig.run_in_pane(
        r#"stty raw -echo
printf 'CLI-IS-UP\r\nLoading\r\n'
stty min 1 time 0
got=''
while :; do
  got="$got$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')"
  case "$got" in *'[201~'*'[201~'*) printf 'TYPED-TWICE' ;; *'[201~'*'\r'*) printf 'PROMPT-SUBMITTED' ;; esac
done
"#,
    );
    assert!(!rig.compose("the ticket", 0));
    let (ready, seq, stops) = {
        let rt = rig.rt.lock().unwrap();
        let Engine::Cli(cli) = &rt.engine else { unreachable!() };
        (cli.ready.clone(), cli.awaiting_delivery.unwrap(), cli.input.stops)
    };
    rig.manager.type_prompt(&rig.rt, &rig.pane, "the ticket".into(), vec![], PromptDelivery { ready: Some(ready.clone()), seq: Some(seq), stops, ..Default::default() });
    // Longer than a quiet screen is waited for, and than any other tab's would be.
    rig.chat_says("waiting: the ticket");
    std::thread::sleep(Duration::from_secs(2));
    assert!(!rig.pane_has_said("PROMPT-SUBMITTED"));
    ready.mark();
    assert_eq!(rig.pane_says(&["PROMPT-SUBMITTED"]), "PROMPT-SUBMITTED");
    rig.typed();
    assert!(!rig.pane_has_said("TYPED-TWICE"));
    assert!(rig.observer.held.lock().unwrap().is_empty() && rig.rt.lock().unwrap().held_queue.items.is_empty(), "no person is needed for it");
}

/// At the first command auto mode checks through a gateway, the CLI has
/// something to say first, and does nothing more until a key comes. The dot
/// beside the command it holds goes on blinking, so the pane is never quiet.
#[cfg(unix)]
#[test]
fn a_dialog_without_choices_in_the_middle_of_a_turn_is_a_question_though_the_pane_never_rests() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/claude/fixtures");
    for (notice, title) in [("notice_gateway_2_1_285.bin", true), ("notice_gateway_2_1_358.bin", true), ("composer_working.bin", false)] {
        let rig = Rig::of(CliKind::Claude, "");
        let answered = rig._dir.path().join("answered");
        rig.run_in_pane_sized(
            &format!(
                r#"stty raw -echo
printf '\033]0;CLI-IS-UP\007'
cat '{notice}'
printf '\033]0;DRAWN\007'
while [ ! -e '{answered}' ]; do
  printf '\0337\033[1;1H*\0338'; sleep 0.1
  printf '\0337\033[1;1H \0338'; sleep 0.1
done
printf '\033[2J\033[H'
cat '{idle}'
printf '\033]0;ANSWERED\007'
sleep 600
"#,
                notice = fixtures.join(notice).display(),
                idle = fixtures.join("composer_idle.bin").display(),
                answered = answered.display(),
            ),
            110,
            45,
        );
        rig.pane_says(&["DRAWN"]);
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.turn_open = true;
            let Engine::Cli(cli) = &mut rt.engine else { unreachable!() };
            cli.ready.mark();
            cli.input.prompt.box_seen = true;
        }
        // The watcher's look: something was drawn just now.
        let look = || {
            rig.manager.watch_screen_prompt(&mut rig.rt.lock().unwrap(), Some(Instant::now()), Some(Duration::ZERO));
            rig.manager.question_in_turn(SESSION, TAB)
        };
        assert_eq!(look(), None, "{notice}: once may be a frame half drawn");
        let asked = look();
        assert_eq!(asked.is_some(), title, "{notice}: {asked:?}");
        if title {
            assert!(asked.unwrap().title.unwrap().starts_with("We're changing auto mode"));
            assert_eq!(rig.rt.lock().unwrap().status, TabStatus::Waiting);
            // Somebody pressed a key there.
            std::fs::write(&answered, b"").unwrap();
            rig.pane_says(&["ANSWERED"]);
            assert_eq!(look(), None);
            assert_eq!(rig.rt.lock().unwrap().status, TabStatus::InProgress);
        }
    }
}

/// One that is gone at the second look was no question.
#[cfg(unix)]
#[test]
fn a_dialog_seen_only_once_is_told_to_nobody_and_the_box_is_known_from_the_first_message_on() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/claude/fixtures");
    let rig = Rig::of(CliKind::Claude, "");
    let gone = rig._dir.path().join("gone");
    let (idle, notice) = (fixtures.join("composer_idle.bin"), fixtures.join("notice_gateway_2_1_358.bin"));
    rig.run_in_pane_sized(
        &format!(
            "stty raw -echo\nprintf '\\033]0;CLI-IS-UP\\007'\ncat '{0}'\nprintf '\\033]0;BOX\\007'\ndd bs=1 count=1 >/dev/null 2>&1\nprintf '\\033[2J\\033[H'\ncat '{1}'\nprintf '\\033]0;DRAWN\\007'\nwhile [ ! -e '{2}' ]; do sleep 0.05; done\nprintf '\\033[2J\\033[H'\ncat '{0}'\nprintf '\\033]0;GONE\\007'\nsleep 600\n",
            idle.display(), notice.display(), gone.display()
        ),
        110,
        45,
    );
    rig.pane_says(&["BOX"]);
    assert!(!rig.compose("commit it", 0));
    rig.type_composed("commit it");
    rig.pane_says(&["DRAWN"]);
    let box_seen = || matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(cli) if cli.input.prompt.box_seen);
    assert!(box_seen(), "no watcher has looked yet");
    let look = || {
        rig.manager.watch_screen_prompt(&mut rig.rt.lock().unwrap(), Some(Instant::now()), Some(Duration::ZERO));
        let rt = rig.rt.lock().unwrap();
        let Engine::Cli(cli) = &rt.engine else { unreachable!() };
        cli.input.prompt.shown.clone()
    };
    rig.typed();
    assert_eq!(look(), None);
    std::fs::write(&gone, b"").unwrap();
    rig.pane_says(&["GONE"]);
    assert_eq!((look(), look()), (None, None));
}

/// Test 2 of #722: a transcript with two prompts that follow the same
/// record. Claude Code dropped the first before answering it and took the
/// second in its place: the first is marked replaced, never answered, and
/// is not drawn again.
fn a_prompt_in_the_place_of_one_the_agent_dropped_marks_that_one_replaced() {
    let rig = Rig::of(CliKind::Claude, "");
    rig.delivered("deploy to staging", "p1", "a0");
    // Typed into the terminal instead: the transcript is its only record.
    rig.append(&recorded("p2", "a0", "deploy to production"));
    rig.append(&answered("r2", "p2", "Deploying to production."));
    assert_eq!(rig.said(), ["user: deploy to staging", "replaced: deploy to staging", "user: deploy to production", "reply: Deploying to production."]);
}

/// The prompt Claude Code put back in its input box, sent from there as it
/// was: still the one message, not a second one or a replaced one.
fn a_dropped_prompt_sent_again_from_the_input_box_is_the_same_message() {
    let rig = Rig::of(CliKind::Claude, "");
    rig.delivered("deploy to staging", "p1", "a0");
    // Claude Code wraps a long prompt differently each time; the words are what count.
    rig.append(&recorded("p2", "a0", "deploy  to\nstaging"));
    rig.append(&answered("r2", "p2", "Deploying."));
    assert_eq!(rig.said(), ["user: deploy to staging", "reply: Deploying."]);
    assert!(rig.turn_open());
}

/// A prompt the agent worked on is not replaced by one that follows the same
/// record: that is the reader rewinding the conversation, and it was answered.
fn a_prompt_the_agent_answered_is_never_marked_replaced() {
    let rig = Rig::of(CliKind::Claude, "");
    rig.delivered("first", "p1", "a0");
    rig.append(&answered("r1", "p1", "done"));
    rig.append(&recorded("p2", "a0", "first, put differently"));
    assert_eq!(rig.said(), ["user: first", "reply: done", "user: first, put differently"]);
}

/// Tests 3 and 4 of #722, as the incident's transcript had them: the queued
/// message reached the agent inside the dropped prompt's remains. Its queued
/// bubble clears into the prompt the agent received, shown once and flagged
/// as changed, and that prompt is the start of the turn the agent answers.
fn a_queued_message_recorded_inside_a_longer_prompt_is_that_prompt_shown_once() {
    let rig = Rig::of(CliKind::Claude, "");
    rig.delivered(DROPPED, "p1", "a0");
    assert!(rig.compose(QUEUED, 0));
    rig.submitted();
    let spliced = format!("so I want you to {QUEUED}");
    rig.append(&recorded("p2", "a0", &spliced));
    rig.append(&answered("r2", "p2", "Filed it."));
    assert_eq!(
        rig.said(),
        [
            format!("user: {DROPPED}"),
            format!("queued: {QUEUED}"),
            format!("replaced: {DROPPED}"),
            format!("changed: {QUEUED} -> {spliced}"),
            format!("turn for: {QUEUED}"),
            "reply: Filed it.".to_string(),
        ]
    );
    assert!(rig.held().is_empty(), "nothing is left to send now");
}

/// A prompt whose record has more in it than was sent, with no prompt
/// dropped: what the reader had typed in the box went with it. Shown once,
/// as received; delivered all the same.
fn a_prompt_recorded_with_more_than_was_sent_is_flagged_as_changed() {
    let rig = Rig::of(CliKind::Claude, "");
    assert!(!rig.compose("run the tests", 0));
    rig.submitted();
    rig.append(&recorded("p1", "a0", "half typed run the tests"));
    assert!(!rig.delivery_pending(), "it was delivered");
    assert_eq!(rig.said(), ["user: run the tests", "changed: run the tests -> half typed run the tests"]);
    // One rig at a time: each holds the test home's lock until it is dropped.
    drop(rig);

    // Words that were never typed into the box are not inside anything:
    // a prompt whose Enter was not written is still on its way.
    let rig = Rig::of(CliKind::Claude, "");
    assert!(!rig.compose("run the tests", 0));
    rig.append(&recorded("p1", "a0", "please run the tests now"));
    assert_eq!(rig.said(), ["user: run the tests", "user: please run the tests now"]);
}

/// A prompt is replaced once. Rewinding later to the point it followed is
/// the reader's doing, and a prompt sent from there is a message of its own,
/// even one that says what the replaced prompt said.
fn a_replaced_prompt_is_not_replaced_again_by_a_later_rewind() {
    let rig = Rig::of(CliKind::Claude, "");
    rig.delivered("deploy to staging", "p1", "a0");
    rig.append(&recorded("p2", "a0", "deploy to production"));
    rig.append(&answered("r2", "p2", "Deployed."));
    rig.append(&recorded("p3", "a0", "deploy to staging"));
    assert_eq!(
        rig.said(),
        ["user: deploy to staging", "replaced: deploy to staging", "user: deploy to production", "reply: Deployed.", "user: deploy to staging"]
    );
}

/// A pane showing the prompt Claude Code put back in its input box, which
/// never empties unless the test says so: it says `TYPED` if anything but
/// the lone Escape of a stop is written into it (a slash command is typed as
/// keys, a prompt pasted), and draws the box empty once `emptied` exists.
#[cfg(unix)]
fn box_held_script(emptied: &Path) -> String {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/claude/fixtures");
    format!(
        r#"stty raw -echo
printf '\033]0;CLI-IS-UP\007'
cat '{restored}'
printf '\033]0;RESTORED\007'
stty min 0 time 1
drawn=''
while :; do
  read=$(dd bs=65536 count=1 2>/dev/null | od -An -c | tr -d ' \n')
  if [ -n "$read" ] && [ "$read" != '033' ]; then printf '\033]0;TYPED\007'; fi
  if [ -z "$drawn" ] && [ -e '{emptied}' ]; then printf '\033[2J\033[H'; cat '{working}'; printf '\033]0;BOX-EMPTIED\007'; drawn=1; fi
done
"#,
        restored = fixtures.join("composer_restored.bin").display(),
        working = fixtures.join("composer_working.bin").display(),
        emptied = emptied.display(),
    )
}

/// Review of #722: a command the app types for itself (`/effort`) is nobody's
/// message, so nobody would be told it was waiting on the input box. It is
/// not typed at all, and the change is refused with the reason, rather than
/// typed whenever the box empties after the tab gave up on it.
#[cfg(unix)]
#[test]
fn a_settings_command_is_not_typed_into_a_box_that_holds_something() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    let emptied = rig._dir.path().join("emptied");
    rig.run_in_pane_sized(&box_held_script(&emptied), 110, 40);
    rig.pane_says(&["RESTORED"]);
    rig.status_line("claude-opus-5-5", "high");
    rig.manager.set_effort(SESSION, TAB, Some("max")).unwrap();
    let refused = "Claude Code did not change the effort to max: Claude Code's input box had text in it, so the change was not typed. Send or clear that text in its terminal, then choose again.";
    let deadline = Instant::now() + Duration::from_secs(120);
    while !rig.notices().iter().any(|notice| notice == refused) {
        assert!(Instant::now() < deadline, "the change was never refused: {:?}", rig.notices());
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(rig.shown().3, None, "no effort change is still on its way");
    let rt = rig.rt.lock().unwrap();
    let Engine::Cli(p) = &rt.engine else { unreachable!() };
    assert!(p.settings_asked_at.is_none() && !p.echoed.iter().any(|echo| echo.command), "nothing is left awaiting the command");
    drop(rt);
    // The box empties: the command it refused does not go in after all.
    std::fs::write(&emptied, b"").unwrap();
    rig.pane_says(&["BOX-EMPTIED"]);
    std::thread::sleep(Duration::from_millis(400));
    assert!(!rig.pane_has_said("TYPED"), "the refused command is never typed");
}

/// Review of #722: the reader stops the turn while a message waits on the
/// input box. It is withdrawn, not typed whenever the box next empties, and
/// the chat says so and offers it again.
#[cfg(unix)]
#[test]
fn a_message_waiting_on_the_input_box_is_withdrawn_when_the_reader_stops() {
    let rig = Rig::of(CliKind::Claude, "");
    let emptied = rig._dir.path().join("emptied");
    rig.run_in_pane_sized(&box_held_script(&emptied), 110, 40);
    rig.pane_says(&["RESTORED"]);
    rig.delivered(DROPPED, "p1", "a0");
    assert!(rig.compose(QUEUED, 0));
    let seq = rig.queued_seq(QUEUED);
    let ready = match &rig.rt.lock().unwrap().engine {
        Engine::Cli(cli) => cli.ready.clone(),
        _ => unreachable!(),
    };
    ready.mark();
    rig.manager.type_prompt(&rig.rt, &rig.pane, QUEUED.into(), vec![], PromptDelivery { collaboration: None, mobile: None, ready: Some(ready), seq: Some(seq), queued: true, receipt: None, shared: None, stops: 0, ..Default::default() });
    rig.chat_says(&format!("waiting: {QUEUED}"));

    assert!(rig.manager.interrupt(SESSION, TAB).unwrap(), "Escape went to the agent");
    rig.chat_says(&format!("withdrawn: {QUEUED}"));
    rig.typed();
    assert!(rig.held().is_empty(), "nothing is left to send now");
    assert!(!rig.said().contains(&format!("typed: {QUEUED}")), "{:?}", rig.said());
    std::fs::write(&emptied, b"").unwrap();
    rig.pane_says(&["BOX-EMPTIED"]);
    std::thread::sleep(Duration::from_millis(400));
    assert!(!rig.pane_has_said("TYPED"), "a withdrawn message is never typed");
}

/// #746: the reader stops the turn while its prompt is being typed, between
/// the paste and the Enter. The Escape goes to the CLI after the paste, and
/// the Enter is not written after it: what was typed stays in the input box,
/// unsent, and the prompt is withdrawn with its turn ended as stopped. Sent,
/// it would have started the very turn the reader had just stopped.
#[cfg(unix)]
#[test]
fn a_stop_while_a_prompt_is_typed_holds_back_its_enter() {
    for kind in BOTH {
        let rig = Rig::of(kind, "");
        let read = rig._dir.path().join("read");
        // Reads what it is typed and draws nothing after starting up, so the
        // Enter waits on a drawing that never comes (`PASTE_DRAW_TIMEOUT`).
        rig.run_in_pane_sized(&format!("stty raw -echo\nprintf '\\033]0;CLI-IS-UP\\007'\nexec cat > '{}'\n", read.display()), 80, 24);
        let has_read = |bytes: &[u8]| {
            let deadline = Instant::now() + Duration::from_secs(60);
            while !std::fs::read(&read).unwrap_or_default().ends_with(bytes) {
                assert!(Instant::now() < deadline, "{kind:?}: never read {bytes:?}");
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        assert!(!rig.compose("go", 0));
        rig.type_composed("go");
        has_read(b"go\x1b[201~");

        assert!(rig.manager.interrupt(SESSION, TAB).unwrap(), "{kind:?}");
        rig.chat_says("withdrawn: go");
        assert!(!rig.turn_open(), "{kind:?}");
        assert_eq!(rig.status(), TabStatus::Idle, "{kind:?}");
        has_read(b"\x1b");
        assert_eq!(std::fs::read(&read).unwrap(), b"\x1b[200~go\x1b[201~\x1b", "{kind:?}: the paste, then the Escape, and no Enter");
    }
}

/// Review of #722: a wait the log leaves open, with no delivery waiting on
/// it any more (the app quit mid-wait), is ended when the log is read, as a
/// lapsed permission card is; one still waiting is left as it is.
fn a_wait_on_the_input_box_nobody_is_waiting_on_is_ended_on_load() {
    let rig = Rig::of(CliKind::Claude, "");
    // The log `load_events` reads.
    rig.rt.lock().unwrap().log_path = store::log_path(SESSION, TAB).unwrap();
    assert!(!rig.compose("run it", 0));
    assert!(rig.compose("and lint", 0), "behind the turn the first opened");
    let seqs: Vec<u64> = rig.events().iter().filter(|e| matches!(e.payload, Payload::UserMessage { .. })).map(|e| e.seq).collect();
    {
        let mut rt = rig.rt.lock().unwrap();
        for prompt_seq in &seqs {
            rig.manager.publish(&mut rt, Payload::InputOccupied { prompt_seq: *prompt_seq, occupied: true, choice: false }, None);
        }
        // The second is still waiting, as far as the runtime knows.
        if let Engine::Cli(p) = &mut rt.engine {
            p.input.marks.push(seqs[1]);
        }
    }
    let ended = |events: &[AgentEvent]| events.iter().filter_map(|e| match e.payload { Payload::InputOccupied { prompt_seq, occupied: false, .. } => Some(prompt_seq), _ => None }).collect::<Vec<_>>();
    let loaded = rig.manager.load_events(SESSION, TAB).unwrap();
    assert_eq!(ended(&loaded), [seqs[0]]);
    assert_eq!(ended(&rig.events()), [seqs[0]], "the end is in the log, for a reload");
    assert_eq!(ended(&rig.manager.load_events(SESSION, TAB).unwrap()), [seqs[0]], "and is said once");
}

/// Review of #722: a message sent from the chat with a dropped prompt's
/// words is a message of its own. Its echo is taken, and the dropped one was
/// never answered: it is not taken for that one sent again from the box.
fn a_message_with_a_dropped_prompts_words_sent_from_the_chat_is_its_own() {
    let rig = Rig::of(CliKind::Claude, "");
    let dropped = rig.delivered("deploy to staging", "p1", "a0");
    assert!(rig.compose("deploy to staging", 0), "behind the turn the app still has open");
    rig.submitted();
    let again = rig.queued_seq("deploy to staging");
    rig.append(&recorded("p2", "a0", "deploy to staging"));
    let marks: Vec<String> = rig
        .events()
        .iter()
        .filter_map(|e| match &e.payload {
            Payload::PromptReplaced { prompt_seq } => Some(format!("replaced {prompt_seq}")),
            Payload::TurnStarted { prompt_seq: Some(seq), .. } => Some(format!("turn for {seq}")),
            _ => None,
        })
        .collect();
    assert_eq!(marks, [format!("replaced {dropped}"), format!("turn for {again}")]);
    assert!(rig.held().is_empty(), "its echo was taken");
    assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if p.echoed.is_empty()));
}

/// Review of #722: queued messages Claude Code held and sent as one prompt
/// all clear. Nothing but them, one after another: each is shown as sent.
/// With more in the record: the first shows what the agent received, and
/// the rest are folded into it, so no words are drawn twice.
fn queued_messages_the_cli_sent_as_one_prompt_all_clear() {
    for (record, expected) in [
        ("also lint\nand run the tests", vec!["turn for: also lint", "taken: and run the tests"]),
        (
            "half typed also lint and run the tests",
            vec!["changed: also lint -> half typed also lint and run the tests", "turn for: also lint", "joined: and run the tests -> also lint"],
        ),
    ] {
        let rig = Rig::of(CliKind::Claude, "");
        rig.delivered("first", "p1", "a0");
        for text in ["also lint", "and run the tests"] {
            assert!(rig.compose(text, 0));
            rig.submitted();
        }
        rig.append(&answered("r1", "p1", "done"));
        rig.hook("Stop", json!({ "last_assistant_message": "done" }));
        let before = rig.said().len();
        rig.append(&recorded("p2", "r1", record));
        assert_eq!(rig.said()[before..], expected, "{record}");
        assert!(rig.held().is_empty(), "{record}: none is left waiting");
        drop(rig);
    }
}

/// Review of #722: the prompt just submitted to an idle CLI, recorded
/// shorter or edited, is shown once and flagged as changed. A record that
/// keeps less than half of its words is a prompt of the reader's own.
fn a_prompt_an_idle_cli_recorded_shorter_or_edited_is_shown_once_as_changed() {
    for (recorded_as, changed) in [("run all the tests", true), ("please run every one of the tests in the repo", true), ("what time is it", false)] {
        let rig = Rig::of(CliKind::Claude, "");
        assert!(!rig.compose("run all the tests in the repo now", 0));
        rig.submitted();
        rig.append(&recorded("p1", "a0", recorded_as));
        let expected = if changed {
            vec!["user: run all the tests in the repo now".to_string(), format!("changed: run all the tests in the repo now -> {recorded_as}")]
        } else {
            vec!["user: run all the tests in the repo now".to_string(), format!("user: {recorded_as}")]
        };
        assert_eq!(rig.said(), expected);
        drop(rig);
    }
}

#[cfg(unix)]
#[path = "session_privacy_tests.rs"]
mod privacy;

/// A prompt on its way when the tabs are held is waited for, with nothing
/// held meanwhile, for as long as the handover has: with many tabs one is
/// nearly always at such a moment, and calling the handover off for each
/// never let it through. What `unsettled_now` says beforehand is the same.
#[cfg(unix)]
#[test]
fn a_prompt_on_its_way_is_waited_for_within_the_time_a_handover_has() {
    let rig = Rig::with_live_pane();
    let writer = rig.manager.writers.lock().unwrap().entry(rig.pane.clone()).or_default().clone();
    assert_eq!(rig.manager.unsettled_now(), None);
    let ticket = writer.ticket();
    assert_eq!(rig.manager.unsettled_now().as_deref(), Some("A prompt is on its way into an agent"));
    let delivered = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        // Deadlocks if the waiting handover kept the writer's lock.
        drop(ticket.take());
        drop(ticket);
    });
    let began = std::time::Instant::now();
    let held = rig.manager.hold_tabs(Duration::from_secs(10), |held| held).expect("held once the prompt is in");
    assert!(began.elapsed() >= Duration::from_millis(90), "{:?}", began.elapsed());
    assert_eq!(held.tabs.len(), 1);
    delivered.join().unwrap();
    assert_eq!(rig.manager.unsettled_now(), None);
}

/// #960: refusing an in-flight writer releases the handover's locks, so
/// delivery can settle and the next attempt can carry the same live tab.
#[cfg(unix)]
#[test]
fn handover_busy_prompt_can_settle_and_the_same_tab_is_carried() {
    let rig = Rig::with_live_pane();
    let writer = rig.manager.writers.lock().unwrap().entry(rig.pane.clone()).or_default().clone();
    let ticket = writer.ticket();
    let before = rig.events();
    let error = rig.manager.hold_tabs(Duration::from_millis(150), |_| ()).unwrap_err();
    assert!(error.to_string().contains("A prompt is on its way into an agent"));
    // Taking the reserved turn would deadlock if the refused handover kept
    // its writer lock. Finishing it clears the pending-delivery condition.
    drop(ticket.take());
    drop(ticket);
    let held = rig.manager.hold_tabs(Duration::from_secs(1), |held| held).unwrap();
    assert_eq!(held.tabs.len(), 1);
    assert_eq!(held.tabs[0].tab_id, TAB);
    assert!(held.tabs[0].cli.is_some());
    assert_eq!(rig.events(), before, "no work was stopped or replayed");
}


#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_pty_final_writer_fences_policy_modes_and_ownership_after_dispatch() {
    use crate::remote::collab::{Collaboration, v2::{Action, Snapshot, Permit}};
    for change in ["safe", "fresh-report", "source", "revision", "generation", "pending", "raw-report", "raw-terminal", "unknown", "ownership"] {
        let rig = Rig::of(CliKind::Claude, "");
        let received = rig._dir.path().join("received");
        rig.run_in_pane(&format!("stty raw -echo; echo CLI-IS-UP; cat > '{}'", received.display()));
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id":SESSION,"projectPath":rig._dir.path(),"cwd":rig._dir.path(),"title":"policy fixture","created":index::now(),"modified":index::now(),
            "tabs":[{"id":TAB,"harness":"claude","permissionMode":"plan","pane":rig.pane,"created":index::now()}]
        })).unwrap();
        index::save(&[entry]).unwrap();
        rig.manager.provider_settings(&mut rig.rt.lock().unwrap(), Signal::Permissions { stance: settings::Stance::Mode { mode: "plan".into() } });
        let policy = Arc::new(Collaboration::new());
        let dir = tempfile::tempdir().unwrap();
        policy.runtime_policy.bind(dir.path(), 1).unwrap();
        let snapshot = |revision: &str, source: &str| -> Snapshot { serde_json::from_value(json!({"v":2,"revision":revision,"members":[{
            "userId":"guest","role":"driver","canApprove":false,"writeSource":source
        }]})).unwrap() };
        policy.install_v2(snapshot("1", "everyone")).unwrap();
        let permit = Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp("guest"), Action::Drive);
        let writer = Arc::new(PaneWriter::default());
        rig.manager.writers.lock().unwrap().insert(rig.pane.clone(), writer.clone());
        let ticket = writer.ticket();
        let blocked = ticket.take();
        if let Engine::Cli(cli) = &rig.rt.lock().unwrap().engine { cli.ready.mark(); }
        permit.with(|| rig.manager.send(SESSION, TAB, "policy guarded prompt".into(), vec![])).unwrap();
        match change {
            "source" => { policy.install_v2(snapshot("2", "explicit")).unwrap(); }
            "revision" => { policy.install_v2(snapshot("2", "everyone")).unwrap(); }
            "generation" => policy.runtime_policy.set_generation(2),
            "pending" => { rig.manager.set_permission_mode(SESSION, TAB, "bypassPermissions").unwrap(); }
            "raw-report" => rig.manager.provider_settings(&mut rig.rt.lock().unwrap(), Signal::Permissions { stance: settings::Stance::Mode { mode: "dontAsk".into() } }),
            "raw-terminal" => {
                rig.manager.with_raw_terminal_input(&rig.pane, b"/", || rig.manager.terminals.write(&rig.pane, b"/")).unwrap();
                rig.manager.provider_settings(&mut rig.rt.lock().unwrap(), Signal::Permissions { stance: settings::Stance::Mode { mode: "plan".into() } });
            }
            "fresh-report" => {
                rig.rt.lock().unwrap().collaboration_stance = None;
                rig.manager.provider_settings(&mut rig.rt.lock().unwrap(), Signal::Permissions { stance: settings::Stance::Mode { mode: "plan".into() } });
            }
            "unknown" => { rig.rt.lock().unwrap().collaboration_stance = None; }
            "ownership" => { rig.rt.lock().unwrap().engine = Engine::None; }
            _ => {}
        }
        let after = writer.ticket();
        drop(blocked);
        drop(ticket);
        drop(after.take());
        let bytes = std::fs::read(&received).unwrap_or_default();
        if matches!(change, "safe" | "fresh-report") { assert!(String::from_utf8_lossy(&bytes).contains("policy guarded prompt")); }
        else { assert!(!String::from_utf8_lossy(&bytes).contains("policy guarded prompt"), "{change}: stale or unsafe input reached the real PTY: {bytes:?}"); }
        rig.manager.terminals.kill_all();
    }
}


#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_handover_retains_required_provenance_and_refuses_unstamped_enter_retry() {
    use crate::remote::collab::{Collaboration, v2::{Snapshot, Permit, Action}};
    let rig = Rig::with_live_pane();
    let policy = Arc::new(Collaboration::new());
    let dir = tempfile::tempdir().unwrap();
    policy.runtime_policy.bind(dir.path(), 1).unwrap();
    let snapshot: Snapshot = serde_json::from_value(json!({"v":2,"revision":"1","members":[{
        "userId":"guest","role":"driver","canApprove":false,"writeSource":"explicit"
    }]})).unwrap();
    policy.install_v2(snapshot).unwrap();
    let permit = Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp("guest"), Action::Drive);
    permit.with(|| rig.compose("unconfirmed remote prompt", 0));
    let record = rig.manager.hold_tabs(Duration::from_secs(1), |mut held| held.tabs.remove(0)).unwrap();
    assert!(record.cli.as_ref().unwrap().echoed[0].collaboration_required);
    let record = serde_json::from_slice(&serde_json::to_vec(&record).unwrap()).unwrap();
    rig.manager.adopt_tab(record).unwrap();
    let mut rt = rig.rt.lock().unwrap();
    assert!(rt.collaboration_prompts.is_empty());
    let seq = match &rt.engine { Engine::Cli(cli) => cli.echoed[0].seq, _ => unreachable!() };
    assert!(matches!(rig.manager.enter_again(&mut rt, &rig.pane, seq, Instant::now(), "test"), Nudged::Written(false)));
    assert!(rig.manager.terminals.is_running(&rig.pane), "no Enter reached the child blocked on read");
}


#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_native_config_command_rechecks_independent_approval_at_pty_writer() {
    use crate::remote::collab::{Collaboration, v2::{Snapshot, Permit, Action}};
    let rig = Rig::of(CliKind::Claude, "");
    let received = rig._dir.path().join("received");
    rig.run_in_pane(&format!("stty raw -echo; echo CLI-IS-UP; cat > '{}'", received.display()));
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id":SESSION,"projectPath":rig._dir.path(),"cwd":rig._dir.path(),"title":"policy fixture","created":index::now(),"modified":index::now(),
        "tabs":[{"id":TAB,"harness":"claude","permissionMode":"plan","pane":rig.pane,"created":index::now()}]
    })).unwrap();
    index::save(&[entry]).unwrap();
    let policy = Arc::new(Collaboration::new());
    let dir = tempfile::tempdir().unwrap(); policy.runtime_policy.bind(dir.path(), 1).unwrap();
    let snapshot = |revision: &str, approve: bool| -> Snapshot { serde_json::from_value(json!({"v":2,"revision":revision,"members":[crate::remote::collab::v2::member_fixture(json!({
        "userId":"manager","role":"manager","canApprove":approve,"writeSource":"explicit"
    }))]})).unwrap() };
    policy.install_v2(snapshot("1", true)).unwrap();
    let permit = Permit::new(policy.clone(), "manager", policy.runtime_policy.stamp("manager"), Action::Configure);
    let writer = Arc::new(PaneWriter::default()); rig.manager.writers.lock().unwrap().insert(rig.pane.clone(), writer.clone());
    let ticket = writer.ticket(); let blocked = ticket.take();
    if let Engine::Cli(cli) = &rig.rt.lock().unwrap().engine { cli.ready.mark(); }
    permit.with(|| rig.manager.set_model(SESSION, TAB, "fixture-model")).unwrap();
    policy.install_v2(snapshot("2", false)).unwrap();
    let after = writer.ticket(); drop(blocked); drop(ticket); drop(after.take());
    assert!(std::fs::read(&received).unwrap_or_default().is_empty(), "stale model slash command reached provider");
    let current = Permit::new(policy.clone(), "manager", policy.runtime_policy.stamp("manager"), Action::Drive);
    assert!(current.with(|| rig.manager.respond_permission(SESSION, TAB, "missing", "allow")).unwrap_err().to_string().contains("approval required"));
}


#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_pty_capacity_wait_releases_runtime_and_rechecks_mode_before_more_bytes() {
    use crate::remote::collab::{Collaboration, v2::{Snapshot, Permit, Action}};
    let rig = Rig::of(CliKind::Claude, "");
    rig.run_in_pane("stty raw -echo; echo CLI-IS-UP; sleep 600");
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id":SESSION,"projectPath":rig._dir.path(),"cwd":rig._dir.path(),"title":"policy fixture","created":index::now(),"modified":index::now(),
        "tabs":[{"id":TAB,"harness":"claude","permissionMode":"plan","pane":rig.pane,"created":index::now()}]
    })).unwrap(); index::save(&[entry]).unwrap();
    rig.manager.provider_settings(&mut rig.rt.lock().unwrap(), Signal::Permissions { stance: settings::Stance::Mode { mode:"plan".into() } });
    let policy = Arc::new(Collaboration::new()); let dir = tempfile::tempdir().unwrap(); policy.runtime_policy.bind(dir.path(),1).unwrap();
    let snapshot: Snapshot = serde_json::from_value(json!({"v":2,"revision":"1","members":[{
        "userId":"guest","role":"driver","canApprove":false,"writeSource":"everyone"
    }]})).unwrap(); policy.install_v2(snapshot).unwrap();
    let permit = Permit::new(policy.clone(),"guest",policy.runtime_policy.stamp("guest"),Action::Drive);
    if let Engine::Cli(cli) = &rig.rt.lock().unwrap().engine { cli.ready.mark(); }
    let (blocked, waiting) = std::sync::mpsc::channel();
    *COLLABORATION_PTY_CAPACITY.lock().unwrap() = Some(blocked);
    permit.with(|| rig.manager.send(SESSION,TAB,"x".repeat(200_000),vec![])).unwrap();
    waiting.recv_timeout(Duration::from_secs(5)).expect("writer never reached PTY backpressure");
    let changed = Instant::now();
    rig.manager.set_permission_mode(SESSION,TAB,"bypassPermissions").unwrap();
    assert!(changed.elapsed() < Duration::from_secs(1), "capacity wait held runtime and blocked a local mode change");
    let writer = rig.manager.writers.lock().unwrap().get(&rig.pane).unwrap().clone();
    let after = writer.ticket(); drop(after.take());
    let rt = rig.rt.lock().unwrap();
    assert!(matches!(&rt.engine,Engine::Cli(cli) if cli.echoed.iter().all(|echo| !echo.submitted)), "unsafe pending mode must prevent Enter after a partial paste");
}

/// Exercise the production submit path with the kernel's PTY input queue
/// actually full, rather than replacing the terminal with a success stub.
#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_legacy_submit_retries_a_full_pty_buffer() {
    use crate::remote::collab::{Collaboration, v2::{Action, Permit}};
    for remote in [false, true] {
        let rig = Rig::of(CliKind::Claude, "");
        let release = rig._dir.path().join("read-input");
        let received = rig._dir.path().join("received");
        rig.run_in_pane(&format!("stty raw -echo; echo CLI-IS-UP; while test ! -e '{}'; do sleep 0.02; done; cat > '{}'", release.display(), received.display()));
        rig.compose("legacy prompt", 0);
        let seq = match &rig.rt.lock().unwrap().engine { Engine::Cli(cli) => cli.echoed.back().unwrap().seq, _ => unreachable!() };
        let policy = Arc::new(Collaboration::new());
        let permit = remote.then(|| Permit::new(policy, "legacy-manager", None, Action::Drive));
        let pid = rig.manager.terminals.pid(&rig.pane).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut filled = 0;
        loop {
            assert!(Instant::now() < deadline, "could not fill PTY input");
            match rig.manager.terminals.try_write_for_process(&rig.pane, pid, &[b'x'; 4096]) {
                Ok(count) => filled += count,
                Err(error) if error.downcast_ref::<std::io::Error>().is_some_and(|error| error.kind() == std::io::ErrorKind::WouldBlock) => break,
                Err(error) => panic!("fill PTY: {error:#}"),
            }
        }
        assert!(filled > 0);
        let manager = rig.manager.clone();
        let runtime = rig.rt.clone();
        let pane = rig.pane.clone();
        let (done, completed) = std::sync::mpsc::channel();
        let submit = std::thread::spawn(move || {
            let result = manager.submit_collaboration_prompt(&runtime, permit.as_ref(), &pane, (Some(seq), None), true, |_| false);
            done.send(result).unwrap();
        });
        // A one-attempt writer returns WouldBlock before the reader resumes.
        let early = completed.recv_timeout(Duration::from_millis(100));
        std::fs::write(&release, "read now").unwrap();
        let result = match early { Ok(result) => result, Err(_) => completed.recv_timeout(Duration::from_secs(5)).expect("submit did not retry after capacity returned") };
        submit.join().unwrap();
        assert!(result.unwrap(), "legacy Enter was withheld");
        let until = Instant::now() + Duration::from_secs(2);
        loop {
            let bytes = std::fs::read(&received).unwrap_or_default();
            if bytes.ends_with(tui::SUBMIT) { break; }
            assert!(Instant::now() < until, "legacy Enter never reached the child after the buffer drained");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(cli) if cli.echoed.back().unwrap().submitted));
        rig.manager.terminals.kill_all();
    }
}

#[cfg(unix)]
#[test]
fn phase2_collaboration_v2_async_submit_retries_and_rechecks_after_backpressure() {
    use crate::remote::collab::v2::{Action, Snapshot, Permit};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    struct FullOnSubmit {
        inner: Box<dyn std::io::Write + Send>,
        blocked: Option<std::sync::mpsc::Sender<()>>,
        release: Arc<AtomicBool>,
        attempts: Arc<AtomicUsize>,
    }
    impl std::io::Write for FullOnSubmit {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if bytes == tui::SUBMIT {
                self.attempts.fetch_add(1, Ordering::SeqCst);
                if !self.release.load(Ordering::SeqCst) {
                    if let Some(blocked) = self.blocked.take() { let _ = blocked.send(()); }
                    return Err(std::io::ErrorKind::WouldBlock.into());
                }
            }
            self.inner.write(bytes)
        }
        fn flush(&mut self) -> std::io::Result<()> { self.inner.flush() }
    }
    for change in ["local", "v1", "v2", "revision", "pending", "raw-report", "disconnect"] {
        let rig = Rig::of(CliKind::Claude, "");
        let received = rig._dir.path().join("received");
        rig.run_in_pane(&format!("stty raw -echo; echo CLI-IS-UP; cat > '{}'", received.display()));
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id":SESSION,"projectPath":rig._dir.path(),"cwd":rig._dir.path(),"title":"submit fixture","created":index::now(),"modified":index::now(),
            "tabs":[{"id":TAB,"harness":"claude","permissionMode":"plan","pane":rig.pane,"created":index::now()}]
        })).unwrap(); index::save(&[entry]).unwrap();
        rig.manager.provider_settings(&mut rig.rt.lock().unwrap(), Signal::Permissions { stance: settings::Stance::Mode { mode: "plan".into() } });
        let rpc = crate::remote::server::WorkspaceRpc::new(rig._dir.path(), 1, Arc::new(crate::sink::BroadcastSink::new(64)), rig.manager.terminals.clone(), Some(rig.manager.clone())).unwrap();
        let policy = rpc.collab.clone();
        let (peer, _notifications) = crate::remote::server::Peer::for_user("submit-attachment".into(), crate::remote::protocol::Authority::Manage, Some("guest".into()));
        let dir = tempfile::tempdir().unwrap();
        let snapshot = |revision: &str| -> Snapshot { serde_json::from_value(json!({"v":2,"revision":revision,"members":[{
            "userId":"guest","role":"driver","canApprove":false,"writeSource":"everyone"
        }]})).unwrap() };
        if !matches!(change, "local" | "v1") {
            policy.runtime_policy.bind(dir.path(), 1).unwrap();
            policy.install_v2(snapshot("1")).unwrap();
        }
        let permit = (change != "local").then(|| Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp_for_peer("guest", &peer), Action::Drive).for_peer(&peer));
        let release = Arc::new(AtomicBool::new(false));
        let attempts = Arc::new(AtomicUsize::new(0));
        let (blocked, waiting) = std::sync::mpsc::channel();
        rig.manager.terminals.wrap_input_for_test(&rig.pane, |inner| Box::new(FullOnSubmit { inner, blocked: Some(blocked), release: release.clone(), attempts: attempts.clone() }));
        if let Engine::Cli(cli) = &rig.rt.lock().unwrap().engine { cli.ready.mark(); }
        let send = || rig.manager.send(SESSION, TAB, "submit retry prompt".into(), vec![]);
        match &permit { Some(permit) => permit.with(send), None => send() }.unwrap();
        waiting.recv_timeout(Duration::from_secs(5)).expect("async writer never attempted Enter");
        match change {
            "disconnect" => rpc.disconnect(&peer),
            "revision" => { policy.install_v2(snapshot("2")).unwrap(); }
            "pending" => { rig.manager.set_permission_mode(SESSION, TAB, "bypassPermissions").unwrap(); }
            "raw-report" => rig.manager.provider_settings(&mut rig.rt.lock().unwrap(), Signal::Permissions { stance: settings::Stance::Mode { mode: "dontAsk".into() } }),
            _ => {},
        }
        release.store(true, Ordering::SeqCst);
        let writer = rig.manager.writers.lock().unwrap().get(&rig.pane).unwrap().clone();
        let after = writer.ticket(); drop(after.take());
        let allowed = matches!(change, "local" | "v1" | "v2");
        assert_eq!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(cli) if cli.echoed.back().is_some_and(|echo| echo.submitted)), allowed, "{change}");
        let until = Instant::now() + Duration::from_secs(2);
        loop {
            let bytes = std::fs::read(&received).unwrap_or_default();
            if String::from_utf8_lossy(&bytes).contains("submit retry prompt") && (!allowed || bytes.ends_with(tui::SUBMIT)) {
                assert_eq!(bytes.ends_with(tui::SUBMIT), allowed, "{change}: unsafe Enter reached child");
                break;
            }
            assert!(Instant::now() < until, "{change}: prompt never reached child");
            std::thread::sleep(Duration::from_millis(5));
        }
        if allowed { assert!(attempts.load(Ordering::SeqCst) >= 2, "{change}: no retry occurred"); }
        rig.manager.terminals.kill_all();
    }
}

#[test]
fn session_prompt_batch_1() {
    sign_in_gate_retains_prompt_and_cancels_delivery_timers();
    revoked_sharing_cancels_the_waiting_writer_without_stalling_the_host_tab();
    timed_out_readiness_then_delivery_never_publishes_a_startup_warning();
    timed_out_readiness_with_only_live_terminal_activity_never_warns();
    an_unconfirmed_prompt_gets_one_recoverable_warning_and_late_evidence_clears_it();
    confirmed_delivery_followed_by_silence_is_a_stall_not_a_delivery_doubt();
    a_ready_cli_has_not_yet_confirmed_the_prompt();
    readiness_timeout_still_retains_a_continuation_instead_of_sending_it_blindly();
}

#[test]
fn session_prompt_batch_2() {
    continuation_submit_hook_confirms_before_the_transcript_and_keeps_echo_deduplication();
    continuation_submit_hook_skips_a_receipt_whose_waiter_timed_out();
    continuation_echo_confirms_wrapped_and_reflowed_long_prompts_without_hooks();
    continuation_without_submission_or_provider_acceptance_stays_unconfirmed();
    a_submitted_prompt_the_cli_never_acknowledges_is_flagged_within_seconds();
    a_prompt_acknowledged_in_time_is_never_flagged();
    a_queued_prompt_the_cli_never_takes_is_flagged_once_its_turn_is_over();
    a_queued_codex_follow_up_taken_after_its_wait_ran_out_is_one_message_and_every_reply_is_drawn();
}

#[test]
fn session_prompt_batch_3() {
    words_sent_again_from_the_composer_retire_the_lapsed_prompt_they_repeat();
    a_lapsed_prompt_is_not_matched_in_the_conversation_after_a_reset();
    a_lapsed_prompt_taken_late_in_its_own_conversation_is_still_that_message();
    words_sent_again_and_recorded_joined_or_changed_retire_the_lapsed_prompt();
    a_resend_recorded_as_the_lapsed_prompts_words_retires_it();
    words_sent_again_and_delivered_in_a_codex_batch_retire_the_lapsed_prompt();
    a_lapsed_prompt_and_the_same_words_sent_again_leave_the_lapsed_delivery_unconfirmed();
    a_lapsed_prompt_taken_before_the_same_words_are_sent_again_is_that_message();
}

#[test]
fn session_prompt_batch_4() {
    the_same_words_sent_again_after_a_reset_leave_the_lapsed_card_alone();
    a_queued_prompt_the_cli_takes_is_never_flagged();
    a_continuations_enter_is_nudged_but_the_tab_sets_it_no_deadline();
    a_continuations_receipt_is_waited_for_until_well_after_its_last_enter();
    a_continuations_waiter_writes_its_nudges_and_waits_on_from_the_last();
    a_handoff_nobody_confirmed_is_answered_by_what_its_pane_shows();
    a_prompt_typed_in_the_terminal_is_one_message_ahead_of_its_reply();
    a_prompt_sent_from_the_composer_is_one_message_not_two();
}

#[test]
fn session_prompt_batch_5() {
    an_image_and_files_with_no_text_are_one_message_with_its_files();
    a_composer_prompt_and_then_a_terminal_prompt_are_two_messages_in_order();
    a_prompt_typed_in_the_terminal_mid_turn_is_one_message();
    a_queued_composer_prompt_the_cli_takes_mid_turn_is_one_message();
    send_now_preserves_the_provider_queue_until_acceptance();
    send_now_flushes_an_acceptance_already_on_disk_before_interrupting();
    failed_send_now_retains_pending_messages_and_allows_a_retry();
    codex_continuation_read_before_interrupt_acknowledgement_stays_working();
}

#[test]
fn session_prompt_batch_6() {
    codex_owed_completion_precedes_abort_and_continuation_in_record_order();
    codex_readers_serialize_drain_through_application();
    transcript_application_gate_is_released_before_policy_reconciliation();
    real_codex_escape_capture_acknowledges_the_whole_combined_queue();
    codex_batch_acceptance_cannot_overtake_enter_publication();
    failed_enter_never_arms_delivery_and_receipt_only_enter_keeps_its_identity();
    codex_batch_acknowledgement_requires_the_exact_written_fifo();
    a_send_now_that_crosses_an_unread_mid_turn_take_is_still_that_take();
}

#[test]
fn session_prompt_batch_7() {
    a_queued_composer_prompt_the_cli_takes_after_the_turn_starts_the_next_one();
    of_two_queued_prompts_only_the_first_starts_the_turn_a_hook_opened();
    a_prompt_that_was_never_recorded_is_not_owed_by_the_next_turn();
    a_queued_prompt_the_cli_sends_once_its_turn_was_stopped_starts_the_next_turn();
    a_prompt_queued_long_before_its_turn_was_stopped_is_still_expected();
    a_queued_prompt_the_cli_kept_back_when_its_turn_was_stopped_is_flagged_and_still_that_message_when_sent();
    a_composer_prompt_recorded_long_after_it_was_sent_is_still_one_message();
    a_resumed_conversation_s_old_prompts_are_not_told_again();
    a_conversation_the_cli_keeps_in_another_folder_is_still_heard();
    a_launch_adopts_the_folder_its_conversation_is_found_in();
}

#[test]
fn session_prompt_batch_8() {
    a_slash_command_is_shown_as_typed_and_the_app_s_own_is_not_shown();
    a_prompt_after_a_command_that_never_ends_counts_its_own_time();
    a_running_turn_keeps_its_start_through_its_hooks_and_a_mid_turn_prompt();
    drained_old_launch_cannot_settle_successor();
    old_hooks_cannot_mutate_successor_after_pump();
    delayed_provider_id_persistence_belongs_to_its_launch();
    stale_stop_reply_cannot_fabricate_successor_output();
    a_delayed_permission_hook_asks_only_for_its_own_launch();
}

#[test]
fn session_prompt_batch_9() {
    restart_dispatch_is_bound_to_the_original_launch();
    restart_completion_cannot_take_a_replaced_or_cancelled_slot();
    delayed_idle_restart_defers_to_new_work_on_the_same_launch();
    failed_restart_wait_blocks_only_its_unchanged_claim();
    a_prompt_in_the_place_of_one_the_agent_dropped_marks_that_one_replaced();
    a_dropped_prompt_sent_again_from_the_input_box_is_the_same_message();
    a_prompt_the_agent_answered_is_never_marked_replaced();
    a_queued_message_recorded_inside_a_longer_prompt_is_that_prompt_shown_once();
}

#[test]
fn session_prompt_batch_10() {
    a_prompt_recorded_with_more_than_was_sent_is_flagged_as_changed();
    a_replaced_prompt_is_not_replaced_again_by_a_later_rewind();
    a_wait_on_the_input_box_nobody_is_waiting_on_is_ended_on_load();
    a_message_with_a_dropped_prompts_words_sent_from_the_chat_is_its_own();
    queued_messages_the_cli_sent_as_one_prompt_all_clear();
    a_prompt_an_idle_cli_recorded_shorter_or_edited_is_shown_once_as_changed();
}

#[test]
fn mobile_mid_turn_send_steers_running_pty_cli_and_respects_pending_asks() {
    let rig = Rig::of(CliKind::Codex, "");
    let root = rig._dir.path().to_str().unwrap();
    let kept = rig._dir.path().join(READ_BY_THE_PANE);
    std::fs::write(&kept, "").unwrap();

    let entry: index::SessionEntry = serde_json::from_value(serde_json::json!({
        "id": SESSION,
        "projectPath": root,
        "cwd": root,
        "title": "Build Automation",
        "created": index::now(),
        "modified": index::now(),
        "tabs": [{
            "id": TAB,
            "harness": "codex",
            "permissionMode": "bypassPermissions",
            "created": index::now(),
        }]
    }))
    .unwrap();
    let tab_pane = entry.tab(TAB).unwrap().pane_id();
    index::save(&[entry]).unwrap();

    // What the pane's program is given, as it comes. Windows runs it in
    // PowerShell, where `cat` prints files and reads no input.
    let cmd = if cfg!(windows) {
        format!("while ($true) {{ [IO.File]::AppendAllText('{}', [string][Console]::ReadKey($true).KeyChar) }}", kept.display())
    } else {
        format!("cat > '{}'", kept.display())
    };
    rig.manager
        .terminals
        .spawn(
            Arc::new(crate::sink::BroadcastSink::new(256)),
            &tab_pane,
            pty::PaneSpec {
                cwd: root,
                cols: 80,
                rows: 24,
                command: Some(&cmd),
                env: &[],
            },
        )
        .unwrap();
    store::write_json(
        &store::root().unwrap().join("devices.json"),
        &serde_json::json!({
            "devices": [{
                "id": "driver",
                "label": "Phone",
                "platform": "ios",
                "token": "driver-hash",
                "scope": "driver",
                "provenance": "explicit",
                "bindingGeneration": 0,
                "createdAt": index::now(),
            }]
        }),
    )
    .unwrap();

    let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
    let lease = lifetime
        .command("runtime.attach", serde_json::json!({"protocol": 1}))
        .unwrap();
    let actor: crate::local_runtime::mobile::Actor = serde_json::from_value(serde_json::json!({
        "epoch": lease["epoch"],
        "lease": lease["lease"],
        "generation": 1,
        "userId": null,
    }))
    .unwrap();
    rig.manager
        .mobile
        .register(&lifetime, actor.clone(), "phone", "driver")
        .unwrap();
    let permit = rig
        .manager
        .mobile
        .permit(&actor, "phone", SESSION, TAB)
        .unwrap();

    {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        if let Engine::Cli(cli) = &mut rt.engine {
            cli.pane_id = tab_pane;
            cli.ready.mark();
        }
    }

    // 1. Mid-turn mobile send on a live Codex PTY tab (e.g. Build Automation
    //    waiting in `request_user_input_async` + `sleep`) writes directly to
    //    the PTY instead of returning `mobile::Busy` and deadlocking.
    let outcome = rig
        .manager
        .send_mobile(
            (SESSION, TAB),
            "Go with Dudhatparesh signing identity".into(),
            "Go with Dudhatparesh signing identity".into(),
            Vec::new(),
            permit.clone(),
            None,
        )
        .expect("mid-turn mobile send should steer running PTY CLI instead of returning Busy");
    assert!(outcome.queued, "CLI mid-turn prompt starts marked queued until absorbed");
    let prompt_seq = outcome.events[0].seq;

    let deadline = Instant::now() + Duration::from_secs(60);
    let typed = loop {
        let content = std::fs::read_to_string(&kept).unwrap_or_default();
        if content.contains("Go with Dudhatparesh signing identity") || Instant::now() >= deadline {
            break content;
        }
        std::thread::sleep(MOMENT);
    };
    assert!(
        typed.contains("Go with Dudhatparesh signing identity"),
        "expected PTY to receive mobile follow-up mid-turn, got: {typed:?}"
    );

    // 2. Canceling a mid-turn mobile/shared prompt clears both `echoed` and
    //    `held` without closing the active turn.
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.cancel_shared_prompt(&mut rt, prompt_seq);
        assert!(rt.turn_open, "canceling a mid-turn follow-up must keep the active turn open");
        let Engine::Cli(cli) = &rt.engine else { unreachable!() };
        assert!(!cli.echoed.iter().any(|echo| echo.seq == prompt_seq));
        assert!(!cli.held.contains(&prompt_seq));
    }

    // 3. When a permission ask is pending, mobile still gets `mobile::Busy`
    //    so it never types a prompt into a live permission dialog.
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.pending.insert(
            "ask-1".into(),
            PendingAsk {
                tool_use_id: "tool-1".into(),
                tool_name: "Bash".into(),
                input: serde_json::json!({}),
                suggestions: Vec::new(),
            },
        );
    }
    let blocked = rig
        .manager
        .send_mobile(
            (SESSION, TAB),
            "Should wait behind approval".into(),
            "Should wait behind approval".into(),
            Vec::new(),
            permit.clone(),
            None,
        )
        .expect_err("mobile send must return Busy while a permission ask is pending");
    assert!(
        blocked.is::<crate::local_runtime::mobile::Busy>(),
        "expected mobile::Busy, got: {blocked:#}"
    );

    // 4. Queued behind that ask, the message is not tried over and over by the
    //    owner's loop: it waits, and goes once nothing holds it.
    let tries = || crate::local_runtime::mobile::TRIES.with(std::cell::Cell::get);
    let before = tries();
    assert!(rig.manager.mobile.send_text(&rig.manager, (SESSION, TAB), "Sent while it asked", permit).unwrap(), "it is queued");
    assert_eq!(tries() - before, 1);
    for _ in 0..20 {
        rig.manager.mobile.drain(&rig.manager);
    }
    assert_eq!(tries() - before, 1, "a message that has to wait is not sent again and again");
    assert!(rig.manager.mobile.has_pending());
    rig.rt.lock().unwrap().pending.clear();
    rig.manager.mobile.drain(&rig.manager);
    assert_eq!((tries() - before, rig.manager.mobile.has_pending()), (2, false), "it goes as soon as it may");

    rig.manager.terminals.kill_all();
    lifetime.command("runtime.detach", lease).unwrap();
}
