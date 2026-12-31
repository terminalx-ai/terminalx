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
use sha2::{Digest, Sha256};
use url::{Host, Url};
use uuid::Uuid;

use crate::computer_targets::{Runtime as ContainerRuntime, Target as ComputerTarget};

use super::plan::{
    is_loopback_ip, is_synthetic_cloud_workspace_path, validate_and_resolve_plan,
    validate_http_url, validate_vm_id, BrowserFlowAction, BrowserFlowSpec, HttpHealthCheckSpec,
    ShellCommandSpec, ValidatedVerifyPlan, VerifyPrRequest, VerifyRuntimeAvailability,
    VerifyStepKind, VerifyStepSpec, VerifyTargetRuntime, VisualAssertSpec,
};
use super::recorder::{
    detect_local_tts_binary, ensure_private_dir, prune_old_runs_preserving, FrameFormat,
    WalkthroughArtifact, WalkthroughRecorder, DEFAULT_MAX_RETAINED_RUNS,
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
    #[serde(default)]
    pub passed_checks: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn default_redaction_clean() -> bool {
    true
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
    #[serde(default = "default_redaction_clean")]
    pub redaction_clean: bool,
    #[serde(default)]
    pub private_strings_found: usize,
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
    fn provision_runtime(
        &self,
        ctx: &VerifyBackendContext,
        cancel: &AtomicBool,
    ) -> Result<RuntimeProvisionHandle>;
    fn checkout_branch(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        cancel: &AtomicBool,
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

    fn tts_binary(&self) -> Option<PathBuf> {
        detect_local_tts_binary()
    }

    fn supports_walkthrough_recording(&self, _runtime: VerifyTargetRuntime) -> bool {
        true
    }

    fn cleanup_runtime(
        &self,
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
    ) -> Result<()> {
        Ok(())
    }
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

static PRIVATE_PATH_REGEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:/Users/[A-Za-z0-9._-]+(?:/[^\s'\x22`<>|)]*)?|/home/[A-Za-z0-9._-]+(?:/[^\s'\x22`<>|)]*)?|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\[^\s'\x22`<>|)]*)?)")
        .expect("valid private path regex")
});

/// Scrub known token, API key, credential URL, and secret assignment patterns,
/// returning `(redacted_text, count_of_matches_scrubbed)`.
pub fn redact_secrets_with_count(input: &str) -> (String, usize) {
    let mut count = 0usize;
    let mut scrubbed = crate::github_pat::redact(input);
    if scrubbed != input {
        count += 1;
    }
    for rule in SECRET_RULES.iter() {
        let matches = rule.regex.find_iter(&scrubbed).count();
        if matches > 0 {
            count += matches;
            scrubbed = rule
                .regex
                .replace_all(&scrubbed, rule.replacement)
                .into_owned();
        }
    }
    (scrubbed, count)
}

/// Scrub private host user paths (`/Users/<name>/...`, `/home/<name>/...`,
/// `C:\Users\<name>\...`) from public strings such as proven check summaries.
pub fn scrub_private_paths(input: &str) -> String {
    if PRIVATE_PATH_REGEX.is_match(input) {
        PRIVATE_PATH_REGEX
            .replace_all(input, "[REDACTED_PATH]")
            .into_owned()
    } else {
        input.to_string()
    }
}

fn count_private_paths(input: &str) -> usize {
    PRIVATE_PATH_REGEX.find_iter(input).count()
}

/// Scrub known token, API key, credential URL, and secret assignment patterns.
pub fn redact_secrets(input: &str) -> String {
    redact_secrets_with_count(input).0
}

fn derive_step_passed_checks(step: &VerifyStepSpec, outcome: &StepExecutionOutcome) -> Vec<String> {
    if !outcome.passed {
        return Vec::new();
    }
    let mut explicit = Vec::new();
    for line in outcome.stdout.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("CHECK_PASS:") {
            let clean = scrub_private_paths(&redact_secrets(rest.trim()));
            if !clean.is_empty() {
                explicit.push(clean);
                if explicit.len() >= 16 {
                    break;
                }
            }
        }
    }
    if !explicit.is_empty() {
        return explicit;
    }
    if let VerifyStepKind::BrowserFlow(spec) = &step.kind {
        if let Some(caption) = spec.narration_caption.as_deref() {
            let clean = scrub_private_paths(&redact_secrets(caption.trim()));
            if !clean.is_empty() {
                return vec![clean];
            }
        }
    }
    let fallback = scrub_private_paths(&redact_secrets(step.label.trim()));
    if fallback.is_empty() {
        Vec::new()
    } else {
        vec![fallback]
    }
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

/// Pinned SSH configuration resolved once during `provision_runtime` and
/// verified across all subsequent operations for a Cloud VM session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedSshConfig {
    pub ssh_binary: PathBuf,
    pub canonical_config_path: PathBuf,
    pub host_alias: String,
    pub config_sha256: String,
    #[cfg(unix)]
    pub dev_inode: Option<(u64, u64)>,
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
    /// Pinned SSH config identity for `CloudVm` sessions (resolved once at provisioning).
    pub pinned_ssh: Option<PinnedSshConfig>,
}

/// Structured command execution request dispatched into a guest VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestExecRequest {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
    /// Private per-run guest root (`/tmp/terminalx-verify-<run_id>`) used for
    /// `chmod 700` isolation and fresh `HOME`/`TMPDIR`.
    pub run_root: Option<String>,
    /// Checkout root inside the guest used to enforce physical (`cd -P`) symlink
    /// containment for `cwd`.
    pub checkout_root: Option<String>,
    /// Deterministic per-step PGID file (`/tmp/terminalx-verify-<run_id>/step.pgid`)
    /// used to terminate guest process groups on cancellation/timeout/cleanup.
    pub pgid_file: Option<String>,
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
        cancel: &AtomicBool,
    ) -> Result<GuestVmSession>;

    /// Stream a host-generated single-commit tar archive file into the guest at
    /// `guest_bundle_path` inside a `chmod 700` per-run directory.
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

    /// Explicitly kill any guest process group recorded in `pgid_file` (`kill -KILL -$pgid`).
    fn kill_guest_process_group(&self, session: &GuestVmSession, pgid_file: &str) -> Result<()>;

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
pub(crate) const GUEST_EXIT_SENTINEL_PREFIX: &str = "__TX_EXIT__:";
const GUEST_SAFE_LOCAL_VM_PATH: &str =
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/cua/.local/bin";
const GUEST_SAFE_CLOUD_VM_PATH: &str =
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const MAX_SSH_CONF_BYTES: u64 = 64 * 1024;

/// POSIX shell wrapper executed inside guest VMs:
/// 1. Isolates `run_root`, `run_root/home`, and `run_root/tmp` with `chmod 700`.
/// 2. Enforces physical (`cd -P && pwd -P`) symlink containment of `cwd` under `checkout_root`.
/// 3. Runs the command in a dedicated session/process group (`setsid` when available)
///    recording its PGID into `pgid_file`, via `/usr/bin/env -i` (NEVER passing `--` after assignments).
/// 4. Emits a deterministic `\n__TX_EXIT__:<rc>\n` sentinel so transport failures
///    (e.g., SSH exit 255 / docker exec failure) cannot masquerade as guest step exit codes.
pub(crate) const GUEST_WRAPPER_SCRIPT: &str = r#"run_root=$1
checkout_root=$2
target_cwd=$3
pgid_file=$4
shift 4
if [ -n "$run_root" ]; then
  umask 077
  mkdir -p -- "$run_root" "$run_root/home" "$run_root/tmp" || { printf '%s\n' 'verify_pr: failed to prepare isolated run dir' >&2; printf '\n__TX_EXIT__:126\n'; exit 0; }
  chmod 700 "$run_root" "$run_root/home" "$run_root/tmp" || { printf '%s\n' 'verify_pr: failed to secure isolated run dir' >&2; printf '\n__TX_EXIT__:126\n'; exit 0; }
fi
if [ -n "$checkout_root" ]; then
  root_real=$(cd -P -- "$checkout_root" 2>/dev/null && pwd -P) || { printf '%s\n' 'verify_pr: invalid checkout root' >&2; printf '\n__TX_EXIT__:126\n'; exit 0; }
  if [ -n "$target_cwd" ]; then
    cwd_real=$(cd -P -- "$target_cwd" 2>/dev/null && pwd -P) || { printf '%s\n' 'verify_pr: step working directory not found' >&2; printf '\n__TX_EXIT__:126\n'; exit 0; }
  else
    cwd_real=$root_real
  fi
  case "$cwd_real" in
    "$root_real"|"$root_real"/*) ;;
    *) printf '%s\n' 'verify_pr: step working directory escapes checkout root via symlink' >&2; printf '\n__TX_EXIT__:126\n'; exit 0 ;;
  esac
  cd -P -- "$cwd_real" || { printf '%s\n' 'verify_pr: failed to enter working directory' >&2; printf '\n__TX_EXIT__:126\n'; exit 0; }
elif [ -n "$target_cwd" ]; then
  cd -P -- "$target_cwd" || { printf '%s\n' 'verify_pr: working directory not found' >&2; printf '\n__TX_EXIT__:126\n'; exit 0; }
fi
if [ -n "$pgid_file" ]; then
  has_setsid=0
  step_pid=""
  step_tag="tx-verify-step:$pgid_file"
  trap 'if [ -n "$step_pid" ]; then if [ "$has_setsid" = 1 ]; then kill -TERM -"$step_pid" 2>/dev/null || true; kill -KILL -"$step_pid" 2>/dev/null || true; else kill -TERM "$step_pid" 2>/dev/null || true; kill -KILL "$step_pid" 2>/dev/null || true; fi; fi; rm -f -- "$pgid_file" 2>/dev/null || true; exit 143' TERM INT HUP
  if command -v setsid >/dev/null 2>&1; then
    has_setsid=1
    TERMINALX_VERIFY_STEP_MARKER="$pgid_file" setsid /bin/sh -c 'umask 077; pgid_file=$1; shift; printf "%s\n" "$$" > "$pgid_file"; child=""; trap '\''if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; kill -KILL "$child" 2>/dev/null || true; fi; exit 143'\'' TERM INT HUP; /usr/bin/env -i TERMINALX_VERIFY_STEP_MARKER="$pgid_file" "$@" & child=$!; wait "$child"; rc=$?; exit "$rc"' "$step_tag" "$pgid_file" "$@" &
  else
    TERMINALX_VERIFY_STEP_MARKER="$pgid_file" /bin/sh -c 'umask 077; pgid_file=$1; shift; printf "%s\n" "$$" > "$pgid_file"; child=""; trap '\''if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; kill -KILL "$child" 2>/dev/null || true; fi; exit 143'\'' TERM INT HUP; /usr/bin/env -i TERMINALX_VERIFY_STEP_MARKER="$pgid_file" "$@" & child=$!; wait "$child"; rc=$?; exit "$rc"' "$step_tag" "$pgid_file" "$@" &
  fi
  step_pid=$!
  wait "$step_pid"
  rc=$?
  # Reap any lingering background descendants in the step's process group using
  # the in-memory `step_pid` (never trusting the guest-writable `pgid_file`).
  if [ "$has_setsid" = 1 ]; then
    if kill -0 -"$step_pid" 2>/dev/null; then
      kill -TERM -"$step_pid" 2>/dev/null || true
      sleep 0.1
      kill -KILL -"$step_pid" 2>/dev/null || true
    fi
  fi
  rm -f -- "$pgid_file" 2>/dev/null || true
else
  /usr/bin/env -i "$@"
  rc=$?
fi
printf '\n__TX_EXIT__:%d\n' "$rc"
exit 0"#;

/// POSIX shell script to forcefully terminate ONLY guest processes verified to
/// belong to this verification step via `TERMINALX_VERIFY_STEP_MARKER=<pgid_file>`
/// or the supervisor argv tag `tx-verify-step:<pgid_file>`. Never blindly trusts
/// the guest-writable `pgid_file`, preventing a hostile PR script from redirecting
/// `kill -KILL` onto unrelated guest processes or PGID 1.
pub(crate) const GUEST_KILL_PGID_SCRIPT: &str = r#"pgid_file=$1
marker="TERMINALX_VERIFY_STEP_MARKER=$pgid_file"
tag="tx-verify-""step:$pgid_file"
self_pid=$$
parent_pid=$PPID
self_pgid=$(ps -o pgid= -p "$self_pid" 2>/dev/null | tr -d '[:space:]')
kill_verified_target() {
  target_pid=$1
  target_pgid=$2
  case "$target_pgid" in
    ""|*[!0-9]*) ;;
    *)
      if [ "$target_pgid" -gt 1 ] && [ "$target_pgid" != "$self_pid" ] && [ "$target_pgid" != "$parent_pid" ] && [ "$target_pgid" != "$self_pgid" ]; then
        kill -TERM -"$target_pgid" 2>/dev/null || true
        sleep 0.2
        kill -KILL -"$target_pgid" 2>/dev/null || true
      fi
      ;;
  esac
  case "$target_pid" in
    ""|*[!0-9]*) ;;
    *)
      if [ "$target_pid" -gt 1 ] && [ "$target_pid" != "$self_pid" ] && [ "$target_pid" != "$parent_pid" ]; then
        kill -TERM "$target_pid" 2>/dev/null || true
        sleep 0.05
        kill -KILL "$target_pid" 2>/dev/null || true
      fi
      ;;
  esac
}
pid_has_marker() {
  cand=$1
  if [ -r "/proc/$cand/environ" ]; then
    if tr '\0' '\n' < "/proc/$cand/environ" 2>/dev/null | grep -Fqx -- "$marker"; then
      return 0
    fi
  fi
  if [ -r "/proc/$cand/cmdline" ]; then
    if tr '\0' '\n' < "/proc/$cand/cmdline" 2>/dev/null | grep -Fqx -- "$tag"; then
      return 0
    fi
  fi
  ps -ww -o args= -p "$cand" 2>/dev/null | tr ' \t' '\n\n' | grep -Fqx -- "$tag"
}
if [ -d /proc ]; then
  for envfile in /proc/[0-9]*/environ; do
    [ -r "$envfile" ] || continue
    cand=${envfile#/proc/}
    cand=${cand%/environ}
    case "$cand" in
      ""|*[!0-9]*) continue ;;
    esac
    if [ "$cand" -le 1 ] || [ "$cand" = "$self_pid" ] || [ "$cand" = "$parent_pid" ]; then
      continue
    fi
    if tr '\0' '\n' < "$envfile" 2>/dev/null | grep -Fqx -- "$marker"; then
      cand_pgid=$(ps -o pgid= -p "$cand" 2>/dev/null | tr -d '[:space:]')
      kill_verified_target "$cand" "$cand_pgid"
    fi
  done
fi
if [ -f "$pgid_file" ]; then
  pgid=$(cat "$pgid_file" 2>/dev/null | tr -d '[:space:]')
  case "$pgid" in
    ""|*[!0-9]*) ;;
    *)
      if [ "$pgid" -gt 1 ] && [ "$pgid" != "$self_pid" ] && [ "$pgid" != "$parent_pid" ] && [ "$pgid" != "$self_pgid" ]; then
        if pid_has_marker "$pgid"; then
          actual_pgid=$(ps -o pgid= -p "$pgid" 2>/dev/null | tr -d '[:space:]')
          kill_verified_target "$pgid" "${actual_pgid:-$pgid}"
        fi
      fi
      ;;
  esac
  rm -f -- "$pgid_file" 2>/dev/null || true
fi
printf '\n__TX_EXIT__:0\n'
exit 0"#;

fn guest_scrubbed_env() -> Vec<(String, String)> {
    vec![
        ("CI".to_string(), "1".to_string()),
        ("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()),
        ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
        ("GIT_CONFIG_GLOBAL".to_string(), "/dev/null".to_string()),
        ("GIT_ALLOW_PROTOCOL".to_string(), "none".to_string()),
    ]
}

/// Scrubbed guest environment used ONLY for controlled checkout operations
/// inside pure Cloud VMs where local `file` git transport is required.
fn guest_checkout_env() -> Vec<(String, String)> {
    vec![
        ("CI".to_string(), "1".to_string()),
        ("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()),
        ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
        ("GIT_CONFIG_GLOBAL".to_string(), "/dev/null".to_string()),
        ("GIT_ALLOW_PROTOCOL".to_string(), "file".to_string()),
    ]
}

/// Build an exact, portable `/usr/bin/env -i ... <program> <args...>` argv
/// without placing `--` after `KEY=VAL` assignments (which GNU `env` treats as
/// the command name and exits 127).
pub(crate) fn build_env_command_args(
    safe_path: &str,
    run_root: Option<&str>,
    extra_fixed_env: &[(&str, &str)],
    extra_env: &[(String, String)],
    program: &str,
    args: &[String],
) -> Result<Vec<String>> {
    if program.is_empty()
        || program.len() > 512
        || program.chars().any(|c| c.is_control() || c.is_whitespace())
        || program.starts_with('-')
        || program.contains('=')
    {
        bail!("Invalid guest command executable.");
    }
    let mut argv = vec![
        "/usr/bin/env".to_string(),
        "-i".to_string(),
        format!("PATH={safe_path}"),
    ];
    if let Some(root) = run_root {
        validate_guest_verify_path(root)?;
        argv.push(format!("HOME={root}/home"));
        argv.push(format!("TMPDIR={root}/tmp"));
    }
    for (k, v) in extra_fixed_env {
        if run_root.is_some() && matches!(*k, "HOME" | "TMPDIR") {
            continue;
        }
        argv.push(format!("{k}={v}"));
    }
    for (key, val) in extra_env {
        if !is_valid_env_key(key) || val.chars().any(|c| c.is_control()) {
            bail!("Invalid guest environment entry.");
        }
        if matches!(key.as_str(), "PATH" | "HOME" | "TMPDIR") {
            continue;
        }
        argv.push(format!("{key}={val}"));
    }
    argv.push(program.to_string());
    argv.extend(args.iter().cloned());
    Ok(argv)
}

/// Build `(script, positional_args)` for executing `req` inside `/bin/sh -c <script> _ <args...>`.
pub(crate) fn build_guest_wrapper_invocation(
    req: &GuestExecRequest,
    safe_path: &str,
    extra_fixed_env: &[(&str, &str)],
) -> Result<(String, Vec<String>)> {
    if let Some(root) = req.run_root.as_deref() {
        validate_guest_verify_path(root)?;
    }
    if let Some(co_root) = req.checkout_root.as_deref() {
        validate_guest_verify_path(co_root)?;
    }
    if let Some(pgid) = req.pgid_file.as_deref() {
        validate_guest_verify_path(pgid)?;
    }
    if let Some(cwd) = req.cwd.as_deref() {
        if cwd.is_empty() || cwd.chars().any(|c| c.is_control()) {
            bail!("Invalid guest working directory.");
        }
    }
    let env_argv = build_env_command_args(
        safe_path,
        req.run_root.as_deref(),
        extra_fixed_env,
        &req.env,
        &req.program,
        &req.args,
    )?;
    // Strip leading ["/usr/bin/env", "-i"]; wrapper passes the rest to `/usr/bin/env -i "$@"`.
    let env_tail = &env_argv[2..];
    let mut positional = Vec::with_capacity(4 + env_tail.len());
    positional.push(req.run_root.clone().unwrap_or_default());
    positional.push(req.checkout_root.clone().unwrap_or_default());
    positional.push(req.cwd.clone().unwrap_or_default());
    positional.push(req.pgid_file.clone().unwrap_or_default());
    positional.extend(env_tail.iter().cloned());
    Ok((GUEST_WRAPPER_SCRIPT.to_string(), positional))
}

/// Separate transport failure (outer non-zero exit or missing sentinel) from
/// guest command exit status using the deterministic `__TX_EXIT__:<rc>` line.
pub(crate) fn parse_guest_exit_sentinel(
    outer_exit: Option<i32>,
    raw_stdout: &str,
    raw_stderr: &str,
) -> Result<(i32, String)> {
    if outer_exit != Some(0) {
        let detail = redact_secrets(raw_stderr.trim());
        bail!(
            "Guest transport error (transport exited {:?}{})",
            outer_exit,
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        );
    }
    let trimmed_end = raw_stdout.strip_suffix('\n').unwrap_or(raw_stdout);
    let (prefix, last_line) = match trimmed_end.rsplit_once('\n') {
        Some((head, tail)) => (Some(head), tail),
        None => (None, trimmed_end),
    };
    let Some(code_str) = last_line.strip_prefix(GUEST_EXIT_SENTINEL_PREFIX) else {
        let detail = redact_secrets(raw_stderr.trim());
        bail!(
            "Guest transport error: missing exit-status sentinel{}",
            if detail.is_empty() {
                String::new()
            } else {
                format!(" ({detail})")
            }
        );
    };
    let rc: i32 = code_str.trim().parse().map_err(|_| {
        anyhow!("Guest transport error: malformed exit-status sentinel")
    })?;
    let clean_stdout = prefix.unwrap_or("").to_string();
    Ok((rc, clean_stdout))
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

    fn pin_cloud_ssh_config(&self, vm_id: &str) -> Result<PinnedSshConfig> {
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
        let meta = std::fs::symlink_metadata(&conf_path)
            .context("inspect managed Cloud VM SSH config")?;
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_SSH_CONF_BYTES {
            bail!(
                "Cloud VM '{}' SSH config failed safety validation; refusing to fall back to host execution.",
                redact_secrets(vm_id)
            );
        }
        let bytes = std::fs::read(&conf_path).context("read managed Cloud VM SSH config")?;
        let config_sha256 = format!("{:x}", Sha256::digest(&bytes));
        let canonical_config_path = crate::paths::canonicalize(&conf_path)
            .context("canonicalize managed Cloud VM SSH config path")?;
        #[cfg(unix)]
        let dev_inode = {
            use std::os::unix::fs::MetadataExt;
            Some((meta.dev(), meta.ino()))
        };
        Ok(PinnedSshConfig {
            ssh_binary: ssh_bin,
            canonical_config_path,
            host_alias: format!("{vm_id}.terminalx"),
            config_sha256,
            #[cfg(unix)]
            dev_inode,
        })
    }

    /// Reuse and re-verify the SSH config identity pinned during `provision_runtime`
    /// without rediscovering `~/.ssh/terminalx/*.conf` on subsequent calls.
    pub(crate) fn verify_pinned_ssh_config(session: &GuestVmSession) -> Result<&PinnedSshConfig> {
        let pinned = session.pinned_ssh.as_ref().ok_or_else(|| {
            anyhow!(
                "Cloud VM '{}' session has no pinned SSH configuration; refusing to fall back to host execution.",
                redact_secrets(&session.vm_id)
            )
        })?;
        let meta = std::fs::symlink_metadata(&pinned.canonical_config_path).with_context(|| {
            "Pinned Cloud VM SSH config disappeared during verification; refusing to fall back to host execution"
        })?;
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_SSH_CONF_BYTES {
            bail!("Pinned Cloud VM SSH config is no longer a valid regular file; refusing to fall back to host execution.");
        }
        #[cfg(unix)]
        if let Some((expected_dev, expected_ino)) = pinned.dev_inode {
            use std::os::unix::fs::MetadataExt;
            if (meta.dev(), meta.ino()) != (expected_dev, expected_ino) {
                bail!("Pinned Cloud VM SSH config inode changed mid-run; refusing to continue.");
            }
        }
        let bytes = std::fs::read(&pinned.canonical_config_path)
            .context("re-read pinned Cloud VM SSH config for digest verification")?;
        let actual_sha256 = format!("{:x}", Sha256::digest(&bytes));
        if actual_sha256 != pinned.config_sha256 {
            bail!("Pinned Cloud VM SSH config digest changed mid-run; refusing to continue.");
        }
        Ok(pinned)
    }

    pub(crate) fn build_cloud_remote_command(req: &GuestExecRequest) -> Result<String> {
        let (script, positional) =
            build_guest_wrapper_invocation(req, GUEST_SAFE_CLOUD_VM_PATH, &[])?;
        let mut parts = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            posix_shell_quote(&script),
            "_".to_string(),
        ];
        for arg in &positional {
            parts.push(posix_shell_quote(arg));
        }
        Ok(parts.join(" "))
    }

    fn build_cloud_kill_remote_command(pgid_file: &str) -> Result<String> {
        validate_guest_verify_path(pgid_file)?;
        Ok(format!(
            "/bin/sh -c {} _ {}",
            posix_shell_quote(GUEST_KILL_PGID_SCRIPT),
            posix_shell_quote(pgid_file)
        ))
    }
}

impl GuestCommandTransport for TerminalXGuestTransport {
    fn verify_and_connect(
        &self,
        runtime: VerifyTargetRuntime,
        vm_id: &str,
        cancel: &AtomicBool,
    ) -> Result<GuestVmSession> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled during runtime provisioning.");
        }
        let clean_id = validate_vm_id(vm_id)?;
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
                    pinned_ssh: None,
                };
                let probe = self.exec_in_guest(
                    &session,
                    &GuestExecRequest {
                        program: "true".to_string(),
                        args: Vec::new(),
                        cwd: Some("/tmp".to_string()),
                        env: guest_scrubbed_env(),
                        timeout: Duration::from_secs(10),
                        run_root: None,
                        checkout_root: None,
                        pgid_file: None,
                    },
                    cancel,
                )?;
                if probe.cancelled {
                    bail!("Verification run was cancelled during Local VM provisioning.");
                }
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
                let pinned = self.pin_cloud_ssh_config(&clean_id)?;
                let session = GuestVmSession {
                    runtime: VerifyTargetRuntime::CloudVm,
                    vm_id: clean_id.clone(),
                    transport_kind: "cloud-ssh".to_string(),
                    guest_root: "/tmp".to_string(),
                    pinned_ssh: Some(pinned),
                };
                let probe = self.exec_in_guest(
                    &session,
                    &GuestExecRequest {
                        program: "true".to_string(),
                        args: Vec::new(),
                        cwd: Some("/tmp".to_string()),
                        env: guest_scrubbed_env(),
                        timeout: Duration::from_secs(15),
                        run_root: None,
                        checkout_root: None,
                        pgid_file: None,
                    },
                    cancel,
                )?;
                if probe.cancelled {
                    bail!("Verification run was cancelled during Cloud VM provisioning.");
                }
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
                Ok(session)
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
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled while syncing repository snapshot to guest.");
        }
        validate_guest_verify_path(guest_bundle_path)?;
        let guest_parent = guest_bundle_path
            .rsplit_once('/')
            .map(|(p, _)| p)
            .ok_or_else(|| anyhow!("Guest snapshot path must have a parent directory."))?;
        validate_guest_verify_path(guest_parent)?;

        let file = std::fs::File::open(local_bundle_path)
            .context("open staged verification repository archive on host")?;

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
                    r#"umask 077 && mkdir -p -- "$1" && chmod 700 "$1" && cat > "$2""#,
                    "_",
                    guest_parent,
                    guest_bundle_path,
                ])
                .env("PATH", crate::binpath::login_path())
                .stdin(Stdio::from(file));
                c
            }
            VerifyTargetRuntime::CloudVm => {
                let pinned = Self::verify_pinned_ssh_config(session)?;
                let remote_cmd = format!(
                    "umask 077 && mkdir -p -- {} && chmod 700 {} && cat > {}",
                    posix_shell_quote(guest_parent),
                    posix_shell_quote(guest_parent),
                    posix_shell_quote(guest_bundle_path)
                );
                let mut c = Command::new(&pinned.ssh_binary);
                c.arg("-F")
                    .arg(&pinned.canonical_config_path)
                    .args([
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=15",
                        "-o",
                        "StrictHostKeyChecking=yes",
                        "-T",
                        "--",
                        &pinned.host_alias,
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
            bail!("Verification run was cancelled while syncing repository snapshot to guest.");
        }
        if out.timed_out {
            bail!("Timed out syncing repository snapshot into guest VM.");
        }
        if out.exit_code != Some(0) {
            let detail = redact_secrets(out.stderr.trim());
            bail!(
                "Failed to sync repository snapshot into guest VM: {}",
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

        let mut cmd = match session.runtime {
            VerifyTargetRuntime::LocalVm => {
                let (bin_path, container_id) = Self::resolve_session_container(session)?;
                let (script, positional) = build_guest_wrapper_invocation(
                    req,
                    GUEST_SAFE_LOCAL_VM_PATH,
                    &[("HOME", "/home/cua"), ("USER", "cua")],
                )?;
                let mut c = Command::new(bin_path);
                c.args(["exec", "-u", "cua", &container_id, "/bin/sh", "-c", &script, "_"]);
                c.args(&positional);
                c.env("PATH", crate::binpath::login_path())
                    .stdin(Stdio::null());
                c
            }
            VerifyTargetRuntime::CloudVm => {
                let pinned = Self::verify_pinned_ssh_config(session)?;
                let remote_cmd = Self::build_cloud_remote_command(req)?;
                let mut c = Command::new(&pinned.ssh_binary);
                c.arg("-F")
                    .arg(&pinned.canonical_config_path)
                    .args([
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=15",
                        "-o",
                        "StrictHostKeyChecking=yes",
                        "-T",
                        "--",
                        &pinned.host_alias,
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

        let raw = run_child_bounded(&mut cmd, req.timeout, cancel)?;
        if raw.cancelled || raw.timed_out {
            if let Some(pgid_file) = req.pgid_file.as_deref() {
                let _ = self.kill_guest_process_group(session, pgid_file);
            }
            return Ok(raw);
        }

        let (guest_exit_code, clean_stdout) =
            parse_guest_exit_sentinel(raw.exit_code, &raw.stdout, &raw.stderr)?;
        Ok(GuestCommandOutput {
            exit_code: Some(guest_exit_code),
            stdout: clean_stdout,
            stderr: raw.stderr,
            timed_out: false,
            cancelled: false,
        })
    }

    fn kill_guest_process_group(&self, session: &GuestVmSession, pgid_file: &str) -> Result<()> {
        validate_guest_verify_path(pgid_file)?;
        let never_cancel = AtomicBool::new(false);
        let mut cmd = match session.runtime {
            VerifyTargetRuntime::LocalVm => {
                let (bin_path, container_id) = Self::resolve_session_container(session)?;
                let mut c = Command::new(bin_path);
                c.args([
                    "exec",
                    "-u",
                    "cua",
                    &container_id,
                    "/bin/sh",
                    "-c",
                    GUEST_KILL_PGID_SCRIPT,
                    "_",
                    pgid_file,
                ])
                .env("PATH", crate::binpath::login_path())
                .stdin(Stdio::null());
                c
            }
            VerifyTargetRuntime::CloudVm => {
                let pinned = Self::verify_pinned_ssh_config(session)?;
                let remote_cmd = Self::build_cloud_kill_remote_command(pgid_file)?;
                let mut c = Command::new(&pinned.ssh_binary);
                c.arg("-F")
                    .arg(&pinned.canonical_config_path)
                    .args([
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=10",
                        "-o",
                        "StrictHostKeyChecking=yes",
                        "-T",
                        "--",
                        &pinned.host_alias,
                        &remote_cmd,
                    ])
                    .env("PATH", crate::binpath::login_path())
                    .stdin(Stdio::null());
                c
            }
            VerifyTargetRuntime::LocalHost => {
                bail!("kill_guest_process_group is only valid for guest VM runtimes.");
            }
        };
        let out = run_child_bounded(&mut cmd, Duration::from_secs(10), &never_cancel)?;
        if out.timed_out {
            bail!("Timed out terminating guest process group.");
        }
        let (rc, _) = parse_guest_exit_sentinel(out.exit_code, &out.stdout, &out.stderr)?;
        if rc != 0 {
            bail!("Guest process-group kill exited with status {rc}.");
        }
        Ok(())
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

        // Never globally auto-discover or advertise an arbitrary `~/.ssh/terminalx/*.conf`
        // across unrelated workspaces/orgs. Cloud VM requires an explicit workspace-bound VM ID.
        let cloud_vm_reason = if crate::binpath::resolve("ssh").is_none() {
            Some("OpenSSH client (ssh) is not installed on PATH".to_string())
        } else {
            Some("Cloud VM requires an explicit workspace-bound Cloud VM ID".to_string())
        };

        VerifyRuntimeAvailability {
            local_vm_id,
            local_vm_reason,
            cloud_vm_id: None,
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

const MAX_LS_TREE_BYTES: usize = 64 * 1024 * 1024;
const MAX_SYMLINK_TARGET_BYTES: u64 = 64 * 1024;

struct ChildProcessGroupGuard {
    child: Option<std::process::Child>,
}

impl Drop for ChildProcessGroupGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            kill_process_group_and_reap(&mut child);
        }
    }
}

fn raw_path_from_git_bytes(raw: &[u8]) -> Result<PathBuf> {
    if raw.is_empty() || raw.contains(&0) {
        bail!("Git tree entry contains an empty or NUL path.");
    }
    if raw[0] == b'/' {
        bail!("Git tree entry contains an absolute path.");
    }
    for segment in raw.split(|&b| b == b'/') {
        if segment.is_empty() || segment == b"." || segment == b".." {
            bail!("Git tree entry contains an unsafe relative path component.");
        }
    }
    #[cfg(unix)]
    {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        Ok(PathBuf::from(OsStr::from_bytes(raw)))
    }
    #[cfg(not(unix))]
    {
        let s = std::str::from_utf8(raw).context("git tree path is not valid UTF-8")?;
        Ok(PathBuf::from(s))
    }
}

fn raw_link_target_from_git_bytes(raw: &[u8]) -> Result<PathBuf> {
    if raw.is_empty() || raw.contains(&0) {
        bail!("Git symlink entry has an empty or NUL target.");
    }
    #[cfg(unix)]
    {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        Ok(PathBuf::from(OsStr::from_bytes(raw)))
    }
    #[cfg(not(unix))]
    {
        let s = std::str::from_utf8(raw).context("git symlink target is not valid UTF-8")?;
        Ok(PathBuf::from(s))
    }
}

/// Export the exact single-commit tree at `resolved_sha` into `archive_file`
/// directly from Git objects (`git ls-tree -r -z` + `git cat-file --batch`),
/// bypassing `.gitattributes` (`export-ignore`, `export-subst`, filters) and
/// omitting all prior commit history.
fn stage_single_commit_tree_tar(
    repo_root: &Path,
    resolved_sha: &str,
    archive_file: &Path,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<()> {
    use std::io::{BufRead, BufReader, BufWriter, Read, Write};

    let deadline = Instant::now() + timeout;

    let mut ls_cmd = crate::git::git();
    ls_cmd
        .current_dir(repo_root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ALLOW_PROTOCOL", "none")
        .args(["ls-tree", "-r", "-z", resolved_sha])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        ls_cmd.process_group(0);
    }

    let mut ls_child = ls_cmd
        .spawn()
        .context("failed to spawn git ls-tree for single-commit archive")?;
    let ls_pgid = ls_child.id();
    let ls_stdout_pipe = ls_child.stdout.take();
    let ls_stderr_rx = drain_pipe_tail(ls_child.stderr.take(), PIPE_READ_CAP_BYTES);
    let (ls_stdout_tx, ls_stdout_rx) = std::sync::mpsc::channel::<Result<Vec<u8>>>();
    std::thread::spawn(move || {
        let res = (|| -> Result<Vec<u8>> {
            let Some(mut pipe) = ls_stdout_pipe else {
                return Ok(Vec::new());
            };
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                let n = pipe.read(&mut chunk)?;
                if n == 0 {
                    break;
                }
                if buf.len().saturating_add(n) > MAX_LS_TREE_BYTES {
                    bail!("Repository tree listing exceeded maximum supported archive size.");
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Ok(buf)
        })();
        let _ = ls_stdout_tx.send(res);
    });

    let ls_status = loop {
        if let Some(status) = ls_child.try_wait()? {
            kill_process_group_by_id(ls_pgid);
            break Some(status);
        }
        if cancel.load(Ordering::SeqCst) {
            kill_process_group_and_reap(&mut ls_child);
            bail!("Verification run was cancelled while staging repository snapshot.");
        }
        if Instant::now() >= deadline {
            kill_process_group_and_reap(&mut ls_child);
            bail!("Timed out staging repository snapshot archive for guest VM.");
        }
        std::thread::sleep(Duration::from_millis(15));
    };

    let ls_stderr_bytes = ls_stderr_rx
        .recv_timeout(PIPE_DRAIN_DEADLINE_NORMAL)
        .unwrap_or_default();
    if ls_status.and_then(|s| s.code()) != Some(0) {
        let stderr = redact_secrets(String::from_utf8_lossy(&ls_stderr_bytes).trim());
        bail!(
            "Failed to list commit tree for guest VM archive: {}",
            if stderr.is_empty() {
                "git ls-tree failed".to_string()
            } else {
                stderr
            }
        );
    }
    let ls_bytes = ls_stdout_rx
        .recv_timeout(PIPE_DRAIN_DEADLINE_NORMAL)
        .context("timed out reading git ls-tree output")??;

    struct TreeEntry<'a> {
        mode: &'a str,
        obj_type: &'a str,
        oid: &'a str,
        path: PathBuf,
    }

    let mut entries = Vec::new();
    let mut needs_cat_file = false;
    for raw_record in ls_bytes.split(|&b| b == 0) {
        if raw_record.is_empty() {
            continue;
        }
        let Some(tab_pos) = raw_record.iter().position(|&b| b == b'\t') else {
            bail!("Malformed git ls-tree record (missing tab separator).");
        };
        let meta = std::str::from_utf8(&raw_record[..tab_pos])
            .context("malformed UTF-8 in git ls-tree header")?;
        let mut parts = meta.split_ascii_whitespace();
        let (Some(mode), Some(obj_type), Some(oid), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            bail!("Malformed git ls-tree metadata columns.");
        };
        if !((oid.len() == 40 || oid.len() == 64) && oid.bytes().all(|b| b.is_ascii_hexdigit())) {
            bail!("Invalid object hash in git ls-tree output.");
        }
        let path = raw_path_from_git_bytes(&raw_record[tab_pos + 1..])?;
        if obj_type == "blob" {
            needs_cat_file = true;
        }
        entries.push(TreeEntry {
            mode,
            obj_type,
            oid,
            path,
        });
    }

    let file = std::fs::File::create(archive_file)
        .with_context(|| format!("failed to create staged tar archive {}", archive_file.display()))?;
    let mut builder = tar::Builder::new(BufWriter::new(file));

    if needs_cat_file {
        let mut cat_cmd = crate::git::git();
        cat_cmd
            .current_dir(repo_root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_ALLOW_PROTOCOL", "none")
            .args(["cat-file", "--batch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cat_cmd.process_group(0);
        }

        let mut cat_child = cat_cmd
            .spawn()
            .context("failed to spawn git cat-file --batch for single-commit archive")?;
        let cat_pgid = cat_child.id();
        let mut cat_stdin = cat_child
            .stdin
            .take()
            .context("missing stdin for git cat-file --batch")?;
        let cat_stdout = cat_child
            .stdout
            .take()
            .context("missing stdout for git cat-file --batch")?;
        let cat_stderr_rx = drain_pipe_tail(cat_child.stderr.take(), PIPE_READ_CAP_BYTES);
        let mut cat_guard = ChildProcessGroupGuard {
            child: Some(cat_child),
        };
        let mut cat_reader = BufReader::new(cat_stdout);
        let mut header_line = String::new();

        // Scoped watchdog kills the `git cat-file --batch` process group if
        // `cancel` triggers or `deadline` expires while a blocking read/write is
        // in progress, unblocking pipe I/O immediately. Joining inside the scope
        // before reaping `cat_child` guarantees `cat_pgid` cannot be recycled.
        let cat_done = AtomicBool::new(false);
        let abort_cancelled = AtomicBool::new(false);
        let abort_timed_out = AtomicBool::new(false);
        let stream_result: Result<()> = std::thread::scope(|scope| {
            scope.spawn(|| {
                while !cat_done.load(Ordering::SeqCst) {
                    if cancel.load(Ordering::SeqCst) {
                        abort_cancelled.store(true, Ordering::SeqCst);
                        kill_process_group_by_id(cat_pgid);
                        break;
                    }
                    if Instant::now() >= deadline {
                        abort_timed_out.store(true, Ordering::SeqCst);
                        kill_process_group_by_id(cat_pgid);
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            });

            let res = (|| -> Result<()> {
                for entry in &entries {
                    if cancel.load(Ordering::SeqCst) {
                        bail!("Verification run was cancelled while staging repository snapshot.");
                    }
                    if Instant::now() >= deadline {
                        bail!("Timed out staging repository snapshot archive for guest VM.");
                    }
                    match (entry.mode, entry.obj_type) {
                        ("160000", "commit") => {
                            let mut header = tar::Header::new_gnu();
                            header.set_entry_type(tar::EntryType::Directory);
                            header.set_mode(0o755);
                            header.set_size(0);
                            header.set_mtime(0);
                            builder
                                .append_data(&mut header, &entry.path, std::io::empty())
                                .context("failed to write submodule placeholder to tar archive")?;
                        }
                        ("120000", "blob") => {
                            writeln!(cat_stdin, "{}", entry.oid)?;
                            cat_stdin.flush()?;
                            header_line.clear();
                            let read_n = cat_reader.read_line(&mut header_line)?;
                            if read_n == 0 {
                                bail!("Unexpected EOF from git cat-file while staging symlink.");
                            }
                            let mut hparts = header_line.trim_end_matches(['\r', '\n']).split(' ');
                            let (Some(_oid), Some("blob"), Some(size_str), None) =
                                (hparts.next(), hparts.next(), hparts.next(), hparts.next())
                            else {
                                bail!("Unexpected git cat-file header while staging symlink.");
                            };
                            let size: u64 = size_str
                                .parse()
                                .context("invalid blob size in git cat-file header")?;
                            if size > MAX_SYMLINK_TARGET_BYTES {
                                bail!("Symlink target in commit tree exceeds safety limit.");
                            }
                            let mut target_bytes = vec![0u8; size as usize];
                            cat_reader.read_exact(&mut target_bytes)?;
                            let mut nl = [0u8; 1];
                            cat_reader.read_exact(&mut nl)?;
                            if nl[0] != b'\n' {
                                bail!("Malformed trailing delimiter in git cat-file symlink stream.");
                            }
                            let target_path = raw_link_target_from_git_bytes(&target_bytes)?;
                            let mut header = tar::Header::new_gnu();
                            header.set_entry_type(tar::EntryType::Symlink);
                            header.set_mode(0o777);
                            header.set_size(0);
                            header.set_mtime(0);
                            builder
                                .append_link(&mut header, &entry.path, &target_path)
                                .context("failed to write symlink entry to tar archive")?;
                        }
                        (m @ ("100644" | "100755"), "blob") => {
                            writeln!(cat_stdin, "{}", entry.oid)?;
                            cat_stdin.flush()?;
                            header_line.clear();
                            let read_n = cat_reader.read_line(&mut header_line)?;
                            if read_n == 0 {
                                bail!("Unexpected EOF from git cat-file while staging blob.");
                            }
                            let mut hparts = header_line.trim_end_matches(['\r', '\n']).split(' ');
                            let (Some(_oid), Some("blob"), Some(size_str), None) =
                                (hparts.next(), hparts.next(), hparts.next(), hparts.next())
                            else {
                                bail!("Unexpected git cat-file header while staging blob.");
                            };
                            let size: u64 = size_str
                                .parse()
                                .context("invalid blob size in git cat-file header")?;
                            let mut header = tar::Header::new_gnu();
                            header.set_entry_type(tar::EntryType::Regular);
                            header.set_mode(if m == "100755" { 0o755 } else { 0o644 });
                            header.set_size(size);
                            header.set_mtime(0);
                            builder
                                .append_data(&mut header, &entry.path, (&mut cat_reader).take(size))
                                .context("failed to stream blob into tar archive")?;
                            let mut nl = [0u8; 1];
                            cat_reader.read_exact(&mut nl)?;
                            if nl[0] != b'\n' {
                                bail!("Malformed trailing delimiter in git cat-file blob stream.");
                            }
                        }
                        (mode, obj_type) => {
                            bail!("Unsupported git tree entry mode/type ({mode} {obj_type}) while staging archive.");
                        }
                    }
                }
                Ok(())
            })();
            cat_done.store(true, Ordering::SeqCst);
            res
        });

        if abort_cancelled.load(Ordering::SeqCst) || cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled while staging repository snapshot.");
        }
        if abort_timed_out.load(Ordering::SeqCst) {
            bail!("Timed out staging repository snapshot archive for guest VM.");
        }
        stream_result?;

        drop(cat_stdin);
        let mut cat_child = cat_guard
            .child
            .take()
            .expect("cat-file child active");
        let cat_status = loop {
            if let Some(status) = cat_child.try_wait()? {
                kill_process_group_by_id(cat_pgid);
                break Some(status);
            }
            if cancel.load(Ordering::SeqCst) {
                kill_process_group_and_reap(&mut cat_child);
                bail!("Verification run was cancelled while staging repository snapshot.");
            }
            if Instant::now() >= deadline {
                kill_process_group_and_reap(&mut cat_child);
                bail!("Timed out waiting for git cat-file --batch.");
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let cat_stderr_bytes = cat_stderr_rx
            .recv_timeout(PIPE_DRAIN_DEADLINE_NORMAL)
            .unwrap_or_default();
        if cat_status.and_then(|s| s.code()) != Some(0) {
            let stderr = redact_secrets(String::from_utf8_lossy(&cat_stderr_bytes).trim());
            bail!(
                "Failed to read commit objects for guest VM archive: {}",
                if stderr.is_empty() {
                    "git cat-file failed".to_string()
                } else {
                    stderr
                }
            );
        }
    } else {
        for entry in &entries {
            if entry.mode == "160000" && entry.obj_type == "commit" {
                let mut header = tar::Header::new_gnu();
                header.set_entry_type(tar::EntryType::Directory);
                header.set_mode(0o755);
                header.set_size(0);
                header.set_mtime(0);
                builder
                    .append_data(&mut header, &entry.path, std::io::empty())
                    .context("failed to write submodule placeholder to tar archive")?;
            }
        }
    }

    builder.finish().context("failed to finalize staged tar archive")?;
    let mut writer = builder
        .into_inner()
        .context("failed to unwrap staged tar writer")?;
    writer.flush().context("failed to flush staged tar archive")?;
    Ok(())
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

    fn resolve_host_repo_and_sha(
        source_dir: &Path,
        requested_sha: &str,
        cancel: &AtomicBool,
    ) -> Result<(PathBuf, String)> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled while resolving repository.");
        }
        let mut toplevel_cmd = crate::git::git();
        toplevel_cmd
            .current_dir(source_dir)
            .args(["rev-parse", "--show-toplevel"])
            .stdin(Stdio::null());
        let toplevel_out = run_child_bounded(&mut toplevel_cmd, Duration::from_secs(30), cancel)
            .context("failed to inspect git repository for workspace")?;
        if toplevel_out.cancelled {
            bail!("Verification run was cancelled while inspecting git repository.");
        }
        if toplevel_out.timed_out {
            bail!("Timed out inspecting git repository for workspace.");
        }
        if toplevel_out.exit_code != Some(0) {
            bail!("Workspace directory is not a valid git repository.");
        }
        let repo_root_str = crate::git::path_line(&toplevel_out.stdout);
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
        let resolve_out = run_child_bounded(&mut resolve_cmd, Duration::from_secs(30), cancel)
            .context("failed to resolve requested PR commit in git repository")?;
        if resolve_out.cancelled {
            bail!("Verification run was cancelled while resolving PR commit.");
        }
        if resolve_out.timed_out {
            bail!("Timed out resolving requested PR commit in git repository.");
        }
        if resolve_out.exit_code != Some(0) {
            bail!(
                "Requested PR commit '{}' is not present in the local git repository; fetch the PR branch before verifying.",
                requested_sha
            );
        }
        let resolved_sha = resolve_out.stdout.trim().to_ascii_lowercase();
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

    #[allow(clippy::too_many_arguments)]
    fn run_guest_checked(
        &self,
        session: &GuestVmSession,
        run_root: &str,
        pgid_file: &str,
        program: &str,
        args: Vec<String>,
        cwd: Option<String>,
        env: Vec<(String, String)>,
        timeout: Duration,
        cancel: &AtomicBool,
        context_label: &str,
    ) -> Result<String> {
        let out = self.guest_transport.exec_in_guest(
            session,
            &GuestExecRequest {
                program: program.to_string(),
                args,
                cwd,
                env,
                timeout,
                run_root: Some(run_root.to_string()),
                checkout_root: None,
                pgid_file: Some(pgid_file.to_string()),
            },
            cancel,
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
        cancel: &AtomicBool,
    ) -> Result<CheckoutOutcome> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled before guest branch checkout.");
        }
        let session = self.get_guest_session(&ctx.run_id, handle.runtime)?;
        let guest_root = guest_verify_root(&ctx.run_id)?;
        let guest_checkout = format!("{guest_root}/checkout");
        let guest_archive = format!("{guest_root}/pr.tar");
        let guest_pgid = format!("{guest_root}/step.pgid");
        let expected_sha = ctx.plan.request.head_sha.to_ascii_lowercase();

        // For CloudVm with a synthetic remote workspace path (`/workspace` or
        // `/workspace/...`), NEVER inspect an unrelated host `/workspace` directory.
        let use_host_repo = ctx.plan.workspace_path.is_dir()
            && !(handle.runtime == VerifyTargetRuntime::CloudVm
                && is_synthetic_cloud_workspace_path(&ctx.plan.workspace_path));

        if use_host_repo {
            // Host repo is available: export ONLY the exact single-commit Git tree
            // of `resolved_sha` directly from Git object storage (`git ls-tree` +
            // `git cat-file --batch` -> `tar::Builder`), completely bypassing
            // `.gitattributes` (`export-ignore` / `export-subst` / filters) and
            // excluding all prior commit history.
            let (repo_root, resolved_sha) = Self::resolve_host_repo_and_sha(
                &ctx.plan.workspace_path,
                &ctx.plan.request.head_sha,
                cancel,
            )?;

            let staging_dir =
                std::env::temp_dir().join(format!("terminalx-verify-archive-{}", ctx.run_id));
            ensure_private_dir(&staging_dir)?;
            let _staging_guard = IsolatedWorktree {
                parent_dir: staging_dir.clone(),
            };
            let archive_file = staging_dir.join("pr.tar");

            stage_single_commit_tree_tar(
                &repo_root,
                &resolved_sha,
                &archive_file,
                Duration::from_secs(120),
                cancel,
            )?;

            self.guest_transport.sync_repo_bundle(
                &session,
                &archive_file,
                &guest_archive,
                Duration::from_secs(120),
                cancel,
            )?;

            self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
                "mkdir",
                vec!["-p".into(), "--".into(), guest_checkout.clone()],
                Some("/tmp".into()),
                guest_scrubbed_env(),
                Duration::from_secs(30),
                cancel,
                "prepare isolated checkout directory",
            )?;
            self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
                "tar",
                vec![
                    "-xf".into(),
                    guest_archive.clone(),
                    "-C".into(),
                    guest_checkout.clone(),
                ],
                Some(guest_root.clone()),
                guest_scrubbed_env(),
                Duration::from_secs(120),
                cancel,
                "extract single-commit archive",
            )?;
            let _ = self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
                "rm",
                vec!["-f".into(), "--".into(), guest_archive],
                Some(guest_root.clone()),
                guest_scrubbed_env(),
                Duration::from_secs(15),
                cancel,
                "remove staged archive",
            );
            self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
                "git",
                vec!["init".into()],
                Some(guest_checkout.clone()),
                guest_scrubbed_env(),
                Duration::from_secs(30),
                cancel,
                "git init snapshot",
            )?;
            self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
                "git",
                vec!["add".into(), "-A".into()],
                Some(guest_checkout.clone()),
                guest_scrubbed_env(),
                Duration::from_secs(60),
                cancel,
                "git add snapshot",
            )?;
            self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
                "git",
                vec![
                    "-c".into(),
                    "user.name=TerminalX Verify".into(),
                    "-c".into(),
                    "user.email=verify@terminalx.local".into(),
                    "commit".into(),
                    "--allow-empty".into(),
                    "--no-gpg-sign".into(),
                    "-m".into(),
                    format!("PR verification snapshot {resolved_sha}"),
                ],
                Some(guest_checkout.clone()),
                guest_scrubbed_env(),
                Duration::from_secs(60),
                cancel,
                "git commit snapshot",
            )?;
            return Ok(CheckoutOutcome {
                checked_out_sha: resolved_sha,
                working_dir: Some(guest_checkout),
                boot_frame: None,
            });
        }

        if handle.runtime == VerifyTargetRuntime::CloudVm {
            // Pure Cloud VM checkout: clone directly from the workspace inside the
            // cloud guest into an isolated `/tmp/terminalx-verify-<run_id>/checkout`,
            // permitting `GIT_ALLOW_PROTOCOL=file` ONLY for this controlled checkout.
            let guest_source = validate_guest_source_dir(&ctx.plan.request.workspace_dir)?;
            let repo_root = self
                .run_guest_checked(
                    &session,
                    &guest_root,
                    &guest_pgid,
                    "git",
                    vec!["rev-parse".into(), "--show-toplevel".into()],
                    Some(guest_source),
                    guest_checkout_env(),
                    Duration::from_secs(30),
                    cancel,
                    "inspect cloud git repository",
                )?
                .trim()
                .to_string();
            let repo_root = validate_guest_source_dir(&repo_root)?;

            let commit_spec = format!("{expected_sha}^{{commit}}");
            let resolved_sha = self
                .run_guest_checked(
                    &session,
                    &guest_root,
                    &guest_pgid,
                    "git",
                    vec![
                        "rev-parse".into(),
                        "--verify".into(),
                        "--quiet".into(),
                        commit_spec,
                    ],
                    Some(repo_root.clone()),
                    guest_checkout_env(),
                    Duration::from_secs(30),
                    cancel,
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
                &guest_root,
                &guest_pgid,
                "mkdir",
                vec!["-p".into(), "--".into(), guest_root.clone()],
                Some("/tmp".into()),
                guest_checkout_env(),
                Duration::from_secs(30),
                cancel,
                "prepare isolated checkout root",
            )?;
            self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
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
                guest_checkout_env(),
                Duration::from_secs(120),
                cancel,
                "isolated git clone inside cloud VM",
            )?;
            let _ = self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
                "git",
                vec!["remote".into(), "remove".into(), "origin".into()],
                Some(guest_checkout.clone()),
                guest_checkout_env(),
                Duration::from_secs(15),
                cancel,
                "sever origin remote",
            );
            self.run_guest_checked(
                &session,
                &guest_root,
                &guest_pgid,
                "git",
                vec!["checkout".into(), "--detach".into(), resolved_sha.clone()],
                Some(guest_checkout.clone()),
                guest_checkout_env(),
                Duration::from_secs(60),
                cancel,
                "git checkout --detach in cloud VM",
            )?;
            let actual_sha = self
                .run_guest_checked(
                    &session,
                    &guest_root,
                    &guest_pgid,
                    "git",
                    vec!["rev-parse".into(), "HEAD".into()],
                    Some(guest_checkout.clone()),
                    guest_checkout_env(),
                    Duration::from_secs(15),
                    cancel,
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
    fn provision_runtime(
        &self,
        ctx: &VerifyBackendContext,
        cancel: &AtomicBool,
    ) -> Result<RuntimeProvisionHandle> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled during runtime provisioning.");
        }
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
                    .verify_and_connect(runtime, &safe_vm_id, cancel)?;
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
        cancel: &AtomicBool,
    ) -> Result<CheckoutOutcome> {
        if handle.runtime != VerifyTargetRuntime::LocalHost {
            return self.checkout_branch_in_guest(ctx, handle, cancel);
        }
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled before branch checkout.");
        }
        let source_dir = Path::new(&handle.working_dir);
        let (repo_root, resolved_sha) =
            Self::resolve_host_repo_and_sha(source_dir, &ctx.plan.request.head_sha, cancel)?;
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
        let clone_out = run_child_bounded(&mut clone_cmd, Duration::from_secs(120), cancel)
            .context("failed to create isolated git snapshot clone")?;
        if clone_out.cancelled {
            bail!("Verification run was cancelled while cloning repository snapshot.");
        }
        if clone_out.timed_out {
            bail!("Timed out creating isolated git snapshot clone.");
        }
        if clone_out.exit_code != Some(0) {
            let stderr = redact_secrets(clone_out.stderr.trim());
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
        let mut remote_cmd = crate::git::git();
        remote_cmd
            .current_dir(&worktree_dir)
            .args(["remote", "remove", "origin"])
            .stdin(Stdio::null());
        let _ = run_child_bounded(&mut remote_cmd, Duration::from_secs(15), cancel);

        // Check out the exact verified PR commit in detached HEAD mode.
        // (`resolved_sha` is already strictly validated as 40-char ASCII hex.)
        let mut co_cmd = crate::git::git();
        co_cmd
            .current_dir(&worktree_dir)
            .args(crate::git::HOOKS_OFF)
            .args(["checkout", "--detach"])
            .arg(&resolved_sha)
            .stdin(Stdio::null());
        let co_out = run_child_bounded(&mut co_cmd, Duration::from_secs(60), cancel)
            .context("failed to check out PR commit in isolated clone")?;
        if co_out.cancelled {
            bail!("Verification run was cancelled while checking out PR commit.");
        }
        if co_out.timed_out {
            bail!("Timed out checking out PR commit in isolated snapshot.");
        }
        if co_out.exit_code != Some(0) {
            let stderr = redact_secrets(co_out.stderr.trim());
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
        let verify_out = run_child_bounded(&mut verify_cmd, Duration::from_secs(15), cancel)
            .context("failed to verify HEAD in isolated detached worktree")?;
        if verify_out.cancelled {
            bail!("Verification run was cancelled while verifying HEAD.");
        }
        if verify_out.exit_code != Some(0) {
            bail!("Failed to read git HEAD in isolated detached worktree.");
        }
        let actual_sha = verify_out.stdout.trim().to_ascii_lowercase();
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
            let guest_root = guest_verify_root(&ctx.run_id)?;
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
                    run_root: Some(guest_root.clone()),
                    checkout_root: Some(handle.working_dir.clone()),
                    pgid_file: Some(format!("{guest_root}/step.pgid")),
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

        let mut cmd = crate::binpath::command_for(&program);
        cmd.env_clear();
        #[cfg(windows)]
        cmd.env(crate::binpath::PROGRAMS_FROM_PATH_ONLY, "1");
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
            let guest_root = guest_verify_root(&ctx.run_id)?;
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
                        run_root: Some(guest_root.clone()),
                        checkout_root: None,
                        pgid_file: Some(format!("{guest_root}/step.pgid")),
                    },
                    cancel,
                );
                let last_err = match probe {
                    Ok(out) if out.cancelled => bail!("Verification run was cancelled."),
                    Ok(out) if out.timed_out => "Guest health probe timed out".to_string(),
                    Ok(out) => {
                        let code_str = out.stdout.trim();
                        let parsed_code = code_str.parse::<u16>().ok().filter(|&c| c >= 100);
                        if let Some(code) = parsed_code {
                            last_status = Some(code);
                        }
                        if out.exit_code != Some(0) {
                            let err_text = out.stderr.trim();
                            if err_text.is_empty() {
                                format!(
                                    "Guest curl exited with status {:?}",
                                    out.exit_code
                                )
                            } else {
                                format!(
                                    "Guest curl exited with status {:?}: {err_text}",
                                    out.exit_code
                                )
                            }
                        } else if let Some(code) = parsed_code {
                            if (step.expected_status_min..=step.expected_status_max)
                                .contains(&code)
                            {
                                return Ok(StepExecutionOutcome {
                                    passed: true,
                                    exit_code: Some(0),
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

    fn supports_walkthrough_recording(&self, runtime: VerifyTargetRuntime) -> bool {
        runtime == VerifyTargetRuntime::LocalHost
    }

    fn cleanup_runtime(
        &self,
        ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
    ) -> Result<()> {
        if handle.runtime != VerifyTargetRuntime::LocalHost {
            let session = self
                .guest_sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&ctx.run_id);
            if let Some(session) = session {
                let guest_root = guest_verify_root(&ctx.run_id)?;
                let pgid_file = format!("{guest_root}/step.pgid");
                let mut errors: Vec<String> = Vec::new();
                if let Err(err) = self
                    .guest_transport
                    .kill_guest_process_group(&session, &pgid_file)
                {
                    errors.push(format!("process-group termination failed: {err:#}"));
                }
                let never_cancel = AtomicBool::new(false);
                match self.guest_transport.exec_in_guest(
                    &session,
                    &GuestExecRequest {
                        program: "rm".to_string(),
                        args: vec!["-rf".to_string(), "--".to_string(), guest_root],
                        cwd: Some("/tmp".to_string()),
                        env: guest_scrubbed_env(),
                        timeout: Duration::from_secs(15),
                        run_root: None,
                        checkout_root: None,
                        pgid_file: None,
                    },
                    &never_cancel,
                ) {
                    Ok(out) if out.timed_out => {
                        errors.push("guest cleanup rm -rf timed out".to_string());
                    }
                    Ok(out) if out.exit_code != Some(0) => {
                        let detail = redact_secrets(out.stderr.trim());
                        errors.push(format!(
                            "guest cleanup rm -rf exited {:?}{}",
                            out.exit_code,
                            if detail.is_empty() {
                                String::new()
                            } else {
                                format!(": {detail}")
                            }
                        ));
                    }
                    Ok(_) => {}
                    Err(err) => {
                        errors.push(format!("guest cleanup transport error: {err:#}"));
                    }
                }
                if !errors.is_empty() {
                    bail!("Guest cleanup failed: {}", errors.join("; "));
                }
            }
            return Ok(());
        }
        let removed = self
            .worktrees
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&ctx.run_id);
        drop(removed);
        Ok(())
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
                passed_checks: Vec::new(),
                outcome_summary: None,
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
            redaction_clean: true,
            private_strings_found: 0,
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

        let effective_record_video = plan.request.record_video
            && self
                .backend
                .supports_walkthrough_recording(plan.request.target_runtime);

        // Phase 1: Provision runtime
        self.transition(
            run_id,
            VerifyPrRunState::ProvisioningVm,
            Some(format!(
                "Provisioning {}",
                plan.request.target_runtime.display_label()
            )),
        );
        let mut handle = match self.backend.provision_runtime(&ctx, &cancel) {
            Ok(h) => h,
            Err(err) => {
                if cancel.load(Ordering::SeqCst) {
                    self.finalize_terminal(
                        run_id,
                        VerifyPrRunState::Cancelled,
                        run_started,
                        Some("Cancelled during runtime provisioning.".to_string()),
                        None,
                        None,
                    );
                } else {
                    self.finalize_terminal(
                        run_id,
                        VerifyPrRunState::Failed,
                        run_started,
                        Some(redact_secrets(&format!("Provisioning failed: {err:#}"))),
                        None,
                        None,
                    );
                }
                return;
            }
        };
        self.mutate_run(run_id, |r| {
            r.runtime_handle = Some(handle.clone());
            r.updated_at = now_rfc3339();
        });

        if cancel.load(Ordering::SeqCst) {
            let cleanup_note = self
                .backend
                .cleanup_runtime(&ctx, &handle)
                .err()
                .map(|e| redact_secrets(&format!(" (cleanup error: {e:#})")))
                .unwrap_or_default();
            self.finalize_terminal(
                run_id,
                VerifyPrRunState::Cancelled,
                run_started,
                Some(format!(
                    "Cancelled after runtime provisioning.{cleanup_note}"
                )),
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
        match self.backend.checkout_branch(&ctx, &handle, &cancel) {
            Ok(checkout) => {
                handle.checked_out_sha = Some(checkout.checked_out_sha);
                if let Some(isolated_dir) = checkout.working_dir {
                    handle.working_dir = isolated_dir;
                }
                self.mutate_run(run_id, |r| {
                    r.runtime_handle = Some(handle.clone());
                    r.updated_at = now_rfc3339();
                });
                if effective_record_video {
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
                let cleanup_note = self
                    .backend
                    .cleanup_runtime(&ctx, &handle)
                    .err()
                    .map(|e| redact_secrets(&format!("; cleanup error: {e:#}")))
                    .unwrap_or_default();
                if cancel.load(Ordering::SeqCst) {
                    self.finalize_terminal(
                        run_id,
                        VerifyPrRunState::Cancelled,
                        run_started,
                        Some(format!("Cancelled during branch checkout.{cleanup_note}")),
                        None,
                        None,
                    );
                } else {
                    self.finalize_terminal(
                        run_id,
                        VerifyPrRunState::Failed,
                        run_started,
                        Some(redact_secrets(&format!(
                            "Branch checkout failed: {err:#}{cleanup_note}"
                        ))),
                        None,
                        None,
                    );
                }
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
        let mut private_strings_found: usize = 0;

        for step in &plan.request.checklist {
            if let VerifyStepKind::ShellCommand(shell) = &step.kind {
                for arg in &shell.args {
                    let (_, count) = redact_secrets_with_count(arg);
                    private_strings_found = private_strings_found.saturating_add(count);
                }
            }
        }

        for (idx, step) in plan.request.checklist.iter().enumerate() {
            if cancel.load(Ordering::SeqCst) {
                let cleanup_note = self
                    .backend
                    .cleanup_runtime(&ctx, &handle)
                    .err()
                    .map(|e| redact_secrets(&format!(" (cleanup error: {e:#})")))
                    .unwrap_or_default();
                let wt = recorder
                    .finalize_with_options(
                        effective_record_video,
                        self.backend.ffmpeg_binary().as_deref(),
                        self.backend.tts_binary().as_deref(),
                    )
                    .ok();
                let active_ids = self.active_run_ids_including(run_id);
                let _ = prune_old_runs_preserving(&self.runs_root, self.max_retained_runs, &active_ids);
                self.mutate_run(run_id, |r| {
                    r.private_strings_found = private_strings_found;
                    r.redaction_clean = private_strings_found == 0;
                });
                self.finalize_terminal(
                    run_id,
                    VerifyPrRunState::Cancelled,
                    run_started,
                    Some(format!(
                        "Cancelled during checklist execution.{cleanup_note}"
                    )),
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
                    let needs_rehearsal = spec.rehearse_before_record
                        && (spec.capture_screenshot
                            || spec.actions.iter().any(|a| {
                                matches!(a, BrowserFlowAction::CaptureScreenshot { .. })
                            }));
                    if needs_rehearsal {
                        let rehearsal_spec = BrowserFlowSpec {
                            url: spec.url.clone(),
                            actions: spec
                                .actions
                                .iter()
                                .filter(|a| {
                                    !matches!(a, BrowserFlowAction::CaptureScreenshot { .. })
                                })
                                .cloned()
                                .collect(),
                            timeout_secs: spec.timeout_secs,
                            capture_screenshot: false,
                            rehearse_before_record: false,
                            narration_caption: spec.narration_caption.clone(),
                        };
                        match self
                            .backend
                            .run_browser_flow(&ctx, &handle, &rehearsal_spec, &cancel)
                        {
                            Ok(rehearsal) if rehearsal.passed => {
                                self.backend.run_browser_flow(&ctx, &handle, spec, &cancel)
                            }
                            Ok(mut failed_rehearsal) => {
                                failed_rehearsal.frames.clear();
                                Ok(failed_rehearsal)
                            }
                            Err(err) => Err(err),
                        }
                    } else {
                        self.backend.run_browser_flow(&ctx, &handle, spec, &cancel)
                    }
                }
                VerifyStepKind::VisualAssert(spec) => {
                    self.backend.run_visual_assert(&ctx, &handle, spec, &cancel)
                }
            };

            if cancel.load(Ordering::SeqCst) {
                let cleanup_note = self
                    .backend
                    .cleanup_runtime(&ctx, &handle)
                    .err()
                    .map(|e| redact_secrets(&format!(" (cleanup error: {e:#})")))
                    .unwrap_or_default();
                let wt = recorder
                    .finalize_with_options(
                        effective_record_video,
                        self.backend.ffmpeg_binary().as_deref(),
                        self.backend.tts_binary().as_deref(),
                    )
                    .ok();
                let active_ids = self.active_run_ids_including(run_id);
                let _ = prune_old_runs_preserving(&self.runs_root, self.max_retained_runs, &active_ids);
                self.mutate_run(run_id, |r| {
                    r.private_strings_found = private_strings_found;
                    r.redaction_clean = private_strings_found == 0;
                });
                self.finalize_terminal(
                    run_id,
                    VerifyPrRunState::Cancelled,
                    run_started,
                    Some(format!("Cancelled during step execution.{cleanup_note}")),
                    wt,
                    None,
                );
                return;
            }

            let step_finished_at = now_rfc3339();
            let step_duration = step_started.elapsed().as_millis() as u64;

            match exec_result {
                Ok(outcome) => {
                    let (_, out_secret_count) = redact_secrets_with_count(&outcome.stdout);
                    let (_, err_secret_count) = redact_secrets_with_count(&outcome.stderr);
                    let out_path_count = count_private_paths(&outcome.stdout);
                    let err_path_count = count_private_paths(&outcome.stderr);
                    private_strings_found = private_strings_found
                        .saturating_add(out_secret_count)
                        .saturating_add(err_secret_count)
                        .saturating_add(out_path_count)
                        .saturating_add(err_path_count);

                    let (stdout_tail, out_trunc) =
                        bounded_redacted_tail(&outcome.stdout, self.output_tail_bytes);
                    let (stderr_tail, err_trunc) =
                        bounded_redacted_tail(&outcome.stderr, self.output_tail_bytes);

                    let passed_checks = derive_step_passed_checks(step, &outcome);
                    let step_caption: Option<String> = match &step.kind {
                        VerifyStepKind::BrowserFlow(spec) => spec
                            .narration_caption
                            .as_deref()
                            .map(|c| scrub_private_paths(&redact_secrets(c)))
                            .or_else(|| passed_checks.first().cloned()),
                        _ => passed_checks.first().cloned(),
                    };

                    let mut captured_paths = Vec::new();
                    for payload in &outcome.frames {
                        if let Ok(saved) = recorder.record_frame_with_caption(
                            &step.label,
                            &payload.label,
                            &payload.bytes,
                            payload.format,
                            Some(&step.id),
                            &step_finished_at,
                            step_caption.as_deref(),
                        ) {
                            captured_paths.push(saved.absolute_path);
                        }
                    }

                    let step_error = outcome.error.as_deref().map(|raw| {
                        let (redacted, count) = redact_secrets_with_count(raw);
                        private_strings_found = private_strings_found
                            .saturating_add(count)
                            .saturating_add(count_private_paths(raw));
                        redacted
                    });
                    let outcome_summary = if outcome.passed {
                        passed_checks
                            .first()
                            .cloned()
                            .or_else(|| Some(step.label.clone()))
                    } else {
                        step_error.clone()
                    };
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
                            entry.passed_checks = passed_checks;
                            entry.outcome_summary = outcome_summary;
                            entry.error = step_error;
                        }
                        r.private_strings_found = private_strings_found;
                        r.redaction_clean = private_strings_found == 0;
                        r.updated_at = step_finished_at;
                    });
                }
                Err(err) => {
                    let raw_err = format!("{err:#}");
                    let (safe_err, count) = redact_secrets_with_count(&raw_err);
                    private_strings_found = private_strings_found
                        .saturating_add(count)
                        .saturating_add(count_private_paths(&raw_err));
                    all_passed = false;
                    if first_failure_error.is_none() {
                        first_failure_error = Some(safe_err.clone());
                    }
                    self.mutate_run(run_id, |r| {
                        if let Some(entry) = r.steps.get_mut(idx) {
                            entry.status = VerifyStepStatus::Failed;
                            entry.finished_at = Some(step_finished_at.clone());
                            entry.duration_ms = Some(step_duration);
                            entry.outcome_summary = Some(safe_err.clone());
                            entry.error = Some(safe_err);
                        }
                        r.private_strings_found = private_strings_found;
                        r.redaction_clean = private_strings_found == 0;
                        r.updated_at = step_finished_at;
                    });
                }
            }
        }

        // Phase 4: Assemble walkthrough recording / storyboard fallback
        self.transition(
            run_id,
            VerifyPrRunState::RecordingWalkthrough,
            Some(if effective_record_video {
                "Assembling walkthrough recording".to_string()
            } else {
                "Finalizing verification artifacts".to_string()
            }),
        );
        let walkthrough = recorder
            .finalize_with_options(
                effective_record_video,
                self.backend.ffmpeg_binary().as_deref(),
                self.backend.tts_binary().as_deref(),
            )
            .ok();
        let active_ids = self.active_run_ids_including(run_id);
        let _ = prune_old_runs_preserving(&self.runs_root, self.max_retained_runs, &active_ids);

        // Attach walkthrough + pre-final state before generating report
        self.mutate_run(run_id, |r| {
            r.walkthrough = walkthrough.clone();
            r.private_strings_found = private_strings_found;
            r.redaction_clean = private_strings_found == 0;
            r.duration_ms = Some(run_started.elapsed().as_millis() as u64);
            r.updated_at = now_rfc3339();
        });

        // Clean up isolated runtime BEFORE finalizing/reporting so cleanup errors
        // are reported cleanly instead of silently ignored.
        let cleanup_error = self
            .backend
            .cleanup_runtime(&ctx, &handle)
            .err()
            .map(|err| redact_secrets(&format!("Runtime cleanup failed: {err:#}")));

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
                snapshot.state = if all_passed && cleanup_error.is_none() {
                    VerifyPrRunState::Passed
                } else {
                    VerifyPrRunState::Failed
                };
                snapshot.error = first_failure_error.clone().or_else(|| cleanup_error.clone());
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

        let final_state = if cancel.load(Ordering::SeqCst) {
            VerifyPrRunState::Cancelled
        } else if all_passed && cleanup_error.is_none() && publish_error.is_none() {
            VerifyPrRunState::Passed
        } else {
            VerifyPrRunState::Failed
        };

        let final_error = first_failure_error.or(cleanup_error).or(publish_error);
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
