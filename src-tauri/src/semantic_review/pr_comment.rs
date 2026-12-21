//! Inline line-level GitHub PR review comments for Semantic Review.
//!
//! Validates all target coordinates strictly, redacts secrets/credentials/PEM
//! blocks before transmission, and posts comments via `gh api ... --input -`
//! so comment body text can never suffer shell or flag injection.

use std::path::Path;
use std::process::Command;
use std::sync::LazyLock;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Maximum byte length allowed for an inline PR review comment body (16 KiB).
pub const MAX_INLINE_COMMENT_BYTES: usize = 16 * 1024;

/// Maximum byte length allowed for a relative repository file path.
pub const MAX_FILE_PATH_BYTES: usize = 4096;

/// Maximum wall-clock duration allowed for a single `gh` CLI call.
const GH_INLINE_COMMENT_TIMEOUT: Duration = Duration::from_secs(60);

/// Input parameters for posting an inline line-level GitHub PR review comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineReviewCommentRequest {
    pub workspace_path: String,
    pub pr_number: u64,
    pub commit_sha: String,
    pub file_path: String,
    pub line: u32,
    pub side: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
}

/// JSON payload written to `gh api repos/{owner}/{repo}/pulls/{pr_number}/comments --input -`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InlineReviewCommentPayload {
    pub body: String,
    pub commit_id: String,
    pub path: String,
    pub line: u32,
    pub side: String,
}

/// Structured outcome returned to the frontend after posting an inline PR review comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineReviewCommentResult {
    pub comment_id: u64,
    pub url: String,
    pub path: String,
    pub line: u32,
    pub side: String,
    pub redacted_secrets_count: usize,
}

enum CommitShaInput {
    Full(String),
    Prefix(String),
}

struct RedactionRule {
    regex: Regex,
    replacement: &'static str,
}

static INLINE_SECRET_RULES: LazyLock<Vec<RedactionRule>> = LazyLock::new(|| {
    let patterns: &[(&str, &str)] = &[
        // Full multi-line PEM private key blocks.
        (
            r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
            "[REDACTED_PRIVATE_KEY]",
        ),
        // Truncated or standalone PEM private key headers.
        (
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
            "[REDACTED_PRIVATE_KEY]",
        ),
        // GitHub tokens (fine-grained and classic).
        (r"github_pat_[A-Za-z0-9_]{12,}", "[REDACTED_GH_TOKEN]"),
        (r"\bgh[pousr]_[A-Za-z0-9_]{16,}\b", "[REDACTED_GH_TOKEN]"),
        // API keys (OpenAI, Anthropic, Stripe, Google, etc.).
        (
            r"\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b",
            "[REDACTED_API_KEY]",
        ),
        (r"\bAIza[0-9A-Za-z_-]{35}\b", "[REDACTED_API_KEY]"),
        // Slack, AWS, GitLab, npm, PyPI tokens.
        (r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b", "[REDACTED_SLACK_TOKEN]"),
        (r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "[REDACTED_AWS_KEY]"),
        (
            r"\b(?:glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b",
            "[REDACTED_TOKEN]",
        ),
        // JWT tokens.
        (
            r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b",
            "[REDACTED_JWT]",
        ),
        // HTTP Authorization headers and Bearer tokens.
        (
            r#"(?i)(authorization\s*:\s*(?:bearer|basic|token)\s+)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']+)"#,
            "${1}[REDACTED]",
        ),
        (
            r"(?i)(\bbearer\s+)[A-Za-z0-9._~+/=-]{16,}",
            "${1}[REDACTED]",
        ),
        // Credentialed URLs (https://user:pass@host).
        (
            r"(https?://)([^:@/\s]+):([^@/\s]+)@",
            "${1}[REDACTED]:[REDACTED]@",
        ),
        // JSON double-quoted key-value secret fields.
        (
            r#"(?i)("(?:[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization))"\s*:\s*)"(?:[^"\\]|\\.)*""#,
            r#"${1}"[REDACTED]""#,
        ),
        // Single-quoted key-value secret fields.
        (
            r#"(?i)('(?:[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization))'\s*:\s*)'(?:[^'\\]|\\.)*'"#,
            "${1}'[REDACTED]'",
        ),
        // Key=value and key:value secret assignments.
        (
            r#"(?i)\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_KEY|CLIENT_SECRET)\s*[=:]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'`,;}\]]+)"#,
            "${1}[REDACTED]",
        ),
    ];

    patterns
        .iter()
        .filter_map(|(pat, rep)| {
            Regex::new(pat).ok().map(|regex| RedactionRule {
                regex,
                replacement: rep,
            })
        })
        .collect()
});

/// Redact tokens, API keys, passwords, credentialed URLs, and PEM private keys
/// from comment text before it can ever be sent to GitHub.
///
/// Returns `(redacted_text, redacted_secrets_count)`.
pub fn redact_inline_comment_secrets(input: &str) -> (String, usize) {
    let mut redacted_count = 0usize;

    // First scrub any locally configured GitHub PAT held in memory.
    let prior_placeholders = input.matches("[REDACTED").count();
    let mut scrubbed = crate::github_pat::redact(input);
    if scrubbed != input {
        let after_placeholders = scrubbed.matches("[REDACTED").count();
        redacted_count += after_placeholders.saturating_sub(prior_placeholders).max(1);
    }

    for rule in INLINE_SECRET_RULES.iter() {
        if !rule.regex.is_match(&scrubbed) {
            continue;
        }
        let mut rule_hits = 0usize;
        let next = rule
            .regex
            .replace_all(&scrubbed, |caps: &Captures| {
                let matched = &caps[0];
                if matched.contains("[REDACTED") {
                    return matched.to_string();
                }
                let mut expanded = String::new();
                caps.expand(rule.replacement, &mut expanded);
                if expanded != matched {
                    rule_hits += 1;
                }
                expanded
            })
            .into_owned();
        if rule_hits > 0 {
            redacted_count += rule_hits;
            scrubbed = next;
        }
    }

    (scrubbed, redacted_count)
}

pub fn validate_pr_number(pr_number: u64) -> Result<u64> {
    if pr_number == 0 || pr_number > 999_999_999 {
        bail!("Invalid pull request number. Expected a positive PR number.");
    }
    Ok(pr_number)
}

pub fn validate_line(line: u32) -> Result<u32> {
    if line == 0 {
        bail!("Invalid diff line number. Line must be greater than 0.");
    }
    Ok(line)
}

pub fn validate_side(side: &str) -> Result<String> {
    match side {
        "RIGHT" | "LEFT" => Ok(side.to_string()),
        _ => bail!("Invalid diff side. Expected strictly \"RIGHT\" or \"LEFT\"."),
    }
}

pub fn validate_relative_file_path(file_path: &str) -> Result<String> {
    if file_path.is_empty()
        || file_path.trim().is_empty()
        || file_path.len() > MAX_FILE_PATH_BYTES
    {
        bail!("Invalid file path. Path must be a non-empty relative path.");
    }
    if file_path.contains('\0') || file_path.chars().any(char::is_control) {
        bail!("Invalid file path. Control characters are not permitted.");
    }
    if file_path.starts_with('/')
        || file_path.ends_with('/')
        || file_path.contains('\\')
    {
        bail!("Invalid file path. Must be a normalized relative POSIX path.");
    }
    for (idx, segment) in file_path.split('/').enumerate() {
        if segment.is_empty() || segment == "." || segment == ".." {
            bail!("Invalid file path. Path traversal or empty segments are not permitted.");
        }
        if idx == 0 && segment.len() == 2 && segment.as_bytes()[1] == b':' {
            bail!("Invalid file path. Drive-prefixed paths are not permitted.");
        }
    }
    Ok(file_path.to_string())
}

pub fn validate_repo_slug(slug: &str) -> Result<(String, String)> {
    let trimmed = slug.trim();
    if trimmed.is_empty()
        || trimmed.len() > 200
        || trimmed.chars().any(char::is_control)
    {
        bail!("Invalid repository slug. Expected 'owner/repo'.");
    }
    let mut parts = trimmed.split('/');
    let owner = parts
        .next()
        .ok_or_else(|| anyhow!("Invalid repository slug. Expected 'owner/repo'."))?;
    let repo = parts
        .next()
        .ok_or_else(|| anyhow!("Invalid repository slug. Expected 'owner/repo'."))?;
    if parts.next().is_some() {
        bail!("Invalid repository slug. Expected 'owner/repo'.");
    }
    for segment in [owner, repo] {
        if segment.is_empty()
            || matches!(segment, "." | "..")
            || segment.starts_with('-')
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            bail!("Invalid repository slug. Expected 'owner/repo'.");
        }
    }
    Ok((owner.to_string(), repo.to_string()))
}

pub fn validate_strict_commit_sha(sha: &str) -> Result<String> {
    let trimmed = sha.trim();
    if trimmed.len() != 40 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("Invalid commit SHA. Expected a strict 40-character hexadecimal SHA.");
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn parse_commit_sha_input(sha: &str) -> Result<CommitShaInput> {
    let trimmed = sha.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("Invalid commit SHA. Expected a 40-character hexadecimal SHA.");
    }
    if trimmed.len() == 40 {
        return Ok(CommitShaInput::Full(trimmed.to_ascii_lowercase()));
    }
    if (7..40).contains(&trimmed.len()) {
        return Ok(CommitShaInput::Prefix(trimmed.to_ascii_lowercase()));
    }
    bail!("Invalid commit SHA. Expected a 40-character hexadecimal SHA.");
}

fn validate_workspace_path(workspace_path: &str) -> Result<String> {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().any(char::is_control) {
        bail!("Invalid workspace path.");
    }
    Ok(trimmed.to_string())
}

pub fn validate_and_redact_body(body: &str) -> Result<(String, usize)> {
    if body.contains('\0') {
        bail!("Comment body must not contain NUL bytes.");
    }
    if body.trim().is_empty() {
        bail!("Comment body must not be empty.");
    }
    if body.len() > MAX_INLINE_COMMENT_BYTES {
        bail!("Comment body exceeds maximum supported size ({MAX_INLINE_COMMENT_BYTES} bytes).");
    }
    let (redacted, count) = redact_inline_comment_secrets(body);
    if redacted.trim().is_empty() {
        bail!("Comment body must not be empty.");
    }
    if redacted.len() > MAX_INLINE_COMMENT_BYTES {
        bail!(
            "Redacted comment body exceeds maximum supported size ({MAX_INLINE_COMMENT_BYTES} bytes)."
        );
    }
    Ok((redacted, count))
}

/// Validate fields and build the GitHub REST API JSON payload with secret redaction.
pub fn build_inline_comment_payload(
    req: &InlineReviewCommentRequest,
    resolved_commit_sha: &str,
) -> Result<(InlineReviewCommentPayload, usize)> {
    validate_pr_number(req.pr_number)?;
    let commit_id = validate_strict_commit_sha(resolved_commit_sha)?;
    let path = validate_relative_file_path(&req.file_path)?;
    let line = validate_line(req.line)?;
    let side = validate_side(&req.side)?;
    let (body, redacted_count) = validate_and_redact_body(&req.body)?;

    Ok((
        InlineReviewCommentPayload {
            body,
            commit_id,
            path,
            line,
            side,
        },
        redacted_count,
    ))
}

/// Post an inline line-level PR review comment using the local `gh` CLI.
pub fn post_inline_review_comment(
    req: &InlineReviewCommentRequest,
) -> Result<InlineReviewCommentResult> {
    let workspace = validate_workspace_path(&req.workspace_path)?;
    let workspace_dir = Path::new(&workspace);
    if !workspace_dir.is_dir() {
        bail!("Workspace directory does not exist.");
    }
    post_inline_review_comment_with(req, run_gh_in_workspace)
}

/// Testable implementation of inline PR review comment posting with an injectable
/// `gh` command runner `(cwd, args, stdin_json) -> stdout`.
pub fn post_inline_review_comment_with<F>(
    req: &InlineReviewCommentRequest,
    mut run_gh: F,
) -> Result<InlineReviewCommentResult>
where
    F: FnMut(&Path, &[&str], Option<&[u8]>) -> Result<String>,
{
    let workspace = validate_workspace_path(&req.workspace_path)?;
    let cwd = Path::new(&workspace);

    let pr_number = validate_pr_number(req.pr_number)?;
    let path = validate_relative_file_path(&req.file_path)?;
    let line = validate_line(req.line)?;
    let side = validate_side(&req.side)?;
    let sha_input = parse_commit_sha_input(&req.commit_sha)?;
    let (redacted_body, redacted_secrets_count) = validate_and_redact_body(&req.body)?;

    // Resolve and strictly validate `{owner}/{repo}`.
    let (owner, repo_name) = match req.repo.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit) => validate_repo_slug(explicit)?,
        None => {
            let raw_slug = run_gh(
                cwd,
                &["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
                None,
            )
            .context("Failed to resolve GitHub repository from workspace")?;
            validate_repo_slug(&raw_slug)?
        }
    };
    let repo_slug = format!("{owner}/{repo_name}");

    // Resolve commit SHA via `gh pr view` only when a short SHA prefix was supplied;
    // fail closed if `gh pr view` returns an invalid SHA or does not match the prefix.
    let commit_id = match sha_input {
        CommitShaInput::Full(full) => full,
        CommitShaInput::Prefix(prefix) => {
            let pr_arg = pr_number.to_string();
            let raw_head = run_gh(
                cwd,
                &[
                    "pr",
                    "view",
                    &pr_arg,
                    "--repo",
                    &repo_slug,
                    "--json",
                    "headRefOid",
                    "--jq",
                    ".headRefOid",
                ],
                None,
            )
            .context("Failed to resolve PR head commit SHA via gh pr view")?;
            let resolved = validate_strict_commit_sha(&raw_head)?;
            if !resolved.starts_with(&prefix) {
                bail!("Resolved PR head commit SHA does not match the provided commit SHA prefix.");
            }
            resolved
        }
    };

    let payload = InlineReviewCommentPayload {
        body: redacted_body,
        commit_id,
        path: path.clone(),
        line,
        side: side.clone(),
    };
    let payload_bytes = serde_json::to_vec(&payload)
        .context("Failed to serialize inline review comment payload")?;

    let endpoint = format!("repos/{owner}/{repo_name}/pulls/{pr_number}/comments");
    let response_raw = run_gh(
        cwd,
        &["api", "--method", "POST", &endpoint, "--input", "-"],
        Some(&payload_bytes),
    )?;

    let parsed: Value = serde_json::from_str(&response_raw)
        .context("Failed to parse GitHub inline review comment response")?;
    let comment_id = parsed
        .get("id")
        .and_then(Value::as_u64)
        .ok_or_else(|| anyhow!("GitHub did not return an inline review comment id."))?;
    let url = parsed
        .get("html_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("https://"))
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!("https://github.com/{owner}/{repo_name}/pull/{pr_number}#discussion_r{comment_id}")
        });

    Ok(InlineReviewCommentResult {
        comment_id,
        url,
        path,
        line,
        side,
        redacted_secrets_count,
    })
}

fn run_gh_in_workspace(cwd: &Path, args: &[&str], stdin_bytes: Option<&[u8]>) -> Result<String> {
    let gh_bin = crate::binpath::resolve("gh")
        .ok_or_else(|| anyhow!("{}", crate::github::GH_MISSING))?;
    let mut cmd = Command::new(gh_bin);
    cmd.current_dir(cwd)
        .args(args)
        .env("PATH", crate::binpath::login_path())
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1");
    crate::github_pat::apply_to_command(&mut cmd);

    let output = crate::github_process::output(
        cmd,
        GH_INLINE_COMMENT_TIMEOUT,
        stdin_bytes.map(|bytes| bytes.to_vec()),
    )
    .map_err(|e| {
        let (safe_err, _) = redact_inline_comment_secrets(&format!("{e:#}"));
        anyhow!("gh command failed: {safe_err}")
    })?;

    if !output.status.success() {
        let stderr_raw = String::from_utf8_lossy(&output.stderr);
        let (safe_stderr, _) = redact_inline_comment_secrets(stderr_raw.trim());
        bail!(
            "{}",
            if safe_stderr.is_empty() {
                "GitHub CLI command failed.".to_string()
            } else {
                safe_stderr
            }
        );
    }

    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}
