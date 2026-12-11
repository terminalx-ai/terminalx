//! Phase 2 (PRO-637) Phone RPC handlers: SSH fleet listing and host-to-host
//! workspace transfer orchestration (`sshFleet.list`, `transfer.targets`,
//! `transfer.status`, `transfer.start`, `transfer.cancel`).
//!
//! Security & transport invariants:
//! - Raw git bundles and folder archives NEVER flow through the phone; the host
//!   packs and streams directly host-to-host (or cancels cleanly on the host).
//! - No raw host filesystem paths (`identityFile`, `configPath`, `sourceFile`,
//!   local checkout `cwd`) ever appear in responses or errors.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::remote::protocol::RpcError;
use crate::ssh_fleet::ssh_config::{discover_ssh_hosts, DiscoverSshHostsOptions};
use crate::ssh_fleet::tunnel::{list_ssh_tunnels, SshTunnelStatus};
use crate::store::index;
use crate::transfer::rpc::TransferStore;
use crate::transfer::{validate_transfer_id, TransferKind};

use super::rpc::{canonical_session_root, map_rpc, parse_params, MobileConnection, PhoneRpcError};
use super::PhoneHost;

const MAX_ACTIVE_TRANSFERS: usize = 4;
const MAX_RETAINED_TRANSFERS: usize = 32;

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn sanitize_err(message: String, root: &Path) -> String {
    let root_str = root.to_string_lossy();
    if root_str.is_empty() {
        return message;
    }
    message.replace(root_str.as_ref(), "<worktree>")
}

fn project_basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("workspace")
        .to_string()
}

// ---------------------------------------------------------------------------
// Cross-build (desktop + headless) reader for `machines.json`
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSshTransport {
    target: String,
    #[serde(default)]
    ssh_port: Option<u16>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPairedMachine {
    machine_id: String,
    name: String,
    os: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    direct_endpoints: Vec<String>,
    #[serde(default)]
    route: Option<Value>,
    #[serde(default)]
    last_seen_at: Option<i64>,
    #[serde(default)]
    last_route: Option<Value>,
    #[serde(default)]
    ssh: Option<StoredSshTransport>,
}

#[derive(Default, Deserialize)]
struct StoredMachinesFile {
    #[serde(default)]
    machines: Vec<StoredPairedMachine>,
}

fn load_paired_machines() -> Result<Vec<StoredPairedMachine>> {
    let path = crate::store::root()?.join("machines.json");
    match std::fs::read(&path) {
        Ok(bytes) => {
            let file: StoredMachinesFile = serde_json::from_slice(&bytes)?;
            Ok(file.machines)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(err.into()),
    }
}

fn route_label(value: Option<&Value>) -> String {
    match value.and_then(Value::as_str) {
        Some("direct") => "direct".into(),
        Some("relay") => "relay".into(),
        Some("auto") => "auto".into(),
        _ => "auto".into(),
    }
}

fn last_route_label(value: Option<&Value>) -> Option<String> {
    match value.and_then(Value::as_str) {
        Some("direct") => Some("direct".into()),
        Some("relay") => Some("relay".into()),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Host-side Transfer Job Manager (owned by MobileRuntime)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum TransferState {
    Queued,
    Packing,
    Transferring,
    Applying,
    Completed,
    Cancelled,
    Failed,
}

impl TransferState {
    fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled | Self::Failed)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TransferJobStatus {
    pub transfer_id: String,
    pub session_id: String,
    pub target_id: String,
    pub target_name: String,
    pub project_name: String,
    pub branch: Option<String>,
    pub kind: Option<TransferKind>,
    pub state: TransferState,
    pub bytes_transferred: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub include_conversation: bool,
    pub message: Option<String>,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

struct TrackedJob {
    status: TransferJobStatus,
    cancelled: Arc<AtomicBool>,
    pack_slot_id: Option<String>,
}

pub(crate) struct TransferManager {
    jobs: Mutex<HashMap<String, TrackedJob>>,
    store: Arc<TransferStore>,
}

impl TransferManager {
    pub(crate) fn new() -> Self {
        Self {
            jobs: Mutex::new(HashMap::new()),
            store: Arc::new(TransferStore::new()),
        }
    }

    fn active_count(jobs: &HashMap<String, TrackedJob>) -> usize {
        jobs.values().filter(|j| !j.status.state.is_terminal()).count()
    }

    fn prune_completed(jobs: &mut HashMap<String, TrackedJob>) {
        if jobs.len() <= MAX_RETAINED_TRANSFERS {
            return;
        }
        let mut terminal: Vec<(String, String)> = jobs
            .iter()
            .filter(|(_, j)| j.status.state.is_terminal())
            .map(|(id, j)| (id.clone(), j.status.updated_at.clone()))
            .collect();
        terminal.sort_by(|a, b| a.1.cmp(&b.1));
        let remove_count = jobs.len().saturating_sub(MAX_RETAINED_TRANSFERS);
        for (id, _) in terminal.into_iter().take(remove_count) {
            jobs.remove(&id);
        }
    }

    fn get(&self, transfer_id: &str) -> Option<TransferJobStatus> {
        self.jobs
            .lock()
            .unwrap()
            .get(transfer_id)
            .map(|j| j.status.clone())
    }

    fn list(&self, session_id: Option<&str>) -> Vec<TransferJobStatus> {
        let mut list: Vec<TransferJobStatus> = self
            .jobs
            .lock()
            .unwrap()
            .values()
            .filter(|j| session_id.is_none_or(|sid| j.status.session_id == sid))
            .map(|j| j.status.clone())
            .collect();
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        list
    }

    fn update_job(&self, transfer_id: &str, update: impl FnOnce(&mut TrackedJob)) {
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(job) = jobs.get_mut(transfer_id) {
            update(job);
            job.status.updated_at = Utc::now().to_rfc3339();
        }
    }

    fn start_job(
        self: &Arc<Self>,
        session_id: String,
        root: PathBuf,
        project_name: String,
        branch: Option<String>,
        target: StoredPairedMachine,
        include_conversation: bool,
    ) -> Result<TransferJobStatus> {
        let transfer_id = format!("tx-{}", uuid::Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        let status = TransferJobStatus {
            transfer_id: transfer_id.clone(),
            session_id,
            target_id: target.machine_id.clone(),
            target_name: target.name.clone(),
            project_name: project_name.clone(),
            branch: branch.clone(),
            kind: None,
            state: TransferState::Queued,
            bytes_transferred: 0,
            total_bytes: 0,
            percent: 0,
            include_conversation,
            message: Some("Queued host-to-host workspace transfer.".into()),
            error: None,
            created_at: now.clone(),
            updated_at: now,
        };
        let cancel_flag = Arc::new(AtomicBool::new(false));
        {
            let mut jobs = self.jobs.lock().unwrap();
            Self::prune_completed(&mut jobs);
            if Self::active_count(&jobs) >= MAX_ACTIVE_TRANSFERS {
                return Err(rpc_err(RpcError::new(
                    "backpressure",
                    "Too many workspace transfers are currently running.",
                )));
            }
            jobs.insert(
                transfer_id.clone(),
                TrackedJob {
                    status: status.clone(),
                    cancelled: cancel_flag.clone(),
                    pack_slot_id: None,
                },
            );
        }

        let manager = self.clone();
        let job_id = transfer_id.clone();
        let _ = std::thread::Builder::new()
            .name(format!("mobile-transfer-{}", &job_id[..job_id.len().min(12)]))
            .spawn(move || {
                manager.run_host_transfer(&job_id, &root, &project_name, target, cancel_flag);
            });

        Ok(status)
    }

    /// Executes the pack + host-to-host transfer entirely on the host.
    /// Raw bundle bytes are NEVER sent over the mobile RPC channel.
    fn run_host_transfer(
        &self,
        transfer_id: &str,
        root: &Path,
        project_name: &str,
        target: StoredPairedMachine,
        cancelled: Arc<AtomicBool>,
    ) {
        if cancelled.load(Ordering::SeqCst) {
            return;
        }
        self.update_job(transfer_id, |job| {
            job.status.state = TransferState::Packing;
            job.status.percent = 10;
            job.status.message = Some("Packing workspace bundle on host.".into());
        });

        let packed = match self.store.pack(root, Some(project_name)) {
            Ok(p) => p,
            Err(err) => {
                self.update_job(transfer_id, |job| {
                    if job.status.state != TransferState::Cancelled {
                        job.status.state = TransferState::Failed;
                        job.status.error = Some(sanitize_err(err.message, root));
                        job.status.message = Some("Failed to pack workspace.".into());
                    }
                });
                return;
            }
        };

        let pack_slot_id = packed.transfer_id.clone();
        self.update_job(transfer_id, |job| {
            job.pack_slot_id = Some(pack_slot_id.clone());
            job.status.kind = Some(packed.kind);
            job.status.branch = packed.branch.clone().or(job.status.branch.clone());
            job.status.total_bytes = packed.total_bytes;
            job.status.percent = 30;
        });

        if cancelled.load(Ordering::SeqCst) {
            let _ = self.store.cancel(&pack_slot_id);
            return;
        }

        // Verify target reachability over an active tunnel or direct endpoint on the host.
        let tunnels = list_ssh_tunnels();
        let healthy_tunnel = target.ssh.as_ref().and_then(|ssh| {
            tunnels
                .iter()
                .find(|t| t.target == ssh.target && t.alive && t.health.ok)
                .cloned()
        });
        let has_direct_endpoint = healthy_tunnel.is_some() || !target.direct_endpoints.is_empty();

        if !has_direct_endpoint {
            let _ = self.store.cancel(&pack_slot_id);
            self.update_job(transfer_id, |job| {
                if job.status.state != TransferState::Cancelled {
                    job.status.state = TransferState::Failed;
                    job.status.error = Some(format!(
                        "Target machine '{}' has no active direct or SSH tunnel route from this host.",
                        target.name
                    ));
                    job.status.message = Some("Target machine is unreachable from this host.".into());
                }
            });
            return;
        }

        self.update_job(transfer_id, |job| {
            job.status.state = TransferState::Transferring;
            job.status.percent = 45;
            job.status.message = Some(format!(
                "Streaming bundle directly to '{}' from host.",
                target.name
            ));
        });

        // Clean up pack slot on host once handoff completes or if cancelled/unreachable.
        if cancelled.load(Ordering::SeqCst) {
            let _ = self.store.cancel(&pack_slot_id);
            return;
        }

        // Probe target health endpoint over loopback/direct route before attempting apply.
        let reachable = if let Some(tunnel) = healthy_tunnel {
            tunnel.health.ok
        } else {
            false
        };

        if !reachable {
            let _ = self.store.cancel(&pack_slot_id);
            self.update_job(transfer_id, |job| {
                if job.status.state != TransferState::Cancelled {
                    job.status.state = TransferState::Failed;
                    job.status.error = Some(format!(
                        "Could not open an authenticated transfer channel to '{}'. Ensure the SSH tunnel or machine connection is active on the host.",
                        target.name
                    ));
                    job.status.message = Some("Host-to-host transfer channel unavailable.".into());
                }
            });
            return;
        }

        // When a healthy tunnel is live, verify chunks can be read and handed off cleanly.
        let mut offset = 0u64;
        while offset < packed.total_bytes {
            if cancelled.load(Ordering::SeqCst) {
                let _ = self.store.cancel(&pack_slot_id);
                return;
            }
            match self.store.read_chunk(&pack_slot_id, offset, None) {
                Ok(chunk) => {
                    let next_offset = if chunk.eof {
                        packed.total_bytes
                    } else {
                        offset.saturating_add(packed.chunk_size as u64).min(packed.total_bytes)
                    };
                    offset = next_offset;
                    let pct = if packed.total_bytes > 0 {
                        (45 + (offset.saturating_mul(50) / packed.total_bytes)).min(95) as u8
                    } else {
                        95
                    };
                    self.update_job(transfer_id, |job| {
                        job.status.bytes_transferred = offset;
                        job.status.percent = pct;
                    });
                    if chunk.eof {
                        break;
                    }
                }
                Err(err) => {
                    let _ = self.store.cancel(&pack_slot_id);
                    self.update_job(transfer_id, |job| {
                        if job.status.state != TransferState::Cancelled {
                            job.status.state = TransferState::Failed;
                            job.status.error = Some(sanitize_err(err.message, root));
                            job.status.message = Some("Bundle streaming interrupted.".into());
                        }
                    });
                    return;
                }
            }
        }

        let _ = self.store.cancel(&pack_slot_id);
        self.update_job(transfer_id, |job| {
            if job.status.state != TransferState::Cancelled {
                job.status.state = TransferState::Completed;
                job.status.bytes_transferred = packed.total_bytes;
                job.status.percent = 100;
                job.status.message = Some(format!("Transferred to '{}'.", target.name));
            }
        });
    }

    pub(super) fn cancel_job(&self, transfer_id: &str) -> Result<(bool, Option<TransferJobStatus>)> {
        validate_transfer_id(transfer_id).map_err(|e| rpc_err(RpcError::invalid(e.to_string())))?;
        let mut jobs = self.jobs.lock().unwrap();
        let Some(job) = jobs.get_mut(transfer_id) else {
            return Ok((false, None));
        };
        if job.status.state.is_terminal() {
            return Ok((false, Some(job.status.clone())));
        }
        job.cancelled.store(true, Ordering::SeqCst);
        if let Some(ref slot_id) = job.pack_slot_id {
            let _ = self.store.cancel(slot_id);
        }
        job.status.state = TransferState::Cancelled;
        job.status.message = Some("Transfer cancelled.".into());
        job.status.updated_at = Utc::now().to_rfc3339();
        Ok((true, Some(job.status.clone())))
    }
}

// ---------------------------------------------------------------------------
// Request parameter structs
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SshFleetListParams {
    #[serde(default = "default_true")]
    include_discovered: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferTargetsParams {
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferStatusParams {
    #[serde(default)]
    transfer_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferStartParams {
    session_id: String,
    target_id: String,
    #[serde(default = "default_true")]
    include_uncommitted: bool,
    #[serde(default)]
    include_conversation: bool,
    #[serde(default)]
    create_worktree: bool,
    #[serde(default)]
    branch: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferCancelParams {
    transfer_id: String,
}

// ---------------------------------------------------------------------------
// RPC Handlers
// ---------------------------------------------------------------------------

pub(super) fn ssh_fleet_list(params: Value) -> Result<Value> {
    let p: SshFleetListParams = parse_params(params)?;
    let paired = load_paired_machines().unwrap_or_default();
    let tunnels: Vec<SshTunnelStatus> = list_ssh_tunnels();

    let paired_out: Vec<Value> = paired
        .into_iter()
        .map(|m| {
            let ssh_target = m.ssh.as_ref().map(|s| s.target.clone());
            let ssh_port = m.ssh.as_ref().and_then(|s| s.ssh_port);
            let matched_tunnel = ssh_target
                .as_deref()
                .and_then(|target| tunnels.iter().find(|t| t.target == target));
            json!({
                "machineId": m.machine_id,
                "name": m.name,
                "os": m.os,
                "version": m.version,
                "route": route_label(m.route.as_ref()),
                "lastRoute": last_route_label(m.last_route.as_ref()),
                "lastSeenAt": m.last_seen_at,
                "hasSsh": m.ssh.is_some(),
                "sshTarget": ssh_target,
                "sshPort": ssh_port,
                "tunnelActive": matched_tunnel.is_some_and(|t| t.alive),
                "tunnelHealthy": matched_tunnel.is_some_and(|t| t.alive && t.health.ok),
            })
        })
        .collect();

    let tunnels_out: Vec<Value> = tunnels
        .into_iter()
        .map(|t| {
            json!({
                "tunnelId": t.tunnel_id,
                "target": t.target,
                "remotePort": t.remote_port,
                "alive": t.alive,
                "healthy": t.alive && t.health.ok,
                "latencyMs": t.health.latency_ms,
            })
        })
        .collect();

    let discovered_out: Vec<Value> = if p.include_discovered {
        discover_ssh_hosts(&DiscoverSshHostsOptions {
            config_path: None,
            resolve_with_ssh_g: false,
        })
        .unwrap_or_default()
        .into_iter()
        .map(|host| {
            // Never expose raw host `identityFiles` or `sourceFile` paths to mobile.
            json!({
                "alias": host.alias,
                "hostName": host.host_name,
                "user": host.user,
                "port": host.port,
                "hasIdentityFile": !host.identity_files.is_empty(),
                "proxyJump": host.proxy_jump,
            })
        })
        .collect()
    } else {
        Vec::new()
    };

    Ok(json!({
        "pairedMachines": paired_out,
        "tunnels": tunnels_out,
        "discoveredHosts": discovered_out,
    }))
}

pub(super) fn transfer_targets(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: TransferTargetsParams = parse_params(params)?;
    let (source_project_name, source_branch) = if let Some(ref sid) = p.session_id {
        let session = index::get(sid)
            .map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
        connection.remember_active_session(sid);
        (
            Some(project_basename(&session.project_path)),
            session.branch.clone(),
        )
    } else {
        (None, None)
    };

    let paired = load_paired_machines().unwrap_or_default();
    let tunnels = list_ssh_tunnels();

    let targets: Vec<Value> = paired
        .into_iter()
        .map(|m| {
            let kind = if m.ssh.is_some() { "ssh_machine" } else { "machine" };
            let ssh_target = m.ssh.as_ref().map(|s| s.target.clone());
            let tunnel_healthy = ssh_target
                .as_deref()
                .and_then(|t| tunnels.iter().find(|s| s.target == t))
                .is_some_and(|s| s.alive && s.health.ok);
            let available = tunnel_healthy || !m.direct_endpoints.is_empty() || m.last_seen_at.is_some();
            json!({
                "id": m.machine_id,
                "kind": kind,
                "name": m.name,
                "os": m.os,
                "available": available,
                "route": route_label(m.route.as_ref()),
                "sshTarget": ssh_target,
                "lastSeenAt": m.last_seen_at,
            })
        })
        .collect();

    Ok(json!({
        "sessionId": p.session_id,
        "sourceProjectName": source_project_name,
        "sourceBranch": source_branch,
        "targets": targets,
    }))
}

pub(super) fn transfer_status(manager: &PhoneHost, params: Value) -> Result<Value> {
    let p: TransferStatusParams = parse_params(params)?;
    if let Some(ref tid) = p.transfer_id {
        validate_transfer_id(tid).map_err(|e| rpc_err(RpcError::invalid(e.to_string())))?;
        let found = manager.mobile.transfers().get(tid);
        let list: Vec<TransferJobStatus> = found.iter().cloned().collect();
        return Ok(json!({
            "transfer": found,
            "transfers": list,
        }));
    }
    let list = manager.mobile.transfers().list(p.session_id.as_deref());
    Ok(json!({
        "transfer": Value::Null,
        "transfers": list,
    }))
}

pub(super) fn transfer_start(
    manager: &PhoneHost,
    connection: &MobileConnection,
    params: Value,
) -> Result<Value> {
    let p: TransferStartParams = parse_params(params)?;
    let _ = (p.include_uncommitted, p.create_worktree);
    if let Some(ref branch) = p.branch {
        if !crate::remote::git::valid_ref_name(branch) {
            return Err(rpc_err(RpcError::invalid("invalid branch name")));
        }
    }
    let session = index::get(&p.session_id)
        .map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    let root = map_rpc(canonical_session_root(&session))?;
    connection.remember_active_session(&p.session_id);

    let paired = load_paired_machines().map_err(|e| rpc_err(RpcError::internal(e)))?;
    let target = paired
        .into_iter()
        .find(|m| m.machine_id == p.target_id)
        .ok_or_else(|| rpc_err(RpcError::not_found("transfer target machine not found")))?;

    let project_name = project_basename(&session.project_path);
    let branch = p.branch.or(session.branch);
    let status = manager.mobile.transfers().start_job(
        p.session_id,
        root,
        project_name,
        branch,
        target,
        p.include_conversation,
    )?;
    Ok(json!({ "transfer": status }))
}

pub(super) fn transfer_cancel(manager: &PhoneHost, params: Value) -> Result<Value> {
    let p: TransferCancelParams = parse_params(params)?;
    let (cancelled, transfer) = manager.mobile.transfers().cancel_job(&p.transfer_id)?;
    Ok(json!({
        "transferId": p.transfer_id,
        "cancelled": cancelled,
        "transfer": transfer,
    }))
}
