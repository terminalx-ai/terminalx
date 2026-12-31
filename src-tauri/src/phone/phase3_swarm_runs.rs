//! Phase 3 (PRO-639) Phone RPC handlers: Live Swarm Board & Multi-Agent
//! Orchestrator Runs (`capability: swarmOrchestration: 1`).
//!
//! All request structs enforce `#[serde(rename_all = "camelCase", deny_unknown_fields)]`.
//! Responses use `camelCase`. Raw host filesystem paths (`rootDir`, `worktreePath`,
//! `projectPath`) are NEVER returned to the phone.
//!
//! Live updates use coalesced invalidation bits (`swarm.changed`, `runs.changed`)
//! so rapid swarm chatter never overflows the 128-message outbound phone queue.

use anyhow::{bail, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::local_runtime::mobile::Grant;
use crate::orchestration::{
    self,
    engine::{self, By, EngineError},
    host::ManagerHost,
    ladder::Step,
    store as run_store, PieceState, RunState, Try as PieceTry,
};
use crate::remote::protocol::RpcError;
use crate::session::SessionManager;
use crate::sink::EventSink;
use crate::store::projects;
use crate::swarm_board::{
    normalize_channel, PostMessageOptions, SwarmMember, SwarmMemberState, SwarmSnapshot,
    SwarmSummary, SwarmWorkspaceMode, SWARM_BOARD_EVENT,
};
use crate::swarm_host::SpawnWorkerInput;

use super::phase3_bots::decode_runtime_err;
use super::rpc::{parse_params, MobileConnection, PhoneRpcError};

const DEFAULT_BOARD_LIMIT: usize = 100;
const MAX_BOARD_LIMIT: usize = 500;
const MAX_BOARD_MESSAGE_BYTES: usize = 64 * 1024;
const RPC_TAG_PREFIX: &str = "__phone_rpc_err__:";

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn tag_err(code: &'static str, msg: impl Into<String>) -> anyhow::Error {
    anyhow::anyhow!("{RPC_TAG_PREFIX}{code}:{}", msg.into())
}

fn map_engine_err_tagged(err: EngineError) -> anyhow::Error {
    let code: &'static str = match err.code {
        "run_not_found" | "piece_not_found" => "not_found",
        "not_awaiting_approval" | "run_not_running" | "owned_by_another" | "no_free_worker" => "conflict",
        "person_only" | "forbidden" => "forbidden",
        "invalid_path" | "empty_note" | "nothing_to_widen" | "nothing_to_send_back" | "invalid_plan" => "invalid_params",
        _ => "unavailable",
    };
    tag_err(code, err.message)
}

/// Sanitize a `SwarmMember` for phone: strips raw host `worktreePath` and
/// exposes `hasIsolatedWorktree: bool` instead.
pub(crate) fn sanitize_swarm_member(member: &SwarmMember) -> Result<Value> {
    let mut val = serde_json::to_value(member)?;
    if let Some(obj) = val.as_object_mut() {
        let has_path = obj
            .remove("worktreePath")
            .and_then(|v| v.as_str().map(|s| !s.trim().is_empty()))
            .unwrap_or(false);
        let has_worktree = member.workspace_mode != SwarmWorkspaceMode::Inherit && has_path;
        obj.insert("hasIsolatedWorktree".into(), json!(has_worktree));
    }
    Ok(val)
}

/// Sanitize a `SwarmSummary` for phone: strips raw host `rootDir`, replacing
/// it with an opaque `projectId` when `rootDir` is non-empty.
pub(crate) fn sanitize_swarm_summary(summary: &SwarmSummary) -> Result<Value> {
    let mut val = serde_json::to_value(summary)?;
    if let Some(obj) = val.as_object_mut() {
        let root_dir = obj
            .remove("rootDir")
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        if !root_dir.trim().is_empty() {
            obj.insert("projectId".into(), json!(projects::public_id(&root_dir)));
        }
    }
    Ok(val)
}

/// Build the phone-safe `SanitizedSwarmOverview` object from a `SwarmSnapshot`.
pub(crate) fn sanitize_swarm_overview(snap: &SwarmSnapshot) -> Result<Value> {
    let latest_seq = snap.messages.last().map(|m| m.seq).unwrap_or(0);
    let mut working = 0usize;
    let mut waiting = 0usize;
    let mut blocked = 0usize;
    let mut stopped = 0usize;
    let mut done = 0usize;
    let mut killed = 0usize;
    let mut live = 0usize;
    let mut workers = Vec::with_capacity(snap.workers.len());
    for member in &snap.workers {
        if member.is_live() {
            live += 1;
        }
        match member.state {
            SwarmMemberState::Working => working += 1,
            SwarmMemberState::Waiting => waiting += 1,
            SwarmMemberState::Blocked => blocked += 1,
            SwarmMemberState::Stopped => stopped += 1,
            SwarmMemberState::Done => done += 1,
            SwarmMemberState::Killed => killed += 1,
        }
        workers.push(sanitize_swarm_member(member)?);
    }
    let project_id = (!snap.root_dir.trim().is_empty()).then(|| projects::public_id(&snap.root_dir));
    let mut out = json!({
        "swarmId": snap.swarm_id,
        "title": snap.title,
        "goal": snap.goal,
        "createdAt": snap.created_at,
        "updatedAt": snap.updated_at,
        "latestSeq": latest_seq,
        "lastReadSeq": snap.last_read_seq,
        "overview": snap.overview,
        "tasks": snap.tasks,
        "threads": snap.threads,
        "memberCounts": {
            "total": snap.workers.len(),
            "live": live,
            "working": working,
            "waiting": waiting,
            "blocked": blocked,
            "stopped": stopped,
            "done": done,
            "killed": killed,
        },
        "hostStats": snap.host_stats,
        "workers": workers,
    });
    if let Some(pid) = project_id {
        out["projectId"] = json!(pid);
    }
    Ok(out)
}

/// Sanitize a serialized orchestration `Run` (`engine::shown`): strips raw
/// `projectPath` and replaces it with opaque `projectId`.
pub(crate) fn sanitize_run_value(mut val: Value) -> Value {
    if let Some(obj) = val.as_object_mut() {
        if let Some(path) = obj
            .remove("projectPath")
            .and_then(|v| v.as_str().map(str::to_owned))
        {
            if !path.trim().is_empty() {
                obj.insert("projectId".into(), json!(projects::public_id(&path)));
            }
        }
    }
    val
}

// ---------------------------------------------------------------------------
// Strict camelCase + deny_unknown_fields Request Parameter Structs
// ---------------------------------------------------------------------------

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmTargetParams {
    #[serde(default)]
    swarm_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmBoardParams {
    #[serde(default)]
    swarm_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    since: Option<u64>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmMembersParams {
    #[serde(default)]
    swarm_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default = "default_true")]
    include_killed: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmUnsubscribeParams {
    subscription_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmPostMessageParams {
    #[serde(default)]
    swarm_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    text: String,
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
    #[serde(default)]
    reply_to_seq: Option<u64>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    channel: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmAddWorkerParams {
    #[serde(default)]
    swarm_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    name: String,
    brief: String,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    workspace_mode: Option<SwarmWorkspaceMode>,
    #[serde(default)]
    machine_target: Option<Value>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    owned_slice: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmSwitchModelParams {
    #[serde(default)]
    swarm_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    name: String,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmKillWorkerParams {
    #[serde(default)]
    swarm_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwarmSetTitleParams {
    #[serde(default)]
    swarm_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    title: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunsListParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    state: Option<RunState>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunsGetParams {
    #[serde(default)]
    run_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunIdParams {
    run_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunsCreateParams {
    session_id: String,
    plan: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunsRejectPlanParams {
    run_id: String,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunsPieceNoteParams {
    run_id: String,
    piece_id: String,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunsPieceIdParams {
    run_id: String,
    piece_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunsWidenScopeParams {
    run_id: String,
    piece_id: String,
    own: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunsMergeParams {
    run_id: String,
    #[serde(default)]
    skip: Vec<String>,
    #[serde(default)]
    recheck: bool,
}

// ---------------------------------------------------------------------------
// Phone RPC Dispatch Handlers (called from `phone/rpc.rs`)
// ---------------------------------------------------------------------------

fn call_swarm(connection: &MobileConnection, operation: &str, payload: Value) -> Result<Value> {
    connection
        .call("swarm", json!({ "operation": operation, "payload": payload }))
        .map_err(decode_runtime_err)
}

fn call_runs(connection: &MobileConnection, operation: &str, payload: Value) -> Result<Value> {
    connection
        .call("runs", json!({ "operation": operation, "payload": payload }))
        .map_err(decode_runtime_err)
}

// --- Swarm Viewer (5) ---

pub(super) fn swarm_overview(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmTargetParams = parse_params(params)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    call_swarm(
        connection,
        "overview",
        json!({ "swarmId": p.swarm_id, "sessionId": p.session_id }),
    )
}

pub(super) fn swarm_board(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmBoardParams = parse_params(params)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    let limit = p.limit.unwrap_or(DEFAULT_BOARD_LIMIT).clamp(1, MAX_BOARD_LIMIT);
    call_swarm(
        connection,
        "board",
        json!({
            "swarmId": p.swarm_id,
            "sessionId": p.session_id,
            "since": p.since.unwrap_or(0),
            "limit": limit,
            "channel": p.channel,
            "threadId": p.thread_id,
        }),
    )
}

pub(super) fn swarm_members(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmMembersParams = parse_params(params)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    call_swarm(
        connection,
        "members",
        json!({
            "swarmId": p.swarm_id,
            "sessionId": p.session_id,
            "includeKilled": p.include_killed,
        }),
    )
}

pub(super) fn swarm_subscribe(
    sink: &dyn EventSink,
    connection: &std::sync::Arc<MobileConnection>,
    params: Value,
) -> Result<Value> {
    let p: SwarmTargetParams = parse_params(params)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    let resolved = call_swarm(
        connection,
        "resolveHead",
        json!({ "swarmId": p.swarm_id, "sessionId": p.session_id }),
    )?;
    let swarm_id = resolved["swarmId"].as_str().map(str::to_owned);
    let head = resolved["head"].as_u64().unwrap_or(0);

    let subscription_id = Uuid::new_v4().to_string();
    let invalidations = connection.invalidations_arc();
    let filter_swarm = swarm_id.clone();
    // Never push raw swarm board bursts into the 128-message outbound queue:
    // coalesce every matching event onto the atomic `Invalidation::Swarm` bit.
    let listener = sink.listen(
        SWARM_BOARD_EVENT,
        Box::new(move |payload| {
            if let Some(ref wanted) = filter_swarm {
                if !payload.contains(wanted) {
                    return;
                }
            }
            invalidations.raise(super::Invalidation::Swarm);
        }),
    );
    connection.insert_subscription(subscription_id.clone(), listener);
    Ok(json!({
        "subscriptionId": subscription_id,
        "swarmId": swarm_id,
        "head": head,
    }))
}

pub(super) fn swarm_unsubscribe(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmUnsubscribeParams = parse_params(params)?;
    Ok(json!({ "removed": connection.unsubscribe(&p.subscription_id)? }))
}

// --- Swarm Driver (5) ---

pub(super) fn swarm_post_message(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmPostMessageParams = parse_params(params)?;
    let text = p.text.trim();
    if text.is_empty() || text.len() > MAX_BOARD_MESSAGE_BYTES {
        return Err(rpc_err(RpcError::invalid(format!(
            "message text must contain 1 to {MAX_BOARD_MESSAGE_BYTES} bytes"
        ))));
    }
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    call_swarm(
        connection,
        "postMessage",
        json!({
            "swarmId": p.swarm_id,
            "sessionId": p.session_id,
            "text": text,
            "author": p.author.unwrap_or_else(|| "owner".to_string()),
            "threadId": p.thread_id,
            "replyToSeq": p.reply_to_seq,
            "tags": p.tags,
            "channel": p.channel,
        }),
    )
}

pub(super) fn swarm_add_worker(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmAddWorkerParams = parse_params(params)?;
    if p.name.trim().is_empty() {
        return Err(rpc_err(RpcError::invalid("worker name must not be empty")));
    }
    if p.brief.trim().is_empty() {
        return Err(rpc_err(RpcError::invalid("worker brief must not be empty")));
    }
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    call_swarm(
        connection,
        "addWorker",
        json!({
            "swarmId": p.swarm_id,
            "sessionId": p.session_id,
            "name": p.name,
            "brief": p.brief,
            "role": p.role,
            "agent": p.agent,
            "model": p.model,
            "effort": p.effort,
            "workspaceMode": p.workspace_mode,
            "machineTarget": p.machine_target,
            "project": p.project,
            "ownedSlice": p.owned_slice,
            "threadId": p.thread_id,
        }),
    )
}

pub(super) fn swarm_switch_model(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmSwitchModelParams = parse_params(params)?;
    if p.name.trim().is_empty() {
        return Err(rpc_err(RpcError::invalid("worker name must not be empty")));
    }
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    call_swarm(
        connection,
        "switchModel",
        json!({
            "swarmId": p.swarm_id,
            "sessionId": p.session_id,
            "name": p.name,
            "agent": p.agent,
            "model": p.model,
            "effort": p.effort,
        }),
    )
}

pub(super) fn swarm_kill_worker(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmKillWorkerParams = parse_params(params)?;
    if p.name.trim().is_empty() {
        return Err(rpc_err(RpcError::invalid("worker name must not be empty")));
    }
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    call_swarm(
        connection,
        "killWorker",
        json!({
            "swarmId": p.swarm_id,
            "sessionId": p.session_id,
            "name": p.name,
        }),
    )
}

pub(super) fn swarm_set_title(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: SwarmSetTitleParams = parse_params(params)?;
    let title = p.title.trim();
    if title.is_empty() || title.chars().count() > 200 {
        return Err(rpc_err(RpcError::invalid(
            "swarm title must contain 1 to 200 characters",
        )));
    }
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    call_swarm(
        connection,
        "setTitle",
        json!({
            "swarmId": p.swarm_id,
            "sessionId": p.session_id,
            "title": title,
        }),
    )
}

// --- Orchestrator Runs Viewer (3) ---

pub(super) fn runs_list(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsListParams = parse_params(params)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    let mut runs = run_store::list().map_err(|e| rpc_err(RpcError::internal(e)))?;
    if let Some(sid) = p.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        runs.retain(|run| {
            run.lead.session_id == sid
                || run.pieces.iter().any(|piece| {
                    piece.worker.as_ref().is_some_and(|w| w.session_id == sid)
                        || piece
                            .tries
                            .iter()
                            .any(|t| t.worker.as_ref().is_some_and(|w| w.session_id == sid))
                })
        });
    }
    if let Some(state) = p.state {
        runs.retain(|run| run.state == state);
    }
    let out: Vec<Value> = runs
        .iter()
        .map(|run| sanitize_run_value(engine::shown(run)))
        .collect();
    Ok(json!({ "runs": out }))
}

pub(super) fn runs_get(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsGetParams = parse_params(params)?;
    if let Some(sid) = p.session_id.as_deref() {
        connection.remember_active_session(sid);
    }
    if p.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none()
        && p.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none()
    {
        return Err(rpc_err(RpcError::invalid(
            "runs.get requires runId or sessionId",
        )));
    }
    call_runs(
        connection,
        "get",
        json!({ "runId": p.run_id, "sessionId": p.session_id }),
    )
}

pub(super) fn runs_pieces(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunIdParams = parse_params(params)?;
    if p.run_id.trim().is_empty() {
        return Err(rpc_err(RpcError::invalid("runId must not be empty")));
    }
    call_runs(connection, "pieces", json!({ "runId": p.run_id }))
}

// --- Orchestrator Runs Driver (9) ---

pub(super) fn runs_create(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsCreateParams = parse_params(params)?;
    connection.remember_active_session(&p.session_id);
    call_runs(
        connection,
        "create",
        json!({ "sessionId": p.session_id, "plan": p.plan }),
    )
}

pub(super) fn runs_approve_plan(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunIdParams = parse_params(params)?;
    call_runs(connection, "approvePlan", json!({ "runId": p.run_id }))
}

pub(super) fn runs_reject_plan(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsRejectPlanParams = parse_params(params)?;
    call_runs(
        connection,
        "rejectPlan",
        json!({ "runId": p.run_id, "reason": p.reason }),
    )
}

pub(super) fn runs_retry_piece(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsPieceNoteParams = parse_params(params)?;
    call_runs(
        connection,
        "retryPiece",
        json!({ "runId": p.run_id, "pieceId": p.piece_id, "note": p.note }),
    )
}

pub(super) fn runs_send_back_piece(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsPieceNoteParams = parse_params(params)?;
    call_runs(
        connection,
        "sendBackPiece",
        json!({ "runId": p.run_id, "pieceId": p.piece_id, "note": p.note }),
    )
}

pub(super) fn runs_take_over_piece(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsPieceIdParams = parse_params(params)?;
    call_runs(
        connection,
        "takeOverPiece",
        json!({ "runId": p.run_id, "pieceId": p.piece_id }),
    )
}

pub(super) fn runs_widen_scope(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsWidenScopeParams = parse_params(params)?;
    call_runs(
        connection,
        "widenScope",
        json!({ "runId": p.run_id, "pieceId": p.piece_id, "own": p.own }),
    )
}

pub(super) fn runs_merge(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunsMergeParams = parse_params(params)?;
    call_runs(
        connection,
        "merge",
        json!({ "runId": p.run_id, "skip": p.skip, "recheck": p.recheck }),
    )
}

pub(super) fn runs_cancel(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: RunIdParams = parse_params(params)?;
    call_runs(connection, "cancel", json!({ "runId": p.run_id }))
}

// ---------------------------------------------------------------------------
// Local Runtime Owner Execution (called from `local_runtime/mobile.rs`)
// ---------------------------------------------------------------------------

fn resolve_swarm_id(
    swarm_mgr: &crate::swarm_board::SwarmManager,
    payload: &Value,
) -> Result<Option<String>> {
    if let Some(id) = payload["swarmId"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(Some(id.to_string()));
    }
    if let Some(sid) = payload["sessionId"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(swarm_mgr.find_swarm_by_session(sid));
    }
    Ok(None)
}

fn require_swarm_id(
    swarm_mgr: &crate::swarm_board::SwarmManager,
    payload: &Value,
) -> Result<String> {
    resolve_swarm_id(swarm_mgr, payload)?
        .ok_or_else(|| tag_err("not_found", "no swarm found for the given swarmId or sessionId"))
}

pub(crate) fn runtime_execute_swarm(
    manager: &SessionManager,
    grant: &Grant,
    params: &Value,
) -> Result<Value> {
    let operation = params["operation"]
        .as_str()
        .ok_or_else(|| tag_err("invalid_params", "operation must be a string"))?;
    let payload = &params["payload"];
    let is_read = matches!(operation, "overview" | "board" | "members" | "resolveHead");
    if !is_read {
        grant.driver()?;
    }

    let host = manager.swarm_host();
    let mgr = host.manager();

    match operation {
        "resolveHead" => {
            let swarm_id = resolve_swarm_id(mgr, payload)?;
            let head = match swarm_id.as_deref() {
                Some(id) => mgr
                    .get_swarm_team(id)
                    .map(|snap| snap.messages.last().map(|m| m.seq).unwrap_or(0))
                    .unwrap_or(0),
                None => 0,
            };
            Ok(json!({ "swarmId": swarm_id, "head": head }))
        }
        "overview" => {
            let explicit_swarm = payload["swarmId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_session = payload["sessionId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if explicit_swarm.is_none() && explicit_session.is_none() {
                let summaries: Vec<Value> = mgr
                    .list_swarms()
                    .iter()
                    .map(sanitize_swarm_summary)
                    .collect::<Result<_>>()?;
                return Ok(json!({ "swarm": Value::Null, "swarms": summaries }));
            }
            let Some(swarm_id) = resolve_swarm_id(mgr, payload)? else {
                return Ok(json!({ "swarm": Value::Null }));
            };
            let snap = mgr
                .get_swarm_team(&swarm_id)
                .map_err(|e| tag_err("not_found", e.to_string()))?;
            Ok(json!({ "swarm": sanitize_swarm_overview(&snap)? }))
        }
        "board" => {
            let swarm_id = require_swarm_id(mgr, payload)?;
            let since = payload["since"].as_u64().unwrap_or(0);
            let limit = payload["limit"]
                .as_u64()
                .map(|n| n as usize)
                .unwrap_or(DEFAULT_BOARD_LIMIT)
                .clamp(1, MAX_BOARD_LIMIT);
            let channel_filter = payload["channel"]
                .as_str()
                .map(normalize_channel)
                .filter(|c| !c.is_empty());
            let thread_filter = payload["threadId"]
                .as_str()
                .map(str::trim)
                .filter(|t| !t.is_empty());

            let head = mgr
                .get_swarm_team(&swarm_id)
                .map_err(|e| tag_err("not_found", e.to_string()))?
                .messages.last().map(|m| m.seq).unwrap_or(0);

            let mut filtered: Vec<_> = mgr
                .read_board(&swarm_id, Some(since), None, None)
                .map_err(|e| tag_err("not_found", e.to_string()))?
                .into_iter()
                .filter(|m| {
                    channel_filter.as_deref().is_none_or(|ch| {
                        m.channel
                            .as_deref()
                            .map(normalize_channel)
                            .as_deref()
                            == Some(ch)
                    })
                })
                .filter(|m| {
                    thread_filter
                        .is_none_or(|tid| m.thread_id.as_deref() == Some(tid))
                })
                .collect();

            let has_more = filtered.len() > limit;
            if has_more {
                filtered.truncate(limit);
            }
            let next_since = filtered.last().map(|m| m.seq).unwrap_or(since);
            Ok(json!({
                "swarmId": swarm_id,
                "messages": filtered,
                "head": head,
                "nextSince": next_since,
                "hasMore": has_more,
            }))
        }
        "members" => {
            let swarm_id = require_swarm_id(mgr, payload)?;
            let include_killed = payload["includeKilled"].as_bool().unwrap_or(true);
            let snap = mgr
                .get_swarm_team(&swarm_id)
                .map_err(|e| tag_err("not_found", e.to_string()))?;
            let head = snap.messages.last().map(|m| m.seq).unwrap_or(0);
            let members: Vec<Value> = snap
                .workers
                .iter()
                .filter(|m| include_killed || m.is_live())
                .map(sanitize_swarm_member)
                .collect::<Result<_>>()?;
            Ok(json!({
                "swarmId": swarm_id,
                "members": members,
                "head": head,
            }))
        }
        "postMessage" => {
            let swarm_id = require_swarm_id(mgr, payload)?;
            let author = payload["author"].as_str().unwrap_or("owner");
            let text = payload["text"]
                .as_str()
                .ok_or_else(|| tag_err("invalid_params", "text is required"))?
                .to_string();
            let tags: Vec<String> = serde_json::from_value(
                payload.get("tags").cloned().unwrap_or_else(|| json!([])),
            )
            .unwrap_or_default();
            let opts = PostMessageOptions {
                thread_id: payload["threadId"].as_str().map(str::to_owned),
                reply_to_seq: payload["replyToSeq"].as_u64(),
                tags,
                channel: payload["channel"].as_str().map(str::to_owned),
                is_control: false,
            };
            let msg = host
                .post_message_and_pump(&swarm_id, author, text, opts)
                .map_err(|e| tag_err("invalid_params", e.to_string()))?;
            let head = msg.seq;
            Ok(json!({
                "swarmId": swarm_id,
                "message": msg,
                "head": head,
            }))
        }
        "addWorker" => {
            let swarm_id = require_swarm_id(mgr, payload)?;
            let workspace_mode: Option<SwarmWorkspaceMode> = match payload.get("workspaceMode") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| tag_err("invalid_params", format!("invalid workspaceMode: {e}")))?,
                ),
                _ => None,
            };
            let machine_target = match payload.get("machineTarget") {
                Some(v) if !v.is_null() => Some(
                    crate::swarm_board::parse_machine_target_value(v)
                        .map_err(|e| tag_err("invalid_params", format!("{e:#}")))?,
                ),
                _ => None,
            };
            let input = SpawnWorkerInput {
                name: payload["name"]
                    .as_str()
                    .ok_or_else(|| tag_err("invalid_params", "name is required"))?
                    .to_string(),
                role: payload["role"].as_str().map(str::to_owned),
                agent: payload["agent"].as_str().map(str::to_owned),
                model: payload["model"].as_str().map(str::to_owned),
                effort: payload["effort"].as_str().map(str::to_owned),
                workspace_mode,
                brief: payload["brief"]
                    .as_str()
                    .ok_or_else(|| tag_err("invalid_params", "brief is required"))?
                    .to_string(),
                machine_target,
                project: payload["project"].as_str().map(str::to_owned),
                owned_slice: payload["ownedSlice"].as_str().map(str::to_owned),
                thread_id: payload["threadId"].as_str().map(str::to_owned),
                max_members: None,
                session_id: None,
                tab_id: None,
                cwd: None,
                base_ref: None,
            };
            let member = host
                .spawn_worker(&swarm_id, input)
                .map_err(|e| tag_err("invalid_params", e.to_string()))?;
            Ok(json!({
                "swarmId": swarm_id,
                "member": sanitize_swarm_member(&member)?,
            }))
        }
        "switchModel" => {
            let swarm_id = require_swarm_id(mgr, payload)?;
            let name = payload["name"]
                .as_str()
                .ok_or_else(|| tag_err("invalid_params", "name is required"))?;
            let model = payload["model"].as_str().map(str::to_owned);
            let agent = payload["agent"].as_str().map(str::to_owned);
            let effort = payload["effort"].as_str().map(str::to_owned);
            let member = host
                .switch_model(&swarm_id, name, model, agent, effort)
                .map_err(|e| tag_err("invalid_params", e.to_string()))?;
            Ok(json!({
                "swarmId": swarm_id,
                "member": sanitize_swarm_member(&member)?,
            }))
        }
        "killWorker" => {
            let swarm_id = require_swarm_id(mgr, payload)?;
            let name = payload["name"]
                .as_str()
                .ok_or_else(|| tag_err("invalid_params", "name is required"))?;
            let member = host
                .kill_worker(&swarm_id, name)
                .map_err(|e| tag_err("not_found", e.to_string()))?;
            Ok(json!({
                "swarmId": swarm_id,
                "member": sanitize_swarm_member(&member)?,
            }))
        }
        "setTitle" => {
            let swarm_id = require_swarm_id(mgr, payload)?;
            let title = payload["title"]
                .as_str()
                .ok_or_else(|| tag_err("invalid_params", "title is required"))?;
            let plan = mgr
                .set_title(&swarm_id, title)
                .map_err(|e| tag_err("not_found", e.to_string()))?;
            Ok(json!({
                "swarmId": swarm_id,
                "title": plan.title,
                "updatedAt": plan.updated_at,
            }))
        }
        other => bail!("unsupported swarm operation '{other}'"),
    }
}

pub(crate) fn runtime_execute_runs(
    manager: &SessionManager,
    grant: &Grant,
    params: &Value,
) -> Result<Value> {
    let operation = params["operation"]
        .as_str()
        .ok_or_else(|| tag_err("invalid_params", "operation must be a string"))?;
    let payload = &params["payload"];
    let is_read = matches!(operation, "get" | "pieces");
    if !is_read {
        grant.driver()?;
    }

    let host = ManagerHost::new(manager.sink().clone(), manager.clone());
    let str_field = |key: &str| -> Result<&str> {
        payload[key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| tag_err("invalid_params", format!("{key} is required")))
    };

    match operation {
        "get" => {
            if let Some(run_id) = payload["runId"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                let run = engine::refreshed(&host, run_id).map_err(map_engine_err_tagged)?;
                return Ok(json!({ "run": sanitize_run_value(engine::shown(&run)) }));
            }
            if let Some(sid) = payload["sessionId"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                return match run_store::for_lead(sid)? {
                    Some(found) => {
                        let run = engine::refreshed(&host, &found.id).map_err(map_engine_err_tagged)?;
                        Ok(json!({ "run": sanitize_run_value(engine::shown(&run)) }))
                    }
                    None => Ok(json!({ "run": Value::Null })),
                };
            }
            Err(tag_err("invalid_params", "runId or sessionId is required"))
        }
        "pieces" => {
            let run_id = str_field("runId")?;
            let run = engine::refreshed(&host, run_id).map_err(map_engine_err_tagged)?;
            let shown = sanitize_run_value(engine::shown(&run));
            Ok(json!({
                "runId": run.id,
                "state": run.state,
                "pieces": shown["pieces"],
                "mergeOrder": shown["mergeOrder"],
                "ready": shown["ready"],
                "waiting": shown["waiting"],
            }))
        }
        "create" => {
            let session_id = str_field("sessionId")?;
            let plan = orchestration::plan::parse(&payload["plan"])
                .map_err(|e| map_engine_err_tagged(e.into()))?;
            let run = engine::create(&host, &plan, session_id, None).map_err(map_engine_err_tagged)?;
            Ok(json!({ "run": sanitize_run_value(engine::shown(&run)) }))
        }
        "approvePlan" => {
            manager.accepting_work()?;
            let run_id = str_field("runId")?;
            let current = run_store::get(run_id)
                .map_err(|_| tag_err("not_found", format!("Run {run_id} not found.")))?;
            let start = if current.state == RunState::Planned {
                engine::start_planned(&host, run_id).map_err(map_engine_err_tagged)?
            } else {
                engine::approve(&host, run_id).map_err(map_engine_err_tagged)?
            };
            Ok(json!({
                "run": sanitize_run_value(engine::shown(&start.run)),
                "started": start.started,
                "waiting": start.waiting,
                "failed": start.failed,
            }))
        }
        "rejectPlan" => {
            let run_id = str_field("runId")?;
            let reason = payload["reason"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let current = run_store::get(run_id)
                .map_err(|_| tag_err("not_found", format!("Run {run_id} not found.")))?;
            if !matches!(current.state, RunState::AwaitingApproval | RunState::Planned) {
                return Err(tag_err(
                    "conflict",
                    "Only runs awaiting approval or planned can be rejected.",
                ));
            }
            let stopped = engine::stop(&host, run_id, By::Person).map_err(map_engine_err_tagged)?;
            let run = if let Some(ref note) = reason {
                let (updated, ()) = run_store::update(run_id, |r| {
                    r.reason = Some(format!("Plan rejected: {note}"));
                    Ok(())
                })?;
                manager.sink().emit(orchestration::RUN_EVENT, &updated);
                updated
            } else {
                stopped.run
            };
            Ok(json!({
                "run": sanitize_run_value(engine::shown(&run)),
                "stopped": stopped.stopped,
                "rejected": true,
                "reason": reason,
            }))
        }
        "retryPiece" => {
            manager.accepting_work()?;
            let run_id = str_field("runId")?;
            let piece_id = str_field("pieceId")?;
            let note = payload["note"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let run = engine::refreshed(&host, run_id).map_err(map_engine_err_tagged)?;
            let piece = run
                .piece(piece_id)
                .ok_or_else(|| tag_err("not_found", format!("Run {run_id} has no piece {piece_id}.")))?;

            if let Some(note_text) = note {
                if piece.state == PieceState::Blocked {
                    let after = engine::note(&host, run_id, piece_id, note_text, By::Person)
                        .map_err(map_engine_err_tagged)?;
                    return Ok(json!({
                        "run": sanitize_run_value(engine::shown(&after)),
                        "pieceId": piece_id,
                        "retried": true,
                    }));
                }
            }
            if piece.current_merge().is_some_and(|m| !m.is_in()) {
                let sent = engine::send_back(&host, run_id, piece_id).map_err(map_engine_err_tagged)?;
                return Ok(json!({
                    "run": sanitize_run_value(engine::shown(&sent.run)),
                    "pieceId": piece_id,
                    "retried": true,
                }));
            }
            if piece.retry_waits() {
                let started = engine::start_retries(&host, run_id).map_err(map_engine_err_tagged)?;
                return Ok(json!({
                    "run": sanitize_run_value(engine::shown(&started.run)),
                    "pieceId": piece_id,
                    "retried": true,
                }));
            }
            if !matches!(piece.state, PieceState::Blocked | PieceState::Failed) {
                return Err(tag_err(
                    "conflict",
                    format!("Piece {piece_id} is not blocked or failed and cannot be retried."),
                ));
            }
            let last = piece.tries.last().cloned();
            let (queued, ()) = run_store::update(run_id, |r| {
                if let Some(p) = r.pieces.iter_mut().find(|p| p.id == piece_id) {
                    let (model, effort, tier) = match &last {
                        Some(l) => (l.model.clone(), l.effort.clone(), l.tier),
                        None => (p.model.clone(), p.effort.clone(), p.tier),
                    };
                    p.tries.push(PieceTry::planned(Step::Retry, &model, effort.as_deref(), tier));
                    p.worker = None;
                    p.branch = None;
                    p.started_mode = None;
                    p.merge = None;
                    p.queued_for = None;
                    p.state = PieceState::Queued;
                    p.note = Some(match note {
                        Some(text) => format!("Retried from mobile: {text}"),
                        None => "Retried from mobile with a fresh worker.".into(),
                    });
                }
                if r.state == RunState::Failed {
                    r.state = RunState::Running;
                    r.reason = None;
                }
                Ok(())
            })?;
            manager.sink().emit(orchestration::RUN_EVENT, &queued);
            let started = engine::start_retries(&host, run_id).map_err(map_engine_err_tagged)?;
            Ok(json!({
                "run": sanitize_run_value(engine::shown(&started.run)),
                "pieceId": piece_id,
                "retried": true,
            }))
        }
        "sendBackPiece" => {
            manager.accepting_work()?;
            let run_id = str_field("runId")?;
            let piece_id = str_field("pieceId")?;
            let note = payload["note"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match engine::send_back(&host, run_id, piece_id) {
                Ok(sent) => Ok(json!({
                    "run": sanitize_run_value(engine::shown(&sent.run)),
                    "pieceId": sent.piece,
                    "freshWorker": sent.fresh_worker,
                    "blocked": sent.blocked,
                    "failed": sent.failed,
                })),
                Err(err) if err.code == "nothing_to_send_back" && note.is_some() => {
                    let after = engine::note(&host, run_id, piece_id, note.unwrap(), By::Person)
                        .map_err(map_engine_err_tagged)?;
                    Ok(json!({
                        "run": sanitize_run_value(engine::shown(&after)),
                        "pieceId": piece_id,
                        "freshWorker": false,
                        "blocked": false,
                        "failed": [],
                    }))
                }
                Err(err) => Err(map_engine_err_tagged(err)),
            }
        }
        "takeOverPiece" => {
            manager.accepting_work()?;
            let run_id = str_field("runId")?;
            let piece_id = str_field("pieceId")?;
            let run = engine::take_over(&host, run_id, piece_id, By::Person, false)
                .map_err(map_engine_err_tagged)?;
            Ok(json!({
                "run": sanitize_run_value(engine::shown(&run)),
                "pieceId": piece_id,
            }))
        }
        "widenScope" => {
            manager.accepting_work()?;
            let run_id = str_field("runId")?;
            let piece_id = str_field("pieceId")?;
            let own: Vec<String> = payload["own"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect();
            let widened = engine::widen(&host, run_id, piece_id, &own, By::Person)
                .map_err(map_engine_err_tagged)?;
            Ok(json!({
                "run": sanitize_run_value(engine::shown(&widened.run)),
                "pieceId": widened.piece,
                "added": widened.added,
            }))
        }
        "merge" => {
            manager.accepting_work()?;
            let run_id = str_field("runId")?;
            let skip: Vec<String> = payload["skip"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect();
            let recheck = payload["recheck"].as_bool().unwrap_or(false);
            let shown = manager.orchestration(
                "merge",
                json!({ "id": run_id, "skip": skip, "recheck": recheck }),
            )?;
            let sanitized = sanitize_run_value(shown);
            let merge_under_way = sanitized["mergeUnderWay"].as_bool().unwrap_or(true);
            Ok(json!({
                "run": sanitized,
                "mergeUnderWay": merge_under_way,
            }))
        }
        "cancel" => {
            let run_id = str_field("runId")?;
            let stopped = engine::stop(&host, run_id, By::Person).map_err(map_engine_err_tagged)?;
            Ok(json!({
                "run": sanitize_run_value(engine::shown(&stopped.run)),
                "stopped": stopped.stopped,
            }))
        }
        other => bail!("unsupported runs operation '{other}'"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::swarm_board::{SwarmMachineTarget, SwarmManager};

    #[test]
    fn request_structs_reject_unknown_fields() {
        assert!(serde_json::from_value::<SwarmBoardParams>(json!({
            "swarmId": "s1",
            "since": 0,
            "bogus": true
        }))
        .is_err());
        assert!(serde_json::from_value::<SwarmPostMessageParams>(json!({
            "swarmId": "s1",
            "text": "hello",
            "extra": 1
        }))
        .is_err());
        assert!(serde_json::from_value::<RunsWidenScopeParams>(json!({
            "runId": "r1",
            "pieceId": "p1",
            "own": ["src/a.rs"],
            "extra": 1
        }))
        .is_err());
    }

    #[test]
    fn sanitize_swarm_strips_raw_host_paths() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(dir.path().join("swarms")).unwrap();
        let snap = mgr
            .create_swarm_with_options(
                "Test Swarm",
                "Ship Phase 3",
                "/Users/secret/private-repo",
                Some("gemini-4-neon".into()),
                Some("sess-1".into()),
                Some("tab-1".into()),
            )
            .unwrap();
        let overview = sanitize_swarm_overview(&snap).unwrap();
        let serialized = overview.to_string();
        assert!(!serialized.contains("/Users/secret/private-repo"));
        assert!(overview["projectId"].as_str().is_some());
        assert_eq!(overview["memberCounts"]["total"], 1);
        assert_eq!(overview["workers"][0]["hasIsolatedWorktree"], false);
        assert!(overview["workers"][0].get("worktreePath").is_none());

        let summaries = mgr.list_swarms();
        let sum = sanitize_swarm_summary(&summaries[0]).unwrap();
        assert!(!sum.to_string().contains("/Users/secret/private-repo"));
        assert!(sum["projectId"].as_str().is_some());
        assert!(sum.get("rootDir").is_none());
    }

    #[test]
    fn sanitize_swarm_member_replaces_worktree_path_with_boolean() {
        let member = SwarmMember {
            id: "m1".into(),
            name: "worker-1".into(),
            role: "Engineer".into(),
            agent: None,
            model: "m".into(),
            desired_model: "m".into(),
            applied_model: "m".into(),
            effort: None,
            state: SwarmMemberState::Working,
            wake_mode: Default::default(),
            wait_since: 0,
            last_read_seq: 0,
            last_nudged_seq: 0,
            last_park_blocked_seq: 0,
            desired_state: "RUNNING".into(),
            phase: "RUNNING".into(),
            channels: None,
            session_id: Some("sess-1".into()),
            tab_id: Some("tab-2".into()),
            owned_slice: "src/".into(),
            workspace_mode: SwarmWorkspaceMode::Share,
            worktree_path: Some("/Users/dev/.raccoon/swarms/x/worktrees/w1".into()),
            machine_target: SwarmMachineTarget::default(),
            last_active_at: None,
            active_thread_id: None,
            last_post_seq: 0,
            brief: None,
            stop_pending: false,
            held_wake: None,
            limit_until: None,
        };
        let sanitized = sanitize_swarm_member(&member).unwrap();
        assert!(!sanitized.to_string().contains("/Users/dev"));
        assert_eq!(sanitized["hasIsolatedWorktree"], true);
        assert!(sanitized.get("worktreePath").is_none());
    }

    #[test]
    fn sanitize_run_strips_project_path() {
        let raw = json!({
            "id": "run-1",
            "projectPath": "/Users/secret/my-project",
            "goal": "ship it",
            "state": "awaitingApproval",
            "pieces": []
        });
        let sanitized = sanitize_run_value(raw);
        assert!(!sanitized.to_string().contains("/Users/secret/my-project"));
        assert!(sanitized["projectId"].as_str().is_some());
        assert!(sanitized.get("projectPath").is_none());
    }

    #[test]
    fn rapid_swarm_and_runs_bursts_coalesce_to_single_invalidation_without_overflow() {
        let inv = super::super::Invalidations::default();
        // Simulate 1,000 rapid swarm board events + 500 run state updates.
        for _ in 0..1_000 {
            inv.raise(super::super::Invalidation::Swarm);
        }
        for _ in 0..500 {
            inv.raise(super::super::Invalidation::Runs);
        }
        let taken = inv.take();
        assert_eq!(taken.len(), 2, "1500 rapid bursts must collapse into 2 coalesced invalidations");
        assert_eq!(taken[0]["method"], "swarm.changed");
        assert_eq!(taken[1]["method"], "runs.changed");
        assert!(inv.take().is_empty(), "subsequent take must be empty");
    }
}
