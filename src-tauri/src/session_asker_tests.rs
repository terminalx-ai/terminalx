//! Whose message a tab's turn is for (#725): an issue pipeline stopped on a
//! person must not take what another session's agent sent for that person's answer.
use super::*;

#[derive(Default)]
struct Answers(Mutex<usize>);

impl SessionObserver for Answers {
    fn answered(&self, _session: &str, _tab: &str) {
        *self.0.lock().unwrap() += 1;
    }
}

fn hook(rig: &Rig, event: &str, payload: Value) {
    let token = match &rig.rt().lock().unwrap().engine { Engine::Cli(cli) => cli.origin.token.clone(), _ => panic!("CLI") };
    rig.manager.on_hook(HookFrame { session: SESSION.into(), tab: TAB.into(), token, event: event.into(), payload });
}

/// The CLI takes `prompt`, and ends the turn it began.
fn turn(rig: &Rig, prompt: &str) {
    hook(rig, "UserPromptSubmit", json!({ "prompt": prompt, "source": "user" }));
    rig.cli_takes(prompt, "Done.");
    hook(rig, "Stop", json!({ "last_assistant_message": "Done." }));
    rig.wait("the turn to end", || !rig.rt().lock().unwrap().turn_open);
}

#[test]
fn an_agents_message_answers_nothing_neither_when_sent_nor_when_the_cli_takes_it() {
    let heard = Arc::new(Answers::default());
    let rig = Rig::observed(claude_tab(None), LISTENS, heard.clone());
    let answers = || *heard.0.lock().unwrap();
    rig.manager.send(SESSION, TAB, "Add the function.".into(), Vec::new()).unwrap();
    assert_eq!(answers(), 1, "a person's message is one");
    rig.up();
    turn(&rig, "Add the function.");
    assert!(!rig.manager.turn_by_agent(SESSION, TAB));

    let before = answers();
    let sent = rig.manager.send_from_agent(SESSION, TAB, "The check failed. Fix it.".into()).unwrap();
    assert!(sent.events.iter().any(|event| matches!(&event.payload, Payload::UserMessage { text, .. } if text == "The check failed. Fix it.")), "it arrives like any other");
    assert!(rig.manager.turn_by_agent(SESSION, TAB));
    hook(&rig, "UserPromptSubmit", json!({ "prompt": "The check failed. Fix it.", "source": "user" }));
    assert!(rig.manager.turn_by_agent(SESSION, TAB));
    assert_eq!(answers(), before);

    // Mid-turn, a person writes in the agent's own terminal: that turn is theirs.
    hook(&rig, "UserPromptSubmit", json!({ "prompt": "Use the old name.", "source": "user" }));
    assert_eq!(answers(), before + 1);
    assert!(!rig.manager.turn_by_agent(SESSION, TAB));
    // An agent's message queued behind it leaves it theirs, until the CLI begins the next turn with it.
    assert!(rig.manager.send_from_agent(SESSION, TAB, "Also bump the version.".into()).unwrap().queued);
    assert!(!rig.manager.turn_by_agent(SESSION, TAB));
    hook(&rig, "UserPromptSubmit", json!({ "prompt": "Also bump the version.", "source": "user" }));
    assert!(rig.manager.turn_by_agent(SESSION, TAB));
    assert_eq!(answers(), before + 1);
}
