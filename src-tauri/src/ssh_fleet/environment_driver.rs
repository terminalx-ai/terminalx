//! Pluggable `EnvironmentProviderDriver` Rust trait seam for SSH, Docker,
//! Cloud VM, and Local VM workspace backends.
//!
//! Adapted from MIT-licensed `environment-provider-driver.ts` (Orca), stripped of
//! vendor branding and expressed as an idiomatic Rust async trait seam using boxed
//! futures (zero extra proc-macro dependencies).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

/// Boxed `Send` future alias used by [`EnvironmentProviderDriver`] methods.
pub type DriverFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, EnvironmentProviderError>> + Send + 'a>>;

/// Concrete backend family behind an environment provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EnvironmentProviderKind {
    Ssh,
    Docker,
    CloudVm,
    LocalVm,
}

/// Capability flags declared by a driver so the UI & orchestrator branch on
/// capabilities rather than hardcoded provider IDs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCapabilities {
    /// Suspend keeps RAM/processes alive; `false` means suspend/resume reboots from disk.
    pub memory_pause: bool,
    /// Hard provider-enforced session ceiling in ms (`None` = unbounded).
    pub max_session_ms: Option<u64>,
    /// Filesystem (worktree, auth homes, daemon identity) survives stop/suspend.
    pub fs_persist_on_stop: bool,
    /// Provider-owned idle stop timeout in ms (`None` = none).
    pub idle_stop_ms: Option<u64>,
    /// Supports OpenSSH loopback tunnel attachment.
    pub supports_ssh_tunnel: bool,
    /// Supports air-gapped binary upload fallback (`NEED_UPLOAD`).
    pub supports_airgapped_upload: bool,
}

/// Specification passed to [`EnvironmentProviderDriver::create`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCreateSpec {
    pub workspace_id: String,
    pub workspace_name: Option<String>,
    pub project_id: Option<String>,
    pub machine_size: Option<String>,
    pub region: Option<String>,
    pub repo_url: Option<String>,
    pub repo_ref: Option<String>,
    /// Optional provider-specific parameters (e.g. SSH alias, Docker image, VM recipe).
    #[serde(default)]
    pub driver_options: BTreeMap<String, Value>,
}

/// Persisted opaque handle returned by a driver for subsequent lifecycle calls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentHandle {
    pub driver_id: String,
    pub environment_id: String,
    pub driver_state: BTreeMap<String, Value>,
}

/// Session lifetime metadata reported by the provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentSessionInfo {
    pub started_at_ms: u64,
    pub deadline_at_ms: Option<u64>,
}

/// Normalized environment lifecycle status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EnvironmentStatus {
    Provisioning,
    Running,
    Suspending,
    Suspended,
    Resuming,
    Destroying,
    Destroyed,
    Failed,
}

/// Point-in-time status snapshot returned by `status()` and `suspend()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentStatusSnapshot {
    pub status: EnvironmentStatus,
    pub session: Option<EnvironmentSessionInfo>,
}

/// Result of `create()` or `resume()` once the remote runtime is reachable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentReady {
    pub handle: EnvironmentHandle,
    pub endpoint: String,
    pub session: EnvironmentSessionInfo,
}

/// Structured machine-readable error codes for environment provider failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentProviderErrorCode {
    Unauthorized,
    NotFound,
    Conflict,
    InvalidRequest,
    Unavailable,
    Timeout,
    Aborted,
    InvalidResponse,
}

/// Error returned by [`EnvironmentProviderDriver`] implementations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentProviderError {
    pub code: EnvironmentProviderErrorCode,
    pub message: String,
    pub reason: Option<String>,
}

impl EnvironmentProviderError {
    pub fn new(
        code: EnvironmentProviderErrorCode,
        message: impl Into<String>,
        reason: Option<String>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            reason,
        }
    }
}

impl std::fmt::Display for EnvironmentProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for EnvironmentProviderError {}

/// Unified lifecycle seam for all workspace environment backends
/// (SSH hosts, Docker containers, Cloud VMs, Local VMs).
pub trait EnvironmentProviderDriver: Send + Sync {
    fn id(&self) -> &str;
    fn kind(&self) -> EnvironmentProviderKind;
    fn capabilities(&self) -> EnvironmentCapabilities;

    fn create<'a>(&'a self, spec: EnvironmentCreateSpec) -> DriverFuture<'a, EnvironmentReady>;
    fn resume<'a>(&'a self, handle: EnvironmentHandle) -> DriverFuture<'a, EnvironmentReady>;
    fn suspend<'a>(
        &'a self,
        handle: EnvironmentHandle,
    ) -> DriverFuture<'a, EnvironmentStatusSnapshot>;
    /// Idempotent: destroying an already-gone environment returns `Ok(())`.
    fn destroy<'a>(&'a self, handle: EnvironmentHandle) -> DriverFuture<'a, ()>;
    fn status<'a>(
        &'a self,
        handle: EnvironmentHandle,
    ) -> DriverFuture<'a, EnvironmentStatusSnapshot>;
}

/// Registry holding pluggable [`EnvironmentProviderDriver`] implementations by ID.
#[derive(Default)]
pub struct EnvironmentDriverRegistry {
    drivers: BTreeMap<String, Arc<dyn EnvironmentProviderDriver>>,
}

impl EnvironmentDriverRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, driver: Arc<dyn EnvironmentProviderDriver>) {
        self.drivers.insert(driver.id().to_string(), driver);
    }

    pub fn get(&self, id: &str) -> Option<Arc<dyn EnvironmentProviderDriver>> {
        self.drivers.get(id).cloned()
    }

    pub fn by_kind(&self, kind: EnvironmentProviderKind) -> Vec<Arc<dyn EnvironmentProviderDriver>> {
        self.drivers
            .values()
            .filter(|d| d.kind() == kind)
            .cloned()
            .collect()
    }

    pub fn list_ids(&self) -> Vec<String> {
        self.drivers.keys().cloned().collect()
    }
}

/// Default SSH host environment driver implementation.
pub struct SshEnvironmentDriver {
    id: String,
    default_remote_port: u16,
}

impl SshEnvironmentDriver {
    pub fn new(id: impl Into<String>, default_remote_port: u16) -> Self {
        Self {
            id: id.into(),
            default_remote_port,
        }
    }
}

impl EnvironmentProviderDriver for SshEnvironmentDriver {
    fn id(&self) -> &str {
        &self.id
    }

    fn kind(&self) -> EnvironmentProviderKind {
        EnvironmentProviderKind::Ssh
    }

    fn capabilities(&self) -> EnvironmentCapabilities {
        EnvironmentCapabilities {
            memory_pause: false,
            max_session_ms: None,
            fs_persist_on_stop: true,
            idle_stop_ms: None,
            supports_ssh_tunnel: true,
            supports_airgapped_upload: true,
        }
    }

    fn create<'a>(&'a self, spec: EnvironmentCreateSpec) -> DriverFuture<'a, EnvironmentReady> {
        Box::pin(async move {
            let alias = spec
                .driver_options
                .get("sshAlias")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    EnvironmentProviderError::new(
                        EnvironmentProviderErrorCode::InvalidRequest,
                        "SSH driver requires driverOptions.sshAlias",
                        Some("missing_ssh_alias".into()),
                    )
                })?
                .to_string();

            let remote_port = spec
                .driver_options
                .get("remotePort")
                .and_then(|v| v.as_u64())
                .and_then(|p| u16::try_from(p).ok())
                .unwrap_or(self.default_remote_port);

            let mut state = BTreeMap::new();
            state.insert("sshAlias".into(), Value::String(alias.clone()));
            state.insert("remotePort".into(), Value::Number(remote_port.into()));

            let started_at_ms = crate::cloud_agents::now_ms();
            Ok(EnvironmentReady {
                handle: EnvironmentHandle {
                    driver_id: self.id.clone(),
                    environment_id: format!("ssh:{alias}:{}", spec.workspace_id),
                    driver_state: state,
                },
                endpoint: format!("ssh://{alias}:{remote_port}"),
                session: EnvironmentSessionInfo {
                    started_at_ms,
                    deadline_at_ms: None,
                },
            })
        })
    }

    fn resume<'a>(&'a self, handle: EnvironmentHandle) -> DriverFuture<'a, EnvironmentReady> {
        Box::pin(async move {
            let alias = handle
                .driver_state
                .get("sshAlias")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    EnvironmentProviderError::new(
                        EnvironmentProviderErrorCode::InvalidRequest,
                        "SSH handle missing sshAlias",
                        None,
                    )
                })?
                .to_string();
            let remote_port = handle
                .driver_state
                .get("remotePort")
                .and_then(|v| v.as_u64())
                .and_then(|p| u16::try_from(p).ok())
                .unwrap_or(self.default_remote_port);
            Ok(EnvironmentReady {
                handle,
                endpoint: format!("ssh://{alias}:{remote_port}"),
                session: EnvironmentSessionInfo {
                    started_at_ms: crate::cloud_agents::now_ms(),
                    deadline_at_ms: None,
                },
            })
        })
    }

    fn suspend<'a>(
        &'a self,
        _handle: EnvironmentHandle,
    ) -> DriverFuture<'a, EnvironmentStatusSnapshot> {
        Box::pin(async move {
            Ok(EnvironmentStatusSnapshot {
                status: EnvironmentStatus::Suspended,
                session: None,
            })
        })
    }

    fn destroy<'a>(&'a self, _handle: EnvironmentHandle) -> DriverFuture<'a, ()> {
        Box::pin(async move { Ok(()) })
    }

    fn status<'a>(
        &'a self,
        _handle: EnvironmentHandle,
    ) -> DriverFuture<'a, EnvironmentStatusSnapshot> {
        Box::pin(async move {
            Ok(EnvironmentStatusSnapshot {
                status: EnvironmentStatus::Running,
                session: None,
            })
        })
    }
}

/// Build a registry pre-populated with the built-in SSH and `exe.dev` environment drivers.
pub fn default_driver_registry() -> EnvironmentDriverRegistry {
    let mut registry = EnvironmentDriverRegistry::new();
    registry.register(Arc::new(SshEnvironmentDriver::new(
        "ssh-default",
        super::deploy::DEFAULT_REMOTE_SERVE_PORT,
    )));
    registry.register(Arc::new(
        super::exe_dev_driver::ExeDevEnvironmentDriver::default(),
    ));
    registry
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ssh_driver_lifecycle_and_registry_dispatch() {
        let registry = default_driver_registry();
        assert_eq!(registry.list_ids(), vec!["exe-dev", "ssh-default"]);
        assert_eq!(registry.by_kind(EnvironmentProviderKind::Ssh).len(), 1);
        assert_eq!(registry.by_kind(EnvironmentProviderKind::CloudVm).len(), 1);
        assert!(registry.by_kind(EnvironmentProviderKind::Docker).is_empty());

        let driver = registry.get("ssh-default").unwrap();
        let caps = driver.capabilities();
        assert!(caps.fs_persist_on_stop);
        assert!(caps.supports_ssh_tunnel);
        assert!(caps.supports_airgapped_upload);

        // Missing sshAlias returns InvalidRequest.
        let err = driver
            .create(EnvironmentCreateSpec {
                workspace_id: "ws-1".into(),
                workspace_name: None,
                project_id: None,
                machine_size: None,
                region: None,
                repo_url: None,
                repo_ref: None,
                driver_options: BTreeMap::new(),
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, EnvironmentProviderErrorCode::InvalidRequest);

        let ready = driver
            .create(EnvironmentCreateSpec {
                workspace_id: "ws-1".into(),
                workspace_name: Some("gpu-run".into()),
                project_id: None,
                machine_size: None,
                region: None,
                repo_url: None,
                repo_ref: None,
                driver_options: BTreeMap::from([
                    ("sshAlias".into(), Value::String("gpu-a100".into())),
                    ("remotePort".into(), Value::Number(7000u64.into())),
                ]),
            })
            .await
            .unwrap();
        assert_eq!(ready.endpoint, "ssh://gpu-a100:7000");

        let status = driver.status(ready.handle.clone()).await.unwrap();
        assert_eq!(status.status, EnvironmentStatus::Running);

        let suspended = driver.suspend(ready.handle.clone()).await.unwrap();
        assert_eq!(suspended.status, EnvironmentStatus::Suspended);

        let resumed = driver.resume(ready.handle.clone()).await.unwrap();
        assert_eq!(resumed.endpoint, "ssh://gpu-a100:7000");

        driver.destroy(ready.handle).await.unwrap();
    }
}
