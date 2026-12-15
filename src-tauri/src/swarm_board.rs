//! Live Swarm Mode Backend & Shared Message Board Runtime (PRO-616 / PRO-621).
//!
//! Pure-Rust shared swarm board manager compatible with both desktop (`desktop`
//! feature) and headless `terminalx-serve` (`--no-default-features --workspace`):
//! - Persistent + in-memory shared message board under `$TERMINALX_HOME/swarms/<swarm-id>/`
//!   with crash-safe atomic writes (`temp + sync_all + rename`) for `plan.json`,
//!   `checkpoint.json`, `members.json`, `overview.json`, and `host.json`, and a
//!   synced append-only `board.jsonl` log.
//! - AntiMatter V2 parity member cursor & model state (`desired_model` / `applied_model`,
//!   `wake_mode`, `wait_since`, `last_read_seq`, `last_nudged_seq`, `last_park_blocked_seq`,
//!   `desired_state` / `phase`, channel subscriptions, and session/tab bindings).
//! - Unicode word-boundary safe `@mention`, `@all`, `@<prefix>` (sharded `-<N>` groups),
//!   and active subscribed `@#<channel>` (plus wildcard `*`) matching (`concerned_by`).
//! - Delivery-leased wake queue (`park`, `read_for_member`, `take_wake_if`, `ack_wake`,
//!   `on_turn_completed`) and crash recovery returning in-flight leases as
//!   `uncertain_deliveries` without auto-resending.
//! - Validated structured `publish_overview` and host telemetry (`SwarmHostStats`).
//! - Live desktop event broadcast (`swarm_board_event`) and Tauri IPC commands.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use uuid::Uuid;

/// Tauri event channel emitted whenever a swarm board changes.
pub const SWARM_BOARD_EVENT: &str = "swarm_board_event";

/// Schema version for `SwarmOverviewInput`.
pub const SWARM_OVERVIEW_VERSION: u32 = 1;

/// Schema version for `SwarmCheckpoint`.
pub const SWARM_CHECKPOINT_VERSION: u32 = 1;

/// Allowed task states for structured `SwarmOverviewTask`. `needs_you` is a task
/// waiting on the person (a decision, an approval or an answer), not a fault.
pub const VALID_OVERVIEW_TASK_STATES: &[&str] = &[
    "queued", "active", "blocked", "needs_you", "review", "done", "failed",
];

/// Error returned when a member attempts to park without reading a delivered wake.
pub const ERR_READ_REQUIRED_BEFORE_PARK: &str =
    "read_board is required before parking after a delivered wake";

/// Error recorded when a turn ends in `Working` mode without reading a delivered wake.
pub const ERR_TURN_ENDED_WITHOUT_READ: &str =
    "invocation ended without reading its delivered wake; stopped to prevent repeated execution";

const BROADCAST_CAPACITY: usize = 256;
const MEMBER_STATE_RUNNING: &str = "RUNNING";
const MEMBER_STATE_KILLED: &str = "KILLED";

static DONE_MARKER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|\s)\[done\](?:\s|$)").expect("valid done regex"));

fn default_member_state_running() -> String {
    MEMBER_STATE_RUNNING.to_string()
}

fn default_next_lease() -> u64 {
    1
}

fn is_false(value: &bool) -> bool {
    !*value
}

// ---------------------------------------------------------------------------
// Data Model (camelCase JSON aligned with `src/lib/swarmBoard.ts`)
// ---------------------------------------------------------------------------

/// Live execution state of a swarm member (matches `SwarmWorkerState`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SwarmMemberState {
    Working,
    #[default]
    Waiting,
    Blocked,
    Stopped,
    Done,
    Killed,
}

/// AntiMatter V2 wake mode for a swarm member.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SwarmWakeMode {
    #[default]
    Working,
    Mentions,
    Anything,
}

/// Workspace isolation mode for a spawned swarm worker.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SwarmWorkspaceMode {
    #[default]
    Inherit,
    Share,
    Branch,
}

/// Execution host kind aligned with TerminalX Phase 1 fleet (`"local" | "ssh" | "cloud-vm"`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SwarmMachineKind {
    #[default]
    Local,
    Ssh,
    CloudVm,
}

/// Cross-machine target metadata (matches `SwarmMachineTarget` in `src/lib/swarmBoard.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMachineTarget {
    #[serde(default)]
    pub kind: SwarmMachineKind,
    pub host_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

impl Default for SwarmMachineTarget {
    fn default() -> Self {
        Self {
            kind: SwarmMachineKind::Local,
            host_id: "local".to_string(),
            label: None,
        }
    }
}

/// A member on the swarm roster (wire-compatible superset of `SwarmWorker`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMember {
    pub id: String,
    pub name: String,
    pub role: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub desired_model: String,
    #[serde(default)]
    pub applied_model: String,
    pub state: SwarmMemberState,
    #[serde(default)]
    pub wake_mode: SwarmWakeMode,
    #[serde(default)]
    pub wait_since: u64,
    #[serde(default)]
    pub last_read_seq: u64,
    #[serde(default)]
    pub last_nudged_seq: u64,
    #[serde(default)]
    pub last_park_blocked_seq: u64,
    #[serde(default = "default_member_state_running")]
    pub desired_state: String,
    #[serde(default = "default_member_state_running")]
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub owned_slice: String,
    #[serde(default)]
    pub workspace_mode: SwarmWorkspaceMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub machine_target: SwarmMachineTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_thread_id: Option<String>,
    #[serde(default)]
    pub last_post_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
}

impl SwarmMember {
    /// Whether this member is currently live (neither killed in UI state nor desired/phase).
    pub fn is_live(&self) -> bool {
        self.state != SwarmMemberState::Killed
            && !self.desired_state.eq_ignore_ascii_case(MEMBER_STATE_KILLED)
            && !self.phase.eq_ignore_ascii_case(MEMBER_STATE_KILLED)
    }

    /// Effective model: `applied_model` when non-empty, otherwise `desired_model`.
    pub fn effective_model(&self) -> &str {
        let applied = self.applied_model.trim();
        if !applied.is_empty() {
            applied
        } else {
            self.desired_model.trim()
        }
    }

    /// Keep `model` synchronized with [`Self::effective_model`].
    pub fn sync_model(&mut self) {
        self.model = self.effective_model().to_string();
    }

    fn normalize_after_load(&mut self) {
        if self.desired_model.trim().is_empty()
            && self.applied_model.trim().is_empty()
            && !self.model.trim().is_empty()
        {
            self.desired_model = self.model.trim().to_string();
        }
        if self.desired_state.trim().is_empty() {
            self.desired_state = if self.state == SwarmMemberState::Killed {
                MEMBER_STATE_KILLED.to_string()
            } else {
                MEMBER_STATE_RUNNING.to_string()
            };
        }
        if self.phase.trim().is_empty() {
            self.phase = if self.state == SwarmMemberState::Killed {
                MEMBER_STATE_KILLED.to_string()
            } else {
                MEMBER_STATE_RUNNING.to_string()
            };
        }
        if !self.is_live() {
            self.state = SwarmMemberState::Killed;
            self.desired_state = MEMBER_STATE_KILLED.to_string();
            self.phase = MEMBER_STATE_KILLED.to_string();
        }
        if let Some(ref mut chs) = self.channels {
            *chs = normalize_channel_list(chs);
        }
        self.sync_model();
    }

    fn mark_killed(&mut self) {
        self.state = SwarmMemberState::Killed;
        self.desired_state = MEMBER_STATE_KILLED.to_string();
        self.phase = MEMBER_STATE_KILLED.to_string();
    }
}

/// Status of a goal thread on the swarm board (matches `SwarmThreadStatus`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SwarmThreadStatus {
    #[default]
    Active,
    Blocked,
    Completed,
}

/// A goal thread grouping related swarm messages (matches `SwarmGoalThread`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmThread {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default)]
    pub status: SwarmThreadStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_worker: Option<String>,
    pub created_at: String,
}

/// Status of a planned task inside `plan.json`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SwarmPlanTaskStatus {
    #[default]
    Pending,
    InProgress,
    Done,
    Blocked,
    Skipped,
}

/// A task item tracked in a swarm's persistent `plan.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmPlanTask {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub status: SwarmPlanTaskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

/// Persistent swarm state stored atomically in `$TERMINALX_HOME/swarms/<swarm-id>/plan.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmPlan {
    pub swarm_id: String,
    pub title: String,
    pub goal: String,
    pub root_dir: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub members: Vec<SwarmMember>,
    #[serde(default)]
    pub tasks: Vec<SwarmPlanTask>,
    #[serde(default)]
    pub threads: Vec<SwarmThread>,
    #[serde(default)]
    pub last_read_seq: u64,
}

/// A monotonically sequenced message posted to the shared swarm board (matches `SwarmMessage`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmBoardMessage {
    pub seq: u64,
    pub sender: String,
    pub text: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_seq: Option<u64>,
    #[serde(default)]
    pub is_done: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_control: bool,
}

/// A delivery-leased wake for an idle swarm member.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmWake {
    pub member: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub through: u64,
    pub lease: u64,
}

/// Result of `read_for_member`: visible messages, current head, and roster snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberBoardRead {
    pub messages: Vec<SwarmBoardMessage>,
    pub head: u64,
    pub roster: Vec<SwarmMember>,
}

/// Compact roster entry returned by MCP `read_board` by default (S5) to avoid
/// repeating full assignment briefs and internal bookkeeping on every read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactSwarmMember {
    pub name: String,
    pub role: String,
    pub state: SwarmMemberState,
    pub wake_mode: SwarmWakeMode,
    pub model: String,
    pub owned_slice: String,
    pub workspace_mode: SwarmWorkspaceMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    pub last_read_seq: u64,
    pub last_post_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
}

impl CompactSwarmMember {
    pub fn from_member(member: &SwarmMember, include_brief: bool) -> Self {
        Self {
            name: member.name.clone(),
            role: member.role.clone(),
            state: member.state,
            wake_mode: member.wake_mode,
            model: member.effective_model().to_string(),
            owned_slice: member.owned_slice.clone(),
            workspace_mode: member.workspace_mode,
            worktree_path: member.worktree_path.clone(),
            last_read_seq: member.last_read_seq,
            last_post_seq: member.last_post_seq,
            last_active_at: member.last_active_at.clone(),
            active_thread_id: member.active_thread_id.clone(),
            channels: member.channels.clone(),
            brief: if include_brief { member.brief.clone() } else { None },
        }
    }
}

/// Build a compact roster for MCP `read_board`, omitting killed members and
/// full assignment briefs unless explicitly requested. Returns `(entries, killed_count)`.
pub fn compact_roster(
    members: &[SwarmMember],
    include_briefs: bool,
    include_killed: bool,
) -> (Vec<CompactSwarmMember>, usize) {
    let mut killed_count = 0usize;
    let mut entries = Vec::with_capacity(members.len());
    for member in members {
        let is_killed = !member.is_live();
        if is_killed {
            killed_count += 1;
            if !include_killed {
                continue;
            }
        }
        entries.push(CompactSwarmMember::from_member(member, include_briefs));
    }
    (entries, killed_count)
}

/// Structured overview goal block published by `@coordinator`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmOverviewGoal {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
}

/// Structured task progress counts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmOverviewProgress {
    pub done: u64,
    pub total: u64,
}

/// Structured task item in `SwarmOverviewInput`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmOverviewTask {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub owners: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<SwarmOverviewProgress>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Structured thread grouping tasks in `SwarmOverviewInput`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmOverviewThread {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default)]
    pub tasks: Vec<String>,
}

/// Coordinator-authored structured overview payload (validated before persisting).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmOverviewInput {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<SwarmOverviewGoal>,
    #[serde(default)]
    pub tasks: Vec<SwarmOverviewTask>,
    #[serde(default)]
    pub threads: Vec<SwarmOverviewThread>,
}

/// Parse and validate a raw JSON `overview` payload from MCP `publish_overview` (S7)
/// with clear, actionable error messages instead of opaque serde failures or silently
/// dropped unknown fields.
pub fn parse_overview_input(raw: serde_json::Value) -> Result<SwarmOverviewInput> {
    let Some(obj) = raw.as_object() else {
        bail!("Invalid overview: expected a JSON object {{ \"version\": 1, \"goal\"?: {{ \"title\": \"...\" }}, \"tasks\"?: [...], \"threads\"?: [...] }}.");
    };

    const TOP_ALLOWED: &[&str] = &["version", "goal", "tasks", "threads"];
    for key in obj.keys() {
        if !TOP_ALLOWED.contains(&key.as_str()) {
            bail!(
                "Invalid overview: unknown field '{key}'. Allowed fields: {}.",
                TOP_ALLOWED.join(", ")
            );
        }
    }

    let version_u64 = match obj.get("version") {
        Some(v) => v.as_u64().ok_or_else(|| {
            anyhow!("Invalid overview.version: expected integer {SWARM_OVERVIEW_VERSION}.")
        })?,
        None => bail!("Invalid overview: 'version' is required and must be integer {SWARM_OVERVIEW_VERSION}."),
    };
    if version_u64 != SWARM_OVERVIEW_VERSION as u64 {
        bail!(
            "Invalid overview.version: unsupported version {version_u64}, expected {SWARM_OVERVIEW_VERSION}."
        );
    }

    let goal = match obj.get("goal") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(_)) => {
            bail!("Invalid overview.goal: expected an object {{ \"title\": \"...\", \"line\"?: \"...\" }}, got a string.");
        }
        Some(serde_json::Value::Object(gobj)) => {
            const GOAL_ALLOWED: &[&str] = &["title", "line"];
            for key in gobj.keys() {
                if !GOAL_ALLOWED.contains(&key.as_str()) {
                    bail!(
                        "Invalid overview.goal: unknown field '{key}'. Allowed fields: {}.",
                        GOAL_ALLOWED.join(", ")
                    );
                }
            }
            let title = gobj
                .get("title")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| anyhow!("Invalid overview.goal.title: required non-empty string."))?
                .to_string();
            let line = match gobj.get("line") {
                None | Some(serde_json::Value::Null) => None,
                Some(v) => Some(
                    v.as_str()
                        .ok_or_else(|| anyhow!("Invalid overview.goal.line: expected string."))?
                        .to_string(),
                ),
            };
            Some(SwarmOverviewGoal { title, line })
        }
        Some(_) => {
            bail!("Invalid overview.goal: expected an object {{ \"title\": \"...\", \"line\"?: \"...\" }}.");
        }
    };

    let mut tasks = Vec::new();
    match obj.get("tasks") {
        None | Some(serde_json::Value::Null) => {}
        Some(serde_json::Value::Array(arr)) => {
            const TASK_ALLOWED: &[&str] = &["id", "title", "owners", "state", "progress", "note"];
            for (idx, item) in arr.iter().enumerate() {
                let Some(tobj) = item.as_object() else {
                    bail!("Invalid overview.tasks[{idx}]: expected an object {{ id, title, owners?, state?, progress?, note? }}.");
                };
                if tobj.contains_key("owner") {
                    bail!("Invalid overview.tasks[{idx}]: use 'owners' (array of member handles) instead of 'owner'.");
                }
                for key in tobj.keys() {
                    if !TASK_ALLOWED.contains(&key.as_str()) {
                        bail!(
                            "Invalid overview.tasks[{idx}]: unknown field '{key}'. Allowed fields: {}.",
                            TASK_ALLOWED.join(", ")
                        );
                    }
                }
                let id = tobj
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| anyhow!("Invalid overview.tasks[{idx}].id: required string."))?
                    .to_string();
                let title = tobj
                    .get("title")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| anyhow!("Invalid overview.tasks[{idx}].title: required string."))?
                    .to_string();
                let owners = match tobj.get("owners") {
                    None | Some(serde_json::Value::Null) => Vec::new(),
                    Some(serde_json::Value::Array(oarr)) => {
                        let mut out = Vec::with_capacity(oarr.len());
                        for (oi, ov) in oarr.iter().enumerate() {
                            let s = ov.as_str().ok_or_else(|| {
                                anyhow!("Invalid overview.tasks[{idx}].owners[{oi}]: expected member handle string.")
                            })?;
                            out.push(s.to_string());
                        }
                        out
                    }
                    Some(_) => {
                        bail!("Invalid overview.tasks[{idx}].owners: expected an array of member handles, e.g. [\"worker-1\"].");
                    }
                };
                let state = match tobj.get("state") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(v) => {
                        let s = v.as_str().ok_or_else(|| {
                            anyhow!(
                                "Invalid overview.tasks[{idx}].state: expected one of: {}.",
                                VALID_OVERVIEW_TASK_STATES.join(", ")
                            )
                        })?;
                        Some(s.to_string())
                    }
                };
                let progress = match tobj.get("progress") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(serde_json::Value::Object(pobj)) => {
                        const PROG_ALLOWED: &[&str] = &["done", "total"];
                        for key in pobj.keys() {
                            if !PROG_ALLOWED.contains(&key.as_str()) {
                                bail!(
                                    "Invalid overview.tasks[{idx}].progress: unknown field '{key}'. Allowed fields: {}.",
                                    PROG_ALLOWED.join(", ")
                                );
                            }
                        }
                        let done = pobj.get("done").and_then(serde_json::Value::as_u64).ok_or_else(|| {
                            anyhow!("Invalid overview.tasks[{idx}].progress.done: required non-negative integer.")
                        })?;
                        let total = pobj.get("total").and_then(serde_json::Value::as_u64).ok_or_else(|| {
                            anyhow!("Invalid overview.tasks[{idx}].progress.total: required non-negative integer.")
                        })?;
                        Some(SwarmOverviewProgress { done, total })
                    }
                    Some(_) => {
                        bail!("Invalid overview.tasks[{idx}].progress: expected an object {{ \"done\": integer, \"total\": integer }}.");
                    }
                };
                let note = match tobj.get("note") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(v) => Some(
                        v.as_str()
                            .ok_or_else(|| anyhow!("Invalid overview.tasks[{idx}].note: expected string."))?
                            .to_string(),
                    ),
                };
                tasks.push(SwarmOverviewTask {
                    id,
                    title,
                    owners,
                    state,
                    progress,
                    note,
                });
            }
        }
        Some(_) => bail!("Invalid overview.tasks: expected an array of task objects."),
    }

    let mut threads = Vec::new();
    match obj.get("threads") {
        None | Some(serde_json::Value::Null) => {}
        Some(serde_json::Value::Array(arr)) => {
            const THREAD_ALLOWED: &[&str] = &["id", "title", "goal", "tasks"];
            for (idx, item) in arr.iter().enumerate() {
                let Some(thobj) = item.as_object() else {
                    bail!("Invalid overview.threads[{idx}]: expected an object {{ id, title, goal?, tasks? }}.");
                };
                for key in thobj.keys() {
                    if !THREAD_ALLOWED.contains(&key.as_str()) {
                        bail!(
                            "Invalid overview.threads[{idx}]: unknown field '{key}'. Allowed fields: {}.",
                            THREAD_ALLOWED.join(", ")
                        );
                    }
                }
                let id = thobj
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| anyhow!("Invalid overview.threads[{idx}].id: required string."))?
                    .to_string();
                let title = thobj
                    .get("title")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| anyhow!("Invalid overview.threads[{idx}].title: required string."))?
                    .to_string();
                let goal = match thobj.get("goal") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(v) => Some(
                        v.as_str()
                            .ok_or_else(|| anyhow!("Invalid overview.threads[{idx}].goal: expected string."))?
                            .to_string(),
                    ),
                };
                let thread_tasks = match thobj.get("tasks") {
                    None | Some(serde_json::Value::Null) => Vec::new(),
                    Some(serde_json::Value::Array(tarr)) => {
                        let mut out = Vec::with_capacity(tarr.len());
                        for (ti, tv) in tarr.iter().enumerate() {
                            let s = tv.as_str().ok_or_else(|| {
                                anyhow!("Invalid overview.threads[{idx}].tasks[{ti}]: expected task id string.")
                            })?;
                            out.push(s.to_string());
                        }
                        out
                    }
                    Some(_) => {
                        bail!("Invalid overview.threads[{idx}].tasks: expected an array of task id strings.");
                    }
                };
                threads.push(SwarmOverviewThread {
                    id,
                    title,
                    goal,
                    tasks: thread_tasks,
                });
            }
        }
        Some(_) => bail!("Invalid overview.threads: expected an array of thread objects."),
    }

    Ok(SwarmOverviewInput {
        version: SWARM_OVERVIEW_VERSION,
        goal,
        tasks,
        threads,
    })
}

/// Host-stamped overview persisted atomically in `overview.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedSwarmOverview {
    pub overview: SwarmOverviewInput,
    pub revision: u64,
    pub source: String,
    pub updated_at: String,
}

/// Host runtime telemetry persisted atomically in `host.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmHostStats {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adapter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_provider: Option<String>,
    #[serde(default)]
    pub busy: bool,
    #[serde(default)]
    pub tool_events: u64,
    #[serde(default)]
    pub tool_failures: u64,
    #[serde(default)]
    pub errors: Vec<String>,
}

/// Versioned crash-recovery checkpoint persisted atomically to `checkpoint.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmCheckpoint {
    pub version: u32,
    pub swarm_id: String,
    #[serde(default)]
    pub roster: Vec<SwarmMember>,
    /// Last log record reflected in the cursors and wake queue. Original v1
    /// checkpoints carried the entire prefix in `messages` instead.
    #[serde(default)]
    pub board_head: u64,
    #[serde(default)]
    pub messages: Vec<SwarmBoardMessage>,
    #[serde(default)]
    pub pending: BTreeMap<String, u64>,
    #[serde(default)]
    pub leased: BTreeMap<String, SwarmWake>,
    #[serde(default = "default_next_lease")]
    pub next_lease: u64,
    #[serde(default)]
    pub subscriptions: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub active_channels: Vec<String>,
    #[serde(default)]
    pub archived_channels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/// Reconstructed runtime state returned by [`restore_checkpoint`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoredState {
    pub swarm_id: String,
    pub roster: Vec<SwarmMember>,
    #[serde(default)]
    pub board_head: u64,
    pub messages: Vec<SwarmBoardMessage>,
    pub pending: BTreeMap<String, u64>,
    pub next_lease: u64,
    pub subscriptions: BTreeMap<String, Vec<String>>,
    pub active_channels: HashSet<String>,
    pub archived_channels: HashSet<String>,
}

/// Full swarm snapshot matching `SwarmBoardState` in `src/lib/swarmBoard.ts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmSnapshot {
    pub swarm_id: String,
    pub title: String,
    pub goal: String,
    pub root_dir: String,
    pub workers: Vec<SwarmMember>,
    pub threads: Vec<SwarmThread>,
    pub messages: Vec<SwarmBoardMessage>,
    pub tasks: Vec<SwarmPlanTask>,
    pub last_read_seq: u64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overview: Option<PublishedSwarmOverview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_stats: Option<SwarmHostStats>,
}

/// Lightweight summary returned by `list_swarms`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmSummary {
    pub swarm_id: String,
    pub title: String,
    pub goal: String,
    pub root_dir: String,
    pub worker_count: usize,
    pub active_worker_count: usize,
    pub message_count: usize,
    pub latest_seq: u64,
    pub created_at: String,
    pub updated_at: String,
}

/// Live events broadcast over `tokio::sync::broadcast` and Tauri `swarm_board_event`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SwarmBoardEvent {
    SwarmCreated {
        swarm_id: String,
        title: String,
        goal: String,
    },
    MessagePosted {
        swarm_id: String,
        message: SwarmBoardMessage,
    },
    MemberAdded {
        swarm_id: String,
        member: Box<SwarmMember>,
    },
    MemberStateChanged {
        swarm_id: String,
        name: String,
        state: SwarmMemberState,
    },
    MemberModelSwitched {
        swarm_id: String,
        name: String,
        model: String,
        desired_model: String,
        applied_model: String,
    },
    MemberKilled {
        swarm_id: String,
        name: String,
    },
    PlanUpdated {
        swarm_id: String,
        goal: String,
        tasks: Vec<SwarmPlanTask>,
        threads: Vec<SwarmThread>,
    },
    OverviewPublished {
        swarm_id: String,
        overview: PublishedSwarmOverview,
    },
    HostStatsUpdated {
        swarm_id: String,
        host_stats: SwarmHostStats,
    },
}

/// Optional metadata when posting a board message.
#[derive(Clone, Debug, Default)]
pub struct PostMessageOptions {
    pub thread_id: Option<String>,
    pub reply_to_seq: Option<u64>,
    pub tags: Vec<String>,
    pub channel: Option<String>,
    pub is_control: bool,
}

// ---------------------------------------------------------------------------
// Mention, Channel & Handle Helpers
// ---------------------------------------------------------------------------

/// Normalize a worker handle: trim, strip leading `@`s, and lowercase.
pub fn normalize_handle(raw: &str) -> String {
    raw.trim().trim_start_matches('@').to_ascii_lowercase()
}

/// Normalize a channel name: trim, strip leading `@` and `#`, and lowercase.
pub fn normalize_channel(raw: &str) -> String {
    let trimmed = raw.trim().trim_start_matches('@').trim_start_matches('#');
    if trimmed == "*" {
        "*".to_string()
    } else {
        trimmed.to_ascii_lowercase()
    }
}

fn normalize_channel_list(channels: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in channels {
        let ch = normalize_channel(raw);
        if !ch.is_empty() && seen.insert(ch.clone()) {
            out.push(ch);
        }
    }
    out
}

/// Validate a roster handle (lowercase alphanumeric, `-`, `_`, 1..=32 chars).
pub fn validate_handle(raw: &str) -> Result<String> {
    let handle = normalize_handle(raw);
    if handle.is_empty() || handle.len() > 32 {
        bail!("worker name '{raw}' must be 1..=32 characters");
    }
    let mut chars = handle.chars();
    let first = chars.next().unwrap();
    if !first.is_ascii_alphanumeric() {
        bail!("worker name '{raw}' must start with a letter or digit");
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        bail!("worker name '{raw}' may only contain letters, digits, '-' and '_'");
    }
    if handle == "all" {
        bail!("worker name 'all' is reserved for broadcast mentions");
    }
    Ok(handle)
}

/// If `name` ends in `-<N>` where `N >= 1` with no leading zero (e.g. `worker-1`,
/// `api-worker-12`), returns `Some("<prefix>")`; otherwise returns `None`.
pub fn member_group_prefix(name: &str) -> Option<&str> {
    let (prefix, suffix) = name.rsplit_once('-')?;
    if prefix.is_empty() || suffix.is_empty() {
        return None;
    }
    if suffix.starts_with('0') || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    suffix.parse::<u64>().ok().filter(|&n| n >= 1)?;
    Some(prefix)
}

/// Whether `prev` is a Unicode word boundary before an `@mention` or `@#channel`.
/// Rejects ASCII/Unicode letters, digits, and `_` (e.g. `foo@worker`, `café@worker`, `user_1@worker`).
fn is_mention_boundary_before(prev: Option<char>) -> bool {
    prev.is_none_or(|c| !c.is_alphanumeric() && c != '_')
}

/// Whether `next` is a Unicode word boundary after a mention/channel token.
/// Rejects letters, digits, `_`, and `-` so `@worker` never matches `@worker-1`, `@worker_2`, or `@workeré`.
fn is_mention_boundary_after(next: Option<char>) -> bool {
    next.is_none_or(|c| !c.is_alphanumeric() && c != '_' && c != '-')
}

/// Scan `text` for Unicode word-boundary safe `@<handle>` and `@#<channel>` tokens.
fn scan_mentions_and_channels(text: &str) -> (Vec<String>, Vec<String>) {
    let mut seen_handles = HashSet::new();
    let mut handles = Vec::new();
    let mut seen_channels = HashSet::new();
    let mut channels = Vec::new();

    let mut prev_char: Option<char> = None;

    for (idx, ch) in text.char_indices() {
        if ch == '@' && is_mention_boundary_before(prev_char) {
            let after_at = &text[idx + 1..];
            if let Some(after_hash) = after_at.strip_prefix('#') {
                // Parse @#<channel>
                let mut token_len = 0usize;
                for (off, c) in after_hash.char_indices() {
                    if off == 0 {
                        if c.is_ascii_alphanumeric() {
                            token_len = off + c.len_utf8();
                        } else {
                            break;
                        }
                    } else if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                        token_len = off + c.len_utf8();
                    } else {
                        break;
                    }
                }
                if token_len > 0 && token_len <= 64 {
                    let next_char = after_hash[token_len..].chars().next();
                    if is_mention_boundary_after(next_char) {
                        let chan = after_hash[..token_len].to_ascii_lowercase();
                        if seen_channels.insert(chan.clone()) {
                            channels.push(chan);
                        }
                    }
                }
            } else {
                // Parse @<handle>
                let mut token_len = 0usize;
                for (off, c) in after_at.char_indices() {
                    if off == 0 {
                        if c.is_ascii_alphanumeric() {
                            token_len = off + c.len_utf8();
                        } else {
                            break;
                        }
                    } else if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                        token_len = off + c.len_utf8();
                    } else {
                        break;
                    }
                }
                if token_len > 0 && token_len <= 32 {
                    let next_char = after_at[token_len..].chars().next();
                    if is_mention_boundary_after(next_char) {
                        let handle = after_at[..token_len].to_ascii_lowercase();
                        if seen_handles.insert(handle.clone()) {
                            handles.push(handle);
                        }
                    }
                }
            }
        }
        prev_char = Some(ch);
    }

    (handles, channels)
}

/// Extract unique normalized `@mention` handles from `text`, ignoring email addresses
/// and respecting Unicode word boundaries (e.g. `foo@worker` and `café@worker` do not match).
pub fn extract_mentions(text: &str) -> Vec<String> {
    scan_mentions_and_channels(text).0
}

/// Extract unique normalized `@#<channel>` references from `text` using Unicode word boundaries.
pub fn extract_channel_mentions(text: &str) -> Vec<String> {
    scan_mentions_and_channels(text).1
}

/// Whether `text` contains a standalone `[done]` completion marker (case-insensitive).
pub fn parse_done_marker(text: &str) -> bool {
    DONE_MARKER_RE.is_match(text)
}

/// Whether `message` is a control message (explicit flag or `"control"` tag).
pub fn is_control_message(message: &SwarmBoardMessage) -> bool {
    message.is_control || message.tags.iter().any(|t| t.eq_ignore_ascii_case("control"))
}

/// Whether `member` is subscribed to `channel` (exact match or wildcard `"*"`).
pub fn member_subscribed_to_channel(member: &SwarmMember, channel: &str) -> bool {
    let target = normalize_channel(channel);
    if target.is_empty() {
        return true;
    }
    let Some(ref subs) = member.channels else {
        return false;
    };
    subs.iter().any(|s| {
        let norm = normalize_channel(s);
        norm == "*" || norm == target
    })
}

/// Whether `member` can see `message`: main channel messages are always visible;
/// named channel messages require the channel to be active AND the member subscribed (or `*`).
pub fn member_sees_message(
    member: &SwarmMember,
    message: &SwarmBoardMessage,
    active_channels: &HashSet<String>,
) -> bool {
    let Some(ref raw_ch) = message.channel else {
        return true;
    };
    let ch = normalize_channel(raw_ch);
    if ch.is_empty() {
        return true;
    }
    active_channels.contains(&ch) && member_subscribed_to_channel(member, &ch)
}

/// AntiMatter V2 `concerned_by` predicate: determines whether `message` should wake `member`.
///
/// Rules:
/// - Dead/killed members, `Working` members, control messages, self-posts, and any message
///   with `seq <= member.wait_since` never wake.
/// - Member must be able to see the message (main channel or active subscribed channel).
/// - `Anything`: wakes on any visible message.
/// - `Mentions`: wakes on Unicode word-boundary safe `@<exact-name>` (case-insensitive),
///   `@all`, `@<prefix>` where `member.name` ends in `-<N>` (`N >= 1`, no leading zero),
///   or `@#<channel>` when `<channel>` is in `active_channels` and `member` is subscribed
///   (or holds wildcard `"*"`).
pub fn concerned_by(
    member: &SwarmMember,
    message: &SwarmBoardMessage,
    active_channels: &HashSet<String>,
) -> bool {
    if !member.is_live() {
        return false;
    }
    if member.wake_mode == SwarmWakeMode::Working {
        return false;
    }
    if is_control_message(message) {
        return false;
    }
    if message.seq <= member.wait_since {
        return false;
    }
    let target = normalize_handle(&member.name);
    if target.is_empty() || normalize_handle(&message.sender) == target {
        return false;
    }
    if !member_sees_message(member, message, active_channels) {
        return false;
    }

    match member.wake_mode {
        SwarmWakeMode::Working => false,
        SwarmWakeMode::Anything => true,
        SwarmWakeMode::Mentions => {
            let (mentions, chan_mentions) = scan_mentions_and_channels(&message.text);
            let group_prefix = member_group_prefix(&target);
            if mentions
                .iter()
                .any(|m| m == &target || m == "all" || group_prefix == Some(m.as_str()))
            {
                return true;
            }
            chan_mentions.iter().any(|ch| {
                active_channels.contains(ch) && member_subscribed_to_channel(member, ch)
            })
        }
    }
}

/// Whether `message` wakes `member_name` (never wakes the sender on their own post).
pub fn message_matches_waiter(
    message: &SwarmBoardMessage,
    member_name: &str,
    mentions_only: bool,
) -> bool {
    if is_control_message(message) {
        return false;
    }
    let target = normalize_handle(member_name);
    if target.is_empty() {
        return false;
    }
    if normalize_handle(&message.sender) == target {
        return false;
    }
    if !mentions_only {
        return true;
    }
    let mentions = if message.mentions.is_empty() {
        extract_mentions(&message.text)
    } else {
        message
            .mentions
            .iter()
            .map(|m| normalize_handle(m))
            .collect()
    };
    let group_prefix = member_group_prefix(&target);
    mentions
        .iter()
        .any(|m| m == &target || m == "all" || group_prefix == Some(m.as_str()))
}

// ---------------------------------------------------------------------------
// Checkpoint Restore (Pure Function)
// ---------------------------------------------------------------------------

/// Restore swarm runtime state from serialized `checkpoint.json` bytes.
///
/// Any wakes that were in-flight (`leased`) at crash time are returned as
/// `uncertain_deliveries` and are NOT re-inserted into `pending` (no auto-resending).
pub fn restore_checkpoint(bytes: &[u8]) -> Result<(RestoredState, Vec<SwarmWake>)> {
    let mut checkpoint: SwarmCheckpoint =
        serde_json::from_slice(bytes).context("parse swarm checkpoint")?;
    if checkpoint.version != SWARM_CHECKPOINT_VERSION {
        bail!(
            "unsupported checkpoint version {}: expected {}",
            checkpoint.version,
            SWARM_CHECKPOINT_VERSION
        );
    }

    // Merge explicit subscriptions map <-> member.channels and normalize members.
    for member in &mut checkpoint.roster {
        let name = normalize_handle(&member.name);
        member.name = name.clone();
        if let Some(subs) = checkpoint.subscriptions.get(&name) {
            let normalized = normalize_channel_list(subs);
            if member.channels.is_none() || !normalized.is_empty() {
                member.channels = Some(normalized);
            }
        } else if let Some(ref chs) = member.channels {
            let normalized = normalize_channel_list(chs);
            member.channels = Some(normalized.clone());
            checkpoint.subscriptions.insert(name, normalized);
        }
        member.normalize_after_load();
    }

    let live_members: HashSet<String> = checkpoint
        .roster
        .iter()
        .filter(|m| m.is_live())
        .map(|m| m.name.clone())
        .collect();

    // Collect in-flight leased wakes as uncertain_deliveries without re-queuing them.
    let mut uncertain_deliveries: Vec<SwarmWake> = checkpoint.leased.into_values().collect();
    uncertain_deliveries.sort_by(|a, b| a.member.cmp(&b.member).then_with(|| a.lease.cmp(&b.lease)));

    let max_leased_id = uncertain_deliveries.iter().map(|w| w.lease).max().unwrap_or(0);
    let next_lease = checkpoint.next_lease.max(max_leased_id + 1).max(1);

    // Filter pending to live members only (never re-inserting uncertain_deliveries).
    let pending: BTreeMap<String, u64> = checkpoint
        .pending
        .into_iter()
        .filter_map(|(k, through)| {
            let norm = normalize_handle(&k);
            if live_members.contains(&norm) {
                Some((norm, through))
            } else {
                None
            }
        })
        .collect();

    let mut messages = checkpoint.messages;
    messages.sort_by_key(|m| m.seq);

    let archived_channels: HashSet<String> = checkpoint
        .archived_channels
        .into_iter()
        .map(|c| normalize_channel(&c))
        .filter(|c| !c.is_empty() && c != "*")
        .collect();

    let mut active_channels: HashSet<String> = checkpoint
        .active_channels
        .into_iter()
        .map(|c| normalize_channel(&c))
        .filter(|c| !c.is_empty() && c != "*" && !archived_channels.contains(c))
        .collect();

    for subs in checkpoint.subscriptions.values() {
        for ch in subs {
            let norm = normalize_channel(ch);
            if !norm.is_empty() && norm != "*" && !archived_channels.contains(&norm) {
                active_channels.insert(norm);
            }
        }
    }
    for msg in &messages {
        if let Some(ref ch) = msg.channel {
            let norm = normalize_channel(ch);
            if !norm.is_empty() && norm != "*" && !archived_channels.contains(&norm) {
                active_channels.insert(norm);
            }
        }
    }

    let restored = RestoredState {
        swarm_id: checkpoint.swarm_id,
        roster: checkpoint.roster,
        board_head: checkpoint.board_head.max(messages.last().map_or(0, |m| m.seq)),
        messages,
        pending,
        next_lease,
        subscriptions: checkpoint.subscriptions,
        active_channels,
        archived_channels,
    };

    Ok((restored, uncertain_deliveries))
}

// ---------------------------------------------------------------------------
// SwarmInstance & SwarmManager
// ---------------------------------------------------------------------------

/// Live in-memory instance of a single swarm session backed by disk persistence.
#[derive(Debug)]
pub struct SwarmInstance {
    pub plan: SwarmPlan,
    pub messages: Vec<SwarmBoardMessage>,
    /// Reject an append from a stale runtime rather than duplicating a sequence.
    board_bytes: u64,
    pub dir: PathBuf,
    pub overview: Option<PublishedSwarmOverview>,
    pub host_stats: SwarmHostStats,
    pub pending: BTreeMap<String, u64>,
    pub leased: BTreeMap<String, SwarmWake>,
    pub next_lease: u64,
    pub active_channels: HashSet<String>,
    pub archived_channels: HashSet<String>,
    pub uncertain_deliveries: Vec<SwarmWake>,
    /// Consecutive failed wake turns per member handle (in memory only).
    failed_turns: HashMap<String, u32>,
    /// Members whose current turn was started by a delivered (acknowledged) wake.
    wake_turns: HashSet<String>,
    tx: broadcast::Sender<SwarmBoardEvent>,
}

/// How a member's agent turn ended, as seen by the swarm board.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SwarmTurnOutcome {
    Completed,
    /// The person stopped the turn. For the coordinator this is not a failure.
    /// `as_error` is how the stop was reported before stops were told apart, and
    /// workers keep that behaviour: `Some` kills them like a failure, `None` parks them
    /// like a clean turn.
    Stopped { as_error: Option<String> },
    Failed(String),
}

/// After this many failed wake turns in a row the coordinator is treated as dead.
pub const COORDINATOR_MAX_FAILED_TURNS: u32 = 3;
/// Most recent host errors kept in `host.json`; older ones are dropped.
pub const MAX_HOST_ERRORS: usize = 50;

fn cap_host_errors(stats: &mut SwarmHostStats) {
    let len = stats.errors.len();
    if len > MAX_HOST_ERRORS {
        stats.errors.drain(..len - MAX_HOST_ERRORS);
    }
}

impl SwarmInstance {
    fn new(plan: SwarmPlan, messages: Vec<SwarmBoardMessage>, dir: PathBuf) -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            plan,
            messages,
            board_bytes: 0,
            dir,
            overview: None,
            host_stats: SwarmHostStats::default(),
            pending: BTreeMap::new(),
            leased: BTreeMap::new(),
            next_lease: 1,
            active_channels: HashSet::new(),
            archived_channels: HashSet::new(),
            uncertain_deliveries: Vec::new(),
            failed_turns: HashMap::new(),
            wake_turns: HashSet::new(),
            tx,
        }
    }

    /// Path to this swarm's atomic `plan.json`.
    pub fn plan_path(&self) -> PathBuf {
        self.dir.join("plan.json")
    }

    /// Path to this swarm's atomic `members.json`.
    pub fn members_path(&self) -> PathBuf {
        self.dir.join("members.json")
    }

    /// Path to this swarm's atomic `checkpoint.json`.
    pub fn checkpoint_path(&self) -> PathBuf {
        self.dir.join("checkpoint.json")
    }

    /// Path to this swarm's atomic `overview.json`.
    pub fn overview_path(&self) -> PathBuf {
        self.dir.join("overview.json")
    }

    /// Path to this swarm's atomic `host.json`.
    pub fn host_path(&self) -> PathBuf {
        self.dir.join("host.json")
    }

    /// Path to this swarm's crash-safe `board.jsonl`.
    pub fn board_path(&self) -> PathBuf {
        self.dir.join("board.jsonl")
    }

    /// Path to this swarm's isolated worker worktrees directory.
    pub fn worktrees_dir(&self) -> PathBuf {
        self.dir.join("worktrees")
    }

    /// Highest message sequence number currently on the board (0 when empty).
    pub fn head_seq(&self) -> u64 {
        self.messages.last().map_or(0, |m| m.seq)
    }

    fn messages_after(&self, since: u64) -> &[SwarmBoardMessage] {
        &self.messages[self.messages.partition_point(|m| m.seq <= since)..]
    }

    /// Build the explicit member -> subscribed channels map for checkpoints.
    pub fn subscriptions_map(&self) -> BTreeMap<String, Vec<String>> {
        let mut map = BTreeMap::new();
        for member in &self.plan.members {
            if let Some(ref chs) = member.channels {
                map.insert(member.name.clone(), normalize_channel_list(chs));
            }
        }
        map
    }

    /// Build a self-contained checkpoint for callers without the board log.
    pub fn build_checkpoint(&self) -> SwarmCheckpoint {
        self.checkpoint(self.messages.clone())
    }

    fn checkpoint(&self, messages: Vec<SwarmBoardMessage>) -> SwarmCheckpoint {
        let mut active: Vec<String> = self.active_channels.iter().cloned().collect();
        active.sort();
        let mut archived: Vec<String> = self.archived_channels.iter().cloned().collect();
        archived.sort();
        SwarmCheckpoint {
            version: SWARM_CHECKPOINT_VERSION,
            swarm_id: self.plan.swarm_id.clone(),
            roster: self.plan.members.clone(),
            board_head: self.head_seq(),
            messages,
            pending: self.pending.clone(),
            leased: self.leased.clone(),
            next_lease: self.next_lease,
            subscriptions: self.subscriptions_map(),
            active_channels: active,
            archived_channels: archived,
            updated_at: Some(self.plan.updated_at.clone()),
        }
    }

    /// Build a full snapshot matching `SwarmBoardState` in `src/lib/swarmBoard.ts`.
    pub fn snapshot(&self) -> SwarmSnapshot {
        SwarmSnapshot {
            swarm_id: self.plan.swarm_id.clone(),
            title: self.plan.title.clone(),
            goal: self.plan.goal.clone(),
            root_dir: self.plan.root_dir.clone(),
            workers: self.plan.members.clone(),
            threads: self.plan.threads.clone(),
            messages: self.messages.clone(),
            tasks: self.plan.tasks.clone(),
            last_read_seq: self.plan.last_read_seq,
            created_at: self.plan.created_at.clone(),
            updated_at: self.plan.updated_at.clone(),
            overview: self.overview.clone(),
            host_stats: Some(self.host_stats.clone()),
        }
    }

    /// Build a lightweight summary for swarm lists.
    pub fn summary(&self) -> SwarmSummary {
        let active_worker_count = self
            .plan
            .members
            .iter()
            .filter(|m| {
                m.is_live()
                    && matches!(
                        m.state,
                        SwarmMemberState::Working
                            | SwarmMemberState::Waiting
                            | SwarmMemberState::Blocked
                    )
            })
            .count();
        let latest_seq = self.head_seq();
        SwarmSummary {
            swarm_id: self.plan.swarm_id.clone(),
            title: self.plan.title.clone(),
            goal: self.plan.goal.clone(),
            root_dir: self.plan.root_dir.clone(),
            worker_count: self.plan.members.len(),
            active_worker_count,
            message_count: self.messages.len(),
            latest_seq,
            created_at: self.plan.created_at.clone(),
            updated_at: self.plan.updated_at.clone(),
        }
    }

    /// Subscribe to this swarm's live event stream.
    pub fn subscribe(&self) -> broadcast::Receiver<SwarmBoardEvent> {
        self.tx.subscribe()
    }

    fn coordinator_model(&self) -> String {
        self.plan
            .members
            .iter()
            .find(|m| m.name == "coordinator")
            .map(|m| m.effective_model().to_string())
            .unwrap_or_default()
    }

    fn refresh_host_busy_flag(&mut self) {
        self.host_stats.busy = self
            .plan
            .members
            .iter()
            .any(|m| m.is_live() && m.wake_mode == SwarmWakeMode::Working);
    }

    fn push_host_error(&mut self, error: String) {
        self.host_stats.errors.push(error);
        cap_host_errors(&mut self.host_stats);
    }

    /// Park a member after a stopped, failed or unread turn without re-waking it.
    /// The wake prompt carries only a sequence number, so nothing past the real
    /// read cursor counts as seen. There is no immediate rescan (that would re-wake
    /// the tab at once and loop on a stop or an outage). A wake already queued but
    /// not delivered is kept, and is not pumped straight away by the host; unread
    /// messages reach the member with the next post that concerns it, the next
    /// pump, or the next clean turn (which rescans).
    fn park_member_quietly(&mut self, member_idx: usize, now: &str) {
        {
            let m = &mut self.plan.members[member_idx];
            m.wait_since = m.wait_since.max(m.last_read_seq);
            // `Working` is the in-turn mode and never wakes; any parked mode is kept.
            if m.wake_mode == SwarmWakeMode::Working {
                m.wake_mode = SwarmWakeMode::Mentions;
            }
            m.state = SwarmMemberState::Waiting;
            m.last_active_at = Some(now.to_string());
        }
    }

    fn kill_member_after_turn(&mut self, member_idx: usize, now: &str) {
        let handle = {
            let m = &mut self.plan.members[member_idx];
            m.mark_killed();
            m.last_active_at = Some(now.to_string());
            m.name.clone()
        };
        self.pending.remove(&handle);
        self.leased.remove(&handle);
        self.failed_turns.remove(&handle);
    }

    fn rescan_pending_for_member(&mut self, handle: &str) {
        let Some(member) = self.plan.members.iter().find(|m| m.name == handle) else {
            self.pending.remove(handle);
            return;
        };
        if !member.is_live() || member.wake_mode == SwarmWakeMode::Working {
            self.pending.remove(handle);
            return;
        }
        let max_match = self
            .messages_after(member.wait_since)
            .iter()
            .rev()
            .find(|msg| concerned_by(member, msg, &self.active_channels))
            .map(|msg| msg.seq);
        match max_match {
            Some(through) => {
                self.pending.insert(handle.to_string(), through);
            }
            None => {
                self.pending.remove(handle);
            }
        }
    }

    fn persist_plan(&self) -> Result<()> {
        crate::store::ensure_dir(self.dir.clone())?;
        crate::store::write_json(&self.plan_path(), &self.plan)
    }

    fn persist_members(&self) -> Result<()> {
        crate::store::ensure_dir(self.dir.clone())?;
        crate::store::write_json(&self.members_path(), &self.plan.members)
    }

    fn persist_checkpoint(&self) -> Result<()> {
        crate::store::ensure_dir(self.dir.clone())?;
        // The synced JSONL prefix is already durable, even on cursor-only writes.
        let checkpoint = self.checkpoint(Vec::new());
        crate::store::write_json(&self.checkpoint_path(), &checkpoint)
    }

    fn persist_overview(&self) -> Result<()> {
        if let Some(ref overview) = self.overview {
            crate::store::ensure_dir(self.dir.clone())?;
            crate::store::write_json(&self.overview_path(), overview)?;
        }
        Ok(())
    }

    fn persist_host_stats(&self) -> Result<()> {
        crate::store::ensure_dir(self.dir.clone())?;
        crate::store::write_json(&self.host_path(), &self.host_stats)
    }

    // Only for creation and recovery of legacy or interrupted logs.
    fn persist_board_atomic(&mut self) -> Result<()> {
        crate::store::ensure_dir(self.dir.clone())?;
        let mut buf = Vec::new();
        for message in &self.messages {
            let line = serde_json::to_string(message).context("serialize swarm board message")?;
            buf.extend_from_slice(line.as_bytes());
            buf.push(b'\n');
        }
        crate::store::write_atomic(&self.board_path(), &buf)?;
        self.board_bytes = buf.len() as u64;
        Ok(())
    }

    fn append_message(&mut self, message: &SwarmBoardMessage) -> Result<()> {
        let path = self.board_path();
        let mut line = serde_json::to_vec(message)?;
        line.push(b'\n');
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
            let file = fs::OpenOptions::new().write(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(&path)?;
            let meta = file.metadata()?;
            if !meta.is_file() || meta.nlink() != 1 {
                bail!("invalid swarm board file {}", path.display());
            }
            file
        };
        #[cfg(windows)]
        let mut file = crate::win::fs::open_plain(&path, true, true)?;
        if file.seek(SeekFrom::End(0))? != self.board_bytes {
            bail!("swarm board changed on disk, reload before posting");
        }
        if let Err(error) = file.write_all(&line).and_then(|()| file.sync_all()) {
            // A short write must never merge with the next JSONL record.
            file.set_len(self.board_bytes)?;
            file.sync_all()?;
            return Err(error.into());
        }
        self.board_bytes += line.len() as u64;
        Ok(())
    }

    /// Apply either a new post or a durable record beyond the last checkpoint.
    fn apply_message(&mut self, message: SwarmBoardMessage) {
        if let Some(ch) = &message.channel {
            if !self.archived_channels.contains(ch) {
                self.active_channels.insert(ch.clone());
            }
        }
        let seq = message.seq;
        for member in &mut self.plan.members {
            if member.name == message.sender {
                member.last_post_seq = seq;
                member.last_read_seq = member.last_read_seq.max(seq);
                member.wait_since = member.wait_since.max(seq);
                member.last_active_at = Some(message.created_at.clone());
                if self.pending.get(&member.name).is_some_and(|&through| through <= member.wait_since) {
                    self.pending.remove(&member.name);
                }
            } else if concerned_by(member, &message, &self.active_channels) {
                let through = self.pending.entry(member.name.clone()).or_default();
                *through = (*through).max(seq);
            }
        }
        self.plan.updated_at.clone_from(&message.created_at);
        self.messages.push(message);
    }

    fn persist_state_files(&self) -> Result<()> {
        self.persist_plan()?;
        self.persist_members()?;
        self.persist_checkpoint()?;
        Ok(())
    }
}

type EventSink = Arc<dyn Fn(SwarmBoardEvent) + Send + Sync>;

/// Thread-safe runtime manager owning all active and persisted swarms.
pub struct SwarmManager {
    swarms_root: PathBuf,
    swarms: RwLock<HashMap<String, SwarmInstance>>,
    global_tx: broadcast::Sender<SwarmBoardEvent>,
    event_sink: Mutex<Option<EventSink>>,
}

impl std::fmt::Debug for SwarmManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.swarms.read().map(|g| g.len()).unwrap_or(0);
        f.debug_struct("SwarmManager")
            .field("swarms_root", &self.swarms_root)
            .field("loaded_swarms", &count)
            .finish()
    }
}

/// Resolve a `root_dir` path against `base_cwd`, rejecting relative paths when no
/// non-empty `base_cwd` is available so callers never accidentally bind to the host process CWD.
pub(crate) fn resolve_root_dir(raw: &str, base_cwd: Option<&str>) -> Result<std::path::PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("target swarm root_dir cannot be empty");
    }
    let candidate = std::path::PathBuf::from(trimmed);
    let resolved = if candidate.is_relative() {
        let base = base_cwd
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                anyhow!("relative root_dir '{trimmed}' requires a non-empty workspace base directory")
            })?;
        std::path::Path::new(base).join(candidate)
    } else {
        candidate
    };
    Ok(canonical_or_lexical_path(&resolved))
}

fn canonical_or_lexical_path(resolved: &std::path::Path) -> std::path::PathBuf {
    if let Ok(canon) = crate::paths::canonicalize(resolved) {
        return canon;
    }
    let mut normalized = std::path::PathBuf::new();
    for comp in resolved.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => match normalized.components().next_back() {
                Some(std::path::Component::Normal(_)) => {
                    normalized.pop();
                }
                Some(std::path::Component::RootDir | std::path::Component::Prefix(_)) => {}
                _ => normalized.push(comp),
            },
            other => normalized.push(other),
        }
    }
    normalized
}

/// Normalize a swarm root path for equality checks across symlinks, relative segments,
/// and platform path separators. Falls back to lexical normalization when a synthetic
/// path (e.g. in unit tests) does not exist on disk.
pub(crate) fn canonical_or_lexical_root(raw: &str, base_cwd: Option<&str>) -> std::path::PathBuf {
    let trimmed = raw.trim();
    let candidate = std::path::PathBuf::from(trimmed);
    let resolved = if candidate.is_relative() {
        if let Some(base) = base_cwd.map(str::trim).filter(|s| !s.is_empty()) {
            std::path::Path::new(base).join(&candidate)
        } else {
            candidate
        }
    } else {
        candidate
    };
    canonical_or_lexical_path(&resolved)
}

/// Compare two swarm root paths after resolving and canonicalizing them.
pub(crate) fn swarm_roots_match(a: &str, b: &str, base_cwd: Option<&str>) -> bool {
    let pa = canonical_or_lexical_root(a, base_cwd);
    let pb = canonical_or_lexical_root(b, base_cwd);
    #[cfg(windows)]
    {
        pa.to_string_lossy().eq_ignore_ascii_case(&pb.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        pa == pb
    }
}

impl SwarmManager {
    /// Open the default `$TERMINALX_HOME/swarms` store, loading any persisted swarms.
    pub fn open_default() -> Result<Self> {
        let root = crate::store::ensure_dir(crate::store::root()?.join("swarms"))?;
        Self::with_root(root)
    }

    /// Open the default store, falling back to a temp path if the store root cannot be created.
    pub fn open_default_or_fallback() -> Self {
        match Self::open_default() {
            Ok(mgr) => mgr,
            Err(error) => {
                log::warn!(
                    "failed to open default swarm board store ({error:#}); using fallback temp dir"
                );
                let fallback = std::env::temp_dir().join("terminalx-swarms");
                let _ = fs::create_dir_all(&fallback);
                Self::with_root(fallback).unwrap_or_else(|_| Self::empty(std::env::temp_dir()))
            }
        }
    }

    /// Open a [`SwarmManager`] rooted at an explicit directory (ideal for tests & headless setups).
    pub fn with_root(swarms_root: PathBuf) -> Result<Self> {
        crate::store::ensure_dir(swarms_root.clone())?;
        let mgr = Self::empty(swarms_root);
        mgr.load_persisted_swarms()?;
        Ok(mgr)
    }

    fn empty(swarms_root: PathBuf) -> Self {
        let (global_tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            swarms_root,
            swarms: RwLock::new(HashMap::new()),
            global_tx,
            event_sink: Mutex::new(None),
        }
    }

    /// Root directory where `<swarm-id>/plan.json`, `checkpoint.json`, and `board.jsonl` are stored.
    pub fn swarms_root(&self) -> &Path {
        &self.swarms_root
    }

    /// Register a synchronous event sink (used by desktop Tauri to forward events to the webview).
    pub fn set_event_sink<F>(&self, sink: F)
    where
        F: Fn(SwarmBoardEvent) + Send + Sync + 'static,
    {
        let mut guard = self.event_sink.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(Arc::new(sink));
    }

    /// Subscribe to events across all swarms managed by this instance.
    pub fn subscribe_all(&self) -> broadcast::Receiver<SwarmBoardEvent> {
        self.global_tx.subscribe()
    }

    fn emit_event(
        &self,
        swarm_tx: Option<&broadcast::Sender<SwarmBoardEvent>>,
        event: SwarmBoardEvent,
    ) {
        if let Some(tx) = swarm_tx {
            let _ = tx.send(event.clone());
        }
        let _ = self.global_tx.send(event.clone());
        let sink = self
            .event_sink
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(sink) = sink {
            sink(event);
        }
    }

    /// Reload persisted swarms from `$TERMINALX_HOME/swarms/*`.
    pub fn load_persisted_swarms(&self) -> Result<usize> {
        if !self.swarms_root.exists() {
            return Ok(0);
        }
        let mut loaded = 0usize;
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        for entry in fs::read_dir(&self.swarms_root)? {
            let entry = entry?;
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let plan_path = dir.join("plan.json");
            if !plan_path.exists() {
                continue;
            }
            match load_swarm_from_dir(&dir) {
                Ok(instance) => {
                    swarms.insert(instance.plan.swarm_id.clone(), instance);
                    loaded += 1;
                }
                Err(error) => {
                    log::warn!("skipping unreadable swarm dir {}: {error:#}", dir.display());
                }
            }
        }
        Ok(loaded)
    }

    /// Create a new swarm session with a `coordinator` member, initial goal thread,
    /// atomic `plan.json` / `members.json` / `checkpoint.json` / `host.json`, and empty `board.jsonl`.
    pub fn create_swarm(
        &self,
        title: impl Into<String>,
        goal: impl Into<String>,
        root_dir: impl Into<String>,
    ) -> Result<SwarmSnapshot> {
        self.create_swarm_with_options(title, goal, root_dir, None, None, None)
    }

    /// Create a new swarm session with optional coordinator model and `(session_id, tab_id)` binding.
    ///
    /// Never hardcodes a fallback coordinator model: when `coordinator_model` is `None` or empty,
    /// the coordinator's `desired_model` and `model` start as `""`.
    pub fn create_swarm_with_options(
        &self,
        title: impl Into<String>,
        goal: impl Into<String>,
        root_dir: impl Into<String>,
        coordinator_model: Option<String>,
        session_id: Option<String>,
        tab_id: Option<String>,
    ) -> Result<SwarmSnapshot> {
        let title = title.into().trim().to_string();
        let goal = goal.into().trim().to_string();
        let root_dir = root_dir.into().trim().to_string();
        if title.is_empty() {
            bail!("swarm title cannot be empty");
        }
        if goal.is_empty() {
            bail!("swarm goal cannot be empty");
        }

        let desired_model = coordinator_model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .unwrap_or_default();
        let session_id = session_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let tab_id = tab_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let now = Utc::now().to_rfc3339();
        let swarm_id = format!("swarm-{}", Uuid::new_v4().simple());
        let dir = crate::store::ensure_dir(self.swarms_root.join(&swarm_id))?;

        let mut coordinator = SwarmMember {
            id: format!("member-coordinator-{}", &swarm_id[6..14]),
            name: "coordinator".to_string(),
            role: "Swarm Coordinator".to_string(),
            model: desired_model.clone(),
            desired_model,
            applied_model: String::new(),
            state: SwarmMemberState::Waiting,
            wake_mode: SwarmWakeMode::Mentions,
            wait_since: 0,
            last_read_seq: 0,
            last_nudged_seq: 0,
            last_park_blocked_seq: 0,
            desired_state: MEMBER_STATE_RUNNING.to_string(),
            phase: MEMBER_STATE_RUNNING.to_string(),
            channels: None,
            session_id,
            tab_id,
            owned_slice: goal.clone(),
            workspace_mode: SwarmWorkspaceMode::Inherit,
            worktree_path: if root_dir.is_empty() {
                None
            } else {
                Some(root_dir.clone())
            },
            machine_target: SwarmMachineTarget::default(),
            last_active_at: Some(now.clone()),
            active_thread_id: Some("goal".to_string()),
            last_post_seq: 0,
            brief: Some(goal.clone()),
        };
        coordinator.sync_model();

        let initial_thread = SwarmThread {
            id: "goal".to_string(),
            title: title.clone(),
            goal: Some(goal.clone()),
            status: SwarmThreadStatus::Active,
            owner_worker: Some("coordinator".to_string()),
            created_at: now.clone(),
        };

        let plan = SwarmPlan {
            swarm_id: swarm_id.clone(),
            title: title.clone(),
            goal: goal.clone(),
            root_dir,
            created_at: now.clone(),
            updated_at: now,
            members: vec![coordinator],
            tasks: Vec::new(),
            threads: vec![initial_thread],
            last_read_seq: 0,
        };

        let mut instance = SwarmInstance::new(plan, Vec::new(), dir);
        if !instance.coordinator_model().is_empty() {
            instance.host_stats.model = Some(instance.coordinator_model());
        }
        instance.persist_board_atomic()?;
        instance.persist_state_files()?;
        instance.persist_host_stats()?;

        let snapshot = instance.snapshot();
        let tx = instance.tx.clone();
        {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            swarms.insert(swarm_id.clone(), instance);
        }

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::SwarmCreated {
                swarm_id,
                title,
                goal,
            },
        );

        Ok(snapshot)
    }

    /// Idempotently bind a `(session_id, tab_id)` as `@coordinator` for a swarm.
    ///
    /// If the tab is already bound to a live `@coordinator`, returns that existing swarm's
    /// snapshot (optionally populating `desired_model` if currently unset). Otherwise creates
    /// a new swarm bound to `(session_id, tab_id)`.
    pub fn register_or_get_coordinator(
        &self,
        session_id: impl Into<String>,
        tab_id: impl Into<String>,
        root_dir: impl Into<String>,
        title: impl Into<String>,
        goal: impl Into<String>,
        model: Option<String>,
    ) -> Result<SwarmSnapshot> {
        let session_id = session_id.into().trim().to_string();
        let tab_id = tab_id.into().trim().to_string();
        if session_id.is_empty() || tab_id.is_empty() {
            bail!("session_id and tab_id are required to register a coordinator");
        }

        let root_dir = root_dir.into();
        let requested_root = root_dir.trim();
        if let Some((existing_swarm_id, member_name)) =
            self.lookup_member_by_tab(&session_id, &tab_id)
        {
            if member_name != "coordinator" {
                bail!(
                    "tab ({session_id}/{tab_id}) is already bound to '@{member_name}' in swarm '{existing_swarm_id}'"
                );
            }
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(&existing_swarm_id)
                .ok_or_else(|| anyhow!("swarm '{existing_swarm_id}' not found"))?;
            if !requested_root.is_empty()
                && requested_root != "."
                && !inst.plan.root_dir.trim().is_empty()
                && !swarm_roots_match(&inst.plan.root_dir, requested_root, None)
            {
                bail!(
                    "tab ({session_id}/{tab_id}) is already bound to swarm '{existing_swarm_id}' at '{}', which conflicts with requested root_dir '{requested_root}'",
                    inst.plan.root_dir
                );
            }
            if let Some(m) = model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
                if let Some(coord) = inst.plan.members.iter_mut().find(|x| x.name == "coordinator")
                {
                    if coord.desired_model.is_empty() && coord.applied_model.is_empty() {
                        coord.desired_model = m.to_string();
                        coord.sync_model();
                        inst.host_stats.model = Some(coord.effective_model().to_string());
                        inst.plan.updated_at = Utc::now().to_rfc3339();
                        inst.persist_state_files()?;
                        inst.persist_host_stats()?;
                    }
                }
            }
            return Ok(inst.snapshot());
        }

        self.create_swarm_with_options(title, goal, root_dir, model, Some(session_id), Some(tab_id))
    }

    /// Bind a `(session_id, tab_id)` to a swarm member on the roster.
    pub fn bind_member_tab(
        &self,
        swarm_id: &str,
        name: &str,
        session_id: impl Into<String>,
        tab_id: impl Into<String>,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        let session_id = session_id.into().trim().to_string();
        let tab_id = tab_id.into().trim().to_string();
        if session_id.is_empty() || tab_id.is_empty() {
            bail!("session_id and tab_id cannot be empty");
        }
        let now = Utc::now().to_rfc3339();
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let member = inst
            .plan
            .members
            .iter_mut()
            .find(|m| m.name == handle)
            .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
        member.session_id = Some(session_id);
        member.tab_id = Some(tab_id);
        member.last_active_at = Some(now.clone());
        let updated = member.clone();
        inst.plan.updated_at = now;
        inst.persist_state_files()?;
        Ok(updated)
    }

    /// Look up the `(swarm_id, member_name)` currently bound to `(session_id, tab_id)`.
    pub fn lookup_member_by_tab(&self, session_id: &str, tab_id: &str) -> Option<(String, String)> {
        let sid = session_id.trim();
        let tid = tab_id.trim();
        if sid.is_empty() || tid.is_empty() {
            return None;
        }
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let mut matches: Vec<(String, String)> = Vec::new();
        for (swarm_id, inst) in swarms.iter() {
            for member in &inst.plan.members {
                if member.is_live()
                    && member.session_id.as_deref() == Some(sid)
                    && member.tab_id.as_deref() == Some(tid)
                {
                    matches.push((swarm_id.clone(), member.name.clone()));
                }
            }
        }
        matches.sort();
        matches.into_iter().next()
    }

    /// Find the most recently updated swarm associated with `session_id` (via any member's `session_id`).
    pub fn find_swarm_by_session(&self, session_id: &str) -> Option<String> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return None;
        }
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        swarms
            .iter()
            .filter(|(_, inst)| {
                inst.plan
                    .members
                    .iter()
                    .any(|m| m.session_id.as_deref() == Some(sid))
            })
            .max_by(|a, b| {
                a.1.plan
                    .updated_at
                    .cmp(&b.1.plan.updated_at)
                    .then_with(|| a.0.cmp(b.0))
            })
            .map(|(swarm_id, _)| swarm_id.clone())
    }

    /// Register a new worker on the swarm roster, optionally provisioning an isolated git
    /// worktree (`share` / `branch`), and post its `@name` assignment brief to the shared board.
    ///
    /// When `model` is empty, the worker inherits `@coordinator`'s effective model.
    #[allow(clippy::too_many_arguments)]
    pub fn add_worker(
        &self,
        swarm_id: &str,
        name: impl Into<String>,
        role: impl Into<String>,
        model: impl Into<String>,
        workspace_mode: SwarmWorkspaceMode,
        brief: impl Into<String>,
        machine_target: Option<SwarmMachineTarget>,
    ) -> Result<SwarmMember> {
        self.add_worker_with_options(
            swarm_id,
            name,
            role,
            model,
            workspace_mode,
            brief,
            machine_target,
            None,
            None,
        )
    }

    /// Extended worker registration allowing an explicit `owned_slice` label and `thread_id`.
    #[allow(clippy::too_many_arguments)]
    pub fn add_worker_with_options(
        &self,
        swarm_id: &str,
        name: impl Into<String>,
        role: impl Into<String>,
        model: impl Into<String>,
        workspace_mode: SwarmWorkspaceMode,
        brief: impl Into<String>,
        machine_target: Option<SwarmMachineTarget>,
        owned_slice: Option<String>,
        thread_id: Option<String>,
    ) -> Result<SwarmMember> {
        let handle = validate_handle(&name.into())?;
        let role_raw = role.into();
        let role = if role_raw.trim().is_empty() {
            "Worker".to_string()
        } else {
            role_raw.trim().to_string()
        };
        let model_raw = model.into();
        let explicit_model = model_raw.trim().to_string();
        let brief = brief.into().trim().to_string();
        if brief.is_empty() {
            bail!("worker brief cannot be empty");
        }

        let slice = owned_slice
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| summarize_slice(&brief));

        // Phase 1: validate membership, resolve inherited coordinator model, and prepare workspace
        // outside heavy locks.
        let (root_dir, worktrees_dir, default_thread_id, inherited_model) = {
            let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            if inst
                .plan
                .members
                .iter()
                .any(|m| m.name == handle && m.is_live())
            {
                bail!("worker '@{handle}' already exists in swarm '{swarm_id}'");
            }
            let fallback_thread = inst.plan.threads.first().map(|t| t.id.clone());
            (
                inst.plan.root_dir.clone(),
                inst.worktrees_dir(),
                fallback_thread,
                inst.coordinator_model(),
            )
        };

        let resolved_model = if explicit_model.is_empty() {
            inherited_model
        } else {
            explicit_model
        };

        let worktree_path = prepare_worker_workspace(
            swarm_id,
            &handle,
            &root_dir,
            &worktrees_dir,
            workspace_mode,
        )?;

        let effective_thread = thread_id
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .or(default_thread_id);

        let now = Utc::now().to_rfc3339();
        let mut member = SwarmMember {
            id: format!(
                "member-{handle}-{}",
                &Uuid::new_v4().simple().to_string()[..8]
            ),
            name: handle.clone(),
            role,
            model: resolved_model.clone(),
            desired_model: resolved_model,
            applied_model: String::new(),
            state: SwarmMemberState::Working,
            wake_mode: SwarmWakeMode::Working,
            wait_since: 0,
            last_read_seq: 0,
            last_nudged_seq: 0,
            last_park_blocked_seq: 0,
            desired_state: MEMBER_STATE_RUNNING.to_string(),
            phase: MEMBER_STATE_RUNNING.to_string(),
            channels: None,
            session_id: None,
            tab_id: None,
            owned_slice: slice,
            workspace_mode,
            worktree_path,
            machine_target: machine_target.unwrap_or_default(),
            last_active_at: Some(now.clone()),
            active_thread_id: effective_thread.clone(),
            last_post_seq: 0,
            brief: Some(brief.clone()),
        };
        member.sync_model();

        let tx = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            // Replace a previously killed member with the same name or push fresh.
            if let Some(existing) = inst.plan.members.iter_mut().find(|m| m.name == handle) {
                if existing.is_live() {
                    bail!("worker '@{handle}' already exists in swarm '{swarm_id}'");
                }
                *existing = member.clone();
            } else {
                inst.plan.members.push(member.clone());
            }
            inst.pending.remove(&handle);
            inst.leased.remove(&handle);
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            inst.tx.clone()
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberAdded {
                swarm_id: swarm_id.to_string(),
                member: Box::new(member.clone()),
            },
        );

        // Post the public @name assignment brief onto the shared board.
        let brief_text = if brief.to_ascii_lowercase().starts_with(&format!("@{handle}")) {
            brief
        } else {
            format!("@{handle} {brief}")
        };
        self.post_message_with_options(
            swarm_id,
            "coordinator",
            brief_text,
            PostMessageOptions {
                thread_id: effective_thread,
                reply_to_seq: None,
                tags: vec!["brief".to_string()],
                channel: None,
                is_control: false,
            },
        )?;

        Ok(member)
    }

    /// Switch a live member's desired model (empty/None inherits `@coordinator`'s effective model
    /// for workers). Clears `applied_model` and syncs `model` immediately.
    pub fn switch_model(
        &self,
        swarm_id: &str,
        name: &str,
        model: Option<String>,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        let now = Utc::now().to_rfc3339();
        let (updated, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let coord_model = inst.coordinator_model();
            let member = inst
                .plan
                .members
                .iter_mut()
                .find(|m| m.name == handle)
                .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
            if !member.is_live() {
                bail!("cannot switch model of killed member '@{handle}'");
            }
            let requested = model
                .map(|m| m.trim().to_string())
                .filter(|m| !m.is_empty());
            let target_model = match requested {
                Some(m) => m,
                None if handle != "coordinator" => coord_model,
                None => String::new(),
            };
            member.desired_model = target_model;
            member.applied_model.clear();
            member.sync_model();
            member.last_active_at = Some(now.clone());
            let updated = member.clone();
            if handle == "coordinator" {
                inst.host_stats.model = if updated.effective_model().is_empty() {
                    None
                } else {
                    Some(updated.effective_model().to_string())
                };
            }
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (updated, inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberModelSwitched {
                swarm_id: swarm_id.to_string(),
                name: updated.name.clone(),
                model: updated.model.clone(),
                desired_model: updated.desired_model.clone(),
                applied_model: updated.applied_model.clone(),
            },
        );

        Ok(updated)
    }

    /// Record the runtime-confirmed `applied_model` for a member and sync `member.model`.
    pub fn set_applied_model(
        &self,
        swarm_id: &str,
        name: &str,
        applied_model: impl Into<String>,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        let applied = applied_model.into().trim().to_string();
        let now = Utc::now().to_rfc3339();
        let (updated, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let member = inst
                .plan
                .members
                .iter_mut()
                .find(|m| m.name == handle)
                .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
            member.applied_model = applied;
            member.sync_model();
            member.last_active_at = Some(now.clone());
            let updated = member.clone();
            if handle == "coordinator" && !updated.effective_model().is_empty() {
                inst.host_stats.model = Some(updated.effective_model().to_string());
            }
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (updated, inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberModelSwitched {
                swarm_id: swarm_id.to_string(),
                name: updated.name.clone(),
                model: updated.model.clone(),
                desired_model: updated.desired_model.clone(),
                applied_model: updated.applied_model.clone(),
            },
        );

        Ok(updated)
    }

    /// Register or reactivate a named channel in the swarm.
    pub fn create_channel(&self, swarm_id: &str, channel: &str) -> Result<String> {
        let ch = normalize_channel(channel);
        if ch.is_empty() || ch == "*" {
            bail!("channel name '{channel}' is invalid");
        }
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        inst.archived_channels.remove(&ch);
        inst.active_channels.insert(ch.clone());
        inst.plan.updated_at = Utc::now().to_rfc3339();
        inst.persist_checkpoint()?;
        Ok(ch)
    }

    /// Archive/deactivate a named channel so `@#<channel>` and channel messages no longer wake members.
    pub fn archive_channel(&self, swarm_id: &str, channel: &str) -> Result<String> {
        let ch = normalize_channel(channel);
        if ch.is_empty() || ch == "*" {
            bail!("channel name '{channel}' is invalid");
        }
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        inst.active_channels.remove(&ch);
        inst.archived_channels.insert(ch.clone());
        inst.plan.updated_at = Utc::now().to_rfc3339();
        inst.persist_checkpoint()?;
        Ok(ch)
    }

    /// Configure a member's channel subscriptions (supports wildcard `"*"`).
    /// Any non-wildcard channels not explicitly archived become active channels.
    pub fn set_member_channels(
        &self,
        swarm_id: &str,
        name: &str,
        channels: Option<Vec<String>>,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        let normalized = channels.map(|list| normalize_channel_list(&list));
        let now = Utc::now().to_rfc3339();
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;

        if let Some(ref chs) = normalized {
            for ch in chs {
                if ch != "*" && !inst.archived_channels.contains(ch) {
                    inst.active_channels.insert(ch.clone());
                }
            }
        }

        let member = inst
            .plan
            .members
            .iter_mut()
            .find(|m| m.name == handle)
            .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
        member.channels = normalized;
        member.last_active_at = Some(now.clone());
        let updated = member.clone();
        inst.plan.updated_at = now;
        inst.persist_state_files()?;
        Ok(updated)
    }

    /// Append a monotonically sequenced message to a swarm's board, parsing `@mentions`,
    /// fast-forwarding the author's `last_read_seq` and `wait_since`, enqueuing coalesced
    /// wakes for concerned parked members, notifying `wait_for_mention` subscribers,
    /// and emitting a live `SwarmBoardEvent::MessagePosted`.
    pub fn post_message(
        &self,
        swarm_id: &str,
        author: impl Into<String>,
        text: impl Into<String>,
    ) -> Result<SwarmBoardMessage> {
        self.post_message_with_options(swarm_id, author, text, PostMessageOptions::default())
    }

    /// Post a message with optional `thread_id`, `reply_to_seq`, `tags`, `channel`, and `is_control`.
    pub fn post_message_with_options(
        &self,
        swarm_id: &str,
        author: impl Into<String>,
        text: impl Into<String>,
        options: PostMessageOptions,
    ) -> Result<SwarmBoardMessage> {
        let author_raw = author.into();
        let sender = normalize_handle(&author_raw);
        if sender.is_empty() {
            bail!("message author cannot be empty");
        }
        let text = text.into().trim().to_string();
        if text.is_empty() {
            bail!("message text cannot be empty");
        }

        let mentions = extract_mentions(&text);
        let is_done = parse_done_marker(&text);
        let channel = options
            .channel
            .map(|c| normalize_channel(&c))
            .filter(|c| !c.is_empty() && c != "*");
        let now = Utc::now().to_rfc3339();

        let (message, tx, updated_overview) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let next_seq = inst.head_seq() + 1;
            let thread_id = options
                .thread_id
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty());

            let message = SwarmBoardMessage {
                seq: next_seq,
                sender: sender.clone(),
                text,
                created_at: now.clone(),
                thread_id,
                mentions,
                reply_to_seq: options.reply_to_seq,
                is_done,
                tags: options.tags,
                channel,
                is_control: options.is_control,
            };

            let mut updated_overview = None;
            crate::store::transaction::run(&inst.dir.join("board.lock"), Duration::from_secs(2), || {
                inst.append_message(&message)?;
                inst.apply_message(message.clone());
                // S1: When a worker reports [done], move its open active overview tasks to review
                // (preserving needs_you tasks that still await user input), persist overview.json,
                // and emit OverviewPublished so the live UI updates immediately.
                if is_done && sender != "coordinator" {
                    if let Some(ref mut published) = inst.overview {
                        let mut changed = false;
                        for task in &mut published.overview.tasks {
                            let owned_by_sender = task
                                .owners
                                .iter()
                                .any(|o| normalize_handle(o) == sender);
                            if owned_by_sender && task.state.as_deref() == Some("active") {
                                task.state = Some("review".to_string());
                                changed = true;
                            }
                        }
                        if changed {
                            published.revision = published.revision.saturating_add(1);
                            published.updated_at = now.clone();
                            updated_overview = Some(published.clone());
                        }
                    }
                }
                inst.persist_state_files()?;
                if updated_overview.is_some() {
                    inst.persist_overview()?;
                }
                Ok(())
            })?;

            (message, inst.tx.clone(), updated_overview)
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MessagePosted {
                swarm_id: swarm_id.to_string(),
                message: message.clone(),
            },
        );

        if let Some(overview) = updated_overview {
            self.emit_event(
                Some(&tx),
                SwarmBoardEvent::OverviewPublished {
                    swarm_id: swarm_id.to_string(),
                    overview,
                },
            );
        }

        Ok(message)
    }

    /// Read messages oldest-first after `since` (with optional `limit`), or fetch exact `seqs`.
    pub fn read_board(
        &self,
        swarm_id: &str,
        since: Option<u64>,
        limit: Option<usize>,
        seqs: Option<&[u64]>,
    ) -> Result<Vec<SwarmBoardMessage>> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;

        if let Some(requested_seqs) = seqs {
            let wanted: HashSet<u64> = requested_seqs.iter().copied().collect();
            let mut out: Vec<SwarmBoardMessage> = inst
                .messages
                .iter()
                .filter(|m| wanted.contains(&m.seq))
                .cloned()
                .collect();
            out.sort_by_key(|m| m.seq);
            return Ok(out);
        }

        let after = since.unwrap_or(0);
        let iter = inst.messages_after(after).iter().cloned();
        let messages = match limit {
            Some(max) => iter.take(max).collect(),
            None => iter.collect(),
        };
        Ok(messages)
    }

    /// Read board messages visible to `name` after `since` (with optional `limit`),
    /// returning visible messages, current `head`, and roster, while monotonically advancing
    /// `member.last_read_seq` through `head`.
    pub fn read_for_member(
        &self,
        swarm_id: &str,
        name: &str,
        since: u64,
        limit: Option<usize>,
    ) -> Result<MemberBoardRead> {
        let handle = normalize_handle(name);
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let head = inst.head_seq();
        let active_channels = inst.active_channels.clone();

        let member_idx = inst
            .plan
            .members
            .iter()
            .position(|m| m.name == handle)
            .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;

        let visible_iter = inst
            .messages_after(since)
            .iter()
            .filter(|m| member_sees_message(&inst.plan.members[member_idx], m, &active_channels))
            .cloned();
        let messages: Vec<SwarmBoardMessage> = match limit {
            Some(max) => visible_iter.take(max).collect(),
            None => visible_iter.collect(),
        };

        inst.failed_turns.remove(&handle);
        let prev_read = inst.plan.members[member_idx].last_read_seq;
        let next_read = prev_read.max(head);
        if next_read > prev_read {
            let now = Utc::now().to_rfc3339();
            inst.plan.members[member_idx].last_read_seq = next_read;
            inst.plan.members[member_idx].last_active_at = Some(now.clone());
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
        }

        Ok(MemberBoardRead {
            messages,
            head,
            roster: inst.plan.members.clone(),
        })
    }

    /// Advance the board or a specific member's `last_read_seq` monotonically.
    pub fn mark_read(
        &self,
        swarm_id: &str,
        up_to_seq: Option<u64>,
        member: Option<&str>,
    ) -> Result<u64> {
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let head = inst.head_seq();
        let target = up_to_seq.unwrap_or(head).min(head);
        let now = Utc::now().to_rfc3339();

        let new_seq = if let Some(member_name) = member.filter(|s| !s.trim().is_empty()) {
            let handle = normalize_handle(member_name);
            let m = inst
                .plan
                .members
                .iter_mut()
                .find(|m| m.name == handle)
                .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
            m.last_read_seq = m.last_read_seq.max(target);
            m.last_active_at = Some(now.clone());
            m.last_read_seq
        } else {
            inst.plan.last_read_seq = inst.plan.last_read_seq.max(target);
            inst.plan.last_read_seq
        };

        inst.plan.updated_at = now;
        inst.persist_state_files()?;
        Ok(new_seq)
    }

    /// Park a member in `Mentions` or `Anything` wake mode after `since`.
    ///
    /// Invariants:
    /// - Enforces `last_read_seq >= last_nudged_seq` (recording `last_park_blocked_seq` and
    ///   returning [`ERR_READ_REQUIRED_BEFORE_PARK`] when violated).
    /// - Rejects if the member is dead/killed, has an active delivery lease, passes
    ///   `SwarmWakeMode::Working`, or specifies `since > head`.
    /// - Sets `wait_since = max(since, last_read_seq)` and `wake_mode = mode`, clears any
    ///   stale pending wake, and immediately re-scans existing messages so concurrent posts
    ///   landing before `park` are never lost.
    pub fn park(
        &self,
        swarm_id: &str,
        name: &str,
        since: u64,
        mode: SwarmWakeMode,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        if mode == SwarmWakeMode::Working {
            bail!("park mode must be Mentions or Anything");
        }
        let now = Utc::now().to_rfc3339();

        let (updated, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let head = inst.head_seq();
            if since > head {
                bail!("cannot park '@{handle}' at since={since} beyond board head {head}");
            }
            if inst.leased.contains_key(&handle) {
                bail!("cannot park '@{handle}' while a wake delivery lease is active");
            }
            let member_idx = inst
                .plan
                .members
                .iter()
                .position(|m| m.name == handle)
                .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;

            if !inst.plan.members[member_idx].is_live() {
                bail!("cannot park killed member '@{handle}'");
            }

            if inst.plan.members[member_idx].last_read_seq
                < inst.plan.members[member_idx].last_nudged_seq
            {
                let blocked_at = inst.plan.members[member_idx].last_nudged_seq;
                inst.plan.members[member_idx].last_park_blocked_seq = blocked_at;
                inst.plan.updated_at = now;
                inst.persist_state_files()?;
                bail!("{ERR_READ_REQUIRED_BEFORE_PARK}");
            }

            {
                let m = &mut inst.plan.members[member_idx];
                m.wait_since = since.max(m.last_read_seq);
                m.wake_mode = mode;
                m.state = SwarmMemberState::Waiting;
                m.last_active_at = Some(now.clone());
            }

            inst.failed_turns.remove(&handle);
            // Clear stale pending wake and immediately re-scan messages so posts before park
            // are never missed.
            inst.pending.remove(&handle);
            inst.rescan_pending_for_member(&handle);
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            let updated = inst.plan.members[member_idx].clone();
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (updated, inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberStateChanged {
                swarm_id: swarm_id.to_string(),
                name: updated.name.clone(),
                state: updated.state,
            },
        );

        Ok(updated)
    }

    /// Deterministically lease one coalesced wake for an idle, non-leased member in sorted
    /// member-name order, assigning a monotonic `lease: u64`.
    pub fn take_wake_if<F>(&self, swarm_id: &str, mut available_fn: F) -> Option<SwarmWake>
    where
        F: FnMut(&SwarmMember) -> bool,
    {
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms.get_mut(swarm_id)?;

        // Collect dead/stale entries to prune and locate the first available member in sorted order.
        let mut stale_keys = Vec::new();
        let mut chosen: Option<(String, u64, Option<String>, Option<String>)> = None;

        for (member_name, &through) in &inst.pending {
            let Some(member) = inst.plan.members.iter().find(|m| &m.name == member_name) else {
                stale_keys.push(member_name.clone());
                continue;
            };
            if !member.is_live()
                || member.wake_mode == SwarmWakeMode::Working
                || through <= member.wait_since
            {
                stale_keys.push(member_name.clone());
                continue;
            }
            if inst.leased.contains_key(member_name) {
                continue;
            }
            if available_fn(member) {
                chosen = Some((
                    member.name.clone(),
                    through,
                    member.session_id.clone(),
                    member.tab_id.clone(),
                ));
                break;
            }
        }

        let pruned = !stale_keys.is_empty();
        for key in stale_keys {
            inst.pending.remove(&key);
        }

        if let Some((member_name, through, session_id, tab_id)) = chosen {
            inst.pending.remove(&member_name);
            let lease = inst.next_lease.max(1);
            inst.next_lease = lease + 1;
            let wake = SwarmWake {
                member: member_name.clone(),
                session_id,
                tab_id,
                through,
                lease,
            };
            inst.leased.insert(member_name, wake.clone());
            if let Err(err) = inst.persist_checkpoint() {
                log::warn!("failed to persist swarm checkpoint after leasing wake: {err:#}");
            }
            return Some(wake);
        }

        if pruned {
            let _ = inst.persist_checkpoint();
        }
        None
    }

    /// Acknowledge or reject a previously leased [`SwarmWake`].
    ///
    /// - Verifies exact `wake.lease` match against the active lease.
    /// - On `accepted == true`: advances `last_nudged_seq = max(last_nudged_seq, wake.through)`
    ///   and transitions member into `SwarmWakeMode::Working`.
    /// - On `accepted == false`: releases the lease and re-queues `wake.through` without
    ///   advancing cursors.
    pub fn ack_wake(&self, swarm_id: &str, wake: &SwarmWake, accepted: bool) -> Result<()> {
        let handle = normalize_handle(&wake.member);
        let now = Utc::now().to_rfc3339();
        let mut emit_state_change: Option<(broadcast::Sender<SwarmBoardEvent>, String, SwarmMemberState)> = None;

        {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            match inst.leased.get(&handle) {
                Some(active) if active.lease == wake.lease => {}
                Some(active) => {
                    bail!(
                        "wake lease mismatch for '@{handle}': active lease is {}, got {}",
                        active.lease,
                        wake.lease
                    );
                }
                None => {
                    bail!("no active wake lease for '@{handle}' (got lease {})", wake.lease);
                }
            }
            inst.leased.remove(&handle);

            if accepted {
                if let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == handle) {
                    if member.is_live() {
                        member.last_nudged_seq = member.last_nudged_seq.max(wake.through);
                        member.wake_mode = SwarmWakeMode::Working;
                        member.state = SwarmMemberState::Working;
                        member.last_active_at = Some(now.clone());
                        inst.pending.remove(&handle);
                        inst.wake_turns.insert(handle.clone());
                        emit_state_change =
                            Some((inst.tx.clone(), handle.clone(), SwarmMemberState::Working));
                    }
                }
                inst.refresh_host_busy_flag();
                inst.plan.updated_at = now;
                inst.persist_state_files()?;
                inst.persist_host_stats()?;
            } else {
                if let Some(member) = inst.plan.members.iter().find(|m| m.name == handle) {
                    if member.is_live() && member.wake_mode != SwarmWakeMode::Working {
                        inst.pending
                            .entry(handle)
                            .and_modify(|t| *t = (*t).max(wake.through))
                            .or_insert(wake.through);
                    }
                }
                inst.persist_checkpoint()?;
            }
        }

        if let Some((tx, name, state)) = emit_state_change {
            self.emit_event(
                Some(&tx),
                SwarmBoardEvent::MemberStateChanged {
                    swarm_id: swarm_id.to_string(),
                    name,
                    state,
                },
            );
        }

        Ok(())
    }

    /// Handle completion of a member's agent turn.
    ///
    /// - On `Some(err)`: records the error in `host_stats.errors` and kills a worker. The
    ///   coordinator is parked instead; see [`Self::on_turn_finished`].
    /// - On `None` while `wake_mode == Working`:
    ///   - If `last_read_seq < last_nudged_seq`, records [`ERR_TURN_ENDED_WITHOUT_READ`] in
    ///     `host_stats.errors` and kills a worker to prevent repeated execution.
    ///   - Otherwise auto-parks the member in `SwarmWakeMode::Mentions` at `last_read_seq`
    ///     and re-scans messages.
    pub fn on_turn_completed(
        &self,
        swarm_id: &str,
        name: &str,
        err_msg: Option<&str>,
    ) -> Result<SwarmMember> {
        let outcome = match err_msg {
            Some(err) => SwarmTurnOutcome::Failed(err.to_string()),
            None => SwarmTurnOutcome::Completed,
        };
        self.on_turn_finished(swarm_id, name, outcome)
    }

    /// [`Self::on_turn_completed`] with the full outcome.
    ///
    /// - `Stopped`: never a failure. Nothing is recorded or counted, the failure count
    ///   resets, and the member is parked without a rescan, keeping its parked wake mode;
    ///   unread messages stay unread and reach it with the next post that concerns it.
    /// - Coordinator failures never unbind its tab on the first error. Failed turns that a
    ///   delivered wake started (or that ended with a wake unread) are counted and park it
    ///   without a rescan; after [`COORDINATOR_MAX_FAILED_TURNS`] in a row it is killed. A
    ///   failed turn the person typed is not counted. A read or a clean turn resets the count.
    pub fn on_turn_finished(
        &self,
        swarm_id: &str,
        name: &str,
        outcome: SwarmTurnOutcome,
    ) -> Result<SwarmMember> {
        self.on_turn_finished_detailed(swarm_id, name, outcome)
            .map(|(member, _)| member)
    }

    /// [`Self::on_turn_finished`], also returning whether the member was parked quietly
    /// (after a stop or a failed wake turn). The host must not pump that member's wakes
    /// straight away, or an idle tab would be re-woken in a tight loop.
    pub fn on_turn_finished_detailed(
        &self,
        swarm_id: &str,
        name: &str,
        outcome: SwarmTurnOutcome,
    ) -> Result<(SwarmMember, bool)> {
        let handle = normalize_handle(name);
        let now = Utc::now().to_rfc3339();
        let is_coordinator = handle == "coordinator";
        // Workers keep the behaviour they had before stops were told apart.
        let outcome = match outcome {
            SwarmTurnOutcome::Stopped { as_error } if !is_coordinator => match as_error {
                Some(err) => SwarmTurnOutcome::Failed(err),
                None => SwarmTurnOutcome::Completed,
            },
            other => other,
        };

        let (updated, tx, killed, state_changed, stats_updated, parked_quietly) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let member_idx = inst
                .plan
                .members
                .iter()
                .position(|m| m.name == handle)
                .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;

            let mut killed = false;
            let mut state_changed = false;
            let mut stats_updated = false;
            let mut parked_quietly = false;
            // The coordinator owns the user's tab. Killing it unbinds the tab, so the
            // next `manage_swarm` call would create a brand-new swarm. Park it instead,
            // unless the turns its wakes start keep failing.
            let live = inst.plan.members[member_idx].is_live();
            let wake_turn = inst.wake_turns.remove(&handle);
            let ended_unread = live
                && inst.plan.members[member_idx].wake_mode == SwarmWakeMode::Working
                && inst.plan.members[member_idx].last_read_seq
                    < inst.plan.members[member_idx].last_nudged_seq;
            let failure = match &outcome {
                SwarmTurnOutcome::Failed(err) if err.trim().is_empty() => {
                    Some(format!("@{handle}: turn failed"))
                }
                SwarmTurnOutcome::Failed(err) => Some(err.trim().to_string()),
                SwarmTurnOutcome::Completed if ended_unread => {
                    Some(ERR_TURN_ENDED_WITHOUT_READ.to_string())
                }
                _ => None,
            };

            if matches!(outcome, SwarmTurnOutcome::Stopped { .. }) {
                // Only the coordinator gets here. A stop is the person's choice, not a
                // failure: no error, no count, no immediate re-wake, nothing unread lost.
                if live {
                    inst.failed_turns.remove(&handle);
                    inst.park_member_quietly(member_idx, &now);
                    parked_quietly = true;
                    state_changed = true;
                }
            } else if let Some(error) = failure {
                inst.push_host_error(error);
                stats_updated = true;
                if !is_coordinator {
                    inst.kill_member_after_turn(member_idx, &now);
                    killed = true;
                } else if live && (wake_turn || ended_unread) {
                    // Only turns started by a delivered wake count. After one fails the
                    // coordinator is parked without a rescan and the host does not pump
                    // it, so an idle tab is not re-woken in a tight loop; what it missed
                    // arrives with the next post that concerns it or its next clean turn.
                    let failures = {
                        let count = inst.failed_turns.entry(handle.clone()).or_insert(0);
                        *count += 1;
                        *count
                    };
                    if failures >= COORDINATOR_MAX_FAILED_TURNS {
                        inst.push_host_error(format!(
                            "@{handle}: stopped after {failures} failed wake turns in a row"
                        ));
                        inst.kill_member_after_turn(member_idx, &now);
                        killed = true;
                    } else {
                        inst.park_member_quietly(member_idx, &now);
                        parked_quietly = true;
                        state_changed = true;
                    }
                } else if live {
                    // A turn the person typed failing says nothing about the wake loop:
                    // it is not counted, and the coordinator parks like after a clean turn
                    // so mentions posted while it worked are queued.
                    inst.park_member_quietly(member_idx, &now);
                    inst.rescan_pending_for_member(&handle);
                    state_changed = true;
                }
                // A coordinator already stopped on purpose stays stopped.
            } else if live {
                inst.failed_turns.remove(&handle);
                if inst.plan.members[member_idx].wake_mode == SwarmWakeMode::Working {
                    {
                        let m = &mut inst.plan.members[member_idx];
                        m.wait_since = m.wait_since.max(m.last_read_seq);
                        m.wake_mode = SwarmWakeMode::Mentions;
                        m.state = SwarmMemberState::Waiting;
                        m.last_active_at = Some(now.clone());
                    }
                    inst.pending.remove(&handle);
                    inst.rescan_pending_for_member(&handle);
                    state_changed = true;
                } else {
                    if inst.plan.members[member_idx].state != SwarmMemberState::Waiting {
                        inst.plan.members[member_idx].state = SwarmMemberState::Waiting;
                        inst.plan.members[member_idx].last_active_at = Some(now.clone());
                        state_changed = true;
                    }
                    if is_coordinator {
                        // A clean turn the person typed: queue anything still unread above
                        // the read cursor (a wake kept after a stop, or the message of a
                        // failed wake turn) so the host delivers it now.
                        let m = &mut inst.plan.members[member_idx];
                        m.wait_since = m.wait_since.max(m.last_read_seq);
                        inst.rescan_pending_for_member(&handle);
                    }
                }
            }

            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            let updated = inst.plan.members[member_idx].clone();
            let stats_snapshot = if stats_updated {
                Some(inst.host_stats.clone())
            } else {
                None
            };
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (
                updated,
                inst.tx.clone(),
                killed,
                state_changed,
                stats_snapshot,
                parked_quietly,
            )
        };

        if killed {
            self.emit_event(
                Some(&tx),
                SwarmBoardEvent::MemberKilled {
                    swarm_id: swarm_id.to_string(),
                    name: updated.name.clone(),
                },
            );
        } else if state_changed {
            self.emit_event(
                Some(&tx),
                SwarmBoardEvent::MemberStateChanged {
                    swarm_id: swarm_id.to_string(),
                    name: updated.name.clone(),
                    state: updated.state,
                },
            );
        }
        if let Some(host_stats) = stats_updated {
            self.emit_event(
                Some(&tx),
                SwarmBoardEvent::HostStatsUpdated {
                    swarm_id: swarm_id.to_string(),
                    host_stats,
                },
            );
        }

        Ok((updated, parked_quietly))
    }

    /// Validate and atomically publish a coordinator-authored structured overview.
    ///
    /// Validation:
    /// - `version == 1`
    /// - Every task owner exists in the swarm roster
    /// - Every task state (when provided) is in [`VALID_OVERVIEW_TASK_STATES`]
    /// - Every thread task ID references a task in `input.tasks`
    /// - On any validation error, prior `overview.json` is left untouched.
    pub fn publish_overview(
        &self,
        swarm_id: &str,
        input: SwarmOverviewInput,
    ) -> Result<PublishedSwarmOverview> {
        if input.version != SWARM_OVERVIEW_VERSION {
            bail!(
                "unsupported overview version {}: expected {}",
                input.version,
                SWARM_OVERVIEW_VERSION
            );
        }

        let goal = match input.goal {
            Some(g) => {
                let title = g.title.trim().to_string();
                if title.is_empty() {
                    bail!("overview goal title cannot be empty");
                }
                Some(SwarmOverviewGoal {
                    title,
                    line: g
                        .line
                        .map(|l| l.trim().to_string())
                        .filter(|l| !l.is_empty()),
                })
            }
            None => None,
        };

        let now = Utc::now().to_rfc3339();
        let (published, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;

            let roster_names: HashSet<&str> =
                inst.plan.members.iter().map(|m| m.name.as_str()).collect();

            let mut task_ids = HashSet::new();
            let mut normalized_tasks = Vec::with_capacity(input.tasks.len());
            for task in input.tasks {
                let id = task.id.trim().to_string();
                if id.is_empty() {
                    bail!("overview task id cannot be empty");
                }
                if !task_ids.insert(id.clone()) {
                    bail!("duplicate overview task id '{id}'");
                }
                let title = task.title.trim().to_string();
                if title.is_empty() {
                    bail!("overview task '{id}' title cannot be empty");
                }
                let mut owners = Vec::with_capacity(task.owners.len());
                for raw_owner in task.owners {
                    let owner = normalize_handle(&raw_owner);
                    if owner.is_empty() || !roster_names.contains(owner.as_str()) {
                        bail!("overview task '{id}' references unknown owner '{raw_owner}'");
                    }
                    if !owners.contains(&owner) {
                        owners.push(owner);
                    }
                }
                let state = match task.state {
                    Some(raw_state) => {
                        let st = raw_state.trim().to_string();
                        if !VALID_OVERVIEW_TASK_STATES.contains(&st.as_str()) {
                            bail!(
                                "overview task '{id}' has invalid state '{raw_state}'; expected one of: {}",
                                VALID_OVERVIEW_TASK_STATES.join(", ")
                            );
                        }
                        Some(st)
                    }
                    None => None,
                };
                if let Some(ref p) = task.progress {
                    if p.done > p.total {
                        bail!(
                            "overview task '{id}' has invalid progress {}/{} (done exceeds total)",
                            p.done,
                            p.total
                        );
                    }
                }
                normalized_tasks.push(SwarmOverviewTask {
                    id,
                    title,
                    owners,
                    state,
                    progress: task.progress,
                    note: task
                        .note
                        .map(|n| n.trim().to_string())
                        .filter(|n| !n.is_empty()),
                });
            }

            let mut thread_ids = HashSet::new();
            let mut normalized_threads = Vec::with_capacity(input.threads.len());
            for thread in input.threads {
                let id = thread.id.trim().to_string();
                if id.is_empty() {
                    bail!("overview thread id cannot be empty");
                }
                if !thread_ids.insert(id.clone()) {
                    bail!("duplicate overview thread id '{id}'");
                }
                let title = thread.title.trim().to_string();
                if title.is_empty() {
                    bail!("overview thread '{id}' title cannot be empty");
                }
                let mut refs = Vec::with_capacity(thread.tasks.len());
                for raw_tid in thread.tasks {
                    let tid = raw_tid.trim().to_string();
                    if !task_ids.contains(&tid) {
                        bail!("overview thread '{id}' references unknown task '{raw_tid}'");
                    }
                    refs.push(tid);
                }
                normalized_threads.push(SwarmOverviewThread {
                    id,
                    title,
                    goal: thread
                        .goal
                        .map(|g| g.trim().to_string())
                        .filter(|g| !g.is_empty()),
                    tasks: refs,
                });
            }

            let next_revision = inst.overview.as_ref().map_or(1, |prev| prev.revision + 1);
            let published = PublishedSwarmOverview {
                overview: SwarmOverviewInput {
                    version: SWARM_OVERVIEW_VERSION,
                    goal,
                    tasks: normalized_tasks,
                    threads: normalized_threads,
                },
                revision: next_revision,
                source: "coordinator".to_string(),
                updated_at: now.clone(),
            };

            inst.overview = Some(published.clone());
            inst.plan.updated_at = now;
            inst.persist_overview()?;
            inst.persist_plan()?;
            (published, inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::OverviewPublished {
                swarm_id: swarm_id.to_string(),
                overview: published.clone(),
            },
        );

        Ok(published)
    }

    /// Return the latest published overview for `swarm_id`, if any.
    pub fn get_overview(&self, swarm_id: &str) -> Result<Option<PublishedSwarmOverview>> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        Ok(inst.overview.clone())
    }

    /// Return current host telemetry stats for `swarm_id`.
    pub fn get_host_stats(&self, swarm_id: &str) -> Result<SwarmHostStats> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        Ok(inst.host_stats.clone())
    }

    /// Record a tool event (and optional failure/error) in `host.json`.
    pub fn record_host_tool_event(
        &self,
        swarm_id: &str,
        failed: bool,
        error: Option<&str>,
    ) -> Result<SwarmHostStats> {
        self.update_host_stats(swarm_id, |stats| {
            stats.tool_events += 1;
            if failed {
                stats.tool_failures += 1;
            }
            if let Some(err) = error.map(str::trim).filter(|e| !e.is_empty()) {
                stats.errors.push(err.to_string());
            }
        })
    }

    /// Set host `busy` flag and persist `host.json`.
    pub fn set_host_busy(&self, swarm_id: &str, busy: bool) -> Result<SwarmHostStats> {
        self.update_host_stats(swarm_id, |stats| {
            stats.busy = busy;
        })
    }

    /// Mutate host stats atomically, persist `host.json`, and broadcast `HostStatsUpdated`.
    pub fn update_host_stats<F>(&self, swarm_id: &str, f: F) -> Result<SwarmHostStats>
    where
        F: FnOnce(&mut SwarmHostStats),
    {
        let (stats, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            f(&mut inst.host_stats);
            cap_host_errors(&mut inst.host_stats);
            inst.persist_host_stats()?;
            (inst.host_stats.clone(), inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::HostStatsUpdated {
                swarm_id: swarm_id.to_string(),
                host_stats: stats.clone(),
            },
        );

        Ok(stats)
    }

    /// Return any in-flight leased wakes recovered on startup from `checkpoint.json`.
    pub fn uncertain_deliveries(&self, swarm_id: &str) -> Result<Vec<SwarmWake>> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        Ok(inst.uncertain_deliveries.clone())
    }

    /// Zero-polling async wakeup for a swarm member.
    ///
    /// Resolves immediately if a matching message already exists after `since`, otherwise
    /// sleeps on the swarm's `tokio::sync::broadcast` channel until a matching message
    /// arrives or `timeout_ms` elapses (returning `Ok(vec![])` cleanly on timeout).
    pub async fn wait_for_mention(
        &self,
        swarm_id: &str,
        member_name: &str,
        since: u64,
        mentions_only: bool,
        timeout_ms: u64,
    ) -> Result<Vec<SwarmBoardMessage>> {
        let member = normalize_handle(member_name);
        if member.is_empty() {
            bail!("member_name cannot be empty");
        }

        // Subscribe BEFORE inspecting existing messages so no post can slip between check and await.
        let mut rx = {
            let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let rx = inst.subscribe();
            let unread = inst.messages_after(since);
            if unread
                .iter()
                .any(|m| message_matches_waiter(m, &member, mentions_only))
            {
                return Ok(unread.to_vec());
            }
            rx
        };

        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Ok(Vec::new());
            }
            match tokio::time::timeout(remaining, rx.recv()).await {
                Err(_) => return Ok(Vec::new()),
                Ok(Ok(SwarmBoardEvent::MessagePosted { message, .. })) => {
                    if message.seq > since
                        && message_matches_waiter(&message, &member, mentions_only)
                    {
                        return self.read_board(swarm_id, Some(since), None, None);
                    }
                }
                Ok(Ok(_)) => {
                    // Other board events (plan/member updates) do not wake message waiters.
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                    // Re-scan in-memory board in case a matching message arrived during lag.
                    let unread = self.read_board(swarm_id, Some(since), None, None)?;
                    if unread
                        .iter()
                        .any(|m| message_matches_waiter(m, &member, mentions_only))
                    {
                        return Ok(unread);
                    }
                }
                Ok(Err(broadcast::error::RecvError::Closed)) => {
                    return Ok(Vec::new());
                }
            }
        }
    }

    /// Update a swarm's goal, task list, and/or goal threads, persisting atomically to `plan.json`.
    pub fn update_plan(
        &self,
        swarm_id: &str,
        goal: Option<String>,
        tasks: Option<Vec<SwarmPlanTask>>,
        threads: Option<Vec<SwarmThread>>,
    ) -> Result<SwarmPlan> {
        let now = Utc::now().to_rfc3339();
        let (plan, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            if let Some(next_goal) = goal {
                let trimmed = next_goal.trim();
                if !trimmed.is_empty() {
                    inst.plan.goal = trimmed.to_string();
                }
            }
            if let Some(next_tasks) = tasks {
                inst.plan.tasks = next_tasks;
            }
            if let Some(next_threads) = threads {
                inst.plan.threads = next_threads;
            }
            inst.plan.updated_at = now;
            inst.persist_plan()?;
            (inst.plan.clone(), inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::PlanUpdated {
                swarm_id: swarm_id.to_string(),
                goal: plan.goal.clone(),
                tasks: plan.tasks.clone(),
                threads: plan.threads.clone(),
            },
        );

        Ok(plan)
    }

    /// Update a swarm's human-readable title, persisting atomically to `plan.json`.
    pub fn set_title(&self, swarm_id: &str, title: &str) -> Result<SwarmPlan> {
        let trimmed = title.trim();
        if trimmed.is_empty() {
            bail!("swarm title must not be empty");
        }
        if trimmed.chars().count() > 200 {
            bail!("swarm title must be at most 200 characters");
        }
        let now = Utc::now().to_rfc3339();
        let (plan, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            inst.plan.title = trimmed.to_string();
            inst.plan.updated_at = now;
            inst.persist_plan()?;
            (inst.plan.clone(), inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::PlanUpdated {
                swarm_id: swarm_id.to_string(),
                goal: plan.goal.clone(),
                tasks: plan.tasks.clone(),
                threads: plan.threads.clone(),
            },
        );

        Ok(plan)
    }

    /// Transition a swarm member's state (`working`, `waiting`, `blocked`, `stopped`, `done`, `killed`).
    pub fn update_member_state(
        &self,
        swarm_id: &str,
        name: &str,
        state: SwarmMemberState,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        let now = Utc::now().to_rfc3339();
        let (member, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let member = inst
                .plan
                .members
                .iter_mut()
                .find(|m| m.name == handle)
                .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
            member.state = state;
            match state {
                SwarmMemberState::Killed => {
                    member.mark_killed();
                    inst.pending.remove(&handle);
                    inst.leased.remove(&handle);
                }
                SwarmMemberState::Working => {
                    member.desired_state = MEMBER_STATE_RUNNING.to_string();
                    member.phase = MEMBER_STATE_RUNNING.to_string();
                    member.wake_mode = SwarmWakeMode::Working;
                }
                SwarmMemberState::Waiting => {
                    member.desired_state = MEMBER_STATE_RUNNING.to_string();
                    member.phase = MEMBER_STATE_RUNNING.to_string();
                    if member.wake_mode == SwarmWakeMode::Working {
                        member.wake_mode = SwarmWakeMode::Mentions;
                    }
                }
                SwarmMemberState::Blocked | SwarmMemberState::Stopped | SwarmMemberState::Done => {
                    member.desired_state = MEMBER_STATE_RUNNING.to_string();
                    member.phase = MEMBER_STATE_RUNNING.to_string();
                }
            }
            member.last_active_at = Some(now.clone());
            let updated = member.clone();
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (updated, inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberStateChanged {
                swarm_id: swarm_id.to_string(),
                name: handle,
                state,
            },
        );

        Ok(member)
    }

    /// Permanently mark a worker `killed` and remove any isolated worktree created for it.
    pub fn kill_worker(&self, swarm_id: &str, name: &str) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        if handle == "coordinator" {
            bail!("cannot kill the swarm coordinator");
        }
        let now = Utc::now().to_rfc3339();
        let (member, root_dir, worktrees_dir, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let root_dir = inst.plan.root_dir.clone();
            let worktrees_dir = inst.worktrees_dir();
            let member = inst
                .plan
                .members
                .iter_mut()
                .find(|m| m.name == handle)
                .ok_or_else(|| anyhow!("worker '@{handle}' not found in swarm '{swarm_id}'"))?;
            member.mark_killed();
            member.last_active_at = Some(now.clone());
            let updated = member.clone();
            inst.pending.remove(&handle);
            inst.leased.remove(&handle);
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (updated, root_dir, worktrees_dir, inst.tx.clone())
        };

        // Clean up any isolated worktree under worktrees_dir regardless of workspace_mode
        // so legacy Share-mode worktrees from older builds are also removed safely.
        if let Some(path) = member.worktree_path.as_deref() {
            cleanup_worker_workspace(&root_dir, &worktrees_dir, Path::new(path));
        }

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberKilled {
                swarm_id: swarm_id.to_string(),
                name: handle,
            },
        );

        Ok(member)
    }

    /// List all known swarms sorted newest-updated first.
    pub fn list_swarms(&self) -> Vec<SwarmSummary> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let mut summaries: Vec<SwarmSummary> = swarms.values().map(SwarmInstance::summary).collect();
        summaries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        summaries
    }

    /// Fetch the full snapshot for `swarm_id` (aligned with `SwarmBoardState`).
    pub fn get_swarm_snapshot(&self, swarm_id: &str) -> Result<SwarmSnapshot> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        Ok(inst.snapshot())
    }
}

// ---------------------------------------------------------------------------
// Disk Replay & Git Worktree Helpers
// ---------------------------------------------------------------------------

/// A killed writer can leave half a record, including half a UTF-8 code point.
/// Never allow the next append to run into that tail.
fn load_board_jsonl(path: &Path) -> Result<(Vec<SwarmBoardMessage>, bool)> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), true)),
        Err(e) => return Err(e.into()),
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut messages = Vec::new();
    let mut repair = false;
    while reader.read_until(b'\n', &mut line)? != 0 {
        repair = !line.ends_with(b"\n");
        if !line.iter().all(u8::is_ascii_whitespace) {
            match serde_json::from_slice::<SwarmBoardMessage>(&line) {
                Ok(msg) => messages.push(msg),
                Err(error) => log::warn!("ignoring invalid board record in {}: {error}", path.display()),
            }
        }
        line.clear();
    }
    messages.sort_by_key(|m| m.seq);
    Ok((messages, repair))
}

fn load_swarm_from_dir(dir: &Path) -> Result<SwarmInstance> {
    crate::store::transaction::run(&dir.join("board.lock"), Duration::from_secs(2), || {
        load_swarm_locked(dir)
    })
}

fn load_swarm_locked(dir: &Path) -> Result<SwarmInstance> {
    let plan_path = dir.join("plan.json");
    let mut plan: SwarmPlan = crate::store::read_json(&plan_path)?
        .ok_or_else(|| anyhow!("missing or empty {}", plan_path.display()))?;

    let checkpoint_path = dir.join("checkpoint.json");
    let board_path = dir.join("board.jsonl");
    let (mut messages, mut repair) = load_board_jsonl(&board_path)?;
    let mut instance = if checkpoint_path.exists() {
        let bytes = fs::read(&checkpoint_path)
            .with_context(|| format!("read {}", checkpoint_path.display()))?;
        let (restored, uncertain) = restore_checkpoint(&bytes)?;
        plan.members = restored.roster;
        let head = restored.board_head;
        let split = messages.partition_point(|m| m.seq <= head);
        let tail = messages.split_off(split);
        // A legacy checkpoint may be the only copy of a missing log prefix.
        // Restore that prefix durably before the first compact checkpoint.
        if !restored.messages.is_empty() && restored.messages != messages {
            messages = restored.messages;
            repair = true;
        }
        if messages.last().map_or(0, |m| m.seq) != head {
            bail!("board history missing through sequence {head} in {}", dir.display());
        }
        let mut inst = SwarmInstance::new(plan, messages, dir.to_path_buf());
        inst.pending = restored.pending;
        inst.next_lease = restored.next_lease;
        inst.active_channels = restored.active_channels;
        inst.archived_channels = restored.archived_channels;
        inst.uncertain_deliveries = uncertain;
        // Replay only posts durable before a crash but absent from the checkpoint.
        // Replaying older records could re-enqueue already delivered wakes.
        for msg in tail {
            inst.apply_message(msg);
        }
        inst
    } else {
        // Legacy directory fallback: members.json (if present) or plan.members + board.jsonl.
        let members_path = dir.join("members.json");
        if let Some(members) = crate::store::read_json::<Vec<SwarmMember>>(&members_path)? {
            plan.members = members;
        }
        for member in &mut plan.members {
            member.normalize_after_load();
        }
        let mut inst = SwarmInstance::new(plan, messages, dir.to_path_buf());
        for m in &inst.plan.members {
            if let Some(ref chs) = m.channels {
                for ch in chs {
                    let norm = normalize_channel(ch);
                    if !norm.is_empty() && norm != "*" {
                        inst.active_channels.insert(norm);
                    }
                }
            }
        }
        for msg in &inst.messages {
            if let Some(ref ch) = msg.channel {
                let norm = normalize_channel(ch);
                if !norm.is_empty() && norm != "*" {
                    inst.active_channels.insert(norm);
                }
            }
        }
        inst
    };

    if repair {
        instance.persist_board_atomic()?;
    } else {
        instance.board_bytes = fs::metadata(&board_path)?.len();
    }
    if let Some(overview) = crate::store::read_json::<PublishedSwarmOverview>(&dir.join("overview.json"))? {
        instance.overview = Some(overview);
    }
    if let Some(host_stats) = crate::store::read_json::<SwarmHostStats>(&dir.join("host.json"))? {
        instance.host_stats = host_stats;
    }

    Ok(instance)
}

fn summarize_slice(brief: &str) -> String {
    let first_line = brief.lines().next().unwrap_or(brief).trim();
    let max_chars = 96;
    let mut chars = first_line.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn is_git_repo(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
}

fn prepare_worker_workspace(
    swarm_id: &str,
    handle: &str,
    root_dir: &str,
    worktrees_dir: &Path,
    mode: SwarmWorkspaceMode,
) -> Result<Option<String>> {
    match mode {
        SwarmWorkspaceMode::Inherit | SwarmWorkspaceMode::Share => Ok(if root_dir.is_empty() {
            None
        } else {
            Some(root_dir.to_string())
        }),
        SwarmWorkspaceMode::Branch => {
            if root_dir.is_empty() {
                return Ok(None);
            }
            let repo = Path::new(root_dir);
            let target = worktrees_dir.join(handle);
            crate::store::ensure_dir(worktrees_dir.to_path_buf())?;

            if is_git_repo(repo) {
                if target.exists() {
                    let _ = Command::new("git")
                        .arg("-C")
                        .arg(repo)
                        .args(["worktree", "remove", "--force"])
                        .arg(&target)
                        .output();
                    let _ = fs::remove_dir_all(&target);
                }
                let short_id = &swarm_id[swarm_id.len().saturating_sub(8)..];
                let branch = format!("swarm/{short_id}/{handle}");
                let branch_attempt = Command::new("git")
                    .arg("-C")
                    .arg(repo)
                    .args(["worktree", "add", "-b", &branch])
                    .arg(&target)
                    .arg("HEAD")
                    .output();

                let created = match branch_attempt {
                    Ok(out) if out.status.success() => true,
                    _ => Command::new("git")
                        .arg("-C")
                        .arg(repo)
                        .args(["worktree", "add", "--detach"])
                        .arg(&target)
                        .arg("HEAD")
                        .output()
                        .map(|out| out.status.success())
                        .unwrap_or(false),
                };

                if created {
                    return Ok(Some(target.to_string_lossy().into_owned()));
                }
            }

            // Non-git workspace fallback: isolated directory inside the swarm's worktrees dir.
            crate::store::ensure_dir(target.clone())?;
            Ok(Some(target.to_string_lossy().into_owned()))
        }
    }
}

fn cleanup_worker_workspace(root_dir: &str, worktrees_dir: &Path, target: &Path) {
    // Safety guard: never remove anything outside this swarm's own worktrees directory.
    if !target.starts_with(worktrees_dir) {
        return;
    }
    if !root_dir.is_empty() {
        let repo = Path::new(root_dir);
        if is_git_repo(repo) {
            let _ = Command::new("git")
                .arg("-C")
                .arg(repo)
                .args(["worktree", "remove", "--force"])
                .arg(target)
                .output();
        }
    }
    if target.exists() {
        let _ = fs::remove_dir_all(target);
    }
}

// ---------------------------------------------------------------------------
// Desktop Tauri IPC Commands (`#[cfg(feature = "desktop")]`)
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
pub mod commands {
    use std::sync::Arc;

    use serde::de::DeserializeOwned;
    use serde_json::{json, Value};

    use super::{
        normalize_channel, PostMessageOptions, PublishedSwarmOverview, SwarmBoardMessage,
        SwarmHostStats, SwarmMachineTarget, SwarmManager, SwarmMember, SwarmMemberState,
        SwarmOverviewInput, SwarmPlan, SwarmPlanTask, SwarmSnapshot, SwarmSummary, SwarmThread,
        SwarmWorkspaceMode,
    };

    /// Route a swarm command through the attached local runtime's live [`crate::swarm_host::SwarmHost`]
    /// when available (so UI actions share state with MCP tools, spawn real child tabs, cancel turns on
    /// kill, and pump wakes), falling back to the desktop [`SwarmManager`] when detached.
    async fn run_or_fallback<T, F>(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        operation: &'static str,
        params: Value,
        fallback: F,
    ) -> Result<T, String>
    where
        T: DeserializeOwned + Send + 'static,
        F: FnOnce(Arc<SwarmManager>) -> anyhow::Result<T> + Send + 'static,
    {
        let sessions = app_state.sessions().ok();
        let mgr = manager.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(sessions) = sessions {
                return sessions.swarm(operation, params).map_err(|e| format!("{e:#}"));
            }
            fallback(mgr).map_err(|e| format!("{e:#}"))
        })
        .await
        .map_err(|e| format!("{e:#}"))?
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn swarm_create(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        title: String,
        goal: String,
        root_dir: String,
        coordinator_model: Option<String>,
        session_id: Option<String>,
        tab_id: Option<String>,
    ) -> Result<SwarmSnapshot, String> {
        let params = json!({
            "title": title,
            "goal": goal,
            "rootDir": root_dir,
            "coordinatorModel": coordinator_model,
            "sessionId": session_id,
            "tabId": tab_id,
        });
        run_or_fallback(app_state, manager, "create", params, move |mgr| {
            let sid = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let tid = tab_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
            match (sid, tid) {
                (Some(s), Some(t)) => {
                    mgr.register_or_get_coordinator(s, t, root_dir, title, goal, coordinator_model)
                }
                _ => mgr.create_swarm_with_options(
                    title,
                    goal,
                    root_dir,
                    coordinator_model,
                    session_id,
                    tab_id,
                ),
            }
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_list(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
    ) -> Result<Vec<SwarmSummary>, String> {
        run_or_fallback(app_state, manager, "list", json!({}), move |mgr| {
            Ok(mgr.list_swarms())
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_get_snapshot(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
    ) -> Result<SwarmSnapshot, String> {
        let params = json!({ "swarmId": swarm_id });
        run_or_fallback(app_state, manager, "getSnapshot", params, move |mgr| {
            mgr.get_swarm_snapshot(&swarm_id)
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_get(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
    ) -> Result<SwarmSnapshot, String> {
        let params = json!({ "swarmId": swarm_id });
        run_or_fallback(app_state, manager, "get", params, move |mgr| {
            mgr.get_swarm_snapshot(&swarm_id)
        })
        .await
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn swarm_add_worker(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        name: String,
        role: Option<String>,
        model: Option<String>,
        workspace_mode: Option<SwarmWorkspaceMode>,
        brief: String,
        machine_target: Option<SwarmMachineTarget>,
        owned_slice: Option<String>,
        thread_id: Option<String>,
        session_id: Option<String>,
        tab_id: Option<String>,
    ) -> Result<SwarmMember, String> {
        let params = json!({
            "swarmId": swarm_id,
            "name": name,
            "role": role,
            "model": model,
            "workspaceMode": workspace_mode,
            "brief": brief,
            "machineTarget": machine_target,
            "ownedSlice": owned_slice,
            "threadId": thread_id,
            "sessionId": session_id,
            "tabId": tab_id,
        });
        run_or_fallback(app_state, manager, "addWorker", params, move |mgr| {
            let mut member = mgr.add_worker_with_options(
                &swarm_id,
                name,
                role.unwrap_or_default(),
                model.unwrap_or_default(),
                workspace_mode.unwrap_or_default(),
                brief,
                machine_target,
                owned_slice,
                thread_id,
            )?;
            if let (Some(sid), Some(tid)) = (
                session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
                tab_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            ) {
                member = mgr.bind_member_tab(&swarm_id, &member.name, sid, tid)?;
            }
            Ok(member)
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_switch_model(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        name: String,
        model: Option<String>,
    ) -> Result<SwarmMember, String> {
        let params = json!({
            "swarmId": swarm_id,
            "name": name,
            "model": model,
        });
        run_or_fallback(app_state, manager, "switchModel", params, move |mgr| {
            mgr.switch_model(&swarm_id, &name, model)
        })
        .await
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn swarm_post_message(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        author: String,
        text: String,
        thread_id: Option<String>,
        reply_to_seq: Option<u64>,
        tags: Option<Vec<String>>,
        channel: Option<String>,
    ) -> Result<SwarmBoardMessage, String> {
        let params = json!({
            "swarmId": swarm_id,
            "author": author,
            "text": text,
            "threadId": thread_id,
            "replyToSeq": reply_to_seq,
            "tags": tags,
            "channel": channel,
        });
        run_or_fallback(app_state, manager, "postMessage", params, move |mgr| {
            mgr.post_message_with_options(
                &swarm_id,
                author,
                text,
                PostMessageOptions {
                    thread_id,
                    reply_to_seq,
                    tags: tags.unwrap_or_default(),
                    channel,
                    is_control: false,
                },
            )
        })
        .await
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn swarm_read_board(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        since: Option<u64>,
        limit: Option<usize>,
        seqs: Option<Vec<u64>>,
        member: Option<String>,
        channel: Option<String>,
    ) -> Result<Vec<SwarmBoardMessage>, String> {
        let params = json!({
            "swarmId": swarm_id,
            "since": since,
            "limit": limit,
            "seqs": seqs,
            "member": member,
            "channel": channel,
        });
        run_or_fallback(app_state, manager, "readBoard", params, move |mgr| {
            let mut messages = match (
                member.as_deref().map(str::trim).filter(|s| !s.is_empty()),
                seqs.as_deref(),
            ) {
                (Some(m), None) => mgr
                    .read_for_member(&swarm_id, m, since.unwrap_or(0), limit)?
                    .messages,
                _ => mgr.read_board(&swarm_id, since, limit, seqs.as_deref())?,
            };
            if let Some(ch) = channel
                .as_deref()
                .map(normalize_channel)
                .filter(|c| !c.is_empty())
            {
                messages.retain(|msg| {
                    msg.channel
                        .as_deref()
                        .map(normalize_channel)
                        .as_deref()
                        == Some(ch.as_str())
                });
            }
            Ok(messages)
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_mark_read(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        up_to_seq: Option<u64>,
        member: Option<String>,
    ) -> Result<u64, String> {
        let params = json!({
            "swarmId": swarm_id,
            "upToSeq": up_to_seq,
            "member": member,
        });
        run_or_fallback(app_state, manager, "markRead", params, move |mgr| {
            mgr.mark_read(&swarm_id, up_to_seq, member.as_deref())
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_update_plan(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        goal: Option<String>,
        tasks: Option<Vec<SwarmPlanTask>>,
        threads: Option<Vec<SwarmThread>>,
    ) -> Result<SwarmPlan, String> {
        let params = json!({
            "swarmId": swarm_id,
            "goal": goal,
            "tasks": tasks,
            "threads": threads,
        });
        run_or_fallback(app_state, manager, "updatePlan", params, move |mgr| {
            mgr.update_plan(&swarm_id, goal, tasks, threads)
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_update_member_state(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        name: String,
        state: SwarmMemberState,
    ) -> Result<SwarmMember, String> {
        let params = json!({
            "swarmId": swarm_id,
            "name": name,
            "state": state,
        });
        run_or_fallback(app_state, manager, "updateMemberState", params, move |mgr| {
            mgr.update_member_state(&swarm_id, &name, state)
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_kill_worker(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        name: String,
    ) -> Result<SwarmMember, String> {
        let params = json!({
            "swarmId": swarm_id,
            "name": name,
        });
        run_or_fallback(app_state, manager, "killWorker", params, move |mgr| {
            mgr.kill_worker(&swarm_id, &name)
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_publish_overview(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        overview: SwarmOverviewInput,
    ) -> Result<PublishedSwarmOverview, String> {
        let params = json!({
            "swarmId": swarm_id,
            "overview": overview,
        });
        run_or_fallback(app_state, manager, "publishOverview", params, move |mgr| {
            mgr.publish_overview(&swarm_id, overview)
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_get_overview(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
    ) -> Result<Option<PublishedSwarmOverview>, String> {
        let params = json!({ "swarmId": swarm_id });
        run_or_fallback(app_state, manager, "getOverview", params, move |mgr| {
            mgr.get_overview(&swarm_id)
        })
        .await
    }

    #[tauri::command]
    pub async fn swarm_host_stats(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
    ) -> Result<SwarmHostStats, String> {
        let params = json!({ "swarmId": swarm_id });
        run_or_fallback(app_state, manager, "hostStats", params, move |mgr| {
            mgr.get_host_stats(&swarm_id)
        })
        .await
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn test_member(name: &str, wake_mode: SwarmWakeMode, wait_since: u64) -> SwarmMember {
        SwarmMember {
            id: format!("m-{name}"),
            name: name.to_string(),
            role: "Worker".to_string(),
            model: String::new(),
            desired_model: String::new(),
            applied_model: String::new(),
            state: SwarmMemberState::Waiting,
            wake_mode,
            wait_since,
            last_read_seq: 0,
            last_nudged_seq: 0,
            last_park_blocked_seq: 0,
            desired_state: MEMBER_STATE_RUNNING.to_string(),
            phase: MEMBER_STATE_RUNNING.to_string(),
            channels: None,
            session_id: None,
            tab_id: None,
            owned_slice: String::new(),
            workspace_mode: SwarmWorkspaceMode::Inherit,
            worktree_path: None,
            machine_target: SwarmMachineTarget::default(),
            last_active_at: None,
            active_thread_id: None,
            last_post_seq: 0,
            brief: None,
        }
    }

    fn test_msg(seq: u64, sender: &str, text: &str) -> SwarmBoardMessage {
        SwarmBoardMessage {
            seq,
            sender: sender.to_string(),
            text: text.to_string(),
            created_at: "2026-12-04T00:00:00Z".to_string(),
            thread_id: None,
            mentions: extract_mentions(text),
            reply_to_seq: None,
            is_done: parse_done_marker(text),
            tags: Vec::new(),
            channel: None,
            is_control: false,
        }
    }

    #[test]
    fn extract_mentions_handles_handles_punctuation_and_ignores_emails() {
        assert_eq!(
            extract_mentions("@coordinator please ping @p3-rpc and @ALL (cc @verifier_1)."),
            vec!["coordinator", "p3-rpc", "all", "verifier_1"]
        );
        // Deduplicates preserving first appearance order.
        assert_eq!(
            extract_mentions("@worker-1 check with @worker-2 then @WORKER-1"),
            vec!["worker-1", "worker-2"]
        );
        // Email addresses & Unicode word prefixes must NOT be parsed as mentions.
        assert_eq!(
            extract_mentions("Contact dev@example.com or ops+alerts@corp.io about @worker-1"),
            vec!["worker-1"]
        );
        assert!(extract_mentions("Send mail to user.name@domain.org").is_empty());
        assert!(extract_mentions("foo@worker café@worker 日本語@worker user_1@worker").is_empty());
        assert!(extract_mentions("@workeré should not match worker").is_empty());

        assert!(parse_done_marker("@coordinator [done] Finished backend"));
        assert!(parse_done_marker("[DONE]"));
        assert!(!parse_done_marker("Not [done]yet"));
    }

    #[test]
    fn concerned_by_enforces_unicode_boundaries_prefix_channels_and_control() {
        let mut active = HashSet::new();
        active.insert("ops".to_string());
        active.insert("backend".to_string());

        let worker = test_member("worker", SwarmWakeMode::Mentions, 0);
        let worker_1 = test_member("worker-1", SwarmWakeMode::Mentions, 0);
        let worker_2 = test_member("worker-2", SwarmWakeMode::Mentions, 0);
        let worker_0 = test_member("worker-0", SwarmWakeMode::Mentions, 0);
        let worker_01 = test_member("worker-01", SwarmWakeMode::Mentions, 0);

        // Exact case-insensitive match with boundaries
        assert!(concerned_by(&worker, &test_msg(1, "coordinator", "hey @WORKER!"), &active));
        assert!(concerned_by(&worker, &test_msg(1, "coordinator", "(@worker)"), &active));
        // Must NOT match inside foo@worker, café@worker, @worker-1, @workeré
        assert!(!concerned_by(&worker, &test_msg(1, "coordinator", "foo@worker"), &active));
        assert!(!concerned_by(&worker, &test_msg(1, "coordinator", "café@worker"), &active));
        assert!(!concerned_by(&worker, &test_msg(1, "coordinator", "@worker-1"), &active));
        assert!(!concerned_by(&worker, &test_msg(1, "coordinator", "@workeré"), &active));

        // @<prefix> wakes worker-1 and worker-2 (N >= 1, no leading zero), NOT worker-0 or worker-01
        let prefix_msg = test_msg(2, "coordinator", "@worker sync up");
        assert!(concerned_by(&worker_1, &prefix_msg, &active));
        assert!(concerned_by(&worker_2, &prefix_msg, &active));
        assert!(!concerned_by(&worker_0, &prefix_msg, &active));
        assert!(!concerned_by(&worker_01, &prefix_msg, &active));

        // @all wakes live parked members, @all-hands does not
        assert!(concerned_by(&worker_1, &test_msg(3, "coordinator", "@all freeze"), &active));
        assert!(!concerned_by(&worker_1, &test_msg(3, "coordinator", "@all-hands freeze"), &active));

        // @#<channel> matching: active + subscribed or wildcard "*"
        let mut ops_sub = test_member("sre", SwarmWakeMode::Mentions, 0);
        ops_sub.channels = Some(vec!["ops".to_string()]);
        let mut wildcard_sub = test_member("watcher", SwarmWakeMode::Mentions, 0);
        wildcard_sub.channels = Some(vec!["*".to_string()]);
        let mut dev_sub = test_member("dev", SwarmWakeMode::Mentions, 0);
        dev_sub.channels = Some(vec!["backend".to_string()]);

        let ops_ping = test_msg(4, "coordinator", "check alert @#ops");
        assert!(concerned_by(&ops_sub, &ops_ping, &active));
        assert!(concerned_by(&wildcard_sub, &ops_ping, &active));
        assert!(!concerned_by(&dev_sub, &ops_ping, &active));
        assert!(!concerned_by(&worker, &ops_ping, &active));
        // Boundary check on @#ops
        assert!(!concerned_by(&ops_sub, &test_msg(4, "coordinator", "foo@#ops"), &active));
        // Inactive channel must NOT wake even wildcard "*"
        let ghost_ping = test_msg(5, "coordinator", "ping @#ghost");
        assert!(!concerned_by(&wildcard_sub, &ghost_ping, &active));

        // Anything mode sees main and subscribed active channels, NOT unsubscribed or inactive
        let mut ops_any = test_member("sre-any", SwarmWakeMode::Anything, 0);
        ops_any.channels = Some(vec!["ops".to_string()]);
        let mut msg_in_ops = test_msg(6, "coordinator", "deploying");
        msg_in_ops.channel = Some("ops".to_string());
        let mut msg_in_backend = test_msg(7, "coordinator", "pr merged");
        msg_in_backend.channel = Some("backend".to_string());
        assert!(concerned_by(&ops_any, &msg_in_ops, &active));
        assert!(!concerned_by(&ops_any, &msg_in_backend, &active));

        // Control messages and seq <= wait_since are always ignored
        let mut ctrl = test_msg(8, "coordinator", "@all @worker-1 @#ops control notice");
        ctrl.is_control = true;
        assert!(!concerned_by(&worker_1, &ctrl, &active));
        assert!(!concerned_by(&ops_any, &ctrl, &active));

        let parked_at_5 = test_member("worker-1", SwarmWakeMode::Mentions, 5);
        assert!(!concerned_by(&parked_at_5, &test_msg(5, "coordinator", "@worker-1 old"), &active));
        assert!(concerned_by(&parked_at_5, &test_msg(6, "coordinator", "@worker-1 new"), &active));
    }

    #[test]
    fn no_hardcoded_default_models_and_worker_inherits_coordinator_model() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();

        // Coordinator created without explicit model must have empty model (never hardcoded Opus).
        let bare = mgr.create_swarm("Bare Swarm", "No hardcoded model", "").unwrap();
        assert_eq!(bare.workers[0].model, "");
        assert_eq!(bare.workers[0].desired_model, "");
        assert_eq!(bare.workers[0].applied_model, "");

        let bare_worker = mgr
            .add_worker(
                &bare.swarm_id,
                "w1",
                "Worker",
                "",
                SwarmWorkspaceMode::Inherit,
                "Work without hardcoded model",
                None,
            )
            .unwrap();
        assert_eq!(bare_worker.model, "");
        assert_eq!(bare_worker.desired_model, "");

        // Coordinator with explicit model -> worker with empty model inherits coordinator's model.
        let custom = mgr
            .create_swarm_with_options(
                "Custom Model Swarm",
                "Verify model inheritance",
                "",
                Some("custom-coord-model-v2".into()),
                Some("sess-1".into()),
                Some("tab-1".into()),
            )
            .unwrap();
        assert_eq!(custom.workers[0].effective_model(), "custom-coord-model-v2");
        assert_eq!(custom.workers[0].model, "custom-coord-model-v2");

        let inherited = mgr
            .add_worker(
                &custom.swarm_id,
                "w2",
                "Worker",
                "",
                SwarmWorkspaceMode::Inherit,
                "Inherit coordinator model",
                None,
            )
            .unwrap();
        assert_eq!(inherited.desired_model, "custom-coord-model-v2");
        assert_eq!(inherited.model, "custom-coord-model-v2");

        // applied_model takes precedence over desired_model in effective_model() and model.
        let applied = mgr
            .set_applied_model(&custom.swarm_id, "w2", "runtime-confirmed-model")
            .unwrap();
        assert_eq!(applied.desired_model, "custom-coord-model-v2");
        assert_eq!(applied.applied_model, "runtime-confirmed-model");
        assert_eq!(applied.effective_model(), "runtime-confirmed-model");
        assert_eq!(applied.model, "runtime-confirmed-model");

        // switch_model updates desired_model, clears applied_model, and syncs model.
        let switched = mgr
            .switch_model(&custom.swarm_id, "w2", Some("next-model".into()))
            .unwrap();
        assert_eq!(switched.desired_model, "next-model");
        assert_eq!(switched.applied_model, "");
        assert_eq!(switched.model, "next-model");
    }

    #[test]
    fn post_before_park_race_and_author_fast_forward() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Race Swarm", "Test post-before-park", "").unwrap();

        mgr.add_worker(
            &swarm.swarm_id,
            "worker-1",
            "Worker",
            "model-a",
            SwarmWorkspaceMode::Inherit,
            "Initial brief",
            None,
        )
        .unwrap(); // seq 1 (@worker-1 brief)

        // Worker reads board (last_read_seq advances to 1) while still Working.
        let read1 = mgr
            .read_for_member(&swarm.swarm_id, "worker-1", 0, None)
            .unwrap();
        assert_eq!(read1.head, 1);
        assert_eq!(read1.messages.len(), 1);

        // Concurrent post arrives BEFORE worker-1 calls park!
        let msg2 = mgr
            .post_message(&swarm.swarm_id, "coordinator", "@worker-1 urgent follow-up")
            .unwrap();
        assert_eq!(msg2.seq, 2);

        // Coordinator fast-forwarded its own cursors on post, so it never wakes on its own post.
        let snap = mgr.get_swarm_snapshot(&swarm.swarm_id).unwrap();
        let coord = snap.workers.iter().find(|w| w.name == "coordinator").unwrap();
        assert_eq!(coord.last_read_seq, 2);
        assert_eq!(coord.wait_since, 2);

        // Now worker-1 parks at since=1 -> park MUST re-scan and immediately queue wake through 2!
        mgr.park(&swarm.swarm_id, "worker-1", 1, SwarmWakeMode::Mentions)
            .unwrap();
        let wake = mgr
            .take_wake_if(&swarm.swarm_id, |_| true)
            .expect("concurrent post before park must be immediately leased");
        assert_eq!(wake.member, "worker-1");
        assert_eq!(wake.through, 2);
        assert_eq!(wake.lease, 1);
    }

    #[test]
    fn wake_queue_lease_ack_requeue_sorted_order_and_unread_wake_enforcement() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Queue Swarm", "Test wake queue invariants", "").unwrap();

        mgr.add_worker(
            &swarm.swarm_id,
            "zeta",
            "Worker",
            "m1",
            SwarmWorkspaceMode::Inherit,
            "Zeta slice",
            None,
        )
        .unwrap(); // seq 1
        mgr.add_worker(
            &swarm.swarm_id,
            "alpha",
            "Worker",
            "m1",
            SwarmWorkspaceMode::Inherit,
            "Alpha slice",
            None,
        )
        .unwrap(); // seq 2
        mgr.bind_member_tab(&swarm.swarm_id, "alpha", "sess-a", "tab-a")
            .unwrap();

        // Both read up to head=2 and park.
        mgr.read_for_member(&swarm.swarm_id, "zeta", 0, None).unwrap();
        mgr.read_for_member(&swarm.swarm_id, "alpha", 0, None).unwrap();
        mgr.park(&swarm.swarm_id, "zeta", 2, SwarmWakeMode::Mentions)
            .unwrap();
        mgr.park(&swarm.swarm_id, "alpha", 2, SwarmWakeMode::Mentions)
            .unwrap();

        // Post two messages mentioning @all -> wakes coalesce through seq 4.
        mgr.post_message(&swarm.swarm_id, "coordinator", "@all step 1")
            .unwrap(); // seq 3
        mgr.post_message(&swarm.swarm_id, "coordinator", "@all step 2")
            .unwrap(); // seq 4

        // Deterministic sorted order: alpha before zeta!
        let w1 = mgr.take_wake_if(&swarm.swarm_id, |_| true).unwrap();
        assert_eq!(w1.member, "alpha");
        assert_eq!(w1.session_id.as_deref(), Some("sess-a"));
        assert_eq!(w1.tab_id.as_deref(), Some("tab-a"));
        assert_eq!(w1.through, 4);
        assert_eq!(w1.lease, 1);

        // Cannot park alpha while delivery lease is active.
        assert!(mgr
            .park(&swarm.swarm_id, "alpha", 2, SwarmWakeMode::Mentions)
            .is_err());

        // Wrong lease is rejected without clearing active lease.
        let mut bad_lease = w1.clone();
        bad_lease.lease = 999;
        assert!(mgr.ack_wake(&swarm.swarm_id, &bad_lease, true).is_err());

        // Rejecting delivery re-queues alpha without advancing cursors; next lease is monotonic.
        mgr.ack_wake(&swarm.swarm_id, &w1, false).unwrap();
        let w2 = mgr.take_wake_if(&swarm.swarm_id, |_| true).unwrap();
        assert_eq!(w2.member, "alpha");
        assert_eq!(w2.through, 4);
        assert_eq!(w2.lease, 2);

        // Accepting delivery advances last_nudged_seq to 4 and transitions alpha to Working.
        mgr.ack_wake(&swarm.swarm_id, &w2, true).unwrap();

        // Attempting to park before calling read_for_member MUST fail with exact error!
        let park_err = mgr
            .park(&swarm.swarm_id, "alpha", 2, SwarmWakeMode::Mentions)
            .unwrap_err();
        assert!(
            format!("{park_err:#}").contains(ERR_READ_REQUIRED_BEFORE_PARK),
            "unexpected park error: {park_err:#}"
        );
        let snap_after_block = mgr.get_swarm_snapshot(&swarm.swarm_id).unwrap();
        let alpha = snap_after_block
            .workers
            .iter()
            .find(|w| w.name == "alpha")
            .unwrap();
        assert_eq!(alpha.last_park_blocked_seq, 4);

        // Ending alpha's turn without reading its delivered wake halts/kills alpha and records error!
        let halted = mgr
            .on_turn_completed(&swarm.swarm_id, "alpha", None)
            .unwrap();
        assert_eq!(halted.state, SwarmMemberState::Killed);
        assert!(!halted.is_live());
        let stats = mgr.get_host_stats(&swarm.swarm_id).unwrap();
        assert!(stats
            .errors
            .iter()
            .any(|e| e == ERR_TURN_ENDED_WITHOUT_READ));

        // Meanwhile zeta's wake can be leased, accepted, read, and auto-parked cleanly on turn completion.
        let wz = mgr.take_wake_if(&swarm.swarm_id, |_| true).unwrap();
        assert_eq!(wz.member, "zeta");
        assert_eq!(wz.lease, 3);
        mgr.ack_wake(&swarm.swarm_id, &wz, true).unwrap();
        mgr.read_for_member(&swarm.swarm_id, "zeta", 2, None).unwrap();
        let auto_parked = mgr.on_turn_completed(&swarm.swarm_id, "zeta", None).unwrap();
        assert!(auto_parked.is_live());
        assert_eq!(auto_parked.wake_mode, SwarmWakeMode::Mentions);
        assert_eq!(auto_parked.wait_since, 4);
        assert_eq!(auto_parked.state, SwarmMemberState::Waiting);
    }

    #[test]
    fn publish_overview_accepts_the_needs_you_task_state() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Overview Swarm", "Test overview", "").unwrap();
        let input = SwarmOverviewInput {
            version: 1,
            goal: None,
            tasks: vec![SwarmOverviewTask {
                id: "t1".into(),
                title: "Pick a release date".into(),
                owners: vec![],
                state: Some("needs_you".into()),
                progress: None,
                note: Some("Waiting on your decision".into()),
            }],
            threads: vec![],
        };
        let published = mgr.publish_overview(&swarm.swarm_id, input).unwrap();
        assert_eq!(
            published.overview.tasks[0].state.as_deref(),
            Some("needs_you")
        );

        // The wire value is exact: other spellings are still rejected.
        for bad in ["needs-you", "needsYou", "needs you"] {
            let mut wrong = published.overview.clone();
            wrong.tasks[0].state = Some(bad.into());
            assert!(mgr.publish_overview(&swarm.swarm_id, wrong).is_err(), "{bad}");
        }
    }

    #[test]
    fn publish_overview_validates_and_preserves_prior_on_rejection() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Overview Swarm", "Test overview", "").unwrap();
        mgr.add_worker(
            &swarm.swarm_id,
            "backend",
            "Rust",
            "model-x",
            SwarmWorkspaceMode::Inherit,
            "Build core",
            None,
        )
        .unwrap();

        let valid_v1 = SwarmOverviewInput {
            version: 1,
            goal: Some(SwarmOverviewGoal {
                title: "Ship V2".into(),
                line: Some("Core parity".into()),
            }),
            tasks: vec![SwarmOverviewTask {
                id: "t1".into(),
                title: "Implement queue".into(),
                owners: vec!["backend".into()],
                state: Some("active".into()),
                progress: Some(SwarmOverviewProgress { done: 2, total: 5 }),
                note: Some("On track".into()),
            }],
            threads: vec![SwarmOverviewThread {
                id: "th1".into(),
                title: "Backend".into(),
                goal: Some("Finish core".into()),
                tasks: vec!["t1".into()],
            }],
        };

        let pub1 = mgr.publish_overview(&swarm.swarm_id, valid_v1).unwrap();
        assert_eq!(pub1.revision, 1);
        assert_eq!(pub1.source, "coordinator");
        assert!(tmp
            .path()
            .join("swarms")
            .join(&swarm.swarm_id)
            .join("overview.json")
            .exists());

        // Invalid version rejected
        let mut bad_ver = pub1.overview.clone();
        bad_ver.version = 2;
        assert!(mgr.publish_overview(&swarm.swarm_id, bad_ver).is_err());

        // Unknown owner rejected
        let mut bad_owner = pub1.overview.clone();
        bad_owner.tasks[0].owners = vec!["nonexistent".into()];
        assert!(mgr.publish_overview(&swarm.swarm_id, bad_owner).is_err());

        // Invalid state rejected
        let mut bad_state = pub1.overview.clone();
        bad_state.tasks[0].state = Some("bogus".into());
        assert!(mgr.publish_overview(&swarm.swarm_id, bad_state).is_err());

        // Unknown thread task ID rejected
        let mut bad_thread = pub1.overview.clone();
        bad_thread.threads[0].tasks = vec!["t-missing".into()];
        assert!(mgr.publish_overview(&swarm.swarm_id, bad_thread).is_err());

        // Prior overview on disk and in memory must be untouched (still revision 1)!
        let current = mgr.get_overview(&swarm.swarm_id).unwrap().unwrap();
        assert_eq!(current, pub1);
        let snap = mgr.get_swarm_snapshot(&swarm.swarm_id).unwrap();
        assert_eq!(snap.overview.as_ref(), Some(&pub1));

        // Second valid publish bumps revision monotonically to 2.
        let mut valid_v2 = pub1.overview.clone();
        valid_v2.tasks[0].state = Some("done".into());
        valid_v2.tasks[0].progress = Some(SwarmOverviewProgress { done: 5, total: 5 });
        let pub2 = mgr.publish_overview(&swarm.swarm_id, valid_v2).unwrap();
        assert_eq!(pub2.revision, 2);
    }

    #[test]
    fn crash_restore_returns_in_flight_leases_as_uncertain_deliveries_without_resending() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("swarms");
        let mgr = SwarmManager::with_root(root.clone()).unwrap();
        let swarm = mgr
            .create_swarm_with_options(
                "Crash Swarm",
                "Test atomic checkpoint recovery",
                "",
                Some("coord-model".into()),
                Some("s-coord".into()),
                Some("t-coord".into()),
            )
            .unwrap();

        mgr.add_worker(
            &swarm.swarm_id,
            "alice",
            "Worker",
            "",
            SwarmWorkspaceMode::Inherit,
            "Alice brief",
            None,
        )
        .unwrap(); // seq 1
        mgr.add_worker(
            &swarm.swarm_id,
            "bob",
            "Worker",
            "",
            SwarmWorkspaceMode::Inherit,
            "Bob brief",
            None,
        )
        .unwrap(); // seq 2

        mgr.set_member_channels(&swarm.swarm_id, "alice", Some(vec!["ops".into()]))
            .unwrap();
        mgr.read_for_member(&swarm.swarm_id, "alice", 0, None).unwrap();
        mgr.read_for_member(&swarm.swarm_id, "bob", 0, None).unwrap();
        mgr.park(&swarm.swarm_id, "alice", 2, SwarmWakeMode::Mentions)
            .unwrap();
        mgr.park(&swarm.swarm_id, "bob", 2, SwarmWakeMode::Mentions)
            .unwrap();

        // Trigger wakes for both alice and bob
        mgr.post_message(&swarm.swarm_id, "coordinator", "@all crash test")
            .unwrap(); // seq 3

        // Lease alice's wake (in-flight), leave bob's wake pending, then simulate crash before ack!
        let leased_alice = mgr.take_wake_if(&swarm.swarm_id, |_| true).unwrap();
        assert_eq!(leased_alice.member, "alice");
        assert_eq!(leased_alice.lease, 1);

        let cp_path = root.join(&swarm.swarm_id).join("checkpoint.json");
        let cp_bytes = fs::read(&cp_path).unwrap();
        let (restored, uncertain) = restore_checkpoint(&cp_bytes).unwrap();
        assert_eq!(uncertain, vec![leased_alice.clone()]);
        assert!(
            !restored.pending.contains_key("alice"),
            "in-flight leased wake must NOT be auto-requeued"
        );
        assert_eq!(restored.pending.get("bob"), Some(&3));
        assert_eq!(restored.subscriptions.get("alice"), Some(&vec!["ops".to_string()]));
        assert!(restored.next_lease > leased_alice.lease);

        // Reload full SwarmManager from disk and verify uncertain deliveries and non-resending.
        let reloaded = SwarmManager::with_root(root).unwrap();
        assert_eq!(
            reloaded.uncertain_deliveries(&swarm.swarm_id).unwrap(),
            vec![leased_alice]
        );
        // Only bob's pending wake should be leased on restart; alice is NOT auto-resent!
        let next = reloaded.take_wake_if(&swarm.swarm_id, |_| true).unwrap();
        assert_eq!(next.member, "bob");
        assert!(next.lease >= 2);
        assert!(reloaded.take_wake_if(&swarm.swarm_id, |_| true).is_none());
    }

    #[test]
    fn register_or_get_coordinator_is_idempotent_and_tab_lookup_works() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();

        let first = mgr
            .register_or_get_coordinator(
                "sess-1",
                "tab-1",
                "/repo",
                "Swarm One",
                "Ship feature",
                Some("tab-model-v1".into()),
            )
            .unwrap();
        let second = mgr
            .register_or_get_coordinator(
                "sess-1",
                "tab-1",
                "/repo",
                "Swarm One Again",
                "Different goal",
                Some("tab-model-v2".into()),
            )
            .unwrap();
        assert_eq!(first.swarm_id, second.swarm_id);
        assert_eq!(mgr.list_swarms().len(), 1);
        assert_eq!(
            mgr.lookup_member_by_tab("sess-1", "tab-1"),
            Some((first.swarm_id.clone(), "coordinator".to_string()))
        );
    }

    #[test]
    fn coordinator_turn_error_keeps_the_tab_bound_to_the_same_swarm() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let first = mgr
            .register_or_get_coordinator("sess-1", "tab-1", "/repo", "Swarm", "Goal", None)
            .unwrap();

        let after = mgr
            .on_turn_completed(&first.swarm_id, "coordinator", Some("x"))
            .unwrap();
        assert!(after.is_live());
        assert_eq!(after.state, SwarmMemberState::Waiting);
        assert!(mgr
            .get_host_stats(&first.swarm_id)
            .unwrap()
            .errors
            .iter()
            .any(|e| e == "x"));
        assert_eq!(
            mgr.lookup_member_by_tab("sess-1", "tab-1"),
            Some((first.swarm_id.clone(), "coordinator".to_string()))
        );

        // The next manage_swarm call for the same tab reuses the swarm.
        let again = mgr
            .register_or_get_coordinator("sess-1", "tab-1", "/repo", "Swarm", "Goal", None)
            .unwrap();
        assert_eq!(again.swarm_id, first.swarm_id);
        assert_eq!(mgr.list_swarms().len(), 1);
    }

    #[test]
    fn coordinator_turn_ending_with_unread_nudge_is_parked_not_killed() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let first = mgr
            .register_or_get_coordinator("sess-1", "tab-1", "/repo", "Swarm", "Goal", None)
            .unwrap();
        {
            let mut swarms = mgr.swarms.write().unwrap();
            let inst = swarms.get_mut(&first.swarm_id).unwrap();
            let coord = inst
                .plan
                .members
                .iter_mut()
                .find(|m| m.name == "coordinator")
                .unwrap();
            coord.wake_mode = SwarmWakeMode::Working;
            coord.wait_since = 0;
            coord.last_read_seq = 0;
            coord.last_nudged_seq = 3;
        }

        let after = mgr
            .on_turn_completed(&first.swarm_id, "coordinator", None)
            .unwrap();
        assert!(after.is_live());
        assert_eq!(after.state, SwarmMemberState::Waiting);
        assert_eq!(after.wake_mode, SwarmWakeMode::Mentions);
        // The wake prompt carries only a seq: the unread messages are not counted as seen.
        assert_eq!(after.wait_since, 0);
        assert!(mgr
            .get_host_stats(&first.swarm_id)
            .unwrap()
            .errors
            .iter()
            .any(|e| e == ERR_TURN_ENDED_WITHOUT_READ));
        assert_eq!(
            mgr.lookup_member_by_tab("sess-1", "tab-1"),
            Some((first.swarm_id.clone(), "coordinator".to_string()))
        );
        let again = mgr
            .register_or_get_coordinator("sess-1", "tab-1", "/repo", "Swarm", "Goal", None)
            .unwrap();
        assert_eq!(again.swarm_id, first.swarm_id);
        assert_eq!(mgr.list_swarms().len(), 1);
    }

    /// A coordinator bound to a tab plus one worker, with the coordinator mid-turn.
    fn swarm_with_working_coordinator(mgr: &SwarmManager) -> String {
        let snap = mgr
            .register_or_get_coordinator("sess-1", "tab-1", "/repo", "Swarm", "Goal", None)
            .unwrap();
        mgr.add_worker(
            &snap.swarm_id,
            "alpha",
            "Worker",
            "m1",
            SwarmWorkspaceMode::Inherit,
            "Alpha slice",
            None,
        )
        .unwrap();
        set_coordinator_mode(mgr, &snap.swarm_id, SwarmWakeMode::Working);
        snap.swarm_id
    }

    fn set_coordinator_mode(mgr: &SwarmManager, swarm_id: &str, mode: SwarmWakeMode) {
        let mut swarms = mgr.swarms.write().unwrap();
        let inst = swarms.get_mut(swarm_id).unwrap();
        let coord = inst
            .plan
            .members
            .iter_mut()
            .find(|m| m.name == "coordinator")
            .unwrap();
        coord.wake_mode = mode;
        coord.state = SwarmMemberState::Working;
    }

    #[test]
    fn coordinator_turn_error_requeues_mentions_posted_while_working() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);
        let mention = mgr
            .post_message(&swarm_id, "alpha", "@coordinator need a decision")
            .unwrap();

        mgr.on_turn_completed(&swarm_id, "coordinator", Some("rate limited"))
            .unwrap();

        let wake = mgr
            .take_wake_if(&swarm_id, |m| m.name == "coordinator")
            .expect("the unread mention must be queued for the coordinator");
        assert_eq!(wake.member, "coordinator");
        assert!(wake.through >= mention.seq);
    }

    #[test]
    fn coordinator_turn_error_keeps_its_parked_wake_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);
        set_coordinator_mode(&mgr, &swarm_id, SwarmWakeMode::Anything);

        let after = mgr
            .on_turn_completed(&swarm_id, "coordinator", Some("x"))
            .unwrap();
        assert_eq!(after.wake_mode, SwarmWakeMode::Anything);
        assert_eq!(after.state, SwarmMemberState::Waiting);
    }

    /// Post a mention from `@alpha` and deliver the resulting wake to the parked coordinator,
    /// so its next turn counts as one a wake started.
    fn deliver_coordinator_wake(mgr: &SwarmManager, swarm_id: &str) -> SwarmWake {
        {
            let mut swarms = mgr.swarms.write().unwrap();
            let inst = swarms.get_mut(swarm_id).unwrap();
            let coord = inst
                .plan
                .members
                .iter_mut()
                .find(|m| m.name == "coordinator")
                .unwrap();
            if coord.wake_mode == SwarmWakeMode::Working {
                coord.wake_mode = SwarmWakeMode::Mentions;
                coord.state = SwarmMemberState::Waiting;
            }
        }
        mgr.post_message(swarm_id, "alpha", "@coordinator status?")
            .unwrap();
        let wake = mgr
            .take_wake_if(swarm_id, |m| m.name == "coordinator")
            .expect("the mention must wake the parked coordinator");
        mgr.ack_wake(swarm_id, &wake, true).unwrap();
        wake
    }

    fn coordinator_of(mgr: &SwarmManager, swarm_id: &str) -> SwarmMember {
        mgr.get_swarm_snapshot(swarm_id)
            .unwrap()
            .workers
            .into_iter()
            .find(|m| m.name == "coordinator")
            .unwrap()
    }

    #[test]
    fn coordinator_is_reaped_after_consecutive_failed_turns_and_a_read_resets_the_count() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);

        for _ in 0..COORDINATOR_MAX_FAILED_TURNS - 1 {
            deliver_coordinator_wake(&mgr, &swarm_id);
            let m = mgr.on_turn_completed(&swarm_id, "coordinator", Some("x")).unwrap();
            assert!(m.is_live());
        }
        // A successful read proves the coordinator is alive and resets the count.
        mgr.read_for_member(&swarm_id, "coordinator", 0, None).unwrap();
        for _ in 0..COORDINATOR_MAX_FAILED_TURNS - 1 {
            deliver_coordinator_wake(&mgr, &swarm_id);
            let m = mgr.on_turn_completed(&swarm_id, "coordinator", Some("x")).unwrap();
            assert!(m.is_live());
        }
        deliver_coordinator_wake(&mgr, &swarm_id);
        let dead = mgr
            .on_turn_completed(&swarm_id, "coordinator", Some("x"))
            .unwrap();
        assert_eq!(dead.state, SwarmMemberState::Killed);
        assert!(mgr.lookup_member_by_tab("sess-1", "tab-1").is_none());
    }

    #[test]
    fn coordinator_failed_wake_turn_is_not_rewoken_until_the_next_post() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);
        let first = deliver_coordinator_wake(&mgr, &swarm_id);

        let after = mgr
            .on_turn_completed(&swarm_id, "coordinator", Some("overloaded"))
            .unwrap();
        assert!(after.is_live());
        assert_eq!(after.wake_mode, SwarmWakeMode::Mentions);
        assert!(after.wait_since < first.through);
        // No immediate re-wake: an idle tab would otherwise loop on an outage.
        assert!(mgr
            .take_wake_if(&swarm_id, |m| m.name == "coordinator")
            .is_none());

        let next = mgr
            .post_message(&swarm_id, "alpha", "@coordinator still there?")
            .unwrap();
        let wake = mgr
            .take_wake_if(&swarm_id, |m| m.name == "coordinator")
            .expect("the next mention wakes the coordinator");
        assert_eq!(wake.through, next.seq);
        let read = mgr.read_for_member(&swarm_id, "coordinator", after.last_read_seq, None).unwrap();
        assert!(read.messages.iter().any(|m| m.seq == first.through));
    }

    #[test]
    fn coordinator_stop_after_wake_is_not_rewoken_and_keeps_unread_for_next_post() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);
        let first = deliver_coordinator_wake(&mgr, &swarm_id);
        let errors_before = mgr.get_host_stats(&swarm_id).unwrap().errors.len();

        let after = mgr
            .on_turn_finished(&swarm_id, "coordinator", SwarmTurnOutcome::Stopped { as_error: None })
            .unwrap();
        assert!(after.is_live());
        assert_eq!(after.state, SwarmMemberState::Waiting);
        assert_eq!(after.wake_mode, SwarmWakeMode::Mentions);
        // Parked at the read cursor, not at the nudge: the wake was never read.
        assert_eq!(after.wait_since, after.last_read_seq);
        assert!(after.wait_since < after.last_nudged_seq);
        // A stop is not an error and does not re-wake the tab.
        assert_eq!(
            mgr.get_host_stats(&swarm_id).unwrap().errors.len(),
            errors_before
        );
        assert!(mgr
            .take_wake_if(&swarm_id, |m| m.name == "coordinator")
            .is_none());

        // The next mention wakes it, and the unread message is still there to read.
        let next = mgr
            .post_message(&swarm_id, "alpha", "@coordinator one more thing")
            .unwrap();
        let wake = mgr
            .take_wake_if(&swarm_id, |m| m.name == "coordinator")
            .expect("the next mention wakes the coordinator");
        assert_eq!(wake.through, next.seq);
        let read = mgr
            .read_for_member(&swarm_id, "coordinator", after.last_read_seq, None)
            .unwrap();
        assert!(read.messages.iter().any(|m| m.seq == first.through));
    }

    #[test]
    fn coordinator_stop_keeps_its_parked_wake_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);
        set_coordinator_mode(&mgr, &swarm_id, SwarmWakeMode::Anything);

        let after = mgr
            .on_turn_finished(&swarm_id, "coordinator", SwarmTurnOutcome::Stopped { as_error: None })
            .unwrap();
        assert_eq!(after.wake_mode, SwarmWakeMode::Anything);
        assert_eq!(after.state, SwarmMemberState::Waiting);
    }

    #[test]
    fn coordinator_user_stops_never_reap_and_reset_the_failure_count() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);

        for _ in 0..COORDINATOR_MAX_FAILED_TURNS {
            deliver_coordinator_wake(&mgr, &swarm_id);
            let m = mgr
                .on_turn_finished(&swarm_id, "coordinator", SwarmTurnOutcome::Stopped { as_error: None })
                .unwrap();
            assert!(m.is_live());
        }
        assert!(mgr.get_host_stats(&swarm_id).unwrap().errors.is_empty());

        // Two failed wake turns, then a stop: the count starts again.
        for _ in 0..COORDINATOR_MAX_FAILED_TURNS - 1 {
            deliver_coordinator_wake(&mgr, &swarm_id);
            mgr.on_turn_completed(&swarm_id, "coordinator", Some("x")).unwrap();
        }
        deliver_coordinator_wake(&mgr, &swarm_id);
        mgr.on_turn_finished(&swarm_id, "coordinator", SwarmTurnOutcome::Stopped { as_error: None })
            .unwrap();
        for _ in 0..COORDINATOR_MAX_FAILED_TURNS - 1 {
            deliver_coordinator_wake(&mgr, &swarm_id);
            let m = mgr.on_turn_completed(&swarm_id, "coordinator", Some("x")).unwrap();
            assert!(m.is_live());
        }
        assert!(coordinator_of(&mgr, &swarm_id).is_live());
        assert_eq!(
            mgr.lookup_member_by_tab("sess-1", "tab-1"),
            Some((swarm_id.clone(), "coordinator".to_string()))
        );
    }

    #[test]
    fn coordinator_stop_keeps_a_wake_queued_before_it() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);
        // The person's own turn: the coordinator is parked, so a mention queues a wake.
        set_coordinator_mode(&mgr, &swarm_id, SwarmWakeMode::Mentions);
        let report = mgr
            .post_message(&swarm_id, "alpha", "@coordinator done")
            .unwrap();

        mgr.on_turn_finished(
            &swarm_id,
            "coordinator",
            SwarmTurnOutcome::Stopped { as_error: None },
        )
        .unwrap();
        let wake = mgr
            .take_wake_if(&swarm_id, |m| m.name == "coordinator")
            .expect("a stop must not drop a wake that was never delivered");
        assert_eq!(wake.through, report.seq);
    }

    #[test]
    fn coordinator_clean_typed_turn_requeues_the_message_of_a_failed_wake() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);
        let first = deliver_coordinator_wake(&mgr, &swarm_id);
        mgr.on_turn_completed(&swarm_id, "coordinator", Some("overloaded"))
            .unwrap();
        assert!(mgr
            .take_wake_if(&swarm_id, |m| m.name == "coordinator")
            .is_none());

        // A turn the person typed ends cleanly (the coordinator stays parked in Mentions).
        let after = mgr
            .on_turn_completed(&swarm_id, "coordinator", None)
            .unwrap();
        assert_eq!(after.wake_mode, SwarmWakeMode::Mentions);
        let wake = mgr
            .take_wake_if(&swarm_id, |m| m.name == "coordinator")
            .expect("the unread report must be queued again");
        assert_eq!(wake.through, first.through);
    }

    #[test]
    fn worker_stop_keeps_the_old_behaviour() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Swarm", "Goal", "").unwrap();
        for name in ["alpha", "beta"] {
            mgr.add_worker(
                &swarm.swarm_id,
                name,
                "Worker",
                "m1",
                SwarmWorkspaceMode::Inherit,
                "Slice",
                None,
            )
            .unwrap();
        }
        // Reported as an error before stops were told apart: still killed.
        let alpha = mgr
            .on_turn_finished(
                &swarm.swarm_id,
                "alpha",
                SwarmTurnOutcome::Stopped {
                    as_error: Some("request aborted".into()),
                },
            )
            .unwrap();
        assert_eq!(alpha.state, SwarmMemberState::Killed);
        // Reported as a plain end of turn: still parked.
        let beta = mgr
            .on_turn_finished(
                &swarm.swarm_id,
                "beta",
                SwarmTurnOutcome::Stopped { as_error: None },
            )
            .unwrap();
        assert!(beta.is_live());
        assert_eq!(beta.state, SwarmMemberState::Waiting);
    }

    #[test]
    fn coordinator_user_typed_failures_are_not_counted() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);

        // Turns the person typed: no wake was delivered for any of them.
        for _ in 0..(COORDINATOR_MAX_FAILED_TURNS + 2) {
            let m = mgr.on_turn_completed(&swarm_id, "coordinator", Some("x")).unwrap();
            assert!(m.is_live());
        }
        // Only two failed wake turns follow, so the coordinator is still live.
        for _ in 0..COORDINATOR_MAX_FAILED_TURNS - 1 {
            deliver_coordinator_wake(&mgr, &swarm_id);
            let m = mgr.on_turn_completed(&swarm_id, "coordinator", Some("x")).unwrap();
            assert!(m.is_live());
        }
    }

    #[test]
    fn host_errors_keep_only_the_most_recent() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm_id = swarm_with_working_coordinator(&mgr);
        for i in 0..(MAX_HOST_ERRORS + 10) {
            mgr.update_host_stats(&swarm_id, |stats| stats.errors.push(format!("e{i}")))
                .unwrap();
        }
        let errors = mgr.get_host_stats(&swarm_id).unwrap().errors;
        assert_eq!(errors.len(), MAX_HOST_ERRORS);
        assert_eq!(errors.last().map(String::as_str), Some("e59"));
        assert_eq!(errors.first().map(String::as_str), Some("e10"));

        // Turn failures go through the same cap.
        mgr.on_turn_completed(&swarm_id, "coordinator", Some("late")).unwrap();
        let errors = mgr.get_host_stats(&swarm_id).unwrap().errors;
        assert_eq!(errors.len(), MAX_HOST_ERRORS);
        assert_eq!(errors.last().map(String::as_str), Some("late"));
    }

    #[test]
    fn worker_turn_error_still_kills_the_worker() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Swarm", "Goal", "").unwrap();
        mgr.add_worker(
            &swarm.swarm_id,
            "alpha",
            "Worker",
            "m1",
            SwarmWorkspaceMode::Inherit,
            "Alpha slice",
            None,
        )
        .unwrap();
        let killed = mgr
            .on_turn_completed(&swarm.swarm_id, "alpha", Some("boom"))
            .unwrap();
        assert_eq!(killed.state, SwarmMemberState::Killed);
        assert!(!killed.is_live());
    }

    #[test]
    fn posts_append_once_and_cursor_writes_keep_checkpoints_small() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("append", "test", "").unwrap().swarm_id;
        let dir = tmp.path().join(&id);
        let path = dir.join("board.jsonl");
        let held = fs::File::open(&path).unwrap();
        let text = "a".repeat(16 * 1024);
        for _ in 0..8 {
            mgr.post_message(&id, "bob", &text).unwrap();
        }
        let size = held.metadata().unwrap().len();
        assert!(size > 8 * 16 * 1024, "the original log should grow in place");
        let read = mgr.read_for_member(&id, "coordinator", 7, None).unwrap();
        assert_eq!(read.messages.len(), 1);
        assert_eq!(read.messages[0].seq, 8);
        assert_eq!(fs::metadata(&path).unwrap().len(), size);
        let bytes = fs::read(dir.join("checkpoint.json")).unwrap();
        assert!(bytes.len() < text.len());
        let cp: SwarmCheckpoint = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(cp.board_head, 8);
        assert!(cp.messages.is_empty());
        let loaded = load_swarm_from_dir(&dir).unwrap();
        assert_eq!(loaded.messages.len(), 8);
        assert_eq!(loaded.plan.members[0].last_read_seq, 8);
    }

    #[test]
    fn replay_recovers_synced_post_and_discards_incomplete_utf8_tail() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("crash", "test", "").unwrap().swarm_id;
        let dir = tmp.path().join(&id);
        mgr.park(&id, "coordinator", 0, SwarmWakeMode::Mentions).unwrap();
        let cp = fs::read(dir.join("checkpoint.json")).unwrap();
        let post = mgr.post_message(&id, "alice", "@coordinator hello").unwrap();
        fs::write(dir.join("checkpoint.json"), cp).unwrap();
        fs::OpenOptions::new().append(true).open(dir.join("board.jsonl")).unwrap()
            .write_all(b"{\"text\":\"\xf0\x9f").unwrap();
        let recovered = SwarmManager::with_root(tmp.path().into()).unwrap();
        assert_eq!(recovered.take_wake_if(&id, |_| true).unwrap().through, 1);
        let next = recovered.post_message(&id, "alice", "next").unwrap();
        let loaded = load_swarm_from_dir(&dir).unwrap();
        assert_eq!(loaded.messages, vec![post, next]);
        assert_eq!(loaded.uncertain_deliveries.len(), 1);
        assert!(loaded.pending.is_empty());
        assert!(mgr.post_message(&id, "alice", "stale writer").is_err());
        assert_eq!(mgr.read_board(&id, None, None, None).unwrap().len(), 1);
    }

    #[test]
    fn legacy_checkpoint_only_history_survives_compact_checkpoint() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("legacy", "test", "").unwrap().swarm_id;
        let dir = tmp.path().join(&id);
        let first = mgr.post_message(&id, "coordinator", "first").unwrap();
        let mut old = serde_json::to_value(load_swarm_from_dir(&dir).unwrap().build_checkpoint()).unwrap();
        old.as_object_mut().unwrap().remove("boardHead");
        crate::store::write_json(&dir.join("checkpoint.json"), &old).unwrap();
        fs::remove_file(dir.join("board.jsonl")).unwrap();
        let reopened = SwarmManager::with_root(tmp.path().into()).unwrap();
        let second = reopened.post_message(&id, "coordinator", "second").unwrap();
        assert_eq!(load_swarm_from_dir(&dir).unwrap().messages, vec![first, second]);
    }

    #[test]
    fn swarm_creation_plan_persistence_and_atomic_jsonl_replay() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("swarms");

        let mgr = SwarmManager::with_root(root.clone()).unwrap();
        let created = mgr
            .create_swarm(
                "Phase 3 Swarm",
                "Build live swarm board backend",
                tmp.path().to_string_lossy(),
            )
            .unwrap();

        assert_eq!(created.title, "Phase 3 Swarm");
        assert_eq!(created.goal, "Build live swarm board backend");
        assert_eq!(created.workers.len(), 1);
        assert_eq!(created.workers[0].name, "coordinator");
        assert_eq!(created.threads.len(), 1);

        let swarm_dir = root.join(&created.swarm_id);
        assert!(swarm_dir.join("plan.json").exists());
        assert!(swarm_dir.join("members.json").exists());
        assert!(swarm_dir.join("checkpoint.json").exists());
        assert!(swarm_dir.join("host.json").exists());
        assert!(swarm_dir.join("board.jsonl").exists());

        // Add worker + post messages + update plan
        let worker = mgr
            .add_worker(
                &created.swarm_id,
                "backend-dev",
                "Rust Backend",
                "test-worker-model",
                SwarmWorkspaceMode::Inherit,
                "Implement swarm_board.rs runtime and tests.",
                Some(SwarmMachineTarget {
                    kind: SwarmMachineKind::Ssh,
                    host_id: "build-box".into(),
                    label: Some("Build Box".into()),
                }),
            )
            .unwrap();
        assert_eq!(worker.name, "backend-dev");
        assert_eq!(worker.state, SwarmMemberState::Working);

        // Brief auto-posted as seq 1
        let msg2 = mgr
            .post_message(
                &created.swarm_id,
                "backend-dev",
                "@coordinator [done] Runtime landed (re #1). Mail dev@example.com for logs.",
            )
            .unwrap();
        assert_eq!(msg2.seq, 2);
        assert_eq!(msg2.mentions, vec!["coordinator".to_string()]);
        assert!(msg2.is_done);

        let updated_plan = mgr
            .update_plan(
                &created.swarm_id,
                Some("Ship live swarm board + TS bridge".into()),
                Some(vec![SwarmPlanTask {
                    id: "t1".into(),
                    title: "Implement Rust runtime".into(),
                    status: SwarmPlanTaskStatus::Done,
                    owner: Some("backend-dev".into()),
                    depends_on: Vec::new(),
                    thread_id: Some("goal".into()),
                }]),
                None,
            )
            .unwrap();
        assert_eq!(updated_plan.goal, "Ship live swarm board + TS bridge");
        assert_eq!(updated_plan.tasks.len(), 1);

        // Read board with since / limit / exact seqs
        let after_1 = mgr
            .read_board(&created.swarm_id, Some(1), None, None)
            .unwrap();
        assert_eq!(after_1.len(), 1);
        assert_eq!(after_1[0].seq, 2);

        let exact = mgr
            .read_board(&created.swarm_id, None, None, Some(&[2, 99, 1]))
            .unwrap();
        assert_eq!(exact.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![1, 2]);

        // Reopen a brand new SwarmManager from disk and verify full replay
        let reloaded = SwarmManager::with_root(root).unwrap();
        let summaries = reloaded.list_swarms();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].swarm_id, created.swarm_id);
        assert_eq!(summaries[0].message_count, 2);
        assert_eq!(summaries[0].latest_seq, 2);

        let snap = reloaded.get_swarm_snapshot(&created.swarm_id).unwrap();
        assert_eq!(snap.goal, "Ship live swarm board + TS bridge");
        assert_eq!(snap.tasks.len(), 1);
        assert_eq!(snap.workers.len(), 2);
        assert_eq!(snap.messages.len(), 2);
        assert_eq!(snap.messages[0].seq, 1);
        assert_eq!(snap.messages[1].seq, 2);
        let backend_member = snap
            .workers
            .iter()
            .find(|w| w.name == "backend-dev")
            .unwrap();
        assert_eq!(backend_member.last_post_seq, 2);
        assert_eq!(backend_member.machine_target.kind, SwarmMachineKind::Ssh);
    }

    #[test]
    fn worker_lifecycle_and_git_worktree_isolation_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();

        // Initialize a real temporary git repo so Share mode exercises git worktree add/remove.
        let git_ok = Command::new("git")
            .arg("-C")
            .arg(&repo_dir)
            .args(["init", "-q"])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if git_ok {
            let _ = Command::new("git")
                .arg("-C")
                .arg(&repo_dir)
                .args(["config", "user.email", "test@terminalx.dev"])
                .status();
            let _ = Command::new("git")
                .arg("-C")
                .arg(&repo_dir)
                .args(["config", "user.name", "TerminalX Test"])
                .status();
            fs::write(repo_dir.join("README.md"), "hello\n").unwrap();
            let _ = Command::new("git")
                .arg("-C")
                .arg(&repo_dir)
                .args(["add", "README.md"])
                .status();
            let _ = Command::new("git")
                .arg("-C")
                .arg(&repo_dir)
                .args(["commit", "-q", "-m", "init"])
                .status();
        }

        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr
            .create_swarm(
                "Lifecycle Swarm",
                "Verify add -> working -> waiting -> killed",
                repo_dir.to_string_lossy(),
            )
            .unwrap();

        let added = mgr
            .add_worker(
                &swarm.swarm_id,
                "worker-a",
                "Implementer",
                "gpt-5.4",
                SwarmWorkspaceMode::Branch,
                "Build isolated feature",
                None,
            )
            .unwrap();
        assert_eq!(added.state, SwarmMemberState::Working);
        let wt_path = PathBuf::from(added.worktree_path.as_ref().expect("worktree path"));
        assert!(wt_path.exists(), "isolated worktree should exist");
        if git_ok {
            assert!(wt_path.join("README.md").exists());
        }

        let waiting = mgr
            .update_member_state(&swarm.swarm_id, "worker-a", SwarmMemberState::Waiting)
            .unwrap();
        assert_eq!(waiting.state, SwarmMemberState::Waiting);

        let killed = mgr.kill_worker(&swarm.swarm_id, "worker-a").unwrap();
        assert_eq!(killed.state, SwarmMemberState::Killed);
        assert!(!killed.is_live());
        assert_eq!(killed.desired_state, "KILLED");
        assert_eq!(killed.phase, "KILLED");
        assert!(
            !wt_path.exists(),
            "killing a Share worker should clean up its isolated worktree"
        );

        // Coordinator cannot be killed
        assert!(mgr.kill_worker(&swarm.swarm_id, "coordinator").is_err());
    }

    #[tokio::test]
    async fn wait_for_mention_wakes_on_direct_and_all_and_ignores_non_matching() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let swarm = mgr
            .create_swarm("Wakeup Swarm", "Test async wait_for_mention", "")
            .unwrap();
        mgr.add_worker(
            &swarm.swarm_id,
            "alice",
            "Worker",
            "test-model-1",
            SwarmWorkspaceMode::Inherit,
            "Handle slice A",
            None,
        )
        .unwrap();
        mgr.add_worker(
            &swarm.swarm_id,
            "bob",
            "Worker",
            "test-model-1",
            SwarmWorkspaceMode::Inherit,
            "Handle slice B",
            None,
        )
        .unwrap();

        // seq 1 = @alice brief, seq 2 = @bob brief
        // 1. Non-matching message must NOT wake alice before timeout.
        let mgr_bg = Arc::clone(&mgr);
        let sid = swarm.swarm_id.clone();
        let waiter_timeout = tokio::spawn(async move {
            mgr_bg
                .wait_for_mention(&sid, "alice", 2, true, 120)
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        mgr.post_message(&swarm.swarm_id, "coordinator", "@bob check parser")
            .unwrap(); // seq 3
        // Alice's own message mentioning @alice must not wake alice either.
        mgr.post_message(&swarm.swarm_id, "alice", "@alice talking to myself")
            .unwrap(); // seq 4
        let timed_out = waiter_timeout.await.unwrap();
        assert!(
            timed_out.is_empty(),
            "non-matching & self posts should not wake alice"
        );

        // 2. Direct @alice mention wakes immediately.
        let mgr_bg2 = Arc::clone(&mgr);
        let sid2 = swarm.swarm_id.clone();
        let waiter_direct = tokio::spawn(async move {
            mgr_bg2
                .wait_for_mention(&sid2, "alice", 4, true, 2_000)
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        mgr.post_message(&swarm.swarm_id, "bob", "@alice ready for review")
            .unwrap(); // seq 5
        let woke_direct = waiter_direct.await.unwrap();
        assert_eq!(woke_direct.len(), 1);
        assert_eq!(woke_direct[0].seq, 5);
        assert_eq!(woke_direct[0].sender, "bob");

        // 3. @all wakes bob immediately.
        let mgr_bg3 = Arc::clone(&mgr);
        let sid3 = swarm.swarm_id.clone();
        let waiter_all = tokio::spawn(async move {
            mgr_bg3
                .wait_for_mention(&sid3, "bob", 5, true, 2_000)
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        mgr.post_message(&swarm.swarm_id, "coordinator", "@all freeze schema now")
            .unwrap(); // seq 6
        let woke_all = waiter_all.await.unwrap();
        assert_eq!(woke_all.len(), 1);
        assert_eq!(woke_all[0].seq, 6);
        assert_eq!(woke_all[0].mentions, vec!["all".to_string()]);
    }

    #[test]
    fn serde_roundtrip_uses_camel_case_and_kebab_machine_kind() {
        let event = SwarmBoardEvent::MemberAdded {
            swarm_id: "swarm-1".into(),
            member: Box::new(SwarmMember {
                id: "m-1".into(),
                name: "p3-rpc".into(),
                role: "RPC".into(),
                model: "gpt-5.4".into(),
                desired_model: "gpt-5.4".into(),
                applied_model: String::new(),
                state: SwarmMemberState::Working,
                wake_mode: SwarmWakeMode::Working,
                wait_since: 0,
                last_read_seq: 2,
                last_nudged_seq: 1,
                last_park_blocked_seq: 0,
                desired_state: "RUNNING".into(),
                phase: "RUNNING".into(),
                channels: Some(vec!["ops".into()]),
                session_id: Some("sess-1".into()),
                tab_id: Some("tab-1".into()),
                owned_slice: "WorkspaceRpcClient".into(),
                workspace_mode: SwarmWorkspaceMode::Share,
                worktree_path: Some("/tmp/wt".into()),
                machine_target: SwarmMachineTarget {
                    kind: SwarmMachineKind::CloudVm,
                    host_id: "vm-eu-1".into(),
                    label: Some("EU VM".into()),
                },
                last_active_at: Some("2026-12-04T05:00:00Z".into()),
                active_thread_id: Some("goal".into()),
                last_post_seq: 3,
                brief: Some("Build RPC".into()),
            }),
        };

        let json = serde_json::to_string(&event).unwrap();
        assert!(json.contains("\"kind\":\"memberAdded\""));
        assert!(json.contains("\"swarmId\":\"swarm-1\""));
        assert!(json.contains("\"desiredModel\":\"gpt-5.4\""));
        assert!(json.contains("\"wakeMode\":\"working\""));
        assert!(json.contains("\"lastReadSeq\":2"));
        assert!(json.contains("\"lastNudgedSeq\":1"));
        assert!(json.contains("\"desiredState\":\"RUNNING\""));
        assert!(json.contains("\"sessionId\":\"sess-1\""));
        assert!(json.contains("\"tabId\":\"tab-1\""));
        assert!(json.contains("\"ownedSlice\":\"WorkspaceRpcClient\""));
        assert!(json.contains("\"workspaceMode\":\"share\""));
        assert!(json.contains("\"worktreePath\":\"/tmp/wt\""));
        assert!(json.contains("\"machineTarget\":{"));
        assert!(json.contains("\"kind\":\"cloud-vm\""));
        assert!(json.contains("\"hostId\":\"vm-eu-1\""));
        assert!(json.contains("\"lastPostSeq\":3"));

        let decoded: SwarmBoardEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, event);
    }

    #[test]
    fn done_report_auto_moves_owner_active_and_needs_you_tasks_to_review() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(dir.path().join("swarms")).unwrap();
        let swarm = mgr
            .create_swarm("Sync Swarm", "Keep overview live", dir.path().to_string_lossy())
            .unwrap();
        mgr.add_worker(
            &swarm.swarm_id,
            "alpha",
            "Worker",
            "gpt-5.4",
            SwarmWorkspaceMode::Inherit,
            "Build feature",
            None,
        )
        .unwrap();
        mgr.publish_overview(
            &swarm.swarm_id,
            SwarmOverviewInput {
                version: 1,
                goal: Some(SwarmOverviewGoal {
                    title: "Sync Swarm".into(),
                    line: None,
                }),
                tasks: vec![
                    SwarmOverviewTask {
                        id: "t1".into(),
                        title: "Active work".into(),
                        owners: vec!["alpha".into()],
                        state: Some("active".into()),
                        progress: None,
                        note: None,
                    },
                    SwarmOverviewTask {
                        id: "t2".into(),
                        title: "Pending approval".into(),
                        owners: vec!["alpha".into()],
                        state: Some("needs_you".into()),
                        progress: None,
                        note: None,
                    },
                ],
                threads: vec![],
            },
        )
        .unwrap();

        let mut rx = mgr.subscribe_all();
        mgr.post_message(&swarm.swarm_id, "alpha", "@coordinator [done] finished active task")
            .unwrap();

        let snap = mgr.get_swarm_snapshot(&swarm.swarm_id).unwrap();
        let ov = snap.overview.expect("overview present");
        assert_eq!(ov.revision, 2);
        assert_eq!(ov.overview.tasks[0].state.as_deref(), Some("review"));
        assert_eq!(
            ov.overview.tasks[1].state.as_deref(),
            Some("needs_you"),
            "needs_you tasks must stay open until the user answers"
        );
        // Verify OverviewPublished was emitted and persisted to overview.json
        let mut saw_overview_event = false;
        while let Ok(ev) = rx.try_recv() {
            if matches!(ev, SwarmBoardEvent::OverviewPublished { .. }) {
                saw_overview_event = true;
            }
        }
        assert!(saw_overview_event, "expected OverviewPublished event on auto-move");
        let ov_path = dir
            .path()
            .join("swarms")
            .join(&swarm.swarm_id)
            .join("overview.json");
        let saved_ov = fs::read_to_string(&ov_path).expect("overview.json persisted");
        assert!(saved_ov.contains("\"review\""));
    }

    #[test]
    fn share_workspace_mode_reuses_root_without_creating_worktree() {
        let dir = tempfile::tempdir().unwrap();
        let repo_dir = dir.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();
        let mgr = SwarmManager::with_root(dir.path().join("state")).unwrap();
        let swarm = mgr
            .create_swarm("Share Mode", "No extra worktree", repo_dir.to_string_lossy())
            .unwrap();
        let worker = mgr
            .add_worker(
                &swarm.swarm_id,
                "shared-w",
                "Worker",
                "gpt-5.4",
                SwarmWorkspaceMode::Share,
                "Read and edit in shared dir",
                None,
            )
            .unwrap();
        assert_eq!(
            worker.worktree_path.as_deref(),
            Some(repo_dir.to_string_lossy().as_ref())
        );
        assert!(!dir.path().join("state").join("worktrees").exists());
    }

    #[test]
    fn source_contains_zero_hardcoded_opus_or_sonnet_model_strings() {
        let src = include_str!("swarm_board.rs");
        let forbidden_a = ["claude", "-", "opus"].concat();
        let forbidden_b = ["claude", "-", "sonnet"].concat();
        assert!(
            !src.to_ascii_lowercase().contains(&forbidden_a),
            "swarm_board.rs must not hardcode {forbidden_a}"
        );
        assert!(
            !src.to_ascii_lowercase().contains(&forbidden_b),
            "swarm_board.rs must not hardcode {forbidden_b}"
        );
    }

    #[test]
    fn canonical_or_lexical_path_clamps_parent_traversal_at_root() {
        let clamped = canonical_or_lexical_path(Path::new("/../../nonexistent-swarm-root/a/../b"));
        assert!(
            !clamped
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir)),
            "rooted synthetic path must clamp `..` at root, got: {}",
            clamped.display()
        );
        assert_eq!(clamped, Path::new("/nonexistent-swarm-root/b"));
    }
}
