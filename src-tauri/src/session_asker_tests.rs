//! Whose message a tab's turn is for (#725): an issue pipeline stopped on a
//! person takes only a message known to be a person's for their answer.
use super::*;

#[derive(Default)]
struct Answers(Mutex<usize>);

impl SessionObserver for Answers {
    fn answered(&self, _session: &str, _tab: &str) {
        *self.0.lock().unwrap() += 1;
    }
}

const TEXT: &str = "The check failed. Fix it.";

struct Asked {
    rig: Rig,
    heard: Arc<Answers>,
}

impl Asked {
    fn new() -> Self {
        let heard = Arc::new(Answers::default());
        Self { rig: Rig::observed(claude_tab(None), LISTENS, heard.clone()), heard }
    }

    fn answers(&self) -> usize {
        *self.heard.0.lock().unwrap()
    }

    fn by_person(&self) -> bool {
        self.rig.manager.turn_by_person(SESSION, TAB)
    }

    fn call(&self, method: &str, mut params: Value) -> Result<Value> {
        params["sessionId"] = json!(SESSION);
        params["tabId"] = json!(TAB);
        crate::local_runtime::calls::execute(&self.rig.manager, &self.rig.manager.sink, &format!("runtime.session.{method}"), params)
    }

    /// The CLI reports a prompt submitted, as it does for one the app typed too.
    fn takes(&self, prompt: &str) {
        let token = match &self.rig.rt().lock().unwrap().engine { Engine::Cli(cli) => cli.origin.token.clone(), _ => panic!("CLI") };
        self.rig.manager.on_hook(HookFrame { session: SESSION.into(), tab: TAB.into(), token, event: "UserPromptSubmit".into(), payload: json!({ "prompt": prompt, "source": "user" }) });
    }
}

type Send = fn(&Asked) -> Result<()>;

/// From the cloud, or a paired computer (no member named), as its own app marks it.
fn relayed(asked: &Asked, member: &str, from_agent: bool) -> Result<()> {
    use crate::cloud_agents::AgentOps;
    crate::cloud_agents::ManagerOps { manager: asked.rig.manager.clone(), root: None }.send_attached_by(SESSION, TAB, TEXT, Vec::new(), Vec::new(), member, from_agent)
}

fn someone() -> crate::local_sharing::Person {
    crate::local_sharing::Person { user_id: "sentry".into(), display_name: "Sentry".into(), email: String::new(), email_verified: false, organization_ids: Vec::new() }
}

/// Each way in, by who is known to be behind it.
#[test]
fn only_a_message_known_to_be_a_persons_is_an_answer() {
    let persons: [(&str, Send); 6] = [
        ("the CLI in a person's own terminal", |a| a.rig.manager.send_from_person(SESSION, TAB, TEXT.into(), Vec::new(), None, Vec::new(), None).map(drop)),
        ("the window's composer", |a| a.call("send", json!({ "text": TEXT, "byPerson": true })).map(drop)),
        ("the composer's queue, nothing running", |a| a.call("heldQueue", json!({ "byPerson": true, "change": { "type": "enqueue", "text": TEXT } })).map(drop)),
        ("a member, through the cloud", |a| relayed(a, "member", false)),
        ("the owner of a paired computer", |a| relayed(a, "", false)),
        ("an automation's held message a person sends on", |a| {
            a.rig.rt().lock().unwrap().held_queue.items.push(held::Item { id: "h1".into(), text: TEXT.into(), images: Vec::new(), files: Vec::new(), replaces: None, by_person: false });
            a.rig.manager.change_held(SESSION, TAB, held::Change::SendNow { id: "h1".into() }).map(drop)
        }),
    ];
    let others: [(&str, Send); 7] = [
        ("another session's agent", |a| a.rig.manager.send_from_agent(SESSION, TAB, TEXT.into()).map(drop)),
        ("an automation, a worker's report, the pipeline itself", |a| a.rig.manager.send(SESSION, TAB, TEXT.into(), Vec::new()).map(drop)),
        ("a bot", |a| a.rig.manager.send_from_bot(SESSION, TAB, TEXT.into(), someone(), None).map(drop)),
        ("an agent, through the cloud", |a| relayed(a, "member", true)),
        ("an agent on a paired computer", |a| relayed(a, "", true)),
        ("a send with a time and no sender", |a| a.rig.manager.send_pressed(SESSION, TAB, TEXT.into(), Vec::new(), Some(1), Vec::new()).map(drop)),
        ("a call that does not say who asks", |a| a.call("send", json!({ "text": TEXT, "pressedAt": 1 })).map(drop)),
    ];
    for (person, ways) in [(true, &persons[..]), (false, &others[..])] {
        for (who, send) in ways {
            let asked = Asked::new();
            send(&asked).unwrap_or_else(|error| panic!("{who}: {error:#}"));
            asked.rig.wait(who, || asked.rig.said().iter().any(|line| line == &format!("user: {TEXT}")));
            if person { asked.rig.wait(who, || asked.answers() == 1); }
            assert_eq!((asked.answers(), asked.by_person()), (usize::from(person), person), "{who}");
            // The CLI's own word that it took the prompt does not change whose it is.
            asked.rig.up();
            asked.takes(TEXT);
            assert_eq!((asked.answers() > 0, asked.by_person()), (person, person), "{who}, once taken");
        }
    }
}

/// A phone's message and a share's are known by where they came in.
#[test]
fn a_phone_and_a_share_are_known_by_their_own_way_in() {
    use crate::recovery_log::Origin;
    let asked = Asked::new();
    for (origin, person) in [(Origin::Phone, true), (Origin::Share, true), (Origin::Composer, false), (Origin::ShareHost, false), (Origin::Continuation, false), (Origin::Programmatic, false)] {
        assert_eq!(asked.rig.manager.sender_known(SESSION, TAB, TEXT, origin).unwrap(), person, "{origin:?}");
        asked.rig.rt().lock().unwrap().asker.sending = false;
    }
}

#[test]
fn a_turn_is_whose_message_the_cli_begins_it_with() {
    let asked = Asked::new();
    asked.rig.manager.send_from_agent(SESSION, TAB, TEXT.into()).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    assert_eq!((asked.answers(), asked.by_person()), (0, false));
    // A person writes in the agent's own terminal.
    asked.takes("Use the old name.");
    assert_eq!((asked.answers(), asked.by_person()), (1, true));
    // An agent's message queued behind that turn leaves it theirs, until the CLI begins the next one with it.
    assert!(asked.rig.manager.send_from_agent(SESSION, TAB, "Also bump the version.".into()).unwrap().queued);
    assert!(asked.by_person());
    asked.takes("Also bump the version.");
    assert_eq!((asked.answers(), asked.by_person()), (1, false));
    // Between two turns nobody asked for the next one yet.
    asked.takes("And the owner column.");
    assert!(asked.by_person());
    asked.rig.rt().lock().unwrap().turn_open = false;
    assert!(!asked.by_person());
}
