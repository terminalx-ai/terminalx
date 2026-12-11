use super::*;

fn core(dir: &tempfile::TempDir) -> Core {
    let mut core = Core::load(dir.path().join("reminder.json"), "1", 0, 0).unwrap();
    establish(&mut core);
    core
}
fn establish(core: &mut Core) {
    let mut saved = core.saved.clone();
    saved.first_seen_at = Some(-MIN_AGE_MS);
    saved.finished_sessions = vec!["previous-1".into(), "previous-2".into(), "previous-3".into()];
    core.save(saved).unwrap();
    core.ready = true;
    core.quiet_since = -QUIET_MS;
}
fn launches(core: &mut Core, count: u64, now: i64) {
    for _ in 0..count {
        core.work_started(core.saved.launches + 1, now).unwrap();
    }
}
fn event(payload: Payload) -> AgentEvent {
    AgentEvent { id: "event".into(), session_id: "s".into(), tab_id: "t".into(), harness: "codex".into(), seq: 1, ts: String::new(), message_ts: None, prompt_request_id: None, subagent: None, payload }
}
fn prompt(text: &str, queued: bool) -> AgentEvent {
    event(Payload::UserMessage { author: None, bot: None, text: text.into(), images: vec![], files: Vec::new(), baseline: None, queued, cwd: None })
}
fn done(status: TurnStatus) -> AgentEvent {
    event(Payload::TurnCompleted { status, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None })
}
fn finish_session(core: &mut Core, session: &str, now: i64) {
    for mut event in [prompt("finish the work", false), done(TurnStatus::Ok)] {
        event.session_id = session.into();
        core.observe(&event, now).unwrap();
    }
}
fn show(core: &mut Core, status: StarStatus, now: i64) {
    let ticket = core.begin_check(now).expect("eligible");
    core.checked(ticket, status, false, now).unwrap();
}

#[test]
fn fresh_install_waits_three_full_days_even_with_both_triggers_and_many_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Core::load(dir.path().join("reminder.json"), "1", 0, 0).unwrap();
    c.ready = true;
    launches(&mut c, INITIAL_THRESHOLD, 0);
    for session in ["first", "second", "third", "fourth"] {
        finish_session(&mut c, session, 0);
    }
    assert!(c.pending_usage && c.pending_completion);
    assert_eq!(c.saved.finished_sessions.len(), MIN_FINISHED_SESSIONS, "history is bounded");
    for now in [QUIET_MS, 24 * 60 * 60 * 1000 - 1, MIN_AGE_MS - 1] {
        assert_eq!(c.begin_check(now), None, "neither trigger bypasses the grace period");
    }
    show(&mut c, StarStatus::NotStarred, MIN_AGE_MS);
    assert!(c.view.visible);
}

#[test]
fn age_and_work_starts_cannot_replace_three_distinct_successful_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Core::load(dir.path().join("reminder.json"), "1", 0, 0).unwrap();
    c.ready = true;
    launches(&mut c, INITIAL_THRESHOLD, MIN_AGE_MS);
    for _ in 0..5 {
        finish_session(&mut c, "same-session", MIN_AGE_MS);
    }
    // Another tab in the same session is still the same session.
    for mut event in [prompt("another tab", false), done(TurnStatus::Ok)] {
        event.session_id = "same-session".into();
        event.tab_id = "other-tab".into();
        c.observe(&event, MIN_AGE_MS).unwrap();
    }
    assert_eq!(c.saved.finished_sessions, ["same-session"]);
    assert_eq!(c.begin_check(MIN_AGE_MS + QUIET_MS), None);
    finish_session(&mut c, "second-session", MIN_AGE_MS);
    assert_eq!(c.begin_check(MIN_AGE_MS + QUIET_MS), None);
    finish_session(&mut c, "third-session", MIN_AGE_MS);
    show(&mut c, StarStatus::NotStarred, MIN_AGE_MS + QUIET_MS);
    assert!(c.view.visible);
}

#[test]
fn only_live_meaningful_successes_count_as_finished_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Core::load(dir.path().join("reminder.json"), "1", 0, 0).unwrap();
    c.observe(&done(TurnStatus::Ok), 0).unwrap();
    for (text, queued, status) in [(" ", false, TurnStatus::Ok), ("work", true, TurnStatus::Ok), ("work", false, TurnStatus::Error), ("work", false, TurnStatus::Aborted)] {
        c.observe(&prompt(text, queued), 0).unwrap();
        c.observe(&done(status), 0).unwrap();
    }
    for mut event in [prompt("subagent work", false), done(TurnStatus::Ok)] {
        event.subagent = Some(crate::events::SubagentRef { id: "child".into(), label: None });
        c.observe(&event, 0).unwrap();
    }
    assert!(c.saved.finished_sessions.is_empty());
    finish_session(&mut c, "live-session", 0);
    assert_eq!(c.saved.finished_sessions, ["live-session"]);
}

#[test]
fn age_and_finished_sessions_survive_restart_and_update_without_startup_eligibility() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("reminder.json");
    let mut c = Core::load(path.clone(), "1", 0, 100).unwrap();
    finish_session(&mut c, "first", 100);
    finish_session(&mut c, "second", 200);
    let mut c = Core::load(path, "2", 0, MIN_AGE_MS + 100).unwrap();
    c.ready = true;
    assert_eq!(c.saved.first_seen_at, Some(100));
    assert_eq!(c.saved.finished_sessions, ["first", "second"]);
    assert_eq!(c.begin_check(MIN_AGE_MS + 100 + QUIET_MS), None);
    finish_session(&mut c, "second", MIN_AGE_MS + 100);
    assert_eq!(c.begin_check(MIN_AGE_MS + 100 + QUIET_MS), None);
    finish_session(&mut c, "third", MIN_AGE_MS + 100);
    show(&mut c, StarStatus::NotStarred, MIN_AGE_MS + 100 + QUIET_MS);
    assert!(c.view.visible);
}

#[test]
fn legacy_state_gets_a_grace_period_without_inventing_finished_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("reminder.json");
    std::fs::write(&path, r#"{"launches":1000,"usageSchema":1,"baseline":0,"appVersion":"1"}"#).unwrap();
    let mut c = Core::load(path.clone(), "1", 1000, 100).unwrap();
    c.ready = true;
    c.work_started(1001, 100).unwrap();
    assert_eq!(c.saved.first_seen_at, Some(100));
    assert!(c.saved.finished_sessions.is_empty());
    assert_eq!(c.begin_check(100 + QUIET_MS), None);
    let c = Core::load(path, "1", 1001, 200).unwrap();
    assert_eq!(c.saved.first_seen_at, Some(100), "migration must not restart the grace period");
}

#[test]
fn usage_trigger_also_waits_for_idle_agents_and_quiet_input() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, INITIAL_THRESHOLD, 0);
    c.active.insert("waiting/tab".into());
    assert_eq!(c.begin_check(QUIET_MS), None);
    c.active.clear();
    c.quiet_since = QUIET_MS;
    assert_eq!(c.begin_check(2 * QUIET_MS - 1), None);
    show(&mut c, StarStatus::NotStarred, 2 * QUIET_MS);
    assert!(c.view.visible);
}

#[test]
fn usage_is_monotonic_and_evaluated_only_on_new_launches() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    c.work_started(0, 0).unwrap();
    assert_eq!(c.saved.launches, 0);
    launches(&mut c, 34, 0);
    assert_eq!(c.begin_check(0), None);
    c.work_started(34, 0).unwrap();
    assert_eq!(c.saved.launches, 34);
    launches(&mut c, 1, 0);
    show(&mut c, StarStatus::NotStarred, 0);
    assert!(c.view.visible);
    assert_eq!(c.view.mode, Some(Mode::Direct));
    assert_eq!(c.begin_action(), Some((0, Mode::Direct)));
    assert_eq!(c.begin_action(), None);
}

#[test]
fn dismissal_requires_three_days_and_another_seventy_launches_across_restart() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, 35, 0);
    show(&mut c, StarStatus::Unknown, 0);
    c.defer(100).unwrap();
    assert_eq!(c.saved.next_threshold, 70);
    let mut c = Core::load(c.path, "1", c.saved.launches, 100).unwrap();
    c.ready = true;
    assert_eq!(c.saved.baseline, 35);
    launches(&mut c, 69, COOLDOWN_MS + 100);
    assert_eq!(c.begin_check(COOLDOWN_MS + 100), None);
    launches(&mut c, 1, COOLDOWN_MS + 100);
    show(&mut c, StarStatus::Unknown, COOLDOWN_MS + 100);
    assert_eq!(c.view.mode, Some(Mode::Browser));
}

#[test]
fn elapsed_cooldown_alone_does_not_check_github() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    c.defer(0).unwrap();
    launches(&mut c, 70, COOLDOWN_MS - 1);
    assert_eq!(c.begin_check(COOLDOWN_MS), None);
    launches(&mut c, 1, COOLDOWN_MS);
    assert!(c.begin_check(COOLDOWN_MS).is_some());
}

#[test]
fn update_resets_baseline_but_preserves_dismissal_and_supporter() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, 35, 0);
    c.defer(0).unwrap();
    let mut c = Core::load(c.path, "2", c.saved.launches, 1).unwrap();
    c.ready = true;
    assert_eq!(c.saved.baseline, 35);
    assert_eq!(c.saved.next_threshold, 35);
    assert_eq!(c.saved.cooldown_until, COOLDOWN_MS);
    launches(&mut c, 35, 1);
    assert_eq!(c.begin_check(1), None);
    c.complete().unwrap();
    let c = Core::load(c.path, "3", c.saved.launches, COOLDOWN_MS).unwrap();
    assert!(c.saved.completed);
}

#[test]
fn successful_completion_requires_live_meaningful_prompt_and_quiet_idle_window() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    c.observe(&done(TurnStatus::Ok), 0).unwrap(); // resume/idle boundary
    assert!(!c.pending_completion);
    for (text, queued, status) in [("", false, TurnStatus::Ok), ("work", true, TurnStatus::Ok), ("work", false, TurnStatus::Error), ("work", false, TurnStatus::Aborted)] {
        c.observe(&prompt(text, queued), 0).unwrap();
        c.observe(&done(status), 0).unwrap();
        assert!(!c.pending_completion);
    }
    c.observe(&prompt("fix the test", false), 0).unwrap();
    c.observe(&done(TurnStatus::Ok), 100).unwrap();
    c.active.insert("other/tab".into()); // working and waiting use the same gate
    assert_eq!(c.begin_check(5000), None);
    c.active.clear();
    c.quiet_since = 5000;
    assert_eq!(c.begin_check(6199), None);
    show(&mut c, StarStatus::NotStarred, 6200);
    assert_eq!(c.saved.completion_version.as_deref(), Some("1"));
    c.defer(6200).unwrap();
    c.observe(&prompt("more work", false), COOLDOWN_MS + 6200).unwrap();
    c.observe(&done(TurnStatus::Ok), COOLDOWN_MS + 6200).unwrap();
    assert!(!c.pending_completion);
}

#[test]
fn async_completion_result_waits_for_typing_and_new_activity_without_another_lookup() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    c.observe(&prompt("work", false), 0).unwrap();
    c.observe(&done(TurnStatus::Ok), 0).unwrap();
    let ticket = c.begin_check(1200).unwrap();
    c.active.insert("other/tab".into());
    c.quiet_since = 1300;
    c.checked(ticket, StarStatus::NotStarred, false, 1400).unwrap();
    assert!(!c.view.visible);
    assert_eq!(c.begin_check(5000), None);
    c.active.clear();
    c.show_prepared(2499).unwrap();
    assert!(!c.view.visible);
    c.show_prepared(2500).unwrap();
    assert!(c.view.visible);
}

#[test]
fn simultaneous_triggers_share_a_check_and_dismissal_invalidates_its_result() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, 35, 0);
    c.observe(&prompt("work", false), 0).unwrap();
    c.observe(&done(TurnStatus::Ok), 0).unwrap();
    let ticket = c.begin_check(1200).unwrap();
    assert_eq!(c.begin_check(1200), None);
    c.defer(1300).unwrap();
    c.checked(ticket, StarStatus::NotStarred, false, 1400).unwrap();
    assert!(!c.view.visible);
    assert!(c.prepared.is_none());
    assert!(!c.checking);
}

#[test]
fn existing_star_and_successful_direct_action_survive_restarts_and_updates() {
    for existing in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let mut c = core(&dir);
        launches(&mut c, 35, 0);
        show(&mut c, if existing { StarStatus::Starred } else { StarStatus::NotStarred }, 0);
        if !existing {
            let (ticket, mode) = c.begin_action().unwrap();
            c.acted(ticket, mode, true, 1).unwrap();
        }
        assert!(c.saved.completed);
        assert!(!c.view.visible);
        let mut c = Core::load(c.path, "2", c.saved.launches, 999999999).unwrap();
        c.ready = true;
        launches(&mut c, 1000, 999999999);
        assert_eq!(c.begin_check(999999999), None);
    }
}

#[test]
fn direct_failure_offers_explicit_browser_retry_and_browser_success_only_defers() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, 35, 0);
    show(&mut c, StarStatus::NotStarred, 0);
    let (ticket, mode) = c.begin_action().unwrap();
    c.acted(ticket, mode, false, 1).unwrap();
    assert!(c.view.visible);
    assert_eq!(c.view.mode, Some(Mode::Browser));
    assert!(!c.action);
    let (ticket, mode) = c.begin_action().unwrap();
    c.acted(ticket, mode, false, 2).unwrap();
    assert!(c.view.visible);
    let (ticket, mode) = c.begin_action().unwrap();
    c.acted(ticket, mode, true, 3).unwrap();
    assert!(!c.view.visible);
    assert!(!c.saved.completed);
    assert_eq!(c.saved.cooldown_until, COOLDOWN_MS + 3);
    assert_eq!(c.saved.next_threshold, 70);
}

#[test]
fn completion_during_cooldown_is_consumed_for_the_version() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    c.defer(0).unwrap();
    c.observe(&prompt("work", false), 1).unwrap();
    c.observe(&done(TurnStatus::Ok), 2).unwrap();
    assert_eq!(c.saved.completion_version.as_deref(), Some("1"));
    let c = Core::load(c.path, "1", c.saved.launches, COOLDOWN_MS).unwrap();
    assert_eq!(c.saved.completion_version.as_deref(), Some("1"));
}

#[test]
fn late_action_failure_cannot_reshow_dismissed_card() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, 35, 0);
    show(&mut c, StarStatus::NotStarred, 0);
    let (ticket, mode) = c.begin_action().unwrap();
    c.defer(1).unwrap();
    assert_eq!(c.begin_action(), None);
    c.acted(ticket, mode, false, 2).unwrap();
    assert!(!c.view.visible);
    assert!(c.view.error.is_none());
}

#[test]
fn corrupt_persistence_is_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.json");
    std::fs::write(&path, "broken").unwrap();
    assert!(Core::load(path.clone(), "1", 0, 0).is_err());
    assert_eq!(std::fs::read_to_string(path).unwrap(), "broken");
}

#[test]
fn migrating_to_work_starts_preserves_cooldown_backoff_and_completion_state() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("reminder.json");
    let old = Saved { launches: 35, baseline: 10, next_threshold: 70, cooldown_until: 5000,
        app_version: "1".into(), completion_version: Some("1".into()), ..Saved::default() };
    store::write_json(&path, &old).unwrap();
    let mut c = Core::load(path.clone(), "1", 26, 0).unwrap();
    assert_eq!((c.saved.launches, c.saved.baseline, c.saved.usage_schema), (26, 26, 1));
    assert_eq!(c.saved.next_threshold, 70);
    assert_eq!(c.saved.cooldown_until, 5000);
    assert_eq!(c.saved.completion_version.as_deref(), Some("1"));
    assert!(!c.pending_usage);
    c.work_started(27, 1).unwrap();
    let c = Core::load(path, "1", 27, 2).unwrap();
    assert_eq!(c.saved.baseline, 26, "migration must not rebase on every restart");
}

#[test]
fn lifetime_hydration_and_stale_notifications_do_not_trigger_usage() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Core::load(dir.path().join("reminder.json"), "1", 100, 0).unwrap();
    establish(&mut c);
    c.work_started(100, 0).unwrap();
    c.work_started(99, 0).unwrap();
    assert_eq!(c.begin_check(0), None);
    c.work_started(134, 0).unwrap();
    assert_eq!(c.begin_check(0), None);
    c.work_started(135, 0).unwrap();
    assert!(c.begin_check(0).is_some());
    let mut c = Core::load(c.path, "1", 135, 1).unwrap();
    c.ready = true;
    c.work_started(135, 1).unwrap();
    assert_eq!(c.begin_check(1), None, "loading the same durable count is not new usage");
}

#[test]
fn repeated_live_cycles_in_one_tab_feed_the_reminder_from_the_activity_ledger() {
    let _home = store::temp_home();
    let _runtime = store::activity::writer_for_test();
    let mut c = Core::load(store::root().unwrap().join("reminder.json"), "1", 0, 0).unwrap();
    for state in [TabStatus::InProgress, TabStatus::InProgress, TabStatus::Waiting, TabStatus::InProgress, TabStatus::Completed] {
        if let Some(total) = store::activity::transition("same/tab", state, store::activity::Source::Live) {
            c.work_started(total as u64, 0).unwrap();
        }
    }
    assert_eq!(store::activity::summary().unwrap().agents_spawned, 2);
    assert_eq!(c.saved.launches, 2);
}

#[test]
fn the_reminder_takes_the_runtimes_count_without_opening_the_lease() {
    use store::activity::tests::{finish, lease_held, spawn_child, wait_for};
    let _home = store::temp_home();
    let _app = store::activity::app_for_test();
    let root = store::root().unwrap();
    let mut runtime = spawn_child("runtime_child", &root, &[("ACTIVITY_TEST_TURNS", "40".into())]);
    wait_for(&root.join("runtime-ready"), &mut runtime);
    // The app launches while the runtime holds the lease.
    let nag = StarNag::load("1");
    {
        let core = nag.core.lock().unwrap();
        assert!(!core.saved.completed, "the reminder still works beside a runtime");
        assert_eq!(core.saved.launches, 40);
    }
    assert!(lease_held(&root), "the runtime kept the lease");
    // Once attached, the runtime's own count: never usage by itself.
    nag.counted(42);
    nag.counted(41);
    {
        let mut core = nag.core.lock().unwrap();
        establish(&mut core);
        assert_eq!(core.saved.launches, 42);
        assert_eq!(core.begin_check(0), None);
        core.work_started(42 + INITIAL_THRESHOLD, 0).unwrap();
        assert!(core.begin_check(0).is_some(), "live starts after it still count");
    }
    finish(&root.join("runtime-quit"), runtime);
}

#[test]
fn unknown_lookup_still_offers_a_direct_star_when_gh_can_try_it() {
    // A failed or slow lookup is not a reason to send the reader to a browser:
    // starring is idempotent, and a failed attempt falls back to the browser.
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, 35, 0);
    let ticket = c.begin_check(0).expect("eligible");
    c.checked(ticket, StarStatus::Unknown, true, 0).unwrap();
    assert_eq!(c.view.mode, Some(Mode::Direct));
    assert!(c.view.visible);

    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, 35, 0);
    let ticket = c.begin_check(0).expect("eligible");
    c.checked(ticket, StarStatus::Unknown, false, 0).unwrap();
    assert_eq!(c.view.mode, Some(Mode::Browser));
}

#[test]
fn unknown_lookup_direct_star_failure_falls_back_to_the_browser() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = core(&dir);
    launches(&mut c, 35, 0);
    let ticket = c.begin_check(0).expect("eligible");
    c.checked(ticket, StarStatus::Unknown, true, 0).unwrap();
    assert_eq!(c.view.mode, Some(Mode::Direct));

    // The direct star fails: the card stays, now offering the browser.
    let (ticket, mode) = c.begin_action().unwrap();
    assert_eq!(mode, Mode::Direct);
    c.acted(ticket, mode, false, 1).unwrap();
    assert!(c.view.visible);
    assert_eq!(c.view.mode, Some(Mode::Browser));
    assert!(!c.saved.completed);

    // Opening the browser only defers: the star itself is not confirmed.
    let (ticket, mode) = c.begin_action().unwrap();
    assert_eq!(mode, Mode::Browser);
    c.acted(ticket, mode, true, 2).unwrap();
    assert!(!c.view.visible);
    assert!(!c.saved.completed);
    assert_eq!(c.saved.cooldown_until, COOLDOWN_MS + 2);
}
