//! PRO-476 through the real dispatch: from one message a lead bot plans a run,
//! asks its owner to approve it with a recommended answer, the run starts on
//! the owner's answer in the window and on nothing else, a "Start, but ask
//! before merging" holds the bot's `runs merge` until the owner says Merge,
//! and the item closes only when its done means are met and its run ended.
//! The engine's start is kept by the test (`runs::STARTED_FOR_TESTS`), and so
//! are the chats a check-back wakes (`runs::WOKEN_FOR_TESTS`).

use serde_json::{json, Value};

use super::tests::headless_service;
use super::*;
use crate::bots::runs;

/// Puts the test switches back when dropped, on failure too.
struct Switches;

impl Drop for Switches {
    fn drop(&mut self) {
        runs::STARTED_FOR_TESTS.lock().unwrap_or_else(|error| error.into_inner()).clear();
        runs::WOKEN_FOR_TESTS.lock().unwrap_or_else(|error| error.into_inner()).clear();
        runs::FAIL_WAKES_FOR_TESTS.store(false, std::sync::atomic::Ordering::SeqCst);
        runs::REAL_STARTS_FOR_TESTS.store(false, std::sync::atomic::Ordering::SeqCst);
        runs::ORCHESTRATOR_ON_FOR_TESTS.store(false, std::sync::atomic::Ordering::SeqCst);
        crate::bots::items::SENT_FOR_TESTS.with(|sent| sent.borrow_mut().clear());
    }
}

fn switches(bots: bool, orchestrator: bool) {
    runs::ORCHESTRATOR_ON_FOR_TESTS.store(orchestrator, std::sync::atomic::Ordering::SeqCst);
    let mut settings = crate::store::settings::load();
    settings.experimental.bots = bots;
    settings.experimental.orchestrator_runs = orchestrator;
    crate::store::settings::save(&settings).unwrap();
}

fn home_chat(id: &str) -> SessionEntry {
    index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == id && bot.home)).expect("a hire makes the home chat")
}

struct Lead {
    service: ControlService,
    atlas: String,
    chat: SessionEntry,
}

impl Lead {
    fn new() -> Self {
        switches(true, true);
        let (service, _sink) = headless_service();
        let atlas = service.execute("bots.create", json!({"role": "cto", "name": "Atlas"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = home_chat(&atlas);
        service.manager.install_review_test_cli(&chat.id, &chat.tabs[0].id, "atlas-secret");
        Self { service, atlas, chat }
    }

    /// From Atlas's home chat, proved by its tab's launch secret.
    fn bot(&self, command: &str, mut params: Value) -> Result<Value, ControlError> {
        params["caller"] = json!({"session": self.chat.id, "tab": self.chat.tabs[0].id});
        params["hookToken"] = json!("atlas-secret");
        self.service.execute(command, params, "r")
    }

    /// The runtime's `bots` call as the window's own route hands it on, below the person's proof.
    fn window(&self, operation: &str, params: Value) -> anyhow::Result<Value> {
        let sink: std::sync::Arc<dyn crate::sink::EventSink> = self.service.sink.clone();
        crate::local_runtime::calls::execute(&self.service.manager, &sink, "runtime.session.bots", json!({"operation": operation, "params": params}))
    }

    fn item(&self, number: u64) -> crate::bots::items::Item {
        crate::bots::items::read(&self.atlas).unwrap().items.into_iter().find(|item| item.number == number).unwrap()
    }

    /// A run led from `lead` in `state`, as `terminalx runs create` stores one: three pieces, each with an estimate.
    fn run(&self, id: &str, lead: &str, state: &str) -> crate::orchestration::Run {
        let piece = |id: &str, title: &str, agent: &str, low: f64, high: f64| json!({
            "id": id, "title": title, "brief": {"goal": title}, "doneChecks": [{"type": "command", "run": "true"}],
            "state": "queued", "agent": agent, "estimate": {"low": low, "high": high},
        });
        let run: crate::orchestration::Run = serde_json::from_value(json!({
            "id": id, "lead": {"sessionId": lead}, "projectPath": "/fixture", "goal": "Move macOS CI to our own runner",
            "state": state, "workerMode": "bypassPermissions", "created": "2026-11-21T09:00:00Z", "modified": "2026-11-21T09:00:00Z",
            "pieces": [
                piece("register", "Register the Mac mini as a self-hosted runner", "codex", 1.0, 2.0),
                piece("route", "Route in-repo branches to it, one job at a time", "claude", 1.5, 2.5),
                piece("forks", "Keep GitHub's runner for forks; document the split", "claude", 1.0, 1.5),
            ],
        }))
        .unwrap();
        crate::orchestration::store::insert(&run).unwrap();
        run
    }

    /// [`Lead::run`] with pieces no worker starts for, so the engine's real approve or start launches nothing.
    fn blocked_run(&self, id: &str, state: &str) -> crate::orchestration::Run {
        let run = self.run(id, &self.chat.id, state);
        crate::orchestration::store::update(&run.id, |run| {
            for piece in &mut run.pieces {
                piece.state = crate::orchestration::PieceState::Blocked;
            }
            Ok(())
        })
        .unwrap();
        crate::orchestration::store::get(&run.id).unwrap()
    }

    fn set_run_state(&self, id: &str, state: crate::orchestration::RunState) {
        crate::orchestration::store::update(id, |run| {
            run.state = state;
            Ok(())
        })
        .unwrap();
    }
}

fn started() -> Vec<(String, String)> {
    runs::STARTED_FOR_TESTS.lock().unwrap_or_else(|error| error.into_inner()).drain(..).collect()
}

fn woken() -> Vec<(String, String)> {
    runs::WOKEN_FOR_TESTS.lock().unwrap_or_else(|error| error.into_inner()).drain(..).collect()
}

/// Done when: from one message, a lead bot plans a run, asks for approval with a recommended answer, starts it on
/// approval, and closes the item only when its done means lines are met.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_lead_bot_plans_a_run_asks_once_and_starts_it_only_on_its_owners_approval() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    let added = lead.bot("bots.items.add", json!({"title": "Move macOS CI to our own runner", "done": ["The three pieces are merged | checked by code"], "start": true})).unwrap();
    let number = added["item"]["number"].as_u64().unwrap();
    let run = lead.run("0199a1b2-run-macos", &lead.chat.id, "awaitingApproval");

    // Asked once, with the app's three answers and "Approve and start" recommended; the run is linked.
    let asked = lead.bot("bots.items.plan", json!({"item": number, "run": "0199a1b2", "minutes": 40, "question": "Sentry's check comes back first."})).unwrap();
    assert_eq!(asked["item"]["state"], "needsYou");
    let question = &asked["item"]["question"];
    assert_eq!(question["purpose"], "startRun");
    assert_eq!(question["run"], run.id);
    assert_eq!(question["answers"], json!(["Approve and start", "Start, but ask before merging", "Not now"]));
    assert_eq!(question["recommended"], 0);
    assert!(question["text"].as_str().unwrap().starts_with("Approve the plan and start the run?"));
    assert!(asked["item"]["links"].as_array().unwrap().iter().any(|link| link["kind"] == "run" && link["target"] == run.id));
    // The plan card's view: each piece, who builds it, the estimate and the bot's minutes.
    let view = &asked["item"]["runViews"][0];
    assert_eq!((view["state"].as_str(), view["minutes"].as_u64(), view["pieces"].as_array().map(Vec::len)), (Some("awaitingApproval"), Some(40), Some(3)));
    assert_eq!((view["estimate"]["low"].as_f64(), view["estimate"]["high"].as_f64()), (Some(3.5), Some(6.0)));
    assert_eq!(view["pieces"][0]["agent"], "codex");
    assert!(started().is_empty(), "asking starts nothing");

    // Nothing a bot sends starts it: no command of the CLI approves a run, and the answer is the window's.
    assert!(lead.bot("bots.items.answer", json!({"item": number, "answer": 0})).is_err());
    assert!(crate::bots::enforce::needs_person("itemAnswer", &json!({"id": lead.atlas, "number": number, "answer": 0})), "approving a run is a person's act");
    assert!(crate::bots::enforce::needs_person("itemAnswer", &json!({"id": lead.atlas, "number": number, "answer": 1})));
    assert!(!crate::bots::enforce::needs_person("itemAnswer", &json!({"id": lead.atlas, "number": number, "answer": 2})), "Not now starts nothing");

    // The owner's Approve and start approves the plan and starts the run, then records the answer.
    let answered = lead.window("itemAnswer", json!({"id": lead.atlas, "number": number, "answer": 0, "question": question["id"]})).unwrap();
    assert_eq!(answered["run"]["started"], true);
    assert_eq!(started(), vec![(run.id.clone(), "approve".to_string())]);
    let item = lead.item(number);
    assert_eq!((item.state.as_str(), item.question.is_none(), item.runs[0].decision.as_str(), item.runs[0].hold_merge), ("inProgress", true, "start", false));
    assert!(item.activity.iter().any(|entry| entry.kind == "approved" && entry.by == crate::bots::OWNER));

    // Closed only when its done means are met, and its run has ended.
    lead.set_run_state(&run.id, crate::orchestration::RunState::Running);
    lead.bot("bots.items.check", json!({"item": number, "line": 1, "met": true})).unwrap();
    let refused = lead.bot("bots.items.done", json!({"item": number})).unwrap_err();
    assert!(refused.message.contains("has not ended (running)"), "{}", refused.message);
    lead.set_run_state(&run.id, crate::orchestration::RunState::Failed);
    let failed = lead.bot("bots.items.done", json!({"item": number})).unwrap_err();
    assert!(failed.message.contains("has not ended (failed)"), "a failed run may still merge: {}", failed.message);
    lead.set_run_state(&run.id, crate::orchestration::RunState::Done);
    assert_eq!(lead.bot("bots.items.done", json!({"item": number})).unwrap()["item"]["state"], "done");
}

/// "Start, but ask before merging" starts the run and holds the bot's merge until the owner says Merge; "Not now"
/// starts nothing.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn start_but_ask_before_merging_holds_the_bots_merge_until_its_owner_says_merge() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let run = lead.run("run-held", &lead.chat.id, "planned");
    lead.bot("bots.items.plan", json!({"item": 1, "run": run.id})).unwrap();
    let seen = |lead: &Lead| lead.item(1).question.unwrap().id;
    // Asked about, the run starts only on the owner's answer: not from the bot's session, nor from a process of the
    // bot's that is not placed in one.
    let early = lead.bot("runs.start", json!({"run": run.id})).unwrap_err();
    assert_eq!(early.code, "awaits_owner", "{}", early.message);
    assert_eq!(lead.service.execute("runs.start", json!({"run": run.id}), "r").unwrap_err().code, "awaits_owner");
    // The window witnesses a chosen answer, so its proof reaches the runtime; typed words need none.
    assert!(crate::serve_cli::consent::guards_request("runtime.session.bots", &json!({"operation": "itemAnswer", "params": {"id": lead.atlas, "number": 1, "answer": 1}})));
    assert!(!crate::serve_cli::consent::guards_request("runtime.session.bots", &json!({"operation": "itemAnswer", "params": {"id": lead.atlas, "number": 1, "text": "Later"}})));
    // An approving answer names the question the owner read; one that names none is refused and starts nothing.
    let unnamed = lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 1})).unwrap_err();
    assert!(format!("{unnamed:#}").contains("from its question card"), "{unnamed:#}");
    assert!(started().is_empty());
    lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 1, "question": seen(&lead)})).unwrap();
    // A run of a project that asks for no approval starts as the Run view's Start does.
    assert_eq!(started(), vec![(run.id.clone(), "startPlanned".to_string())]);
    let item = lead.item(1);
    assert_eq!((item.runs[0].decision.as_str(), item.runs[0].hold_merge), ("startAskMerge", true));
    lead.set_run_state(&run.id, crate::orchestration::RunState::Merging);

    let held = lead.bot("runs.merge", json!({"run": run.id})).unwrap_err();
    assert_eq!(held.code, "merge_held", "{}", held.message);
    // Held for a caller no session places too.
    assert_eq!(lead.service.execute("runs.merge", json!({"run": run.id}), "r").unwrap_err().code, "merge_held");
    // A failed run may still merge: it keeps its hold and keeps the item open.
    lead.set_run_state(&run.id, crate::orchestration::RunState::Failed);
    assert_eq!(runs::merge_held(&lead.atlas, &run.id), Some(1));
    lead.set_run_state(&run.id, crate::orchestration::RunState::Merging);
    assert!(held.recovery.as_deref().unwrap_or_default().contains("terminalx bots items ask-merge 1"));

    // The bot asks; only the owner's Merge lets it go.
    let asked = lead.bot("bots.items.ask-merge", json!({"item": 1})).unwrap();
    assert_eq!((asked["item"]["question"]["purpose"].as_str(), asked["item"]["question"]["answers"].clone()), (Some("mergeRun"), json!(["Merge", "Not yet"])));
    assert!(crate::bots::enforce::needs_person("itemAnswer", &json!({"id": lead.atlas, "number": 1, "answer": 0})));
    lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 1})).unwrap();
    assert_eq!(runs::merge_held(&lead.atlas, &run.id), Some(1), "Not yet keeps it held");
    lead.bot("bots.items.ask-merge", json!({"item": 1})).unwrap();
    // Not given by a person (the control socket says so when the window's proof is missing): refused under the lock.
    let unproved = lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 0, "question": seen(&lead), crate::bots::BY_PERSON: false})).unwrap_err();
    assert!(format!("{unproved:#}").contains("needs you in the TerminalX window"), "{unproved:#}");
    assert_eq!(runs::merge_held(&lead.atlas, &run.id), Some(1));
    lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 0, "question": seen(&lead)})).unwrap();
    assert_eq!(runs::merge_held(&lead.atlas, &run.id), None);
    assert!(lead.item(1).runs[0].merge_approved.is_some());
    let again = lead.bot("bots.items.ask-merge", json!({"item": 1})).unwrap_err();
    assert!(again.message.contains("holds no run"), "{}", again.message);

    // Not now: nothing starts, and the bot is told the owner's choice like any answer.
    lead.bot("bots.items.add", json!({"title": "Another plan"})).unwrap();
    let other = lead.run("run-not-now", &lead.chat.id, "awaitingApproval");
    lead.set_run_state(&run.id, crate::orchestration::RunState::Done);
    lead.bot("bots.items.plan", json!({"item": 2, "run": other.id, "recommend": 3})).unwrap();
    assert_eq!(lead.item(2).question.unwrap().recommended, Some(2));
    lead.window("itemAnswer", json!({"id": lead.atlas, "number": 2, "answer": 2})).unwrap();
    assert!(started().is_empty());
    assert_eq!(lead.item(2).runs[0].decision, "notNow");
    assert!(crate::bots::items::SENT_FOR_TESTS.with(|sent| sent.borrow().iter().any(|(_, _, text)| text.contains("I chose answer 3 of your question on item #2"))));
}

/// PRO-501: the owner starts the run from its Run view rather than the item's question. The item is settled as their
/// "Approve and start" there would settle it, and the lead goes on steering the run with `runs start`. Before any
/// start, and after "Not now", the run stays held for the lead and for a process no session places.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_run_its_owner_starts_from_the_run_view_settles_the_item_and_the_lead_steers_it_on() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    // Pieces no worker starts for, so the real Approve and the lead's start launch nothing in the test.
    let blocked = |lead: &Lead, id: &str, state: &str| {
        let run = lead.run(id, &lead.chat.id, state);
        crate::orchestration::store::update(&run.id, |run| {
            for piece in &mut run.pieces {
                piece.state = crate::orchestration::PieceState::Blocked;
            }
            Ok(())
        })
        .unwrap();
        run
    };
    // The engine tells the lead of a start, which launches its tab anew: its test secret is installed again.
    let reprove = |lead: &Lead| lead.service.manager.install_review_test_cli(&lead.chat.id, &lead.chat.tabs[0].id, "atlas-secret");
    let held = |lead: &Lead, run: &str| {
        assert_eq!(lead.bot("runs.start", json!({"run": run})).unwrap_err().code, "awaits_owner");
        assert_eq!(lead.service.execute("runs.start", json!({"run": run}), "r").unwrap_err().code, "awaits_owner");
    };

    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let run = blocked(&lead, "run-from-view", "awaitingApproval");
    lead.bot("bots.items.plan", json!({"item": 1, "run": run.id})).unwrap();
    held(&lead, &run.id);

    // The Run view's Approve and start, as the window sends it.
    let approved = lead.service.manager.orchestration("approve", json!({"id": run.id})).unwrap();
    assert_eq!(approved["run"]["state"], "running");
    reprove(&lead);
    let item = lead.item(1);
    assert_eq!((item.state.as_str(), item.question.is_none(), item.runs[0].decision.as_str(), item.runs[0].hold_merge), ("inProgress", true, "start", false));
    assert!(item.runs[0].decided.is_some());
    assert!(item.activity.iter().any(|entry| entry.kind == "approved" && entry.by == crate::bots::OWNER && entry.text.contains("Run view")));
    // The lead's own start goes through now: for pieces that became ready, or after a stop that needed the owner.
    let steered = lead.bot("runs.start", json!({"run": run.id})).unwrap();
    assert_eq!(steered["run"]["id"], run.id.as_str());
    lead.service.execute("runs.start", json!({"run": run.id}), "r").unwrap();
    assert!(started().is_empty(), "the item's own start was not used");
    reprove(&lead);

    // "Not now" holds a planned run; the Run view's Start then settles the item as well.
    lead.bot("bots.items.add", json!({"title": "Another plan"})).unwrap();
    let other = blocked(&lead, "run-not-now-view", "planned");
    lead.bot("bots.items.plan", json!({"item": 2, "run": other.id})).unwrap();
    let seen = lead.item(2).question.unwrap().id;
    lead.window("itemAnswer", json!({"id": lead.atlas, "number": 2, "answer": 2, "question": seen})).unwrap();
    assert_eq!(lead.item(2).runs[0].decision, "notNow");
    held(&lead, &other.id);
    lead.service.manager.orchestration("startPlanned", json!({"id": other.id})).unwrap();
    assert_eq!(lead.item(2).runs[0].decision, "start");
    reprove(&lead);
    lead.bot("runs.start", json!({"run": other.id})).unwrap();
    // Item 1 was settled once: a second settling records nothing more.
    let approvals = |lead: &Lead| lead.item(1).activity.iter().filter(|entry| entry.kind == "approved").count();
    let before = approvals(&lead);
    runs::started_from_run_view(lead.service.sink.as_ref(), &run.id);
    assert_eq!(approvals(&lead), before);
}

/// PRO-506: an item's own answer starts the run through the engine, and the engine's start does not settle the item
/// as a Run view's start would. "Start, but ask before merging" keeps its merge hold and records its answer.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn start_but_ask_before_merging_answered_on_the_item_keeps_its_hold_through_the_real_start() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    runs::REAL_STARTS_FOR_TESTS.store(true, std::sync::atomic::Ordering::SeqCst);
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let run = lead.blocked_run("run-real-held", "awaitingApproval");
    lead.bot("bots.items.plan", json!({"item": 1, "run": run.id})).unwrap();
    let seen = lead.item(1).question.unwrap().id;

    let answered = lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 1, "question": seen})).unwrap();
    assert_eq!(answered["run"]["started"], true, "{answered}");
    assert!(answered["run"]["start"].is_object(), "started by the engine, not the test's stand-in: {answered}");
    assert!(started().is_empty(), "the test's stand-in was not used");
    assert_eq!(crate::orchestration::store::get(&run.id).unwrap().state, crate::orchestration::RunState::Running);

    let item = lead.item(1);
    assert_eq!((item.state.as_str(), item.question.is_none(), item.runs[0].decision.as_str(), item.runs[0].hold_merge), ("inProgress", true, "startAskMerge", true));
    assert_eq!(runs::merge_held(&lead.atlas, &run.id), Some(1), "the merge hold is still in place");
    let approvals: Vec<&str> = item.activity.iter().filter(|entry| entry.kind == "approved").map(|entry| entry.text.as_str()).collect();
    assert_eq!(approvals, vec!["You approved the plan, and TerminalX started the run; it asks you before it merges"]);
}

/// PRO-506: "Approve and start" answered on the item, through the engine's real approve, records that answer once and
/// not a Run view's start.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn approve_and_start_answered_on_the_item_records_the_answer_through_the_real_start() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    runs::REAL_STARTS_FOR_TESTS.store(true, std::sync::atomic::Ordering::SeqCst);
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let run = lead.blocked_run("run-real-start", "awaitingApproval");
    lead.bot("bots.items.plan", json!({"item": 1, "run": run.id})).unwrap();
    let seen = lead.item(1).question.unwrap().id;

    let answered = lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 0, "question": seen})).unwrap();
    assert!(answered["run"]["start"].is_object(), "started by the engine, not the test's stand-in: {answered}");
    assert!(started().is_empty());
    assert_eq!(crate::orchestration::store::get(&run.id).unwrap().state, crate::orchestration::RunState::Running);

    let item = lead.item(1);
    assert_eq!((item.state.as_str(), item.question.is_none(), item.runs[0].decision.as_str(), item.runs[0].hold_merge), ("inProgress", true, "start", false));
    let approvals: Vec<&str> = item.activity.iter().filter(|entry| entry.kind == "approved").map(|entry| entry.text.as_str()).collect();
    assert_eq!(approvals, vec!["You approved the plan, and TerminalX started the run"]);
}

/// PRO-506: a Run view start settles only the items still open; a dropped one that links the run is left as it closed.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_run_view_start_leaves_a_closed_item_that_links_the_run_unchanged() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    let run = lead.blocked_run("run-closed-item", "awaitingApproval");
    for title in ["Runner move", "Runner move, again"] {
        lead.bot("bots.items.add", json!({"title": title})).unwrap();
    }
    for number in [1, 2] {
        lead.bot("bots.items.plan", json!({"item": number, "run": run.id})).unwrap();
    }
    let bot = crate::bots::get(&lead.atlas).unwrap();
    crate::bots::items::stop(lead.service.sink.as_ref(), &bot, 1).unwrap();
    let dropped = lead.item(1);
    assert_eq!((dropped.state.as_str(), dropped.runs[0].decision.as_str()), ("dropped", ""));

    // The Run view's Approve and start, as the window sends it.
    lead.service.manager.orchestration("approve", json!({"id": run.id})).unwrap();
    assert_eq!(lead.item(1), dropped, "a closed item is unchanged");
    let open = lead.item(2);
    assert_eq!((open.state.as_str(), open.question.is_none(), open.runs[0].decision.as_str()), ("inProgress", true, "start"));
    assert!(open.activity.iter().any(|entry| entry.kind == "approved" && entry.text.contains("Run view")));
}

/// The switches and the bot's own rules hold: Orchestrator runs off, a run its bot does not lead, a run that started,
/// a paused bot.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bot_asks_only_about_its_own_unstarted_run_with_both_switches_on() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move"})).unwrap();
    let run = lead.run("run-own", &lead.chat.id, "awaitingApproval");

    switches(true, false);
    let off = lead.bot("bots.items.plan", json!({"item": 1, "run": run.id})).unwrap_err();
    assert!(off.message.contains("Orchestrator runs is off"), "{}", off.message);
    switches(true, true);

    let owners: SessionEntry = serde_json::from_value(json!({"id": "owners-own", "projectPath": "/fixture", "cwd": "/fixture", "title": "Owner's", "created": "now", "modified": "now", "tabs": []})).unwrap();
    index::update(|entries| {
        entries.push(owners.clone());
        Ok(())
    })
    .unwrap();
    let theirs = lead.run("run-owners", "owners-own", "awaitingApproval");
    let refused = lead.bot("bots.items.plan", json!({"item": 1, "run": theirs.id})).unwrap_err();
    assert!(refused.message.contains("is not led for Atlas"), "{}", refused.message);
    let going = lead.run("run-going", &lead.chat.id, "running");
    let refused = lead.bot("bots.items.plan", json!({"item": 1, "run": going.id})).unwrap_err();
    assert!(refused.message.contains("only a plan that has not started"), "{}", refused.message);
    assert!(lead.bot("bots.items.plan", json!({"item": 1, "run": "no-such-run"})).unwrap_err().message.contains("No run matches"));

    // Asked; then the owner turns Orchestrator runs off, or pauses the bot: the answer starts nothing and is not
    // recorded, so the question stays for when it can.
    let asked = lead.bot("bots.items.plan", json!({"item": 1, "run": run.id})).unwrap();
    let question = asked["item"]["question"]["id"].clone();
    switches(true, false);
    let off = lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 0, "question": question})).unwrap_err();
    assert!(format!("{off:#}").contains("Orchestrator runs is off"), "{off:#}");
    switches(true, true);
    crate::bots::pause(lead.service.sink.as_ref(), &lead.atlas, crate::bots::OWNER).unwrap();
    let paused = lead.window("itemAnswer", json!({"id": lead.atlas, "number": 1, "answer": 1, "question": question})).unwrap_err();
    assert!(format!("{paused:#}").contains("Atlas is paused"), "{paused:#}");
    assert!(started().is_empty());
    let item = lead.item(1);
    assert!(item.question.is_some() && !item.runs[0].hold_merge, "a refused start leaves no hold behind");
    // A paused bot asks nothing.
    assert_eq!(lead.bot("bots.items.plan", json!({"item": 1, "run": run.id})).unwrap_err().code, "bot_paused");
}

/// A bot checks back at the time it set, or when a run its item links reports, and spends nothing meanwhile: the
/// app wakes the chat, once, with TerminalX's note; a paused bot waits; a chat that cannot be reached is tried again.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bot_is_woken_to_check_back_at_its_time_or_when_its_run_reports() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let run = lead.run("run-report", &lead.chat.id, "running");
    lead.bot("bots.items.set", json!({"item": 1, "link": [format!("run:{}", run.id)], "checkBack": "2026-11-21T10:00:00Z"})).unwrap();
    let item = lead.item(1);
    assert_eq!(item.check_back.as_ref().and_then(|check_back| check_back.at.clone()).as_deref(), Some("2026-11-21T10:00:00+00:00"));
    assert!(item.activity.last().unwrap().text.contains("checks back at"));

    let before: chrono::DateTime<chrono::Utc> = "2026-11-21T09:59:00Z".parse().unwrap();
    let after: chrono::DateTime<chrono::Utc> = "2026-11-21T10:00:30Z".parse().unwrap();
    runs::check_backs_due(&lead.service.manager, before);
    assert!(woken().is_empty(), "nothing before its time");
    // Paused, it waits.
    crate::bots::pause(lead.service.sink.as_ref(), &lead.atlas, crate::bots::OWNER).unwrap();
    runs::check_backs_due(&lead.service.manager, after);
    assert!(woken().is_empty());
    crate::bots::resume(lead.service.sink.as_ref(), &lead.atlas).unwrap();
    runs::check_backs_due(&lead.service.manager, after);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert_eq!(wakes[0].0, lead.chat.id, "the chat that set it");
    assert!(wakes[0].1.contains("check back on item #1"), "{}", wakes[0].1);
    assert!(lead.item(1).check_back.is_none());
    runs::check_backs_due(&lead.service.manager, after);
    assert!(woken().is_empty(), "once");

    // A chat that cannot take it is tried again later, and the item says so.
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "2026-11-21T10:00:00Z"})).unwrap();
    runs::FAIL_WAKES_FOR_TESTS.store(true, std::sync::atomic::Ordering::SeqCst);
    runs::check_backs_due(&lead.service.manager, after);
    runs::FAIL_WAKES_FOR_TESTS.store(false, std::sync::atomic::Ordering::SeqCst);
    let item = lead.item(1);
    assert!(item.check_back.as_ref().is_some_and(|check_back| check_back.at.is_some()), "kept for the next try");
    assert!(item.activity.iter().any(|entry| entry.by == runs::BY_TERMINALX && entry.text.contains("tries again")));

    // On a report: the lead was told by the run itself, so a check-back set from the lead's own chat wakes nothing more;
    // one with no chat of its own wakes the home chat.
    // Its time still stands: a report the lead was told of takes nothing away.
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "2026-11-21T12:00:00Z"})).unwrap();
    runs::lead_told(&lead.service.manager, &crate::orchestration::store::get(&run.id).unwrap());
    std::thread::sleep(std::time::Duration::from_millis(500));
    assert!(woken().is_empty(), "the lead's own chat is not told twice");
    assert_eq!(lead.item(1).check_back.and_then(|check_back| check_back.at).as_deref(), Some("2026-11-21T12:00:00+00:00"), "kept for its time");
    runs::check_backs_due(&lead.service.manager, "2026-11-21T12:00:30Z".parse().unwrap());
    assert_eq!(woken().len(), 1, "woken at its time");
    crate::bots::items::set(lead.service.sink.as_ref(), &crate::bots::get(&lead.atlas).unwrap(), 1, crate::bots::items::ItemPatch { check_back: Some("report".into()), ..Default::default() }).unwrap();
    runs::lead_told(&lead.service.manager, &crate::orchestration::store::get(&run.id).unwrap());
    let wakes = (0..100).find_map(|_| {
        std::thread::sleep(std::time::Duration::from_millis(50));
        let wakes = woken();
        (!wakes.is_empty()).then_some(wakes)
    });
    let wakes = wakes.expect("the home chat is woken");
    assert!(wakes[0].1.contains(&format!("Run {} told its lead something new", run.id)), "{}", wakes[0].1);
}

/// A session the bot's chat started, as `sessions create` from it stores one: it acts for the bot.
fn started_by(lead: &Lead, id: &str, parent: &str) -> SessionEntry {
    let mut entry: SessionEntry = serde_json::from_value(json!({
        "id": id, "projectPath": "/fixture", "cwd": "/fixture", "title": id, "created": "now", "modified": "now",
        "parent": {"sessionId": parent}, "tabs": [{"id": "t", "harness": "claude", "created": "now", "permissionMode": "bypassPermissions"}],
    }))
    .unwrap();
    crate::bots::chat::inherit(&mut entry);
    assert_eq!(crate::bots::chat::acting_bot(&entry).as_deref(), Some(lead.atlas.as_str()));
    index::update(|entries| {
        entries.push(entry.clone());
        Ok(())
    })
    .unwrap();
    entry
}

fn report(status: &str) -> String {
    format!("Here is where it stands.\n\n```terminalx-report\n{{\"status\": \"{status}\", \"result\": \"Two of three steps; the third is the owner's call.\"}}\n```\n")
}

/// #1545: a check-back "when a worker reports" wakes the chat that set it when the run's lead ends its turn with a
/// report, when a worker of the run reports (its piece blocked), and when a session the chat started with `--report`
/// reports, not only when the run tells its lead something. A turn without a report, a lead's reply that is not one,
/// or a session of another chat wakes nothing.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_check_back_on_a_report_wakes_for_the_leads_report_a_workers_and_a_report_sessions() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let run_lead = started_by(&lead, "lead-of-atlas", &lead.chat.id);
    let run = lead.run("run-asks", &run_lead.id, "running");
    let worker = started_by(&lead, "worker-of-atlas", &run_lead.id);
    crate::orchestration::store::update(&run.id, |run| {
        let piece = &mut run.pieces[0];
        piece.state = crate::orchestration::PieceState::Blocked;
        piece.tries = vec![serde_json::from_value(json!({"step": "first", "model": "gpt", "worker": {"sessionId": worker.id, "tabId": "t"}, "outcome": "partial"})).unwrap()];
        Ok(())
    })
    .unwrap();
    lead.bot("bots.items.set", json!({"item": 1, "link": [format!("run:{}", run.id)], "checkBack": "2026-11-24T12:00:00Z"})).unwrap();
    assert!(lead.item(1).activity.last().unwrap().text.contains("the run's lead or one of its workers ends a turn with its report"), "the item says which reports wake it");

    // 1. The lead ends its turn with a question for the bot: woken, in the chat that set it, and the check-back is taken.
    runs::reported(&lead.service.manager, &run_lead.id, Some("t"), Some("Shall I go on?"), false);
    assert!(woken().is_empty(), "a lead's reply that is no report wakes nothing");
    runs::reported(&lead.service.manager, &run_lead.id, Some("t"), Some(&report("partial")), false);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert_eq!(wakes[0].0, lead.chat.id);
    assert!(wakes[0].1.contains(&format!("The lead of run {}", run.id)) && wakes[0].1.contains("(partial)") && wakes[0].1.contains(&format!("terminalx sessions report {}", run_lead.id)), "{}", wakes[0].1);
    assert!(lead.item(1).check_back.is_none(), "once");
    assert!(lead.item(1).activity.iter().any(|entry| entry.by == runs::BY_TERMINALX && entry.text.contains("the lead of run")));
    runs::reported(&lead.service.manager, &run_lead.id, Some("t"), Some(&report("partial")), false);
    assert!(woken().is_empty(), "taken: the bot sets the next one");

    // 2. A worker of the run reports and its piece is blocked: woken, with the piece named.
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    runs::reported(&lead.service.manager, &worker.id, Some("t"), Some(&report("partial")), true);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert!(wakes[0].1.contains(&format!("The worker of piece register of run {}", run.id)), "{}", wakes[0].1);
    // One that owed a report and gave none after it was asked again wakes it too: its piece moved on all the same.
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    runs::reported(&lead.service.manager, &worker.id, Some("t"), Some("I stopped."), true);
    assert!(woken()[0].1.contains("no readable report"));

    // 3. A session the chat started with --report, outside the run: woken in the chat that started it.
    let helper = started_by(&lead, "report-of-atlas", &lead.chat.id);
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    runs::reported(&lead.service.manager, &helper.id, Some("t"), Some(&report("done")), true);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert!(wakes[0].1.contains(&format!("Session {}, which you started to report back", helper.id)) && wakes[0].1.contains("(done)"), "{}", wakes[0].1);

    // Not the chat that set it, and not linked to the item: nothing.
    let other = started_by(&lead, "other-of-atlas", &run_lead.id);
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    runs::reported(&lead.service.manager, &other.id, Some("t"), Some(&report("done")), true);
    assert!(woken().is_empty());
    // A time-only wait is still a report wait (`--check-back TIME` wakes sooner on a report), and a paused bot waits.
    crate::bots::pause(lead.service.sink.as_ref(), &lead.atlas, crate::bots::OWNER).unwrap();
    runs::reported(&lead.service.manager, &helper.id, Some("t"), Some(&report("done")), true);
    assert!(woken().is_empty(), "paused");
    crate::bots::resume(lead.service.sink.as_ref(), &lead.atlas).unwrap();
    // The bot's own chat ending a turn with a report block is not a worker's report.
    runs::reported(&lead.service.manager, &lead.chat.id, Some("t"), Some(&report("done")), false);
    assert!(woken().is_empty(), "the bot's own chat");
    assert!(lead.item(1).check_back.is_some(), "still waiting");
}

/// The item links its run and the run's workers, and its spend counts what they cost once.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn an_items_run_shows_each_hand_off_to_a_worker_with_its_cost_and_report() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let run = lead.run("run-workers", &lead.chat.id, "running");
    crate::orchestration::store::update(&run.id, |run| {
        let piece = &mut run.pieces[0];
        piece.state = crate::orchestration::PieceState::Done;
        piece.tries = vec![serde_json::from_value(json!({
            "step": "first", "model": "gpt", "worker": {"sessionId": "worker-1", "tabId": "t"}, "branch": "register-runner",
            "outcome": "done", "costUsd": 1.9, "started": "2026-11-21T09:10:00Z", "ended": "2026-11-21T09:28:00Z",
            "report": {"result": "done: the runner is registered and picks up a test job"},
        }))
        .unwrap()];
        Ok(())
    })
    .unwrap();
    lead.bot("bots.items.set", json!({"item": 1, "link": [format!("run:{}", run.id)]})).unwrap();
    let shown = lead.window("item", json!({"id": lead.atlas, "number": 1})).unwrap();
    let tries = &shown["runViews"][0]["pieces"][0]["tries"];
    assert_eq!((tries[0]["sessionId"].as_str(), tries[0]["branch"].as_str(), tries[0]["costUsd"].as_f64()), (Some("worker-1"), Some("register-runner"), Some(1.9)));
    assert_eq!(tries[0]["report"], "done: the runner is registered and picks up a test job");
    assert_eq!(shown["spentUsd"].as_f64(), Some(1.9));
}

/// A run's workers are sessions its lead started: they act for the lead's bot, so its access and its pause hold them,
/// and as workers they create and steer no run.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn the_workers_of_a_bots_run_act_for_the_bot() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    let mut worker: SessionEntry = serde_json::from_value(json!({
        "id": "worker-of-atlas", "projectPath": "/fixture", "cwd": "/fixture", "title": "Register the runner", "created": "now", "modified": "now",
        "parent": {"sessionId": lead.chat.id}, "tabs": [{"id": "wt", "harness": "claude", "created": "now", "permissionMode": "bypassPermissions"}],
    }))
    .unwrap();
    crate::bots::chat::inherit(&mut worker);
    assert_eq!(crate::bots::chat::acting_bot(&worker).as_deref(), Some(lead.atlas.as_str()));
    crate::bots::pause(lead.service.sink.as_ref(), &lead.atlas, crate::bots::OWNER).unwrap();
    assert_eq!(crate::bots::chat::mode_limit(&worker).map(|limit| limit.clamp("bypassPermissions")).as_deref(), Some("plan"), "a paused bot's worker plans only");
}

fn tick(lead: &Lead) {
    crate::automations::evaluate(&lead.service.manager.automation_host()).unwrap();
}

/// Put `at` as when the bot's item 1 last changed, on disk.
fn item_changed(lead: &Lead, minutes: i64) {
    let path = crate::store::root().unwrap().join(crate::bots::items::DIR).join(&lead.atlas).join(crate::bots::items::FILE);
    let mut file: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    file["items"][0]["modified"] = json!((chrono::Utc::now() - chrono::Duration::minutes(minutes)).to_rfc3339());
    std::fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
}

/// A report that comes while the bot is paused is not lost: the bot is woken for it once its owner resumes it.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_report_that_came_while_the_bot_was_paused_wakes_it_after_the_resume() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let helper = started_by(&lead, "report-of-atlas", &lead.chat.id);
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    crate::bots::pause(lead.service.sink.as_ref(), &lead.atlas, crate::bots::OWNER).unwrap();
    runs::reported(&lead.service.manager, &helper.id, Some("t"), Some(&report("done")), true);
    tick(&lead);
    assert!(woken().is_empty(), "paused: it waits");
    crate::bots::resume(lead.service.sink.as_ref(), &lead.atlas).unwrap();
    tick(&lead);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert!(wakes[0].1.contains("while you were paused") && wakes[0].1.contains("item #1"), "{}", wakes[0].1);
    tick(&lead);
    assert!(woken().is_empty(), "once");
}

/// A bot that waits for a report nobody can give any more (its worker was stopped, or an update cut it off) is woken
/// to look for itself, instead of waiting for ever.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_check_back_on_a_report_that_can_no_longer_come_wakes_the_bot() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    started_by(&lead, "report-of-atlas", &lead.chat.id);
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    tick(&lead);
    assert!(woken().is_empty(), "its worker may still be starting");
    // A run that goes on will tell it.
    let run = lead.run("run-goes", &lead.chat.id, "running");
    lead.bot("bots.items.set", json!({"item": 1, "link": [format!("run:{}", run.id)]})).unwrap();
    item_changed(&lead, 60);
    tick(&lead);
    assert!(woken().is_empty(), "its run goes on");
    lead.set_run_state(&run.id, crate::orchestration::RunState::Stopped);
    tick(&lead);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert!(wakes[0].1.contains("Nothing you wait for on item #1 is running any more"), "{}", wakes[0].1);
    assert!(lead.item(1).check_back.is_none());
    tick(&lead);
    assert!(woken().is_empty(), "once");
}

/// A bot is told when a session its chat started ends its turn, though it set no check-back: once for each turn, not
/// when it looked already, and never for a run's worker, whose run tells its lead.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bots_chat_is_told_when_a_session_it_started_ends_its_turn() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    let started = started_by(&lead, "work-of-atlas", &lead.chat.id);
    let at = |session: &str, status: index::TabStatus, minutes: i64| {
        index::update(|entries| {
            let tab = &mut entries.iter_mut().find(|entry| entry.id == session).unwrap().tabs[0];
            (tab.status, tab.modified) = (status, (chrono::Utc::now() - chrono::Duration::minutes(minutes)).to_rfc3339());
            Ok(())
        })
        .unwrap();
    };
    let turn = |minutes: i64| {
        for payload in [json!({"type": "user_message", "text": "Work"}), json!({"type": "assistant_text", "text": "The fix is in."}), json!({"type": "turn_completed", "status": "ok"})] {
            lead.service.manager.publish_external(&started.id, "t", serde_json::from_value(payload).unwrap()).unwrap();
        }
        at(&started.id, index::TabStatus::Completed, minutes);
    };
    at(&lead.chat.id, index::TabStatus::Completed, 60);
    tick(&lead);
    assert!(woken().is_empty(), "it has not ended a turn");
    turn(5);
    tick(&lead);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert_eq!(wakes[0].0, lead.chat.id);
    assert!(wakes[0].1.contains(&format!("Session {}, which you started, ended its turn", started.id)) && wakes[0].1.contains(&format!("terminalx read {}", started.id)), "{}", wakes[0].1);
    assert!(!wakes[0].1.contains("The fix is in."), "its words are not TerminalX's");
    tick(&lead);
    assert!(woken().is_empty(), "once a turn");
    // It ends another turn, and the chat had one since: it was waiting for it, and saw it.
    turn(5);
    at(&lead.chat.id, index::TabStatus::Completed, 3);
    tick(&lead);
    assert!(woken().is_empty(), "the chat looked already");
    // Long ago: an app that has just learnt to tell does not go through old work.
    turn(60 * 48);
    at(&lead.chat.id, index::TabStatus::Completed, 60 * 72);
    tick(&lead);
    assert!(woken().is_empty(), "old");
}

/// Set the timer that has `session` go on by itself in three hours, as a usage limit does.
fn waits_for_its_limit(lead: &Lead, session: &str) {
    let resets_at_ms = (chrono::Utc::now() + chrono::Duration::hours(3)).timestamp_millis();
    let request = crate::session_recovery::ArmAutoResumeRequest { session_id: session.into(), tab_id: "t".into(), resets_at_ms, window: None, is_swarm_worker: false, swarm_id: None, worker_name: None };
    lead.service.manager.auto_resume().arm(request).unwrap();
}

/// Put when the tab of `session` last changed, on disk, and that it is in no turn.
fn tab_ended(session: &str, minutes: i64) {
    index::update(|entries| {
        let tab = &mut entries.iter_mut().find(|entry| entry.id == session).unwrap().tabs[0];
        (tab.status, tab.modified) = (index::TabStatus::Completed, (chrono::Utc::now() - chrono::Duration::minutes(minutes)).to_rfc3339());
        Ok(())
    })
    .unwrap();
}

/// A bot whose item 1 waits for a report of the session `worker` its chat started, for an hour by now.
fn waiting_for_a_worker() -> (Lead, SessionEntry) {
    let lead = Lead::new();
    lead.service.manager.enable_local_auto_resume();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let worker = started_by(&lead, "worker", &lead.chat.id);
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    item_changed(&lead, 60);
    (lead, worker)
}

fn told_that_nothing_comes(lead: &Lead) {
    tick(lead);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert!(wakes[0].1.contains("Nothing you wait for on item #1 is running any more"), "{}", wakes[0].1);
}

/// A worker that waits for its usage limit goes on by itself: its bot is not told to start the work again, which would
/// have two agents at it, and its check-back is kept for the report. Once nobody resumes it, the bot is told.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_worker_that_goes_on_after_its_limit_is_waited_for() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let (lead, worker) = waiting_for_a_worker();
    waits_for_its_limit(&lead, &worker.id);
    tick(&lead);
    assert!(woken().is_empty() && lead.item(1).check_back.is_some(), "it goes on by itself");
    lead.service.manager.auto_resume().cancel(&worker.id, "t", "user_cancelled").unwrap();
    told_that_nothing_comes(&lead);
}

/// A restart cut a worker off: its bot waits until it is settled whether the worker goes on, and is told when not.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_worker_that_a_restart_cut_off_is_waited_for_until_it_is_settled() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    // As the runtime before this one left it.
    let before = crate::session_recovery::AutoResumeWorker::new(Some(crate::store::root().unwrap().join(crate::session_recovery::STORE_FILE)));
    before.note_own_turn("worker", "t", 5);
    before.runtime_ends();
    let (lead, _worker) = waiting_for_a_worker();
    tick(&lead);
    assert!(woken().is_empty() && lead.item(1).check_back.is_some(), "not settled yet");
    // Its transcript does not hold the message the mark names, so it is not taken up.
    lead.service.manager.continue_cut_off_turns(&Default::default(), &Default::default());
    told_that_nothing_comes(&lead);
}

/// A worker that ended its turn to wait for something it left running is woken by that, and one that ended it a moment
/// ago may still report. What was left running for good is not waited for.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_worker_with_work_left_running_is_waited_for_but_not_for_ever() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let (lead, worker) = waiting_for_a_worker();
    tab_ended(&worker.id, 0);
    tick(&lead);
    assert!(woken().is_empty(), "a moment ago");
    // The bot's chat had a turn since, so what is asked here is the check-back alone.
    tab_ended(&lead.chat.id, 0);
    tab_ended(&worker.id, 30);
    lead.service.manager.leave_running_for_tests(&worker.id, "t");
    tick(&lead);
    assert!(woken().is_empty() && lead.item(1).check_back.is_some(), "it waits for what it left running");
    // The bot's own chat, which its item links, had a turn just now and left something running too: it is no worker,
    // and holds nothing back.
    lead.service.manager.leave_running_for_tests(&lead.chat.id, &lead.chat.tabs[0].id);
    tab_ended(&lead.chat.id, 0);
    tab_ended(&worker.id, 60 * 13);
    told_that_nothing_comes(&lead);
}

/// A session that stopped at its usage limit has not ended its work while it goes on by itself: the chat that started
/// it is told only when it does not.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bots_chat_is_not_told_of_a_session_that_goes_on_by_itself() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.service.manager.enable_local_auto_resume();
    let started = started_by(&lead, "work-of-atlas", &lead.chat.id);
    for payload in [json!({"type": "user_message", "text": "Work"}), json!({"type": "turn_completed", "status": "error"})] {
        lead.service.manager.publish_external(&started.id, "t", serde_json::from_value(payload).unwrap()).unwrap();
    }
    tab_ended(&lead.chat.id, 60);
    tab_ended(&started.id, 5);
    waits_for_its_limit(&lead, &started.id);
    tick(&lead);
    assert!(woken().is_empty(), "it goes on by itself");
    lead.service.manager.auto_resume().cancel(&started.id, "t", "user_cancelled").unwrap();
    tick(&lead);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert!(wakes[0].1.contains("stopped before it finished its turn"), "{}", wakes[0].1);
}

/// A session a bot starts in a project is recorded there as one a person starts: its project, folder, branch and
/// worktree. The one thing added is which bot it works for.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_session_a_bot_starts_in_a_project_is_recorded_as_a_persons_is() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    let repo = super::tests::git_repo();
    let project = crate::store::projects::add(&repo.path().to_string_lossy()).unwrap();
    let start = |parent: Option<index::ParentRef>, worktree: bool| {
        let request: crate::session_ops::NewSession = serde_json::from_value(json!({
            "projectPath": project.path, "title": "Fix it", "useWorktree": worktree, "onMain": !worktree, "parent": parent,
            "tab": {"harness": "claude", "model": ""},
        }))
        .unwrap();
        crate::session_ops::create_named_session_blocking_on(lead.service.sink.as_ref(), request, None, None).unwrap()
    };
    let bot = || Some(index::ParentRef { session_id: lead.chat.id.clone(), tab_id: None });
    for worktree in [true, false] {
        let (person, bots) = (start(None, worktree), start(bot(), worktree));
        assert_eq!((&bots.project_path, bots.kind, &bots.base_ref), (&person.project_path, person.kind, &person.base_ref));
        assert_eq!(bots.project_path, project.path);
        assert_eq!((bots.worktree_name.is_some(), bots.branch.is_some()), (person.worktree_name.is_some(), person.branch.is_some()));
        assert!(bots.branch.is_some());
        assert_eq!(bots.cwd == bots.project_path, !worktree);
        assert_eq!(bots.unknown.keys().filter(|key| !person.unknown.contains_key(*key)).collect::<Vec<_>>(), [crate::bots::chat::STARTED_KEY]);
        assert_eq!(crate::bots::chat::acting_bot(&bots).as_deref(), Some(lead.atlas.as_str()));
        assert!(crate::bots::chat::session_bot(&bots).is_none(), "it is not one of the bot's chats");
    }
}

/// A refusal names the way that is open, where there is one, so the bot goes on instead of asking its owner.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bot_refused_a_command_is_told_the_way_that_is_open() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    let owners: SessionEntry = serde_json::from_value(json!({
        "id": "owners-own", "projectPath": "/fixture", "cwd": "/fixture", "title": "Mine", "created": "now", "modified": "now",
        "tabs": [{"id": "t", "harness": "claude", "created": "now"}],
    }))
    .unwrap();
    index::update(|entries| {
        entries.push(owners.clone());
        Ok(())
    })
    .unwrap();
    let refused = lead.bot("send", json!({"target": "owners-own", "text": "Go on"})).unwrap_err();
    assert_eq!(refused.code, "forbidden", "{refused:?}");
    assert!(refused.recovery.as_deref().unwrap().contains("terminalx bots tell"), "{refused:?}");
    let refused = lead.bot("pipelines.start", json!({})).unwrap_err();
    assert!(refused.recovery.as_deref().unwrap().contains("terminalx sessions create"), "{refused:?}");
}

/// What cannot be read is said to the bot, never taken for nothing: its record, and its work list.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bot_whose_files_cannot_be_read_is_told_so_at_its_start() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    let note = || crate::bots::chat::launch_note(&lead.chat, &lead.chat.tabs[0]).unwrap_or_default();
    lead.bot("bots.items.add", json!({"title": "Runner move"})).unwrap();
    assert!(note().contains("Runner move"));
    let root = crate::store::root().unwrap();
    let list = root.join(crate::bots::items::DIR).join(&lead.atlas).join(crate::bots::items::FILE);
    std::fs::write(&list, "{broken").unwrap();
    assert!(note().contains("Your work list could not be read") && note().contains("Your role"), "{}", note());
    std::fs::write(root.join("bots.json"), "{broken").unwrap();
    assert!(note().contains("your record could not be read"), "{}", note());
}

/// A worker that says a closing line after its report has reported: its bot is told what it reported, not that there is
/// no report.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_report_followed_by_a_closing_line_is_told_as_the_report_it_is() {
    let _home = crate::store::temp_home();
    let _switches = Switches;
    let lead = Lead::new();
    lead.bot("bots.items.add", json!({"title": "Runner move", "start": true})).unwrap();
    let helper = started_by(&lead, "report-of-atlas", &lead.chat.id);
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    for payload in [
        json!({"type": "user_message", "text": "Work"}),
        json!({"type": "turn_started"}),
        json!({"type": "assistant_text", "text": report("partial")}),
        json!({"type": "assistant_text", "text": "That is where it stands."}),
        json!({"type": "turn_completed", "status": "ok"}),
    ] {
        lead.service.manager.publish_external(&helper.id, "t", serde_json::from_value(payload).unwrap()).unwrap();
    }
    runs::reported(&lead.service.manager, &helper.id, Some("t"), Some("That is where it stands."), true);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert!(wakes[0].1.contains("(partial)") && !wakes[0].1.contains("no readable report"), "{}", wakes[0].1);

    // Another tab of the same session ends a turn with no report: what the first one said is not its report.
    index::update(|entries| {
        let entry = entries.iter_mut().find(|entry| entry.id == helper.id).unwrap();
        let mut second = entry.tabs[0].clone();
        second.id = "t2".into();
        entry.tabs.push(second);
        Ok(())
    })
    .unwrap();
    for payload in [json!({"type": "user_message", "text": "Review"}), json!({"type": "turn_started"}), json!({"type": "assistant_text", "text": "I stopped."}), json!({"type": "turn_completed", "status": "ok"})] {
        lead.service.manager.publish_external(&helper.id, "t2", serde_json::from_value(payload).unwrap()).unwrap();
    }
    lead.bot("bots.items.set", json!({"item": 1, "checkBack": "report"})).unwrap();
    runs::reported(&lead.service.manager, &helper.id, Some("t2"), Some("I stopped."), true);
    let wakes = woken();
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    assert!(wakes[0].1.contains("no readable report"), "{}", wakes[0].1);
}
