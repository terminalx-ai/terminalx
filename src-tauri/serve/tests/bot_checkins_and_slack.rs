//! Headless integration tests verifying bounded bot check-ins, Slack thread
//! status/lifecycle reactions, and per-bot Slack options without GUI libraries.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

use raccoon_lib::bots::chat_apps::{self, SlackOptions, Store};
use raccoon_lib::bots::checkins::{
    self, BotCheckin, CheckinState, NewCheckin, FILE, MAX_EVERY_SECONDS, MAX_FAILURES,
    MAX_FIRES_PER_HOUR, MAX_PENDING_PER_SESSION, MAX_TIMES, RETRY_BACKOFF_SECONDS,
};
use raccoon_lib::bots::slack::{self, Client, Error, STATUS_CHARS};
use raccoon_lib::sink::BroadcastSink;
use serde_json::{json, Value};

static HOME_LOCK: Mutex<()> = Mutex::new(());

struct EnvGuard {
    _lock: std::sync::MutexGuard<'static, ()>,
    dir: tempfile::TempDir,
    prev: Option<String>,
}

impl EnvGuard {
    fn new() -> Self {
        let lock = HOME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var("TERMINALX_HOME").ok();
        std::env::set_var("TERMINALX_HOME", dir.path());
        std::fs::write(
            dir.path().join("settings.json"),
            json!({ "experimental": { "bots": true } }).to_string(),
        )
        .unwrap();
        Self { _lock: lock, dir, prev }
    }

    fn root(&self) -> &std::path::Path {
        self.dir.path()
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var("TERMINALX_HOME", v),
            None => std::env::remove_var("TERMINALX_HOME"),
        }
    }
}

struct Captured {
    path: String,
    auth: Option<String>,
    body: String,
}

impl Captured {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

fn spawn_mock_slack(
    handler: impl Fn(&str, &Value) -> (u16, Vec<(&'static str, &'static str)>, String) + Send + Sync + 'static,
) -> (String, Arc<Mutex<Vec<Captured>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let captured_bg = captured.clone();
    let handler = Arc::new(handler);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let mut buf = [0u8; 8192];
            let n = stream.read(&mut buf).unwrap_or(0);
            if n == 0 {
                continue;
            }
            let raw = String::from_utf8_lossy(&buf[..n]);
            let mut lines = raw.split("\r\n");
            let first = lines.next().unwrap_or_default();
            let path = first.split_whitespace().nth(1).unwrap_or("/").to_owned();
            let mut auth = None;
            let mut content_len = 0usize;
            for line in lines {
                if line.is_empty() {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    if k.eq_ignore_ascii_case("authorization") {
                        auth = Some(v.trim().to_owned());
                    } else if k.eq_ignore_ascii_case("content-length") {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
            }
            let header_end = raw.find("\r\n\r\n").map(|i| i + 4).unwrap_or(n);
            let mut body_bytes = buf[header_end..n].to_vec();
            while body_bytes.len() < content_len {
                let mut more = [0u8; 4096];
                match stream.read(&mut more) {
                    Ok(0) | Err(_) => break,
                    Ok(m) => body_bytes.extend_from_slice(&more[..m]),
                }
            }
            let body = String::from_utf8_lossy(&body_bytes).into_owned();
            let json_body: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let (status, extra_headers, resp_body) = handler(path.trim_start_matches('/'), &json_body);
            captured_bg.lock().unwrap().push(Captured { path, auth, body });
            let mut resp = format!("HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n", resp_body.len());
            for (k, v) in extra_headers {
                resp.push_str(&format!("{k}: {v}\r\n"));
            }
            resp.push_str("\r\n");
            resp.push_str(&resp_body);
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    (format!("http://{addr}"), captured)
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
fn bot_checkins_duration_bounds_countdown_cancel_run_now_and_rate_limit() {
    assert_eq!(checkins::parse_every("30s").unwrap(), 30);
    assert_eq!(checkins::parse_every("5m").unwrap(), 300);
    assert_eq!(checkins::parse_every("2h").unwrap(), 7200);
    assert_eq!(checkins::parse_every("1h30m").unwrap(), 5400);
    assert_eq!(checkins::parse_every("7d").unwrap(), MAX_EVERY_SECONDS);
    for bad in ["", "0s", "29s", "8d", "5", "5w", "abc", "-5m"] {
        assert!(checkins::parse_every(bad).is_err(), "{bad} must be refused");
    }

    let home = EnvGuard::new();
    let sink = BroadcastSink::new(32);
    let bot_a = raccoon_lib::bots::create(&sink, "watcher", "Atlas").unwrap();
    let bot_b = raccoon_lib::bots::create(&sink, "watcher", "Iris").unwrap();
    let t0: i64 = 1_798_632_000; // 2026-12-30T12:00:00Z

    // Validation bounds & atomic persistence to bot-checkins.json.
    let created = checkins::add_at_unix(&sink, sample_input(&bot_a.id, "sess-1"), t0).unwrap();
    assert_eq!(created.remaining, 3);
    assert_eq!(created.state, CheckinState::Pending);
    assert!(created.silent_on_chat_apps);
    assert!(home.root().join(FILE).is_file());

    assert!(checkins::add_at_unix(&sink, NewCheckin { title: " ".into(), ..sample_input(&bot_a.id, "sess-1") }, t0).is_err());
    assert!(checkins::add_at_unix(&sink, NewCheckin { prompt: "".into(), ..sample_input(&bot_a.id, "sess-1") }, t0).is_err());
    assert!(checkins::add_at_unix(&sink, NewCheckin { every_seconds: 10, ..sample_input(&bot_a.id, "sess-1") }, t0).is_err());
    assert!(checkins::add_at_unix(&sink, NewCheckin { max_times: 0, ..sample_input(&bot_a.id, "sess-1") }, t0).is_err());
    assert!(checkins::add_at_unix(&sink, NewCheckin { max_times: MAX_TIMES + 1, ..sample_input(&bot_a.id, "sess-1") }, t0).is_err());

    // Bot scoping and run_now / cancel.
    assert!(checkins::run_now_at_unix(&sink, &created.id, Some(&bot_b.id), t0 + 10, |_, _| Ok(())).is_err());
    assert!(checkins::cancel_at_unix(&sink, &created.id, Some(&bot_b.id), t0 + 10).is_err());
    let after_run = checkins::run_now_at_unix(&sink, &created.id, Some(&bot_a.id), t0 + 15, |_, _| Ok(())).unwrap();
    assert_eq!(after_run.remaining, 2);
    assert_eq!(after_run.state, CheckinState::Pending);
    let cancelled = checkins::cancel_at_unix(&sink, &created.id, Some(&bot_a.id), t0 + 20).unwrap();
    assert_eq!(cancelled.state, CheckinState::Cancelled);
    assert_eq!(cancelled.remaining, 0);
    assert!(checkins::run_now_at_unix(&sink, &created.id, None, t0 + 25, |_, _| Ok(())).is_err());

    // Countdown tick + busy tab skip + bounded completion.
    let mut bounded = sample_input(&bot_a.id, "sess-2");
    bounded.every_seconds = 180;
    bounded.max_times = 2;
    let c2 = checkins::add_at_unix(&sink, bounded, t0).unwrap();
    let mut delivered = Vec::new();
    assert_eq!(checkins::tick_at_unix(&sink, t0 + 179, |_, _| false, |_, c| { delivered.push(c.id.clone()); Ok(()) }), 0);
    assert_eq!(checkins::tick_at_unix(&sink, t0 + 180, |_, _| true, |_, c| { delivered.push(c.id.clone()); Ok(()) }), 0);
    assert_eq!(checkins::tick_at_unix(&sink, t0 + 180, |_, _| false, |_, c| { delivered.push(c.id.clone()); Ok(()) }), 1);
    assert_eq!(checkins::tick_at_unix(&sink, t0 + 360, |_, _| false, |_, c| { delivered.push(c.id.clone()); Ok(()) }), 1);
    assert_eq!(checkins::tick_at_unix(&sink, t0 + 3600, |_, _| false, |_, c| { delivered.push(c.id.clone()); Ok(()) }), 0);
    assert_eq!(delivered.len(), 2);
    let completed = checkins::list(Some(&bot_a.id), Some("sess-2"), true).unwrap();
    assert_eq!(completed[0].id, c2.id);
    assert_eq!(completed[0].state, CheckinState::Completed);
    assert_eq!(completed[0].remaining, 0);

    // Paused bot skip + hourly fire cap.
    let mut rapid = sample_input(&bot_b.id, "sess-b1");
    rapid.every_seconds = 60;
    rapid.max_times = 20;
    checkins::add_at_unix(&sink, rapid, t0).unwrap();
    let mut rapid2 = sample_input(&bot_b.id, "sess-b2");
    rapid2.every_seconds = 60;
    rapid2.max_times = 5;
    checkins::add_at_unix(&sink, rapid2, t0).unwrap();
    raccoon_lib::bots::pause_from(&sink, &bot_b.id, raccoon_lib::bots::OWNER, raccoon_lib::bots::pause::FROM_APP).unwrap();
    assert_eq!(checkins::tick_at_unix(&sink, t0 + 60, |_, _| false, |_, _| Ok(())), 0);
    raccoon_lib::bots::resume(&sink, &bot_b.id).unwrap();
    let mut fired = 0usize;
    for step in 1..=25 {
        fired += checkins::tick_at_unix(&sink, t0 + step * 60, |_, _| false, |_, _| Ok(()));
    }
    assert_eq!(fired, MAX_FIRES_PER_HOUR);

    // Session pending cap and failure backoff -> auto-cancel.
    for i in 0..MAX_PENDING_PER_SESSION {
        let mut s = sample_input(&bot_a.id, "sess-cap");
        s.title = format!("Cap {i}");
        checkins::add_at_unix(&sink, s, t0).unwrap();
    }
    assert!(checkins::add_at_unix(&sink, sample_input(&bot_a.id, "sess-cap"), t0).is_err());

    let fail_item = checkins::add_at_unix(&sink, sample_input(&bot_a.id, "sess-fail"), t0).unwrap();
    let mut ft = t0 + 300;
    for _ in 0..MAX_FAILURES {
        assert_eq!(checkins::tick_at_unix(&sink, ft, |_, _| false, |_, _| Err(anyhow::anyhow!("offline"))), 0);
        ft += RETRY_BACKOFF_SECONDS;
    }
    let failed_row = checkins::list(Some(&bot_a.id), Some("sess-fail"), true).unwrap().into_iter().find(|c| c.id == fail_item.id).unwrap();
    assert_eq!(failed_row.state, CheckinState::Cancelled);

    // Cleanup on forget_bot & serde default silent_on_chat_apps = true.
    checkins::forget_bot(&sink, &bot_a.id).unwrap();
    assert!(checkins::list(Some(&bot_a.id), None, true).unwrap().is_empty());
    let parsed: BotCheckin = serde_json::from_value(json!({
        "id": "chk_s", "botId": "b1", "sessionId": "s1", "tabId": "t1",
        "title": "Check deploy", "prompt": "Check", "everySeconds": 300,
        "remaining": 1, "maxTimes": 2, "nextAt": "2026-12-30T12:05:00Z",
        "createdAt": "2026-12-30T12:00:00Z", "state": "pending", "extra": 42
    }))
    .unwrap();
    assert!(parsed.silent_on_chat_apps);
    assert_eq!(serde_json::to_value(&parsed).unwrap()["extra"], 42);
}

#[test]
fn slack_thread_status_reactions_and_per_bot_options_work_end_to_end() {
    const BOT_TOKEN: &str = "xoxb-1111-2222-secretbotpart";
    const APP_TOKEN: &str = "xapp-1-A111-3333-secretapppart";

    assert_eq!(slack::clip_status("  Running\ntests  "), "Running tests");
    assert_eq!(slack::clip_status(""), "");
    let long = "Investigating flaky integration test failures across all Linux build runners right now";
    let clipped = slack::clip_status(long);
    assert!(clipped.chars().count() <= STATUS_CHARS);
    assert!(clipped.ends_with('…'));

    let (base, captured) = spawn_mock_slack(|method, body| match (method, body["channel"].as_str(), body["name"].as_str()) {
        ("assistant.threads.setStatus", _, _) if body["channel_id"] == "C_RATE" => {
            (429, vec![("Retry-After", "9")], String::new())
        }
        ("assistant.threads.setStatus", _, _) => (200, vec![], json!({"ok": true}).to_string()),
        ("reactions.add", Some("C1"), Some("eyes")) => (200, vec![], json!({"ok": true}).to_string()),
        ("reactions.add", Some("C_DUP"), Some("eyes")) => (200, vec![], json!({"ok": false, "error": "already_reacted"}).to_string()),
        ("reactions.add", Some("C1"), Some("white_check_mark")) => (200, vec![], json!({"ok": true}).to_string()),
        ("reactions.remove", Some("C1"), Some("white_check_mark")) => (200, vec![], json!({"ok": true}).to_string()),
        ("reactions.remove", Some("C_NONE"), Some("white_check_mark")) => (200, vec![], json!({"ok": false, "error": "no_reaction"}).to_string()),
        ("reactions.add", Some("C_ERR"), _) => (200, vec![], json!({"ok": false, "error": "missing_scope"}).to_string()),
        _ => (200, vec![], json!({"ok": false, "error": "invalid_auth"}).to_string()),
    });

    let client = Client::new(&base, BOT_TOKEN, APP_TOKEN);
    client.set_thread_status("C1", "1763715600.000100", long).unwrap();
    client.set_thread_status("C1", "1763715600.000100", "").unwrap();
    client.react_pickup("C1", "1763715600.000100").unwrap();
    client.react_pickup("C_DUP", "1763715600.000100").unwrap();
    client.react_merged("C1", "1763715600.000100").unwrap();
    client.react_reopened("C1", "1763715600.000100").unwrap();
    client.react_reopened("C_NONE", "1763715600.000100").unwrap();

    let scope_err = client.react_pickup("C_ERR", "1763715600.000100").unwrap_err();
    assert!(scope_err.to_string().contains("missing_scope"));
    assert!(!scope_err.to_string().contains("secret"));
    let rate_err = client.set_thread_status("C_RATE", "1763715600.000100", "Working").unwrap_err();
    assert_eq!(rate_err, Error::Api { error: "ratelimited".into(), retry_after: Some(9) });

    let reqs = captured.lock().unwrap();
    let status_req = reqs.iter().find(|r| r.path == "/assistant.threads.setStatus").unwrap();
    assert_eq!(status_req.auth.as_deref(), Some(format!("Bearer {BOT_TOKEN}").as_str()));
    assert_eq!(status_req.json(), json!({"channel_id": "C1", "thread_ts": "1763715600.000100", "status": clipped}));
    let eyes_req = reqs.iter().find(|r| r.path == "/reactions.add" && r.json()["channel"] == "C1" && r.json()["name"] == "eyes").unwrap();
    assert_eq!(eyes_req.json(), json!({"channel": "C1", "timestamp": "1763715600.000100", "name": "eyes"}));
    let merge_req = reqs.iter().find(|r| r.path == "/reactions.add" && r.json()["name"] == "white_check_mark").unwrap();
    assert_eq!(merge_req.json(), json!({"channel": "C1", "timestamp": "1763715600.000100", "name": "white_check_mark"}));
    let reopen_req = reqs.iter().find(|r| r.path == "/reactions.remove" && r.json()["channel"] == "C1").unwrap();
    assert_eq!(reopen_req.json(), json!({"channel": "C1", "timestamp": "1763715600.000100", "name": "white_check_mark"}));

    // Per-bot SlackOptions defaults, persistence, view exposure, and cleanup.
    let _home = EnvGuard::new();
    let sink = BroadcastSink::new(16);
    let bot = raccoon_lib::bots::create(&sink, "watcher", "Kestrel").unwrap();
    let mut store = Store::default();
    assert_eq!(store.slack_options(&bot.id), SlackOptions::default());
    chat_apps::set_slack_options(
        &mut store,
        &bot.id,
        SlackOptions { show_status_in_thread: true, react_on_lifecycle: true, ..Default::default() },
    );
    assert!(store.slack_options(&bot.id).show_status_in_thread);
    assert!(store.slack_options(&bot.id).react_on_lifecycle);

    chat_apps::change(|stored| {
        chat_apps::set_slack_options(
            stored,
            &bot.id,
            SlackOptions { show_status_in_thread: true, react_on_lifecycle: false, ..Default::default() },
        );
        Ok(())
    })
    .unwrap();
    let shown = chat_apps::view(&bot).unwrap();
    assert_eq!(shown["slackOptions"]["showStatusInThread"], true);
    assert_eq!(shown["slackOptions"]["reactOnLifecycle"], false);
    chat_apps::forget_bot(&bot.id).unwrap();
    assert!(chat_apps::read().unwrap().slack_options.is_empty());
}
