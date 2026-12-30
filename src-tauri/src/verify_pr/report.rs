//! GitHub PR Markdown verification report rendering and idempotent comment publishing.
//!
//! Rendered Markdown strictly excludes local filesystem paths, credentials, and
//! raw secret patterns so comments published to public or shared PRs never leak
//! private host details.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::plan::{validate_github_host, validate_repo_slug};
use super::recorder::WalkthroughMode;
use super::runner::{
    redact_secrets, scrub_private_paths, VerifyPrRunRecord, VerifyPrRunState, VerifyStepResult,
    VerifyStepStatus,
};

/// HTML comment marker used to locate and update a single idempotent comment on the PR.
pub const PR_COMMENT_MARKER: &str = "<!-- terminalx-verify-pr -->";
const MAX_PR_COMMENT_BYTES: usize = 65_536;
const GH_COMMENT_TIMEOUT: Duration = Duration::from_secs(60);

/// Input for publishing or updating a PR verification comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishCommentRequest {
    pub repo_slug: String,
    pub pr_number: u64,
    pub github_host: String,
    pub body: String,
}

/// Outcome of creating or updating the idempotent PR verification comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCommentPublication {
    pub comment_id: u64,
    pub url: String,
    pub updated_existing: bool,
    pub published_at: String,
}

fn escape_md_cell(text: &str) -> String {
    text.replace('|', "\\|")
        .replace('\r', "")
        .replace('\n', " ")
        .trim()
        .to_string()
}

fn format_duration_ms(ms: u64) -> String {
    if ms < 1000 {
        format!("{ms}ms")
    } else if ms < 60_000 {
        format!("{:.1}s", (ms as f64) / 1000.0)
    } else {
        let secs = ms / 1000;
        format!("{}m {}s", secs / 60, secs % 60)
    }
}

fn short_sha(sha: &str) -> &str {
    let trimmed = sha.trim();
    if trimmed.len() >= 7 {
        &trimmed[..7]
    } else {
        trimmed
    }
}

fn sanitize_path_basename(raw_path: &str) -> String {
    Path::new(raw_path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("artifact")
        .to_string()
}

/// Map a step failure into a strictly allowlisted, non-sensitive public error
/// category. Raw SSH, Git, curl, or shell stderr strings MUST NEVER be
/// published into GitHub PR comments.
fn public_step_error_category(step: &VerifyStepResult) -> String {
    if step.status == VerifyStepStatus::Cancelled {
        return "Step cancelled".to_string();
    }
    let lower = step
        .error
        .as_deref()
        .unwrap_or("")
        .to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        return "Step timed out".to_string();
    }
    if lower.contains("cancelled") || lower.contains("canceled") {
        return "Step cancelled".to_string();
    }
    if lower.contains("transport")
        || lower.contains("guest vm")
        || lower.contains("unreachable")
        || lower.contains("not running")
        || lower.contains("ssh")
        || lower.contains("container")
    {
        return "Guest transport error".to_string();
    }
    if lower.contains("symlink")
        || lower.contains("escapes")
        || lower.contains("working directory")
    {
        return "Invalid working directory".to_string();
    }
    if step.kind == "httpHealthCheck" {
        return match step.http_status {
            Some(status) => format!("HTTP health check failed (status {status})"),
            None => "HTTP health check failed".to_string(),
        };
    }
    if step.kind == "browserFlow" {
        return match step.http_status {
            Some(status) => format!("Browser flow failed (status {status})"),
            None => "Browser flow failed".to_string(),
        };
    }
    if step.kind == "visualAssert" {
        return match step.http_status {
            Some(status) => format!("Visual assertion failed (status {status})"),
            None => "Visual assertion failed".to_string(),
        };
    }
    if let Some(code) = step.exit_code {
        return format!("Step exited with code {code}");
    }
    "Step failed (see local diagnostics)".to_string()
}

/// Map a run-level error into a strictly allowlisted, non-sensitive public
/// summary category so raw transport/git/shell diagnostics never leave the host.
fn public_run_error_category(run: &VerifyPrRunRecord, failed_count: usize) -> Option<String> {
    if run.state == VerifyPrRunState::Cancelled {
        return Some("Verification run cancelled".to_string());
    }
    let err = run.error.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if err.is_none() && failed_count == 0 {
        return None;
    }
    let lower = err.unwrap_or("").to_ascii_lowercase();
    if lower.contains("provisioning")
        || lower.contains("refusing to fall back")
        || lower.contains("guest transport")
        || lower.contains("unreachable")
        || lower.contains("not running")
        || lower.contains("ssh")
    {
        return Some("Guest runtime provisioning or transport error".to_string());
    }
    if lower.contains("checkout")
        || lower.contains("branch")
        || lower.contains("commit")
        || lower.contains("archive")
        || lower.contains("bundle")
    {
        return Some("Branch checkout failed".to_string());
    }
    if lower.contains("cleanup") {
        return Some("Guest cleanup error (see local diagnostics)".to_string());
    }
    if lower.contains("timed out") || lower.contains("timeout") {
        return Some("Verification step timed out".to_string());
    }
    if lower.contains("publish") {
        return Some("PR comment publication failed".to_string());
    }
    if failed_count > 0 {
        return Some(format!(
            "{failed_count} verification step{} failed",
            if failed_count == 1 { "" } else { "s" }
        ));
    }
    Some("Verification run failed (see local diagnostics)".to_string())
}

fn public_walkthrough_fallback_note(reason: &str) -> &'static str {
    let lower = reason.to_ascii_lowercase();
    if lower.contains("ffmpeg") {
        "FFmpeg unavailable; generated storyboard keyframes."
    } else if lower.contains("no frames") {
        "No frames captured for this run."
    } else {
        "Video encoding unavailable; generated storyboard keyframes."
    }
}

/// Render a crisp, zero-private-info GitHub PR verification Markdown comment.
pub fn render_pr_verification_markdown(run: &VerifyPrRunRecord) -> String {
    let badge = match run.state {
        VerifyPrRunState::Passed => "PASS",
        VerifyPrRunState::Failed => "FAIL",
        VerifyPrRunState::Cancelled => "CANCELLED",
        _ => "IN PROGRESS",
    };

    let status_icon = match run.state {
        VerifyPrRunState::Passed => "✅",
        VerifyPrRunState::Failed => "❌",
        VerifyPrRunState::Cancelled => "⏹️",
        _ => "⏳",
    };

    let effective_sha = run
        .runtime_handle
        .as_ref()
        .and_then(|h| h.checked_out_sha.as_deref())
        .unwrap_or(&run.request.head_sha);

    let total_duration = run
        .duration_ms
        .map(format_duration_ms)
        .unwrap_or_else(|| "—".to_string());

    let passed_count = run
        .steps
        .iter()
        .filter(|s| s.status == VerifyStepStatus::Passed)
        .count();
    let failed_count = run
        .steps
        .iter()
        .filter(|s| s.status == VerifyStepStatus::Failed)
        .count();
    let total_steps = run.steps.len();

    let mut md = String::with_capacity(2048);
    md.push_str(PR_COMMENT_MARKER);
    md.push('\n');
    md.push_str(&format!(
        "## {status_icon} TerminalX PR Verification: **{badge}**\n\n"
    ));
    md.push_str(&format!(
        "- **Branch:** `{}` (`{}`)\n",
        escape_md_cell(&run.request.branch),
        escape_md_cell(short_sha(effective_sha))
    ));
    md.push_str(&format!(
        "- **Runtime:** {}\n",
        run.request.target_runtime.display_label()
    ));
    md.push_str(&format!(
        "- **Steps:** {passed_count}/{total_steps} passed{}\n",
        if failed_count > 0 {
            format!(" ({failed_count} failed)")
        } else {
            String::new()
        }
    ));
    md.push_str(&format!("- **Duration:** {total_duration}\n"));

    if let Some(summary_cat) = public_run_error_category(run, failed_count) {
        md.push_str(&format!("- **Summary:** {summary_cat}\n"));
    }

    // Proven plain-word check outcomes (zero private paths or secrets).
    let mut proven_checks: Vec<String> = Vec::new();
    for step in &run.steps {
        if step.status != VerifyStepStatus::Passed {
            continue;
        }
        if step.passed_checks.is_empty() {
            let clean = scrub_private_paths(&redact_secrets(&step.label));
            if !clean.trim().is_empty() {
                proven_checks.push(escape_md_cell(&clean));
            }
        } else {
            for check in &step.passed_checks {
                let clean = scrub_private_paths(&redact_secrets(check));
                if !clean.trim().is_empty() {
                    proven_checks.push(escape_md_cell(&clean));
                }
            }
        }
    }
    if !proven_checks.is_empty() {
        md.push_str("\n### Checks\n\n");
        for check in &proven_checks {
            md.push_str(&format!("- ✓ {check}\n"));
        }
    }

    md.push_str("\n### Checklist Results\n\n");
    if run.steps.is_empty() {
        md.push_str("_No checklist steps were executed._\n");
    } else {
        md.push_str("| Step | Type | Status | Duration | Details |\n");
        md.push_str("| --- | --- | --- | --- | --- |\n");
        for step in &run.steps {
            let icon = match step.status {
                VerifyStepStatus::Passed => "✅ Passed",
                VerifyStepStatus::Failed => "❌ Failed",
                VerifyStepStatus::Skipped => "⏭️ Skipped",
                VerifyStepStatus::Cancelled => "⏹️ Cancelled",
                VerifyStepStatus::Running => "⏳ Running",
                VerifyStepStatus::Pending => "⬜ Pending",
            };
            let dur = step
                .duration_ms
                .map(format_duration_ms)
                .unwrap_or_else(|| "—".to_string());
            let detail = if step.status == VerifyStepStatus::Failed
                || step.error.as_deref().is_some_and(|s| !s.trim().is_empty())
            {
                public_step_error_category(step)
            } else if let Some(code) = step.exit_code {
                format!("exit {code}")
            } else if let Some(status) = step.http_status {
                format!("HTTP {status}")
            } else if !step.frame_paths.is_empty() {
                format!("{} frame(s) captured", step.frame_paths.len())
            } else {
                "—".to_string()
            };
            md.push_str(&format!(
                "| {} | `{}` | {} | {} | {} |\n",
                escape_md_cell(&step.label),
                escape_md_cell(&step.kind),
                icon,
                dur,
                detail
            ));
        }
    }

    // Allowlisted structured failure categories only: never publish raw command
    // stdout/stderr or raw transport/git/curl error text into public GitHub PR comments.
    let failed_steps: Vec<_> = run
        .steps
        .iter()
        .filter(|s| s.status == VerifyStepStatus::Failed)
        .collect();
    if !failed_steps.is_empty() {
        md.push_str("\n### Failure Summary\n\n");
        for step in failed_steps {
            let dur = step
                .duration_ms
                .map(format_duration_ms)
                .unwrap_or_else(|| "—".to_string());
            md.push_str(&format!(
                "<details>\n<summary>{} (`{}`)</summary>\n\n",
                escape_md_cell(&step.label),
                escape_md_cell(&step.step_id)
            ));
            md.push_str(&format!("- **Duration:** {dur}\n"));
            if let Some(code) = step.exit_code {
                md.push_str(&format!("- **Exit code:** `{code}`\n"));
            }
            if let Some(status) = step.http_status {
                md.push_str(&format!("- **HTTP status:** `{status}`\n"));
            }
            md.push_str(&format!(
                "- **Category:** {}\n",
                public_step_error_category(step)
            ));
            md.push_str("\n_Raw command stdout/stderr and transport diagnostics remain local only and are omitted from PR comments._\n\n");
            md.push_str("</details>\n\n");
        }
    }

    // Walkthrough artifact summary (basenames only; zero private host paths).
    if let Some(walkthrough) = &run.walkthrough {
        md.push_str("\n### Walkthrough Recording\n\n");
        match walkthrough.mode {
            WalkthroughMode::Video => {
                let video_name = walkthrough
                    .video_path
                    .as_deref()
                    .map(sanitize_path_basename)
                    .unwrap_or_else(|| "walkthrough.mp4".to_string());
                md.push_str(&format!(
                    "- **Recording:** `{video_name}` ({} captured frame{})\n",
                    walkthrough.frames.len(),
                    if walkthrough.frames.len() == 1 { "" } else { "s" }
                ));
            }
            WalkthroughMode::StoryboardFallback => {
                md.push_str(&format!(
                    "- **Recording:** Storyboard bundle (`storyboard.json`, `contact-sheet.json`; {} captured frame{})\n",
                    walkthrough.frames.len(),
                    if walkthrough.frames.len() == 1 { "" } else { "s" }
                ));
                if let Some(reason) = walkthrough.fallback_reason.as_deref() {
                    md.push_str(&format!(
                        "- **Note:** {}\n",
                        public_walkthrough_fallback_note(reason)
                    ));
                }
            }
            WalkthroughMode::Disabled => {
                md.push_str("- **Recording:** Disabled for this run\n");
            }
        }
        if let Some(captions_name) = walkthrough.captions_path.as_deref().map(sanitize_path_basename) {
            md.push_str(&format!("- **Captions:** `{captions_name}`\n"));
        }
        if let Some(dur_ms) = walkthrough.duration_ms {
            md.push_str(&format!("- **Demo length:** {}\n", format_duration_ms(dur_ms)));
        }
        if !walkthrough.frames.is_empty() {
            md.push_str("\n| # | Milestone | Frame | Captured |\n");
            md.push_str("| --- | --- | --- | --- |\n");
            for frame in &walkthrough.frames {
                let caption_or_milestone = frame
                    .caption
                    .as_deref()
                    .map(|c| scrub_private_paths(&redact_secrets(c)))
                    .unwrap_or_else(|| frame.milestone.clone());
                md.push_str(&format!(
                    "| {} | {} | `{}` | `{}` |\n",
                    frame.index,
                    escape_md_cell(&caption_or_milestone),
                    escape_md_cell(&frame.file_name),
                    escape_md_cell(&frame.captured_at)
                ));
            }
        }
    }

    md.push_str("\n---\n_Generated by TerminalX Verify & Record PR_\n");
    md
}

fn body_starts_with_marker(body: &str) -> bool {
    let trimmed = body.trim_start();
    match trimmed.strip_prefix(PR_COMMENT_MARKER) {
        Some(rest) => rest.is_empty() || rest.starts_with('\n') || rest.starts_with('\r'),
        None => false,
    }
}

fn parse_paginated_json_array(raw: &str) -> Result<Vec<Value>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    for parsed in serde_json::Deserializer::from_str(trimmed).into_iter::<Value>() {
        let value = parsed.context("parse GitHub PR comments response")?;
        match value {
            Value::Array(arr) => {
                for elem in arr {
                    if let Value::Array(nested) = elem {
                        items.extend(nested);
                    } else {
                        items.push(elem);
                    }
                }
            }
            other => bail!("Expected JSON array from GitHub PR comments API, got {other}"),
        }
    }
    Ok(items)
}

/// Publish or update a single idempotent verification comment on a GitHub PR
/// using the `gh` CLI.
pub fn publish_idempotent_pr_comment(req: &PublishCommentRequest) -> Result<PrCommentPublication> {
    publish_idempotent_pr_comment_with(req, run_gh_api)
}

/// Testable implementation of idempotent PR comment publishing with an injectable
/// `gh` runner (`args`, `stdin_json`) -> `stdout`.
pub fn publish_idempotent_pr_comment_with<F>(
    req: &PublishCommentRequest,
    mut run_gh: F,
) -> Result<PrCommentPublication>
where
    F: FnMut(&[&str], Option<&[u8]>) -> Result<String>,
{
    let (owner, repo) = validate_repo_slug(&req.repo_slug)?;
    if req.pr_number == 0 || req.pr_number > 999_999_999 {
        bail!("Invalid pull request number.");
    }
    let host = validate_github_host(Some(&req.github_host))?;
    if req.body.is_empty() || req.body.len() > MAX_PR_COMMENT_BYTES {
        bail!("PR verification comment body must be between 1 and {MAX_PR_COMMENT_BYTES} bytes.");
    }
    if !body_starts_with_marker(&req.body) {
        bail!("PR verification comment body must start with the idempotency marker.");
    }

    let viewer_raw = run_gh(&["api", "--hostname", &host, "user", "--jq", ".login"], None)?;
    let viewer_login = viewer_raw.trim();
    if viewer_login.is_empty() {
        bail!("Could not determine authenticated GitHub user login.");
    }

    let list_endpoint = format!(
        "repos/{owner}/{repo}/issues/{}/comments?per_page=100",
        req.pr_number
    );
    let existing_raw = run_gh(
        &["api", "--hostname", &host, "--paginate", &list_endpoint],
        None,
    )?;
    let existing_comments = parse_paginated_json_array(&existing_raw)?;
    let existing_id = existing_comments.iter().rev().find_map(|item| {
        let author = item
            .get("user")
            .and_then(|u| u.get("login"))
            .and_then(Value::as_str)?;
        if !author.eq_ignore_ascii_case(viewer_login) {
            return None;
        }
        let body = item.get("body").and_then(Value::as_str)?;
        if body_starts_with_marker(body) {
            item.get("id").and_then(Value::as_u64)
        } else {
            None
        }
    });

    let payload = serde_json::to_vec(&json!({ "body": req.body }))?;
    let (response_raw, updated_existing) = if let Some(comment_id) = existing_id {
        let patch_endpoint = format!("repos/{owner}/{repo}/issues/comments/{comment_id}");
        let raw = run_gh(
            &[
                "api",
                "--hostname",
                &host,
                "--method",
                "PATCH",
                &patch_endpoint,
                "--input",
                "-",
            ],
            Some(&payload),
        )?;
        (raw, true)
    } else {
        let post_endpoint = format!("repos/{owner}/{repo}/issues/{}/comments", req.pr_number);
        let raw = run_gh(
            &[
                "api",
                "--hostname",
                &host,
                "--method",
                "POST",
                &post_endpoint,
                "--input",
                "-",
            ],
            Some(&payload),
        )?;
        (raw, false)
    };

    let parsed: Value = serde_json::from_str(&response_raw)
        .context("parse GitHub comment creation/update response")?;
    let comment_id = parsed
        .get("id")
        .and_then(Value::as_u64)
        .ok_or_else(|| anyhow!("GitHub did not return a comment id."))?;
    let url = parsed
        .get("html_url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "https://{host}/{owner}/{repo}/pull/{}#issuecomment-{comment_id}",
                req.pr_number
            )
        });

    Ok(PrCommentPublication {
        comment_id,
        url,
        updated_existing,
        published_at: chrono::Utc::now().to_rfc3339(),
    })
}

fn run_gh_api(args: &[&str], stdin_bytes: Option<&[u8]>) -> Result<String> {
    let gh_bin = crate::binpath::resolve("gh")
        .ok_or_else(|| anyhow!("{}", crate::github::GH_MISSING))?;
    let mut cmd = Command::new(gh_bin);
    cmd.args(args)
        .env("PATH", crate::binpath::login_path())
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1");
    crate::github_pat::apply_to_command(&mut cmd);

    let output = crate::github_process::output(
        cmd,
        GH_COMMENT_TIMEOUT,
        stdin_bytes.map(|bytes| bytes.to_vec()),
    )
    .map_err(|e| anyhow!("gh api failed: {}", redact_secrets(&format!("{e:#}"))))?;

    if !output.status.success() {
        let stderr = redact_secrets(String::from_utf8_lossy(&output.stderr).trim());
        bail!(
            "{}",
            if stderr.is_empty() {
                "gh api failed".to_string()
            } else {
                stderr
            }
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}
