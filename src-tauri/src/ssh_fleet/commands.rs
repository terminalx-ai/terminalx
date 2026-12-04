//! Tauri IPC commands for 1-click SSH Cloud VM auto-deploy and multi-instance fleet federation.

use super::deploy::{
    deploy_remote_serve as run_deploy_remote_serve, DeployRemoteServeRequest,
    DeployRemoteServeResult,
};
use super::federation::{
    prepare_thread_handoff as build_thread_handoff, probe_and_rank_routes,
    select_fleet_host as choose_fleet_host, FleetHostCandidate, FleetPlacementDecision,
    MachineRouteCandidate, PrepareThreadHandoffRequest, RankedMachineRoute, ThreadHandoffPayload,
};
use super::ssh_config::{
    discover_ssh_hosts as scan_ssh_hosts, DiscoverSshHostsOptions, DiscoveredSshHost,
};

#[tauri::command]
pub async fn discover_ssh_hosts(
    options: Option<DiscoverSshHostsOptions>,
) -> Result<Vec<DiscoveredSshHost>, String> {
    let opts = options.unwrap_or_default();
    tokio::task::spawn_blocking(move || scan_ssh_hosts(&opts))
        .await
        .map_err(|e| format!("SSH discovery task failed: {e}"))?
}

#[tauri::command]
pub async fn deploy_remote_serve(
    request: DeployRemoteServeRequest,
) -> Result<DeployRemoteServeResult, String> {
    tokio::task::spawn_blocking(move || run_deploy_remote_serve(&request))
        .await
        .map_err(|e| format!("SSH deploy task failed: {e}"))?
}

#[tauri::command]
pub async fn rank_machine_routes(
    candidates: Vec<MachineRouteCandidate>,
    probe_timeout_ms: Option<u64>,
    run_network_probes: Option<bool>,
) -> Result<Vec<RankedMachineRoute>, String> {
    let timeout = probe_timeout_ms.unwrap_or(1_500);
    let do_probes = run_network_probes.unwrap_or(false);
    Ok(probe_and_rank_routes(candidates, timeout, do_probes).await)
}

#[tauri::command]
pub async fn select_fleet_host(
    candidates: Vec<FleetHostCandidate>,
    now_ms: Option<u64>,
) -> Result<FleetPlacementDecision, String> {
    let now = now_ms.unwrap_or_else(crate::cloud_agents::now_ms);
    Ok(choose_fleet_host(&candidates, now))
}

#[tauri::command]
pub async fn prepare_thread_handoff(
    request: PrepareThreadHandoffRequest,
    now_ms: Option<u64>,
) -> Result<ThreadHandoffPayload, String> {
    let now = now_ms.unwrap_or_else(crate::cloud_agents::now_ms);
    build_thread_handoff(request, now)
}
