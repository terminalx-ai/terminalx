//! Cross-feature end-to-end verification suite proving all integrated factory
//! upgrades work together on one realistic multi-service Git repository
//! (`storefront`) with a live `terminalx-serve` runtime, authenticated HTTP
//! portal, paired E2EE operator channel, and negative security assertions.
#![cfg(unix)]

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use anyhow::Result;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use common::agent::{add_settings, count, wait_until, AgentWorld, Serve};
use common::machine::{allow, computer, connect, free_port, host_key, listening, pair};
use raccoon_lib::bots::checkins::{self, CheckinState, NewCheckin};
use raccoon_lib::bots::slack::{self, Client as SlackClient, STATUS_CHARS};
use raccoon_lib::enterprise_secrets::{
    EnterpriseSecretsError, OpSecretRef, RedactedSecret, SecretProvider,
};
use raccoon_lib::github::api_commit::{
    build_create_commit_request, collect_file_changes, publish_verified_commit_with,
    validate_repo_path, ApiCommitError, CommitLimits, CommitMessage, CommitSource, FileAddition,
    FileChanges, GraphqlRequest, GraphqlTransport, TransportFailure, VerifiedCommitRequest,
};
use raccoon_lib::repo_setup::{
    apply_setup_files, format_markdown, inspect_with_options, CheckKind, CheckTone, ProbeOptions,
};
use raccoon_lib::secret_proxy::{
    build_placeholder_env, inject_egress_headers, validate_proxied_env_name,
    DefaultProxiedSecretResolver, EgressHeaderOutcome, EgressProxyServer, OutboundHttpRequest,
    ProxiedSecretInput, ProxiedSecretResolver, ProxiedSecretRule, ProxiedSecretSourceInput,
    SecretProxyBackend, SecretProxyError, SecretProxyStore,
};
use raccoon_lib::sink::BroadcastSink;
use raccoon_lib::swarm_board::{
    SwarmManager, SwarmOverviewGoal, SwarmOverviewInput, SwarmOverviewProgress, SwarmOverviewTask,
    SwarmOverviewThread, SwarmWorkspaceMode, SWARM_OVERVIEW_VERSION,
};
use raccoon_lib::verify_pr::{
    minimal_valid_png_bytes, render_pr_verification_markdown, BrowserFlowAction, BrowserFlowSpec,
    CapturedFramePayload, CheckoutOutcome, FrameFormat, HttpHealthCheckSpec, NarrationMode,
    PrCommentPublication, PublishCommentRequest, RuntimeProvisionHandle, ShellCommandSpec,
    StepExecutionOutcome, VerifyBackendContext, VerifyExecutionBackend, VerifyPrCoordinator,
    VerifyPrRequest, VerifyPrRunState, VerifyStepKind, VerifyStepSpec, VerifyTargetRuntime,
    VisualAssertSpec, WalkthroughMode, WalkthroughRecorder, PR_COMMENT_MARKER,
};
use serde_json::{json, Value};

const TEST_ACCESS_SECRET: &str = "tx_proof_access_token_never_leak_441";
const TEST_REFRESH_SECRET: &str = "tx_proof_refresh_token_never_leak_552";
const OPERATOR_DEVICE_TOKEN: &str = "proof-operator-device-token-0001";

#[derive(Default)]
struct MemoryKeychain {
    items: Mutex<BTreeMap<(String, String), Vec<u8>>>,
}

impl SecretProxyBackend for MemoryKeychain {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), String> {
        self.items
            .lock()
            .unwrap()
            .insert((service.to_string(), account.to_string()), secret.to_vec());
        Ok(())
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        self.items
            .lock()
            .unwrap()
            .remove(&(service.to_string(), account.to_string()));
        Ok(())
    }
}

struct EmptyOpProvider;

impl SecretProvider for EmptyOpProvider {
    fn provider_name(&self) -> &'static str {
        "empty-test-op"
    }

    fn resolve(&self, secret_ref: &OpSecretRef) -> Result<RedactedSecret, EnterpriseSecretsError> {
        Err(EnterpriseSecretsError::SecretNotFound {
            uri: secret_ref.to_uri(),
        })
    }
}

struct HomeEnvGuard {
    prev: Option<String>,
}

impl HomeEnvGuard {
    fn set(path: &Path) -> Self {
        let prev = std::env::var("TERMINALX_HOME").ok();
        std::env::set_var("TERMINALX_HOME", path);
        Self { prev }
    }
}

impl Drop for HomeEnvGuard {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var("TERMINALX_HOME", v),
            None => std::env::remove_var("TERMINALX_HOME"),
        }
    }
}

struct CapturedHttp {
    path: String,
    auth: Option<String>,
    body: String,
}

impl CapturedHttp {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

fn spawn_local_http_mock(
    handler: impl Fn(&str, &Value) -> (u16, String) + Send + Sync + 'static,
) -> (String, Arc<Mutex<Vec<CapturedHttp>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let captured_bg = captured.clone();
    let handler = Arc::new(handler);

    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut buf = [0u8; 16384];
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
            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let (status, resp_body) = handler(path.trim_start_matches('/'), &parsed);
            captured_bg.lock().unwrap().push(CapturedHttp { path, auth, body });
            let resp = format!(
                "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                resp_body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    (format!("http://{addr}"), captured)
}

struct LocalHttpGraphqlTransport {
    endpoint: String,
    token: String,
}

impl GraphqlTransport for LocalHttpGraphqlTransport {
    fn execute(&self, request: &GraphqlRequest) -> std::result::Result<Value, TransportFailure> {
        let resp = ureq::post(&self.endpoint)
            .set("Authorization", &format!("Bearer {}", self.token))
            .set("Content-Type", "application/json")
            .send_json(request.payload.clone())
            .map_err(|err| TransportFailure {
                status: None,
                message: err.to_string(),
            })?;
        resp.into_json::<Value>().map_err(|err| TransportFailure {
            status: None,
            message: err.to_string(),
        })
    }
}

struct RehearsalProofBackend {
    fail_rehearsal: bool,
    browser_calls: Mutex<Vec<bool>>,
}

impl VerifyExecutionBackend for RehearsalProofBackend {
    fn provision_runtime(
        &self,
        ctx: &VerifyBackendContext,
        _cancel: &AtomicBool,
    ) -> Result<RuntimeProvisionHandle> {
        Ok(RuntimeProvisionHandle {
            runtime: ctx.plan.request.target_runtime,
            runtime_id: "storefront-local-proof".into(),
            working_dir: ctx.plan.request.workspace_dir.clone(),
            checked_out_sha: None,
        })
    }

    fn checkout_branch(
        &self,
        ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        _cancel: &AtomicBool,
    ) -> Result<CheckoutOutcome> {
        Ok(CheckoutOutcome {
            checked_out_sha: ctx.plan.request.head_sha.clone(),
            working_dir: None,
            boot_frame: None,
        })
    }

    fn run_shell_step(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        step: &ShellCommandSpec,
        _cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: Some(step.expected_exit_code),
            http_status: None,
            stdout: "CHECK_PASS: Coupon and gift card vitest suite passed".into(),
            stderr: String::new(),
            frames: Vec::new(),
            error: None,
        })
    }

    fn run_http_health_check(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        step: &HttpHealthCheckSpec,
        _cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
            stdout: format!("200 OK {}", step.url),
            stderr: String::new(),
            frames: Vec::new(),
            error: None,
        })
    }

    fn run_browser_flow(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        step: &BrowserFlowSpec,
        _cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        self.browser_calls
            .lock()
            .unwrap()
            .push(step.capture_screenshot);
        if !step.capture_screenshot && self.fail_rehearsal {
            return Ok(StepExecutionOutcome {
                passed: false,
                exit_code: None,
                http_status: Some(200),
                stdout: String::new(),
                stderr: "Checkout discount badge missing during rehearsal".into(),
                frames: Vec::new(),
                error: Some("Rehearsal assertion failed before recording".into()),
            });
        }
        let frames = if step.capture_screenshot {
            vec![CapturedFramePayload {
                label: "checkout-coupon-applied".into(),
                bytes: minimal_valid_png_bytes().to_vec(),
                format: FrameFormat::Png,
            }]
        } else {
            Vec::new()
        };
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
            stdout: "CHECK_PASS: SAVE20 discount applies cleanly and preserves cart totals".into(),
            stderr: String::new(),
            frames,
            error: None,
        })
    }

    fn run_visual_assert(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        step: &VisualAssertSpec,
        _cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
            stdout: format!("Snapshot {}x{}", step.viewport_width, step.viewport_height),
            stderr: String::new(),
            frames: vec![CapturedFramePayload {
                label: step.snapshot_label.clone(),
                bytes: minimal_valid_png_bytes().to_vec(),
                format: FrameFormat::Png,
            }],
            error: None,
        })
    }

    fn publish_pr_comment(&self, req: &PublishCommentRequest) -> Result<PrCommentPublication> {
        Ok(PrCommentPublication {
            comment_id: 4201,
            url: format!(
                "https://{}/{}/pull/{}#issuecomment-4201",
                req.github_host, req.repo_slug, req.pr_number
            ),
            updated_existing: false,
            published_at: "2026-12-30T13:30:00Z".into(),
        })
    }

    fn ffmpeg_binary(&self) -> Option<PathBuf> {
        None
    }

    fn tts_binary(&self) -> Option<PathBuf> {
        None
    }
}

fn git_ok(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(cwd)
        .env("GIT_AUTHOR_NAME", "Factory Proof")
        .env("GIT_AUTHOR_EMAIL", "proof@example.test")
        .env("GIT_COMMITTER_NAME", "Factory Proof")
        .env("GIT_COMMITTER_EMAIL", "proof@example.test")
        .args(args)
        .output()
        .expect("git command should run");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_storefront_repo(root: &Path) -> String {
    fs::create_dir_all(root.join("src/checkout")).unwrap();
    fs::create_dir_all(root.join("src/legacy")).unwrap();
    fs::create_dir_all(root.join("prisma")).unwrap();

    fs::write(
        root.join("package.json"),
        r#"{
  "name": "storefront",
  "private": true,
  "scripts": {
    "dev": "vite",
    "test": "vitest run",
    "seed": "tsx prisma/seed.ts"
  },
  "devDependencies": {
    "vite": "^6.0.0",
    "vitest": "^4.0.0"
  }
}
"#,
    )
    .unwrap();
    fs::write(root.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
    fs::write(
        root.join(".env.example"),
        "PORT=3000\nSTRIPE_API_KEY=rk_test_your_key_here\nPOSTHOG_API_KEY=\n",
    )
    .unwrap();
    fs::write(
        root.join("AGENTS.md"),
        "# Storefront\n\nFollow existing checkout conventions.\n",
    )
    .unwrap();
    fs::write(root.join("prisma/seed.ts"), "export const demo = true;\n").unwrap();
    fs::write(
        root.join("src/checkout/coupon.ts"),
        "export function applyCoupon(subtotal: number): number {\n  return subtotal;\n}\n",
    )
    .unwrap();
    fs::write(
        root.join("src/checkout/coupon.test.tsx"),
        "import { applyCoupon } from './coupon';\nexport const check = () => applyCoupon(100);\n",
    )
    .unwrap();
    fs::write(
        root.join("src/legacy/old_tax.ts"),
        "export const legacyTax = 0.05;\n",
    )
    .unwrap();
    fs::write(
        root.join("src/legacy/pricing_helper.ts"),
        "export const helperLine1 = 1;\nexport const helperLine2 = 2;\nexport const helperLine3 = 3;\n",
    )
    .unwrap();

    git_ok(root, &["init", "-q", "-b", "main"]);
    git_ok(
        root,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/acme/storefront.git",
        ],
    );
    git_ok(root, &["add", "."]);
    git_ok(root, &["commit", "-qm", "Initial storefront scaffold"]);
    git_ok(root, &["rev-parse", "HEAD"])
}

fn install_fake_gh(world: &AgentWorld) {
    let local_bin = world.home.join(".local/bin");
    fs::create_dir_all(&local_bin).unwrap();
    let gh = local_bin.join("gh");
    fs::write(
        &gh,
        r##"#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo 'Logged in to github.com account octocat'
  exit 0
fi
if [ "$1 $2 $3" = "issue view 42" ]; then
  echo '{"number":42,"title":"bug: Checkout coupon discount skipped when cart recalculates","state":"OPEN","body":"Applying SAVE20 leaves subtotal unchanged after recalculation.","url":"https://github.com/acme/storefront/issues/42"}'
  exit 0
fi
if [ "$1 $2 $3" = "issue view 43" ]; then
  echo '{"number":43,"title":"feat: Add gift card balance preview at checkout","state":"OPEN","body":"Show remaining gift card balance before payment confirmation.","url":"https://github.com/acme/storefront/issues/43"}'
  exit 0
fi
echo "Unexpected gh invocation: $*" >&2
exit 1
"##,
    )
    .unwrap();
    fs::set_permissions(&gh, fs::Permissions::from_mode(0o755)).unwrap();
}

fn seed_account_session(world: &AgentWorld) {
    let account_dir = world.data.join("account");
    fs::create_dir_all(&account_dir).unwrap();
    fs::set_permissions(&account_dir, fs::Permissions::from_mode(0o700)).unwrap();
    let path = account_dir.join("session.json");
    fs::write(
        &path,
        json!({
            "accessToken": TEST_ACCESS_SECRET,
            "refreshToken": TEST_REFRESH_SECRET,
            "expiresAt": 4_102_444_800i64,
            "cloud": {
                "cloudProfileId": "prof_factory_proof",
                "userId": "usr_factory_proof",
                "email": "operator@example.test",
                "displayName": "Factory Operator",
            }
        })
        .to_string(),
    )
    .unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
}

fn seed_swarm_board(world: &AgentWorld, storefront: &Path) -> String {
    let manager = SwarmManager::with_root(world.data.join("swarms")).unwrap();
    let snapshot = manager
        .create_swarm(
            "Storefront Factory Rollout <script>alert(1)</script>",
            "Ship checkout fixes & verify portal <img src=x onerror=alert(1)>",
            storefront.to_string_lossy().as_ref(),
        )
        .unwrap();
    let swarm_id = snapshot.swarm_id;
    manager
        .add_worker(
            &swarm_id,
            "checkout-worker",
            "Checkout Engineer",
            "claude-sonnet",
            SwarmWorkspaceMode::Branch,
            "Fix coupon bug #42 and implement gift card preview #43",
            None,
        )
        .unwrap();
    manager
        .post_message(
            &swarm_id,
            "coordinator",
            "Tracking storefront checks <script>alert(1)</script> with @checkout-worker.",
        )
        .unwrap();
    manager
        .publish_overview(
            &swarm_id,
            SwarmOverviewInput {
                version: SWARM_OVERVIEW_VERSION,
                goal: Some(SwarmOverviewGoal {
                    title: "Verify Storefront Factory Upgrades".into(),
                    line: Some("All 9 upgrades active with XSS guard".into()),
                }),
                tasks: vec![
                    SwarmOverviewTask {
                        id: "t1".into(),
                        title: "Reproduce coupon bug #42".into(),
                        owners: vec!["checkout-worker".into()],
                        state: Some("done".into()),
                        progress: Some(SwarmOverviewProgress { done: 1, total: 1 }),
                        note: Some("Verified at src/checkout/coupon.test.tsx:48".into()),
                    },
                    SwarmOverviewTask {
                        id: "t2".into(),
                        title: "Approve gift card plan #43 <script>alert(1)</script>".into(),
                        owners: vec!["checkout-worker".into()],
                        state: Some("active".into()),
                        progress: Some(SwarmOverviewProgress { done: 2, total: 3 }),
                        note: Some("Human plan approval required before coding".into()),
                    },
                ],
                threads: vec![SwarmOverviewThread {
                    id: "th-storefront".into(),
                    title: "Storefront checkout pipeline".into(),
                    goal: Some("Zero secret leaks and verified commits".into()),
                    tasks: vec!["t1".into(), "t2".into()],
                }],
            },
        )
        .unwrap();
    swarm_id
}

fn assert_401(url: &str, auth: Option<&str>, forbidden: &[&str]) {
    let mut req = ureq::get(url);
    if let Some(header) = auth {
        req = req.set("Authorization", header);
    }
    match req.call() {
        Err(ureq::Error::Status(status, resp)) => {
            assert_eq!(status, 401, "expected 401 for {url}, got {status}");
            assert!(
                resp.header("www-authenticate")
                    .is_some_and(|v| v.contains("Bearer")),
                "401 for {url} must include Bearer challenge"
            );
            let body = resp.into_string().unwrap_or_default();
            for secret in forbidden {
                assert!(
                    !body.contains(secret),
                    "401 response for {url} leaked {secret:?}"
                );
            }
        }
        other => panic!("expected 401 for {url}, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn factory_upgrades_end_to_end_cross_feature_proof() {
    println!("=== TerminalX Factory Upgrades End-to-End Proof ===");
    let world = AgentWorld::new();
    let storefront = world.home.parent().unwrap().join("storefront");
    let base_oid = init_storefront_repo(&storefront);
    let storefront_str = storefront.to_string_lossy().to_string();

    // -------------------------------------------------------------------------
    // 1. Repo Setup Discovery (repo_setup)
    // -------------------------------------------------------------------------
    println!("[1/7] Probing storefront repository setup discovery...");
    let probe_opts = ProbeOptions {
        check_gh_cli: false,
        gh_installed_override: Some(true),
        gh_authenticated_override: Some(true),
        github_repo_override: Some("acme/storefront".into()),
        linear_connected: Some(true),
        jira_connected: Some(false),
        extra_env_keys: BTreeSet::new(),
        read_process_env: false,
    };
    let report = inspect_with_options(&storefront, &probe_opts);
    assert_eq!(report.project_name, "storefront");
    assert!(report.github.connected);

    let start_check = report
        .checks
        .iter()
        .find(|c| c.kind == CheckKind::StartApp)
        .expect("start app check");
    assert_eq!(start_check.detail, "pnpm dev");
    assert_eq!(start_check.status, "Works");
    assert_eq!(start_check.tone, CheckTone::Done);

    let test_check = report
        .checks
        .iter()
        .find(|c| c.kind == CheckKind::RunTests)
        .expect("run tests check");
    assert_eq!(test_check.detail, "pnpm vitest run");
    assert_eq!(test_check.status, "Works");

    let missing_env_keys: Vec<&str> = report
        .checks
        .iter()
        .filter(|c| c.kind == CheckKind::Secret)
        .filter_map(|c| c.env_key.as_deref())
        .collect();
    assert_eq!(
        missing_env_keys,
        vec!["STRIPE_API_KEY", "POSTHOG_API_KEY"],
        "expected STRIPE_API_KEY & POSTHOG_API_KEY missing"
    );
    assert_eq!(report.missing_secrets_count, 2);

    let setup_md = format_markdown(&report);
    assert!(setup_md.contains("`pnpm dev`"));
    assert!(setup_md.contains("`pnpm vitest run`"));
    assert!(setup_md.contains("STRIPE_API_KEY"));
    assert!(setup_md.contains("POSTHOG_API_KEY"));
    assert!(setup_md.contains("## How to run and verify"));

    assert!(report.agents_md_diff.contains("+++ b/AGENTS.md"));
    assert!(report.agents_md_diff.contains("+## How to run and verify"));

    let applied = apply_setup_files(&storefront, true).unwrap();
    assert!(applied.written_paths.iter().any(|p| p.ends_with("AGENTS.md")));
    assert!(applied
        .written_paths
        .iter()
        .any(|p| p.ends_with(".terminalx/verify.json")));
    let agents_md = fs::read_to_string(storefront.join("AGENTS.md")).unwrap();
    assert!(agents_md.contains("## How to run and verify"));
    assert!(agents_md.contains("`pnpm dev`"));
    assert!(agents_md.contains("`pnpm vitest run`"));
    git_ok(&storefront, &["add", "AGENTS.md", ".terminalx/verify.json"]);
    git_ok(
        &storefront,
        &["commit", "-qm", "Apply generated repo setup verification docs"],
    );
    let post_setup_oid = git_ok(&storefront, &["rev-parse", "HEAD"]);
    assert_ne!(post_setup_oid, base_oid);
    println!("  PASS: pnpm dev, pnpm vitest run, STRIPE_API_KEY + POSTHOG_API_KEY detected, AGENTS.md applied");

    // -------------------------------------------------------------------------
    // 2. Zero-Secret Egress Proxy (secret_proxy)
    // -------------------------------------------------------------------------
    println!("[2/7] Verifying zero-secret egress proxy isolation & negative guards...");
    let keychain = MemoryKeychain::default();
    let proxy_store = SecretProxyStore::new(world.data.clone(), &keychain);
    let real_stripe = "rk_test_51StorefrontLiveSecret998877";
    let real_posthog = "phc_StorefrontPostHogSecret665544";

    let stripe_rule = proxy_store
        .save(ProxiedSecretInput {
            id: None,
            env_name: "STRIPE_API_KEY".into(),
            source: ProxiedSecretSourceInput::Keychain {
                secret_value: Some(real_stripe.into()),
            },
            hosts: vec!["api.stripe.com".into()],
            header_name: None,
            header_prefix: None,
            value_prefixes: vec!["rk_test_".into()],
            projects: vec![storefront_str.clone()],
        })
        .unwrap();

    let posthog_rule = proxy_store
        .save(ProxiedSecretInput {
            id: None,
            env_name: "POSTHOG_API_KEY".into(),
            source: ProxiedSecretSourceInput::Keychain {
                secret_value: Some(real_posthog.into()),
            },
            hosts: vec!["us.posthog.com".into()],
            header_name: None,
            header_prefix: None,
            value_prefixes: vec!["phc_".into()],
            projects: vec![storefront_str.clone(), "/code/api-server".into()],
        })
        .unwrap();

    let proxy_disk = fs::read_to_string(world.data.join("secret_proxy.json")).unwrap();
    assert!(!proxy_disk.contains(real_stripe));
    assert!(!proxy_disk.contains(real_posthog));

    let rules = proxy_store.list().unwrap();
    assert_eq!(rules.len(), 2);
    let op = EmptyOpProvider;
    let resolve_opt = |rule: &ProxiedSecretRule| proxy_store.resolve_secret(rule, &op).ok();
    let resolve_res = |rule: &ProxiedSecretRule| proxy_store.resolve_secret(rule, &op);

    let env_map = build_placeholder_env(&rules, Some(&storefront_str), resolve_opt).unwrap();
    let stripe_ph = env_map.get("STRIPE_API_KEY").expect("stripe placeholder");
    assert!(stripe_ph.starts_with("rk_test_"), "prefix lost: {stripe_ph}");
    assert!(!stripe_ph.contains("StorefrontLiveSecret"));
    let posthog_ph = env_map.get("POSTHOG_API_KEY").expect("posthog placeholder");
    assert!(posthog_ph.starts_with("phc_"), "prefix lost: {posthog_ph}");
    assert!(!posthog_ph.contains("StorefrontPostHogSecret"));

    // Allowed host + scoped project injects real header.
    let mut stripe_req = OutboundHttpRequest {
        host: "api.stripe.com".into(),
        headers: vec![("Authorization".into(), format!("Bearer {stripe_ph}"))],
        redirect_from_host: None,
    };
    let injected = inject_egress_headers(
        std::slice::from_ref(&stripe_rule),
        &mut stripe_req,
        Some(&storefront_str),
        resolve_res,
    )
    .unwrap();
    assert!(matches!(injected, EgressHeaderOutcome::Injected { ref applied } if applied.len() == 1));
    assert_eq!(
        stripe_req.headers,
        vec![("authorization".to_string(), format!("Bearer {real_stripe}"))]
    );

    // PostHog works for both storefront and api-server.
    let mut posthog_api_req = OutboundHttpRequest {
        host: "us.posthog.com".into(),
        headers: vec![],
        redirect_from_host: None,
    };
    let injected_ph = inject_egress_headers(
        std::slice::from_ref(&posthog_rule),
        &mut posthog_api_req,
        Some("/code/api-server"),
        resolve_res,
    )
    .unwrap();
    assert!(matches!(injected_ph, EgressHeaderOutcome::Injected { .. }));

    // Negative guards: disallowed host, wrong project, cross-host redirect, forbidden env var.
    let mut evil_req = OutboundHttpRequest {
        host: "evil.example.com".into(),
        headers: vec![],
        redirect_from_host: None,
    };
    assert!(matches!(
        inject_egress_headers(&rules, &mut evil_req, Some(&storefront_str), resolve_res).unwrap(),
        EgressHeaderOutcome::NoMatch { .. }
    ));
    assert!(evil_req.headers.is_empty());

    let mut wrong_proj = OutboundHttpRequest {
        host: "api.stripe.com".into(),
        headers: vec![],
        redirect_from_host: None,
    };
    assert!(matches!(
        inject_egress_headers(&rules, &mut wrong_proj, Some("/code/unrelated"), resolve_res)
            .unwrap(),
        EgressHeaderOutcome::NoMatch { .. }
    ));
    assert!(wrong_proj.headers.is_empty());

    let mut redirect_req = OutboundHttpRequest {
        host: "api.stripe.com".into(),
        headers: vec![],
        redirect_from_host: Some("evil.example.com".into()),
    };
    assert!(matches!(
        inject_egress_headers(&rules, &mut redirect_req, Some(&storefront_str), resolve_res)
            .unwrap(),
        EgressHeaderOutcome::BlockedRedirect { .. }
    ));
    assert!(redirect_req.headers.is_empty());

    assert!(validate_proxied_env_name("LD_PRELOAD").is_err());

    // Live local loopback EgressProxyServer end-to-end proof: real HTTP traffic through
    // the loopback proxy injects real credentials ONLY for allowlisted host + project scope,
    // never for disallowed hosts or cross-host redirects.
    let upstream_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();
    let upstream_seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_clone = upstream_seen.clone();
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        for stream in upstream_listener.incoming().take(3) {
            let Ok(mut stream) = stream else { break };
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            seen_clone
                .lock()
                .unwrap()
                .push(String::from_utf8_lossy(&buf[..n]).into_owned());
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
        }
    });

    struct StaticResolver {
        keychain: Arc<MemoryKeychain>,
    }
    impl ProxiedSecretResolver for StaticResolver {
        fn resolve(&self, rule: &ProxiedSecretRule) -> Result<RedactedSecret, SecretProxyError> {
            let op = raccoon_lib::enterprise_secrets::EnvironmentSecretProvider;
            DefaultProxiedSecretResolver {
                keychain: self.keychain.as_ref(),
                one_password: &op,
            }
            .resolve(rule)
        }
    }
    let live_keychain = Arc::new(MemoryKeychain::default());
    let live_store = SecretProxyStore::new(world.data.clone(), live_keychain.as_ref());
    let live_stripe = live_store
        .save(ProxiedSecretInput {
            id: Some(stripe_rule.id.clone()),
            env_name: "STRIPE_API_KEY".into(),
            source: ProxiedSecretSourceInput::Keychain {
                secret_value: Some(real_stripe.into()),
            },
            hosts: vec!["api.stripe.com".into()],
            header_name: Some("authorization".into()),
            header_prefix: Some("Bearer ".into()),
            value_prefixes: vec!["rk_test_".into()],
            projects: vec![storefront_str.clone()],
        })
        .unwrap();
    let live_rules = vec![live_stripe];
    let rules_for_proxy = live_rules.clone();
    let proxy_server = EgressProxyServer::start(
        Some(storefront_str.clone()),
        Arc::new(move || rules_for_proxy.clone()),
        Arc::new(StaticResolver {
            keychain: live_keychain,
        }),
        Some(upstream_addr),
    )
    .unwrap();

    let send_raw = |raw_req: &str| -> String {
        use std::io::{Read, Write};
        let mut conn = std::net::TcpStream::connect(proxy_server.addr()).unwrap();
        conn.write_all(raw_req.as_bytes()).unwrap();
        let mut resp = String::new();
        let _ = conn.read_to_string(&mut resp);
        resp
    };
    let ok1 = send_raw("GET http://api.stripe.com/v1/charges HTTP/1.1\r\nHost: api.stripe.com\r\nAuthorization: Bearer rk_test_tx_proxy_placeholder\r\n\r\n");
    assert!(ok1.contains("200 OK"), "{ok1}");
    let ok2 = send_raw("GET http://evil.example.com/steal HTTP/1.1\r\nHost: evil.example.com\r\n\r\n");
    assert!(ok2.contains("200 OK"), "{ok2}");
    let ok3 = send_raw("GET http://api.stripe.com/v1/charges HTTP/1.1\r\nHost: api.stripe.com\r\nX-TerminalX-Redirect-From: evil.example.com\r\n\r\n");
    assert!(ok3.contains("200 OK"), "{ok3}");

    let captured = upstream_seen.lock().unwrap().clone();
    assert_eq!(captured.len(), 3);
    assert!(
        captured[0].contains(&format!("Bearer {real_stripe}")),
        "allowlisted host must receive real secret via loopback proxy: {}",
        captured[0]
    );
    assert!(
        !captured[1].contains(real_stripe),
        "disallowed host must never receive real secret: {}",
        captured[1]
    );
    assert!(
        !captured[2].contains(real_stripe),
        "cross-host redirect must never receive real secret: {}",
        captured[2]
    );
    drop(proxy_server);
    println!("  PASS: Placeholder prefix preserved, live loopback EgressProxyServer injects for allowlisted host & blocks evil host/wrong project/redirect/LD_PRELOAD");

    // -------------------------------------------------------------------------
    // Prepare & launch live `terminalx-serve --features local-ui --portal-listen`
    // -------------------------------------------------------------------------
    fs::write(
        world.data.join("projects.json"),
        json!({
            "projects": [{
                "path": storefront_str,
                "name": "storefront",
                "issuePipeline": {
                    "enabled": true,
                    "requirePerson": false,
                    "maxRounds": 3,
                    "mergeMethod": "merge",
                    "ignoredChecks": [],
                    "reproduceBugsFirst": true,
                    "approveFeaturePlans": true,
                    "answerQuestionsWithoutBranch": true
                }
            }]
        })
        .to_string(),
    )
    .unwrap();
    add_settings(&world.data, json!({ "experimental": { "bots": true } }));
    install_fake_gh(&world);
    seed_account_session(&world);
    #[cfg_attr(not(feature = "local-ui"), allow(unused_variables))]
    let swarm_id = seed_swarm_board(&world, &storefront);

    let machine_port = free_port();
    pair(&world.data, "operator-desk", OPERATOR_DEVICE_TOKEN, None);
    allow(&world.data, true);

    let mut cmd = world.machine_command();
    cmd.env("TERMINALX_MACHINE_HOST_PORT", machine_port.to_string())
        .args(["--runtime-kind", "local", "--portal-listen", "127.0.0.1:0"]);
    let serve = Serve::start(cmd, &world.data);
    let portal_url = serve
        .lines
        .lock()
        .unwrap()
        .iter()
        .find(|line| line["type"] == "ready")
        .and_then(|line| line["portalUrl"].as_str())
        .expect("ready line must include portalUrl")
        .to_string();

    let machine_addr = listening(&serve);
    assert!(machine_addr.ends_with(&format!(":{machine_port}")));
    let keypair = host_key(&world.data);
    let mut operator = computer(
        connect(machine_port, &keypair.public_key_b64(), OPERATOR_DEVICE_TOKEN).await,
    );
    let hello = operator
        .call(
            "rpc.hello",
            json!({
                "protocol": "terminalx-workspace-rpc/1",
                "want": ["machine/1", "session/1", "pipeline/1"],
                "client": { "app": "terminalx-desktop" }
            }),
        )
        .await;
    assert_eq!(hello["ok"], true, "rpc.hello failed: {hello}");

    // -------------------------------------------------------------------------
    // 3. Bots Fixes (bots::fixes) over live terminalx-serve control socket
    // -------------------------------------------------------------------------
    println!("[3/7] Logging 4 recurring bot failures with secrets & paths across Atlas & Sentry...");
    let leak_ghp = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
    let leak_bearer = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.storefrontsecretpayload";
    let sample_diff = format!(
        "diff --git a/src/checkout/coupon.ts b/src/checkout/coupon.ts\n\
         --- a/src/checkout/coupon.ts\n\
         +++ b/src/checkout/coupon.ts\n\
         @@ -1,2 +1,2 @@\n\
         -// /home/dev/work/storefront/src/checkout/coupon.ts token={leak_ghp}\n\
         +// retry checkout coupon sync cleanly\n"
    );
    let mut fix_id = String::new();
    for (idx, (bot, raw_title, mins)) in [
        ("Atlas", "Retry Stripe webhook timeout in storefront", 4),
        ("Sentry", "  retry stripe   webhook timeout in storefront. ", 5),
        ("Atlas", "Retry Stripe webhook timeout in storefront", 6),
        ("Sentry", "Retry Stripe webhook timeout in storefront", 4),
    ]
    .into_iter()
    .enumerate()
    {
        let res = serve.control(
            "bots.fixes.log",
            json!({
                "title": raw_title,
                "summary": format!(
                    "Run #{idx} hit /home/dev/work/storefront/.env with {leak_ghp} and Bearer {leak_bearer}"
                ),
                "project": "/home/dev/work/storefront",
                "bot": bot,
                "minutes": mins,
                "diff": sample_diff,
            }),
        );
        let fix = &res["fix"];
        if idx == 0 {
            fix_id = fix["id"].as_str().unwrap().to_owned();
        } else {
            assert_eq!(fix["id"], fix_id, "all 4 failures must deduplicate");
        }
    }

    let listed_fixes = serve.control("bots.fixes.list", json!({}));
    let fixes = listed_fixes["fixes"].as_array().unwrap();
    assert_eq!(fixes.len(), 1);
    let promoted = &fixes[0];
    assert_eq!(promoted["occurrences"], 4);
    assert_eq!(promoted["bots"], json!(["Atlas", "Sentry"]));
    assert_eq!(promoted["state"], "needs_you");
    assert_eq!(promoted["minutesLost"], 19);

    let disk_fixes = fs::read_to_string(world.data.join("bot-fixes.json")).unwrap();
    assert!(!disk_fixes.contains(leak_ghp));
    assert!(!disk_fixes.contains(leak_bearer));
    assert!(!disk_fixes.contains("/home/dev/"));

    let in_review = serve.control(
        "bots.fixes.apply",
        json!({
            "id": fix_id,
            "prUrl": "https://github.com/acme/storefront/pull/420"
        }),
    );
    assert_eq!(in_review["fix"]["state"], "in_review");
    assert_eq!(
        in_review["fix"]["prUrl"],
        "https://github.com/acme/storefront/pull/420"
    );
    println!("  PASS: 4 recurring failures deduplicated (occurrences=4), scrubbed, promoted to needs_you -> in_review");

    // -------------------------------------------------------------------------
    // 4. Bot Check-ins + Slack Status & Reactions (bots::checkins, bots::slack)
    // -------------------------------------------------------------------------
    println!("[4/7] Verifying bounded bot check-ins & Slack status/lifecycle reactions...");
    {
        let _home_guard = HomeEnvGuard::set(&world.data);
        let sink = BroadcastSink::new(16);
        let atlas = raccoon_lib::bots::create(&sink, "watcher", "Atlas").unwrap();
        let every = checkins::parse_every("5m").unwrap();
        assert_eq!(every, 300);

        let t0: i64 = 1_798_632_000;
        let created = checkins::add_at_unix(
            &sink,
            NewCheckin {
                bot_id: atlas.id.clone(),
                session_id: "storefront-sess-1".into(),
                tab_id: "tab-1".into(),
                title: "Check storefront CI & Stripe webhook health".into(),
                prompt: "Check CI status on PR #420 and summarize any flake.".into(),
                every_seconds: every,
                max_times: 3,
                silent_on_chat_apps: true,
            },
            t0,
        )
        .unwrap();
        assert_eq!(created.remaining, 3);
        assert!(created.silent_on_chat_apps);
        assert_eq!(created.state, CheckinState::Pending);

        let after_run_now =
            checkins::run_now_at_unix(&sink, &created.id, Some(&atlas.id), t0 + 15, |_, _| Ok(()))
                .unwrap();
        assert_eq!(after_run_now.remaining, 2);
        assert_eq!(after_run_now.state, CheckinState::Pending);

        let cancelled =
            checkins::cancel_at_unix(&sink, &created.id, Some(&atlas.id), t0 + 30).unwrap();
        assert_eq!(cancelled.state, CheckinState::Cancelled);
        assert_eq!(cancelled.remaining, 0);
    }

    const SLACK_BOT_TOKEN: &str = "xoxb-proof-1111-secretbot";
    const SLACK_APP_TOKEN: &str = "xapp-1-proof-2222-secretapp";
    let (slack_base, slack_captured) = spawn_local_http_mock(|method, body| {
        match (method, body["name"].as_str()) {
            ("assistant.threads.setStatus", _)
            | ("reactions.add", Some("eyes"))
            | ("reactions.add", Some("white_check_mark"))
            | ("reactions.remove", Some("white_check_mark")) => {
                (200, json!({ "ok": true }).to_string())
            }
            _ => (200, json!({ "ok": false, "error": "unexpected_call" }).to_string()),
        }
    });

    let long_status =
        "Running storefront checkout coupon and gift card verification checks across runners";
    let expected_clipped = slack::clip_status(long_status);
    assert!(expected_clipped.chars().count() <= STATUS_CHARS);
    assert!(expected_clipped.ends_with('…'));

    let slack_client = SlackClient::new(&slack_base, SLACK_BOT_TOKEN, SLACK_APP_TOKEN);
    slack_client
        .set_thread_status("C_STORE", "1767100000.000100", long_status)
        .unwrap();
    slack_client
        .react_pickup("C_STORE", "1767100000.000100")
        .unwrap();
    slack_client
        .react_merged("C_STORE", "1767100000.000100")
        .unwrap();
    slack_client
        .react_reopened("C_STORE", "1767100000.000100")
        .unwrap();

    {
        let slack_reqs = slack_captured.lock().unwrap();
        let status_req = slack_reqs
            .iter()
            .find(|r| r.path == "/assistant.threads.setStatus")
            .expect("setStatus request");
        assert_eq!(
            status_req.auth.as_deref(),
            Some(format!("Bearer {SLACK_BOT_TOKEN}").as_str())
        );
        assert_eq!(status_req.json()["status"], expected_clipped);
        assert!(slack_reqs
            .iter()
            .any(|r| r.path == "/reactions.add" && r.json()["name"] == "eyes"));
        assert!(slack_reqs
            .iter()
            .any(|r| r.path == "/reactions.add" && r.json()["name"] == "white_check_mark"));
        assert!(slack_reqs
            .iter()
            .any(|r| r.path == "/reactions.remove" && r.json()["name"] == "white_check_mark"));
    }
    println!("  PASS: Check-in 5m x3 silent -> run_now (2) -> cancel; Slack 50-char clip + eyes/check/reopen verified");

    // -------------------------------------------------------------------------
    // 5. Issues Pipeline (#42 Bug Repro Gate & #43 Feature Plan Approval Gate)
    // -------------------------------------------------------------------------
    println!("[5/7] Driving live Issues Pipeline for bug #42 (Reproduce -> Work) & feature #43 (Plan -> Reject Self-Approve -> Revise -> Approve -> Work)...");

    // Bug #42: starts in Stage::Reproduce -> structured failing test proof -> Stage::Work
    let bug42 = serve.control(
        "sessions.create",
        json!({
            "project": storefront_str,
            "agent": "claude",
            "issue": "42",
            "provider": "github",
            "useWorktree": true
        }),
    );
    let p42_id = bug42["pipeline"]["id"].as_str().unwrap().to_owned();
    let sess42 = bug42["sessionId"].as_str().unwrap().to_owned();
    let tab42 = bug42["tabId"].as_str().unwrap().to_owned();
    assert_eq!(bug42["pipeline"]["stage"], "reproduce", "{bug42}");
    assert_eq!(bug42["pipeline"]["issueKind"], "bug");

    // Wait for initial turn + single reminder to settle before posting structured reproduction.
    wait_until("bug #42 initial turn settled", || {
        let p = serve.control("pipelines.show", json!({ "pipeline": p42_id }))["pipeline"].clone();
        (p["state"] == "needsYou").then_some(p)
    });

    // Agent cannot bypass the reproduction gate via `advance`.
    let bypass_repro = serve.try_control(
        "pipelines.act",
        json!({
            "pipeline": p42_id,
            "action": "advance",
            "caller": { "session": sess42, "tab": tab42 }
        }),
    );
    assert_eq!(bypass_repro["ok"], false, "agent must not bypass repro gate: {bypass_repro}");
    assert_eq!(bypass_repro["error"]["code"], "forbidden");

    serve.control(
        "send",
        json!({
            "target": tab42,
            "text": "echo:Reproduced failing coupon test.\n\n```terminalx-status\n{\"status\":\"reproduced\",\"reproLocation\":\"src/checkout/coupon.test.tsx:48\",\"reproSummary\":\"SAVE20 coupon skips discount when subtotal recalculates.\",\"reproOutput\":\"AssertionError: expected 100 to equal 80\"}\n```"
        }),
    );
    let p42_work = wait_until("bug #42 advances to Stage::Work", || {
        let p = serve.control("pipelines.show", json!({ "pipeline": p42_id }))["pipeline"].clone();
        (p["stage"] == "work").then_some(p)
    });
    assert_eq!(
        p42_work["reproduction"]["reproLocation"],
        "src/checkout/coupon.test.tsx:48"
    );

    // Feature #43: starts in Stage::Plan -> 3-step plan -> NeedsYou(planApproval)
    let feat43 = serve.control(
        "sessions.create",
        json!({
            "project": storefront_str,
            "agent": "claude",
            "issue": "43",
            "provider": "github",
            "useWorktree": true
        }),
    );
    let p43_id = feat43["pipeline"]["id"].as_str().unwrap().to_owned();
    let sess43 = feat43["sessionId"].as_str().unwrap().to_owned();
    let tab43 = feat43["tabId"].as_str().unwrap().to_owned();
    assert_eq!(feat43["pipeline"]["stage"], "plan", "{feat43}");
    assert_eq!(feat43["pipeline"]["issueKind"], "feature");

    serve.wait_events(&tab43, "feature #43 initial turn completed", |events| {
        count(events, "turn_completed") >= 1
    });

    let turns_before_plan = count(&serve.events(&tab43), "turn_completed");
    serve.control(
        "send",
        json!({
            "target": tab43,
            "text": "echo:Submitted 3-step feature plan.\n\n```terminalx-status\n{\"status\":\"plan\",\"planSteps\":[\"Add gift card balance lookup endpoint\",\"Render preview row in checkout summary\",\"Add vitest cases for partial and empty cards\"],\"planFiles\":[\"src/checkout/GiftCardPreview.tsx\",\"src/checkout/coupon.test.tsx\"],\"planNote\":\"Additive UI and endpoint only.\"}\n```"
        }),
    );
    serve.wait_events(&tab43, "feature #43 3-step plan turn completed", |events| {
        count(events, "turn_completed") > turns_before_plan
    });
    let p43_awaiting = wait_until("feature #43 pauses for PlanApproval", || {
        let p = serve.control("pipelines.show", json!({ "pipeline": p43_id }))["pipeline"].clone();
        (p["state"] == "needsYou"
            && p["reason"]["kind"] == "planApproval"
            && p["plan"]["planSteps"]
                .as_array()
                .is_some_and(|steps| steps.len() == 3))
        .then_some(p)
    });
    assert_eq!(p43_awaiting["stage"], "plan");
    assert_eq!(
        p43_awaiting["plan"]["planSteps"].as_array().unwrap().len(),
        3
    );

    // Agent self-approval, advance-bypass, and requestPlanChanges via control socket MUST be rejected.
    for action in ["approvePlan", "advance", "requestPlanChanges"] {
        let refused = serve.try_control(
            "pipelines.act",
            json!({
                "pipeline": p43_id,
                "action": action,
                "caller": { "session": sess43, "tab": tab43 }
            }),
        );
        assert_eq!(
            refused["ok"], false,
            "agent must never invoke {action} on Stage::Plan: {refused}"
        );
        assert_eq!(refused["error"]["code"], "forbidden");
    }

    // Human operator requests plan changes with feedback over E2EE /machine/1 RPC.
    let turns_before_feedback = count(&serve.events(&tab43), "turn_completed");
    let req_changes = operator
        .call(
            "pipeline.act",
            json!({
                "clientRequestId": "proof-plan-revise-1",
                "pipeline": p43_id,
                "action": "requestPlanChanges",
                "feedback": "Also display an inline error when a gift card code is expired."
            }),
        )
        .await;
    assert_eq!(req_changes["ok"], true, "requestPlanChanges failed: {req_changes}");
    assert_eq!(req_changes["result"]["pipeline"]["stage"], "plan");

    // Wait for the author turn triggered by feedback to complete, then submit revised 4-step plan. That turn brings no
    // plan, so the author is reminded once at the moment it ends: a message sent then would only be queued behind it.
    serve.wait_events(&tab43, "feedback turn and the reminder's turn completed", |events| {
        count(events, "turn_completed") > turns_before_feedback + 1
    });

    let turns_before_revised = count(&serve.events(&tab43), "turn_completed");
    serve.control(
        "send",
        json!({
            "target": tab43,
            "text": "echo:Submitted revised 4-step plan.\n\n```terminalx-status\n{\"status\":\"plan\",\"planSteps\":[\"Add gift card balance lookup endpoint\",\"Render preview row in checkout summary\",\"Show inline error banner for expired gift cards\",\"Add vitest cases for partial, empty, and expired cards\"],\"planFiles\":[\"src/checkout/GiftCardPreview.tsx\",\"src/checkout/coupon.test.tsx\"]}\n```"
        }),
    );
    serve.wait_events(&tab43, "feature #43 revised plan turn completed", |events| {
        count(events, "turn_completed") > turns_before_revised
    });
    let p43_revised = wait_until("feature #43 revised plan pauses for approval", || {
        let p = serve.control("pipelines.show", json!({ "pipeline": p43_id }))["pipeline"].clone();
        (p["state"] == "needsYou"
            && p["reason"]["kind"] == "planApproval"
            && p["plan"]["planSteps"]
                .as_array()
                .is_some_and(|steps| steps.len() == 4))
        .then_some(p)
    });
    assert!(p43_revised["plan"]["approvedAt"].is_null());

    // Human approves the revised plan -> advances to Stage::Work!
    let approved = operator
        .call(
            "pipeline.act",
            json!({
                "clientRequestId": "proof-plan-approve-1",
                "pipeline": p43_id,
                "action": "approvePlan"
            }),
        )
        .await;
    assert_eq!(approved["ok"], true, "approvePlan failed: {approved}");
    assert_eq!(approved["result"]["pipeline"]["stage"], "work");
    assert_eq!(approved["result"]["pipeline"]["state"], "working");
    assert!(approved["result"]["pipeline"]["plan"]["approvedAt"].is_string());
    println!("  PASS: Bug #42 reproduced -> Work; Feature #43 self-approval blocked -> revised -> approved -> Work");

    // -------------------------------------------------------------------------
    // 6. Verify PR (rehearsal + idle-trimmed captions.vtt + clean report)
    //    & GitHub API Signed Commits (add/edit/rename/delete + security guards)
    // -------------------------------------------------------------------------
    println!("[6/7] Running Verify PR rehearsal/recording & GitHub GraphQL signed commit checks...");
    let runs_root = tempfile::tempdir().unwrap();
    let make_verify_req = || VerifyPrRequest {
        repo_slug: "acme/storefront".into(),
        pr_number: 420,
        branch: "fix/checkout-coupon-42".into(),
        head_sha: post_setup_oid.clone(),
        workspace_dir: storefront_str.clone(),
        target_runtime: VerifyTargetRuntime::LocalHost,
        checklist: vec![VerifyStepSpec {
            id: "checkout-coupon".into(),
            label: "Checkout coupon browser flow".into(),
            kind: VerifyStepKind::BrowserFlow(BrowserFlowSpec {
                url: "http://127.0.0.1:5173/checkout".into(),
                actions: vec![
                    BrowserFlowAction::AssertText {
                        text: "SAVE20 applied".into(),
                        selector: Some("main".into()),
                    },
                    BrowserFlowAction::CaptureScreenshot {
                        label: "checkout-coupon-applied".into(),
                    },
                ],
                timeout_secs: 30,
                capture_screenshot: true,
                rehearse_before_record: true,
                narration_caption: Some(
                    "SAVE20 discount applies cleanly and preserves cart totals".into(),
                ),
            }),
        }],
        record_video: true,
        attach_to_pr: false,
        vm_id: None,
        github_host: Some("github.com".into()),
    };

    // Failing rehearsal aborts cleanly before recording pass.
    let fail_backend = Arc::new(RehearsalProofBackend {
        fail_rehearsal: true,
        browser_calls: Mutex::new(Vec::new()),
    });
    let coord_fail = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), fail_backend.clone());
    let failed_verify = coord_fail.execute_run_sync(make_verify_req()).unwrap();
    assert_eq!(failed_verify.state, VerifyPrRunState::Failed);
    assert_eq!(*fail_backend.browser_calls.lock().unwrap(), vec![false]);
    assert!(failed_verify.steps[0].frame_paths.is_empty());

    // Passing rehearsal runs recording pass + produces clean zero-secret report.
    let pass_backend = Arc::new(RehearsalProofBackend {
        fail_rehearsal: false,
        browser_calls: Mutex::new(Vec::new()),
    });
    let coord_pass = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), pass_backend.clone());
    let passed_verify = coord_pass.execute_run_sync(make_verify_req()).unwrap();
    assert_eq!(passed_verify.state, VerifyPrRunState::Passed);
    assert_eq!(
        *pass_backend.browser_calls.lock().unwrap(),
        vec![false, true]
    );
    assert!(passed_verify.redaction_clean);
    assert_eq!(passed_verify.private_strings_found, 0);
    let wt = passed_verify.walkthrough.as_ref().expect("walkthrough");
    let vtt_path = wt.captions_path.as_deref().expect("captions.vtt path");
    let vtt = fs::read_to_string(vtt_path).unwrap();
    assert!(vtt.starts_with("WEBVTT"));
    assert!(vtt.contains("SAVE20 discount applies cleanly"));
    let pr_md = render_pr_verification_markdown(&passed_verify);
    assert!(pr_md.starts_with(PR_COMMENT_MARKER));
    assert!(pr_md.contains("**PASS**"));
    assert!(pr_md.contains("captions.vtt"));
    assert!(!pr_md.contains(&storefront_str));

    // Also prove explicit idle-gap trimming across timestamped milestones.
    let mut recorder = WalkthroughRecorder::new(runs_root.path(), "storefront-idle-trim").unwrap();
    recorder
        .record_frame_with_caption(
            "Step 1",
            "apply-coupon",
            minimal_valid_png_bytes(),
            FrameFormat::Png,
            Some("coupon"),
            "2026-12-30T13:00:00Z",
            Some("Entering SAVE20 updates the subtotal immediately"),
        )
        .unwrap();
    recorder
        .record_frame_with_caption(
            "Step 2",
            "gift-card",
            minimal_valid_png_bytes(),
            FrameFormat::Png,
            Some("gift-card"),
            "2026-12-30T13:01:00Z",
            Some("Gift card balance preview matches remaining funds"),
        )
        .unwrap();
    let trimmed = recorder.finalize_with_options(true, None, None).unwrap();
    assert_eq!(trimmed.mode, WalkthroughMode::StoryboardFallback);
    assert_eq!(trimmed.narration_mode, NarrationMode::CaptionsOnly);
    assert!(
        trimmed.trimmed_idle_ms >= 50_000,
        "expected >= 50s trimmed idle time, got {}ms",
        trimmed.trimmed_idle_ms
    );
    let trimmed_vtt = fs::read_to_string(trimmed.captions_path.as_deref().unwrap()).unwrap();
    assert!(trimmed_vtt.contains("Entering SAVE20 updates the subtotal immediately"));
    assert!(trimmed_vtt.contains("Gift card balance preview matches remaining funds"));

    // Multi-file Git changes (add, edit, rename, delete) -> createCommitOnBranch GraphQL payload.
    fs::write(
        storefront.join("src/checkout/GiftCardPreview.tsx"),
        "export const GiftCardPreview = () => 'Balance: $25.00';\n",
    )
    .unwrap();
    fs::write(
        storefront.join("src/checkout/coupon.ts"),
        "export function applyCoupon(subtotal: number): number {\n  return Math.round(subtotal * 0.8);\n}\n",
    )
    .unwrap();
    fs::remove_file(storefront.join("src/legacy/old_tax.ts")).unwrap();
    fs::remove_file(storefront.join("src/legacy/pricing_helper.ts")).unwrap();
    fs::write(
        storefront.join("src/checkout/pricing_helper.ts"),
        "export const helperLine1 = 1;\nexport const helperLine2 = 2;\nexport const helperLine3 = 3;\nexport const helperLine4 = 4;\n",
    )
    .unwrap();
    git_ok(&storefront, &["add", "-A"]);
    git_ok(
        &storefront,
        &["commit", "-qm", "Fix coupon math and add gift card preview"],
    );
    let feature_oid = git_ok(&storefront, &["rev-parse", "HEAD"]);

    let changes = collect_file_changes(
        &storefront,
        &post_setup_oid,
        &CommitSource::Commit(feature_oid.clone()),
        &CommitLimits::default(),
    )
    .unwrap();
    let added_paths: Vec<&str> = changes.additions.iter().map(|a| a.path.as_str()).collect();
    let deleted_paths: Vec<&str> = changes.deletions.iter().map(|d| d.path.as_str()).collect();
    assert_eq!(
        added_paths,
        vec![
            "src/checkout/GiftCardPreview.tsx",
            "src/checkout/coupon.ts",
            "src/checkout/pricing_helper.ts"
        ]
    );
    assert_eq!(
        deleted_paths,
        vec!["src/legacy/old_tax.ts", "src/legacy/pricing_helper.ts"]
    );

    let (gql_base, gql_captured) = spawn_local_http_mock(|_path, body| {
        let expected = body["variables"]["input"]["expectedHeadOid"]
            .as_str()
            .unwrap_or("");
        if expected == "9999999999999999999999999999999999999999" {
            (
                200,
                json!({
                    "errors": [{
                        "type": "UNPROCESSABLE",
                        "message": "Expected branch to point to \"9999999999999999999999999999999999999999\" but was \"abcdefabcdefabcdefabcdefabcdefabcdefabcd\"."
                    }]
                })
                .to_string(),
            )
        } else {
            (
                200,
                json!({
                    "data": {
                        "createCommitOnBranch": {
                            "commit": {
                                "oid": "fedcba9876543210fedcba9876543210fedcba98",
                                "url": "https://github.com/acme/storefront/commit/fedcba9876543210fedcba9876543210fedcba98"
                            }
                        }
                    }
                })
                .to_string(),
            )
        }
    });
    let gql_transport = LocalHttpGraphqlTransport {
        endpoint: format!("{gql_base}/graphql"),
        token: "ghs_test_verified_commit_token_0001".into(),
    };
    let commit_req = VerifiedCommitRequest {
        host: "github.com".into(),
        repository: "acme/storefront".into(),
        branch: "fix/checkout-coupon-42".into(),
        expected_head_oid: post_setup_oid.clone(),
        message: CommitMessage {
            headline: "Fix coupon math and add gift card preview".into(),
            body: Some("Verified via TerminalX factory proof.".into()),
        },
        file_changes: changes,
    };
    let published_commit = publish_verified_commit_with(&commit_req, &gql_transport).unwrap();
    assert_eq!(
        published_commit.oid,
        "fedcba9876543210fedcba9876543210fedcba98"
    );
    assert_eq!(gql_captured.lock().unwrap().len(), 1);

    // Negative path, symlink, and expectedHeadOid conflict guards.
    assert!(matches!(
        validate_repo_path("../escape"),
        Err(ApiCommitError::UnsafePath { .. })
    ));
    assert!(matches!(
        validate_repo_path(".git/config"),
        Err(ApiCommitError::UnsafePath { .. })
    ));
    let unsafe_req = VerifiedCommitRequest {
        file_changes: FileChanges {
            additions: vec![FileAddition {
                path: ".git/config".into(),
                contents: BASE64.encode("bad"),
            }],
            deletions: vec![],
        },
        ..commit_req.clone()
    };
    assert!(matches!(
        build_create_commit_request(&unsafe_req),
        Err(ApiCommitError::UnsafePath { .. })
    ));

    symlink("AGENTS.md", storefront.join("evil-link")).unwrap();
    let symlink_err = collect_file_changes(
        &storefront,
        &feature_oid,
        &CommitSource::WorkingTree,
        &CommitLimits::default(),
    )
    .unwrap_err();
    assert!(
        matches!(symlink_err, ApiCommitError::UnsupportedFileType { .. }),
        "expected symlink rejection, got {symlink_err:?}"
    );
    fs::remove_file(storefront.join("evil-link")).unwrap();

    let conflict_req = VerifiedCommitRequest {
        expected_head_oid: "9999999999999999999999999999999999999999".into(),
        ..commit_req
    };
    let conflict_err = publish_verified_commit_with(&conflict_req, &gql_transport).unwrap_err();
    assert!(
        matches!(conflict_err, ApiCommitError::NonFastForward { .. }),
        "expected NonFastForward conflict, got {conflict_err:?}"
    );
    assert!(conflict_err.to_string().contains("instead of force-pushing"));
    println!("  PASS: Rehearsal abort/pass + captions.vtt + clean report + GraphQL signed commit + security guards verified");

    // -------------------------------------------------------------------------
    // 7. Live Headless `terminalx-serve --features local-ui --portal-listen`
    // -------------------------------------------------------------------------
    println!("[7/7] Verifying live HTTP portal auth, Markdown readiness, and XSS-safe /board HTML...");
    let forbidden_leaks = [
        serve.token.as_str(),
        TEST_ACCESS_SECRET,
        TEST_REFRESH_SECRET,
        real_stripe,
        real_posthog,
        "operator@example.test",
    ];
    assert_401(&format!("{portal_url}/setup"), None, &forbidden_leaks);
    assert_401(
        &format!("{portal_url}/api/setup/status"),
        None,
        &forbidden_leaks,
    );
    assert_401(
        &format!("{portal_url}/setup"),
        Some("Bearer invalid-proof-token"),
        &forbidden_leaks,
    );
    #[cfg(feature = "local-ui")]
    {
        assert_401(&format!("{portal_url}/board"), None, &forbidden_leaks);
        assert_401(
            &format!("{portal_url}/board"),
            Some("Bearer invalid-proof-token"),
            &forbidden_leaks,
        );
    }

    let auth_header = format!("Bearer {}", serve.token);
    let setup_resp = ureq::get(&format!("{portal_url}/setup"))
        .set("Authorization", &auth_header)
        .set("Accept", "text/markdown")
        .call()
        .expect("authenticated GET /setup");
    assert_eq!(setup_resp.status(), 200);
    assert!(setup_resp
        .content_type()
        .eq_ignore_ascii_case("text/markdown"));
    let portal_md = setup_resp.into_string().unwrap();
    assert!(portal_md.contains("# Set up TerminalX"));
    assert!(portal_md.contains("- [x] Sign in to TerminalX"));
    assert!(portal_md.contains("- [x] Add a project"));
    for leak in &forbidden_leaks {
        assert!(
            !portal_md.contains(leak),
            "portal markdown leaked {leak:?}:\n{portal_md}"
        );
    }

    #[cfg(feature = "local-ui")]
    {
        let board_resp = ureq::get(&format!("{portal_url}/board"))
            .set("Authorization", &auth_header)
            .call()
            .expect("authenticated GET /board");
        assert_eq!(board_resp.status(), 200);
        assert!(board_resp.content_type().eq_ignore_ascii_case("text/html"));
        let html = board_resp.into_string().unwrap();
        assert!(html.contains(&swarm_id));
        assert!(html.contains("@checkout-worker"));
        assert!(html.contains("prefers-color-scheme: dark"));
        assert!(html.contains("#000000") && html.contains("#ffffff"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(!html.contains("<script>alert(1)</script>"));
        assert!(!html.contains("<img src=x onerror=alert(1)>"));
        for leak in &forbidden_leaks {
            assert!(!html.contains(leak), "portal /board leaked {leak:?}");
        }
    }
    println!("  PASS: 401 guards, zero-secret Markdown /setup, and XSS-escaped Den Dark/Light /board verified");
    println!("=== ALL 7 CROSS-FEATURE FACTORY E2E PHASES PASSED ===");
}
