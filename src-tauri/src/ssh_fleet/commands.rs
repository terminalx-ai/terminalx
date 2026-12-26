//! Tauri IPC commands for 1-click SSH Cloud VM auto-deploy, live SSH tunnels, and multi-instance fleet federation.

use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;

use super::autopair::{
    run_ssh_approve_phone_pair, run_ssh_remote_account_login, run_ssh_start_phone_pair,
    ssh_connect_and_pair as execute_ssh_connect_and_pair, SshApprovePhonePairRequest,
    SshApprovePhonePairResult, SshConnectAndPairRequest, SshConnectAndPairResult,
    SshPhonePairOffer, SshRemoteLoginRequest, SshRemoteLoginResult, SshStartPhonePairRequest,
    SSH_PHONE_PAIR_EVENT, SSH_REMOTE_LOGIN_STATUS_EVENT,
};
use super::deploy::{
    deploy_remote_serve as run_deploy_remote_serve, probe_health_over_loopback,
    DeployRemoteServeRequest, DeployRemoteServeResult, TunnelHealthProbe,
};
use super::federation::{
    prepare_thread_handoff as build_thread_handoff, probe_and_rank_routes,
    select_fleet_host as choose_fleet_host, FleetHostCandidate, FleetPlacementDecision,
    MachineRouteCandidate, PrepareThreadHandoffRequest, RankedMachineRoute, ThreadHandoffPayload,
};
use super::host_key::{
    inspect_ssh_host_key as run_inspect_ssh_host_key,
    trust_ssh_host_key as run_trust_ssh_host_key, InspectSshHostKeyRequest, SshHostKeyInspection,
    TrustSshHostKeyRequest, TrustSshHostKeyResult,
};
use super::server_look::{bring_up, look_at, BroughtUp, Looked, ServerRequest};
use super::ssh_config::{
    discover_ssh_hosts as scan_ssh_hosts, DiscoverSshHostsOptions, DiscoveredSshHost,
};
use super::tunnel::{
    list_ssh_tunnels as collect_ssh_tunnels, start_ssh_tunnel as open_ssh_tunnel,
    stop_ssh_tunnel as close_ssh_tunnel, SshTunnelStatus, StartSshTunnelRequest,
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

/// What a server is and what may be done there; changes nothing on it.
#[tauri::command]
pub async fn server_look(server: ServerRequest) -> Result<Looked, String> {
    tokio::task::spawn_blocking(move || look_at(&server)).await.map_err(|e| format!("Looking at the server failed: {e}"))?
}

/// Bring the copy this app put on a server to the signed version. `stop` is
/// the process a person agreed to stop.
#[tauri::command]
pub async fn server_bring_up(server: ServerRequest, stop: Option<u32>) -> Result<BroughtUp, String> {
    tokio::task::spawn_blocking(move || bring_up(&server, stop)).await.map_err(|e| format!("Bringing the server up to date failed: {e}"))?
}

#[tauri::command]
pub async fn start_ssh_tunnel(
    request: StartSshTunnelRequest,
) -> Result<SshTunnelStatus, String> {
    tokio::task::spawn_blocking(move || open_ssh_tunnel(&request))
        .await
        .map_err(|e| format!("SSH tunnel start task failed: {e}"))?
}

#[tauri::command]
pub async fn stop_ssh_tunnel(tunnel_id: String) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || close_ssh_tunnel(&tunnel_id))
        .await
        .map_err(|e| format!("SSH tunnel stop task failed: {e}"))
}

#[tauri::command]
pub async fn list_ssh_tunnels() -> Result<Vec<SshTunnelStatus>, String> {
    tokio::task::spawn_blocking(collect_ssh_tunnels)
        .await
        .map_err(|e| format!("SSH tunnel list task failed: {e}"))
}

#[tauri::command]
pub async fn probe_ssh_tunnel(
    local_port: u16,
    timeout_ms: Option<u64>,
) -> Result<TunnelHealthProbe, String> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(1_500).clamp(100, 15_000));
    tokio::task::spawn_blocking(move || probe_health_over_loopback(local_port, timeout))
        .await
        .map_err(|e| format!("SSH tunnel probe task failed: {e}"))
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

#[tauri::command]
pub async fn inspect_ssh_host_key(
    request: InspectSshHostKeyRequest,
) -> Result<SshHostKeyInspection, String> {
    tokio::task::spawn_blocking(move || run_inspect_ssh_host_key(&request))
        .await
        .map_err(|e| format!("SSH host key inspection task failed: {e}"))?
}

#[tauri::command]
pub async fn trust_ssh_host_key(
    request: TrustSshHostKeyRequest,
) -> Result<TrustSshHostKeyResult, String> {
    tokio::task::spawn_blocking(move || run_trust_ssh_host_key(&request))
        .await
        .map_err(|e| format!("SSH host key trust task failed: {e}"))?
}

#[tauri::command]
pub async fn ssh_connect_and_pair(
    request: SshConnectAndPairRequest,
    machines: tauri::State<'_, Arc<crate::machines::Machines>>,
) -> Result<SshConnectAndPairResult, String> {
    execute_ssh_connect_and_pair(request, machines.inner().clone()).await
}

#[tauri::command]
pub async fn ssh_remote_account_login(
    app: tauri::AppHandle,
    mut request: SshRemoteLoginRequest,
    machines: tauri::State<'_, Arc<crate::machines::Machines>>,
) -> Result<SshRemoteLoginResult, String> {
    let machines = machines.inner().clone();
    tokio::task::spawn_blocking(move || {
        if request.target.trim().is_empty() {
            if let Some(machine_id) = request.machine_id.as_deref() {
                if let Some(ssh) = machines
                    .get(machine_id)
                    .map_err(|e| format!("Failed reading machine {machine_id}: {e:#}"))?
                    .and_then(|m| m.ssh)
                {
                    request.target = ssh.target;
                    request.ssh_port = request.ssh_port.or(ssh.ssh_port);
                    request.identity_file = request.identity_file.or(ssh.identity_file);
                    request.config_path = request.config_path.or(ssh.config_path);
                    request.remote_port = request.remote_port.or(Some(ssh.remote_port));
                }
            }
        }
        let app_handle = app.clone();
        run_ssh_remote_account_login(&request, move |status| {
            let _ = app_handle.emit(SSH_REMOTE_LOGIN_STATUS_EVENT, &status);
        })
    })
    .await
    .map_err(|e| format!("SSH remote login task failed: {e}"))?
}

#[tauri::command]
pub async fn ssh_start_phone_pair(
    app: tauri::AppHandle,
    mut request: SshStartPhonePairRequest,
    machines: tauri::State<'_, Arc<crate::machines::Machines>>,
) -> Result<SshPhonePairOffer, String> {
    let machines = machines.inner().clone();
    tokio::task::spawn_blocking(move || {
        if request.target.trim().is_empty() {
            if let Some(machine_id) = request.machine_id.as_deref() {
                if let Some(ssh) = machines
                    .get(machine_id)
                    .map_err(|e| format!("Failed reading machine {machine_id}: {e:#}"))?
                    .and_then(|m| m.ssh)
                {
                    request.target = ssh.target;
                    request.ssh_port = request.ssh_port.or(ssh.ssh_port);
                    request.identity_file = request.identity_file.or(ssh.identity_file);
                    request.config_path = request.config_path.or(ssh.config_path);
                    request.remote_port = request.remote_port.or(Some(ssh.remote_port));
                }
            }
        }
        let app_handle = app.clone();
        run_ssh_start_phone_pair(&request, move |event| {
            let _ = app_handle.emit(SSH_PHONE_PAIR_EVENT, &event);
        })
    })
    .await
    .map_err(|e| format!("SSH phone pair start task failed: {e}"))?
}

#[tauri::command]
pub async fn ssh_approve_phone_pair(
    request: SshApprovePhonePairRequest,
) -> Result<SshApprovePhonePairResult, String> {
    tokio::task::spawn_blocking(move || run_ssh_approve_phone_pair(&request))
        .await
        .map_err(|e| format!("SSH phone pair approval task failed: {e}"))?
}
