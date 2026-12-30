//! Declarative PR verification plans, validation, and workspace auto-inference.
//!
//! All user-supplied commands, URLs, repository slugs, branch names, and
//! timeouts are strictly validated before execution so untrusted PR metadata
//! cannot inject control characters, path traversals, credentials, or
//! unbounded execution durations.

use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read;
use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::{Host, Url};

pub const MAX_CHECKLIST_STEPS: usize = 32;
pub const MAX_SHELL_ARGS: usize = 64;
pub const MAX_SHELL_TIMEOUT_SECS: u64 = 1800;
pub const MAX_HTTP_TIMEOUT_SECS: u64 = 300;
pub const MAX_BROWSER_TIMEOUT_SECS: u64 = 600;
pub const MAX_VISUAL_TIMEOUT_SECS: u64 = 300;
pub const MAX_BROWSER_ACTIONS: usize = 32;
pub const MAX_BROWSER_WAIT_MS: u64 = 30_000;
pub const MIN_POLL_INTERVAL_MS: u64 = 100;
pub const MAX_POLL_INTERVAL_MS: u64 = 10_000;
const MAX_INSPECT_FILE_BYTES: u64 = 1024 * 1024;

/// Where the verification workflow executes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VerifyTargetRuntime {
    #[serde(alias = "CloudVm", alias = "cloud_vm", alias = "cloud-vm")]
    CloudVm,
    #[serde(alias = "LocalVm", alias = "local_vm", alias = "local-vm")]
    LocalVm,
    #[serde(alias = "LocalHost", alias = "local_host", alias = "local-host")]
    #[default]
    LocalHost,
}

impl VerifyTargetRuntime {
    pub fn display_label(self) -> &'static str {
        match self {
            Self::CloudVm => "Cloud VM (Workspace Guest)",
            Self::LocalVm => "Local VM (Attached Guest)",
            Self::LocalHost => "Local Host (Detached Clone)",
        }
    }
}

/// Returns true when `path` is a synthetic remote Cloud VM path (such as
/// `/workspace` or `/workspace/...`) that must NEVER be inspected on the host
/// filesystem.
pub fn is_synthetic_cloud_workspace_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim();
    trimmed == "/workspace" || trimmed.starts_with("/workspace/")
}

/// Top-level request for a 1-click "Verify & Record PR" workflow run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyPrRequest {
    pub repo_slug: String,
    pub pr_number: u64,
    pub branch: String,
    pub head_sha: String,
    pub workspace_dir: String,
    pub target_runtime: VerifyTargetRuntime,
    #[serde(default)]
    pub checklist: Vec<VerifyStepSpec>,
    #[serde(default = "default_true")]
    pub record_video: bool,
    #[serde(default)]
    pub attach_to_pr: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vm_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_host: Option<String>,
}

fn default_true() -> bool {
    true
}

fn default_shell_timeout_secs() -> u64 {
    300
}

fn default_http_timeout_secs() -> u64 {
    60
}

fn default_poll_interval_ms() -> u64 {
    1000
}

fn default_status_min() -> u16 {
    200
}

fn default_status_max() -> u16 {
    299
}

fn default_browser_timeout_secs() -> u64 {
    120
}

fn default_visual_timeout_secs() -> u64 {
    60
}

fn default_viewport_width() -> u32 {
    1280
}

fn default_viewport_height() -> u32 {
    720
}

/// One declarative verification step in a PR verification checklist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyStepSpec {
    pub id: String,
    pub label: String,
    #[serde(flatten)]
    pub kind: VerifyStepKind,
}

impl VerifyStepSpec {
    pub fn kind_name(&self) -> &'static str {
        match &self.kind {
            VerifyStepKind::ShellCommand(_) => "shellCommand",
            VerifyStepKind::HttpHealthCheck(_) => "httpHealthCheck",
            VerifyStepKind::BrowserFlow(_) => "browserFlow",
            VerifyStepKind::VisualAssert(_) => "visualAssert",
        }
    }
}

/// Structured step payload discriminated by `type`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum VerifyStepKind {
    ShellCommand(ShellCommandSpec),
    HttpHealthCheck(HttpHealthCheckSpec),
    BrowserFlow(BrowserFlowSpec),
    VisualAssert(VisualAssertSpec),
}

/// Execute a direct program + argument vector (never via shell interpolation).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellCommandSpec {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd_relative: Option<String>,
    #[serde(default = "default_shell_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub expected_exit_code: i32,
    #[serde(default)]
    pub capture_frame_after: bool,
}

/// Poll an HTTP/HTTPS endpoint until it responds within `[expected_status_min, expected_status_max]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHealthCheckSpec {
    pub url: String,
    #[serde(default = "default_status_min")]
    pub expected_status_min: u16,
    #[serde(default = "default_status_max")]
    pub expected_status_max: u16,
    #[serde(default = "default_http_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default = "default_poll_interval_ms")]
    pub poll_interval_ms: u64,
}

/// Structured interactive check executed via TerminalX Browser or Cloud Browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserFlowSpec {
    pub url: String,
    #[serde(default)]
    pub actions: Vec<BrowserFlowAction>,
    #[serde(default = "default_browser_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default = "default_true")]
    pub capture_screenshot: bool,
    #[serde(default)]
    pub rehearse_before_record: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub narration_caption: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BrowserFlowAction {
    Navigate {
        url: String,
    },
    AssertText {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
    },
    Click {
        selector: String,
    },
    WaitMs {
        ms: u64,
    },
    CaptureScreenshot {
        label: String,
    },
}

/// Capture a deterministic verification frame at a specific viewport size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualAssertSpec {
    pub url: String,
    #[serde(default = "default_viewport_width")]
    pub viewport_width: u32,
    #[serde(default = "default_viewport_height")]
    pub viewport_height: u32,
    #[serde(default)]
    pub full_page: bool,
    #[serde(default = "default_snapshot_label")]
    pub snapshot_label: String,
    #[serde(default = "default_visual_timeout_secs")]
    pub timeout_secs: u64,
}

fn default_snapshot_label() -> String {
    "visual-snapshot".to_string()
}

/// Hint inferred from repository configuration when suggesting a default checklist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevServerHint {
    pub script_name: String,
    pub command: String,
    pub args: Vec<String>,
    pub url: String,
}

/// Read-only snapshot of bound guest VM runtimes currently available for
/// isolated PR verification on this machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyRuntimeAvailability {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_vm_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_vm_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_vm_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_vm_reason: Option<String>,
}

/// Auto-inferred default verification checklist returned to callers before execution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedVerifyPlan {
    pub workspace_dir: String,
    pub target_runtime: VerifyTargetRuntime,
    pub detected_ecosystems: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_server_hint: Option<DevServerHint>,
    pub checklist: Vec<VerifyStepSpec>,
    #[serde(default)]
    pub warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_availability: Option<VerifyRuntimeAvailability>,
}

/// Normalized, fully validated verification plan ready for execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedVerifyPlan {
    pub request: VerifyPrRequest,
    pub github_host: String,
    pub workspace_path: PathBuf,
    pub inferred_checklist: bool,
}

fn contains_control_chars(value: &str) -> bool {
    value.chars().any(|c| c.is_control())
}

fn contains_disallowed_multiline_control(value: &str) -> bool {
    value
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
}

pub fn validate_repo_slug(slug: &str) -> Result<(String, String)> {
    let trimmed = slug.trim();
    if trimmed.is_empty() || trimmed.len() > 200 || contains_control_chars(trimmed) {
        bail!("Invalid repository slug. Expected 'owner/repo'.");
    }
    let mut parts = trimmed.split('/');
    let owner = parts
        .next()
        .ok_or_else(|| anyhow!("Invalid repository slug. Expected 'owner/repo'."))?;
    let repo = parts
        .next()
        .ok_or_else(|| anyhow!("Invalid repository slug. Expected 'owner/repo'."))?;
    if parts.next().is_some() {
        bail!("Invalid repository slug. Expected 'owner/repo'.");
    }
    for segment in [owner, repo] {
        if segment.is_empty()
            || matches!(segment, "." | "..")
            || segment.starts_with('-')
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            bail!("Invalid repository slug segment '{segment}'.");
        }
    }
    Ok((owner.to_string(), repo.to_string()))
}

pub fn validate_branch_name(branch: &str) -> Result<String> {
    let trimmed = branch.trim();
    if trimmed.is_empty()
        || trimmed.len() > 255
        || contains_control_chars(trimmed)
        || trimmed.chars().any(|c| c.is_whitespace())
        || trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.ends_with('.')
        || trimmed.contains("..")
        || trimmed.contains("//")
        || trimmed.contains("@{")
        || trimmed.contains('\\')
    {
        bail!("Invalid git branch name.");
    }
    Ok(trimmed.to_string())
}

pub fn validate_head_sha(sha: &str) -> Result<String> {
    let trimmed = sha.trim();
    if !(7..=40).contains(&trimmed.len()) || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("Invalid commit SHA. Expected 7 to 40 hexadecimal characters.");
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Strictly validate a guest VM or cloud workspace identifier to prevent shell
/// metacharacters, path traversal, and CLI flag injection (`-` prefix).
pub fn validate_vm_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || contains_control_chars(trimmed)
        || trimmed.starts_with('-')
        || trimmed.starts_with('.')
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        bail!("Invalid VM identifier.");
    }
    Ok(trimmed.to_string())
}

pub fn validate_github_host(host: Option<&str>) -> Result<String> {
    let raw = host.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("github.com");
    if raw.len() > 253
        || contains_control_chars(raw)
        || raw.contains(':')
        || raw.contains('/')
        || raw.contains('@')
        || raw.starts_with("www.")
        || raw.starts_with('-')
        || raw.ends_with('-')
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        bail!("Invalid GitHub hostname.");
    }
    Ok(raw.to_ascii_lowercase())
}

/// Returns true only for loopback IPv4 (`127.0.0.0/8`) or IPv6 (`::1`) addresses.
/// Rejects private RFC1918, link-local/cloud metadata (`169.254.169.254`),
/// IPv4-mapped IPv6, unspecified (`0.0.0.0`/`::`), and public addresses.
pub fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

pub fn validate_http_url(raw: &str, field_name: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || contains_control_chars(trimmed) {
        bail!("{field_name} must be a valid HTTP or HTTPS URL.");
    }
    let parsed = Url::parse(trimmed)
        .with_context(|| format!("{field_name} is not a valid URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        bail!("{field_name} must use http:// or https://.");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        bail!("{field_name} must not embed credentials in the URL.");
    }
    let host = parsed
        .host()
        .ok_or_else(|| anyhow!("{field_name} must include a hostname."))?;
    let is_loopback = match host {
        Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
        Host::Ipv4(ip) => is_loopback_ip(IpAddr::V4(ip)),
        Host::Ipv6(ip) => is_loopback_ip(IpAddr::V6(ip)),
    };
    if !is_loopback {
        bail!("{field_name} must target a loopback host (localhost, 127.0.0.1, or [::1]).");
    }
    Ok(trimmed.to_string())
}

fn validate_step_id(id: &str) -> Result<String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        bail!("Step id '{trimmed}' must be 1..64 ASCII letters, digits, '-' or '_'.");
    }
    Ok(trimmed.to_string())
}

fn validate_relative_subpath(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 || contains_control_chars(trimmed) {
        bail!("Step relative directory must be non-empty without control characters.");
    }
    let p = Path::new(trimmed);
    if p.is_absolute() {
        bail!("Step working directory must be relative to the workspace root.");
    }
    for component in p.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                bail!("Step working directory must not traverse outside the workspace.");
            }
        }
    }
    Ok(trimmed.to_string())
}

fn validate_step_spec(step: &VerifyStepSpec) -> Result<VerifyStepSpec> {
    let id = validate_step_id(&step.id)?;
    let label = step.label.trim().to_string();
    if label.is_empty() || label.len() > 160 || contains_control_chars(&label) {
        bail!("Step '{id}' label must be 1..160 printable characters.");
    }
    let kind = match &step.kind {
        VerifyStepKind::ShellCommand(spec) => {
            let command = spec.command.trim().to_string();
            if command.is_empty()
                || command.len() > 512
                || contains_control_chars(&command)
                || command.chars().any(|c| c.is_whitespace())
                || command.starts_with('-')
                || command.contains('=')
            {
                bail!("Step '{id}' command must be a single executable name or path without whitespace, '=', leading '-', or control characters.");
            }
            if spec.args.len() > MAX_SHELL_ARGS {
                bail!("Step '{id}' exceeds maximum argument count ({MAX_SHELL_ARGS}).");
            }
            let mut args = Vec::with_capacity(spec.args.len());
            for arg in &spec.args {
                if arg.len() > 4096 || contains_disallowed_multiline_control(arg) {
                    bail!("Step '{id}' contains an invalid command argument.");
                }
                args.push(arg.clone());
            }
            let cwd_relative = match spec.cwd_relative.as_deref() {
                Some(rel) if !rel.trim().is_empty() => Some(validate_relative_subpath(rel)?),
                _ => None,
            };
            if spec.timeout_secs == 0 || spec.timeout_secs > MAX_SHELL_TIMEOUT_SECS {
                bail!(
                    "Step '{id}' timeout must be between 1 and {MAX_SHELL_TIMEOUT_SECS} seconds."
                );
            }
            VerifyStepKind::ShellCommand(ShellCommandSpec {
                command,
                args,
                cwd_relative,
                timeout_secs: spec.timeout_secs,
                expected_exit_code: spec.expected_exit_code,
                capture_frame_after: spec.capture_frame_after,
            })
        }
        VerifyStepKind::HttpHealthCheck(spec) => {
            let url = validate_http_url(&spec.url, &format!("Step '{id}' URL"))?;
            if spec.expected_status_min < 100
                || spec.expected_status_max > 599
                || spec.expected_status_min > spec.expected_status_max
            {
                bail!("Step '{id}' expected HTTP status range must be within 100..=599.");
            }
            if spec.timeout_secs == 0 || spec.timeout_secs > MAX_HTTP_TIMEOUT_SECS {
                bail!(
                    "Step '{id}' timeout must be between 1 and {MAX_HTTP_TIMEOUT_SECS} seconds."
                );
            }
            if spec.poll_interval_ms < MIN_POLL_INTERVAL_MS
                || spec.poll_interval_ms > MAX_POLL_INTERVAL_MS
            {
                bail!(
                    "Step '{id}' pollIntervalMs must be between {MIN_POLL_INTERVAL_MS} and {MAX_POLL_INTERVAL_MS}."
                );
            }
            VerifyStepKind::HttpHealthCheck(HttpHealthCheckSpec {
                url,
                expected_status_min: spec.expected_status_min,
                expected_status_max: spec.expected_status_max,
                timeout_secs: spec.timeout_secs,
                poll_interval_ms: spec.poll_interval_ms,
            })
        }
        VerifyStepKind::BrowserFlow(spec) => {
            let url = validate_http_url(&spec.url, &format!("Step '{id}' URL"))?;
            if spec.actions.len() > MAX_BROWSER_ACTIONS {
                bail!("Step '{id}' exceeds maximum browser actions ({MAX_BROWSER_ACTIONS}).");
            }
            if spec.timeout_secs == 0 || spec.timeout_secs > MAX_BROWSER_TIMEOUT_SECS {
                bail!(
                    "Step '{id}' timeout must be between 1 and {MAX_BROWSER_TIMEOUT_SECS} seconds."
                );
            }
            let mut validated_actions = Vec::with_capacity(spec.actions.len());
            for action in &spec.actions {
                match action {
                    BrowserFlowAction::Navigate { url } => {
                        let clean = validate_http_url(url, &format!("Step '{id}' navigate URL"))?;
                        validated_actions.push(BrowserFlowAction::Navigate { url: clean });
                    }
                    BrowserFlowAction::AssertText { text, selector } => {
                        let clean_text = text.trim();
                        if clean_text.is_empty()
                            || clean_text.len() > 512
                            || contains_control_chars(clean_text)
                        {
                            bail!("Step '{id}' assertText requires 1..512 printable characters.");
                        }
                        let clean_selector = match selector.as_deref() {
                            Some(sel) if !sel.trim().is_empty() => {
                                let s = sel.trim();
                                if s.len() > 512 || contains_control_chars(s) {
                                    bail!("Step '{id}' CSS selector is invalid.");
                                }
                                Some(s.to_string())
                            }
                            _ => None,
                        };
                        validated_actions.push(BrowserFlowAction::AssertText {
                            text: clean_text.to_string(),
                            selector: clean_selector,
                        });
                    }
                    BrowserFlowAction::Click { selector } => {
                        let s = selector.trim();
                        if s.is_empty() || s.len() > 512 || contains_control_chars(s) {
                            bail!("Step '{id}' click selector must be 1..512 printable characters.");
                        }
                        validated_actions.push(BrowserFlowAction::Click {
                            selector: s.to_string(),
                        });
                    }
                    BrowserFlowAction::WaitMs { ms } => {
                        if *ms == 0 || *ms > MAX_BROWSER_WAIT_MS {
                            bail!(
                                "Step '{id}' waitMs must be between 1 and {MAX_BROWSER_WAIT_MS} ms."
                            );
                        }
                        validated_actions.push(BrowserFlowAction::WaitMs { ms: *ms });
                    }
                    BrowserFlowAction::CaptureScreenshot { label } => {
                        let l = label.trim();
                        if l.is_empty() || l.len() > 120 || contains_control_chars(l) {
                            bail!("Step '{id}' screenshot label must be 1..120 printable characters.");
                        }
                        validated_actions.push(BrowserFlowAction::CaptureScreenshot {
                            label: l.to_string(),
                        });
                    }
                }
            }
            let narration_caption = match spec.narration_caption.as_deref() {
                Some(raw) if !raw.trim().is_empty() => {
                    let trimmed = raw.trim();
                    if trimmed.len() > 240 || contains_control_chars(trimmed) {
                        bail!(
                            "Step '{id}' narrationCaption must be 1..240 printable characters."
                        );
                    }
                    Some(trimmed.to_string())
                }
                _ => None,
            };
            VerifyStepKind::BrowserFlow(BrowserFlowSpec {
                url,
                actions: validated_actions,
                timeout_secs: spec.timeout_secs,
                capture_screenshot: spec.capture_screenshot,
                rehearse_before_record: spec.rehearse_before_record,
                narration_caption,
            })
        }
        VerifyStepKind::VisualAssert(spec) => {
            let url = validate_http_url(&spec.url, &format!("Step '{id}' URL"))?;
            if !(320..=3840).contains(&spec.viewport_width)
                || !(240..=2160).contains(&spec.viewport_height)
            {
                bail!("Step '{id}' viewport dimensions must be within 320x240..=3840x2160.");
            }
            let assert_label = spec.snapshot_label.trim().to_string();
            if assert_label.is_empty()
                || assert_label.len() > 120
                || contains_control_chars(&assert_label)
            {
                bail!("Step '{id}' visual snapshotLabel must be 1..120 printable characters.");
            }
            if spec.timeout_secs == 0 || spec.timeout_secs > MAX_VISUAL_TIMEOUT_SECS {
                bail!(
                    "Step '{id}' timeout must be between 1 and {MAX_VISUAL_TIMEOUT_SECS} seconds."
                );
            }
            VerifyStepKind::VisualAssert(VisualAssertSpec {
                url,
                viewport_width: spec.viewport_width,
                viewport_height: spec.viewport_height,
                full_page: spec.full_page,
                snapshot_label: assert_label,
                timeout_secs: spec.timeout_secs,
            })
        }
    };

    Ok(VerifyStepSpec { id, label, kind })
}

/// Validate a `VerifyPrRequest` and infer a default checklist from `workspace_dir`
/// when `request.checklist` is empty.
pub fn validate_and_resolve_plan(request: &VerifyPrRequest) -> Result<ValidatedVerifyPlan> {
    let (owner, repo) = validate_repo_slug(&request.repo_slug)?;
    if request.pr_number == 0 || request.pr_number > 999_999_999 {
        bail!("Invalid pull request number. Must be a positive integer.");
    }
    let branch = validate_branch_name(&request.branch)?;
    let head_sha = validate_head_sha(&request.head_sha)?;
    let github_host = validate_github_host(request.github_host.as_deref())?;

    let workspace_dir_trimmed = request.workspace_dir.trim();
    if workspace_dir_trimmed.is_empty()
        || workspace_dir_trimmed.len() > 4096
        || contains_control_chars(workspace_dir_trimmed)
    {
        bail!("Invalid workspace directory.");
    }
    let workspace_path = PathBuf::from(workspace_dir_trimmed);

    let vm_id = match request.vm_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => Some(validate_vm_id(id)?),
        None => None,
    };

    let (raw_checklist, inferred_checklist) = if request.checklist.is_empty() {
        let suggested = suggest_verification_plan(&workspace_path, request.target_runtime);
        if suggested.checklist.is_empty() {
            if request.target_runtime != VerifyTargetRuntime::CloudVm && !workspace_path.is_dir() {
                bail!(
                    "Local workspace directory is not available on this host; select a checked-out local repository to package and verify on {}.",
                    request.target_runtime.display_label()
                );
            }
            bail!(
                "No verification steps were supplied and none could be inferred from the workspace."
            );
        }
        (suggested.checklist, true)
    } else {
        (request.checklist.clone(), false)
    };

    if raw_checklist.len() > MAX_CHECKLIST_STEPS {
        bail!("Verification checklist exceeds maximum of {MAX_CHECKLIST_STEPS} steps.");
    }

    let mut seen_ids = BTreeSet::new();
    let mut validated_steps = Vec::with_capacity(raw_checklist.len());
    for step in &raw_checklist {
        let clean = validate_step_spec(step)?;
        if !seen_ids.insert(clean.id.clone()) {
            bail!("Duplicate verification step id '{}'.", clean.id);
        }
        validated_steps.push(clean);
    }

    Ok(ValidatedVerifyPlan {
        request: VerifyPrRequest {
            repo_slug: format!("{owner}/{repo}"),
            pr_number: request.pr_number,
            branch,
            head_sha,
            workspace_dir: workspace_dir_trimmed.to_string(),
            target_runtime: request.target_runtime,
            checklist: validated_steps,
            record_video: request.record_video,
            attach_to_pr: request.attach_to_pr,
            vm_id,
            github_host: Some(github_host.clone()),
        },
        github_host,
        workspace_path,
        inferred_checklist,
    })
}

fn read_workspace_file_capped(root: &Path, relative: &str) -> Option<String> {
    let canonical_root = crate::paths::canonicalize(root).ok()?;
    let candidate = canonical_root.join(relative);
    let canonical = crate::paths::canonicalize(&candidate).ok()?;
    if !canonical.starts_with(&canonical_root) {
        return None;
    }
    let file = File::open(&canonical).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_INSPECT_FILE_BYTES {
        return None;
    }
    let mut content = String::new();
    file.take(MAX_INSPECT_FILE_BYTES)
        .read_to_string(&mut content)
        .ok()?;
    Some(content)
}

fn detect_node_package_manager(workspace: &Path) -> &'static str {
    if workspace.join("pnpm-lock.yaml").is_file() {
        "pnpm"
    } else if workspace.join("yarn.lock").is_file() {
        "yarn"
    } else if workspace.join("bun.lockb").is_file() || workspace.join("bun.lock").is_file() {
        "bun"
    } else {
        "npm"
    }
}

fn pm_run_args(pm: &str, script: &str) -> Vec<String> {
    match pm {
        "yarn" | "pnpm" | "bun" => vec!["run".to_string(), script.to_string()],
        _ => vec!["run".to_string(), script.to_string()],
    }
}

fn infer_port_from_dev_script(script_body: &str, deps: Option<&serde_json::Map<String, Value>>) -> u16 {
    // Check explicit `--port 1234` or `-p 1234` flags first.
    let tokens: Vec<&str> = script_body.split_whitespace().collect();
    for pair in tokens.windows(2) {
        if matches!(pair[0], "--port" | "-p") {
            if let Ok(port) = pair[1].parse::<u16>() {
                if port >= 1024 {
                    return port;
                }
            }
        }
    }
    for token in &tokens {
        if let Some(rest) = token.strip_prefix("--port=") {
            if let Ok(port) = rest.parse::<u16>() {
                if port >= 1024 {
                    return port;
                }
            }
        }
    }
    let lower = script_body.to_ascii_lowercase();
    if lower.contains("tauri") {
        return 1420;
    }
    if lower.contains("vite") {
        return 5173;
    }
    if lower.contains("astro") {
        return 4321;
    }
    if lower.contains("next") {
        return 3000;
    }
    if let Some(map) = deps {
        if map.contains_key("next") {
            return 3000;
        }
        if map.contains_key("vite") {
            return 5173;
        }
        if map.contains_key("astro") {
            return 4321;
        }
    }
    3000
}

/// Auto-infer a sensible default verification checklist from a repository workspace.
/// Never executes any command; only inspects manifest files safely on disk.
pub fn suggest_verification_plan(
    workspace_dir: &Path,
    target_runtime: VerifyTargetRuntime,
) -> SuggestedVerifyPlan {
    let mut detected_ecosystems = Vec::new();
    let mut checklist = Vec::new();
    let mut warnings = Vec::new();
    let mut dev_server_hint = None;

    if target_runtime == VerifyTargetRuntime::CloudVm
        && (is_synthetic_cloud_workspace_path(workspace_dir) || !workspace_dir.is_dir())
    {
        warnings.push(
            "Cloud workspace files live inside the remote Cloud VM and cannot be inspected locally; using a default Cloud VM checkout verification step (customize as needed)."
                .to_string(),
        );
        checklist.push(VerifyStepSpec {
            id: "cloud-verify-checkout".to_string(),
            label: "Verify PR checkout state".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "git".to_string(),
                args: vec!["status".to_string(), "--short".to_string()],
                cwd_relative: None,
                timeout_secs: 60,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        });
        return SuggestedVerifyPlan {
            workspace_dir: workspace_dir.display().to_string(),
            target_runtime,
            detected_ecosystems,
            dev_server_hint,
            checklist,
            warnings,
            runtime_availability: None,
        };
    }

    if !workspace_dir.is_dir() {
        warnings.push(
            "Local workspace directory is not available on this host; select a checked-out local repository to package and verify."
                .to_string(),
        );
        return SuggestedVerifyPlan {
            workspace_dir: workspace_dir.display().to_string(),
            target_runtime,
            detected_ecosystems,
            dev_server_hint,
            checklist,
            warnings,
            runtime_availability: None,
        };
    }

    // 1. Node / TypeScript / Web (`package.json`)
    if let Some(pkg_raw) = read_workspace_file_capped(workspace_dir, "package.json") {
        match serde_json::from_str::<Value>(&pkg_raw) {
            Ok(pkg) => {
                let pm = detect_node_package_manager(workspace_dir);
                detected_ecosystems.push(format!("node:{pm}"));
                let scripts = pkg.get("scripts").and_then(Value::as_object);
                let deps = pkg
                    .get("dependencies")
                    .and_then(Value::as_object)
                    .or_else(|| pkg.get("devDependencies").and_then(Value::as_object));

                if let Some(scripts) = scripts {
                    for (script_name, step_id, label, timeout_secs) in [
                        ("typecheck", "node-typecheck", "TypeScript typecheck", 180),
                        ("check", "node-check", "Project static checks", 180),
                        ("lint", "node-lint", "Lint checks", 180),
                        ("test:unit", "node-unit-tests", "Unit test suite", 300),
                        ("test", "node-tests", "Test suite", 300),
                        ("build", "node-build", "Production build", 300),
                    ] {
                        if scripts.contains_key(script_name)
                            && !checklist.iter().any(|s: &VerifyStepSpec| s.id == step_id)
                        {
                            // Avoid running both `test:unit` and `test` if `test:unit` was already picked.
                            if script_name == "test"
                                && checklist.iter().any(|s| s.id == "node-unit-tests")
                            {
                                continue;
                            }
                            checklist.push(VerifyStepSpec {
                                id: step_id.to_string(),
                                label: label.to_string(),
                                kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                                    command: pm.to_string(),
                                    args: pm_run_args(pm, script_name),
                                    cwd_relative: None,
                                    timeout_secs,
                                    expected_exit_code: 0,
                                    capture_frame_after: false,
                                }),
                            });
                        }
                    }

                    // Record dev-server hint as informational metadata only; never emit
                    // HttpHealthCheck/BrowserFlow/VisualAssert steps targeting an unowned port.
                    for candidate in ["dev", "preview", "start"] {
                        if let Some(body) = scripts.get(candidate).and_then(Value::as_str) {
                            let port = infer_port_from_dev_script(body, deps);
                            let url = format!("http://127.0.0.1:{port}");
                            dev_server_hint = Some(DevServerHint {
                                script_name: candidate.to_string(),
                                command: pm.to_string(),
                                args: pm_run_args(pm, candidate),
                                url,
                            });
                            break;
                        }
                    }
                }
            }
            Err(_) => {
                warnings.push("Found package.json but could not parse it as JSON.".to_string());
            }
        }
    }

    // 2. Rust (`Cargo.toml` at root or `src-tauri/Cargo.toml`)
    let cargo_manifest = if workspace_dir.join("Cargo.toml").is_file() {
        Some(None)
    } else if workspace_dir.join("src-tauri").join("Cargo.toml").is_file() {
        Some(Some("src-tauri/Cargo.toml"))
    } else {
        None
    };
    if let Some(manifest_rel) = cargo_manifest {
        detected_ecosystems.push("rust:cargo".to_string());
        let mut check_args = vec!["check".to_string()];
        let mut test_args = vec!["test".to_string(), "--lib".to_string()];
        if let Some(path) = manifest_rel {
            check_args.extend(["--manifest-path".to_string(), path.to_string()]);
            test_args.extend(["--manifest-path".to_string(), path.to_string()]);
        }
        checklist.push(VerifyStepSpec {
            id: "rust-cargo-check".to_string(),
            label: "Cargo check".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "cargo".to_string(),
                args: check_args,
                cwd_relative: None,
                timeout_secs: 300,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        });
        checklist.push(VerifyStepSpec {
            id: "rust-cargo-test".to_string(),
            label: "Cargo library tests".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "cargo".to_string(),
                args: test_args,
                cwd_relative: None,
                timeout_secs: 600,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        });
    }

    // 3. Python (`pyproject.toml` or `pytest.ini`)
    if workspace_dir.join("pyproject.toml").is_file() || workspace_dir.join("pytest.ini").is_file() {
        detected_ecosystems.push("python:pytest".to_string());
        checklist.push(VerifyStepSpec {
            id: "python-pytest".to_string(),
            label: "Pytest suite".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "pytest".to_string(),
                args: vec!["-q".to_string()],
                cwd_relative: None,
                timeout_secs: 300,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        });
    }

    // 4. Go (`go.mod`)
    if workspace_dir.join("go.mod").is_file() {
        detected_ecosystems.push("go:test".to_string());
        checklist.push(VerifyStepSpec {
            id: "go-test".to_string(),
            label: "Go test suite".to_string(),
            kind: VerifyStepKind::ShellCommand(ShellCommandSpec {
                command: "go".to_string(),
                args: vec!["test".to_string(), "./...".to_string()],
                cwd_relative: None,
                timeout_secs: 300,
                expected_exit_code: 0,
                capture_frame_after: false,
            }),
        });
    }

    if checklist.len() > MAX_CHECKLIST_STEPS {
        checklist.truncate(MAX_CHECKLIST_STEPS);
    }

    SuggestedVerifyPlan {
        workspace_dir: workspace_dir.display().to_string(),
        target_runtime,
        detected_ecosystems,
        dev_server_hint,
        checklist,
        warnings,
        runtime_availability: None,
    }
}
