//! Live OpenSSH local port-forward tunnel lifecycle manager for `terminalx-serve` hosts.
//!
//! Spawns `ssh -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no ... -L 127.0.0.1:<local>:127.0.0.1:<remote>`
//! (adding `-i <key> -o IdentitiesOnly=yes` when an identity file is supplied), waits until
//! the forwarded loopback port answers `/health` (HTTP 200) or `/machine/1` (WebSocket 101),
//! retries ephemeral loopback port allocation up to 3 times on local bind races,
//! tracks active tunnels so repeated connects reuse healthy tunnels, and reaps child processes
//! cleanly on stop or drop.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::deploy::{
    build_ssh_tunnel_args_with_config, probe_health_over_loopback, redact_ssh_output,
    validate_config_path_is_regular_file, validate_identity_file_is_regular_file,
    validate_remote_port, validate_ssh_target, TunnelHealthProbe, DEFAULT_REMOTE_SERVE_PORT,
};
use super::host_key::format_host_key_ssh_error;

const EPHEMERAL_BIND_RETRY_LIMIT: usize = 3;

fn default_remote_port() -> u16 {
    DEFAULT_REMOTE_SERVE_PORT
}

/// Request payload to start (or reuse) a live SSH local port-forward tunnel to a remote host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartSshTunnelRequest {
    /// SSH host alias or `user@hostname`.
    pub target: String,
    /// Optional explicit SSH port override.
    #[serde(default)]
    pub ssh_port: Option<u16>,
    /// Optional explicit identity file (supports `~/...` expansion).
    #[serde(default)]
    pub identity_file: Option<String>,
    /// Optional explicit SSH config file path (`-F`).
    #[serde(default)]
    pub config_path: Option<String>,
    /// Remote loopback port where `terminalx-serve` listens (defaults to 6768).
    #[serde(default = "default_remote_port")]
    pub remote_port: u16,
    /// Desired local loopback port, or `None`/`Some(0)` to auto-select a free ephemeral port.
    #[serde(default)]
    pub local_port: Option<u16>,
}

/// Live status snapshot of a managed SSH tunnel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelStatus {
    pub tunnel_id: String,
    pub target: String,
    pub local_port: u16,
    pub remote_port: u16,
    pub endpoint: String,
    pub health_url: String,
    pub pid: u32,
    pub alive: bool,
    pub health: TunnelHealthProbe,
}

struct ManagedSshTunnel {
    tunnel_id: String,
    generation: u64,
    target: String,
    local_port: u16,
    remote_port: u16,
    active_leases: usize,
    child: Child,
}

static NEXT_TUNNEL_GENERATION: AtomicU64 = AtomicU64::new(1);

/// Generation-specific RAII ownership lease for a managed SSH tunnel.
///
/// Dropping the last lease for a tunnel generation immediately stops and reaps
/// that tunnel generation without affecting any newer generation for the same key.
pub struct SshTunnelLease {
    tunnel_id: String,
    generation: u64,
    released: bool,
    on_drop: Option<Box<dyn FnOnce() + Send + Sync>>,
}

impl std::fmt::Debug for SshTunnelLease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SshTunnelLease")
            .field("tunnel_id", &self.tunnel_id)
            .field("generation", &self.generation)
            .field("released", &self.released)
            .finish()
    }
}

impl SshTunnelLease {
    pub fn tunnel_id(&self) -> &str {
        &self.tunnel_id
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    #[cfg(test)]
    pub fn from_on_drop(
        tunnel_id: impl Into<String>,
        generation: u64,
        on_drop: impl FnOnce() + Send + Sync + 'static,
    ) -> Self {
        Self {
            tunnel_id: tunnel_id.into(),
            generation,
            released: false,
            on_drop: Some(Box::new(on_drop)),
        }
    }

    /// Release this lease early (idempotent). If this was the last lease for its
    /// tunnel generation, the underlying SSH tunnel process is stopped and reaped.
    pub fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        if let Some(callback) = self.on_drop.take() {
            callback();
            return;
        }
        release_tunnel_lease(&self.tunnel_id, self.generation);
    }
}

impl Drop for SshTunnelLease {
    fn drop(&mut self) {
        self.release();
    }
}

fn release_tunnel_lease(tunnel_id: &str, generation: u64) -> bool {
    let removed = {
        let mut guard = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let should_remove = match guard.get_mut(tunnel_id) {
            Some(existing) if existing.generation == generation => {
                existing.active_leases = existing.active_leases.saturating_sub(1);
                existing.active_leases == 0
            }
            _ => false,
        };
        if should_remove {
            guard.remove(tunnel_id)
        } else {
            None
        }
    };
    // Drop (kill + wait child) outside the registry lock.
    removed.is_some()
}

impl ManagedSshTunnel {
    fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn snapshot(&mut self, probe_timeout: Duration) -> SshTunnelStatus {
        let alive = self.is_running();
        let health = if alive {
            probe_health_over_loopback(self.local_port, probe_timeout)
        } else {
            TunnelHealthProbe {
                ok: false,
                status_code: None,
                version: None,
                latency_ms: 0,
            }
        };
        SshTunnelStatus {
            tunnel_id: self.tunnel_id.clone(),
            target: self.target.clone(),
            local_port: self.local_port,
            remote_port: self.remote_port,
            endpoint: format!("ws://127.0.0.1:{}/machine/1", self.local_port),
            health_url: format!("http://127.0.0.1:{}/health", self.local_port),
            pid: self.child.id(),
            alive,
            health,
        }
    }
}

impl Drop for ManagedSshTunnel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn registry() -> &'static Mutex<HashMap<String, ManagedSshTunnel>> {
    static TUNNELS: OnceLock<Mutex<HashMap<String, ManagedSshTunnel>>> = OnceLock::new();
    TUNNELS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Deterministic tunnel identifier for a `(target, ssh_port, remote_port)` triple.
pub fn tunnel_key(target: &str, ssh_port: Option<u16>, remote_port: u16) -> String {
    let port_part = ssh_port.unwrap_or(22);
    format!("{}@{}:{}", target.trim(), port_part, remote_port)
}

/// Choose a local loopback port: honors an explicit non-zero port or binds `127.0.0.1:0`
/// to discover a free ephemeral port.
pub fn allocate_local_port(requested: Option<u16>) -> Result<u16, String> {
    if let Some(port) = requested.filter(|&p| p > 0) {
        return Ok(port);
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed allocating free loopback port for SSH tunnel: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed reading allocated loopback port: {e}"))?
        .port();
    Ok(port)
}

fn read_child_stderr(child: &mut Child) -> String {
    let mut err = String::new();
    if let Some(stderr) = child.stderr.take() {
        let _ = stderr.take(4096).read_to_string(&mut err);
    }
    redact_ssh_output(err.trim())
}

/// Returns `true` when OpenSSH stderr indicates a local `-L` loopback bind collision.
pub(crate) fn is_port_bind_race_stderr(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("address already in use")
        || lower.contains("cannot assign requested address")
        || lower.contains("could not request local forwarding")
        || lower.contains("port forwarding failed")
        || (lower.contains("bind") && lower.contains("127.0.0.1"))
}

/// Start a managed OpenSSH local port-forward tunnel (or reuse an existing healthy one for the
/// same target and remote port) and verify the remote `terminalx-serve` endpoint responds.
pub fn start_ssh_tunnel(req: &StartSshTunnelRequest) -> Result<SshTunnelStatus, String> {
    start_ssh_tunnel_inner(req, None, false).map(|(status, _)| status)
}

/// Start (or reuse) a managed OpenSSH tunnel with a cancellation flag and a generation-specific
/// RAII [`SshTunnelLease`] that stops and reaps the tunnel when all leases for that generation drop.
pub fn start_ssh_tunnel_leased(
    req: &StartSshTunnelRequest,
    cancel: &AtomicBool,
) -> Result<(SshTunnelStatus, SshTunnelLease), String> {
    let (status, lease) = start_ssh_tunnel_inner(req, Some(cancel), true)?;
    Ok((status, lease.expect("leased start must return a lease")))
}

fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|flag| flag.load(Ordering::SeqCst))
}

fn start_ssh_tunnel_inner(
    req: &StartSshTunnelRequest,
    cancel: Option<&AtomicBool>,
    leased: bool,
) -> Result<(SshTunnelStatus, Option<SshTunnelLease>), String> {
    if is_cancelled(cancel) {
        return Err("SSH tunnel start cancelled".into());
    }
    validate_ssh_target(&req.target)?;
    validate_remote_port(req.remote_port)?;
    if let Some(key) = req.identity_file.as_deref().filter(|k| !k.is_empty()) {
        validate_identity_file_is_regular_file(key)?;
    }
    if let Some(cfg) = req.config_path.as_deref().filter(|c| !c.is_empty()) {
        validate_config_path_is_regular_file(cfg)?;
    }
    // Validate args upfront before touching ports or registry.
    let _ = build_ssh_tunnel_args_with_config(
        &req.target,
        req.ssh_port,
        req.identity_file.as_deref(),
        req.config_path.as_deref(),
        req.local_port.unwrap_or(0),
        req.remote_port,
    )?;

    let key = tunnel_key(&req.target, req.ssh_port, req.remote_port);

    // Check if we already hold a healthy live tunnel for this target.
    let stale_removed = {
        let mut guard = registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if is_cancelled(cancel) {
            return Err("SSH tunnel start cancelled".into());
        }
        if let Some(existing) = guard.get_mut(&key) {
            if existing.is_running() {
                let status = existing.snapshot(Duration::from_millis(2_500));
                if status.health.ok {
                    if is_cancelled(cancel) {
                        return Err("SSH tunnel start cancelled".into());
                    }
                    let lease = if leased {
                        existing.active_leases = existing.active_leases.saturating_add(1);
                        Some(SshTunnelLease {
                            tunnel_id: key.clone(),
                            generation: existing.generation,
                            released: false,
                            on_drop: None,
                        })
                    } else {
                        None
                    };
                    return Ok((status, lease));
                }
            }
            // Stale or unhealthy — remove and drop outside the lock, then recreate below.
            guard.remove(&key)
        } else {
            None
        }
    };
    drop(stale_removed);

    let ephemeral = req.local_port.is_none() || req.local_port == Some(0);
    let max_attempts = if ephemeral {
        EPHEMERAL_BIND_RETRY_LIMIT
    } else {
        1
    };

    for attempt in 0..max_attempts {
        if is_cancelled(cancel) {
            return Err("SSH tunnel start cancelled".into());
        }
        let local_port = allocate_local_port(req.local_port)?;
        let ssh_args = build_ssh_tunnel_args_with_config(
            &req.target,
            req.ssh_port,
            req.identity_file.as_deref(),
            req.config_path.as_deref(),
            local_port,
            req.remote_port,
        )?;

        let mut child = Command::new("ssh")
            .args(&ssh_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed spawning SSH tunnel for {}: {e}", req.target))?;

        let deadline = Instant::now() + Duration::from_secs(15);
        let mut retry_bind_race = false;
        let last_probe = loop {
            if is_cancelled(cancel) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("SSH tunnel start cancelled".into());
            }
            match child.try_wait() {
                Ok(Some(exit_status)) => {
                    let stderr = read_child_stderr(&mut child);
                    if ephemeral && attempt + 1 < max_attempts && is_port_bind_race_stderr(&stderr) {
                        log::debug!(
                            "ssh_fleet tunnel ephemeral port {local_port} hit bind race (attempt {}/{}), retrying",
                            attempt + 1,
                            max_attempts
                        );
                        retry_bind_race = true;
                        break None;
                    }
                    if let Some(host_key_err) = format_host_key_ssh_error(
                        &stderr,
                        &req.target,
                        req.ssh_port,
                        req.config_path.as_deref(),
                    ) {
                        return Err(host_key_err);
                    }
                    let detail = if stderr.is_empty() {
                        exit_status.to_string()
                    } else {
                        format!("{exit_status}: {stderr}")
                    };
                    return Err(redact_ssh_output(&format!(
                        "SSH tunnel to {} exited: {detail}",
                        req.target
                    )));
                }
                Ok(None) => {}
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("Failed checking SSH tunnel process state: {e}"));
                }
            }

            let probe = probe_health_over_loopback(local_port, Duration::from_millis(2_000));
            if is_cancelled(cancel) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("SSH tunnel start cancelled".into());
            }
            if probe.ok {
                break Some(probe);
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                let stderr = read_child_stderr(&mut child);
                if let Some(host_key_err) = format_host_key_ssh_error(
                    &stderr,
                    &req.target,
                    req.ssh_port,
                    req.config_path.as_deref(),
                ) {
                    return Err(host_key_err);
                }
                let detail = if stderr.is_empty() {
                    format!(
                        "remote port {} did not answer /health or /machine/1 within 15s",
                        req.remote_port
                    )
                } else {
                    stderr
                };
                return Err(redact_ssh_output(&format!(
                    "SSH tunnel to {} did not become ready on 127.0.0.1:{}: {detail}",
                    req.target, local_port
                )));
            }
            std::thread::sleep(Duration::from_millis(150));
        };

        if retry_bind_race {
            continue;
        }

        let probe = last_probe.expect("probe must be present when loop succeeds");
        let pid = child.id();
        let status = SshTunnelStatus {
            tunnel_id: key.clone(),
            target: req.target.clone(),
            local_port,
            remote_port: req.remote_port,
            endpoint: format!("ws://127.0.0.1:{local_port}/machine/1"),
            health_url: format!("http://127.0.0.1:{local_port}/health"),
            pid,
            alive: true,
            health: probe,
        };

        // Re-check cancellation under the registry lock so a late-completing spawn
        // can never register a tunnel after the caller timed out or aborted.
        let (lease, replaced) = {
            let mut guard = registry()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if is_cancelled(cancel) {
                drop(guard);
                let _ = child.kill();
                let _ = child.wait();
                return Err("SSH tunnel start cancelled".into());
            }
            let generation = NEXT_TUNNEL_GENERATION.fetch_add(1, Ordering::SeqCst);
            let managed = ManagedSshTunnel {
                tunnel_id: key.clone(),
                generation,
                target: req.target.clone(),
                local_port,
                remote_port: req.remote_port,
                active_leases: usize::from(leased),
                child,
            };
            let replaced = guard.insert(key.clone(), managed);
            let lease = if leased {
                Some(SshTunnelLease {
                    tunnel_id: key,
                    generation,
                    released: false,
                    on_drop: None,
                })
            } else {
                None
            };
            (lease, replaced)
        };
        drop(replaced);

        return Ok((status, lease));
    }

    Err(format!(
        "SSH tunnel to {} failed after {max_attempts} ephemeral loopback port allocation attempts",
        req.target
    ))
}

/// Stop and reap a tracked SSH tunnel by `tunnel_id`. Returns `true` if a tunnel was removed.
pub fn stop_ssh_tunnel(tunnel_id: &str) -> bool {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(tunnel_id)
        .is_some()
}

/// Stop and reap the tracked SSH tunnel associated with a `(target, ssh_port, remote_port)` transport.
pub fn stop_ssh_tunnel_for_transport(
    target: &str,
    ssh_port: Option<u16>,
    remote_port: u16,
) -> bool {
    stop_ssh_tunnel(&tunnel_key(target, ssh_port, remote_port))
}

/// List all tracked active SSH tunnels (pruning any whose `ssh` process already exited).
pub fn list_ssh_tunnels() -> Vec<SshTunnelStatus> {
    let mut guard = registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut dead_keys = Vec::new();
    let mut active = Vec::new();
    for (key, tunnel) in guard.iter_mut() {
        let snapshot = tunnel.snapshot(Duration::from_millis(1_500));
        if snapshot.alive {
            active.push(snapshot);
        } else {
            dead_keys.push(key.clone());
        }
    }
    for key in dead_keys {
        guard.remove(&key);
    }
    active.sort_by(|a, b| a.tunnel_id.cmp(&b.tunnel_id));
    active
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tunnel_key_is_deterministic_per_target_and_ports() {
        assert_eq!(tunnel_key("root@37.27.224.90", None, 6768), "root@37.27.224.90@22:6768");
        assert_eq!(
            tunnel_key("gpu-box", Some(2222), 7777),
            "gpu-box@2222:7777"
        );
    }

    #[test]
    fn allocate_local_port_picks_ephemeral_when_omitted_or_zero() {
        assert_eq!(allocate_local_port(Some(16768)).unwrap(), 16768);
        let p1 = allocate_local_port(None).unwrap();
        let p2 = allocate_local_port(Some(0)).unwrap();
        assert!(p1 > 0);
        assert!(p2 > 0);
    }

    #[test]
    fn start_ssh_tunnel_rejects_invalid_target_and_zero_remote_port() {
        let req = StartSshTunnelRequest {
            target: "-oProxyCommand=evil".into(),
            ssh_port: None,
            identity_file: None,
            config_path: None,
            remote_port: 6768,
            local_port: None,
        };
        assert!(start_ssh_tunnel(&req).is_err());

        let zero_port = StartSshTunnelRequest {
            target: "gpu-box".into(),
            ssh_port: None,
            identity_file: None,
            config_path: None,
            remote_port: 0,
            local_port: None,
        };
        assert!(start_ssh_tunnel(&zero_port).is_err());
    }

    #[test]
    fn detects_local_bind_race_stderr_accurately() {
        assert!(is_port_bind_race_stderr(
            "bind [127.0.0.1]:54321: Address already in use\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 54321\nCould not request local forwarding."
        ));
        assert!(is_port_bind_race_stderr("Error: remote port forwarding failed"));
        assert!(!is_port_bind_race_stderr("Permission denied (publickey)."));
        assert!(!is_port_bind_race_stderr("Host key verification failed."));
    }

    #[test]
    fn stop_ssh_tunnel_returns_false_for_unknown_id() {
        assert!(!stop_ssh_tunnel("nonexistent@22:6768"));
        assert!(!stop_ssh_tunnel_for_transport("nonexistent", None, 6768));
    }

    #[test]
    fn start_ssh_tunnel_leased_honors_cancelled_flag_without_registering() {
        let cancel = AtomicBool::new(true);
        let req = StartSshTunnelRequest {
            target: "cancel-test-host".into(),
            ssh_port: Some(22),
            identity_file: None,
            config_path: None,
            remote_port: 6768,
            local_port: None,
        };
        let err = start_ssh_tunnel_leased(&req, &cancel).unwrap_err();
        assert!(err.contains("cancelled"), "unexpected error: {err}");
        assert!(!stop_ssh_tunnel(&tunnel_key("cancel-test-host", Some(22), 6768)));
    }

    #[cfg(unix)]
    #[test]
    fn tunnel_lease_is_generation_specific_refcounted_and_reaps_on_last_drop() {
        let key = format!("lease-test-{}@22:6768", uuid::Uuid::new_v4().simple());
        let spawn_dummy = || {
            Command::new("sleep")
                .arg("30")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn dummy sleep process")
        };

        // Insert generation 1 with 2 active leases.
        let gen1 = NEXT_TUNNEL_GENERATION.fetch_add(1, Ordering::SeqCst);
        {
            let mut guard = registry().lock().unwrap_or_else(|p| p.into_inner());
            guard.insert(
                key.clone(),
                ManagedSshTunnel {
                    tunnel_id: key.clone(),
                    generation: gen1,
                    target: "lease-test".into(),
                    local_port: 41001,
                    remote_port: 6768,
                    active_leases: 2,
                    child: spawn_dummy(),
                },
            );
        }
        let lease_1a = SshTunnelLease {
            tunnel_id: key.clone(),
            generation: gen1,
            released: false,
            on_drop: None,
        };
        let lease_1b = SshTunnelLease {
            tunnel_id: key.clone(),
            generation: gen1,
            released: false,
            on_drop: None,
        };

        // Dropping first lease decrements refcount to 1 and keeps generation 1 registered.
        drop(lease_1a);
        {
            let guard = registry().lock().unwrap_or_else(|p| p.into_inner());
            let entry = guard.get(&key).expect("gen1 must stay alive with 1 lease left");
            assert_eq!(entry.generation, gen1);
            assert_eq!(entry.active_leases, 1);
        }

        // Replace with generation 2 + its own lease, then drop stale lease_1b.
        let gen2 = NEXT_TUNNEL_GENERATION.fetch_add(1, Ordering::SeqCst);
        let replaced = {
            let mut guard = registry().lock().unwrap_or_else(|p| p.into_inner());
            guard.insert(
                key.clone(),
                ManagedSshTunnel {
                    tunnel_id: key.clone(),
                    generation: gen2,
                    target: "lease-test".into(),
                    local_port: 41002,
                    remote_port: 6768,
                    active_leases: 1,
                    child: spawn_dummy(),
                },
            )
        };
        drop(replaced);
        let lease_2 = SshTunnelLease {
            tunnel_id: key.clone(),
            generation: gen2,
            released: false,
            on_drop: None,
        };

        // Stale lease_1b must NOT stop or decrement generation 2.
        drop(lease_1b);
        {
            let guard = registry().lock().unwrap_or_else(|p| p.into_inner());
            let entry = guard.get(&key).expect("gen2 must survive stale gen1 lease drop");
            assert_eq!(entry.generation, gen2);
            assert_eq!(entry.active_leases, 1);
        }

        // Dropping lease_2 removes and reaps generation 2 immediately.
        drop(lease_2);
        {
            let guard = registry().lock().unwrap_or_else(|p| p.into_inner());
            assert!(!guard.contains_key(&key), "gen2 must be removed when its last lease drops");
        }
    }
}
