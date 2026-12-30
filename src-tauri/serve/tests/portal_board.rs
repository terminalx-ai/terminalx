//! Headless HTTP portal tests: authenticated `/setup`, `/api/setup/status`, and `/board`.
#![cfg(unix)]

mod common;

use std::os::unix::fs::PermissionsExt;

use common::agent::{AgentWorld, Serve};
use raccoon_lib::swarm_board::{
    SwarmManager, SwarmOverviewGoal, SwarmOverviewInput, SwarmOverviewProgress, SwarmOverviewTask,
    SwarmOverviewThread, SwarmWorkspaceMode, SWARM_OVERVIEW_VERSION,
};
use serde_json::{json, Value};

const TEST_ACCESS_SECRET: &str = "tx_test_access_secret_do_not_leak_991";
const TEST_REFRESH_SECRET: &str = "tx_test_refresh_secret_do_not_leak_882";

fn install_fake_gh(world: &AgentWorld, logged_in: bool) {
    let local_bin = world.home.join(".local/bin");
    std::fs::create_dir_all(&local_bin).unwrap();
    let gh = local_bin.join("gh");
    let script = if logged_in {
        "#!/bin/sh\nif [ \"$1\" = \"auth\" ] && [ \"$2\" = \"status\" ]; then\n  echo 'Logged in to github.com account octocat'\n  exit 0\nfi\nexit 1\n"
    } else {
        "#!/bin/sh\nif [ \"$1\" = \"auth\" ] && [ \"$2\" = \"status\" ]; then\n  echo 'You are not logged into any GitHub hosts.' >&2\n  exit 1\nfi\nexit 1\n"
    };
    std::fs::write(&gh, script).unwrap();
    std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn seed_account_session(world: &AgentWorld) {
    let account_dir = world.data.join("account");
    std::fs::create_dir_all(&account_dir).unwrap();
    std::fs::set_permissions(&account_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let session = json!({
        "accessToken": TEST_ACCESS_SECRET,
        "refreshToken": TEST_REFRESH_SECRET,
        "expiresAt": 4_102_444_800i64,
        "cloud": {
            "cloudProfileId": "prof_test_01",
            "userId": "usr_test_01",
            "email": "operator@example.test",
            "displayName": "Test Operator",
        },
    });
    let path = account_dir.join("session.json");
    std::fs::write(&path, session.to_string()).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

fn seed_xss_swarm(world: &AgentWorld) -> String {
    let manager = SwarmManager::with_root(world.data.join("swarms")).unwrap();
    let snapshot = manager
        .create_swarm(
            "Launch <script>alert(\"title\")</script> & rollout",
            "Ship <img src=x onerror=alert(1)> safely",
            world.project.to_string_lossy().as_ref(),
        )
        .unwrap();
    let swarm_id = snapshot.swarm_id;
    manager
        .add_worker(
            &swarm_id,
            "builder",
            "<b>Backend</b> & \"API\"",
            "claude-sonnet",
            SwarmWorkspaceMode::Branch,
            "Own <script>alert('brief')</script> portal code",
            None,
        )
        .unwrap();
    manager
        .post_message(
            &swarm_id,
            "coordinator",
            "Please check <script>alert('msg')</script> & \"@builder\" status.",
        )
        .unwrap();
    manager
        .publish_overview(
            &swarm_id,
            SwarmOverviewInput {
                version: SWARM_OVERVIEW_VERSION,
                goal: Some(SwarmOverviewGoal {
                    title: "Deliver <svg onload=alert(2)> portal".into(),
                    line: Some("Track <iframe src=javascript:alert(3)> progress".into()),
                }),
                tasks: vec![SwarmOverviewTask {
                    id: "t1".into(),
                    title: "Harden \"><script>alert('task')</script> auth".into(),
                    owners: vec!["builder".into()],
                    state: Some("active".into()),
                    progress: Some(SwarmOverviewProgress { done: 2, total: 3 }),
                    note: Some("Pending <b>review</b> & 'checks'".into()),
                }],
                threads: vec![SwarmOverviewThread {
                    id: "th1".into(),
                    title: "Web <script>x</script> board".into(),
                    goal: Some("Keep it clean & fast".into()),
                    tasks: vec!["t1".into()],
                }],
            },
        )
        .unwrap();
    swarm_id
}

fn start_portal_server(world: &AgentWorld) -> (Serve, String) {
    let mut command = world.command();
    command.args(["--runtime-kind", "local", "--portal-listen", "127.0.0.1:0"]);
    let serve = Serve::start(command, &world.data);
    let portal_url = serve
        .lines
        .lock()
        .unwrap()
        .iter()
        .find(|line| line["type"] == "ready")
        .and_then(|line| line["portalUrl"].as_str())
        .expect("ready line must include portalUrl when --portal-listen is enabled")
        .to_string();
    (serve, portal_url)
}

fn assert_401(url: &str, auth_header: Option<&str>, forbidden_substrings: &[&str]) {
    let mut req = ureq::get(url);
    if let Some(auth) = auth_header {
        req = req.set("Authorization", auth);
    }
    match req.call() {
        Err(ureq::Error::Status(status, response)) => {
            assert_eq!(status, 401, "expected 401 for {url}, got {status}");
            assert!(
                response
                    .header("www-authenticate")
                    .is_some_and(|v| v.contains("Bearer")),
                "401 response for {url} must advertise Bearer auth"
            );
            assert_eq!(
                response.header("cache-control"),
                Some("no-store"),
                "401 response must disable caching"
            );
            let body = response.into_string().unwrap_or_default();
            for forbidden in forbidden_substrings {
                assert!(
                    !body.contains(forbidden),
                    "401 body for {url} must not leak {forbidden:?}; body={body:?}"
                );
            }
        }
        other => panic!("expected HTTP 401 for {url}, got {other:?}"),
    }
}

#[test]
fn unauthenticated_requests_to_setup_and_board_are_rejected_with_401() {
    let world = AgentWorld::new();
    install_fake_gh(&world, true);
    seed_account_session(&world);
    let _swarm_id = seed_xss_swarm(&world);
    let (serve, portal_url) = start_portal_server(&world);

    let secrets_and_state = [
        serve.token.as_str(),
        TEST_ACCESS_SECRET,
        TEST_REFRESH_SECRET,
        "builder",
        "Harden",
        "operator@example.test",
    ];

    assert_401(&format!("{portal_url}/setup"), None, &secrets_and_state);
    assert_401(
        &format!("{portal_url}/setup"),
        Some("Bearer invalid-token-that-must-fail"),
        &secrets_and_state,
    );
    assert_401(
        &format!("{portal_url}/api/setup/status"),
        None,
        &secrets_and_state,
    );
    assert_401(
        &format!("{portal_url}/api/setup/status"),
        Some("Bearer invalid-token-that-must-fail"),
        &secrets_and_state,
    );

    #[cfg(feature = "local-ui")]
    {
        assert_401(&format!("{portal_url}/board"), None, &secrets_and_state);
        assert_401(
            &format!("{portal_url}/board"),
            Some("Bearer invalid-token-that-must-fail"),
            &secrets_and_state,
        );
    }
}

#[test]
fn authenticated_setup_returns_markdown_checklist_without_secrets() {
    let world = AgentWorld::new();
    install_fake_gh(&world, true);
    seed_account_session(&world);
    let _swarm_id = seed_xss_swarm(&world);
    let (serve, portal_url) = start_portal_server(&world);
    let auth = format!("Bearer {}", serve.token);

    // 1. Accept: text/markdown on /setup
    let resp = ureq::get(&format!("{portal_url}/setup"))
        .set("Authorization", &auth)
        .set("Accept", "text/markdown")
        .call()
        .expect("authenticated markdown /setup");
    assert_eq!(resp.status(), 200);
    assert!(
        resp.content_type().eq_ignore_ascii_case("text/markdown"),
        "expected text/markdown, got {}",
        resp.content_type()
    );
    assert_eq!(resp.header("cache-control"), Some("no-store"));
    let md = resp.into_string().unwrap();

    assert!(md.contains("# Set up TerminalX"), "missing heading:\n{md}");
    assert!(md.contains("- [x] Sign in to TerminalX"), "expected signed-in check:\n{md}");
    assert!(md.contains("- [ ] Pair a computer or phone"), "expected pairing check:\n{md}");
    assert!(md.contains("- [x] Add a project"), "expected project check:\n{md}");
    assert!(md.contains("- [x] Install a coding agent"), "expected agent check:\n{md}");
    assert!(md.contains("- [x] Sign in to GitHub CLI"), "expected gh check:\n{md}");
    assert!(md.contains("Claude Code"), "expected available agent name:\n{md}");

    // Zero secret or account credential leakage.
    for secret in [
        serve.token.as_str(),
        TEST_ACCESS_SECRET,
        TEST_REFRESH_SECRET,
        "operator@example.test",
    ] {
        assert!(
            !md.contains(secret),
            "markdown readiness leaked sensitive value {secret:?}:\n{md}"
        );
    }

    // 2. curl User-Agent on /setup gets Markdown without Accept: text/markdown.
    let curl_resp = ureq::get(&format!("{portal_url}/setup"))
        .set("Authorization", &auth)
        .set("User-Agent", "curl/8.7.1")
        .set("Accept", "*/*")
        .call()
        .expect("curl /setup");
    assert!(
        curl_resp.content_type().eq_ignore_ascii_case("text/markdown"),
        "curl User-Agent should receive text/markdown, got {}",
        curl_resp.content_type()
    );
    let curl_md = curl_resp.into_string().unwrap();
    assert!(curl_md.contains("# Set up TerminalX"));

    // 3. Explicit ?format=md on /api/setup/status returns Markdown.
    let query_resp = ureq::get(&format!("{portal_url}/api/setup/status?format=md"))
        .set("Authorization", &auth)
        .call()
        .expect("?format=md /api/setup/status");
    assert!(
        query_resp.content_type().eq_ignore_ascii_case("text/markdown"),
        "?format=md should return text/markdown, got {}",
        query_resp.content_type()
    );
}

#[test]
fn authenticated_setup_returns_structured_json_without_secrets() {
    let world = AgentWorld::new();
    install_fake_gh(&world, false);
    seed_account_session(&world);
    let _swarm_id = seed_xss_swarm(&world);
    let (serve, portal_url) = start_portal_server(&world);
    let auth = format!("Bearer {}", serve.token);

    for url in [
        format!("{portal_url}/setup"),
        format!("{portal_url}/api/setup/status?format=json"),
    ] {
        let resp = ureq::get(&url)
            .set("Authorization", &auth)
            .set("Accept", "application/json")
            .call()
            .unwrap_or_else(|e| panic!("JSON setup request failed for {url}: {e}"));
        assert_eq!(resp.status(), 200);
        assert!(
            resp.content_type().eq_ignore_ascii_case("application/json"),
            "expected application/json for {url}, got {}",
            resp.content_type()
        );
        assert_eq!(resp.header("cache-control"), Some("no-store"));
        let raw = resp.into_string().unwrap();
        for secret in [
            serve.token.as_str(),
            TEST_ACCESS_SECRET,
            TEST_REFRESH_SECRET,
            "operator@example.test",
        ] {
            assert!(
                !raw.contains(secret),
                "JSON readiness leaked sensitive value {secret:?}: {raw}"
            );
        }

        let body: Value = serde_json::from_str(&raw).expect("valid setup JSON");
        assert_eq!(body["auth"]["signedIn"], true, "{body}");
        assert_eq!(body["github"]["ready"], false, "{body}");
        assert_eq!(body["github"]["state"], "signed_out", "{body}");
        assert_eq!(body["projects"]["ready"], true, "{body}");
        assert_eq!(body["projects"]["count"], 1, "{body}");
        assert_eq!(body["agents"]["ready"], true, "{body}");
        assert!(
            body["agents"]["available"]
                .as_array()
                .is_some_and(|list| list.iter().any(|a| a["id"] == "claude")),
            "{body}"
        );
        assert_eq!(body["swarms"]["activeCount"], 1, "{body}");
        assert!(
            body["steps"].as_array().is_some_and(|steps| steps.len() >= 5),
            "{body}"
        );
    }
}

#[cfg(feature = "local-ui")]
#[test]
fn authenticated_board_renders_xss_escaped_den_html() {
    let world = AgentWorld::new();
    install_fake_gh(&world, true);
    let swarm_id = seed_xss_swarm(&world);
    let (serve, portal_url) = start_portal_server(&world);
    let auth = format!("Bearer {}", serve.token);

    let resp = ureq::get(&format!("{portal_url}/board"))
        .set("Authorization", &auth)
        .call()
        .expect("authenticated /board");
    assert_eq!(resp.status(), 200);
    assert!(
        resp.content_type().eq_ignore_ascii_case("text/html"),
        "expected text/html, got {}",
        resp.content_type()
    );
    assert_eq!(resp.header("cache-control"), Some("no-store"));
    assert_eq!(resp.header("x-frame-options"), Some("DENY"));
    assert_eq!(resp.header("x-content-type-options"), Some("nosniff"));
    assert!(
        resp.header("content-security-policy")
            .is_some_and(|csp| csp.contains("default-src 'none'")),
        "missing strict CSP header"
    );

    let html = resp.into_string().unwrap();

    // Design & surface checks (pure black/white Den Dark/Light, mobile viewport, zero CDNs).
    assert!(html.contains("viewport"), "missing mobile viewport meta");
    assert!(html.contains("prefers-color-scheme: dark"), "missing dark theme support");
    assert!(html.contains("#ffffff") && html.contains("#000000"), "missing pure white/black surfaces");
    assert!(!html.contains("https://cdn"), "must not load external CDNs");
    assert!(!html.contains("<link rel=\"stylesheet\""), "must not load external stylesheets");

    // Live board data rendered (swarm id, escaped title/goal, members, overview tasks, messages).
    assert!(html.contains(&swarm_id), "missing swarm id in board html");
    assert!(html.contains("@builder"), "missing worker handle");
    assert!(html.contains("2/3"), "missing task progress");
    assert!(html.contains("&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;"), "title not escaped");
    assert!(html.contains("&lt;img src=x onerror=alert(1)&gt;"), "goal not escaped");
    assert!(html.contains("&lt;b&gt;Backend&lt;/b&gt; &amp; &quot;API&quot;"), "role not escaped");
    assert!(html.contains("&lt;svg onload=alert(2)&gt;"), "overview goal not escaped");
    assert!(html.contains("&lt;iframe src=javascript:alert(3)&gt;"), "overview line not escaped");
    assert!(html.contains("&quot;&gt;&lt;script&gt;alert(&#x27;task&#x27;)&lt;/script&gt;"), "task title not escaped");
    assert!(html.contains("&lt;script&gt;alert(&#x27;msg&#x27;)&lt;/script&gt;"), "message not escaped");

    // Raw unescaped XSS payloads must NEVER appear anywhere in HTML.
    for raw_xss in [
        "<script>alert",
        "<img src=x onerror",
        "<svg onload",
        "<iframe src=",
        "<b>Backend</b>",
    ] {
        assert!(
            !html.contains(raw_xss),
            "board HTML contains unescaped XSS payload {raw_xss:?}"
        );
    }

    // Secrets must never appear in /board HTML.
    assert!(!html.contains(&serve.token), "board HTML leaked bearer token");
}

#[test]
fn non_loopback_portal_bind_is_refused_without_allow_remote() {
    let world = AgentWorld::new();
    let mut command = world.command();
    command
        .args(["--runtime-kind", "local", "--portal-listen", "0.0.0.0:6769"])
        .stderr(std::process::Stdio::piped());
    let output = command.output().expect("run terminalx-serve");
    assert!(
        !output.status.success(),
        "non-loopback --portal-listen must fail without --portal-allow-remote"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("portal-allow-remote") || stderr.contains("loopback"),
        "expected clear loopback refusal, got stderr={stderr:?}"
    );
}

#[test]
fn portal_unknown_paths_require_bearer_auth_and_config_debug_redacts_token() {
    let config = raccoon_lib::serve_cli::portal::PortalConfig {
        listen: "127.0.0.1:0".parse().unwrap(),
        allow_remote: false,
        token: raccoon_lib::serve_cli::portal::resolve_portal_token(
            "super_secret_portal_bearer_token_12345",
        )
        .unwrap(),
        data_dir: std::path::PathBuf::from("/tmp/portal-test"),
    };
    let debug = format!("{config:?}");
    assert!(debug.contains("[redacted]"), "Debug should redact token: {debug}");
    assert!(
        !debug.contains("super_secret_portal_bearer_token_12345"),
        "Debug must never print portal token: {debug}"
    );

    let world = AgentWorld::new();
    let (serve, portal_url) = start_portal_server(&world);
    let unknown_url = format!("{portal_url}/nonexistent-secret-probe");
    // Unauthenticated unknown route must fail closed with 401, not 404.
    assert_401(&unknown_url, None, &[]);
    assert_401(&unknown_url, Some("Bearer wrong-token"), &[]);

    // Authenticated unknown route returns 404 with security headers.
    let auth = format!("Bearer {}", serve.token);
    match ureq::get(&unknown_url).set("Authorization", &auth).call() {
        Err(ureq::Error::Status(status, response)) => {
            assert_eq!(status, 404, "expected 404 for authenticated unknown path");
            assert_eq!(response.header("cache-control"), Some("no-store"));
        }
        other => panic!("expected 404 for authenticated unknown path, got {other:?}"),
    }
}
