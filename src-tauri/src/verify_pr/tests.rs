//! Comprehensive deterministic unit tests for the Verify & Record PR engine.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Result};
use tempfile::TempDir;

use super::plan::{
    suggest_verification_plan, validate_and_resolve_plan, BrowserFlowAction, BrowserFlowSpec,
    HttpHealthCheckSpec, ShellCommandSpec, VerifyPrRequest, VerifyStepKind, VerifyStepSpec,
    VerifyTargetRuntime, VisualAssertSpec,
};
use super::recorder::{
    minimal_valid_png_bytes, prune_old_runs, prune_old_runs_preserving, FrameFormat,
    WalkthroughMode, WalkthroughRecorder,
};
use super::report::{
    publish_idempotent_pr_comment_with, render_pr_verification_markdown, PrCommentPublication,
    PublishCommentRequest, PR_COMMENT_MARKER,
};
use super::runner::{
    bounded_redacted_tail, redact_secrets, CapturedFramePayload, CheckoutOutcome,
    RuntimeProvisionHandle, StepExecutionOutcome, VerifyBackendContext, VerifyExecutionBackend,
    VerifyPrCoordinator, VerifyPrRunState, VerifyStepStatus,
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
            ffmpeg_path: None,
            published_comments: Mutex::new(Vec::new()),
            cleanup_count: AtomicUsize::new(0),
        }
    }
}

impl VerifyExecutionBackend for MockVerifyBackend {
    fn provision_runtime(&self, ctx: &VerifyBackendContext) -> Result<RuntimeProvisionHandle> {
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

    fn cleanup_runtime(&self, _ctx: &VerifyBackendContext, _handle: &RuntimeProvisionHandle) {
        self.cleanup_count.fetch_add(1, Ordering::SeqCst);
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
    let backend = Arc::new(MockVerifyBackend {
        sleep_shell_ms: 400,
        ..Default::default()
    });
    let coord = Arc::new(VerifyPrCoordinator::new(
        runs_root.path().to_path_buf(),
        backend.clone(),
    ));

    let mut req = sample_request(workspace.path());
    req.attach_to_pr = false;
    let queued = coord.start_run(req).unwrap();

    // Give worker a moment to enter RunningChecklist, then cancel.
    std::thread::sleep(Duration::from_millis(40));
    let _ = coord.cancel_run(&queued.run_id).unwrap();

    // Wait for worker thread to finish cleanup and publish terminal Cancelled state.
    let mut final_record = coord.get_run(&queued.run_id).unwrap();
    for _ in 0..80 {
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
            .contains("guest execution backend"));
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
