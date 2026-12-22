//! Semantic PR Review ("Review 2.0") backend engine.
//!
//! Provides:
//! - Structured unified git diff parsing with symbol extraction (`parser`)
//! - Within-file and cross-file pure/edited move & copy detection (`move_detect`)
//! - Cross-file semantic hunk grouping ordered by review impact (`grouping`)
//! - Deterministic static bug catcher, BYO-harness AI review prompt builder,
//!   strict JSON findings parser, and 1-click autofix payload builder (`bug_catcher`)

pub mod bug_catcher;
pub mod grouping;
pub mod move_detect;
pub mod parser;
pub mod pr_comment;

#[cfg(test)]
mod tests;

use std::io::Read;
use std::path::Path;
use std::process::Stdio;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

pub use bug_catcher::{
    AiReviewPrompt, AutofixPayload, FindingCategory, FindingSeverity, ParsedAiFindings,
    ReviewFinding, MAX_AI_PROMPT_CHARS,
};
pub use grouping::{HunkRole, ReviewImpact, SemanticGroupKind, SemanticHunkGroup, SemanticHunkRef};
pub use move_detect::{
    FileMoveSummary, HunkChangeKind, MoveBlockKind, MoveBlockMatch, MoveCopyAnnotation,
    MoveDetectionSummary,
};
pub use parser::{DiffFile, DiffHunk, DiffLine, DiffLineKind, FileChangeStatus};
pub use pr_comment::{
    build_inline_comment_payload, contains_truncated_pem_private_key, parse_remote_repo_target,
    post_inline_review_comment, post_inline_review_comment_with,
    post_inline_review_comment_with_context, redact_inline_comment_secrets, validate_repo_target,
    InlineReviewCommentPayload, InlineReviewCommentRequest, InlineReviewCommentResult, RepoTarget,
    MAX_INLINE_COMMENT_BYTES, REDACTED_SECRET_MARKER,
};

/// Schema version for [`SemanticReviewReport`].
pub const REPORT_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticReviewSummary {
    pub total_files: usize,
    pub total_hunks: usize,
    pub total_groups: usize,
    pub total_additions: usize,
    pub total_deletions: usize,
    pub pure_move_line_count: usize,
    pub edited_move_line_count: usize,
    pub copied_line_count: usize,
    pub logic_changed_line_count: usize,
    pub refactor_ratio: f64,
    pub critical_finding_count: usize,
    pub warning_finding_count: usize,
    pub info_finding_count: usize,
    pub high_impact_group_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticReviewReport {
    pub version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_ref: Option<String>,
    pub files: Vec<DiffFile>,
    pub groups: Vec<SemanticHunkGroup>,
    pub move_detection: MoveDetectionSummary,
    pub static_findings: Vec<ReviewFinding>,
    pub summary: SemanticReviewSummary,
}

/// Maximum wall-clock duration allowed for loading a diff via `git diff`.
pub const GIT_DIFF_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum stderr bytes retained when `git diff` exits with an error.
const MAX_GIT_STDERR_BYTES: usize = 8 * 1024;

/// Run the full pure-Rust semantic review pipeline on a unified diff string,
/// rejecting diffs that exceed [`parser::MAX_DIFF_BYTES`] upfront before parsing.
pub fn try_analyze_unified_diff(
    raw_diff: &str,
    base_ref: Option<String>,
    head_ref: Option<String>,
) -> Result<SemanticReviewReport> {
    let files = parser::try_parse_unified_diff(raw_diff)?;
    Ok(analyze_parsed_files(files, base_ref, head_ref))
}

/// Run the full pure-Rust semantic review pipeline on a unified diff string.
pub fn analyze_unified_diff(
    raw_diff: &str,
    base_ref: Option<String>,
    head_ref: Option<String>,
) -> SemanticReviewReport {
    let files = parser::parse_unified_diff(raw_diff);
    analyze_parsed_files(files, base_ref, head_ref)
}

fn analyze_parsed_files(
    files: Vec<DiffFile>,
    base_ref: Option<String>,
    head_ref: Option<String>,
) -> SemanticReviewReport {
    let move_detection = move_detect::detect_moves_and_copies(&files);
    let static_findings = bug_catcher::run_static_analyzer(&files);
    let groups = grouping::build_semantic_groups(&files, &move_detection, &static_findings);

    let total_hunks: usize = files.iter().map(|f| f.hunks.len()).sum();
    let total_additions: usize = files.iter().map(|f| f.additions).sum();
    let total_deletions: usize = files.iter().map(|f| f.deletions).sum();

    let mut critical_finding_count = 0usize;
    let mut warning_finding_count = 0usize;
    let mut info_finding_count = 0usize;
    for finding in &static_findings {
        match finding.severity {
            FindingSeverity::Critical => critical_finding_count += 1,
            FindingSeverity::Warning => warning_finding_count += 1,
            FindingSeverity::Info => info_finding_count += 1,
        }
    }
    let high_impact_group_count = groups
        .iter()
        .filter(|g| g.impact == ReviewImpact::High)
        .count();

    let summary = SemanticReviewSummary {
        total_files: files.len(),
        total_hunks,
        total_groups: groups.len(),
        total_additions,
        total_deletions,
        pure_move_line_count: move_detection.pure_move_line_count,
        edited_move_line_count: move_detection.edited_move_line_count,
        copied_line_count: move_detection.copied_line_count,
        logic_changed_line_count: move_detection.logic_changed_line_count,
        refactor_ratio: move_detection.refactor_ratio,
        critical_finding_count,
        warning_finding_count,
        info_finding_count,
        high_impact_group_count,
    };

    SemanticReviewReport {
        version: REPORT_VERSION,
        base_ref,
        head_ref,
        files,
        groups,
        move_detection,
        static_findings,
        summary,
    }
}

/// Validate a git revision reference before passing it to `git diff`.
pub fn validate_git_ref(kind: &str, value: &str) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
        || trimmed.contains("..") && trimmed.contains(' ')
    {
        bail!("Invalid git {kind} reference.");
    }
    Ok(trimmed.to_string())
}

/// Load a unified diff from a local git repository using TerminalX's safe git runner.
pub fn load_git_diff(
    cwd: &Path,
    base_ref: Option<&str>,
    head_ref: Option<&str>,
) -> Result<String> {
    if !cwd.is_dir() {
        bail!("Workspace directory does not exist.");
    }

    let base = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => Some(validate_git_ref("base", r)?),
        None => None,
    };
    let head = match head_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => Some(validate_git_ref("head", r)?),
        None => None,
    };

    let mut args: Vec<String> = vec![
        "diff".to_string(),
        "--no-ext-diff".to_string(),
        "--no-textconv".to_string(),
        "--no-color".to_string(),
        "--find-renames".to_string(),
        "--unified=3".to_string(),
    ];

    match (base, head) {
        (Some(b), Some(h)) => {
            args.push(b);
            args.push(h);
        }
        (Some(b), None) => {
            args.push(b);
        }
        (None, Some(h)) => {
            args.push(h);
        }
        (None, None) => {
            args.push("HEAD".to_string());
        }
    }
    args.push("--".to_string());

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    load_git_diff_bounded(cwd, &arg_refs, parser::MAX_DIFF_BYTES, GIT_DIFF_TIMEOUT)
}

/// Spawn `git` with piped stdout and stream through `Read::take(max_bytes + 1)`
/// under a strict wall-clock deadline, killing and reaping the child process if
/// either the byte cap or timeout is exceeded.
fn load_git_diff_bounded(
    cwd: &Path,
    arg_refs: &[&str],
    max_bytes: usize,
    timeout: Duration,
) -> Result<String> {
    let _permit = crate::git_limiter::acquire_current();
    let mut cmd = crate::git::git_in(cwd, arg_refs);
    cmd.args(arg_refs)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .with_context(|| format!("Failed to spawn git {}", arg_refs.join(" ")))?;

    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        bail!("Missing stdout pipe from git diff.");
    };
    let Some(stderr) = child.stderr.take() else {
        let _ = child.kill();
        let _ = child.wait();
        bail!("Missing stderr pipe from git diff.");
    };

    let limit = max_bytes.saturating_add(1) as u64;
    let (tx, rx) = mpsc::sync_channel::<std::io::Result<Vec<u8>>>(1);
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut limited = stdout.take(limit);
        let mut chunk = [0u8; 64 * 1024];
        let res = loop {
            match limited.read(&mut chunk) {
                Ok(0) => break Ok(buf),
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) => break Err(err),
            }
        };
        let _ = tx.send(res);
    });

    let stderr_handle = std::thread::spawn(move || -> Vec<u8> {
        let mut captured = Vec::new();
        let mut scratch = [0u8; 4096];
        let mut stderr = stderr;
        loop {
            match stderr.read(&mut scratch) {
                Ok(0) => break,
                Ok(n) => {
                    let remaining = MAX_GIT_STDERR_BYTES.saturating_sub(captured.len());
                    if remaining > 0 {
                        captured.extend_from_slice(&scratch[..n.min(remaining)]);
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        captured
    });

    let deadline = Instant::now() + timeout;
    let stdout_bytes = match rx.recv_timeout(timeout) {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(err)) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Err(err).context("Failed reading git diff output");
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            bail!("git diff timed out after {} seconds.", timeout.as_secs());
        }
    };

    if stdout_bytes.len() > max_bytes {
        let _ = child.kill();
        let _ = child.wait();
        let _ = stdout_handle.join();
        let _ = stderr_handle.join();
        bail!("Diff exceeds maximum supported size ({max_bytes} bytes).");
    }

    let status = loop {
        match child.try_wait().context("Failed waiting for git diff")? {
            Some(status) => break status,
            None => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    bail!("git diff timed out after {} seconds.", timeout.as_secs());
                }
                let sleep_for = (deadline - now).min(Duration::from_millis(10));
                std::thread::sleep(sleep_for);
            }
        }
    };

    let _ = stdout_handle.join();
    let stderr_bytes = stderr_handle.join().unwrap_or_default();

    if !status.success() {
        let err = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        bail!(
            "git {}: {}",
            arg_refs.join(" "),
            if err.is_empty() {
                format!("exit {status}")
            } else {
                err
            }
        );
    }

    Ok(String::from_utf8_lossy(&stdout_bytes).into_owned())
}

// ---------------------------------------------------------------------------
// Desktop Tauri Commands
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn semantic_review_analyze_diff(
    window: tauri::WebviewWindow,
    cwd: Option<String>,
    base_ref: Option<String>,
    head_ref: Option<String>,
    raw_diff: Option<String>,
) -> std::result::Result<SemanticReviewReport, String> {
    crate::commands::require_main_window(&window)?;

    if let Some(ref text) = raw_diff {
        if text.len() > parser::MAX_DIFF_BYTES {
            return Err(format!(
                "Diff exceeds maximum supported size ({} bytes).",
                parser::MAX_DIFF_BYTES
            ));
        }
    }

    tokio::task::spawn_blocking(move || -> Result<SemanticReviewReport> {
        let diff_text = match raw_diff {
            Some(text) => text,
            None => {
                let dir = cwd
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| anyhow::anyhow!("Either 'rawDiff' or 'cwd' must be provided."))?;
                load_git_diff(Path::new(dir), base_ref.as_deref(), head_ref.as_deref())?
            }
        };
        try_analyze_unified_diff(&diff_text, base_ref, head_ref)
    })
    .await
    .map_err(|e| format!("semantic review task failed: {e}"))?
    .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn semantic_review_build_ai_prompt(
    window: tauri::WebviewWindow,
    report: SemanticReviewReport,
    harness: String,
    model: Option<String>,
    focus_group_id: Option<String>,
) -> std::result::Result<AiReviewPrompt, String> {
    crate::commands::require_main_window(&window)?;

    bug_catcher::build_ai_review_prompt(
        &report,
        &harness,
        model.as_deref(),
        focus_group_id.as_deref(),
        MAX_AI_PROMPT_CHARS,
    )
    .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn semantic_review_parse_ai_findings(
    window: tauri::WebviewWindow,
    raw_output: String,
    harness: String,
    model: Option<String>,
) -> std::result::Result<ParsedAiFindings, String> {
    crate::commands::require_main_window(&window)?;

    bug_catcher::parse_ai_findings(&raw_output, &harness, model.as_deref())
        .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn semantic_review_build_autofix_prompt(
    window: tauri::WebviewWindow,
    findings: Vec<ReviewFinding>,
    workspace_dir: Option<String>,
) -> std::result::Result<AutofixPayload, String> {
    crate::commands::require_main_window(&window)?;

    bug_catcher::build_autofix_payload(&findings, workspace_dir.as_deref())
        .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn semantic_review_post_inline_comment(
    window: tauri::WebviewWindow,
    workspace_path: String,
    pr_number: u64,
    commit_sha: String,
    file_path: String,
    line: u32,
    side: String,
    body: String,
    repo: Option<String>,
) -> std::result::Result<InlineReviewCommentResult, String> {
    crate::commands::require_main_window(&window)?;

    let req = InlineReviewCommentRequest {
        workspace_path,
        pr_number,
        commit_sha,
        file_path,
        line,
        side,
        body,
        repo,
    };

    tokio::task::spawn_blocking(crate::github_process::queued(move || {
        pr_comment::post_inline_review_comment(&req)
    }))
    .await
    .map_err(|e| format!("inline review comment task failed: {e}"))?
    .map_err(|e| {
        let (safe_err, _) = pr_comment::redact_inline_comment_secrets(&format!("{e:#}"));
        safe_err
    })
}
