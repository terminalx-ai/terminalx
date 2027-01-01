use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};
use serde_json::{json, Value};

use crate::fleet::handoff::{
    apply_transfer_payload_to_path, DestinationSessionLaunchRequest,
    DestinationSessionLaunchResult, DeviceHandoffRequest, FenceState, HandoffApplyOutcome,
    HandoffArtifactPaths, HandoffContextMode, HandoffDestinationDriver, HandoffStatus,
    HandoffTransferPayload, ResolvedHandoffTarget, SessionAlreadyFenced, SessionFenceRegistry,
    SessionHandoffEngine,
};
use crate::fleet::placement::{
    apply_lifecycle_resources, choose_best_fleet_host, local_candidate_from_resources,
    FleetHostCandidate, FleetHostKind, FleetRouteKind, TELEMETRY_STALE_AFTER_MS,
};
use crate::fleet::swarm_relay::{
    FleetSwarmRelay, InMemoryMultiHostTransport, ProductionHostRpcTransport, RemoteBoardContext,
    RemoteHostRpcTransport, RemoteRpcTargetKind, RemoteWorkerSpawnInput,
};
use crate::swarm_board::{
    SwarmMachineKind, SwarmMachineTarget, SwarmManager, SwarmMemberState, SwarmTurnOutcome,
    SwarmWorkspaceMode,
};
use crate::transfer::compute_working_tree_fingerprint;
use crate::transfer::session_artifacts::REDACTED_SECRET_MARKER;

const GIB: u64 = 1024 * 1024 * 1024;
const FIXED_NOW_MS: u64 = 1_750_000_000_000;

fn run_git(cwd: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .args(args);
    for var in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_QUARANTINE_PATH",
    ] {
        cmd.env_remove(var);
    }
    let out = cmd.output().expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_test_git_repo(dir: &Path) {
    fs::create_dir_all(dir).expect("create repo dir");
    run_git(dir, &["init", "-b", "main"]);
    run_git(dir, &["config", "user.name", "TerminalX Test"]);
    run_git(dir, &["config", "user.email", "test@terminalx.ai"]);
    fs::create_dir_all(dir.join("src")).expect("create src dir");
    fs::write(dir.join("README.md"), "# Fleet Demo\n").expect("write README");
    fs::write(dir.join("src/app.rs"), "pub fn version() -> u32 { 1 }\n").expect("write app.rs");
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "initial commit"]);
}

/// Three independent simulated host runtimes backed by real temp git repos:
/// - Host A: Local macOS/desktop coordinator
/// - Host B: Paired Linux workstation (`machine:linux-box`)
/// - Host C: Cloud VM (`cloud:acme:ws-gpu`)
struct ThreeHostTestbed {
    _temp_dir: tempfile::TempDir,
    host_a_repo: PathBuf,
    host_b_root: PathBuf,
    host_c_root: PathBuf,
    swarms_root: PathBuf,
    transport: Arc<InMemoryMultiHostTransport>,
    relay: Arc<FleetSwarmRelay>,
    stopped_sources: Arc<Mutex<Vec<(String, String)>>>,
}

impl ThreeHostTestbed {
    fn new() -> Self {
        let temp_dir = tempfile::Builder::new()
            .prefix("tx-fleet-3host-")
            .tempdir()
            .expect("create 3-host tempdir");
        let host_a_repo = temp_dir.path().join("host-a-local").join("demo-app");
        let host_b_root = temp_dir.path().join("host-b-linux");
        let host_c_root = temp_dir.path().join("host-c-cloud");
        let swarms_root = temp_dir.path().join("host-a-swarms");

        init_test_git_repo(&host_a_repo);
        fs::create_dir_all(&host_b_root).expect("create host-b root");
        fs::create_dir_all(&host_c_root).expect("create host-c root");
        fs::create_dir_all(&swarms_root).expect("create swarms root");

        let transport = Arc::new(InMemoryMultiHostTransport::new());

        // Host A: local macOS/desktop (8 cores, 16 GiB free, 40% busy)
        transport.register_host(
            FleetHostCandidate {
                host_id: "local".to_string(),
                target_token: "local".to_string(),
                kind: FleetHostKind::Local,
                label: "Local MacBook".to_string(),
                online: true,
                route: FleetRouteKind::Loopback,
                cores: 8,
                cpu_usage: Some(0.40),
                mem_total_bytes: 32 * GIB,
                mem_available_bytes: 16 * GIB,
                active_turns: 1,
                available_agents: vec![
                    "claude".to_string(),
                    "antigravity".to_string(),
                    "codex".to_string(),
                ],
                observed_at_ms: Some(FIXED_NOW_MS - 1_000),
                weight: 1.0,
            },
            host_a_repo.clone(),
        );

        // Host B: paired Linux box on LAN (16 cores, 48 GiB free, 15% busy)
        transport.register_host(
            FleetHostCandidate {
                host_id: "linux-box".to_string(),
                target_token: "machine:linux-box".to_string(),
                kind: FleetHostKind::Machine,
                label: "Paired Linux Box".to_string(),
                online: true,
                route: FleetRouteKind::Lan,
                cores: 16,
                cpu_usage: Some(0.15),
                mem_total_bytes: 64 * GIB,
                mem_available_bytes: 48 * GIB,
                active_turns: 0,
                available_agents: vec!["claude".to_string(), "antigravity".to_string()],
                observed_at_ms: Some(FIXED_NOW_MS - 2_000),
                weight: 1.0,
            },
            host_b_root.clone(),
        );

        // Host C: Cloud VM on Tailnet (24 cores, 96 GiB free, 20% busy)
        transport.register_host(
            FleetHostCandidate {
                host_id: "acme:ws-gpu".to_string(),
                target_token: "cloud:acme:ws-gpu".to_string(),
                kind: FleetHostKind::CloudVm,
                label: "Cloud VM GPU".to_string(),
                online: true,
                route: FleetRouteKind::Tailnet,
                cores: 24,
                cpu_usage: Some(0.20),
                mem_total_bytes: 128 * GIB,
                mem_available_bytes: 96 * GIB,
                active_turns: 0,
                available_agents: vec!["codex".to_string(), "antigravity".to_string()],
                observed_at_ms: Some(FIXED_NOW_MS - 3_000),
                weight: 1.0,
            },
            host_c_root.clone(),
        );

        let relay = Arc::new(FleetSwarmRelay::with_clock(
            transport.clone(),
            Arc::new(|| FIXED_NOW_MS),
        ));

        Self {
            _temp_dir: temp_dir,
            host_a_repo,
            host_b_root,
            host_c_root,
            swarms_root,
            transport,
            relay,
            stopped_sources: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn handoff_driver(&self) -> SimulatedMultiHostHandoffDriver {
        SimulatedMultiHostHandoffDriver {
            transport: self.transport.clone(),
            relay: self.relay.clone(),
            stopped_sources: self.stopped_sources.clone(),
        }
    }
}

struct SimulatedMultiHostHandoffDriver {
    transport: Arc<InMemoryMultiHostTransport>,
    relay: Arc<FleetSwarmRelay>,
    stopped_sources: Arc<Mutex<Vec<(String, String)>>>,
}

impl HandoffDestinationDriver for SimulatedMultiHostHandoffDriver {
    fn resolve_target(
        &self,
        target_token: &str,
        required_agent: Option<&str>,
        destination_parent_override: Option<&str>,
        target_project_path_override: Option<&str>,
    ) -> Result<ResolvedHandoffTarget> {
        let resolved_token = if target_token.eq_ignore_ascii_case("auto") {
            let preview = self.relay.preview_placement(required_agent)?;
            preview
                .recommended_target
                .ok_or_else(|| anyhow!("{}", preview.explanation))?
        } else {
            target_token.to_string()
        };

        let candidates = self.transport.list_host_candidates()?;
        let candidate = candidates
            .into_iter()
            .find(|c| c.target_token == resolved_token || c.host_id == resolved_token)
            .ok_or_else(|| anyhow!("unknown handoff target '{resolved_token}'"))?;

        let default_parent = self
            .transport
            .host_workspace_root(&candidate.target_token)
            .ok_or_else(|| anyhow!("missing workspace root for '{}'", candidate.target_token))?;
        let destination_parent = destination_parent_override
            .map(PathBuf::from)
            .unwrap_or(default_parent);
        let existing_target_path = target_project_path_override.map(PathBuf::from);

        Ok(ResolvedHandoffTarget {
            target_token: candidate.target_token,
            host_id: candidate.host_id,
            destination_parent,
            existing_target_path,
        })
    }

    fn stop_source_turn(&self, session_id: &str, tab_id: &str) -> Result<()> {
        self.stopped_sources
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((session_id.to_string(), tab_id.to_string()));
        Ok(())
    }

    fn apply_workspace_and_artifacts(
        &self,
        payload: &HandoffTransferPayload,
    ) -> Result<HandoffApplyOutcome> {
        apply_transfer_payload_to_path(payload, None)
    }

    fn launch_destination_session(
        &self,
        req: &DestinationSessionLaunchRequest,
    ) -> Result<DestinationSessionLaunchResult> {
        let method = if req.target_token.starts_with("cloud:")
            || req.target_token.starts_with("cloud-vm:")
        {
            "cloud.sessions.create"
        } else {
            "machine.sessions.create"
        };
        let resp = self.transport.rpc_call(
            &req.target_token,
            method,
            json!({
                "agent": req.agent.as_deref().unwrap_or("claude"),
                "model": req.model.as_deref().unwrap_or_default(),
                "effort": req.effort,
                "cwd": req.worktree_path,
                "prompt": req.continuation_prompt,
            }),
        )?;
        Ok(DestinationSessionLaunchResult {
            session_id: resp["sessionId"]
                .as_str()
                .ok_or_else(|| anyhow!("missing sessionId"))?
                .to_string(),
            tab_id: resp["tabId"]
                .as_str()
                .ok_or_else(|| anyhow!("missing tabId"))?
                .to_string(),
        })
    }
}

#[test]
fn heterogeneous_multi_agent_cross_device_swarm_end_to_end() {
    let bed = ThreeHostTestbed::new();
    let swarm_mgr = SwarmManager::with_root(bed.swarms_root.clone()).expect("open SwarmManager");

    // Coordinator runs Claude on Host A (local macOS/desktop).
    let snap = swarm_mgr
        .register_or_get_coordinator(
            "coord-sess-a",
            "coord-tab-a",
            bed.host_a_repo.to_string_lossy().into_owned(),
            "Phase 4 Cross-Device Fleet",
            "Coordinate heterogeneous agents across local, paired Linux, and Cloud VM",
            Some("claude-opus-4-6".to_string()),
        )
        .expect("register coordinator");
    let swarm_id = snap.swarm_id.clone();

    // Park coordinator so incoming remote @coordinator reports enqueue wakes.
    swarm_mgr
        .park(&swarm_id, "coordinator", 0, crate::swarm_board::SwarmWakeMode::Mentions)
        .expect("park coordinator");

    // Add 3 heterogeneous workers onto Host A's shared Swarm board:
    // 1. `neon-worker`: antigravity Neon placed dynamically via "auto"
    // 2. `sonnet-linux`: claude Sonnet on Host B (`machine:linux-box`)
    // 3. `astra-cloud`: codex Astra on Host C (`cloud:acme:ws-gpu`)
    let target_b = SwarmMachineTarget {
        kind: SwarmMachineKind::Ssh,
        host_id: "machine:linux-box".to_string(),
        label: Some("Paired Linux Box".to_string()),
    };
    let target_c = SwarmMachineTarget {
        kind: SwarmMachineKind::CloudVm,
        host_id: "cloud:acme:ws-gpu".to_string(),
        label: Some("Cloud VM GPU".to_string()),
    };

    // Slightly load Host C so Host B (LAN, 16 cores, 48 GiB free) wins "auto" for `antigravity`,
    // demonstrating live load-aware auto target selection.
    bed.transport
        .update_host("cloud:acme:ws-gpu", |h| {
            h.cpu_usage = Some(0.80);
            h.active_turns = 4;
        })
        .expect("adjust host C load");

    let resolved_neon_target = bed
        .relay
        .resolve_auto_target(Some("antigravity"))
        .expect("auto target for antigravity");
    assert_eq!(resolved_neon_target.kind, SwarmMachineKind::Machine);
    assert_eq!(resolved_neon_target.host_id, "linux-box");

    // Restore Host C to healthy idle before spawning Codex Astra there.
    bed.transport
        .update_host("cloud:acme:ws-gpu", |h| {
            h.cpu_usage = Some(0.20);
            h.active_turns = 0;
        })
        .expect("restore host C load");

    swarm_mgr
        .add_worker_with_options(
            &swarm_id,
            "neon-worker",
            "Antigravity Neon Engineer",
            "gemini-4-neon",
            SwarmWorkspaceMode::Share,
            "Implement placement scorer and telemetry bridge",
            Some(resolved_neon_target.clone()),
            Some("fleet/placement.rs".to_string()),
            None,
        )
        .expect("add neon-worker");
    swarm_mgr
        .add_worker_with_options(
            &swarm_id,
            "sonnet-linux",
            "Claude Sonnet Engineer",
            "claude-sonnet-4-6",
            SwarmWorkspaceMode::Branch,
            "Implement swarm relay bridge on Linux host",
            Some(target_b.clone()),
            Some("fleet/swarm_relay.rs".to_string()),
            None,
        )
        .expect("add sonnet-linux");
    swarm_mgr
        .add_worker_with_options(
            &swarm_id,
            "astra-cloud",
            "Codex Astra Engineer",
            "gpt-5.4-codex",
            SwarmWorkspaceMode::Branch,
            "Run heavy multi-host handoff and build verification on Cloud VM",
            Some(target_c.clone()),
            Some("fleet/handoff.rs".to_string()),
            None,
        )
        .expect("add astra-cloud");

    let board_ctx = RemoteBoardContext {
        swarm_title: Some("Phase 4 Cross-Device Fleet".to_string()),
        swarm_goal: Some("Coordinate heterogeneous agents across devices".to_string()),
        board_head_seq: 3,
        recent_summary_lines: vec![
            "@coordinator initialized 3-host fleet swarm".to_string(),
        ],
    };

    // Spawn worker 1 (`antigravity` Neon on Host B via resolved target).
    let neon_binding = bed
        .relay
        .spawn_remote_worker(&RemoteWorkerSpawnInput {
            swarm_id: swarm_id.clone(),
            worker_name: "neon-worker".to_string(),
            role: "Antigravity Neon Engineer".to_string(),
            harness: "antigravity".to_string(),
            model: "gemini-4-neon".to_string(),
            effort: Some("medium".to_string()),
            workspace_mode: SwarmWorkspaceMode::Share,
            brief: "Implement placement scorer".to_string(),
            initial_prompt: "Build placement.rs and verify score invariants.".to_string(),
            permission_mode: None,
            machine_target: resolved_neon_target.clone(),
            project: Some("terminalx".to_string()),
            cwd: None,
            base_ref: None,
            board_context: Some(board_ctx.clone()),
        })
        .expect("spawn neon-worker");

    // Spawn worker 2 (`claude` Sonnet on Host B via machine.sessions.create).
    let sonnet_binding = bed
        .relay
        .spawn_remote_worker(&RemoteWorkerSpawnInput {
            swarm_id: swarm_id.clone(),
            worker_name: "sonnet-linux".to_string(),
            role: "Claude Sonnet Engineer".to_string(),
            harness: "claude".to_string(),
            model: "claude-sonnet-4-6".to_string(),
            effort: Some("high".to_string()),
            workspace_mode: SwarmWorkspaceMode::Branch,
            brief: "Implement swarm relay bridge".to_string(),
            initial_prompt: "Build swarm_relay.rs with machine.* and cloud.* RPCs.".to_string(),
            permission_mode: None,
            machine_target: target_b.clone(),
            project: Some("terminalx".to_string()),
            cwd: None,
            base_ref: Some("origin/main".to_string()),
            board_context: Some(board_ctx.clone()),
        })
        .expect("spawn sonnet-linux");

    // Spawn worker 3 (`codex` Astra on Host C via cloud.sessions.create).
    let astra_binding = bed
        .relay
        .spawn_remote_worker(&RemoteWorkerSpawnInput {
            swarm_id: swarm_id.clone(),
            worker_name: "astra-cloud".to_string(),
            role: "Codex Astra Engineer".to_string(),
            harness: "codex".to_string(),
            model: "gpt-5.4-codex".to_string(),
            effort: Some("xhigh".to_string()),
            workspace_mode: SwarmWorkspaceMode::Branch,
            brief: "Verify handoff on Cloud VM".to_string(),
            initial_prompt: "Execute cross-device transfer and anti-clobber suite.".to_string(),
            permission_mode: None,
            machine_target: target_c.clone(),
            project: Some("terminalx".to_string()),
            cwd: None,
            base_ref: Some("origin/main".to_string()),
            board_context: Some(board_ctx),
        })
        .expect("spawn astra-cloud");

    // Verify tracked routes and RPC transport method namespaces.
    assert_eq!(bed.relay.list_routes(&swarm_id).len(), 3);
    assert_eq!(
        bed.relay.get_route(&swarm_id, "sonnet-linux").unwrap().rpc_kind,
        RemoteRpcTargetKind::PairedMachine
    );
    assert_eq!(
        bed.relay.get_route(&swarm_id, "astra-cloud").unwrap().rpc_kind,
        RemoteRpcTargetKind::CloudVm
    );

    // Verify scoped board context injection + agent/model/effort on simulated remote tabs.
    let sonnet_tab = bed
        .transport
        .get_tab("machine:linux-box", &sonnet_binding.session_id, &sonnet_binding.tab_id)
        .expect("sonnet tab exists");
    assert_eq!(sonnet_tab.harness, "claude");
    assert_eq!(sonnet_tab.model, "claude-sonnet-4-6");
    assert_eq!(sonnet_tab.effort.as_deref(), Some("high"));
    assert_eq!(sonnet_tab.workspace_mode, SwarmWorkspaceMode::Branch);
    assert!(sonnet_tab.prompts[0].contains("[Remote Swarm Context]"));
    assert!(sonnet_tab.prompts[0].contains("led from another computer") && sonnet_tab.prompts[0].contains("do not use the swarm tools"));
    assert!(sonnet_tab.prompts[0].contains("coordinator=@coordinator"));
    assert!(sonnet_tab.prompts[0].contains("Board Head Seq: 3"));
    assert!(sonnet_tab.prompts[0].contains("[done]"));

    let astra_tab = bed
        .transport
        .get_tab("cloud:acme:ws-gpu", &astra_binding.session_id, &astra_binding.tab_id)
        .expect("astra tab exists");
    assert_eq!(astra_tab.harness, "codex");
    assert_eq!(astra_tab.model, "gpt-5.4-codex");
    assert_eq!(astra_tab.effort.as_deref(), Some("xhigh"));
    assert!(astra_tab.prompts[0].contains("Recent Scoped Board Context:"));

    // Verify RPC call methods: paired machine used `machine.sessions.create`, Cloud VM used `cloud.sessions.create`.
    let rpcs = bed.transport.recorded_rpcs();
    assert_eq!(
        rpcs.iter()
            .filter(|r| r.method == "machine.sessions.create")
            .count(),
        2
    );
    assert_eq!(
        rpcs.iter()
            .filter(|r| r.method == "cloud.sessions.create")
            .count(),
        1
    );

    // Relay remote turn completion with `[done]` + `@coordinator` from `sonnet-linux`.
    bed.transport
        .set_tab_busy(
            "machine:linux-box",
            &sonnet_binding.session_id,
            &sonnet_binding.tab_id,
            false,
        )
        .expect("mark sonnet idle");
    let done_relay = bed
        .relay
        .relay_turn_completion(
            &swarm_mgr,
            &swarm_id,
            "sonnet-linux",
            "[done] @coordinator Swarm relay bridge implemented and verified.",
            SwarmTurnOutcome::Completed,
        )
        .expect("relay done completion");
    assert!(done_relay.detected_done);
    assert!(!done_relay.detected_blocked);
    assert!(done_relay.mentioned_coordinator);
    assert_eq!(done_relay.member.state, SwarmMemberState::Done);
    let done_msg = done_relay.posted_message.expect("done message posted");
    assert!(done_msg.is_done);
    assert!(done_msg.tags.contains(&"remote-relay".to_string()));
    assert!(done_msg.tags.contains(&"done".to_string()));

    // Coordinator should now have a queued wake from `@coordinator` mention!
    let coord_wake = swarm_mgr.take_wake_if(&swarm_id, |m| m.name == "coordinator");
    assert!(coord_wake.is_some());

    // Relay `[blocked]` turn completion from `astra-cloud`.
    bed.transport
        .set_tab_busy(
            "cloud:acme:ws-gpu",
            &astra_binding.session_id,
            &astra_binding.tab_id,
            false,
        )
        .expect("mark astra idle");

    // One that could not do it is held up as well, and its message says so.
    let failed_relay = bed
        .relay
        .relay_turn_completion(
            &swarm_mgr,
            &swarm_id,
            "astra-cloud",
            "[failed] @coordinator The library has no such call.",
            SwarmTurnOutcome::Completed,
        )
        .expect("relay failed completion");
    assert!(!failed_relay.detected_done && !failed_relay.detected_blocked);
    assert!(failed_relay.mentioned_coordinator);
    assert_eq!(failed_relay.member.state, SwarmMemberState::Blocked);
    let failed_msg = failed_relay.posted_message.expect("failed message posted");
    assert!(!failed_msg.is_done);
    assert!(failed_msg.tags.contains(&"failed".to_string()));

    let blocked_relay = bed
        .relay
        .relay_turn_completion(
            &swarm_mgr,
            &swarm_id,
            "astra-cloud",
            "[blocked] @coordinator Need confirmation on forceOverwrite behavior.",
            SwarmTurnOutcome::Completed,
        )
        .expect("relay blocked completion");
    assert!(!blocked_relay.detected_done);
    assert!(blocked_relay.detected_blocked);
    assert!(blocked_relay.mentioned_coordinator);
    assert_eq!(blocked_relay.member.state, SwarmMemberState::Blocked);

    // Wake forwarding to parked remote worker on Cloud VM (`cloud.send`).
    assert!(!bed.relay.is_remote_busy(
        &target_c,
        &astra_binding.session_id,
        &astra_binding.tab_id,
    ));
    bed.relay
        .send_remote_prompt(
            &target_c,
            &astra_binding.session_id,
            &astra_binding.tab_id,
            "Swarm wake: require matching expectedTargetFingerprint even with forceOverwrite.".to_string(),
            None,
        )
        .expect("forward wake prompt to cloud worker");
    assert!(bed.relay.is_remote_busy(
        &target_c,
        &astra_binding.session_id,
        &astra_binding.tab_id,
    ));
    let astra_after_wake = bed
        .transport
        .get_tab("cloud:acme:ws-gpu", &astra_binding.session_id, &astra_binding.tab_id)
        .expect("astra tab after wake");
    assert_eq!(astra_after_wake.prompts.len(), 2);
    assert!(astra_after_wake.prompts[1].contains("expectedTargetFingerprint"));

    // Remote kill cancellation (`machine.stop` and `cloud.stop`).
    assert!(bed.relay.is_remote_busy(
        &resolved_neon_target,
        &neon_binding.session_id,
        &neon_binding.tab_id,
    ));
    bed.relay
        .cancel_remote_turn(
            &resolved_neon_target,
            &neon_binding.session_id,
            &neon_binding.tab_id,
        )
        .expect("cancel neon-worker on linux box");
    assert!(!bed.relay.is_remote_busy(
        &resolved_neon_target,
        &neon_binding.session_id,
        &neon_binding.tab_id,
    ));

    bed.relay
        .cancel_remote_turn(
            &target_c,
            &astra_binding.session_id,
            &astra_binding.tab_id,
        )
        .expect("cancel astra-cloud on cloud vm");
    assert!(!bed.relay.is_remote_busy(
        &target_c,
        &astra_binding.session_id,
        &astra_binding.tab_id,
    ));

    let final_rpcs = bed.transport.recorded_rpcs();
    assert!(final_rpcs.iter().any(|r| r.method == "cloud.send"));
    assert!(final_rpcs.iter().any(|r| r.method == "machine.stop"));
    assert!(final_rpcs.iter().any(|r| r.method == "cloud.stop"));
}

#[test]
fn auto_takes_this_computer_and_says_nothing_of_a_load_it_does_not_know() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let agents = || vec!["claude".to_string()];
    let mut this = local_candidate_from_resources(tmp.path(), "This computer", 0, agents());
    // How busy the computer that runs this test is at the moment is not the point.
    this.cpu_usage = None;
    let now = this.observed_at_ms.expect("read just now");
    let preview = choose_best_fleet_host(&[this.clone()], now, Some("claude"));
    assert_eq!(preview.recommended_target.as_deref(), Some("local"), "{}", preview.explanation);
    // A person reads this line.
    assert!(preview.explanation.contains("GB memory free") && !preview.explanation.contains("score"), "{}", preview.explanation);

    // The first reading has no load yet. That is not 0%.
    let mut fresh = this.clone();
    apply_lifecycle_resources(&mut fresh, &json!({ "v": 1, "cpu": { "cores": 8, "usage": null }, "observedAt": now }));
    let shown = serde_json::to_value(choose_best_fleet_host(&[fresh], now, Some("claude"))).unwrap();
    assert_eq!(shown["candidates"][0]["cpuUsage"], Value::Null);
    assert_eq!(shown["candidates"][0]["eligible"], true);
    assert!(!shown["explanation"].as_str().unwrap().contains("CPU"), "{shown}");

    // Where the memory cannot be read, this computer comes last, but it is taken when it is the only one.
    let mut unknown = this.clone();
    (unknown.mem_total_bytes, unknown.mem_available_bytes) = (0, 0);
    let mut far = this;
    (far.host_id, far.target_token, far.kind, far.route) = ("far".into(), "machine:far".into(), FleetHostKind::Machine, FleetRouteKind::Relay);
    let both = choose_best_fleet_host(&[unknown.clone(), far.clone()], now, Some("claude"));
    assert_eq!(both.recommended_target.as_deref(), Some("machine:far"), "{}", both.explanation);
    let alone = choose_best_fleet_host(&[unknown], now, Some("claude"));
    assert_eq!(alone.recommended_target.as_deref(), Some("local"), "{}", alone.explanation);
    // Another device that does not say it is still refused.
    (far.mem_total_bytes, far.mem_available_bytes) = (0, 0);
    assert_eq!(choose_best_fleet_host(&[far], now, Some("claude")).recommended_target, None);
}

#[test]
fn auto_load_balanced_placement_scoring_rejections_and_route_tie_breaking() {
    let make_host = |id: &str, token: &str, kind: FleetHostKind, route: FleetRouteKind| {
        FleetHostCandidate {
            host_id: id.to_string(),
            target_token: token.to_string(),
            kind,
            label: id.to_string(),
            online: true,
            route,
            cores: 8,
            cpu_usage: Some(0.25),
            mem_total_bytes: 32 * GIB,
            mem_available_bytes: 16 * GIB,
            active_turns: 0,
            available_agents: vec!["claude".to_string(), "codex".to_string()],
            observed_at_ms: Some(FIXED_NOW_MS - 5_000),
            weight: 1.0,
        }
    };

    // 1. Optimal healthy host wins while rejecting offline, stale, CPU-overloaded, RAM-exhausted, and missing-agent hosts.
    let mut offline = make_host("offline-big", "machine:offline-big", FleetHostKind::Machine, FleetRouteKind::Lan);
    offline.cores = 64;
    offline.online = false;

    let mut stale = make_host("stale-big", "machine:stale-big", FleetHostKind::Machine, FleetRouteKind::Lan);
    stale.cores = 64;
    stale.observed_at_ms = Some(FIXED_NOW_MS - TELEMETRY_STALE_AFTER_MS - 1);

    let mut cpu_hot = make_host("cpu-hot", "machine:cpu-hot", FleetHostKind::Machine, FleetRouteKind::Lan);
    cpu_hot.cores = 64;
    cpu_hot.cpu_usage = Some(0.95);

    let mut ram_full = make_host("ram-full", "machine:ram-full", FleetHostKind::Machine, FleetRouteKind::Lan);
    ram_full.cores = 64;
    ram_full.mem_total_bytes = 100 * GIB;
    ram_full.mem_available_bytes = 5 * GIB; // exactly 5% -> rejected (<= 0.05)

    let mut missing_agent = make_host("no-codex", "machine:no-codex", FleetHostKind::Machine, FleetRouteKind::Lan);
    missing_agent.cores = 64;
    missing_agent.available_agents = vec!["claude".to_string()];

    let mut healthy_busy = make_host("local", "local", FleetHostKind::Local, FleetRouteKind::Loopback);
    healthy_busy.active_turns = 4; // divisor = 2.0

    let mut healthy_best = make_host("gpu-box", "machine:gpu-box", FleetHostKind::Machine, FleetRouteKind::Lan);
    healthy_best.cores = 16;
    healthy_best.cpu_usage = Some(0.20);
    healthy_best.mem_total_bytes = 64 * GIB;
    healthy_best.mem_available_bytes = 32 * GIB;
    healthy_best.active_turns = 1; // divisor = 1.25
    healthy_best.weight = 1.5;

    let preview = choose_best_fleet_host(
        &[
            offline,
            stale,
            cpu_hot,
            ram_full,
            missing_agent,
            healthy_busy,
            healthy_best.clone(),
        ],
        FIXED_NOW_MS,
        Some("CODEX"), // case-insensitive agent matching
    );

    assert_eq!(preview.recommended_host_id.as_deref(), Some("gpu-box"));
    assert_eq!(preview.recommended_target.as_deref(), Some("machine:gpu-box"));
    assert_eq!(preview.computed_at_ms, FIXED_NOW_MS);

    // Check exact score formula for winner:
    // 1.5 * 16 * (1.0 - 0.20) * 32.0 * 1.25 / (1.0 + 1 * 0.25) = 614.4
    let expected_score = 1.5 * 16.0 * 0.80 * 32.0 * 1.25 / 1.25;
    let actual_score = preview.candidates[0].score.expect("winner has score");
    assert!((actual_score - expected_score).abs() < 1e-6);

    // Exactly 2 eligible candidates, 5 rejected with explicit reasons.
    let eligible_count = preview.candidates.iter().filter(|c| c.eligible).count();
    assert_eq!(eligible_count, 2);
    for rejected in preview.candidates.iter().filter(|c| !c.eligible) {
        assert!(rejected.rejection_reason.is_some());
        assert!(rejected.score.is_none());
    }

    // 2. Route preference ordering (`loopback > lan > tailnet > ssh-tunnel > relay`) on equal specs.
    let routes_reversed = vec![
        make_host("h-relay", "cloud:org:relay", FleetHostKind::CloudVm, FleetRouteKind::Relay),
        make_host("h-ssh", "ssh:box", FleetHostKind::Ssh, FleetRouteKind::SshTunnel),
        make_host("h-tailnet", "machine:tail", FleetHostKind::Machine, FleetRouteKind::Tailnet),
        make_host("h-lan", "machine:lan", FleetHostKind::Machine, FleetRouteKind::Lan),
        make_host("h-local", "local", FleetHostKind::Local, FleetRouteKind::Loopback),
    ];
    let route_preview = choose_best_fleet_host(&routes_reversed, FIXED_NOW_MS, None);
    let ordered_ids: Vec<&str> = route_preview
        .candidates
        .iter()
        .map(|c| c.candidate.host_id.as_str())
        .collect();
    assert_eq!(
        ordered_ids,
        vec!["h-local", "h-lan", "h-tailnet", "h-ssh", "h-relay"]
    );

    // 3. Exact-score tie-breaking: engineer identical numeric scores across routes -> route rank wins,
    // and identical route + score -> host_id lexicographical order wins.
    let mut tie_relay = make_host("a-relay", "cloud:org:a", FleetHostKind::CloudVm, FleetRouteKind::Relay);
    tie_relay.weight = FleetRouteKind::Lan.preference_bonus() / FleetRouteKind::Relay.preference_bonus();
    let tie_lan_b = make_host("b-lan", "machine:b", FleetHostKind::Machine, FleetRouteKind::Lan);
    let tie_lan_a = make_host("a-lan", "machine:a", FleetHostKind::Machine, FleetRouteKind::Lan);
    let tie_preview = choose_best_fleet_host(&[tie_relay, tie_lan_b, tie_lan_a], FIXED_NOW_MS, None);
    let tie_ids: Vec<&str> = tie_preview
        .candidates
        .iter()
        .map(|c| c.candidate.host_id.as_str())
        .collect();
    assert_eq!(tie_ids, vec!["a-lan", "b-lan", "a-relay"]);

    // 4. Local host helper + `lifecycle.resources` parsing + camelCase JSON contract check.
    let tmp = tempfile::tempdir().expect("tempdir");
    let mut local_cand = local_candidate_from_resources(
        tmp.path(),
        "This Computer",
        0,
        vec!["claude".to_string()],
    );
    assert_eq!(local_cand.host_id, "local");
    assert_eq!(local_cand.target_token, "local");
    assert_eq!(local_cand.kind, FleetHostKind::Local);
    assert_eq!(local_cand.route, FleetRouteKind::Loopback);
    assert!(local_cand.cores >= 1);
    assert!(local_cand.observed_at_ms.unwrap_or(0) > 0);

    // Verify `apply_lifecycle_resources` consumes standard `cloud_resources::observe` JSON.
    let sample_resources = json!({
        "v": 1,
        "cpu": { "cores": 12, "usage": 0.35 },
        "memory": { "totalBytes": 32 * GIB, "availableBytes": 20 * GIB },
        "observedAt": FIXED_NOW_MS
    });
    apply_lifecycle_resources(&mut local_cand, &sample_resources);
    assert_eq!(local_cand.cores, 12);
    assert!((local_cand.cpu_usage.unwrap() - 0.35).abs() < 1e-9);
    assert_eq!(local_cand.mem_available_bytes, 20 * GIB);
    assert_eq!(local_cand.observed_at_ms, Some(FIXED_NOW_MS));

    let local_preview = choose_best_fleet_host(&[local_cand], FIXED_NOW_MS, Some("claude"));
    let serialized: Value = serde_json::to_value(&local_preview).expect("serialize preview");
    assert_eq!(serialized["recommendedTarget"], "local");
    assert_eq!(serialized["recommendedHostId"], "local");
    assert_eq!(serialized["computedAtMs"], FIXED_NOW_MS);
    assert_eq!(serialized["candidates"][0]["hostId"], "local");
    assert_eq!(serialized["candidates"][0]["targetToken"], "local");
    assert_eq!(serialized["candidates"][0]["kind"], "local");
    assert_eq!(serialized["candidates"][0]["route"], "loopback");
    assert_eq!(serialized["candidates"][0]["eligible"], true);

    // Verify ProductionHostRpcTransport enumerates local candidate and reports clear error without remote hook.
    let prod = ProductionHostRpcTransport::new(
        tmp.path().to_path_buf(),
        "Desktop",
        vec!["claude".to_string()],
    );
    let prod_candidates = prod.list_host_candidates().expect("prod list");
    assert_eq!(prod_candidates.len(), 1);
    assert!(prod.host_resources("local").is_ok());
    assert!(prod.rpc_call("machine:box-1", "machine.send", json!({})).is_err());
}

#[test]
fn live_cross_device_handoff_with_uncommitted_changes_scrubbed_artifacts_and_fencing() {
    let bed = ThreeHostTestbed::new();
    let fences = Arc::new(SessionFenceRegistry::new());
    let engine = SessionHandoffEngine::with_clock(fences.clone(), Arc::new(|| FIXED_NOW_MS));
    let driver = bed.handoff_driver();

    // Create uncommitted tracked modification + untracked WIP file in Host A's real git repo.
    fs::write(
        bed.host_a_repo.join("src/app.rs"),
        "pub fn version() -> u32 { 2 }\npub fn handed_off() -> bool { true }\n",
    )
    .expect("edit tracked file");
    fs::create_dir_all(bed.host_a_repo.join("notes")).expect("create notes dir");
    fs::write(
        bed.host_a_repo.join("notes/wip.md"),
        "Finish cross-device handoff verification\n",
    )
    .expect("write untracked file");

    // Prepare session artifacts containing synthetic credentials that MUST be scrubbed.
    let artifact_src_dir = bed._temp_dir.path().join("source-artifacts");
    fs::create_dir_all(&artifact_src_dir).expect("create artifact source dir");
    let synth_ant = ["sk-ant-", "test0123456789abcdefghij"].concat();
    let synth_gh = ["ghp_", "0123456789abcdefghij0123456789"].concat();
    let synth_env = ["API_KEY=", "supertestvalue987654321"].concat();

    let transcript_path = artifact_src_dir.join("session-trace.jsonl");
    let transcript_body = format!(
        "{{\"role\":\"user\",\"content\":\"Check config with {synth_ant}\"}}\n{{\"role\":\"assistant\",\"content\":\"Using {synth_env} and {synth_gh}\"}}\n"
    );
    fs::write(&transcript_path, &transcript_body).expect("write transcript");

    let checkpoint_path = artifact_src_dir.join("checkpoints-tab-1.json");
    let checkpoint_body = serde_json::to_string_pretty(&json!({
        "turn": 4,
        "summary": "Migrating live session to Cloud VM",
        "authorization": format!("Bearer {synth_gh}"),
    }))
    .expect("encode checkpoint");
    fs::write(&checkpoint_path, &checkpoint_body).expect("write checkpoint");

    // Execute 1-click live handoff from Host A (claude/sonnet/medium) -> Host C (codex/gpt-5.4-codex/xhigh).
    let req = DeviceHandoffRequest {
        source_session_id: "local-sess-1".to_string(),
        source_tab_id: "local-tab-1".to_string(),
        source_cwd: bed.host_a_repo.to_string_lossy().into_owned(),
        project_name: Some("demo-app".to_string()),
        target_token: "cloud:acme:ws-gpu".to_string(),
        destination_parent: None,
        target_project_path: None,
        expected_target_fingerprint: None,
        force_overwrite: false,
        include_session_artifacts: true,
        context_mode: HandoffContextMode::Full,
        source_agent: Some("claude".to_string()),
        source_model: Some("claude-sonnet-4-6".to_string()),
        source_effort: Some("medium".to_string()),
        target_agent: Some("codex".to_string()),
        target_model: Some("gpt-5.4-codex".to_string()),
        target_effort: Some("xhigh".to_string()),
        continuation_summary: Some("Continue refactoring placement scorer tests.".to_string()),
        explicit_artifact_sources: Some(HandoffArtifactPaths {
            claude_transcripts: vec![transcript_path],
            codex_rollouts: Vec::new(),
            hidden_checkpoints: vec![checkpoint_path],
        }),
    };

    let result = engine.execute(&req, &driver).expect("execute handoff");
    assert_eq!(result.status, HandoffStatus::Completed);
    assert_eq!(result.resolved_target_token, "cloud:acme:ws-gpu");
    assert_eq!(result.resolved_host_id.as_deref(), Some("acme:ws-gpu"));
    assert!(result.source_fenced);
    assert!(result.conflict.is_none());
    assert_eq!(result.effective_agent.as_deref(), Some("codex"));
    assert_eq!(result.effective_model.as_deref(), Some("gpt-5.4-codex"));
    assert_eq!(result.effective_effort.as_deref(), Some("xhigh"));
    assert_eq!(result.context_mode, HandoffContextMode::Full);
    assert_eq!(result.restored_artifact_count, 2);
    assert!(result.scrubbed_secret_count >= 3);

    // Source turn was stopped prior to packing, and source tab is now permanently fenced in HandedOff.
    assert_eq!(bed.stopped_sources.lock().unwrap().len(), 1);
    let fence = fences
        .get_fence("local-sess-1", "local-tab-1")
        .expect("source fence present");
    assert_eq!(fence.state, FenceState::HandedOff);
    assert!(fences.ensure_writable("local-sess-1", "local-tab-1").is_err());

    // A duplicate handoff from the same fenced source tab must fail closed with SessionAlreadyFenced.
    let dup_err = engine.execute(&req, &driver).unwrap_err();
    assert!(dup_err.is::<SessionAlreadyFenced>());

    // Verify destination repo on Host C received committed + uncommitted tracked + untracked changes.
    let dest_repo = PathBuf::from(
        result
            .destination_worktree_path
            .as_deref()
            .expect("destination worktree path"),
    );
    let dest_app = fs::read_to_string(dest_repo.join("src/app.rs")).expect("read dest app.rs");
    assert!(dest_app.contains("pub fn handed_off() -> bool { true }"));
    let dest_wip =
        fs::read_to_string(dest_repo.join("notes/wip.md")).expect("read dest notes/wip.md");
    assert!(dest_wip.contains("Finish cross-device handoff verification"));

    // Verify restored session artifacts are scrubbed clean of all synthetic credentials.
    let restore_root = bed
        .host_c_root
        .join(".terminalx-handoff")
        .join(&result.handoff_id);
    let restored_transcript = fs::read_to_string(
        restore_root
            .join("claude-transcripts")
            .join("session-trace.jsonl"),
    )
    .expect("read restored transcript");
    assert!(restored_transcript.contains(REDACTED_SECRET_MARKER));
    assert!(!restored_transcript.contains(&synth_ant));
    assert!(!restored_transcript.contains(&synth_gh));
    assert!(!restored_transcript.contains(&synth_env));

    let restored_checkpoint = fs::read_to_string(
        restore_root
            .join("hidden-checkpoints")
            .join("checkpoints-tab-1.json"),
    )
    .expect("read restored checkpoint");
    assert!(restored_checkpoint.contains(REDACTED_SECRET_MARKER));
    assert!(!restored_checkpoint.contains(&synth_gh));

    // Verify destination session launched on Host C with switched provider/model/effort and Full prompt.
    let dest_sid = result.destination_session_id.as_deref().expect("dest sid");
    let dest_tid = result.destination_tab_id.as_deref().expect("dest tid");
    let dest_tab = bed
        .transport
        .get_tab("cloud:acme:ws-gpu", dest_sid, dest_tid)
        .expect("destination tab created");
    assert_eq!(dest_tab.harness, "codex");
    assert_eq!(dest_tab.model, "gpt-5.4-codex");
    assert_eq!(dest_tab.effort.as_deref(), Some("xhigh"));
    assert_eq!(dest_tab.prompts.len(), 1);
    assert!(dest_tab.prompts[0].contains("Continue refactoring placement scorer tests."));
    assert!(dest_tab.prompts[0].contains("Restored secret-scrubbed session artifacts:"));
}

#[test]
fn live_cross_device_handoff_anti_clobber_conflict_rollback_and_force_overwrite() {
    let bed = ThreeHostTestbed::new();
    let fences = Arc::new(SessionFenceRegistry::new());
    let engine = SessionHandoffEngine::with_clock(fences.clone(), Arc::new(|| FIXED_NOW_MS));
    let driver = bed.handoff_driver();

    // Seed Host B with an existing checkout of `demo-app` containing local dirty changes.
    let host_b_repo = bed.host_b_root.join("demo-app");
    run_git(&bed.host_b_root, &["clone", "-q", bed.host_a_repo.to_str().unwrap(), "demo-app"]);
    fs::write(host_b_repo.join("README.md"), "# Host B Uncommitted Work\n").expect("dirty README");
    fs::write(host_b_repo.join("local-only.txt"), "do not lose me\n").expect("untracked file");
    let live_dest_fp =
        compute_working_tree_fingerprint(&host_b_repo).expect("compute dest fingerprint");

    // Make a new change on Host A.
    fs::write(
        bed.host_a_repo.join("src/app.rs"),
        "pub fn version() -> u32 { 99 }\n",
    )
    .expect("modify Host A");

    let base_req = DeviceHandoffRequest {
        source_session_id: "local-sess-2".to_string(),
        source_tab_id: "local-tab-2".to_string(),
        source_cwd: bed.host_a_repo.to_string_lossy().into_owned(),
        project_name: Some("demo-app".to_string()),
        target_token: "machine:linux-box".to_string(),
        destination_parent: None,
        target_project_path: Some(host_b_repo.to_string_lossy().into_owned()),
        expected_target_fingerprint: None,
        force_overwrite: false,
        include_session_artifacts: false,
        context_mode: HandoffContextMode::Focused,
        source_agent: Some("claude".to_string()),
        source_model: Some("claude-sonnet-4-6".to_string()),
        source_effort: None,
        target_agent: None,
        target_model: None,
        target_effort: Some("high".to_string()),
        continuation_summary: Some("Resume work after resolving target conflict.".to_string()),
        explicit_artifact_sources: None,
    };

    // Attempt 1: fail closed on dirty destination & rollback source fence!
    let conflict_res = engine
        .execute(&base_req, &driver)
        .expect("conflict returns structured result");
    assert_eq!(conflict_res.status, HandoffStatus::Conflict);
    assert!(!conflict_res.source_fenced);
    assert!(!fences.is_fenced("local-sess-2", "local-tab-2"));
    assert!(fences.ensure_writable("local-sess-2", "local-tab-2").is_ok());

    let conflict = conflict_res.conflict.expect("anti-clobber conflict payload");
    assert_eq!(conflict.actual_fingerprint, live_dest_fp.tree_digest);
    assert!(conflict.conflicting_paths.contains(&"README.md".to_string()));
    assert!(conflict
        .conflicting_paths
        .contains(&"local-only.txt".to_string()));
    // Verify Host B's local edits were NOT clobbered.
    assert_eq!(
        fs::read_to_string(host_b_repo.join("local-only.txt")).unwrap(),
        "do not lose me\n"
    );

    // Attempt 2: `force_overwrite: true` WITHOUT matching fingerprint STILL fails closed & unfences.
    let mut unsafe_force = base_req.clone();
    unsafe_force.force_overwrite = true;
    let unsafe_res = engine
        .execute(&unsafe_force, &driver)
        .expect("unsafe force fails closed");
    assert_eq!(unsafe_res.status, HandoffStatus::Conflict);
    assert!(!fences.is_fenced("local-sess-2", "local-tab-2"));

    // Attempt 3: explicit `force_overwrite: true` WITH exact `expected_target_fingerprint` succeeds.
    let mut confirmed_force = base_req;
    confirmed_force.force_overwrite = true;
    confirmed_force.expected_target_fingerprint = Some(conflict.actual_fingerprint.clone());
    let ok_res = engine
        .execute(&confirmed_force, &driver)
        .expect("confirmed force overwrite succeeds");
    assert_eq!(ok_res.status, HandoffStatus::Completed);
    assert!(ok_res.source_fenced);
    assert!(fences.is_fenced("local-sess-2", "local-tab-2"));
    assert_eq!(ok_res.effective_agent.as_deref(), Some("claude"));
    assert_eq!(ok_res.effective_effort.as_deref(), Some("high"));

    let updated_dest =
        fs::read_to_string(host_b_repo.join("src/app.rs")).expect("read updated dest app.rs");
    assert!(updated_dest.contains("pub fn version() -> u32 { 99 }"));
}

#[test]
fn live_cross_device_handoff_auto_target_selects_best_host_for_target_agent() {
    let bed = ThreeHostTestbed::new();
    let fences = Arc::new(SessionFenceRegistry::new());
    let engine = SessionHandoffEngine::with_clock(fences, Arc::new(|| FIXED_NOW_MS));
    let driver = bed.handoff_driver();

    // Host B lacks `codex`; Host A has lower capacity than Host C (`cloud:acme:ws-gpu`, 24 cores, 96 GiB free).
    // Requesting `target_token: "auto"` with `target_agent: "codex"` must select Host C.
    let req = DeviceHandoffRequest {
        source_session_id: "local-sess-3".to_string(),
        source_tab_id: "local-tab-3".to_string(),
        source_cwd: bed.host_a_repo.to_string_lossy().into_owned(),
        project_name: Some("demo-app-auto".to_string()),
        target_token: "auto".to_string(),
        destination_parent: None,
        target_project_path: None,
        expected_target_fingerprint: None,
        force_overwrite: false,
        include_session_artifacts: false,
        context_mode: HandoffContextMode::Focused,
        source_agent: Some("claude".to_string()),
        source_model: Some("claude-sonnet-4-6".to_string()),
        source_effort: None,
        target_agent: Some("codex".to_string()),
        target_model: Some("gpt-5.4-codex".to_string()),
        target_effort: Some("high".to_string()),
        continuation_summary: None,
        explicit_artifact_sources: None,
    };

    let result = engine.execute(&req, &driver).expect("auto handoff succeeds");
    assert_eq!(result.status, HandoffStatus::Completed);
    assert_eq!(result.resolved_target_token, "cloud:acme:ws-gpu");
    assert_eq!(result.resolved_host_id.as_deref(), Some("acme:ws-gpu"));
    assert!(result.source_fenced);
}

#[test]
fn a_lock_whose_change_could_not_be_saved_is_saved_with_the_next_message() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("handoff-fences.json");
    let aside = dir.path().join("aside.json");
    let fences = SessionFenceRegistry::open_at(path.clone());
    fences.try_fence("s", "freed", "handoff-1", "machine:box", 1).unwrap();
    fences.try_fence("s", "unsure", "handoff-2", "machine:box", 1).unwrap();
    // A folder in its place: the file cannot be written.
    fs::rename(&path, &aside).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(fences.unfence("s", "freed", "handoff-1"));
    fences.mark_indeterminate("s", "unsure", "handoff-2");
    fs::remove_dir(&path).unwrap();
    fs::rename(&aside, &path).unwrap();

    fences.ensure_writable("s", "freed").unwrap();
    let restarted = SessionFenceRegistry::open_at(path);
    restarted.ensure_writable("s", "freed").expect("free after a restart too");
    assert_eq!(restarted.get_fence("s", "unsure").unwrap().state, crate::fleet::FenceState::Indeterminate);
}

#[test]
fn a_locked_chat_says_why_and_names_its_lock_last() {
    let fences = SessionFenceRegistry::new();
    fences.try_fence("s", "t", "handoff-7", "machine:box", 1).unwrap();
    assert!(fences.ensure_writable("s", "t").unwrap_err().to_string().contains("stopped half way"));
    fences.mark_handed_off("s", "t", "handoff-7").unwrap();
    let said = fences.ensure_writable("s", "t").unwrap_err().to_string();
    assert!(said.starts_with("This chat was continued on another device.") && said.ends_with("[handoff-7]"), "{said}");
}

#[test]
fn this_computer_can_be_chosen_when_the_other_devices_cannot_be_listed() {
    let dir = tempfile::tempdir().unwrap();
    let transport = crate::fleet::ProductionHostRpcTransport::new(dir.path().to_path_buf(), "This computer", vec!["codex".into()]);
    transport.set_remote_candidates_provider(|| anyhow::bail!("no window is open"));
    let hosts = crate::fleet::RemoteHostRpcTransport::list_host_candidates(&transport).unwrap();
    assert_eq!(hosts.iter().map(|host| host.host_id.as_str()).collect::<Vec<_>>(), ["local"]);
}

#[test]
fn when_no_device_can_take_a_worker_each_one_says_why() {
    let host = |label: &str, online: bool, agents: &[&str]| crate::fleet::FleetHostCandidate {
        host_id: label.into(),
        target_token: format!("machine:{label}"),
        kind: crate::fleet::FleetHostKind::Machine,
        label: label.into(),
        online,
        route: crate::fleet::FleetRouteKind::Lan,
        cores: 8,
        cpu_usage: Some(0.1),
        mem_total_bytes: 8 << 30,
        mem_available_bytes: 4 << 30,
        active_turns: 0,
        available_agents: agents.iter().map(|agent| agent.to_string()).collect(),
        observed_at_ms: Some(1_000),
        weight: 1.0,
    };
    let preview = crate::fleet::choose_best_fleet_host(&[host("Laptop", false, &["codex"]), host("Build box", true, &["claude"])], 1_000, Some("codex"));
    assert!(preview.recommended_target.is_none());
    assert!(preview.explanation.contains("Laptop: It is offline") && preview.explanation.contains("Build box: codex is not available there"), "{}", preview.explanation);
}

#[test]
fn a_worker_on_a_vm_that_sleeps_is_told_from_one_that_does_not_answer() {
    let transport = Arc::new(crate::fleet::ProductionHostRpcTransport::new(PathBuf::from("."), "This computer", vec![]));
    let relay = FleetSwarmRelay::new(transport.clone());
    let target = SwarmMachineTarget { kind: SwarmMachineKind::CloudVm, host_id: "acme:ws-1".into(), label: None };
    transport.set_remote_rpc_handler(|_, _, _| Ok(serde_json::json!({ "busy": true, "gone": false, "asleep": true })));
    assert_eq!(relay.remote_tab_state(&target, "s", "t"), crate::swarm_host::RemoteTabState::Asleep);
    assert!(relay.is_remote_busy(&target, "s", "t"), "nothing is sent to it");
    transport.set_remote_rpc_handler(|_, _, _| anyhow::bail!("no answer"));
    assert_eq!(relay.remote_tab_state(&target, "s", "t"), crate::swarm_host::RemoteTabState::Away);
}

#[test]
fn a_resent_message_has_the_id_it_had_and_another_one_has_its_own() {
    let bed = ThreeHostTestbed::new();
    let target = SwarmMachineTarget { kind: SwarmMachineKind::Machine, host_id: "machine:linux-box".into(), label: None };
    let send = |delivery: &str| {
        let _ = bed.relay.send_remote_prompt(&target, "s", "t", "go on".into(), Some(delivery));
        bed.transport.recorded_rpcs().last().unwrap().params["requestId"].as_str().unwrap().to_string()
    };
    let first = send("swarm m1 3-4");
    assert_eq!(first, send("swarm m1 3-4"));
    assert_ne!(first, send("swarm m1 4-6"), "the same words, posted again");
    assert!(first.len() >= 8 && first.len() <= 128 && first.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
}
