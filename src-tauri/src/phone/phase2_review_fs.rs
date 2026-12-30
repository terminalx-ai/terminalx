//! Phase 2 (PRO-635) Phone RPC handlers: inline diff review comments, reviewed
//! files tracking, batch submission to the session agent, and worktree-confined
//! filesystem writes (`fs.write`, `fs.mkdir`, `fs.rename`, `fs.delete`).
//!
//! Security invariants:
//! - Every `fs.*` write path is strictly confined to the session worktree via
//!   lexical checks + component-by-component symlink canonicalization +
//!   `WorkspaceFiles`.
//! - No raw host absolute paths are ever returned in responses or errors.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use anyhow::Result;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::Utc;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

use crate::local_runtime::mobile::model::DeviceEntry;
use crate::remote::files::PART_BYTES;
use crate::remote::protocol::RpcError;
use crate::store::index;
use crate::store::review_comments::{self, Action, Anchor, Author, AuthorKind, Comment, Revision, Side};

use super::rpc::{
    canonical_session_root, effective_user, is_strictly_relative_path, map_rpc, parse_params,
    resolve_workspace_root, send_attributed, validate_session_tab, MobileConnection, PhoneRpcError,
};

const REVIEWED_FILES_STORE: &str = "reviewed-files.json";
const REVIEWED_FILES_LOCK: &str = "reviewed-files.lock";
const REVIEWED_FILES_LOCK_WAIT: Duration = Duration::from_secs(10);
const MAX_REVIEW_PREAMBLE_BYTES: usize = 4 * 1024;
const MAX_SUBMIT_PROMPT_BYTES: usize = 15 * 1024;

/// Maximum raw byte size of a single inline `fs.write` payload (384 KiB, well under
/// the 1 MiB Relay frame limit after JSON + base64/E2EE framing).
pub(super) const FS_WRITE_MAX_BYTES: usize = PART_BYTES;

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn sanitize_err_text(text: String, root: &Path) -> String {
    let root_str = root.to_string_lossy();
    if root_str.is_empty() {
        return text;
    }
    text.replace(root_str.as_ref(), "<worktree>")
}

fn sanitize_rpc_error(err: RpcError, root: &Path) -> RpcError {
    RpcError::new(err.code, sanitize_err_text(err.message, root))
}

fn deserialize_optional_nullable_u64<'de, D>(deserializer: D) -> std::result::Result<Option<Option<u64>>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Some(Option::<u64>::deserialize(deserializer)?))
}

fn deserialize_optional_nullable_string<'de, D>(deserializer: D) -> std::result::Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

fn session_workspace(connection: &MobileConnection, session_id: &str) -> Result<(PathBuf, String, PathBuf)> {
    let session = index::get(session_id).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    let root = map_rpc(canonical_session_root(&session))?;
    connection.remember_active_session(session_id);
    let store_root = crate::store::root().map_err(|e| rpc_err(RpcError::internal(e)))?;
    let workspace = review_comments::workspace_key(&root)
        .map_err(|e| rpc_err(RpcError::internal(sanitize_err_text(format!("{e:#}"), &root))))?;
    Ok((store_root, workspace, root))
}

fn pending_count(comments: &[Comment]) -> usize {
    comments.iter().filter(|c| !c.sent).count()
}

fn sort_comments(comments: &mut [Comment]) {
    comments.sort_by(|a, b| {
        (&a.path, a.start_line, a.end_line, &a.created_at, &a.id).cmp(&(
            &b.path,
            b.start_line,
            b.end_line,
            &b.created_at,
            &b.id,
        ))
    });
}

fn map_review_store_error(err: anyhow::Error, root: &Path) -> anyhow::Error {
    let msg = sanitize_err_text(format!("{err:#}"), root);
    let lower = msg.to_ascii_lowercase();
    if lower.contains("changed") || lower.contains("revision") || lower.contains("stale") || lower.contains("conflict") {
        rpc_err(RpcError::new("conflict", msg))
    } else if lower.contains("not found") || lower.contains("no longer exists") {
        rpc_err(RpcError::not_found(msg))
    } else if lower.contains("invalid") || lower.contains("match") {
        rpc_err(RpcError::invalid(msg))
    } else {
        rpc_err(RpcError::internal(msg))
    }
}

// ---------------------------------------------------------------------------
// Reviewed files transactional store (keyed by review_comments::workspace_key)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ReviewedFileRecord {
    path: String,
    reviewed: bool,
    reviewed_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fingerprint: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct ReviewedFilesFile {
    #[serde(default)]
    workspaces: HashMap<String, BTreeMap<String, ReviewedFileRecord>>,
}

fn read_reviewed_files(store_root: &Path, workspace: &str) -> Result<Vec<ReviewedFileRecord>> {
    let path = store_root.join(REVIEWED_FILES_STORE);
    let file: ReviewedFilesFile = crate::store::read_json(&path)?.unwrap_or_default();
    let list = file
        .workspaces
        .get(workspace)
        .map(|map| map.values().filter(|r| r.reviewed).cloned().collect())
        .unwrap_or_default();
    Ok(list)
}

fn write_reviewed_file(
    store_root: &Path,
    workspace: &str,
    rel_path: &str,
    reviewed: bool,
    fingerprint: Option<String>,
) -> Result<Vec<ReviewedFileRecord>> {
    let path = store_root.join(REVIEWED_FILES_STORE);
    let lock = store_root.join(REVIEWED_FILES_LOCK);
    crate::store::transaction::run(&lock, REVIEWED_FILES_LOCK_WAIT, || {
        let mut file: ReviewedFilesFile = crate::store::read_json(&path)?.unwrap_or_default();
        let entry = file.workspaces.entry(workspace.to_string()).or_default();
        if reviewed {
            entry.insert(
                rel_path.to_string(),
                ReviewedFileRecord {
                    path: rel_path.to_string(),
                    reviewed: true,
                    reviewed_at: Utc::now().to_rfc3339(),
                    fingerprint,
                },
            );
        } else {
            entry.remove(rel_path);
        }
        let list: Vec<ReviewedFileRecord> = entry.values().filter(|r| r.reviewed).cloned().collect();
        crate::store::write_json(&path, &file)?;
        Ok(list)
    })
}

// ---------------------------------------------------------------------------
// Review RPC params & handlers
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewListCommentsParams {
    session_id: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default = "default_true")]
    include_sent: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewAddCommentParams {
    session_id: String,
    path: String,
    side: Side,
    start_line: usize,
    end_line: usize,
    line_text: String,
    note: String,
    #[serde(default)]
    base: Option<String>,
    #[serde(default)]
    original_path: Option<String>,
    #[serde(default)]
    context_before: Vec<String>,
    #[serde(default)]
    context_after: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewUpdateCommentParams {
    session_id: String,
    id: String,
    revision: u64,
    note: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewDeleteCommentParams {
    session_id: String,
    id: String,
    revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewReviewedFilesParams {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewSetFileReviewedParams {
    session_id: String,
    path: String,
    reviewed: bool,
    #[serde(default)]
    fingerprint: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewSubmitToAgentParams {
    session_id: String,
    tab_id: String,
    #[serde(default)]
    comment_ids: Vec<String>,
    #[serde(default)]
    preamble: Option<String>,
}

pub(super) fn review_list_comments(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: ReviewListCommentsParams = parse_params(params)?;
    let (store_root, workspace, root) = session_workspace(connection, &p.session_id)?;
    let mut all = review_comments::apply(&store_root, &workspace, Action::List)
        .map_err(|e| map_review_store_error(e, &root))?;
    sort_comments(&mut all);
    let pending = pending_count(&all);
    let filtered: Vec<Comment> = all
        .into_iter()
        .filter(|c| p.include_sent || !c.sent)
        .filter(|c| p.path.as_deref().is_none_or(|path| c.path == path))
        .collect();
    Ok(json!({
        "sessionId": p.session_id,
        "comments": filtered,
        "pendingCount": pending,
    }))
}

pub(super) fn review_add_comment(
    connection: &MobileConnection,
    device: &DeviceEntry,
    params: Value,
) -> Result<Value> {
    let p: ReviewAddCommentParams = parse_params(params)?;
    if !is_strictly_relative_path(&p.path) {
        return Err(rpc_err(RpcError::new(
            "path_forbidden",
            "Review comment path must be strictly relative to the session worktree.",
        )));
    }
    if let Some(orig) = p.original_path.as_deref() {
        if !is_strictly_relative_path(orig) {
            return Err(rpc_err(RpcError::new(
                "path_forbidden",
                "Original path must be strictly relative to the session worktree.",
            )));
        }
    }
    let (store_root, workspace, root) = session_workspace(connection, &p.session_id)?;
    let resolved_base = p.base.filter(|b| !b.trim().is_empty()).or_else(|| {
        crate::git::head_tree(&root)
            .ok()
            .or_else(|| crate::git::head_commit(&root))
            .or_else(|| Some("0000000".to_string()))
    });
    let anchor = Anchor {
        path: p.path,
        side: p.side,
        start_line: p.start_line,
        end_line: p.end_line,
        line_text: p.line_text,
        base: resolved_base,
        original_path: p.original_path,
        context_before: p.context_before,
        context_after: p.context_after,
    };
    review_comments::valid_anchor(&anchor, &p.note).map_err(|e| map_review_store_error(e, &root))?;
    let author_name = effective_user(device).ok().map(|u| u.display_name);
    let author = Author {
        kind: AuthorKind::User,
        name: author_name,
        ..Default::default()
    };
    let before_ids: HashSet<String> = review_comments::apply(&store_root, &workspace, Action::List)
        .map_err(|e| map_review_store_error(e, &root))?
        .into_iter()
        .map(|c| c.id)
        .collect();
    let mut comments = review_comments::apply(
        &store_root,
        &workspace,
        Action::Save {
            anchor: Box::new(anchor),
            note: p.note,
            expected: None,
            author,
        },
    )
    .map_err(|e| map_review_store_error(e, &root))?;
    let created = comments
        .iter()
        .find(|c| !before_ids.contains(&c.id))
        .cloned()
        .or_else(|| comments.last().cloned())
        .ok_or_else(|| rpc_err(RpcError::internal("comment was not persisted")))?;
    sort_comments(&mut comments);
    let pending = pending_count(&comments);
    Ok(json!({
        "sessionId": p.session_id,
        "comment": created,
        "comments": comments,
        "pendingCount": pending,
    }))
}

pub(super) fn review_update_comment(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: ReviewUpdateCommentParams = parse_params(params)?;
    let (store_root, workspace, root) = session_workspace(connection, &p.session_id)?;
    let current = review_comments::apply(&store_root, &workspace, Action::List)
        .map_err(|e| map_review_store_error(e, &root))?;
    let existing = current
        .into_iter()
        .find(|c| c.id == p.id)
        .ok_or_else(|| rpc_err(RpcError::not_found("review comment not found")))?;
    let anchor = Anchor {
        path: existing.path,
        side: existing.side,
        start_line: existing.start_line,
        end_line: existing.end_line,
        line_text: existing.line_text,
        base: existing.base,
        original_path: existing.original_path,
        context_before: existing.context_before,
        context_after: existing.context_after,
    };
    review_comments::valid_anchor(&anchor, &p.note).map_err(|e| map_review_store_error(e, &root))?;
    let mut comments = review_comments::apply(
        &store_root,
        &workspace,
        Action::Save {
            anchor: Box::new(anchor),
            note: p.note,
            expected: Some(Revision {
                id: p.id.clone(),
                revision: p.revision,
            }),
            author: Author::default(),
        },
    )
    .map_err(|e| map_review_store_error(e, &root))?;
    let updated = comments
        .iter()
        .find(|c| c.id == p.id)
        .cloned()
        .ok_or_else(|| rpc_err(RpcError::not_found("review comment not found after update")))?;
    sort_comments(&mut comments);
    let pending = pending_count(&comments);
    Ok(json!({
        "sessionId": p.session_id,
        "comment": updated,
        "comments": comments,
        "pendingCount": pending,
    }))
}

pub(super) fn review_delete_comment(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: ReviewDeleteCommentParams = parse_params(params)?;
    let (store_root, workspace, root) = session_workspace(connection, &p.session_id)?;
    let mut comments = review_comments::apply(
        &store_root,
        &workspace,
        Action::Delete {
            expected: Revision {
                id: p.id.clone(),
                revision: p.revision,
            },
        },
    )
    .map_err(|e| map_review_store_error(e, &root))?;
    sort_comments(&mut comments);
    let pending = pending_count(&comments);
    Ok(json!({
        "sessionId": p.session_id,
        "deletedId": p.id,
        "comments": comments,
        "pendingCount": pending,
    }))
}

pub(super) fn review_reviewed_files(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: ReviewReviewedFilesParams = parse_params(params)?;
    let (store_root, workspace, root) = session_workspace(connection, &p.session_id)?;
    let files = read_reviewed_files(&store_root, &workspace)
        .map_err(|e| rpc_err(RpcError::internal(sanitize_err_text(format!("{e:#}"), &root))))?;
    Ok(json!({
        "sessionId": p.session_id,
        "files": files,
    }))
}

pub(super) fn review_set_file_reviewed(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: ReviewSetFileReviewedParams = parse_params(params)?;
    let rel_path = p.path.trim();
    if !is_strictly_relative_path(rel_path) {
        return Err(rpc_err(RpcError::new(
            "path_forbidden",
            "Reviewed file path must be strictly relative to the session worktree.",
        )));
    }
    let (store_root, workspace, root) = session_workspace(connection, &p.session_id)?;
    let files = write_reviewed_file(&store_root, &workspace, rel_path, p.reviewed, p.fingerprint)
        .map_err(|e| rpc_err(RpcError::internal(sanitize_err_text(format!("{e:#}"), &root))))?;
    Ok(json!({
        "sessionId": p.session_id,
        "path": rel_path,
        "reviewed": p.reviewed,
        "files": files,
    }))
}

pub(super) fn format_review_comments_prompt(comments: &[Comment], preamble: Option<&str>) -> String {
    let mut out = String::new();
    let header = preamble
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Please address the following code review comments:");
    out.push_str(header);
    out.push_str("\n\n");
    for (idx, comment) in comments.iter().enumerate() {
        let side_label = match comment.side {
            Side::Before => "before",
            Side::After => "after",
        };
        let line_spec = if comment.start_line == comment.end_line {
            format!("L{}", comment.start_line)
        } else {
            format!("L{}-L{}", comment.start_line, comment.end_line)
        };
        out.push_str(&format!(
            "{}. `{}` ({}, {}):\n",
            idx + 1,
            comment.path,
            line_spec,
            side_label
        ));
        let quote = comment.line_text.trim();
        if !quote.is_empty() {
            let clipped: String = quote.lines().take(6).collect::<Vec<_>>().join("\n");
            out.push_str("```\n");
            out.push_str(&clipped);
            out.push_str("\n```\n");
        }
        out.push_str(comment.note.trim());
        out.push_str("\n\n");
    }
    let trimmed = out.trim_end().to_string();
    if trimmed.len() <= MAX_SUBMIT_PROMPT_BYTES {
        return trimmed;
    }
    let mut end = MAX_SUBMIT_PROMPT_BYTES;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n\n[Review comments truncated to fit message limit]", &trimmed[..end])
}

pub(super) fn review_submit_to_agent(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: ReviewSubmitToAgentParams = parse_params(params)?;
    validate_session_tab(&p.session_id, &p.tab_id)?;
    if p.preamble.as_ref().is_some_and(|s| s.len() > MAX_REVIEW_PREAMBLE_BYTES) {
        return Err(rpc_err(RpcError::invalid("preamble exceeds 4 KiB")));
    }
    let (store_root, workspace, root) = session_workspace(connection, &p.session_id)?;
    let mut all = review_comments::apply(&store_root, &workspace, Action::List)
        .map_err(|e| map_review_store_error(e, &root))?;
    sort_comments(&mut all);

    let selected: Vec<Comment> = if p.comment_ids.is_empty() {
        all.iter().filter(|c| !c.sent).cloned().collect()
    } else {
        let wanted: HashSet<&str> = p.comment_ids.iter().map(String::as_str).collect();
        all.iter()
            .filter(|c| !c.sent && wanted.contains(c.id.as_str()))
            .cloned()
            .collect()
    };
    if selected.is_empty() {
        return Err(rpc_err(RpcError::invalid(
            "No pending review comments to submit.",
        )));
    }

    let prompt = format_review_comments_prompt(&selected, p.preamble.as_deref());
    let outcome = send_attributed(connection, &p.session_id, &p.tab_id, &prompt, Vec::new(), Vec::new(), None, false)?.outcome;

    let revisions: Vec<Revision> = selected
        .iter()
        .map(|c| Revision {
            id: c.id.clone(),
            revision: c.revision,
        })
        .collect();
    let submitted_ids: Vec<String> = selected.iter().map(|c| c.id.clone()).collect();
    let submitted_count = submitted_ids.len();

    let mut updated = review_comments::apply(&store_root, &workspace, Action::Sent { comments: revisions, to: Some(review_comments::Recipient { session_id: p.session_id.clone(), tab_id: p.tab_id.clone() }) })
        .unwrap_or(all);
    sort_comments(&mut updated);
    let pending = pending_count(&updated);
    Ok(json!({
        "sessionId": p.session_id,
        "tabId": p.tab_id,
        "submittedCount": submitted_count,
        "submittedIds": submitted_ids,
        "queued": outcome.queued,
        "comments": updated,
        "pendingCount": pending,
    }))
}

// ---------------------------------------------------------------------------
// Scoped FS Write RPC params & handlers (`fsWrite: 1`)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FsWriteParams {
    #[serde(default)]
    session_id: Option<String>,
    path: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    data_b64: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_nullable_u64")]
    expected_mtime_ms: Option<Option<u64>>,
    #[serde(default, deserialize_with = "deserialize_optional_nullable_string")]
    expected_etag: Option<Option<String>>,
    #[serde(default)]
    create_parents: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FsMkdirParams {
    #[serde(default)]
    session_id: Option<String>,
    path: String,
    #[serde(default)]
    recursive: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FsRenameParams {
    #[serde(default)]
    session_id: Option<String>,
    from: String,
    to: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FsDeleteParams {
    #[serde(default)]
    session_id: Option<String>,
    path: String,
    #[serde(default)]
    recursive: bool,
}

/// Strictly validate a relative path component-by-component inside `root`:
/// rejects empty paths, absolute paths, `..`, backslashes, NUL bytes, and
/// any intermediate symlink pointing outside `root`. Optionally creates
/// missing parent directories strictly inside `root`.
fn validate_and_prepare_confined_path(
    root: &Path,
    raw: &str,
    create_parents: bool,
) -> std::result::Result<(PathBuf, String), RpcError> {
    if !is_strictly_relative_path(raw) {
        return Err(RpcError::new(
            "path_forbidden",
            "paths must be strictly relative to the session worktree",
        ));
    }
    let rel = Path::new(raw);
    let components: Vec<&std::ffi::OsStr> = rel
        .components()
        .map(|c| match c {
            Component::Normal(part) => Ok(part),
            _ => Err(RpcError::new(
                "path_forbidden",
                "paths must be strictly relative to the session worktree",
            )),
        })
        .collect::<std::result::Result<_, _>>()?;
    if components.is_empty() {
        return Err(RpcError::new("path_forbidden", "the worktree root cannot be modified"));
    }

    // Walk parent directories and verify every existing component stays inside `root`.
    let mut cursor = root.to_path_buf();
    for part in &components[..components.len() - 1] {
        cursor.push(part);
        match std::fs::symlink_metadata(&cursor) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    let resolved = crate::paths::canonicalize(&cursor).map_err(|_| {
                        RpcError::new("path_forbidden", "path traverses an invalid symlink")
                    })?;
                    if !resolved.starts_with(root) {
                        return Err(RpcError::new(
                            "path_forbidden",
                            "path resolves outside the session worktree",
                        ));
                    }
                    if !resolved.is_dir() {
                        return Err(RpcError::invalid("a parent path component is not a directory"));
                    }
                    cursor = resolved;
                } else if !meta.is_dir() {
                    return Err(RpcError::invalid("a parent path component is not a directory"));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if create_parents {
                    std::fs::create_dir(&cursor)
                        .map_err(|e| RpcError::internal(sanitize_err_text(e.to_string(), root)))?;
                } else {
                    return Err(RpcError::not_found("the parent directory does not exist"));
                }
            }
            Err(err) => {
                return Err(RpcError::internal(sanitize_err_text(err.to_string(), root)));
            }
        }
    }

    let final_path = cursor.join(components[components.len() - 1]);
    let normalized = components
        .iter()
        .map(|p| p.to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    Ok((final_path, normalized))
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

pub(super) fn fs_write(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: FsWriteParams = parse_params(params)?;
    let root = resolve_workspace_root(connection, p.session_id.as_deref(), None)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }

    // Validate payload size before touching filesystem.
    let byte_len = match (&p.text, &p.data_b64) {
        (Some(text), None) => text.len(),
        (None, Some(b64)) => {
            let decoded = STANDARD
                .decode(b64)
                .map_err(|_| rpc_err(RpcError::invalid("dataB64 is not valid base64")))?;
            decoded.len()
        }
        _ => {
            return Err(rpc_err(RpcError::invalid(
                "pass exactly one of text or dataB64",
            )));
        }
    };
    if byte_len > FS_WRITE_MAX_BYTES {
        return Err(rpc_err(RpcError::new(
            "too_large",
            format!("file payload exceeds the {} byte mobile write limit", FS_WRITE_MAX_BYTES),
        )));
    }

    let (target_path, normalized) =
        map_rpc(validate_and_prepare_confined_path(&root, &p.path, p.create_parents))?;

    // Check symlink on the target itself before mtime check.
    if let Ok(meta) = std::fs::symlink_metadata(&target_path) {
        if meta.file_type().is_symlink() {
            let resolved = crate::paths::canonicalize(&target_path).map_err(|_| {
                rpc_err(RpcError::new(
                    "path_forbidden",
                    "target symlink escapes or cannot be resolved inside the worktree",
                ))
            })?;
            if !resolved.starts_with(&root) {
                return Err(rpc_err(RpcError::new(
                    "path_forbidden",
                    "target path resolves outside the session worktree",
                )));
            }
        }
    }

    // Optimistic concurrency check on `expectedMtimeMs`.
    if let Some(expected_opt) = p.expected_mtime_ms {
        match std::fs::metadata(&target_path) {
            Ok(meta) => {
                if meta.is_dir() {
                    return Err(rpc_err(RpcError::invalid("the path is a directory")));
                }
                match expected_opt {
                    None => {
                        return Err(rpc_err(RpcError::new(
                            "conflict",
                            "the file already exists",
                        )));
                    }
                    Some(expected_ms) => {
                        let current_ms = file_mtime_ms(&meta);
                        if current_ms != Some(expected_ms) {
                            return Err(rpc_err(RpcError::new(
                                "conflict",
                                "the file was modified on disk since it was read",
                            )));
                        }
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if expected_opt.is_some() {
                    return Err(rpc_err(RpcError::new(
                        "conflict",
                        "the file no longer exists on disk",
                    )));
                }
            }
            Err(err) => {
                return Err(rpc_err(RpcError::internal(sanitize_err_text(
                    err.to_string(),
                    &root,
                ))));
            }
        }
    }

    let files = connection.files_for_root(&root);
    let mut write_params = json!({ "path": normalized });
    if let Some(text) = p.text {
        write_params["text"] = json!(text);
    } else if let Some(b64) = p.data_b64 {
        write_params["dataB64"] = json!(b64);
    }
    if let Some(expected_etag) = p.expected_etag {
        write_params["expectedEtag"] = match expected_etag {
            Some(tag) => json!(tag),
            None => Value::Null,
        };
    }

    let mut result = map_rpc(
        files
            .write(&connection.fs_peer_id().to_string(), &write_params)
            .map_err(|e| sanitize_rpc_error(e, &root)),
    )?;
    let mtime_ms = std::fs::metadata(&target_path)
        .ok()
        .and_then(|meta| file_mtime_ms(&meta));
    result["mtimeMs"] = json!(mtime_ms);
    Ok(result)
}

pub(super) fn fs_mkdir(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: FsMkdirParams = parse_params(params)?;
    let root = resolve_workspace_root(connection, p.session_id.as_deref(), None)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    let (_target_path, normalized) =
        map_rpc(validate_and_prepare_confined_path(&root, &p.path, p.recursive))?;
    let files = connection.files_for_root(&root);
    map_rpc(
        files
            .mkdir(&json!({ "path": normalized }))
            .map_err(|e| sanitize_rpc_error(e, &root)),
    )
}

pub(super) fn fs_rename(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: FsRenameParams = parse_params(params)?;
    let root = resolve_workspace_root(connection, p.session_id.as_deref(), None)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    let (_, from_norm) = map_rpc(validate_and_prepare_confined_path(&root, &p.from, false))?;
    let (_, to_norm) = map_rpc(validate_and_prepare_confined_path(&root, &p.to, false))?;
    let files = connection.files_for_root(&root);
    map_rpc(
        files
            .rename(&json!({ "from": from_norm, "to": to_norm }))
            .map_err(|e| sanitize_rpc_error(e, &root)),
    )
}

pub(super) fn fs_delete(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: FsDeleteParams = parse_params(params)?;
    let root = resolve_workspace_root(connection, p.session_id.as_deref(), None)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    let (_, path_norm) = map_rpc(validate_and_prepare_confined_path(&root, &p.path, false))?;
    let files = connection.files_for_root(&root);
    let mut reply = map_rpc(
        files
            .delete(&json!({ "path": path_norm, "recursive": p.recursive }))
            .map_err(|e| sanitize_rpc_error(e, &root)),
    )?;
    reply["deleted"] = json!(true);
    Ok(reply)
}
