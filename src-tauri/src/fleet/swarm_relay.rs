//! Cross-Device Swarm Relay Bridge (`machine.*` & `cloud.*` RPC transport).
//!
//! Connects a coordinator's live [`SwarmManager`] board to workers running on
//! paired machines, SSH hosts, and Cloud VMs:
//! - Resolves `"auto"` placement via [`crate::fleet::placement::choose_best_fleet_host`].
//! - Spawns remote workers via `machine.sessions.create` (paired/SSH) or
//!   `cloud.sessions.create` (Cloud VMs) with explicit `(agent, model, effort,
//!   workspace_mode)` and scoped remote board context injected into the initial prompt.
//! - Relays remote turn completions back onto the coordinator's live board,
//!   detecting `[done]`, `[blocked]`, and `@coordinator` markers cleanly.
//! - Forwards wake prompts (`machine.send` / `cloud.send`), inspects busy state,
//!   and cancels active remote turns (`machine.stop` / `cloud.stop`) on worker kill.
//!
//! Signatures match Track 1's `SwarmRemoteDispatcher` contract 1:1 so integration
//! only requires a thin trait impl delegating to [`FleetSwarmRelay`].

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::fleet::placement::{
    choose_best_fleet_host, local_candidate_from_resources, FleetHostCandidate, FleetHostKind,
    FleetPlacementPreview,
};
use crate::swarm_board::{
    extract_mentions, normalize_handle, parse_blocked_marker, parse_done_marker, parse_failed_marker, PostMessageOptions, SwarmBoardMessage,
    SwarmMachineKind, SwarmMachineTarget, SwarmManager, SwarmMember, SwarmMemberState,
    SwarmTurnOutcome, SwarmWorkspaceMode,
};
use crate::swarm_host::{failed_turn_report, plain_for_board, RemoteTabState};

/// RPC namespace chosen for a remote target.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RemoteRpcTargetKind {
    PairedMachine,
    CloudVm,
}

impl RemoteRpcTargetKind {
    pub fn create_method(self) -> &'static str {
        match self {
            Self::PairedMachine => "machine.sessions.create",
            Self::CloudVm => "cloud.sessions.create",
        }
    }

    pub fn send_method(self) -> &'static str {
        match self {
            Self::PairedMachine => "machine.send",
            Self::CloudVm => "cloud.send",
        }
    }

    pub fn stop_method(self) -> &'static str {
        match self {
            Self::PairedMachine => "machine.stop",
            Self::CloudVm => "cloud.stop",
        }
    }

    pub fn status_method(self) -> &'static str {
        match self {
            Self::PairedMachine => "machine.tabs.status",
            Self::CloudVm => "cloud.tabs.status",
        }
    }
}

/// Optional scoped board context injected into a remote worker's initial prompt.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBoardContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarm_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarm_goal: Option<String>,
    #[serde(default)]
    pub board_head_seq: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recent_summary_lines: Vec<String>,
}

/// Input contract for spawning a remote Swarm worker (1:1 convertible with
/// Track 1's `RemoteWorkerSpawnRequest`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkerSpawnInput {
    pub swarm_id: String,
    pub worker_name: String,
    pub role: String,
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default)]
    pub workspace_mode: SwarmWorkspaceMode,
    pub brief: String,
    pub initial_prompt: String,
    /// The coordinator's permission mode: without one the device would use its own default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    pub machine_target: SwarmMachineTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board_context: Option<RemoteBoardContext>,
}

/// Binding returned once a remote worker tab has been created (1:1 convertible
/// with Track 1's `RemoteWorkerBinding`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkerBinding {
    pub session_id: String,
    pub tab_id: String,
    pub machine_target: SwarmMachineTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
}

/// Live route record stored by [`FleetSwarmRelay`] for each spawned remote worker.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkerRoute {
    pub swarm_id: String,
    pub worker_name: String,
    pub machine_target: SwarmMachineTarget,
    pub target_token: String,
    pub rpc_kind: RemoteRpcTargetKind,
    pub session_id: String,
    pub tab_id: String,
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub workspace_mode: SwarmWorkspaceMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    pub dispatched_at_ms: u64,
}

/// Outcome of relaying a remote worker turn completion onto the coordinator's board.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayedTurnResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posted_message: Option<SwarmBoardMessage>,
    pub member: SwarmMember,
    pub detected_done: bool,
    pub detected_blocked: bool,
    pub mentioned_coordinator: bool,
}

/// Abstract RPC transport bridging [`FleetSwarmRelay`] to paired machines and Cloud VMs.
pub trait RemoteHostRpcTransport: Send + Sync {
    /// Enumerate all known fleet host candidates with current telemetry.
    fn list_host_candidates(&self) -> Result<Vec<FleetHostCandidate>>;

    /// Query `lifecycle.resources` telemetry JSON for a specific `target_token`.
    fn host_resources(&self, target_token: &str) -> Result<Value>;

    /// Invoke a typed RPC method (`machine.sessions.create`, `machine.send`, `machine.stop`,
    /// `cloud.sessions.create`, `cloud.send`, `cloud.stop`, `*.tabs.status`) on `target_token`.
    fn rpc_call(&self, target_token: &str, method: &str, params: Value) -> Result<Value>;
}

/// Supplies the live paired-machine and Cloud VM candidates.
type RemoteCandidatesFn = Arc<dyn Fn() -> Result<Vec<FleetHostCandidate>> + Send + Sync>;
/// Runs one RPC on a remote host: host id, method, params.
type RemoteRpcFn = Arc<dyn Fn(&str, &str, Value) -> Result<Value> + Send + Sync>;

/// Production RPC transport adapter ready for desktop/runtime wiring.
///
/// Observes local host telemetry directly via [`crate::cloud_resources::observe`] and
/// delegates remote fleet enumeration / RPC calls to pluggable callbacks (installed
/// by the host runtime when `machine_control` and `cloud_control` bridges are attached).
pub struct ProductionHostRpcTransport {
    local_root: PathBuf,
    local_label: String,
    local_agents: RwLock<Vec<String>>,
    remote_candidates_fn: RwLock<Option<RemoteCandidatesFn>>,
    remote_rpc_fn: RwLock<Option<RemoteRpcFn>>,
}

impl ProductionHostRpcTransport {
    pub fn new(local_root: PathBuf, local_label: impl Into<String>, local_agents: Vec<String>) -> Self {
        Self {
            local_root,
            local_label: local_label.into(),
            local_agents: RwLock::new(local_agents),
            remote_candidates_fn: RwLock::new(None),
            remote_rpc_fn: RwLock::new(None),
        }
    }

    /// Attach a callback supplying live paired-machine and Cloud VM candidates.
    pub fn set_remote_candidates_provider<F>(&self, provider: F)
    where
        F: Fn() -> Result<Vec<FleetHostCandidate>> + Send + Sync + 'static,
    {
        *self
            .remote_candidates_fn
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(provider));
    }

    /// Attach a callback executing `machine.*` / `cloud.*` RPCs over the host's live connections.
    pub fn set_remote_rpc_handler<F>(&self, handler: F)
    where
        F: Fn(&str, &str, Value) -> Result<Value> + Send + Sync + 'static,
    {
        *self
            .remote_rpc_fn
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(handler));
    }

    /// Update the advertised local agent harness list.
    pub fn set_local_agents(&self, agents: Vec<String>) {
        *self
            .local_agents
            .write()
            .unwrap_or_else(|e| e.into_inner()) = agents;
    }
}

impl RemoteHostRpcTransport for ProductionHostRpcTransport {
    fn list_host_candidates(&self) -> Result<Vec<FleetHostCandidate>> {
        let agents = self
            .local_agents
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let mut out = vec![local_candidate_from_resources(
            &self.local_root,
            &self.local_label,
            0,
            agents,
        )];
        let provider = self
            .remote_candidates_fn
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(provider) = provider {
            // Without the window no other device can be asked. This computer can still take a worker.
            match provider() {
                Ok(remotes) => out.extend(remotes),
                Err(err) => log::warn!("list the other devices: {err:#}"),
            }
        }
        Ok(out)
    }

    fn host_resources(&self, target_token: &str) -> Result<Value> {
        let trimmed = target_token.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("local") {
            return Ok(crate::cloud_resources::observe(&self.local_root));
        }
        self.rpc_call(trimmed, "lifecycle.resources", json!({}))
    }

    fn rpc_call(&self, target_token: &str, method: &str, params: Value) -> Result<Value> {
        let handler = self
            .remote_rpc_fn
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| {
                anyhow!(
                    "no remote fleet RPC transport attached for target '{target_token}' (method '{method}')"
                )
            })?;
        handler(target_token, method, params)
    }
}

/// Recorded state of one simulated remote tab inside [`InMemoryMultiHostTransport`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SimulatedRemoteTab {
    pub host_target_token: String,
    pub session_id: String,
    pub tab_id: String,
    pub harness: String,
    pub model: String,
    pub effort: Option<String>,
    pub workspace_mode: SwarmWorkspaceMode,
    pub worktree_path: Option<String>,
    pub busy: bool,
    pub prompts: Vec<String>,
    pub stop_count: u32,
}

/// Recorded RPC invocation inside [`InMemoryMultiHostTransport`] for assertions.
#[derive(Clone, Debug, PartialEq)]
pub struct RecordedRpcCall {
    pub target_token: String,
    pub method: String,
    pub params: Value,
}

#[derive(Clone, Debug)]
struct SimulatedHostNode {
    candidate: FleetHostCandidate,
    workspace_root: PathBuf,
    tabs: HashMap<(String, String), SimulatedRemoteTab>,
}

/// Deterministic in-memory multi-host runtime transport for integration tests.
///
/// Simulates multiple independent hosts (local macOS/desktop, paired Linux boxes,
/// Cloud VMs) with live `lifecycle.resources` telemetry, per-host session/tab registries,
/// active-turn load accounting, and full RPC call logs.
#[derive(Default)]
pub struct InMemoryMultiHostTransport {
    hosts: RwLock<HashMap<String, SimulatedHostNode>>,
    rpc_log: Mutex<Vec<RecordedRpcCall>>,
    next_id: AtomicU64,
}

impl InMemoryMultiHostTransport {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register or replace a simulated host node keyed by its `target_token`.
    pub fn register_host(&self, candidate: FleetHostCandidate, workspace_root: PathBuf) {
        let key = candidate.target_token.clone();
        self.hosts
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                key,
                SimulatedHostNode {
                    candidate,
                    workspace_root,
                    tabs: HashMap::new(),
                },
            );
    }

    /// Mutate a registered host's telemetry candidate (e.g. simulate overload, offline, stale).
    pub fn update_host<F>(&self, target_token: &str, f: F) -> Result<()>
    where
        F: FnOnce(&mut FleetHostCandidate),
    {
        let mut hosts = self.hosts.write().unwrap_or_else(|e| e.into_inner());
        let node = resolve_host_mut(&mut hosts, target_token)
            .ok_or_else(|| anyhow!("simulated host '{target_token}' not found"))?;
        f(&mut node.candidate);
        Ok(())
    }

    /// Mark a simulated tab idle or busy and synchronize the host's `active_turns`.
    pub fn set_tab_busy(
        &self,
        target_token: &str,
        session_id: &str,
        tab_id: &str,
        busy: bool,
    ) -> Result<()> {
        let mut hosts = self.hosts.write().unwrap_or_else(|e| e.into_inner());
        let node = resolve_host_mut(&mut hosts, target_token)
            .ok_or_else(|| anyhow!("simulated host '{target_token}' not found"))?;
        let tab = node
            .tabs
            .get_mut(&(session_id.to_string(), tab_id.to_string()))
            .ok_or_else(|| anyhow!("simulated remote tab not found on '{target_token}'"))?;
        tab.busy = busy;
        node.candidate.active_turns = node.tabs.values().filter(|t| t.busy).count() as u32;
        Ok(())
    }

    /// Inspect a simulated tab on a host.
    pub fn get_tab(
        &self,
        target_token: &str,
        session_id: &str,
        tab_id: &str,
    ) -> Option<SimulatedRemoteTab> {
        let hosts = self.hosts.read().unwrap_or_else(|e| e.into_inner());
        let node = resolve_host(&hosts, target_token)?;
        node.tabs
            .get(&(session_id.to_string(), tab_id.to_string()))
            .cloned()
    }

    /// Return the workspace root registered for `target_token`.
    pub fn host_workspace_root(&self, target_token: &str) -> Option<PathBuf> {
        let hosts = self.hosts.read().unwrap_or_else(|e| e.into_inner());
        resolve_host(&hosts, target_token).map(|n| n.workspace_root.clone())
    }

    /// Snapshot every RPC call dispatched across all simulated hosts.
    pub fn recorded_rpcs(&self) -> Vec<RecordedRpcCall> {
        self.rpc_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

fn resolve_host<'a>(
    hosts: &'a HashMap<String, SimulatedHostNode>,
    selector: &str,
) -> Option<&'a SimulatedHostNode> {
    let trimmed = selector.trim();
    if let Some(node) = hosts.get(trimmed) {
        return Some(node);
    }
    hosts.values().find(|node| {
        node.candidate.host_id == trimmed
            || node.candidate.target_token == trimmed
            || node
                .candidate
                .target_token
                .strip_prefix("machine:")
                .is_some_and(|id| id == trimmed)
            || node
                .candidate
                .target_token
                .strip_prefix("ssh:")
                .is_some_and(|id| id == trimmed)
            || node
                .candidate
                .target_token
                .strip_prefix("cloud:")
                .is_some_and(|id| id == trimmed)
            || node
                .candidate
                .target_token
                .strip_prefix("cloud-vm:")
                .is_some_and(|id| id == trimmed)
    })
}

fn resolve_host_mut<'a>(
    hosts: &'a mut HashMap<String, SimulatedHostNode>,
    selector: &str,
) -> Option<&'a mut SimulatedHostNode> {
    let key = resolve_host(hosts, selector).map(|n| n.candidate.target_token.clone())?;
    hosts.get_mut(&key)
}

impl RemoteHostRpcTransport for InMemoryMultiHostTransport {
    fn list_host_candidates(&self) -> Result<Vec<FleetHostCandidate>> {
        let hosts = self.hosts.read().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<FleetHostCandidate> = hosts
            .values()
            .map(|node| node.candidate.clone())
            .collect();
        list.sort_by(|a, b| a.host_id.cmp(&b.host_id));
        Ok(list)
    }

    fn host_resources(&self, target_token: &str) -> Result<Value> {
        let hosts = self.hosts.read().unwrap_or_else(|e| e.into_inner());
        let node = resolve_host(&hosts, target_token)
            .ok_or_else(|| anyhow!("simulated host '{target_token}' not found"))?;
        Ok(json!({
            "v": 1,
            "cpu": {
                "cores": node.candidate.cores,
                "usage": node.candidate.cpu_usage,
            },
            "memory": {
                "totalBytes": node.candidate.mem_total_bytes,
                "availableBytes": node.candidate.mem_available_bytes,
            },
            "observedAt": node.candidate.observed_at_ms.unwrap_or(0),
        }))
    }

    fn rpc_call(&self, target_token: &str, method: &str, params: Value) -> Result<Value> {
        self.rpc_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(RecordedRpcCall {
                target_token: target_token.to_string(),
                method: method.to_string(),
                params: params.clone(),
            });

        let mut hosts = self.hosts.write().unwrap_or_else(|e| e.into_inner());
        let node = resolve_host_mut(&mut hosts, target_token)
            .ok_or_else(|| anyhow!("remote host '{target_token}' is unknown"))?;
        if !node.candidate.online {
            bail!("remote host '{}' is offline", node.candidate.target_token);
        }

        match method {
            "machine.sessions.create" | "cloud.sessions.create" => {
                if method.starts_with("cloud.") && node.candidate.kind != FleetHostKind::CloudVm {
                    bail!(
                        "cloud RPC '{method}' cannot target non-cloud host '{}'",
                        node.candidate.target_token
                    );
                }
                if method.starts_with("machine.") && node.candidate.kind == FleetHostKind::CloudVm {
                    bail!(
                        "machine RPC '{method}' cannot target cloud host '{}'",
                        node.candidate.target_token
                    );
                }
                let harness = params["agent"]
                    .as_str()
                    .or_else(|| params["harness"].as_str())
                    .unwrap_or("claude")
                    .trim()
                    .to_string();
                if !node.candidate.available_agents.is_empty()
                    && !node
                        .candidate
                        .available_agents
                        .iter()
                        .any(|a| a.eq_ignore_ascii_case(&harness))
                {
                    bail!(
                        "agent '{harness}' is not installed on host '{}'",
                        node.candidate.target_token
                    );
                }
                let model = params["model"].as_str().unwrap_or_default().to_string();
                let effort = params["effort"].as_str().map(str::to_string);
                let workspace_mode: SwarmWorkspaceMode = params
                    .get("workspaceMode")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                let prompt = params["prompt"].as_str().unwrap_or_default().to_string();
                let requested_cwd = params["cwd"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let seq = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
                let session_id = format!("remote-sess-{}-{seq}", node.candidate.host_id);
                let tab_id = format!("remote-tab-{seq}");
                let worktree_path = requested_cwd.or_else(|| {
                    Some(match workspace_mode {
                        SwarmWorkspaceMode::Branch => node
                            .workspace_root
                            .join(".worktrees")
                            .join(params["workerName"].as_str().unwrap_or("worker"))
                            .to_string_lossy()
                            .into_owned(),
                        SwarmWorkspaceMode::Inherit | SwarmWorkspaceMode::Share => {
                            node.workspace_root.to_string_lossy().into_owned()
                        }
                    })
                });
                let tab = SimulatedRemoteTab {
                    host_target_token: node.candidate.target_token.clone(),
                    session_id: session_id.clone(),
                    tab_id: tab_id.clone(),
                    harness,
                    model,
                    effort,
                    workspace_mode,
                    worktree_path: worktree_path.clone(),
                    busy: true,
                    prompts: if prompt.is_empty() {
                        Vec::new()
                    } else {
                        vec![prompt]
                    },
                    stop_count: 0,
                };
                node.tabs
                    .insert((session_id.clone(), tab_id.clone()), tab);
                node.candidate.active_turns =
                    node.tabs.values().filter(|t| t.busy).count() as u32;
                Ok(json!({
                    "sessionId": session_id,
                    "tabId": tab_id,
                    "worktreePath": worktree_path,
                }))
            }
            "machine.send" | "cloud.send" => {
                let sid = params["sessionId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("sessionId required for {method}"))?;
                let tid = params["tabId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("tabId required for {method}"))?;
                let prompt = params["prompt"]
                    .as_str()
                    .or_else(|| params["text"].as_str())
                    .unwrap_or_default()
                    .to_string();
                let tab = node
                    .tabs
                    .get_mut(&(sid.to_string(), tid.to_string()))
                    .ok_or_else(|| anyhow!("remote tab not found on '{}'", node.candidate.target_token))?;
                tab.prompts.push(prompt);
                tab.busy = true;
                node.candidate.active_turns =
                    node.tabs.values().filter(|t| t.busy).count() as u32;
                Ok(json!({ "ok": true }))
            }
            "machine.stop" | "cloud.stop" => {
                let sid = params["sessionId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("sessionId required for {method}"))?;
                let tid = params["tabId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("tabId required for {method}"))?;
                let tab = node
                    .tabs
                    .get_mut(&(sid.to_string(), tid.to_string()))
                    .ok_or_else(|| anyhow!("remote tab not found on '{}'", node.candidate.target_token))?;
                tab.busy = false;
                tab.stop_count = tab.stop_count.saturating_add(1);
                node.candidate.active_turns =
                    node.tabs.values().filter(|t| t.busy).count() as u32;
                Ok(json!({ "ok": true, "stopped": true }))
            }
            "machine.tabs.status" | "cloud.tabs.status" => {
                let sid = params["sessionId"].as_str().unwrap_or_default();
                let tid = params["tabId"].as_str().unwrap_or_default();
                let busy = node
                    .tabs
                    .get(&(sid.to_string(), tid.to_string()))
                    .is_some_and(|t| t.busy);
                Ok(json!({ "busy": busy }))
            }
            "lifecycle.resources" => Ok(json!({
                "v": 1,
                "cpu": {
                    "cores": node.candidate.cores,
                    "usage": node.candidate.cpu_usage,
                },
                "memory": {
                    "totalBytes": node.candidate.mem_total_bytes,
                    "availableBytes": node.candidate.mem_available_bytes,
                },
                "observedAt": node.candidate.observed_at_ms.unwrap_or(0),
            })),
            other => bail!("unsupported remote RPC method '{other}'"),
        }
    }
}

/// Cross-device Swarm relay managing auto-placement, remote worker dispatch,
/// turn-completion board relay, wake forwarding, and turn cancellation.
pub struct FleetSwarmRelay {
    transport: Arc<dyn RemoteHostRpcTransport>,
    routes: RwLock<HashMap<(String, String), RemoteWorkerRoute>>,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl std::fmt::Debug for FleetSwarmRelay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.routes.read().map(|r| r.len()).unwrap_or(0);
        f.debug_struct("FleetSwarmRelay")
            .field("active_routes", &count)
            .finish()
    }
}

impl FleetSwarmRelay {
    /// Construct a [`FleetSwarmRelay`] backed by `transport` using the system millisecond clock.
    pub fn new(transport: Arc<dyn RemoteHostRpcTransport>) -> Self {
        Self::with_clock(transport, Arc::new(crate::cloud_agents::now_ms))
    }

    /// Construct a [`FleetSwarmRelay`] with an explicit deterministic clock (for tests).
    pub fn with_clock(
        transport: Arc<dyn RemoteHostRpcTransport>,
        clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        Self {
            transport,
            routes: RwLock::new(HashMap::new()),
            clock,
        }
    }

    /// Access the underlying RPC transport.
    pub fn transport(&self) -> &Arc<dyn RemoteHostRpcTransport> {
        &self.transport
    }

    /// Compute a ranked placement preview across all fleet hosts.
    pub fn preview_placement(&self, required_agent: Option<&str>) -> Result<FleetPlacementPreview> {
        let candidates = self.transport.list_host_candidates()?;
        let now_ms = (self.clock)();
        Ok(choose_best_fleet_host(&candidates, now_ms, required_agent))
    }

    /// Resolve `"auto"` placement to the highest-scoring eligible [`SwarmMachineTarget`].
    pub fn resolve_auto_target(&self, required_agent: Option<&str>) -> Result<SwarmMachineTarget> {
        let preview = self.preview_placement(required_agent)?;
        let winner = preview
            .candidates
            .iter()
            .find(|eval| eval.eligible)
            .ok_or_else(|| anyhow!("{}", preview.explanation))?;
        Ok(winner.candidate.to_swarm_machine_target())
    }

    /// Resolve a [`SwarmMachineTarget`] into its `(target_token, RemoteRpcTargetKind)`.
    pub fn classify_remote_target(
        target: &SwarmMachineTarget,
    ) -> Result<(String, RemoteRpcTargetKind)> {
        let host = target.host_id.trim();
        let lower = host.to_ascii_lowercase();
        if target.kind == SwarmMachineKind::Local || lower == "local" {
            bail!("target '{host}' is local and does not require remote RPC relay");
        }
        if target.kind == SwarmMachineKind::Auto || lower == "auto" {
            bail!("target 'auto' must be resolved to a concrete host before remote RPC relay");
        }
        if target.kind == SwarmMachineKind::CloudVm
            || lower.starts_with("cloud:")
            || lower.starts_with("cloud-vm:")
        {
            let token = if lower.starts_with("cloud:") || lower.starts_with("cloud-vm:") {
                host.to_string()
            } else {
                format!("cloud:{host}")
            };
            return Ok((token, RemoteRpcTargetKind::CloudVm));
        }
        if target.kind == SwarmMachineKind::Machine || lower.starts_with("machine:") {
            let token = if lower.starts_with("machine:") {
                host.to_string()
            } else {
                format!("machine:{host}")
            };
            return Ok((token, RemoteRpcTargetKind::PairedMachine));
        }
        let token = if lower.starts_with("ssh:") {
            host.to_string()
        } else {
            format!("ssh:{host}")
        };
        Ok((token, RemoteRpcTargetKind::PairedMachine))
    }

    /// Inject scoped remote board context into the initial prompt sent to a remote worker.
    pub fn build_scoped_remote_prompt(req: &RemoteWorkerSpawnInput) -> String {
        let mut lines = Vec::new();
        lines.push(format!(
            "[Remote Swarm Context] swarm_id={} worker=@{} coordinator=@coordinator target={}",
            req.swarm_id,
            normalize_handle(&req.worker_name),
            req.machine_target.host_id
        ));
        if let Some(project) = req.project.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            lines.push(format!("Project: {project}"));
        }
        if let Some(ref ctx) = req.board_context {
            if let Some(title) = ctx.swarm_title.as_deref().filter(|s| !s.trim().is_empty()) {
                lines.push(format!("Swarm Title: {}", title.trim()));
            }
            if let Some(goal) = ctx.swarm_goal.as_deref().filter(|s| !s.trim().is_empty()) {
                lines.push(format!("Swarm Goal: {}", goal.trim()));
            }
            lines.push(format!("Board Head Seq: {}", ctx.board_head_seq));
            if !ctx.recent_summary_lines.is_empty() {
                lines.push("Recent Scoped Board Context:".to_string());
                for item in &ctx.recent_summary_lines {
                    lines.push(format!("- {}", item.trim()));
                }
            }
        }
        lines.push(
            "Your swarm is led from another computer. Its messages reach you in this chat, and what you answer here goes back to it: do not use the swarm tools for that."
                .to_string(),
        );
        lines.push(
            "When you are finished, begin your last answer with [done] @coordinator. If you are stuck, begin it with [blocked] @coordinator and say what you need. If you tried and could not do it, begin it with [failed] @coordinator and say what you tried and what stands now."
                .to_string(),
        );
        lines.push(String::new());
        let body = if req.initial_prompt.trim().is_empty() {
            req.brief.trim()
        } else {
            req.initial_prompt.trim()
        };
        lines.push(body.to_string());
        lines.join("\n")
    }

    /// Spawn a remote Swarm worker on a paired machine, SSH host, or Cloud VM.
    pub fn spawn_remote_worker(&self, req: &RemoteWorkerSpawnInput) -> Result<RemoteWorkerBinding> {
        let worker_handle = normalize_handle(&req.worker_name);
        if worker_handle.is_empty() {
            bail!("remote worker_name cannot be empty");
        }
        let harness = req.harness.trim();
        if harness.is_empty() {
            bail!("remote worker harness/agent cannot be empty");
        }

        let resolved_target = if req.machine_target.host_id.trim().eq_ignore_ascii_case("auto") {
            self.resolve_auto_target(Some(harness))?
        } else {
            req.machine_target.clone()
        };

        let (target_token, rpc_kind) = Self::classify_remote_target(&resolved_target)?;
        let scoped_prompt = Self::build_scoped_remote_prompt(req);

        let params = json!({
            "swarmId": req.swarm_id,
            "workerName": worker_handle,
            "role": req.role,
            "agent": harness,
            "model": req.model,
            "effort": req.effort,
            "mode": req.permission_mode,
            "workspaceMode": req.workspace_mode,
            "project": req.project,
            "cwd": req.cwd,
            "baseRef": req.base_ref,
            "prompt": scoped_prompt,
        });

        let response = self
            .transport
            .rpc_call(&target_token, rpc_kind.create_method(), params)?;

        let session_id = response["sessionId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                anyhow!(
                    "remote RPC '{}' on '{target_token}' returned no sessionId",
                    rpc_kind.create_method()
                )
            })?
            .to_string();
        let tab_id = response["tabId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                anyhow!(
                    "remote RPC '{}' on '{target_token}' returned no tabId",
                    rpc_kind.create_method()
                )
            })?
            .to_string();
        let worktree_path = response["worktreePath"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let route = RemoteWorkerRoute {
            swarm_id: req.swarm_id.clone(),
            worker_name: worker_handle.clone(),
            machine_target: resolved_target.clone(),
            target_token,
            rpc_kind,
            session_id: session_id.clone(),
            tab_id: tab_id.clone(),
            harness: harness.to_string(),
            model: req.model.clone(),
            effort: req.effort.clone(),
            workspace_mode: req.workspace_mode,
            worktree_path: worktree_path.clone(),
            dispatched_at_ms: (self.clock)(),
        };

        self.routes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert((req.swarm_id.clone(), worker_handle), route);

        Ok(RemoteWorkerBinding {
            session_id,
            tab_id,
            machine_target: resolved_target,
            worktree_path,
        })
    }

    /// Relay a remote worker's completed turn back onto the coordinator's live [`SwarmManager`].
    ///
    /// Detects `[done]`, `[blocked]`, and `@coordinator` markers, posts the worker's output
    /// onto the shared board, updates the worker's turn lifecycle via `on_turn_finished`, and
    /// transitions its visible state to `Done` or `Blocked` when signaled.
    pub fn relay_turn_completion(
        &self,
        swarm_mgr: &SwarmManager,
        swarm_id: &str,
        worker_name: &str,
        output_text: &str,
        outcome: SwarmTurnOutcome,
    ) -> Result<RelayedTurnResult> {
        let handle = normalize_handle(worker_name);
        if handle.is_empty() {
            bail!("worker_name cannot be empty");
        }

        // A failed turn ends the worker. Its error alone is in no message, so the coordinator
        // would wait for a report that never comes. What it had said is kept, but is no report.
        let failed_text = match &outcome {
            SwarmTurnOutcome::Failed(why) => {
                let said = plain_for_board(output_text.trim());
                let gap = if said.is_empty() { "" } else { "\n\n" };
                Some(format!("{said}{gap}{}", failed_turn_report(why)))
            }
            _ => None,
        };
        let trimmed = failed_text.as_deref().unwrap_or(output_text).trim();
        let detected_done = failed_text.is_none() && parse_done_marker(trimmed);
        let detected_blocked = failed_text.is_none() && !detected_done && parse_blocked_marker(trimmed);
        let detected_failed = failed_text.is_none() && !detected_done && !detected_blocked && parse_failed_marker(trimmed);
        let mentions = extract_mentions(trimmed);
        let mentioned_coordinator = mentions.iter().any(|m| m == "coordinator" || m == "all");

        let posted_message = if !trimmed.is_empty() {
            let mut tags = vec![crate::swarm_board::REMOTE_RELAY_TAG.to_string()];
            if detected_done {
                tags.push("done".to_string());
            } else if detected_blocked {
                tags.push("blocked".to_string());
            } else if detected_failed {
                tags.push("failed".to_string());
            }
            let message = swarm_mgr.post_message_with_options(
                swarm_id,
                &handle,
                trimmed.to_string(),
                PostMessageOptions {
                    thread_id: None,
                    reply_to_seq: None,
                    tags,
                    channel: None,
                    is_control: false,
                },
            )?;
            Some(message)
        } else {
            None
        };

        let is_completed = matches!(outcome, SwarmTurnOutcome::Completed);
        let mut member = swarm_mgr.on_turn_finished(swarm_id, &handle, outcome)?;

        if is_completed && member.is_live() {
            if detected_done {
                member = swarm_mgr.update_member_state(swarm_id, &handle, SwarmMemberState::Done)?;
            } else if detected_blocked || detected_failed {
                // Held up either way; its last word says which.
                member =
                    swarm_mgr.update_member_state(swarm_id, &handle, SwarmMemberState::Blocked)?;
            }
        }

        Ok(RelayedTurnResult {
            posted_message,
            member,
            detected_done,
            detected_blocked,
            mentioned_coordinator,
        })
    }

    /// Forward a wake or follow-up prompt to a parked remote worker tab.
    pub fn send_remote_prompt(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
        prompt: String,
        delivery: Option<&str>,
    ) -> Result<()> {
        let (target_token, rpc_kind) = Self::classify_remote_target(target)?;
        let mut params = json!({
            "sessionId": session_id,
            "tabId": tab_id,
            "prompt": prompt,
        });
        if let Some(delivery) = delivery {
            // The chat and the words are in it too: a device refuses an id that comes back with
            // another message.
            let named = serde_json::to_vec(&json!([target_token, session_id, tab_id, delivery, prompt]))?;
            let digest = format!("{:x}", Sha256::digest(named));
            params["requestId"] = json!(format!("fleet-{}", &digest[..48]));
        }
        // An error is passed on; the answer itself says nothing more.
        self.transport.rpc_call(&target_token, rpc_kind.send_method(), params)?;
        Ok(())
    }

    /// Cancel/stop an active turn on a remote worker tab (used on worker `kill`).
    pub fn cancel_remote_turn(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
    ) -> Result<()> {
        let (target_token, rpc_kind) = Self::classify_remote_target(target)?;
        self.transport.rpc_call(
            &target_token,
            rpc_kind.stop_method(),
            json!({
                "sessionId": session_id,
                "tabId": tab_id,
            }),
        )?;
        Ok(())
    }

    /// Query whether a remote worker tab is currently executing a turn.
    ///
    /// Fails closed (`true`) when status cannot be positively confirmed idle,
    /// preventing premature wake delivery or falsely confirmed cancellation.
    pub fn is_remote_busy(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
    ) -> bool {
        matches!(self.remote_tab_state(target, session_id, tab_id), RemoteTabState::Busy | RemoteTabState::Away | RemoteTabState::Asleep)
    }

    /// [`Self::is_remote_busy`], telling why a worker cannot be sent to.
    pub fn remote_tab_state(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
    ) -> RemoteTabState {
        let Ok((target_token, rpc_kind)) = Self::classify_remote_target(target) else {
            return RemoteTabState::Away;
        };
        match self.transport.rpc_call(
            &target_token,
            rpc_kind.status_method(),
            json!({
                "sessionId": session_id,
                "tabId": tab_id,
            }),
        ) {
            Ok(resp) if resp["gone"] == true => RemoteTabState::Gone,
            Ok(resp) if resp["asleep"] == true => RemoteTabState::Asleep,
            Ok(resp) if resp["busy"] == false => RemoteTabState::Free,
            Ok(_) => RemoteTabState::Busy,
            Err(_) => RemoteTabState::Away,
        }
    }

    /// Look up the tracked remote route for `(swarm_id, worker_name)`.
    pub fn get_route(&self, swarm_id: &str, worker_name: &str) -> Option<RemoteWorkerRoute> {
        let handle = normalize_handle(worker_name);
        self.routes
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&(swarm_id.to_string(), handle))
            .cloned()
    }

    /// Remove and return the tracked remote route for `(swarm_id, worker_name)`.
    pub fn remove_route(&self, swarm_id: &str, worker_name: &str) -> Option<RemoteWorkerRoute> {
        let handle = normalize_handle(worker_name);
        self.routes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(swarm_id.to_string(), handle))
    }

    /// List all tracked remote worker routes belonging to `swarm_id`.
    pub fn list_routes(&self, swarm_id: &str) -> Vec<RemoteWorkerRoute> {
        let mut out: Vec<RemoteWorkerRoute> = self
            .routes
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|r| r.swarm_id == swarm_id)
            .cloned()
            .collect();
        out.sort_by(|a, b| a.worker_name.cmp(&b.worker_name));
        out
    }
}

impl crate::swarm_host::SwarmRemoteDispatcher for FleetSwarmRelay {
    fn spawn_remote_worker(
        &self,
        req: &crate::swarm_host::RemoteWorkerSpawnRequest,
    ) -> Result<crate::swarm_host::RemoteWorkerBinding> {
        let input = RemoteWorkerSpawnInput {
            swarm_id: req.swarm_id.clone(),
            worker_name: req.worker_name.clone(),
            role: req.role.clone(),
            harness: req.harness.clone(),
            model: req.model.clone(),
            effort: req.effort.clone(),
            workspace_mode: req.workspace_mode,
            brief: req.brief.clone(),
            initial_prompt: req.initial_prompt.clone(),
            permission_mode: req.permission_mode.clone(),
            machine_target: req.machine_target.clone(),
            project: req.project.clone(),
            cwd: req.cwd.clone(),
            base_ref: req.base_ref.clone(),
            board_context: None,
        };
        let bound = FleetSwarmRelay::spawn_remote_worker(self, &input)?;
        Ok(crate::swarm_host::RemoteWorkerBinding {
            session_id: bound.session_id,
            tab_id: bound.tab_id,
            machine_target: bound.machine_target,
            worktree_path: bound.worktree_path,
        })
    }

    fn send_remote_prompt(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
        prompt: String,
    ) -> Result<()> {
        FleetSwarmRelay::send_remote_prompt(self, target, session_id, tab_id, prompt, None)
    }

    fn send_remote_wake(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
        prompt: String,
        delivery: &str,
    ) -> Result<()> {
        FleetSwarmRelay::send_remote_prompt(self, target, session_id, tab_id, prompt, Some(delivery))
    }

    fn remote_tab_state(&self, target: &SwarmMachineTarget, session_id: &str, tab_id: &str) -> RemoteTabState {
        FleetSwarmRelay::remote_tab_state(self, target, session_id, tab_id)
    }

    fn cancel_remote_turn(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
    ) -> Result<()> {
        FleetSwarmRelay::cancel_remote_turn(self, target, session_id, tab_id)
    }

    fn is_remote_busy(&self, target: &SwarmMachineTarget, session_id: &str, tab_id: &str) -> bool {
        FleetSwarmRelay::is_remote_busy(self, target, session_id, tab_id)
    }

    fn configure_remote_tab(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<()> {
        let (target_token, _) = Self::classify_remote_target(target)?;
        self.transport.rpc_call(
            &target_token,
            "session.configure",
            json!({
                "sessionId": session_id,
                "tabId": tab_id,
                "model": model,
                "effort": effort,
            }),
        )?;
        Ok(())
    }

    fn resolve_auto_target(&self, required_agent: Option<&str>) -> Result<SwarmMachineTarget> {
        FleetSwarmRelay::resolve_auto_target(self, required_agent)
    }
}
