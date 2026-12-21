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

/// Canonical marker emitted for redacted secret values.
pub const REDACTED_SECRET_MARKER: &str = "[REDACTED]";

/// Target GitHub repository (`owner/repo`) and optional Enterprise hostname.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoTarget {
    pub host: Option<String>,
    pub owner: String,
    pub repo: String,
}

enum CommitShaInput {
    Full(String),
    Prefix(String),
}

enum RedactionKind {
    /// Entire regex match `caps[0]` is replaced unconditionally.
    WholeMatch(&'static str),
    /// Group 1 is the preserved prefix and one of groups 2.. is the secret value.
    /// Skipped only when the entire matched secret value is an exact redaction marker.
    PrefixedValue(&'static str),
    /// Credentialed URL (`scheme://user:pass@`): skipped only when both user and pass
    /// are exact redaction markers.
    CredentialedUrl,
}

struct RedactionRule {
    regex: Regex,
    kind: RedactionKind,
}

static COMPLETE_PEM_PRIVATE_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?is)-----BEGIN [A-Z0-9 -]*PRIVATE KEY[A-Z0-9 -]*-----.*?-----END [A-Z0-9 -]*PRIVATE KEY[A-Z0-9 -]*-----",
    )
    .expect("valid complete PEM private key regex")
});

static PEM_PRIVATE_KEY_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)-----BEGIN [A-Z0-9 -]*PRIVATE KEY[A-Z0-9 -]*-----")
        .expect("valid PEM private key header regex")
});

fn is_exact_redacted_marker(value: &str) -> bool {
    matches!(
        value,
        REDACTED_SECRET_MARKER
            | "[REDACTED_PRIVATE_KEY]"
            | "[REDACTED_GH_TOKEN]"
            | "[REDACTED_API_KEY]"
            | "[REDACTED_SLACK_TOKEN]"
            | "[REDACTED_AWS_KEY]"
            | "[REDACTED_TOKEN]"
            | "[REDACTED_JWT]"
    )
}

/// Returns `true` when `input` contains any `-----BEGIN ... PRIVATE KEY-----` header
/// without a matching `-----END ... PRIVATE KEY-----` footer.
pub fn contains_truncated_pem_private_key(input: &str) -> bool {
    let without_complete = COMPLETE_PEM_PRIVATE_KEY_RE.replace_all(input, "");
    PEM_PRIVATE_KEY_HEADER_RE.is_match(&without_complete)
}

static INLINE_SECRET_RULES: LazyLock<Vec<RedactionRule>> = LazyLock::new(|| {
    let patterns: &[(&str, RedactionKind)] = &[
        // Full multi-line PEM private key blocks.
        (
            r"(?is)-----BEGIN [A-Z0-9 -]*PRIVATE KEY[A-Z0-9 -]*-----.*?-----END [A-Z0-9 -]*PRIVATE KEY[A-Z0-9 -]*-----",
            RedactionKind::WholeMatch("[REDACTED_PRIVATE_KEY]"),
        ),
        // Truncated PEM private key headers without a matching footer: redact through EOF
        // so base64 key material following the header can never leak.
        (
            r"(?is)-----BEGIN [A-Z0-9 -]*PRIVATE KEY[A-Z0-9 -]*-----.*",
            RedactionKind::WholeMatch("[REDACTED_PRIVATE_KEY]"),
        ),
        // GitHub tokens (fine-grained and classic).
        (
            r"github_pat_[A-Za-z0-9_]{12,}",
            RedactionKind::WholeMatch("[REDACTED_GH_TOKEN]"),
        ),
        (
            r"\bgh[pousr]_[A-Za-z0-9_]{16,}\b",
            RedactionKind::WholeMatch("[REDACTED_GH_TOKEN]"),
        ),
        // API keys (OpenAI, Anthropic, Stripe, Google, etc.).
        (
            r"\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b",
            RedactionKind::WholeMatch("[REDACTED_API_KEY]"),
        ),
        (
            r"\bAIza[0-9A-Za-z_-]{35}\b",
            RedactionKind::WholeMatch("[REDACTED_API_KEY]"),
        ),
        // Slack, AWS, GitLab, npm, PyPI tokens.
        (
            r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b",
            RedactionKind::WholeMatch("[REDACTED_SLACK_TOKEN]"),
        ),
        (
            r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
            RedactionKind::WholeMatch("[REDACTED_AWS_KEY]"),
        ),
        (
            r"\b(?:glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b",
            RedactionKind::WholeMatch("[REDACTED_TOKEN]"),
        ),
        // JWT tokens.
        (
            r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b",
            RedactionKind::WholeMatch("[REDACTED_JWT]"),
        ),
        // HTTP Authorization headers and Bearer tokens.
        (
            r#"(?i)(authorization\s*:\s*(?:bearer|basic|token)\s+)(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\[REDACTED[^\]_A-Z\s][^\r\n"'`,;}]*)|([^\s"']+))"#,
            RedactionKind::PrefixedValue(REDACTED_SECRET_MARKER),
        ),
        (
            r"(?i)(\bbearer\s+)([A-Za-z0-9._~+/=:\[\]-]{16,})",
            RedactionKind::PrefixedValue(REDACTED_SECRET_MARKER),
        ),
        // Credentialed URLs (https://user:pass@host).
        (
            r"(https?://)([^:@/\s]+):([^@/\s]+)@",
            RedactionKind::CredentialedUrl,
        ),
        // JSON double-quoted key-value secret fields.
        (
            r#"(?i)("(?:[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization))"\s*:\s*)"((?:[^"\\]|\\.)*)""#,
            RedactionKind::PrefixedValue(r#""[REDACTED]""#),
        ),
        // Single-quoted key-value secret fields.
        (
            r#"(?i)('(?:[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization))'\s*:\s*)'((?:[^'\\]|\\.)*)'"#,
            RedactionKind::PrefixedValue("'[REDACTED]'"),
        ),
        // Key=value and key:value secret assignments.
        (
            r#"(?i)\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_KEY|CLIENT_SECRET)\s*[=:]\s*)(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`|(\[REDACTED[^\]_A-Z\s][^\r\n"'`,;}]*)|((?:\[[^\s"'`,;}]*\]|[^\s"'`,;}\]])+))"#,
            RedactionKind::PrefixedValue(REDACTED_SECRET_MARKER),
        ),
    ];

    patterns
        .iter()
        .map(|(pat, kind)| RedactionRule {
            regex: Regex::new(pat).expect("valid inline secret redaction regex"),
            kind: match kind {
                RedactionKind::WholeMatch(r) => RedactionKind::WholeMatch(r),
                RedactionKind::PrefixedValue(r) => RedactionKind::PrefixedValue(r),
                RedactionKind::CredentialedUrl => RedactionKind::CredentialedUrl,
            },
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
    let prior_placeholders = input.matches(REDACTED_SECRET_MARKER).count();
    let mut scrubbed = crate::github_pat::redact(input);
    if scrubbed != input {
        let after_placeholders = scrubbed.matches(REDACTED_SECRET_MARKER).count();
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
                match rule.kind {
                    RedactionKind::WholeMatch(replacement) => {
                        if is_exact_redacted_marker(matched) {
                            return matched.to_string();
                        }
                        if replacement != matched {
                            rule_hits += 1;
                        }
                        replacement.to_string()
                    }
                    RedactionKind::PrefixedValue(replacement_value) => {
                        let secret_value = (2..caps.len())
                            .find_map(|idx| caps.get(idx).map(|m| m.as_str()))
                            .unwrap_or("");
                        if is_exact_redacted_marker(secret_value) {
                            return matched.to_string();
                        }
                        let prefix = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        let replaced = format!("{prefix}{replacement_value}");
                        if replaced != matched {
                            rule_hits += 1;
                        }
                        replaced
                    }
                    RedactionKind::CredentialedUrl => {
                        let scheme = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        let user = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                        let pass = caps.get(3).map(|m| m.as_str()).unwrap_or("");
                        if is_exact_redacted_marker(user) && is_exact_redacted_marker(pass) {
                            return matched.to_string();
                        }
                        let replaced =
                            format!("{scheme}{REDACTED_SECRET_MARKER}:{REDACTED_SECRET_MARKER}@");
                        if replaced != matched {
                            rule_hits += 1;
                        }
                        replaced
                    }
                }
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

pub fn validate_github_hostname(host: &str) -> Result<String> {
    let trimmed = host.trim().to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.len() > 253
        || trimmed.starts_with('-')
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.contains("..")
        || trimmed.contains(':')
        || !trimmed.contains('.')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        bail!("Invalid GitHub hostname.");
    }
    for label in trimmed.split('.') {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            bail!("Invalid GitHub hostname.");
        }
    }
    let parsed = url::Url::parse(&format!("https://{trimmed}"))
        .map_err(|_| anyhow!("Invalid GitHub hostname."))?;
    if parsed.port().is_some() || parsed.host_str() != Some(trimmed.as_str()) {
        bail!("Invalid GitHub hostname.");
    }
    Ok(trimmed)
}

pub fn validate_repo_target(raw: &str) -> Result<RepoTarget> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 460
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        bail!("Invalid repository slug. Expected 'owner/repo' or 'host/owner/repo'.");
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    match parts.as_slice() {
        [owner, repo] => {
            let (owner, repo) = validate_repo_slug(&format!("{owner}/{repo}"))?;
            Ok(RepoTarget {
                host: None,
                owner,
                repo,
            })
        }
        [host, owner, repo] => {
            let valid_host = validate_github_hostname(host)?;
            let (owner, repo) = validate_repo_slug(&format!("{owner}/{repo}"))?;
            Ok(RepoTarget {
                host: Some(valid_host),
                owner,
                repo,
            })
        }
        _ => bail!("Invalid repository slug. Expected 'owner/repo' or 'host/owner/repo'."),
    }
}

/// Strictly parse a Git remote URL (`https://host/owner/repo[.git]`,
/// `ssh://[user@]host[:port]/owner/repo[.git]`, or `[user@]host:owner/repo[.git]`)
/// into a validated [`RepoTarget`].
pub fn parse_remote_repo_target(remote: &str) -> Result<RepoTarget> {
    let trimmed = remote.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("Invalid Git remote URL.");
    }

    let (raw_host, raw_path) = if let Some(rest) = trimmed.strip_prefix("https://") {
        let parsed =
            url::Url::parse(trimmed).map_err(|_| anyhow!("Invalid HTTPS Git remote URL."))?;
        if parsed.port().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            bail!("Invalid HTTPS Git remote URL.");
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| anyhow!("Missing host in Git remote URL."))?;
        let path = parsed.path().trim_matches('/');
        let _ = rest;
        (host.to_string(), path.to_string())
    } else if trimmed.starts_with("ssh://") {
        let parsed =
            url::Url::parse(trimmed).map_err(|_| anyhow!("Invalid SSH Git remote URL."))?;
        if parsed.query().is_some() || parsed.fragment().is_some() {
            bail!("Invalid SSH Git remote URL.");
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| anyhow!("Missing host in SSH Git remote URL."))?;
        let path = parsed.path().trim_matches('/');
        (host.to_string(), path.to_string())
    } else if !trimmed.contains("://") && trimmed.contains(':') {
        let (host_part, path_part) = trimmed
            .split_once(':')
            .ok_or_else(|| anyhow!("Invalid SCP-style Git remote URL."))?;
        let host = host_part
            .rsplit_once('@')
            .map(|(_, h)| h)
            .unwrap_or(host_part);
        (host.to_string(), path_part.trim_matches('/').to_string())
    } else {
        bail!("Unsupported Git remote URL format.");
    };

    let host = validate_github_hostname(&raw_host)?;
    let stripped = raw_path.strip_suffix(".git").unwrap_or(&raw_path);
    let (owner, repo) = validate_repo_slug(stripped)?;
    Ok(RepoTarget {
        host: Some(host),
        owner,
        repo,
    })
}

fn resolve_repo_target(
    explicit_repo: Option<&str>,
    origin_remote: Option<&str>,
    gh_host_env: Option<&str>,
) -> Result<RepoTarget> {
    if let Some(explicit) = explicit_repo.map(str::trim).filter(|s| !s.is_empty()) {
        let mut target = validate_repo_target(explicit)?;
        if target.host.is_none() {
            if let Some(env_host) = gh_host_env.map(str::trim).filter(|s| !s.is_empty()) {
                target.host = Some(validate_github_hostname(env_host)?);
            } else if let Some(remote_target) =
                origin_remote.and_then(|remote| parse_remote_repo_target(remote).ok())
            {
                if remote_target.owner.eq_ignore_ascii_case(&target.owner)
                    && remote_target.repo.eq_ignore_ascii_case(&target.repo)
                {
                    target.host = remote_target.host;
                }
            }
        }
        return Ok(target);
    }

    if let Some(remote) = origin_remote.map(str::trim).filter(|s| !s.is_empty()) {
        let mut target = parse_remote_repo_target(remote)
            .context("Failed to resolve GitHub repository from workspace origin remote")?;
        if target.host.is_none() {
            if let Some(env_host) = gh_host_env.map(str::trim).filter(|s| !s.is_empty()) {
                target.host = Some(validate_github_hostname(env_host)?);
            }
        }
        return Ok(target);
    }

    bail!("Repository slug is required when no GitHub origin remote is configured for the workspace.");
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
    if contains_truncated_pem_private_key(body) {
        bail!("Comment body contains an unclosed PEM private key block and was rejected.");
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
    let origin_remote = crate::git::remote_url(workspace_dir);
    let gh_host = std::env::var("GH_HOST").ok();
    post_inline_review_comment_with_context(
        req,
        origin_remote.as_deref(),
        gh_host.as_deref(),
        run_gh_in_workspace,
    )
}

/// Testable implementation of inline PR review comment posting with an injectable
/// `gh` command runner `(cwd, args, stdin_json) -> stdout`.
pub fn post_inline_review_comment_with<F>(
    req: &InlineReviewCommentRequest,
    run_gh: F,
) -> Result<InlineReviewCommentResult>
where
    F: FnMut(&Path, &[&str], Option<&[u8]>) -> Result<String>,
{
    let workspace = validate_workspace_path(&req.workspace_path)?;
    let cwd = Path::new(&workspace);
    let origin_remote = if cwd.is_dir() {
        crate::git::remote_url(cwd)
    } else {
        None
    };
    let gh_host = std::env::var("GH_HOST").ok();
    post_inline_review_comment_with_context(
        req,
        origin_remote.as_deref(),
        gh_host.as_deref(),
        run_gh,
    )
}

/// Fully injectable implementation of inline PR review comment posting that accepts
/// explicit `origin_remote` and `gh_host` context for deterministic testing.
pub fn post_inline_review_comment_with_context<F>(
    req: &InlineReviewCommentRequest,
    origin_remote: Option<&str>,
    gh_host: Option<&str>,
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

    // Resolve and strictly validate `[host/]owner/repo` from explicit `req.repo`
    // or the workspace origin remote, honoring `GH_HOST` when no host was supplied.
    let target = resolve_repo_target(req.repo.as_deref(), origin_remote, gh_host)?;
    let effective_host = target.host.as_deref().unwrap_or("github.com");
    let is_custom_host = !effective_host.eq_ignore_ascii_case("github.com");
    let pr_repo_arg = if is_custom_host || target.host.is_some() {
        format!("{effective_host}/{}/{}", target.owner, target.repo)
    } else {
        format!("{}/{}", target.owner, target.repo)
    };

    // Always verify BOTH full 40-char SHAs and abbreviated SHA prefixes against
    // the PR's actual head commit via `gh pr view`; fail closed on any mismatch.
    let pr_arg = pr_number.to_string();
    let raw_head = run_gh(
        cwd,
        &[
            "pr",
            "view",
            &pr_arg,
            "--repo",
            &pr_repo_arg,
            "--json",
            "headRefOid",
            "--jq",
            ".headRefOid",
        ],
        None,
    )
    .context("Failed to verify PR head commit SHA via gh pr view")?;
    let resolved_head = validate_strict_commit_sha(&raw_head)?;
    match sha_input {
        CommitShaInput::Full(full) => {
            if resolved_head != full {
                bail!(
                    "Commit SHA does not match the PR's current head commit. Refresh the PR before commenting."
                );
            }
        }
        CommitShaInput::Prefix(prefix) => {
            if !resolved_head.starts_with(&prefix) {
                bail!("Resolved PR head commit SHA does not match the provided commit SHA prefix.");
            }
        }
    }

    let payload = InlineReviewCommentPayload {
        body: redacted_body,
        commit_id: resolved_head,
        path: path.clone(),
        line,
        side: side.clone(),
    };
    let payload_bytes = serde_json::to_vec(&payload)
        .context("Failed to serialize inline review comment payload")?;

    let endpoint = format!(
        "repos/{}/{}/pulls/{pr_number}/comments",
        target.owner, target.repo
    );
    let response_raw = run_gh(
        cwd,
        &[
            "api",
            "--hostname",
            effective_host,
            "--method",
            "POST",
            &endpoint,
            "--input",
            "-",
        ],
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
        .filter(|candidate| {
            url::Url::parse(candidate).ok().is_some_and(|u| {
                u.scheme() == "https"
                    && u.username().is_empty()
                    && u.password().is_none()
                    && u.host_str()
                        .is_some_and(|h| h.eq_ignore_ascii_case(effective_host))
            })
        })
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "https://{effective_host}/{}/{}/pull/{pr_number}#discussion_r{comment_id}",
                target.owner, target.repo
            )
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
