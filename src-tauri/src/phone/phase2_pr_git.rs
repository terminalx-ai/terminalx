//! Phase 2 (PRO-634) Phone RPC handlers: PRs, CI checks, check logs,
//! conversation/review threads, stacks, conflict inspection, and network/sync
//! Git mutations.
//!
//! All request params use `#[serde(rename_all = "camelCase", deny_unknown_fields)]`.
//! No raw host filesystem paths are ever accepted or returned.

use std::path::{Path, PathBuf};

use anyhow::{anyhow, Result};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::forge::ForgeKind;
use crate::github::PullRequest;
use crate::remote::protocol::RpcError;
use crate::store::index;

use super::rpc::{
    canonical_session_root, is_strictly_relative_path, map_rpc, parse_params,
    resolve_workspace_root, MobileConnection, PhoneRpcError,
};

/// Default lines returned per `pr.checkLog` page.
const CHECK_LOG_DEFAULT_LINES: usize = 400;
/// Maximum lines returned per `pr.checkLog` page.
const CHECK_LOG_MAX_LINES: usize = 2_000;
/// Strict byte cap per `pr.checkLog` reply (256 KiB, well under the 1 MiB Relay frame limit).
pub(super) const CHECK_LOG_MAX_BYTES: usize = 256 * 1024;

const MAX_PR_TITLE_CHARS: usize = 1_024;
const MAX_PR_BODY_BYTES: usize = 64 * 1024;
const MAX_THREAD_REPLY_BYTES: usize = 32 * 1024;

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn sanitize_path_leak(message: String, root: &Path) -> String {
    let root_str = root.to_string_lossy();
    if root_str.is_empty() {
        return message;
    }
    message.replace(root_str.as_ref(), "<worktree>")
}

fn session_root_by_id(connection: &MobileConnection, session_id: &str) -> Result<(index::SessionEntry, PathBuf)> {
    let session = index::get(session_id).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    let root = map_rpc(canonical_session_root(&session))?;
    connection.remember_active_session(session_id);
    Ok((session, root))
}

/// Resolve a git repository directory strictly confined inside the session worktree.
fn resolve_git_repo_dir(
    connection: &MobileConnection,
    session_id: Option<&str>,
    repo: Option<&str>,
) -> Result<(PathBuf, String, PathBuf)> {
    let root = resolve_workspace_root(connection, session_id, None)?;
    if let Some(id) = session_id {
        connection.remember_active_session(id);
    }
    let repo_name = match repo.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some(".") => ".".to_string(),
        Some(rel) => {
            if !is_strictly_relative_path(rel) {
                return Err(rpc_err(RpcError::new(
                    "path_forbidden",
                    "repository path must be workspace-relative",
                )));
            }
            rel.to_string()
        }
    };
    let candidate = if repo_name == "." {
        root.clone()
    } else {
        root.join(&repo_name)
    };
    let canonical = crate::paths::canonicalize(&candidate)
        .map_err(|_| rpc_err(RpcError::not_found("repository directory not found")))?;
    if !canonical.starts_with(&root) {
        return Err(rpc_err(RpcError::new(
            "path_forbidden",
            "repository resolves outside the session worktree",
        )));
    }
    if !canonical.is_dir() {
        return Err(rpc_err(RpcError::not_found("repository directory not found")));
    }
    Ok((root, repo_name, canonical))
}

/// Returns true if `branch` is a protected/default branch where force pushing
/// from mobile is strictly forbidden.
pub(super) fn is_protected_branch(branch: &str, default_branch: Option<&str>) -> bool {
    let normalized = branch
        .trim()
        .strip_prefix("refs/heads/")
        .unwrap_or(branch.trim());
    if normalized.eq_ignore_ascii_case("main") || normalized.eq_ignore_ascii_case("master") {
        return true;
    }
    default_branch
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .is_some_and(|def| normalized.eq_ignore_ascii_case(def))
}

/// Strip ANSI escape codes (CSI, OSC, and 2-byte ESC sequences) for clean mobile reading.
pub(super) fn strip_ansi_escapes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            if i + 1 >= bytes.len() {
                break;
            }
            match bytes[i + 1] {
                b'[' => {
                    // CSI: ESC [ ... <0x40..=0x7E>
                    i += 2;
                    while i < bytes.len() {
                        let b = bytes[i];
                        i += 1;
                        if (0x40..=0x7e).contains(&b) {
                            break;
                        }
                    }
                    continue;
                }
                b']' => {
                    // OSC: ESC ] ... (BEL | ESC \)
                    i += 2;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
                _ => {
                    i += 2;
                    continue;
                }
            }
        }
        // Copy UTF-8 scalar intact.
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Pure bounded line/byte slicer for `pr.checkLog`.
pub(super) fn slice_check_log(
    raw: &str,
    upstream_truncated: bool,
    offset_lines: Option<usize>,
    max_lines: Option<usize>,
    tail_lines: Option<usize>,
    strip_ansi: bool,
    byte_cap: usize,
) -> Value {
    let cleaned = if strip_ansi {
        strip_ansi_escapes(raw)
    } else {
        raw.to_string()
    };
    let all_lines: Vec<&str> = if cleaned.is_empty() {
        Vec::new()
    } else {
        cleaned.lines().collect()
    };
    let total_lines = all_lines.len();
    let limit_lines = max_lines
        .unwrap_or(CHECK_LOG_DEFAULT_LINES)
        .clamp(1, CHECK_LOG_MAX_LINES);

    let (start_idx, slice_end_target) = if let Some(tail) = tail_lines {
        let count = tail.clamp(1, CHECK_LOG_MAX_LINES);
        let start = total_lines.saturating_sub(count);
        (start, total_lines)
    } else if let Some(offset) = offset_lines {
        let start = offset.min(total_lines);
        let end = start.saturating_add(limit_lines).min(total_lines);
        (start, end)
    } else {
        // Default: tail the last `limit_lines` so failures are immediately visible.
        let start = total_lines.saturating_sub(limit_lines);
        (start, total_lines)
    };

    let mut returned: Vec<String> = Vec::new();
    let mut used_bytes = 0usize;
    let mut byte_capped = false;

    for &line in &all_lines[start_idx..slice_end_target] {
        let sep = usize::from(!returned.is_empty());
        if used_bytes + sep + line.len() > byte_cap {
            if returned.is_empty() && byte_cap > 0 {
                // Single oversized line: cut cleanly at a UTF-8 boundary.
                let mut end = byte_cap.min(line.len());
                while end > 0 && !line.is_char_boundary(end) {
                    end -= 1;
                }
                returned.push(line[..end].to_string());
                byte_capped = true;
                break;
            }
            byte_capped = true;
            break;
        }
        used_bytes += sep + line.len();
        returned.push(line.to_string());
    }

    let returned_lines = returned.len();
    let end_idx = start_idx + returned_lines;
    let next_offset = if end_idx < total_lines {
        Some(end_idx)
    } else {
        None
    };
    let truncated = upstream_truncated || byte_capped || start_idx > 0 || end_idx < total_lines;
    let text = returned.join("\n");

    json!({
        "text": text,
        "lines": returned,
        "offsetLines": start_idx,
        "returnedLines": returned_lines,
        "totalLines": total_lines,
        "nextOffset": next_offset,
        "truncated": truncated,
        "upstreamTruncated": upstream_truncated,
    })
}

fn summarize_checks(checks: &[crate::github::PrCheck]) -> Value {
    let mut passed = 0usize;
    let mut failed = 0usize;
    let mut pending = 0usize;
    let mut skipped = 0usize;
    for check in checks {
        let state = check.state.to_ascii_lowercase();
        if matches!(state.as_str(), "success" | "neutral") {
            passed += 1;
        } else if crate::github::checks::failing(&state) {
            failed += 1;
        } else if matches!(state.as_str(), "skipped") {
            skipped += 1;
        } else {
            pending += 1;
        }
    }
    json!({
        "total": checks.len(),
        "passed": passed,
        "failed": failed,
        "pending": pending,
        "skipped": skipped,
    })
}

type ResolvedSessionPr = (String, Option<String>, Option<PullRequest>, Vec<PullRequest>);

fn resolve_session_pr(
    session_id: &str,
    root: &Path,
    number: Option<u64>,
    url: Option<&str>,
) -> Result<ResolvedSessionPr> {
    let forge_kind_name = match crate::forge::kind_for(root) {
        Some(ForgeKind::Github) => "github".to_string(),
        Some(ForgeKind::Gitlab) => "gitlab".to_string(),
        None => "none".to_string(),
    };
    let branch = crate::git::current_branch(root);
    let forge = crate::forge::for_project(Some(root))?;

    if let Some(num) = number {
        let pr = forge
            .pr_details(root, num, url)
            .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), root)))?;
        return Ok((forge_kind_name, branch, Some(pr.clone()), vec![pr]));
    }

    let mut prs = Vec::new();
    if let Some(ref b) = branch {
        if let Ok(found) = forge.prs_for_branch(root, b) {
            prs = found;
        }
    }
    if prs.is_empty() {
        if let Ok(assocs) = crate::pr_associations::for_session(session_id, Vec::new()) {
            if let Some(assoc) = assocs.into_iter().next() {
                if let Ok(pr) = forge.pr_details(root, assoc.number, Some(&assoc.url)) {
                    prs.push(pr);
                }
            }
        }
    }
    let primary = prs
        .iter()
        .find(|pr| pr.state.eq_ignore_ascii_case("OPEN"))
        .or_else(|| prs.first())
        .cloned();
    Ok((forge_kind_name, branch, primary, prs))
}

// ---------------------------------------------------------------------------
// Request parameter structs
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrInfoParams {
    session_id: String,
    #[serde(default)]
    number: Option<u64>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrCheckLogParams {
    session_id: String,
    pr_url: String,
    #[serde(default)]
    check_url: Option<String>,
    #[serde(default)]
    failed_only: bool,
    #[serde(default)]
    offset_lines: Option<usize>,
    #[serde(default)]
    max_lines: Option<usize>,
    #[serde(default)]
    tail_lines: Option<usize>,
    #[serde(default = "default_true")]
    strip_ansi: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrConversationParams {
    session_id: String,
    pr_url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrReviewThreadsParams {
    session_id: String,
    pr_url: String,
    #[serde(default)]
    unresolved_only: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrStackParams {
    session_id: String,
    #[serde(default)]
    number: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GitConflictsParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrCreateParams {
    session_id: String,
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    base: Option<String>,
    #[serde(default)]
    draft: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrMarkReadyParams {
    session_id: String,
    number: u64,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrMergeParams {
    session_id: String,
    number: u64,
    strategy: String,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    head_sha: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrCommentParams {
    session_id: String,
    number: u64,
    body: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrReplyThreadParams {
    session_id: String,
    pr_url: String,
    thread_id: String,
    body: String,
    #[serde(default)]
    resolve: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrSetAutopilotParams {
    session_id: String,
    number: u64,
    enable: bool,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GitPushParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    head: Option<String>,
    #[serde(default)]
    set_upstream: Option<bool>,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    force_with_lease: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GitPullParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    rebase: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GitFetchParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default = "default_true")]
    prune: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GitCheckoutParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    branch: String,
    #[serde(default)]
    create: bool,
    #[serde(default)]
    from: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GitRenameBranchParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    old_name: Option<String>,
    new_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GitDiscardParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    include_untracked: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GitAbortMergeParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    head: Option<String>,
    #[serde(default)]
    merge_head: Option<String>,
}

// ---------------------------------------------------------------------------
// Viewer handlers
// ---------------------------------------------------------------------------

pub(super) fn pr_info(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrInfoParams = parse_params(params)?;
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    let (forge, branch, pr, prs) = resolve_session_pr(&p.session_id, &root, p.number, p.url.as_deref())?;
    Ok(json!({
        "sessionId": p.session_id,
        "forge": forge,
        "branch": branch,
        "pr": pr,
        "prs": prs,
    }))
}

pub(super) fn pr_checks(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrInfoParams = parse_params(params)?;
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    let (_forge, _branch, pr, _prs) = resolve_session_pr(&p.session_id, &root, p.number, p.url.as_deref())?;
    let Some(pr) = pr else {
        return Err(rpc_err(RpcError::not_found("no pull request found for this session")));
    };
    let summary = summarize_checks(&pr.checks);
    Ok(json!({
        "sessionId": p.session_id,
        "prNumber": pr.number,
        "prUrl": pr.url,
        "headSha": pr.head_sha,
        "checks": pr.checks,
        "deployments": pr.deployments,
        "requiredChecks": pr.required_checks,
        "summary": summary,
    }))
}

pub(super) fn pr_check_log(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrCheckLogParams = parse_params(params)?;
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    crate::forge::github_only(&root).map_err(|e| rpc_err(RpcError::new("unsupported", e.to_string())))?;
    let log = match p.check_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(check_url) => crate::github::checks::log(&root, &p.pr_url, check_url, p.failed_only),
        None => crate::github::checks::failed_logs(&root, &p.pr_url),
    }
    .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    Ok(slice_check_log(
        &log.text,
        log.truncated,
        p.offset_lines,
        p.max_lines,
        p.tail_lines,
        p.strip_ansi,
        CHECK_LOG_MAX_BYTES,
    ))
}

pub(super) fn pr_conversation(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrConversationParams = parse_params(params)?;
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    crate::forge::github_only(&root).map_err(|e| rpc_err(RpcError::new("unsupported", e.to_string())))?;
    let conversation = crate::github::pr_conversation(&p.pr_url)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    Ok(json!({
        "sessionId": p.session_id,
        "conversation": conversation,
    }))
}

pub(super) fn pr_review_threads(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrReviewThreadsParams = parse_params(params)?;
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    crate::forge::github_only(&root).map_err(|e| rpc_err(RpcError::new("unsupported", e.to_string())))?;
    let mut listed = crate::github::reviews::list(&p.pr_url)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    let unresolved_count = listed.threads.iter().filter(|t| !t.is_resolved).count();
    if p.unresolved_only {
        listed.threads.retain(|t| !t.is_resolved);
    }
    Ok(json!({
        "sessionId": p.session_id,
        "url": listed.url,
        "headOid": listed.head_oid,
        "baseOid": listed.base_oid,
        "unresolvedCount": unresolved_count,
        "threads": listed.threads,
    }))
}

pub(super) fn pr_stack(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrStackParams = parse_params(params)?;
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    let graphite = crate::graphite::state(&root).unwrap_or(crate::graphite::GraphiteState::Disabled);
    let pr_number = match p.number {
        Some(n) => Some(n),
        None => crate::git::current_branch(&root)
            .and_then(|b| crate::github::open_pr_for_branch(&root, &b).ok().flatten()),
    };
    let github = match pr_number {
        Some(num) if crate::forge::github_only(&root).is_ok() => {
            crate::github::stack::read_stack(&root, num).ok().flatten()
        }
        _ => None,
    };
    Ok(json!({
        "sessionId": p.session_id,
        "github": github,
        "graphite": graphite,
    }))
}

pub(super) fn git_conflicts(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: GitConflictsParams = parse_params(params)?;
    let (root, repo_name, repo_dir) = resolve_git_repo_dir(connection, p.session_id.as_deref(), p.repo.as_deref())?;
    let operation = crate::git::operation_in_progress(&repo_dir)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    let merge = crate::unfinished_merge::read(&repo_dir)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    let conflict_file = match (p.path.as_deref(), merge.as_ref()) {
        (Some(rel_path), Some(active_merge)) => {
            if !is_strictly_relative_path(rel_path) {
                return Err(rpc_err(RpcError::new(
                    "path_forbidden",
                    "conflict path must be workspace-relative",
                )));
            }
            let file = crate::merge_conflicts::read(&repo_dir, &active_merge.head, &active_merge.merge_head, rel_path)
                .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
            Some(file)
        }
        (Some(rel_path), None) => {
            if !is_strictly_relative_path(rel_path) {
                return Err(rpc_err(RpcError::new(
                    "path_forbidden",
                    "conflict path must be workspace-relative",
                )));
            }
            None
        }
        _ => None,
    };
    Ok(json!({
        "repo": repo_name,
        "operation": operation,
        "merge": merge,
        "conflictFile": conflict_file,
    }))
}

// ---------------------------------------------------------------------------
// Driver handlers (PR mutations)
// ---------------------------------------------------------------------------

pub(super) fn pr_create(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrCreateParams = parse_params(params)?;
    let title = p.title.trim();
    if title.is_empty() || title.chars().count() > MAX_PR_TITLE_CHARS {
        return Err(rpc_err(RpcError::invalid(
            "PR title must contain 1 to 1024 characters",
        )));
    }
    if p.body.len() > MAX_PR_BODY_BYTES {
        return Err(rpc_err(RpcError::new(
            "too_large",
            "PR body exceeds the 64 KiB limit",
        )));
    }
    let base = p.base.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(b) = base {
        if !crate::remote::git::valid_ref_name(b) {
            return Err(rpc_err(RpcError::invalid("invalid base branch name")));
        }
    }
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    let forge = crate::forge::for_project(Some(&root))?;
    let url = forge
        .create_pr(&root, title, &p.body, base, p.draft)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    let number = crate::github::pr_url_parts(&url).map(|(_, n)| n);
    Ok(json!({
        "sessionId": p.session_id,
        "url": url,
        "number": number,
        "draft": p.draft,
    }))
}

pub(super) fn pr_mark_ready(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrMarkReadyParams = parse_params(params)?;
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    crate::forge::github_only(&root).map_err(|e| rpc_err(RpcError::new("unsupported", e.to_string())))?;
    crate::github::ready_associated_pr(&root, p.number, p.url.as_deref())
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    Ok(json!({
        "sessionId": p.session_id,
        "number": p.number,
        "ready": true,
    }))
}

pub(super) fn pr_merge(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrMergeParams = parse_params(params)?;
    let strategy = p.strategy.trim().to_ascii_lowercase();
    if !matches!(strategy.as_str(), "merge" | "squash" | "rebase") {
        return Err(rpc_err(RpcError::invalid(
            "strategy must be one of \"merge\", \"squash\", or \"rebase\"",
        )));
    }
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    let forge = crate::forge::for_project(Some(&root))?;
    forge
        .merge(&root, p.number, &strategy, p.url.as_deref(), p.head_sha.as_deref())
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    Ok(json!({
        "sessionId": p.session_id,
        "number": p.number,
        "strategy": strategy,
        "merged": true,
    }))
}

pub(super) fn pr_comment(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrCommentParams = parse_params(params)?;
    let body = p.body.trim();
    if body.is_empty() || body.len() > MAX_PR_BODY_BYTES {
        return Err(rpc_err(RpcError::invalid(
            "comment body must contain 1 to 65536 bytes",
        )));
    }
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    crate::forge::github_only(&root).map_err(|e| rpc_err(RpcError::new("unsupported", e.to_string())))?;
    let url = crate::github::comment_pr(&root, p.number, body)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    Ok(json!({
        "sessionId": p.session_id,
        "number": p.number,
        "url": url,
    }))
}

pub(super) fn pr_reply_thread(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrReplyThreadParams = parse_params(params)?;
    let thread_id = p.thread_id.trim();
    if thread_id.is_empty() || thread_id.len() > 256 {
        return Err(rpc_err(RpcError::invalid("invalid threadId")));
    }
    let body = p.body.trim();
    if body.is_empty() || body.len() > MAX_THREAD_REPLY_BYTES {
        return Err(rpc_err(RpcError::invalid(
            "reply body must contain 1 to 32768 bytes",
        )));
    }
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    crate::forge::github_only(&root).map_err(|e| rpc_err(RpcError::new("unsupported", e.to_string())))?;
    crate::github::reviews::reply(&p.pr_url, thread_id, body)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    if let Some(resolved) = p.resolve {
        crate::github::reviews::resolve(&p.pr_url, thread_id, resolved)
            .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    }
    Ok(json!({
        "sessionId": p.session_id,
        "prUrl": p.pr_url,
        "threadId": thread_id,
        "replied": true,
        "resolved": p.resolve,
    }))
}

pub(super) fn pr_set_autopilot(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PrSetAutopilotParams = parse_params(params)?;
    let method = match p.method.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => {
            let lower = m.to_ascii_lowercase();
            if !matches!(lower.as_str(), "merge" | "squash" | "rebase") {
                return Err(rpc_err(RpcError::invalid(
                    "method must be one of \"merge\", \"squash\", or \"rebase\"",
                )));
            }
            Some(lower)
        }
        None => None,
    };
    let (_session, root) = session_root_by_id(connection, &p.session_id)?;
    crate::forge::github_only(&root).map_err(|e| rpc_err(RpcError::new("unsupported", e.to_string())))?;
    crate::github::set_auto_merge(&root, p.number, p.enable, method.as_deref(), p.url.as_deref())
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    Ok(json!({
        "sessionId": p.session_id,
        "number": p.number,
        "enabled": p.enable,
        "method": method,
    }))
}

// ---------------------------------------------------------------------------
// Driver handlers (Git network & sync mutations)
// ---------------------------------------------------------------------------

pub(super) fn git_push(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: GitPushParams = parse_params(params)?;
    let (root, repo_name, repo_dir) = resolve_git_repo_dir(connection, p.session_id.as_deref(), p.repo.as_deref())?;

    let branch = match p.branch.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => {
            if !crate::remote::git::valid_ref_name(b) {
                return Err(rpc_err(RpcError::invalid("invalid branch name")));
            }
            b.to_string()
        }
        None => crate::git::current_branch(&repo_dir)
            .ok_or_else(|| rpc_err(RpcError::invalid("HEAD is detached; name a branch to push")))?,
    };

    // SECURITY INVARIANT: explicitly refuse force / force-with-lease push against
    // main, master, or the repository's default branch.
    if p.force || p.force_with_lease {
        let default_branch = crate::git::default_branch(&repo_dir);
        if is_protected_branch(&branch, default_branch.as_deref()) {
            return Err(rpc_err(RpcError::forbidden(format!(
                "Force push is forbidden on protected or default branch '{branch}'."
            ))));
        }
        let local = crate::git::run(&repo_dir, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}^{{commit}}")])
            .map(|s| s.trim().to_string())
            .map_err(|_| rpc_err(RpcError::not_found(format!("there is no local branch {branch}"))))?;
        if let Some(expected_head) = p.head.as_deref() {
            if expected_head != local {
                return Err(rpc_err(RpcError::new(
                    "conflict",
                    "The branch moved before the push. Refresh and try again.",
                )));
            }
        }
        let remote = crate::git::preferred_remote(&repo_dir);
        let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
        let mut args: Vec<&str> = vec!["push", "--porcelain"];
        if p.set_upstream.unwrap_or(true) {
            args.push("-u");
        }
        if p.force_with_lease {
            args.push("--force-with-lease");
        } else if p.force {
            args.push("--force");
        }
        args.push(&remote);
        args.push(&refspec);
        crate::git::run(&repo_dir, &args)
            .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
        return Ok(json!({
            "repo": repo_name,
            "branch": branch,
            "head": local,
            "pushed": true,
            "reconciled": false,
        }));
    }

    let files = connection.files_for_root(&root);
    let git = crate::remote::git::WorkspaceGit::new(root.clone(), files);
    let mut forwarded = json!({ "repo": repo_name, "branch": branch });
    if let Some(head) = p.head {
        forwarded["head"] = json!(head);
    }
    let result = git
        .handle_negotiated("git.push", &forwarded, false)
        .unwrap_or_else(|| Err(RpcError::new("method_not_found", "unknown method 'git.push'")));
    map_rpc(result)
}

pub(super) fn git_pull(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: GitPullParams = parse_params(params)?;
    let (root, repo_name, repo_dir) = resolve_git_repo_dir(connection, p.session_id.as_deref(), p.repo.as_deref())?;
    if p.rebase {
        let output = crate::git::run(&repo_dir, &["pull", "--rebase"])
            .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
        let head = crate::git::head_commit(&repo_dir);
        return Ok(json!({
            "repo": repo_name,
            "output": output,
            "head": head,
        }));
    }
    let files = connection.files_for_root(&root);
    let git = crate::remote::git::WorkspaceGit::new(root, files);
    let result = git
        .handle_negotiated("git.pull", &json!({ "repo": repo_name }), false)
        .unwrap_or_else(|| Err(RpcError::new("method_not_found", "unknown method 'git.pull'")));
    map_rpc(result)
}

pub(super) fn git_fetch(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: GitFetchParams = parse_params(params)?;
    let (root, repo_name, repo_dir) = resolve_git_repo_dir(connection, p.session_id.as_deref(), p.repo.as_deref())?;
    if !p.prune {
        let remote = crate::git::preferred_remote(&repo_dir);
        crate::git::run(&repo_dir, &["fetch", &remote])
            .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
        let (ahead, behind) = crate::git::upstream_counts(&repo_dir);
        return Ok(json!({ "repo": repo_name, "ahead": ahead, "behind": behind }));
    }
    let files = connection.files_for_root(&root);
    let git = crate::remote::git::WorkspaceGit::new(root, files);
    let result = git
        .handle_negotiated("git.fetch", &json!({ "repo": repo_name }), false)
        .unwrap_or_else(|| Err(RpcError::new("method_not_found", "unknown method 'git.fetch'")));
    map_rpc(result)
}

pub(super) fn git_checkout(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: GitCheckoutParams = parse_params(params)?;
    let (root, repo_name, _repo_dir) = resolve_git_repo_dir(connection, p.session_id.as_deref(), p.repo.as_deref())?;
    let files = connection.files_for_root(&root);
    let git = crate::remote::git::WorkspaceGit::new(root, files);
    let mut forwarded = json!({
        "repo": repo_name,
        "branch": p.branch,
        "create": p.create,
    });
    if let Some(from) = p.from {
        forwarded["from"] = json!(from);
    }
    let result = git
        .handle_negotiated("git.checkout", &forwarded, false)
        .unwrap_or_else(|| Err(RpcError::new("method_not_found", "unknown method 'git.checkout'")));
    map_rpc(result)
}

pub(super) fn git_rename_branch(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: GitRenameBranchParams = parse_params(params)?;
    let new_name = p.new_name.trim();
    if !crate::remote::git::valid_ref_name(new_name) {
        return Err(rpc_err(RpcError::invalid("invalid new branch name")));
    }
    let (root, repo_name, repo_dir) = resolve_git_repo_dir(connection, p.session_id.as_deref(), p.repo.as_deref())?;
    let old_name = match p.old_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(old) => {
            if !crate::remote::git::valid_ref_name(old) {
                return Err(rpc_err(RpcError::invalid("invalid old branch name")));
            }
            old.to_string()
        }
        None => crate::git::current_branch(&repo_dir)
            .ok_or_else(|| rpc_err(RpcError::invalid("HEAD is detached; specify oldName to rename a branch")))?,
    };
    if old_name == new_name {
        return Ok(json!({ "repo": repo_name, "oldName": old_name, "newName": new_name }));
    }
    crate::git::run(&repo_dir, &["branch", "-m", "--", &old_name, new_name])
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
    // Keep indexed session metadata in sync when renaming the session's current branch.
    if repo_name == "." {
        if let Some(sid) = p.session_id.as_deref() {
            let _ = index::update_session(sid, |entry| {
                if entry.branch.as_deref() == Some(old_name.as_str()) {
                    entry.branch = Some(new_name.to_string());
                }
                Ok(())
            });
        }
    }
    Ok(json!({
        "repo": repo_name,
        "oldName": old_name,
        "newName": new_name,
    }))
}

pub(super) fn git_discard(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: GitDiscardParams = parse_params(params)?;
    let (root, repo_name, repo_dir) = resolve_git_repo_dir(connection, p.session_id.as_deref(), p.repo.as_deref())?;
    let has_head = crate::git::head_commit(&repo_dir).is_some();

    if p.paths.is_empty() {
        if has_head {
            crate::git::run(&repo_dir, &["reset", "--quiet", "--", "."])
                .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
            crate::git::run(&repo_dir, &["checkout", "--", "."])
                .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
        }
        if p.include_untracked {
            crate::git::run(&repo_dir, &["clean", "-fd"])
                .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
        }
        return Ok(json!({
            "repo": repo_name,
            "discarded": Vec::<String>::new(),
            "all": true,
        }));
    }

    // Validate every path strictly inside `repo_dir` before touching git or disk.
    let mut validated = Vec::with_capacity(p.paths.len());
    for raw in &p.paths {
        let trimmed = raw.trim();
        if !is_strictly_relative_path(trimmed) || trimmed == ".git" || trimmed.starts_with(".git/") {
            return Err(rpc_err(RpcError::new(
                "path_forbidden",
                "discard paths must be relative to the repository",
            )));
        }
        let target = repo_dir.join(trimmed);
        if let Ok(meta) = std::fs::symlink_metadata(&target) {
            if !meta.file_type().is_symlink() {
                if let Ok(canon) = crate::paths::canonicalize(&target) {
                    if !canon.starts_with(&repo_dir) {
                        return Err(rpc_err(RpcError::new(
                            "path_forbidden",
                            "discard path resolves outside the repository",
                        )));
                    }
                }
            }
        }
        validated.push(trimmed.to_string());
    }

    // Partition tracked vs untracked so we restore tracked and optionally remove untracked.
    let mut tracked = Vec::new();
    let mut untracked = Vec::new();
    for path in &validated {
        let is_tracked = crate::git::run(&repo_dir, &["ls-files", "--error-unmatch", "--", path]).is_ok();
        if is_tracked {
            tracked.push(path.clone());
        } else {
            untracked.push(path.clone());
        }
    }

    if !tracked.is_empty() {
        if has_head {
            let mut args: Vec<&str> = vec!["restore", "--staged", "--worktree", "--"];
            args.extend(tracked.iter().map(String::as_str));
            if crate::git::run(&repo_dir, &args).is_err() {
                // Fallback for older git without `restore`
                let mut reset_args: Vec<&str> = vec!["reset", "--quiet", "--"];
                reset_args.extend(tracked.iter().map(String::as_str));
                let _ = crate::git::run(&repo_dir, &reset_args);
                let mut co_args: Vec<&str> = vec!["checkout", "--"];
                co_args.extend(tracked.iter().map(String::as_str));
                crate::git::run(&repo_dir, &co_args)
                    .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
            }
        } else {
            let mut rm_args: Vec<&str> = vec!["rm", "--cached", "-f", "--"];
            rm_args.extend(tracked.iter().map(String::as_str));
            let _ = crate::git::run(&repo_dir, &rm_args);
        }
    }

    if p.include_untracked {
        for path in &untracked {
            let target = repo_dir.join(path);
            let Ok(meta) = std::fs::symlink_metadata(&target) else { continue };
            if meta.file_type().is_symlink() || meta.is_file() {
                std::fs::remove_file(&target)
                    .map_err(|e| anyhow!("{}", sanitize_path_leak(e.to_string(), &root)))?;
            } else if meta.is_dir() {
                std::fs::remove_dir_all(&target)
                    .map_err(|e| anyhow!("{}", sanitize_path_leak(e.to_string(), &root)))?;
            }
        }
    }

    let mut discarded = tracked;
    if p.include_untracked {
        discarded.extend(untracked);
    }
    Ok(json!({
        "repo": repo_name,
        "discarded": discarded,
        "all": false,
    }))
}

pub(super) fn git_abort_merge(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: GitAbortMergeParams = parse_params(params)?;
    let (root, repo_name, repo_dir) = resolve_git_repo_dir(connection, p.session_id.as_deref(), p.repo.as_deref())?;

    if let Some(merge) = crate::unfinished_merge::read(&repo_dir)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?
    {
        let head = p.head.as_deref().unwrap_or(&merge.head);
        let merge_head = p.merge_head.as_deref().unwrap_or(&merge.merge_head);
        crate::unfinished_merge::abort(&repo_dir, head, merge_head)
            .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
        return Ok(json!({ "repo": repo_name, "aborted": "merge" }));
    }

    match crate::git::operation_in_progress(&repo_dir)
        .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?
    {
        Some("rebase") => {
            crate::git::run(&repo_dir, &["rebase", "--abort"])
                .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
            Ok(json!({ "repo": repo_name, "aborted": "rebase" }))
        }
        Some("cherry-pick") => {
            crate::git::run(&repo_dir, &["cherry-pick", "--abort"])
                .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
            Ok(json!({ "repo": repo_name, "aborted": "cherry-pick" }))
        }
        Some("revert") => {
            crate::git::run(&repo_dir, &["revert", "--abort"])
                .map_err(|e| anyhow!("{}", sanitize_path_leak(format!("{e:#}"), &root)))?;
            Ok(json!({ "repo": repo_name, "aborted": "revert" }))
        }
        _ => Err(rpc_err(RpcError::new(
            "conflict",
            "No merge or git operation is in progress.",
        ))),
    }
}
