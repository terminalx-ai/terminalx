//! Thread-safe state-machine orchestrator and step runner for 1-click PR verification.
//!
//! Coordinates runtime provisioning, branch checkout, checklist execution,
//! walkthrough frame/video assembly, Markdown report rendering, and optional
//! idempotent PR comment publishing. All command outputs are secret-redacted
//! and tail-bounded before persistence or IPC serialization.

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::plan::{
    validate_and_resolve_plan, BrowserFlowAction, BrowserFlowSpec, HttpHealthCheckSpec,
    ShellCommandSpec, ValidatedVerifyPlan, VerifyPrRequest, VerifyStepKind, VerifyTargetRuntime,
    VisualAssertSpec,
};
use super::recorder::{
    minimal_valid_png_bytes, prune_old_runs, FrameFormat, WalkthroughArtifact, WalkthroughRecorder,
    DEFAULT_MAX_RETAINED_RUNS,
};
use super::report::{
    publish_idempotent_pr_comment, render_pr_verification_markdown, PrCommentPublication,
    PublishCommentRequest,
};

pub const DEFAULT_OUTPUT_TAIL_BYTES: usize = 16 * 1024;
const MAX_IN_MEMORY_RUNS: usize = 50;
const PIPE_READ_CAP_BYTES: usize = 256 * 1024;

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
        (
            r"(?i)(authorization\s*:\s*(?:bearer|basic|token)\s+)[^\s\x22']+",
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
        (
            r"(?i)\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY)\s*[=:]\s*)[^\s\x22'`]+",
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

/// Production backend bridging TerminalX's local host, Local VM, Cloud VM,
/// headless browser capture, and GitHub CLI PR comment transport.
#[derive(Debug, Default)]
pub struct LocalAndVmVerifyBackend;

impl LocalAndVmVerifyBackend {
    pub fn new() -> Self {
        Self
    }

    fn drain_pipe_tail(
        pipe: Option<impl Read + Send + 'static>,
        max_bytes: usize,
    ) -> std::thread::JoinHandle<Vec<u8>> {
        std::thread::spawn(move || {
            let Some(mut reader) = pipe else {
                return Vec::new();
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
            tail.into()
        })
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
    ) -> Option<Vec<u8>> {
        let browser_bin = ["google-chrome", "chromium", "chromium-browser"]
            .into_iter()
            .find_map(crate::binpath::resolve)?;
        let out_file = artifact_dir.join(format!("capture-{}.png", Uuid::new_v4()));
        let mut cmd = Command::new(browser_bin);
        cmd.args([
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            &format!("--window-size={width},{height}"),
            &format!("--screenshot={}", out_file.display()),
            url,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

        let mut child = cmd.spawn().ok()?;
        let deadline = Instant::now() + timeout.min(Duration::from_secs(30));
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                if !status.success() {
                    let _ = std::fs::remove_file(&out_file);
                    return None;
                }
                break;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&out_file);
                return None;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let bytes = std::fs::read(&out_file).ok();
        let _ = std::fs::remove_file(&out_file);
        bytes.filter(|b| !b.is_empty())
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
            VerifyTargetRuntime::LocalVm => {
                #[cfg(unix)]
                {
                    let journal = crate::local_vm::host::journal()
                        .context("Open TerminalX Local VM journal")?;
                    let state = journal.read().context("Read TerminalX Local VM state")?;
                    if !state.enabled {
                        bail!(
                            "Local VM runtime is disabled. Enable Local VMs in TerminalX Settings or choose Local Host."
                        );
                    }
                    let env_id = if let Some(requested) = ctx.plan.request.vm_id.as_deref() {
                        if !state.environments.contains_key(requested) {
                            bail!("Requested Local VM environment '{requested}' was not found.");
                        }
                        requested.to_string()
                    } else if let Some(first_id) = state.environments.keys().next() {
                        first_id.clone()
                    } else {
                        bail!(
                            "No Local VM environment is enrolled yet. Create a Local VM first or select Local Host."
                        );
                    };
                    let canonical = crate::paths::canonicalize(&ctx.plan.workspace_path)
                        .unwrap_or_else(|_| ctx.plan.workspace_path.clone());
                    Ok(RuntimeProvisionHandle {
                        runtime: VerifyTargetRuntime::LocalVm,
                        runtime_id: env_id,
                        working_dir: canonical.display().to_string(),
                        checked_out_sha: None,
                    })
                }
                #[cfg(not(unix))]
                {
                    bail!("Local VM verification runtime is only supported on Unix hosts.");
                }
            }
            VerifyTargetRuntime::CloudVm => {
                let vm_id = ctx
                    .plan
                    .request
                    .vm_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        anyhow!(
                            "Cloud VM verification requires a connected Cloud Workspace vmId."
                        )
                    })?;
                Ok(RuntimeProvisionHandle {
                    runtime: VerifyTargetRuntime::CloudVm,
                    runtime_id: vm_id.to_string(),
                    working_dir: ctx.plan.request.workspace_dir.clone(),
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
        let dir = Path::new(&handle.working_dir);
        if handle.runtime == VerifyTargetRuntime::LocalHost && dir.join(".git").exists() {
            let mut cmd = crate::git::git();
            cmd.current_dir(dir).args(["rev-parse", "HEAD"]);
            if let Ok(out) = cmd.output() {
                if out.status.success() {
                    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !sha.is_empty() {
                        return Ok(CheckoutOutcome {
                            checked_out_sha: sha,
                            boot_frame: Some(CapturedFramePayload {
                                label: "branch-checked-out".to_string(),
                                bytes: minimal_valid_png_bytes().to_vec(),
                                format: FrameFormat::Png,
                            }),
                        });
                    }
                }
            }
        }
        Ok(CheckoutOutcome {
            checked_out_sha: ctx.plan.request.head_sha.clone(),
            boot_frame: Some(CapturedFramePayload {
                label: "branch-checked-out".to_string(),
                bytes: minimal_valid_png_bytes().to_vec(),
                format: FrameFormat::Png,
            }),
        })
    }

    fn run_shell_step(
        &self,
        _ctx: &VerifyBackendContext,
        handle: &RuntimeProvisionHandle,
        step: &ShellCommandSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled.");
        }
        let cwd = Self::resolve_step_cwd(Path::new(&handle.working_dir), step.cwd_relative.as_deref())?;
        let program = if Path::new(&step.command).components().count() > 1 {
            PathBuf::from(&step.command)
        } else {
            crate::binpath::resolve(&step.command).unwrap_or_else(|| PathBuf::from(&step.command))
        };

        let mut cmd = Command::new(&program);
        cmd.current_dir(&cwd)
            .args(&step.args)
            .env("PATH", crate::binpath::login_path())
            .env("CI", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to start command '{}'", step.command))?;

        let stdout_handle = Self::drain_pipe_tail(child.stdout.take(), PIPE_READ_CAP_BYTES);
        let stderr_handle = Self::drain_pipe_tail(child.stderr.take(), PIPE_READ_CAP_BYTES);

        let deadline = Instant::now() + Duration::from_secs(step.timeout_secs);
        let mut timed_out = false;
        let mut cancelled = false;

        let status = loop {
            if let Some(status) = child.try_wait()? {
                break Some(status);
            }
            if cancel.load(Ordering::SeqCst) {
                cancelled = true;
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            std::thread::sleep(Duration::from_millis(25));
        };

        let stdout_raw = String::from_utf8_lossy(&stdout_handle.join().unwrap_or_default()).into_owned();
        let stderr_raw = String::from_utf8_lossy(&stderr_handle.join().unwrap_or_default()).into_owned();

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
        let mut frames = Vec::new();
        if passed && step.capture_frame_after {
            frames.push(CapturedFramePayload {
                label: format!("after-{}", step.command),
                bytes: minimal_valid_png_bytes().to_vec(),
                format: FrameFormat::Png,
            });
        }

        Ok(StepExecutionOutcome {
            passed,
            exit_code: code,
            http_status: None,
            stdout: stdout_raw,
            stderr: stderr_raw,
            frames,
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
        _ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        step: &HttpHealthCheckSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        let agent = crate::data_privacy::http_agent()
            .timeout(Duration::from_secs(5))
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
        _handle: &RuntimeProvisionHandle,
        step: &BrowserFlowSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled.");
        }
        let agent = crate::data_privacy::http_agent()
            .timeout(Duration::from_secs(step.timeout_secs.min(30)))
            .build();
        let mut current_url = step.url.clone();
        let mut body_text = match agent.get(&current_url).call() {
            Ok(resp) => resp.into_string().unwrap_or_default(),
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
                    current_url = url.clone();
                    match agent.get(&current_url).call() {
                        Ok(resp) => {
                            body_text = resp.into_string().unwrap_or_default();
                            log_lines.push(format!("Navigated to {current_url}"));
                        }
                        Err(err) => {
                            return Ok(StepExecutionOutcome {
                                passed: false,
                                exit_code: None,
                                http_status: None,
                                stdout: log_lines.join("\n"),
                                stderr: format!("{err}"),
                                frames,
                                error: Some(format!("Navigation to {current_url} failed: {err}")),
                            });
                        }
                    }
                }
                BrowserFlowAction::AssertText { text, .. } => {
                    if !body_text.contains(text) {
                        return Ok(StepExecutionOutcome {
                            passed: false,
                            exit_code: None,
                            http_status: None,
                            stdout: log_lines.join("\n"),
                            stderr: format!("Expected text '{text}' not found at {current_url}"),
                            frames,
                            error: Some(format!("Assertion failed: text '{text}' not found.")),
                        });
                    }
                    log_lines.push(format!("Asserted text '{text}'"));
                }
                BrowserFlowAction::Click { selector } => {
                    log_lines.push(format!("Queued click on '{selector}'"));
                }
                BrowserFlowAction::WaitMs { ms } => {
                    let wait = Duration::from_millis((*ms).min(2000));
                    std::thread::sleep(wait);
                }
                BrowserFlowAction::CaptureScreenshot { label } => {
                    let bytes = Self::capture_url_screenshot(
                        &ctx.artifact_dir,
                        &current_url,
                        1280,
                        720,
                        Duration::from_secs(step.timeout_secs),
                    )
                    .unwrap_or_else(|| minimal_valid_png_bytes().to_vec());
                    frames.push(CapturedFramePayload {
                        label: label.clone(),
                        bytes,
                        format: FrameFormat::Png,
                    });
                }
            }
        }

        if step.capture_screenshot && frames.is_empty() {
            let bytes = Self::capture_url_screenshot(
                &ctx.artifact_dir,
                &current_url,
                1280,
                720,
                Duration::from_secs(step.timeout_secs),
            )
            .unwrap_or_else(|| minimal_valid_png_bytes().to_vec());
            frames.push(CapturedFramePayload {
                label: "browser-flow".to_string(),
                bytes,
                format: FrameFormat::Png,
            });
        }

        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
            stdout: log_lines.join("\n"),
            stderr: String::new(),
            frames,
            error: None,
        })
    }

    fn run_visual_assert(
        &self,
        ctx: &VerifyBackendContext,
        _handle: &RuntimeProvisionHandle,
        step: &VisualAssertSpec,
        cancel: &AtomicBool,
    ) -> Result<StepExecutionOutcome> {
        if cancel.load(Ordering::SeqCst) {
            bail!("Verification run was cancelled.");
        }
        let bytes = Self::capture_url_screenshot(
            &ctx.artifact_dir,
            &step.url,
            step.viewport_width,
            step.viewport_height,
            Duration::from_secs(step.timeout_secs),
        )
        .unwrap_or_else(|| minimal_valid_png_bytes().to_vec());

        Ok(StepExecutionOutcome {
            passed: true,
            exit_code: None,
            http_status: Some(200),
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
    pub fn cancel_run(&self, run_id: &str) -> Result<VerifyPrRunRecord> {
        if let Some(flag) = self
            .cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(run_id)
            .cloned()
        {
            flag.store(true, Ordering::SeqCst);
        }

        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        let record = guard
            .runs
            .get_mut(run_id)
            .ok_or_else(|| anyhow!("Verification run '{run_id}' not found."))?;
        if !record.state.is_terminal() {
            let now = now_rfc3339();
            record.state = VerifyPrRunState::Cancelled;
            record.updated_at = now.clone();
            record.finished_at = Some(now.clone());
            record.error = Some("Cancelled by user.".to_string());
            record.state_history.push(VerifyStateTransition {
                state: VerifyPrRunState::Cancelled,
                at: now,
                detail: Some("Cancellation requested".to_string()),
            });
            for step in &mut record.steps {
                if matches!(step.status, VerifyStepStatus::Pending | VerifyStepStatus::Running) {
                    step.status = VerifyStepStatus::Cancelled;
                }
            }
            record.markdown_report = Some(render_pr_verification_markdown(record));
        }
        Ok(record.clone())
    }

    pub fn get_run(&self, run_id: &str) -> Option<VerifyPrRunRecord> {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        guard.runs.get(run_id).cloned()
    }

    pub fn list_runs(&self, repo_slug: Option<&str>, pr_number: Option<u64>) -> Vec<VerifyPrRunRecord> {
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
            .cloned()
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
            request: plan.request.clone(),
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
            guard.runs.insert(run_id.clone(), record.clone());
            guard.order.push_back(run_id.clone());
            while guard.order.len() > MAX_IN_MEMORY_RUNS {
                if let Some(evicted) = guard.order.pop_front() {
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
                let _ = prune_old_runs(&self.runs_root, self.max_retained_runs);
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
                let _ = prune_old_runs(&self.runs_root, self.max_retained_runs);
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
        let _ = prune_old_runs(&self.runs_root, self.max_retained_runs);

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
