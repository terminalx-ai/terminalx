//! 1-Click "Verify & Record PR" Cloud/VM workflow engine.
//!
//! Provides declarative PR verification plans, a thread-safe state-machine
//! orchestrator, walkthrough video/storyboard recording in private `0o700`
//! artifact directories, zero-private-info GitHub PR Markdown report rendering,
//! and idempotent PR comment attachment.

pub mod plan;
pub mod recorder;
pub mod report;
pub mod runner;

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

pub use plan::{
    is_loopback_ip, suggest_verification_plan, validate_and_resolve_plan, validate_vm_id,
    BrowserFlowAction, BrowserFlowSpec, DevServerHint, HttpHealthCheckSpec, ShellCommandSpec,
    SuggestedVerifyPlan, ValidatedVerifyPlan, VerifyPrRequest, VerifyRuntimeAvailability,
    VerifyStepKind, VerifyStepSpec, VerifyTargetRuntime, VisualAssertSpec,
};
pub use recorder::{
    detect_local_tts_binary, ensure_private_dir, minimal_valid_png_bytes, prune_old_runs,
    prune_old_runs_preserving, FrameFormat, NarrationMode, WalkthroughArtifact, WalkthroughFrame,
    WalkthroughMode, WalkthroughRecorder, DEFAULT_MAX_RETAINED_RUNS, MAX_DEMO_VIDEO_BYTES,
};
pub use report::{
    publish_idempotent_pr_comment, publish_idempotent_pr_comment_with,
    render_pr_verification_markdown, PrCommentPublication, PublishCommentRequest,
    PR_COMMENT_MARKER,
};
pub use runner::{
    bounded_redacted_tail, posix_shell_quote, redact_secrets, redact_secrets_with_count,
    scrub_private_paths, verify_pr_runtime_availability, CapturedFramePayload, CheckoutOutcome,
    GuestCommandOutput, GuestCommandTransport, GuestExecRequest, GuestVmSession,
    LocalAndVmVerifyBackend, PinnedSshConfig, RuntimeProvisionHandle, StepExecutionOutcome,
    TerminalXGuestTransport, VerifyBackendContext, VerifyExecutionBackend, VerifyPrCoordinator,
    VerifyPrRunRecord, VerifyPrRunState, VerifyPrRunSummary, VerifyStateTransition,
    VerifyStepResult, VerifyStepStatus, DEFAULT_OUTPUT_TAIL_BYTES,
};

/// Default private artifact root under `~/.raccoon/verify-pr/runs`.
pub fn default_runs_root() -> PathBuf {
    crate::store::root()
        .unwrap_or_else(|_| std::env::temp_dir().join("terminalx-verify-pr"))
        .join("verify-pr")
        .join("runs")
}

/// Process-wide coordinator singleton used by desktop Tauri commands.
pub fn coordinator() -> &'static Arc<VerifyPrCoordinator> {
    static COORDINATOR: OnceLock<Arc<VerifyPrCoordinator>> = OnceLock::new();
    COORDINATOR.get_or_init(|| {
        Arc::new(VerifyPrCoordinator::new(
            default_runs_root(),
            Arc::new(LocalAndVmVerifyBackend::new()),
        ))
    })
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn verify_pr_suggest_plan(
    window: tauri::WebviewWindow,
    workspace_dir: String,
    target_runtime: Option<VerifyTargetRuntime>,
) -> Result<SuggestedVerifyPlan, String> {
    crate::commands::require_main_window(&window)?;
    let runtime = target_runtime.unwrap_or(VerifyTargetRuntime::LocalHost);
    tokio::task::spawn_blocking(move || {
        let mut plan = suggest_verification_plan(Path::new(&workspace_dir), runtime);
        plan.runtime_availability = Some(verify_pr_runtime_availability());
        plan
    })
    .await
    .map_err(|e| format!("verify_pr_suggest_plan task failed: {e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn verify_pr_start(
    window: tauri::WebviewWindow,
    request: VerifyPrRequest,
) -> Result<VerifyPrRunRecord, String> {
    crate::commands::require_main_window(&window)?;
    let coord = Arc::clone(coordinator());
    tokio::task::spawn_blocking(move || coord.start_run(request))
        .await
        .map_err(|e| format!("verify_pr_start task failed: {e}"))?
        .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn verify_pr_status(
    window: tauri::WebviewWindow,
    run_id: String,
) -> Result<VerifyPrRunRecord, String> {
    crate::commands::require_main_window(&window)?;
    let coord = Arc::clone(coordinator());
    coord
        .get_run(&run_id)
        .ok_or_else(|| format!("Verification run '{run_id}' not found."))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn verify_pr_list_runs(
    window: tauri::WebviewWindow,
    repo_slug: Option<String>,
    pr_number: Option<u64>,
) -> Result<Vec<VerifyPrRunSummary>, String> {
    crate::commands::require_main_window(&window)?;
    let coord = Arc::clone(coordinator());
    Ok(coord.list_runs(repo_slug.as_deref(), pr_number))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn verify_pr_cancel(
    window: tauri::WebviewWindow,
    run_id: String,
) -> Result<VerifyPrRunRecord, String> {
    crate::commands::require_main_window(&window)?;
    let coord = Arc::clone(coordinator());
    coord.cancel_run(&run_id).map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn verify_pr_render_report(
    window: tauri::WebviewWindow,
    run_id: String,
) -> Result<String, String> {
    crate::commands::require_main_window(&window)?;
    let coord = Arc::clone(coordinator());
    coord.render_report(&run_id).map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn verify_pr_publish_comment(
    window: tauri::WebviewWindow,
    run_id: String,
) -> Result<PrCommentPublication, String> {
    crate::commands::require_main_window(&window)?;
    let coord = Arc::clone(coordinator());
    tokio::task::spawn_blocking(move || coord.publish_run_comment(&run_id))
        .await
        .map_err(|e| format!("verify_pr_publish_comment task failed: {e}"))?
        .map_err(|e| format!("{e:#}"))
}
