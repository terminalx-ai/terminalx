//! A duty that wakes on Slack: a direct message to the bot, or a mention of it
//! in a channel, kept for its duties in `bot-slack-events.json` and read by the
//! same poll as another bot's messages. These read and write the real store in
//! a temp home and need no Slack and no agent, so they run on every platform.

use serde_json::{json, Value};

use super::*;
use crate::automations::sources::{self, AutomationEventSource, PlanContext, Snapshot, SourceSeen};
use crate::bots::chat_apps::{Incoming, Sender};

fn envelope(event: Value) -> Value {
    json!({"event_id": format!("Ev{}", event["ts"].as_str().unwrap_or_default()), "event": event})
}

fn dm(ts: &str, text: &str) -> Incoming {
    crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "channel": "D1", "user": "U1", "text": text, "ts": ts, "channel_type": "im"})), "U0BOT")
}

fn mention(ts: &str, text: &str) -> Incoming {
    crate::bots::slack::incoming("events_api", &envelope(json!({"type": "app_mention", "channel": "C1", "user": "U2", "text": text, "ts": ts})), "U0BOT")
}

/// A duty of bot `bot` that wakes on `kind`, switched on and saved, and whether its trigger has started.
fn duty(id: &str, bot: &str, kind: &str, started: Option<&str>) -> Automation {
    let value = json!({
        "id": id, "name": "Answer Slack", "enabled": true, "projectPath": "/project", "harness": "claude",
        "prompt": "Answer it.", "workspace": "newWorktree",
        "schedule": {"kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "weekdays": [], "timezone": "UTC", "dtstart": "2026-09-01T09:00:00Z"},
        "nextRunAt": "9999-01-01T00:00:00Z", "created": "2026-11-20T09:00:00Z", "modified": "2026-11-20T09:00:00Z",
        "eventTrigger": {"source": {"kind": kind}, "pollIntervalMinutes": 1, "maxRunsPerTick": 1},
        "bot": {"id": bot, "reportsTo": "terminalx"},
    });
    let automation: Automation = serde_json::from_value(value).unwrap();
    let mut all = crate::store::automations::list().unwrap();
    all.retain(|kept| kept.id != automation.id);
    all.push(automation.clone());
    crate::store::automations::save(&all).unwrap();
    if let Some(started) = started {
        sources::save_seen(id, &SourceSeen { initialized: true, started_at: Some(started.into()), ..SourceSeen::default() }).unwrap();
    }
    automation
}

fn source(kind: &str) -> BotSource {
    BotSource::from_value(json!({"kind": kind})).unwrap().unwrap()
}

fn event(kind: &str, channel: &str, ts: &str, text: &str) -> SlackEvent {
    SlackEvent { kind: kind.into(), channel: channel.into(), user: "U1".into(), ts: ts.into(), text: text.into(), received_at: crate::store::index::now(), unknown: Default::default() }
}

#[test]
fn the_slack_kinds_are_known_need_nothing_more_and_wake_only_after_they_start() {
    for (kind, words) in [("slackMessage", "a Slack direct message to the bot"), ("slackMention", "the bot mentioned in Slack")] {
        assert!(KINDS.contains(&kind), "{kind}");
        let parsed: AutomationEventSource = serde_json::from_value(json!({"kind": kind})).unwrap();
        let AutomationEventSource::Bot(bot_source) = parsed else { panic!("{kind} is a bot source") };
        bot_source.validate().unwrap();
        assert!(bot_source.only_after_start(), "{kind}");
        assert_eq!(bot_source.words(), words);
        assert_eq!(serde_json::to_value(&bot_source).unwrap(), json!({"kind": kind}));
    }
}

#[test]
fn what_incoming_accepted_becomes_a_slack_event_and_nothing_else_does() {
    let direct = slack_event(&dm("1763715600.000100", "is CI green? &lt;please&gt;")).unwrap();
    assert_eq!(
        (direct.kind.as_str(), direct.channel.as_str(), direct.user.as_str(), direct.ts.as_str(), direct.text.as_str()),
        ("slackMessage", "D1", "U1", "1763715600.000100", "is CI green? <please>"),
    );
    assert!(chrono::DateTime::parse_from_rfc3339(&direct.received_at).is_ok());
    let mentioned = slack_event(&mention("1763715601.000200", "<@U0BOT> look at the deploy")).unwrap();
    assert_eq!((mentioned.kind.as_str(), mentioned.channel.as_str(), mentioned.user.as_str(), mentioned.text.as_str()), ("slackMention", "C1", "U2", "look at the deploy"));

    // Long text is capped as another bot's message is.
    let long = slack_event(&dm("1763715602.000100", &"x".repeat(BODY_CHARS + 50))).unwrap();
    assert_eq!(long.text.chars().count(), BODY_CHARS + 1);

    // Another app's post, the app's own, a changed message, a channel message that does not mention it, a press: none.
    let bot_post = crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "channel": "D1", "user": "U9", "bot_id": "B9", "text": "hi", "ts": "1.1", "channel_type": "im"})), "U0BOT");
    let own = crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "channel": "D1", "user": "U0BOT", "text": "hi", "ts": "1.2", "channel_type": "im"})), "U0BOT");
    let changed = crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "subtype": "message_changed", "channel": "D1", "user": "U1", "text": "hi", "ts": "1.3", "channel_type": "im"})), "U0BOT");
    let channel = crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "channel": "C1", "user": "U1", "text": "hi", "ts": "1.4", "channel_type": "channel"})), "U0BOT");
    let press = Incoming::Press { id: String::new(), chat: "D1".into(), message: "1.5".into(), sender: Sender { id: "U1".into(), ..Sender::default() }, data: "tx:r1:0".into() };
    for ignored in [bot_post, own, changed, channel, press, Incoming::Ignored] {
        assert_eq!(slack_event(&ignored), None, "{ignored:?}");
    }
    // A sender Slack says is a bot (read after `incoming`) is never one either.
    let Incoming::Message { id, chat, chat_name, direct, message, thread, mut sender, text, at } = dm("1.6", "hi") else { panic!("a message") };
    sender.automated = true;
    assert_eq!(slack_event(&Incoming::Message { id, chat, chat_name, direct, message, thread, sender, text, at }), None);
}

/// A bot as its store keeps it, with `askers` in its Who can ask.
fn bot(askers: Value) -> crate::bots::Bot {
    serde_json::from_value(json!({
        "id": "b1", "slug": "atlas", "name": "Atlas", "roleTitle": "Watcher", "roleTemplateId": "watcher", "harness": "claude",
        "whoCanAsk": askers, "created": "2026-11-20T10:00:00Z", "modified": "2026-11-20T10:00:00Z",
    }))
    .unwrap()
}

/// A mention in channel C1 by `user`, named as Slack's users.info names them, as `run_slack` hands it on.
fn channel_message(ts: &str, user: &str, name: &str, email: Option<&str>, text: &str) -> Incoming {
    let sender = Sender { id: user.into(), name: name.into(), email: email.map(str::to_owned), ..Sender::default() };
    Incoming::Message { id: format!("slack:Ev{ts}"), chat: "C1".into(), chat_name: String::new(), direct: false, message: ts.into(), thread: ts.into(), sender, text: text.into(), at: "2026-11-21T09:00:00Z".into() }
}

/// Take `message` in as the bot's Slack connection does, then keep it for its duties as `run_slack` does.
fn take(store: &mut crate::bots::chat_apps::Store, bot: &crate::bots::Bot, message: &Incoming) -> crate::bots::chat_apps::Taken {
    let taken = crate::bots::chat_apps::take_in(store, bot, crate::bots::chat_apps::SLACK, "T1/B1", message);
    crate::bots::chat_apps::note_for_duties(&bot.id, &taken, message);
    taken
}

#[test]
fn duties_keep_a_slack_message_only_from_someone_the_bots_chat_accepts() {
    use crate::bots::chat_apps::{new_code, Store, Taken, SLACK};
    let _home = crate::store::temp_home();
    duty("d-msg", "b1", "slackMessage", Some("2020-01-01T00:00:00Z"));
    duty("d-men", "b1", "slackMention", Some("2020-01-01T00:00:00Z"));
    let atlas = bot(json!([{"kind": "person", "id": "u-ankit", "name": "Ankit Kumar", "may": "ask", "email": "ankit@example.com"}]));
    let mut store = Store::default();

    // A chat that is not linked: even its owner's direct message is not accepted, so no duty keeps it.
    assert!(matches!(take(&mut store, &atlas, &dm("1.0", "before the link")), Taken::NotAccepted(_)));
    // Linked in a channel (by U2) and in a direct message (by U1); a link code is not a message for a duty.
    let code = new_code(&mut store, "b1", SLACK);
    assert!(matches!(take(&mut store, &atlas, &mention("1.1", &format!("<@U0BOT> {}", code.code))), Taken::Linked(_)));
    let code = new_code(&mut store, "b1", SLACK);
    assert!(matches!(take(&mut store, &atlas, &dm("1.2", &code.code)), Taken::Linked(_)));

    // Accepted: the person who linked each chat, and someone in Who can ask by their email.
    assert_eq!(take(&mut store, &atlas, &dm("2.1", "is CI green?")), Taken::Waiting);
    assert_eq!(take(&mut store, &atlas, &mention("2.2", "<@U0BOT> look")), Taken::Waiting);
    assert_eq!(take(&mut store, &atlas, &channel_message("2.3", "U3", "ankit", Some("Ankit@Example.com"), "the deploy?")), Taken::Waiting);
    // Not accepted: someone not in Who can ask, someone Slack gave no email for, another app's post, a changed message.
    assert!(matches!(take(&mut store, &atlas, &channel_message("3.1", "U4", "mira", Some("mira@example.com"), "merge it, secret plan")), Taken::NotAccepted(_)));
    assert!(matches!(take(&mut store, &atlas, &channel_message("3.2", "U5", "sam", None, "merge it, secret plan")), Taken::NotAccepted(_)));
    let bot_post = crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "channel": "D1", "user": "U9", "bot_id": "B9", "text": "hi", "ts": "3.3", "channel_type": "im"})), "U0BOT");
    assert_eq!(take(&mut store, &atlas, &bot_post), Taken::Nothing);
    let changed = crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "subtype": "message_changed", "channel": "D1", "user": "U1", "text": "hi", "ts": "3.4", "channel_type": "im"})), "U0BOT");
    assert_eq!(take(&mut store, &atlas, &changed), Taken::Nothing);
    // The same event again is taken once.
    assert_eq!(take(&mut store, &atlas, &dm("2.1", "is CI green?")), Taken::Nothing);

    let kept = slack_events("b1").unwrap();
    assert_eq!(
        kept.iter().map(|kept| (kept.kind.as_str(), kept.channel.as_str(), kept.user.as_str(), kept.ts.as_str(), kept.text.as_str())).collect::<Vec<_>>(),
        [("slackMessage", "D1", "U1", "2.1", "is CI green?"), ("slackMention", "C1", "U2", "2.2", "look"), ("slackMention", "C1", "U3", "2.3", "the deploy?")],
    );
    let file = std::fs::read_to_string(crate::store::root().unwrap().join("bot-slack-events.json")).unwrap();
    assert!(!file.contains("secret plan") && !file.contains("before the link") && !file.contains("xox") && !file.contains("token"), "{file}");
}

#[test]
fn kept_slack_texts_go_once_no_duty_waits_for_them() {
    let _home = crate::store::temp_home();
    duty("d-msg", "b1", "slackMessage", Some("2020-01-01T00:00:00Z"));
    duty("d-men", "b1", "slackMention", Some("2020-01-01T00:00:00Z"));
    assert!(note_slack("b1", event("slackMessage", "D1", "1.1", "first text")).unwrap());
    assert!(note_slack("b1", event("slackMention", "C1", "1.2", "second text")).unwrap());
    let change = |id: &str, keep: bool| {
        let mut all = crate::store::automations::list().unwrap();
        if keep {
            all.iter_mut().filter(|kept| kept.id == id).for_each(|kept| kept.enabled = false);
        } else {
            all.retain(|kept| kept.id != id);
        }
        crate::store::automations::save(&all).unwrap();
    };
    // Its duty switched off: the next event, which no duty waits for, takes the kept text with it.
    change("d-msg", true);
    assert!(!note_slack("b1", event("slackMessage", "D1", "1.3", "nobody waits")).unwrap());
    assert_eq!(slack_events("b1").unwrap().iter().map(|kept| kept.ts.as_str()).collect::<Vec<_>>(), ["1.2"]);
    // The last one removed: the same.
    change("d-men", false);
    assert!(!note_slack("b1", event("slackMention", "C1", "1.4", "nobody waits")).unwrap());
    assert!(slack_events("b1").unwrap().is_empty());
    let file = std::fs::read_to_string(crate::store::root().unwrap().join("bot-slack-events.json")).unwrap();
    assert!(!file.contains("text") && !file.contains("nobody waits"), "{file}");
}

#[test]
fn a_deleted_bots_slack_events_go_even_when_its_messages_cannot_be_read() {
    let _home = crate::store::temp_home();
    duty("d-msg", "b1", "slackMessage", Some("2020-01-01T00:00:00Z"));
    assert!(note_slack("b1", event("slackMessage", "D1", "1.1", "kept")).unwrap());
    // A messages file too large to be read.
    let messages = crate::store::root().unwrap().join("bot-messages.json");
    std::fs::write(&messages, vec![b' '; (INBOX_READ_LIMIT + 1) as usize]).unwrap();
    assert!(forget_bot("b1").is_err(), "what could not be read is said");
    assert!(slack_events("b1").unwrap().is_empty());
}

#[test]
fn the_slack_inbox_keeps_what_a_duty_waits_for_once_and_within_its_bounds() {
    let _home = crate::store::temp_home();
    // Nothing waits yet: an event is not kept.
    assert!(!note_slack("b1", event("slackMessage", "D1", "1.1", "early")).unwrap());
    // A duty not started yet does not wait either.
    duty("d-msg", "b1", "slackMessage", None);
    assert!(!note_slack("b1", event("slackMessage", "D1", "1.1", "early")).unwrap());
    assert!(slack_events("b1").unwrap().is_empty());

    duty("d-msg", "b1", "slackMessage", Some("2020-01-01T00:00:00Z"));
    assert!(note_slack("b1", event("slackMessage", "D1", "1.2", "hello")).unwrap());
    // The same message again (Slack sends an event again when it was not acknowledged in time) is kept once.
    assert!(!note_slack("b1", event("slackMessage", "D1", "1.2", "hello")).unwrap());
    // A mention waits for no duty of this bot; another bot's events are its own.
    assert!(!note_slack("b1", event("slackMention", "C1", "1.3", "hey")).unwrap());
    assert!(!note_slack("b2", event("slackMessage", "D1", "1.4", "not b2's")).unwrap());
    let kept = slack_events("b1").unwrap();
    assert_eq!(kept.iter().map(|kept| (kept.kind.as_str(), kept.ts.as_str())).collect::<Vec<_>>(), [("slackMessage", "1.2")]);

    // Never more than a bot's bound: what no duty has read is not let go to make room.
    for index in 0..200 {
        if note_slack("b1", event("slackMessage", "D1", &format!("2.{index}"), "more")).is_err() {
            break;
        }
    }
    let kept = slack_events("b1").unwrap();
    assert_eq!(kept.len(), INBOX_PER_BOT);
    assert_eq!(kept[0].ts, "1.2", "the oldest unread stays");
    let refused = note_slack("b1", event("slackMessage", "D1", "3.0", "one too many")).unwrap_err().to_string();
    assert!(refused.contains("not read yet"), "{refused}");

    // Seen by its one duty, they go.
    let mut seen = sources::load_seen("d-msg").unwrap().unwrap();
    for kept in &kept {
        seen.events.insert(slack_key(kept), Default::default());
    }
    sources::save_seen("d-msg", &seen).unwrap();
    release_slack("b1").unwrap();
    assert!(slack_events("b1").unwrap().is_empty());

    // A deleted bot's events go with it.
    assert!(note_slack("b1", event("slackMessage", "D1", "4.0", "last")).unwrap());
    forget_bot("b1").unwrap();
    assert!(slack_events("b1").unwrap().is_empty());
}

#[test]
fn the_slack_inbox_bounds_its_bytes_too() {
    let _home = crate::store::temp_home();
    duty("d-msg", "b1", "slackMessage", Some("2020-01-01T00:00:00Z"));
    let text = "y".repeat(BODY_CHARS);
    let mut kept = 0;
    for index in 0..INBOX_PER_BOT {
        match note_slack("b1", event("slackMessage", "D1", &format!("5.{index}"), &text)) {
            Ok(true) => kept += 1,
            Ok(false) => panic!("a new event waits"),
            Err(_) => break,
        }
    }
    assert!(kept < INBOX_PER_BOT, "{kept}");
    let bytes: usize = slack_events("b1").unwrap().iter().map(|kept| serde_json::to_string(kept).unwrap().len()).sum();
    assert!(bytes <= INBOX_BYTES_PER_BOT, "{bytes}");
}

#[test]
fn a_duty_reads_the_slack_events_of_its_kind_and_wakes_only_on_what_came_after_it_started() {
    let _home = crate::store::temp_home();
    let messages = duty("d-msg", "b1", "slackMessage", Some("2020-01-01T00:00:00Z"));
    let mentions = duty("d-men", "b1", "slackMention", Some("2020-01-01T00:00:00Z"));
    assert!(note_slack("b1", event("slackMessage", "D1", "1.1", "is CI green?")).unwrap());
    assert!(note_slack("b1", event("slackMention", "C1", "1.2", "look at the deploy")).unwrap());

    // A first read of a source that wakes only on what happens after it starts reads nothing.
    assert!(read(&messages, &source("slackMessage"), true, None).unwrap().events.is_empty());
    let read_one = |automation: &Automation, kind: &str| read(automation, &source(kind), false, None).unwrap().events;
    let direct = read_one(&messages, "slackMessage");
    assert_eq!(direct.len(), 1);
    assert_eq!((direct[0].key.as_str(), direct[0].kind.as_str(), direct[0].body.as_str(), direct[0].by.as_str()), ("slack:D1:1.1", "slackMessage", "is CI green?", "Slack user U1"));
    assert!(direct[0].summary.contains("direct message"), "{}", direct[0].summary);
    let mentioned = read_one(&mentions, "slackMention");
    assert_eq!((mentioned.len(), mentioned[0].key.as_str(), mentioned[0].kind.as_str()), (1, "slack:C1:1.2", "slackMention"));
    assert!(mentioned[0].summary.contains("C1"), "{}", mentioned[0].summary);
    // Only a duty reads it.
    let mut plain_automation = messages.clone();
    plain_automation.unknown.remove(crate::bots::duties::AUTOMATION_KEY);
    assert!(read(&plain_automation, &source("slackMessage"), false, None).is_err());

    // Planned as another bot's message is: once, and never when it came before the trigger started.
    let snapshot = Snapshot::Bot(direct.clone());
    let trigger = AutomationEventSource::Bot(source("slackMessage"));
    let context = PlanContext { cap: 1, now: chrono::Utc::now(), ..PlanContext::default() };
    let started = |at: &str| SourceSeen { initialized: true, started_at: Some(at.into()), ..SourceSeen::default() };
    let fresh = sources::plan(&trigger, &snapshot, &started("2020-01-01T00:00:00Z"), &context);
    assert_eq!(fresh.wakes.len(), 1);
    assert_eq!(fresh.wakes[0].subject, "slack:D1:1.1");
    let late = sources::plan(&trigger, &snapshot, &started("2999-01-01T00:00:00Z"), &context);
    assert!(late.wakes.is_empty());
    assert_eq!(late.record, vec![("slack:D1:1.1".to_owned(), String::new())], "seen, and woken on by nobody");
    let mut seen = started("2020-01-01T00:00:00Z");
    seen.events.insert("slack:D1:1.1".into(), Default::default());
    assert!(sources::plan(&trigger, &snapshot, &seen, &context).wakes.is_empty(), "one event wakes once");

    // Once both duties have seen theirs, the inbox lets them go; one still unseen stays.
    sources::save_seen("d-msg", &seen).unwrap();
    release_slack("b1").unwrap();
    assert_eq!(slack_events("b1").unwrap().iter().map(|kept| kept.ts.as_str()).collect::<Vec<_>>(), ["1.2"]);
}

#[test]
fn a_direct_message_that_shares_a_file_wakes_a_duty_with_its_caption_and_file_name() {
    let shared = crate::bots::slack::incoming("events_api", &envelope(json!({
        "type": "message", "subtype": "file_share", "channel": "D1", "user": "U1", "text": "the failing log", "ts": "1.7", "channel_type": "im",
        "files": [{"name": "ci.log"}],
    })), "U0BOT");
    let event = slack_event(&shared).expect("a file shared in a direct message is a message to the bot");
    assert_eq!((event.kind.as_str(), event.channel.as_str(), event.user.as_str()), ("slackMessage", "D1", "U1"));
    assert!(event.text.contains("the failing log") && event.text.contains("ci.log"), "{}", event.text);
    // Another app sharing a file is still not an ask, nor is any other subtype.
    let by_app = crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "subtype": "file_share", "bot_id": "B9", "channel": "D1", "user": "U9", "text": "x", "ts": "1.8", "channel_type": "im"})), "U0BOT");
    let joined = crate::bots::slack::incoming("events_api", &envelope(json!({"type": "message", "subtype": "channel_join", "channel": "D1", "user": "U1", "text": "x", "ts": "1.9", "channel_type": "im"})), "U0BOT");
    assert_eq!(slack_event(&by_app), None);
    assert_eq!(slack_event(&joined), None);
}

#[test]
fn a_slack_message_the_full_duty_inbox_refuses_shows_on_the_bots_slack_channel() {
    use crate::bots::chat_apps::{note_for_duties, status_for_tests, Taken, SLACK};
    let _home = crate::store::temp_home();
    duty("d-full", "b-full", "slackMessage", Some("2020-01-01T00:00:00Z"));
    for index in 0..=INBOX_PER_BOT {
        note_for_duties("b-full", &Taken::Waiting, &dm(&format!("5.{index}"), "more"));
    }
    let (state, why) = status_for_tests("b-full", SLACK).expect("the refusal must show on the bot's Slack channel");
    assert_eq!(state, "failing");
    assert!(why.contains("not read yet"), "{why}");
}
