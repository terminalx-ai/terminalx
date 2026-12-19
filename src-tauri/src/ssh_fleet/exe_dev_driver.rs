//! Thin-wrapper [`EnvironmentProviderDriver`] for user-owned `exe.dev`
//! SSH-native persistent VMs.
//!
//! Invokes the user's local OpenSSH client (`ssh exe.dev ...` / `ssh <vm>.exe.xyz`)
//! using their own SSH keys, `~/.ssh/config`, and `exe.dev` account. Never stores
//! or manages `exe.dev` credentials or billing.

use serde_json::Value;
use std::collections::BTreeMap;
use std::process::{Command, Stdio};
use std::sync::Arc;

use crate::environment_recipes::{
    normalize_vm_name, resolve_preview_url, validate_preview_url_template, validate_vm_name,
    DEFAULT_EXE_DEV_PREVIEW_URL_TEMPLATE, DEFAULT_EXE_DEV_SSH_HOST, PROVIDER_EXE_DEV,
};

use super::environment_driver::{
    DriverFuture, EnvironmentCapabilities, EnvironmentCreateSpec, EnvironmentHandle,
    EnvironmentProviderDriver, EnvironmentProviderError, EnvironmentProviderErrorCode,
    EnvironmentProviderKind, EnvironmentReady, EnvironmentSessionInfo, EnvironmentStatus,
    EnvironmentStatusSnapshot,
};

/// Canonical driver registry identifier for `exe.dev` VMs.
pub const EXE_DEV_DRIVER_ID: &str = "exe-dev";

/// Captured output of a single local `ssh` CLI invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExeDevCommandOutput {
    pub success: bool,
    pub status_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Pluggable executor for local `ssh` invocations (mockable in tests).
pub trait ExeDevCommandRunner: Send + Sync {
    fn run(&self, args: &[String]) -> Result<ExeDevCommandOutput, String>;
}

/// Production runner invoking the system `ssh` binary directly.
#[derive(Debug, Default)]
pub struct SystemSshCommandRunner;

impl ExeDevCommandRunner for SystemSshCommandRunner {
    fn run(&self, args: &[String]) -> Result<ExeDevCommandOutput, String> {
        let output = Command::new("ssh")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|err| format!("Failed to spawn `ssh`: {err}"))?;

        Ok(ExeDevCommandOutput {
            success: output.status.success(),
            status_code: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }
}

fn validate_ssh_host(raw: &str) -> Result<String, EnvironmentProviderError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains(char::is_whitespace)
        || trimmed.contains('\0')
    {
        return Err(EnvironmentProviderError::new(
            EnvironmentProviderErrorCode::InvalidRequest,
            format!("Invalid exe.dev SSH host: {raw:?}"),
            Some("invalid_ssh_host".into()),
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_image_arg(raw: &str) -> Result<String, EnvironmentProviderError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains(char::is_whitespace)
        || trimmed.contains('\0')
    {
        return Err(EnvironmentProviderError::new(
            EnvironmentProviderErrorCode::InvalidRequest,
            format!("Invalid exe.dev baseImage: {raw:?}"),
            Some("invalid_base_image".into()),
        ));
    }
    Ok(trimmed.to_string())
}

/// Derive or validate the `exe.dev` DNS-label VM name from an [`EnvironmentCreateSpec`].
pub fn derive_vm_name(spec: &EnvironmentCreateSpec) -> Result<String, EnvironmentProviderError> {
    if let Some(explicit) = spec
        .driver_options
        .get("vmName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_vm_name(explicit).map_err(|msg| {
            EnvironmentProviderError::new(
                EnvironmentProviderErrorCode::InvalidRequest,
                msg,
                Some("invalid_vm_name".into()),
            )
        })?;
        return Ok(explicit.to_string());
    }

    let prefix = spec
        .driver_options
        .get("vmNamePrefix")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let base = spec
        .workspace_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(spec.workspace_id.as_str());
    let combined = match prefix {
        Some(p) => format!("{p}-{base}"),
        None => base.to_string(),
    };
    normalize_vm_name(&combined).map_err(|msg| {
        EnvironmentProviderError::new(
            EnvironmentProviderErrorCode::InvalidRequest,
            msg,
            Some("invalid_vm_name".into()),
        )
    })
}

/// Construct the SSH hostname for a running `exe.dev` VM (`<vm>.exe.xyz`).
pub fn vm_ssh_target(vm_name: &str) -> Result<String, EnvironmentProviderError> {
    validate_vm_name(vm_name).map_err(|msg| {
        EnvironmentProviderError::new(
            EnvironmentProviderErrorCode::InvalidRequest,
            msg,
            Some("invalid_vm_name".into()),
        )
    })?;
    Ok(format!("{vm_name}.exe.xyz"))
}

/// Resolve an HTTPS preview URL for an `exe.dev` VM (strictly `*.exe.xyz`).
pub fn preview_url_for_vm(
    vm_name: &str,
    port: Option<u16>,
    template: Option<&str>,
) -> Result<String, EnvironmentProviderError> {
    resolve_preview_url(template, PROVIDER_EXE_DEV, vm_name, port).map_err(|msg| {
        EnvironmentProviderError::new(
            EnvironmentProviderErrorCode::InvalidRequest,
            msg,
            Some("invalid_preview_url".into()),
        )
    })
}

/// Resolve an HTTPS preview URL from a persisted `exe-dev` [`EnvironmentHandle`].
pub fn preview_url_from_handle(
    handle: &EnvironmentHandle,
    port: Option<u16>,
) -> Result<String, EnvironmentProviderError> {
    let vm_name = handle
        .driver_state
        .get("vmName")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            EnvironmentProviderError::new(
                EnvironmentProviderErrorCode::InvalidRequest,
                "exe.dev handle missing vmName",
                Some("missing_vm_name".into()),
            )
        })?;
    let template = handle
        .driver_state
        .get("previewUrlTemplate")
        .and_then(Value::as_str);
    preview_url_for_vm(vm_name, port, template)
}

/// Build `ssh` arguments for creating a VM via `ssh exe.dev new ...`.
pub fn build_create_args(ssh_host: &str, vm_name: &str, base_image: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ConnectTimeout=15".into(),
        "--".into(),
        ssh_host.to_string(),
        "new".into(),
        "--name".into(),
        vm_name.to_string(),
    ];
    if let Some(image) = base_image {
        args.push("--image".into());
        args.push(image.to_string());
    }
    args
}

/// Build `ssh` arguments for listing VMs via `ssh exe.dev ls --json`.
pub fn build_status_args(ssh_host: &str) -> Vec<String> {
    vec![
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ConnectTimeout=10".into(),
        "--".into(),
        ssh_host.to_string(),
        "ls".into(),
        "--json".into(),
    ]
}

/// Build `ssh` arguments for verifying reachability of `<vm>.exe.xyz`.
pub fn build_resume_probe_args(ssh_target: &str) -> Vec<String> {
    vec![
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ConnectTimeout=10".into(),
        "--".into(),
        ssh_target.to_string(),
        "true".into(),
    ]
}

/// Build `ssh` arguments for removing a VM via `ssh exe.dev rm <vm>`.
pub fn build_destroy_args(ssh_host: &str, vm_name: &str) -> Vec<String> {
    vec![
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ConnectTimeout=15".into(),
        "--".into(),
        ssh_host.to_string(),
        "rm".into(),
        vm_name.to_string(),
    ]
}

fn map_ssh_failure(action: &str, out: &ExeDevCommandOutput) -> EnvironmentProviderError {
    let detail = if !out.stderr.trim().is_empty() {
        out.stderr.trim().to_string()
    } else if !out.stdout.trim().is_empty() {
        out.stdout.trim().to_string()
    } else {
        format!("exit status {:?}", out.status_code)
    };
    let lower = detail.to_ascii_lowercase();
    let code = if lower.contains("permission denied")
        || lower.contains("unauthorized")
        || lower.contains("authentication failed")
    {
        EnvironmentProviderErrorCode::Unauthorized
    } else if lower.contains("already exists") || lower.contains("conflict") {
        EnvironmentProviderErrorCode::Conflict
    } else if lower.contains("not found") || lower.contains("does not exist") {
        EnvironmentProviderErrorCode::NotFound
    } else if lower.contains("timed out") || lower.contains("timeout") {
        EnvironmentProviderErrorCode::Timeout
    } else {
        EnvironmentProviderErrorCode::Unavailable
    };
    EnvironmentProviderError::new(
        code,
        format!("exe.dev {action} failed: {detail}"),
        Some(format!("exe_dev_{action}_failed")),
    )
}

fn parse_vm_status_from_ls(stdout: &str, vm_name: &str) -> EnvironmentStatus {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return EnvironmentStatus::Destroyed;
    }

    // Try JSON array or `{ "vms": [...] }` shape first.
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        let items: Option<&Vec<Value>> = value
            .as_array()
            .or_else(|| value.get("vms").and_then(Value::as_array));
        if let Some(list) = items {
            for item in list {
                let name = item
                    .get("name")
                    .or_else(|| item.get("vm_name"))
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str);
                if name == Some(vm_name) {
                    let state = item
                        .get("status")
                        .or_else(|| item.get("state"))
                        .and_then(Value::as_str)
                        .unwrap_or("running")
                        .to_ascii_lowercase();
                    return match state.as_str() {
                        "stopped" | "suspended" | "paused" => EnvironmentStatus::Suspended,
                        "creating" | "provisioning" | "starting" => EnvironmentStatus::Provisioning,
                        "deleting" | "destroying" => EnvironmentStatus::Destroying,
                        "deleted" | "destroyed" => EnvironmentStatus::Destroyed,
                        "error" | "failed" => EnvironmentStatus::Failed,
                        _ => EnvironmentStatus::Running,
                    };
                }
            }
            return EnvironmentStatus::Destroyed;
        }
    }

    // Fallback: line-oriented plain text output from `ssh exe.dev ls`.
    for line in trimmed.lines() {
        let mut cols = line.split_whitespace();
        if cols.next() == Some(vm_name) {
            let lower = line.to_ascii_lowercase();
            if lower.contains("stopped") || lower.contains("suspended") {
                return EnvironmentStatus::Suspended;
            }
            return EnvironmentStatus::Running;
        }
    }

    EnvironmentStatus::Destroyed
}

/// Thin-wrapper `EnvironmentProviderDriver` for user-owned `exe.dev` SSH-native
/// persistent VMs.
pub struct ExeDevEnvironmentDriver {
    id: String,
    default_ssh_host: String,
    default_remote_port: u16,
    runner: Arc<dyn ExeDevCommandRunner>,
}

impl Default for ExeDevEnvironmentDriver {
    fn default() -> Self {
        Self::new(
            EXE_DEV_DRIVER_ID,
            DEFAULT_EXE_DEV_SSH_HOST,
            super::deploy::DEFAULT_REMOTE_SERVE_PORT,
        )
    }
}

impl ExeDevEnvironmentDriver {
    pub fn new(
        id: impl Into<String>,
        default_ssh_host: impl Into<String>,
        default_remote_port: u16,
    ) -> Self {
        Self::with_runner(
            id,
            default_ssh_host,
            default_remote_port,
            Arc::new(SystemSshCommandRunner),
        )
    }

    pub fn with_runner(
        id: impl Into<String>,
        default_ssh_host: impl Into<String>,
        default_remote_port: u16,
        runner: Arc<dyn ExeDevCommandRunner>,
    ) -> Self {
        Self {
            id: id.into(),
            default_ssh_host: default_ssh_host.into(),
            default_remote_port,
            runner,
        }
    }

    async fn run_ssh(&self, args: Vec<String>) -> Result<ExeDevCommandOutput, EnvironmentProviderError> {
        let runner = Arc::clone(&self.runner);
        tokio::task::spawn_blocking(move || runner.run(&args))
            .await
            .map_err(|err| {
                EnvironmentProviderError::new(
                    EnvironmentProviderErrorCode::Unavailable,
                    format!("exe.dev SSH task panicked: {err}"),
                    Some("ssh_task_join_error".into()),
                )
            })?
            .map_err(|msg| {
                EnvironmentProviderError::new(
                    EnvironmentProviderErrorCode::Unavailable,
                    msg,
                    Some("ssh_spawn_failed".into()),
                )
            })
    }
}

impl EnvironmentProviderDriver for ExeDevEnvironmentDriver {
    fn id(&self) -> &str {
        &self.id
    }

    fn kind(&self) -> EnvironmentProviderKind {
        EnvironmentProviderKind::CloudVm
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
            let vm_name = derive_vm_name(&spec)?;
            let ssh_host = match spec.driver_options.get("sshHost").and_then(Value::as_str) {
                Some(raw) => validate_ssh_host(raw)?,
                None => self.default_ssh_host.clone(),
            };
            let base_image = match spec
                .driver_options
                .get("baseImage")
                .or_else(|| spec.driver_options.get("baseSnapshot"))
                .and_then(Value::as_str)
            {
                Some(raw) if !raw.trim().is_empty() => Some(validate_image_arg(raw)?),
                _ => None,
            };
            let remote_port = spec
                .driver_options
                .get("remotePort")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok())
                .filter(|p| *p > 0)
                .unwrap_or(self.default_remote_port);

            let preview_template = spec
                .driver_options
                .get("previewUrlTemplate")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_EXE_DEV_PREVIEW_URL_TEMPLATE);
            validate_preview_url_template(PROVIDER_EXE_DEV, preview_template).map_err(|msg| {
                EnvironmentProviderError::new(
                    EnvironmentProviderErrorCode::InvalidRequest,
                    msg,
                    Some("invalid_preview_url_template".into()),
                )
            })?;

            let ssh_target = vm_ssh_target(&vm_name)?;
            let preview_url = preview_url_for_vm(&vm_name, None, Some(preview_template))?;

            let args = build_create_args(&ssh_host, &vm_name, base_image.as_deref());
            let out = self.run_ssh(args).await?;
            if !out.success {
                return Err(map_ssh_failure("create", &out));
            }

            let mut state = BTreeMap::new();
            state.insert("provider".into(), Value::String(PROVIDER_EXE_DEV.into()));
            state.insert("vmName".into(), Value::String(vm_name.clone()));
            state.insert("sshHost".into(), Value::String(ssh_host));
            state.insert("sshTarget".into(), Value::String(ssh_target.clone()));
            state.insert("remotePort".into(), Value::Number(remote_port.into()));
            state.insert("previewUrl".into(), Value::String(preview_url));
            state.insert(
                "previewUrlTemplate".into(),
                Value::String(preview_template.to_string()),
            );
            if let Some(img) = base_image {
                state.insert("baseImage".into(), Value::String(img));
            }

            Ok(EnvironmentReady {
                handle: EnvironmentHandle {
                    driver_id: self.id.clone(),
                    environment_id: format!("exe-dev:{vm_name}"),
                    driver_state: state,
                },
                endpoint: format!("ssh://{ssh_target}:{remote_port}"),
                session: EnvironmentSessionInfo {
                    started_at_ms: crate::cloud_agents::now_ms(),
                    deadline_at_ms: None,
                },
            })
        })
    }

    fn resume<'a>(&'a self, handle: EnvironmentHandle) -> DriverFuture<'a, EnvironmentReady> {
        Box::pin(async move {
            let vm_name = handle
                .driver_state
                .get("vmName")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    EnvironmentProviderError::new(
                        EnvironmentProviderErrorCode::InvalidRequest,
                        "exe.dev handle missing vmName",
                        Some("missing_vm_name".into()),
                    )
                })?
                .to_string();
            let ssh_target = match handle.driver_state.get("sshTarget").and_then(Value::as_str) {
                Some(raw) => validate_ssh_host(raw)?,
                None => vm_ssh_target(&vm_name)?,
            };
            let remote_port = handle
                .driver_state
                .get("remotePort")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok())
                .filter(|p| *p > 0)
                .unwrap_or(self.default_remote_port);

            let out = self.run_ssh(build_resume_probe_args(&ssh_target)).await?;
            if !out.success {
                return Err(map_ssh_failure("resume", &out));
            }

            Ok(EnvironmentReady {
                handle,
                endpoint: format!("ssh://{ssh_target}:{remote_port}"),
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

    fn destroy<'a>(&'a self, handle: EnvironmentHandle) -> DriverFuture<'a, ()> {
        Box::pin(async move {
            let vm_name = handle
                .driver_state
                .get("vmName")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    EnvironmentProviderError::new(
                        EnvironmentProviderErrorCode::InvalidRequest,
                        "exe.dev handle missing vmName",
                        Some("missing_vm_name".into()),
                    )
                })?;
            validate_vm_name(vm_name).map_err(|msg| {
                EnvironmentProviderError::new(
                    EnvironmentProviderErrorCode::InvalidRequest,
                    msg,
                    Some("invalid_vm_name".into()),
                )
            })?;
            let ssh_host = match handle.driver_state.get("sshHost").and_then(Value::as_str) {
                Some(raw) => validate_ssh_host(raw)?,
                None => self.default_ssh_host.clone(),
            };

            let out = self.run_ssh(build_destroy_args(&ssh_host, vm_name)).await?;
            if out.success {
                return Ok(());
            }
            let lower = format!("{} {}", out.stderr, out.stdout).to_ascii_lowercase();
            if lower.contains("not found")
                || lower.contains("does not exist")
                || lower.contains("no such")
            {
                // Idempotent destroy: already gone is success.
                return Ok(());
            }
            Err(map_ssh_failure("destroy", &out))
        })
    }

    fn status<'a>(
        &'a self,
        handle: EnvironmentHandle,
    ) -> DriverFuture<'a, EnvironmentStatusSnapshot> {
        Box::pin(async move {
            let vm_name = handle
                .driver_state
                .get("vmName")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    EnvironmentProviderError::new(
                        EnvironmentProviderErrorCode::InvalidRequest,
                        "exe.dev handle missing vmName",
                        Some("missing_vm_name".into()),
                    )
                })?;
            let ssh_host = match handle.driver_state.get("sshHost").and_then(Value::as_str) {
                Some(raw) => validate_ssh_host(raw)?,
                None => self.default_ssh_host.clone(),
            };

            let out = self.run_ssh(build_status_args(&ssh_host)).await?;
            if !out.success {
                return Err(map_ssh_failure("status", &out));
            }
            let status = parse_vm_status_from_ls(&out.stdout, vm_name);
            Ok(EnvironmentStatusSnapshot {
                status,
                session: None,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct MockRunner {
        calls: Mutex<Vec<Vec<String>>>,
        responses: Mutex<Vec<ExeDevCommandOutput>>,
    }

    impl MockRunner {
        fn new(responses: Vec<ExeDevCommandOutput>) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                responses: Mutex::new(responses),
            }
        }

        fn recorded_calls(&self) -> Vec<Vec<String>> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl ExeDevCommandRunner for MockRunner {
        fn run(&self, args: &[String]) -> Result<ExeDevCommandOutput, String> {
            self.calls.lock().unwrap().push(args.to_vec());
            let mut queue = self.responses.lock().unwrap();
            if queue.is_empty() {
                Ok(ExeDevCommandOutput {
                    success: true,
                    status_code: Some(0),
                    stdout: String::new(),
                    stderr: String::new(),
                })
            } else {
                Ok(queue.remove(0))
            }
        }
    }

    fn ok_out(stdout: &str) -> ExeDevCommandOutput {
        ExeDevCommandOutput {
            success: true,
            status_code: Some(0),
            stdout: stdout.into(),
            stderr: String::new(),
        }
    }

    fn err_out(stderr: &str) -> ExeDevCommandOutput {
        ExeDevCommandOutput {
            success: false,
            status_code: Some(1),
            stdout: String::new(),
            stderr: stderr.into(),
        }
    }

    #[tokio::test]
    async fn exe_dev_driver_full_lifecycle_and_preview_urls() {
        let mock = Arc::new(MockRunner::new(vec![
            // create
            ok_out("created vm dev-ws-1\n"),
            // status (running)
            ok_out(r#"[{"name":"dev-ws-1","status":"running"}]"#),
            // resume probe
            ok_out(""),
            // destroy (first call succeeds)
            ok_out("removed dev-ws-1\n"),
            // destroy (second call idempotent not found)
            err_out("vm dev-ws-1 not found"),
            // status after destroy
            ok_out("[]"),
        ]));

        let driver = ExeDevEnvironmentDriver::with_runner(
            EXE_DEV_DRIVER_ID,
            DEFAULT_EXE_DEV_SSH_HOST,
            6768,
            mock.clone(),
        );

        assert_eq!(driver.id(), "exe-dev");
        assert_eq!(driver.kind(), EnvironmentProviderKind::CloudVm);
        let caps = driver.capabilities();
        assert!(caps.supports_ssh_tunnel);
        assert!(caps.fs_persist_on_stop);
        assert!(!caps.memory_pause);

        let ready = driver
            .create(EnvironmentCreateSpec {
                workspace_id: "ws-1".into(),
                workspace_name: Some("WS 1".into()),
                project_id: None,
                machine_size: None,
                region: None,
                repo_url: None,
                repo_ref: None,
                driver_options: BTreeMap::from([
                    ("vmNamePrefix".into(), Value::String("dev".into())),
                    ("baseImage".into(), Value::String("ubuntu-24.04".into())),
                    ("remotePort".into(), Value::Number(7000u64.into())),
                ]),
            })
            .await
            .unwrap();

        assert_eq!(ready.handle.driver_id, "exe-dev");
        assert_eq!(ready.handle.environment_id, "exe-dev:dev-ws-1");
        assert_eq!(ready.endpoint, "ssh://dev-ws-1.exe.xyz:7000");
        assert_eq!(
            preview_url_from_handle(&ready.handle, None).unwrap(),
            "https://dev-ws-1.exe.xyz"
        );
        assert_eq!(
            preview_url_from_handle(&ready.handle, Some(3000)).unwrap(),
            "https://dev-ws-1.exe.xyz:3000"
        );

        let status = driver.status(ready.handle.clone()).await.unwrap();
        assert_eq!(status.status, EnvironmentStatus::Running);

        let suspended = driver.suspend(ready.handle.clone()).await.unwrap();
        assert_eq!(suspended.status, EnvironmentStatus::Suspended);

        let resumed = driver.resume(ready.handle.clone()).await.unwrap();
        assert_eq!(resumed.endpoint, "ssh://dev-ws-1.exe.xyz:7000");

        // Destroy + idempotent second destroy
        driver.destroy(ready.handle.clone()).await.unwrap();
        driver.destroy(ready.handle.clone()).await.unwrap();

        let after = driver.status(ready.handle).await.unwrap();
        assert_eq!(after.status, EnvironmentStatus::Destroyed);

        let calls = mock.recorded_calls();
        assert_eq!(calls.len(), 6);
        assert!(calls[0].ends_with(&[
            "--".to_string(),
            "exe.dev".to_string(),
            "new".to_string(),
            "--name".to_string(),
            "dev-ws-1".to_string(),
            "--image".to_string(),
            "ubuntu-24.04".to_string()
        ]));
        assert!(calls[2].ends_with(&[
            "--".to_string(),
            "dev-ws-1.exe.xyz".to_string(),
            "true".to_string()
        ]));
        assert!(calls[3].ends_with(&[
            "--".to_string(),
            "exe.dev".to_string(),
            "rm".to_string(),
            "dev-ws-1".to_string()
        ]));
    }

    #[tokio::test]
    async fn exe_dev_driver_rejects_non_exe_xyz_preview_templates_and_bad_ssh_hosts() {
        let driver = ExeDevEnvironmentDriver::with_runner(
            EXE_DEV_DRIVER_ID,
            DEFAULT_EXE_DEV_SSH_HOST,
            6768,
            Arc::new(MockRunner::new(vec![])),
        );

        let err = driver
            .create(EnvironmentCreateSpec {
                workspace_id: "ws-1".into(),
                workspace_name: None,
                project_id: None,
                machine_size: None,
                region: None,
                repo_url: None,
                repo_ref: None,
                driver_options: BTreeMap::from([(
                    "previewUrlTemplate".into(),
                    Value::String("https://{vm}.evil.example".into()),
                )]),
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, EnvironmentProviderErrorCode::InvalidRequest);

        let bad_host = driver
            .create(EnvironmentCreateSpec {
                workspace_id: "ws-1".into(),
                workspace_name: None,
                project_id: None,
                machine_size: None,
                region: None,
                repo_url: None,
                repo_ref: None,
                driver_options: BTreeMap::from([(
                    "sshHost".into(),
                    Value::String("-oProxyCommand=evil".into()),
                )]),
            })
            .await
            .unwrap_err();
        assert_eq!(bad_host.code, EnvironmentProviderErrorCode::InvalidRequest);
    }
}
