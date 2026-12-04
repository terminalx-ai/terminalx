//! Live Swarm Mode Backend & Shared Message Board Runtime (PRO-616).
//!
//! Pure-Rust shared swarm board manager compatible with both desktop (`desktop`
//! feature) and headless `terminalx-serve` (`--no-default-features --workspace`):
//! - Persistent + in-memory shared message board under `$TERMINALX_HOME/swarms/<swarm-id>/`
//!   with atomic `plan.json` writes and append-only `board.jsonl` replay.
//! - Monotonic message sequencing (`seq = 1, 2, ...`), `@mention` extraction
//!   (ignoring email addresses), `[done]` marker detection, and zero-polling
//!   async `wait_for_mention` wakeup via `tokio::sync::broadcast`.
//! - Worker roster lifecycle (`working` / `waiting` / `blocked` / `stopped` / `done` / `killed`)
//!   with optional isolated git worktree creation (`share` / `branch`) or `inherit`.
//! - Live desktop event broadcast (`swarm_board_event`) and Tauri IPC commands.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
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

const BROADCAST_CAPACITY: usize = 256;
const DEFAULT_COORDINATOR_MODEL: &str = "claude-opus-4-6";
const DEFAULT_WORKER_MODEL: &str = "claude-sonnet-4-6";

static MENTION_BOUNDARY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(^|[\s(\[{:,;"'`])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})\b"#)
        .expect("valid mention regex")
});

static DONE_MARKER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|\s)\[done\](?:\s|$)").expect("valid done regex"));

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
    pub model: String,
    pub state: SwarmMemberState,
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
        member: SwarmMember,
    },
    MemberStateChanged {
        swarm_id: String,
        name: String,
        state: SwarmMemberState,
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
}

/// Optional metadata when posting a board message.
#[derive(Clone, Debug, Default)]
pub struct PostMessageOptions {
    pub thread_id: Option<String>,
    pub reply_to_seq: Option<u64>,
    pub tags: Vec<String>,
}

// ---------------------------------------------------------------------------
// Mention & Handle Helpers
// ---------------------------------------------------------------------------

/// Normalize a worker handle: trim, strip leading `@`s, and lowercase.
pub fn normalize_handle(raw: &str) -> String {
    raw.trim().trim_start_matches('@').to_ascii_lowercase()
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

/// Extract unique normalized `@mention` handles from `text`, ignoring email addresses
/// (e.g. `dev@example.com`). Mirrors `extractMentions` in `src/lib/swarmBoard.ts`.
pub fn extract_mentions(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut ordered = Vec::new();
    for cap in MENTION_BOUNDARY_RE.captures_iter(text) {
        if let Some(m) = cap.get(2) {
            let handle = m.as_str().to_ascii_lowercase();
            if seen.insert(handle.clone()) {
                ordered.push(handle);
            }
        }
    }
    ordered
}

/// Whether `text` contains a standalone `[done]` completion marker (case-insensitive).
pub fn parse_done_marker(text: &str) -> bool {
    DONE_MARKER_RE.is_match(text)
}

/// Whether `message` wakes `member_name` (never wakes the sender on their own post).
pub fn message_matches_waiter(
    message: &SwarmBoardMessage,
    member_name: &str,
    mentions_only: bool,
) -> bool {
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
    mentions.iter().any(|m| m == &target || m == "all")
}

// ---------------------------------------------------------------------------
// SwarmInstance & SwarmManager
// ---------------------------------------------------------------------------

/// Live in-memory instance of a single swarm session backed by disk persistence.
#[derive(Debug)]
pub struct SwarmInstance {
    pub plan: SwarmPlan,
    pub messages: Vec<SwarmBoardMessage>,
    pub dir: PathBuf,
    tx: broadcast::Sender<SwarmBoardEvent>,
}

impl SwarmInstance {
    fn new(plan: SwarmPlan, messages: Vec<SwarmBoardMessage>, dir: PathBuf) -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            plan,
            messages,
            dir,
            tx,
        }
    }

    /// Path to this swarm's atomic `plan.json`.
    pub fn plan_path(&self) -> PathBuf {
        self.dir.join("plan.json")
    }

    /// Path to this swarm's append-only `board.jsonl`.
    pub fn board_path(&self) -> PathBuf {
        self.dir.join("board.jsonl")
    }

    /// Path to this swarm's isolated worker worktrees directory.
    pub fn worktrees_dir(&self) -> PathBuf {
        self.dir.join("worktrees")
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
        }
    }

    /// Build a lightweight summary for swarm lists.
    pub fn summary(&self) -> SwarmSummary {
        let active_worker_count = self
            .plan
            .members
            .iter()
            .filter(|m| {
                matches!(
                    m.state,
                    SwarmMemberState::Working | SwarmMemberState::Waiting | SwarmMemberState::Blocked
                )
            })
            .count();
        let latest_seq = self.messages.last().map_or(0, |m| m.seq);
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

    fn persist_plan(&self) -> Result<()> {
        crate::store::ensure_dir(self.dir.clone())?;
        crate::store::write_json(&self.plan_path(), &self.plan)
    }

    fn append_message_log(&self, message: &SwarmBoardMessage) -> Result<()> {
        crate::store::ensure_dir(self.dir.clone())?;
        let line = serde_json::to_string(message).context("serialize swarm board message")?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.board_path())
            .with_context(|| format!("open {}", self.board_path().display()))?;
        writeln!(file, "{line}")?;
        file.flush()?;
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
                log::warn!("failed to open default swarm board store ({error:#}); using fallback temp dir");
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

    /// Root directory where `<swarm-id>/plan.json` and `<swarm-id>/board.jsonl` are stored.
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

    fn emit_event(&self, swarm_tx: Option<&broadcast::Sender<SwarmBoardEvent>>, event: SwarmBoardEvent) {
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

    /// Reload persisted swarms from `$TERMINALX_HOME/swarms/*/plan.json` + `board.jsonl`.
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

    /// Create a new swarm session with a default `coordinator` member, initial goal thread,
    /// atomic `plan.json`, and empty `board.jsonl`.
    pub fn create_swarm(
        &self,
        title: impl Into<String>,
        goal: impl Into<String>,
        root_dir: impl Into<String>,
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

        let now = Utc::now().to_rfc3339();
        let swarm_id = format!("swarm-{}", Uuid::new_v4().simple());
        let dir = crate::store::ensure_dir(self.swarms_root.join(&swarm_id))?;

        let coordinator = SwarmMember {
            id: format!("member-coordinator-{}", &swarm_id[6..14]),
            name: "coordinator".to_string(),
            role: "Swarm Coordinator".to_string(),
            model: DEFAULT_COORDINATOR_MODEL.to_string(),
            state: SwarmMemberState::Waiting,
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

        let instance = SwarmInstance::new(plan, Vec::new(), dir);
        instance.persist_plan()?;
        // Touch empty board.jsonl so downstream watchers/readers can immediately open it.
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(instance.board_path())
            .with_context(|| format!("create {}", instance.board_path().display()))?;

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

    /// Register a new worker on the swarm roster, optionally provisioning an isolated git
    /// worktree (`share` / `branch`), and post its `@name` assignment brief to the shared board.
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
        let model = if model_raw.trim().is_empty() {
            DEFAULT_WORKER_MODEL.to_string()
        } else {
            model_raw.trim().to_string()
        };
        let brief = brief.into().trim().to_string();
        if brief.is_empty() {
            bail!("worker brief cannot be empty");
        }

        let slice = owned_slice
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| summarize_slice(&brief));

        // Phase 1: validate membership and prepare workspace path outside heavy locks.
        let (root_dir, worktrees_dir, default_thread_id) = {
            let swarms = self.swarms.read().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            if inst
                .plan
                .members
                .iter()
                .any(|m| m.name == handle && m.state != SwarmMemberState::Killed)
            {
                bail!("worker '@{handle}' already exists in swarm '{swarm_id}'");
            }
            let fallback_thread = inst.plan.threads.first().map(|t| t.id.clone());
            (
                inst.plan.root_dir.clone(),
                inst.worktrees_dir(),
                fallback_thread,
            )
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
        let member = SwarmMember {
            id: format!("member-{handle}-{}", &Uuid::new_v4().simple().to_string()[..8]),
            name: handle.clone(),
            role,
            model,
            state: SwarmMemberState::Working,
            owned_slice: slice,
            workspace_mode,
            worktree_path,
            machine_target: machine_target.unwrap_or_default(),
            last_active_at: Some(now.clone()),
            active_thread_id: effective_thread.clone(),
            last_post_seq: 0,
            brief: Some(brief.clone()),
        };

        let tx = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            // Replace a previously killed member with the same name or push fresh.
            if let Some(existing) = inst.plan.members.iter_mut().find(|m| m.name == handle) {
                if existing.state != SwarmMemberState::Killed {
                    bail!("worker '@{handle}' already exists in swarm '{swarm_id}'");
                }
                *existing = member.clone();
            } else {
                inst.plan.members.push(member.clone());
            }
            inst.plan.updated_at = now;
            inst.persist_plan()?;
            inst.tx.clone()
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MemberAdded {
                swarm_id: swarm_id.to_string(),
                member: member.clone(),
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
            },
        )?;

        Ok(member)
    }

    /// Append a monotonically sequenced message to a swarm's board, parsing `@mentions`,
    /// updating the author's `last_post_seq`, notifying `wait_for_mention` subscribers,
    /// and emitting a live `SwarmBoardEvent::MessagePosted`.
    pub fn post_message(
        &self,
        swarm_id: &str,
        author: impl Into<String>,
        text: impl Into<String>,
    ) -> Result<SwarmBoardMessage> {
        self.post_message_with_options(swarm_id, author, text, PostMessageOptions::default())
    }

    /// Post a message with optional `thread_id`, `reply_to_seq`, and `tags`.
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
        let now = Utc::now().to_rfc3339();

        let (message, tx) = {
            let mut swarms = self.swarms.write().unwrap_or_else(|e| e.into_inner());
            let inst = swarms
                .get_mut(swarm_id)
                .ok_or_else(|| anyhow!("swarm '{swarm_id}' not found"))?;
            let next_seq = inst.messages.last().map_or(1, |m| m.seq + 1);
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
            };

            inst.append_message_log(&message)?;
            inst.messages.push(message.clone());

            if let Some(member) = inst.plan.members.iter_mut().find(|m| m.name == sender) {
                member.last_post_seq = next_seq;
                member.last_active_at = Some(now.clone());
            }
            inst.plan.updated_at = now;
            inst.persist_plan()?;

            (message, inst.tx.clone())
        };

        self.emit_event(
            Some(&tx),
            SwarmBoardEvent::MessagePosted {
                swarm_id: swarm_id.to_string(),
                message: message.clone(),
            },
        );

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
        let iter = inst.messages.iter().filter(|m| m.seq > after).cloned();
        let messages = match limit {
            Some(max) => iter.take(max).collect(),
            None => iter.collect(),
        };
        Ok(messages)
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
            let unread: Vec<SwarmBoardMessage> = inst
                .messages
                .iter()
                .filter(|m| m.seq > since)
                .cloned()
                .collect();
            if unread
                .iter()
                .any(|m| message_matches_waiter(m, &member, mentions_only))
            {
                return Ok(unread);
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
            member.last_active_at = Some(now.clone());
            let updated = member.clone();
            inst.plan.updated_at = now;
            inst.persist_plan()?;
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
            member.state = SwarmMemberState::Killed;
            member.last_active_at = Some(now.clone());
            let updated = member.clone();
            inst.plan.updated_at = now;
            inst.persist_plan()?;
            (updated, root_dir, worktrees_dir, inst.tx.clone())
        };

        if matches!(
            member.workspace_mode,
            SwarmWorkspaceMode::Share | SwarmWorkspaceMode::Branch
        ) {
            if let Some(path) = member.worktree_path.as_deref() {
                cleanup_worker_workspace(&root_dir, &worktrees_dir, Path::new(path));
            }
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

fn load_swarm_from_dir(dir: &Path) -> Result<SwarmInstance> {
    let plan_path = dir.join("plan.json");
    let plan: SwarmPlan = crate::store::read_json(&plan_path)?
        .ok_or_else(|| anyhow!("missing or empty {}", plan_path.display()))?;

    let board_path = dir.join("board.jsonl");
    let mut messages = Vec::new();
    if board_path.exists() {
        let file = fs::File::open(&board_path)
            .with_context(|| format!("open {}", board_path.display()))?;
        let reader = BufReader::new(file);
        for (idx, line) in reader.lines().enumerate() {
            let line = line?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<SwarmBoardMessage>(trimmed) {
                Ok(msg) => messages.push(msg),
                Err(error) => {
                    log::warn!(
                        "ignoring malformed JSONL line {} in {}: {error}",
                        idx + 1,
                        board_path.display()
                    );
                }
            }
        }
    }
    messages.sort_by_key(|m| m.seq);
    Ok(SwarmInstance::new(plan, messages, dir.to_path_buf()))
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
        SwarmWorkspaceMode::Inherit => Ok(if root_dir.is_empty() {
            None
        } else {
            Some(root_dir.to_string())
        }),
        SwarmWorkspaceMode::Share | SwarmWorkspaceMode::Branch => {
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

    use super::{
        PostMessageOptions, SwarmBoardMessage, SwarmMachineTarget, SwarmManager, SwarmMember,
        SwarmMemberState, SwarmPlan, SwarmPlanTask, SwarmSnapshot, SwarmSummary, SwarmThread,
        SwarmWorkspaceMode,
    };

    #[tauri::command]
    pub fn swarm_create(
        manager: tauri::State<'_, Arc<SwarmManager>>,
        title: String,
        goal: String,
        root_dir: String,
    ) -> Result<SwarmSnapshot, String> {
        manager
            .create_swarm(title, goal, root_dir)
            .map_err(|e| format!("{e:#}"))
    }

    #[tauri::command]
    pub fn swarm_list(
        manager: tauri::State<'_, Arc<SwarmManager>>,
    ) -> Result<Vec<SwarmSummary>, String> {
        Ok(manager.list_swarms())
    }

    #[tauri::command]
    pub fn swarm_get_snapshot(
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
    ) -> Result<SwarmSnapshot, String> {
        manager
            .get_swarm_snapshot(&swarm_id)
            .map_err(|e| format!("{e:#}"))
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub fn swarm_add_worker(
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
    ) -> Result<SwarmMember, String> {
        manager
            .add_worker_with_options(
                &swarm_id,
                name,
                role.unwrap_or_default(),
                model.unwrap_or_default(),
                workspace_mode.unwrap_or_default(),
                brief,
                machine_target,
                owned_slice,
                thread_id,
            )
            .map_err(|e| format!("{e:#}"))
    }

    #[tauri::command]
    pub fn swarm_post_message(
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        author: String,
        text: String,
        thread_id: Option<String>,
        reply_to_seq: Option<u64>,
        tags: Option<Vec<String>>,
    ) -> Result<SwarmBoardMessage, String> {
        manager
            .post_message_with_options(
                &swarm_id,
                author,
                text,
                PostMessageOptions {
                    thread_id,
                    reply_to_seq,
                    tags: tags.unwrap_or_default(),
                },
            )
            .map_err(|e| format!("{e:#}"))
    }

    #[tauri::command]
    pub fn swarm_read_board(
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        since: Option<u64>,
        limit: Option<usize>,
        seqs: Option<Vec<u64>>,
    ) -> Result<Vec<SwarmBoardMessage>, String> {
        manager
            .read_board(&swarm_id, since, limit, seqs.as_deref())
            .map_err(|e| format!("{e:#}"))
    }

    #[tauri::command]
    pub fn swarm_update_plan(
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        goal: Option<String>,
        tasks: Option<Vec<SwarmPlanTask>>,
        threads: Option<Vec<SwarmThread>>,
    ) -> Result<SwarmPlan, String> {
        manager
            .update_plan(&swarm_id, goal, tasks, threads)
            .map_err(|e| format!("{e:#}"))
    }

    #[tauri::command]
    pub fn swarm_update_member_state(
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        name: String,
        state: SwarmMemberState,
    ) -> Result<SwarmMember, String> {
        manager
            .update_member_state(&swarm_id, &name, state)
            .map_err(|e| format!("{e:#}"))
    }

    #[tauri::command]
    pub fn swarm_kill_worker(
        manager: tauri::State<'_, Arc<SwarmManager>>,
        swarm_id: String,
        name: String,
    ) -> Result<SwarmMember, String> {
        manager
            .kill_worker(&swarm_id, &name)
            .map_err(|e| format!("{e:#}"))
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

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
        // Email addresses must NOT be parsed as mentions.
        assert_eq!(
            extract_mentions("Contact dev@example.com or ops+alerts@corp.io about @worker-1"),
            vec!["worker-1"]
        );
        assert!(extract_mentions("Send mail to user.name@domain.org").is_empty());

        assert!(parse_done_marker("@coordinator [done] Finished backend"));
        assert!(parse_done_marker("[DONE]"));
        assert!(!parse_done_marker("Not [done]yet"));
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
        assert!(swarm_dir.join("board.jsonl").exists());

        // Add worker + post messages + update plan
        let worker = mgr
            .add_worker(
                &created.swarm_id,
                "backend-dev",
                "Rust Backend",
                "claude-sonnet-4-6",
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
                SwarmWorkspaceMode::Share,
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
            "claude-sonnet-4-6",
            SwarmWorkspaceMode::Inherit,
            "Handle slice A",
            None,
        )
        .unwrap();
        mgr.add_worker(
            &swarm.swarm_id,
            "bob",
            "Worker",
            "claude-sonnet-4-6",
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
            member: SwarmMember {
                id: "m-1".into(),
                name: "p3-rpc".into(),
                role: "RPC".into(),
                model: "gpt-5.4".into(),
                state: SwarmMemberState::Working,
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
            },
        };

        let json = serde_json::to_string(&event).unwrap();
        assert!(json.contains("\"kind\":\"memberAdded\""));
        assert!(json.contains("\"swarmId\":\"swarm-1\""));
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
}
