//! Thread-safe state-machine orchestrator and step runner for 1-click PR verification.
//!
//! Coordinates runtime provisioning, branch checkout, checklist execution,
//! walkthrough frame/video assembly, Markdown report rendering, and optional
//! idempotent PR comment publishing. All command outputs are secret-redacted
//! and tail-bounded before persistence or IPC serialization.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::net::{IpAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use url::{Host, Url};
use uuid::Uuid;

use crate::computer_targets::{Runtime as ContainerRuntime, Target as ComputerTarget};

use super::plan::{
    is_loopback_ip, validate_and_resolve_plan, validate_http_url, validate_vm_id,
    BrowserFlowAction, BrowserFlowSpec, HttpHealthCheckSpec, ShellCommandSpec,
    ValidatedVerifyPlan, VerifyPrRequest, VerifyRuntimeAvailability, VerifyStepKind,
    VerifyTargetRuntime, VisualAssertSpec,
};
use super::recorder::{
    ensure_private_dir, prune_old_runs_preserving, FrameFormat, WalkthroughArtifact,
    WalkthroughRecorder, DEFAULT_MAX_RETAINED_RUNS,
};
use super::report::{
    publish_idempotent_pr_comment, render_pr_verification_markdown, PrCommentPublication,
    PublishCommentRequest,
};

pub const DEFAULT_OUTPUT_TAIL_BYTES: usize = 16 * 1024;
const MAX_IN_MEMORY_RUNS: usize = 50;
const MAX_CONCURRENT_ACTIVE_RUNS: usize = 4;
const PIPE_READ_CAP_BYTES: usize = 256 * 1024;
const PIPE_DRAIN_DEADLINE_NORMAL: Duration = Duration::from_secs(2);
const PIPE_DRAIN_DEADLINE_ABORT: Duration = Duration::from_millis(500);

/// Lifecycle states of a PR verification run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VerifyPrRunState {
    Queued,
    ProvisioningVm,
    BootingBranch,
    RunningChecklist,
    RecordingWalkthrough,
    PublishingReport,
    Passed,
    Failed,
    Cancelled,
}

impl VerifyPrRunState {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Passed | Self::Failed | Self::Cancelled)
    }
}

/// Execution state of an individual checklist step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VerifyStepStatus {
    Pending,
    Running,
    Passed,
    Failed,
    Skipped,
    Cancelled,
}

/// Timestamped state-machine transition entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyStateTransition {
    pub state: VerifyPrRunState,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Metadata for the provisioned execution runtime.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeProvisionHandle {
    pub runtime: VerifyTargetRuntime,
    pub runtime_id: String,
    pub working_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_out_sha: Option<String>,
}

/// Captured per-step result with redacted, bounded output tails.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyStepResult {
    pub step_id: String,
    pub label: String,
    pub kind: String,
    pub status: VerifyStepStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    pub stdout_tail: String,
    pub stderr_tail: String,
    pub output_truncated: bool,
    pub frame_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Complete snapshot of a live or completed PR verification run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyPrRunRecord {
    pub run_id: String,
    pub request: VerifyPrRequest,
    pub state: VerifyPrRunState,
    pub state_history: Vec<VerifyStateTransition>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_handle: Option<RuntimeProvisionHandle>,
    pub steps: Vec<VerifyStepResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub walkthrough: Option<WalkthroughArtifact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown_report: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_comment: Option<PrCommentPublication>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Sanitized run summary returned by list queries, omitting raw local workspace
/// paths, command arguments, and stdout/stderr log tails.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyPrRunSummary {
    pub run_id: String,
    pub repo_slug: String,
    pub pr_number: u64,
    pub branch: String,
    pub head_sha: String,
    pub target_runtime: VerifyTargetRuntime,
    pub state: VerifyPrRunState,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub total_steps: usize,
    pub passed_steps: usize,
    pub failed_steps: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_comment: Option<PrCommentPublication>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl VerifyPrRunSummary {
    pub fn from_record(record: &VerifyPrRunRecord) -> Self {
        let passed_steps = record
            .steps
            .iter()
            .filter(|s| s.status == VerifyStepStatus::Passed)
            .count();
        let failed_steps = record
            .steps
            .iter()
            .filter(|s| s.status == VerifyStepStatus::Failed)
            .count();
        let head_sha = record
            .runtime_handle
            .as_ref()
            .and_then(|h| h.checked_out_sha.clone())
            .unwrap_or_else(|| record.request.head_sha.clone());
        Self {
            run_id: record.run_id.clone(),
            repo_slug: record.request.repo_slug.clone(),
            pr_number: record.request.pr_number,
            branch: record.request.branch.clone(),
            head_sha,
            target_runtime: record.request.target_runtime,
            state: record.state,
            created_at: record.created_at.clone(),
            updated_at: record.updated_at.clone(),
            finished_at: record.finished_at.clone(),
            duration_ms: record.duration_ms,
            total_steps: record.steps.len(),
            passed_steps,
            failed_steps,
            pr_comment: record.pr_comment.clone(),
            error: record.error.clone(),
        }
    }
}

/// Captured frame bytes returned by a backend execution step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedFramePayload {
    pub label: String,
    pub bytes: Vec<u8>,
    pub format: FrameFormat,
}

/// Result returned by a backend for a single checklist step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepExecutionOutcome {
    pub passed: bool,
    pub exit_code: Option<i32>,
    pub http_status: Option<u16>,
    pub stdout: String,
    pub stderr: String,
    pub frames: Vec<CapturedFramePayload>,
    pub error: Option<String>,
}

/// Result returned by a backend after checking out the PR branch/SHA.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutOutcome {
    pub checked_out_sha: String,
    pub working_dir: Option<String>,
    pub boot_frame: Option<CapturedFramePayload>,
}

/// Read-only context passed to backend implementations.
#[derive(Debug, Clone)]
pub struct VerifyBackendContext {
    pub run_id: String,
    pub plan: ValidatedVerifyPlan,
    pub artifact_dir: PathBuf,
}

/// Clean execution backend trait so deterministic unit tests exercise the full
/// state machine without spawning external VMs or network calls.
pub trait VerifyExecutionBackend: Send + Sync {
    fn provision_runtime(&self, ctx: &VerifyBackendContext) -> Result<RuntimeProvisionHandle>;
    fn checkout_branch(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
    ) -> Result<CheckoutOutcome>;
    fn run_shell_step(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &ShellCommandSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome>;
    fn run_http_health_check(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &HttpHealthCheckSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome>;
    fn run_browser_flow(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &BrowserFlowSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome>;
    fn run_visual_assert(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &VisualAssertSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome>;
    fn publish_pr_comment(&self, req: &PublishCommentRequest) -> Result<PrCommentPublication>;

    fn ffmpeg_binary(&self) -> Option<PathBuf> {
        crate::binpath::resolve("ffmpeg")
    }

    fn cleanup_runtime(&self, _ctx: &VerifyBackendContext, _handle: &RuntimeProvisionHandle) {}
}

struct RedactionRule {
    regex: Regex,
    replacement: &'static str,
}

static SECRET_RULES: LazyLock<Vec<RedactionRule>> = LazyLock::new(|| {
    let patterns: &[(&str, &str)] = &[
        (r"github_pat_[A-Za-z0-9_]{12,}", "[REDACTED_GH_TOKEN]"),
        (r"\bgh[pousr]_[A-Za-z0-9_]{16,}\b", "[REDACTED_GH_TOKEN]"),
        (r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b", "[REDACTED_API_KEY]"),
        (r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b", "[REDACTED_SLACK_TOKEN]"),
        (r"\bAKIA[0-9A-Z]{16}\b", "[REDACTED_AWS_KEY]"),
        // JSON double-quoted key-value pairs ("password": "...", "token": "...", etc.)
        (
            r#"(?i)("(?:[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|authorization))"\s*:\s*)"(?:[^"\\]|\\.)*""#,
            r#"${1}"[REDACTED]""#,
        ),
        // Single-quoted key-value pairs ('password': '...', 'token': '...', etc.)
        (
            r#"(?i)('(?:[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|authorization))'\s*:\s*)'(?:[^'\\]|\\.)*'"#,
            "${1}'[REDACTED]'",
        ),
        (
            r#"(?i)(authorization\s*:\s*(?:bearer|basic|token)\s+)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']+)"#,
            "${1}[REDACTED]",
        ),
        (
            r"(?i)(\bbearer\s+)[A-Za-z0-9._~+/=-]{16,}",
            "${1}[REDACTED]",
        ),
        (
            r"(https?://)([^:@/\s]+):([^@/\s]+)@",
            "${1}[REDACTED]:[REDACTED]@",
        ),
        // Quoted and unquoted key=value / key:value secret assignments
        (
            r#"(?i)\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_KEY)\s*[=:]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'`,;}\]]+)"#,
            "${1}[REDACTED]",
        ),
    ];
    patterns
        .iter()
        .filter_map(|(pat, rep)| {
            Regex::new(pat).ok().map(|regex| RedactionRule {
                regex,
                replacement: rep,
            })
        })
        .collect()
});

/// Scrub known token, API key, credential URL, and secret assignment patterns.
pub fn redact_secrets(input: &str) -> String {
    let mut scrubbed = crate::github_pat::redact(input);
    for rule in SECRET_RULES.iter() {
        if rule.regex.is_match(&scrubbed) {
            scrubbed = rule
                .regex
                .replace_all(&scrubbed, rule.replacement)
                .into_owned();
        }
    }
    scrubbed
}

/// Redact secrets and return at most the trailing `max_bytes` on a UTF-8 char boundary.
pub fn bounded_redacted_tail(raw: &str, max_bytes: usize) -> (String, bool) {
    let scrubbed = redact_secrets(raw);
    if scrubbed.len() <= max_bytes {
        return (scrubbed, false);
    }
    let mut start = scrubbed.len().saturating_sub(max_bytes);
    while start < scrubbed.len() && !scrubbed.is_char_boundary(start) {
        start += 1;
    }
    (scrubbed[start..].to_string(), true)
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339()
}

#[derive(Debug)]
struct IsolatedWorktree {
    parent_dir: PathBuf,
}

impl Drop for IsolatedWorktree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.parent_dir);
    }
}

/// Safe non-secret host environment variables forwarded to isolated local-host
/// PR verification steps (deliberately excludes API tokens, cloud credentials,
/// SSH agent sockets, and GitHub tokens).
const VERIFY_SAFE_HOST_ENV_ALLOWLIST: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "NVM_DIR",
    "VOLTA_HOME",
    "PNPM_HOME",
    "GOPATH",
    "GOROOT",
    "VIRTUAL_ENV",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "SYSTEMROOT",
    "COMSPEC",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
];

fn kill_process_group_by_id(pgid_raw: u32) {
    #[cfg(unix)]
    {
        let pgid = pgid_raw as libc::pid_t;
        if pgid > 0 {
            // SAFETY: caller spawned the child as leader of its own process group (`process_group(0)`).
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pgid_raw;
    }
}

fn kill_process_group_and_reap(child: &mut Child) {
    kill_process_group_by_id(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

/// Validate that a verification target URL is loopback-only both syntactically
/// and after DNS resolution (rejecting private, link-local, metadata, or external IPs).
fn validate_resolved_loopback_url(raw: &str) -> Result<Url> {
    let clean = validate_http_url(raw, "Verification URL")?;
    let parsed = Url::parse(&clean).context("parse verification URL")?;
    let port = parsed.port_or_known_default().unwrap_or(80);
    match parsed.host() {
        Some(Host::Ipv4(ip)) => {
            if !is_loopback_ip(IpAddr::V4(ip)) {
                bail!("Refusing non-loopback IPv4 target '{ip}'.");
            }
        }
        Some(Host::Ipv6(ip)) => {
            if !is_loopback_ip(IpAddr::V6(ip)) {
                bail!("Refusing non-loopback IPv6 target '{ip}'.");
            }
        }
        Some(Host::Domain(domain)) => {
            if !domain.eq_ignore_ascii_case("localhost") {
                bail!("Refusing non-loopback host '{domain}'.");
            }
            let addrs: Vec<_> = (domain, port)
                .to_socket_addrs()
                .with_context(|| format!("failed to resolve loopback host '{domain}'"))?
                .collect();
            if addrs.is_empty() {
                bail!("Loopback host '{domain}' did not resolve to any address.");
            }
            for addr in addrs {
                if !is_loopback_ip(addr.ip()) {
                    bail!(
                        "Refusing target '{domain}' because it resolved to non-loopback address '{}'.",
                        addr.ip()
                    );
                }
            }
        }
        None => bail!("Verification URL must include a hostname."),
    }
    Ok(parsed)
}

/// Result of executing a single command inside an authenticated guest VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestCommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub cancelled: bool,
}

/// Verified handle for a running, authenticated guest VM session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestVmSession {
    pub runtime: VerifyTargetRuntime,
    /// Authenticated immutable target identifier (e.g. 64-hex container ID or cloud workspace ID).
    pub vm_id: String,
    /// Transport mechanism backing this session (e.g. `"docker"`, `"podman"`, `"cloud-ssh"`).
    pub transport_kind: String,
    /// Guest temp root used for isolated `/tmp/terminalx-verify-<run_id>` checkouts.
    pub guest_root: String,
}

/// Structured command execution request dispatched into a guest VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestExecRequest {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
}

/// Transport abstraction for authenticating to and executing commands inside an
/// isolated TerminalX Local VM (Docker/Podman container) or Cloud VM
/// (TerminalX-managed authenticated SSH workspace).
pub trait GuestCommandTransport: Send + Sync {
    /// Verify that `vm_id` for `runtime` exists, is owned/authenticated by
    /// TerminalX, and is currently running and reachable. Must fail closed when
    /// the VM is missing, stopped, or unauthenticated.
    fn verify_and_connect(
        &self,
        runtime: VerifyTargetRuntime,
        vm_id: &str,
    ) -> Result<GuestVmSession>;

    /// Stream a host-generated git bundle file into the guest at `guest_bundle_path`.
    fn sync_repo_bundle(
        &self,
        session: &GuestVmSession,
        local_bundle_path: &Path,
        guest_bundle_path: &str,
        timeout: Duration,
        cancel: &AtomicBool,
    ) -> Result<()>;

    /// Execute a command directly inside the authenticated guest VM with
    /// scrubbed environment, bounded stdout/stderr tails, timeout, and
    /// cooperative cancellation.
    fn exec_in_guest(
        &self,
        session: &GuestVmSession,
        req: &GuestExecRequest,
        cancel: &AtomicBool,
    ) -> Result<GuestCommandOutput>;

    /// Read-only probe reporting currently available bound guest VM runtimes.
    fn probe_available_runtimes(&self) -> VerifyRuntimeAvailability {
        VerifyRuntimeAvailability::default()
    }
}

/// Safely single-quote a string for POSIX shells (used exclusively when OpenSSH
/// joins remote command arguments before passing them to the remote shell).
pub fn posix_shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

const GUEST_VERIFY_TMP_PREFIX: &str = "/tmp/terminalx-verify-";
const GUEST_SAFE_LOCAL_VM_PATH: &str =
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/cua/.local/bin";
const GUEST_SAFE_CLOUD_VM_PATH: &str =
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const MAX_SSH_CONF_BYTES: u64 = 64 * 1024;

fn guest_scrubbed_env() -> Vec<(String, String)> {
    vec![
        ("CI".to_string(), "1".to_string()),
        ("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()),
        ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
        ("GIT_CONFIG_GLOBAL".to_string(), "/dev/null".to_string()),
        ("GIT_ALLOW_PROTOCOL".to_string(), "none".to_string()),
    ]
}

fn is_valid_cloud_workspace_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

fn is_valid_env_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && !key.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn guest_verify_root(run_id: &str) -> Result<String> {
    let trimmed = run_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        bail!("Invalid verification run identifier for guest isolation path.");
    }
    Ok(format!("{GUEST_VERIFY_TMP_PREFIX}{trimmed}"))
}

fn validate_guest_verify_path(path: &str) -> Result<()> {
    if !path.starts_with(GUEST_VERIFY_TMP_PREFIX)
        || path.len() > 256
        || path.contains("..")
        || path.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        bail!("Guest verification path escaped isolated /tmp/terminalx-verify-* root.");
    }
    Ok(())
}

fn resolve_guest_step_cwd(base_dir: &str, cwd_relative: Option<&str>) -> Result<String> {
    validate_guest_verify_path(base_dir)?;
    let Some(rel) = cwd_relative.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(base_dir.to_string());
    };
    if rel.starts_with('/')
        || rel.contains('\\')
        || rel.chars().any(|c| c.is_control())
    {
        bail!("Guest step working directory must be a safe relative POSIX path.");
    }
    let mut parts = Vec::new();
    for segment in rel.split('/') {
        match segment {
            "" | "." => continue,
            ".." => bail!("Guest step working directory must not traverse outside the checkout."),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return Ok(base_dir.to_string());
    }
    Ok(format!(
        "{}/{}",
        base_dir.trim_end_matches('/'),
        parts.join("/")
    ))
}

fn validate_guest_source_dir(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('/')
        || trimmed.len() > 1024
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_control())
    {
        bail!("Cloud workspace path must be an absolute POSIX path without traversal.");
    }
    Ok(trimmed.to_string())
}

/// Read-only, symlink-safe discovery of TerminalX-managed Cloud Workspace SSH
/// configs under `<ssh_dir>/terminalx/*.conf` (written by `workspace_ssh::install`).
pub(crate) fn find_managed_cloud_ssh_configs(ssh_terminalx_dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(dir_meta) = std::fs::symlink_metadata(ssh_terminalx_dir) else {
        return Vec::new();
    };
    if !dir_meta.is_dir() || dir_meta.file_type().is_symlink() {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(ssh_terminalx_dir) else {
        return Vec::new();
    };
    let mut found: Vec<(std::time::SystemTime, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("conf") {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_SSH_CONF_BYTES {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let mut lines = content.lines().map(str::trim).filter(|l| !l.is_empty());
        if lines.next() != Some("# TerminalX workspace SSH") {
            continue;
        }
        let workspace_id = lines.find_map(|line| {
            let alias = line.strip_prefix("Host ")?.trim();
            let id = alias.strip_suffix(".terminalx")?;
            is_valid_cloud_workspace_id(id).then(|| id.to_string())
        });
        if let Some(id) = workspace_id {
            let modified = meta
                .modified()
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            found.push((modified, id, path));
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    found
        .into_iter()
        .map(|(_, id, path)| (id, path))
        .collect()
}

/// Read-only probe reporting whether a bound Local VM or Cloud VM runtime is
/// currently available on this machine.
pub fn verify_pr_runtime_availability() -> VerifyRuntimeAvailability {
    TerminalXGuestTransport::new().probe_available_runtimes()
}

/// Production guest command transport bridging TerminalX's Local VM container
/// runtime (`docker` / `podman`, `ai.terminalx.computer=1`) and authenticated
/// Cloud Workspace SSH configs (`~/.ssh/terminalx/*.conf`).
#[derive(Debug, Default)]
pub struct TerminalXGuestTransport {
    ssh_terminalx_dir: Option<PathBuf>,
}

impl TerminalXGuestTransport {
    pub fn new() -> Self {
        Self {
            ssh_terminalx_dir: None,
        }
    }

    pub fn with_ssh_dir(ssh_terminalx_dir: PathBuf) -> Self {
        Self {
            ssh_terminalx_dir: Some(ssh_terminalx_dir),
        }
    }

    fn effective_ssh_terminalx_dir(&self) -> Option<PathBuf> {
        if let Some(dir) = &self.ssh_terminalx_dir {
            return Some(dir.clone());
        }
        dirs::home_dir().map(|home| home.join(".ssh").join("terminalx"))
    }

    fn resolve_local_vm_container(vm_id: &str) -> Result<(ContainerRuntime, String, PathBuf)> {
        if vm_id == crate::container_vm::CONTAINER {
            let target = crate::container_vm::default_target().map_err(|err| {
                anyhow!(
                    "Local VM is not running or unavailable ({}); refusing to fall back to host execution.",
                    redact_secrets(&format!("{err:#}"))
                )
            })?;
            let path = crate::container_vm::selected_runtime(&target).map_err(|err| {
                anyhow!(
                    "Local VM container could not be authenticated ({}); refusing to fall back to host execution.",
                    redact_secrets(&format!("{err:#}"))
                )
            })?;
            let ComputerTarget::LinuxContainer { runtime, id } = target else {
                bail!("Local VM did not resolve to an isolated Linux container; refusing to fall back to host execution.");
            };
            return Ok((runtime, id, path));
        }

        if vm_id.len() == 64 && vm_id.bytes().all(|b| b.is_ascii_hexdigit()) {
            let mut last_err = None;
            for runtime in [ContainerRuntime::Docker, ContainerRuntime::Podman] {
                let target = ComputerTarget::LinuxContainer {
                    runtime,
                    id: vm_id.to_string(),
                };
                match crate::container_vm::selected_runtime(&target) {
                    Ok(path) => return Ok((runtime, vm_id.to_string(), path)),
                    Err(err) => last_err = Some(err),
                }
            }
            let detail = last_err
                .map(|e| redact_secrets(&format!("{e:#}")))
                .unwrap_or_else(|| "container runtime unavailable".to_string());
            bail!(
                "Local VM container '{}' is not running or not owned by TerminalX ({detail}); refusing to fall back to host execution.",
                &vm_id[..12]
            );
        }

        bail!(
            "Local VM '{}' is not a running, TerminalX-owned guest container; start the Local VM or bind a valid container ID. Refusing to fall back to host execution.",
            redact_secrets(vm_id)
        );
    }

    fn resolve_session_container(session: &GuestVmSession) -> Result<(PathBuf, String)> {
        let runtime = match session.transport_kind.as_str() {
            "docker" => ContainerRuntime::Docker,
            "podman" => ContainerRuntime::Podman,
            other => bail!("Unsupported Local VM container transport '{other}'."),
        };
        let target = ComputerTarget::LinuxContainer {
            runtime,
            id: session.vm_id.clone(),
        };
        let path = crate::container_vm::selected_runtime(&target).with_context(|| {
            "Local VM container stopped or changed identity during verification; refusing to fall back to host execution"
        })?;
        Ok((path, session.vm_id.clone()))
    }

    fn resolve_cloud_ssh_config(&self, vm_id: &str) -> Result<(PathBuf, PathBuf)> {
        if !is_valid_cloud_workspace_id(vm_id) {
            bail!(
                "Cloud VM '{}' is not a valid cloud workspace identifier; refusing to fall back to host execution.",
                redact_secrets(vm_id)
            );
        }
        let ssh_bin = crate::binpath::resolve("ssh").ok_or_else(|| {
            anyhow!(
                "OpenSSH client ('ssh') is not available on PATH for Cloud VM execution; refusing to fall back to host execution."
            )
        })?;
        let Some(dir) = self.effective_ssh_terminalx_dir() else {
            bail!(
                "Could not locate TerminalX SSH config directory for Cloud VM '{}'; refusing to fall back to host execution.",
                redact_secrets(vm_id)
            );
        };
        let conf_path = find_managed_cloud_ssh_configs(&dir)
            .into_iter()
            .find(|(id, _)| id == vm_id)
            .map(|(_, path)| path)
            .ok_or_else(|| {
                anyhow!(
                    "Cloud VM '{}' is not authenticated for TerminalX SSH access (enable SSH for this cloud workspace first); refusing to fall back to host execution.",
                    redact_secrets(vm_id)
                )
            })?;
        Ok((ssh_bin, conf_path))
    }

    fn build_cloud_remote_command(req: &GuestExecRequest) -> Result<String> {
        if req.program.is_empty()
            || req.program.len() > 512
            || req
                .program
                .chars()
                .any(|c| c.is_control() || c.is_whitespace())
        {
            bail!("Invalid guest program name.");
        }
        let mut parts = vec![
            "exec".to_string(),
            "/usr/bin/env".to_string(),
            "-i".to_string(),
            posix_shell_quote(&format!("PATH={GUEST_SAFE_CLOUD_VM_PATH}")),
        ];
        for (key, val) in &req.env {
            if !is_valid_env_key(key) || val.chars().any(|c| c.is_control()) {
                bail!("Invalid guest environment entry.");
            }
            parts.push(posix_shell_quote(&format!("{key}={val}")));
        }
        parts.push("--".to_string());
        parts.push(posix_shell_quote(&req.program));
        for arg in &req.args {
            parts.push(posix_shell_quote(arg));
        }
        let exec_cmd = parts.join(" ");
        if let Some(cwd) = req.cwd.as_deref() {
            if cwd.is_empty() || cwd.chars().any(|c| c.is_control()) {
                bail!("Invalid guest working directory.");
            }
            Ok(format!("cd {} && {exec_cmd}", posix_shell_quote(cwd)))
        } else {
            Ok(exec_cmd)
        }
    }
}

impl GuestCommandTransport for TerminalXGuestTransport {
    fn verify_and_connect(
        &self,
        runtime: VerifyTargetRuntime,
        vm_id: &str,
    ) -> Result<GuestVmSession> {
        let clean_id = validate_vm_id(vm_id)?;
        let never_cancel = AtomicBool::new(false);
        match runtime {
            VerifyTargetRuntime::LocalHost => {
                bail!("Guest transport cannot be used for LocalHost runtime.");
            }
            VerifyTargetRuntime::LocalVm => {
                let (container_runtime, exact_id, _bin_path) =
                    Self::resolve_local_vm_container(&clean_id)?;
                let session = GuestVmSession {
                    runtime: VerifyTargetRuntime::LocalVm,
                    vm_id: exact_id,
                    transport_kind: container_runtime.name().to_string(),
                    guest_root: "/tmp".to_string(),
                };
                let probe = self.exec_in_guest(
                    &session,
                    &GuestExecRequest {
                        program: "/usr/bin/env".to_string(),
                        args: vec!["true".to_string()],
                        cwd: Some("/tmp".to_string()),
                        env: guest_scrubbed_env(),
                        timeout: Duration::from_secs(10),
                    },
                    &never_cancel,
                )?;
                if probe.timed_out || probe.exit_code != Some(0) {
                    let detail = redact_secrets(probe.stderr.trim());
                    bail!(
                        "Local VM connectivity check failed ({}); refusing to fall back to host execution.",
                        if detail.is_empty() {
                            "guest did not respond".to_string()
                        } else {
                            detail
                        }
                    );
                }
                Ok(session)
            }
            VerifyTargetRuntime::CloudVm => {
                let (ssh_bin, conf_path) = self.resolve_cloud_ssh_config(&clean_id)?;
                let mut cmd = Command::new(ssh_bin);
                cmd.arg("-F")
                    .arg(&conf_path)
                    .args([
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=10",
                        "-o",
                        "StrictHostKeyChecking=yes",
                        "-T",
                        "--",
                        &format!("{clean_id}.terminalx"),
                        "/usr/bin/env true",
                    ])
                    .env("PATH", crate::binpath::login_path())
                    .stdin(Stdio::null());
                let probe = run_child_bounded(&mut cmd, Duration::from_secs(15), &never_cancel)?;
                if probe.timed_out || probe.exit_code != Some(0) {
                    let detail = redact_secrets(probe.stderr.trim());
                    bail!(
                        "Cloud VM '{}' is not running or unreachable over TerminalX SSH ({}); refusing to fall back to host execution.",
                        redact_secrets(&clean_id),
                        if detail.is_empty() {
                            "connection failed".to_string()
                        } else {
                            detail
                        }
                    );
                }
                Ok(GuestVmSession {
                    runtime: VerifyTargetRuntime::CloudVm,
                    vm_id: clean_id,
                    transport_kind: "cloud-ssh".to_string(),
                    guest_root: "/tmp".to_string(),
                })
            }
        }
    }

    fn sync_repo_bundle(
        &self,
        session: &GuestVmSession,
        local_bundle_path: &Path,
        guest_bundle_path: &str,
        timeout: Duration,
        cancel: &AtomicBool,
    ) -> Result<()> {
        validate_guest_verify_path(guest_bundle_path)?;
        let guest_parent = guest_bundle_path
            .rsplit_once('/')
            .map(|(p, _)| p)
            .ok_or_else(|| anyhow!("Guest bundle path must have a parent directory."))?;
        validate_guest_verify_path(guest_parent)?;

        let file = std::fs::File::open(local_bundle_path)
            .context("open staged verification git bundle on host")?;

        let mut cmd = match session.runtime {
            VerifyTargetRuntime::LocalVm => {
                let (bin_path, container_id) = Self::resolve_session_container(session)?;
                let mut c = Command::new(bin_path);
                c.args([
                    "exec",
                    "-i",
                    "-u",
                    "cua",
                    &container_id,
                    "/bin/sh",
                    "-c",
                    r#"umask 077 && mkdir -p -- "$1" && cat > "$2""#,
                    "_",
                    guest_parent,
                    guest_bundle_path,
                ])
                .env("PATH", crate::binpath::login_path())
                .stdin(Stdio::from(file));
                c
            }
            VerifyTargetRuntime::CloudVm => {
                let (ssh_bin, conf_path) = self.resolve_cloud_ssh_config(&session.vm_id)?;
                let remote_cmd = format!(
                    "umask 077 && mkdir -p -- {} && cat > {}",
                    posix_shell_quote(guest_parent),
                    posix_shell_quote(guest_bundle_path)
                );
                let mut c = Command::new(ssh_bin);
                c.arg("-F")
                    .arg(&conf_path)
                    .args([
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=15",
                        "-o",
                        "StrictHostKeyChecking=yes",
                        "-T",
                        "--",
                        &format!("{}.terminalx", session.vm_id),
                        &remote_cmd,
                    ])
                    .env("PATH", crate::binpath::login_path())
                    .stdin(Stdio::from(file));
                c
            }
            VerifyTargetRuntime::LocalHost => {
                bail!("sync_repo_bundle is only valid for guest VM runtimes.");
            }
        };

        let out = run_child_bounded(&mut cmd, timeout, cancel)?;
        if out.cancelled {
            bail!("Verification run was cancelled while syncing repository bundle to guest.");
        }
        if out.timed_out {
            bail!("Timed out syncing repository bundle into guest VM.");
        }
        if out.exit_code != Some(0) {
            let detail = redact_secrets(out.stderr.trim());
            bail!(
                "Failed to sync repository bundle into guest VM: {}",
                if detail.is_empty() {
                    format!("exit {:?}", out.exit_code)
                } else {
                    detail
                }
            );
        }
        Ok(())
    }

    fn exec_in_guest(
        &self,
        session: &GuestVmSession,
        req: &GuestExecRequest,
        cancel: &AtomicBool,
    ) -> Result<GuestCommandOutput> {
        if cancel.load(Ordering::SeqCst) {
            return Ok(GuestCommandOutput {
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
                cancelled: true,
            });
        }
        if req.program.is_empty()
            || req.program.len() > 512
            || req
                .program
                .chars()
                .any(|c| c.is_control() || c.is_whitespace())
        {
            bail!("Invalid guest command executable.");
        }
        for (key, val) in &req.env {
            if !is_valid_env_key(key) || val.chars().any(|c| c.is_control()) {
                bail!("Invalid guest environment entry.");
            }
        }

        let mut cmd = match session.runtime {
            VerifyTargetRuntime::LocalVm => {
                let (bin_path, container_id) = Self::resolve_session_container(session)?;
                let mut c = Command::new(bin_path);
                c.args(["exec", "-u", "cua"]);
                if let Some(cwd) = req.cwd.as_deref() {
                    if cwd.is_empty() || cwd.chars().any(|ch| ch.is_control()) {
                        bail!("Invalid guest working directory.");
                    }
                    c.args(["-w", cwd]);
                }
                c.arg(&container_id);
                c.args([
                    "/usr/bin/env",
                    "-i",
                    &format!("PATH={GUEST_SAFE_LOCAL_VM_PATH}"),
                    "HOME=/home/cua",
                    "USER=cua",
                ]);
                for (key, val) in &req.env {
                    c.arg(format!("{key}={val}"));
                }
                c.arg("--");
                c.arg(&req.program);
                c.args(&req.args);
                c.env("PATH", crate::binpath::login_path())
                    .stdin(Stdio::null());
                c
            }
            VerifyTargetRuntime::CloudVm => {
                let (ssh_bin, conf_path) = self.resolve_cloud_ssh_config(&session.vm_id)?;
                let remote_cmd = Self::build_cloud_remote_command(req)?;
                let mut c = Command::new(ssh_bin);
                c.arg("-F")
                    .arg(&conf_path)
                    .args([
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=15",
                        "-o",
                        "StrictHostKeyChecking=yes",
                        "-T",
                        "--",
                        &format!("{}.terminalx", session.vm_id),
                        &remote_cmd,
                    ])
                    .env("PATH", crate::binpath::login_path())
                    .stdin(Stdio::null());
                c
            }
            VerifyTargetRuntime::LocalHost => {
                bail!("exec_in_guest is only valid for guest VM runtimes.");
            }
        };

        run_child_bounded(&mut cmd, req.timeout, cancel)
    }

    fn probe_available_runtimes(&self) -> VerifyRuntimeAvailability {
        let (local_vm_id, local_vm_reason) = match crate::container_vm::default_target() {
            Ok(ComputerTarget::LinuxContainer { id, .. }) => (Some(id), None),
            Ok(_) => (
                None,
                Some("Local VM is not an isolated Linux container".to_string()),
            ),
            Err(err) => (None, Some(redact_secrets(&format!("{err:#}")))),
        };

        let (cloud_vm_id, cloud_vm_reason) = if crate::binpath::resolve("ssh").is_none() {
            (
                None,
                Some("OpenSSH client (ssh) is not installed on PATH".to_string()),
            )
        } else if let Some(dir) = self.effective_ssh_terminalx_dir() {
            match find_managed_cloud_ssh_configs(&dir).into_iter().next() {
                Some((id, _)) => (Some(id), None),
                None => (
                    None,
                    Some("No authenticated Cloud VM SSH connection configured".to_string()),
                ),
            }
        } else {
            (
                None,
                Some("No authenticated Cloud VM SSH connection configured".to_string()),
            )
        };

        VerifyRuntimeAvailability {
            local_vm_id,
            local_vm_reason,
            cloud_vm_id,
            cloud_vm_reason,
        }
    }
}

fn drain_pipe_tail(
    pipe: Option<impl Read + Send + 'static>,
    max_bytes: usize,
) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let Some(mut reader) = pipe else {
            let _ = tx.send(Vec::new());
            return;
        };
        let mut tail: VecDeque<u8> = VecDeque::with_capacity(max_bytes.min(PIPE_READ_CAP_BYTES));
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let excess = (tail.len() + n).saturating_sub(max_bytes);
                    if excess > 0 {
                        let drop_count = excess.min(tail.len());
                        tail.drain(..drop_count);
                    }
                    let start = n.saturating_sub(max_bytes);
                    tail.extend(&buf[start..n]);
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send(tail.into());
    });
    rx
}

fn run_child_bounded(
    cmd: &mut Command,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<GuestCommandOutput> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd.spawn().context("failed to spawn verification command")?;
    let child_pgid = child.id();

    let stdout_rx = drain_pipe_tail(child.stdout.take(), PIPE_READ_CAP_BYTES);
    let stderr_rx = drain_pipe_tail(child.stderr.take(), PIPE_READ_CAP_BYTES);

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut cancelled = false;

    let status = loop {
        if let Some(status) = child.try_wait()? {
            kill_process_group_by_id(child_pgid);
            break Some(status);
        }
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
            kill_process_group_and_reap(&mut child);
            break None;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            kill_process_group_and_reap(&mut child);
            break None;
        }
        std::thread::sleep(Duration::from_millis(25));
    };

    let drain_deadline = if cancelled || timed_out {
        PIPE_DRAIN_DEADLINE_ABORT
    } else {
        PIPE_DRAIN_DEADLINE_NORMAL
    };
    let stdout = String::from_utf8_lossy(
        &stdout_rx.recv_timeout(drain_deadline).unwrap_or_default(),
    )
    .into_owned();
    let stderr = String::from_utf8_lossy(
        &stderr_rx.recv_timeout(drain_deadline).unwrap_or_default(),
    )
    .into_owned();

    Ok(GuestCommandOutput {
        exit_code: status.and_then(|s| s.code()),
        stdout,
        stderr,
        timed_out,
        cancelled,
    })
}

/// Production backend bridging TerminalX's isolated local-host detached clone,
/// authenticated Local VM / Cloud VM guest command transport, headless browser
/// capture, and GitHub CLI PR comment transport.
pub struct LocalAndVmVerifyBackend {
    worktrees: Mutex<HashMap<String, IsolatedWorktree>>,
    guest_sessions: Mutex<HashMap<String, GuestVmSession>>,
    guest_transport: Arc<dyn GuestCommandTransport>,
}

impl std::fmt::Debug for LocalAndVmVerifyBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalAndVmVerifyBackend").finish_non_exhaustive()
    }
}

impl Default for LocalAndVmVerifyBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalAndVmVerifyBackend {
    pub fn new() -> Self {
        Self::with_guest_transport(Arc::new(TerminalXGuestTransport::new()))
    }

    pub fn with_guest_transport(guest_transport: Arc<dyn GuestCommandTransport>) -> Self {
        Self {
            worktrees: Mutex::new(HashMap::new()),
            guest_sessions: Mutex::new(HashMap::new()),
            guest_transport,
        }
    }

    fn get_guest_session(
        &self,
        run_id: &str,
        expected_runtime: VerifyTargetRuntime,
    ) -> Result<GuestVmSession> {
        let session = self
            .guest_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(run_id)
            .cloned()
            .ok_or_else(|| {
                anyhow!(
                    "No authenticated {} guest session is active for this run; refusing to fall back to host execution.",
                    expected_runtime.display_label()
                )
            })?;
        if session.runtime != expected_runtime {
            bail!(
                "Guest session runtime mismatch (expected {}); refusing to fall back to host execution.",
                expected_runtime.display_label()
            );
        }
        Ok(session)
    }

    fn resolve_host_repo_and_sha(source_dir: &Path, requested_sha: &str) -> Result<(PathBuf, String)> {
        let mut toplevel_cmd = crate::git::git();
        toplevel_cmd
            .current_dir(source_dir)
            .args(["rev-parse", "--show-toplevel"])
            .stdin(Stdio::null());
        let toplevel_out = toplevel_cmd
            .output()
            .context("failed to inspect git repository for workspace")?;
        if !toplevel_out.status.success() {
            bail!("Workspace directory is not a valid git repository.");
        }
        let toplevel_raw = String::from_utf8_lossy(&toplevel_out.stdout);
        let repo_root_str = crate::git::path_line(&toplevel_raw);
        if repo_root_str.is_empty() {
            bail!("Could not determine git repository root for workspace.");
        }
        let repo_root = PathBuf::from(repo_root_str);

        let expected_sha = requested_sha.to_ascii_lowercase();
        if expected_sha.len() < 7 {
            bail!("Requested PR head SHA must be at least 7 hexadecimal characters.");
        }
        let commit_spec = format!("{expected_sha}^{{commit}}");
        let mut resolve_cmd = crate::git::git();
        resolve_cmd
            .current_dir(&repo_root)
            .args(["rev-parse", "--verify", "--quiet", &commit_spec])
            .stdin(Stdio::null());
        let resolve_out = resolve_cmd
            .output()
            .context("failed to resolve requested PR commit in git repository")?;
        if !resolve_out.status.success() {
            bail!(
                "Requested PR commit '{}' is not present in the local git repository; fetch the PR branch before verifying.",
                requested_sha
            );
        }
        let resolved_sha = String::from_utf8_lossy(&resolve_out.stdout)
            .trim()
            .to_ascii_lowercase();
        if resolved_sha.len() != 40
            || !resolved_sha.bytes().all(|b| b.is_ascii_hexdigit())
            || !resolved_sha.starts_with(&expected_sha)
        {
            bail!(
                "Resolved commit '{}' does not match requested PR head SHA '{}'.",
                resolved_sha,
                requested_sha
            );
        }
        Ok((repo_root, resolved_sha))
    }

    fn run_guest_checked(
        &self,
        session: &GuestVmSession,
        program: &str,
        args: Vec<String>,
        cwd: Option<String>,
        timeout: Duration,
        context_label: &str,
    ) -> Result<String> {
        let never_cancel = AtomicBool::new(false);
        let out = self.guest_transport.exec_in_guest(
            session,
            &GuestExecRequest {
                program: program.to_string(),
                args,
                cwd,
                env: guest_scrubbed_env(),
                timeout,
            },
            &never_cancel,
        )?;
        if out.cancelled {
            bail!("Verification run was cancelled during {context_label}.");
        }
        if out.timed_out {
            bail!("Guest command timed out during {context_label}.");
        }
        if out.exit_code != Some(0) {
            let detail = redact_secrets(out.stderr.trim());
            bail!(
                "Guest {context_label} failed: {}",
                if detail.is_empty() {
                    format!("exit {:?}", out.exit_code)
                } else {
                    detail
                }
            );
        }
        Ok(out.stdout)
    }

    fn checkout_branch_in_guest(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
    ) -> Result<CheckoutOutcome> {
        let session = self.get_guest_session(&ctx.run_id, handle.runtime)?;
        let guest_root = guest_verify_root(&ctx.run_id)?;
        let guest_checkout = format!("{guest_root}/checkout");
        let guest_bundle = format!("{guest_root}/pr.bundle");
        let expected_sha = ctx.plan.request.head_sha.to_ascii_lowercase();

        if ctx.plan.workspace_path.is_dir() {
            // Host repo is available: build a sanitized single-commit bundle in a
            // private 0o700 temp dir, stream it into the guest, and detach-checkout
            // strictly at the verified commit inside `/tmp/terminalx-verify-<run_id>/checkout`.
            let (repo_root, resolved_sha) =
                Self::resolve_host_repo_and_sha(&ctx.plan.workspace_path, &ctx.plan.request.head_sha)?;

            let staging_dir =
                std::env::temp_dir().join(format!("terminalx-verify-bundle-{}", ctx.run_id));
            ensure_private_dir(&staging_dir)?;
            let _staging_guard = IsolatedWorktree {
                parent_dir: staging_dir.clone(),
            };
            let stage_clone = staging_dir.join("stage");
            let bundle_file = staging_dir.join("pr.bundle");

            let clone_out = crate::git::git()
                .args(["clone", "--no-hardlinks", "--no-checkout", "--"])
                .arg(&repo_root)
                .arg(&stage_clone)
                .stdin(Stdio::null())
                .output()
                .context("failed to stage isolated git snapshot for guest transfer")?;
            if !clone_out.status.success() {
                let stderr = redact_secrets(String::from_utf8_lossy(&clone_out.stderr).trim());
                bail!(
                    "Failed to stage repository snapshot for guest VM: {}",
                    if stderr.is_empty() {
                        "git clone failed".to_string()
                    } else {
                        stderr
                    }
                );
            }

            let ref_out = crate::git::git()
                .current_dir(&stage_clone)
                .args(["update-ref", "refs/heads/verify-pr-head", &resolved_sha])
                .stdin(Stdio::null())
                .output()
                .context("failed to pin PR commit ref for guest bundle")?;
            if !ref_out.status.success() {
                bail!("Failed to pin requested PR commit in staged git snapshot.");
            }

            let bundle_out = crate::git::git()
                .current_dir(&stage_clone)
                .args(["bundle", "create"])
                .arg(&bundle_file)
                .arg("refs/heads/verify-pr-head")
                .stdin(Stdio::null())
                .output()
                .context("failed to create git bundle for guest transfer")?;
            if !bundle_out.status.success() {
                let stderr = redact_secrets(String::from_utf8_lossy(&bundle_out.stderr).trim());
                bail!(
                    "Failed to create git bundle for guest VM: {}",
                    if stderr.is_empty() {
                        "git bundle failed".to_string()
                    } else {
                        stderr
                    }
                );
            }

            let never_cancel = AtomicBool::new(false);
            self.guest_transport.sync_repo_bundle(
                &session,
                &bundle_file,
                &guest_bundle,
                Duration::from_secs(120),
                &never_cancel,
            )?;

            self.run_guest_checked(
                &session,
                "mkdir",
                vec!["-p".into(), "--".into(), guest_checkout.clone()],
                Some("/tmp".into()),
                Duration::from_secs(30),
                "prepare isolated checkout directory",
            )?;
            self.run_guest_checked(
                &session,
                "git",
                vec!["init".into()],
                Some(guest_checkout.clone()),
                Duration::from_secs(30),
                "git init",
            )?;
            self.run_guest_checked(
                &session,
                "git",
                vec![
                    "fetch".into(),
                    "--no-tags".into(),
                    "--".into(),
                    guest_bundle.clone(),
                    "refs/heads/verify-pr-head".into(),
                ],
                Some(guest_checkout.clone()),
                Duration::from_secs(120),
                "git fetch from bundle",
            )?;
            self.run_guest_checked(
                &session,
                "git",
                vec!["checkout".into(), "--detach".into(), resolved_sha.clone()],
                Some(guest_checkout.clone()),
                Duration::from_secs(60),
                "git checkout --detach",
            )?;
            let _ = self.run_guest_checked(
                &session,
                "rm",
                vec!["-f".into(), "--".into(), guest_bundle],
                Some(guest_root),
                Duration::from_secs(15),
                "remove staged bundle",
            );
            let actual_sha = self
                .run_guest_checked(
                    &session,
                    "git",
                    vec!["rev-parse".into(), "HEAD".into()],
                    Some(guest_checkout.clone()),
                    Duration::from_secs(15),
                    "verify guest HEAD",
                )?
                .trim()
                .to_ascii_lowercase();
            if actual_sha != resolved_sha || !actual_sha.starts_with(&expected_sha) {
                bail!(
                    "Guest checkout HEAD '{}' does not match requested PR commit '{}'.",
                    actual_sha,
                    ctx.plan.request.head_sha
                );
            }
            return Ok(CheckoutOutcome {
                checked_out_sha: actual_sha,
                working_dir: Some(guest_checkout),
                boot_frame: None,
            });
        }

        if handle.runtime == VerifyTargetRuntime::CloudVm {
            // Pure Cloud VM checkout: clone directly from the workspace inside the
            // cloud guest into an isolated `/tmp/terminalx-verify-<run_id>/checkout`.
            let guest_source = validate_guest_source_dir(&ctx.plan.request.workspace_dir)?;
            let repo_root = self
                .run_guest_checked(
                    &session,
                    "git",
                    vec!["rev-parse".into(), "--show-toplevel".into()],
                    Some(guest_source),
                    Duration::from_secs(30),
                    "inspect cloud git repository",
                )?
                .trim()
                .to_string();
            let repo_root = validate_guest_source_dir(&repo_root)?;

            let commit_spec = format!("{expected_sha}^{{commit}}");
            let resolved_sha = self
                .run_guest_checked(
                    &session,
                    "git",
                    vec![
                        "rev-parse".into(),
                        "--verify".into(),
                        "--quiet".into(),
                        commit_spec,
                    ],
                    Some(repo_root.clone()),
                    Duration::from_secs(30),
                    "resolve PR commit in cloud VM",
                )?
                .trim()
                .to_ascii_lowercase();
            if resolved_sha.len() != 40
                || !resolved_sha.bytes().all(|b| b.is_ascii_hexdigit())
                || !resolved_sha.starts_with(&expected_sha)
            {
                bail!(
                    "Resolved cloud VM commit '{}' does not match requested PR head SHA '{}'.",
                    resolved_sha,
                    ctx.plan.request.head_sha
                );
            }

            self.run_guest_checked(
                &session,
                "mkdir",
                vec!["-p".into(), "--".into(), guest_root],
                Some("/tmp".into()),
                Duration::from_secs(30),
                "prepare isolated checkout root",
            )?;
            self.run_guest_checked(
                &session,
                "git",
                vec![
                    "clone".into(),
                    "--no-hardlinks".into(),
                    "--no-checkout".into(),
                    "--".into(),
                    repo_root,
                    guest_checkout.clone(),
                ],
                Some("/tmp".into()),
                Duration::from_secs(120),
                "isolated git clone inside cloud VM",
            )?;
            let _ = self.run_guest_checked(
                &session,
                "git",
                vec!["remote".into(), "remove".into(), "origin".into()],
                Some(guest_checkout.clone()),
                Duration::from_secs(15),
                "sever origin remote",
            );
            self.run_guest_checked(
                &session,
                "git",
                vec!["checkout".into(), "--detach".into(), resolved_sha.clone()],
                Some(guest_checkout.clone()),
                Duration::from_secs(60),
                "git checkout --detach in cloud VM",
            )?;
            let actual_sha = self
                .run_guest_checked(
                    &session,
                    "git",
                    vec!["rev-parse".into(), "HEAD".into()],
                    Some(guest_checkout.clone()),
                    Duration::from_secs(15),
                    "verify cloud VM HEAD",
                )?
                .trim()
                .to_ascii_lowercase();
            if actual_sha != resolved_sha || !actual_sha.starts_with(&expected_sha) {
                bail!(
                    "Cloud VM checkout HEAD '{}' does not match requested PR commit '{}'.",
                    actual_sha,
                    ctx.plan.request.head_sha
                );
            }
            return Ok(CheckoutOutcome {
                checked_out_sha: actual_sha,
                working_dir: Some(guest_checkout),
                boot_frame: None,
            });
        }

        bail!(
            "Local VM verification requires an existing local git checkout to transfer into the guest; workspace directory does not exist."
        );
    }

    fn drain_pipe_tail(
        pipe: Option<impl Read + Send + 'static>,
        max_bytes: usize,
    ) -> mpsc::Receiver<Vec<u8>> {
        drain_pipe_tail(pipe, max_bytes)
    }

    fn resolve_step_cwd(base_dir: &Path, cwd_relative: Option<&str>) -> Result<PathBuf> {
        let canonical_base = crate::paths::canonicalize(base_dir)
            .with_context(|| format!("workspace directory not found: {}", base_dir.display()))?;
        let Some(rel) = cwd_relative else {
            return Ok(canonical_base);
        };
        let target = crate::paths::canonicalize(canonical_base.join(rel))
            .with_context(|| format!("step working directory not found: {rel}"))?;
        if !target.starts_with(&canonical_base) {
            bail!("Step working directory escapes the workspace root.");
        }
        Ok(target)
    }

    fn capture_url_screenshot(
        artifact_dir: &Path,
        url: &str,
        width: u32,
        height: u32,
        timeout: Duration,
    ) -> Result<Vec<u8>> {
        let _ = validate_resolved_loopback_url(url)?;
        let browser_bin = ["google-chrome", "chromium", "chromium-browser"]
            .into_iter()
            .find_map(crate::binpath::resolve)
            .ok_or_else(|| {
                anyhow!(
                    "No headless Chromium/Chrome binary found on PATH for browser screenshot capture."
                )
            })?;
        let out_file = artifact_dir.join(format!("capture-{}.png", Uuid::new_v4()));
        let mut cmd = Command::new(browser_bin);
        cmd.args([
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            // Prevent page-level redirects or subresources from reaching non-loopback/metadata IPs.
            "--proxy-server=http://127.0.0.1:0",
            "--proxy-bypass-list=localhost;127.0.0.1;[::1]",
            &format!("--window-size={width},{height}"),
            &format!("--screenshot={}", out_file.display()),
            url,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = cmd
            .spawn()
            .context("failed to launch headless browser for screenshot capture")?;
        let deadline = Instant::now() + timeout.min(Duration::from_secs(30));
        loop {
            if let Some(status) = child.try_wait()? {
                if !status.success() {
                    let _ = std::fs::remove_file(&out_file);
                    bail!(
                        "Headless browser screenshot capture exited with status {:?}.",
                        status.code()
                    );
                }
                break;
            }
            if Instant::now() >= deadline {
                kill_process_group_and_reap(&mut child);
                let _ = std::fs::remove_file(&out_file);
                bail!("Headless browser screenshot capture timed out.");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let bytes = std::fs::read(&out_file)
            .context("headless browser did not write a screenshot file")?;
        let _ = std::fs::remove_file(&out_file);
        if bytes.is_empty() {
            bail!("Headless browser produced an empty screenshot file.");
        }
        Ok(bytes)
    }
}

impl VerifyExecutionBackend for LocalAndVmVerifyBackend {
    fn provision_runtime(&self, ctx: &VerifyBackendContext) -> Result<RuntimeProvisionHandle> {
        match ctx.plan.request.target_runtime {
            VerifyTargetRuntime::LocalHost => {
                let canonical = crate::paths::canonicalize(&ctx.plan.workspace_path)
                    .with_context(|| {
                        format!(
                            "Workspace directory does not exist: {}",
                            ctx.plan.workspace_path.display()
                        )
                    })?;
                if !canonical.is_dir() {
                    bail!("Workspace path is not a directory.");
                }
                Ok(RuntimeProvisionHandle {
                    runtime: VerifyTargetRuntime::LocalHost,
                    runtime_id: format!("local-host-{}", &ctx.run_id[..8.min(ctx.run_id.len())]),
                    working_dir: canonical.display().to_string(),
                    checked_out_sha: None,
                })
            }
            runtime @ (VerifyTargetRuntime::LocalVm | VerifyTargetRuntime::CloudVm) => {
                let Some(raw_vm_id) = ctx
                    .plan
                    .request
                    .vm_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    bail!(
                        "{} verification requires a bound, authenticated guest VM ID; refusing to fall back to host execution.",
                        runtime.display_label()
                    );
                };
                let safe_vm_id = validate_vm_id(raw_vm_id)?;
                let guest_root = guest_verify_root(&ctx.run_id)?;
                let session = self
                    .guest_transport
                    .verify_and_connect(runtime, &safe_vm_id)?;
                let runtime_id = session.vm_id.clone();
                self.guest_sessions
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(ctx.run_id.clone(), session);
                Ok(RuntimeProvisionHandle {
                    runtime,
                    runtime_id,
                    working_dir: format!("{guest_root}/checkout"),
                    checked_out_sha: None,
                })
            }
        }
    }

    fn checkout_branch(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
    ) -> Result<CheckoutOutcome> {
        if handle.runtime != VerifyTargetRuntime::LocalHost {
            return self.checkout_branch_in_guest(ctx, handle);
        }
        let source_dir = Path::new(&handle.working_dir);
        let (repo_root, resolved_sha) =
            Self::resolve_host_repo_and_sha(source_dir, &ctx.plan.request.head_sha)?;
        let expected_sha = ctx.plan.request.head_sha.to_ascii_lowercase();

        let parent_dir = std::env::temp_dir().join(format!("terminalx-verify-wt-{}", ctx.run_id));
        ensure_private_dir(&parent_dir)?;
        let worktree_dir = parent_dir.join("checkout");

        // Guard cleans up the isolated clone and private temp directory on any error or Drop.
        let guard = IsolatedWorktree {
            parent_dir,
        };

        // Create a fully standalone, non-hardlinked clone (NOT a linked git worktree)
        // so PR-controlled scripts have zero shared `.git` metadata or hooks pointing
        // back to the user's primary repository.
        let mut clone_cmd = crate::git::git();
        clone_cmd
            .args(["clone", "--no-hardlinks", "--no-checkout", "--"])
            .arg(&repo_root)
            .arg(&worktree_dir)
            .stdin(Stdio::null());
        let clone_out = clone_cmd
            .output()
            .context("failed to create isolated git snapshot clone")?;
        if !clone_out.status.success() {
            let stderr = redact_secrets(String::from_utf8_lossy(&clone_out.stderr).trim());
            bail!(
                "Failed to create isolated git snapshot clone for '{}': {}",
                ctx.plan.request.head_sha,
                if stderr.is_empty() {
                    "git clone failed".to_string()
                } else {
                    stderr
                }
            );
        }

        // Sever the `origin` remote immediately so PR scripts cannot push back to or
        // fetch from the host repository path.
        let _ = crate::git::git()
            .current_dir(&worktree_dir)
            .args(["remote", "remove", "origin"])
            .stdin(Stdio::null())
            .output();

        // Check out the exact verified PR commit in detached HEAD mode.
        // (`resolved_sha` is already strictly validated as 40-char ASCII hex.)
        let mut co_cmd = crate::git::git();
        co_cmd
            .current_dir(&worktree_dir)
            .args(["checkout", "--detach"])
            .arg(&resolved_sha)
            .stdin(Stdio::null());
        let co_out = co_cmd
            .output()
            .context("failed to check out PR commit in isolated clone")?;
        if !co_out.status.success() {
            let stderr = redact_secrets(String::from_utf8_lossy(&co_out.stderr).trim());
            bail!(
                "Failed to check out '{}' in isolated snapshot: {}",
                ctx.plan.request.head_sha,
                if stderr.is_empty() {
                    "git checkout failed".to_string()
                } else {
                    stderr
                }
            );
        }

        let mut verify_cmd = crate::git::git();
        verify_cmd
            .current_dir(&worktree_dir)
            .args(["rev-parse", "HEAD"])
            .stdin(Stdio::null());
        let verify_out = verify_cmd
            .output()
            .context("failed to verify HEAD in isolated detached worktree")?;
        if !verify_out.status.success() {
            bail!("Failed to read git HEAD in isolated detached worktree.");
        }
        let actual_sha = String::from_utf8_lossy(&verify_out.stdout)
            .trim()
            .to_ascii_lowercase();
        if actual_sha != resolved_sha || !actual_sha.starts_with(&expected_sha) {
            bail!(
                "Isolated detached worktree HEAD '{}' does not match requested PR commit '{}'.",
                actual_sha,
                ctx.plan.request.head_sha
            );
        }

        let canonical_wt = crate::paths::canonicalize(&worktree_dir).unwrap_or(worktree_dir);
        self.worktrees
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(ctx.run_id.clone(), guard);

        Ok(CheckoutOutcome {
            checked_out_sha: actual_sha,
            working_dir: Some(canonical_wt.display().to_string()),
            boot_frame: None,
        })
    }

    fn run_shell_step(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &ShellCommandSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled.");
        }
        if handle.runtime != VerifyTargetRuntime::LocalHost {
            let session = self.get_guest_session(&ctx.run_id, handle.runtime)?;
            let guest_cwd =
                resolve_guest_step_cwd(&handle.working_dir, step.cwd_relative.as_deref())?;
            let out = self.guest_transport.exec_in_guest(
                &session,
                &GuestExecRequest {
                    program: step.command.clone(),
                    args: step.args.clone(),
                    cwd: Some(guest_cwd),
                    env: guest_scrubbed_env(),
                    timeout: Duration::from_secs(step.timeout_secs),
                },
                cancel,
            )?;
            if out.cancelled {
                bail!("Verification run was cancelled.");
            }
            if out.timed_out {
                return Ok(StepExecutionOutcome {
                    passed: false,
                    exit_code: None,
                    http_status: None,
                    stdout: out.stdout,
                    stderr: out.stderr,
                    frames: Vec::new(),
                    error: Some(format!(
                        "Command '{}' timed out in {} after {}s",
                        step.command,
                        handle.runtime.display_label(),
                        step.timeout_secs
                    )),
                });
            }
            let passed = out.exit_code == Some(step.expected_exit_code);
            return Ok(StepExecutionOutcome {
                passed,
                exit_code: out.exit_code,
                http_status: None,
                stdout: out.stdout,
                stderr: out.stderr,
                frames: Vec::new(),
                error: if passed {
                    None
                } else {
                    Some(format!(
                        "Command '{}' exited with {:?} in {} (expected {})",
                        step.command,
                        out.exit_code,
                        handle.runtime.display_label(),
                        step.expected_exit_code
                    ))
                },
            });
        }
        let cwd = Self::resolve_step_cwd(Path::new(&handle.working_dir), step.cwd_relative.as_deref())?;
        let program = if Path::new(&step.command).components().count() > 1 {
            PathBuf::from(&step.command)
        } else {
            crate::binpath::resolve(&step.command).unwrap_or_else(|| PathBuf::from(&step.command))
        };

        let mut cmd = Command::new(&program);
        cmd.env_clear();
        for key in VERIFY_SAFE_HOST_ENV_ALLOWLIST {
            if let Ok(val) = std::env::var(key) {
                cmd.env(key, val);
            }
        }
        cmd.current_dir(&cwd)
            .args(&step.args)
            .env("PATH", crate::binpath::login_path())
            .env("CI", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_ALLOW_PROTOCOL", "none")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to start command '{}'", step.command))?;
        let child_pgid = child.id();

        let stdout_rx = Self::drain_pipe_tail(child.stdout.take(), PIPE_READ_CAP_BYTES);
        let stderr_rx = Self::drain_pipe_tail(child.stderr.take(), PIPE_READ_CAP_BYTES);

        let deadline = Instant::now() + Duration::from_secs(step.timeout_secs);
        let mut timed_out = false;
        let mut cancelled = false;

        let status = loop {
            if let Some(status) = child.try_wait()? {
                // Terminate any lingering background descendants in the step's
                // process group so leaked daemons and inherited pipe FDs cannot
                // outlive verification or block pipe-reader cleanup.
                kill_process_group_by_id(child_pgid);
                break Some(status);
            }
            if cancel.load(Ordering::SeqCst) {
                cancelled = true;
                kill_process_group_and_reap(&mut child);
                break None;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                kill_process_group_and_reap(&mut child);
                break None;
            }
            std::thread::sleep(Duration::from_millis(25));
        };

        let drain_deadline = if cancelled || timed_out {
            PIPE_DRAIN_DEADLINE_ABORT
        } else {
            PIPE_DRAIN_DEADLINE_NORMAL
        };
        let stdout_raw = String::from_utf8_lossy(
            &stdout_rx.recv_timeout(drain_deadline).unwrap_or_default(),
        )
        .into_owned();
        let stderr_raw = String::from_utf8_lossy(
            &stderr_rx.recv_timeout(drain_deadline).unwrap_or_default(),
        )
        .into_owned();

        if cancelled {
            bail!("Verification run was cancelled.");
        }
        if timed_out {
            return Ok(StepExecutionOutcome {
                passed: false,
                exit_code: None,
                http_status: None,
                stdout: stdout_raw,
                stderr: stderr_raw,
                frames: Vec::new(),
                error: Some(format!(
                    "Command '{}' timed out after {}s",
                    step.command, step.timeout_secs
                )),
            });
        }

        let code = status.and_then(|s| s.code());
        let passed = code == Some(step.expected_exit_code);

        Ok(StepExecutionOutcome {
            passed,
            exit_code: code,
            http_status: None,
            stdout: stdout_raw,
            stderr: stderr_raw,
            frames: Vec::new(),
            error: if passed {
                None
            } else {
                Some(format!(
                    "Command '{}' exited with {:?} (expected {})",
                    step.command, code, step.expected_exit_code
                ))
            },
        })
    }

    fn run_http_health_check(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &HttpHealthCheckSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if handle.runtime != VerifyTargetRuntime::LocalHost {
            let session = self.get_guest_session(&ctx.run_id, handle.runtime)?;
            let clean_url = validate_http_url(&step.url, "Verification URL")?;
            let deadline = Instant::now() + Duration::from_secs(step.timeout_secs);
            let poll_interval = Duration::from_millis(step.poll_interval_ms);
            let mut last_status: Option<u16> = None;

            loop {
                if cancel.load(Ordering::SeqCst) {
                    bail!("Verification run was cancelled.");
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                let req_timeout = remaining.min(Duration::from_secs(5)).max(Duration::from_secs(1));
                let probe = self.guest_transport.exec_in_guest(
                    &session,
                    &GuestExecRequest {
                        program: "curl".to_string(),
                        args: vec![
                            "-sS".into(),
                            "-o".into(),
                            "/dev/null".into(),
                            "-w".into(),
                            "%{http_code}".into(),
                            "--max-time".into(),
                            "5".into(),
                            "--max-redirs".into(),
                            "0".into(),
                            "--".into(),
                            clean_url.clone(),
                        ],
                        cwd: Some("/tmp".to_string()),
                        env: guest_scrubbed_env(),
                        timeout: req_timeout,
                    },
                    cancel,
                );
                let last_err = match probe {
                    Ok(out) if out.cancelled => bail!("Verification run was cancelled."),
                    Ok(out) if out.timed_out => "Guest health probe timed out".to_string(),
                    Ok(out) => {
                        let code_str = out.stdout.trim();
                        if let Ok(code) = code_str.parse::<u16>() {
                            if code >= 100 {
                                last_status = Some(code);
                                if (step.expected_status_min..=step.expected_status_max)
                                    .contains(&code)
                                {
                                    return Ok(StepExecutionOutcome {
                                        passed: true,
                                        exit_code: None,
                                        http_status: Some(code),
                                        stdout: format!(
                                            "HTTP {code} from {} (inside {})",
                                            clean_url,
                                            handle.runtime.display_label()
                                        ),
                                        stderr: String::new(),
                                        frames: Vec::new(),
                                        error: None,
                                    });
                                }
                                format!(
                                    "Received HTTP {code} (expected {}..={})",
                                    step.expected_status_min, step.expected_status_max
                                )
                            } else {
                                let err_text = out.stderr.trim();
                                if err_text.is_empty() {
                                    "Guest endpoint not yet reachable".to_string()
                                } else {
                                    err_text.to_string()
                                }
                            }
                        } else {
                            let err_text = out.stderr.trim();
                            if err_text.is_empty() {
                                "Guest health probe returned invalid status".to_string()
                            } else {
                                err_text.to_string()
                            }
                        }
                    }
                    Err(err) => format!("{err:#}"),
                };

                if Instant::now() >= deadline {
                    return Ok(StepExecutionOutcome {
                        passed: false,
                        exit_code: None,
                        http_status: last_status,
                        stdout: String::new(),
                        stderr: last_err.clone(),
                        frames: Vec::new(),
                        error: Some(format!(
                            "Health check for {} inside {} failed after {}s: {last_err}",
                            clean_url,
                            handle.runtime.display_label(),
                            step.timeout_secs
                        )),
                    });
                }
                std::thread::sleep(
                    poll_interval.min(deadline.saturating_duration_since(Instant::now())),
                );
            }
        }
        let _ = validate_resolved_loopback_url(&step.url)?;
        let agent = crate::data_privacy::http_agent()
            .timeout(Duration::from_secs(5))
            .redirects(0)
            .build();
        let deadline = Instant::now() + Duration::from_secs(step.timeout_secs);
        let poll_interval = Duration::from_millis(step.poll_interval_ms);
        let mut last_status: Option<u16> = None;

        loop {
            if cancel.load(Ordering::SeqCst) {
                bail!("Verification run was cancelled.");
            }
            let last_err = match agent.get(&step.url).call() {
                Ok(resp) => {
                    let code = resp.status();
                    last_status = Some(code);
                    if (step.expected_status_min..=step.expected_status_max).contains(&code) {
                        return Ok(StepExecutionOutcome {
                            passed: true,
                            exit_code: None,
                            http_status: Some(code),
                            stdout: format!("HTTP {code} from {}", step.url),
                            stderr: String::new(),
                            frames: Vec::new(),
                            error: None,
                        });
                    }
                    format!(
                        "Received HTTP {code} (expected {}..={})",
                        step.expected_status_min, step.expected_status_max
                    )
                }
                Err(ureq::Error::Status(code, _)) => {
                    last_status = Some(code);
                    if (step.expected_status_min..=step.expected_status_max).contains(&code) {
                        return Ok(StepExecutionOutcome {
                            passed: true,
                            exit_code: None,
                            http_status: Some(code),
                            stdout: format!("HTTP {code} from {}", step.url),
                            stderr: String::new(),
                            frames: Vec::new(),
                            error: None,
                        });
                    }
                    format!(
                        "Received HTTP {code} (expected {}..={})",
                        step.expected_status_min, step.expected_status_max
                    )
                }
                Err(err) => format!("{err}"),
            };

            if Instant::now() >= deadline {
                return Ok(StepExecutionOutcome {
                    passed: false,
                    exit_code: None,
                    http_status: last_status,
                    stdout: String::new(),
                    stderr: last_err.clone(),
                    frames: Vec::new(),
                    error: Some(format!(
                        "Health check for {} failed after {}s: {last_err}",
                        step.url, step.timeout_secs
                    )),
                });
            }
            std::thread::sleep(poll_interval.min(deadline.saturating_duration_since(Instant::now())));
        }
    }

    fn run_browser_flow(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &BrowserFlowSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if handle.runtime != VerifyTargetRuntime::LocalHost {
            bail!(
                "Refusing to execute {} browser flow on the host desktop without an isolated guest backend.",
                handle.runtime.display_label()
            );
        }
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled.");
        }
        let _ = validate_resolved_loopback_url(&step.url)?;
        let agent = crate::data_privacy::http_agent()
            .timeout(Duration::from_secs(step.timeout_secs.min(30)))
            .redirects(0)
            .build();
        let mut current_url = step.url.clone();
        let (mut last_status, mut body_text) = match agent.get(&current_url).call() {
            Ok(resp) => {
                let code = resp.status();
                if (300..400).contains(&code) {
                    return Ok(StepExecutionOutcome {
                        passed: false,
                        exit_code: None,
                        http_status: Some(code),
                        stdout: String::new(),
                        stderr: format!("Refusing HTTP redirect ({code}) from {current_url}"),
                        frames: Vec::new(),
                        error: Some(format!(
                            "Refusing HTTP redirect ({code}) during browser flow for {current_url}."
                        )),
                    });
                }
                (Some(code), resp.into_string().unwrap_or_default())
            }
            Err(ureq::Error::Status(code, _)) => {
                return Ok(StepExecutionOutcome {
                    passed: false,
                    exit_code: None,
                    http_status: Some(code),
                    stdout: String::new(),
                    stderr: format!("HTTP {code} loading {current_url}"),
                    frames: Vec::new(),
                    error: Some(format!(
                        "Browser flow received HTTP {code} loading {current_url}."
                    )),
                });
            }
            Err(err) => {
                return Ok(StepExecutionOutcome {
                    passed: false,
                    exit_code: None,
                    http_status: None,
                    stdout: String::new(),
                    stderr: format!("{err}"),
                    frames: Vec::new(),
                    error: Some(format!("Browser flow could not load {current_url}: {err}")),
                });
            }
        };

        let mut frames = Vec::new();
        let mut log_lines = vec![format!("Navigated to {current_url}")];

        for action in &step.actions {
            if cancel.load(Ordering::SeqCst) {
                bail!("Verification run was cancelled.");
            }
            match action {
                BrowserFlowAction::Navigate { url } => {
                    if let Err(err) = validate_resolved_loopback_url(url) {
                        return Ok(StepExecutionOutcome {
                            passed: false,
                            exit_code: None,
                            http_status: last_status,
                            stdout: log_lines.join("\n"),
                            stderr: format!("{err:#}"),
                            frames,
                            error: Some(format!("{err:#}")),
                        });
                    }
                    current_url = url.clone();
                    match agent.get(&current_url).call() {
                        Ok(resp) => {
                            let code = resp.status();
                            last_status = Some(code);
                            if (300..400).contains(&code) {
                                return Ok(StepExecutionOutcome {
                                    passed: false,
                                    exit_code: None,
                                    http_status: last_status,
                                    stdout: log_lines.join("\n"),
                                    stderr: format!("Refusing HTTP redirect ({code}) from {current_url}"),
                                    frames,
                                    error: Some(format!(
                                        "Refusing HTTP redirect ({code}) navigating to {current_url}."
                                    )),
                                });
                            }
                            body_text = resp.into_string().unwrap_or_default();
                            log_lines.push(format!("Navigated to {current_url}"));
                        }
                        Err(ureq::Error::Status(code, _)) => {
                            last_status = Some(code);
                            return Ok(StepExecutionOutcome {
                                passed: false,
                                exit_code: None,
                                http_status: last_status,
                                stdout: log_lines.join("\n"),
                                stderr: format!("HTTP {code} navigating to {current_url}"),
                                frames,
                                error: Some(format!(
                                    "Navigation to {current_url} returned HTTP {code}."
                                )),
                            });
                        }
                        Err(err) => {
                            return Ok(StepExecutionOutcome {
                                passed: false,
                                exit_code: None,
                                http_status: last_status,
                                stdout: log_lines.join("\n"),
                                stderr: format!("{err}"),
                                frames,
                                error: Some(format!("Navigation to {current_url} failed: {err}")),
                            });
                        }
                    }
                }
                BrowserFlowAction::AssertText { text, selector } => {
                    if let Some(sel) = selector {
                        return Ok(StepExecutionOutcome {
                            passed: false,
                            exit_code: None,
                            http_status: last_status,
                            stdout: log_lines.join("\n"),
                            stderr: format!(
                                "Selector-scoped text assertion ('{sel}') requires a real browser DOM driver."
                            ),
                            frames,
                            error: Some(format!(
                                "Selector-scoped text assertion ('{sel}') requires a real browser DOM driver, which is not available in this backend."
                            )),
                        });
                    }
                    if !body_text.contains(text) {
                        return Ok(StepExecutionOutcome {
                            passed: false,
                            exit_code: None,
                            http_status: last_status,
                            stdout: log_lines.join("\n"),
                            stderr: format!("Expected text '{text}' not found at {current_url}"),
                            frames,
                            error: Some(format!("Assertion failed: text '{text}' not found.")),
                        });
                    }
                    log_lines.push(format!("Asserted text '{text}'"));
                }
                BrowserFlowAction::Click { selector } => {
                    return Ok(StepExecutionOutcome {
                        passed: false,
                        exit_code: None,
                        http_status: last_status,
                        stdout: log_lines.join("\n"),
                        stderr: format!(
                            "Interactive DOM click ('{selector}') requires a real browser automation driver."
                        ),
                        frames,
                        error: Some(format!(
                            "Interactive DOM click ('{selector}') requires a real browser automation driver, which is not available in this backend."
                        )),
                    });
                }
                BrowserFlowAction::WaitMs { ms } => {
                    let wait = Duration::from_millis((*ms).min(2000));
                    std::thread::sleep(wait);
                }
                BrowserFlowAction::CaptureScreenshot { label } => {
                    match Self::capture_url_screenshot(
                        &ctx.artifact_dir,
                        &current_url,
                        1280,
                        720,
                        Duration::from_secs(step.timeout_secs),
                    ) {
                        Ok(bytes) => {
                            frames.push(CapturedFramePayload {
                                label: label.clone(),
                                bytes,
                                format: FrameFormat::Png,
                            });
                        }
                        Err(err) => {
                            return Ok(StepExecutionOutcome {
                                passed: false,
                                exit_code: None,
                                http_status: last_status,
                                stdout: log_lines.join("\n"),
                                stderr: format!("{err:#}"),
                                frames,
                                error: Some(format!(
                                    "Browser screenshot capture '{label}' failed: {err:#}"
                                )),
                            });
                        }
                    }
                }
            }
        }

        if step.capture_screenshot && frames.is_empty() {
            match Self::capture_url_screenshot(
                &ctx.artifact_dir,
                &current_url,
                1280,
                720,
                Duration::from_secs(step.timeout_secs),
            ) {
                Ok(bytes) => {
                    frames.push(CapturedFramePayload {
                        label: "browser-flow".to_string(),
                        bytes,
                        format: FrameFormat::Png,
                    });
                }
                Err(err) => {
                    return Ok(StepExecutionOutcome {
                        passed: false,
                        exit_code: None,
                        http_status: last_status,
                        stdout: log_lines.join("\n"),
                        stderr: format!("{err:#}"),
                        frames,
                        error: Some(format!("Browser screenshot capture failed: {err:#}")),
                    });
                }
            }
        }

        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: last_status,
            stdout: log_lines.join("\n"),
            stderr: String::new(),
            frames,
            error: None,
        })
    }

    fn run_visual_assert(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &VisualAssertSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if handle.runtime != VerifyTargetRuntime::LocalHost {
            bail!(
                "Refusing to execute {} visual assertion on the host desktop without an isolated guest backend.",
                handle.runtime.display_label()
            );
        }
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled.");
        }
        let _ = validate_resolved_loopback_url(&step.url)?;
        let agent = crate::data_privacy::http_agent()
            .timeout(Duration::from_secs(step.timeout_secs.min(15)))
            .redirects(0)
            .build();
        let http_status = match agent.get(&step.url).call() {
            Ok(resp) => {
                let code = resp.status();
                if !(200..300).contains(&code) {
                    return Ok(StepExecutionOutcome {
                        passed: false,
                        exit_code: None,
                        http_status: Some(code),
                        stdout: String::new(),
                        stderr: format!("Visual assert target {} returned HTTP {code}", step.url),
                        frames: Vec::new(),
                        error: Some(format!(
                            "Visual assert target {} returned HTTP {code} (redirects and non-2xx responses are rejected).",
                            step.url
                        )),
                    });
                }
                Some(code)
            }
            Err(ureq::Error::Status(code, _)) => {
                return Ok(StepExecutionOutcome {
                    passed: false,
                    exit_code: None,
                    http_status: Some(code),
                    stdout: String::new(),
                    stderr: format!("Visual assert target {} returned HTTP {code}", step.url),
                    frames: Vec::new(),
                    error: Some(format!(
                        "Visual assert target {} returned HTTP {code}.",
                        step.url
                    )),
                });
            }
            Err(err) => {
                return Ok(StepExecutionOutcome {
                    passed: false,
                    exit_code: None,
                    http_status: None,
                    stdout: String::new(),
                    stderr: format!("{err}"),
                    frames: Vec::new(),
                    error: Some(format!(
                        "Visual assert target {} could not be reached: {err}",
                        step.url
                    )),
                });
            }
        };

        let bytes = match Self::capture_url_screenshot(
            &ctx.artifact_dir,
            &step.url,
            step.viewport_width,
            step.viewport_height,
            Duration::from_secs(step.timeout_secs),
        ) {
            Ok(bytes) => bytes,
            Err(err) => {
                return Ok(StepExecutionOutcome {
                    passed: false,
                    exit_code: None,
                    http_status,
                    stdout: String::new(),
                    stderr: format!("{err:#}"),
                    frames: Vec::new(),
                    error: Some(format!(
                        "Visual snapshot '{}' failed: {err:#}",
                        step.snapshot_label
                    )),
                });
            }
        };

        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status,
            stdout: format!(
                "Captured {}x{} visual snapshot for {}",
                step.viewport_width, step.viewport_height, step.url
            ),
            stderr: String::new(),
            frames: vec![CapturedFramePayload {
                label: step.snapshot_label.clone(),
                bytes,
                format: FrameFormat::Png,
            }],
            error: None,
        })
    }

    fn publish_pr_comment(&self, req: &PublishCommentRequest) -> Result<PrCommentPublication> {
        publish_idempotent_pr_comment(req)
    }

    fn cleanup_runtime(&self, ctx: &VerifyBackendContext, handle: &RuntimeProvisionHandle) {
        if handle.runtime != VerifyTargetRuntime::LocalHost {
            let session = self
                .guest_sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&ctx.run_id);
            if let (Some(session), Ok(guest_root)) = (session, guest_verify_root(&ctx.run_id)) {
                let never_cancel = AtomicBool::new(false);
                let _ = self.guest_transport.exec_in_guest(
                    &session,
                    &GuestExecRequest {
                        program: "rm".to_string(),
                        args: vec!["-rf".to_string(), "--".to_string(), guest_root],
                        cwd: Some("/tmp".to_string()),
                        env: guest_scrubbed_env(),
                        timeout: Duration::from_secs(15),
                    },
                    &never_cancel,
                );
            }
            return;
        }
        let removed = self
            .worktrees
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&ctx.run_id);
        drop(removed);
    }
}

#[derive(Default)]
struct CoordinatorState {
    runs: HashMap<String, VerifyPrRunRecord>,
    order: VecDeque<String>,
}

/// Thread-safe coordinator owning live and recent PR verification runs.
pub struct VerifyPrCoordinator {
    state: RwLock<CoordinatorState>,
    cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
    backend: Arc<dyn VerifyExecutionBackend>,
    runs_root: PathBuf,
    output_tail_bytes: usize,
    max_retained_runs: usize,
}

impl VerifyPrCoordinator {
    pub fn new(runs_root: PathBuf, backend: Arc<dyn VerifyExecutionBackend>) -> Self {
        Self {
            state: RwLock::new(CoordinatorState::default()),
            cancels: Mutex::new(HashMap::new()),
            backend,
            runs_root,
            output_tail_bytes: DEFAULT_OUTPUT_TAIL_BYTES,
            max_retained_runs: DEFAULT_MAX_RETAINED_RUNS,
        }
    }

    pub fn with_limits(
        runs_root: PathBuf,
        backend: Arc<dyn VerifyExecutionBackend>,
        output_tail_bytes: usize,
        max_retained_runs: usize,
    ) -> Self {
        Self {
            state: RwLock::new(CoordinatorState::default()),
            cancels: Mutex::new(HashMap::new()),
            backend,
            runs_root,
            output_tail_bytes: output_tail_bytes.max(128),
            max_retained_runs: max_retained_runs.max(1),
        }
    }

    /// Validate `request`, enqueue a run in `Queued` state, and execute it on a
    /// background worker thread. Returns the initial queued record immediately.
    pub fn start_run(self: &Arc<Self>, request: VerifyPrRequest) -> Result<VerifyPrRunRecord> {
        let (plan, initial, cancel_flag) = self.register_run(request)?;
        let coordinator = Arc::clone(self);
        let run_id = initial.run_id.clone();
        std::thread::Builder::new()
            .name(format!("verify-pr-{}", &run_id[..8.min(run_id.len())]))
            .spawn(move || {
                coordinator.drive_run(&run_id, plan, cancel_flag);
            })
            .context("spawn verify-pr worker thread")?;
        Ok(initial)
    }

    /// Validate and execute a run synchronously to completion. Ideal for tests
    /// and blocking callers.
    pub fn execute_run_sync(&self, request: VerifyPrRequest) -> Result<VerifyPrRunRecord> {
        let (plan, initial, cancel_flag) = self.register_run(request)?;
        self.drive_run(&initial.run_id, plan, cancel_flag);
        self.get_run(&initial.run_id)
            .ok_or_else(|| anyhow!("Verification run disappeared during execution."))
    }

    /// Request cooperative cancellation for a queued or active run.
    /// Signals the worker to kill descendant processes and clean up isolated
    /// worktrees; terminal `Cancelled` state is published ONLY after cleanup completes.
    pub fn cancel_run(&self, run_id: &str) -> Result<VerifyPrRunRecord> {
        let has_active_worker = if let Some(flag) = self
            .cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(run_id)
            .cloned()
        {
            flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        };

        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        let record = guard
            .runs
            .get_mut(run_id)
            .ok_or_else(|| anyhow!("Verification run '{run_id}' not found."))?;
        if !record.state.is_terminal() {
            let now = now_rfc3339();
            record.updated_at = now.clone();
            if !has_active_worker {
                record.state = VerifyPrRunState::Cancelled;
                record.finished_at = Some(now.clone());
                record.error = Some("Cancelled by user.".to_string());
                record.state_history.push(VerifyStateTransition {
                    state: VerifyPrRunState::Cancelled,
                    at: now,
                    detail: Some("Cancelled before execution".to_string()),
                });
                for step in &mut record.steps {
                    if matches!(step.status, VerifyStepStatus::Pending | VerifyStepStatus::Running) {
                        step.status = VerifyStepStatus::Cancelled;
                    }
                }
                record.markdown_report = Some(render_pr_verification_markdown(record));
            }
        }
        Ok(record.clone())
    }

    pub fn get_run(&self, run_id: &str) -> Option<VerifyPrRunRecord> {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        guard.runs.get(run_id).cloned()
    }

    pub fn list_runs(&self, repo_slug: Option<&str>, pr_number: Option<u64>) -> Vec<VerifyPrRunSummary> {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        guard
            .order
            .iter()
            .rev()
            .filter_map(|id| guard.runs.get(id))
            .filter(|run| {
                repo_slug.is_none_or(|slug| run.request.repo_slug.eq_ignore_ascii_case(slug))
                    && pr_number.is_none_or(|num| run.request.pr_number == num)
            })
            .map(VerifyPrRunSummary::from_record)
            .collect()
    }

    pub fn render_report(&self, run_id: &str) -> Result<String> {
        let record = self
            .get_run(run_id)
            .ok_or_else(|| anyhow!("Verification run '{run_id}' not found."))?;
        Ok(render_pr_verification_markdown(&record))
    }

    /// Explicitly publish or update the idempotent GitHub PR comment for `run_id`.
    pub fn publish_run_comment(&self, run_id: &str) -> Result<PrCommentPublication> {
        let record = self
            .get_run(run_id)
            .ok_or_else(|| anyhow!("Verification run '{run_id}' not found."))?;
        let markdown = render_pr_verification_markdown(&record);
        let github_host = record
            .request
            .github_host
            .clone()
            .unwrap_or_else(|| "github.com".to_string());
        let pub_req = PublishCommentRequest {
            repo_slug: record.request.repo_slug.clone(),
            pr_number: record.request.pr_number,
            github_host,
            body: markdown.clone(),
        };
        let publication = self.backend.publish_pr_comment(&pub_req)?;
        self.mutate_run(run_id, |r| {
            r.markdown_report = Some(markdown);
            r.pr_comment = Some(publication.clone());
            r.updated_at = now_rfc3339();
        });
        Ok(publication)
    }

    fn redact_request_for_record(request: &VerifyPrRequest) -> VerifyPrRequest {
        let mut sanitized = request.clone();
        sanitized.checklist = sanitized
            .checklist
            .into_iter()
            .map(|mut step| {
                if let VerifyStepKind::ShellCommand(ref mut shell) = step.kind {
                    shell.args = shell.args.iter().map(|arg| redact_secrets(arg)).collect();
                }
                step
            })
            .collect();
        sanitized
    }

    fn active_run_ids_including(&self, current_run_id: &str) -> HashSet<String> {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        let mut active: HashSet<String> = guard
            .runs
            .iter()
            .filter(|(_, r)| !r.state.is_terminal())
            .map(|(id, _)| id.clone())
            .collect();
        active.insert(current_run_id.to_string());
        active
    }

    fn register_run(
        &self,
        request: VerifyPrRequest,
    ) -> Result<(ValidatedVerifyPlan, VerifyPrRunRecord, Arc<AtomicBool>)> {
        let plan = validate_and_resolve_plan(&request)?;
        let run_id = format!("vpr-{}", Uuid::new_v4().simple());
        let now = now_rfc3339();
        let steps = plan
            .request
            .checklist
            .iter()
            .map(|spec| VerifyStepResult {
                step_id: spec.id.clone(),
                label: spec.label.clone(),
                kind: spec.kind_name().to_string(),
                status: VerifyStepStatus::Pending,
                started_at: None,
                finished_at: None,
                duration_ms: None,
                exit_code: None,
                http_status: None,
                stdout_tail: String::new(),
                stderr_tail: String::new(),
                output_truncated: false,
                frame_paths: Vec::new(),
                error: None,
            })
            .collect();

        let record = VerifyPrRunRecord {
            run_id: run_id.clone(),
            request: Self::redact_request_for_record(&plan.request),
            state: VerifyPrRunState::Queued,
            state_history: vec![VerifyStateTransition {
                state: VerifyPrRunState::Queued,
                at: now.clone(),
                detail: Some(if plan.inferred_checklist {
                    "Queued with auto-inferred verification checklist".to_string()
                } else {
                    "Queued with custom verification checklist".to_string()
                }),
            }],
            created_at: now.clone(),
            updated_at: now,
            finished_at: None,
            duration_ms: None,
            runtime_handle: None,
            steps,
            walkthrough: None,
            markdown_report: None,
            pr_comment: None,
            error: None,
        };

        let cancel_flag = Arc::new(AtomicBool::new(false));
        {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            let active_count = guard
                .runs
                .values()
                .filter(|r| !r.state.is_terminal())
                .count();
            if active_count >= MAX_CONCURRENT_ACTIVE_RUNS {
                bail!(
                    "Maximum concurrent verification runs ({MAX_CONCURRENT_ACTIVE_RUNS}) already in progress. Wait for an active run to finish or cancel one first."
                );
            }
            guard.runs.insert(run_id.clone(), record.clone());
            guard.order.push_back(run_id.clone());
            // Evict only terminal runs so active runs are never dropped from coordinator state.
            while guard.order.len() > MAX_IN_MEMORY_RUNS {
                let Some(pos) = guard.order.iter().position(|id| {
                    guard
                        .runs
                        .get(id)
                        .is_none_or(|r| r.state.is_terminal())
                }) else {
                    break;
                };
                if let Some(evicted) = guard.order.remove(pos) {
                    guard.runs.remove(&evicted);
                }
            }
        }
        {
            let mut cancels = self.cancels.lock().unwrap_or_else(|e| e.into_inner());
            cancels.insert(run_id, Arc::clone(&cancel_flag));
        }

        Ok((plan, record, cancel_flag))
    }

    fn mutate_run(&self, run_id: &str, f: impl FnOnce(&mut VerifyPrRunRecord)) {
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        if let Some(record) = guard.runs.get_mut(run_id) {
            f(record);
        }
    }

    fn transition(&self, run_id: &str, next: VerifyPrRunState, detail: Option<String>) {
        self.mutate_run(run_id, |r| {
            if r.state.is_terminal() {
                return;
            }
            let now = now_rfc3339();
            r.state = next;
            r.updated_at = now.clone();
            r.state_history.push(VerifyStateTransition {
                state: next,
                at: now,
                detail,
            });
        });
    }

    fn finalize_terminal(
        &self,
        run_id: &str,
        final_state: VerifyPrRunState,
        started: Instant,
        error: Option<String>,
        walkthrough: Option<WalkthroughArtifact>,
        pr_comment: Option<PrCommentPublication>,
    ) {
        self.mutate_run(run_id, |r| {
            let now = now_rfc3339();
            let elapsed = started.elapsed().as_millis() as u64;
            if let Some(wt) = walkthrough {
                r.walkthrough = Some(wt);
            }
            if let Some(comment) = pr_comment {
                r.pr_comment = Some(comment);
            }
            if !r.state.is_terminal() {
                r.state = final_state;
                r.state_history.push(VerifyStateTransition {
                    state: final_state,
                    at: now.clone(),
                    detail: error.clone(),
                });
            }
            if r.error.is_none() {
                r.error = error;
            }
            r.updated_at = now.clone();
            r.finished_at = Some(now);
            r.duration_ms = Some(elapsed);
            for step in &mut r.steps {
                if matches!(step.status, VerifyStepStatus::Pending | VerifyStepStatus::Running) {
                    step.status = if r.state == VerifyPrRunState::Cancelled {
                        VerifyStepStatus::Cancelled
                    } else {
                        VerifyStepStatus::Skipped
                    };
                }
            }
            r.markdown_report = Some(render_pr_verification_markdown(r));
        });
        let mut cancels = self.cancels.lock().unwrap_or_else(|e| e.into_inner());
        cancels.remove(run_id);
    }

    fn drive_run(&self, run_id: &str, plan: ValidatedVerifyPlan, cancel: Arc<AtomicBool>) {
        let run_started = Instant::now();
        let mut recorder = match WalkthroughRecorder::new(&self.runs_root, run_id) {
            Ok(rec) => rec,
            Err(err) => {
                self.finalize_terminal(
                    run_id,
                    VerifyPrRunState::Failed,
                    run_started,
                    Some(redact_secrets(&format!(
                        "Failed to create private artifact directory: {err:#}"
                    ))),
                    None,
                    None,
                );
                return;
            }
        };

        let ctx = VerifyBackendContext {
            run_id: run_id.to_string(),
            plan: plan.clone(),
            artifact_dir: recorder.run_dir().to_path_buf(),
        };

        if cancel.load(Ordering::SeqCst) {
            self.finalize_terminal(
                run_id,
                VerifyPrRunState::Cancelled,
                run_started,
                Some("Cancelled before runtime provisioning.".to_string()),
                None,
                None,
            );
            return;
        }

        // Phase 1: Provision runtime
        self.transition(
            run_id,
            VerifyPrRunState::ProvisioningVm,
            Some(format!(
                "Provisioning {}",
                plan.request.target_runtime.display_label()
            )),
        );
        let mut handle = match self.backend.provision_runtime(&ctx) {
            Ok(h) => h,
            Err(err) => {
                self.finalize_terminal(
                    run_id,
                    VerifyPrRunState::Failed,
                    run_started,
                    Some(redact_secrets(&format!("Provisioning failed: {err:#}"))),
                    None,
                    None,
                );
                return;
            }
        };
        self.mutate_run(run_id, |r| {
            r.runtime_handle = Some(handle.clone());
            r.updated_at = now_rfc3339();
        });

        if cancel.load(Ordering::SeqCst) {
            self.backend.cleanup_runtime(&ctx, &handle);
            self.finalize_terminal(
                run_id,
                VerifyPrRunState::Cancelled,
                run_started,
                Some("Cancelled after runtime provisioning.".to_string()),
                None,
                None,
            );
            return;
        }

        // Phase 2: Boot / checkout branch
        self.transition(
            run_id,
            VerifyPrRunState::BootingBranch,
            Some(format!("Checking out branch '{}'", plan.request.branch)),
        );
        match self.backend.checkout_branch(&ctx, &handle) {
            Ok(checkout) => {
                handle.checked_out_sha = Some(checkout.checked_out_sha);
                if let Some(isolated_dir) = checkout.working_dir {
                    handle.working_dir = isolated_dir;
                }
                self.mutate_run(run_id, |r| {
                    r.runtime_handle = Some(handle.clone());
                    r.updated_at = now_rfc3339();
                });
                if plan.request.record_video {
                    if let Some(frame) = checkout.boot_frame {
                        let _ = recorder.record_frame(
                            "Branch checkout",
                            &frame.label,
                            &frame.bytes,
                            frame.format,
                            None,
                            &now_rfc3339(),
                        );
                    }
                }
            }
            Err(err) => {
                self.backend.cleanup_runtime(&ctx, &handle);
                self.finalize_terminal(
                    run_id,
                    VerifyPrRunState::Failed,
                    run_started,
                    Some(redact_secrets(&format!("Branch checkout failed: {err:#}"))),
                    None,
                    None,
                );
                return;
            }
        }

        // Phase 3: Run checklist steps
        self.transition(
            run_id,
            VerifyPrRunState::RunningChecklist,
            Some(format!(
                "Executing {} verification step(s)",
                plan.request.checklist.len()
            )),
        );

        let mut all_passed = true;
        let mut first_failure_error: Option<String> = None;

        for (idx, step) in plan.request.checklist.iter().enumerate() {
            if cancel.load(Ordering::SeqCst) {
                self.backend.cleanup_runtime(&ctx, &handle);
                let wt = recorder
                    .finalize(plan.request.record_video, self.backend.ffmpeg_binary().as_deref())
                    .ok();
                let active_ids = self.active_run_ids_including(run_id);
                let _ = prune_old_runs_preserving(&self.runs_root, self.max_retained_runs, &active_ids);
                self.finalize_terminal(
                    run_id,
                    VerifyPrRunState::Cancelled,
                    run_started,
                    Some("Cancelled during checklist execution.".to_string()),
                    wt,
                    None,
                );
                return;
            }

            let step_started = Instant::now();
            let step_started_at = now_rfc3339();
            self.mutate_run(run_id, |r| {
                if let Some(entry) = r.steps.get_mut(idx) {
                    entry.status = VerifyStepStatus::Running;
                    entry.started_at = Some(step_started_at.clone());
                }
                r.updated_at = step_started_at.clone();
            });

            let exec_result = match &step.kind {
                VerifyStepKind::ShellCommand(spec) => {
                    self.backend.run_shell_step(&ctx, &handle, spec, &cancel)
                }
                VerifyStepKind::HttpHealthCheck(spec) => {
                    self.backend
                        .run_http_health_check(&ctx, &handle, spec, &cancel)
                }
                VerifyStepKind::BrowserFlow(spec) => {
                    self.backend.run_browser_flow(&ctx, &handle, spec, &cancel)
                }
                VerifyStepKind::VisualAssert(spec) => {
                    self.backend.run_visual_assert(&ctx, &handle, spec, &cancel)
                }
            };

            if cancel.load(Ordering::SeqCst) {
                self.backend.cleanup_runtime(&ctx, &handle);
                let wt = recorder
                    .finalize(plan.request.record_video, self.backend.ffmpeg_binary().as_deref())
                    .ok();
                let active_ids = self.active_run_ids_including(run_id);
                let _ = prune_old_runs_preserving(&self.runs_root, self.max_retained_runs, &active_ids);
                self.finalize_terminal(
                    run_id,
                    VerifyPrRunState::Cancelled,
                    run_started,
                    Some("Cancelled during step execution.".to_string()),
                    wt,
                    None,
                );
                return;
            }

            let step_finished_at = now_rfc3339();
            let step_duration = step_started.elapsed().as_millis() as u64;

            match exec_result {
                Ok(outcome) => {
                    let (stdout_tail, out_trunc) =
                        bounded_redacted_tail(&outcome.stdout, self.output_tail_bytes);
                    let (stderr_tail, err_trunc) =
                        bounded_redacted_tail(&outcome.stderr, self.output_tail_bytes);

                    let mut captured_paths = Vec::new();
                    for payload in &outcome.frames {
                        if let Ok(saved) = recorder.record_frame(
                            &step.label,
                            &payload.label,
                            &payload.bytes,
                            payload.format,
                            Some(&step.id),
                            &step_finished_at,
                        ) {
                            captured_paths.push(saved.absolute_path);
                        }
                    }

                    let step_error = outcome.error.as_deref().map(redact_secrets);
                    let status = if outcome.passed {
                        VerifyStepStatus::Passed
                    } else {
                        all_passed = false;
                        if first_failure_error.is_none() {
                            first_failure_error = step_error.clone().or_else(|| {
                                Some(format!("Step '{}' failed.", step.label))
                            });
                        }
                        VerifyStepStatus::Failed
                    };

                    self.mutate_run(run_id, |r| {
                        if let Some(entry) = r.steps.get_mut(idx) {
                            entry.status = status;
                            entry.finished_at = Some(step_finished_at.clone());
                            entry.duration_ms = Some(step_duration);
                            entry.exit_code = outcome.exit_code;
                            entry.http_status = outcome.http_status;
                            entry.stdout_tail = stdout_tail;
                            entry.stderr_tail = stderr_tail;
                            entry.output_truncated = out_trunc || err_trunc;
                            entry.frame_paths = captured_paths;
                            entry.error = step_error;
                        }
                        r.updated_at = step_finished_at;
                    });
                }
                Err(err) => {
                    let safe_err = redact_secrets(&format!("{err:#}"));
                    all_passed = false;
                    if first_failure_error.is_none() {
                        first_failure_error = Some(safe_err.clone());
                    }
                    self.mutate_run(run_id, |r| {
                        if let Some(entry) = r.steps.get_mut(idx) {
                            entry.status = VerifyStepStatus::Failed;
                            entry.finished_at = Some(step_finished_at.clone());
                            entry.duration_ms = Some(step_duration);
                            entry.error = Some(safe_err);
                        }
                        r.updated_at = step_finished_at;
                    });
                }
            }
        }

        // Phase 4: Assemble walkthrough recording / storyboard fallback
        self.transition(
            run_id,
            VerifyPrRunState::RecordingWalkthrough,
            Some(if plan.request.record_video {
                "Assembling walkthrough recording".to_string()
            } else {
                "Finalizing verification storyboard".to_string()
            }),
        );
        let walkthrough = recorder
            .finalize(
                plan.request.record_video,
                self.backend.ffmpeg_binary().as_deref(),
            )
            .ok();
        let active_ids = self.active_run_ids_including(run_id);
        let _ = prune_old_runs_preserving(&self.runs_root, self.max_retained_runs, &active_ids);

        // Attach walkthrough + pre-final state before generating report
        self.mutate_run(run_id, |r| {
            r.walkthrough = walkthrough.clone();
            r.duration_ms = Some(run_started.elapsed().as_millis() as u64);
            r.updated_at = now_rfc3339();
        });

        // Phase 5: Optional PR comment publication
        let mut published_comment = None;
        let mut publish_error = None;
        if plan.request.attach_to_pr && !cancel.load(Ordering::SeqCst) {
            self.transition(
                run_id,
                VerifyPrRunState::PublishingReport,
                Some(format!(
                    "Publishing verification summary to {}#{}",
                    plan.request.repo_slug, plan.request.pr_number
                )),
            );
            if let Some(mut snapshot) = self.get_run(run_id) {
                // Render with final pass/fail outcome so the PR badge reflects reality.
                snapshot.state = if all_passed {
                    VerifyPrRunState::Passed
                } else {
                    VerifyPrRunState::Failed
                };
                snapshot.error = first_failure_error.clone();
                let body = render_pr_verification_markdown(&snapshot);
                let pub_req = PublishCommentRequest {
                    repo_slug: plan.request.repo_slug.clone(),
                    pr_number: plan.request.pr_number,
                    github_host: plan.github_host.clone(),
                    body,
                };
                match self.backend.publish_pr_comment(&pub_req) {
                    Ok(publication) => published_comment = Some(publication),
                    Err(err) => {
                        publish_error = Some(redact_secrets(&format!(
                            "Failed to publish PR comment: {err:#}"
                        )));
                    }
                }
            }
        }

        self.backend.cleanup_runtime(&ctx, &handle);

        let final_state = if cancel.load(Ordering::SeqCst) {
            VerifyPrRunState::Cancelled
        } else if all_passed && publish_error.is_none() {
            VerifyPrRunState::Passed
        } else {
            VerifyPrRunState::Failed
        };

        let final_error = first_failure_error.or(publish_error);
        self.finalize_terminal(
            run_id,
            final_state,
            run_started,
            final_error,
            walkthrough,
            published_comment,
        );
    }
}
