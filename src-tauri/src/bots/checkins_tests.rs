//! Unit tests for bounded, self-scheduled bot check-ins: duration parsing,
//! validation and caps, atomic persistence, countdown ticks, hourly rate
//! limits, manual check-now, cancellation, and bot deletion cleanup.

use chrono::{TimeDelta, Utc};
use serde_json::json;

use super::*;
use crate::sink::BroadcastSink;

fn bots_on() -> crate::store::TempHome {
    let home = crate::store::temp_home();
    let mut settings = crate::store::settings::load();
    settings.experimental.bots = true;
    crate::store::settings::save(&settings).unwrap();
    home
}

fn make_bot(name: &str) -> (BroadcastSink, Bot) {
    let sink = BroadcastSink::new(32);
    let bot = crate::bots::create(&sink, "watcher", name).unwrap();
    (sink, bot)
}

fn sample_input(bot_id: &str, session_id: &str) -> NewCheckin {
    NewCheckin {
        bot_id: bot_id.into(),
        session_id: session_id.into(),
        tab_id: "tab-1".into(),
        title: "Check CI on PR #42".into(),
        prompt: "Check whether CI finished on PR #42 and summarize any failure.".into(),
        every_seconds: 300,
        max_times: 3,
        silent_on_chat_apps: true,
    }
}

#[test]
fn duration_parser_accepts_bounded_units_and_rejects_out_of_range() {
    assert_eq!(parse_every("30s").unwrap(), 30);
    assert_eq!(parse_every("5m").unwrap(), 300);
    assert_eq!(parse_every("2h").unwrap(), 7200);
    assert_eq!(parse_every("1d").unwrap(), 86_400);
    assert_eq!(parse_every("1h30m").unwrap(), 5400);
    assert_eq!(parse_every("7d").unwrap(), MAX_EVERY_SECONDS);

    for bad in ["", "0s", "29s", "8d", "5", "5w", "abc", "-5m"] {
        assert!(parse_every(bad).is_err(), "{bad} should be refused");
    }
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn adding_checkins_enforces_bounds_defaults_and_persists_atomically() {
    let _home = bots_on();
    let (sink, bot) = make_bot("Atlas");
    let now = Utc::now();

    let created = add(&sink, sample_input(&bot.id, "sess-1"), now).unwrap();
    assert_eq!(created.bot_id, bot.id);
    assert_eq!(created.remaining, 3);
    assert_eq!(created.max_times, 3);
    assert_eq!(created.state, CheckinState::Pending);
    assert!(created.silent_on_chat_apps);
    assert_eq!(parse_time(&created.next_at).unwrap(), parse_time(&stamp(now + TimeDelta::seconds(300))).unwrap());

    // Persisted at bot-checkins.json at the store root.
    let file_path = crate::store::root().unwrap().join(FILE);
    assert!(file_path.is_file());
    let loaded = read().unwrap();
    assert_eq!(loaded.checkins.len(), 1);
    assert_eq!(loaded.checkins[0].id, created.id);

    // Invalid title, prompt, interval, or repetition bounds are refused.
    assert!(add(&sink, NewCheckin { title: "   ".into(), ..sample_input(&bot.id, "sess-1") }, now).is_err());
    assert!(add(&sink, NewCheckin { prompt: "".into(), ..sample_input(&bot.id, "sess-1") }, now).is_err());
    assert!(add(&sink, NewCheckin { every_seconds: 10, ..sample_input(&bot.id, "sess-1") }, now).is_err());
    assert!(add(&sink, NewCheckin { every_seconds: MAX_EVERY_SECONDS + 1, ..sample_input(&bot.id, "sess-1") }, now).is_err());
    assert!(add(&sink, NewCheckin { max_times: 0, ..sample_input(&bot.id, "sess-1") }, now).is_err());
    assert!(add(&sink, NewCheckin { max_times: MAX_TIMES + 1, ..sample_input(&bot.id, "sess-1") }, now).is_err());

    // Session pending cap is enforced.
    for i in 1..MAX_PENDING_PER_SESSION {
        let mut input = sample_input(&bot.id, "sess-1");
        input.title = format!("Check #{i}");
        add(&sink, input, now).unwrap();
    }
    assert!(
        add(&sink, sample_input(&bot.id, "sess-1"), now).is_err(),
        "exceeding MAX_PENDING_PER_SESSION must be refused"
    );
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn tick_fires_due_checkins_decrements_remaining_and_completes_without_looping() {
    let _home = bots_on();
    let (sink, bot) = make_bot("Kestrel");
    let t0 = DateTime::parse_from_rfc3339("2026-12-30T12:00:00Z").unwrap().with_timezone(&Utc);

    let mut input = sample_input(&bot.id, "sess-a");
    input.every_seconds = 180;
    input.max_times = 2;
    let checkin = add(&sink, input, t0).unwrap();

    let mut delivered: Vec<(String, String)> = Vec::new();

    // Before next_at: nothing fires.
    let before = t0 + TimeDelta::seconds(179);
    assert_eq!(tick_with(&sink, before, |_, _| false, |_, c| { delivered.push((c.id.clone(), c.prompt.clone())); Ok(()) }), 0);
    assert!(delivered.is_empty());

    // While tab is busy in a turn: skipped until idle.
    let t1 = t0 + TimeDelta::seconds(180);
    assert_eq!(tick_with(&sink, t1, |_, _| true, |_, c| { delivered.push((c.id.clone(), c.prompt.clone())); Ok(()) }), 0);
    assert!(delivered.is_empty());

    // First fire: remaining 2 -> 1, next_at advances by 180s.
    assert_eq!(tick_with(&sink, t1, |_, _| false, |_, c| { delivered.push((c.id.clone(), c.prompt.clone())); Ok(()) }), 1);
    assert_eq!(delivered.len(), 1);
    let after_first = list(Some(&bot.id), None, true).unwrap();
    assert_eq!(after_first[0].id, checkin.id);
    assert_eq!(after_first[0].remaining, 1);
    assert_eq!(after_first[0].state, CheckinState::Pending);
    assert_eq!(after_first[0].next_at, stamp(t1 + TimeDelta::seconds(180)));

    // Second fire: remaining 1 -> 0, state becomes Completed.
    let t2 = t1 + TimeDelta::seconds(180);
    assert_eq!(tick_with(&sink, t2, |_, _| false, |_, c| { delivered.push((c.id.clone(), c.prompt.clone())); Ok(()) }), 1);
    assert_eq!(delivered.len(), 2);
    let after_second = list(Some(&bot.id), None, true).unwrap();
    assert_eq!(after_second[0].remaining, 0);
    assert_eq!(after_second[0].state, CheckinState::Completed);

    // Further ticks never fire again (bounded, never infinite).
    let t3 = t2 + TimeDelta::hours(1);
    assert_eq!(tick_with(&sink, t3, |_, _| false, |_, c| { delivered.push((c.id.clone(), c.prompt.clone())); Ok(()) }), 0);
    assert_eq!(delivered.len(), 2);
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn paused_bot_is_skipped_and_hourly_rate_limit_caps_fires() {
    let _home = bots_on();
    let (sink, bot) = make_bot("Sentry");
    let t0 = DateTime::parse_from_rfc3339("2026-12-30T12:00:00Z").unwrap().with_timezone(&Utc);

    let mut input = sample_input(&bot.id, "sess-p");
    input.every_seconds = 60;
    input.max_times = 20;
    add(&sink, input, t0).unwrap();

    // Pause bot: due check-in does not fire.
    crate::bots::pause(&sink, &bot.id, crate::bots::OWNER).unwrap();
    assert_eq!(tick_with(&sink, t0 + TimeDelta::seconds(60), |_, _| false, |_, _| Ok(())), 0);

    // Resume bot and add a second check-in so total due fires exceed MAX_FIRES_PER_HOUR.
    crate::bots::resume(&sink, &bot.id).unwrap();
    let mut second = sample_input(&bot.id, "sess-p2");
    second.every_seconds = 60;
    second.max_times = 5;
    add(&sink, second, t0).unwrap();

    let mut total_fired = 0usize;
    let mut now = t0;
    for _ in 0..25 {
        now += TimeDelta::seconds(60);
        total_fired += tick_with(&sink, now, |_, _| false, |_, _| Ok(()));
    }
    assert_eq!(total_fired, MAX_FIRES_PER_HOUR, "per-bot hourly fire limit must cap fires");
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn run_now_and_cancel_respect_state_and_bot_scope() {
    let _home = bots_on();
    let (sink, bot_a) = make_bot("Atlas");
    let (_, bot_b) = make_bot("Iris");
    let t0 = DateTime::parse_from_rfc3339("2026-12-30T12:00:00Z").unwrap().with_timezone(&Utc);

    let mut input = sample_input(&bot_a.id, "sess-1");
    input.max_times = 2;
    let checkin = add(&sink, input, t0).unwrap();

    // Another bot cannot run or cancel Atlas's check-in.
    assert!(run_now_with(&sink, &checkin.id, Some(&bot_b.id), t0 + TimeDelta::seconds(10), |_, _| Ok(())).is_err());
    assert!(cancel(&sink, &checkin.id, Some(&bot_b.id), t0 + TimeDelta::seconds(10)).is_err());

    // Run now fires before next_at and decrements remaining from 2 to 1.
    let mut ran_prompts = Vec::new();
    let after_run = run_now_with(&sink, &checkin.id, Some(&bot_a.id), t0 + TimeDelta::seconds(15), |_, c| {
        ran_prompts.push(c.prompt.clone());
        Ok(())
    })
    .unwrap();
    assert_eq!(ran_prompts.len(), 1);
    assert_eq!(after_run.remaining, 1);
    assert_eq!(after_run.state, CheckinState::Pending);

    // Cancel transitions to Cancelled with remaining = 0.
    let cancelled = cancel(&sink, &checkin.id, Some(&bot_a.id), t0 + TimeDelta::seconds(20)).unwrap();
    assert_eq!(cancelled.state, CheckinState::Cancelled);
    assert_eq!(cancelled.remaining, 0);

    // Cancelled check-in no longer appears in pending list and cannot be run now.
    assert!(list(Some(&bot_a.id), None, false).unwrap().is_empty());
    assert!(run_now_with(&sink, &checkin.id, None, t0 + TimeDelta::seconds(25), |_, _| Ok(())).is_err());
    assert_eq!(tick_with(&sink, t0 + TimeDelta::hours(1), |_, _| false, |_, _| Ok(())), 0);
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn delivery_failures_back_off_and_cancel_after_max_failures() {
    let _home = bots_on();
    let (sink, bot) = make_bot("Beacon");
    let t0 = DateTime::parse_from_rfc3339("2026-12-30T12:00:00Z").unwrap().with_timezone(&Utc);
    let checkin = add(&sink, sample_input(&bot.id, "sess-fail"), t0).unwrap();

    let mut now = t0 + TimeDelta::seconds(300);
    for attempt in 1..MAX_FAILURES {
        assert_eq!(tick_with(&sink, now, |_, _| false, |_, _| Err(anyhow::anyhow!("chat offline"))), 0);
        let row = list(Some(&bot.id), None, true).unwrap().into_iter().find(|c| c.id == checkin.id).unwrap();
        assert_eq!(row.state, CheckinState::Pending);
        assert_eq!(row.fail_count, attempt);
        assert_eq!(row.remaining, 3);
        now += TimeDelta::seconds(RETRY_BACKOFF_SECONDS);
    }
    // Final failure cancels the check-in instead of retrying forever.
    assert_eq!(tick_with(&sink, now, |_, _| false, |_, _| Err(anyhow::anyhow!("chat offline"))), 0);
    let row = list(Some(&bot.id), None, true).unwrap().into_iter().find(|c| c.id == checkin.id).unwrap();
    assert_eq!(row.state, CheckinState::Cancelled);
    assert_eq!(row.remaining, 0);
}

#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn forget_bot_cleans_up_checkins_and_serde_defaults_silent_to_true() {
    let _home = bots_on();
    let (sink, bot) = make_bot("Pulse");
    let now = Utc::now();
    add(&sink, sample_input(&bot.id, "sess-1"), now).unwrap();
    assert_eq!(list(Some(&bot.id), None, false).unwrap().len(), 1);

    forget_bot(&sink, &bot.id).unwrap();
    assert!(list(Some(&bot.id), None, true).unwrap().is_empty());

    // Deserializing a check-in without silentOnChatApps defaults it to true and preserves unknown fields.
    let parsed: BotCheckin = serde_json::from_value(json!({
        "id": "chk_1",
        "botId": "b1",
        "sessionId": "s1",
        "tabId": "t1",
        "title": "Check deploy",
        "prompt": "Check deploy status",
        "everySeconds": 300,
        "remaining": 2,
        "maxTimes": 3,
        "nextAt": "2026-12-30T12:05:00Z",
        "createdAt": "2026-12-30T12:00:00Z",
        "state": "pending",
        "futureField": "kept"
    }))
    .unwrap();
    assert!(parsed.silent_on_chat_apps);
    let saved = serde_json::to_value(&parsed).unwrap();
    assert_eq!(saved["futureField"], "kept");
}
