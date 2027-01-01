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

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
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

/// Tauri event channel emitted whenever a sticky swarm config scope changes.
pub const SWARM_STICKY_UPDATED_EVENT: &str = "swarm_sticky_updated";

/// Maximum number of sticky scopes persisted in `$TERMINALX_HOME/swarms/sticky.json`.
pub const MAX_STICKY_SCOPES: usize = 256;

/// Schema version for `SwarmOverviewInput`.
pub const SWARM_OVERVIEW_VERSION: u32 = 1;

/// Schema version for `SwarmCheckpoint`.
pub const SWARM_CHECKPOINT_VERSION: u32 = 1;

/// Allowed task states for structured `SwarmOverviewTask`. `needs_you` is a task
/// waiting on the person (a decision, an approval or an answer), not a fault.
pub const VALID_OVERVIEW_TASK_STATES: &[&str] = &[
    "queued", "active", "blocked", "needs_you", "review", "done", "failed",
];

/// Valid reasoning effort levels for swarm members and settings.
pub const VALID_SWARM_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// Normalize and validate a swarm effort level (`low`, `medium`, `high`, `xhigh`, `max`).
pub fn normalize_swarm_effort(raw: &str) -> Result<String> {
    let normalized = raw.trim().to_ascii_lowercase();
    if VALID_SWARM_EFFORTS.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        bail!(
            "invalid effort '{raw}': expected one of {}",
            VALID_SWARM_EFFORTS.join(", ")
        )
    }
}

/// Normalize an optional agent/harness identifier (strict `[A-Za-z0-9._:-]`, max 64 chars,
/// supporting `acp:<id>` while rejecting path traversal, slashes, spaces, and control characters).
pub fn normalize_swarm_agent(raw: &str) -> Result<Option<String>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 64
        || trimmed.starts_with('.')
        || trimmed.starts_with(':')
        || trimmed.ends_with(':')
        || trimmed.contains("..")
        || trimmed.contains("::")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        bail!("agent identifier must be 1 to 64 safe identifier characters ([A-Za-z0-9._:-])");
    }
    Ok(Some(trimmed.to_string()))
}

/// Error returned when a member attempts to park without reading a delivered wake.
pub const ERR_READ_REQUIRED_BEFORE_PARK: &str =
    "read_board is required before parking after a delivered wake";

/// Error recorded when a turn ends in `Working` mode without reading a delivered wake.
pub const ERR_TURN_ENDED_WITHOUT_READ: &str =
    "invocation ended without reading its delivered wake; stopped to prevent repeated execution";

const BROADCAST_CAPACITY: usize = 256;
const MEMBER_STATE_RUNNING: &str = "RUNNING";
const MEMBER_STATE_KILLED: &str = "KILLED";

/// Code says nothing about the work itself: a marker in it is only quoted.
static CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)```.*?(?:```|$)|`[^`\n]*`").expect("valid code regex"));
static DONE_MARKER: LazyLock<Marker> = LazyLock::new(|| Marker::new("done"));
static BLOCKED_MARKER: LazyLock<Marker> = LazyLock::new(|| Marker::new("blocked"));
static FAILED_MARKER: LazyLock<Marker> = LazyLock::new(|| Marker::new("failed"));

/// Where a word in square brackets is a member's report, and not only talked about. The window
/// reads it by the same rule: `reportIn` in src/lib/swarmBoard.ts.
struct Marker {
    /// At the start of a line, after the names it is for.
    first: Regex,
    /// The last thing said, before the names it is for.
    last: Regex,
}

impl Marker {
    fn new(word: &str) -> Self {
        let name = r"@#?[A-Za-z0-9_-]+";
        let start = format!(r"[ \t]*(?:{name}[,:]?[ \t]+)*(?:\*\*)?\[{word}\]");
        Self {
            first: Regex::new(&if word == "failed" { format!(r"(?i:\A\s*{start})|(?m:^){start}") } else { format!("(?im)^{start}") }).expect("valid marker regex"),
            last: Regex::new(&format!(r"(?i)(?:^|\s)(?:\*\*)?\[{word}\](?:\*\*)?[.!]?(?:\s+{name}[.,]?)*\s*$")).expect("valid marker regex"),
        }
    }

    fn is_in(&self, text: &str) -> bool {
        let said = CODE_RE.replace_all(text, "x");
        self.first.is_match(&said) || self.last.is_match(&said)
    }
}

fn default_member_state_running() -> String {
    MEMBER_STATE_RUNNING.to_string()
}

fn default_next_lease() -> u64 {
    1
}

fn is_zero(value: &usize) -> bool {
    *value == 0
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

/// Execution host kind aligned with TerminalX fleet (`"local" | "auto" | "machine" | "ssh" | "cloud-vm"`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SwarmMachineKind {
    #[default]
    Local,
    Auto,
    Machine,
    Ssh,
    CloudVm,
}

impl SwarmMachineKind {
    /// Whether this target executes directly on the local host.
    pub fn is_local(&self) -> bool {
        matches!(self, Self::Local)
    }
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

fn validate_target_segment(raw: &str, label: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
        bail!("{label} must be 1 to 256 printable characters");
    }
    Ok(trimmed.to_string())
}

/// Parse a machine target token string into a structured [`SwarmMachineTarget`].
///
/// Accepted forms:
/// - `local` or `local:<id>`
/// - `auto`
/// - `machine:<id>`
/// - `ssh:<host>`
/// - `cloud:<org>:<ws>`
/// - `cloud-vm:<id>`
pub fn parse_machine_target_token(raw: &str) -> Result<SwarmMachineTarget> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
        bail!("machine target must be 1 to 256 printable characters");
    }
    if trimmed.eq_ignore_ascii_case("local") {
        return Ok(SwarmMachineTarget {
            kind: SwarmMachineKind::Local,
            host_id: "local".to_string(),
            label: None,
        });
    }
    if trimmed.eq_ignore_ascii_case("auto") {
        return Ok(SwarmMachineTarget {
            kind: SwarmMachineKind::Auto,
            host_id: "auto".to_string(),
            label: None,
        });
    }
    if let Some((prefix, rest)) = trimmed.split_once(':') {
        let prefix_lc = prefix.trim().to_ascii_lowercase();
        match prefix_lc.as_str() {
            "local" => {
                let host_id = validate_target_segment(rest, "local target id")?;
                return Ok(SwarmMachineTarget {
                    kind: SwarmMachineKind::Local,
                    host_id,
                    label: None,
                });
            }
            "machine" => {
                let host_id = validate_target_segment(rest, "machine target id")?;
                return Ok(SwarmMachineTarget {
                    kind: SwarmMachineKind::Machine,
                    host_id,
                    label: None,
                });
            }
            "ssh" => {
                let host_id = validate_target_segment(rest, "ssh host")?;
                return Ok(SwarmMachineTarget {
                    kind: SwarmMachineKind::Ssh,
                    host_id,
                    label: None,
                });
            }
            "cloud-vm" => {
                let host_id = validate_target_segment(rest, "cloud-vm id")?;
                return Ok(SwarmMachineTarget {
                    kind: SwarmMachineKind::CloudVm,
                    host_id,
                    label: None,
                });
            }
            "cloud" => {
                let Some((org_raw, ws_raw)) = rest.split_once(':') else {
                    bail!("invalid cloud target '{trimmed}': expected cloud:<org>:<ws>");
                };
                if ws_raw.contains(':') {
                    bail!("invalid cloud target '{trimmed}': expected cloud:<org>:<ws>");
                }
                let org = validate_target_segment(org_raw, "cloud organization")?;
                let ws = validate_target_segment(ws_raw, "cloud workspace")?;
                return Ok(SwarmMachineTarget {
                    kind: SwarmMachineKind::CloudVm,
                    host_id: format!("{org}:{ws}"),
                    label: None,
                });
            }
            _ => {}
        }
    }
    bail!(
        "invalid machine target '{trimmed}': expected local, auto, machine:<id>, ssh:<host>, cloud:<org>:<ws>, or cloud-vm:<id>"
    )
}

/// Parse either a string machine-target token or a structured [`SwarmMachineTarget`] JSON object.
pub fn parse_machine_target_value(val: &serde_json::Value) -> Result<SwarmMachineTarget> {
    match val {
        serde_json::Value::String(raw) => parse_machine_target_token(raw),
        serde_json::Value::Object(_) => {
            let target: SwarmMachineTarget = serde_json::from_value(val.clone())
                .map_err(|err| anyhow!("invalid machineTarget object: {err}"))?;
            let host_id = validate_target_segment(&target.host_id, "machineTarget.hostId")?;
            if let Some(ref label) = target.label {
                if label.len() > 256 || label.chars().any(char::is_control) {
                    bail!("machineTarget.label must be at most 256 printable characters");
                }
            }
            Ok(SwarmMachineTarget {
                kind: target.kind,
                host_id,
                label: target.label,
            })
        }
        _ => bail!(
            "machine target must be a target token string (local, auto, machine:<id>, ssh:<host>, cloud:<org>:<ws>, cloud-vm:<id>) or a machineTarget object"
        ),
    }
}

/// A member on the swarm roster (wire-compatible superset of `SwarmWorker`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMember {
    pub id: String,
    pub name: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub desired_model: String,
    #[serde(default)]
    pub applied_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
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
    /// Killed while its device could not be reached: its agent may still run there, and is
    /// stopped when the device answers again.
    #[serde(default, skip_serializing_if = "is_false")]
    pub stop_pending: bool,
    /// Messages wait for this member and the host has not woken it. Gone once it is woken.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_wake: Option<HeldWake>,
    /// Its plan's limit ended its turn, and it goes on by itself then, in milliseconds since 1970.
    /// It keeps its turn, but no place among the members at work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_until: Option<i64>,
}

/// Why messages wait for a member that is not working.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HeldWakeReason {
    /// As many members are at work as may be at once.
    NoPlace,
    /// Every try to wake it failed.
    Undelivered,
    /// Its turn was cut off, or a message waited, when the runtime ended. Nothing starts it again
    /// but a person who writes, or news after the start.
    Restart,
    /// Its agent is signed out. It goes on once the sign-in works again.
    SignedOut,
}

/// A wake the host holds back or could not deliver, for the member's row on the board.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldWake {
    pub since: String,
    pub unread: u64,
    pub reason: HeldWakeReason,
}

impl SwarmMember {
    /// Whether this member is currently live (neither killed in UI state nor desired/phase).
    pub fn is_live(&self) -> bool {
        self.state != SwarmMemberState::Killed
            && !self.desired_state.eq_ignore_ascii_case(MEMBER_STATE_KILLED)
            && !self.phase.eq_ignore_ascii_case(MEMBER_STATE_KILLED)
    }

    /// Its agent's sign-in was refused, and nobody has signed in since.
    pub fn is_signed_out(&self) -> bool {
        self.held_wake.as_ref().is_some_and(|held| held.reason == HeldWakeReason::SignedOut)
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
        self.held_wake = None;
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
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
    /// More messages visible to the member follow the last one returned (a `limit` cut them).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub more: bool,
}

/// Tag of a report the host posted for a worker on another device.
pub const REMOTE_RELAY_TAG: &str = "remote-relay";

/// The most messages `swarm_wait` returns at once when it hands back unread messages
/// instead of parking; the rest stay unread for the next call.
pub const SWARM_WAIT_CATCH_UP_LIMIT: usize = 100;

/// How much text an agent is handed at once, about: some cut a longer answer of a tool, and what they were not shown
/// would count as read. The same as one wake carries to another device.
const BOARD_READ_BYTES: usize = 48 * 1024;
/// About what a message takes beside its text.
const BOARD_MESSAGE_BYTES: usize = 256;

/// How much of a board the window of this computer is given at once, in bytes: what one answer may carry with much
/// room to spare. The older messages come when they are asked for.
pub const BOARD_PAGE_BYTES: usize = 8 * 1024 * 1024;

/// What `message` takes on its way, in bytes.
fn wire_bytes(message: &SwarmBoardMessage) -> usize {
    serde_json::to_vec(message).map_or(0, |bytes| bytes.len()) + 1
}

/// `message` with as much of its text as fits in `max` bytes on its way, and a word of how much is missing.
fn cut_to(mut message: SwarmBoardMessage, max: usize) -> SwarmBoardMessage {
    let text = std::mem::take(&mut message.text);
    let whole = text.chars().count();
    let mut keep = text.len().min(max);
    loop {
        let kept = &text[..text.floor_char_boundary(keep)];
        message.text = format!("{kept}\n\n[{} characters left out]", whole - kept.chars().count());
        if keep == 0 || wire_bytes(&message) <= max {
            return message;
        }
        keep /= 2;
    }
}

/// `event` as it goes to another device in at most `max` bytes, when it has to be cut for that.
pub fn event_cut_for_wire(event: &SwarmBoardEvent, max: usize) -> Option<SwarmBoardEvent> {
    match event {
        SwarmBoardEvent::MessagePosted { swarm_id, message } if wire_bytes(message) > max => {
            Some(SwarmBoardEvent::MessagePosted { swarm_id: swarm_id.clone(), message: cut_to(message.clone(), max) })
        }
        _ => None,
    }
}

/// How many of `messages` fit in one answer to an agent: at least one, however long it is.
fn fit_one_read<'a>(messages: impl Iterator<Item = &'a SwarmBoardMessage>) -> usize {
    let mut room = BOARD_READ_BYTES;
    let fit = messages.take_while(|message| {
        let takes = message.text.len() + BOARD_MESSAGE_BYTES;
        let fits = takes <= room;
        room = room.saturating_sub(takes);
        fits
    });
    fit.count().max(1)
}

/// Whether `member`'s latest own post on the board is a done report.
pub fn member_last_post_is_done(member: &SwarmMember, messages: &[SwarmBoardMessage]) -> bool {
    member.last_post_seq > 0
        && messages
            .iter()
            .rev()
            .find(|m| m.seq == member.last_post_seq)
            .is_some_and(|m| m.is_done && m.sender == member.name)
}

/// Whether `member`'s latest own post on the board says that it could not finish.
fn member_last_post_is_failed(member: &SwarmMember, messages: &[SwarmBoardMessage]) -> bool {
    member.last_post_seq > 0
        && messages
            .iter()
            .rev()
            .find(|m| m.seq <= member.last_post_seq)
            .is_some_and(|m| m.seq == member.last_post_seq && m.sender == member.name && !m.is_done && parse_failed_marker(&m.text))
}

/// Whether `member` holds a slot under the swarm member cap. Killed members never do, and
/// neither does a worker that is parked after it reported its work done, or that it could not
/// finish it: it is idle.
pub fn holds_member_slot(member: &SwarmMember, messages: &[SwarmBoardMessage]) -> bool {
    if !member.is_live() {
        return false;
    }
    if member.name == "coordinator" {
        return true;
    }
    let parked = member.wake_mode != SwarmWakeMode::Working;
    let finished =
        member.state == SwarmMemberState::Done || member_last_post_is_done(member, messages) || member_last_post_is_failed(member, messages);
    !(parked && finished)
}

/// The shape `publish_overview` accepts, quoted in its errors and tool description.
pub const OVERVIEW_SCHEMA_HINT: &str = "{ version: 1, goal?: { title, line? }, tasks: [{ id, title, state?, owners?: [memberName], progress?: { done, total }, note? }], threads: [{ id, title, goal?, tasks: [taskId] }] } with task state one of queued|active|blocked|needs_you|review|done|failed";

/// Compact roster entry returned by MCP `read_board` by default (S5) to avoid
/// repeating full assignment briefs and internal bookkeeping on every read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactSwarmMember {
    pub name: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub state: SwarmMemberState,
    pub wake_mode: SwarmWakeMode,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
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
            agent: member.agent.clone(),
            state: member.state,
            wake_mode: member.wake_mode,
            model: member.effective_model().to_string(),
            effort: member.effort.clone(),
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
/// dropped unknown fields. Every error ends with the accepted shape.
pub fn parse_overview_input(raw: serde_json::Value) -> Result<SwarmOverviewInput> {
    parse_overview_fields(raw).map_err(|err| anyhow!("{err:#} Overview shape: {OVERVIEW_SCHEMA_HINT}"))
}

/// The allowed field an agent most likely meant when it wrote `key`.
fn unknown_field_hint(key: &str, allowed: &[&str]) -> &'static str {
    match key {
        "status" if allowed.contains(&"state") => " (did you mean 'state'?)",
        "assignee" | "assignees" if allowed.contains(&"owners") => {
            " (did you mean 'owners', a list of member names?)"
        }
        "name" if allowed.contains(&"title") => " (did you mean 'title'?)",
        _ => "",
    }
}

fn parse_overview_fields(raw: serde_json::Value) -> Result<SwarmOverviewInput> {
    let Some(obj) = raw.as_object() else {
        bail!("Invalid overview: expected a JSON object {{ \"version\": 1, \"goal\"?: {{ \"title\": \"...\" }}, \"tasks\"?: [...], \"threads\"?: [...] }}.");
    };

    const TOP_ALLOWED: &[&str] = &["version", "goal", "tasks", "threads"];
    for key in obj.keys() {
        if !TOP_ALLOWED.contains(&key.as_str()) {
            bail!(
                "Invalid overview: unknown field '{key}'{}. Allowed fields: {}.",
                unknown_field_hint(key, TOP_ALLOWED),
                TOP_ALLOWED.join(", ")
            );
        }
    }

    let version_u64 = match obj.get("version") {
        Some(v) => v.as_u64().ok_or_else(|| {
            anyhow!("Invalid overview.version: expected integer {SWARM_OVERVIEW_VERSION}.")
        })?,
        // A missing version means the only version there is.
        None => u64::from(SWARM_OVERVIEW_VERSION),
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
                        "Invalid overview.goal: unknown field '{key}'{}. Allowed fields: {}.",
                        unknown_field_hint(key, GOAL_ALLOWED),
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
                            "Invalid overview.tasks[{idx}]: unknown field '{key}'{}. Allowed fields: {}.",
                            unknown_field_hint(key, TASK_ALLOWED),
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
                                    "Invalid overview.tasks[{idx}].progress: unknown field '{key}'{}. Allowed fields: {}.",
                                    unknown_field_hint(key, PROG_ALLOWED),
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
                            "Invalid overview.threads[{idx}]: unknown field '{key}'{}. Allowed fields: {}.",
                            unknown_field_hint(key, THREAD_ALLOWED),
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
    /// By member id.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub remote_records: BTreeMap<String, RemoteWorkerRecord>,
    /// The overview tasks that failed by their agent's own word.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub given_up: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/// What the host keeps about a worker on another device besides its place on the roster.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkerRecord {
    /// The project it was started in, as the coordinator named it: a worktree's path does not
    /// tell a device that shares several projects which one it belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The tab and event seq of the last turn end taken from it, so that one sent again is
    /// not posted again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_turn: Option<(String, u64)>,
    /// The messages being sent to it, until its device says that it has them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_wake: Option<OpenRemoteWake>,
}

/// Board messages sent to a worker on another device, whose answer has not come. The device may
/// have them all the same.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRemoteWake {
    pub tab_id: String,
    pub since: u64,
    pub through: u64,
    /// A turn of the worker ended after they were first sent. When its device then says that it
    /// has them, that may have been their turn, and no other end would come.
    #[serde(default)]
    pub turn_ended: bool,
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
    #[serde(default)]
    pub remote_records: BTreeMap<String, RemoteWorkerRecord>,
    #[serde(default)]
    pub given_up: BTreeSet<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    /// How many messages there are before those given here, when they did not all fit in one answer.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub earlier_messages: usize,
}

/// Lightweight metadata snapshot of a swarm, omitting the full `messages` log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SwarmMeta {
    pub swarm_id: String,
    pub title: String,
    pub goal: String,
    pub root_dir: String,
    pub workers: Vec<SwarmMember>,
    pub threads: Vec<SwarmThread>,
    pub tasks: Vec<SwarmPlanTask>,
    pub head_seq: u64,
    pub message_count: usize,
    pub last_read_seq: u64,
    pub created_at: String,
    pub updated_at: String,
    pub overview: Option<PublishedSwarmOverview>,
    pub host_stats: Option<SwarmHostStats>,
    pub superseded_by: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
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

/// Persistent per-scope sticky swarm launch configuration (camelCase JSON aligned with
/// `sticky.json` and `src/lib/swarmConfig.ts`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SwarmStickyConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workers: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinator_agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinator_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinator_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_mode: Option<SwarmWorkspaceMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_target: Option<SwarmMachineTarget>,
}

impl SwarmStickyConfig {
    /// Returns `true` when no sticky preference fields are set.
    pub fn is_empty(&self) -> bool {
        self.enabled.is_none()
            && self.workers.is_none()
            && self.coordinator_agent.is_none()
            && self.coordinator_model.is_none()
            && self.coordinator_effort.is_none()
            && self.worker_agent.is_none()
            && self.worker_model.is_none()
            && self.worker_effort.is_none()
            && self.workspace_mode.is_none()
            && self.machine_target.is_none()
    }
}

/// Update operation for [`SwarmManager::set_sticky`]: a JSON merge-patch object
/// (explicit `null` clears individual fields while omitted fields remain intact)
/// or a full scope reset.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SwarmStickyUpdate {
    Patch(serde_json::Value),
    Reset,
}

/// Payload emitted on [`SWARM_STICKY_UPDATED_EVENT`] (`"swarm_sticky_updated"`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmStickyUpdated {
    pub scope_key: String,
    pub config: SwarmStickyConfig,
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

/// Scan `text` for Unicode word-boundary safe `@<handle>` and `@#<channel>` tokens without heap
/// allocations, invoking `visit(is_channel, raw_token)` for each valid token in source order.
/// Stops early if `visit` returns `ControlFlow::Break`.
fn visit_mentions_and_channels<B>(
    text: &str,
    mut visit: impl FnMut(bool, &str) -> std::ops::ControlFlow<B>,
) -> std::ops::ControlFlow<B> {
    let mut pos = 0usize;
    while let Some(rel) = text[pos..].find('@') {
        let idx = pos + rel;
        pos = idx + 1;
        let prev_char = text[..idx].chars().next_back();
        if !is_mention_boundary_before(prev_char) {
            continue;
        }
        let after_at = &text[idx + 1..];
        let (is_channel, body, max_len) = match after_at.strip_prefix('#') {
            Some(after_hash) => (true, after_hash, 64usize),
            None => (false, after_at, 32usize),
        };
        let mut token_len = 0usize;
        for (off, b) in body.bytes().enumerate() {
            let ok = if off == 0 {
                b.is_ascii_alphanumeric()
            } else {
                b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
            };
            if ok {
                token_len = off + 1;
            } else {
                break;
            }
        }
        if token_len > 0 && token_len <= max_len {
            let next_char = body[token_len..].chars().next();
            if is_mention_boundary_after(next_char) {
                visit(is_channel, &body[..token_len])?;
            }
        }
    }
    std::ops::ControlFlow::Continue(())
}

/// Scan `text` for Unicode word-boundary safe `@<handle>` and `@#<channel>` tokens.
fn scan_mentions_and_channels(text: &str) -> (Vec<String>, Vec<String>) {
    let mut seen_handles = HashSet::new();
    let mut handles = Vec::new();
    let mut seen_channels = HashSet::new();
    let mut channels = Vec::new();

    let _ = visit_mentions_and_channels(text, |is_channel, raw| {
        let lowered = raw.to_ascii_lowercase();
        if is_channel {
            if seen_channels.insert(lowered.clone()) {
                channels.push(lowered);
            }
        } else if seen_handles.insert(lowered.clone()) {
            handles.push(lowered);
        }
        std::ops::ControlFlow::<()>::Continue(())
    });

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

/// Whether `text` reports finished work: `[done]` at the start of a line or as the last thing
/// said. Inside a sentence, in quotation marks, after a list dash or in code it counts for nothing.
pub fn parse_done_marker(text: &str) -> bool {
    DONE_MARKER.is_in(text)
}

/// Whether `text` says that its writer is stuck: `[blocked]`, by the rule of [`parse_done_marker`].
pub fn parse_blocked_marker(text: &str) -> bool {
    BLOCKED_MARKER.is_in(text)
}

/// Whether `text` says that its writer tried and could not do it: `[failed]`, by the rule of [`parse_done_marker`].
/// Test runners and boot logs begin lines with `[FAILED]`, and such a log in a message fails nobody's task: past the
/// first line it only counts in the small letters that agents are told to write.
pub fn parse_failed_marker(text: &str) -> bool {
    FAILED_MARKER.is_in(text)
}

/// Whether a member says with `message` that it is finished, stuck, or could not finish.
fn is_report(message: &SwarmBoardMessage) -> bool {
    message.is_done || parse_blocked_marker(&message.text) || parse_failed_marker(&message.text)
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
            // A worker that forgot to name the coordinator would leave it waiting for good.
            if target == "coordinator" && is_report(message) {
                return true;
            }
            let group_prefix = member_group_prefix(&target);
            let can_match_channel = !active_channels.is_empty() && member.channels.is_some();
            visit_mentions_and_channels(&message.text, |is_channel, raw| {
                if !is_channel {
                    if raw.eq_ignore_ascii_case(&target)
                        || raw.eq_ignore_ascii_case("all")
                        || group_prefix.is_some_and(|prefix| raw.eq_ignore_ascii_case(prefix))
                    {
                        return std::ops::ControlFlow::Break(());
                    }
                } else if can_match_channel {
                    // Valid channel mentions are at most 64 ASCII bytes, so lowercase on the stack.
                    let mut buf = [0u8; 64];
                    let len = raw.len();
                    for (dst, &src) in buf[..len].iter_mut().zip(raw.as_bytes()) {
                        *dst = src.to_ascii_lowercase();
                    }
                    let ch = std::str::from_utf8(&buf[..len]).unwrap_or_default();
                    if active_channels.contains(ch) && member_subscribed_to_channel(member, ch) {
                        return std::ops::ControlFlow::Break(());
                    }
                }
                std::ops::ControlFlow::Continue(())
            })
            .is_break()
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
    if !mentions_only || (target == "coordinator" && is_report(message)) {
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
        remote_records: checkpoint.remote_records,
        given_up: checkpoint.given_up,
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
    /// By member id, for workers on another device.
    remote_records: BTreeMap<String, RemoteWorkerRecord>,
    /// The overview tasks that are `failed` because their agent said so, and not by the coordinator's word: when that
    /// agent does finish, they go to review like any other.
    given_up: BTreeSet<String>,
    /// Consecutive failed wake turns per member handle (in memory only).
    failed_turns: HashMap<String, u32>,
    /// Members whose current turn was started by a delivered (acknowledged) wake.
    /// With each, how far it had read the board by then.
    wake_turns: HashMap<String, u64>,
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
    /// The provider refused the agent's sign-in, with what it said.
    SignedOut(String),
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
            remote_records: BTreeMap::new(),
            given_up: BTreeSet::new(),
            failed_turns: HashMap::new(),
            wake_turns: HashMap::new(),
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
            remote_records: self.remote_records.clone(),
            given_up: self.given_up.clone(),
            updated_at: Some(self.plan.updated_at.clone()),
        }
    }

    /// Build a full snapshot matching `SwarmBoardState` in `src/lib/swarmBoard.ts`.
    pub fn snapshot(&self) -> SwarmSnapshot {
        self.snapshot_with(self.messages.clone())
    }

    /// The newest messages, or the newest `before` one, that fit in `max_bytes`, and how many older ones there are.
    /// One at least: a message that is longer by itself is cut.
    fn page(&self, before: Option<u64>, max_bytes: usize) -> (Vec<SwarmBoardMessage>, usize) {
        let end = before.map_or(self.messages.len(), |before| self.messages.partition_point(|m| m.seq < before));
        let (mut start, mut room) = (end, max_bytes);
        while start > 0 {
            let takes = wire_bytes(&self.messages[start - 1]);
            if takes > room {
                break;
            }
            room -= takes;
            start -= 1;
        }
        if start == end && end > 0 {
            return (vec![cut_to(self.messages[end - 1].clone(), max_bytes)], end - 1);
        }
        (self.messages[start..end].to_vec(), start)
    }

    fn snapshot_with(&self, messages: Vec<SwarmBoardMessage>) -> SwarmSnapshot {
        SwarmSnapshot {
            swarm_id: self.plan.swarm_id.clone(),
            title: self.plan.title.clone(),
            goal: self.plan.goal.clone(),
            root_dir: self.plan.root_dir.clone(),
            workers: self.plan.members.clone(),
            threads: self.plan.threads.clone(),
            messages,
            tasks: self.plan.tasks.clone(),
            last_read_seq: self.plan.last_read_seq,
            created_at: self.plan.created_at.clone(),
            updated_at: self.plan.updated_at.clone(),
            overview: self.overview.clone(),
            host_stats: Some(self.host_stats.clone()),
            superseded_by: self.plan.superseded_by.clone(),
            earlier_messages: 0,
        }
    }

    /// Build a lightweight metadata snapshot without cloning `self.messages`.
    pub fn meta(&self) -> SwarmMeta {
        SwarmMeta {
            swarm_id: self.plan.swarm_id.clone(),
            title: self.plan.title.clone(),
            goal: self.plan.goal.clone(),
            root_dir: self.plan.root_dir.clone(),
            workers: self.plan.members.clone(),
            threads: self.plan.threads.clone(),
            tasks: self.plan.tasks.clone(),
            head_seq: self.head_seq(),
            message_count: self.messages.len(),
            last_read_seq: self.plan.last_read_seq,
            created_at: self.plan.created_at.clone(),
            updated_at: self.plan.updated_at.clone(),
            overview: self.overview.clone(),
            host_stats: Some(self.host_stats.clone()),
            superseded_by: self.plan.superseded_by.clone(),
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
            superseded_by: self.plan.superseded_by.clone(),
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

    /// Slots in use under the member cap, a wake already leased to a finished worker included.
    /// Read under the swarm's lock by both a spawn and a wake, so the two never take one slot twice.
    fn held_member_slots(&self) -> usize {
        self.plan
            .members
            .iter()
            .filter(|m| holds_member_slot(m, &self.messages) || (m.is_live() && self.leased.contains_key(&m.name)))
            .count()
    }

    /// Members at work now, or being woken. One that only waits for a message takes no place from
    /// another that has one to read, whatever it reported last.
    fn members_at_work(&self) -> usize {
        self.plan
            .members
            .iter()
            .filter(|m| m.is_live() && (m.wake_mode == SwarmWakeMode::Working && m.limit_until.is_none() || self.leased.contains_key(&m.name)))
            .count()
    }

    /// The messages that would wake `member` and that it has not read, oldest first.
    fn unread_wakes(&self, member: &SwarmMember) -> Vec<&SwarmBoardMessage> {
        self.messages_after(member.wait_since.max(member.last_read_seq))
            .iter()
            .filter(|msg| concerned_by(member, msg, &self.active_channels))
            .collect()
    }

    /// Refuse a new worker when `max_members` slots are already held.
    fn ensure_member_slot(&self, max_members: Option<usize>) -> Result<()> {
        let Some(max_members) = max_members else { return Ok(()) };
        let held = self.held_member_slots();
        if held >= max_members {
            bail!(
                "Swarm member limit reached ({held}/{max_members} running). Kill a worker, wait for one to park after a [done] report, or raise orchestrator.swarmMaxMembers."
            );
        }
        Ok(())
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

    /// After `owner` reports done, move the open overview tasks it owns to `review`, so the board
    /// does not go stale until the coordinator republishes. A task shared with other owners moves
    /// only once every owner has reported done (or was killed). Tasks waiting on the person
    /// (`needs_you`) and settled ones (`review`, `done`, `failed`) are left alone. Returns the
    /// updated overview when anything changed; a later coordinator publish still overrides it.
    fn advance_owned_tasks_to_review(
        &mut self,
        owner: &str,
        now: &str,
    ) -> Option<PublishedSwarmOverview> {
        if owner == "coordinator" {
            return None;
        }
        let finished = |raw: &str| {
            let name = normalize_handle(raw);
            name == owner
                || self
                    .plan
                    .members
                    .iter()
                    .find(|m| m.name == name)
                    .is_none_or(|m| !m.is_live() || member_last_post_is_done(m, &self.messages))
        };
        let movable: Vec<usize> = self
            .overview
            .as_ref()?
            .overview
            .tasks
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                t.owners.iter().any(|o| normalize_handle(o) == owner)
                    && (matches!(t.state.as_deref(), None | Some("queued" | "active" | "blocked"))
                        || (t.state.as_deref() == Some("failed") && self.given_up.contains(&t.id)))
                    && t.owners.iter().all(|o| finished(o))
            })
            .map(|(i, _)| i)
            .collect();
        if movable.is_empty() {
            return None;
        }
        self.move_tasks(movable, "review", now)
    }

    /// `owner` could not finish: the open overview tasks that are its alone have failed. One it shares may still be
    /// done by the others. What the coordinator publishes next overrides it.
    fn fail_tasks_of(&mut self, owner: &str, now: &str) -> Option<PublishedSwarmOverview> {
        if owner == "coordinator" {
            return None;
        }
        let failed: Vec<usize> = self.overview.as_ref()?.overview.tasks.iter().enumerate()
            .filter(|(_, t)| {
                !t.owners.is_empty()
                    && t.owners.iter().all(|o| normalize_handle(o) == owner)
                    && matches!(t.state.as_deref(), None | Some("queued" | "active" | "blocked"))
            })
            .map(|(i, _)| i)
            .collect();
        if failed.is_empty() { None } else { self.move_tasks(failed, "failed", now) }
    }

    fn move_tasks(&mut self, tasks: Vec<usize>, to: &str, now: &str) -> Option<PublishedSwarmOverview> {
        let current = self.overview.as_mut()?;
        for i in tasks {
            let task = &mut current.overview.tasks[i];
            task.state = Some(to.to_string());
            if to == "failed" {
                self.given_up.insert(task.id.clone());
            } else {
                self.given_up.remove(&task.id);
            }
        }
        current.revision += 1;
        current.source = "host".to_string();
        current.updated_at = now.to_string();
        Some(current.clone())
    }

    fn persist_overview(&self) -> Result<()> {
        if let Some(ref overview) = self.overview {
            crate::store::ensure_dir(self.dir.clone())?;
            crate::store::write_json(&self.overview_path(), overview)?;
        }
        Ok(())
    }

    /// Save a turn that ended or a wake that arrived. Neither can be taken back because the disk is full: what is in
    /// memory counts, and the next save that works writes all of it.
    fn persist_what_happened(&self) {
        if let Err(err) = self.persist_state_files().and_then(|()| self.persist_host_stats()) {
            log::warn!("save the state of swarm '{}': {err:#}", self.plan.swarm_id);
        }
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
            bail!("This team's messages were changed by another program. Restart TerminalX, then send it again.");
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
        // What the host posts for a worker (a remote one's report, or how a turn ended) says
        // nothing of what that worker has read: messages that arrived during the turn still wait.
        let relayed = message.tags.iter().any(|tag| tag == REMOTE_RELAY_TAG);
        for member in &mut self.plan.members {
            if member.name == message.sender {
                member.last_post_seq = seq;
                member.last_active_at = Some(message.created_at.clone());
                if relayed {
                    continue;
                }
                // It answers what it was woken for, read or not. A message that came for it meanwhile it knows nothing
                // of: that one stays unread, and wakes it after this turn. Only what is for it, also when it waits for
                // anything: after a turn, too, talk of others does not wake it.
                let known = match self.wake_turns.get(&member.name) {
                    Some(&read) if member.last_read_seq <= read => member.last_read_seq.max(member.last_nudged_seq),
                    _ => member.last_read_seq,
                };
                let waiting = SwarmMember { wake_mode: SwarmWakeMode::Mentions, wait_since: known, ..member.clone() };
                let unseen = self.messages[self.messages.partition_point(|m| m.seq <= known)..].iter()
                    .any(|m| concerned_by(&waiting, m, &self.active_channels) && !m.tags.iter().any(|tag| tag == "brief"));
                let read = if unseen { known } else { seq };
                member.last_read_seq = member.last_read_seq.max(read);
                member.wait_since = member.wait_since.max(read);
                member.held_wake = None;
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
    sticky_tx: broadcast::Sender<SwarmStickyUpdated>,
    event_sink: Mutex<Option<EventSink>>,
    /// What [`Self::list_on_disk`] read, by folder, with how the files stood.
    looked_at: Mutex<HashMap<PathBuf, LookedAt>>,
}

/// How a swarm's files stood, and what the list says of it.
type LookedAt = ([Option<crate::store::FileStamp>; 4], SwarmSummary);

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
        let (sticky_tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            swarms_root,
            swarms: RwLock::new(HashMap::new()),
            global_tx,
            sticky_tx,
            event_sink: Mutex::new(None),
            looked_at: Mutex::new(HashMap::new()),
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

    /// Subscribe to sticky configuration updates across all scopes.
    pub fn subscribe_sticky(&self) -> broadcast::Receiver<SwarmStickyUpdated> {
        self.sticky_tx.subscribe()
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
        self.load_from_disk(None, Load::AndRepair)
    }

    /// The window's own: it holds what new teams start with, and no team. Those are the runtime's.
    #[cfg_attr(not(feature = "desktop"), allow(dead_code))]
    pub fn for_the_window() -> Self {
        let root = crate::store::root().map(|root| root.join("swarms")).unwrap_or_else(|error| {
            log::warn!("find the swarms of this profile: {error:#}");
            std::env::temp_dir().join("terminalx-swarms")
        });
        Self::empty(root)
    }

    /// What is on the disk now, all of it or `only` one swarm, to look at while no runtime answers. Nothing is
    /// written, also no half line put right: the runtime may be alive, and refuses a board that changed under it.
    #[cfg_attr(not(feature = "desktop"), allow(dead_code))]
    fn as_on_disk(&self, only: &str) -> Result<Self> {
        let copy = Self::empty(self.swarms_root.clone());
        copy.load_from_disk(Some(only), Load::Only)?;
        Ok(copy)
    }

    /// The list of what is on the disk now, for the same moments. It is asked for again and again, and boards are long:
    /// one that is as it was is not read a second time.
    #[cfg_attr(not(feature = "desktop"), allow(dead_code))]
    fn list_on_disk(&self) -> Result<Vec<SwarmSummary>> {
        let mut looked = self.looked_at.lock().unwrap_or_else(|e| e.into_inner());
        let mut found = HashMap::new();
        if self.swarms_root.exists() {
            for entry in fs::read_dir(&self.swarms_root)? {
                let dir = entry?.path();
                // Taken before the files are read: what is written meanwhile makes the next look read again.
                let stamps = ["plan.json", "checkpoint.json", "members.json", "board.jsonl"].map(|name| crate::store::file_stamp(&dir.join(name)).ok().flatten());
                if stamps[0].is_none() {
                    continue;
                }
                let known = looked.remove(&dir).filter(|(then, _)| *then == stamps);
                let summary = match known {
                    Some((_, summary)) => summary,
                    None => match load_swarm_from_dir(&dir, Load::Only) {
                        Ok(instance) => instance.summary(),
                        Err(error) => {
                            log::warn!("skipping unreadable swarm dir {}: {error:#}", dir.display());
                            continue;
                        }
                    },
                };
                found.insert(dir, (stamps, summary));
            }
        }
        *looked = found;
        let mut summaries: Vec<SwarmSummary> = looked.values().map(|(_, summary)| summary.clone()).collect();
        summaries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(summaries)
    }

    fn load_from_disk(&self, only: Option<&str>, load: Load) -> Result<usize> {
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
            if only.is_some_and(|id| entry.file_name() != id) {
                continue;
            }
            let plan_path = dir.join("plan.json");
            if !plan_path.exists() {
                continue;
            }
            match load_swarm_from_dir(&dir, load) {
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
    fn build_swarm_instance(
        &self,
        title: String,
        goal: String,
        root_dir: String,
        coordinator_model: Option<String>,
        session_id: Option<String>,
        tab_id: Option<String>,
    ) -> Result<(String, SwarmInstance)> {
        let title = title.trim().to_string();
        let goal = goal.trim().to_string();
        let root_dir = root_dir.trim().to_string();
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
            agent: None,
            model: desired_model.clone(),
            desired_model,
            applied_model: String::new(),
            effort: None,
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
            stop_pending: false,
            held_wake: None,
            limit_until: None,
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
            title,
            goal,
            root_dir,
            created_at: now.clone(),
            updated_at: now,
            members: vec![coordinator],
            tasks: Vec::new(),
            threads: vec![initial_thread],
            last_read_seq: 0,
            superseded_by: None,
        };

        let mut instance = SwarmInstance::new(plan, Vec::new(), dir);
        if !instance.coordinator_model().is_empty() {
            instance.host_stats.model = Some(instance.coordinator_model());
        }
        instance.persist_board_atomic()?;
        instance.persist_state_files()?;
        instance.persist_host_stats()?;
        Ok((swarm_id, instance))
    }

    pub fn create_swarm_with_options(
        &self,
        title: impl Into<String>,
        goal: impl Into<String>,
        root_dir: impl Into<String>,
        coordinator_model: Option<String>,
        session_id: Option<String>,
        tab_id: Option<String>,
    ) -> Result<SwarmSnapshot> {
        let (swarm_id, instance) = self.build_swarm_instance(
            title.into(),
            goal.into(),
            root_dir.into(),
            coordinator_model,
            session_id,
            tab_id,
        )?;
        let title = instance.plan.title.clone();
        let goal = instance.plan.goal.clone();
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

    /// Start a consecutive Swarm task on `(session_id, tab_id)`, cleanly superseding any prior
    /// swarm bound to that coordinator tab while preserving the prior swarm's history on disk.
    ///
    /// Refuses when non-coordinator workers in the prior swarm are still actively `Working`
    /// unless `force` is true.
    #[allow(clippy::too_many_arguments)]
    pub fn start_new_task_on_coordinator(
        &self,
        session_id: impl Into<String>,
        tab_id: impl Into<String>,
        root_dir: impl Into<String>,
        title: impl Into<String>,
        goal: impl Into<String>,
        model: Option<String>,
        force: bool,
    ) -> Result<SwarmSnapshot> {
        let session_id = session_id.into().trim().to_string();
        let tab_id = tab_id.into().trim().to_string();
        if session_id.is_empty() || tab_id.is_empty() {
            bail!("session_id and tab_id are required to start a coordinator task");
        }
        let root_dir = root_dir.into().trim().to_string();
        let title = title.into();
        let goal = goal.into();
        if title.trim().is_empty() {
            bail!("swarm title cannot be empty");
        }
        if goal.trim().is_empty() {
            bail!("swarm goal cannot be empty");
        }

        let (snapshot, new_tx, retired) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let mut matches: Vec<(String, String)> = Vec::new();
            for (swarm_id, inst) in swarms.iter() {
                if inst.plan.superseded_by.is_some() {
                    continue;
                }
                for member in &inst.plan.members {
                    if member.is_live()
                        && member.session_id.as_deref() == Some(session_id.as_str())
                        && member.tab_id.as_deref() == Some(tab_id.as_str())
                    {
                        matches.push((swarm_id.clone(), member.name.clone()));
                    }
                }
            }
            matches.sort();
            let previous_swarm_id = if let Some((existing_swarm_id, member_name)) = matches.into_iter().next() {
                if member_name != "coordinator" {
                    bail!(
                        "tab ({session_id}/{tab_id}) is already bound to '@{member_name}' in swarm '{existing_swarm_id}'"
                    );
                }
                let inst = swarms
                    .get(&existing_swarm_id)
                    .ok_or_else(|| anyhow!("swarm '{existing_swarm_id}' not found"))?;
                let active_count = inst
                    .plan
                    .members
                    .iter()
                    .filter(|m| {
                        m.name != "coordinator"
                            && m.is_live()
                            && (m.state == SwarmMemberState::Working || inst.leased.contains_key(&m.name))
                    })
                    .count();
                if active_count > 0 && !force {
                    bail!(
                        "Swarm '{existing_swarm_id}' still has {active_count} running worker(s). Wait for them to finish, or confirm interrupting them to start a new task."
                    );
                }
                Some(existing_swarm_id)
            } else {
                None
            };

            let (new_swarm_id, new_instance) = self.build_swarm_instance(
                title,
                goal,
                root_dir,
                model,
                Some(session_id),
                Some(tab_id),
            )?;
            let new_snap = new_instance.snapshot();
            let new_tx = new_instance.tx.clone();

            let retired = if let Some(prev_id) = previous_swarm_id {
                let now = Utc::now().to_rfc3339();
                let prev_inst = swarms
                    .get_mut(&prev_id)
                    .ok_or_else(|| anyhow!("swarm '{prev_id}' not found"))?;
                let prev_root = prev_inst.plan.root_dir.clone();
                let prev_worktrees_dir = prev_inst.worktrees_dir();
                let mut killed_members: Vec<SwarmMember> = Vec::new();
                prev_inst.plan.superseded_by = Some(new_swarm_id.clone());
                prev_inst.plan.updated_at = now.clone();
                for m in &mut prev_inst.plan.members {
                    if m.is_live() {
                        m.mark_killed();
                        m.last_active_at = Some(now.clone());
                        killed_members.push(m.clone());
                    }
                }
                prev_inst.pending.clear();
                prev_inst.leased.clear();
                prev_inst.failed_turns.clear();
                prev_inst.wake_turns.clear();
                prev_inst.refresh_host_busy_flag();
                prev_inst.persist_state_files()?;
                prev_inst.persist_host_stats()?;
                Some((
                    prev_id,
                    prev_root,
                    prev_worktrees_dir,
                    killed_members,
                    prev_inst.tx.clone(),
                ))
            } else {
                None
            };

            swarms.insert(new_swarm_id, new_instance);
            (new_snap, new_tx, retired)
        };

        if let Some((prev_id, prev_root, prev_worktrees_dir, killed_members, prev_tx)) = retired {
            for member in killed_members {
                if member.name != "coordinator" {
                    remove_own_workspace(&prev_id, &member, &prev_root, &prev_worktrees_dir);
                }
                self.emit_event(
                    Some(&prev_tx),
                    SwarmBoardEvent::MemberKilled {
                        swarm_id: prev_id.clone(),
                        name: member.name,
                    },
                );
            }
        }

        self.emit_event(
            Some(&new_tx),
            SwarmBoardEvent::SwarmCreated {
                swarm_id: snapshot.swarm_id.clone(),
                title: snapshot.title.clone(),
                goal: snapshot.goal.clone(),
            },
        );

        Ok(snapshot)
    }

    /// A member joins the board before its chat exists, and an open window knows only what it was sent. It gets the
    /// member again once the two are tied: what it says of the chat, such as that it waits for an answer, needs the tie.
    fn tell_member_bound(&self, tx: &broadcast::Sender<SwarmBoardEvent>, swarm_id: &str, member: &SwarmMember) {
        self.emit_event(Some(tx), SwarmBoardEvent::MemberAdded { swarm_id: swarm_id.to_string(), member: Box::new(member.clone()) });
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
        let tx = inst.tx.clone();
        drop(swarms);
        self.tell_member_bound(&tx, swarm_id, &updated);
        Ok(updated)
    }

    /// Rebind a local member's `(session_id, tab_id)` ONLY if the live slot still matches
    /// `expected_member_id`, preventing provider-switch races against concurrent replacement.
    pub fn bind_member_tab_if_member_id(
        &self,
        swarm_id: &str,
        name: &str,
        expected_member_id: &str,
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
        if member.id != expected_member_id || !member.is_live() {
            bail!("member '@{handle}' was replaced or killed before tab rebind completed");
        }
        member.session_id = Some(session_id);
        member.tab_id = Some(tab_id);
        member.last_active_at = Some(now.clone());
        let updated = member.clone();
        inst.plan.updated_at = now;
        inst.persist_state_files()?;
        let tx = inst.tx.clone();
        drop(swarms);
        self.tell_member_bound(&tx, swarm_id, &updated);
        Ok(updated)
    }

    /// Bind a remote worker's `(session_id, tab_id, machine_target, worktree_path)` on the roster.
    pub fn bind_remote_worker(
        &self,
        swarm_id: &str,
        name: &str,
        session_id: impl Into<String>,
        tab_id: impl Into<String>,
        machine_target: SwarmMachineTarget,
        worktree_path: Option<String>,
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
        member.machine_target = machine_target;
        if let Some(wt) = worktree_path
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
        {
            member.worktree_path = Some(wt);
        }
        member.last_active_at = Some(now.clone());
        let updated = member.clone();
        inst.plan.updated_at = now;
        inst.persist_state_files()?;
        let tx = inst.tx.clone();
        drop(swarms);
        self.tell_member_bound(&tx, swarm_id, &updated);
        Ok(updated)
    }

    /// Bind a remote worker's `(session_id, tab_id)` only if the live member still matches
    /// `expected_member_id`, preventing stale bindings after a concurrent kill/replacement.
    #[allow(clippy::too_many_arguments)]
    pub fn bind_remote_worker_if_member_id(
        &self,
        swarm_id: &str,
        name: &str,
        expected_member_id: &str,
        session_id: impl Into<String>,
        tab_id: impl Into<String>,
        machine_target: SwarmMachineTarget,
        worktree_path: Option<String>,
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
            .find(|m| m.name == handle && m.id == expected_member_id && m.is_live())
            .ok_or_else(|| {
                anyhow!("live member '@{handle}' no longer matches original spawn identity")
            })?;
        member.session_id = Some(session_id);
        member.tab_id = Some(tab_id);
        member.machine_target = machine_target;
        if let Some(wt) = worktree_path
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
        {
            member.worktree_path = Some(wt);
        }
        member.last_active_at = Some(now.clone());
        let updated = member.clone();
        inst.plan.updated_at = now;
        inst.persist_state_files()?;
        let tx = inst.tx.clone();
        drop(swarms);
        self.tell_member_bound(&tx, swarm_id, &updated);
        Ok(updated)
    }

    /// Populate a member's `agent` and/or `effort` metadata when currently unset.
    pub fn set_member_agent_and_effort_if_unset(
        &self,
        swarm_id: &str,
        name: &str,
        agent: Option<String>,
        effort: Option<String>,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        let normalized_agent = match agent {
            Some(a) => normalize_swarm_agent(&a)?,
            None => None,
        };
        let normalized_effort = match effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(e) => Some(normalize_swarm_effort(e)?),
            None => None,
        };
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
        let mut changed = false;
        if member.agent.is_none() && normalized_agent.is_some() {
            member.agent = normalized_agent;
            changed = true;
        }
        if member.effort.is_none() && normalized_effort.is_some() {
            member.effort = normalized_effort;
            changed = true;
        }
        let updated = member.clone();
        if changed {
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
        }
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
            if inst.plan.superseded_by.is_some() {
                continue;
            }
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

    /// Whether `(session_id, tab_id)` belongs to a live, non-superseded swarm that currently
    /// has at least one other live worker actively running (`Working`) or holding a wake lease.
    /// Used to keep a parked coordinator session in "Running" instead of dropping to Idle while
    /// its swarm workers (local or remote) are still executing.
    pub fn tab_has_active_swarm_workers(&self, session_id: &str, tab_id: &str) -> bool {
        let sid = session_id.trim();
        let tid = tab_id.trim();
        if sid.is_empty() || tid.is_empty() {
            return false;
        }
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        for inst in swarms.values() {
            if inst.plan.superseded_by.is_some() {
                continue;
            }
            let Some(bound) = inst.plan.members.iter().find(|m| {
                m.is_live()
                    && m.session_id.as_deref() == Some(sid)
                    && m.tab_id.as_deref() == Some(tid)
            }) else {
                continue;
            };
            let has_active_other = inst.plan.members.iter().any(|m| {
                m.name != bound.name
                    && m.is_live()
                    && (m.state == SwarmMemberState::Working || inst.leased.contains_key(&m.name))
            });
            if has_active_other {
                return true;
            }
        }
        false
    }

    /// Whether `(session_id, tab_id)` has an in-flight wake lease or unread pending
    /// wake waiting to be dispatched to it on its live, non-superseded swarm.
    pub fn tab_has_pending_swarm_wake(&self, session_id: &str, tab_id: &str) -> bool {
        let sid = session_id.trim();
        let tid = tab_id.trim();
        if sid.is_empty() || tid.is_empty() {
            return false;
        }
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        for inst in swarms.values() {
            if inst.plan.superseded_by.is_some() {
                continue;
            }
            let Some(bound) = inst.plan.members.iter().find(|m| {
                m.is_live()
                    && m.session_id.as_deref() == Some(sid)
                    && m.tab_id.as_deref() == Some(tid)
            }) else {
                continue;
            };
            if inst.leased.contains_key(&bound.name)
                || inst.pending.get(&bound.name).is_some_and(|&through| through > bound.wait_since)
            {
                return true;
            }
        }
        false
    }

    /// Whether any live, non-superseded swarm currently has at least one non-coordinator
    /// worker actively running (`Working`) or holding a wake lease.
    pub fn has_any_active_swarm_workers(&self) -> bool {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        swarms.values().any(|inst| {
            inst.plan.superseded_by.is_none()
                && inst.plan.members.iter().any(|m| {
                    m.name != "coordinator"
                        && m.is_live()
                        && (m.state == SwarmMemberState::Working
                            || inst.leased.contains_key(&m.name))
                })
        })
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
        self.add_worker_in_workspace(
            swarm_id,
            name,
            role,
            model,
            workspace_mode,
            brief,
            machine_target,
            owned_slice,
            thread_id,
            &WorkerWorkspaceRequest::default(),
        )
    }

    /// [`Self::add_worker_with_options`] working in an explicit workspace (`cwd`, a worktree of
    /// the same repository) and, for `branch` mode, branching from `base_ref`.
    #[allow(clippy::too_many_arguments)]
    pub fn add_worker_in_workspace(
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
        workspace: &WorkerWorkspaceRequest,
    ) -> Result<SwarmMember> {
        self.add_worker_within(
            swarm_id,
            name,
            role,
            model,
            workspace_mode,
            brief,
            machine_target,
            owned_slice,
            thread_id,
            workspace,
            None,
        )
    }

    /// [`Self::add_worker_in_workspace`] refused when `max_members` slots are already held
    /// ([`holds_member_slot`], a leased wake included). The count and the add happen under the
    /// swarm's write lock, the one [`Self::take_wake_within`] leases under, so a spawn and a wake
    /// never both take the last slot.
    #[allow(clippy::too_many_arguments)]
    pub fn add_worker_within(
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
        workspace: &WorkerWorkspaceRequest,
        max_members: Option<usize>,
    ) -> Result<SwarmMember> {
        self.add_worker_configured(
            swarm_id,
            name,
            role,
            None,
            model,
            None,
            workspace_mode,
            brief,
            machine_target,
            owned_slice,
            thread_id,
            workspace,
            max_members,
        )
    }

    /// [`Self::add_worker_within`] with heterogeneous `agent` and `effort` metadata.
    #[allow(clippy::too_many_arguments)]
    pub fn add_worker_configured(
        &self,
        swarm_id: &str,
        name: impl Into<String>,
        role: impl Into<String>,
        agent: Option<String>,
        model: impl Into<String>,
        effort: Option<String>,
        workspace_mode: SwarmWorkspaceMode,
        brief: impl Into<String>,
        machine_target: Option<SwarmMachineTarget>,
        owned_slice: Option<String>,
        thread_id: Option<String>,
        workspace: &WorkerWorkspaceRequest,
        max_members: Option<usize>,
    ) -> Result<SwarmMember> {
        let handle = validate_handle(&name.into())?;
        let role_raw = role.into();
        let role = if role_raw.trim().is_empty() {
            "Worker".to_string()
        } else {
            role_raw.trim().to_string()
        };
        let resolved_agent = match agent {
            Some(a) => normalize_swarm_agent(&a)?,
            None => None,
        };
        let resolved_effort = match effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(e) => Some(normalize_swarm_effort(e)?),
            None => None,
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
        let (root_dir, worktrees_dir, default_thread_id, inherited_model, coordinator_agent) = {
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
            if inst.plan.members.iter().any(|m| m.name == handle && m.stop_pending) {
                bail!(
                    "an earlier worker '@{handle}' may still be running on a device that is away. It is stopped when the device connects again. Pick another name until then, or kill '@{handle}' again to forget it and free its name: its agent may then keep running on the device."
                );
            }
            // Early, before a worktree is made; checked again under the write lock below.
            inst.ensure_member_slot(max_members)?;
            let fallback_thread = inst.plan.threads.first().map(|t| t.id.clone());
            let coord_agent = inst
                .plan
                .members
                .iter()
                .find(|m| m.name == "coordinator")
                .and_then(|m| m.agent.clone());
            (
                inst.plan.root_dir.clone(),
                inst.worktrees_dir(),
                fallback_thread,
                inst.coordinator_model(),
                coord_agent,
            )
        };

        let same_agent_as_coordinator = match (resolved_agent.as_deref(), coordinator_agent.as_deref()) {
            (None, _) => true,
            (Some(a), Some(c)) => a.eq_ignore_ascii_case(c),
            (Some(_), None) => false,
        };
        let resolved_model = if !explicit_model.is_empty() {
            explicit_model
        } else if same_agent_as_coordinator {
            inherited_model
        } else {
            String::new()
        };

        let resolved_machine_target = machine_target.unwrap_or_default();
        let worktree_path = if resolved_machine_target.kind.is_local() {
            prepare_worker_workspace(
                swarm_id,
                &handle,
                &root_dir,
                &worktrees_dir,
                workspace_mode,
                workspace,
            )?
        } else {
            None
        };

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
            agent: resolved_agent,
            model: resolved_model.clone(),
            desired_model: resolved_model,
            applied_model: String::new(),
            effort: resolved_effort,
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
            machine_target: resolved_machine_target,
            last_active_at: Some(now.clone()),
            active_thread_id: effective_thread.clone(),
            last_post_seq: 0,
            brief: Some(brief.clone()),
            stop_pending: false,
            held_wake: None,
            limit_until: None,
        };
        member.sync_model();

        let tx = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            if let Err(full) = inst.ensure_member_slot(max_members) {
                drop(swarms);
                // The worktree just made for it holds nothing yet.
                remove_own_workspace(swarm_id, &member, &root_dir, &worktrees_dir);
                return Err(full);
            }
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
        self.switch_model_with_options(swarm_id, name, model, None, None)
    }

    /// Switch a live member's desired `model`, `agent` (harness), and/or `effort`.
    ///
    /// - When `model` is `Some(m)` (non-empty), updates `desired_model`, clears `applied_model`,
    ///   and syncs `model`.
    /// - When `model` is `None` AND neither `agent` nor `effort` is given, inherits
    ///   `@coordinator`'s effective model for workers (preserving legacy reset behavior).
    /// - When `agent` is `Some(a)` (non-empty), updates `member.agent`.
    /// - When `effort` is `Some(e)` (non-empty), validates against [`VALID_SWARM_EFFORTS`] and
    ///   updates `member.effort`.
    pub fn switch_model_with_options(
        &self,
        swarm_id: &str,
        name: &str,
        model: Option<String>,
        agent: Option<String>,
        effort: Option<String>,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        let next_agent = match agent {
            Some(a) => normalize_swarm_agent(&a)?,
            None => None,
        };
        let next_effort = match effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(e) => Some(normalize_swarm_effort(e)?),
            None => None,
        };
        let requested_model = model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty());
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
            let switching_agent = next_agent.as_deref().is_some_and(|next| {
                member
                    .agent
                    .as_deref()
                    .is_some_and(|prev| !prev.eq_ignore_ascii_case(next))
            });
            if let Some(m) = requested_model {
                member.desired_model = m;
                member.applied_model.clear();
                member.sync_model();
                if switching_agent && next_effort.is_none() {
                    member.effort = None;
                }
            } else if switching_agent {
                // Switching to a different provider without an explicit model resets
                // the prior provider's model (and effort if unspecified) rather than
                // carrying incompatible model/effort values across providers.
                member.desired_model.clear();
                member.applied_model.clear();
                member.sync_model();
                if next_effort.is_none() {
                    member.effort = None;
                }
            } else if next_agent.is_none() && next_effort.is_none() {
                member.desired_model = if handle != "coordinator" {
                    coord_model
                } else {
                    String::new()
                };
                member.applied_model.clear();
                member.sync_model();
            }
            if let Some(a) = next_agent {
                member.agent = Some(a);
            }
            if let Some(e) = next_effort {
                member.effort = Some(e);
            }
            member.last_active_at = Some(now.clone());
            let updated = member.clone();
            if handle == "coordinator" {
                inst.host_stats.model = if updated.effective_model().is_empty() {
                    None
                } else {
                    Some(updated.effective_model().to_string())
                };
                if let Some(ref a) = updated.agent {
                    inst.host_stats.adapter = Some(a.clone());
                }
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
                agent: updated.agent.clone(),
                effort: updated.effort.clone(),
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
                agent: updated.agent.clone(),
                effort: updated.effort.clone(),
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
    /// moving the author's `last_read_seq` and `wait_since` along unless a message waits for it, enqueuing coalesced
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
        let is_failed = !is_done && parse_failed_marker(&text);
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
                // It stands on the board now, so it is sent, whatever becomes of the files beside it: said to have
                // failed, it would be sent again and stand there twice. A start takes what is newer than they are
                // from the board itself.
                inst.apply_message(message.clone());
                // A done report moves the author's open overview tasks to review (tasks
                // waiting on the person stay open) and the live UI gets the new overview.
                if is_done {
                    updated_overview = inst.advance_owned_tasks_to_review(&sender, &now);
                } else if is_failed {
                    updated_overview = inst.fail_tasks_of(&sender, &now);
                }
                let kept = inst.persist_state_files().and_then(|()| if updated_overview.is_some() { inst.persist_overview() } else { Ok(()) });
                if let Err(error) = kept {
                    log::warn!("save the state of swarm '{swarm_id}' after a message: {error:#}");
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
    /// Peek scoped unread board messages for `name` up to `through` WITHOUT advancing
    /// `last_read_seq` (used by remote wake delivery before dispatch succeeds).
    pub fn peek_for_member(
        &self,
        swarm_id: &str,
        name: &str,
        since: u64,
        through: u64,
        limit: usize,
    ) -> Result<Vec<SwarmBoardMessage>> {
        let handle = normalize_handle(name);
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let active_channels = inst.active_channels.clone();
        let member = inst
            .plan
            .members
            .iter()
            .find(|m| m.name == handle)
            .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
        let messages = inst
            .messages_after(since)
            .iter()
            .filter(|m| m.seq <= through && member_sees_message(member, m, &active_channels))
            .take(limit)
            .cloned()
            .collect();
        Ok(messages)
    }

    /// Advance a member's persisted `last_read_seq` monotonically through `seq` after
    /// confirmed remote delivery.
    pub fn advance_read_cursor(&self, swarm_id: &str, name: &str, seq: u64) -> Result<()> {
        let handle = normalize_handle(name);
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
        if seq > member.last_read_seq {
            let now = Utc::now().to_rfc3339();
            member.last_read_seq = seq;
            member.last_active_at = Some(now.clone());
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
        }
        Ok(())
    }

    /// A worker gets its brief as its first prompt, so the board's copy counts as read.
    pub fn mark_brief_delivered(&self, swarm_id: &str, name: &str) -> Result<()> {
        let handle = normalize_handle(name);
        let brief_seq = {
            let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
            swarms
                .get(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?
                .messages
                .iter()
                .rev()
                .find(|m| m.tags.iter().any(|tag| tag == "brief") && m.mentions.contains(&handle))
                .map(|m| m.seq)
        };
        match brief_seq {
            Some(seq) => self.advance_read_cursor(swarm_id, &handle, seq),
            None => Ok(()),
        }
    }

    fn change_remote_record(
        &self,
        swarm_id: &str,
        member_id: &str,
        change: impl FnOnce(&mut RemoteWorkerRecord),
    ) -> Result<()> {
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        // A reused name gives its place on the roster to a new member: the old one's record goes.
        let members = &inst.plan.members;
        inst.remote_records.retain(|id, _| members.iter().any(|m| &m.id == id));
        change(inst.remote_records.entry(member_id.to_string()).or_default());
        // In memory it counts already, and the next save that works writes it: a full disk is no reason not to wake.
        if let Err(error) = inst.persist_checkpoint() {
            log::warn!("save what is known of a remote worker of swarm '{swarm_id}': {error:#}");
        }
        Ok(())
    }

    fn remote_record(&self, swarm_id: &str, member_id: &str) -> Option<RemoteWorkerRecord> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        swarms.get(swarm_id)?.remote_records.get(member_id).cloned()
    }

    /// Remember the project a remote worker is started in, for when it has to be started again.
    pub fn set_remote_project(&self, swarm_id: &str, member_id: &str, project: Option<String>) -> Result<()> {
        self.change_remote_record(swarm_id, member_id, |record| record.project = project)
    }

    /// The project a remote worker was started in, when the coordinator named one.
    pub fn remote_project(&self, swarm_id: &str, member_id: &str) -> Option<String> {
        self.remote_record(swarm_id, member_id)?.project
    }

    /// Remember that the turn that ended at event `turn_seq` of `tab_id` was taken.
    pub fn record_remote_turn(&self, swarm_id: &str, member_id: &str, tab_id: &str, turn_seq: u64) -> Result<()> {
        self.change_remote_record(swarm_id, member_id, |record| {
            record.reported_turn = Some((tab_id.to_string(), turn_seq));
        })
    }

    /// Remember that the messages after `since` up to `through` go to a remote worker now.
    /// Returns how far to send: messages that got no answer go out again by themselves, since the
    /// device knows them by their range and would take them with a newer one as another task.
    pub fn begin_remote_wake(&self, swarm_id: &str, member_id: &str, tab_id: &str, since: u64, through: u64) -> Result<u64> {
        let mut send_through = through;
        self.change_remote_record(swarm_id, member_id, |record| match &record.open_wake {
            Some(open) if open.tab_id == tab_id && open.since == since => send_through = open.through,
            _ => record.open_wake = Some(OpenRemoteWake { tab_id: tab_id.to_string(), since, through, turn_ended: false }),
        })?;
        Ok(send_through)
    }

    /// Whether the turn that ended at event `turn_seq` of `tab_id` was taken before. Another
    /// tab, as after a provider switch, counts its events from the start again.
    pub fn remote_turn_reported(&self, swarm_id: &str, member_id: &str, tab_id: &str, turn_seq: u64) -> bool {
        self.remote_record(swarm_id, member_id)
            .and_then(|record| record.reported_turn)
            .is_some_and(|(tab, last)| tab == tab_id && turn_seq <= last)
    }

    /// A worker was killed while its device was still starting it, and the agent that came of it
    /// could not be stopped: keep where it runs, so it is stopped when the device answers.
    /// `false` when the worker is not a killed member of the swarm.
    pub fn remember_unstopped_worker(
        &self,
        swarm_id: &str,
        member_id: &str,
        session_id: &str,
        tab_id: &str,
        machine_target: SwarmMachineTarget,
    ) -> Result<bool> {
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let Some(member) = inst.plan.members.iter_mut().find(|m| m.id == member_id && !m.is_live()) else {
            return Ok(false);
        };
        member.session_id = Some(session_id.to_string());
        member.tab_id = Some(tab_id.to_string());
        member.machine_target = machine_target;
        member.stop_pending = true;
        inst.plan.updated_at = Utc::now().to_rfc3339();
        inst.persist_state_files()?;
        Ok(true)
    }

    #[cfg(test)]
    pub(crate) fn set_last_active_for_tests(&self, swarm_id: &str, name: &str, at: chrono::DateTime<Utc>) {
        let mut swarms = self.swarms.write().unwrap();
        let member = swarms.get_mut(swarm_id).unwrap().plan.members.iter_mut().find(|m| m.name == name).unwrap();
        member.last_active_at = Some(at.to_rfc3339());
    }

    /// Remember (or forget) that a killed remote worker's agent still has to be stopped.
    pub fn set_stop_pending(&self, swarm_id: &str, member_id: &str, pending: bool) -> Result<()> {
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        if let Some(member) = inst.plan.members.iter_mut().find(|m| m.id == member_id) {
            if member.stop_pending != pending {
                member.stop_pending = pending;
                inst.plan.updated_at = Utc::now().to_rfc3339();
                inst.persist_state_files()?;
            }
        }
        Ok(())
    }

    pub fn read_for_member(
        &self,
        swarm_id: &str,
        name: &str,
        since: u64,
        limit: Option<usize>,
    ) -> Result<MemberBoardRead> {
        self.read_visible(swarm_id, name, since, limit, false)
    }

    /// [`Self::read_for_member`] of at most `limit` messages; when there are more, the read
    /// cursor moves only through the last one returned, so the rest stay unread.
    pub fn read_for_member_keeping_rest(
        &self,
        swarm_id: &str,
        name: &str,
        since: u64,
        limit: usize,
    ) -> Result<MemberBoardRead> {
        self.read_visible(swarm_id, name, since, Some(limit), true)
    }

    /// The newest messages `name` sees, at most `limit` of them and no more than fit in one answer, oldest first. For
    /// one that has read all and asks for the board: nothing changes by it.
    pub fn newest_for_member(&self, swarm_id: &str, name: &str, limit: usize) -> Result<MemberBoardRead> {
        let handle = normalize_handle(name);
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms.get(swarm_id).ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let member = inst.plan.members.iter().find(|m| m.name == handle)
            .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
        let mut messages: Vec<SwarmBoardMessage> = inst.messages.iter().rev()
            .filter(|m| member_sees_message(member, m, &inst.active_channels)).take(limit).cloned().collect();
        messages.truncate(fit_one_read(messages.iter()));
        messages.reverse();
        Ok(MemberBoardRead { messages, head: inst.head_seq(), roster: inst.plan.members.clone(), more: false })
    }

    /// [`Self::read_for_member`]; with `keep_rest_unread`, a read that `limit` or [`BOARD_READ_BYTES`]
    /// cuts short moves the read cursor only through the last message returned, so the rest stay unread.
    fn read_visible(
        &self,
        swarm_id: &str,
        name: &str,
        since: u64,
        limit: Option<usize>,
        keep_rest_unread: bool,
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
        let mut messages: Vec<SwarmBoardMessage> = match limit {
            Some(max) => visible_iter.take(max.saturating_add(1)).collect(),
            None => visible_iter.collect(),
        };
        let mut more = limit.is_some_and(|max| messages.len() > max);
        if let Some(max) = limit.filter(|_| more) {
            messages.truncate(max);
        }
        if keep_rest_unread && !messages.is_empty() {
            let fit = fit_one_read(messages.iter());
            more |= fit < messages.len();
            messages.truncate(fit);
        }

        inst.failed_turns.remove(&handle);
        let prev_read = inst.plan.members[member_idx].last_read_seq;
        let read_through = match messages.last() {
            Some(last) if more && keep_rest_unread => last.seq,
            _ => head,
        };
        let next_read = prev_read.max(read_through);
        if next_read > prev_read {
            let now = Utc::now().to_rfc3339();
            inst.plan.members[member_idx].last_read_seq = next_read;
            inst.plan.members[member_idx].held_wake = None;
            inst.plan.members[member_idx].last_active_at = Some(now.clone());
            inst.plan.updated_at = now;
            // They are handed over all the same: refused now, they would count as read and never be shown.
            if let Err(error) = inst.persist_state_files() {
                log::warn!("save how far '@{handle}' has read in swarm '{swarm_id}': {error:#}");
            }
        }

        Ok(MemberBoardRead {
            messages,
            head,
            roster: inst.plan.members.clone(),
            more,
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

    /// Read a delivered wake that `name` has not read yet, so it can park. Returns `None` when
    /// nothing delivered is unread; otherwise the messages visible to it since its read cursor,
    /// at most [`SWARM_WAIT_CATCH_UP_LIMIT`]. The cursor then covers the board head, or, when
    /// more follow (`more`), only the last message returned.
    pub fn catch_up_before_park(
        &self,
        swarm_id: &str,
        name: &str,
    ) -> Result<Option<MemberBoardRead>> {
        let handle = normalize_handle(name);
        let since = {
            let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let member = inst
                .plan
                .members
                .iter()
                .find(|m| m.name == handle)
                .ok_or_else(|| anyhow!("member '@{handle}' not found in swarm '{swarm_id}'"))?;
            if member.last_read_seq >= member.last_nudged_seq {
                return Ok(None);
            }
            member.last_read_seq
        };
        self.read_visible(swarm_id, &handle, since, Some(SWARM_WAIT_CATCH_UP_LIMIT), true)
            .map(Some)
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

        let (updated, tx, advanced) = {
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
            // Parking after a done report settles the member's open overview tasks too.
            let advanced =
                if member_last_post_is_done(&inst.plan.members[member_idx], &inst.messages) {
                    inst.advance_owned_tasks_to_review(&handle, &now)
                } else {
                    None
                };
            inst.plan.updated_at = now;
            let updated = inst.plan.members[member_idx].clone();
            // It waits, whether that could be saved or not. Told that it does not, it would ask again without end.
            inst.persist_what_happened();
            if advanced.is_some() {
                if let Err(error) = inst.persist_overview() {
                    log::warn!("save the overview of swarm '{swarm_id}': {error:#}");
                }
            }
            (updated, inst.tx.clone(), advanced)
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberStateChanged {
                swarm_id: swarm_id.to_string(),
                name: updated.name.clone(),
                state: updated.state,
            },
        );
        if let Some(overview) = advanced {
            self.emit_event(
                Some(&tx),
                SwarmBoardEvent::OverviewPublished {
                    swarm_id: swarm_id.to_string(),
                    overview,
                },
            );
        }

        Ok(updated)
    }

    /// The members with a wake waiting and the tabs they are bound to, so whether each tab is
    /// busy can be read before [`Self::take_wake_within`] takes the board's lock: a tab's
    /// lock is never waited on under it.
    pub fn pending_wake_tabs(&self, swarm_id: &str) -> Vec<(String, String, String)> {
        self.pending_wake_targets(swarm_id)
            .into_iter()
            .map(|(name, sid, tid, _)| (name, sid, tid))
            .collect()
    }

    /// Pending wake targets paired with each member's exact pending sequence number.
    pub fn pending_wake_sequences(&self, swarm_id: &str) -> Vec<(String, u64)> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let Some(inst) = swarms.get(swarm_id) else {
            return Vec::new();
        };
        inst.pending
            .iter()
            .filter_map(|(name, seq)| {
                inst.plan
                    .members
                    .iter()
                    .find(|m| &m.name == name && m.session_id.is_some() && m.tab_id.is_some())
                    .map(|m| (m.name.clone(), *seq))
            })
            .collect()
    }

    /// Pending wake targets including each member's [`SwarmMachineTarget`].
    pub fn pending_wake_targets(
        &self,
        swarm_id: &str,
    ) -> Vec<(String, String, String, SwarmMachineTarget)> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let Some(inst) = swarms.get(swarm_id) else {
            return Vec::new();
        };
        inst.pending
            .keys()
            .filter_map(|name| inst.plan.members.iter().find(|m| &m.name == name))
            .filter(|m| m.is_live())
            .filter_map(|m| {
                Some((
                    m.name.clone(),
                    m.session_id.clone()?,
                    m.tab_id.clone()?,
                    m.machine_target.clone(),
                ))
            })
            .collect()
    }

    /// Look up the [`SwarmMachineTarget`] recorded for `name` in `swarm_id`.
    pub fn member_machine_target(&self, swarm_id: &str, name: &str) -> Option<SwarmMachineTarget> {
        let handle = normalize_handle(name);
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        swarms
            .get(swarm_id)?
            .plan
            .members
            .iter()
            .find(|m| m.name == handle)
            .map(|m| m.machine_target.clone())
    }

    /// [`Self::take_wake_if`] under the swarm member cap.
    pub fn take_wake_within<F>(&self, swarm_id: &str, max_members: usize, available_fn: F) -> Option<SwarmWake>
    where
        F: FnMut(&SwarmMember) -> bool,
    {
        self.take_wake_capped(swarm_id, Some(max_members), available_fn)
    }

    /// Deterministically lease one coalesced wake for an idle, non-leased member in sorted
    /// member-name order, assigning a monotonic `lease: u64`.
    pub fn take_wake_if<F>(&self, swarm_id: &str, available_fn: F) -> Option<SwarmWake>
    where
        F: FnMut(&SwarmMember) -> bool,
    {
        self.take_wake_capped(swarm_id, None, available_fn)
    }

    /// [`Self::take_wake_if`]; with `max_members`, a worker's wake waits while that many members
    /// are at work, and the one whose messages came first goes first. The coordinator never
    /// waits: the others' reports go to it.
    fn take_wake_capped<F>(&self, swarm_id: &str, max_members: Option<usize>, mut available_fn: F) -> Option<SwarmWake>
    where
        F: FnMut(&SwarmMember) -> bool,
    {
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms.get_mut(swarm_id)?;
        let full = max_members.is_some_and(|max| inst.members_at_work() >= max);
        let mut waiting: Vec<(String, u64)> = inst.pending.iter().map(|(name, &through)| (name.clone(), through)).collect();
        if max_members.is_some() {
            waiting.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        }

        // Collect dead/stale entries to prune and locate the first available member in sorted order.
        let mut stale_keys = Vec::new();
        let mut chosen: Option<(String, u64, Option<String>, Option<String>)> = None;

        for (member_name, through) in &waiting {
            let through = *through;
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
            if full && member.name != "coordinator" {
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

    /// The workers whose wake waits only because `max_members` members are at work already.
    pub fn waiting_for_a_place(&self, swarm_id: &str, max_members: usize) -> Vec<String> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let Some(inst) = swarms.get(swarm_id).filter(|inst| inst.members_at_work() >= max_members) else {
            return Vec::new();
        };
        inst.pending
            .keys()
            .filter(|name| name.as_str() != "coordinator" && !inst.leased.contains_key(*name))
            .filter(|name| inst.plan.members.iter().any(|m| &m.name == *name && m.is_live() && m.wake_mode != SwarmWakeMode::Working))
            .cloned()
            .collect()
    }

    /// Note on `name` that messages wait for it and why. Returns the member that wrote the oldest of
    /// them when this was not known yet, so that it is told once; `None` otherwise, when nothing
    /// waits, or when only the board's own lines or a person's do.
    pub fn hold_wake(&self, swarm_id: &str, name: &str, reason: HeldWakeReason) -> Result<Option<String>> {
        let handle = normalize_handle(name);
        let (updated, tx, sender) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let Some(idx) = inst.plan.members.iter().position(|m| m.name == handle && m.is_live()) else {
                return Ok(None);
            };
            // Signed out, no other reason is worth telling: it would not go on without it.
            if reason != HeldWakeReason::SignedOut && inst.plan.members[idx].is_signed_out() {
                return Ok(None);
            }
            let waiting = inst.unread_wakes(&inst.plan.members[idx]);
            if waiting.is_empty() {
                return Ok(None);
            }
            let sender = waiting.iter().map(|msg| &msg.sender).find(|sender| inst.plan.members.iter().any(|m| m.is_live() && &m.name == *sender)).cloned();
            let unread = waiting.len() as u64;
            let now = Utc::now().to_rfc3339();
            let known = inst.plan.members[idx].held_wake.take().filter(|held| held.reason == reason);
            let same = known.as_ref().is_some_and(|held| held.unread == unread);
            let is_new = known.is_none();
            let since = known.map_or_else(|| now.clone(), |held| held.since);
            inst.plan.members[idx].held_wake = Some(HeldWake { since, unread, reason });
            if same {
                return Ok(None);
            }
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            (inst.plan.members[idx].clone(), inst.tx.clone(), sender.filter(|_| is_new))
        };
        // The whole member: no smaller event carries this.
        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberAdded {
                swarm_id: swarm_id.to_string(),
                member: Box::new(updated),
            },
        );
        Ok(sender)
    }

    /// `name` is at work, or a person wrote to it: nothing holds it any more. With `only`, just when
    /// it was held for that reason.
    pub fn release_held_wake(&self, swarm_id: &str, name: &str, only: Option<HeldWakeReason>) -> Result<()> {
        let handle = normalize_handle(name);
        let (updated, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == handle) else {
                return Ok(());
            };
            if !member.held_wake.as_ref().is_some_and(|held| only.is_none_or(|reason| held.reason == reason)) {
                return Ok(());
            }
            member.held_wake = None;
            let updated = member.clone();
            inst.plan.updated_at = Utc::now().to_rfc3339();
            inst.persist_state_files()?;
            (updated, inst.tx.clone())
        };
        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberAdded {
                swarm_id: swarm_id.to_string(),
                member: Box::new(updated),
            },
        );
        Ok(())
    }

    /// The sign-in of `name`'s agent was refused. It stays on the team, holds no place and is not
    /// woken; what it has not read waits. It goes on with [`Self::back_to_work`].
    pub fn hold_signed_out(&self, swarm_id: &str, name: &str) -> Result<()> {
        let handle = normalize_handle(name);
        let now = Utc::now().to_rfc3339();
        let (updated, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let Some(idx) = inst.plan.members.iter().position(|m| m.name == handle && m.is_live()) else {
                return Ok(());
            };
            inst.park_member_quietly(idx, &now);
            let member = &mut inst.plan.members[idx];
            // A message it was woken for and could not read does not count as ignored.
            member.last_nudged_seq = member.last_nudged_seq.min(member.last_read_seq);
            member.limit_until = None;
            inst.wake_turns.remove(&handle);
            inst.failed_turns.remove(&handle);
            inst.rescan_pending_for_member(&handle);
            let unread = inst.unread_wakes(&inst.plan.members[idx]).len() as u64;
            inst.plan.members[idx].held_wake = Some(HeldWake { since: now.clone(), unread, reason: HeldWakeReason::SignedOut });
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_what_happened();
            (inst.plan.members[idx].clone(), inst.tx.clone())
        };
        self.tell_whole_member(swarm_id, &tx, updated);
        Ok(())
    }

    /// Set a member that was signed out to work again. Returns up to which message it has something
    /// to read, or 0; `None` when it is not held for that any more, or as many as `max_members` work.
    pub fn back_to_work(&self, swarm_id: &str, name: &str, max_members: usize) -> Result<Option<u64>> {
        let handle = normalize_handle(name);
        let (updated, tx, through) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let place = inst.members_at_work() < max_members;
            let Some(idx) = inst.plan.members.iter().position(|m| m.name == handle && m.is_live() && m.is_signed_out()).filter(|_| place) else {
                return Ok(None);
            };
            let through = inst.unread_wakes(&inst.plan.members[idx]).last().map_or(0, |msg| msg.seq);
            let now = Utc::now().to_rfc3339();
            let member = &mut inst.plan.members[idx];
            member.held_wake = None;
            member.last_nudged_seq = member.last_nudged_seq.max(through);
            member.wake_mode = SwarmWakeMode::Working;
            member.state = SwarmMemberState::Working;
            member.last_active_at = Some(now.clone());
            let read = member.last_read_seq;
            inst.pending.remove(&handle);
            inst.wake_turns.insert(handle.clone(), read);
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_what_happened();
            (inst.plan.members[idx].clone(), inst.tx.clone(), through)
        };
        self.tell_whole_member(swarm_id, &tx, updated);
        Ok(Some(through))
    }

    /// The members on this computer that are signed out, with their swarm.
    pub fn signed_out_members(&self) -> Vec<(String, SwarmMember)> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        swarms
            .iter()
            .filter(|(_, inst)| inst.plan.superseded_by.is_none())
            .flat_map(|(id, inst)| inst.plan.members.iter().filter(|m| m.is_live() && m.is_signed_out()).map(move |m| (id.clone(), m.clone())))
            .collect()
    }

    /// The state, and then the whole member: no smaller event carries why it is held.
    fn tell_whole_member(&self, swarm_id: &str, tx: &broadcast::Sender<SwarmBoardEvent>, member: SwarmMember) {
        self.emit_event(
            Some(tx),
            SwarmBoardEvent::MemberStateChanged { swarm_id: swarm_id.to_string(), name: member.name.clone(), state: member.state },
        );
        self.emit_event(Some(tx), SwarmBoardEvent::MemberAdded { swarm_id: swarm_id.to_string(), member: Box::new(member) });
    }

    /// Whether messages that concern `name` are unread while it is not working.
    pub fn has_unread_wake(&self, swarm_id: &str, name: &str) -> bool {
        let handle = normalize_handle(name);
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        swarms.get(swarm_id).is_some_and(|inst| {
            inst.plan.members.iter().find(|m| m.name == handle).is_some_and(|m| !inst.unread_wakes(m).is_empty())
        })
    }

    /// Queue what `name` has not read, to be sent with the next pump. `false` when it has read
    /// all of it, works or is being woken: then an earlier try did arrive, and nothing is sent again.
    pub fn requeue_unread(&self, swarm_id: &str, name: &str) -> Result<bool> {
        let handle = normalize_handle(name);
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get_mut(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        if inst.leased.contains_key(&handle) {
            return Ok(false);
        }
        if let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == handle) {
            member.wait_since = member.wait_since.max(member.last_read_seq);
        }
        inst.rescan_pending_for_member(&handle);
        let waits = inst.pending.contains_key(&handle);
        inst.persist_checkpoint()?;
        Ok(waits)
    }

    /// The coordinator's last failed turn was a try of the host's own: it does not bring it
    /// nearer to [`COORDINATOR_MAX_FAILED_TURNS`].
    pub fn forgive_failed_turn(&self, swarm_id: &str, name: &str) {
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = swarms.get_mut(swarm_id).and_then(|inst| inst.failed_turns.get_mut(&normalize_handle(name))) {
            *count = count.saturating_sub(1);
        }
    }

    /// Park a member that stands at work though its turn no longer runs. With `requeue`, what it
    /// has not read is queued for it, and its row says why it stands still. `false` when it was not
    /// at work.
    pub fn park_cut_off(&self, swarm_id: &str, name: &str, requeue: bool) -> Result<bool> {
        let handle = normalize_handle(name);
        let now = Utc::now().to_rfc3339();
        let (updated, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let Some(idx) = inst.plan.members.iter().position(|m| m.name == handle && m.is_live() && m.wake_mode == SwarmWakeMode::Working) else {
                return Ok(false);
            };
            // Kept: when it was last at work says how long ago the turn was cut off.
            let active = inst.plan.members[idx].last_active_at.clone();
            inst.park_member_quietly(idx, &now);
            inst.plan.members[idx].last_active_at = active;
            inst.plan.members[idx].limit_until = None;
            inst.wake_turns.remove(&handle);
            if requeue {
                inst.rescan_pending_for_member(&handle);
                let unread = inst.unread_wakes(&inst.plan.members[idx]).len() as u64;
                inst.plan.members[idx].held_wake = Some(HeldWake { since: now.clone(), unread, reason: HeldWakeReason::Restart });
            }
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (inst.plan.members[idx].clone(), inst.tx.clone())
        };
        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberStateChanged {
                swarm_id: swarm_id.to_string(),
                name: handle,
                state: SwarmMemberState::Waiting,
            },
        );
        if updated.held_wake.is_some() {
            self.emit_event(
                Some(&tx),
                SwarmBoardEvent::MemberAdded {
                    swarm_id: swarm_id.to_string(),
                    member: Box::new(updated),
                },
            );
        }
        Ok(true)
    }

    /// `name` goes on by itself with a turn that was cut off, so it stays at work and keeps its
    /// place. A message it was woken for and has not read must not count as ignored when that turn
    /// ends: it comes after it.
    pub fn keep_at_work(&self, swarm_id: &str, name: &str) -> Result<()> {
        let handle = normalize_handle(name);
        {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == handle && m.is_live() && m.wake_mode == SwarmWakeMode::Working) else {
                return Ok(());
            };
            if member.last_nudged_seq > member.last_read_seq {
                member.last_nudged_seq = member.last_read_seq;
                inst.persist_state_files()?;
            }
        }
        self.release_held_wake(swarm_id, &handle, Some(HeldWakeReason::Restart))
    }

    /// Note until when `name` waits for its plan's limit, or that it no longer does. Returns whether
    /// it did not wait before.
    pub fn wait_for_limit(&self, swarm_id: &str, name: &str, until: Option<i64>) -> Result<bool> {
        let handle = normalize_handle(name);
        let (updated, tx, is_new) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == handle && m.is_live()) else {
                return Ok(false);
            };
            if member.limit_until == until {
                return Ok(false);
            }
            let is_new = member.limit_until.is_none();
            member.limit_until = until;
            let updated = member.clone();
            inst.plan.updated_at = Utc::now().to_rfc3339();
            inst.persist_state_files()?;
            (updated, inst.tx.clone(), is_new)
        };
        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberAdded {
                swarm_id: swarm_id.to_string(),
                member: Box::new(updated),
            },
        );
        Ok(is_new)
    }

    /// Take the wakes that were on their way when the runtime ended: whoever settles them asks
    /// each member's read mark whether they arrived.
    pub fn take_uncertain_deliveries(&self, swarm_id: &str) -> Vec<SwarmWake> {
        let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
        swarms.get_mut(swarm_id).map(|inst| std::mem::take(&mut inst.uncertain_deliveries)).unwrap_or_default()
    }

    /// Acknowledge or reject a previously leased [`SwarmWake`].
    ///
    /// - Verifies exact `wake.lease` match against the active lease.
    /// - On `accepted == true`: advances `last_nudged_seq = max(last_nudged_seq, wake.through)`
    ///   and transitions member into `SwarmWakeMode::Working`. A remote worker whose turn ended
    ///   since these messages were first sent stays parked (see [`OpenRemoteWake`]): should they
    ///   have started another turn, its end is reported from there too.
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
                let member_id = inst.plan.members.iter().find(|m| m.name == handle).map(|m| m.id.clone()).unwrap_or_default();
                let turn_ended = inst.remote_records.get_mut(&member_id).and_then(|record| record.open_wake.take()).is_some_and(|open| open.turn_ended);
                if let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == handle) {
                    member.held_wake = None;
                    if member.is_live() && turn_ended {
                        member.last_nudged_seq = member.last_nudged_seq.max(wake.through);
                        member.last_read_seq = member.last_read_seq.max(wake.through);
                        member.wait_since = member.wait_since.max(wake.through);
                        member.last_active_at = Some(now.clone());
                        // What was posted since is still to be sent.
                        inst.rescan_pending_for_member(&handle);
                    } else if member.is_live() {
                        member.last_nudged_seq = member.last_nudged_seq.max(wake.through);
                        member.wake_mode = SwarmWakeMode::Working;
                        member.state = SwarmMemberState::Working;
                        member.last_active_at = Some(now.clone());
                        inst.pending.remove(&handle);
                        inst.wake_turns.insert(handle.clone(), member.last_read_seq);
                        emit_state_change =
                            Some((inst.tx.clone(), handle.clone(), SwarmMemberState::Working));
                    }
                }
                inst.refresh_host_busy_flag();
                inst.plan.updated_at = now;
                inst.persist_what_happened();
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
            // One on this computer is held before it comes here ([`Self::hold_signed_out`]).
            SwarmTurnOutcome::SignedOut(why) => SwarmTurnOutcome::Failed(why),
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
            let member_id = inst.plan.members[member_idx].id.clone();
            if let Some(open) = inst.remote_records.get_mut(&member_id).and_then(|record| record.open_wake.as_mut()) {
                open.turn_ended = true;
            }
            // The coordinator owns the user's tab. Killing it unbinds the tab, so the
            // next `manage_swarm` call would create a brand-new swarm. Park it instead,
            // unless the turns its wakes start keep failing.
            let live = inst.plan.members[member_idx].is_live();
            let wake_turn = inst.wake_turns.remove(&handle);
            // One that read a part of what it was woken for did not ignore it: the rest wakes it again.
            let ended_unread = live
                && inst.plan.members[member_idx].wake_mode == SwarmWakeMode::Working
                && inst.plan.members[member_idx].last_read_seq
                    < inst.plan.members[member_idx].last_nudged_seq
                && wake_turn.is_none_or(|read| inst.plan.members[member_idx].last_read_seq <= read);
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
                } else if live && (wake_turn.is_some() || ended_unread) {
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
                    } else {
                        // A person's turn in which it also read the board: no wake for what it knows.
                        let read = inst.plan.members[member_idx].last_read_seq;
                        if inst.pending.get(&handle).is_some_and(|&through| through <= read) {
                            inst.pending.remove(&handle);
                        }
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
            inst.persist_what_happened();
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
            inst.given_up.clear();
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
                    // Also when a person wrote in its own chat: it does not wait for a place any more.
                    member.held_wake = None;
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
            // An error here would have a device send the turn that ended again, whose report already stands on the board.
            inst.persist_what_happened();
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

    /// Permanently mark a worker `killed` and remove the isolated worktree (and swarm branch)
    /// created for it when it holds no uncommitted changes or commits of its own. This
    /// process stops no agent: a worker bound to a tab may still run there, so its worktree
    /// is kept.
    pub fn kill_worker(&self, swarm_id: &str, name: &str) -> Result<SwarmMember> {
        self.kill_worker_then(swarm_id, name, |member| {
            if member.session_id.is_some() && member.tab_id.is_some() {
                Err("its agent was not stopped".to_string())
            } else {
                Ok(())
            }
        })
        .map(|killed| killed.member)
    }

    /// Permanently kill a worker ONLY if the current slot still matches `expected_member_id`,
    /// running `stop` and worktree cleanup cleanly without ever touching a replacement worker.
    pub fn kill_worker_if_member_id_then(
        &self,
        swarm_id: &str,
        name: &str,
        expected_member_id: &str,
        stop: impl FnOnce(&SwarmMember) -> std::result::Result<(), String>,
    ) -> Result<Option<KilledWorker>> {
        let handle = normalize_handle(name);
        if handle == "coordinator" {
            bail!("cannot kill the swarm coordinator");
        }
        let now = Utc::now().to_rfc3339();
        let (mut member, root_dir, worktrees_dir, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let root_dir = inst.plan.root_dir.clone();
            let worktrees_dir = inst.worktrees_dir();
            let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == handle) else {
                return Ok(None);
            };
            if member.id != expected_member_id || !member.is_live() {
                return Ok(None);
            }
            member.mark_killed();
            member.last_active_at = Some(now.clone());
            // Written down before the stop is tried: it can take long, or be cut off by a restart.
            member.stop_pending = !member.machine_target.kind.is_local() && member.session_id.is_some();
            let updated = member.clone();
            inst.pending.remove(&handle);
            inst.leased.remove(&handle);
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (updated, root_dir, worktrees_dir, inst.tx.clone())
        };
        let mut still_running = None;
        let (kept_worktree, kept_because) = match stop(&member) {
            Ok(()) => remove_own_workspace(swarm_id, &member, &root_dir, &worktrees_dir).unzip(),
            Err(why) => {
                let kept = own_workspace(&member, &worktrees_dir).map(str::to_owned);
                if let Some(path) = &kept {
                    log::warn!("worker '@{handle}' of swarm '{swarm_id}' may still run ({why}): its worktree {path} was kept");
                }
                still_running = Some(why);
                (kept, None)
            }
        };
        if still_running.is_none() && member.stop_pending {
            self.set_stop_pending(swarm_id, &member.id, false)?;
            member.stop_pending = false;
        }
        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberKilled {
                swarm_id: swarm_id.to_string(),
                name: member.name.clone(),
            },
        );
        Ok(Some(KilledWorker {
            member,
            kept_worktree,
            kept_because,
            still_running,
        }))
    }

    /// Permanently kill a worker ONLY if the current slot still matches `expected_member_id`,
    /// preventing rollback of a failed spawn from killing a concurrently replaced worker.
    pub fn kill_worker_if_member_id(
        &self,
        swarm_id: &str,
        name: &str,
        expected_member_id: &str,
    ) -> Result<Option<SwarmMember>> {
        let handle = normalize_handle(name);
        if handle == "coordinator" {
            bail!("cannot kill the swarm coordinator");
        }
        let now = Utc::now().to_rfc3339();
        let killed = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == handle) else {
                return Ok(None);
            };
            if member.id != expected_member_id || !member.is_live() {
                return Ok(None);
            }
            member.mark_killed();
            member.last_active_at = Some(now.clone());
            let updated = member.clone();
            inst.pending.remove(&handle);
            inst.leased.remove(&handle);
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (updated, inst.tx.clone())
        };
        self.emit_event(
            Some(&killed.1),
            SwarmBoardEvent::MemberKilled {
                swarm_id: swarm_id.to_string(),
                name: killed.0.name.clone(),
            },
        );
        Ok(Some(killed.0))
    }

    /// [`Self::kill_worker`], running `stop` once the worker is marked `killed` (so no wake
    /// reaches it) and before its worktree is checked: whatever `stop` ends cannot write there
    /// after the check. `stop` answers why the worker may still run when it could not end
    /// it; its worktree is then kept, never removed.
    ///
    /// Killing a worker again whose device never answered tries the stop once more and then
    /// forgets it: a device that was unpaired never answers, and would hold the name for good.
    pub fn kill_worker_then(
        &self,
        swarm_id: &str,
        name: &str,
        stop: impl FnOnce(&SwarmMember) -> std::result::Result<(), String>,
    ) -> Result<KilledWorker> {
        let handle = normalize_handle(name);
        if handle == "coordinator" {
            bail!("cannot kill the swarm coordinator");
        }
        let now = Utc::now().to_rfc3339();
        let (mut member, killed_before, root_dir, worktrees_dir, tx) = {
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
            let killed_before = !member.is_live() && member.stop_pending;
            member.mark_killed();
            member.last_active_at = Some(now.clone());
            // Written down before the stop is tried: it can take long, or be cut off by a restart.
            member.stop_pending = !member.machine_target.kind.is_local() && member.session_id.is_some();
            let updated = member.clone();
            inst.pending.remove(&handle);
            inst.leased.remove(&handle);
            inst.refresh_host_busy_flag();
            inst.plan.updated_at = now;
            inst.persist_state_files()?;
            inst.persist_host_stats()?;
            (updated, killed_before, root_dir, worktrees_dir, inst.tx.clone())
        };
        let mut still_running = None;
        let (kept_worktree, kept_because) = match stop(&member) {
            Ok(()) => remove_own_workspace(swarm_id, &member, &root_dir, &worktrees_dir).unzip(),
            Err(why) => {
                let kept = own_workspace(&member, &worktrees_dir).map(str::to_owned);
                if let Some(path) = &kept {
                    log::warn!("worker '@{handle}' of swarm '{swarm_id}' may still run ({why}): its worktree {path} was kept");
                }
                still_running = Some(why);
                (kept, None)
            }
        };
        if member.stop_pending && (still_running.is_none() || killed_before) {
            self.set_stop_pending(swarm_id, &member.id, false)?;
            member.stop_pending = false;
        }

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberKilled {
                swarm_id: swarm_id.to_string(),
                name: handle,
            },
        );

        Ok(KilledWorker { member, kept_worktree, kept_because, still_running })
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

    /// Fetch swarm metadata for `swarm_id` without cloning the message log.
    pub fn get_swarm_meta(&self, swarm_id: &str) -> Result<SwarmMeta> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        Ok(inst.meta())
    }

    /// Fetch only `root_dir` for `swarm_id` without cloning messages or roster state.
    pub fn swarm_root_dir(&self, swarm_id: &str) -> Result<String> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        Ok(inst.plan.root_dir.clone())
    }

    /// Fetch `(root_dir, member_session_ids)` for ownership and project filtering without cloning
    /// messages, briefs, or overview state.
    pub fn swarm_ownership_info(&self, swarm_id: &str) -> Result<(String, Vec<String>)> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let sessions = inst
            .plan
            .members
            .iter()
            .filter_map(|m| m.session_id.clone())
            .collect();
        Ok((inst.plan.root_dir.clone(), sessions))
    }

    /// Fetch a single member by handle without cloning messages or other members.
    pub fn get_member(&self, swarm_id: &str, name: &str) -> Result<Option<SwarmMember>> {
        let handle = normalize_handle(name);
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        Ok(inst.plan.members.iter().find(|m| m.name == handle).cloned())
    }

    /// Fetch `(member.id, member.last_read_seq)` for a single member without cloning messages
    /// or member briefs.
    pub fn member_cursor(&self, swarm_id: &str, name: &str) -> Result<Option<(String, u64)>> {
        let handle = normalize_handle(name);
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms
            .get(swarm_id)
            .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        Ok(inst
            .plan
            .members
            .iter()
            .find(|m| m.name == handle)
            .map(|m| (m.id.clone(), m.last_read_seq)))
    }

    /// The team as a snapshot to hand on to a window or a device that asks for it without its messages: it has the newest
    /// alone, for its number, and no more than the beginning of a long one. Here, [`Self::get_swarm_meta`] and
    /// [`Self::get_member`] say the same for less.
    pub fn get_swarm_team(&self, swarm_id: &str) -> Result<SwarmSnapshot> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms.get(swarm_id).ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let newest = inst.messages.last().map(|m| if wire_bytes(m) > BOARD_READ_BYTES { cut_to(m.clone(), BOARD_READ_BYTES) } else { m.clone() });
        Ok(inst.snapshot_with(newest.into_iter().collect()))
    }

    /// [`Self::get_swarm_snapshot`] in at most about `max_bytes`: with the newest messages that fit, or the newest
    /// `before` one, and how many older ones there are.
    pub fn get_swarm_page(&self, swarm_id: &str, before: Option<u64>, max_bytes: usize) -> Result<SwarmSnapshot> {
        let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
        let inst = swarms.get(swarm_id).ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
        let mut snapshot = inst.snapshot_with(Vec::new());
        // With room for the number of the older ones.
        let around = serde_json::to_vec(&snapshot).map_or(0, |bytes| bytes.len()) + 64;
        let (messages, earlier) = inst.page(before, max_bytes.saturating_sub(around).max(max_bytes / 8));
        snapshot.messages = messages;
        snapshot.earlier_messages = earlier;
        Ok(snapshot)
    }

    fn sticky_path(&self) -> PathBuf {
        self.swarms_root.join("sticky.json")
    }

    /// Read the persisted sticky launch configuration for `scope_key` (or empty default if unset).
    pub fn get_sticky(&self, scope_key: &str) -> Result<SwarmStickyConfig> {
        let scope = validate_sticky_scope_key(scope_key)?;
        let path = self.sticky_path();
        let map: BTreeMap<String, SwarmStickyConfig> =
            crate::store::read_json(&path)?.unwrap_or_default();
        Ok(map.get(&scope).cloned().unwrap_or_default())
    }

    /// Atomically patch or reset the persisted sticky launch configuration for `scope_key`
    /// under `$TERMINALX_HOME/swarms/sticky.json` and broadcast [`SwarmStickyUpdated`].
    pub fn set_sticky(
        &self,
        scope_key: &str,
        update: SwarmStickyUpdate,
    ) -> Result<SwarmStickyConfig> {
        let scope = validate_sticky_scope_key(scope_key)?;
        let path = self.sticky_path();
        if let Some(parent) = path.parent() {
            crate::store::ensure_dir(parent.to_path_buf())?;
        }
        let lock = path.with_extension("lock");

        let updated = crate::store::transaction::run(&lock, Duration::from_secs(10), || {
            let mut map: BTreeMap<String, SwarmStickyConfig> =
                crate::store::read_json(&path)?.unwrap_or_default();
            match &update {
                SwarmStickyUpdate::Reset => {
                    map.remove(&scope);
                    crate::store::write_json(&path, &map)?;
                    Ok(SwarmStickyConfig::default())
                }
                SwarmStickyUpdate::Patch(patch) => {
                    let patch_obj = patch
                        .as_object()
                        .ok_or_else(|| anyhow!("sticky config patch must be a JSON object"))?;
                    if !map.contains_key(&scope) && map.len() >= MAX_STICKY_SCOPES {
                        bail!("too many swarm sticky scopes stored (max {MAX_STICKY_SCOPES})");
                    }
                    let mut entry = map.get(&scope).cloned().unwrap_or_default();
                    apply_swarm_sticky_patch(&mut entry, patch_obj)?;
                    if entry.is_empty() {
                        map.remove(&scope);
                    } else {
                        map.insert(scope.clone(), entry.clone());
                    }
                    crate::store::write_json(&path, &map)?;
                    Ok(entry)
                }
            }
        })?;

        let _ = self.sticky_tx.send(SwarmStickyUpdated {
            scope_key: scope,
            config: updated.clone(),
        });
        Ok(updated)
    }
}

fn validate_sticky_scope_key(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
        bail!("scopeKey must be 1 to 256 printable characters");
    }
    Ok(trimmed.to_string())
}

fn apply_swarm_sticky_patch(
    entry: &mut SwarmStickyConfig,
    patch_obj: &serde_json::Map<String, serde_json::Value>,
) -> Result<()> {
    use serde_json::Value;

    if let Some(val) = patch_obj.get("enabled") {
        match val {
            Value::Bool(b) => entry.enabled = Some(*b),
            Value::Null => entry.enabled = None,
            _ => bail!("enabled must be a boolean"),
        }
    }
    if let Some(val) = patch_obj.get("workers") {
        match val {
            Value::Null => entry.workers = None,
            Value::Number(n) => {
                let w = n
                    .as_u64()
                    .filter(|&w| (1..=15).contains(&w))
                    .ok_or_else(|| anyhow!("workers must be an integer between 1 and 15"))?;
                entry.workers = Some(w as u32);
            }
            _ => bail!("workers must be an integer between 1 and 15"),
        }
    }
    for (field, slot) in [
        ("coordinatorAgent", &mut entry.coordinator_agent),
        ("workerAgent", &mut entry.worker_agent),
    ] {
        if let Some(val) = patch_obj.get(field) {
            match val {
                Value::Null => *slot = None,
                Value::String(s) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        *slot = None;
                    } else {
                        *slot = normalize_swarm_agent(trimmed)?;
                    }
                }
                _ => bail!("{field} must be a string or null"),
            }
        }
    }
    for (field, slot) in [
        ("coordinatorModel", &mut entry.coordinator_model),
        ("workerModel", &mut entry.worker_model),
    ] {
        if let Some(val) = patch_obj.get(field) {
            match val {
                Value::Null => *slot = None,
                Value::String(s) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        *slot = None;
                    } else if trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
                        bail!("{field} must be 1 to 256 printable characters");
                    } else {
                        *slot = Some(trimmed.to_string());
                    }
                }
                _ => bail!("{field} must be a string or null"),
            }
        }
    }
    for (field, slot) in [
        ("coordinatorEffort", &mut entry.coordinator_effort),
        ("workerEffort", &mut entry.worker_effort),
    ] {
        if let Some(val) = patch_obj.get(field) {
            match val {
                Value::Null => *slot = None,
                Value::String(s) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        *slot = None;
                    } else {
                        *slot = Some(normalize_swarm_effort(trimmed)?);
                    }
                }
                _ => bail!("{field} must be a string or null"),
            }
        }
    }
    if let Some(val) = patch_obj.get("workspaceMode") {
        match val {
            Value::Null => entry.workspace_mode = None,
            _ => {
                let mode: SwarmWorkspaceMode = serde_json::from_value(val.clone())
                    .map_err(|_| anyhow!("workspaceMode must be inherit, share, or branch"))?;
                entry.workspace_mode = Some(mode);
            }
        }
    }
    if let Some(val) = patch_obj.get("machineTarget") {
        match val {
            Value::Null => entry.machine_target = None,
            _ => {
                let target: SwarmMachineTarget = serde_json::from_value(val.clone())
                    .map_err(|_| anyhow!("machineTarget is invalid"))?;
                if target.host_id.trim().is_empty()
                    || target.host_id.len() > 256
                    || target.host_id.chars().any(char::is_control)
                {
                    bail!("machineTarget.hostId must be 1 to 256 printable characters");
                }
                if let Some(label) = &target.label {
                    if label.len() > 256 || label.chars().any(char::is_control) {
                        bail!("machineTarget.label must be at most 256 printable characters");
                    }
                }
                entry.machine_target = Some(target);
            }
        }
    }
    Ok(())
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

/// Whether a board that is read is put right on the disk too, where a crash cut it off.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Load {
    AndRepair,
    Only,
}

fn load_swarm_from_dir(dir: &Path, load: Load) -> Result<SwarmInstance> {
    crate::store::transaction::run(&dir.join("board.lock"), Duration::from_secs(2), || {
        load_swarm_locked(dir, load)
    })
}

fn load_swarm_locked(dir: &Path, load: Load) -> Result<SwarmInstance> {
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
        inst.remote_records = restored.remote_records;
        inst.given_up = restored.given_up;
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

    if repair && load == Load::AndRepair {
        instance.persist_board_atomic()?;
    } else if !repair {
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
    git_output(dir, &["rev-parse", "--is-inside-work-tree"]).as_deref() == Some("true")
}

/// Where a new worker works: an optional existing workspace (`cwd`) and, for `branch` mode,
/// the commit its new branch starts from.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WorkerWorkspaceRequest {
    /// An existing worktree of the swarm's repository to work in (default: the swarm's root).
    pub cwd: Option<String>,
    /// `branch` mode only: the ref the worker's branch starts from (default `origin/main`).
    pub base_ref: Option<String>,
}

/// Branch name created for a `branch`-mode worker.
pub(crate) fn swarm_branch_name(swarm_id: &str, handle: &str) -> String {
    // The last eight characters, whole: a persisted id is not always ASCII.
    let start = swarm_id.char_indices().rev().nth(7).map_or(0, |(at, _)| at);
    format!("swarm/{}/{handle}", &swarm_id[start..])
}

/// Git as the rest of the app runs it (its resolved program and environment),
/// in `dir`, with no console window.
fn git_in_dir(dir: &Path) -> Command {
    let mut command = crate::git::git();
    crate::process_safety::configure_child(&mut command);
    command.arg("-C").arg(dir);
    command
}

fn git_output(dir: &Path, args: &[&str]) -> Option<String> {
    let out = git_in_dir(dir).args(crate::git::hooks_for(dir, args)).args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn git_common_dir(dir: &Path) -> Option<PathBuf> {
    let raw = git_output(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    crate::paths::canonicalize(raw).ok()
}

/// Check that `cwd` is a valid worker workspace for `root_dir`:
/// - When `root_dir` is a git repository, `cwd` must be a worktree of the same repository.
/// - When `root_dir` is a non-git directory (such as a parent folder of multiple repos),
///   `cwd` must be an existing directory inside `root_dir` (for example a child repository
///   or subfolder).
fn validate_worker_cwd(root_dir: &str, cwd: &str) -> Result<String> {
    let trimmed_root = root_dir.trim();
    if trimmed_root.is_empty() {
        bail!("cwd needs a swarm root directory; none is configured");
    }
    let raw_path = Path::new(cwd);
    let resolved = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        Path::new(trimmed_root).join(raw_path)
    };
    if !resolved.is_dir() {
        bail!("cwd '{cwd}' is not an existing folder");
    }
    let canonical = crate::paths::canonicalize(&resolved)
        .with_context(|| format!("cwd '{cwd}' cannot be resolved"))?;
    let root_path = Path::new(trimmed_root);
    if is_git_repo(root_path) {
        let Some(cwd_common) = git_common_dir(&canonical) else {
            bail!("cwd '{cwd}' is not a git worktree");
        };
        let root_common = git_common_dir(root_path);
        if root_common.as_deref() != Some(cwd_common.as_path()) {
            bail!("cwd '{cwd}' is a worktree of a different repository than the swarm's '{root_dir}'");
        }
    } else {
        let root_canonical = crate::paths::canonicalize(root_path)
            .with_context(|| format!("swarm root_dir '{root_dir}' cannot be resolved"))?;
        if !canonical.starts_with(&root_canonical) {
            bail!("cwd '{cwd}' is outside the swarm's workspace '{root_dir}'");
        }
        // If a child directory is a linked git worktree whose backing repository lives outside
        // `root_dir`, refuse it so `branch` mode never mutates an external repository.
        if is_git_repo(&canonical) {
            if let Some(common) = git_common_dir(&canonical) {
                if !common.starts_with(&root_canonical) {
                    bail!(
                        "cwd '{cwd}' belongs to git repository '{}' outside the swarm's workspace '{root_dir}'",
                        common.display()
                    );
                }
            }
        }
    }
    Ok(canonical.to_string_lossy().into_owned())
}

/// The commit a `branch`-mode worker starts from: the requested ref, else `origin/main`,
/// else `origin/HEAD`, else `HEAD` for a repository without that remote.
fn resolve_branch_base(repo: &Path, requested: Option<&str>) -> Result<String> {
    let verify = |r: &str| {
        git_output(repo, &["rev-parse", "--verify", "--quiet", &format!("{r}^{{commit}}")])
            .filter(|sha| !sha.is_empty())
    };
    if let Some(wanted) = requested.map(str::trim).filter(|r| !r.is_empty()) {
        return verify(wanted)
            .ok_or_else(|| anyhow!("base '{wanted}' is not a commit in '{}'", repo.display()));
    }
    ["origin/main", "origin/HEAD", "HEAD"]
        .into_iter()
        .find_map(verify)
        .ok_or_else(|| anyhow!("'{}' has no commit to branch from", repo.display()))
}

pub(crate) fn prepare_worker_workspace(
    swarm_id: &str,
    handle: &str,
    root_dir: &str,
    worktrees_dir: &Path,
    mode: SwarmWorkspaceMode,
    request: &WorkerWorkspaceRequest,
) -> Result<Option<String>> {
    let workspace = match request.cwd.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
        Some(cwd) => validate_worker_cwd(root_dir, cwd)?,
        None => root_dir.to_string(),
    };
    match mode {
        // `share` works in the given workspace itself: no worktree, no branch.
        SwarmWorkspaceMode::Inherit | SwarmWorkspaceMode::Share => Ok(if workspace.is_empty() {
            None
        } else {
            Some(workspace)
        }),
        SwarmWorkspaceMode::Branch => {
            if workspace.is_empty() {
                return Ok(None);
            }
            let repo = Path::new(&workspace);
            let target = worktrees_dir.join(handle);
            crate::store::ensure_dir(worktrees_dir.to_path_buf())?;
            let _lease = crate::archive_script::RemovalLease::acquire(&target)?;

            // An explicit base must exist; without one, a repository with no commit yet falls
            // back to a plain folder below.
            let base = if is_git_repo(repo) {
                match resolve_branch_base(repo, request.base_ref.as_deref()) {
                    Ok(base) => Some(base),
                    Err(err) if request.base_ref.as_deref().is_some_and(|r| !r.trim().is_empty()) => {
                        return Err(err)
                    }
                    Err(_) => None,
                }
            } else {
                None
            };
            // A folder left at this name (an earlier worker's, kept because it held work) is
            // never removed or reused: what happens to it is the person's choice.
            if target.exists() {
                bail!(
                    "'{}' already exists: an earlier worker named '@{handle}' may have left work there. Pick another name, or remove that folder once nothing in it is needed.",
                    target.display()
                );
            }
            if let Some(base) = base {
                let branch = swarm_branch_name(swarm_id, handle);
                // From a workspace whose hooks wait for a person, or from a branch with another
                // repository's code: they are off in the worker's worktree too.
                let hooks_off = crate::git::setup_waits(repo)
                    || request.base_ref.as_deref().is_some_and(|base| !matches!(crate::outside_code::of_branch(repo, base.trim()), Ok(None)));
                let hooks: &[&str] = if hooks_off { &["-c", "core.hooksPath=/dev/null"] } else { &[] };
                // `-b` refuses an existing branch, so a branch made here is always the swarm's own.
                let branch_attempt = git_in_dir(repo)
                    .args(hooks)
                    .args(["worktree", "add", "-b", &branch])
                    .arg(&target)
                    .arg(&base)
                    .output();

                let created = match branch_attempt {
                    Ok(out) if out.status.success() => true,
                    _ => git_in_dir(repo)
                        .args(hooks)
                        .args(["worktree", "add", "--detach"])
                        .arg(&target)
                        .arg(&base)
                        .output()
                        .map(|out| out.status.success())
                        .unwrap_or(false),
                };

                if created {
                    if hooks_off { crate::git::hooks_off(&target).context("Git hooks could not be turned off in the worker's worktree")?; }
                    return Ok(Some(target.to_string_lossy().into_owned()));
                }
            }

            // Non-git workspace fallback: isolated directory inside the swarm's worktrees dir.
            crate::store::ensure_dir(target.clone())?;
            Ok(Some(target.to_string_lossy().into_owned()))
        }
    }
}

/// Remove the worktree made for `member` (and its swarm branch) when it holds no work. Only
/// the worktree made for this worker, at its own name under the swarm's worktrees folder
/// (a `branch` worker's, or a `share` worker's from older builds that gave it one): a `share`
/// worker otherwise works in a folder that is not its own (the swarm's root, or another
/// worker's worktree), whatever its mode.
///
/// Returns the worktree and why it was kept, when it was.
pub(crate) fn remove_own_workspace(swarm_id: &str, member: &SwarmMember, root_dir: &str, worktrees_dir: &Path) -> Option<(String, &'static str)> {
    let path = own_workspace(member, worktrees_dir)?;
    let why = cleanup_worker_workspace(root_dir, worktrees_dir, Path::new(path), &swarm_branch_name(swarm_id, &member.name))?;
    log::info!("keeping swarm worktree {path}: {why}");
    Some((path.to_owned(), why))
}

/// The worktree the swarm made for `member` alone, if it has one.
fn own_workspace<'a>(member: &'a SwarmMember, worktrees_dir: &Path) -> Option<&'a str> {
    if !member.machine_target.kind.is_local() {
        return None;
    }
    if matches!(member.workspace_mode, SwarmWorkspaceMode::Inherit) {
        return None;
    }
    let own_workspace = worktrees_dir.join(&member.name);
    member.worktree_path.as_deref().filter(|path| Path::new(path) == own_workspace)
}

/// A killed worker, and its worktree when that was kept.
#[derive(Clone, Debug)]
pub struct KilledWorker {
    pub member: SwarmMember,
    pub kept_worktree: Option<String>,
    /// Why, when it was looked into. Without a reason its agent may still run there.
    pub kept_because: Option<&'static str>,
    /// Why its agent may still run, when it could not be stopped.
    pub still_running: Option<String>,
}

/// A swarm's root as given: an existing directory that is either the top of a git work
/// tree (a repository's checkout or one of its worktrees) or a non-git directory (such as a
/// plain folder project or a parent directory holding multiple git repositories),
/// canonicalised. Relative to `base_cwd`.
///
/// Subdirectories nested inside a git work tree are rejected so git operations never silently
/// target an enclosing repository.
pub fn validated_swarm_root(raw: &str, base_cwd: Option<&str>) -> Result<String> {
    let resolved = resolve_root_dir(raw, base_cwd)?;
    let canonical = crate::paths::canonicalize(&resolved)
        .map_err(|_| anyhow!("swarm root_dir '{}' does not exist", resolved.display()))?;
    if !canonical.is_dir() {
        bail!("swarm root_dir '{}' is not a directory", canonical.display());
    }
    let top = git_output(&canonical, &["rev-parse", "--show-toplevel"])
        .and_then(|top| crate::paths::canonicalize(top).ok());
    if let Some(git_top) = top {
        if git_top != canonical {
            bail!(
                "swarm root_dir '{}' is inside git work tree '{}': name the repository's top-level checkout or one of its worktrees",
                canonical.display(),
                git_top.display()
            );
        }
    } else if git_output(&canonical, &["rev-parse", "--is-bare-repository"]).as_deref()
        == Some("true")
        || git_output(&canonical, &["rev-parse", "--is-inside-git-dir"]).as_deref() == Some("true")
    {
        bail!(
            "swarm root_dir '{}' is a bare git repository or .git directory: name a working tree or project folder instead",
            canonical.display()
        );
    }
    Ok(canonical.to_string_lossy().into_owned())
}

/// Whether git lists nothing in worktree `target` that removing it would lose: no change,
/// untracked file, non-disposable ignored file (such as `.env` or a local database), submodule
/// change, or file git was told to stop looking at (`--assume-unchanged`, `--skip-worktree`).
/// Known disposable build/dependency directories (`target/`, `node_modules/`, etc.) and paths
/// declared in `.terminalx/cleanup` on the default branch do not keep a clean worktree from
/// being reclaimed, provided they do not contain a nested `.git` checkout.
/// `false` whenever git cannot answer.
fn worktree_is_empty_of_work(target: &Path, owner_repo: &Path) -> bool {
    let status = git_output(
        target,
        &[
            "-c",
            "status.showUntrackedFiles=all",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignore-submodules=none",
        ],
    );
    if status.is_none_or(|s| !s.is_empty()) {
        return false;
    }
    // `ls-files -v` tags an assume-unchanged file with a lowercase letter and a skip-worktree one with `S`.
    let hidden_ok = git_output(target, &["ls-files", "-v"]).is_some_and(|files| {
        files
            .lines()
            .all(|line| line.chars().next().is_some_and(|tag| tag.is_ascii_uppercase() && tag != 'S'))
    });
    if !hidden_ok {
        return false;
    }
    // Never remove a worktree containing submodules (or whose index cannot be read),
    // because `git cherry` / `git log -p` honor `diff.ignoreSubmodules`.
    if crate::landed::submodules_in(target) != Some(0) {
        return false;
    }
    let Some(ignored) = git_output(
        target,
        &["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    ) else {
        return false;
    };
    let mut names: Vec<&str> = ignored.split('\0').filter(|name| !name.is_empty()).collect();
    names.sort_unstable();
    names.dedup();
    if names.is_empty() {
        return true;
    }
    let declared = std::cell::OnceCell::new();
    for (idx, name) in names.iter().copied().enumerate() {
        let is_container = name.ends_with('/') && names.get(idx + 1).is_some_and(|next| next.starts_with(name));
        if name.ends_with('/') && crate::worktree_cleanup::holds_git_dir_pub(&target.join(name)) {
            return false;
        }
        if is_container || crate::worktree_cleanup::disposable(name) {
            continue;
        }
        let declared = declared.get_or_init(|| crate::worktree_cleanup::declared_in(owner_repo));
        if declared.iter().any(|pattern| pattern.covers(name)) {
            continue;
        }
        return false;
    }
    true
}

/// Remove a worker's worktree, and the swarm branch made for it, only when it holds no
/// work: no uncommitted changes, no non-disposable ignored files (`.env.local`, say) and
/// no commits that no other branch, remote, or default branch has. A worktree with work is
/// left in place, and so is one whose checks cannot run (git missing, a `safe.directory`
/// refusal, a broken `.git`): a folder git cannot check is removed only when it is empty.
/// Never touches anything outside the swarm's worktrees directory or any branch other than
/// the one the swarm created for this worker. Returns why it was kept, as the coordinator is told.
fn cleanup_worker_workspace(root_dir: &str, worktrees_dir: &Path, target: &Path, swarm_branch: &str) -> Option<&'static str> {
    if !target.starts_with(worktrees_dir) {
        return None;
    }
    let Ok(_lease) = crate::archive_script::RemovalLease::acquire(target) else {
        return Some("a removal is already in progress");
    };
    if crate::worktree_cleanup::pending_pr_creation(&crate::worktree_cleanup::canonical(target)).is_some() {
        return Some("a pull request created from it is not yet verified");
    }
    let repo = Path::new(root_dir);
    let repo_for_target: Option<PathBuf> = if root_dir.is_empty() || !is_git_repo(target) {
        None
    } else if is_git_repo(repo) {
        git_common_dir(target)
            .filter(|common| git_common_dir(repo).as_ref() == Some(common))
            .map(|_| repo.to_path_buf())
    } else {
        // Non-git parent directory of multiple repos: a `branch` worker created from a
        // child repository (`cwd` under `root_dir`) has its git common dir inside `root_dir`.
        // Pass `common` directly to `git -C` so `.git`, bare repos, and `.git/modules/<sub>`
        // all resolve cleanly.
        let root_canon = crate::paths::canonicalize(repo).ok();
        let target_common = git_common_dir(target);
        match (root_canon, target_common) {
            (Some(root_c), Some(common)) if common.starts_with(&root_c) => Some(common),
            _ => None,
        }
    };
    let Some(owner_repo) = repo_for_target else {
        // `remove_dir` refuses a folder with anything in it.
        return (fs::remove_dir(target).is_err() && target.exists()).then_some("what is in it could not be checked");
    };
    if !worktree_is_empty_of_work(target, &owner_repo) {
        return Some("it has files that are not committed");
    }
    let branch = git_output(target, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .filter(|b| !b.is_empty());
    let own_commits = match branch.as_deref() {
        Some(b) => git_output(
            target,
            &["rev-list", "--count", &format!("refs/heads/{b}"), "--not", &format!("--exclude={b}"), "--branches", "--remotes"],
        ),
        None => git_output(target, &["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes"]),
    };
    let commits_safe = match own_commits.as_deref() {
        Some("0") => true,
        Some(_) => {
            // Recognize squash-, rebase-, or ancestor-merged commits only against
            // a freshly fetched remote default branch (never an unfetched local
            // base and never `NoChanges`).
            let (base, not_verified, fresh) = crate::landed::base_for(&owner_repo, crate::landed::Fetch::Fresh);
            fresh
                && not_verified.is_none()
                && base.as_deref().is_some_and(|base| {
                    matches!(
                        crate::landed::merged_rev(target, base, "HEAD"),
                        Some((
                            Some(
                                crate::landed::MergedBy::Ancestor
                                    | crate::landed::MergedBy::Rebase
                                    | crate::landed::MergedBy::Squash
                            ),
                            0
                        ))
                    )
                })
        }
        None => return Some("its commits could not be checked"),
    };
    if !commits_safe {
        return Some("it has commits that are on no other branch");
    }
    // No `--force`: git checks once more and refuses a worktree it finds changed.
    let removed = git_in_dir(&owner_repo)
        .args(crate::git::HOOKS_OFF)
        .args(["worktree", "remove"])
        .arg(target)
        .output()
        .is_ok_and(|out| out.status.success());
    if !removed {
        return Some("Git could not remove it");
    }
    if branch.as_deref() == Some(swarm_branch) {
        let _ = git_in_dir(&owner_repo).args(["branch", "-D", swarm_branch]).output();
    }
    let _ = fs::remove_dir(worktrees_dir);
    None
}

/// One worker worktree discovered on disk under `$TERMINALX_HOME/swarms/<swarm-id>/worktrees/`.
#[derive(Clone, Debug)]
pub(crate) struct SwarmWorktreeEntry {
    pub swarm_id: String,
    pub swarm_title: String,
    pub root_dir: String,
    pub worker_name: String,
    pub path: PathBuf,
    pub member_working: bool,
}

/// Discover all worker worktrees currently on disk under `swarms_root`.
pub(crate) fn list_swarm_worktrees(swarms_root: &Path) -> Vec<SwarmWorktreeEntry> {
    let Ok(swarms) = fs::read_dir(swarms_root) else { return Vec::new() };
    let mut out = Vec::new();
    for swarm_dir in swarms.flatten() {
        let dir = swarm_dir.path();
        let worktrees_dir = dir.join("worktrees");
        if !worktrees_dir.is_dir() {
            continue;
        }
        let Ok(plan_bytes) = fs::read(dir.join("plan.json")) else { continue };
        let Ok(plan) = serde_json::from_slice::<SwarmPlan>(&plan_bytes) else { continue };
        let Ok(entries) = fs::read_dir(&worktrees_dir) else { continue };
        for entry in entries.flatten() {
            let wt_path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&wt_path) else { continue };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            let worker_name = entry.file_name().to_string_lossy().into_owned();
            let member_working = plan
                .members
                .iter()
                .find(|m| m.name == worker_name)
                .is_some_and(|m| m.state == SwarmMemberState::Working);
            out.push(SwarmWorktreeEntry {
                swarm_id: plan.swarm_id.clone(),
                swarm_title: plan.title.clone(),
                root_dir: plan.root_dir.clone(),
                worker_name,
                path: wt_path,
                member_working,
            });
        }
    }
    out
}

/// Summary of an automatic swarm worktree reclamation pass.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SwarmWorktreeSweepReport {
    pub removed: Vec<String>,
    pub kept: Vec<(String, &'static str)>,
}

fn parse_rfc3339_utc(text: &str) -> Option<chrono::DateTime<Utc>> {
    chrono::DateTime::parse_from_rfc3339(text.trim()).ok().map(|at| at.with_timezone(&Utc))
}

fn swarm_has_live_work(plan: &SwarmPlan, sessions: &[crate::store::index::SessionEntry], live: &crate::worktree_cleanup::Live) -> bool {
    for member in &plan.members {
        // Any member marked Working (whether already bound to a tab or still
        // spawning with `session_id`/`tab_id` unset) counts as live work.
        if member.state == SwarmMemberState::Working {
            return true;
        }
        if let (Some(sid), Some(tid)) = (member.session_id.as_deref(), member.tab_id.as_deref()) {
            let key = (sid.to_string(), tid.to_string());
            if live.turns.contains(&key) {
                return true;
            }
            if let Some(session) = sessions.iter().find(|s| s.id == sid) {
                if session.tabs.iter().any(|t| {
                    t.id == tid
                        && matches!(
                            t.status,
                            crate::store::index::TabStatus::InProgress | crate::store::index::TabStatus::Waiting
                        )
                }) {
                    return true;
                }
            }
        }
    }
    false
}

fn worktree_in_use(target: &Path, sessions: &[crate::store::index::SessionEntry], live: &crate::worktree_cleanup::Live) -> bool {
    let target_canon = crate::worktree_cleanup::canonical(target);
    if live.panes.iter().any(|(_, dir)| dir.starts_with(&target_canon)) {
        return true;
    }
    if live.process_dirs.iter().any(|dir| dir.starts_with(&target_canon)) {
        return true;
    }
    for session in crate::session_ops::sessions_within(sessions.to_vec(), &target_canon) {
        if session.tabs.iter().any(|t| {
            matches!(
                t.status,
                crate::store::index::TabStatus::InProgress | crate::store::index::TabStatus::Waiting
            ) || live.turns.contains(&(session.id.clone(), t.id.clone()))
                || live.tabs.contains(&(session.id.clone(), t.id.clone()))
        }) {
            return true;
        }
    }
    // Local swarm worker tabs live inside the coordinator session and store
    // their worktree path in `tab.cwd_override()` rather than `session.cwd`.
    for session in sessions {
        for tab in &session.tabs {
            let Some(override_cwd) = tab.cwd_override() else { continue };
            let override_canon = crate::worktree_cleanup::canonical(Path::new(override_cwd));
            if !override_canon.starts_with(&target_canon) {
                continue;
            }
            let key = (session.id.clone(), tab.id.clone());
            let pane_id = tab.pane_id();
            if matches!(
                tab.status,
                crate::store::index::TabStatus::InProgress | crate::store::index::TabStatus::Waiting
            ) || live.turns.contains(&key)
                || live.tabs.contains(&key)
                || live.panes.iter().any(|(pane, _)| *pane == pane_id)
            {
                return true;
            }
        }
    }
    false
}

/// Clear references to a removed swarm worker worktree in `SwarmManager` /
/// `plan.json` and any `tab.cwd_override` pointing into it so future wakeups
/// fall back cleanly instead of failing on a missing directory.
pub(crate) fn clear_removed_swarm_worktree(
    swarm_mgr: Option<&SwarmManager>,
    swarm_dir: &Path,
    swarm_id: &str,
    handle: &str,
    removed_path: &Path,
) {
    let removed_canon = crate::worktree_cleanup::canonical(removed_path);
    let expected = swarm_dir.join("worktrees").join(handle);
    let expected_canon = crate::worktree_cleanup::canonical(swarm_dir)
        .join("worktrees")
        .join(handle);
    let matches_removed = |raw: &str| {
        let p = Path::new(raw);
        let c = crate::worktree_cleanup::canonical(p);
        p == removed_path
            || p == expected
            || p == expected_canon
            || c == removed_canon
            || c == expected_canon
    };

    let mut updated_in_memory = false;
    if let Some(mgr) = swarm_mgr {
        let mut swarms = mgr.swarms.write().unwrap_or_else(|e| e.into_inner());
        if let Some(inst) = swarms.get_mut(swarm_id) {
            let mut changed = false;
            for member in &mut inst.plan.members {
                if member.name == handle
                    && member.worktree_path.as_deref().is_some_and(matches_removed)
                {
                    member.worktree_path = None;
                    changed = true;
                }
            }
            if changed {
                let _ = inst.persist_state_files();
            }
            updated_in_memory = true;
        }
    }
    if !updated_in_memory {
        let plan_path = swarm_dir.join("plan.json");
        if let Ok(plan_bytes) = fs::read(&plan_path) {
            if let Ok(mut plan) = serde_json::from_slice::<SwarmPlan>(&plan_bytes) {
                let mut changed = false;
                for member in &mut plan.members {
                    if member.name == handle
                        && member.worktree_path.as_deref().is_some_and(matches_removed)
                    {
                        member.worktree_path = None;
                        changed = true;
                    }
                }
                if changed {
                    let _ = crate::store::write_json(&plan_path, &plan);
                    let members_path = swarm_dir.join("members.json");
                    if members_path.exists() {
                        let _ = crate::store::write_json(&members_path, &plan.members);
                    }
                }
            }
        }
    }
    // Clear `tab.cwd_override` on any session tab pointing into the removed worktree.
    let _ = crate::store::index::update(|sessions| {
        for session in sessions.iter_mut() {
            for tab in &mut session.tabs {
                if let Some(raw) = tab.cwd_override() {
                    let p = Path::new(raw);
                    let c = crate::worktree_cleanup::canonical(p);
                    if p.starts_with(removed_path)
                        || p.starts_with(&expected)
                        || p.starts_with(&expected_canon)
                        || c.starts_with(&removed_canon)
                        || c.starts_with(&expected_canon)
                    {
                        tab.set_cwd_override(None);
                    }
                }
            }
        }
        Ok(())
    });
}

/// Sync already-removed worktree paths into an in-memory `SwarmManager` so a
/// subsequent state write does not restore a deleted `worktree_path`.
pub(crate) fn sync_removed_worktrees_in_memory(mgr: &SwarmManager, removed_paths: &[PathBuf]) {
    if removed_paths.is_empty() {
        return;
    }
    let mut swarms = mgr.swarms.write().unwrap_or_else(|e| e.into_inner());
    for inst in swarms.values_mut() {
        let wt_dir = inst.worktrees_dir();
        let wt_dir_canon = crate::worktree_cleanup::canonical(&wt_dir);
        let mut changed = false;
        for member in &mut inst.plan.members {
            let Some(raw) = member.worktree_path.as_deref() else { continue };
            let expected = wt_dir.join(&member.name);
            let expected_canon = wt_dir_canon.join(&member.name);
            let p = Path::new(raw);
            let matched = removed_paths.iter().any(|removed| {
                let rc = crate::worktree_cleanup::canonical(removed);
                removed == p
                    || removed == &expected
                    || removed == &expected_canon
                    || rc == p
                    || rc == expected_canon
            });
            if matched {
                member.worktree_path = None;
                changed = true;
            }
        }
        if changed {
            let _ = inst.persist_state_files();
        }
    }
}

fn load_swarm_plan(swarm_mgr: Option<&SwarmManager>, dir: &Path, swarm_id_hint: Option<&str>) -> Option<SwarmPlan> {
    if let (Some(mgr), Some(id)) = (swarm_mgr, swarm_id_hint) {
        let swarms = mgr.swarms.read().unwrap_or_else(|e| e.into_inner());
        if let Some(inst) = swarms.get(id) {
            return Some(inst.plan.clone());
        }
    }
    let plan_bytes = fs::read(dir.join("plan.json")).ok()?;
    serde_json::from_slice::<SwarmPlan>(&plan_bytes).ok()
}

fn reclaim_swarm_dir(
    dir: &Path,
    plan: &SwarmPlan,
    swarm_mgr: Option<&SwarmManager>,
    sessions: &[crate::store::index::SessionEntry],
    live: &crate::worktree_cleanup::Live,
    require_archived_session: Option<&str>,
    report: &mut SwarmWorktreeSweepReport,
) {
    let worktrees_dir = dir.join("worktrees");
    let Ok(entries) = fs::read_dir(&worktrees_dir) else { return };
    for entry in entries.flatten() {
        let wt_path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&wt_path) else { continue };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        // Re-check that an archived coordinator session was not unarchived in the meantime.
        if let Some(sid) = require_archived_session {
            let still_archived = crate::store::index::load()
                .ok()
                .and_then(|fresh| fresh.into_iter().find(|s| s.id == sid))
                .is_some_and(|s| s.archived);
            if !still_archived {
                return;
            }
        }
        // Re-check live SwarmManager state before removing so a newly spawned
        // or woken worker cannot race with this sweep.
        if let Some(fresh_plan) = load_swarm_plan(swarm_mgr, dir, Some(&plan.swarm_id)) {
            if swarm_has_live_work(&fresh_plan, sessions, live) {
                return;
            }
        }
        let handle = entry.file_name().to_string_lossy().into_owned();
        if worktree_in_use(&wt_path, sessions, live) {
            report.kept.push((wt_path.to_string_lossy().into_owned(), "a process or session is active in it"));
            continue;
        }
        let branch = swarm_branch_name(&plan.swarm_id, &handle);
        match cleanup_worker_workspace(&plan.root_dir, &worktrees_dir, &wt_path, &branch) {
            None => {
                clear_removed_swarm_worktree(swarm_mgr, dir, &plan.swarm_id, &handle, &wt_path);
                report.removed.push(wt_path.to_string_lossy().into_owned());
            }
            Some(why) => report.kept.push((wt_path.to_string_lossy().into_owned(), why)),
        }
    }
}

/// Reclaim clean worker worktrees for swarms whose coordinator session was
/// archived (or deleted), whose swarm was superseded, or whose swarm has
/// sat idle past the repository's configured idle TTL (`idle_ttl_for_repo`).
/// When `idle_ttl_for_repo` returns `None`, unarchived non-superseded swarms
/// are left untouched. Never removes dirty, active, or unmerged trees.
pub fn sweep_stale_swarm_worktrees(
    swarms_root: &Path,
    swarm_mgr: Option<&SwarmManager>,
    sessions: &[crate::store::index::SessionEntry],
    live: &crate::worktree_cleanup::Live,
    now: chrono::DateTime<Utc>,
    idle_ttl_for_repo: &dyn Fn(&str) -> Option<chrono::Duration>,
) -> SwarmWorktreeSweepReport {
    let mut report = SwarmWorktreeSweepReport::default();
    let Ok(swarms) = fs::read_dir(swarms_root) else { return report };
    for swarm_dir in swarms.flatten() {
        let dir = swarm_dir.path();
        if !dir.join("worktrees").is_dir() {
            continue;
        }
        let id_hint = dir.file_name().and_then(|n| n.to_str());
        let Some(plan) = load_swarm_plan(swarm_mgr, &dir, id_hint) else { continue };
        if swarm_has_live_work(&plan, sessions, live) {
            continue;
        }
        let coordinator_session = plan
            .members
            .iter()
            .find(|m| m.name == "coordinator")
            .and_then(|m| m.session_id.as_deref());
        let coordinator_record = coordinator_session.and_then(|sid| sessions.iter().find(|s| s.id == sid));
        let coordinator_archived = coordinator_record.is_some_and(|s| s.archived);
        let coordinator_gone = coordinator_session.is_some() && coordinator_record.is_none();
        let last_activity = plan
            .members
            .iter()
            .filter_map(|m| m.last_active_at.as_deref().and_then(parse_rfc3339_utc))
            .chain(parse_rfc3339_utc(&plan.updated_at))
            .max();
        let idle_expired = idle_ttl_for_repo(&plan.root_dir)
            .is_some_and(|ttl| last_activity.is_some_and(|at| now.signed_duration_since(at) >= ttl));
        let eligible = plan.superseded_by.is_some() || coordinator_archived || coordinator_gone || idle_expired;
        if eligible {
            // If eligibility rests solely on the coordinator being archived,
            // re-check `archived == true` right before removing each worktree.
            let require_archived = if coordinator_archived && plan.superseded_by.is_none() && !idle_expired {
                coordinator_session
            } else {
                None
            };
            reclaim_swarm_dir(&dir, &plan, swarm_mgr, sessions, live, require_archived, &mut report);
        }
    }
    report
}

/// Immediately reclaim clean worker worktrees for swarms owned by any of
/// `archived_session_ids` when those sessions are still archived.
pub fn reclaim_worktrees_for_archived_sessions(
    swarms_root: &Path,
    swarm_mgr: Option<&SwarmManager>,
    archived_session_ids: &[String],
    sessions: &[crate::store::index::SessionEntry],
    live: &crate::worktree_cleanup::Live,
) -> SwarmWorktreeSweepReport {
    let mut report = SwarmWorktreeSweepReport::default();
    if archived_session_ids.is_empty() {
        return report;
    }
    let archived: HashSet<&str> = archived_session_ids.iter().map(String::as_str).collect();
    let Ok(swarms) = fs::read_dir(swarms_root) else { return report };
    for swarm_dir in swarms.flatten() {
        let dir = swarm_dir.path();
        if !dir.join("worktrees").is_dir() {
            continue;
        }
        let id_hint = dir.file_name().and_then(|n| n.to_str());
        let Some(plan) = load_swarm_plan(swarm_mgr, &dir, id_hint) else { continue };
        let coordinator_sid = plan
            .members
            .iter()
            .find(|m| m.name == "coordinator")
            .and_then(|m| m.session_id.as_deref());
        let Some(sid) = coordinator_sid.filter(|sid| archived.contains(*sid)) else {
            continue;
        };
        // Verify the coordinator session is still archived in the freshly loaded index.
        let still_archived = sessions.iter().find(|s| s.id == sid).is_some_and(|s| s.archived);
        if !still_archived || swarm_has_live_work(&plan, sessions, live) {
            continue;
        }
        reclaim_swarm_dir(&dir, &plan, swarm_mgr, sessions, live, Some(sid), &mut report);
    }
    report
}

// ---------------------------------------------------------------------------
// Desktop Tauri IPC Commands (`#[cfg(feature = "desktop")]`)
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
pub mod commands {
    use std::sync::Arc;

    use serde::de::DeserializeOwned;
    use serde_json::{json, Value};
    use tauri::Emitter as _;

    use super::{
        normalize_channel, PublishedSwarmOverview, SwarmBoardMessage,
        SwarmHostStats, SwarmMachineTarget, SwarmManager, SwarmMember, SwarmMemberState,
        SwarmOverviewInput, SwarmPlan, SwarmPlanTask, SwarmSnapshot, SwarmStickyConfig,
        SwarmStickyUpdate, SwarmStickyUpdated, SwarmSummary, SwarmThread, SwarmWorkspaceMode,
        SWARM_STICKY_UPDATED_EVENT,
    };

    /// Hand a swarm command to the attached local runtime's live [`crate::swarm_host::SwarmHost`], which shares its
    /// state with the MCP tools, starts and stops the agents, and wakes them. Without a runtime it is refused: written
    /// from here, a change would reach no agent, and the runtime would take the board for another's.
    async fn change<T>(
        app_state: tauri::State<'_, crate::AppState>,
        operation: &'static str,
        params: Value,
    ) -> Result<T, String>
    where
        T: DeserializeOwned + Send + 'static,
    {
        let sessions = app_state.sessions().map_err(|e| format!("{e:#}"))?;
        tauri::async_runtime::spawn_blocking(move || sessions.swarm(operation, params).map_err(|e| format!("{e:#}")))
            .await
            .map_err(|e| format!("{e:#}"))?
    }

    /// Read through the runtime; while none is attached, `from_disk` is given what stands on the disk now of `only` this swarm.
    async fn read<T, F>(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        operation: &'static str,
        params: Value,
        only: String,
        from_disk: F,
    ) -> Result<T, String>
    where
        T: DeserializeOwned + Send + 'static,
        F: FnOnce(SwarmManager) -> anyhow::Result<T> + Send + 'static,
    {
        let sessions = app_state.sessions().ok();
        let mgr = manager.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(sessions) = sessions {
                return sessions.swarm(operation, params).map_err(|e| format!("{e:#}"));
            }
            mgr.as_on_disk(&only).and_then(from_disk).map_err(|e| format!("{e:#}"))
        })
        .await
        .map_err(|e| format!("{e:#}"))?
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn swarm_create(
        app_state: tauri::State<'_, crate::AppState>,
        title: String,
        goal: String,
        root_dir: String,
        coordinator_agent: Option<String>,
        coordinator_model: Option<String>,
        coordinator_effort: Option<String>,
        session_id: Option<String>,
        tab_id: Option<String>,
        new_task: Option<bool>,
        force: Option<bool>,
    ) -> Result<SwarmSnapshot, String> {
        let params = json!({
            "title": title,
            "goal": goal,
            "rootDir": root_dir,
            "coordinatorAgent": coordinator_agent,
            "coordinatorModel": coordinator_model,
            "coordinatorEffort": coordinator_effort,
            "sessionId": session_id,
            "tabId": tab_id,
            "newTask": new_task,
            "force": force,
        });
        change(app_state, "create", params).await
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn swarm_remote_turn_completed(
        app_state: tauri::State<'_, crate::AppState>,
        session_id: String,
        tab_id: String,
        summary: Option<String>,
        failed: Option<bool>,
        error: Option<String>,
        turn_seq: Option<u64>,
    ) -> Result<serde_json::Value, String> {
        let params = json!({
            "sessionId": session_id,
            "tabId": tab_id,
            "summary": summary,
            "failed": failed.unwrap_or(false),
            "error": error,
            "turnSeq": turn_seq,
        });
        change(app_state, "remoteTurnCompleted", params).await
    }

    /// A device answers again: stop the workers killed while it was away, then send what waits
    /// for the ones on it.
    #[tauri::command]
    pub async fn swarm_resume_remote_workers(
        app_state: tauri::State<'_, crate::AppState>,
    ) -> Result<serde_json::Value, String> {
        change(app_state, "resumeRemoteWorkers", json!({})).await
    }

    #[tauri::command]
    pub async fn swarm_list(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
    ) -> Result<Vec<SwarmSummary>, String> {
        let sessions = app_state.sessions().ok();
        let mgr = manager.inner().clone();
        tauri::async_runtime::spawn_blocking(move || match sessions {
            Some(sessions) => sessions.swarm("list", json!({})),
            None => mgr.list_on_disk(),
        }.map_err(|e| format!("{e:#}")))
        .await
        .map_err(|e| format!("{e:#}"))?
    }

    #[tauri::command]
    pub async fn swarm_get_sticky(
        manager: tauri::State<'_, Arc<SwarmManager>>,
        scope_key: String,
    ) -> Result<SwarmStickyConfig, String> {
        let mgr = manager.inner().clone();
        tauri::async_runtime::spawn_blocking(move || mgr.get_sticky(&scope_key))
            .await
            .map_err(|e| format!("{e:#}"))?
            .map_err(|e| format!("{e:#}"))
    }

    #[tauri::command]
    pub async fn swarm_set_sticky(
        app: tauri::AppHandle,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        scope_key: String,
        patch: Option<Value>,
        config: Option<Value>,
        reset: Option<bool>,
    ) -> Result<SwarmStickyConfig, String> {
        let update = if reset.unwrap_or(false) {
            SwarmStickyUpdate::Reset
        } else {
            SwarmStickyUpdate::Patch(patch.or(config).unwrap_or_else(|| json!({})))
        };
        let mgr = manager.inner().clone();
        let scope_for_task = scope_key.clone();
        let updated = tauri::async_runtime::spawn_blocking(move || {
            mgr.set_sticky(&scope_for_task, update)
        })
        .await
        .map_err(|e| format!("{e:#}"))?
        .map_err(|e| format!("{e:#}"))?;
        let _ = app.emit(
            SWARM_STICKY_UPDATED_EVENT,
            SwarmStickyUpdated {
                scope_key: scope_key.trim().to_string(),
                config: updated.clone(),
            },
        );
        Ok(updated)
    }

    #[tauri::command]
    pub async fn swarm_get_snapshot(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        with_messages: Option<bool>,
        before: Option<u64>,
    ) -> Result<SwarmSnapshot, String> {
        let params = json!({ "swarmId": swarm_id, "withMessages": with_messages, "before": before });
        read(app_state, manager, "getSnapshot", params, swarm_id.clone(), move |mgr| {
            if with_messages == Some(false) { mgr.get_swarm_team(&swarm_id) } else { mgr.get_swarm_page(&swarm_id, before, super::BOARD_PAGE_BYTES) }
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
        read(app_state, manager, "get", params, swarm_id.clone(), move |mgr| {
            mgr.get_swarm_snapshot(&swarm_id)
        })
        .await
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn swarm_add_worker(
        app_state: tauri::State<'_, crate::AppState>,
        swarm_id: String,
        name: String,
        role: Option<String>,
        agent: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        workspace_mode: Option<SwarmWorkspaceMode>,
        brief: String,
        machine_target: Option<SwarmMachineTarget>,
        project: Option<String>,
        owned_slice: Option<String>,
        thread_id: Option<String>,
        session_id: Option<String>,
        tab_id: Option<String>,
    ) -> Result<SwarmMember, String> {
        let params = json!({
            "swarmId": swarm_id,
            "name": name,
            "role": role,
            "agent": agent,
            "model": model,
            "effort": effort,
            "workspaceMode": workspace_mode,
            "brief": brief,
            "machineTarget": machine_target,
            "project": project,
            "ownedSlice": owned_slice,
            "threadId": thread_id,
            "sessionId": session_id,
            "tabId": tab_id,
        });
        change(app_state, "addWorker", params).await
    }

    #[tauri::command]
    pub async fn swarm_switch_model(
        app_state: tauri::State<'_, crate::AppState>,
        swarm_id: String,
        name: String,
        model: Option<String>,
        agent: Option<String>,
        effort: Option<String>,
    ) -> Result<SwarmMember, String> {
        let params = json!({
            "swarmId": swarm_id,
            "name": name,
            "model": model,
            "agent": agent,
            "effort": effort,
        });
        change(app_state, "switchModel", params).await
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn swarm_post_message(
        app_state: tauri::State<'_, crate::AppState>,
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
        change(app_state, "postMessage", params).await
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
        read(app_state, manager, "readBoard", params, swarm_id.clone(), move |mgr| {
            let mut messages = match (
                member.as_deref().map(str::trim).filter(|s| !s.is_empty()),
                seqs.as_deref(),
            ) {
                // Its read mark is the runtime's to move.
                (Some(m), None) => mgr.peek_for_member(&swarm_id, m, since.unwrap_or(0), u64::MAX, limit.unwrap_or(usize::MAX))?,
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
        swarm_id: String,
        up_to_seq: Option<u64>,
        member: Option<String>,
    ) -> Result<u64, String> {
        let params = json!({
            "swarmId": swarm_id,
            "upToSeq": up_to_seq,
            "member": member,
        });
        change(app_state, "markRead", params).await
    }

    #[tauri::command]
    pub async fn swarm_update_plan(
        app_state: tauri::State<'_, crate::AppState>,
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
        change(app_state, "updatePlan", params).await
    }

    #[tauri::command]
    pub async fn swarm_update_member_state(
        app_state: tauri::State<'_, crate::AppState>,
        swarm_id: String,
        name: String,
        state: SwarmMemberState,
    ) -> Result<SwarmMember, String> {
        let params = json!({
            "swarmId": swarm_id,
            "name": name,
            "state": state,
        });
        change(app_state, "updateMemberState", params).await
    }

    #[tauri::command]
    pub async fn swarm_kill_worker(
        app_state: tauri::State<'_, crate::AppState>,
        swarm_id: String,
        name: String,
    ) -> Result<SwarmMember, String> {
        let params = json!({
            "swarmId": swarm_id,
            "name": name,
        });
        change(app_state, "killWorker", params).await
    }

    #[tauri::command]
    pub async fn swarm_publish_overview(
        app_state: tauri::State<'_, crate::AppState>,
        swarm_id: String,
        overview: SwarmOverviewInput,
    ) -> Result<PublishedSwarmOverview, String> {
        let params = json!({
            "swarmId": swarm_id,
            "overview": overview,
        });
        change(app_state, "publishOverview", params).await
    }

    #[tauri::command]
    pub async fn swarm_get_overview(
        app_state: tauri::State<'_, crate::AppState>,
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
    ) -> Result<Option<PublishedSwarmOverview>, String> {
        let params = json!({ "swarmId": swarm_id });
        read(app_state, manager, "getOverview", params, swarm_id.clone(), move |mgr| {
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
        read(app_state, manager, "hostStats", params, swarm_id.clone(), move |mgr| {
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
            agent: None,
            model: String::new(),
            desired_model: String::new(),
            applied_model: String::new(),
            effort: None,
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
            stop_pending: false,
            held_wake: None,
            limit_until: None,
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

    /// The texts of `parseDoneMarker` in src/lib/swarmBoard.test.ts, word for word: the board and
    /// the window must never read one differently.
    #[test]
    fn a_marker_counts_where_it_reports_and_not_where_it_is_talked_about() {
        for (text, report) in [
            ("[done] All tests pass.", true),
            ("@coordinator, @w2: [done] Ready", true),
            ("**[done]** Ready", true),
            ("What I did.\n\n[done] It works.", true),
            ("The report is long. [done]", true),
            ("The report is long. [done] @coordinator", true),
            ("From a worker's [done] until the main agent wakes: 4 s", false),
            ("- **[done] until the main agent wakes, 4 s:** two waits", false),
            ("The text says \"conclude with [done]\"", false),
            ("Write `[done]`", false),
            ("```\n[done] example\n```", false),
            ("The report is long. [done].", true),
            ("```\n[done] in code that is never closed", false),
        ] {
            assert_eq!(parse_done_marker(text), report, "{text:?}");
            let stuck = text.replace("[done]", "[blocked]");
            assert_eq!(parse_blocked_marker(&stuck), report, "{stuck:?}");
            assert!(!parse_done_marker(&stuck) && !parse_blocked_marker(text), "{text:?}");
            let gave_up = text.replace("[done]", "[failed]");
            assert_eq!(parse_failed_marker(&gave_up), report, "{gave_up:?}");
            assert!(!parse_done_marker(&gave_up) && !parse_blocked_marker(&gave_up) && !parse_failed_marker(text), "{text:?}");
        }
    }

    /// The texts are those of `reportIn` in src/lib/swarmBoard.test.ts.
    #[test]
    fn a_log_with_failed_tests_in_it_is_not_a_worker_that_gave_up() {
        for (text, report) in [
            ("@coordinator The run as it stands:\n[FAILED] checkout.spec.ts\n[PASSED] cart.spec.ts\nLooking into it.", false),
            ("[FAILED] The library has no such call.", true),
            ("What I tried.\n[failed] @coordinator It has no such call.", true),
            ("It has no such call. [FAILED]", true),
        ] {
            assert_eq!(parse_failed_marker(text), report, "{text:?}");
        }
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
    fn get_swarm_meta_matches_snapshot_metadata_across_lifecycle() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();

        let assert_meta_matches_snapshot = |swarm_id: &str| {
            let snap = mgr.get_swarm_snapshot(swarm_id).unwrap();
            let meta = mgr.get_swarm_meta(swarm_id).unwrap();
            assert_eq!(meta.swarm_id, snap.swarm_id);
            assert_eq!(meta.title, snap.title);
            assert_eq!(meta.goal, snap.goal);
            assert_eq!(meta.root_dir, snap.root_dir);
            assert_eq!(meta.workers, snap.workers);
            assert_eq!(meta.threads, snap.threads);
            assert_eq!(meta.tasks, snap.tasks);
            assert_eq!(meta.head_seq, snap.messages.last().map_or(0, |m| m.seq));
            assert_eq!(meta.message_count, snap.messages.len());
            assert_eq!(meta.last_read_seq, snap.last_read_seq);
            assert_eq!(meta.created_at, snap.created_at);
            assert_eq!(meta.updated_at, snap.updated_at);
            assert_eq!(meta.overview, snap.overview);
            assert_eq!(meta.host_stats, snap.host_stats);
            assert_eq!(meta.superseded_by, snap.superseded_by);

            assert_eq!(mgr.swarm_root_dir(swarm_id).unwrap(), snap.root_dir);
            let (own_root, own_sessions) = mgr.swarm_ownership_info(swarm_id).unwrap();
            assert_eq!(own_root, snap.root_dir);
            let expected_sessions: Vec<String> = snap
                .workers
                .iter()
                .filter_map(|w| w.session_id.clone())
                .collect();
            assert_eq!(own_sessions, expected_sessions);

            for worker in &snap.workers {
                assert_eq!(mgr.get_member(swarm_id, &worker.name).unwrap().as_ref(), Some(worker));
                assert_eq!(
                    mgr.member_cursor(swarm_id, &worker.name).unwrap(),
                    Some((worker.id.clone(), worker.last_read_seq))
                );
            }
            assert_eq!(mgr.get_member(swarm_id, "does-not-exist").unwrap(), None);
            assert_eq!(mgr.member_cursor(swarm_id, "does-not-exist").unwrap(), None);
        };

        // 1. Fresh active swarm (empty message log).
        let first = mgr
            .register_or_get_coordinator("sess-c", "tab-c", "/tmp/repo", "Wave 2", "Speed up", Some("m1".into()))
            .unwrap();
        assert_meta_matches_snapshot(&first.swarm_id);

        // 2. Updated swarm: workers bound/killed, messages posted, cursor advanced, title/overview/host_stats updated.
        mgr.add_worker(&first.swarm_id, "alpha", "Worker", "m1", SwarmWorkspaceMode::Inherit, "Own alpha", None).unwrap();
        mgr.bind_member_tab(&first.swarm_id, "alpha", "sess-a", "tab-a").unwrap();
        mgr.add_worker(&first.swarm_id, "beta", "Worker", "m1", SwarmWorkspaceMode::Inherit, "Own beta", None).unwrap();
        mgr.bind_member_tab(&first.swarm_id, "beta", "sess-b", "tab-b").unwrap();
        let msg = mgr.post_message(&first.swarm_id, "coordinator", "@alpha please run checks").unwrap();
        mgr.advance_read_cursor(&first.swarm_id, "alpha", msg.seq).unwrap();
        mgr.set_title(&first.swarm_id, "Wave 2 Updated").unwrap();
        mgr.publish_overview(
            &first.swarm_id,
            SwarmOverviewInput {
                version: 1,
                goal: Some(SwarmOverviewGoal {
                    title: "Ship metadata accessor".to_string(),
                    line: Some("In progress".to_string()),
                }),
                threads: vec![SwarmOverviewThread {
                    id: "th1".to_string(),
                    title: "Core".to_string(),
                    goal: None,
                    tasks: vec!["t1".to_string()],
                }],
                tasks: vec![SwarmOverviewTask {
                    id: "t1".to_string(),
                    title: "Avoid snapshot clones".to_string(),
                    owners: vec!["alpha".to_string()],
                    state: Some("active".to_string()),
                    note: None,
                    progress: None,
                }],
            },
        )
        .unwrap();
        mgr.record_host_tool_event(&first.swarm_id, false, None).unwrap();
        mgr.kill_worker(&first.swarm_id, "beta").unwrap();
        assert_meta_matches_snapshot(&first.swarm_id);

        // 3. Superseded (archived/ended) swarm after starting a consecutive coordinator task.
        let second = mgr
            .start_new_task_on_coordinator("sess-c", "tab-c", "/tmp/repo", "Wave 3", "Next goal", Some("m1".into()), true)
            .unwrap();
        assert!(mgr.get_swarm_meta(&first.swarm_id).unwrap().superseded_by.is_some());
        assert_meta_matches_snapshot(&first.swarm_id);
        assert_meta_matches_snapshot(&second.swarm_id);

        // 4. Missing swarm returns errors consistently across all metadata accessors.
        assert!(mgr.get_swarm_meta("swarm-missing").is_err());
        assert!(mgr.swarm_root_dir("swarm-missing").is_err());
        assert!(mgr.swarm_ownership_info("swarm-missing").is_err());
        assert!(mgr.get_member("swarm-missing", "alpha").is_err());
        assert!(mgr.member_cursor("swarm-missing", "alpha").is_err());
    }

    #[test]
    fn concerned_by_matches_scan_mentions_and_channels_and_legacy_messages() {
        let mut active = HashSet::new();
        active.insert("ops".to_string());
        active.insert("release-eng".to_string());

        let mut ops_member = test_member("worker-1", SwarmWakeMode::Mentions, 0);
        ops_member.channels = Some(vec!["ops".to_string()]);
        let mut wild_member = test_member("sre", SwarmWakeMode::Mentions, 0);
        wild_member.channels = Some(vec!["*".to_string()]);
        let mut plain_member = test_member("worker-2", SwarmWakeMode::Mentions, 0);
        plain_member.channels = None;
        let coord = test_member("coordinator", SwarmWakeMode::Mentions, 0);

        let members = [&ops_member, &wild_member, &plain_member, &coord];

        let cases = [
            "plain text with no mentions at all",
            "hey @WORKER-1 please look",
            "group ping @worker check status",
            "broadcast @ALL stop now",
            "email dev@worker-1.com and café@worker-1 and @worker-1é must not match",
            "channel ping @#OPS and @#Release-Eng!",
            "channel miss @#inactive and foo@#ops",
            "[done] finished everything without mentioning coordinator",
            "[blocked] waiting on credentials",
        ];

        for (idx, text) in cases.iter().enumerate() {
            let seq = (idx + 1) as u64;
            let current = test_msg(seq, "alpha", text);
            // Simulate a legacy persisted JSONL message whose `mentions` array was omitted.
            let legacy_json = serde_json::json!({
                "seq": seq,
                "sender": "alpha",
                "text": text,
                "createdAt": "2026-12-04T00:00:00Z",
                "isDone": parse_done_marker(text),
            });
            let legacy: SwarmBoardMessage = serde_json::from_value(legacy_json).unwrap();
            assert!(legacy.mentions.is_empty());

            let (expected_mentions, expected_channels) = scan_mentions_and_channels(text);
            for member in members {
                let target = normalize_handle(&member.name);
                let group_prefix = member_group_prefix(&target);
                let reference = (target == "coordinator" && is_report(&current))
                    || expected_mentions.iter().any(|m| {
                        m == &target || m == "all" || group_prefix == Some(m.as_str())
                    })
                    || expected_channels.iter().any(|ch| {
                        active.contains(ch) && member_subscribed_to_channel(member, ch)
                    });
                assert_eq!(
                    concerned_by(member, &current, &active),
                    reference,
                    "current mismatch for member={} text={text:?}",
                    member.name
                );
                assert_eq!(
                    concerned_by(member, &legacy, &active),
                    reference,
                    "legacy mismatch for member={} text={text:?}",
                    member.name
                );
            }
        }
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
    fn an_open_board_is_sent_a_worker_again_once_its_chat_is_known() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Coupons", "Ship coupons", "").unwrap();
        let mut board = mgr.subscribe_all();
        let mut chats = move || {
            let mut seen = Vec::new();
            while let Ok(event) = board.try_recv() {
                if let SwarmBoardEvent::MemberAdded { member, .. } = event {
                    seen.push((member.name.clone(), member.tab_id.clone(), member.machine_target.kind.is_local()));
                }
            }
            seen
        };
        let near = mgr.add_worker(&swarm.swarm_id, "near", "Worker", "m1", SwarmWorkspaceMode::Inherit, "Do it", None).unwrap();
        let far = mgr.add_worker(&swarm.swarm_id, "far", "Worker", "m1", SwarmWorkspaceMode::Inherit, "Do it", None).unwrap();
        assert_eq!(chats(), [("near".to_string(), None, true), ("far".to_string(), None, true)]);
        mgr.bind_member_tab_if_member_id(&swarm.swarm_id, "near", &near.id, "s1", "t1").unwrap();
        let studio = SwarmMachineTarget { kind: SwarmMachineKind::Machine, host_id: "machine:studio".into(), label: None };
        mgr.bind_remote_worker_if_member_id(&swarm.swarm_id, "far", &far.id, "s2", "t2", studio, None).unwrap();
        assert_eq!(chats(), [("near".to_string(), Some("t1".to_string()), true), ("far".to_string(), Some("t2".to_string()), false)]);
        // One that was taken off meanwhile is not brought back.
        assert!(mgr.bind_member_tab_if_member_id(&swarm.swarm_id, "near", "another", "s3", "t3").is_err());
        assert!(chats().is_empty());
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
        let loaded = load_swarm_from_dir(&dir, Load::AndRepair).unwrap();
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
        let loaded = load_swarm_from_dir(&dir, Load::AndRepair).unwrap();
        assert_eq!(loaded.messages, vec![post, next]);
        assert_eq!(loaded.uncertain_deliveries.len(), 1);
        assert!(loaded.pending.is_empty());
        let refused = mgr.post_message(&id, "alice", "stale writer").unwrap_err().to_string();
        assert!(refused.contains("Restart TerminalX"), "what to do, in plain words: {refused}");
        assert_eq!(mgr.read_board(&id, None, None, None).unwrap().len(), 1);
    }

    #[test]
    fn a_message_on_the_board_is_sent_also_when_the_files_beside_it_cannot_be_saved() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("full", "test", "").unwrap().swarm_id;
        mgr.park(&id, "coordinator", 0, SwarmWakeMode::Mentions).unwrap();
        let checkpoint = tmp.path().join(&id).join("checkpoint.json");
        let kept = fs::read(&checkpoint).unwrap();
        // Nothing can be written there any more, as on a full disk.
        fs::remove_file(&checkpoint).unwrap();
        fs::create_dir(&checkpoint).unwrap();

        let mut events = mgr.subscribe_all();
        let sent = mgr.post_message(&id, "alice", "@coordinator hello").expect("it stands on the board");
        assert!(matches!(events.try_recv(), Ok(SwarmBoardEvent::MessagePosted { message, .. }) if message == sent), "and the window hears of it");
        assert_eq!(mgr.take_wake_if(&id, |_| true).unwrap().through, sent.seq, "its reader is woken");

        fs::remove_dir(&checkpoint).unwrap();
        fs::write(&checkpoint, kept).unwrap();
        let again = SwarmManager::with_root(tmp.path().into()).unwrap();
        assert_eq!(again.read_board(&id, None, None, None).unwrap(), std::slice::from_ref(&sent));
        assert_eq!(again.take_wake_if(&id, |_| true).unwrap().through, sent.seq);
    }

    #[test]
    fn an_agent_that_is_handed_a_part_of_its_messages_is_woken_for_the_rest() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("long", "test", "").unwrap().swarm_id;
        mgr.park(&id, "coordinator", 0, SwarmWakeMode::Mentions).unwrap();
        let long = "a".repeat(BOARD_READ_BYTES / 3);
        for _ in 0..5 {
            mgr.post_message(&id, "alice", format!("@coordinator {long}")).unwrap();
        }
        let wake = || {
            let wake = mgr.take_wake_if(&id, |_| true)?;
            mgr.ack_wake(&id, &wake, true).unwrap();
            Some(wake.through)
        };
        let read = |since: u64, limit: usize| {
            let read = mgr.read_for_member_keeping_rest(&id, "coordinator", since, limit).unwrap();
            (read.messages.iter().map(|m| m.seq).collect::<Vec<_>>(), read.more)
        };
        assert_eq!(wake(), Some(5));
        assert_eq!(read(0, 100), (vec![1, 2], true), "no more than one answer holds");
        // It takes that for all, and ends its turn.
        let (member, quietly) = mgr.on_turn_finished_detailed(&id, "coordinator", SwarmTurnOutcome::Completed).unwrap();
        assert!(member.is_live() && !quietly, "it did not ignore what it was woken for");
        assert_eq!(wake(), Some(5));
        assert_eq!(read(2, 1), (vec![3], true), "a limit leaves the rest unread too");
        mgr.on_turn_finished(&id, "coordinator", SwarmTurnOutcome::Completed).unwrap();
        assert_eq!(wake(), Some(5));
        assert_eq!(read(3, 100), (vec![4, 5], false));
        mgr.on_turn_finished(&id, "coordinator", SwarmTurnOutcome::Completed).unwrap();
        assert_eq!(wake(), None);

        // One message that is longer than an answer comes whole, and one that reads nothing is still found out.
        mgr.post_message(&id, "alice", format!("@coordinator {long}{long}{long}{long}")).unwrap();
        assert_eq!(wake(), Some(6));
        let (_, quietly) = mgr.on_turn_finished_detailed(&id, "coordinator", SwarmTurnOutcome::Completed).unwrap();
        assert!(quietly);
        assert_eq!(read(5, 100), (vec![6], false));

        let before = mgr.get_swarm_team(&id).unwrap().workers;
        let newest = mgr.newest_for_member(&id, "coordinator", 100).unwrap();
        assert_eq!(newest.messages.iter().map(|m| m.seq).collect::<Vec<_>>(), [6], "the newest that fit");
        assert_eq!(mgr.get_swarm_team(&id).unwrap().workers, before);
    }

    #[test]
    fn a_long_board_is_handed_over_in_pieces_newest_first_and_none_is_too_long() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("pieces", "test", "").unwrap().swarm_id;
        // Quotes and line ends take two bytes each on their way.
        let text = "\"a\"\n".repeat(500);
        for n in 0..20 { mgr.post_message(&id, "alice", format!("{n} {text}")).unwrap(); }
        let max = 16 * 1024;
        let size = |snapshot: &SwarmSnapshot| serde_json::to_vec(snapshot).unwrap().len();

        let (mut seen, mut before, mut left) = (Vec::new(), None, 20);
        while left > 0 {
            let page = mgr.get_swarm_page(&id, before, max).unwrap();
            assert!(size(&page) <= max, "{} bytes", size(&page));
            assert!(page.messages.len() > 1, "as many as fit");
            left = page.earlier_messages;
            before = page.messages.first().map(|m| m.seq);
            seen.splice(0..0, page.messages);
        }
        assert_eq!(seen, mgr.read_board(&id, None, None, None).unwrap(), "each of them once and in order");
        assert!(mgr.get_swarm_page(&id, Some(1), max).unwrap().messages.is_empty(), "nothing before the first");
        assert_eq!(mgr.get_swarm_page(&id, None, BOARD_PAGE_BYTES).unwrap(), mgr.get_swarm_snapshot(&id).unwrap());

        // One that is too long by itself is cut, and says so; also as news, and beside the team.
        let long = mgr.post_message(&id, "alice", "é".repeat(max)).unwrap();
        let page = mgr.get_swarm_page(&id, None, max).unwrap();
        assert!(size(&page) <= max + max / 8);
        assert_eq!((page.messages.len(), page.messages[0].seq, page.earlier_messages), (1, long.seq, 20));
        assert!(page.messages[0].text.starts_with("éé") && page.messages[0].text.ends_with(" characters left out]"));
        let news = |max| event_cut_for_wire(&SwarmBoardEvent::MessagePosted { swarm_id: id.clone(), message: long.clone() }, max);
        assert!(news(1024 * 1024).is_none(), "one that fits goes as it is");
        assert!(serde_json::to_vec(&news(max).unwrap()).unwrap().len() < max + 256);
    }

    #[test]
    fn a_message_that_comes_while_an_agent_works_wakes_it_also_when_it_posts_before_it_read_it() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("cross", "test", "").unwrap().swarm_id;
        mgr.park(&id, "coordinator", 0, SwarmWakeMode::Mentions).unwrap();
        let post = |from: &str, text: &str| mgr.post_message(&id, from, text).unwrap().seq;
        let wake = || {
            let wake = mgr.take_wake_if(&id, |_| true)?;
            mgr.ack_wake(&id, &wake, true).unwrap();
            Some(wake.through)
        };
        let ends = || {
            let (member, quietly) = mgr.on_turn_finished_detailed(&id, "coordinator", SwarmTurnOutcome::Completed).unwrap();
            assert!(member.is_live() && !quietly);
        };
        // It answers without reading: what it was woken for is done with.
        let first = post("alice", "@coordinator first");
        assert_eq!(wake(), Some(first));
        post("coordinator", "@alice on it");
        ends();
        assert_eq!(wake(), None, "not again and again for the same");

        // A second message crosses its answer.
        let second = post("alice", "@coordinator second");
        assert_eq!(wake(), Some(second));
        let crossed = post("alice", "@coordinator stop, not that one");
        post("coordinator", "@alice done with the second");
        ends();
        assert_eq!(wake(), Some(crossed), "it never saw that one");
        let read = mgr.read_for_member_keeping_rest(&id, "coordinator", second, 100).unwrap();
        assert_eq!(read.messages[0].seq, crossed);
        // Talk of others that is not for it holds nothing up.
        post("alice", "@bob see you");
        let last = post("coordinator", "all right");
        ends();
        assert_eq!(wake(), None);
        assert_eq!(mgr.get_swarm_team(&id).unwrap().workers[0].last_read_seq, last);

        // It reads a part of what waits, and posts: the rest still wakes it.
        let third = post("alice", "@coordinator third");
        assert_eq!(wake(), Some(third));
        let fourth = post("alice", "@coordinator fourth");
        let part = mgr.read_for_member_keeping_rest(&id, "coordinator", last, 1).unwrap();
        assert_eq!((part.messages[0].seq, part.more), (third, true));
        post("coordinator", "@alice the third is done");
        ends();
        assert_eq!(wake(), Some(fourth));
    }

    #[test]
    fn messages_are_handed_over_also_when_the_read_mark_cannot_be_saved() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("full", "test", "").unwrap().swarm_id;
        mgr.post_message(&id, "alice", "@coordinator hello").unwrap();
        let checkpoint = tmp.path().join(&id).join("checkpoint.json");
        fs::remove_file(&checkpoint).unwrap();
        fs::create_dir(&checkpoint).unwrap();
        assert_eq!(mgr.read_for_member_keeping_rest(&id, "coordinator", 0, 100).unwrap().messages.len(), 1);
    }

    #[test]
    fn a_full_disk_keeps_no_wake_and_no_end_of_a_turn_from_counting() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("full", "test", "").unwrap().swarm_id;
        mgr.park(&id, "coordinator", 0, SwarmWakeMode::Mentions).unwrap();
        mgr.post_message(&id, "alice", "@coordinator hello").unwrap();
        let wake = mgr.take_wake_if(&id, |_| true).unwrap();
        let checkpoint = tmp.path().join(&id).join("checkpoint.json");
        fs::remove_file(&checkpoint).unwrap();
        fs::create_dir(&checkpoint).unwrap();
        let mut events = mgr.subscribe_all();
        let states = |events: &mut broadcast::Receiver<SwarmBoardEvent>| {
            std::iter::from_fn(|| events.try_recv().ok())
                .filter_map(|event| match event { SwarmBoardEvent::MemberStateChanged { state, .. } => Some(state), _ => None })
                .collect::<Vec<_>>()
        };
        mgr.ack_wake(&id, &wake, true).unwrap();
        assert_eq!(states(&mut events), [SwarmMemberState::Working], "the window is told");
        mgr.read_for_member_keeping_rest(&id, "coordinator", 0, 100).unwrap();
        let (member, _) = mgr.on_turn_finished_detailed(&id, "coordinator", SwarmTurnOutcome::Completed).unwrap();
        assert_eq!((member.state, states(&mut events)), (SwarmMemberState::Waiting, vec![SwarmMemberState::Waiting]));

        // Room again: the next save holds it all.
        fs::remove_dir(&checkpoint).unwrap();
        let next = mgr.post_message(&id, "alice", "@coordinator again").unwrap().seq;
        assert_eq!(mgr.take_wake_if(&id, |_| true).unwrap().through, next);
        let later = SwarmManager::with_root(tmp.path().into()).unwrap();
        assert_eq!(later.get_swarm_team(&id).unwrap().workers[0].last_read_seq, member.last_read_seq);
    }

    #[test]
    fn a_worker_that_could_not_finish_tells_the_coordinator_and_leaves_its_place_and_its_task() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("failed", "test", "").unwrap().swarm_id;
        for name in ["alpha", "beta"] {
            mgr.add_worker(&id, name, "Worker", "m", SwarmWorkspaceMode::Inherit, "brief", None).unwrap();
        }
        let overview: SwarmOverviewInput = serde_json::from_value(serde_json::json!({
            "version": 1, "threads": [{ "id": "t", "title": "T", "tasks": ["own", "shared", "done"] }],
            "tasks": [
                { "id": "own", "title": "Own", "owners": ["alpha"], "state": "active" },
                { "id": "shared", "title": "Shared", "owners": ["alpha", "beta"], "state": "active" },
                { "id": "done", "title": "Done", "owners": ["alpha"], "state": "done" },
            ]
        })).unwrap();
        mgr.publish_overview(&id, overview).unwrap();
        mgr.park(&id, "coordinator", 0, SwarmWakeMode::Mentions).unwrap();

        // Without a name: it must reach the coordinator all the same.
        let said = mgr.post_message(&id, "alpha", "[failed] The library has no such call. Nothing is changed.").unwrap();
        assert_eq!(mgr.take_wake_if(&id, |m| m.name == "coordinator").unwrap().through, said.seq);
        let states: Vec<_> = mgr.get_overview(&id).unwrap().unwrap().overview.tasks.into_iter().map(|t| t.state.unwrap()).collect();
        assert_eq!(states, ["failed", "active", "done"]);

        // Told to try again, it does finish, also after a restart: its task is there to be looked at, but one that the
        // coordinator itself calls failed stays that.
        let later = SwarmManager::with_root(tmp.path().into()).unwrap();
        later.post_message(&id, "alpha", "[done] There is another way.").unwrap();
        let states = |mgr: &SwarmManager| mgr.get_overview(&id).unwrap().unwrap().overview.tasks.into_iter().map(|t| t.state.unwrap()).collect::<Vec<_>>();
        assert_eq!(states(&later), ["review", "active", "done"]);
        let mut settled = later.get_overview(&id).unwrap().unwrap().overview;
        settled.tasks[0].state = Some("failed".into());
        later.publish_overview(&id, settled).unwrap();
        later.post_message(&id, "alpha", "[done] Again").unwrap();
        assert_eq!(states(&later), ["failed", "active", "done"]);
        drop(later);
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        mgr.post_message(&id, "alpha", "[failed] Not after all").unwrap();
        mgr.on_turn_finished(&id, "alpha", SwarmTurnOutcome::Completed).unwrap();
        let slots = || {
            let team = mgr.get_swarm_snapshot(&id).unwrap();
            team.workers.iter().filter(|m| holds_member_slot(m, &team.messages)).map(|m| m.name.clone()).collect::<Vec<_>>()
        };
        assert_eq!(slots(), ["coordinator", "beta"], "it is idle, so another may work");
        mgr.post_message(&id, "alpha", "Looking again").unwrap();
        assert_eq!(slots(), ["coordinator", "alpha", "beta"], "only its last word counts");
    }

    #[test]
    fn who_asks_for_the_team_is_not_given_its_whole_board() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("team", "test", "").unwrap().swarm_id;
        assert!(mgr.get_swarm_team(&id).unwrap().messages.is_empty());
        for n in 0..3 { mgr.post_message(&id, "alice", format!("note {n}")).unwrap(); }
        let (team, whole) = (mgr.get_swarm_team(&id).unwrap(), mgr.get_swarm_snapshot(&id).unwrap());
        assert_eq!((team.messages.len(), whole.messages.len()), (1, 3));
        assert_eq!(team.messages.last(), whole.messages.last(), "the newest, for its number");
        assert_eq!((team.workers, team.root_dir, team.title), (whole.workers, whole.root_dir, whole.title));

        // Two days of a team that writes a lot. Asked with each turn and each post, this must not grow with the board.
        let size = |snapshot: SwarmSnapshot| serde_json::to_vec(&snapshot).unwrap().len();
        let short = size(mgr.get_swarm_team(&id).unwrap());
        {
            let mut swarms = mgr.swarms.write().unwrap();
            let inst = swarms.get_mut(&id).unwrap();
            let like = inst.messages[2].clone();
            inst.messages.extend((4..=5_000).map(|seq| SwarmBoardMessage { seq, text: "a".repeat(2_000), ..like.clone() }));
        }
        assert!(size(mgr.get_swarm_snapshot(&id).unwrap()) > 10_000_000);
        assert!(size(mgr.get_swarm_team(&id).unwrap()) < short + 2_100, "one message, however many there are");
    }

    #[test]
    fn a_look_at_the_disk_beside_a_running_team_shows_its_board_and_changes_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let window = SwarmManager::empty(tmp.path().into());
        let id = mgr.create_swarm("look", "test", "").unwrap().swarm_id;
        let other = mgr.create_swarm("beside", "test", "").unwrap().swarm_id;
        mgr.post_message(&id, "alice", "first").unwrap();
        let files = |id: &str| ["plan.json", "members.json", "checkpoint.json", "board.jsonl"].map(|name| fs::read(tmp.path().join(id).join(name)).unwrap());

        let before = files(&id);
        let look = window.as_on_disk(&id).unwrap();
        assert_eq!(look.read_board(&id, None, None, None).unwrap().len(), 1, "as it is now, not as the window found it");
        assert!(look.get_swarm_snapshot(&other).is_err(), "only what was asked for");
        assert_eq!(window.list_on_disk().unwrap().len(), 2);
        assert!(window.list_swarms().is_empty(), "the window keeps no team of its own");
        assert_eq!(files(&id), before);
        mgr.post_message(&id, "alice", "second").expect("the runtime is not shut out");
        let listed = window.list_on_disk().unwrap();
        assert_eq!(listed.iter().find(|swarm| swarm.swarm_id == id).unwrap().message_count, 2, "a list made again has the news");
        assert_eq!(listed, mgr.list_swarms());

        // Also a line that a crash cut off stays for the runtime to put right.
        fs::OpenOptions::new().append(true).open(tmp.path().join(&id).join("board.jsonl")).unwrap().write_all(b"{\"text\":\"ha").unwrap();
        let before = files(&id);
        assert_eq!(window.as_on_disk(&id).unwrap().read_board(&id, None, None, None).unwrap().len(), 2);
        assert_eq!(files(&id), before);
    }

    #[test]
    fn legacy_checkpoint_only_history_survives_compact_checkpoint() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().into()).unwrap();
        let id = mgr.create_swarm("legacy", "test", "").unwrap().swarm_id;
        let dir = tmp.path().join(&id);
        let first = mgr.post_message(&id, "coordinator", "first").unwrap();
        let mut old = serde_json::to_value(load_swarm_from_dir(&dir, Load::AndRepair).unwrap().build_checkpoint()).unwrap();
        old.as_object_mut().unwrap().remove("boardHead");
        crate::store::write_json(&dir.join("checkpoint.json"), &old).unwrap();
        fs::remove_file(dir.join("board.jsonl")).unwrap();
        let reopened = SwarmManager::with_root(tmp.path().into()).unwrap();
        let second = reopened.post_message(&id, "coordinator", "second").unwrap();
        assert_eq!(load_swarm_from_dir(&dir, Load::AndRepair).unwrap().messages, vec![first, second]);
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
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();

        // Initialize a real temporary git repo so Branch mode exercises git worktree add/remove.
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
            "killing a Branch worker with no work of its own should clean up its isolated worktree"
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
                agent: None,
                model: "gpt-5.4".into(),
                desired_model: "gpt-5.4".into(),
                applied_model: String::new(),
                effort: None,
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
                stop_pending: false,
                held_wake: None,
                limit_until: None,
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

    fn git_in(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").arg("-C").arg(dir).args(args).output().expect("git runs");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A git repo with two commits; `origin/main` points at the first, `HEAD` at the second.
    /// Returns `(repo, first_commit, second_commit)`, or `None` without git.
    fn repo_with_stale_head(tmp: &Path) -> Option<(PathBuf, String, String)> {
        let repo = tmp.join("repo");
        fs::create_dir_all(&repo).unwrap();
        let ok = Command::new("git").arg("-C").arg(&repo).args(["init", "-q"]).status().is_ok_and(|s| s.success());
        if !ok {
            return None;
        }
        git_in(&repo, &["config", "user.email", "test@terminalx.dev"]);
        git_in(&repo, &["config", "user.name", "TerminalX Test"]);
        git_in(&repo, &["config", "commit.gpgsign", "false"]);
        fs::write(repo.join("README.md"), "one\n").unwrap();
        git_in(&repo, &["add", "README.md"]);
        git_in(&repo, &["commit", "-q", "-m", "one"]);
        let first = git_in(&repo, &["rev-parse", "HEAD"]);
        git_in(&repo, &["update-ref", "refs/remotes/origin/main", &first]);
        fs::write(repo.join("README.md"), "two\n").unwrap();
        git_in(&repo, &["commit", "-q", "-am", "two"]);
        let second = git_in(&repo, &["rev-parse", "HEAD"]);
        Some((repo, first, second))
    }

    fn overview_task(id: &str, owners: &[&str], state: &str) -> SwarmOverviewTask {
        SwarmOverviewTask {
            id: id.into(),
            title: format!("Task {id}"),
            owners: owners.iter().map(|o| o.to_string()).collect(),
            state: Some(state.into()),
            progress: None,
            note: None,
        }
    }

    fn task_state(overview: &PublishedSwarmOverview, id: &str) -> String {
        overview
            .overview
            .tasks
            .iter()
            .find(|t| t.id == id)
            .and_then(|t| t.state.clone())
            .unwrap_or_default()
    }

    #[test]
    fn compact_roster_drops_briefs_and_killed_members_unless_asked() {
        let mut live = test_member("alpha", SwarmWakeMode::Working, 0);
        live.brief = Some("a very long brief".into());
        live.last_post_seq = 7;
        let mut killed = test_member("beta", SwarmWakeMode::Working, 0);
        killed.brief = Some("another brief".into());
        killed.mark_killed();
        let members = vec![live, killed];

        let (compact, killed_count) = compact_roster(&members, false, false);
        assert_eq!(compact.len(), 1);
        assert_eq!(killed_count, 1);
        assert_eq!(compact[0].name, "alpha");
        assert_eq!(compact[0].last_post_seq, 7);
        assert_eq!(compact[0].brief, None);
        let json = serde_json::to_value(&compact[0]).unwrap();
        let keys: Vec<&str> = json.as_object().unwrap().keys().map(String::as_str).collect();
        for key in ["name", "role", "state", "lastPostSeq"] {
            assert!(keys.contains(&key), "{key} missing from {keys:?}");
        }
        for key in ["brief", "sessionId", "tabId", "id", "desiredModel", "appliedModel", "machineTarget"] {
            assert!(!keys.contains(&key), "{key} is not part of a compact row: {keys:?}");
        }

        let (full, killed_count) = compact_roster(&members, true, true);
        assert_eq!(killed_count, 1);
        assert_eq!(full.len(), 2);
        assert_eq!(full[0].brief.as_deref(), Some("a very long brief"));
        assert_eq!(full[1].state, SwarmMemberState::Killed);
    }

    #[test]
    fn parse_overview_input_names_unknown_fields_and_the_allowed_shape() {
        let ok = parse_overview_input(serde_json::json!({
            "goal": {"title": "Ship"},
            "tasks": [{"id": "t1", "title": "One", "state": "active", "owners": ["a"], "progress": {"done": 1, "total": 2}}],
            "threads": [{"id": "th", "title": "Main", "tasks": ["t1"]}]
        }))
        .unwrap();
        assert_eq!(ok.version, 1, "a missing version means 1");
        assert_eq!(ok.tasks[0].state.as_deref(), Some("active"));

        let cases = [
            (serde_json::json!({"version": 1, "title": "x"}), "Invalid overview: unknown field 'title'."),
            (
                serde_json::json!({"version": 1, "tasks": [{"id": "t", "title": "T", "status": "done"}]}),
                "Invalid overview.tasks[0]: unknown field 'status' (did you mean 'state'?)",
            ),
            (
                serde_json::json!({"version": 1, "tasks": [{"id": "t", "title": "T", "owner": "a"}]}),
                "Invalid overview.tasks[0]: use 'owners' (array of member handles) instead of 'owner'",
            ),
            (
                serde_json::json!({"version": 1, "tasks": [{"id": "t", "title": "T", "assignee": "a"}]}),
                "Invalid overview.tasks[0]: unknown field 'assignee' (did you mean 'owners'",
            ),
            (
                serde_json::json!({"version": 1, "tasks": [{"id": "t", "title": "T", "progress": {"done": 1, "of": 2}}]}),
                "Invalid overview.tasks[0].progress: unknown field 'of'.",
            ),
            (
                serde_json::json!({"version": 1, "threads": [{"id": "th", "title": "Main", "taskIds": []}]}),
                "Invalid overview.threads[0]: unknown field 'taskIds'.",
            ),
            (serde_json::json!({"version": 1, "goal": {"title": "G", "detail": "x"}}), "Invalid overview.goal: unknown field 'detail'."),
            (serde_json::json!({"version": 1, "tasks": {"id": "t"}}), "Invalid overview.tasks: expected an array of task objects."),
        ];
        for (raw, expected) in cases {
            let err = format!("{:#}", parse_overview_input(raw).unwrap_err());
            assert!(err.contains(expected), "{err}");
            assert!(err.contains("Overview shape: {"), "the shape is quoted: {err}");
            assert!(!err.contains("expected one of `"), "not raw serde text: {err}");
        }
        let wrong_type = format!(
            "{:#}",
            parse_overview_input(serde_json::json!({"version": 1, "tasks": [{"id": 1, "title": "T"}]})).unwrap_err()
        );
        assert!(wrong_type.starts_with("Invalid overview.tasks[0].id:"), "{wrong_type}");
        assert!(wrong_type.contains("Overview shape: {"), "{wrong_type}");
    }

    #[test]
    fn done_report_moves_owned_open_tasks_to_review() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Stale Board", "Keep the board current", "").unwrap();
        for name in ["alpha", "beta"] {
            mgr.add_worker(&swarm.swarm_id, name, "Worker", "m", SwarmWorkspaceMode::Inherit, "Work", None)
                .unwrap();
        }
        let first = mgr
            .publish_overview(
                &swarm.swarm_id,
                SwarmOverviewInput {
                    version: 1,
                    goal: None,
                    tasks: vec![
                        overview_task("solo", &["alpha"], "active"),
                        overview_task("pair", &["alpha", "beta"], "active"),
                        overview_task("ask", &["alpha"], "needs_you"),
                        overview_task("other", &["beta"], "queued"),
                        overview_task("failed", &["alpha"], "failed"),
                    ],
                    threads: vec![],
                },
            )
            .unwrap();

        // A plain post changes nothing.
        mgr.post_message(&swarm.swarm_id, "alpha", "progress update").unwrap();
        assert_eq!(mgr.get_overview(&swarm.swarm_id).unwrap().unwrap().revision, first.revision);

        mgr.post_message(&swarm.swarm_id, "alpha", "[done] solo finished").unwrap();
        let after_alpha = mgr.get_overview(&swarm.swarm_id).unwrap().unwrap();
        assert_eq!(after_alpha.revision, first.revision + 1);
        assert_eq!(after_alpha.source, "host");
        assert_ne!(after_alpha.updated_at, "");
        assert_eq!(task_state(&after_alpha, "solo"), "review");
        assert_eq!(task_state(&after_alpha, "pair"), "active", "beta has not reported done");
        assert_eq!(task_state(&after_alpha, "ask"), "needs_you", "a question for the person stays");
        assert_eq!(task_state(&after_alpha, "other"), "queued");
        assert_eq!(task_state(&after_alpha, "failed"), "failed");

        mgr.post_message(&swarm.swarm_id, "beta", "[done] pair and other done").unwrap();
        let after_beta = mgr.get_overview(&swarm.swarm_id).unwrap().unwrap();
        assert_eq!(task_state(&after_beta, "pair"), "review");
        assert_eq!(task_state(&after_beta, "other"), "review");

        // Persisted, and the coordinator can still override.
        let reloaded = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        assert_eq!(task_state(&reloaded.get_overview(&swarm.swarm_id).unwrap().unwrap(), "solo"), "review");
        let mut override_input = after_beta.overview.clone();
        override_input.tasks[0].state = Some("done".into());
        let overridden = mgr.publish_overview(&swarm.swarm_id, override_input).unwrap();
        assert_eq!(task_state(&overridden, "solo"), "done");
        assert_eq!(overridden.source, "coordinator");
    }

    #[test]
    fn parking_after_a_done_report_moves_tasks_published_later() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Late Overview", "Goal", "").unwrap();
        mgr.add_worker(&swarm.swarm_id, "alpha", "Worker", "m", SwarmWorkspaceMode::Inherit, "Work", None)
            .unwrap();
        let done = mgr.post_message(&swarm.swarm_id, "alpha", "[done] shipped").unwrap();
        mgr.publish_overview(
            &swarm.swarm_id,
            SwarmOverviewInput {
                version: 1,
                goal: None,
                tasks: vec![overview_task("t1", &["alpha"], "active")],
                threads: vec![],
            },
        )
        .unwrap();
        mgr.park(&swarm.swarm_id, "alpha", done.seq, SwarmWakeMode::Mentions).unwrap();
        let overview = mgr.get_overview(&swarm.swarm_id).unwrap().unwrap();
        assert_eq!(task_state(&overview, "t1"), "review");
    }

    #[test]
    fn holds_member_slot_skips_only_workers_parked_after_done() {
        let done_msg = SwarmBoardMessage {
            is_done: true,
            ..test_msg(5, "alpha", "[done] finished")
        };
        let messages = vec![test_msg(4, "alpha", "working on it"), done_msg];

        let mut parked_done = test_member("alpha", SwarmWakeMode::Mentions, 5);
        parked_done.last_post_seq = 5;
        assert!(!holds_member_slot(&parked_done, &messages));

        let mut running_done = parked_done.clone();
        running_done.wake_mode = SwarmWakeMode::Working;
        assert!(holds_member_slot(&running_done, &messages), "still running its turn");

        let mut parked_open = parked_done.clone();
        parked_open.last_post_seq = 4;
        assert!(holds_member_slot(&parked_open, &messages), "parked mid-task");

        let mut coordinator = parked_done.clone();
        coordinator.name = "coordinator".into();
        assert!(holds_member_slot(&coordinator, &messages));

        let mut killed = parked_open;
        killed.mark_killed();
        assert!(!holds_member_slot(&killed, &messages));
    }

    #[test]
    fn share_mode_works_in_the_given_workspace_without_a_worktree_or_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Share", "Goal", repo.to_string_lossy()).unwrap();
        let added = mgr
            .add_worker(&swarm.swarm_id, "sharer", "Worker", "m", SwarmWorkspaceMode::Share, "Work", None)
            .unwrap();
        assert_eq!(added.worktree_path.as_deref(), Some(repo.to_string_lossy().as_ref()));
        assert_eq!(git_in(&repo, &["branch", "--list", "swarm/*"]), "", "no swarm branch");
        assert_eq!(git_in(&repo, &["worktree", "list", "--porcelain"]).matches("worktree ").count(), 1);

        // Killing it leaves the shared workspace alone.
        mgr.kill_worker(&swarm.swarm_id, "sharer").unwrap();
        assert!(repo.join("README.md").exists());
    }

    #[test]
    fn branch_mode_starts_from_origin_main_or_the_chosen_base_not_the_tab_head() {
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, first, second)) = repo_with_stale_head(tmp.path()) else { return };
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Branch", "Goal", repo.to_string_lossy()).unwrap();

        let default_base = mgr
            .add_worker(&swarm.swarm_id, "fresh", "Worker", "m", SwarmWorkspaceMode::Branch, "Work", None)
            .unwrap();
        let wt = PathBuf::from(default_base.worktree_path.unwrap());
        assert_eq!(git_in(&wt, &["rev-parse", "HEAD"]), first, "branches from origin/main");

        let chosen = mgr
            .add_worker_in_workspace(
                &swarm.swarm_id,
                "chosen",
                "Worker",
                "m",
                SwarmWorkspaceMode::Branch,
                "Work",
                None,
                None,
                None,
                &WorkerWorkspaceRequest { cwd: None, base_ref: Some("HEAD".into()) },
            )
            .unwrap();
        let wt2 = PathBuf::from(chosen.worktree_path.unwrap());
        assert_eq!(git_in(&wt2, &["rev-parse", "HEAD"]), second);

        let bad = mgr.add_worker_in_workspace(
            &swarm.swarm_id,
            "bad",
            "Worker",
            "m",
            SwarmWorkspaceMode::Branch,
            "Work",
            None,
            None,
            None,
            &WorkerWorkspaceRequest { cwd: None, base_ref: Some("no-such-ref".into()) },
        );
        assert!(format!("{:#}", bad.unwrap_err()).contains("base 'no-such-ref' is not a commit"));
    }

    /// The desktop's own fallback cannot stop a worker's agent: one bound to a tab keeps its worktree.
    #[test]
    fn killing_a_worker_bound_to_a_tab_without_stopping_it_keeps_its_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Bound", "Goal", repo.to_string_lossy()).unwrap();
        let bound = mgr
            .add_worker(&swarm.swarm_id, "bound", "Worker", "m", SwarmWorkspaceMode::Branch, "Work", None)
            .unwrap();
        let wt = PathBuf::from(bound.worktree_path.unwrap());
        mgr.bind_member_tab(&swarm.swarm_id, "bound", "sess-b", "tab-b").unwrap();
        let killed = mgr.kill_worker(&swarm.swarm_id, "bound").unwrap();
        assert_eq!(killed.state, SwarmMemberState::Killed);
        assert!(wt.join("README.md").exists(), "its agent may still run there");
    }

    /// A persisted swarm id is not always ASCII: its branch name takes whole characters.
    #[test]
    fn a_swarm_branch_name_takes_whole_characters_of_a_non_ascii_id() {
        let name = swarm_branch_name("swarm-\u{65e5}\u{672c}\u{8a9e}\u{65e5}\u{672c}", "w");
        assert!(name.starts_with("swarm/") && name.ends_with("/w"), "{name}");
        assert_eq!(swarm_branch_name("swarm-0123456789abcdef", "w"), "swarm/89abcdef/w");
    }

    #[test]
    fn killing_a_branch_worker_removes_only_an_empty_worktree_and_its_own_branch() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        git_in(&repo, &["branch", "user/keep-me"]);
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Cleanup", "Goal", repo.to_string_lossy()).unwrap();
        let short = &swarm.swarm_id[swarm.swarm_id.len() - 8..];

        let idle = mgr
            .add_worker(&swarm.swarm_id, "idle", "Worker", "m", SwarmWorkspaceMode::Branch, "Work", None)
            .unwrap();
        let idle_wt = PathBuf::from(idle.worktree_path.unwrap());
        let busy = mgr
            .add_worker(&swarm.swarm_id, "busy", "Worker", "m", SwarmWorkspaceMode::Branch, "Work", None)
            .unwrap();
        let busy_wt = PathBuf::from(busy.worktree_path.unwrap());
        fs::write(busy_wt.join("work.txt"), "work\n").unwrap();
        git_in(&busy_wt, &["add", "work.txt"]);
        git_in(&busy_wt, &["commit", "-q", "-m", "work"]);
        let dirty = mgr
            .add_worker(&swarm.swarm_id, "dirty", "Worker", "m", SwarmWorkspaceMode::Branch, "Work", None)
            .unwrap();
        let dirty_wt = PathBuf::from(dirty.worktree_path.unwrap());
        fs::write(dirty_wt.join("draft.txt"), "draft\n").unwrap();

        for name in ["idle", "busy", "dirty"] {
            mgr.kill_worker(&swarm.swarm_id, name).unwrap();
        }
        let branches = git_in(&repo, &["branch", "--list"]);
        assert!(!idle_wt.exists(), "an empty worktree is removed");
        assert!(!branches.contains(&format!("swarm/{short}/idle")), "{branches}");
        assert!(busy_wt.join("work.txt").exists(), "a worktree with commits stays");
        assert!(branches.contains(&format!("swarm/{short}/busy")), "{branches}");
        assert!(dirty_wt.join("draft.txt").exists(), "uncommitted work stays");
        assert!(branches.contains(&format!("swarm/{short}/dirty")), "{branches}");
        assert!(branches.contains("user/keep-me"), "{branches}");
    }

    #[test]
    fn add_worker_cwd_must_be_a_worktree_of_the_same_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, first, _)) = repo_with_stale_head(tmp.path()) else { return };
        let sibling = tmp.path().join("sibling");
        git_in(&repo, &["worktree", "add", "-q", "--detach", &sibling.to_string_lossy(), &first]);
        let other_root = tmp.path().join("other");
        fs::create_dir_all(&other_root).unwrap();
        let Some((other_repo, _, _)) = repo_with_stale_head(&other_root) else { return };
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Cwd", "Goal", repo.to_string_lossy()).unwrap();
        let add = |name: &str, cwd: &Path| {
            mgr.add_worker_in_workspace(
                &swarm.swarm_id,
                name,
                "Worker",
                "m",
                SwarmWorkspaceMode::Share,
                "Work",
                None,
                None,
                None,
                &WorkerWorkspaceRequest { cwd: Some(cwd.to_string_lossy().into_owned()), base_ref: None },
            )
        };

        let ok = add("sib", &sibling).unwrap();
        let expected = crate::paths::canonicalize(&sibling).unwrap();
        assert_eq!(ok.worktree_path.as_deref(), Some(expected.to_string_lossy().as_ref()));

        let foreign = format!("{:#}", add("foreign", &other_repo).unwrap_err());
        assert!(foreign.contains("different repository"), "{foreign}");
        let missing = format!("{:#}", add("missing", &tmp.path().join("nope")).unwrap_err());
        assert!(missing.contains("is not an existing folder"), "{missing}");
        let plain = tmp.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        // A folder that is not inside any repository (the temp dir is not a repo).
        let plain_err = format!("{:#}", add("plain", &plain).unwrap_err());
        assert!(plain_err.contains("not a git worktree") || plain_err.contains("different repository"), "{plain_err}");
    }

    #[test]
    fn reusing_a_killed_branch_workers_name_never_removes_the_work_it_left() {
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Reuse", "Goal", repo.to_string_lossy()).unwrap();
        let first = mgr
            .add_worker(&swarm.swarm_id, "w", "Worker", "m", SwarmWorkspaceMode::Branch, "Work", None)
            .unwrap();
        let wt = PathBuf::from(first.worktree_path.unwrap());
        fs::write(wt.join("draft.txt"), "draft\n").unwrap();
        mgr.kill_worker(&swarm.swarm_id, "w").unwrap();
        assert!(wt.join("draft.txt").exists(), "the kill keeps uncommitted work");

        let again = mgr.add_worker(&swarm.swarm_id, "w", "Worker", "m", SwarmWorkspaceMode::Branch, "Work", None);
        let err = format!("{:#}", again.unwrap_err());
        assert!(err.contains("already exists"), "{err}");
        assert!(wt.join("draft.txt").exists(), "a new worker with the same name never removes it");
    }

    #[test]
    fn cleanup_keeps_a_workspace_whose_checks_could_not_run() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let worktrees = tmp.path().join("worktrees");
        // A worktree whose `.git` no longer points anywhere: git cannot check it.
        let broken = worktrees.join("broken");
        fs::create_dir_all(&broken).unwrap();
        fs::write(broken.join(".git"), "gitdir: does-not-exist\n").unwrap();
        fs::write(broken.join("work.txt"), "work\n").unwrap();
        // The plain folder a worker of a non-git workspace gets, holding work.
        let plain = worktrees.join("plain");
        fs::create_dir_all(&plain).unwrap();
        fs::write(plain.join("notes.txt"), "notes\n").unwrap();
        // The same, empty.
        let empty = worktrees.join("empty");
        fs::create_dir_all(&empty).unwrap();

        let root = tmp.path().join("not-a-repo");
        fs::create_dir_all(&root).unwrap();
        for target in [&broken, &plain, &empty] {
            cleanup_worker_workspace(&root.to_string_lossy(), &worktrees, target, "swarm/x/w");
        }
        assert!(broken.join("work.txt").exists(), "a worktree git cannot check is kept");
        assert!(plain.join("notes.txt").exists(), "a plain folder with files is kept");
        assert!(!empty.exists(), "an empty plain folder is removed");
    }

    #[test]
    fn disposable_build_output_does_not_block_swarm_worktree_cleanup_but_local_data_does() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        fs::write(repo.join(".gitignore"), "node_modules/\ntarget/\n.env\n").unwrap();
        git_in(&repo, &["add", ".gitignore"]);
        git_in(&repo, &["commit", "-q", "-m", "gitignore"]);

        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Build cleanup", "Goal", repo.to_string_lossy()).unwrap();

        let built = mgr
            .add_worker_in_workspace(
                &swarm.swarm_id,
                "built",
                "Worker",
                "m",
                SwarmWorkspaceMode::Branch,
                "Work",
                None,
                None,
                None,
                &WorkerWorkspaceRequest { cwd: None, base_ref: Some("HEAD".into()) },
            )
            .unwrap();
        let built_wt = PathBuf::from(built.worktree_path.unwrap());
        fs::create_dir_all(built_wt.join("target/debug")).unwrap();
        fs::write(built_wt.join("target/debug/bin"), "x").unwrap();
        fs::create_dir_all(built_wt.join("node_modules/pkg")).unwrap();
        fs::write(built_wt.join("node_modules/pkg/index.js"), "x").unwrap();

        let with_env = mgr
            .add_worker_in_workspace(
                &swarm.swarm_id,
                "with-env",
                "Worker",
                "m",
                SwarmWorkspaceMode::Branch,
                "Work",
                None,
                None,
                None,
                &WorkerWorkspaceRequest { cwd: None, base_ref: Some("HEAD".into()) },
            )
            .unwrap();
        let env_wt = PathBuf::from(with_env.worktree_path.unwrap());
        fs::write(env_wt.join(".env"), "SECRET=1\n").unwrap();

        mgr.kill_worker(&swarm.swarm_id, "built").unwrap();
        mgr.kill_worker(&swarm.swarm_id, "with-env").unwrap();

        assert!(!built_wt.exists(), "disposable target/ and node_modules/ must not block cleanup");
        assert!(env_wt.join(".env").exists(), "non-disposable ignored .env must keep the worktree");

        // A pending PR creation marker also keeps a clean worker worktree.
        let pending_pr = mgr
            .add_worker_in_workspace(
                &swarm.swarm_id,
                "pending-pr",
                "Worker",
                "m",
                SwarmWorkspaceMode::Branch,
                "Work",
                None,
                None,
                None,
                &WorkerWorkspaceRequest { cwd: None, base_ref: Some("HEAD".into()) },
            )
            .unwrap();
        let pending_wt = PathBuf::from(pending_pr.worktree_path.unwrap());
        crate::remote::git::record_test_pending_pr_creation(
            &pending_wt,
            "https://github.com/o/r/pull/99",
        );
        mgr.kill_worker(&swarm.swarm_id, "pending-pr").unwrap();
        assert!(pending_wt.exists(), "unverified pending PR must keep swarm worktree");
    }

    #[test]
    fn archiving_coordinator_session_and_idle_ttl_reclaim_clean_swarm_worktrees() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        let swarms_root = tmp.path().join("swarms");
        let mgr = SwarmManager::with_root(swarms_root.clone()).unwrap();

        // Swarm 1: coordinator session gets archived -> clean worker removed, dirty worker kept,
        // plan.json and tab cwd_override cleared.
        let archived_swarm = mgr
            .create_swarm_with_options(
                "Archived swarm",
                "Goal",
                repo.to_string_lossy(),
                None,
                Some("sess-archived".into()),
                Some("tab-1".into()),
            )
            .unwrap();
        let w_clean = mgr
            .add_worker(&archived_swarm.swarm_id, "clean", "Worker", "m", SwarmWorkspaceMode::Branch, "Slice", None)
            .unwrap();
        let w_dirty = mgr
            .add_worker(&archived_swarm.swarm_id, "dirty", "Worker", "m", SwarmWorkspaceMode::Branch, "Slice", None)
            .unwrap();
        mgr.update_member_state(&archived_swarm.swarm_id, "clean", SwarmMemberState::Waiting).unwrap();
        mgr.update_member_state(&archived_swarm.swarm_id, "dirty", SwarmMemberState::Waiting).unwrap();
        let clean_wt = PathBuf::from(w_clean.worktree_path.unwrap());
        let dirty_wt = PathBuf::from(w_dirty.worktree_path.unwrap());
        fs::write(dirty_wt.join("wip.txt"), "unsaved").unwrap();

        let mut archived_session: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "sess-archived",
            "projectPath": repo,
            "cwd": repo,
            "title": "Archived swarm",
            "created": "2026-10-01T00:00:00Z",
            "modified": "2026-10-01T00:00:00Z",
            "archived": true,
            "tabs": [{
                "id": "tab-clean",
                "harness": "claude",
                "model": "",
                "permissionMode": "default",
                "status": "idle",
                "created": "2026-10-01T00:00:00Z",
                "modified": "2026-10-01T00:00:00Z"
            }]
        }))
        .unwrap();
        archived_session.tabs[0].set_cwd_override(Some(clean_wt.to_string_lossy().into_owned()));
        crate::store::index::update(|sessions| {
            sessions.push(archived_session.clone());
            Ok(())
        })
        .unwrap();
        let live = crate::worktree_cleanup::Live::default();

        // If the session was unarchived before reclaim runs, nothing is deleted.
        let mut unarchived_copy = archived_session.clone();
        unarchived_copy.archived = false;
        let skipped = reclaim_worktrees_for_archived_sessions(
            &swarms_root,
            Some(&mgr),
            &["sess-archived".to_string()],
            std::slice::from_ref(&unarchived_copy),
            &live,
        );
        assert!(skipped.removed.is_empty() && clean_wt.exists(), "unarchived session must not lose worktrees");

        // While a RemovalLease is held on clean_wt, cleanup refuses cleanly.
        {
            let _lease = crate::archive_script::RemovalLease::acquire(&clean_wt).unwrap();
            let leased = reclaim_worktrees_for_archived_sessions(
                &swarms_root,
                Some(&mgr),
                &["sess-archived".to_string()],
                std::slice::from_ref(&archived_session),
                &live,
            );
            assert!(leased.removed.is_empty() && clean_wt.exists(), "active removal lease blocks sweep");
        }

        let report = reclaim_worktrees_for_archived_sessions(
            &swarms_root,
            Some(&mgr),
            &["sess-archived".to_string()],
            std::slice::from_ref(&archived_session),
            &live,
        );
        assert_eq!(report.removed.len(), 1);
        assert!(!clean_wt.exists(), "clean worker worktree is reclaimed on archive");
        assert!(dirty_wt.join("wip.txt").exists(), "dirty worker worktree is preserved");
        // Both plan.json (in-memory + disk) and tab cwd_override are cleared.
        let updated_plan = mgr.get_swarm_snapshot(&archived_swarm.swarm_id).unwrap();
        assert!(updated_plan.workers.iter().find(|m| m.name == "clean").unwrap().worktree_path.is_none());
        let updated_session = crate::store::index::get("sess-archived").unwrap();
        assert!(updated_session.tabs[0].cwd_override().is_none(), "removed worktree cwd_override is cleared");

        // Swarm 2: active non-archived swarm -> unbound Working worker blocks sweep,
        // tab cwd_override with live tab blocks sweep, disabled TTL skips sweep,
        // and enabled TTL reclaims once idle.
        let idle_swarm = mgr
            .create_swarm_with_options(
                "Idle swarm",
                "Goal",
                repo.to_string_lossy(),
                None,
                Some("sess-active".into()),
                Some("tab-2".into()),
            )
            .unwrap();
        let w_idle = mgr
            .add_worker(&idle_swarm.swarm_id, "idle", "Worker", "m", SwarmWorkspaceMode::Branch, "Slice", None)
            .unwrap();
        let idle_wt = PathBuf::from(w_idle.worktree_path.unwrap());
        let mut active_session: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "sess-active",
            "projectPath": repo,
            "cwd": repo,
            "title": "Active swarm",
            "created": "2026-10-01T00:00:00Z",
            "modified": "2026-10-01T00:00:00Z",
            "archived": false,
            "tabs": [{
                "id": "tab-worker",
                "harness": "claude",
                "model": "",
                "permissionMode": "default",
                "status": "idle",
                "created": "2026-10-01T00:00:00Z",
                "modified": "2026-10-01T00:00:00Z"
            }]
        }))
        .unwrap();
        active_session.tabs[0].set_cwd_override(Some(idle_wt.to_string_lossy().into_owned()));
        let all_sessions = vec![archived_session, active_session];
        let now = Utc::now();
        let ttl_24h = |_: &str| Some(chrono::Duration::hours(24));
        let ttl_off = |_: &str| None;

        // Unbound Working worker (session_id/tab_id are None) blocks sweep even after TTL.
        let still_working = sweep_stale_swarm_worktrees(
            &swarms_root,
            Some(&mgr),
            &all_sessions,
            &live,
            now + chrono::Duration::hours(25),
            &ttl_24h,
        );
        assert!(idle_wt.exists() && still_working.removed.is_empty(), "unbound Working member blocks sweep");

        // Transition worker to Waiting; now a live tab with cwd_override pointing to idle_wt still blocks it.
        mgr.update_member_state(&idle_swarm.swarm_id, "idle", SwarmMemberState::Waiting).unwrap();
        let mut live_tab = live.clone();
        live_tab.tabs.insert(("sess-active".into(), "tab-worker".into()));
        let live_override = sweep_stale_swarm_worktrees(
            &swarms_root,
            Some(&mgr),
            &all_sessions,
            &live_tab,
            now + chrono::Duration::hours(25),
            &ttl_24h,
        );
        assert!(idle_wt.exists() && live_override.removed.is_empty(), "live tab cwd_override blocks sweep");

        // When idle TTL is off for the repo, unarchived swarm stays untouched.
        let disabled = sweep_stale_swarm_worktrees(
            &swarms_root,
            Some(&mgr),
            &all_sessions,
            &live,
            now + chrono::Duration::hours(25),
            &ttl_off,
        );
        assert!(idle_wt.exists() && disabled.removed.is_empty(), "disabled repo TTL leaves unarchived swarm");

        // Before TTL elapses, worktree stays.
        let before_ttl = sweep_stale_swarm_worktrees(
            &swarms_root,
            Some(&mgr),
            &all_sessions,
            &live,
            now + chrono::Duration::hours(1),
            &ttl_24h,
        );
        assert!(idle_wt.exists() && before_ttl.removed.is_empty(), "idle swarm worktree stays before TTL");

        // After TTL elapses with no live work, clean idle swarm worktree is reclaimed and plan.json updated.
        let after_ttl = sweep_stale_swarm_worktrees(
            &swarms_root,
            Some(&mgr),
            &all_sessions,
            &live,
            now + chrono::Duration::hours(25),
            &ttl_24h,
        );
        assert!(!idle_wt.exists(), "clean idle swarm worktree is reclaimed after TTL");
        assert_eq!(after_ttl.removed.len(), 1);
        let idle_snap = mgr.get_swarm_snapshot(&idle_swarm.swarm_id).unwrap();
        assert!(idle_snap.workers.iter().find(|m| m.name == "idle").unwrap().worktree_path.is_none());
    }

    #[test]
    fn killing_a_share_worker_never_removes_another_workers_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Share other", "Goal", repo.to_string_lossy()).unwrap();
        let owner = mgr
            .add_worker(&swarm.swarm_id, "owner", "Worker", "m", SwarmWorkspaceMode::Branch, "Work", None)
            .unwrap();
        let owner_wt = PathBuf::from(owner.worktree_path.unwrap());
        mgr.add_worker_in_workspace(
            &swarm.swarm_id,
            "guest",
            "Worker",
            "m",
            SwarmWorkspaceMode::Share,
            "Work",
            None,
            None,
            None,
            &WorkerWorkspaceRequest { cwd: Some(owner_wt.to_string_lossy().into_owned()), base_ref: None },
        )
        .unwrap();
        mgr.kill_worker(&swarm.swarm_id, "guest").unwrap();
        assert!(owner_wt.join("README.md").exists(), "the owner's worktree stays");
    }

    #[test]
    fn killing_a_branch_worker_keeps_a_worktree_with_ignored_files() {
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        fs::write(repo.join(".gitignore"), ".env.local\n").unwrap();
        git_in(&repo, &["add", ".gitignore"]);
        git_in(&repo, &["commit", "-q", "-m", "ignore"]);
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Ignored", "Goal", repo.to_string_lossy()).unwrap();
        let added = mgr
            .add_worker_in_workspace(
                &swarm.swarm_id,
                "env",
                "Worker",
                "m",
                SwarmWorkspaceMode::Branch,
                "Work",
                None,
                None,
                None,
                &WorkerWorkspaceRequest { cwd: None, base_ref: Some("HEAD".into()) },
            )
            .unwrap();
        let wt = PathBuf::from(added.worktree_path.unwrap());
        fs::write(wt.join(".env.local"), "SECRET=1\n").unwrap();
        mgr.kill_worker(&swarm.swarm_id, "env").unwrap();
        assert!(wt.join(".env.local").exists(), "an ignored file is work too");
    }

    #[test]
    fn killing_a_branch_worker_keeps_its_files_whatever_the_repository_config_hides() {
        let tmp = tempfile::tempdir().unwrap();
        let Some((repo, _, _)) = repo_with_stale_head(tmp.path()) else { return };
        fs::write(repo.join(".gitignore"), ".env.local\n").unwrap();
        git_in(&repo, &["add", ".gitignore"]);
        git_in(&repo, &["commit", "-q", "-m", "ignore"]);
        // Settings that make a plain `git status` list neither untracked nor ignored files.
        git_in(&repo, &["config", "status.showUntrackedFiles", "no"]);
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Hidden", "Goal", repo.to_string_lossy()).unwrap();
        let add = |name: &str| {
            let added = mgr
                .add_worker_in_workspace(
                    &swarm.swarm_id,
                    name,
                    "Worker",
                    "m",
                    SwarmWorkspaceMode::Branch,
                    "Work",
                    None,
                    None,
                    None,
                    &WorkerWorkspaceRequest { cwd: None, base_ref: Some("HEAD".into()) },
                )
                .unwrap();
            PathBuf::from(added.worktree_path.unwrap())
        };
        let draft_wt = add("draft");
        fs::create_dir_all(draft_wt.join("notes")).unwrap();
        fs::write(draft_wt.join("notes").join("draft.txt"), "draft\n").unwrap();
        let env_wt = add("env");
        fs::write(env_wt.join(".env.local"), "SECRET=1\n").unwrap();

        mgr.kill_worker(&swarm.swarm_id, "draft").unwrap();
        mgr.kill_worker(&swarm.swarm_id, "env").unwrap();
        assert!(draft_wt.join("notes").join("draft.txt").exists(), "an untracked file stays");
        assert!(env_wt.join(".env.local").exists(), "an ignored file stays");
    }

    #[test]
    fn waking_a_done_parked_worker_respects_the_member_cap() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr.create_swarm("Cap", "Goal", "").unwrap();
        for name in ["alpha", "beta"] {
            mgr.add_worker(&swarm.swarm_id, name, "Worker", "m", SwarmWorkspaceMode::Inherit, "Work", None)
                .unwrap();
        }
        let done = mgr.post_message(&swarm.swarm_id, "alpha", "[done] shipped").unwrap();
        mgr.park(&swarm.swarm_id, "alpha", done.seq, SwarmWakeMode::Mentions).unwrap();
        mgr.post_message(&swarm.swarm_id, "coordinator", "@alpha one more thing").unwrap();
        // Only beta is at work: the coordinator waits for a message, and takes no place from alpha.
        assert!(
            mgr.take_wake_within(&swarm.swarm_id, 1, |m| m.name != "coordinator").is_none(),
            "a wake that would run a second member waits"
        );
        assert_eq!(mgr.waiting_for_a_place(&swarm.swarm_id, 1), ["alpha"]);
        assert!(mgr.waiting_for_a_place(&swarm.swarm_id, 2).is_empty());
        // Said once, and kept on the member until it is woken.
        let held = |mgr: &SwarmManager| {
            let snap = mgr.get_swarm_snapshot(&swarm.swarm_id).unwrap();
            snap.workers.into_iter().find(|m| m.name == "alpha").unwrap().held_wake
        };
        assert_eq!(mgr.hold_wake(&swarm.swarm_id, "alpha", HeldWakeReason::NoPlace).unwrap().as_deref(), Some("coordinator"));
        assert_eq!(mgr.hold_wake(&swarm.swarm_id, "alpha", HeldWakeReason::NoPlace).unwrap(), None);
        let first = held(&mgr).unwrap();
        assert_eq!((first.unread, first.reason), (1, HeldWakeReason::NoPlace));
        mgr.post_message(&swarm.swarm_id, "coordinator", "@alpha and another").unwrap();
        assert_eq!(mgr.hold_wake(&swarm.swarm_id, "alpha", HeldWakeReason::NoPlace).unwrap(), None, "still the same wait");
        let second = held(&mgr).unwrap();
        assert_eq!((second.unread, &second.since), (2, &first.since));

        // At work for another reason: it waits no more. The oldest message of a member is the one
        // that is told about, never a line of the board.
        mgr.update_member_state(&swarm.swarm_id, "alpha", SwarmMemberState::Working).unwrap();
        assert_eq!(held(&mgr), None);
        mgr.update_member_state(&swarm.swarm_id, "alpha", SwarmMemberState::Waiting).unwrap();
        mgr.post_message(&swarm.swarm_id, "beta", "@alpha mine came later").unwrap();
        mgr.post_message(&swarm.swarm_id, "terminalx", "@alpha a line of the board").unwrap();
        assert_eq!(mgr.hold_wake(&swarm.swarm_id, "alpha", HeldWakeReason::NoPlace).unwrap().as_deref(), Some("coordinator"));

        // A person writes in its own chat.
        mgr.release_held_wake(&swarm.swarm_id, "alpha", Some(HeldWakeReason::Restart)).unwrap();
        assert!(held(&mgr).is_some(), "held for another reason");
        mgr.release_held_wake(&swarm.swarm_id, "alpha", None).unwrap();
        assert_eq!(held(&mgr), None);
        // Only the board's own line waits: nobody is told, the row says it.
        let head = mgr.post_message(&swarm.swarm_id, "beta", "half way").unwrap().seq;
        mgr.park(&swarm.swarm_id, "beta", head, SwarmWakeMode::Mentions).unwrap();
        mgr.post_message(&swarm.swarm_id, "terminalx", "@beta a line of the board").unwrap();
        assert_eq!(mgr.hold_wake(&swarm.swarm_id, "beta", HeldWakeReason::NoPlace).unwrap(), None);
        let beta = mgr.get_swarm_snapshot(&swarm.swarm_id).unwrap().workers.into_iter().find(|m| m.name == "beta").unwrap();
        assert_eq!(beta.held_wake.map(|h| h.unread), Some(1));

        let wake = mgr.take_wake_within(&swarm.swarm_id, 2, |m| m.name == "alpha").expect("room for it");
        assert_eq!(wake.member, "alpha");
        mgr.ack_wake(&swarm.swarm_id, &wake, true).unwrap();
        assert_eq!(held(&mgr), None);
    }

    #[test]
    fn consecutive_new_task_supersedes_idle_coordinator_and_persists_across_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let swarms_root = tmp.path().join("swarms");
        let mgr = SwarmManager::with_root(swarms_root.clone()).unwrap();

        // Task 1 on (sess-1, tab-1)
        let first = mgr
            .start_new_task_on_coordinator(
                "sess-1",
                "tab-1",
                "/repo/a",
                "Task 1",
                "Build auth",
                Some("coord-m1".into()),
                false,
            )
            .unwrap();

        // While worker-1 is actively Working and force=false, refuse overwriting Task 1.
        let active_worker = mgr
            .add_worker(
                &first.swarm_id,
                "w1",
                "Worker",
                "m",
                SwarmWorkspaceMode::Inherit,
                "Work",
                None,
            )
            .unwrap();
        assert_eq!(active_worker.state, SwarmMemberState::Working);
        let conflict = mgr.start_new_task_on_coordinator(
            "sess-1",
            "tab-1",
            "/repo/a",
            "Task 2",
            "Blocked by active worker",
            None,
            false,
        );
        assert!(conflict.is_err(), "active worker must block quiet overwrite");

        // Mark worker done/parked -> Task 2 cleanly supersedes Task 1, even in another root_dir.
        let msg = mgr.post_message(&first.swarm_id, "w1", "[done] finished auth").unwrap();
        mgr.park(&first.swarm_id, "w1", msg.seq, SwarmWakeMode::Mentions).unwrap();

        let second = mgr
            .start_new_task_on_coordinator(
                "sess-1",
                "tab-1",
                "/repo/b",
                "Task 2",
                "Fix billing",
                Some("coord-m2".into()),
                false,
            )
            .unwrap();

        assert_ne!(second.swarm_id, first.swarm_id);
        assert_eq!(second.title, "Task 2");
        assert_eq!(second.goal, "Fix billing");
        assert_eq!(second.root_dir, "/repo/b");

        // Old swarm persists superseded_by and releases (sess-1, tab-1) binding.
        let reloaded = SwarmManager::with_root(swarms_root.clone()).unwrap();
        let old_reloaded = reloaded.get_swarm_snapshot(&first.swarm_id).unwrap();
        assert_eq!(old_reloaded.superseded_by.as_deref(), Some(second.swarm_id.as_str()));
        assert_eq!(
            reloaded.lookup_member_by_tab("sess-1", "tab-1"),
            Some((second.swarm_id.clone(), "coordinator".to_string()))
        );

        // force=true supersedes even with an actively Working worker, kills it, and clears busy.
        let active_2 = mgr
            .add_worker(&second.swarm_id, "w2", "Worker", "m", SwarmWorkspaceMode::Inherit, "Work", None)
            .unwrap();
        assert_eq!(active_2.state, SwarmMemberState::Working);
        let third = mgr
            .start_new_task_on_coordinator(
                "sess-1",
                "tab-1",
                "/repo/c",
                "Task 3",
                "Forced override",
                None,
                true,
            )
            .unwrap();
        let second_after = mgr.get_swarm_snapshot(&second.swarm_id).unwrap();
        assert_eq!(second_after.superseded_by.as_deref(), Some(third.swarm_id.as_str()));
        assert!(second_after.workers.iter().all(|m| !m.is_live()));
        let second_host: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(swarms_root.join(&second.swarm_id).join("host.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(second_host["busy"], serde_json::json!(false));
    }
}

#[cfg(test)]
mod sticky_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn get_default_empty_when_unset() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(dir.path().to_path_buf()).unwrap();
        let cfg = mgr.get_sticky("session:s-1").unwrap();
        assert_eq!(cfg, SwarmStickyConfig::default());
        assert!(cfg.is_empty());
        assert_eq!(serde_json::to_value(&cfg).unwrap(), json!({}));
    }

    #[test]
    fn partial_patch_merge_and_reload_preserve_existing_fields() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mgr = SwarmManager::with_root(root.clone()).unwrap();
        let mut rx = mgr.subscribe_sticky();

        let first = mgr
            .set_sticky(
                "project:/repo/app",
                SwarmStickyUpdate::Patch(json!({
                    "enabled": true,
                    "workers": 4,
                    "coordinatorModel": "opus",
                    "workspaceMode": "branch"
                })),
            )
            .unwrap();
        assert_eq!(first.enabled, Some(true));
        assert_eq!(first.workers, Some(4));
        assert_eq!(first.coordinator_model.as_deref(), Some("opus"));
        assert_eq!(first.workspace_mode, Some(SwarmWorkspaceMode::Branch));

        let ev = rx.try_recv().unwrap();
        assert_eq!(ev.scope_key, "project:/repo/app");
        assert_eq!(ev.config, first);

        let second = mgr
            .set_sticky(
                "project:/repo/app",
                SwarmStickyUpdate::Patch(json!({
                    "workerModel": "sonnet",
                    "machineTarget": { "kind": "ssh", "hostId": "devbox-1", "label": "Devbox" }
                })),
            )
            .unwrap();
        assert_eq!(second.enabled, Some(true));
        assert_eq!(second.workers, Some(4));
        assert_eq!(second.coordinator_model.as_deref(), Some("opus"));
        assert_eq!(second.worker_model.as_deref(), Some("sonnet"));
        assert_eq!(second.workspace_mode, Some(SwarmWorkspaceMode::Branch));
        assert_eq!(
            second.machine_target,
            Some(SwarmMachineTarget {
                kind: SwarmMachineKind::Ssh,
                host_id: "devbox-1".to_string(),
                label: Some("Devbox".to_string()),
            })
        );

        let reloaded = SwarmManager::with_root(root).unwrap();
        assert_eq!(reloaded.get_sticky("project:/repo/app").unwrap(), second);
    }

    #[test]
    fn explicit_null_clears_individual_fields_and_prunes_empty_scope() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mgr = SwarmManager::with_root(root.clone()).unwrap();

        mgr.set_sticky(
            "session:s-2",
            SwarmStickyUpdate::Patch(json!({
                "enabled": true,
                "workers": 3,
                "coordinatorModel": "opus",
                "workerModel": "haiku"
            })),
        )
        .unwrap();

        let cleared = mgr
            .set_sticky(
                "session:s-2",
                SwarmStickyUpdate::Patch(json!({
                    "workers": null,
                    "coordinatorModel": null
                })),
            )
            .unwrap();
        assert_eq!(cleared.enabled, Some(true));
        assert_eq!(cleared.workers, None);
        assert_eq!(cleared.coordinator_model, None);
        assert_eq!(cleared.worker_model.as_deref(), Some("haiku"));

        let emptied = mgr
            .set_sticky(
                "session:s-2",
                SwarmStickyUpdate::Patch(json!({
                    "enabled": null,
                    "workerModel": null
                })),
            )
            .unwrap();
        assert!(emptied.is_empty());

        let persisted: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("sticky.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(persisted, json!({}));
    }

    #[test]
    fn reset_removes_scope_and_broadcasts_empty_config() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mgr = SwarmManager::with_root(root.clone()).unwrap();

        mgr.set_sticky(
            "session:a",
            SwarmStickyUpdate::Patch(json!({ "enabled": true, "workers": 2 })),
        )
        .unwrap();
        mgr.set_sticky(
            "session:b",
            SwarmStickyUpdate::Patch(json!({ "enabled": false, "workers": 5 })),
        )
        .unwrap();

        let mut rx = mgr.subscribe_sticky();
        let reset = mgr
            .set_sticky("session:a", SwarmStickyUpdate::Reset)
            .unwrap();
        assert!(reset.is_empty());
        assert_eq!(
            rx.try_recv().unwrap(),
            SwarmStickyUpdated {
                scope_key: "session:a".to_string(),
                config: SwarmStickyConfig::default(),
            }
        );

        assert_eq!(mgr.get_sticky("session:a").unwrap(), SwarmStickyConfig::default());
        assert_eq!(mgr.get_sticky("session:b").unwrap().workers, Some(5));
    }

    #[test]
    fn rejects_invalid_worker_count_and_invalid_scope() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(dir.path().to_path_buf()).unwrap();

        assert!(mgr.get_sticky("").is_err());
        assert!(mgr.get_sticky("   ").is_err());
        assert!(mgr.get_sticky("bad\nscope").is_err());
        assert!(mgr.get_sticky(&"x".repeat(257)).is_err());

        assert!(mgr
            .set_sticky("", SwarmStickyUpdate::Patch(json!({ "enabled": true })))
            .is_err());
        assert!(mgr
            .set_sticky(
                "session:bad",
                SwarmStickyUpdate::Patch(json!({ "workers": 0 }))
            )
            .is_err());
        assert!(mgr
            .set_sticky(
                "session:bad",
                SwarmStickyUpdate::Patch(json!({ "workers": 16 }))
            )
            .is_err());
        assert!(mgr
            .set_sticky(
                "session:bad",
                SwarmStickyUpdate::Patch(json!({ "workers": 2.5 }))
            )
            .is_err());
        assert!(mgr
            .set_sticky(
                "session:bad",
                SwarmStickyUpdate::Patch(json!("not-an-object"))
            )
            .is_err());
    }

    #[test]
    fn enforces_max_256_scopes_limit() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = SwarmManager::with_root(dir.path().to_path_buf()).unwrap();

        for i in 0..MAX_STICKY_SCOPES {
            mgr.set_sticky(
                &format!("scope-{i}"),
                SwarmStickyUpdate::Patch(json!({ "workers": 2 })),
            )
            .unwrap();
        }
        let overflow = mgr.set_sticky(
            "scope-overflow",
            SwarmStickyUpdate::Patch(json!({ "workers": 2 })),
        );
        assert!(overflow.is_err());

        // Existing scopes can still be updated even at capacity.
        let updated = mgr
            .set_sticky("scope-0", SwarmStickyUpdate::Patch(json!({ "workers": 6 })))
            .unwrap();
        assert_eq!(updated.workers, Some(6));
    }

    #[test]
    fn machine_target_tokens_and_kinds_parse_and_roundtrip() {
        assert!(SwarmMachineKind::Local.is_local());
        assert!(!SwarmMachineKind::Auto.is_local());
        assert!(!SwarmMachineKind::Machine.is_local());
        assert!(!SwarmMachineKind::Ssh.is_local());
        assert!(!SwarmMachineKind::CloudVm.is_local());

        let cases = [
            ("local", SwarmMachineKind::Local, "local"),
            ("local:studio", SwarmMachineKind::Local, "studio"),
            ("auto", SwarmMachineKind::Auto, "auto"),
            ("machine:mac-studio-1", SwarmMachineKind::Machine, "mac-studio-1"),
            ("ssh:gpu-box.internal", SwarmMachineKind::Ssh, "gpu-box.internal"),
            ("cloud:acme:ws-42", SwarmMachineKind::CloudVm, "acme:ws-42"),
            ("cloud-vm:vm-eu-1", SwarmMachineKind::CloudVm, "vm-eu-1"),
        ];
        for (target_spec, expected_kind, expected_host) in cases {
            let parsed = parse_machine_target_token(target_spec).unwrap();
            assert_eq!(parsed.kind, expected_kind);
            assert_eq!(parsed.host_id, expected_host);
            let serialized = serde_json::to_string(&parsed).unwrap();
            let roundtripped: SwarmMachineTarget = serde_json::from_str(&serialized).unwrap();
            assert_eq!(roundtripped, parsed);
        }

        // Verify kebab-case wire names for Auto and Machine.
        assert_eq!(serde_json::to_string(&SwarmMachineKind::Auto).unwrap(), "\"auto\"");
        assert_eq!(serde_json::to_string(&SwarmMachineKind::Machine).unwrap(), "\"machine\"");
        assert_eq!(serde_json::to_string(&SwarmMachineKind::CloudVm).unwrap(), "\"cloud-vm\"");

        for invalid in [
            "",
            "   ",
            "unknown",
            "machine:",
            "ssh:",
            "cloud-vm:",
            "cloud:only-org",
            "cloud::ws",
            "cloud:org:",
            "cloud:org:ws:extra",
            "machine:bad\nchar",
        ] {
            assert!(
                parse_machine_target_token(invalid).is_err(),
                "expected error for invalid token '{invalid}'"
            );
        }
    }

    #[test]
    fn heterogeneous_agent_and_effort_validate_persist_and_emit_events() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("swarms");
        let mgr = SwarmManager::with_root(root.clone()).unwrap();
        let mut rx = mgr.subscribe_all();

        let snap = mgr
            .create_swarm("Hetero Swarm", "Ship Track 1", "")
            .unwrap();
        mgr.set_member_agent_and_effort_if_unset(
            &snap.swarm_id,
            "coordinator",
            Some("claude".into()),
            Some("high".into()),
        )
        .unwrap();

        // Invalid effort is rejected cleanly.
        assert!(normalize_swarm_effort("turbo").is_err());
        assert!(mgr
            .add_worker_configured(
                &snap.swarm_id,
                "bad-effort",
                "Worker",
                Some("codex".into()),
                "gpt-5.4",
                Some("ultra".into()),
                SwarmWorkspaceMode::Inherit,
                "Should fail",
                None,
                None,
                None,
                &WorkerWorkspaceRequest::default(),
                None,
            )
            .is_err());

        // Valid heterogeneous worker with explicit agent + effort.
        let worker = mgr
            .add_worker_configured(
                &snap.swarm_id,
                "agy-worker",
                "ACP Worker",
                Some("antigravity".into()),
                "gemini-3-pro",
                Some("xhigh".into()),
                SwarmWorkspaceMode::Inherit,
                "Handle ACP slice",
                None,
                None,
                None,
                &WorkerWorkspaceRequest::default(),
                None,
            )
            .unwrap();
        assert_eq!(worker.agent.as_deref(), Some("antigravity"));
        assert_eq!(worker.effort.as_deref(), Some("xhigh"));
        assert_eq!(worker.effective_model(), "gemini-3-pro");

        // Switch agent + effort + model and check event payload.
        let switched = mgr
            .switch_model_with_options(
                &snap.swarm_id,
                "agy-worker",
                Some("gpt-5.4".into()),
                Some("codex".into()),
                Some("max".into()),
            )
            .unwrap();
        assert_eq!(switched.agent.as_deref(), Some("codex"));
        assert_eq!(switched.effort.as_deref(), Some("max"));
        assert_eq!(switched.desired_model, "gpt-5.4");

        // Verify MemberModelSwitched event carries agent and effort.
        let mut saw_switched = false;
        while let Ok(evt) = rx.try_recv() {
            if let SwarmBoardEvent::MemberModelSwitched {
                name,
                model,
                agent,
                effort,
                ..
            } = evt
            {
                if name == "agy-worker" && model == "gpt-5.4" {
                    assert_eq!(agent.as_deref(), Some("codex"));
                    assert_eq!(effort.as_deref(), Some("max"));
                    saw_switched = true;
                }
            }
        }
        assert!(saw_switched, "expected MemberModelSwitched event with agent & effort");

        // Reload from disk and confirm persistence of agent & effort.
        let reloaded = SwarmManager::with_root(root).unwrap();
        let loaded_snap = reloaded.get_swarm_snapshot(&snap.swarm_id).unwrap();
        let loaded_worker = loaded_snap
            .workers
            .iter()
            .find(|w| w.name == "agy-worker")
            .unwrap();
        assert_eq!(loaded_worker.agent.as_deref(), Some("codex"));
        assert_eq!(loaded_worker.effort.as_deref(), Some("max"));
        assert_eq!(loaded_worker.desired_model, "gpt-5.4");

        let (compact, _) = compact_roster(&loaded_snap.workers, false, false);
        let compact_worker = compact.iter().find(|w| w.name == "agy-worker").unwrap();
        assert_eq!(compact_worker.agent.as_deref(), Some("codex"));
        assert_eq!(compact_worker.effort.as_deref(), Some("max"));
    }

    #[test]
    fn non_git_multi_repo_parent_dir_supports_swarm_root_and_child_repo_workers() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().join("june");
        let child_repo = parent.join("june-server");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&child_repo).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let git_ok = git_in_dir(&child_repo)
            .args(["init", "-q"])
            .status()
            .is_ok_and(|s| s.success());
        if !git_ok {
            return;
        }
        let _ = git_in_dir(&child_repo).args(["config", "user.email", "test@example.com"]).status();
        let _ = git_in_dir(&child_repo).args(["config", "user.name", "Test"]).status();
        fs::write(child_repo.join("README.md"), "# june-server\n").unwrap();
        assert!(git_in_dir(&child_repo).args(["add", "README.md"]).status().unwrap().success());
        assert!(git_in_dir(&child_repo).args(["commit", "-q", "-m", "init"]).status().unwrap().success());
        let child_name = "june-server".to_string();

        // Non-git parent directory of multiple git repos is accepted as a swarm root.
        let validated_parent = validated_swarm_root(&parent.to_string_lossy(), None).unwrap();
        assert_eq!(
            PathBuf::from(&validated_parent),
            crate::paths::canonicalize(&parent).unwrap()
        );

        let mgr = SwarmManager::with_root(tmp.path().join("swarms")).unwrap();
        let swarm = mgr
            .create_swarm_with_options(
                "Multi-repo",
                "Review child repos",
                validated_parent,
                None,
                Some("sess-multi".into()),
                Some("tab-coord".into()),
            )
            .unwrap();

        // Share worker targeting child repo by relative path resolves inside parent.
        let share_worker = mgr
            .add_worker_in_workspace(
                &swarm.swarm_id,
                "share-child",
                "Worker",
                "m",
                SwarmWorkspaceMode::Share,
                "Review child repo",
                None,
                None,
                None,
                &WorkerWorkspaceRequest {
                    cwd: Some(child_name),
                    base_ref: None,
                },
            )
            .unwrap();
        assert_eq!(
            PathBuf::from(share_worker.worktree_path.as_deref().unwrap()),
            crate::paths::canonicalize(&child_repo).unwrap()
        );

        // Branch worker targeting child repo creates a real git worktree of that child repo
        // and cleans it up cleanly on kill when no work was left behind.
        let branch_worker = mgr
            .add_worker_in_workspace(
                &swarm.swarm_id,
                "branch-child",
                "Worker",
                "m",
                SwarmWorkspaceMode::Branch,
                "Edit child repo",
                None,
                None,
                None,
                &WorkerWorkspaceRequest {
                    cwd: Some(child_repo.to_string_lossy().into_owned()),
                    base_ref: Some("HEAD".into()),
                },
            )
            .unwrap();
        let wt = PathBuf::from(branch_worker.worktree_path.as_deref().unwrap());
        assert!(wt.join("README.md").exists(), "branch worker should check out child repo");
        assert!(
            mgr.tab_has_active_swarm_workers("sess-multi", "tab-coord"),
            "coordinator tab has active working workers"
        );

        // Worker cwd outside the non-git parent directory is rejected.
        let escaped = mgr.add_worker_in_workspace(
            &swarm.swarm_id,
            "escape",
            "Worker",
            "m",
            SwarmWorkspaceMode::Share,
            "Should fail",
            None,
            None,
            None,
            &WorkerWorkspaceRequest {
                cwd: Some(outside.to_string_lossy().into_owned()),
                base_ref: None,
            },
        );
        assert!(escaped.is_err(), "cwd outside non-git root_dir must be rejected");

        // Linked worktree placed inside `parent` whose backing repo lives outside `parent` is also rejected.
        let external_repo = outside.join("ext-repo");
        fs::create_dir_all(&external_repo).unwrap();
        assert!(git_in_dir(&external_repo).args(["init", "-q"]).status().unwrap().success());
        let _ = git_in_dir(&external_repo).args(["config", "user.email", "test@example.com"]).status();
        let _ = git_in_dir(&external_repo).args(["config", "user.name", "Test"]).status();
        fs::write(external_repo.join("README.md"), "# ext\n").unwrap();
        assert!(git_in_dir(&external_repo).args(["add", "README.md"]).status().unwrap().success());
        assert!(git_in_dir(&external_repo).args(["commit", "-q", "-m", "init"]).status().unwrap().success());
        let linked_inside_parent = parent.join("linked-external-wt");
        assert!(
            git_in_dir(&external_repo)
                .args(["worktree", "add", "--detach"])
                .arg(&linked_inside_parent)
                .arg("HEAD")
                .status()
                .unwrap()
                .success()
        );
        let linked_escape = mgr.add_worker_in_workspace(
            &swarm.swarm_id,
            "linked-escape",
            "Worker",
            "m",
            SwarmWorkspaceMode::Branch,
            "Should not mutate external repo",
            None,
            None,
            None,
            &WorkerWorkspaceRequest {
                cwd: Some(linked_inside_parent.to_string_lossy().into_owned()),
                base_ref: Some("HEAD".into()),
            },
        );
        assert!(linked_escape.is_err(), "linked worktree backed by external repo must be rejected");

        mgr.kill_worker(&swarm.swarm_id, "branch-child").unwrap();
        assert!(!wt.exists(), "killing clean branch worker of child repo removes its worktree");

        mgr.kill_worker(&swarm.swarm_id, "share-child").unwrap();
        assert!(
            !mgr.tab_has_active_swarm_workers("sess-multi", "tab-coord"),
            "once all workers are stopped/killed, coordinator has no active swarm workers"
        );
    }
}
