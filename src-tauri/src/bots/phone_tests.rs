use std::sync::Arc;

use serde_json::json;

use super::*;
use crate::bots::items::{By, NewItem};
use crate::sink::BroadcastSink;

fn bots_on() -> crate::store::TempHome {
    let home = crate::store::temp_home();
    set_bots(true);
    home
}

fn set_bots(on: bool) {
    let mut settings = crate::store::settings::load();
    settings.experimental.bots = on;
    crate::store::settings::save(&settings).unwrap();
}

fn manager() -> (SessionManager, Arc<BroadcastSink>) {
    let sink = Arc::new(BroadcastSink::new(256));
    let manager = SessionManager::new(
        sink.clone(),
        Arc::new(crate::sink::NoObserver),
        Arc::new(crate::harness::host::Host::new()),
        Arc::new(crate::pty::Terminals::new()),
        Arc::new(Default::default()),
        Arc::new(Default::default()),
        crate::hooks::prepare_control().unwrap(),
    );
    (manager, sink)
}

/// A bot with an item that asks its owner "Fix now or file it?".
fn asking(sink: &BroadcastSink) -> (crate::bots::Bot, crate::bots::items::Item) {
    let bot = crate::bots::chat::hire(sink, "security-auditor", "Sentry").unwrap();
    let new = NewItem { title: "Token written to a log".into(), summary: String::new(), done_means: Vec::new(), start: true, asked_by: None, added_by: None };
    items::add(sink, &bot, &By::Bot { session: None }, new).unwrap();
    let item = items::ask(sink, &bot, 1, "Fix now or file it?", &["Fix it now".into(), "File an issue".into(), "Not a problem".into()], Some(0)).unwrap();
    (bot, item)
}

fn refusal(error: anyhow::Error) -> String {
    match crate::bots::refusal(&error) {
        Some(crate::bots::BotError::Refused(message)) => message.clone(),
        Some(crate::bots::BotError::Off) => crate::bots::OFF_MESSAGE.into(),
        other => panic!("not a refusal: {other:?} {error:#}"),
    }
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn the_phone_lists_what_needs_the_owner_and_answers_it_as_the_window_does() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let (bot, item) = asking(&sink);
    let question = item.question.clone().unwrap();

    let listed = call(&manager, "list", &json!({})).unwrap();
    assert_eq!(listed["bots"]["bots"][0]["id"], bot.id.as_str());
    let entry = &listed["needsYou"]["entries"][0];
    assert_eq!((entry["kind"].as_str(), entry["botId"].as_str()), (Some("item"), Some(bot.id.as_str())));
    assert_eq!(entry["item"]["question"]["text"], "Fix now or file it?");
    assert_eq!(listed["team"][0]["botId"], bot.id.as_str());

    // The owner's choice, to the question they saw: recorded as the window records it, and sent to the home chat.
    items::SENT_FOR_TESTS.with(|sent| sent.borrow_mut().clear());
    let answered = call(&manager, "answer", &json!({"id": bot.id, "number": 1, "answer": 0, "question": question.id})).unwrap();
    assert_eq!(answered["item"]["state"], "inProgress");
    assert!(answered["item"]["question"].is_null());
    let last = answered["item"]["activity"].as_array().unwrap().last().unwrap().clone();
    assert_eq!((last["kind"].as_str(), last["by"].as_str(), last["text"].as_str()), (Some("chose"), Some(crate::bots::OWNER), Some("You chose answer 1")));
    let (home, _) = home_chat_of(&bot.id).expect("the home chat made at hire");
    let sent = items::SENT_FOR_TESTS.with(|sent| sent.borrow().clone());
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, home, "the answer goes to the bot's home chat");
    assert_eq!(sent[0].2, items::owner_choice_message(1, 0, "Fix it now"));

    // Answered once: the same answer again, or one to a question no longer asked, is refused.
    assert!(refusal(call(&manager, "answer", &json!({"id": bot.id, "number": 1, "answer": 0, "question": question.id})).unwrap_err()).contains("no longer asks"));
    assert!(call(&manager, "list", &json!({})).unwrap()["needsYou"]["entries"].as_array().unwrap().is_empty());
    assert_eq!(call(&manager, "list", &json!({})).unwrap()["team"][0]["working"], "Token written to a log");
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_typed_reply_answers_and_an_empty_one_is_refused() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let (bot, item) = asking(&sink);
    let question = item.question.unwrap().id;
    assert!(refusal(call(&manager, "answer", &json!({"id": bot.id, "number": 1})).unwrap_err()).contains("Choose an answer, or write one."));
    assert!(refusal(call(&manager, "answer", &json!({"id": bot.id, "number": 1, "text": "  ", "question": question})).unwrap_err()).contains("empty"));
    let answered = call(&manager, "answer", &json!({"id": bot.id, "number": 1, "text": "File it, low priority", "question": question})).unwrap();
    let last = answered["item"]["activity"].as_array().unwrap().last().unwrap().clone();
    assert_eq!((last["kind"].as_str(), last["by"].as_str()), (Some("answered"), Some(crate::bots::OWNER)));
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn pause_resume_and_pause_all_are_the_owners_and_say_so() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let atlas = crate::bots::create(&*sink, "cto", "Atlas").unwrap();
    let iris = crate::bots::create(&*sink, "ux-designer", "Iris").unwrap();
    let paused = call(&manager, "pause", &json!({"id": atlas.id})).unwrap();
    assert_eq!(paused["paused"]["by"], crate::bots::OWNER);
    assert_eq!(paused["paused"]["from"], crate::bots::pause::FROM_PHONE, "a phone pause says it came from the phone");
    assert!(crate::bots::get(&iris.id).unwrap().paused.is_none(), "only the bot named");
    let resumed = call(&manager, "resume", &json!({"id": atlas.id})).unwrap();
    assert!(resumed["paused"].is_null());
    let all = call(&manager, "pauseAll", &json!({})).unwrap();
    assert!(all["bots"].as_array().unwrap().iter().all(|bot| bot["paused"]["by"] == crate::bots::OWNER && bot["paused"]["from"] == crate::bots::pause::FROM_PHONE));
    assert!(call(&manager, "pause", &json!({})).is_err(), "a pause names its bot");
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bots_home_has_its_list_chats_duties_and_role_and_makes_nothing() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let (bot, _) = asking(&sink);
    let other = crate::bots::chat::new_chat(&*sink, &bot.id, None).unwrap();
    let before = index::load().unwrap().len();
    let home = call(&manager, "home", &json!({"id": bot.id})).unwrap();
    assert_eq!(home["bot"]["name"], "Sentry");
    assert_eq!(home["items"]["items"][0]["state"], "needsYou");
    let chats = home["chats"].as_array().unwrap();
    assert_eq!(chats.len(), 2);
    assert_eq!(chats[0]["home"], true, "the home chat first, though another is newer");
    assert_eq!(chats[1]["sessionId"], other.id.as_str());
    assert!(chats.iter().all(|chat| chat["running"] == false && chat["tabId"].is_string()));
    assert!(home["duties"].is_array());
    assert!(home["role"]["text"].as_str().unwrap().contains("ecurity"), "{}", home["role"]);
    assert_eq!(home["role"]["cut"], false);
    assert_eq!(index::load().unwrap().len(), before, "a read makes no chat");
    assert_eq!(call(&manager, "items", &json!({"id": bot.id})).unwrap()["items"][0]["number"], 1);
}

/// A bot's page said "Working" for as long as the agents of its chats had a program, long after their turns were over.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bots_chat_is_running_only_while_its_turn_is_or_goes_on_by_itself() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let (bot, _) = asking(&sink);
    let chat = crate::bots::chat::new_chat(&*sink, &bot.id, None).unwrap();
    let tab = chat.tabs[0].id.clone();
    manager.pretend_running_for_tests(&chat.id, &tab);
    let soon = chrono::Utc::now().timestamp_millis() + 60_000;
    for (status, goes_on_at, running) in [
        (index::TabStatus::Idle, None, false),
        (index::TabStatus::Completed, None, false),
        (index::TabStatus::InProgress, None, true),
        (index::TabStatus::Waiting, None, false),
        (index::TabStatus::Waiting, Some(soon), true),
    ] {
        index::update_tab(&chat.id, &tab, |tab| {
            tab.status = status;
            tab.set_goes_on_at(goes_on_at);
            Ok(())
        })
        .unwrap();
        let home = call(&manager, "home", &json!({"id": bot.id})).unwrap();
        let shown = home["chats"].as_array().unwrap().iter().find(|row| row["sessionId"] == chat.id.as_str()).unwrap()["running"].clone();
        assert_eq!(shown, running, "{status:?}, goes on at {goes_on_at:?}");
    }
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn with_bots_off_the_phone_is_refused_everything() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let (bot, _) = asking(&sink);
    set_bots(false);
    for (operation, params) in [("list", json!({})), ("home", json!({"id": bot.id})), ("answer", json!({"id": bot.id, "number": 1, "answer": 0})), ("pause", json!({"id": bot.id})), ("pauseAll", json!({}))] {
        assert_eq!(refusal(call(&manager, operation, &params).unwrap_err()), crate::bots::OFF_MESSAGE, "{operation}");
    }
    // Read from the store itself: the bots' own reads are refused too while Bots is off.
    assert!(crate::store::bots::get(&bot.id).unwrap().expect("the bot is still saved").paused.is_none());
}

#[test]
fn only_reads_are_open_to_a_phone_that_cannot_drive() {
    for operation in OPERATIONS {
        assert_eq!(acts(operation), !matches!(operation, "list" | "home" | "items"), "{operation}");
    }
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_phone_reaches_the_bots_through_its_own_admitted_connection() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let (bot, item) = asking(&sink);
    let phone = crate::local_runtime::mobile::ApprovalPhone::register(&manager);
    assert_eq!(phone.bots(&manager, json!({"operation": "list"})).unwrap()["needsYou"]["entries"][0]["botId"], bot.id.as_str());
    // An operation a phone is not given is refused as unknown.
    for refused in ["delete", "create", "roleWrite", "itemHand", "dutyRun"] {
        let error = phone.bots(&manager, json!({"operation": refused, "id": bot.id})).unwrap_err();
        assert_eq!(error.to_string(), crate::local_runtime::mobile::UNSUPPORTED, "{refused}");
    }
    let answered = phone.bots(&manager, json!({"operation": "answer", "id": bot.id, "number": 1, "answer": 1, "question": item.question.unwrap().id})).unwrap();
    assert_eq!(answered["item"]["state"], "inProgress");
    // A revoked phone does nothing more.
    phone.revoke(&manager);
    assert!(phone.bots(&manager, json!({"operation": "pause", "id": bot.id})).is_err());
    assert!(crate::bots::get(&bot.id).unwrap().paused.is_none());
}

/// PRO-515: a bot whose chat is in a turn is sent as working on it, with no item saying so, and as nothing once the turn ends.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_bot_whose_session_is_in_a_turn_is_listed_as_working_and_as_nothing_once_it_ends() {
    use crate::store::index::TabStatus;
    let _home = bots_on();
    let sink = Arc::new(BroadcastSink::new(256));
    let terminals = Arc::new(crate::pty::Terminals::new());
    let manager = SessionManager::new(
        sink.clone(),
        Arc::new(crate::sink::NoObserver),
        Arc::new(crate::harness::host::Host::new()),
        terminals.clone(),
        Arc::new(Default::default()),
        Arc::new(Default::default()),
        crate::hooks::prepare_control().unwrap(),
    );
    let atlas = crate::bots::chat::hire(sink.as_ref(), "cto", "Atlas").unwrap();
    let iris = crate::bots::chat::hire(sink.as_ref(), "ux-designer", "Iris").unwrap();
    let line = |id: &str| call(&manager, "list", &json!({})).unwrap()["team"].as_array().unwrap().iter().find(|line| line["botId"] == id).unwrap().clone();
    assert!(line(&atlas.id)["working"].is_null(), "nothing of it runs yet");

    // Its home chat in a turn: a live pane, an open turn, and the index saying so.
    let home = crate::bots::chat::home_chat(sink.as_ref(), &atlas.id).unwrap();
    let tab = home.tabs[0].id.clone();
    index::update_tab(&home.id, &tab, |tab| {
        tab.status = TabStatus::InProgress;
        Ok(())
    })
    .unwrap();
    manager.install_review_test_cli(&home.id, &tab, "secret");
    let pane = format!("{}-{}", home.id, tab);
    let spec = crate::pty::PaneSpec { cwd: &home.cwd, cols: 80, rows: 24, command: Some("sleep 60"), env: &[] };
    terminals.spawn(sink.clone(), &pane, spec).unwrap();
    manager.open_turn_for_test(&home.id, &tab);
    assert!(manager.is_running(&home.id, &tab));

    let working = line(&atlas.id);
    assert_eq!(working["working"], format!("Answering in “{}”", crate::bots::chat::HOME_CHAT_TITLE));
    assert_eq!(working["workingSince"], index::get(&home.id).unwrap().modified);
    assert!(line(&iris.id)["working"].is_null(), "another bot's turn is not this one's");

    // The turn ends: the index says so, and the bot is doing nothing again.
    index::update_tab(&home.id, &tab, |tab| {
        tab.status = TabStatus::Completed;
        Ok(())
    })
    .unwrap();
    assert!(line(&atlas.id)["working"].is_null());
}

#[test]
fn a_bot_whose_agent_stopped_at_a_usage_limit_is_listed_with_the_time_it_resets() {
    use crate::store::index::{TabStatus, UsageLimit};
    let _home = bots_on();
    let (manager, sink) = manager();
    let bot = crate::bots::chat::hire(sink.as_ref(), "cto", "Kestrel").unwrap();
    let chat = crate::bots::chat::home_chat(sink.as_ref(), &bot.id).unwrap();
    let limit = |status: TabStatus, limit: Option<UsageLimit>| {
        index::update_tab(&chat.id, &chat.tabs[0].id, |tab| {
            tab.status = status;
            tab.set_usage_limit(limit);
            Ok(())
        })
        .unwrap();
        call(&manager, "list", &json!({})).unwrap()["team"][0]["usageLimit"].clone()
    };
    let resets = chrono::Utc::now().timestamp_millis() + 3_600_000;
    assert_eq!(limit(TabStatus::Idle, None), json!(null));
    assert_eq!(limit(TabStatus::Idle, Some(UsageLimit { resets_at_ms: Some(resets) })), json!({"resetsAtMs": resets}));
    assert_eq!(limit(TabStatus::Idle, Some(UsageLimit { resets_at_ms: None })), json!({}), "a limit with no time named");
    assert_eq!(limit(TabStatus::Idle, Some(UsageLimit { resets_at_ms: Some(1) })), json!(null), "it has reset");
    assert_eq!(limit(TabStatus::InProgress, Some(UsageLimit { resets_at_ms: Some(resets) })), json!(null), "at work, it has room");
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn bots_home_includes_active_bot_started_sessions_without_displacing_home_chat() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let atlas = crate::bots::chat::hire(&*sink, "cto", "Atlas").unwrap();
    let iris = crate::bots::chat::hire(&*sink, "ux-designer", "Iris").unwrap();
    let atlas_home = crate::bots::chat::home_chat(&*sink, &atlas.id).unwrap();
    let iris_home = crate::bots::chat::home_chat(&*sink, &iris.id).unwrap();

    // A project session started by Atlas's home chat inherits `botStarted` (no `bot` key).
    let mut started = atlas_home.clone();
    started.id = "started-by-atlas".into();
    started.kind = index::SessionKind::Project;
    started.title = "Swarm: Native Stack Integrations".into();
    started.modified = "2099-01-01T00:00:00Z".into();
    started.unknown.clear();
    started.parent = Some(index::ParentRef { session_id: atlas_home.id.clone(), tab_id: None });
    started.tabs[0].id = "started-tab".into();
    crate::bots::chat::inherit(&mut started);
    assert_eq!(crate::bots::chat::session_bot(&started), None);
    assert_eq!(crate::bots::chat::acting_bot(&started).as_deref(), Some(atlas.id.as_str()));
    index::update(|sessions| {
        sessions.push(started.clone());
        Ok(())
    })
    .unwrap();

    // An archived botStarted session must stay hidden.
    let mut archived = started.clone();
    archived.id = "archived-by-atlas".into();
    archived.archived = true;
    archived.tabs[0].id = "archived-tab".into();
    index::update(|sessions| {
        sessions.push(archived);
        Ok(())
    })
    .unwrap();

    // A session started by Iris must not leak into Atlas's home.
    let mut other = iris_home.clone();
    other.id = "started-by-iris".into();
    other.kind = index::SessionKind::Project;
    other.title = "Iris work".into();
    other.unknown.clear();
    other.parent = Some(index::ParentRef { session_id: iris_home.id.clone(), tab_id: None });
    other.tabs[0].id = "iris-started-tab".into();
    crate::bots::chat::inherit(&mut other);
    index::update(|sessions| {
        sessions.push(other);
        Ok(())
    })
    .unwrap();

    let home = call(&manager, "home", &json!({"id": atlas.id})).unwrap();
    let chats = home["chats"].as_array().unwrap();
    let ids: Vec<&str> = chats.iter().map(|c| c["sessionId"].as_str().unwrap()).collect();
    assert_eq!(ids, vec![atlas_home.id.as_str(), "started-by-atlas"]);
    assert_eq!(chats[0]["home"], true, "the real home chat remains first");
    assert_eq!(chats[1]["home"], false, "botStarted session is not marked home");
    assert_eq!(chats[1]["title"], "Swarm: Native Stack Integrations");
    assert_eq!(chats[1]["tabId"], "started-tab");
    assert_eq!(home_chat_of(&atlas.id).unwrap().0, atlas_home.id);
}

/// In a workspace of several people each sees their own bots and nothing of the others': not what they do, not what
/// they ask or propose, not that they are there. That holds for every list there is, also one added later.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_member_of_a_workspace_sees_nothing_of_another_members_bots() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let hire = |name: &str, owner: &str| {
        let bot = crate::bots::chat::hire(&*sink, "cto", name).unwrap();
        crate::store::bots::change(
            |bots| {
                bots.iter_mut().find(|other| other.id == bot.id).unwrap().unknown.insert(crate::bots::moving::OWNER_USER_KEY.into(), json!(owner));
                Ok(())
            },
            |_| {},
        )
        .unwrap();
        crate::bots::suggestions::suggest(&*sink, &bot, &format!("{name} proposes"), "Worth it.", Default::default()).unwrap();
        let new = crate::bots::items::NewItem { title: format!("{name} works"), summary: String::new(), done_means: Vec::new(), start: true, asked_by: None, added_by: None };
        crate::bots::items::add(&*sink, &bot, &crate::bots::items::By::Bot { session: None }, new).unwrap();
        crate::bots::items::ask(&*sink, &bot, 1, &format!("{name} asks"), &["Yes".into(), "No".into()], None).unwrap();
        let chat = crate::bots::chat::home_chat(&*sink, &bot.id).unwrap();
        manager.put_question_for_tests(&chat.id, &chat.tabs[0].id, "Bash", json!({"command": format!("echo {name} runs")}));
        manager.hold_start_for_tests(&chat.id, &chat.tabs[0].id, &format!("{name} waits"));
        bot
    };
    let (atlas, iris) = (hire("Atlas", "user-a"), hire("Iris", "user-b"));
    for (user, own, other) in [("user-a", &atlas, &iris), ("user-b", &iris, &atlas)] {
        let seen = workspace_call(&manager, "list", &json!({}), Some(user)).unwrap();
        let text = seen.to_string();
        for word in ["proposes", "works", "asks", "runs", "waits"] {
            assert!(text.contains(&format!("{} {word}", own.name)), "{user} misses {word}: {text}");
            assert!(!text.contains(&format!("{} {word}", other.name)), "{user} is shown the other's: {word}");
        }
        assert!(!text.contains(&other.id) && !text.contains(&other.name), "{text}");
        for (name, list) in seen["needsYou"].as_object().unwrap() {
            for entry in list.as_array().unwrap() {
                assert_eq!(entry["botId"].as_str(), Some(own.id.as_str()), "{name}");
            }
        }
    }
    let nobody = workspace_call(&manager, "list", &json!({}), None).unwrap().to_string();
    assert!(!nobody.contains("Atlas") && !nobody.contains("Iris"), "{nobody}");
}

/// A chat from before it was titled is still called "Chat with …": the phone lists it by what its tab is about, as
/// the window does, and one with a name of its own by that.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn a_chat_nobody_named_is_listed_by_what_its_tab_is_about() {
    let _home = bots_on();
    let (manager, sink) = manager();
    let bot = crate::bots::chat::hire(sink.as_ref(), "cto", "Atlas").unwrap();
    let old = crate::bots::chat::new_chat(sink.as_ref(), &bot.id, None).unwrap();
    let named = crate::bots::chat::work_chat(sink.as_ref(), &bot, "Hand-off from Iris: Check the runner".into(), "personal").unwrap();
    for entry in [&old, &named] {
        index::update_tab(&entry.id, &entry.tabs[0].id, |tab| {
            tab.title = Some("Check why the build is slow".into());
            Ok(())
        })
        .unwrap();
    }
    let chats = call(&manager, "home", &json!({"id": bot.id})).unwrap()["chats"].clone();
    let title = |id: &str| chats.as_array().unwrap().iter().find(|chat| chat["sessionId"] == id).unwrap()["title"].clone();
    assert_eq!(title(&old.id), "Check why the build is slow");
    assert_eq!(title(&named.id), "Hand-off from Iris: Check the runner");
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn bots_home_reports_chat_running_only_while_a_tab_is_in_progress() {
    use crate::store::index::TabStatus;
    let _home = bots_on();
    let sink = Arc::new(BroadcastSink::new(256));
    let terminals = Arc::new(crate::pty::Terminals::new());
    let manager = SessionManager::new(
        sink.clone(),
        Arc::new(crate::sink::NoObserver),
        Arc::new(crate::harness::host::Host::new()),
        terminals.clone(),
        Arc::new(Default::default()),
        Arc::new(Default::default()),
        crate::hooks::prepare_control().unwrap(),
    );
    let atlas = crate::bots::chat::hire(sink.as_ref(), "cto", "Atlas").unwrap();
    let home = crate::bots::chat::home_chat(sink.as_ref(), &atlas.id).unwrap();
    let tab = home.tabs[0].id.clone();
    let chat_running = || {
        call(&manager, "home", &json!({"id": atlas.id})).unwrap()["chats"][0]["running"]
            .as_bool()
            .unwrap()
    };

    // Stale InProgress on disk with no live process must not report running=true.
    index::update_tab(&home.id, &tab, |t| {
        t.status = TabStatus::InProgress;
        Ok(())
    })
    .unwrap();
    assert!(!manager.is_running(&home.id, &tab));
    assert!(!chat_running(), "dead/restarted session with stale InProgress must not report running=true");

    // Keep a live warm pane running while the tab is Completed (finished its task).
    manager.install_review_test_cli(&home.id, &tab, "secret");
    let pane = format!("{}-{}", home.id, tab);
    let spec = crate::pty::PaneSpec { cwd: &home.cwd, cols: 80, rows: 24, command: Some("sleep 60"), env: &[] };
    terminals.spawn(sink.clone(), &pane, spec).unwrap();
    assert!(manager.is_running(&home.id, &tab), "warm process stays alive between turns");

    index::update_tab(&home.id, &tab, |t| {
        t.status = TabStatus::Completed;
        Ok(())
    })
    .unwrap();
    assert!(!chat_running(), "warm idle/completed session must not report running=true");

    index::update_tab(&home.id, &tab, |t| {
        t.status = TabStatus::InProgress;
        Ok(())
    })
    .unwrap();
    assert!(chat_running(), "live tab actively in progress must report running=true");

    index::update_tab(&home.id, &tab, |t| {
        t.status = TabStatus::Idle;
        Ok(())
    })
    .unwrap();
    assert!(!chat_running(), "read idle tab with warm process still alive must report running=false");
}
