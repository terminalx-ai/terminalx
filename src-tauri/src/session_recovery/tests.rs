use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};

use super::*;
use crate::events::{Payload, TurnStatus};
use crate::sink::{EventSink, Handler, ListenerId};

#[derive(Default)]
pub(super) struct MockDispatcher {
    pub(super) sent: Mutex<Vec<(String, String, String, bool)>>,
    pub(super) fail_next: Mutex<bool>,
    /// What was said of the timers of cut-off turns, in order.
    pub(super) timers: Mutex<Vec<(AutoResumeStatus, Option<String>)>>,
}

impl AutoResumeDispatcher for MockDispatcher {
    fn dispatch_auto_resume(&self, entry: &AutoResumeEntry, prompt: &str) -> Result<()> {
        let mut fail = self.fail_next.lock().unwrap();
        if *fail {
            *fail = false;
            return Err(anyhow!("provider still cooling down"));
        }
        self.sent.lock().unwrap().push((
            entry.session_id.clone(),
            entry.tab_id.clone(),
            prompt.to_string(),
            entry.is_swarm_worker,
        ));
        Ok(())
    }

    fn cut_off_timer(&self, entry: &AutoResumeEntry) {
        self.timers.lock().unwrap().push((entry.status, entry.cancel_reason.clone()));
    }
}

#[derive(Default)]
pub(super) struct RecordingSink {
    events: Mutex<Vec<(String, String)>>,
}

impl EventSink for RecordingSink {
    fn emit_raw(&self, event: &str, payload: Box<serde_json::value::RawValue>) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload.get().to_string()));
    }

    fn listen(&self, _event: &str, _handler: Handler) -> ListenerId {
        ListenerId::Event(0)
    }

    fn unlisten(&self, _id: ListenerId) {}
}

pub(super) fn temp_store_path(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "tx-auto-resume-test-{label}-{}.json",
        uuid::Uuid::new_v4().simple()
    ))
}

#[test]
fn extracts_structured_rate_limit_reset_timestamps() {
    let now = 1_790_000_000_000i64;

    // Epoch seconds on RateLimited
    let p_sec = Payload::RateLimited {
        status: Some("rejected".into()),
        resets_at: Some(1_790_003_600),
        window: Some("five_hour".into()),
        message: None,
    };
    let extracted = extract_rate_limit_reset(&p_sec, now).expect("should extract seconds");
    assert_eq!(extracted.resets_at_ms, 1_790_003_600_000);
    assert_eq!(extracted.window.as_deref(), Some("five_hour"));

    // Warning status does not arm auto-resume
    let p_warn = Payload::RateLimited {
        status: Some("allowed_warning".into()),
        resets_at: Some(1_790_003_600_000),
        window: Some("five_hour".into()),
        message: None,
    };
    assert!(extract_rate_limit_reset(&p_warn, now).is_none());

    // Error payload with JSON resetAt ISO-8601
    let p_iso = Payload::Error {
        message: r#"usage_limit_reached {"resetAt":"2026-12-22T12:00:00Z"}"#.into(),
        fatal: true,
        detail: None,
    };
    let iso_extracted = extract_rate_limit_reset(&p_iso, now).expect("should extract ISO");
    assert_eq!(
        iso_extracted.resets_at_ms,
        DateTime::parse_from_rfc3339("2026-12-22T12:00:00Z")
            .unwrap()
            .timestamp_millis()
    );

    // TurnCompleted error with retry-after seconds
    let p_retry = Payload::TurnCompleted {
        status: TurnStatus::Error,
        final_text: Some("429 Too Many Requests: rate_limit exceeded".into()),
        detail: Some("retry-after: 180".into()),
        head: None,
        duration_ms: None,
        usage: None,
        auth_failed: false,
    };
    let retry_extracted =
        extract_rate_limit_reset(&p_retry, now).expect("should extract retry-after");
    assert_eq!(retry_extracted.resets_at_ms, now + 180_000);
}

/// The first text is what Codex 0.180.0 answered to a plan's limit; the second is its form for another day.
#[test]
fn a_plans_limit_told_in_words_keeps_its_time() {
    use chrono::{Local, TimeZone};
    let at = |day: u32, hour: u32, minute: u32| Local.with_ymd_and_hms(2026, 6, day, hour, minute, 0).unwrap().timestamp_millis();
    let limit = |said: &str| Payload::Error {
        message: format!("You\u{2019}ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or {said}."),
        fatal: false,
        detail: None,
    };
    let now = at(15, 18, 18);
    let reset = |said: &str| extract_rate_limit_reset(&limit(said), now).map(|reset| reset.resets_at_ms);
    assert_eq!(reset("try again at 8:18 PM"), Some(at(15, 20, 19)));
    assert_eq!(reset("try again at Jun 18th, 2026 12:05 AM"), Some(at(18, 0, 6)));
    assert_eq!(reset("try again at 12:30 PM"), Some(at(15, 12, 31)), "past already: the limit is over");
    for unclear in ["try again later", "try again at 20:18", "try again at 13:00 PM", "try again at 8:75 PM"] {
        assert_eq!(reset(unclear), None, "{unclear}");
    }
}

#[test]
fn caps_wait_at_24h_and_dispatches_exact_continue_prompt_for_session_and_swarm() {
    let now = 1_800_000_000_000i64;
    let worker = AutoResumeWorker::new(None);
    let sink = Arc::new(RecordingSink::default());
    let dispatcher = Arc::new(MockDispatcher::default());
    worker.attach_runtime(sink.clone(), dispatcher.clone());

    // 48h out -> clamped to 24h max wait
    let entry = worker
        .arm_at(
            ArmAutoResumeRequest {
                session_id: "sess-cap".into(),
                tab_id: "tab-cap".into(),
                resets_at_ms: now + 48 * 3600 * 1000,
                window: Some("seven_day".into()),
                is_swarm_worker: true,
                swarm_id: Some("swarm-1".into()),
                worker_name: Some("worker-a".into()),
            },
            now,
        )
        .unwrap();
    assert!(entry.capped);
    assert_eq!(entry.resume_at_ms, now + MAX_WAIT_MS);
    assert_eq!(entry.status, AutoResumeStatus::Armed);
    assert!(entry.is_swarm_worker);

    // Not due yet 1s before deadline
    assert_eq!(worker.process_due(now + MAX_WAIT_MS - 1_000), 0);
    // Fires at deadline
    assert_eq!(worker.process_due(now + MAX_WAIT_MS), 1);

    let sent = dispatcher.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].2, AUTO_RESUME_PROMPT);
    assert_eq!(sent[0].2, "Continue where you left off.");
    assert!(sent[0].3);

    let after = worker.get("sess-cap", "tab-cap").unwrap();
    assert_eq!(after.status, AutoResumeStatus::Dispatched);
    assert_eq!(after.attempts_used, 1);
}

#[test]
fn enforces_bounded_retry_budget_and_resets_after_clean_turn() {
    let now = 1_800_000_000_000i64;
    let worker = AutoResumeWorker::new(None);
    let dispatcher = Arc::new(MockDispatcher::default());
    worker.attach_runtime(Arc::new(RecordingSink::default()), dispatcher.clone());

    for attempt in 0..MAX_AUTO_RESUMES_PER_WINDOW {
        let base = now + (attempt as i64) * 120_000;
        let armed = worker
            .arm_at(
                ArmAutoResumeRequest {
                    session_id: "sess-budget".into(),
                    tab_id: "tab-budget".into(),
                    resets_at_ms: base + 10_000,
                    window: Some("five_hour".into()),
                    is_swarm_worker: false,
                    swarm_id: None,
                    worker_name: None,
                },
                base,
            )
            .unwrap();
        assert_eq!(armed.status, AutoResumeStatus::Armed);
        assert_eq!(worker.process_due(base + 15_000), 1);
    }

    // 4th attempt hits budget cap and transitions to Exhausted without dispatching.
    let fourth_now = now + 500_000;
    let exhausted = worker
        .arm_at(
            ArmAutoResumeRequest {
                session_id: "sess-budget".into(),
                tab_id: "tab-budget".into(),
                resets_at_ms: fourth_now + 10_000,
                window: Some("five_hour".into()),
                is_swarm_worker: false,
                swarm_id: None,
                worker_name: None,
            },
            fourth_now,
        )
        .unwrap();
    assert_eq!(exhausted.status, AutoResumeStatus::Exhausted);
    assert_eq!(exhausted.attempts_used, MAX_AUTO_RESUMES_PER_WINDOW);
    assert_eq!(worker.process_due(fourth_now + 60_000), 0);
    assert_eq!(dispatcher.sent.lock().unwrap().len(), 3);

    // Clean turn completion clears budget for future turns.
    worker.on_turn_succeeded_at("sess-budget", "tab-budget", fourth_now + 70_000);
    assert!(worker.get("sess-budget", "tab-budget").is_none());

    let fresh = worker
        .arm_at(
            ArmAutoResumeRequest {
                session_id: "sess-budget".into(),
                tab_id: "tab-budget".into(),
                resets_at_ms: fourth_now + 80_000,
                window: None,
                is_swarm_worker: false,
                swarm_id: None,
                worker_name: None,
            },
            fourth_now + 75_000,
        )
        .unwrap();
    assert_eq!(fresh.status, AutoResumeStatus::Armed);
    assert_eq!(fresh.attempts_used, 0);
}

#[test]
fn persistence_prevents_double_fire_across_restarts() {
    let path = temp_store_path("idempotent-restart");
    let now = 1_800_000_000_000i64;

    {
        let worker = AutoResumeWorker::new(Some(path.clone()));
        let dispatcher = Arc::new(MockDispatcher::default());
        worker.attach_runtime(Arc::new(RecordingSink::default()), dispatcher.clone());

        worker
            .arm_at(
                ArmAutoResumeRequest {
                    session_id: "sess-persist".into(),
                    tab_id: "tab-persist".into(),
                    resets_at_ms: now + 5_000,
                    window: Some("five_hour".into()),
                    is_swarm_worker: false,
                    swarm_id: None,
                    worker_name: None,
                },
                now,
            )
            .unwrap();
        assert_eq!(worker.process_due(now + 10_000), 1);
        assert_eq!(dispatcher.sent.lock().unwrap().len(), 1);
    }

    // Reload from disk and verify already-dispatched timer NEVER double-fires.
    {
        let reloaded = AutoResumeWorker::new(Some(path.clone()));
        let dispatcher2 = Arc::new(MockDispatcher::default());
        reloaded.attach_runtime(Arc::new(RecordingSink::default()), dispatcher2.clone());
        assert_eq!(reloaded.process_due(now + 20_000), 0);
        assert_eq!(dispatcher2.sent.lock().unwrap().len(), 0);
        let entry = reloaded.get("sess-persist", "tab-persist").unwrap();
        assert_eq!(entry.status, AutoResumeStatus::Dispatched);
    }

    // Also simulate a crash mid-dispatch (`Dispatching` on disk): reload marks it Dispatched.
    {
        let crashed_state = PersistedState {
            version: 1,
            entries: vec![AutoResumeEntry {
                session_id: "sess-crash".into(),
                tab_id: "tab-crash".into(),
                dispatch_id: "ar-crashed-1".into(),
                status: AutoResumeStatus::Dispatching,
                resets_at_ms: now + 5_000,
                resume_at_ms: now + 7_000,
                armed_at_ms: now,
                updated_at_ms: now + 7_000,
                window: None,
                capped: false,
                attempts_used: 0,
                max_attempts: MAX_AUTO_RESUMES_PER_WINDOW,
                snooze_count: 0,
                is_swarm_worker: false,
                swarm_id: None,
                worker_name: None,
                cancel_reason: None,
                last_error: None,
                cut_off: None,
            }],
            dispatched_ids: vec!["ar-crashed-1".into()],
            own_turns: Default::default(),
            other_turns: Default::default(),
        };
        write_persisted_atomic(&path, &crashed_state).unwrap();

        let recovered = AutoResumeWorker::new(Some(path.clone()));
        let dispatcher3 = Arc::new(MockDispatcher::default());
        recovered.attach_runtime(Arc::new(RecordingSink::default()), dispatcher3.clone());
        assert_eq!(recovered.process_due(now + 30_000), 0);
        assert_eq!(dispatcher3.sent.lock().unwrap().len(), 0);
        assert_eq!(
            recovered.get("sess-crash", "tab-crash").unwrap().status,
            AutoResumeStatus::Dispatched
        );
    }

    let _ = std::fs::remove_file(&path);
}

#[test]
fn snooze_cancel_manual_resume_and_account_switch_prevent_fire() {
    let now = 1_800_000_000_000i64;
    let worker = AutoResumeWorker::new(None);
    let dispatcher = Arc::new(MockDispatcher::default());
    worker.attach_runtime(Arc::new(RecordingSink::default()), dispatcher.clone());

    // Snooze pushes fire time forward and survives duplicate rate-limit event for same window
    let armed = worker
        .arm_at(
            ArmAutoResumeRequest {
                session_id: "sess-snooze".into(),
                tab_id: "tab-1".into(),
                resets_at_ms: now + 60_000,
                window: Some("five_hour".into()),
                is_swarm_worker: false,
                swarm_id: None,
                worker_name: None,
            },
            now,
        )
        .unwrap();
    let snoozed = worker
        .snooze_at("sess-snooze", "tab-1", Some(10 * 60_000), now + 1_000)
        .unwrap()
        .unwrap();
    assert_eq!(snoozed.status, AutoResumeStatus::Snoozed);
    assert_eq!(snoozed.snooze_count, 1);
    assert_eq!(snoozed.resume_at_ms, armed.resume_at_ms + 10 * 60_000);

    // Duplicate event for same window preserves snooze state & dispatch_id
    let rearmed = worker
        .arm_at(
            ArmAutoResumeRequest {
                session_id: "sess-snooze".into(),
                tab_id: "tab-1".into(),
                resets_at_ms: now + 60_000,
                window: Some("five_hour".into()),
                is_swarm_worker: false,
                swarm_id: None,
                worker_name: None,
            },
            now + 2_000,
        )
        .unwrap();
    assert_eq!(rearmed.dispatch_id, snoozed.dispatch_id);
    assert_eq!(rearmed.status, AutoResumeStatus::Snoozed);

    // Does not fire at original reset time
    assert_eq!(worker.process_due(armed.resume_at_ms + 1_000), 0);

    // Account switch cancels it cleanly
    worker.on_account_switched("sess-snooze", "tab-1");
    assert_eq!(
        worker.get("sess-snooze", "tab-1").unwrap().status,
        AutoResumeStatus::Cancelled
    );
    assert_eq!(worker.process_due(snoozed.resume_at_ms + 1_000), 0);

    // Manual resume cancels another armed tab
    worker
        .arm_at(
            ArmAutoResumeRequest {
                session_id: "sess-manual".into(),
                tab_id: "tab-2".into(),
                resets_at_ms: now + 30_000,
                window: None,
                is_swarm_worker: false,
                swarm_id: None,
                worker_name: None,
            },
            now,
        )
        .unwrap();
    worker.on_manual_resume_at("sess-manual", "tab-2", now + 5_000);
    let manual = worker.get("sess-manual", "tab-2").unwrap();
    assert_eq!(manual.status, AutoResumeStatus::Cancelled);
    assert_eq!(manual.cancel_reason.as_deref(), Some("manual_resume"));
    assert_eq!(worker.process_due(now + 60_000), 0);
    assert_eq!(dispatcher.sent.lock().unwrap().len(), 0);
}
