//! Comprehensive deterministic unit tests for the Verify & Record PR engine.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Result};
use tempfile::TempDir;

#[cfg(unix)]
use super::plan::VerifyRuntimeAvailability;
use super::plan::{
    suggest_verification_plan, validate_and_resolve_plan, validate_vm_id, BrowserFlowAction,
    BrowserFlowSpec, HttpHealthCheckSpec, ShellCommandSpec, VerifyPrRequest,
    VerifyStepKind, VerifyStepSpec, VerifyTargetRuntime, VisualAssertSpec,
};
use super::recorder::{
    minimal_valid_png_bytes, prune_old_runs, prune_old_runs_preserving, FrameFormat,
    WalkthroughMode, WalkthroughRecorder,
};
use super::report::{
    publish_idempotent_pr_comment_with, render_pr_verification_markdown, PrCommentPublication,
    PublishCommentRequest, PR_COMMENT_MARKER,
};
#[cfg(unix)]
use super::runner::{
    build_env_command_args, build_guest_wrapper_invocation, parse_guest_exit_sentinel,
    GuestCommandOutput, GuestExecRequest, LocalAndVmVerifyBackend,
    GUEST_KILL_PGID_SCRIPT,
};
use super::runner::{
    bounded_redacted_tail, find_managed_cloud_ssh_configs, posix_shell_quote, redact_secrets,
    CapturedFramePayload, CheckoutOutcome, GuestCommandTransport, GuestVmSession, PinnedSshConfig,
    RuntimeProvisionHandle, StepExecutionOutcome, TerminalXGuestTransport, VerifyBackendContext,
    VerifyExecutionBackend, VerifyPrCoordinator, VerifyPrRunState, VerifyStepStatus,
};

fn sample_request(workspace_dir: &Path) -> VerifyPrRequest {
    VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 42,
        branch: "feat/verify-pr-engine".to_string(),
        head_sha: "abcdef1234567890abcdef1234567890abcdef12".to_string(),
        workspace_dir: workspace_dir.display().to_string(),
        target_runtime: VerifyTargetRuntime::CloudVm,
        checklist: vec![
            VerifyStepSpec {
                id: "typecheck".to_string(),
                label: "TypeScript typecheck".to_string(),
                kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                    command: "pnpm".to_string(),
                    args: vec!["run".to_string(), "typecheck".to_string()],
                    cwd_relative: None,
                    timeout_secs: 120,
                    expected_exit_code: 0,
                    capture_frame_after: true,
                }),
            },
            VerifyStepSpec {
                id: "dev-health".to_string(),
                label: "Dev server health".to_string(),
                kind: VerifyStepKind::HttpHealthCheck(HttpHealthCheckSpec {
                    url: "http://127.0.0.1:5173".to_string(),
                    expected_status_min: 200,
                    expected_status_max: 299,
                    timeout_secs: 30,
                    poll_interval_ms: 250,
                }),
            },
            VerifyStepSpec {
                id: "smoke-flow".to_string(),
                label: "Smoke browser flow".to_string(),
                kind: VerifyStepKind::BrowserFlow(BrowserFlowSpec {
                    url: "http://127.0.0.1:5173".to_string(),
                    actions: vec![
                        BrowserFlowAction::AssertText {
                            text: "Dashboard".to_string(),
                            selector: Some("main".to_string()),
                        },
                        BrowserFlowAction::Click {
                            selector: "button[data-testid='open']".to_string(),
                        },
                        BrowserFlowAction::CaptureScreenshot {
                            label: "after-open-click".to_string(),
                        },
                    ],
                    timeout_secs: 60,
                    capture_screenshot: true,
                    rehearse_before_record: false,
                    narration_caption: None,
                }),
            },
            VerifyStepSpec {
                id: "desktop-visual".to_string(),
                label: "Desktop visual snapshot".to_string(),
                kind: VerifyStepKind::VisualAssert(VisualAssertSpec {
                    url: "http://127.0.0.1:5173".to_string(),
                    viewport_width: 1440,
                    viewport_height: 900,
                    full_page: false,
                    snapshot_label: "desktop-hero".to_string(),
                    timeout_secs: 30,
                }),
            },
        ],
        record_video: true,
        attach_to_pr: true,
        vm_id: Some("vm-cloud-01".to_string()),
        github_host: Some("github.com".to_string()),
    }
}

struct MockVerifyBackend {
    fail_shell_with_secret: bool,
    fail_provision: bool,
    sleep_shell_ms: u64,
    on_shell_enter: Option<Mutex<Option<mpsc::SyncSender<()>>>>,
    ffmpeg_path: Option<PathBuf>,
    published_comments: Mutex<Vec<PublishCommentRequest>>,
    cleanup_count: AtomicUsize,
}

impl Default for MockVerifyBackend {
    fn default() -> Self {
        Self {
            fail_shell_with_secret: false,
            fail_provision: false,
            sleep_shell_ms: 0,
            on_shell_enter: None,
            ffmpeg_path: None,
            published_comments: Mutex::new(Vec::new()),
            cleanup_count: AtomicUsize::new(0),
        }
    }
}

impl VerifyExecutionBackend for MockVerifyBackend {
    fn provision_runtime(
        &self,
        ctx: &VerifyBackendContext,
        _cancel: &AtomicBool,
    ) -> Result<RuntimeProvisionHandle> {
        if self.fail_provision {
            bail!("Simulated VM capacity error with token ghp_0123456789abcdefghijklmnopqrstuvwxyz");
        }
        Ok(RuntimeProvisionHandle {
            runtime: ctx.plan.request.target_runtime,
            runtime_id: ctx
                .plan
                .request
                .vm_id
                .clone()
                .unwrap_or_else(|| "mock-vm-1".to_string()),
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
            boot_frame: Some(CapturedFramePayload {
                label: "branch-ready".to_string(),
                bytes: minimal_valid_png_bytes().to_vec(),
                format: FrameFormat::Png,
            }),
        })
    }

    fn run_shell_step(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        step: &ShellCommandSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if let Some(gate) = &self.on_shell_enter {
            if let Some(tx) = gate.lock().unwrap().take() {
                let _ = tx.send(());
            }
        }
        if self.sleep_shell_ms > 0 {
            let steps = (self.sleep_shell_ms / 10).max(1);
            for _ in 0..steps {
                if cancel.load(Ordering::SeqCst) {
                    bail!("cancelled in mock shell");
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        if self.fail_shell_with_secret {
            return Ok(StepExecutionOutcome {
                passed: false,
                exit_code: Some(1),
                http_status: None,
                stdout: "Running tests...\nAPI_KEY=supersecretvalue12345\nAuthorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig".to_string(),
                stderr: "fatal: could not read from https://alice:hunter2@github.com/org/repo.git with github_pat_11ABCDEFG0123456789_secret".to_string(),
                frames: Vec::new(),
                error: Some("Typecheck failed with token ghp_0123456789abcdefghijklmnopqrstuvwxyz".to_string()),
            });
        }
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: Some(step.expected_exit_code),
            http_status: None,
            stdout: format!("{} {:?} succeeded", step.command, step.args),
            stderr: String::new(),
            frames: if step.capture_frame_after {
                vec![CapturedFramePayload {
                    label: "shell-passed".to_string(),
                    bytes: minimal_valid_png_bytes().to_vec(),
                    format: FrameFormat::Png,
                }]
            } else {
                Vec::new()
            },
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
        _step: &BrowserFlowSpec,
        _cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
            stdout: "Flow assertions passed".to_string(),
            stderr: String::new(),
            frames: vec![CapturedFramePayload {
                label: "after-open-click".to_string(),
                bytes: minimal_valid_png_bytes().to_vec(),
                format: FrameFormat::Png,
            }],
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
        self.published_comments
            .lock()
            .unwrap()
            .push(req.clone());
        Ok(PrCommentPublication {
            comment_id: 9001,
            url: format!(
                "https://{}/{}/pull/{}#issuecomment-9001",
                req.github_host, req.repo_slug, req.pr_number
            ),
            updated_existing: false,
            published_at: "2026-12-21T08:00:00Z".to_string(),
        })
    }

    fn ffmpeg_binary(&self) -> Option<PathBuf> {
        self.ffmpeg_path.clone()
    }

    fn cleanup_runtime(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
    ) -> Result<()> {
        self.cleanup_count.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[test]
fn auto_infers_node_and_rust_verification_checklist_from_workspace() {
    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join("pnpm-lock.yaml"), "lockfileVersion: 9.0\n").unwrap();
    fs::write(
        dir.path().join("package.json"),
        r#"{
            "name": "demo-web",
            "scripts": {
                "typecheck": "tsc --noEmit",
                "test": "vitest run",
                "build": "vite build",
                "dev": "vite --port 5179"
            },
            "devDependencies": { "vite": "^6.0.0" }
        }"#,
    )
    .unwrap();
    fs::create_dir_all(dir.path().join("src-tauri")).unwrap();
    fs::write(
        dir.path().join("src-tauri/Cargo.toml"),
        "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n",
    )
    .unwrap();

    let suggested = suggest_verification_plan(dir.path(), VerifyTargetRuntime::LocalHost);
    assert!(suggested.detected_ecosystems.contains(&"node:pnpm".to_string()));
    assert!(suggested.detected_ecosystems.contains(&"rust:cargo".to_string()));
    let dev_hint = suggested.dev_server_hint.expect("dev server hint");
    assert_eq!(dev_hint.url, "http://127.0.0.1:5179");
    assert_eq!(dev_hint.command, "pnpm");

    let ids: Vec<&str> = suggested.checklist.iter().map(|s| s.id.as_str()).collect();
    assert!(ids.contains(&"node-typecheck"));
    assert!(ids.contains(&"node-tests"));
    assert!(ids.contains(&"node-build"));
    assert!(ids.contains(&"rust-cargo-check"));
    assert!(ids.contains(&"rust-cargo-test"));
    // Unowned localhost dev-server probes must NOT be auto-emitted.
    assert!(!ids.contains(&"web-healthcheck"));
    assert!(!ids.contains(&"web-smoke-flow"));
    assert!(!ids.contains(&"web-visual-desktop"));
}

#[test]
fn rejects_invalid_request_inputs_and_unbounded_timeouts() {
    let dir = TempDir::new().unwrap();
    let base = sample_request(dir.path());

    // Invalid repo slug
    let mut bad_repo = base.clone();
    bad_repo.repo_slug = "../evil".to_string();
    assert!(validate_and_resolve_plan(&bad_repo).is_err());

    // Zero PR number
    let mut zero_pr = base.clone();
    zero_pr.pr_number = 0;
    assert!(validate_and_resolve_plan(&zero_pr).is_err());

    // Control characters in branch
    let mut bad_branch = base.clone();
    bad_branch.branch = "feat/ok\nrm -rf /".to_string();
    assert!(validate_and_resolve_plan(&bad_branch).is_err());

    // Invalid SHA
    let mut bad_sha = base.clone();
    bad_sha.head_sha = "not-a-hex-sha!".to_string();
    assert!(validate_and_resolve_plan(&bad_sha).is_err());

    // Unbounded timeout on shell step
    let mut unbounded = base.clone();
    if let VerifyStepKind::ShellCommand(ref mut s) = unbounded.checklist[0].kind {
        s.timeout_secs = 99_999;
    }
    assert!(validate_and_resolve_plan(&unbounded).is_err());

    // Credentialed URL in health check
    let mut cred_url = base.clone();
    if let VerifyStepKind::HttpHealthCheck(ref mut h) = cred_url.checklist[1].kind {
        h.url = "http://user:pass@127.0.0.1:5173".to_string();
    }
    assert!(validate_and_resolve_plan(&cred_url).is_err());

    // Non-loopback / SSRF targets must be rejected across HTTP, browser, and visual checks
    for forbidden in [
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1:8080/health",
        "http://172.16.0.1:3000",
        "http://192.168.1.10:5173",
        "http://0.0.0.0:5173",
        "http://[::ffff:169.254.169.254]/",
        "https://example.com/",
    ] {
        let mut ssrf_req = base.clone();
        if let VerifyStepKind::HttpHealthCheck(ref mut h) = ssrf_req.checklist[1].kind {
            h.url = forbidden.to_string();
        }
        assert!(
            validate_and_resolve_plan(&ssrf_req).is_err(),
            "expected SSRF URL {forbidden} to be rejected"
        );
    }

    // Loopback targets (localhost, 127.0.0.1, [::1]) are accepted
    for allowed in [
        "http://localhost:5173/health",
        "http://127.0.0.1:5173/health",
        "http://[::1]:5173/health",
    ] {
        let mut ok_req = base.clone();
        if let VerifyStepKind::HttpHealthCheck(ref mut h) = ok_req.checklist[1].kind {
            h.url = allowed.to_string();
        }
        assert!(
            validate_and_resolve_plan(&ok_req).is_ok(),
            "expected loopback URL {allowed} to be accepted"
        );
    }

    // Parent traversal in cwd_relative
    let mut traversal = base.clone();
    if let VerifyStepKind::ShellCommand(ref mut s) = traversal.checklist[0].kind {
        s.cwd_relative = Some("../../etc".to_string());
    }
    assert!(validate_and_resolve_plan(&traversal).is_err());

    // Duplicate step IDs
    let mut dup_ids = base;
    dup_ids.checklist[1].id = dup_ids.checklist[0].id.clone();
    assert!(validate_and_resolve_plan(&dup_ids).is_err());
}

#[test]
fn runs_end_to_end_state_machine_to_passed_with_storyboard_fallback_and_pr_comment() {
    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let backend = Arc::new(MockVerifyBackend::default());
    let coord = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), backend.clone());

    let req = sample_request(workspace.path());
    let record = coord.execute_run_sync(req).unwrap();

    assert_eq!(record.state, VerifyPrRunState::Passed);
    assert!(record.error.is_none());
    assert_eq!(backend.cleanup_count.load(Ordering::SeqCst), 1);

    let visited: Vec<VerifyPrRunState> = record.state_history.iter().map(|t| t.state).collect();
    assert_eq!(
        visited,
        vec![
            VerifyPrRunState::Queued,
            VerifyPrRunState::ProvisioningVm,
            VerifyPrRunState::BootingBranch,
            VerifyPrRunState::RunningChecklist,
            VerifyPrRunState::RecordingWalkthrough,
            VerifyPrRunState::PublishingReport,
            VerifyPrRunState::Passed,
        ]
    );

    assert_eq!(record.steps.len(), 4);
    assert!(record
        .steps
        .iter()
        .all(|s| s.status == VerifyStepStatus::Passed));

    // Walkthrough fell back cleanly to storyboard when ffmpeg is absent.
    let wt = record.walkthrough.as_ref().expect("walkthrough artifact");
    assert_eq!(wt.mode, WalkthroughMode::StoryboardFallback);
    assert_eq!(wt.frames.len(), 4);
    assert!(Path::new(wt.storyboard_path.as_deref().unwrap()).is_file());
    assert!(Path::new(wt.contact_sheet_path.as_deref().unwrap()).is_file());

    // Published PR comment contains marker, badge, zero private paths.
    let published = backend.published_comments.lock().unwrap();
    assert_eq!(published.len(), 1);
    let md = &published[0].body;
    assert!(md.starts_with(PR_COMMENT_MARKER));
    assert!(md.contains("**PASS**"));
    assert!(md.contains("Cloud VM"));
    assert!(md.contains("abcdef1"));
    assert!(!md.contains(&runs_root.path().display().to_string()));
    assert!(!md.contains(&workspace.path().display().to_string()));

    let comment = record.pr_comment.as_ref().expect("pr comment publication");
    assert_eq!(comment.comment_id, 9001);
}

#[test]
fn redacts_secrets_in_failed_step_logs_and_rendered_markdown() {
    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let backend = Arc::new(MockVerifyBackend {
        fail_shell_with_secret: true,
        ..Default::default()
    });
    let coord = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), backend);

    let mut req = sample_request(workspace.path());
    req.attach_to_pr = false;
    let record = coord.execute_run_sync(req).unwrap();

    assert_eq!(record.state, VerifyPrRunState::Failed);
    let shell_step = &record.steps[0];
    assert_eq!(shell_step.status, VerifyStepStatus::Failed);
    assert!(!shell_step.stdout_tail.contains("supersecretvalue12345"));
    assert!(!shell_step.stdout_tail.contains("eyJhbGci"));
    assert!(!shell_step.stderr_tail.contains("hunter2"));
    assert!(!shell_step.stderr_tail.contains("github_pat_11ABCDEFG"));
    assert!(!shell_step
        .error
        .as_deref()
        .unwrap_or("")
        .contains("ghp_0123456789"));

    let md = render_pr_verification_markdown(&record);
    assert!(md.contains("**FAIL**"));
    assert!(md.contains("<details>"));
    assert!(md.contains("Exit code"));
    // Raw stdout/stderr tails must NEVER be published into public PR comments.
    assert!(!md.contains("Running tests..."));
    assert!(!md.contains("fatal: could not read"));
    assert!(!md.contains("supersecretvalue12345"));
    assert!(!md.contains("hunter2"));
    assert!(!md.contains("github_pat_11ABCDEFG"));
    assert!(!md.contains("ghp_0123456789"));
}

#[test]
fn cancels_in_flight_run_and_cleans_up_runtime() {
    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let backend = Arc::new(MockVerifyBackend {
        sleep_shell_ms: 2_000,
        on_shell_enter: Some(Mutex::new(Some(entered_tx))),
        ..Default::default()
    });
    let coord = Arc::new(VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        backend.clone(),
    ));

    let mut req = sample_request(workspace.path());
    req.attach_to_pr = false;
    let queued = coord.start_run(req).unwrap();

    // Wait deterministically for the shell step to start before cancelling.
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker entered shell step");
    let _ = coord.cancel_run(&queued.run_id).unwrap();

    // Wait for worker thread to finish cleanup and publish terminal Cancelled state.
    let mut final_record = coord.get_run(&queued.run_id).unwrap();
    for _ in 0..100 {
        final_record = coord.get_run(&queued.run_id).unwrap();
        if final_record.state.is_terminal() {
            // Terminal Cancelled MUST only be published AFTER cleanup_runtime completes.
            assert!(backend.cleanup_count.load(Ordering::SeqCst) >= 1);
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(final_record.state, VerifyPrRunState::Cancelled);
    assert!(backend.cleanup_count.load(Ordering::SeqCst) >= 1);
}

#[test]
fn idempotent_pr_comment_creates_when_absent_and_patches_when_marker_exists() {
    let body = format!("{PR_COMMENT_MARKER}\n## TerminalX PR Verification: **PASS**\n");
    let req = PublishCommentRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 123,
        github_host: "github.com".to_string(),
        body: body.clone(),
    };

    // Case 1: unrelated author quoting marker + own comment mentioning marker mid-body -> POST new comment
    let mut calls = Vec::new();
    let created = publish_idempotent_pr_comment_with(&req, |args, stdin| {
        calls.push((
            args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            stdin.is_some(),
        ));
        if args.contains(&"user") {
            Ok("octocat\n".to_string())
        } else if args.contains(&"--paginate") {
            Ok(format!(
                r#"[{{"id": 55, "user": {{"login": "other-user"}}, "body": "{PR_COMMENT_MARKER}\nspoofed"}},{{"id": 56, "user": {{"login": "octocat"}}, "body": "discussing {PR_COMMENT_MARKER} mid-body"}}]"#
            ))
        } else {
            Ok(r#"{"id": 77, "html_url": "https://github.com/terminalx-ai/terminalx/pull/123#issuecomment-77"}"#.to_string())
        }
    })
    .unwrap();
    assert!(!created.updated_existing);
    assert_eq!(created.comment_id, 77);
    assert!(calls[1].0.contains(&"--paginate".to_string()));
    assert!(calls[2].0.contains(&"POST".to_string()));
    assert!(calls[2].1);

    // Case 2: multi-page --paginate output has viewer's own marker-prefixed comment on page 2 -> PATCH it
    let mut patch_calls = Vec::new();
    let updated = publish_idempotent_pr_comment_with(&req, |args, stdin| {
        patch_calls.push((
            args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            stdin.is_some(),
        ));
        if args.contains(&"user") {
            Ok("octocat\n".to_string())
        } else if args.contains(&"--paginate") {
            Ok(format!(
                r#"[{{"id": 10, "user": {{"login": "reviewer"}}, "body": "LGTM"}}][{{"id": 77, "user": {{"login": "OctoCat"}}, "body": "{PR_COMMENT_MARKER}\nold report"}}]"#
            ))
        } else {
            Ok(r#"{"id": 77, "html_url": "https://github.com/terminalx-ai/terminalx/pull/123#issuecomment-77"}"#.to_string())
        }
    })
    .unwrap();
    assert!(updated.updated_existing);
    assert_eq!(updated.comment_id, 77);
    assert!(patch_calls[2].0.contains(&"PATCH".to_string()));
    assert!(patch_calls[2]
        .0
        .iter()
        .any(|a| a.ends_with("issues/comments/77")));
}

#[test]
fn recorder_creates_private_dir_assembles_fake_ffmpeg_video_and_prunes_old_runs() {
    let runs_root = TempDir::new().unwrap();

    // Create 4 old runs and verify retention pruning keeps newest 2.
    for i in 1..=4 {
        let mut rec = WalkthroughRecorder::new(runs_root.path(), &format!("run-0{i}")).unwrap();
        rec.record_frame(
            "Milestone",
            "frame",
            minimal_valid_png_bytes(),
            FrameFormat::Png,
            None,
            "2026-12-21T08:00:00Z",
        )
        .unwrap();
        let _ = rec.finalize(false, None).unwrap();
        std::thread::sleep(Duration::from_millis(15));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(runs_root.path().join("run-01"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
    }

    let removed = prune_old_runs(runs_root.path(), 2).unwrap();
    assert_eq!(removed, 2);

    // Verify ffmpeg path invocation produces Video mode cleanly using a mock executable on Unix.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let fake_bin = runs_root.path().join("fake-ffmpeg.sh");
        fs::write(
            &fake_bin,
            "#!/bin/sh\nprintf 'FTYPMP4MOCK' > walkthrough.mp4\nexit 0\n",
        )
        .unwrap();
        fs::set_permissions(&fake_bin, fs::Permissions::from_mode(0o700)).unwrap();

        let mut rec = WalkthroughRecorder::new(runs_root.path(), "run-video").unwrap();
        rec.record_frame(
            "Step 1",
            "Home Page",
            minimal_valid_png_bytes(),
            FrameFormat::Png,
            Some("step-1"),
            "2026-12-21T08:01:00Z",
        )
        .unwrap();
        let artifact = rec.finalize(true, Some(&fake_bin)).unwrap();
        assert_eq!(artifact.mode, WalkthroughMode::Video);
        assert_eq!(artifact.video_mime.as_deref(), Some("video/mp4"));
        assert!(Path::new(artifact.video_path.as_deref().unwrap()).is_file());
    }
}

#[test]
fn bounded_redacted_tail_respects_utf8_boundaries_and_scrubs_secrets() {
    let raw = "prefix 🔥🔥🔥 TOKEN=secret1234567890 suffix ✅";
    let (tail, truncated) = bounded_redacted_tail(raw, 28);
    assert!(truncated);
    assert!(!tail.contains("secret1234567890"));
    assert!(tail.ends_with("suffix ✅"));

    let cleaned = redact_secrets("Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890");
    assert!(!cleaned.contains("abcdef1234567890"));
    assert!(cleaned.contains("[REDACTED]"));

    // Quoted assignments and JSON key-value pairs are fully redacted.
    let quoted = redact_secrets(
        r#"PASSWORD="correct horse battery" TOKEN='my secret val' {"password": "correct horse", "token": "tok_999", "secret": "s3cr3t", "api_key": "k_123", "authorization": "Bearer abc def"}"#,
    );
    assert!(!quoted.contains("correct horse"));
    assert!(!quoted.contains("my secret val"));
    assert!(!quoted.contains("tok_999"));
    assert!(!quoted.contains("s3cr3t"));
    assert!(!quoted.contains("k_123"));
    assert!(!quoted.contains("abc def"));
}

#[test]
fn prune_old_runs_preserving_never_deletes_active_run_dirs() {
    let runs_root = TempDir::new().unwrap();
    for name in ["run-active-oldest", "run-done-1", "run-done-2"] {
        let mut rec = WalkthroughRecorder::new(runs_root.path(), name).unwrap();
        rec.record_frame(
            "Step",
            "frame",
            minimal_valid_png_bytes(),
            FrameFormat::Png,
            None,
            "2026-12-21T08:00:00Z",
        )
        .unwrap();
        let _ = rec.finalize(false, None).unwrap();
        std::thread::sleep(Duration::from_millis(15));
    }

    let mut active = HashSet::new();
    active.insert("run-active-oldest".to_string());

    let removed = prune_old_runs_preserving(runs_root.path(), 2, &active).unwrap();
    assert_eq!(removed, 1);
    assert!(runs_root.path().join("run-active-oldest").is_dir());
    assert!(!runs_root.path().join("run-done-1").exists());
    assert!(runs_root.path().join("run-done-2").is_dir());
}

#[cfg(unix)]
#[test]
fn ffmpeg_large_stderr_output_does_not_deadlock() {
    use std::os::unix::fs::PermissionsExt;

    let runs_root = TempDir::new().unwrap();
    let noisy_bin = runs_root.path().join("noisy-ffmpeg.sh");
    fs::write(
        &noisy_bin,
        "#!/bin/sh\nawk 'BEGIN { for (i=0; i<4000; i++) print \"stderr line 0123456789012345678901234567890123456789\" }' >&2\nprintf 'FTYPMP4MOCK' > walkthrough.mp4\nexit 0\n",
    )
    .unwrap();
    fs::set_permissions(&noisy_bin, fs::Permissions::from_mode(0o700)).unwrap();

    let mut rec = WalkthroughRecorder::new(runs_root.path(), "run-noisy-ffmpeg").unwrap();
    rec.record_frame(
        "Step 1",
        "Home",
        minimal_valid_png_bytes(),
        FrameFormat::Png,
        None,
        "2026-12-21T08:00:00Z",
    )
    .unwrap();
    let artifact = rec.finalize(true, Some(&noisy_bin)).unwrap();
    assert_eq!(artifact.mode, WalkthroughMode::Video);
}

#[test]
fn request_json_round_trip_matches_frontend_camel_case_contract() {
    let dir = TempDir::new().unwrap();
    let req = sample_request(dir.path());
    let json = serde_json::to_string(&req).unwrap();
    assert!(json.contains("\"repoSlug\""));
    assert!(json.contains("\"targetRuntime\":\"cloudVm\""));
    assert!(json.contains("\"type\":\"shellCommand\""));
    assert!(json.contains("\"type\":\"httpHealthCheck\""));
    assert!(json.contains("\"type\":\"browserFlow\""));
    assert!(json.contains("\"type\":\"visualAssert\""));
    assert!(json.contains("\"snapshotLabel\":\"desktop-hero\""));

    let decoded: VerifyPrRequest = serde_json::from_str(&json).unwrap();
    assert_eq!(decoded, req);
}

#[test]
fn provisioning_failure_redacts_error_and_list_runs_filters_by_repo_and_pr() {
    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let backend = Arc::new(MockVerifyBackend {
        fail_provision: true,
        ..Default::default()
    });
    let coord = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), backend);

    let mut req1 = sample_request(workspace.path());
    req1.attach_to_pr = false;
    let rec1 = coord.execute_run_sync(req1).unwrap();
    assert_eq!(rec1.state, VerifyPrRunState::Failed);
    assert!(!rec1
        .error
        .as_deref()
        .unwrap_or("")
        .contains("ghp_0123456789"));

    let mut req2 = sample_request(workspace.path());
    req2.repo_slug = "other-org/other-repo".to_string();
    req2.pr_number = 99;
    req2.attach_to_pr = false;
    let _rec2 = coord.execute_run_sync(req2).unwrap();

    let listed = coord.list_runs(None, None);
    assert_eq!(listed.len(), 2);
    let listed_json = serde_json::to_string(&listed).unwrap();
    assert!(!listed_json.contains(&workspace.path().display().to_string()));
    assert!(!listed_json.contains("\"workspaceDir\""));
    assert!(!listed_json.contains("\"checklist\""));
    assert_eq!(
        coord.list_runs(Some("terminalx-ai/terminalx"), Some(42)).len(),
        1
    );
    assert_eq!(coord.list_runs(Some("other-org/other-repo"), None).len(), 1);
}

#[cfg(unix)]
#[test]
fn local_host_production_backend_executes_in_isolated_detached_worktree_and_fails_closed_for_vms() {
    use std::process::Command;
    use super::runner::LocalAndVmVerifyBackend;

    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();

    // Initialize a real git repository with one committed file, plus a dirty untracked file.
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(workspace.path())
            .args(args)
            .output()
            .expect("git command");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&["init"]);
    run_git(&["config", "user.email", "verify@terminalx.test"]);
    run_git(&["config", "user.name", "Verify Test"]);
    fs::write(workspace.path().join("committed.txt"), "clean-commit\n").unwrap();
    run_git(&["add", "committed.txt"]);
    run_git(&["commit", "-m", "initial"]);
    let head_sha = run_git(&["rev-parse", "HEAD"]);
    // Dirty file in live checkout MUST NOT exist inside the isolated detached worktree.
    fs::write(workspace.path().join("dirty-uncommitted.txt"), "dirty\n").unwrap();

    let coord = VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        Arc::new(LocalAndVmVerifyBackend::new()),
    );

    // 1. CloudVm and LocalVm MUST fail closed without falling back to host execution.
    for vm_runtime in [VerifyTargetRuntime::CloudVm, VerifyTargetRuntime::LocalVm] {
        let vm_req = VerifyPrRequest {
            repo_slug: "terminalx-ai/terminalx".to_string(),
            pr_number: 7,
            branch: "feat/vm-fail-closed".to_string(),
            head_sha: head_sha.clone(),
            workspace_dir: workspace.path().display().to_string(),
            target_runtime: vm_runtime,
            checklist: vec![VerifyStepSpec {
                id: "echo".to_string(),
                label: "Echo".to_string(),
                kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                    command: "/bin/echo".to_string(),
                    args: vec!["should-not-run".to_string()],
                    cwd_relative: None,
                    timeout_secs: 15,
                    expected_exit_code: 0,
                    capture_frame_after: false,
                }),
            }],
            record_video: false,
            attach_to_pr: false,
            vm_id: Some("vm-123".to_string()),
            github_host: None,
        };
        let failed = coord.execute_run_sync(vm_req).unwrap();
        assert_eq!(failed.state, VerifyPrRunState::Failed);
        assert!(failed
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Refusing to fall back to host execution")
            || failed
                .error
                .as_deref()
                .unwrap_or("")
                .contains("refusing to fall back to host execution"));
    }

    // 2. Mismatched / missing commit SHA MUST fail closed.
    let bad_sha_req = VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 7,
        branch: "feat/bad-sha".to_string(),
        head_sha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".to_string(),
        workspace_dir: workspace.path().display().to_string(),
        target_runtime: VerifyTargetRuntime::LocalHost,
        checklist: vec![VerifyStepSpec {
            id: "echo".to_string(),
            label: "Echo".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "/bin/echo".to_string(),
                args: vec!["nope".to_string()],
                cwd_relative: None,
                timeout_secs: 15,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        }],
        record_video: false,
        attach_to_pr: false,
        vm_id: None,
        github_host: None,
    };
    let bad_sha_record = coord.execute_run_sync(bad_sha_req).unwrap();
    assert_eq!(bad_sha_record.state, VerifyPrRunState::Failed);

    // 3. Valid LocalHost run executes strictly inside an isolated detached worktree at head_sha.
    let req = VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 7,
        branch: "feat/local-host-smoke".to_string(),
        head_sha: head_sha.clone(),
        workspace_dir: workspace.path().display().to_string(),
        target_runtime: VerifyTargetRuntime::LocalHost,
        checklist: vec![VerifyStepSpec {
            id: "isolated-check".to_string(),
            label: "Verify isolated worktree".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    "test -f committed.txt && test ! -e dirty-uncommitted.txt && echo verify-pr-ok"
                        .to_string(),
                ],
                cwd_relative: None,
                timeout_secs: 15,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        }],
        record_video: false,
        attach_to_pr: false,
        vm_id: None,
        github_host: None,
    };

    let record = coord.execute_run_sync(req).unwrap();
    assert_eq!(record.state, VerifyPrRunState::Passed);
    assert_eq!(record.steps[0].status, VerifyStepStatus::Passed);
    assert_eq!(record.steps[0].exit_code, Some(0));
    assert!(record.steps[0].stdout_tail.contains("verify-pr-ok"));
    let handle = record.runtime_handle.as_ref().expect("runtime handle");
    assert_eq!(handle.checked_out_sha.as_deref(), Some(head_sha.as_str()));
    // Isolated detached worktree must be cleaned up on teardown.
    assert!(!Path::new(&handle.working_dir).exists());
    let md = coord.render_report(&record.run_id).unwrap();
    assert!(md.contains("**PASS**"));
    assert!(md.contains("Local Host"));
}

#[cfg(unix)]
#[derive(Default)]
struct RecordingGuestTransport {
    fail_connect: bool,
    fail_cleanup: bool,
    connect_delay_ms: u64,
    on_connect_enter: Option<Mutex<Option<mpsc::SyncSender<()>>>>,
    on_shell_enter: Option<Mutex<Option<mpsc::SyncSender<()>>>>,
    synced_bundles: Mutex<Vec<(String, Vec<u8>)>>,
    exec_log: Mutex<Vec<(VerifyTargetRuntime, String, GuestExecRequest)>>,
    pgid_kills: Mutex<Vec<String>>,
    cloud_repo_head: Mutex<Option<String>>,
    shell_stdout: Mutex<String>,
    shell_stderr: Mutex<String>,
    shell_exit_code: Mutex<i32>,
    curl_stdout: Mutex<Option<String>>,
    curl_exit_code: Mutex<Option<i32>>,
    shell_delay_ms: u64,
    availability: Mutex<VerifyRuntimeAvailability>,
}

#[cfg(unix)]
impl RecordingGuestTransport {
    fn with_head(sha: &str) -> Self {
        Self {
            cloud_repo_head: Mutex::new(Some(sha.to_string())),
            shell_stdout: Mutex::new("guest-step-ok\n".to_string()),
            shell_exit_code: Mutex::new(0),
            ..Default::default()
        }
    }
}

#[cfg(unix)]
impl GuestCommandTransport for RecordingGuestTransport {
    fn verify_and_connect(
        &self,
        runtime: VerifyTargetRuntime,
        vm_id: &str,
        cancel: &AtomicBool,
    ) -> Result<GuestVmSession> {
        if let Some(gate) = &self.on_connect_enter {
            if let Some(tx) = gate.lock().unwrap().take() {
                let _ = tx.send(());
            }
        }
        if self.connect_delay_ms > 0 {
            let slices = (self.connect_delay_ms / 10).max(1);
            for _ in 0..slices {
                if cancel.load(Ordering::SeqCst) {
                    bail!("Verification run was cancelled during provisioning.");
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled during provisioning.");
        }
        if self.fail_connect {
            bail!(
                "{} '{}' is stopped or unreachable; refusing to fall back to host execution.",
                runtime.display_label(),
                vm_id
            );
        }
        Ok(GuestVmSession {
            runtime,
            vm_id: vm_id.to_string(),
            transport_kind: match runtime {
                VerifyTargetRuntime::LocalVm => "docker".to_string(),
                VerifyTargetRuntime::CloudVm => "cloud-ssh".to_string(),
                VerifyTargetRuntime::LocalHost => "local".to_string(),
            },
            guest_root: "/tmp".to_string(),
            pinned_ssh: None,
        })
    }

    fn sync_repo_bundle(
        &self,
        _session: &GuestVmSession,
        local_bundle_path: &Path,
        guest_bundle_path: &str,
        _timeout: Duration,
        cancel: &AtomicBool,
    ) -> Result<()> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled during archive transfer.");
        }
        let bytes = fs::read(local_bundle_path)?;
        assert!(!bytes.is_empty(), "staged archive must be non-empty");
        self.synced_bundles
            .lock()
            .unwrap()
            .push((guest_bundle_path.to_string(), bytes));
        Ok(())
    }

    fn exec_in_guest(
        &self,
        session: &GuestVmSession,
        req: &GuestExecRequest,
        cancel: &AtomicBool,
    ) -> Result<GuestCommandOutput> {
        self.exec_log
            .lock()
            .unwrap()
            .push((session.runtime, session.vm_id.clone(), req.clone()));

        if req.program == "git" {
            let sub = req.args.first().map(String::as_str).unwrap_or("");
            let head = self
                .cloud_repo_head
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_default();
            if sub == "rev-parse" {
                let arg1 = req.args.get(1).map(String::as_str).unwrap_or("");
                if arg1 == "--show-toplevel" {
                    return Ok(GuestCommandOutput {
                        exit_code: Some(0),
                        stdout: "/workspace/repo\n".to_string(),
                        stderr: String::new(),
                        timed_out: false,
                        cancelled: false,
                    });
                }
                return Ok(GuestCommandOutput {
                    exit_code: Some(0),
                    stdout: format!("{head}\n"),
                    stderr: String::new(),
                    timed_out: false,
                    cancelled: false,
                });
            }
            return Ok(GuestCommandOutput {
                exit_code: Some(0),
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
                cancelled: false,
            });
        }

        if matches!(req.program.as_str(), "mkdir" | "tar") {
            return Ok(GuestCommandOutput {
                exit_code: Some(0),
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
                cancelled: false,
            });
        }

        if req.program == "rm" {
            if self.fail_cleanup && req.args.first().map(String::as_str) == Some("-rf") {
                return Ok(GuestCommandOutput {
                    exit_code: Some(1),
                    stdout: String::new(),
                    stderr: "rm: cannot remove '/tmp/terminalx-verify': permission denied".to_string(),
                    timed_out: false,
                    cancelled: false,
                });
            }
            return Ok(GuestCommandOutput {
                exit_code: Some(0),
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
                cancelled: false,
            });
        }

        if req.program == "curl" {
            let exit = self.curl_exit_code.lock().unwrap().unwrap_or(0);
            let out = self
                .curl_stdout
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| "200".to_string());
            return Ok(GuestCommandOutput {
                exit_code: Some(exit),
                stdout: out,
                stderr: if exit == 0 {
                    String::new()
                } else {
                    "curl: (18) transfer closed with outstanding read data remaining".to_string()
                },
                timed_out: false,
                cancelled: false,
            });
        }

        if let Some(gate) = &self.on_shell_enter {
            if let Some(tx) = gate.lock().unwrap().take() {
                let _ = tx.send(());
            }
        }
        if self.shell_delay_ms > 0 {
            let slices = (self.shell_delay_ms / 10).max(1);
            for _ in 0..slices {
                if cancel.load(Ordering::SeqCst) {
                    return Ok(GuestCommandOutput {
                        exit_code: None,
                        stdout: String::new(),
                        stderr: String::new(),
                        timed_out: false,
                        cancelled: true,
                    });
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        Ok(GuestCommandOutput {
            exit_code: Some(*self.shell_exit_code.lock().unwrap()),
            stdout: self.shell_stdout.lock().unwrap().clone(),
            stderr: self.shell_stderr.lock().unwrap().clone(),
            timed_out: false,
            cancelled: false,
        })
    }

    fn kill_guest_process_group(&self, _session: &GuestVmSession, pgid_file: &str) -> Result<()> {
        self.pgid_kills
            .lock()
            .unwrap()
            .push(pgid_file.to_string());
        Ok(())
    }

    fn probe_available_runtimes(&self) -> VerifyRuntimeAvailability {
        self.availability.lock().unwrap().clone()
    }
}

#[test]
fn validate_vm_id_and_posix_shell_quote_block_injection() {
    assert_eq!(
        validate_vm_id("a".repeat(64).as_str()).unwrap(),
        "a".repeat(64)
    );
    assert_eq!(validate_vm_id("ws-cloud-01").unwrap(), "ws-cloud-01");
    assert_eq!(
        validate_vm_id("terminalx-computer").unwrap(),
        "terminalx-computer"
    );

    for malicious in [
        "",
        "   ",
        "-e",
        "--privileged",
        ".hidden",
        "../escape",
        "vm;rm -rf /",
        "vm$(whoami)",
        "vm`id`",
        "vm id",
        "vm\nnewline",
        "vm/sub",
    ] {
        assert!(
            validate_vm_id(malicious).is_err(),
            "expected vm_id {malicious:?} to be rejected"
        );
    }

    let quoted = posix_shell_quote("a'b; rm -rf / $(id) `uname` $HOME");
    assert_eq!(quoted, "'a'\\''b; rm -rf / $(id) `uname` $HOME'");
}

#[test]
fn find_managed_cloud_ssh_configs_discovers_only_valid_non_symlink_configs() {
    let dir = TempDir::new().unwrap();
    fs::write(
        dir.path().join("scope1.conf"),
        "# TerminalX workspace SSH\nHost ws-alpha-01.terminalx\n  HostName ws-alpha-01.terminalx\nHost *\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("unrelated.conf"),
        "# Some other tool\nHost evil.terminalx\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("bad-alias.conf"),
        "# TerminalX workspace SSH\nHost --flag.terminalx\n",
    )
    .unwrap();

    #[cfg(unix)]
    {
        let external = dir.path().join("outside.txt");
        fs::write(
            &external,
            "# TerminalX workspace SSH\nHost symlink-ws.terminalx\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(&external, dir.path().join("link.conf")).unwrap();
    }

    let found = find_managed_cloud_ssh_configs(dir.path());
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].0, "ws-alpha-01");

    // Production transport fails closed for an unknown workspace ID in this SSH dir.
    let transport = TerminalXGuestTransport::with_ssh_dir(dir.path().to_path_buf());
    let never_cancel = AtomicBool::new(false);
    let err = transport
        .verify_and_connect(
            VerifyTargetRuntime::CloudVm,
            "ws-not-configured",
            &never_cancel,
        )
        .unwrap_err();
    assert!(format!("{err:#}").contains("refusing to fall back to host execution"));

    // P0 #1: probe_available_runtimes MUST NEVER auto-discover/advertise a global Cloud VM
    // from `~/.ssh/terminalx/*.conf` across unrelated workspaces.
    let avail = transport.probe_available_runtimes();
    assert!(
        avail.cloud_vm_id.is_none(),
        "probe_available_runtimes must never auto-select a global Cloud VM SSH config"
    );
}

#[cfg(unix)]
#[test]
fn local_vm_and_cloud_vm_execute_isolated_checkout_shell_health_and_cleanup_via_guest_transport() {
    use std::process::Command;

    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();

    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(workspace.path())
            .args(args)
            .output()
            .expect("git command");
        assert!(out.status.success());
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&["init"]);
    run_git(&["config", "user.email", "verify@terminalx.test"]);
    run_git(&["config", "user.name", "Verify Test"]);
    fs::write(workspace.path().join("app.txt"), "hello\n").unwrap();
    run_git(&["add", "app.txt"]);
    run_git(&["commit", "-m", "initial"]);
    let head_sha = run_git(&["rev-parse", "HEAD"]);

    // 1. LocalVm full pipeline via mock GuestCommandTransport
    let local_vm_transport = Arc::new(RecordingGuestTransport::with_head(&head_sha));
    *local_vm_transport.shell_stdout.lock().unwrap() =
        "PASS\nTOKEN=supersecret999\n".to_string();
    let local_vm_backend = Arc::new(LocalAndVmVerifyBackend::with_guest_transport(
        local_vm_transport.clone(),
    ));
    let coord = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), local_vm_backend);

    let req = VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 88,
        branch: "feat/guest-vm-verify".to_string(),
        head_sha: head_sha.clone(),
        workspace_dir: workspace.path().display().to_string(),
        target_runtime: VerifyTargetRuntime::LocalVm,
        checklist: vec![
            VerifyStepSpec {
                id: "unit".to_string(),
                label: "Unit tests".to_string(),
                kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                    command: "pnpm".to_string(),
                    args: vec!["test".to_string()],
                    cwd_relative: Some("packages/app".to_string()),
                    timeout_secs: 60,
                    expected_exit_code: 0,
                    capture_frame_after: false,
                }),
            },
            VerifyStepSpec {
                id: "health".to_string(),
                label: "Guest server health".to_string(),
                kind: VerifyStepKind::HttpHealthCheck(HttpHealthCheckSpec {
                    url: "http://127.0.0.1:4173/health".to_string(),
                    expected_status_min: 200,
                    expected_status_max: 299,
                    timeout_secs: 10,
                    poll_interval_ms: 100,
                }),
            },
        ],
        record_video: false,
        attach_to_pr: false,
        vm_id: Some("a".repeat(64)),
        github_host: None,
    };

    let rec = coord.execute_run_sync(req).unwrap();
    assert_eq!(rec.state, VerifyPrRunState::Passed);
    assert_eq!(rec.steps[0].status, VerifyStepStatus::Passed);
    assert_eq!(rec.steps[1].status, VerifyStepStatus::Passed);
    assert_eq!(rec.steps[1].http_status, Some(200));
    assert!(!rec.steps[0].stdout_tail.contains("supersecret999"));
    assert!(rec.steps[0].stdout_tail.contains("[REDACTED]"));

    let handle = rec.runtime_handle.as_ref().unwrap();
    assert_eq!(handle.runtime, VerifyTargetRuntime::LocalVm);
    assert_eq!(handle.runtime_id, "a".repeat(64));
    assert_eq!(handle.checked_out_sha.as_deref(), Some(head_sha.as_str()));
    assert!(handle.working_dir.starts_with("/tmp/terminalx-verify-"));
    assert!(handle.working_dir.ends_with("/checkout"));

    // Verify single-commit tar archive (NOT full git bundle) was streamed to guest isolated path
    let bundles = local_vm_transport.synced_bundles.lock().unwrap();
    assert_eq!(bundles.len(), 1);
    assert!(bundles[0].0.starts_with("/tmp/terminalx-verify-"));
    assert!(bundles[0].0.ends_with("/pr.tar"));

    // Verify shell step executed in guest isolated cwd with scrubbed env, run_root, checkout_root,
    // pgid_file, and cleanup ran kill_guest_process_group + rm -rf
    let execs = local_vm_transport.exec_log.lock().unwrap();
    assert!(execs.iter().any(|(_, _, r)| r.program == "tar"));
    let shell_call = execs
        .iter()
        .find(|(_, _, r)| r.program == "pnpm")
        .expect("pnpm shell call in guest");
    assert_eq!(shell_call.0, VerifyTargetRuntime::LocalVm);
    assert_eq!(
        shell_call.2.cwd.as_deref(),
        Some(format!("{}/packages/app", handle.working_dir).as_str())
    );
    assert_eq!(
        shell_call.2.checkout_root.as_deref(),
        Some(handle.working_dir.as_str())
    );
    assert!(shell_call
        .2
        .run_root
        .as_deref()
        .unwrap_or("")
        .starts_with("/tmp/terminalx-verify-"));
    assert!(shell_call
        .2
        .pgid_file
        .as_deref()
        .unwrap_or("")
        .ends_with("/step.pgid"));
    assert!(shell_call
        .2
        .env
        .contains(&("CI".to_string(), "1".to_string())));
    assert!(shell_call
        .2
        .env
        .contains(&("GIT_ALLOW_PROTOCOL".to_string(), "none".to_string())));

    assert!(
        !local_vm_transport.pgid_kills.lock().unwrap().is_empty(),
        "cleanup must explicitly invoke kill_guest_process_group"
    );
    let cleanup_call = execs
        .iter()
        .rev()
        .find(|(_, _, r)| r.program == "rm" && r.args.first().map(String::as_str) == Some("-rf"))
        .expect("guest cleanup rm -rf call");
    assert!(cleanup_call
        .2
        .args
        .last()
        .unwrap()
        .starts_with("/tmp/terminalx-verify-"));

    // 2. CloudVm pure remote checkout (workspace_dir exists only inside Cloud VM)
    let cloud_transport = Arc::new(RecordingGuestTransport::with_head(&head_sha));
    let cloud_backend = Arc::new(LocalAndVmVerifyBackend::with_guest_transport(
        cloud_transport.clone(),
    ));
    let cloud_coord = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), cloud_backend);

    let cloud_req = VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 89,
        branch: "feat/cloud-vm-verify".to_string(),
        head_sha: head_sha.clone(),
        workspace_dir: "/workspace/repo".to_string(),
        target_runtime: VerifyTargetRuntime::CloudVm,
        checklist: vec![VerifyStepSpec {
            id: "check".to_string(),
            label: "Cargo check".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "cargo".to_string(),
                args: vec!["check".to_string()],
                cwd_relative: None,
                timeout_secs: 60,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        }],
        record_video: false,
        attach_to_pr: false,
        vm_id: Some("ws-cloud-42".to_string()),
        github_host: None,
    };
    let cloud_rec = cloud_coord.execute_run_sync(cloud_req).unwrap();
    assert_eq!(cloud_rec.state, VerifyPrRunState::Passed);
    assert_eq!(
        cloud_rec.runtime_handle.as_ref().unwrap().runtime,
        VerifyTargetRuntime::CloudVm
    );
    assert_eq!(
        cloud_rec.runtime_handle.as_ref().unwrap().runtime_id,
        "ws-cloud-42"
    );
    assert!(cloud_transport.synced_bundles.lock().unwrap().is_empty());
    let cloud_execs = cloud_transport.exec_log.lock().unwrap();
    // Controlled pure-cloud git clone uses GIT_ALLOW_PROTOCOL=file (#9), while shell steps keep none.
    let clone_call = cloud_execs
        .iter()
        .find(|(_, _, r)| r.program == "git" && r.args.first().map(String::as_str) == Some("clone"))
        .expect("cloud git clone call");
    assert!(clone_call
        .2
        .env
        .contains(&("GIT_ALLOW_PROTOCOL".to_string(), "file".to_string())));
    let cargo_call = cloud_execs
        .iter()
        .find(|(_, _, r)| r.program == "cargo" && r.args == vec!["check".to_string()])
        .expect("cloud cargo check call");
    assert!(cargo_call
        .2
        .env
        .contains(&("GIT_ALLOW_PROTOCOL".to_string(), "none".to_string())));
    assert!(cloud_execs
        .iter()
        .any(|(_, _, r)| r.program == "rm" && r.args.first().map(String::as_str) == Some("-rf")));

    // 3. Missing vm_id MUST fail closed (never falls back to host)
    for runtime in [VerifyTargetRuntime::LocalVm, VerifyTargetRuntime::CloudVm] {
        let missing_vm_req = VerifyPrRequest {
            repo_slug: "terminalx-ai/terminalx".to_string(),
            pr_number: 90,
            branch: "feat/missing-vm".to_string(),
            head_sha: head_sha.clone(),
            workspace_dir: workspace.path().display().to_string(),
            target_runtime: runtime,
            checklist: vec![VerifyStepSpec {
                id: "noop".to_string(),
                label: "Noop".to_string(),
                kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                    command: "echo".to_string(),
                    args: vec!["hi".to_string()],
                    cwd_relative: None,
                    timeout_secs: 15,
                    expected_exit_code: 0,
                    capture_frame_after: false,
                }),
            }],
            record_video: false,
            attach_to_pr: false,
            vm_id: None,
            github_host: None,
        };
        let failed = cloud_coord.execute_run_sync(missing_vm_req).unwrap();
        assert_eq!(failed.state, VerifyPrRunState::Failed);
        assert!(failed
            .error
            .as_deref()
            .unwrap_or("")
            .contains("refusing to fall back to host execution"));
    }

    // 4. Stopped/unreachable guest transport MUST fail closed
    let offline_transport = Arc::new(RecordingGuestTransport {
        fail_connect: true,
        ..Default::default()
    });
    let offline_coord = VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        Arc::new(LocalAndVmVerifyBackend::with_guest_transport(offline_transport)),
    );
    let offline_req = VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 91,
        branch: "feat/offline-vm".to_string(),
        head_sha,
        workspace_dir: workspace.path().display().to_string(),
        target_runtime: VerifyTargetRuntime::LocalVm,
        checklist: vec![VerifyStepSpec {
            id: "noop".to_string(),
            label: "Noop".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "echo".to_string(),
                args: vec!["hi".to_string()],
                cwd_relative: None,
                timeout_secs: 15,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        }],
        record_video: false,
        attach_to_pr: false,
        vm_id: Some("b".repeat(64)),
        github_host: None,
    };
    let offline_rec = offline_coord.execute_run_sync(offline_req).unwrap();
    assert_eq!(offline_rec.state, VerifyPrRunState::Failed);
    assert!(offline_rec
        .error
        .as_deref()
        .unwrap_or("")
        .contains("refusing to fall back to host execution"));
}

#[cfg(unix)]
#[test]
fn guest_vm_run_cancels_cleanly_and_cleans_up_guest_checkout() {
    use std::process::Command;

    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(workspace.path())
            .args(args)
            .output()
            .expect("git command");
        assert!(out.status.success());
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&["init"]);
    run_git(&["config", "user.email", "verify@terminalx.test"]);
    run_git(&["config", "user.name", "Verify Test"]);
    fs::write(workspace.path().join("x.txt"), "1\n").unwrap();
    run_git(&["add", "x.txt"]);
    run_git(&["commit", "-m", "init"]);
    let head_sha = run_git(&["rev-parse", "HEAD"]);

    // P2 #31: Deterministic channel signal instead of flaky sleep.
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let transport = Arc::new(RecordingGuestTransport {
        shell_delay_ms: 2_000,
        on_shell_enter: Some(Mutex::new(Some(entered_tx))),
        ..RecordingGuestTransport::with_head(&head_sha)
    });
    let coord = Arc::new(VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        Arc::new(LocalAndVmVerifyBackend::with_guest_transport(
            transport.clone(),
        )),
    ));

    let req = VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 92,
        branch: "feat/cancel-guest".to_string(),
        head_sha,
        workspace_dir: workspace.path().display().to_string(),
        target_runtime: VerifyTargetRuntime::LocalVm,
        checklist: vec![VerifyStepSpec {
            id: "slow".to_string(),
            label: "Slow guest step".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "sleep".to_string(),
                args: vec!["30".to_string()],
                cwd_relative: None,
                timeout_secs: 60,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        }],
        record_video: false,
        attach_to_pr: false,
        vm_id: Some("c".repeat(64)),
        github_host: None,
    };

    let queued = coord.start_run(req).unwrap();
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("guest shell step entered");
    let _ = coord.cancel_run(&queued.run_id).unwrap();

    let mut final_rec = coord.get_run(&queued.run_id).unwrap();
    for _ in 0..100 {
        final_rec = coord.get_run(&queued.run_id).unwrap();
        if final_rec.state.is_terminal() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(final_rec.state, VerifyPrRunState::Cancelled);
    assert!(!transport.pgid_kills.lock().unwrap().is_empty());
    let execs = transport.exec_log.lock().unwrap();
    assert!(execs
        .iter()
        .any(|(_, _, r)| r.program == "rm" && r.args.first().map(String::as_str) == Some("-rf")));
}

#[cfg(unix)]
#[test]
fn real_env_wrapper_executes_without_double_dash_isolates_home_and_blocks_symlink_escape() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    let run_id = format!("testenv{}", std::process::id());
    let run_root = format!("/tmp/terminalx-verify-{run_id}");
    let checkout_dir = PathBuf::from(&run_root).join("checkout");
    let valid_sub = checkout_dir.join("packages/app");
    let outside_dir = TempDir::new().unwrap();
    let _ = fs::remove_dir_all(&run_root);
    fs::create_dir_all(&valid_sub).unwrap();
    std::os::unix::fs::symlink(outside_dir.path(), checkout_dir.join("escape-link")).unwrap();

    // 1. P1 #8 & P2 #30: Constructed env argv MUST NOT place `--` after env assignments
    // and MUST execute cleanly on real `/usr/bin/env`.
    let env_argv = build_env_command_args(
        "/usr/bin:/bin",
        Some(&run_root),
        &[],
        &[("CI".to_string(), "1".to_string())],
        "/bin/sh",
        &["-c".to_string(), "printf '%s|%s|%s' \"$CI\" \"$HOME\" \"$TMPDIR\"".to_string()],
    )
    .unwrap();
    assert!(!env_argv.iter().any(|arg| arg == "--"));
    let direct_out = Command::new(&env_argv[0])
        .args(&env_argv[1..])
        .env("SUPER_SECRET_HOST_VAR", "leak-me-not")
        .output()
        .expect("execute real /usr/bin/env");
    assert!(
        direct_out.status.success(),
        "env invocation failed: {}",
        String::from_utf8_lossy(&direct_out.stderr)
    );
    let direct_stdout = String::from_utf8_lossy(&direct_out.stdout);
    assert_eq!(
        direct_stdout,
        format!("1|{run_root}/home|{run_root}/tmp")
    );

    // 2. P1 #11, #12, #15, #30: Run the full POSIX guest wrapper script via real `/bin/sh`:
    // Valid subdirectory succeeds, isolates chmod 700 HOME/TMPDIR, and emits `__TX_EXIT__:0`.
    let req_ok = GuestExecRequest {
        program: "/bin/sh".to_string(),
        args: vec![
            "-c".to_string(),
            "printf '%s|%s|%s' \"$CI\" \"${SUPER_SECRET_HOST_VAR:-unset}\" \"$HOME\"".to_string(),
        ],
        cwd: Some(valid_sub.display().to_string()),
        env: vec![
            ("CI".to_string(), "1".to_string()),
            ("GIT_ALLOW_PROTOCOL".to_string(), "none".to_string()),
        ],
        timeout: Duration::from_secs(10),
        run_root: Some(run_root.clone()),
        checkout_root: Some(checkout_dir.display().to_string()),
        pgid_file: Some(format!("{run_root}/step.pgid")),
    };
    let (script, positional) =
        build_guest_wrapper_invocation(&req_ok, "/usr/bin:/bin", &[]).unwrap();
    let wrapped_ok = Command::new("/bin/sh")
        .arg("-c")
        .arg(&script)
        .arg("_")
        .args(&positional)
        .env("SUPER_SECRET_HOST_VAR", "must-not-leak")
        .output()
        .expect("execute guest wrapper");
    let (rc, clean_stdout) = parse_guest_exit_sentinel(
        wrapped_ok.status.code(),
        &String::from_utf8_lossy(&wrapped_ok.stdout),
        &String::from_utf8_lossy(&wrapped_ok.stderr),
    )
    .unwrap();
    assert_eq!(rc, 0);
    assert_eq!(clean_stdout, format!("1|unset|{run_root}/home"));
    let root_mode = fs::metadata(&run_root).unwrap().permissions().mode() & 0o777;
    assert_eq!(root_mode, 0o700);
    let home_mode = fs::metadata(format!("{run_root}/home"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(home_mode, 0o700);

    // 3. P1 #12: Symlink inside checkout pointing outside MUST be blocked BEFORE executing command.
    let marker = outside_dir.path().join("pwned-marker.txt");
    let req_escape = GuestExecRequest {
        program: "/bin/sh".to_string(),
        args: vec![
            "-c".to_string(),
            format!("touch {}", posix_shell_quote(&marker.display().to_string())),
        ],
        cwd: Some(checkout_dir.join("escape-link").display().to_string()),
        env: vec![("CI".to_string(), "1".to_string())],
        timeout: Duration::from_secs(10),
        run_root: Some(run_root.clone()),
        checkout_root: Some(checkout_dir.display().to_string()),
        pgid_file: Some(format!("{run_root}/step.pgid")),
    };
    let (esc_script, esc_pos) =
        build_guest_wrapper_invocation(&req_escape, "/usr/bin:/bin", &[]).unwrap();
    let esc_out = Command::new("/bin/sh")
        .arg("-c")
        .arg(&esc_script)
        .arg("_")
        .args(&esc_pos)
        .output()
        .expect("execute symlink escape check");
    let (esc_rc, _) = parse_guest_exit_sentinel(
        esc_out.status.code(),
        &String::from_utf8_lossy(&esc_out.stdout),
        &String::from_utf8_lossy(&esc_out.stderr),
    )
    .unwrap();
    assert_eq!(esc_rc, 126);
    assert!(
        !marker.exists(),
        "step command must NOT execute when cwd escapes checkout via symlink"
    );
    assert!(String::from_utf8_lossy(&esc_out.stderr).contains("escapes checkout root"));

    // 4. Cloud SSH remote command builder executes cleanly through `/bin/sh -c` without GNU env `--` bug.
    let cloud_cmd = TerminalXGuestTransport::build_cloud_remote_command(&req_ok).unwrap();
    assert!(!cloud_cmd.contains("'--'"));
    let cloud_out = Command::new("/bin/sh")
        .arg("-c")
        .arg(&cloud_cmd)
        .output()
        .expect("execute cloud remote command");
    let (cloud_rc, cloud_stdout) = parse_guest_exit_sentinel(
        cloud_out.status.code(),
        &String::from_utf8_lossy(&cloud_out.stdout),
        &String::from_utf8_lossy(&cloud_out.stderr),
    )
    .unwrap();
    assert_eq!(cloud_rc, 0);
    assert_eq!(cloud_stdout, format!("1|unset|{run_root}/home"));

    // 5. P1 #15: Transport errors (non-zero outer exit / missing sentinel / spoofed sentinel) fail as transport errors.
    assert!(parse_guest_exit_sentinel(Some(255), "", "ssh: connection closed").is_err());
    assert!(parse_guest_exit_sentinel(Some(255), "ok\n__TX_EXIT__:0\n", "").is_err());
    assert!(parse_guest_exit_sentinel(Some(0), "partial output without sentinel", "").is_err());

    // 6. P0 #3 & Pass-2 P1: Guest PGID kill terminates a real wrapped step
    // process cleanly, AND refuses to kill an unrelated process when a hostile
    // PR script tampers with `pgid_file`.
    let pgid_path = format!("{run_root}/kill-test.pgid");
    let req_sleep = GuestExecRequest {
        program: "/bin/sleep".to_string(),
        args: vec!["30".to_string()],
        cwd: Some(valid_sub.display().to_string()),
        env: vec![("CI".to_string(), "1".to_string())],
        timeout: Duration::from_secs(30),
        run_root: Some(run_root.clone()),
        checkout_root: Some(checkout_dir.display().to_string()),
        pgid_file: Some(pgid_path.clone()),
    };
    let (sleep_script, sleep_pos) =
        build_guest_wrapper_invocation(&req_sleep, "/usr/bin:/bin", &[]).unwrap();
    let sleeper = Command::new("/bin/sh")
        .arg("-c")
        .arg(&sleep_script)
        .arg("_")
        .args(&sleep_pos)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn wrapped sleeper");
    for _ in 0..100 {
        if fs::read_to_string(&pgid_path)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let kill_out = Command::new("/bin/sh")
        .arg("-c")
        .arg(GUEST_KILL_PGID_SCRIPT)
        .arg("_")
        .arg(&pgid_path)
        .output()
        .expect("run guest kill script");
    let (kill_rc, _) = parse_guest_exit_sentinel(
        kill_out.status.code(),
        &String::from_utf8_lossy(&kill_out.stdout),
        &String::from_utf8_lossy(&kill_out.stderr),
    )
    .unwrap();
    assert_eq!(kill_rc, 0);
    let sleeper_out = sleeper
        .wait_with_output()
        .expect("wait killed wrapped sleeper");
    let (sleeper_rc, _) = parse_guest_exit_sentinel(
        sleeper_out.status.code(),
        &String::from_utf8_lossy(&sleeper_out.stdout),
        &String::from_utf8_lossy(&sleeper_out.stderr),
    )
    .unwrap();
    assert_ne!(
        sleeper_rc, 0,
        "marker-verified wrapped sleeper must be terminated by GUEST_KILL_PGID_SCRIPT"
    );

    // 7. Tampered pgid_file pointing at an unrelated process without the step
    // marker MUST NOT terminate the unrelated process.
    let mut unrelated = Command::new("/bin/sh")
        .arg("-c")
        .arg("sleep 30")
        .env_remove("TERMINALX_VERIFY_STEP_MARKER")
        .spawn()
        .expect("spawn unrelated sleeper");
    let spoof_pgid_path = format!("{run_root}/spoof-test.pgid");
    fs::write(&spoof_pgid_path, format!("{}\n", unrelated.id())).unwrap();
    let spoof_out = Command::new("/bin/sh")
        .arg("-c")
        .arg(GUEST_KILL_PGID_SCRIPT)
        .arg("_")
        .arg(&spoof_pgid_path)
        .output()
        .expect("run guest kill script against tampered pgid_file");
    let (spoof_rc, _) = parse_guest_exit_sentinel(
        spoof_out.status.code(),
        &String::from_utf8_lossy(&spoof_out.stdout),
        &String::from_utf8_lossy(&spoof_out.stderr),
    )
    .unwrap();
    assert_eq!(spoof_rc, 0);
    assert!(
        unrelated.try_wait().unwrap().is_none(),
        "GUEST_KILL_PGID_SCRIPT must NEVER kill an unrelated process when pgid_file is tampered"
    );
    let _ = unrelated.kill();
    let _ = unrelated.wait();

    let _ = fs::remove_dir_all(&run_root);
}

#[cfg(unix)]
#[test]
fn single_commit_git_archive_excludes_prior_commit_history() {
    use std::process::Command;

    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(workspace.path())
            .args(args)
            .output()
            .expect("git command");
        assert!(out.status.success());
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&["init"]);
    run_git(&["config", "user.email", "verify@terminalx.test"]);
    run_git(&["config", "user.name", "Verify Test"]);
    // Commit 1 contains historical secret file
    fs::write(
        workspace.path().join("old-secret-history.txt"),
        "HISTORICAL_SECRET_PAYLOAD_SHOULD_NOT_UPLOAD\n",
    )
    .unwrap();
    run_git(&["add", "old-secret-history.txt"]);
    run_git(&["commit", "-m", "commit 1 with history"]);

    // Commit 2 removes it, adds PR files, AND adds hostile `.gitattributes`
    // (`export-ignore` + `export-subst`) that `git archive` would obey.
    fs::remove_file(workspace.path().join("old-secret-history.txt")).unwrap();
    fs::write(
        workspace.path().join(".gitattributes"),
        "ignored-by-attr.txt export-ignore\nsubst-file.txt export-subst\n",
    )
    .unwrap();
    fs::write(workspace.path().join("pr-file.txt"), "pr-content\n").unwrap();
    fs::write(
        workspace.path().join("ignored-by-attr.txt"),
        "MUST_NOT_BE_OMITTED_BY_EXPORT_IGNORE\n",
    )
    .unwrap();
    fs::write(
        workspace.path().join("subst-file.txt"),
        "RAW_LITERAL=$Format:%H$\n",
    )
    .unwrap();
    run_git(&["add", "-A"]);
    run_git(&["commit", "-m", "commit 2 pr head"]);
    let head_sha = run_git(&["rev-parse", "HEAD"]);

    let transport = Arc::new(RecordingGuestTransport::with_head(&head_sha));
    let coord = VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        Arc::new(LocalAndVmVerifyBackend::with_guest_transport(
            transport.clone(),
        )),
    );
    let req = VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 95,
        branch: "feat/archive-only".to_string(),
        head_sha,
        workspace_dir: workspace.path().display().to_string(),
        target_runtime: VerifyTargetRuntime::LocalVm,
        checklist: vec![VerifyStepSpec {
            id: "ok".to_string(),
            label: "Ok".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "echo".to_string(),
                args: vec!["ok".to_string()],
                cwd_relative: None,
                timeout_secs: 15,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        }],
        record_video: false,
        attach_to_pr: false,
        vm_id: Some("d".repeat(64)),
        github_host: None,
    };
    let rec = coord.execute_run_sync(req).unwrap();
    assert_eq!(rec.state, VerifyPrRunState::Passed);

    let synced = transport.synced_bundles.lock().unwrap();
    assert_eq!(synced.len(), 1);
    let archive_bytes = &synced[0].1;
    let archive_str = String::from_utf8_lossy(archive_bytes);
    assert!(archive_str.contains("pr-content"));
    assert!(
        archive_str.contains("MUST_NOT_BE_OMITTED_BY_EXPORT_IGNORE"),
        "single-commit tar export must ignore PR-controlled .gitattributes export-ignore"
    );
    assert!(
        archive_str.contains("RAW_LITERAL=$Format:%H$"),
        "single-commit tar export must ignore PR-controlled .gitattributes export-subst"
    );
    assert!(
        !archive_str.contains("HISTORICAL_SECRET_PAYLOAD_SHOULD_NOT_UPLOAD"),
        "single-commit tar archive must NEVER contain prior commit history"
    );
    assert!(
        !archive_str.contains("old-secret-history.txt"),
        "deleted historical files must NEVER be transferred to guest VM"
    );
}

#[test]
fn report_markdown_publishes_only_allowlisted_categories_never_raw_guest_stderr() {
    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let backend = Arc::new(MockVerifyBackend {
        fail_provision: false,
        fail_shell_with_secret: true,
        ..Default::default()
    });
    let coord = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), backend);
    let mut req = sample_request(workspace.path());
    req.attach_to_pr = false;
    let mut rec = coord.execute_run_sync(req).unwrap();

    // Inject raw non-secret SSH/git/curl/host diagnostics into run/step errors.
    rec.error = Some(
        "Provisioning failed: ssh: connect to host corp-bastion.internal port 22: Connection refused"
            .to_string(),
    );
    rec.steps[0].error = Some(
        "fatal: repository '/Users/alice/private-org/secret-repo' not found".to_string(),
    );
    rec.steps[1].status = VerifyStepStatus::Failed;
    rec.steps[1].http_status = Some(503);
    rec.steps[1].error = Some(
        "curl: (22) The requested URL returned error: 503 internal-service.local".to_string(),
    );

    let md = render_pr_verification_markdown(&rec);
    assert!(md.contains("Guest runtime provisioning or transport error"));
    assert!(md.contains("Step exited with code 1"));
    assert!(md.contains("HTTP health check failed (status 503)"));
    assert!(!md.contains("corp-bastion.internal"));
    assert!(!md.contains("/Users/alice/private-org/secret-repo"));
    assert!(!md.contains("internal-service.local"));
    assert!(!md.contains("curl: (22)"));
}

#[test]
fn pinned_ssh_config_rejects_mid_run_tampering_and_cloud_plan_never_inspects_host_workspace() {
    use sha2::{Digest, Sha256};

    // P1 #13: Pinned SSH config detects mid-run tampering (digest change).
    let dir = TempDir::new().unwrap();
    let conf_path = dir.path().join("ws-pin.conf");
    let original = b"# TerminalX workspace SSH\nHost ws-pin.terminalx\n  HostName 10.0.0.1\n";
    fs::write(&conf_path, original).unwrap();
    let canonical = crate::paths::canonicalize(&conf_path).unwrap();
    let sha = format!("{:x}", Sha256::digest(original));
    #[cfg(unix)]
    let dev_inode = {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(&canonical).unwrap();
        Some((meta.dev(), meta.ino()))
    };
    let session = GuestVmSession {
        runtime: VerifyTargetRuntime::CloudVm,
        vm_id: "ws-pin".to_string(),
        transport_kind: "cloud-ssh".to_string(),
        guest_root: "/tmp".to_string(),
        pinned_ssh: Some(PinnedSshConfig {
            ssh_binary: PathBuf::from("/usr/bin/ssh"),
            canonical_config_path: canonical.clone(),
            host_alias: "ws-pin.terminalx".to_string(),
            config_sha256: sha,
            #[cfg(unix)]
            dev_inode,
        }),
    };
    assert!(TerminalXGuestTransport::verify_pinned_ssh_config(&session).is_ok());

    // Tamper with the SSH config mid-run -> MUST fail closed.
    fs::write(
        &canonical,
        b"# TerminalX workspace SSH\nHost ws-pin.terminalx\n  HostName evil.attacker.example\n",
    )
    .unwrap();
    assert!(TerminalXGuestTransport::verify_pinned_ssh_config(&session).is_err());

    // P1 #10: Pure Cloud VM with synthetic `/workspace` returns a usable default plan
    // and passes validate_and_resolve_plan without inspecting host `/workspace`.
    let cloud_suggested =
        suggest_verification_plan(Path::new("/workspace"), VerifyTargetRuntime::CloudVm);
    assert!(!cloud_suggested.checklist.is_empty());
    assert!(!cloud_suggested.warnings.is_empty());

    let cloud_req = VerifyPrRequest {
        repo_slug: "terminalx-ai/terminalx".to_string(),
        pr_number: 101,
        branch: "feat/pure-cloud".to_string(),
        head_sha: "abcdef1234567890abcdef1234567890abcdef12".to_string(),
        workspace_dir: "/workspace".to_string(),
        target_runtime: VerifyTargetRuntime::CloudVm,
        checklist: Vec::new(),
        record_video: false,
        attach_to_pr: false,
        vm_id: Some("ws-cloud-101".to_string()),
        github_host: None,
    };
    let resolved = validate_and_resolve_plan(&cloud_req).unwrap();
    assert!(!resolved.request.checklist.is_empty());

    // LocalHost with non-existent path fails cleanly with explicit message.
    let local_missing = VerifyPrRequest {
        target_runtime: VerifyTargetRuntime::LocalHost,
        workspace_dir: "/nonexistent-terminalx-verify-path-99999".to_string(),
        vm_id: None,
        ..cloud_req
    };
    let err = validate_and_resolve_plan(&local_missing).unwrap_err();
    assert!(format!("{err:#}").contains("Local workspace directory is not available"));
}

#[cfg(unix)]
#[test]
fn guest_http_health_requires_zero_curl_exit_and_cleanup_errors_and_provision_cancel_are_reported() {
    use std::process::Command;

    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(workspace.path())
            .args(args)
            .output()
            .expect("git command");
        assert!(out.status.success());
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&["init"]);
    run_git(&["config", "user.email", "verify@terminalx.test"]);
    run_git(&["config", "user.name", "Verify Test"]);
    fs::write(workspace.path().join("f.txt"), "ok\n").unwrap();
    run_git(&["add", "f.txt"]);
    run_git(&["commit", "-m", "init"]);
    let head_sha = run_git(&["rev-parse", "HEAD"]);

    // 1. P1 #15: Non-zero curl exit with "200" stdout MUST NOT report false success.
    let bad_curl_transport = Arc::new(RecordingGuestTransport::with_head(&head_sha));
    *bad_curl_transport.curl_exit_code.lock().unwrap() = Some(18);
    *bad_curl_transport.curl_stdout.lock().unwrap() = Some("200".to_string());
    let coord_curl = VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        Arc::new(LocalAndVmVerifyBackend::with_guest_transport(
            bad_curl_transport,
        )),
    );
    let rec_curl = coord_curl
        .execute_run_sync(VerifyPrRequest {
            repo_slug: "terminalx-ai/terminalx".to_string(),
            pr_number: 96,
            branch: "feat/curl-fail".to_string(),
            head_sha: head_sha.clone(),
            workspace_dir: workspace.path().display().to_string(),
            target_runtime: VerifyTargetRuntime::LocalVm,
            checklist: vec![VerifyStepSpec {
                id: "health".to_string(),
                label: "Health".to_string(),
                kind: VerifyStepKind::HttpHealthCheck(HttpHealthCheckSpec {
                    url: "http://127.0.0.1:4173/health".to_string(),
                    expected_status_min: 200,
                    expected_status_max: 299,
                    timeout_secs: 1,
                    poll_interval_ms: 100,
                }),
            }],
            record_video: false,
            attach_to_pr: false,
            vm_id: Some("e".repeat(64)),
            github_host: None,
        })
        .unwrap();
    assert_eq!(rec_curl.state, VerifyPrRunState::Failed);
    assert_eq!(rec_curl.steps[0].status, VerifyStepStatus::Failed);

    // 2. P0 #3: Cleanup exit failure MUST be reported (not silently ignored).
    let fail_cleanup_transport = Arc::new(RecordingGuestTransport {
        fail_cleanup: true,
        ..RecordingGuestTransport::with_head(&head_sha)
    });
    let coord_cleanup = VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        Arc::new(LocalAndVmVerifyBackend::with_guest_transport(
            fail_cleanup_transport,
        )),
    );
    let rec_cleanup = coord_cleanup
        .execute_run_sync(VerifyPrRequest {
            repo_slug: "terminalx-ai/terminalx".to_string(),
            pr_number: 97,
            branch: "feat/cleanup-err".to_string(),
            head_sha: head_sha.clone(),
            workspace_dir: workspace.path().display().to_string(),
            target_runtime: VerifyTargetRuntime::LocalVm,
            checklist: vec![VerifyStepSpec {
                id: "ok".to_string(),
                label: "Ok".to_string(),
                kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                    command: "echo".to_string(),
                    args: vec!["ok".to_string()],
                    cwd_relative: None,
                    timeout_secs: 15,
                    expected_exit_code: 0,
                    capture_frame_after: false,
                }),
            }],
            record_video: false,
            attach_to_pr: false,
            vm_id: Some("f".repeat(64)),
            github_host: None,
        })
        .unwrap();
    assert_eq!(rec_cleanup.state, VerifyPrRunState::Failed);
    assert!(rec_cleanup
        .error
        .as_deref()
        .unwrap_or("")
        .contains("cleanup"));

    // 3. P1 #14: Cancellation during provisioning terminates as Cancelled.
    let (conn_tx, conn_rx) = mpsc::sync_channel(1);
    let slow_conn_transport = Arc::new(RecordingGuestTransport {
        connect_delay_ms: 2_000,
        on_connect_enter: Some(Mutex::new(Some(conn_tx))),
        ..RecordingGuestTransport::with_head(&head_sha)
    });
    let coord_cancel = Arc::new(VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        Arc::new(LocalAndVmVerifyBackend::with_guest_transport(
            slow_conn_transport,
        )),
    ));
    let queued = coord_cancel
        .start_run(VerifyPrRequest {
            repo_slug: "terminalx-ai/terminalx".to_string(),
            pr_number: 98,
            branch: "feat/cancel-provision".to_string(),
            head_sha,
            workspace_dir: workspace.path().display().to_string(),
            target_runtime: VerifyTargetRuntime::LocalVm,
            checklist: vec![VerifyStepSpec {
                id: "ok".to_string(),
                label: "Ok".to_string(),
                kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                    command: "echo".to_string(),
                    args: vec!["ok".to_string()],
                    cwd_relative: None,
                    timeout_secs: 15,
                    expected_exit_code: 0,
                    capture_frame_after: false,
                }),
            }],
            record_video: false,
            attach_to_pr: false,
            vm_id: Some("1".repeat(64)),
            github_host: None,
        })
        .unwrap();
    conn_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("entered verify_and_connect");
    let _ = coord_cancel.cancel_run(&queued.run_id).unwrap();
    let mut final_rec = coord_cancel.get_run(&queued.run_id).unwrap();
    for _ in 0..100 {
        final_rec = coord_cancel.get_run(&queued.run_id).unwrap();
        if final_rec.state.is_terminal() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(final_rec.state, VerifyPrRunState::Cancelled);
}

#[test]
fn recorder_trims_idle_gaps_writes_captions_vtt_and_falls_back_gracefully_without_tts_or_ffmpeg() {
    use super::recorder::NarrationMode;

    let runs_root = TempDir::new().unwrap();
    let mut rec = WalkthroughRecorder::new(runs_root.path(), "vpr-trim-caption-only").unwrap();
    let png = minimal_valid_png_bytes();

    rec.record_frame_with_caption(
        "Expired code check",
        "expired-code-error",
        png,
        FrameFormat::Png,
        Some("expired-code"),
        "2026-12-30T10:00:00Z",
        Some("An expired code shows an error and keeps focus in the field"),
    )
    .unwrap();
    rec.record_frame_with_caption(
        "Valid code check",
        "valid-code-success",
        png,
        FrameFormat::Png,
        Some("valid-code"),
        "2026-12-30T10:00:45Z",
        Some("Entering a fresh code completes sign-in cleanly"),
    )
    .unwrap();
    rec.record_frame_with_caption(
        "Redirect check",
        "post-login-home",
        png,
        FrameFormat::Png,
        Some("post-login"),
        "2026-12-30T10:01:30Z",
        Some("The dashboard loads without console errors"),
    )
    .unwrap();

    let artifact = rec.finalize_with_options(true, None, None).unwrap();
    assert_eq!(artifact.mode, WalkthroughMode::StoryboardFallback);
    assert_eq!(artifact.narration_mode, NarrationMode::CaptionsOnly);
    assert!(!artifact.has_audio_track);
    assert!(artifact.audio_path.is_none());
    assert!(
        artifact.trimmed_idle_ms >= 80_000,
        "expected >= 80s trimmed idle time, got {}ms",
        artifact.trimmed_idle_ms
    );
    let total_duration = artifact.duration_ms.expect("assembled duration_ms");
    assert!(
        (4_500..=12_000).contains(&total_duration),
        "expected tight trimmed duration between 4.5s and 12s, got {total_duration}ms"
    );

    assert_eq!(artifact.frames.len(), 3);
    assert_eq!(
        artifact.frames[0].caption.as_deref(),
        Some("An expired code shows an error and keeps focus in the field")
    );
    assert_eq!(artifact.frames[0].offset_ms, Some(0));
    let first_dur = artifact.frames[0].duration_ms.expect("first frame duration");
    assert_eq!(artifact.frames[1].offset_ms, Some(first_dur));

    let captions_path = artifact
        .captions_path
        .as_deref()
        .expect("captions.vtt path");
    let vtt = fs::read_to_string(captions_path).unwrap();
    assert!(vtt.starts_with("WEBVTT"));
    assert!(vtt.contains("An expired code shows an error and keeps focus in the field"));
    assert!(vtt.contains("Entering a fresh code completes sign-in cleanly"));
    assert!(vtt.contains("The dashboard loads without console errors"));
}

#[cfg(unix)]
#[test]
fn recorder_synthesizes_local_speech_track_and_assembles_compact_video_with_mock_tts_and_ffmpeg() {
    use std::os::unix::fs::PermissionsExt;
    use super::recorder::{NarrationMode, MAX_DEMO_VIDEO_BYTES};

    let runs_root = TempDir::new().unwrap();
    let bin_dir = TempDir::new().unwrap();

    // Mock local on-device TTS binary (espeak-ng style: `-w <out.wav> <text>`) that
    // also asserts no external API key env var is required or injected.
    let mock_tts = bin_dir.path().join("espeak-ng");
    fs::write(
        &mock_tts,
        "#!/bin/sh\nout=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-w\" ]; then\n    out=\"$2\"; shift 2; continue\n  fi\n  shift\ndone\nprintf 'RIFF$\\000\\000\\000WAVEfmt \\020\\000\\000\\000\\001\\000\\001\\000\\042\\126\\000\\000\\104\\254\\000\\000\\002\\000\\020\\000data\\000\\000\\000\\000' > \"$out\"\n",
    )
    .unwrap();
    fs::set_permissions(&mock_tts, fs::Permissions::from_mode(0o755)).unwrap();

    // Mock ffmpeg binary that records its args and writes a compact fake MP4 under 4 MB.
    let args_log = bin_dir.path().join("ffmpeg-args.txt");
    let mock_ffmpeg = bin_dir.path().join("ffmpeg");
    fs::write(
        &mock_ffmpeg,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nprintf 'ftypmp42compact-demo' > walkthrough.mp4\n",
            args_log.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&mock_ffmpeg, fs::Permissions::from_mode(0o755)).unwrap();

    let mut rec = WalkthroughRecorder::new(runs_root.path(), "vpr-speech-video").unwrap();
    let png = minimal_valid_png_bytes();
    rec.record_frame_with_caption(
        "Check",
        "step-1",
        png,
        FrameFormat::Png,
        Some("s1"),
        "2026-12-30T10:00:00Z",
        Some("Expired code keeps focus in the input"),
    )
    .unwrap();
    rec.record_frame_with_caption(
        "Check",
        "step-2",
        png,
        FrameFormat::Png,
        Some("s2"),
        "2026-12-30T10:00:50Z",
        Some("Valid code signs in and opens the dashboard"),
    )
    .unwrap();

    let artifact = rec
        .finalize_with_options(true, Some(&mock_ffmpeg), Some(&mock_tts))
        .unwrap();
    assert_eq!(artifact.mode, WalkthroughMode::Video);
    assert_eq!(artifact.narration_mode, NarrationMode::CaptionsAndSpeech);
    assert!(artifact.has_audio_track);
    assert!(artifact.audio_path.as_deref().is_some_and(|p| Path::new(p).is_file()));
    let video_size = artifact.video_byte_size.expect("video_byte_size");
    assert!(video_size > 0 && video_size <= MAX_DEMO_VIDEO_BYTES);

    // concat.txt should use tight trimmed durations (never the raw 50s gap).
    let concat_txt = fs::read_to_string(rec.run_dir().join("concat.txt")).unwrap();
    assert!(!concat_txt.contains("duration 50"));
    assert!(concat_txt.contains("duration "));

    let logged_args = fs::read_to_string(&args_log).unwrap();
    assert!(logged_args.contains("narration.wav"));
}

#[test]
fn rehearse_before_record_aborts_cleanly_on_failed_rehearsal_and_records_on_pass() {
    struct RehearsalBackend {
        fail_rehearsal: bool,
        browser_calls: Mutex<Vec<bool>>,
    }

    impl VerifyExecutionBackend for RehearsalBackend {
        fn provision_runtime(
            &self,
            ctx: &VerifyBackendContext,
            _cancel: &AtomicBool,
        ) -> Result<RuntimeProvisionHandle> {
            Ok(RuntimeProvisionHandle {
                runtime: ctx.plan.request.target_runtime,
                runtime_id: "local-host-test".to_string(),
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
            _step: &ShellCommandSpec,
            _cancel: &AtomicBool,
        ) -> Result<StepExecutionOutcome> {
            unreachable!()
        }
        fn run_http_health_check(
            &self,
            _ctx: &VerifyBackendContext,
            _handle: &RuntimeProvisionHandle,
            _step: &HttpHealthCheckSpec,
            _cancel: &AtomicBool,
        ) -> Result<StepExecutionOutcome> {
            unreachable!()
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
                    stderr: "Expected error banner not found".to_string(),
                    frames: Vec::new(),
                    error: Some("Assertion failed during rehearsal".to_string()),
                });
            }
            let frames = if step.capture_screenshot {
                vec![CapturedFramePayload {
                    label: "expired-code".to_string(),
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
                stdout: "CHECK_PASS: An expired code shows an error and keeps focus in the field"
                    .to_string(),
                stderr: String::new(),
                frames,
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
            unreachable!()
        }
        fn publish_pr_comment(&self, _req: &PublishCommentRequest) -> Result<PrCommentPublication> {
            unreachable!()
        }
        fn ffmpeg_binary(&self) -> Option<PathBuf> {
            None
        }
        fn tts_binary(&self) -> Option<PathBuf> {
            None
        }
    }

    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let make_req = || VerifyPrRequest {
        repo_slug: "acme/auth-web".to_string(),
        pr_number: 418,
        branch: "feat/expired-code".to_string(),
        head_sha: "abcdef1234567890abcdef1234567890abcdef12".to_string(),
        workspace_dir: workspace.path().display().to_string(),
        target_runtime: VerifyTargetRuntime::LocalHost,
        checklist: vec![VerifyStepSpec {
            id: "expired-code".to_string(),
            label: "Expired code flow".to_string(),
            kind: VerifyStepKind::BrowserFlow(BrowserFlowSpec {
                url: "http://127.0.0.1:4173/login".to_string(),
                actions: vec![
                    BrowserFlowAction::AssertText {
                        text: "Code expired".to_string(),
                        selector: None,
                    },
                    BrowserFlowAction::CaptureScreenshot {
                        label: "expired-code-shot".to_string(),
                    },
                ],
                timeout_secs: 30,
                capture_screenshot: true,
                rehearse_before_record: true,
                narration_caption: Some(
                    "An expired code shows an error and keeps focus in the field".to_string(),
                ),
            }),
        }],
        record_video: true,
        attach_to_pr: false,
        vm_id: None,
        github_host: None,
    };

    // Case 1: failed rehearsal aborts BEFORE recording pass runs.
    let fail_backend = Arc::new(RehearsalBackend {
        fail_rehearsal: true,
        browser_calls: Mutex::new(Vec::new()),
    });
    let coord_fail = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), fail_backend.clone());
    let failed_rec = coord_fail.execute_run_sync(make_req()).unwrap();
    assert_eq!(failed_rec.state, VerifyPrRunState::Failed);
    assert_eq!(*fail_backend.browser_calls.lock().unwrap(), vec![false]);
    assert!(failed_rec.steps[0].frame_paths.is_empty());
    assert!(failed_rec.steps[0].passed_checks.is_empty());
    assert!(failed_rec
        .walkthrough
        .as_ref()
        .is_none_or(|wt| wt.frames.is_empty()));

    // Case 2: passing rehearsal proceeds to recording pass, populates plain-word checks & clean redaction.
    let pass_backend = Arc::new(RehearsalBackend {
        fail_rehearsal: false,
        browser_calls: Mutex::new(Vec::new()),
    });
    let coord_pass = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), pass_backend.clone());
    let passed_rec = coord_pass.execute_run_sync(make_req()).unwrap();
    assert_eq!(passed_rec.state, VerifyPrRunState::Passed);
    assert_eq!(
        *pass_backend.browser_calls.lock().unwrap(),
        vec![false, true]
    );
    assert_eq!(
        passed_rec.steps[0].passed_checks,
        vec!["An expired code shows an error and keeps focus in the field".to_string()]
    );
    assert!(passed_rec.redaction_clean);
    assert_eq!(passed_rec.private_strings_found, 0);
    let wt = passed_rec.walkthrough.as_ref().expect("walkthrough");
    assert_eq!(wt.frames.len(), 1);
    assert_eq!(
        wt.frames[0].caption.as_deref(),
        Some("An expired code shows an error and keeps focus in the field")
    );

    let md = render_pr_verification_markdown(&passed_rec);
    assert!(md.contains("An expired code shows an error and keeps focus in the field"));
    assert!(md.contains("captions.vtt"));
    assert!(!md.contains(&workspace.path().display().to_string()));
}

#[test]
fn redaction_summary_counts_scrubbed_secrets_and_marks_run_not_clean() {
    let workspace = TempDir::new().unwrap();
    let runs_root = TempDir::new().unwrap();
    let backend = Arc::new(MockVerifyBackend {
        fail_shell_with_secret: true,
        ..Default::default()
    });
    let coord = VerifyPrCoordinator::new(runs_root.path().to_path_buf(), backend);
    let mut req = sample_request(workspace.path());
    req.attach_to_pr = false;
    let record = coord.execute_run_sync(req).unwrap();

    assert!(!record.redaction_clean);
    assert!(
        record.private_strings_found >= 3,
        "expected >= 3 scrubbed secrets, got {}",
        record.private_strings_found
    );
}
