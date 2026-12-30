//! Whose message a tab's turn is for (#725): an issue pipeline stopped on a
//! person takes only a message known to be a person's for their answer.
use super::*;

#[derive(Default)]
struct Answers(Mutex<usize>, Mutex<usize>, Mutex<usize>);

impl SessionObserver for Answers {
    fn answered(&self, _session: &str, _tab: &str) {
        *self.0.lock().unwrap() += 1;
    }

    fn person_sent(&self, _session: &str, _tab: &str) {
        *self.1.lock().unwrap() += 1;
    }

    fn turn_started(&self, _session: &str, _tab: &str) {
        *self.2.lock().unwrap() += 1;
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

    /// Messages a person was heard to send, delivered or not.
    fn sent(&self) -> usize {
        *self.heard.1.lock().unwrap()
    }

    /// Non-person turns reported as started.
    fn turns_started(&self) -> usize {
        *self.heard.2.lock().unwrap()
    }

    fn by_person(&self) -> bool {
        self.rig.manager.turn_by_person(SESSION, TAB)
    }

    fn call(&self, method: &str, mut params: Value) -> Result<Value> {
        params["sessionId"] = json!(SESSION);
        params["tabId"] = json!(TAB);
        crate::local_runtime::calls::execute(&self.rig.manager, &self.rig.manager.sink, &format!("runtime.session.{method}"), params)
    }

    /// The CLI records `prompt`, answers it, and ends the turn.
    fn ends(&self, prompt: &str) {
        self.rig.cli_takes(prompt, "Done.");
        self.hook("Stop", json!({ "last_assistant_message": "Done." }));
        self.rig.wait("the turn to end", || !self.rig.rt().lock().unwrap().turn_open);
    }

    /// The CLI records that the account's limit is reached, in the words and fields Claude Code has for it,
    /// and ends the turn.
    fn reaches_its_limit(&self) {
        let resets = chrono::Utc::now().timestamp() + 3_600;
        let path = self.rig.transcript();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let record = json!({
            "parentUuid": "u-1", "isSidechain": false, "type": "assistant", "uuid": "limit", "cwd": self.rig.checkout, "sessionId": CONVERSATION,
            "isApiErrorMessage": true, "error": "rate_limit", "apiError": "usage_limit_reached", "apiErrorStatus": 429,
            "quotaLimits": { "status": "rejected", "resetsAt": resets, "rateLimitType": "five_hour" },
            "message": { "id": "m-limit", "role": "assistant", "content": [{ "type": "text", "text": "You've hit your session limit" }] },
        });
        use std::io::Write;
        std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(format!("{record}\n").as_bytes()).unwrap();
        self.hook("Stop", json!({}));
        self.rig.wait("the turn to end", || !self.rig.rt().lock().unwrap().turn_open);
    }

    /// The CLI reports a prompt submitted, as it does for one the app typed too.
    fn takes(&self, prompt: &str) {
        self.hook("UserPromptSubmit", json!({ "prompt": prompt, "source": "user" }));
    }

    fn hook(&self, event: &str, payload: Value) {
        let token = match &self.rig.rt().lock().unwrap().engine { Engine::Cli(cli) => cli.origin.token.clone(), _ => panic!("CLI") };
        self.rig.manager.on_hook(HookFrame { session: SESSION.into(), tab: TAB.into(), token, event: event.into(), payload });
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
            if person { asked.rig.wait(who, || asked.answers() == 1); } else { asked.rig.wait(who, || asked.turns_started() >= 1); }
            assert_eq!((asked.answers(), asked.by_person()), (usize::from(person), person), "{who}");
            // The CLI's own word that it took the prompt does not change whose it is.
            asked.rig.up();
            asked.takes(TEXT);
            assert_eq!((asked.answers() > 0, asked.by_person()), (person, person), "{who}, once taken");
            assert_eq!(asked.turns_started() > 0, !person, "{who}, turn_started");
        }
    }
}

/// Said when it is sent and not when the agent has it, in both kinds of chat:
/// an Autopilot run must not take the turn that ends meanwhile for silence.
#[test]
fn a_persons_message_is_heard_as_it_is_sent_into_a_running_turn() {
    const RUN: &str = "run-1";
    let write = |asked: &Asked| asked.rig.manager.send_from_person(SESSION, TAB, "Wait, do not merge this yet.".into(), Vec::new(), None, Vec::new(), None);
    // An agent in a terminal.
    let asked = Asked::new();
    asked.rig.manager.send_from_pipeline(SESSION, TAB, TEXT.into(), RUN).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    assert_eq!(asked.sent(), 0, "the run's own request");
    write(&asked).unwrap();
    assert_eq!(asked.sent(), 1);
    assert!(!asked.rig.manager.turn_by_pipeline(SESSION, TAB, RUN));
    asked.rig.manager.send_from_agent(SESSION, TAB, "Also bump the version.".into()).unwrap();
    assert_eq!(asked.sent(), 1, "an agent's");
    drop(asked);

    // A structured chat, whose agent does not take it: it was sent all the same.
    let asked = Asked::new();
    {
        let rt = asked.rig.rt();
        let mut rt = rt.lock().unwrap();
        rt.engine = Engine::OpenCode(opencode::OpenCode::new(1, "/unused", None, None, "manual"));
        rt.turn_open = true;
        rt.asker.pipeline = Some(RUN.into());
    }
    let _ = write(&asked);
    assert_eq!(asked.sent(), 1);
}

/// An agent stopped for good says nothing more, which must not be taken for
/// having nothing to say either. One that ends with the whole runtime was not
/// stopped for what it did.
#[test]
fn an_agent_that_is_stopped_is_heard_of_as_a_message_is() {
    let asked = Asked::new();
    asked.rig.manager.send_from_pipeline(SESSION, TAB, TEXT.into(), "run-1").unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    assert_eq!(asked.sent(), 0);
    asked.call("stop", json!({})).unwrap();
    assert_eq!(asked.sent(), 1, "as the app and a paired computer do it");
    asked.rig.manager.begin_shutdown();
    let _ = asked.rig.manager.stop(SESSION, TAB);
    assert_eq!(asked.sent(), 1);
}

/// A phone's message and a share's are known by where they came in.
#[test]
fn a_phone_and_a_share_are_known_by_their_own_way_in() {
    use crate::recovery_log::Origin;
    for (origin, person) in [(Origin::Phone, true), (Origin::Share, true), (Origin::Composer, false), (Origin::ShareHost, false), (Origin::Continuation, false), (Origin::Programmatic, false)] {
        assert_eq!(CameFrom::from(origin).by_person, person, "{origin:?}");
    }
}

/// After a rate limit the app sends "continue" by itself (#2035), even where a
/// person had asked for the turn it resumes.
#[test]
fn the_apps_own_continuation_after_a_limit_is_no_answer() {
    let asked = Asked::new();
    asked.rig.manager.send_from_person(SESSION, TAB, TEXT.into(), Vec::new(), None, Vec::new(), None).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    assert!(asked.by_person());
    asked.ends(TEXT);
    let answers = asked.answers();

    let now = 1_900_000_000_000;
    let resumes = asked.rig.manager.auto_resume();
    resumes.arm_at(crate::session_recovery::ArmAutoResumeRequest {
        session_id: SESSION.into(), tab_id: TAB.into(), resets_at_ms: now, window: None, is_swarm_worker: false, swarm_id: None, worker_name: None,
    }, now).unwrap();
    let sent = resumes.process_due(now + 3_600_000);
    assert_eq!(sent, 1, "{:?}", resumes.get(SESSION, TAB));
    asked.rig.wait("the continuation", || asked.rig.said().iter().filter(|line| line.starts_with("user: ")).count() == 2);
    assert_eq!((asked.answers(), asked.by_person()), (answers, false));
}

/// A turn that lost its provider goes on by itself: only one its owner began, and none a person stopped.
#[test]
fn a_turn_that_lost_its_connection_goes_on_by_itself() {
    let lost = |status: TurnStatus| Payload::TurnCompleted { status, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: Some("API Error: Connection error.".into()) };
    let ended = |send: fn(&Asked), payload: Payload| {
        let asked = Asked::new();
        send(&asked);
        asked.rig.up();
        asked.takes(TEXT);
        let rt = asked.rig.rt();
        asked.rig.manager.apply(&mut rt.lock().unwrap(), payload, None);
        asked
    };
    let owner: fn(&Asked) = |asked| drop(asked.rig.manager.send_from_person(SESSION, TAB, TEXT.into(), Vec::new(), None, Vec::new(), None).unwrap());
    let entry = |asked: &Asked| asked.rig.manager.auto_resume().get(SESSION, TAB);

    let asked = ended(owner, lost(TurnStatus::Error));
    asked.rig.wait("the timer", || entry(&asked).is_some());
    let armed = entry(&asked).unwrap();
    assert!(armed.status.is_pending() && armed.cut_off.is_some(), "{armed:?}");
    assert_eq!(asked.rig.manager.auto_resume().process_due(armed.resume_at_ms), 1);
    asked.rig.wait("the message", || asked.rig.said().iter().any(|line| line.starts_with("user: The connection was lost in the middle of your last turn")));
    drop(asked);

    let member: fn(&Asked) = |asked| relayed(asked, "member", false).unwrap();
    for (what, send, payload) in [("a person stopped it", owner, lost(TurnStatus::Aborted)), ("somebody else's turn", member, lost(TurnStatus::Error))] {
        let asked = ended(send, payload);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(entry(&asked), None, "{what}");
    }
}

/// A session that acts for a new bot, and the bot's id.
fn of_a_bot(asked: &Asked) -> String {
    let mut settings = store::settings::load();
    settings.experimental.bots = true;
    store::settings::save(&settings).unwrap();
    let bot = crate::bots::chat::hire(asked.rig.manager.sink.as_ref(), "cto", "Atlas").unwrap().id;
    index::update_session(SESSION, |session| { crate::bots::chat::set_session_bot(session, &serde_json::from_value(json!({ "id": bot })).unwrap()); Ok(()) }).unwrap();
    bot
}

/// How a turn is cut off with nobody having chosen it.
#[derive(Clone, Copy, Debug)]
enum Cut {
    LostConnection,
    UsageLimit,
}

/// Whether the session goes on by itself after `cut`, once `of` made it somebody's.
fn goes_on_after(cut: Cut, of: &dyn Fn(&Asked)) -> bool {
    let asked = Asked::new();
    // As an automation, a run's lead and a pipeline send: it counts as the owner's turn.
    asked.rig.manager.send(SESSION, TAB, TEXT.into(), Vec::new()).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    of(&asked);
    match cut {
        Cut::LostConnection => {
            let lost = Payload::TurnCompleted { status: TurnStatus::Error, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: Some("API Error: Connection error.".into()) };
            asked.rig.manager.apply(&mut asked.rig.rt().lock().unwrap(), lost, None);
        }
        Cut::UsageLimit => asked.reaches_its_limit(),
    }
    let timer = || asked.rig.manager.auto_resume().get(SESSION, TAB);
    let until = Instant::now() + Duration::from_millis(600);
    while timer().is_none() && Instant::now() < until { std::thread::sleep(Duration::from_millis(20)); }
    timer().is_some()
}

/// What an automation, a run or a review reports on has failed by then, and may be in other hands: nobody
/// would time out or report an agent that went on. A paused bot starts nothing. The same after a usage limit
/// as after a lost connection.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_turn_that_was_cut_off_leaves_work_that_others_report_on_alone() {
    let mark = |change: fn(&mut index::SessionEntry)| index::update_session(SESSION, |session| { change(session); Ok(()) }).unwrap();
    type Case<'a> = (&'a str, &'a dyn Fn(&Asked));
    let pipeline = |role: &str| {
        let mut run = json!({
            "id": "run", "projectPath": "/nonexistent-project", "branch": "topic", "author": { "sessionId": "somebody", "tabId": "else" },
            "stage": "work", "state": "working", "stopped": false, "maxRounds": 3, "created": index::now(), "modified": index::now(),
        });
        run[role] = json!({ "sessionId": SESSION, "tabId": TAB });
        crate::issue_pipeline::store::insert(&serde_json::from_value(run).unwrap()).unwrap();
    };
    for cut in [Cut::LostConnection, Cut::UsageLimit] {
        assert!(goes_on_after(cut, &|_| {}), "an ordinary session, {cut:?}");
        assert!(goes_on_after(cut, &|_| pipeline("author")), "the author of a pull request, {cut:?}");
        assert!(goes_on_after(cut, &|asked| drop(of_a_bot(asked))), "a bot's chat, {cut:?}");
        let others: [Case; 5] = [
            ("an automation's session", &|_| mark(|session| session.automation = Some(index::AutomationRef { id: "a".into(), name: "Nightly".into(), run_id: "r".into(), run_number: 1 }))),
            ("a run's worker", &|_| mark(|session| session.mark_run_worker())),
            ("a reviewer", &|_| pipeline("reviewer")),
            ("a resolver of conflicts", &|_| pipeline("resolver")),
            ("a paused bot's chat", &|asked| {
                let bot = of_a_bot(asked);
                crate::bots::pause_from(asked.rig.manager.sink.as_ref(), &bot, "owner", "window").unwrap();
            }),
        ];
        for (who, of) in others { assert!(!goes_on_after(cut, of), "{who}, {cut:?}"); }
    }
}

/// A usage limit ends an automation's run as failed at once: its session does not go on behind that, now or
/// when the limit resets, and the run stays as it ended.
#[test]
fn a_run_that_reached_a_usage_limit_has_failed_and_stays_so() {
    use crate::store::automations as runs;
    let observer = Arc::new(crate::issue_pipeline::runtime::RuntimeObserver::default());
    let asked = Asked { rig: Rig::observed(claude_tab(None), LISTENS, observer.clone()), heard: Arc::default() };
    let (sink, sessions) = (asked.rig.manager.sink.clone(), asked.rig.manager.clone());
    observer.attach_local_automations(crate::automations::RuntimeHost { sink, sessions });
    runs::insert_run(serde_json::from_value(json!({ "runId": "r", "runNumber": 1, "automationId": "a", "trigger": "scheduled", "status": "running", "sessionId": SESSION, "tabId": TAB })).unwrap()).unwrap();
    index::update_session(SESSION, |session| { session.automation = Some(index::AutomationRef { id: "a".into(), name: "Nightly".into(), run_id: "r".into(), run_number: 1 }); Ok(()) }).unwrap();
    asked.rig.manager.send(SESSION, TAB, TEXT.into(), Vec::new()).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    asked.reaches_its_limit();
    let run = || runs::list_runs("a").unwrap().remove(0);
    asked.rig.wait("the run to end", || run().status == crate::automations::AutomationRunStatus::Failed);
    let ended = run();
    assert_eq!(ended.error.as_deref(), Some(RecoveryKind::UsageLimit.message()));
    std::thread::sleep(Duration::from_millis(400));
    let resumes = asked.rig.manager.auto_resume();
    assert_eq!(resumes.get(SESSION, TAB), None);
    assert_eq!(resumes.process_due(chrono::Utc::now().timestamp_millis() + 24 * 3_600_000), 0);
    assert_eq!(run(), ended);
}

/// An owner's message that waits behind the turn does not keep the session from going on after a limit: the
/// turn that goes on is what sends it.
#[test]
fn a_message_that_waits_does_not_hold_up_going_on_after_a_limit() {
    assert!(goes_on_after(Cut::UsageLimit, &|asked| {
        asked.rig.rt().lock().unwrap().held_queue.items.push(held::Item { id: "h1".into(), text: "Then the docs.".into(), images: Vec::new(), files: Vec::new(), replaces: None, by_person: true });
    }));
}

/// Paused while its chat waits to go on, with no agent running: the pause puts that away, and one that was
/// only written down is seen when the time comes.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bot_paused_while_its_chat_waits_does_not_go_on() {
    let now = crate::session_recovery::AutoResumeWorker::now();
    let waits = |asked: &Asked| {
        let (resumes, cut) = (asked.rig.manager.auto_resume(), cut_off::CutOff { cause: cut_off::Cause::Restarted, unfinished: Vec::new() });
        let req = crate::session_recovery::ArmAutoResumeRequest { session_id: SESSION.into(), tab_id: TAB.into(), resets_at_ms: 0, window: None, is_swarm_worker: false, swarm_id: None, worker_name: None };
        assert!(resumes.continue_cut_off(req, cut, 0, resumes.tab_revision(SESSION, TAB), now).unwrap().is_some_and(|entry| entry.status.is_pending()));
        assert!(!asked.rig.manager.is_running(SESSION, TAB));
        resumes
    };
    let said_nothing = |asked: &Asked| assert!(!asked.rig.said().iter().any(|line| line.starts_with("user: ")), "{:?}", asked.rig.said());

    let asked = Asked::new();
    let bot = of_a_bot(&asked);
    let resumes = waits(&asked);
    let call = |operation: &str| crate::bots::enforce::call(&asked.rig.manager, operation, &json!({ "id": bot })).unwrap();
    call("pause");
    assert!(!resumes.get(SESSION, TAB).unwrap().status.is_pending());
    call("resume");
    assert_eq!(resumes.process_due(now + 3_600_000), 0, "a resume is no word to go on");
    said_nothing(&asked);
    drop(asked);

    let asked = Asked::new();
    let bot = of_a_bot(&asked);
    let resumes = waits(&asked);
    crate::bots::pause_from(asked.rig.manager.sink.as_ref(), &bot, "owner", "window").unwrap();
    assert_eq!(resumes.process_due(now + 3_600_000), 0);
    said_nothing(&asked);
}

/// The runtime ended under a turn: the next one takes it up, once, and not one that ended or was stopped.
#[test]
fn a_turn_that_a_restart_cut_off_is_taken_up_once() {
    let asked = Asked::new();
    let manager = &asked.rig.manager;
    manager.send_from_person(SESSION, TAB, TEXT.into(), Vec::new(), None, Vec::new(), None).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    let resumes = manager.auto_resume();
    let (kept, none) = (HashSet::from([(SESSION.to_string(), TAB.to_string())]), HashSet::new());
    manager.continue_cut_off_turns(&kept, &none);
    assert_eq!(resumes.get(SESSION, TAB), None, "handed over, it still runs");
    // As the next runtime finds the tab: no agent in it, and no end in its transcript.
    {
        let rt = asked.rig.rt();
        let mut rt = rt.lock().unwrap();
        rt.turn_open = false;
        rt.turn_local_owner_generation = None;
    }
    manager.continue_cut_off_turns(&HashSet::new(), &none);
    let armed = resumes.get(SESSION, TAB).expect("it goes on by itself");
    assert!(armed.status.is_pending() && armed.cut_off.is_some_and(|cut_off| cut_off.cause == cut_off::Cause::Restarted));
    resumes.cancel(SESSION, TAB, "user_cancelled").unwrap();
    manager.continue_cut_off_turns(&HashSet::new(), &none);
    assert!(!resumes.get(SESSION, TAB).unwrap().status.is_pending(), "once, and a person's no holds");
}

/// A person's send that goes nowhere leaves nothing for the next one to be taken for.
#[test]
fn a_persons_send_that_fails_lends_nothing_to_an_agents_after_it() {
    let asked = Asked::new();
    let person = |text: &str, files| asked.rig.manager.send_from_person(SESSION, TAB, text.into(), Vec::new(), None, files, None);
    // Before admission: a file that is not the session's.
    assert!(person("With a file.", vec![crate::events::FileRef { path: "/nowhere/gone.txt".into(), name: "gone.txt".into(), media_type: None, size: None }]).is_err());
    // Under it: the tab is being moved to another computer.
    asked.rig.manager.handoff_fences().try_fence(SESSION, TAB, "handoff-1", "elsewhere", 1).unwrap();
    assert!(person("Fix it.", Vec::new()).is_err());
    assert!(asked.rig.manager.handoff_fences().unfence(SESSION, TAB, "handoff-1"));
    // And refused where the tab is asked last.
    asked.rig.rt().lock().unwrap().stopping = true;
    assert!(person("Fix it.", Vec::new()).is_err());
    asked.rig.rt().lock().unwrap().stopping = false;
    assert!(asked.rig.rt().lock().unwrap().asker.sent.is_empty());

    asked.rig.manager.send(SESSION, TAB, TEXT.into(), Vec::new()).unwrap();
    assert_eq!((asked.answers(), asked.by_person()), (0, false));
    asked.rig.up();
    asked.takes(TEXT);
    assert_eq!((asked.answers(), asked.by_person()), (0, false));
}

/// What the CLI reports of an agent's message need not be what was typed.
#[test]
fn an_agents_message_is_known_however_the_cli_reports_it() {
    let long = "a line of a pasted log\n".repeat(4_000);
    let cases = [
        ("line ends", "Fix it.\nRun the tests.\n\nThen stop.", "Fix it.\r\nRun the tests.\r\n\r\nThen stop.".to_string()),
        ("line ends of one character", "Fix it.\nRun the tests.", "Fix it.\rRun the tests.".into()),
        ("spaces at the end", "Fix it.  \n\n", "Fix it.".into()),
        ("lines joined", "Fix it.\n  Run the tests.", "Fix it. Run the tests.".into()),
        ("a tab as spaces", "a:\n\tb", "a:\n    b".into()),
        ("a long text", long.as_str(), long.trim_end().to_string()),
        ("a long text named in its place", long.as_str(), "[Pasted text #1 +4000 lines]".into()),
        ("a long text cut short", long.as_str(), long[..2_000].to_string()),
        ("an image label before it", "Fix it.", "[Image #1] Fix it.".into()),
        ("file paths after it", "Fix it.", "Fix it.\n\nAttached files:\n/work/attachments/log.txt".into()),
        ("another prompt joined to it", "Fix it.", "Use the old name.\nFix it.".into()),
        ("other words in its place", "Fix it.", "Expanded by the CLI".into()),
    ];
    for (how, sent, reported) in cases {
        let mut asker = Asker::default();
        asker.sent.push(SentText { seq: Some(1), by_person: false, pipeline: None, text: bare(sent) });
        assert!(!asker.submitted(&reported, true), "{how}");
        // Still so with a person's own message waiting beside it, joined in or not.
        asker.sent.push(SentText { seq: Some(2), by_person: true, pipeline: None, text: bare("Use the new name.") });
        assert!(!asker.submitted(&reported, true), "{how}, beside a person's");
        assert!(!asker.submitted(&format!("Use the new name.\n{sent}"), true), "{how}, joined to a person's");
        assert!(asker.submitted("Use the new name.\r\n", true), "{how}: the person's own is theirs");
        // Taken, it no longer stands in a person's way.
        asker.settle(|seq| seq != 1);
        assert!(asker.submitted("Typed in the terminal.", true), "{how}: a person's after it");
        assert!(!asker.submitted("Typed in the terminal.", false), "the CLI's own turn is nobody's");
    }
}

#[test]
fn a_turn_is_whose_message_the_cli_begins_it_with() {
    let asked = Asked::new();
    asked.rig.manager.send_from_agent(SESSION, TAB, TEXT.into()).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    assert_eq!((asked.answers(), asked.by_person()), (0, false));
    // Its turn ends, and a person writes in the agent's own terminal.
    asked.ends(TEXT);
    asked.takes("Use the old name.");
    assert_eq!((asked.answers(), asked.by_person()), (1, true));
    // An agent's message queued behind that turn leaves it theirs, until the CLI begins the next one with it.
    assert!(asked.rig.manager.send_from_agent(SESSION, TAB, "Also bump the version.".into()).unwrap().queued);
    assert!(asked.by_person());
    asked.takes("Also bump the version.");
    assert_eq!((asked.answers(), asked.by_person()), (1, false));
    // Between two turns nobody asked for the next one yet.
    asked.rig.rt().lock().unwrap().asker.turn = true;
    assert!(asked.by_person());
    asked.rig.rt().lock().unwrap().turn_open = false;
    assert!(!asked.by_person());
}

/// An Autopilot run pushes what its own request brought about, and nothing a
/// person or another agent had a hand in.
#[test]
fn a_turn_is_a_runs_own_only_when_its_request_alone_began_it() {
    const RUN: &str = "run-1";
    let asked = Asked::new();
    let own = |asked: &Asked| asked.rig.manager.turn_by_pipeline(SESSION, TAB, RUN);
    asked.rig.manager.send_from_pipeline(SESSION, TAB, TEXT.into(), RUN).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    assert!(own(&asked) && !asked.by_person() && asked.answers() == 0);
    assert!(!asked.rig.manager.turn_by_pipeline(SESSION, TAB, "run-2"), "another run's");
    // It stays that turn's once it has ended: the run looks only then.
    asked.ends(TEXT);
    assert!(own(&asked));
    asked.takes("Use the old name.");
    assert!(!own(&asked), "a person wrote in the agent's own terminal after it");
}

#[test]
fn a_runs_request_joined_with_another_message_is_not_its_own_turn() {
    let sent = |text: &str, pipeline: Option<&str>| SentText { seq: Some(1), by_person: pipeline.is_none(), pipeline: pipeline.map(str::to_owned), text: bare(text) };
    let own = |sent: Vec<SentText>, prompt: &str, typed: bool| {
        let mut asker = Asker { sent, ..Asker::default() };
        asker.submitted(prompt, typed);
        asker.pipeline
    };
    let run = || sent(TEXT, Some("run-1"));
    assert_eq!(own(vec![run()], TEXT, true).as_deref(), Some("run-1"));
    assert_eq!(own(vec![run()], &format!("\n\n<pasted_content id=\"ca15\">\n{TEXT}\n</pasted_content id=\"ca15\">\n"), true).as_deref(), Some("run-1"), "Claude Code bracketed paste wrapper");
    assert_eq!(own(vec![run()], &format!("Pre-typed.\n<pasted_content id=\"ca15\">\n{TEXT}\n</pasted_content id=\"ca15\">\n"), true), None, "pre-typed terminal text outside paste wrapper");
    assert_eq!(own(vec![run()], TEXT, false), None, "a turn the CLI began by itself");
    assert_eq!(own(vec![run()], "Something else.", true), None);
    assert_eq!(own(vec![run()], &format!("Pre-typed in composer.\n{TEXT}"), true), None, "pre-typed terminal input joined in");
    assert_eq!(own(vec![run(), sent("Use the new name.", None)], &format!("{TEXT}\nUse the new name."), true), None);
    assert_eq!(own(vec![run(), sent("Use the new name.", None)], TEXT, true), None, "another message may have gone with it");
}

#[test]
fn a_failed_or_interrupted_pipeline_send_loses_turn_attribution() {
    const RUN: &str = "run-1";
    let asked = Asked::new();
    // Refused send leaves no stale pipeline attribution.
    asked.rig.rt().lock().unwrap().stopping = true;
    assert!(asked.rig.manager.send_from_pipeline(SESSION, TAB, TEXT.into(), RUN).is_err());
    asked.rig.rt().lock().unwrap().stopping = false;
    assert!(!asked.rig.manager.turn_by_pipeline(SESSION, TAB, RUN));

    // A message arriving mid-turn on a CLI tab clears the pipeline's sole ownership of that turn.
    asked.rig.manager.send_from_pipeline(SESSION, TAB, TEXT.into(), RUN).unwrap();
    asked.rig.up();
    asked.takes(TEXT);
    assert!(asked.rig.manager.turn_by_pipeline(SESSION, TAB, RUN));
    let _ = asked.rig.manager.send_from_person(SESSION, TAB, "Also change the title.".into(), Vec::new(), None, Vec::new(), None).unwrap();
    assert!(!asked.rig.manager.turn_by_pipeline(SESSION, TAB, RUN));
}

#[test]
fn queued_prompts_keep_per_message_provenance_and_reopened_structured_turns_clear_stale_person_turn() {
    // Queuing a person prompt behind an agent prompt must never promote the agent prompt,
    // and dispatching each queued prompt restores only its own provenance.
    let mut asker = Asker::default();
    asker.sent.push(SentText { seq: Some(10), by_person: false, pipeline: None, text: bare("Agent check") });
    asker.sent.push(SentText { seq: Some(11), by_person: true, pipeline: None, text: bare("Person fix") });
    assert!(!asker.begin_queued(10));
    assert!(!asker.turn);
    assert!(asker.begin_queued(11));
    assert!(asker.turn);
    // An unknown/restored queue seq fails closed.
    assert!(!asker.begin_queued(99));
    assert!(!asker.turn);

    // Reopening a closed StructuredStdio turn via a provider event clears stale asker.turn.
    let asked = Asked::new();
    let rt_arc = asked.rig.rt();
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.engine = Engine::StructuredStdio(crate::structured_chat::TabStructuredState {
            session_key: "sk-1".into(),
            provider: crate::structured_chat::provider::ProviderKind::Claude,
            provider_session_id: Some("ps-1".into()),
        });
        rt.turn_open = false;
        rt.asker.turn = true;
        rt.asker.pipeline = Some("run-1".into());
    }
    assert!(asked.by_person(), "stale turn before reactive wakeup");
    let streamed = Mutex::new(String::new());
    asked.rig.manager.handle_structured_stdio_event(
        &rt_arc,
        SESSION,
        TAB,
        &crate::structured_chat::provider::StructuredEvent::TokenDelta {
            block_id: None,
            text: "Reactive wakeup.".into(),
        },
        &streamed,
    );
    assert!(!asked.by_person(), "reopened structured turn must clear stale asker.turn");
    assert!(!asked.rig.manager.turn_by_pipeline(SESSION, TAB, "run-1"));
    assert_eq!(asked.answers(), 0);
    assert_eq!(asked.turns_started(), 1);
}

#[test]
fn pipeline_continuation_survives_unbroken_background_wakeups_without_granting_person_authority() {
    let bg_task = || crate::events::BackgroundTask {
        id: "bg-1".into(),
        label: Some("cargo test".into()),
        kind: Some("background".into()),
        command: Some("cargo test".into()),
        output_file: None,
    };

    // 1. Structured reactive wakeup inherits pipeline provenance ONLY when the prior
    // pipeline turn ended normally with active background work, and never sets by_person.
    let asked = Asked::new();
    let rt_arc = asked.rig.rt();
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.engine = Engine::StructuredStdio(crate::structured_chat::TabStructuredState {
            session_key: "sk-1".into(),
            provider: crate::structured_chat::provider::ProviderKind::Claude,
            provider_session_id: Some("ps-1".into()),
        });
        rt.open_turn();
        rt.asker.turn = false;
        rt.asker.pipeline = Some("run-1".into());
        // Turn 1's own already-delivered SentText must be settled by settle_asker.
        rt.asker.sent.push(SentText { seq: Some(1), by_person: false, pipeline: Some("run-1".into()), text: bare("fix ci") });
        rt.structured_bg_tasks.insert("bg-1".into(), bg_task());
    }
    let streamed = Mutex::new(String::new());
    asked.rig.manager.handle_structured_stdio_event(
        &rt_arc,
        SESSION,
        TAB,
        &crate::structured_chat::provider::StructuredEvent::TurnCompleted {
            turn_id: None,
            status: crate::structured_chat::provider::StructuredTurnStatus::Completed,
            final_text: Some("Waiting on cargo test.".into()),
            usage: None,
        },
        &streamed,
    );
    assert!(asked.rig.manager.turn_by_pipeline(SESSION, TAB, "run-1"));
    assert!(!asked.by_person());

    // Background task finishes and triggers a reactive wakeup reopening the closed turn.
    rt_arc.lock().unwrap().structured_bg_tasks.clear();
    asked.rig.manager.handle_structured_stdio_event(
        &rt_arc,
        SESSION,
        TAB,
        &crate::structured_chat::provider::StructuredEvent::TokenDelta {
            block_id: None,
            text: "Tests finished.".into(),
        },
        &streamed,
    );
    assert!(asked.rig.manager.turn_by_pipeline(SESSION, TAB, "run-1"), "unbroken reactive wakeup must keep pipeline provenance");
    assert!(!asked.by_person(), "reactive wakeup must never grant person authority");

    // Once that follow-up turn finishes with no remaining background work, a later wakeup does NOT inherit pipeline provenance.
    asked.rig.manager.handle_structured_stdio_event(
        &rt_arc,
        SESSION,
        TAB,
        &crate::structured_chat::provider::StructuredEvent::TurnCompleted {
            turn_id: None,
            status: crate::structured_chat::provider::StructuredTurnStatus::Completed,
            final_text: Some("Done.".into()),
            usage: None,
        },
        &streamed,
    );
    asked.rig.manager.handle_structured_stdio_event(
        &rt_arc,
        SESSION,
        TAB,
        &crate::structured_chat::provider::StructuredEvent::TokenDelta {
            block_id: None,
            text: "Unrelated later wakeup.".into(),
        },
        &streamed,
    );
    assert!(!asked.rig.manager.turn_by_pipeline(SESSION, TAB, "run-1"), "turn without background work must not arm continuation");

    // 2. An intervening non-pipeline prompt clears pipeline_continuation so a later wakeup cannot reuse it.
    {
        let mut rt = rt_arc.lock().unwrap();
        rt.turn_open = false;
        rt.asker.pipeline = Some("run-1".into());
        rt.asker.pipeline_continuation = Some("run-1".into());
    }
    asked.rig.manager.note_sent(SESSION, TAB, "Another agent message", crate::recovery_log::Origin::Programmatic.into()).unwrap();
    assert!(!asked.rig.manager.turn_by_pipeline(SESSION, TAB, "run-1"));
    assert_eq!(rt_arc.lock().unwrap().asker.pipeline_continuation, None);
    drop(asked);

    // 3. CLI self-started turn (typed = false) inherits armed pipeline_continuation when sent is empty,
    // and never grants person authority or survives an intervening sent prompt.
    let mut asker = Asker {
        turn: false,
        pipeline: Some("run-1".into()),
        pipeline_continuation: Some("run-1".into()),
        sent: Vec::new(),
    };
    assert!(!asker.submitted("<task-notification>done</task-notification>", false));
    assert_eq!(asker.pipeline.as_deref(), Some("run-1"));
    assert_eq!(asker.pipeline_continuation, None);

    asker.pipeline_continuation = Some("run-1".into());
    asker.sent.push(SentText { seq: Some(2), by_person: true, pipeline: None, text: bare("Hold on") });
    assert!(!asker.submitted("<task-notification>done</task-notification>", false));
    assert_eq!(asker.pipeline, None);
    assert_eq!(asker.pipeline_continuation, None);

    // 4. Swarm board wake inherits armed pipeline_continuation while idle (and never grants person authority).
    let asked_swarm = Asked::new();
    let swarm_rt = asked_swarm.rig.rt();
    {
        let mut rt = swarm_rt.lock().unwrap();
        rt.turn_open = false;
        rt.asker.pipeline = Some("run-1".into());
        rt.asker.pipeline_continuation = Some("run-1".into());
        rt.asker.sent.push(SentText { seq: Some(1), by_person: false, pipeline: Some("run-1".into()), text: bare("fix ci") });
    }
    asked_swarm.rig.manager.send_from_swarm_wake(SESSION, TAB, "Board wake".into()).unwrap();
    asked_swarm.rig.up();
    asked_swarm.takes("Board wake");
    assert!(asked_swarm.rig.manager.turn_by_pipeline(SESSION, TAB, "run-1"));
    assert!(!asked_swarm.by_person());

    // 5. Swarm board wake does NOT inherit pipeline_continuation when held_queue has waiting items.
    {
        let mut rt = swarm_rt.lock().unwrap();
        rt.turn_open = false;
        rt.asker.pipeline = Some("run-1".into());
        rt.asker.pipeline_continuation = Some("run-1".into());
        rt.held_queue.items.push(held::Item {
            id: "h-held".into(),
            text: "Person queued note".into(),
            images: Vec::new(),
            files: Vec::new(),
            replaces: None,
            by_person: true,
        });
    }
    asked_swarm.rig.manager.send_from_swarm_wake(SESSION, TAB, "Board wake with held item".into()).unwrap();
    assert!(!asked_swarm.rig.manager.turn_by_pipeline(SESSION, TAB, "run-1"));
    assert_eq!(swarm_rt.lock().unwrap().asker.pipeline_continuation, None);
    swarm_rt.lock().unwrap().held_queue.items.clear();

    // 6. Stopping an idle tab clears both asker.pipeline and asker.pipeline_continuation so a
    // subsequent swarm wake cannot inherit stale pipeline provenance.
    {
        let mut rt = swarm_rt.lock().unwrap();
        rt.turn_open = false;
        rt.asker.pipeline = Some("run-1".into());
        rt.asker.pipeline_continuation = Some("run-1".into());
    }
    asked_swarm.rig.manager.stop(SESSION, TAB).unwrap();
    {
        let rt = swarm_rt.lock().unwrap();
        assert_eq!(rt.asker.pipeline, None);
        assert_eq!(rt.asker.pipeline_continuation, None);
    }
    let _ = asked_swarm.rig.manager.send_from_swarm_wake(SESSION, TAB, "Late wake after stop".into());
    assert!(!asked_swarm.rig.manager.turn_by_pipeline(SESSION, TAB, "run-1"));
}
