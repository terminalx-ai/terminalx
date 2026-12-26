//! Role, authority, capability, workspace-isolation, and optimistic-concurrency
//! tests for `semantic-review/1`, `verify-pr/1`, and `automation-reviews/1`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use serde_json::{json, Value};

use crate::automations::precheck::taint::{
    ExecutionGate, TaintAssessment, TaintProvenance, TriggerTrust,
};
use crate::automations::sources::{save_seen, PendingReviewEvent, SourceSeen};
use crate::automations::{
    Automation, AutomationSchedule, AutomationWorkspace, ScheduleKind, SchedulePreset,
};
use crate::pty::Terminals;
use crate::semantic_review::{InlineReviewCommentRequest, InlineReviewCommentResult};
use crate::sink::{BroadcastSink, EventSink};
use crate::verify_pr::{
    BrowserFlowSpec, CheckoutOutcome, HttpHealthCheckSpec, PrCommentPublication,
    PublishCommentRequest, RuntimeProvisionHandle, ShellCommandSpec, StepExecutionOutcome,
    VerifyBackendContext, VerifyExecutionBackend, VerifyPrCoordinator, VisualAssertSpec,
};

use super::collab::{Member, Members, Role};
use super::machine;
use super::protocol::{
    self, Authority, AUTOMATION_REVIEWS, PROTOCOL, SEMANTIC_REVIEW, SWARM, VERIFY_PR,
};
use super::server::{Notifications, Peer, WorkspaceRpc};

struct MockVerifyBackend {
    sleep_shell_ms: u64,
    started: AtomicUsize,
}

impl Default for MockVerifyBackend {
    fn default() -> Self {
        Self {
            sleep_shell_ms: 0,
            started: AtomicUsize::new(0),
        }
    }
}

impl VerifyExecutionBackend for MockVerifyBackend {
    fn provision_runtime(
        &self,
        ctx: &VerifyBackendContext,
        _cancel: &AtomicBool,
    ) -> Result<RuntimeProvisionHandle> {
        self.started.fetch_add(1, Ordering::SeqCst);
        Ok(RuntimeProvisionHandle {
            runtime: ctx.plan.request.target_runtime,
            runtime_id: "mock-parity-runtime".to_string(),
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
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if self.sleep_shell_ms > 0 {
            let slices = (self.sleep_shell_ms / 10).max(1);
            for _ in 0..slices {
                if cancel.load(Ordering::SeqCst) {
                    anyhow::bail!("cancelled in mock shell");
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: Some(step.expected_exit_code),
            http_status: None,
            stdout: "ok".to_string(),
            stderr: String::new(),
            frames: Vec::new(),
            error: None,
        })
    }

    fn run_http_health_check(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        _step: &HttpHealthCheckSpec,
        _cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
            stdout: "ok".to_string(),
            stderr: String::new(),
            frames: Vec::new(),
            error: None,
        })
    }

    fn run_browser_flow(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        _step: &BrowserFlowSpec,
        _cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
            stdout: "ok".to_string(),
            stderr: String::new(),
            frames: Vec::new(),
            error: None,
        })
    }

    fn run_visual_assert(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        _step: &VisualAssertSpec,
        _cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
            stdout: "ok".to_string(),
            stderr: String::new(),
            frames: Vec::new(),
            error: None,
        })
    }

    fn publish_pr_comment(&self, req: &PublishCommentRequest) -> Result<PrCommentPublication> {
        Ok(PrCommentPublication {
            comment_id: 77,
            url: format!(
                "https://{}/{}/pull/{}#issuecomment-77",
                req.github_host, req.repo_slug, req.pr_number
            ),
            updated_existing: false,
            published_at: "2026-12-22T08:00:00Z".to_string(),
        })
    }

    fn ffmpeg_binary(&self) -> Option<PathBuf> {
        None
    }

    fn cleanup_runtime(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
    ) -> Result<()> {
        Ok(())
    }
}

fn init_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .expect("git command should run");
        assert!(out.status.success(), "git step failed");
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.name", "Parity Tester"]);
    run(&["config", "user.email", "parity@example.com"]);
    run(&["remote", "add", "origin", "https://github.com/acme/repo.git"]);
    std::fs::write(
        dir.join("package.json"),
        r#"{"name":"parity-app","scripts":{"test":"vitest run"}}"#,
    )
    .unwrap();
    std::fs::write(dir.join("app.ts"), "export function add(a: number, b: number) { return a + b; }\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "initial"]);
    // Create an uncommitted working-tree change for git diff analysis.
    std::fs::write(
        dir.join("app.ts"),
        "export function add(a: number, b: number) {\n  if (Number.isNaN(a)) return b;\n  return a + b;\n}\n",
    )
    .unwrap();
}

struct ParityFixture {
    _home: crate::store::TempHome,
    _dir: tempfile::TempDir,
    root: PathBuf,
    other_root: PathBuf,
    rpc: Arc<WorkspaceRpc>,
    verify_coordinator: Arc<VerifyPrCoordinator>,
    posted_comments: Arc<Mutex<Vec<InlineReviewCommentRequest>>>,
    terminals: Arc<Terminals>,
}

impl Drop for ParityFixture {
    fn drop(&mut self) {
        self.terminals.kill_all();
    }
}

fn parity_fixture(sleep_shell_ms: u64) -> ParityFixture {
    let home = crate::store::temp_home();
    let dir = tempfile::tempdir().unwrap();
    let base = crate::paths::canonicalize(dir.path()).unwrap();
    let root = base.join("workspace");
    let other_root = base.join("other-workspace");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&other_root).unwrap();
    init_git_repo(&root);
    init_git_repo(&other_root);

    let sink = Arc::new(BroadcastSink::new(128));
    let event_sink: Arc<dyn EventSink> = sink;
    let terminals = Arc::new(Terminals::new());
    let rpc = WorkspaceRpc::new(&root, 11, event_sink, terminals.clone(), None).unwrap();

    let verify_coordinator = Arc::new(VerifyPrCoordinator::new(
        base.join("verify-runs"),
        Arc::new(MockVerifyBackend {
            sleep_shell_ms,
            started: AtomicUsize::new(0),
        }),
    ));
    rpc.set_verify_pr_coordinator_for_tests(verify_coordinator.clone());

    let posted_comments = Arc::new(Mutex::new(Vec::<InlineReviewCommentRequest>::new()));
    let sink_comments = posted_comments.clone();
    rpc.set_post_inline_comment_for_tests(move |req| {
        sink_comments.lock().unwrap().push(req.clone());
        Ok(InlineReviewCommentResult {
            comment_id: 4242,
            url: format!(
                "https://github.com/acme/repo/pull/{}#discussion_r4242",
                req.pr_number
            ),
            path: req.file_path.clone(),
            line: req.line,
            side: req.side.clone(),
            redacted_secrets_count: 0,
        })
    });

    ParityFixture {
        _home: home,
        _dir: dir,
        root,
        other_root,
        rpc,
        verify_coordinator,
        posted_comments,
        terminals,
    }
}

fn install_standard_roles(rpc: &WorkspaceRpc) {
    rpc.set_collaboration(Some(Members {
        v: 1,
        members: vec![
            Member {
                user_id: "mgr-1".into(),
                role: Role::Manager,
                can_approve: true,
            },
            Member {
                user_id: "drv-1".into(),
                role: Role::Driver,
                can_approve: true,
            },
            Member {
                user_id: "drv-no-approve".into(),
                role: Role::Driver,
                can_approve: false,
            },
            Member {
                user_id: "vw-1".into(),
                role: Role::Viewer,
                can_approve: false,
            },
        ],
    }));
}

async fn call(
    rpc: &Arc<WorkspaceRpc>,
    peer: &Arc<Peer>,
    method: &str,
    params: Value,
) -> Result<Value, (String, String)> {
    let response = rpc
        .handle(
            peer,
            &json!({ "id": "parity-req-1", "method": method, "params": params }),
        )
        .await;
    if response["ok"] == true {
        Ok(response["result"].clone())
    } else {
        Err((
            response["error"]["code"]
                .as_str()
                .unwrap_or("unknown")
                .to_string(),
            response["error"]["message"]
                .as_str()
                .unwrap_or("")
                .to_string(),
        ))
    }
}

fn err_code(res: Result<Value, (String, String)>) -> String {
    res.expect_err("expected RPC error").0
}

async fn hello_peer(
    rpc: &Arc<WorkspaceRpc>,
    device_id: &str,
    authority: Authority,
    user_id: Option<&str>,
    want: &[&str],
) -> (Arc<Peer>, Notifications) {
    let (peer, events) =
        Peer::for_user(device_id.into(), authority, user_id.map(str::to_string));
    call(
        rpc,
        &peer,
        "rpc.hello",
        json!({ "protocol": PROTOCOL, "want": want }),
    )
    .await
    .unwrap();
    (peer, events)
}

fn seed_automation_and_pending_review(
    automation_id: &str,
    name: &str,
    project_path: &Path,
    review_id: &str,
    version: &str,
) {
    let automation = Automation {
        tickets: None,
        id: automation_id.to_string(),
        name: name.to_string(),
        enabled: true,
        project_path: project_path.to_string_lossy().into_owned(),
        harness: "claude".to_string(),
        model: "sonnet".to_string(),
        effort: None,
        mode: "manual".to_string(),
        prompt: "Review PR safely".to_string(),
        workspace: AutomationWorkspace::NewWorktree,
        session_id: None,
        reuse_session: false,
        archive_on_complete: false,
        keep_latest_run_visible: false,
        base_ref: None,
        schedule: AutomationSchedule {
            kind: ScheduleKind::Preset,
            preset: Some(SchedulePreset::Hourly),
            cron: None,
            hour: None,
            minute: None,
            weekdays: Vec::new(),
            timezone: "UTC".to_string(),
            dtstart: "2026-12-22T08:00:00Z".to_string(),
            unknown: BTreeMap::new(),
        },
        precheck: None,
        missed_run_grace_minutes: 15,
        run_timeout_minutes: None,
        next_run_at: "2026-12-22T09:00:00Z".to_string(),
        last_run_at: None,
        last_outcome: None,
        issue_trigger: None,
        event_trigger: None,
        pipeline: None,
        created: "2026-12-22T08:00:00Z".to_string(),
        modified: "2026-12-22T08:00:00Z".to_string(),
        unknown: BTreeMap::new(),
    };
    crate::store::automations::insert(automation).unwrap();

    let mut seen = SourceSeen {
        source: "github-pr".into(),
        ..SourceSeen::default()
    };
    seen.pending_reviews.insert(
        review_id.to_string(),
        PendingReviewEvent {
            review_id: review_id.to_string(),
            subject: "External PR #19 from fork".to_string(),
            version: version.to_string(),
            record: vec![(format!("rec:{review_id}"), version.to_string())],
            assessment: TaintAssessment {
                trust: TriggerTrust::Untrusted,
                gate: ExecutionGate::ReviewBeforeSend,
                requires_review: true,
                provenance: TaintProvenance {
                    trust: TriggerTrust::Untrusted,
                    source_kind: "github_pull_request".to_string(),
                    actor: Some("external-contributor".to_string()),
                    origin: Some("acme/repo#19".to_string()),
                    tags: vec!["taint:untrusted".to_string(), "fork:true".to_string()],
                    reason: "Untrusted external fork pull request".to_string(),
                },
            },
            payload_summary: r#"{"pr":19,"title":"Update config"}"#.to_string(),
            queued_at: "2026-12-22T08:10:00Z".to_string(),
            event_at: Some("2026-12-22T08:09:00Z".to_string()),
            approved: false,
            approved_at: None,
        },
    );
    save_seen(automation_id, &seen).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn parity_capabilities_negotiate_and_gate_older_clients() {
    let f = parity_fixture(0);
    install_standard_roles(&f.rpc);

    assert!(protocol::served(false).contains(&SEMANTIC_REVIEW));
    assert!(protocol::served(false).contains(&VERIFY_PR));
    assert!(protocol::served(false).contains(&AUTOMATION_REVIEWS));
    assert!(protocol::served(true).contains(&SEMANTIC_REVIEW));
    assert!(protocol::served(true).contains(&VERIFY_PR));
    assert!(protocol::served(true).contains(&AUTOMATION_REVIEWS));

    let (old_client, _) =
        hello_peer(&f.rpc, "old-dev", Authority::Manage, Some("mgr-1"), &["git/1"]).await;
    assert_eq!(
        err_code(call(&f.rpc, &old_client, "semanticReview.analyze", json!({})).await),
        "capability_not_granted"
    );
    assert_eq!(
        err_code(call(&f.rpc, &old_client, "verifyPr.suggest", json!({})).await),
        "capability_not_granted"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &old_client,
                "automations.pendingReviews.list",
                json!({})
            )
            .await
        ),
        "capability_not_granted"
    );

    let (no_hello, _) = Peer::for_user("unauthed".into(), Authority::Manage, Some("mgr-1".into()));
    assert_eq!(
        err_code(call(&f.rpc, &no_hello, "semanticReview.analyze", json!({})).await),
        "hello_required"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn semantic_review_enforces_viewer_read_and_driver_manager_post() {
    let f = parity_fixture(0);
    let caps = &[SEMANTIC_REVIEW];

    // Before collaboration member list arrives, participant fails closed.
    let (viewer, _) = hello_peer(&f.rpc, "v-dev", Authority::Participate, Some("vw-1"), caps).await;
    assert_eq!(
        err_code(call(&f.rpc, &viewer, "semanticReview.analyze", json!({})).await),
        "forbidden"
    );

    install_standard_roles(&f.rpc);

    let (unlisted, _) =
        hello_peer(&f.rpc, "none-dev", Authority::Participate, Some("stranger"), caps).await;
    let (driver, _) =
        hello_peer(&f.rpc, "d-dev", Authority::Participate, Some("drv-1"), caps).await;
    let (manager, _) =
        hello_peer(&f.rpc, "m-dev", Authority::Manage, Some("mgr-1"), caps).await;

    // 1. semanticReview.analyze: Viewer, Driver, Manager succeed; unlisted Participant is forbidden.
    assert_eq!(
        err_code(call(&f.rpc, &unlisted, "semanticReview.analyze", json!({})).await),
        "forbidden"
    );
    for peer in [&viewer, &driver, &manager] {
        let report = call(&f.rpc, peer, "semanticReview.analyze", json!({}))
            .await
            .expect("permitted role should analyze remote repo diff");
        assert_eq!(report["version"], 1);
        assert_eq!(report["summary"]["totalFiles"], 1);
    }

    // 2. semanticReview.postComment: unlisted Participant and Viewer are forbidden; Driver and Manager succeed.
    let post_params = |req_id: &str| {
        json!({
            "clientRequestId": req_id,
            "workspacePath": f.other_root.to_string_lossy(),
            "prNumber": 17,
            "commitSha": "abcdef1234567",
            "filePath": "app.ts",
            "line": 2,
            "side": "RIGHT",
            "body": "Check NaN handling",
            "repo": "acme/repo"
        })
    };

    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &unlisted,
                "semanticReview.postComment",
                post_params("sr-none-0001")
            )
            .await
        ),
        "forbidden"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &viewer,
                "semanticReview.postComment",
                post_params("sr-view-0001")
            )
            .await
        ),
        "forbidden"
    );

    // Missing clientRequestId is rejected before dispatch.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "semanticReview.postComment",
                json!({
                    "prNumber": 17,
                    "commitSha": "abcdef1234567",
                    "filePath": "app.ts",
                    "line": 2,
                    "side": "RIGHT",
                    "body": "Missing request id"
                })
            )
            .await
        ),
        "invalid_params"
    );

    // Ordinary Driver (Authority::Participate) cannot publish PR comments with runtime identity.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &driver,
                "semanticReview.postComment",
                post_params("sr-drv-0001"),
            )
            .await
        ),
        "forbidden"
    );

    // Manager targeting an unrelated repository or foreign host is rejected.
    let mut foreign_repo = post_params("sr-mgr-foreign-1");
    foreign_repo["repo"] = json!("evil/other-repo");
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "semanticReview.postComment",
                foreign_repo,
            )
            .await
        ),
        "forbidden"
    );

    let mgr_res = call(
        &f.rpc,
        &manager,
        "semanticReview.postComment",
        post_params("sr-mgr-0001"),
    )
    .await
    .expect("manager should post inline review comment");
    assert_eq!(mgr_res["commentId"], 4242);

    // Idempotent replay with same clientRequestId must not invoke poster twice.
    let mgr_replay = call(
        &f.rpc,
        &manager,
        "semanticReview.postComment",
        post_params("sr-mgr-0001"),
    )
    .await
    .unwrap();
    assert_eq!(mgr_replay["commentId"], 4242);
    assert_eq!(f.posted_comments.lock().unwrap().len(), 1);

    // Verify server overrode spoofed workspacePath with served workspace root and pinned repo.
    let recorded = f.posted_comments.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(
        PathBuf::from(&recorded[0].workspace_path),
        f.root,
        "server must resolve served workspace root, never client-supplied other_root"
    );
    assert_eq!(recorded[0].repo.as_deref(), Some("github.com/acme/repo"));
}

#[tokio::test(flavor = "multi_thread")]
async fn verify_pr_enforces_viewer_reads_driver_manager_writes_and_workspace_isolation() {
    let f = parity_fixture(120);
    install_standard_roles(&f.rpc);
    let caps = &[VERIFY_PR];

    let (unlisted, _) =
        hello_peer(&f.rpc, "vp-none", Authority::Participate, Some("stranger"), caps).await;
    let (viewer, _) =
        hello_peer(&f.rpc, "vp-view", Authority::Participate, Some("vw-1"), caps).await;
    let (driver, _) =
        hello_peer(&f.rpc, "vp-drv", Authority::Participate, Some("drv-1"), caps).await;
    let (manager, _) =
        hello_peer(&f.rpc, "vp-mgr", Authority::Manage, Some("mgr-1"), caps).await;

    // 1. suggest: unlisted forbidden; Viewer, Driver, Manager succeed.
    assert_eq!(
        err_code(call(&f.rpc, &unlisted, "verifyPr.suggest", json!({})).await),
        "forbidden"
    );
    for peer in [&viewer, &driver, &manager] {
        let plan = call(&f.rpc, peer, "verifyPr.suggest", json!({}))
            .await
            .expect("permitted role should suggest verify plan");
        assert_eq!(PathBuf::from(plan["workspaceDir"].as_str().unwrap()), f.root);
        assert!(plan["detectedEcosystems"].is_array());
    }

    let run_params = |req_id: &str| {
        json!({
            "clientRequestId": req_id,
            "repoSlug": "acme/repo",
            "prNumber": 55,
            "branch": "feat/parity",
            "headSha": "abcdef1234567890",
            "workspaceDir": f.other_root.to_string_lossy(),
            "targetRuntime": "localHost",
            "checklist": [{
                "id": "smoke",
                "label": "Smoke check",
                "type": "shellCommand",
                "command": "echo",
                "args": ["ok"]
            }]
        })
    };

    // 2. run: unlisted, Viewer, and ordinary Driver are forbidden; only Manager succeeds.
    assert_eq!(
        err_code(call(&f.rpc, &unlisted, "verifyPr.run", run_params("vp-run-none-1")).await),
        "forbidden"
    );
    assert_eq!(
        err_code(call(&f.rpc, &viewer, "verifyPr.run", run_params("vp-run-view-1")).await),
        "forbidden"
    );
    assert_eq!(
        err_code(call(&f.rpc, &driver, "verifyPr.run", run_params("vp-run-drv-1")).await),
        "forbidden"
    );

    // Manager targeting a foreign repository slug or foreign host is rejected.
    let mut bad_slug = run_params("vp-run-foreign-slug");
    bad_slug["repoSlug"] = json!("evil/other");
    assert_eq!(
        err_code(call(&f.rpc, &manager, "verifyPr.run", bad_slug).await),
        "forbidden"
    );
    let mut bad_host = run_params("vp-run-foreign-host");
    bad_host["githubHost"] = json!("ghe.evil.example");
    assert_eq!(
        err_code(call(&f.rpc, &manager, "verifyPr.run", bad_host).await),
        "forbidden"
    );

    let mgr_run = call(&f.rpc, &manager, "verifyPr.run", run_params("vp-run-mgr-0"))
        .await
        .expect("manager should start verify run");
    let run_id = mgr_run["runId"].as_str().unwrap().to_string();
    assert_eq!(
        PathBuf::from(mgr_run["request"]["workspaceDir"].as_str().unwrap()),
        f.root,
        "server must pin workspaceDir to served workspace root"
    );
    assert_eq!(mgr_run["request"]["repoSlug"], "acme/repo");
    assert_eq!(mgr_run["request"]["githubHost"], "github.com");

    // 3. status & list: unlisted forbidden; Viewer, Driver, Manager succeed.
    assert_eq!(
        err_code(call(&f.rpc, &unlisted, "verifyPr.status", json!({ "runId": run_id })).await),
        "forbidden"
    );
    assert_eq!(
        err_code(call(&f.rpc, &unlisted, "verifyPr.list", json!({})).await),
        "forbidden"
    );
    for peer in [&viewer, &driver, &manager] {
        let status = call(&f.rpc, peer, "verifyPr.status", json!({ "runId": run_id }))
            .await
            .expect("permitted role should read verify status");
        assert_eq!(status["runId"], run_id);

        let listed = call(&f.rpc, peer, "verifyPr.list", json!({ "prNumber": 55 }))
            .await
            .expect("permitted role should list verify runs");
        let runs = listed["runs"].as_array().unwrap();
        assert!(runs.iter().any(|item| item["runId"] == run_id));
    }

    // 4. cancel: unlisted, Viewer, and ordinary Driver are forbidden; Manager succeeds.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &unlisted,
                "verifyPr.cancel",
                json!({ "clientRequestId": "vp-can-none-1", "runId": run_id })
            )
            .await
        ),
        "forbidden"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &viewer,
                "verifyPr.cancel",
                json!({ "clientRequestId": "vp-can-view-1", "runId": run_id })
            )
            .await
        ),
        "forbidden"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &driver,
                "verifyPr.cancel",
                json!({ "clientRequestId": "vp-can-drv-1", "runId": run_id })
            )
            .await
        ),
        "forbidden"
    );

    let cancelled = call(
        &f.rpc,
        &manager,
        "verifyPr.cancel",
        json!({ "clientRequestId": "vp-can-mgr-0", "runId": run_id }),
    )
    .await
    .expect("manager should cancel verify run");
    assert_eq!(cancelled["runId"], run_id);

    let mgr_run = call(&f.rpc, &manager, "verifyPr.run", run_params("vp-run-mgr-1"))
        .await
        .expect("manager should start verify run");
    let mgr_run_id = mgr_run["runId"].as_str().unwrap().to_string();
    let mgr_cancel = call(
        &f.rpc,
        &manager,
        "verifyPr.cancel",
        json!({ "clientRequestId": "vp-can-mgr-1", "runId": mgr_run_id }),
    )
    .await
    .expect("manager should cancel verify run");
    assert_eq!(mgr_cancel["runId"], mgr_run_id);

    // 5. Cross-workspace run isolation: a run belonging to other_root is hidden.
    let foreign_run = f
        .verify_coordinator
        .start_run(crate::verify_pr::VerifyPrRequest {
            repo_slug: "acme/foreign".into(),
            pr_number: 99,
            branch: "feat/foreign".into(),
            head_sha: "1234567890abcdef".into(),
            workspace_dir: f.other_root.to_string_lossy().into_owned(),
            target_runtime: crate::verify_pr::VerifyTargetRuntime::LocalHost,
            checklist: vec![],
            record_video: false,
            attach_to_pr: false,
            vm_id: None,
            github_host: None,
        })
        .unwrap();
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "verifyPr.status",
                json!({ "runId": foreign_run.run_id })
            )
            .await
        ),
        "not_found"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "verifyPr.cancel",
                json!({ "clientRequestId": "vp-foreign-can-1", "runId": foreign_run.run_id })
            )
            .await
        ),
        "not_found"
    );
    let listed_all = call(&f.rpc, &manager, "verifyPr.list", json!({}))
        .await
        .unwrap();
    assert!(!listed_all["runs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["runId"] == foreign_run.run_id));
}

#[tokio::test(flavor = "multi_thread")]
async fn automation_pending_reviews_enforces_manager_only_decisions_and_optimistic_concurrency() {
    let f = parity_fixture(0);
    install_standard_roles(&f.rpc);
    let caps = &[AUTOMATION_REVIEWS];

    seed_automation_and_pending_review(
        "auto-owned-1",
        "PR Security Guard",
        &f.root,
        "pr:19",
        "ver-1",
    );
    seed_automation_and_pending_review(
        "auto-owned-2",
        "PR Triage Guard",
        &f.root,
        "pr:20",
        "ver-a",
    );
    seed_automation_and_pending_review(
        "auto-foreign-1",
        "Other Workspace Guard",
        &f.other_root,
        "pr:99",
        "ver-x",
    );

    let (unlisted, _) =
        hello_peer(&f.rpc, "ar-none", Authority::Participate, Some("stranger"), caps).await;
    let (viewer, _) =
        hello_peer(&f.rpc, "ar-view", Authority::Participate, Some("vw-1"), caps).await;
    let (driver, _) =
        hello_peer(&f.rpc, "ar-drv", Authority::Participate, Some("drv-1"), caps).await;
    let (mgr_participate, _) =
        hello_peer(&f.rpc, "ar-mgr-part", Authority::Participate, Some("mgr-1"), caps).await;
    let (manager, _) =
        hello_peer(&f.rpc, "ar-mgr", Authority::Manage, Some("mgr-1"), caps).await;

    // 1. list: unlisted forbidden; Viewer, Driver, Manager succeed for owned automations only.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &unlisted,
                "automations.pendingReviews.list",
                json!({ "automationId": "auto-owned-1" })
            )
            .await
        ),
        "forbidden"
    );
    for peer in [&viewer, &driver, &manager] {
        let res = call(
            &f.rpc,
            peer,
            "automations.pendingReviews.list",
            json!({ "automationId": "auto-owned-1" }),
        )
        .await
        .expect("permitted role should list pending reviews");
        let reviews = res["reviews"].as_array().unwrap();
        assert_eq!(reviews.len(), 1);
        assert_eq!(reviews[0]["reviewId"], "pr:19");
        assert_eq!(reviews[0]["version"], "ver-1");
    }

    // Foreign automation is hidden with not_found, and unfiltered list omits foreign reviews.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "automations.pendingReviews.list",
                json!({ "automationId": "auto-foreign-1" })
            )
            .await
        ),
        "not_found"
    );
    let all_owned = call(&f.rpc, &manager, "automations.pendingReviews.list", json!({}))
        .await
        .unwrap();
    let items = all_owned["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(items
        .iter()
        .all(|item| item["automationId"] != "auto-foreign-1"));

    // 2. approve & reject: ONLY Manage-authority Manager may decide.
    //    Unlisted, Viewer, Driver (even with canApprove: true), and Participate-attachment Manager are ALL forbidden.
    for (idx, peer) in [&unlisted, &viewer, &driver, &mgr_participate]
        .iter()
        .enumerate()
    {
        assert_eq!(
            err_code(
                call(
                    &f.rpc,
                    peer,
                    "automations.pendingReviews.approve",
                    json!({
                        "clientRequestId": format!("ar-app-deny-{idx:04}"),
                        "automationId": "auto-owned-1",
                        "reviewId": "pr:19",
                        "expectedVersion": "ver-1"
                    })
                )
                .await
            ),
            "forbidden"
        );
        assert_eq!(
            err_code(
                call(
                    &f.rpc,
                    peer,
                    "automations.pendingReviews.reject",
                    json!({
                        "clientRequestId": format!("ar-rej-deny-{idx:04}"),
                        "automationId": "auto-owned-2",
                        "reviewId": "pr:20",
                        "expectedVersion": "ver-a"
                    })
                )
                .await
            ),
            "forbidden"
        );
    }

    // 3. Optimistic concurrency: stale expectedVersion returns `conflict` and leaves item untouched.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "automations.pendingReviews.approve",
                json!({
                    "clientRequestId": "ar-app-stale-001",
                    "automationId": "auto-owned-1",
                    "reviewId": "pr:19",
                    "expectedVersion": "ver-stale"
                })
            )
            .await
        ),
        "conflict"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "automations.pendingReviews.reject",
                json!({
                    "clientRequestId": "ar-rej-stale-001",
                    "automationId": "auto-owned-2",
                    "reviewId": "pr:20",
                    "expectedVersion": "ver-stale"
                })
            )
            .await
        ),
        "conflict"
    );

    // 4. Matching expectedVersion succeeds for Manager and replays idempotently.
    let approved = call(
        &f.rpc,
        &manager,
        "automations.pendingReviews.approve",
        json!({
            "clientRequestId": "ar-app-ok-0001",
            "automationId": "auto-owned-1",
            "reviewId": "pr:19",
            "expectedVersion": "ver-1"
        }),
    )
    .await
    .expect("manager should approve matching version");
    assert_eq!(approved["review"]["approved"], true);
    assert_eq!(approved["review"]["version"], "ver-1");

    let approved_replay = call(
        &f.rpc,
        &manager,
        "automations.pendingReviews.approve",
        json!({
            "clientRequestId": "ar-app-ok-0001",
            "automationId": "auto-owned-1",
            "reviewId": "pr:19",
            "expectedVersion": "ver-1"
        }),
    )
    .await
    .unwrap();
    assert_eq!(approved_replay["review"]["approved"], true);

    let rejected = call(
        &f.rpc,
        &manager,
        "automations.pendingReviews.reject",
        json!({
            "clientRequestId": "ar-rej-ok-0001",
            "automationId": "auto-owned-2",
            "reviewId": "pr:20",
            "expectedVersion": "ver-a"
        }),
    )
    .await
    .expect("manager should reject matching version");
    assert_eq!(rejected["rejected"], true);

    // Foreign automation cannot be approved or rejected even by Manager.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "automations.pendingReviews.approve",
                json!({
                    "clientRequestId": "ar-foreign-app-1",
                    "automationId": "auto-foreign-1",
                    "reviewId": "pr:99",
                    "expectedVersion": "ver-x"
                })
            )
            .await
        ),
        "not_found"
    );

    // 5. Demoted manager loses Manage authority immediately.
    f.rpc.set_collaboration(Some(Members {
        v: 1,
        members: vec![Member {
            user_id: "mgr-1".into(),
            role: Role::Driver,
            can_approve: true,
        }],
    }));
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "automations.pendingReviews.approve",
                json!({
                    "clientRequestId": "ar-demoted-0001",
                    "automationId": "auto-owned-1",
                    "reviewId": "pr:19",
                    "expectedVersion": "ver-1"
                })
            )
            .await
        ),
        "forbidden"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn machine_mode_scopes_parity_rpcs_and_swarm_sticky_by_project() {
    let home = crate::store::temp_home();
    let dir = tempfile::tempdir().unwrap();
    let base = crate::paths::canonicalize(dir.path()).unwrap();
    let proj_a = base.join("proj-a");
    std::fs::create_dir_all(&proj_a).unwrap();
    init_git_repo(&proj_a);

    crate::store::projects::add(proj_a.to_string_lossy().as_ref()).unwrap();
    let project_id = machine::project_id(proj_a.to_string_lossy().as_ref());

    let sink = Arc::new(BroadcastSink::new(128));
    let event_sink: Arc<dyn EventSink> = sink;
    let terminals = Arc::new(Terminals::new());
    let rpc = WorkspaceRpc::machine(
        machine::Identity {
            machine_id: "m-parity-1".into(),
            has_window: false,
        },
        1,
        event_sink,
        terminals.clone(),
        None,
    )
    .unwrap();

    let (peer, _) = hello_peer(
        &rpc,
        "paired-dev",
        Authority::Manage,
        Some("owner"),
        &[machine::MACHINE, SEMANTIC_REVIEW, VERIFY_PR, SWARM],
    )
    .await;

    // Missing projectId fails closed on machine mode for repo-backed calls.
    assert_eq!(
        err_code(call(&rpc, &peer, "semanticReview.analyze", json!({})).await),
        "invalid_params"
    );
    assert_eq!(
        err_code(call(&rpc, &peer, "verifyPr.suggest", json!({})).await),
        "invalid_params"
    );

    // Valid projectId resolves and analyzes the paired machine project.
    let report = call(
        &rpc,
        &peer,
        "semanticReview.analyze",
        json!({ "projectId": project_id }),
    )
    .await
    .expect("machine mode should analyze named project");
    assert_eq!(report["summary"]["totalFiles"], 1);

    let suggested = call(
        &rpc,
        &peer,
        "verifyPr.suggest",
        json!({ "projectId": project_id }),
    )
    .await
    .expect("machine mode should suggest verify plan for named project");
    assert_eq!(
        PathBuf::from(suggested["workspaceDir"].as_str().unwrap()),
        proj_a
    );

    terminals.kill_all();
    drop(home);
}
