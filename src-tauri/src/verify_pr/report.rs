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
use super::runner::{redact_secrets, VerifyPrRunRecord, VerifyPrRunState, VerifyStepStatus};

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

    if let Some(err) = run.error.as_deref().filter(|s| !s.trim().is_empty()) {
        let safe_err = escape_md_cell(&redact_secrets(err));
        md.push_str(&format!("- **Summary:** {safe_err}\n"));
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
            let detail = if let Some(err) = step.error.as_deref().filter(|s| !s.trim().is_empty()) {
                escape_md_cell(&redact_secrets(err))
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

    // Redacted structured failure summary only: never publish raw command stdout/stderr tails
    // into public GitHub PR comments.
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
            if let Some(err) = step.error.as_deref().filter(|s| !s.trim().is_empty()) {
                md.push_str(&format!(
                    "- **Summary:** {}\n",
                    escape_md_cell(&redact_secrets(err))
                ));
            }
            md.push_str("\n_Raw command stdout/stderr logs remain local only and are omitted from PR comments._\n\n");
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
                        escape_md_cell(&redact_secrets(reason))
                    ));
                }
            }
            WalkthroughMode::Disabled => {
                md.push_str("- **Recording:** Disabled for this run\n");
            }
        }
        if !walkthrough.frames.is_empty() {
            md.push_str("\n| # | Milestone | Frame | Captured |\n");
            md.push_str("| --- | --- | --- | --- |\n");
            for frame in &walkthrough.frames {
                md.push_str(&format!(
                    "| {} | {} | `{}` | `{}` |\n",
                    frame.index,
                    escape_md_cell(&frame.milestone),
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
