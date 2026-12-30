//! Phase 2 (PRO-636) Phone RPC handlers: multi-tracker issues (GitHub, Linear,
//! Jira), work claims, and issue pipeline status/lifecycle/config.
//!
//! All request params use `#[serde(rename_all = "camelCase", deny_unknown_fields)]`.
//! No raw host filesystem paths are ever accepted or returned.

use std::path::{Path, PathBuf};

use anyhow::Result;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::issue_ops::{
    self, DescriptionEdit, IssueCapabilities, IssueCreate, IssueOpError, IssueOpErrorKind,
    Provider, StateChange, Target,
};
use crate::issues::{AssigneeFilter, IssueFilter};
use crate::remote::protocol::RpcError;
use crate::store::{index, projects};

use super::rpc::{parse_params, MobileConnection, PhoneRpcError};

const MAX_ISSUE_COMMENT_BYTES: usize = 64 * 1024;
const MAX_ISSUE_TITLE_CHARS: usize = 512;
const MAX_ISSUE_DESC_BYTES: usize = 128 * 1024;

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn map_issue_op_err(err: IssueOpError) -> anyhow::Error {
    let code = match err.kind {
        IssueOpErrorKind::NotSignedIn | IssueOpErrorKind::MissingScope | IssueOpErrorKind::Forbidden => "forbidden",
        IssueOpErrorKind::NotFound => "not_found",
        IssueOpErrorKind::Conflict => "conflict",
        IssueOpErrorKind::RateLimited => "backpressure",
        IssueOpErrorKind::Unsupported | IssueOpErrorKind::NotImplemented => "unsupported",
        IssueOpErrorKind::Invalid => "invalid_params",
        IssueOpErrorKind::Network | IssueOpErrorKind::Moved | IssueOpErrorKind::Other => "unavailable",
    };
    rpc_err(RpcError::new(code, err.message))
}

fn resolve_project_path(
    connection: &MobileConnection,
    project_id: Option<&str>,
    session_id: Option<&str>,
) -> Result<Option<PathBuf>> {
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        let project = projects::by_public_id(pid)
            .map_err(|_| rpc_err(RpcError::not_found("project not found")))?;
        return Ok(Some(PathBuf::from(project.path)));
    }
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        let session = index::get(sid)
            .map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
        connection.remember_active_session(sid);
        if !session.project_path.is_empty() {
            return Ok(Some(PathBuf::from(session.project_path)));
        }
    }
    Ok(None)
}

fn resolve_issue_target(
    connection: &MobileConnection,
    provider: Provider,
    project_id: Option<&str>,
    session_id: Option<&str>,
) -> Result<Target> {
    let project_path = resolve_project_path(connection, project_id, session_id)?
        .or_else(|| if provider == Provider::Github { resolve_default_github_project_path() } else { None });
    let path_ref = match (provider, project_path.as_deref()) {
        (Provider::Github, Some(p)) => p,
        (Provider::Github, None) => {
            return Err(rpc_err(RpcError::invalid(
                "No project added on this computer. Add a GitHub repository in TerminalX first.",
            )));
        }
        (_, Some(p)) => p,
        (_, None) => Path::new("."),
    };
    Target::resolve(path_ref, provider).map_err(map_issue_op_err)
}

fn provider_name(provider: Provider) -> &'static str {
    match provider {
        Provider::Github => "github",
        Provider::Linear => "linear",
        Provider::Jira => "jira",
    }
}

/// Convert an `issue_pipeline::Pipeline` to phone-safe JSON: strips raw
/// `projectPath` and replaces it with `projectId`.
pub(super) fn sanitize_pipeline(pipeline: &crate::issue_pipeline::Pipeline) -> Result<Value> {
    let mut val = serde_json::to_value(pipeline)?;
    if let Some(obj) = val.as_object_mut() {
        obj.remove("projectPath");
        // The automation owner's instruction, kept for the reviewer alone.
        obj.remove("task");
        obj.insert(
            "projectId".into(),
            json!(projects::public_id(&pipeline.project_path)),
        );
    }
    Ok(val)
}

/// The longest pipeline note a session row carries.
const SUMMARY_NOTE_CHARS: usize = 280;

/// Free text for a phone: no secret, and no folder of this computer. A path's
/// last part stays, since that is what names the thing.
fn phone_text(raw: &str, roots: &[&str], home: Option<&str>) -> String {
    static FOLDERS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(^|[\s'"`(\[=:])(?:file://(?:localhost)?)?(?:~?/(?:[^\s/'"`]+/)+|(?:[A-Za-z]:|~)\\(?:[^\s\\'"`]+\\)+)"#).expect("folder regex")
    });
    // Known folders first, the ones inside home before it: a name with a
    // space in it is one the pattern would stop at.
    let known = roots.iter().map(|root| (*root, "<workspace>")).chain(home.map(|home| (home, "~")));
    let text = known.filter(|(root, _)| root.len() > 1).fold(raw.to_string(), |text, (root, name)| name_folder(&text, root, name));
    crate::verify_pr::runner::redact_secrets(&FOLDERS.replace_all(&text, "$1"))
}

/// `text` with `folder` called `name`, where the folder's own name ends there.
fn name_folder(text: &str, folder: &str, name: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(folder) {
        let after = &rest[at + folder.len()..];
        let whole = !after.starts_with(|next: char| next.is_alphanumeric() || matches!(next, '-' | '_'));
        out.push_str(&rest[..at]);
        out.push_str(if whole { name } else { folder });
        rest = after;
    }
    out + rest
}

/// Every session's own pipeline, by its author: the newest one made. Empty
/// when the store cannot be read, and the rows then say what they did before.
pub(super) fn pipelines_by_author() -> std::collections::HashMap<String, crate::issue_pipeline::Pipeline> {
    let mut newest = std::collections::HashMap::<String, crate::issue_pipeline::Pipeline>::new();
    let pipelines = crate::issue_pipeline::store::list().unwrap_or_else(|error| {
        log::warn!("issue pipelines could not be read for the session list: {error:#}");
        Vec::new()
    });
    for pipeline in pipelines {
        let session = pipeline.author.session_id.clone();
        if newest.get(&session).is_none_or(|held| held.created <= pipeline.created) {
            newest.insert(session, pipeline);
        }
    }
    newest
}

/// What a session row says of its pipeline: where it stands and why, in the
/// words the pipeline itself is stored with, and none of its history.
pub(super) fn pipeline_summary(pipeline: &crate::issue_pipeline::Pipeline, cwd: &str) -> Value {
    let kind = |reason: &crate::issue_pipeline::StopReason| json!({ "kind": json!(reason)["kind"] });
    let mut summary = json!({ "id": pipeline.id, "state": pipeline.state, "stage": pipeline.stage });
    if let Some(issue_kind) = &pipeline.issue_kind { summary["issueKind"] = json!(issue_kind); }
    if let Some(reason) = &pipeline.reason { summary["reason"] = kind(reason); }
    if let Some(answered) = &pipeline.answered { summary["answered"] = kind(answered); }
    if let Some(fix) = &pipeline.ci_fix { summary["ciFix"] = json!({ "round": fix.round, "maxRounds": fix.max_rounds, "phase": fix.phase }); }
    if let Some(pr) = &pipeline.pr { summary["pr"] = json!({ "number": pr.number, "url": pr.url }); }
    if let Some(plan) = &pipeline.plan {
        let roots = [cwd, &pipeline.project_path];
        let steps: Vec<String> = plan.plan_steps.iter().map(|step| phone_note(step, &roots)).collect();
        let files: Vec<String> = plan.plan_files.iter().map(|file| phone_note(file, &roots)).collect();
        let mut plan_obj = json!({ "planSteps": steps, "planFiles": files });
        if let Some(note) = plan.plan_note.as_deref().map(str::trim).filter(|note| !note.is_empty()) {
            plan_obj["planNote"] = json!(phone_note(note, &roots));
        }
        if let Some(approved_at) = &plan.approved_at {
            plan_obj["approvedAt"] = json!(approved_at);
        }
        summary["plan"] = plan_obj;
    }
    if let Some(note) = pipeline.note.as_deref().map(str::trim).filter(|note| !note.is_empty()) {
        summary["note"] = json!(phone_note(note, &[cwd, &pipeline.project_path]));
    }
    summary
}

/// A pipeline's words as a phone shows them: short, and by [`phone_text`].
pub(super) fn phone_note(note: &str, roots: &[&str]) -> String {
    let home = dirs::home_dir().map(|home| home.to_string_lossy().into_owned());
    let text = phone_text(note, roots, home.as_deref());
    let mut short: String = text.chars().take(SUMMARY_NOTE_CHARS).collect();
    if short.len() < text.len() { short.push('…'); }
    short
}

fn sanitize_pipeline_value(mut val: Value) -> Value {
    if let Some(obj) = val.as_object_mut() {
        obj.remove("task");
        if let Some(path) = obj.remove("projectPath").and_then(|v| v.as_str().map(str::to_owned)) {
            obj.insert("projectId".into(), json!(projects::public_id(&path)));
        }
    }
    val
}

// ---------------------------------------------------------------------------
// Request parameter structs
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesListParams {
    provider: Provider,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    search: Option<String>,
    #[serde(default)]
    assigned_to_me: bool,
    #[serde(default)]
    assignee: Option<AssigneeFilter>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    team_id: Option<String>,
    #[serde(default)]
    jira_project_key: Option<String>,
    #[serde(default)]
    sort: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesGetParams {
    provider: Provider,
    id: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesCommentsParams {
    provider: Provider,
    id: String,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesClaimsParams {
    provider: Provider,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    issue_urls: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesCreateParams {
    provider: Provider,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    title: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    team_id: Option<String>,
    #[serde(default)]
    assignees: Vec<String>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    state_id: Option<String>,
    #[serde(default)]
    priority: Option<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesUpdateParams {
    provider: Provider,
    id: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    expected_updated_at: Option<String>,
    #[serde(default)]
    expected_description: Option<String>,
    #[serde(default)]
    state: Option<StateChange>,
    #[serde(default)]
    assignees: Option<Vec<String>>,
    #[serde(default)]
    labels: Option<Vec<String>>,
    #[serde(default)]
    priority: Option<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesCommentParams {
    provider: Provider,
    id: String,
    body: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesCommentEditParams {
    provider: Provider,
    id: String,
    comment_id: String,
    body: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesCommentDeleteParams {
    provider: Provider,
    id: String,
    comment_id: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesOptionsParams {
    provider: Provider,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    team_id: Option<String>,
    #[serde(default)]
    refresh: bool,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssuesProjectsParams {
    provider: Provider,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PipelineStatusParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    pipeline_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PipelineStartParams {
    session_id: String,
    tab_id: String,
    #[serde(default)]
    auto_merge: Option<bool>,
    #[serde(default)]
    resolve_conflicts: Option<bool>,
    #[serde(default)]
    adopt_pr: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PipelineIdParams {
    pipeline_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PipelineRequestPlanChangesParams {
    pipeline_id: String,
    feedback: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PipelineConfigureParams {
    #[serde(default)]
    pipeline_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    auto_merge: Option<bool>,
    #[serde(default)]
    resolve_conflicts: Option<bool>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    require_person: Option<bool>,
    #[serde(default)]
    max_rounds: Option<u32>,
    #[serde(default)]
    max_resolutions: Option<u32>,
    #[serde(default)]
    merge_method: Option<String>,
}

// ---------------------------------------------------------------------------
// Issue handlers
// ---------------------------------------------------------------------------

fn resolve_default_github_project_path() -> Option<PathBuf> {
    if let Ok((list, last_selected)) = projects::list() {
        let active: Vec<_> = list.into_iter().filter(|p| !p.archived).collect();
        if let Some(ref last) = last_selected {
            if let Some(found) = active.iter().find(|p| p.path == *last && p.kind == projects::ProjectKind::Git) {
                return Some(PathBuf::from(&found.path));
            }
        }
        if let Some(git) = active.iter().find(|p| p.kind == projects::ProjectKind::Git) {
            return Some(PathBuf::from(&git.path));
        }
        if let Some(first) = active.first() {
            return Some(PathBuf::from(&first.path));
        }
    }
    if let Ok(sessions) = index::load() {
        if let Some(session) = sessions.into_iter().find(|s| !s.archived && !s.project_path.is_empty()) {
            return Some(PathBuf::from(session.project_path));
        }
    }
    None
}

pub(super) fn issues_list(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesListParams = parse_params(params)?;
    let filter = IssueFilter {
        assigned_to_me: p.assigned_to_me,
        team_id: p.team_id,
        search: p.search,
        state: p.state,
        assignee: p.assignee,
        labels: p.labels,
        sort: p.sort,
    };
    let capabilities = IssueCapabilities::of(p.provider);
    let issues = match p.provider {
        Provider::Github => {
            let project_path = resolve_project_path(connection, p.project_id.as_deref(), p.session_id.as_deref())?
                .or_else(resolve_default_github_project_path);
            let Some(project_path) = project_path else {
                return Err(rpc_err(RpcError::invalid(
                    "No project added on this computer. Add a GitHub repository in TerminalX first.",
                )));
            };
            crate::issues::github_list(&project_path, &filter)
                .map_err(|e| rpc_err(RpcError::new("unavailable", format!("{e:#}"))))?
        }
        Provider::Linear => {
            let key = crate::linear_oauth::active_auth_header()
                .ok()
                .flatten()
                .ok_or_else(|| map_issue_op_err(IssueOpError::new(IssueOpErrorKind::NotSignedIn, Provider::Linear)))?;
            crate::issues::linear_list(&key, &filter)
                .map_err(|e| rpc_err(RpcError::new("unavailable", format!("{e:#}"))))?
        }
        Provider::Jira => {
            let project_key = p
                .jira_project_key
                .as_deref()
                .or(filter.team_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .ok_or_else(|| {
                    rpc_err(RpcError::invalid(
                        "jiraProjectKey is required to list Jira issues",
                    ))
                })?;
            crate::issues::jira::jira_list(&project_key, &filter)
                .map_err(|e| rpc_err(RpcError::new("unavailable", format!("{e:#}"))))?
        }
    };
    Ok(json!({
        "provider": provider_name(p.provider),
        "issues": issues,
        "capabilities": capabilities,
    }))
}

pub(super) fn issues_get(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesGetParams = parse_params(params)?;
    let id = p.id.trim();
    if id.is_empty() {
        return Err(rpc_err(RpcError::invalid("issue id is required")));
    }
    let target = resolve_issue_target(connection, p.provider, p.project_id.as_deref(), p.session_id.as_deref())?;
    let details = issue_ops::details(&target, id).map_err(map_issue_op_err)?;
    Ok(json!({ "issue": details }))
}

pub(super) fn issues_comments(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesCommentsParams = parse_params(params)?;
    let id = p.id.trim();
    if id.is_empty() {
        return Err(rpc_err(RpcError::invalid("issue id is required")));
    }
    let target = resolve_issue_target(connection, p.provider, p.project_id.as_deref(), p.session_id.as_deref())?;
    let page = issue_ops::comments(&target, id, p.cursor.as_deref()).map_err(map_issue_op_err)?;
    Ok(json!({
        "comments": page.comments,
        "nextCursor": page.next_cursor,
    }))
}

pub(super) fn issues_claims(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesClaimsParams = parse_params(params)?;
    let _ = &p.issue_urls;
    let project_path = resolve_project_path(connection, p.project_id.as_deref(), p.session_id.as_deref())?;
    let provider_str = provider_name(p.provider);
    let now = Utc::now();
    let now_ms = now.timestamp_millis();

    let sessions = index::load().map_err(|e| rpc_err(RpcError::internal(e)))?;
    let mut claims = Vec::new();
    for session in sessions.into_iter().filter(|s| !s.archived) {
        let Some(ref issue) = session.issue else { continue };
        if !issue.provider.eq_ignore_ascii_case(provider_str) {
            continue;
        }
        if let Some(ref target_proj) = project_path {
            if Path::new(&session.project_path) != target_proj.as_path() {
                continue;
            }
        }
        let state = if session.tabs.iter().any(|t| t.status == index::TabStatus::Waiting) {
            "waiting"
        } else if session.tabs.iter().any(|t| t.status == index::TabStatus::InProgress) {
            "working"
        } else {
            "idle"
        };
        let idle_seconds = chrono::DateTime::parse_from_rfc3339(&session.modified)
            .ok()
            .map(|dt| now.signed_duration_since(dt.with_timezone(&Utc)).num_seconds().max(0) as u64)
            .unwrap_or(0);
        claims.push(json!({
            "sessionId": session.id,
            "issue": {
                "provider": issue.provider,
                "id": issue.id,
                "identifier": issue.identifier,
            },
            "title": session.title,
            "branch": session.branch,
            "state": state,
            "isLocal": true,
            "cloud": false,
            "personName": "You",
            "isYou": true,
            "deviceLabel": Value::Null,
            "idleSeconds": idle_seconds,
        }));
    }

    Ok(json!({
        "provider": provider_str,
        "available": true,
        "reason": Value::Null,
        "now": now_ms,
        "claims": claims,
    }))
}

pub(super) fn issues_create(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesCreateParams = parse_params(params)?;
    let title = p.title.trim();
    if title.is_empty() || title.chars().count() > MAX_ISSUE_TITLE_CHARS {
        return Err(rpc_err(RpcError::invalid(
            "Issue title must contain 1 to 512 characters.",
        )));
    }
    if p.description.len() > MAX_ISSUE_DESC_BYTES {
        return Err(rpc_err(RpcError::new(
            "too_large",
            "Issue description exceeds the 128 KiB limit.",
        )));
    }
    let target = resolve_issue_target(connection, p.provider, p.project_id.as_deref(), p.session_id.as_deref())?;
    let input = IssueCreate {
        team_id: p.team_id,
        title: title.to_string(),
        description: p.description,
        assignees: p.assignees,
        labels: p.labels,
        state_id: p.state_id,
        priority: p.priority,
    };
    let created = issue_ops::create(&target, &input).map_err(map_issue_op_err)?;
    Ok(json!({ "issue": created }))
}

pub(super) fn issues_update(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesUpdateParams = parse_params(params)?;
    let id = p.id.trim();
    if id.is_empty() {
        return Err(rpc_err(RpcError::invalid("issue id is required")));
    }
    let has_any = p.title.is_some()
        || p.description.is_some()
        || p.state.is_some()
        || p.assignees.is_some()
        || p.labels.is_some()
        || p.priority.is_some();
    if !has_any {
        return Err(rpc_err(RpcError::invalid(
            "At least one issue field to update must be provided.",
        )));
    }
    if let Some(ref title) = p.title {
        if title.trim().is_empty() || title.chars().count() > MAX_ISSUE_TITLE_CHARS {
            return Err(rpc_err(RpcError::invalid(
                "Issue title must contain 1 to 512 characters.",
            )));
        }
    }
    if let Some(ref desc) = p.description {
        if desc.len() > MAX_ISSUE_DESC_BYTES {
            return Err(rpc_err(RpcError::new(
                "too_large",
                "Issue description exceeds the 128 KiB limit.",
            )));
        }
    }

    let target = resolve_issue_target(connection, p.provider, p.project_id.as_deref(), p.session_id.as_deref())?;
    let mut latest = None;
    if let Some(ref title) = p.title {
        latest = Some(issue_ops::set_title(&target, id, title).map_err(map_issue_op_err)?);
    }
    if let Some(description) = p.description {
        let edit = DescriptionEdit {
            description,
            expected_updated_at: p.expected_updated_at,
            expected_description: p.expected_description,
        };
        latest = Some(issue_ops::set_description(&target, id, &edit).map_err(map_issue_op_err)?);
    }
    if let Some(ref change) = p.state {
        latest = Some(issue_ops::set_state(&target, id, change).map_err(map_issue_op_err)?);
    }
    if let Some(ref assignees) = p.assignees {
        latest = Some(issue_ops::set_assignees(&target, id, assignees).map_err(map_issue_op_err)?);
    }
    if let Some(ref labels) = p.labels {
        latest = Some(issue_ops::set_labels(&target, id, labels).map_err(map_issue_op_err)?);
    }
    if let Some(priority) = p.priority {
        latest = Some(issue_ops::set_priority(&target, id, priority).map_err(map_issue_op_err)?);
    }
    Ok(json!({ "issue": latest }))
}

pub(super) fn issues_comment(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesCommentParams = parse_params(params)?;
    let id = p.id.trim();
    if id.is_empty() {
        return Err(rpc_err(RpcError::invalid("issue id is required")));
    }
    let body = p.body.trim();
    if body.is_empty() || body.len() > MAX_ISSUE_COMMENT_BYTES {
        return Err(rpc_err(RpcError::invalid(
            "Comment body must contain 1 to 65536 bytes.",
        )));
    }
    let target = resolve_issue_target(connection, p.provider, p.project_id.as_deref(), p.session_id.as_deref())?;
    let comment = issue_ops::comment_add(&target, id, body).map_err(map_issue_op_err)?;
    Ok(json!({ "comment": comment }))
}

pub(super) fn issues_comment_edit(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesCommentEditParams = parse_params(params)?;
    let id = p.id.trim();
    let comment_id = p.comment_id.trim();
    if id.is_empty() || comment_id.is_empty() {
        return Err(rpc_err(RpcError::invalid("issue id and commentId are required")));
    }
    let body = p.body.trim();
    if body.is_empty() || body.len() > MAX_ISSUE_COMMENT_BYTES {
        return Err(rpc_err(RpcError::invalid(
            "Comment body must contain 1 to 65536 bytes.",
        )));
    }
    let target = resolve_issue_target(connection, p.provider, p.project_id.as_deref(), p.session_id.as_deref())?;
    let comment = issue_ops::comment_edit(&target, id, comment_id, body).map_err(map_issue_op_err)?;
    Ok(json!({ "comment": comment }))
}

pub(super) fn issues_comment_delete(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesCommentDeleteParams = parse_params(params)?;
    let id = p.id.trim();
    let comment_id = p.comment_id.trim();
    if id.is_empty() || comment_id.is_empty() {
        return Err(rpc_err(RpcError::invalid("issue id and commentId are required")));
    }
    let target = resolve_issue_target(connection, p.provider, p.project_id.as_deref(), p.session_id.as_deref())?;
    issue_ops::comment_delete(&target, id, comment_id).map_err(map_issue_op_err)?;
    Ok(json!({ "deleted": true }))
}

pub(super) fn issues_options(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: IssuesOptionsParams = parse_params(params)?;
    let target = resolve_issue_target(connection, p.provider, p.project_id.as_deref(), p.session_id.as_deref())?;
    let options = issue_ops::options(
        &target,
        p.id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        p.team_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        p.refresh,
    )
    .map_err(map_issue_op_err)?;
    Ok(json!({ "options": options }))
}

pub(super) fn issues_projects(params: Value) -> Result<Value> {
    let p: IssuesProjectsParams = parse_params(params)?;
    let projects = match p.provider {
        Provider::Jira => {
            let creds = crate::issues::jira::connection()
                .map_err(|_| map_issue_op_err(IssueOpError::new(IssueOpErrorKind::NotSignedIn, Provider::Jira)))?;
            crate::issues::jira::jira_projects_with(&creds)
                .map_err(|e| map_issue_op_err(issue_ops::jira_error(&e)))?
        }
        Provider::Linear => {
            let key = crate::linear_oauth::active_auth_header()
                .ok()
                .flatten()
                .ok_or_else(|| map_issue_op_err(IssueOpError::new(IssueOpErrorKind::NotSignedIn, Provider::Linear)))?;
            crate::issues::linear_teams(&key)
                .map_err(|_| map_issue_op_err(IssueOpError::new(IssueOpErrorKind::Other, Provider::Linear)))?
        }
        Provider::Github => Vec::new(),
    };
    Ok(json!({
        "provider": provider_name(p.provider),
        "projects": projects,
    }))
}

// ---------------------------------------------------------------------------
// Issue Pipeline handlers
// ---------------------------------------------------------------------------

pub(super) fn pipeline_status(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PipelineStatusParams = parse_params(params)?;
    let project_path = resolve_project_path(connection, p.project_id.as_deref(), p.session_id.as_deref())?;
    let settings = project_path
        .as_deref()
        .and_then(|path| projects::issue_pipeline_settings(path.to_str()?).ok().map(projects::shown_settings));

    if let Some(id) = p.pipeline_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let pipeline = crate::issue_pipeline::store::get(id)
            .map_err(|_| rpc_err(RpcError::not_found("pipeline not found")))?;
        let sanitized = sanitize_pipeline(&pipeline)?;
        return Ok(json!({
            "pipeline": sanitized.clone(),
            "pipelines": [sanitized],
            "settings": settings,
        }));
    }

    if let Some(sid) = p.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        connection.remember_active_session(sid);
        let found = crate::issue_pipeline::store::for_session(sid)
            .map_err(|e| rpc_err(RpcError::internal(e)))?;
        let sanitized = found.as_ref().map(sanitize_pipeline).transpose()?;
        let list: Vec<Value> = sanitized.iter().cloned().collect();
        return Ok(json!({
            "pipeline": sanitized,
            "pipelines": list,
            "settings": settings,
        }));
    }

    let all = crate::issue_pipeline::store::list().map_err(|e| rpc_err(RpcError::internal(e)))?;
    let mut pipelines = Vec::new();
    for pipeline in all {
        if let Some(ref target_path) = project_path {
            if Path::new(&pipeline.project_path) != target_path.as_path() {
                continue;
            }
        }
        pipelines.push(sanitize_pipeline(&pipeline)?);
    }
    Ok(json!({
        "pipeline": Value::Null,
        "pipelines": pipelines,
        "settings": settings,
    }))
}

pub(super) fn pipeline_start(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PipelineStartParams = parse_params(params)?;
    let mut reply = connection.call(
        "pipelineStart",
        json!({
            "sessionId": p.session_id,
            "tabId": p.tab_id,
            "autoMerge": p.auto_merge,
            "resolveConflicts": p.resolve_conflicts,
            "adoptPr": p.adopt_pr,
        }),
    )?;
    connection.remember_active_session(&p.session_id);
    if let Some(obj) = reply.as_object_mut() {
        if let Some(pipeline) = obj.remove("pipeline") {
            obj.insert("pipeline".into(), sanitize_pipeline_value(pipeline));
        }
    }
    Ok(reply)
}

pub(super) fn pipeline_pause(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PipelineIdParams = parse_params(params)?;
    let pipeline = connection.call(
        "pipelineAct",
        json!({ "id": p.pipeline_id, "action": "stop" }),
    )?;
    Ok(json!({ "pipeline": sanitize_pipeline_value(pipeline) }))
}

pub(super) fn pipeline_resume(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PipelineIdParams = parse_params(params)?;
    let pipeline = connection.call(
        "pipelineAct",
        json!({ "id": p.pipeline_id, "action": "resume" }),
    )?;
    Ok(json!({ "pipeline": sanitize_pipeline_value(pipeline) }))
}

pub(super) fn pipeline_approve_plan(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PipelineIdParams = parse_params(params)?;
    let pipeline = connection.call(
        "pipelineAct",
        json!({ "id": p.pipeline_id, "action": "approvePlan" }),
    )?;
    Ok(json!({ "pipeline": sanitize_pipeline_value(pipeline) }))
}

pub(super) fn pipeline_request_plan_changes(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PipelineRequestPlanChangesParams = parse_params(params)?;
    let feedback = p.feedback.trim();
    if feedback.is_empty() {
        return Err(rpc_err(RpcError::invalid("Say what should change in the plan.")));
    }
    let pipeline = connection.call(
        "pipelineAct",
        json!({ "id": p.pipeline_id, "action": "requestPlanChanges", "feedback": feedback }),
    )?;
    Ok(json!({ "pipeline": sanitize_pipeline_value(pipeline) }))
}

pub(super) fn pipeline_cancel(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PipelineIdParams = parse_params(params)?;
    // Idempotent: if already stopped, return current sanitized state cleanly.
    if let Ok(existing) = crate::issue_pipeline::store::get(&p.pipeline_id) {
        if existing.stopped || existing.state == crate::issue_pipeline::State::Merged {
            return Ok(json!({
                "pipeline": sanitize_pipeline(&existing)?,
                "cancelled": true,
            }));
        }
    }
    let pipeline = connection.call(
        "pipelineAct",
        json!({ "id": p.pipeline_id, "action": "stop" }),
    )?;
    Ok(json!({
        "pipeline": sanitize_pipeline_value(pipeline),
        "cancelled": true,
    }))
}

pub(super) fn pipeline_configure(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: PipelineConfigureParams = parse_params(params)?;
    if p.pipeline_id.is_none() && p.project_id.is_none() {
        return Err(rpc_err(RpcError::invalid(
            "Provide pipelineId or projectId to configure.",
        )));
    }
    if let Some(ref method) = p.merge_method {
        if !matches!(method.as_str(), "merge" | "squash" | "rebase") {
            return Err(rpc_err(RpcError::invalid(
                "mergeMethod must be \"merge\", \"squash\", or \"rebase\".",
            )));
        }
    }
    if let Some(rounds) = p.max_rounds {
        if !(1..=10).contains(&rounds) {
            return Err(rpc_err(RpcError::invalid(
                "maxRounds must be between 1 and 10.",
            )));
        }
    }
    if let Some(resolutions) = p.max_resolutions {
        if !(1..=10).contains(&resolutions) {
            return Err(rpc_err(RpcError::invalid(
                "maxResolutions must be between 1 and 10.",
            )));
        }
    }

    let mut updated_pipeline = Value::Null;
    if let Some(ref pid) = p.pipeline_id {
        if p.auto_merge.is_some() || p.resolve_conflicts.is_some() {
            let reply = connection.call(
                "pipelineConfigure",
                json!({
                    "id": pid,
                    "autoMerge": p.auto_merge,
                    "resolveConflicts": p.resolve_conflicts,
                }),
            )?;
            updated_pipeline = sanitize_pipeline_value(reply);
        } else {
            let existing = crate::issue_pipeline::store::get(pid)
                .map_err(|_| rpc_err(RpcError::not_found("pipeline not found")))?;
            updated_pipeline = sanitize_pipeline(&existing)?;
        }
    }

    let mut updated_settings = Value::Null;
    if let Some(ref project_id) = p.project_id {
        let project = projects::by_public_id(project_id)
            .map_err(|_| rpc_err(RpcError::not_found("project not found")))?;
        let mut settings = projects::issue_pipeline_settings(&project.path).unwrap_or_default();
        if let Some(v) = p.enabled {
            settings.enabled = v;
        }
        if let Some(v) = p.auto_merge {
            settings.auto_merge = Some(v);
        }
        if let Some(v) = p.resolve_conflicts {
            settings.resolve_conflicts = Some(v);
        }
        if let Some(v) = p.require_person {
            settings.require_person = v;
        }
        if let Some(v) = p.max_rounds {
            settings.max_rounds = v;
        }
        if let Some(v) = p.max_resolutions {
            settings.max_resolutions = v;
        }
        if let Some(v) = p.merge_method {
            settings.merge_method = v;
        }
        let saved = projects::update(
            &project.path,
            projects::ProjectPatch {
                issue_pipeline: Some(settings),
                ..Default::default()
            },
        )
        // Said as it reads: the project is in Trial, and a person leaves it on the computer.
        .map_err(|e| rpc_err(if e.is::<crate::issue_pipeline::engine::Refused>() { RpcError::new("conflict", e.to_string()) } else { RpcError::internal(e) }))?;
        updated_settings = serde_json::to_value(projects::shown_settings(saved.issue_pipeline.unwrap_or_default()))?;
    }

    Ok(json!({
        "pipeline": updated_pipeline,
        "settings": updated_settings,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_phone_is_shown_the_pull_request_a_run_went_on_with_and_can_read_the_merged_one() {
        let pipeline: crate::issue_pipeline::Pipeline = serde_json::from_value(json!({
            "id": "p1", "projectPath": "/work/widgets", "branch": "due-dates", "author": { "sessionId": "s1", "tabId": "t1" },
            "maxRounds": 3, "stage": "review", "state": "working", "created": "2026-12-29T10:00:00Z", "modified": "2026-12-29T11:00:00Z",
            "pr": { "number": 8, "url": "https://github.com/acme/widgets/pull/8", "base": "main" },
            "earlier": [{
                "pr": { "number": 7, "url": "https://github.com/acme/widgets/pull/7", "base": "main" },
                "merged": { "commit": "c1", "at": "2026-12-29T10:30:00Z", "by": "pipeline" }, "rounds": 2,
            }],
        })).unwrap();
        let row = pipeline_summary(&pipeline, "/work/widgets");
        assert_eq!((&row["pr"]["number"], &row["state"]), (&json!(8), &json!("working")));
        let whole = sanitize_pipeline(&pipeline).unwrap();
        assert_eq!((&whole["pr"]["number"], whole.get("merged")), (&json!(8), None));
        assert_eq!((&whole["earlier"][0]["pr"]["number"], &whole["earlier"][0]["merged"]["commit"]), (&json!(7), &json!("c1")));
        assert!(!whole.to_string().contains("/work/widgets"));
    }

    #[test]
    fn a_note_for_a_phone_names_no_folder_of_this_computer() {
        let said = |raw: &str| phone_text(raw, &["/Users/Jo Smith/code/api", "/Users/Jo Smith/code/api"], Some("/Users/Jo Smith"));
        // Home has a space in its name, which a path in a sentence cannot be told to end at.
        assert_eq!(said("fatal: /Users/Jo Smith/other/hook.sh failed"), "fatal: hook.sh failed");
        assert_eq!(said("see file:///Users/Jo Smith/other/build.log"), "see build.log");
        assert_eq!(said("see file:///Users/Jo%20Smith/other/build.log"), "see build.log");
        assert_eq!(said("see file:///opt/private/tools/build.log"), "see build.log");
        assert_eq!(said("in /Users/Jo Smith"), "in ~");
        assert_eq!(said("cannot open /Users/Jo Smith/code/api: denied"), "cannot open <workspace>: denied");
        // A folder that only begins like one of them is not taken for it.
        assert_eq!(said("in /srv/Users/Jo Smithson"), "in Jo Smithson");
        assert_eq!(phone_text("in /srv/api-2/run.sh", &["/srv/api"], None), "in run.sh");
        assert_eq!(phone_text(r"at C:\Users\Jo Smith\other\run.ps1", &[], Some(r"C:\Users\Jo Smith")), "at run.ps1");
        // What names nothing here is left as it is.
        for plain in ["it changes src/lib/format.ts. Review it.", "See https://github.com/acme/widgets/pull/7/files", "Waiting for checks on 1111111111: check and build/linux."] {
            assert_eq!(said(plain), plain);
        }
    }
}
