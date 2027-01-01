//! Local diagnostics, grouped health checks, redacted JSON export, and in-app
//! feedback submission (PRO-142).
//!
//! Fast local facts (app version/build, OS, agent binaries with paths and
//! `--version`, control socket path and state, TerminalX home, worktree
//! folder, last 50 app log errors) and grouped health checks (`Agents`,
//! `Relay and cloud`, `Git and GitHub`, `This Mac`) run in parallel with
//! tight per-probe timeouts so the page loads in under a second.
//!
//! Redaction reuses [`crate::cloud_diagnostics::looks_secret`] and
//! [`crate::cloud_diagnostics::REDACTED`]. Exports keep only safe allowlisted
//! environment keys (`PATH`, `SHELL`, `TERM`, `LANG`) and scrub every string
//! recursively so zero tokens, API keys, or sensitive environment values can
//! leave this computer.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::cloud_diagnostics::{looks_secret, REDACTED};

/// Maximum number of recent error lines returned from local app logs.
pub const MAX_LOG_ERRORS: usize = 50;
/// Maximum bytes read from the tail of each log file.
const LOG_TAIL_BYTES: u64 = 256 * 1024;
/// Tight per-probe timeout so all parallel probes finish well under 1 second.
const PROBE_TIMEOUT: Duration = Duration::from_millis(750);
/// Maximum number of image attachments accepted by Send feedback.
pub const MAX_FEEDBACK_ATTACHMENTS: usize = 5;
/// Maximum base64 payload size accepted per feedback attachment (5 MiB).
const MAX_FEEDBACK_ATTACHMENT_BYTES: usize = 5 * 1024 * 1024;
/// Fallback GitHub new-issue URL when no feedback endpoint is configured or reachable.
const FEEDBACK_FALLBACK_BASE_URL: &str = "https://github.com/terminalx-ai/terminalx/issues/new";
/// Environment variable naming an optional feedback ingestion endpoint.
pub const FEEDBACK_ENDPOINT_ENV: &str = "TERMINALX_FEEDBACK_URL";

/// Non-secret environment keys allowed in exported diagnostics.
pub const SAFE_ENV_KEYS: &[&str] = &["PATH", "SHELL", "TERM", "LANG"];

/// Categories explicitly excluded from local diagnostic exports.
pub const EXCLUDED: &[&str] = &[
    "api-keys-and-provider-credentials",
    "access-and-refresh-tokens",
    "auth-device-and-pairing-codes",
    "control-and-hook-tokens",
    "sensitive-environment-variables",
    "file-contents",
    "terminal-output-transcripts-and-prompts",
];

// ---------------------------------------------------------------- data types

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalAppInfo {
    pub version: String,
    pub build: String,
    pub identifier: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalOsInfo {
    pub platform: String,
    pub version: String,
    pub arch: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPathsInfo {
    pub terminalx_home: String,
    pub worktree_dir: String,
    pub logs_dir: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControlSocketInfo {
    pub path: String,
    /// `"listening"`, `"not-running"`, or `"missing"`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentDiagnostic {
    pub id: String,
    pub name: String,
    pub binary: String,
    /// `"found"` or `"not found"`.
    pub status: String,
    pub path: Option<String>,
    pub version: Option<String>,
    pub custom_executable: bool,
    pub install_hint: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LogErrorEntry {
    pub source: String,
    pub level: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthFixAction {
    pub label: String,
    /// `"open-system-settings"`, `"open-settings"`, `"open-logs"`, or `"run-checks"`.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthCheckItem {
    pub id: String,
    pub label: String,
    /// `"ok"`, `"warn"`, `"error"`, or `"info"`.
    pub status: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix_action: Option<HealthFixAction>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthCheckGroup {
    pub id: String,
    pub title: String,
    pub checks: Vec<HealthCheckItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDiagnosticsReport {
    pub collected_at: i64,
    pub elapsed_ms: u64,
    pub app: LocalAppInfo,
    pub os: LocalOsInfo,
    pub paths: LocalPathsInfo,
    pub control_socket: ControlSocketInfo,
    pub agents: Vec<AgentDiagnostic>,
    pub recent_errors: Vec<LogErrorEntry>,
    pub health_checks: Vec<HealthCheckGroup>,
    pub environment: BTreeMap<String, String>,
}

// ---------------------------------------------------------------- redaction

static RE_URL_USERINFO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^\s/@:]+:[^\s/@]+@)").expect("url userinfo regex"));
static RE_AUTH_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)([^\s,;]+)").expect("auth header regex")
});
static RE_BEARER_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(bearer|basic)\s+([A-Za-z0-9._~+/=-]{12,})").expect("bearer regex"));
static RE_SENSITIVE_KV: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(["']?[A-Za-z0-9_.-]*(?:token|secret|api[_-]?key|access[_-]?key|private[_-]?key|password|passwd|pwd|credential|cookie|auth[_-]?key|bearer|linear[_-]?key|openai[_-]?key|anthropic[_-]?key)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"']+)"#,
    )
    .expect("sensitive kv regex")
});
static RE_KNOWN_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:sk-[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{8,}|pk_[A-Za-z0-9_-]{8,}|rk_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[a-zA-Z]-[A-Za-z0-9-]{8,}|lin_api_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?|AIza[0-9A-Za-z_-]{16,}|A(?:KIA|SIA)[0-9A-Z]{16}|npm_[A-Za-z0-9]{12,}|hf_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|sbp_[A-Za-z0-9]{12,})\b",
    )
    .expect("known token regex")
});

/// True when a standalone whitespace-delimited token looks like a raw secret
/// rather than a normal path, version, or English word.
fn token_looks_secret(raw: &str) -> bool {
    let trimmed = raw.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | '(' | ')' | '[' | ']' | '{' | '}'));
    if trimmed.is_empty() || trimmed == REDACTED {
        return false;
    }
    // Preserve filesystem paths unless a path segment itself looks like a secret.
    if trimmed.contains('/') || trimmed.contains('\\') {
        return trimmed
            .split(['/', '\\'])
            .any(|segment| segment.len() >= 16 && looks_secret(&segment.to_ascii_lowercase()) && segment.chars().any(|c| c.is_ascii_digit()));
    }
    let lower = trimmed.to_ascii_lowercase();
    if looks_secret(&lower) {
        // Avoid false-positiving on plain long lowercase words with no digits or underscores.
        let has_digit = trimmed.chars().any(|c| c.is_ascii_digit());
        let has_mixed_case = trimmed.chars().any(|c| c.is_ascii_uppercase()) && trimmed.chars().any(|c| c.is_ascii_lowercase());
        // Keep token prefixes NUL-separated in one .rodata literal so ThinLTO
        // cannot pack "sk-" against adjacent prefixes into a 32+ char run.
        const PREFIXES: &str = "sk_\0sk-\0pk_\0rk_\0ghp_\0gho_\0ghu_\0ghs_\0ghr_\0github_pat_\0glpat-\0xox\0lin_api_\0eyj";
        let has_known_prefix = PREFIXES
            .split('\0')
            .any(|prefix| lower.starts_with(prefix));
        return has_known_prefix || has_digit || has_mixed_case;
    }
    false
}

/// Scrub URL credentials, auth headers, sensitive `KEY=value` pairs, known
/// token prefixes, and long high-entropy token runs from free text.
pub fn redact_text(input: &str) -> String {
    let step1 = RE_URL_USERINFO.replace_all(input, format!("$1{REDACTED}@"));
    let step2 = RE_AUTH_HEADER.replace_all(&step1, format!("$1{REDACTED}"));
    let step3 = RE_BEARER_TOKEN.replace_all(&step2, format!("$1 {REDACTED}"));
    let step4 = RE_SENSITIVE_KV.replace_all(&step3, format!("$1{REDACTED}"));
    let step5 = RE_KNOWN_TOKEN.replace_all(&step4, REDACTED);

    let mut out = String::with_capacity(step5.len());
    let mut cursor = 0;
    for (idx, ch) in step5.char_indices() {
        if ch.is_whitespace() {
            if cursor < idx {
                let word = &step5[cursor..idx];
                if token_looks_secret(word) {
                    out.push_str(REDACTED);
                } else {
                    out.push_str(word);
                }
            }
            out.push(ch);
            cursor = idx + ch.len_utf8();
        }
    }
    if cursor < step5.len() {
        let word = &step5[cursor..];
        if token_looks_secret(word) {
            out.push_str(REDACTED);
        } else {
            out.push_str(word);
        }
    }
    out
}

/// Collect only allowlisted non-secret environment variables (`PATH`, `SHELL`,
/// `TERM`, `LANG`) and redact their values.
pub fn collect_safe_env_from<'a>(vars: impl IntoIterator<Item = (&'a str, &'a str)>) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (key, value) in vars {
        if SAFE_ENV_KEYS.contains(&key) {
            map.insert(key.to_string(), redact_text(value));
        }
    }
    map
}

pub fn collect_safe_env() -> BTreeMap<String, String> {
    let pairs: Vec<(&str, String)> = SAFE_ENV_KEYS
        .iter()
        .filter_map(|key| std::env::var(key).ok().map(|value| (*key, value)))
        .collect();
    collect_safe_env_from(pairs.iter().map(|(k, v)| (*k, v.as_str())))
}

/// Recursively redact every string value in a JSON tree, and drop any object
/// key outside `SAFE_ENV_KEYS` inside an `environment` object.
pub fn redact_json_value(value: Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_text(&text)),
        Value::Array(items) => Value::Array(items.into_iter().map(redact_json_value).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, entry) in map {
                if key == "environment" {
                    if let Value::Object(env_map) = entry {
                        let safe: Map<String, Value> = env_map
                            .into_iter()
                            .filter(|(env_key, _)| SAFE_ENV_KEYS.contains(&env_key.as_str()))
                            .map(|(env_key, env_val)| (env_key, redact_json_value(env_val)))
                            .collect();
                        out.insert(key, Value::Object(safe));
                        continue;
                    }
                }
                out.insert(key, redact_json_value(entry));
            }
            Value::Object(out)
        }
        other => other,
    }
}

/// Build the redacted JSON export document from a collected diagnostics report.
pub fn build_redacted_export(report: &LocalDiagnosticsReport) -> Value {
    let raw = json!({
        "format": "terminalx-local-diagnostics",
        "v": 1,
        "exportedAt": chrono::Utc::now().timestamp_millis(),
        "collectedAt": report.collected_at,
        "app": report.app,
        "os": report.os,
        "paths": report.paths,
        "controlSocket": report.control_socket,
        "agents": report.agents,
        "recentErrors": report.recent_errors,
        "healthChecks": report.health_checks,
        "environment": report.environment,
        "excluded": EXCLUDED,
    });
    redact_json_value(raw)
}

// ---------------------------------------------------------------- probes

/// Run a command with a tight timeout and return its trimmed first output line.
pub fn run_command_first_line(program: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    let mut child = crate::binpath::command_for(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return None,
        }
    }
    let output = child.wait_with_output().ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let line = stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(redact_text(line))
}

fn run_command_status(program: &Path, args: &[&str], timeout: Duration) -> Option<(bool, String)> {
    let mut child = crate::binpath::command_for(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return None,
        }
    }
    let output = child.wait_with_output().ok()?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let summary = combined
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .to_string();
    Some((output.status.success(), redact_text(&summary)))
}

fn os_version() -> String {
    static OS_VERSION: OnceLock<String> = OnceLock::new();
    OS_VERSION
        .get_or_init(|| {
            #[cfg(target_os = "macos")]
            {
                let product = run_command_first_line(Path::new("/usr/bin/sw_vers"), &["-productVersion"], Duration::from_millis(300));
                let build = run_command_first_line(Path::new("/usr/bin/sw_vers"), &["-buildVersion"], Duration::from_millis(300));
                match (product, build) {
                    (Some(ver), Some(bld)) => format!("macOS {ver} ({bld})"),
                    (Some(ver), None) => format!("macOS {ver}"),
                    _ => "macOS".into(),
                }
            }
            #[cfg(target_os = "linux")]
            {
                if let Ok(content) = std::fs::read_to_string("/etc/os-release") {
                    for line in content.lines() {
                        if let Some(name) = line.strip_prefix("PRETTY_NAME=") {
                            return name.trim_matches('"').to_string();
                        }
                    }
                }
                "Linux".into()
            }
            #[cfg(windows)]
            {
                "Windows".into()
            }
            #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
            {
                std::env::consts::OS.into()
            }
        })
        .clone()
}

/// Probe the local control socket path and whether a listener accepts connections.
pub fn probe_control_socket(path: &Path) -> ControlSocketInfo {
    let display = path.display().to_string();
    #[cfg(unix)]
    {
        if !path.exists() {
            return ControlSocketInfo {
                path: display,
                state: "missing".into(),
                detail: Some("Socket file does not exist yet.".into()),
            };
        }
        match std::os::unix::net::UnixStream::connect(path) {
            Ok(_stream) => ControlSocketInfo {
                path: display,
                state: "listening".into(),
                detail: None,
            },
            Err(error) => ControlSocketInfo {
                path: display,
                state: "not-running".into(),
                detail: Some(redact_text(&error.to_string())),
            },
        }
    }
    #[cfg(not(unix))]
    {
        ControlSocketInfo {
            path: display,
            state: "listening".into(),
            detail: None,
        }
    }
}

/// Extract up to `max_entries` newest error/warning lines from app log files.
pub fn collect_recent_log_errors(logs_dir: &Path, max_entries: usize) -> Vec<LogErrorEntry> {
    let mut entries = Vec::new();
    for file_name in ["desktop.log", "runtime.log"] {
        let path = logs_dir.join(file_name);
        let Ok(content) = crate::local_runtime::log_file::tail(&path, LOG_TAIL_BYTES) else {
            continue;
        };
        for raw_line in content.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with("[… earlier lines") {
                continue;
            }
            let level = if line.contains(" ERROR ") || line.contains("[ERROR") || line.contains("panicked at") {
                Some("error")
            } else if line.contains(" WARN ") || line.contains("[WARN") {
                Some("warn")
            } else {
                None
            };
            if let Some(level) = level {
                entries.push(LogErrorEntry {
                    source: file_name.to_string(),
                    level: level.to_string(),
                    message: redact_text(line),
                });
            }
        }
    }
    if entries.len() > max_entries {
        entries = entries.split_off(entries.len() - max_entries);
    }
    entries
}

pub struct AgentProbeSpec {
    pub id: String,
    pub name: String,
    pub binary: String,
    pub install_hint: String,
    pub resolved: Option<PathBuf>,
    pub custom: bool,
}

/// Probe a list of agent binaries in parallel, returning `"not found"` when missing.
pub fn probe_agents(specs: &[AgentProbeSpec], timeout: Duration) -> Vec<AgentDiagnostic> {
    std::thread::scope(|scope| {
        let handles: Vec<_> = specs
            .iter()
            .map(|spec| {
                scope.spawn(move || {
                    if let Some(path) = &spec.resolved {
                        let version = run_command_first_line(path, &["--version"], timeout);
                        AgentDiagnostic {
                            id: spec.id.clone(),
                            name: spec.name.clone(),
                            binary: spec.binary.clone(),
                            status: "found".into(),
                            path: Some(path.display().to_string()),
                            version,
                            custom_executable: spec.custom,
                            install_hint: spec.install_hint.clone(),
                        }
                    } else {
                        AgentDiagnostic {
                            id: spec.id.clone(),
                            name: spec.name.clone(),
                            binary: spec.binary.clone(),
                            status: "not found".into(),
                            path: None,
                            version: None,
                            custom_executable: spec.custom,
                            install_hint: spec.install_hint.clone(),
                        }
                    }
                })
            })
            .collect();
        handles.into_iter().filter_map(|handle| handle.join().ok()).collect()
    })
}

fn default_control_socket_path(home: &Path) -> PathBuf {
    std::env::var_os(crate::hooks::CONTROL_SOCKET_ENV)
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            #[cfg(unix)]
            {
                home.join("run/hooks.sock")
            }
            #[cfg(windows)]
            {
                crate::pipe_transport::path_for_home(home)
            }
        })
}

#[derive(Clone, Debug)]
struct CloudHealthSnapshot {
    signed_in: bool,
    privacy_enabled: bool,
    recent_closes: usize,
    runtime_attached: bool,
    runtime_error: Option<String>,
}

fn build_health_checks(
    agents: &[AgentDiagnostic],
    socket: &ControlSocketInfo,
    logs_dir: &Path,
    cloud: &CloudHealthSnapshot,
    git_version: Option<String>,
    gh_status: Option<(bool, String)>,
    fda: &crate::full_disk_access::FullDiskAccessStatus,
) -> Vec<HealthCheckGroup> {
    // 1. Agents
    let agent_checks: Vec<HealthCheckItem> = agents
        .iter()
        .map(|agent| {
            if agent.status == "found" {
                HealthCheckItem {
                    id: format!("agent.{}", agent.id),
                    label: agent.name.clone(),
                    status: "ok".into(),
                    summary: agent
                        .version
                        .clone()
                        .unwrap_or_else(|| format!("Found at {}", agent.path.as_deref().unwrap_or(&agent.binary))),
                    detail: agent.path.clone(),
                    fix_action: None,
                }
            } else {
                HealthCheckItem {
                    id: format!("agent.{}", agent.id),
                    label: agent.name.clone(),
                    status: "warn".into(),
                    summary: "not found".into(),
                    detail: Some(format!("Binary `{}` was not found on PATH.", agent.binary)),
                    fix_action: Some(HealthFixAction {
                        label: "Open Agents settings".into(),
                        kind: "open-settings".into(),
                        target: Some("agents.setup".into()),
                    }),
                }
            }
        })
        .collect();

    // 2. Relay and cloud
    let relay_checks = vec![
        HealthCheckItem {
            id: "cloud.privacy".into(),
            label: "Data privacy mode".into(),
            status: if cloud.privacy_enabled { "info" } else { "ok" }.into(),
            summary: if cloud.privacy_enabled {
                "On — cloud and relay connections are paused".into()
            } else {
                "Off — cloud and relay access allowed".into()
            },
            detail: None,
            fix_action: None,
        },
        HealthCheckItem {
            id: "cloud.account".into(),
            label: "TerminalX account".into(),
            status: if cloud.signed_in { "ok" } else { "info" }.into(),
            summary: if cloud.signed_in {
                "Signed in".into()
            } else {
                "Signed out (local-only mode)".into()
            },
            detail: None,
            fix_action: if !cloud.signed_in && !cloud.privacy_enabled {
                Some(HealthFixAction {
                    label: "Open Account settings".into(),
                    kind: "open-settings".into(),
                    target: Some("account.identity".into()),
                })
            } else {
                None
            },
        },
        HealthCheckItem {
            id: "cloud.relay".into(),
            label: "Relay connections".into(),
            status: if cloud.recent_closes == 0 { "ok" } else { "warn" }.into(),
            summary: if cloud.recent_closes == 0 {
                "No recent relay disconnects".into()
            } else {
                format!("{} recent relay disconnect(s)", cloud.recent_closes)
            },
            detail: None,
            fix_action: None,
        },
    ];

    // 3. Git and GitHub
    let git_check = match git_version {
        Some(ver) => HealthCheckItem {
            id: "git.cli".into(),
            label: "Git".into(),
            status: "ok".into(),
            summary: ver,
            detail: None,
            fix_action: None,
        },
        None => HealthCheckItem {
            id: "git.cli".into(),
            label: "Git".into(),
            status: "error".into(),
            summary: "not found".into(),
            detail: Some("Git is required for worktrees and repository views.".into()),
            fix_action: None,
        },
    };
    let gh_check = match gh_status {
        Some((true, summary)) => HealthCheckItem {
            id: "github.cli".into(),
            label: "GitHub CLI (gh)".into(),
            status: "ok".into(),
            summary: if summary.is_empty() { "Authenticated".into() } else { summary },
            detail: None,
            fix_action: None,
        },
        Some((false, summary)) => HealthCheckItem {
            id: "github.cli".into(),
            label: "GitHub CLI (gh)".into(),
            status: "warn".into(),
            summary: "Not signed in".into(),
            detail: (!summary.is_empty()).then_some(summary),
            fix_action: Some(HealthFixAction {
                label: "Open Integrations".into(),
                kind: "open-settings".into(),
                target: Some("integrations.github".into()),
            }),
        },
        None => HealthCheckItem {
            id: "github.cli".into(),
            label: "GitHub CLI (gh)".into(),
            status: "warn".into(),
            summary: "not found".into(),
            detail: Some("Install GitHub CLI (`gh`) to view pull requests and issues.".into()),
            fix_action: Some(HealthFixAction {
                label: "Open Integrations".into(),
                kind: "open-settings".into(),
                target: Some("integrations.github".into()),
            }),
        },
    };

    // 4. This Mac / This computer
    let host_title = if cfg!(target_os = "macos") { "This Mac" } else { "This computer" };
    let fda_check = match fda.status.as_str() {
        "granted" => HealthCheckItem {
            id: "host.fullDiskAccess".into(),
            label: "Full Disk Access".into(),
            status: "ok".into(),
            summary: "Granted".into(),
            detail: None,
            fix_action: None,
        },
        "not-granted" => HealthCheckItem {
            id: "host.fullDiskAccess".into(),
            label: "Full Disk Access".into(),
            status: "warn".into(),
            summary: "Not granted".into(),
            detail: Some("Required to inspect protected folders and avoid macOS prompts in agent shells.".into()),
            fix_action: Some(HealthFixAction {
                label: "Open System Settings".into(),
                kind: "open-system-settings".into(),
                target: Some("full-disk-access".into()),
            }),
        },
        _ => HealthCheckItem {
            id: "host.fullDiskAccess".into(),
            label: "Full Disk Access".into(),
            status: "info".into(),
            summary: "Not required on this platform".into(),
            detail: None,
            fix_action: None,
        },
    };

    let socket_check = HealthCheckItem {
        id: "host.controlSocket".into(),
        label: "Control socket".into(),
        status: if socket.state == "listening" { "ok" } else { "warn" }.into(),
        summary: match socket.state.as_str() {
            "listening" => "Listening".into(),
            "not-running" => "Not accepting connections".into(),
            _ => "Missing".into(),
        },
        detail: Some(socket.path.clone()),
        fix_action: None,
    };

    let runtime_check = HealthCheckItem {
        id: "host.runtime".into(),
        label: "Background runtime".into(),
        status: if cloud.runtime_attached { "ok" } else { "error" }.into(),
        summary: if cloud.runtime_attached {
            "Attached".into()
        } else {
            "Disconnected".into()
        },
        detail: cloud.runtime_error.as_deref().map(redact_text),
        fix_action: if !cloud.runtime_attached {
            Some(HealthFixAction {
                label: "Open logs folder".into(),
                kind: "open-logs".into(),
                target: None,
            })
        } else {
            None
        },
    };

    let logs_writable = logs_dir.exists() && std::fs::metadata(logs_dir).is_ok_and(|meta| meta.is_dir());
    let logs_check = HealthCheckItem {
        id: "host.logs".into(),
        label: "App logs".into(),
        status: if logs_writable { "ok" } else { "warn" }.into(),
        summary: if logs_writable { "Available".into() } else { "Directory not created yet".into() },
        detail: Some(logs_dir.display().to_string()),
        fix_action: Some(HealthFixAction {
            label: "Open logs folder".into(),
            kind: "open-logs".into(),
            target: None,
        }),
    };

    vec![
        HealthCheckGroup { id: "agents".into(), title: "Agents".into(), checks: agent_checks },
        HealthCheckGroup { id: "relay-cloud".into(), title: "Relay and cloud".into(), checks: relay_checks },
        HealthCheckGroup { id: "git-github".into(), title: "Git and GitHub".into(), checks: vec![git_check, gh_check] },
        HealthCheckGroup {
            id: "this-mac".into(),
            title: host_title.into(),
            checks: vec![fda_check, socket_check, runtime_check, logs_check],
        },
    ]
}

fn collect_report(
    app_info: LocalAppInfo,
    terminalx_home: PathBuf,
    worktree_dir: String,
    logs_dir: PathBuf,
    socket_path: PathBuf,
    cloud: CloudHealthSnapshot,
) -> LocalDiagnosticsReport {
    let started = Instant::now();
    let settings = crate::store::settings::load();
    let catalog = crate::harness::catalog();
    let agent_specs: Vec<AgentProbeSpec> = catalog
        .into_iter()
        .filter(|item| crate::harness::visible_with(&item.id, &settings.experimental))
        .map(|item| {
            let custom = settings.agents.executables.contains_key(&item.id);
            let resolved = item.path.map(PathBuf::from);
            AgentProbeSpec {
                id: item.id,
                name: item.name,
                binary: item.binary,
                install_hint: item.install_hint,
                resolved,
                custom,
            }
        })
        .collect();

    let (agents, socket, recent_errors, git_version, gh_status, fda, os_ver) = std::thread::scope(|scope| {
        let agents_handle = scope.spawn(|| probe_agents(&agent_specs, PROBE_TIMEOUT));
        let socket_handle = scope.spawn(|| probe_control_socket(&socket_path));
        let logs_handle = scope.spawn(|| collect_recent_log_errors(&logs_dir, MAX_LOG_ERRORS));
        let git_handle = scope.spawn(|| {
            crate::binpath::resolve("git")
                .and_then(|git| run_command_first_line(&git, &["--version"], PROBE_TIMEOUT))
        });
        let gh_handle = scope.spawn(|| {
            let gh = crate::binpath::resolve("gh")?;
            run_command_status(&gh, &["auth", "status"], PROBE_TIMEOUT)
        });
        let fda_handle = scope.spawn(crate::full_disk_access::status);
        let os_handle = scope.spawn(os_version);

        (
            agents_handle.join().unwrap_or_default(),
            socket_handle.join().unwrap_or_else(|_| ControlSocketInfo {
                path: socket_path.display().to_string(),
                state: "missing".into(),
                detail: None,
            }),
            logs_handle.join().unwrap_or_default(),
            git_handle.join().ok().flatten(),
            gh_handle.join().ok().flatten(),
            fda_handle.join().unwrap_or(crate::full_disk_access::FullDiskAccessStatus {
                supported: false,
                status: "unsupported".into(),
            }),
            os_handle.join().unwrap_or_else(|_| std::env::consts::OS.into()),
        )
    });

    let health_checks = build_health_checks(&agents, &socket, &logs_dir, &cloud, git_version, gh_status, &fda);
    let environment = collect_safe_env();

    LocalDiagnosticsReport {
        collected_at: chrono::Utc::now().timestamp_millis(),
        elapsed_ms: started.elapsed().as_millis() as u64,
        app: app_info,
        os: LocalOsInfo {
            platform: std::env::consts::OS.into(),
            version: os_ver,
            arch: std::env::consts::ARCH.into(),
        },
        paths: LocalPathsInfo {
            terminalx_home: terminalx_home.display().to_string(),
            worktree_dir,
            logs_dir: logs_dir.display().to_string(),
        },
        control_socket: socket,
        agents,
        recent_errors,
        health_checks,
        environment,
    }
}

// ---------------------------------------------------------------- feedback

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackAttachment {
    pub name: String,
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackSubmission {
    pub message: String,
    #[serde(default)]
    pub include_logs: bool,
    #[serde(default)]
    pub attachments: Vec<FeedbackAttachment>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackResult {
    pub submitted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_url: Option<String>,
}

fn percent_encode(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len() + 32);
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// Build a pre-filled GitHub issue URL with version info, message, and
/// optional redacted diagnostic summary when offline or unconfigured.
pub fn build_feedback_fallback_url(
    app: &LocalAppInfo,
    os: &LocalOsInfo,
    submission: &FeedbackSubmission,
    redacted_logs: Option<&[LogErrorEntry]>,
) -> String {
    let title_snippet: String = submission
        .message
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Feedback")
        .chars()
        .take(72)
        .collect();
    let title = format!("[Feedback v{}] {}", app.version, title_snippet);

    let mut body = format!(
        "## Feedback\n{}\n\n## Environment\n- TerminalX: {} ({})\n- OS: {} ({})\n",
        submission.message.trim(),
        app.version,
        app.build,
        os.version,
        os.arch
    );
    if !submission.attachments.is_empty() {
        body.push_str(&format!(
            "- Images attached in dialog: {} (attach screenshots directly here if helpful)\n",
            submission.attachments.len()
        ));
    }
    if let Some(errors) = redacted_logs {
        if !errors.is_empty() {
            body.push_str("\n## Recent redacted log errors\n```\n");
            for entry in errors.iter().rev().take(10).rev() {
                let line = redact_text(&entry.message);
                let clipped: String = line.chars().take(180).collect();
                body.push_str(&format!("[{}] {}\n", entry.source, clipped));
            }
            body.push_str("```\n");
        }
    }
    // Keep URL within safe browser query limits.
    let truncated_body: String = body.chars().take(3500).collect();
    format!(
        "{FEEDBACK_FALLBACK_BASE_URL}?title={}&body={}",
        percent_encode(&title),
        percent_encode(&truncated_body)
    )
}

fn valid_feedback_endpoint(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url.trim()) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    match parsed.scheme() {
        "https" => parsed.host_str().is_some(),
        "http" => matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")),
        _ => false,
    }
}

fn submit_feedback_inner(
    endpoint: Option<&str>,
    app: &LocalAppInfo,
    os: &LocalOsInfo,
    submission: &FeedbackSubmission,
    redacted_export: Option<&Value>,
    recent_errors: Option<&[LogErrorEntry]>,
) -> Result<FeedbackResult, String> {
    let message = submission.message.trim();
    if message.is_empty() {
        return Err("Please enter a feedback message.".into());
    }
    if submission.attachments.len() > MAX_FEEDBACK_ATTACHMENTS {
        return Err(format!("You can attach at most {MAX_FEEDBACK_ATTACHMENTS} images."));
    }
    for attachment in &submission.attachments {
        if attachment.data_base64.len() > MAX_FEEDBACK_ATTACHMENT_BYTES {
            return Err(format!("Attachment `{}` is too large.", attachment.name));
        }
    }

    if let Some(url) = endpoint.map(str::trim).filter(|url| valid_feedback_endpoint(url)) {
        if !crate::data_privacy::enabled() {
            let payload = json!({
                "message": message,
                "app": app,
                "os": os,
                "includeLogs": submission.include_logs,
                "diagnostics": redacted_export,
                "attachments": submission.attachments,
            });
            let agent = crate::data_privacy::http_agent()
                .timeout(Duration::from_secs(8))
                .build();
            if let Ok(response) = agent.post(url).send_json(payload) {
                if (200..300).contains(&response.status()) {
                    return Ok(FeedbackResult {
                        submitted: true,
                        fallback_url: None,
                    });
                }
            }
        }
    }

    let fallback = build_feedback_fallback_url(app, os, submission, recent_errors);
    Ok(FeedbackResult {
        submitted: false,
        fallback_url: Some(fallback),
    })
}

// ---------------------------------------------------------------- commands

pub mod commands {
    use super::*;
    use tauri::Manager;

    fn app_info(app: &tauri::AppHandle) -> LocalAppInfo {
        let profile = if cfg!(debug_assertions) { "dev" } else { "release" };
        LocalAppInfo {
            version: app.package_info().version.to_string(),
            build: format!("{profile}-{}", std::env::consts::ARCH),
            identifier: app.config().identifier.clone(),
        }
    }

    fn collect_for_app(
        app: &tauri::AppHandle,
        state: &crate::AppState,
        remote: &Arc<crate::cloud_remote::CloudRemote>,
    ) -> LocalDiagnosticsReport {
        let home = crate::store::root().unwrap_or_else(|_| PathBuf::from("~/.raccoon"));
        let settings = crate::store::settings::load();
        let logs_dir = app
            .path()
            .app_log_dir()
            .unwrap_or_else(|_| home.join("logs"));
        let socket_path = state
            .window_endpoint
            .get()
            .map(|endpoint| endpoint.socket.clone())
            .unwrap_or_else(|| default_control_socket_path(&home));

        let privacy_enabled = crate::data_privacy::enabled();
        let org_id = state.cloud_workspaces.organization_in(None).ok();
        let signed_in = org_id.is_some();
        let recent_closes = org_id
            .as_deref()
            .map(|org| remote.close_log().snapshot_for(org).len())
            .unwrap_or(0);
        let runtime_attached = state.runtime().is_some();
        let runtime_error = if runtime_attached {
            None
        } else {
            let text = state.runtime_error.lock().unwrap().clone();
            (!text.is_empty()).then_some(text)
        };

        let cloud = CloudHealthSnapshot {
            signed_in,
            privacy_enabled,
            recent_closes,
            runtime_attached,
            runtime_error,
        };
        collect_report(
            app_info(app),
            home,
            settings.worktree_dir,
            logs_dir,
            socket_path,
            cloud,
        )
    }

    /// Collect fast local facts and grouped health checks.
    #[tauri::command]
    pub async fn local_diagnostics_report(
        app: tauri::AppHandle,
        state: tauri::State<'_, crate::AppState>,
        remote: tauri::State<'_, Arc<crate::cloud_remote::CloudRemote>>,
    ) -> Result<LocalDiagnosticsReport, String> {
        let app_handle = app.clone();
        let remote = remote.inner().clone();
        // Collect via spawn_blocking; read state handles before moving.
        let home = crate::store::root().unwrap_or_else(|_| PathBuf::from("~/.raccoon"));
        let settings = crate::store::settings::load();
        let logs_dir = app
            .path()
            .app_log_dir()
            .unwrap_or_else(|_| home.join("logs"));
        let socket_path = state
            .window_endpoint
            .get()
            .map(|endpoint| endpoint.socket.clone())
            .unwrap_or_else(|| default_control_socket_path(&home));
        let cloud_workspaces = state.cloud_workspaces.clone();
        let runtime_attached = state.runtime().is_some();
        let runtime_error = if runtime_attached {
            None
        } else {
            let text = state.runtime_error.lock().unwrap().clone();
            (!text.is_empty()).then_some(text)
        };
        let info = app_info(&app_handle);

        tauri::async_runtime::spawn_blocking(move || {
            let privacy_enabled = crate::data_privacy::enabled();
            let org_id = cloud_workspaces.organization_in(None).ok();
            let signed_in = org_id.is_some();
            let recent_closes = org_id
                .as_deref()
                .map(|org| remote.close_log().snapshot_for(org).len())
                .unwrap_or(0);
            let cloud = CloudHealthSnapshot {
                signed_in,
                privacy_enabled,
                recent_closes,
                runtime_attached,
                runtime_error,
            };
            collect_report(info, home, settings.worktree_dir, logs_dir, socket_path, cloud)
        })
        .await
        .map_err(|error| error.to_string())
    }

    /// Return a pretty-printed redacted JSON diagnostics report for copying.
    #[tauri::command]
    pub async fn local_diagnostics_export_json(
        app: tauri::AppHandle,
        state: tauri::State<'_, crate::AppState>,
        remote: tauri::State<'_, Arc<crate::cloud_remote::CloudRemote>>,
    ) -> Result<String, String> {
        let report = local_diagnostics_report(app, state, remote).await?;
        let export = build_redacted_export(&report);
        serde_json::to_string_pretty(&export).map_err(|error| error.to_string())
    }

    /// Save the redacted JSON diagnostics report to a user-chosen file path.
    #[tauri::command]
    pub async fn local_diagnostics_save_export(
        window: tauri::WebviewWindow,
        path: String,
        app: tauri::AppHandle,
        state: tauri::State<'_, crate::AppState>,
        remote: tauri::State<'_, Arc<crate::cloud_remote::CloudRemote>>,
    ) -> Result<(), String> {
        crate::commands::require_main_window(&window)?;
        let mut target = PathBuf::from(&path);
        if !target.is_absolute() {
            return Err("Export path must be absolute.".into());
        }
        if !target
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
        {
            target.as_mut_os_string().push(".json");
        }
        let text = local_diagnostics_export_json(app, state, remote).await?;
        tauri::async_runtime::spawn_blocking(move || -> std::io::Result<()> {
            use std::io::Write as _;
            let mut file = crate::files::open_export_destination(&target)
                .map_err(std::io::Error::other)?;
            file.write_all(text.as_bytes())
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("Could not save diagnostics report: {error}"))
    }

    /// Open the app logs directory in Finder / the OS file manager.
    #[tauri::command]
    pub async fn local_diagnostics_open_logs_folder(
        window: tauri::WebviewWindow,
        app: tauri::AppHandle,
    ) -> Result<String, String> {
        crate::commands::require_main_window(&window)?;
        let dir = app
            .path()
            .app_log_dir()
            .map_err(|error| format!("Could not locate logs folder: {error}"))?;
        let display = dir.display().to_string();
        std::fs::create_dir_all(&dir).map_err(|error| format!("Could not create logs folder: {error}"))?;
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_path(display.clone(), None::<&str>)
            .map_err(|error| format!("Could not open logs folder: {error}"))?;
        Ok(display)
    }

    /// Submit in-app feedback to the configured endpoint, or return a pre-filled
    /// GitHub fallback URL with version info and redacted logs.
    #[tauri::command]
    pub async fn local_diagnostics_send_feedback(
        submission: FeedbackSubmission,
        app: tauri::AppHandle,
        state: tauri::State<'_, crate::AppState>,
        remote: tauri::State<'_, Arc<crate::cloud_remote::CloudRemote>>,
    ) -> Result<FeedbackResult, String> {
        let info = app_info(&app);
        #[cfg(any(debug_assertions, test))]
        let endpoint = std::env::var(FEEDBACK_ENDPOINT_ENV).ok();
        #[cfg(not(any(debug_assertions, test)))]
        let endpoint: Option<String> = None;
        let report = if submission.include_logs {
            Some(collect_for_app(&app, &state, &remote))
        } else {
            None
        };
        tauri::async_runtime::spawn_blocking(move || {
            let os = report
                .as_ref()
                .map(|r| r.os.clone())
                .unwrap_or_else(|| LocalOsInfo {
                    platform: std::env::consts::OS.into(),
                    version: os_version(),
                    arch: std::env::consts::ARCH.into(),
                });
            let redacted_export = report.as_ref().map(build_redacted_export);
            let recent_errors = report.as_ref().map(|r| r.recent_errors.as_slice());
            submit_feedback_inner(
                endpoint.as_deref(),
                &info,
                &os,
                &submission,
                redacted_export.as_ref(),
                recent_errors,
            )
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_agents_reports_not_found_for_missing_binaries_and_version_for_present_ones() {
        let existing = std::path::PathBuf::from(if cfg!(windows) { "cmd.exe" } else { "/bin/echo" });
        let specs = vec![
            AgentProbeSpec {
                id: "claude".into(),
                name: "Claude Code".into(),
                binary: "claude".into(),
                install_hint: "install claude".into(),
                resolved: Some(existing),
                custom: false,
            },
            AgentProbeSpec {
                id: "codex".into(),
                name: "Codex".into(),
                binary: "codex".into(),
                install_hint: "install codex".into(),
                resolved: None,
                custom: false,
            },
        ];
        let results = probe_agents(&specs, Duration::from_secs(1));
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].status, "found");
        assert!(results[0].path.is_some());
        assert!(results[0].version.is_some());
        assert_eq!(results[1].status, "not found");
        assert!(results[1].path.is_none());
        assert!(results[1].version.is_none());
    }

    #[test]
    fn collect_recent_log_errors_keeps_last_50_and_redacts_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let mut content = String::new();
        for i in 0..70 {
            content.push_str(&format!(
                "2026-11-28T10:00:{:02}Z ERROR request #{i} failed with sk-ant-api03-secretvalue1234567890 and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890\n",
                i % 60
            ));
        }
        content.push_str("2026-11-28T10:05:00Z INFO harmless startup line\n");
        std::fs::write(dir.path().join("desktop.log"), content).unwrap();

        let errors = collect_recent_log_errors(dir.path(), MAX_LOG_ERRORS);
        assert_eq!(errors.len(), MAX_LOG_ERRORS);
        assert!(errors[0].message.contains("request #20"));
        assert!(errors[49].message.contains("request #69"));
        for entry in &errors {
            assert!(!entry.message.contains("sk-ant-api03"));
            assert!(!entry.message.contains("eyJhbGci"));
            assert!(!entry.message.contains("signature1234567890"));
            assert!(entry.message.contains(REDACTED));
        }
    }

    #[test]
    fn exported_json_contains_zero_tokens_keys_or_sensitive_env_values() {
        let secret_values = [
            "sk-ant-api03-supersecretkey99887766",
            "ghp_1234567890abcdefghijklmnopqrstuv",
            "lin_api_9876543210zyxwvutsrqponmlk",
            "github_pat_11ABCDEF0123456789_secretpayload",
            "xoxb-1234567890-secret-slack-token",
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
            "my_super_secret_password_999",
            "hook_secret_token_abcdef1234567890",
        ];

        // Safe env allowlist strips all secret env vars even if passed in.
        let env = collect_safe_env_from([
            ("PATH", "/opt/homebrew/bin:/usr/bin"),
            ("SHELL", "/bin/zsh"),
            ("TERM", "xterm-256color"),
            ("LANG", "en_US.UTF-8"),
            ("ANTHROPIC_API_KEY", secret_values[0]),
            ("GITHUB_TOKEN", secret_values[1]),
            ("LINEAR_API_KEY", secret_values[2]),
            ("OPENAI_API_KEY", "sk-proj-abc1234567890xyz"),
            ("TERMINALX_NEXT_TOKEN", secret_values[7]),
            ("RACCOON_HOOK_TOKEN", secret_values[7]),
            ("AWS_SECRET_ACCESS_KEY", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"),
        ]);
        assert_eq!(env.keys().cloned().collect::<Vec<_>>(), vec!["LANG", "PATH", "SHELL", "TERM"]);

        let report = LocalDiagnosticsReport {
            collected_at: 1_790_000_000_000,
            elapsed_ms: 42,
            app: LocalAppInfo {
                version: "0.2.43".into(),
                build: "release-aarch64".into(),
                identifier: "com.terminalx.next".into(),
            },
            os: LocalOsInfo {
                platform: "macos".into(),
                version: "macOS 15.0".into(),
                arch: "aarch64".into(),
            },
            paths: LocalPathsInfo {
                terminalx_home: "/Users/dev/.raccoon".into(),
                worktree_dir: ".worktrees".into(),
                logs_dir: "/Users/dev/Library/Logs/com.terminalx.next".into(),
            },
            control_socket: ControlSocketInfo {
                path: "/Users/dev/.raccoon/run/hooks.sock".into(),
                state: "listening".into(),
                detail: Some(format!("token={}", secret_values[7])),
            },
            agents: vec![AgentDiagnostic {
                id: "claude".into(),
                name: "Claude Code".into(),
                binary: "claude".into(),
                status: "found".into(),
                path: Some("/usr/local/bin/claude".into()),
                version: Some("2.1.0".into()),
                custom_executable: false,
                install_hint: "curl -fsSL https://claude.ai/install.sh | bash".into(),
            }],
            recent_errors: vec![
                LogErrorEntry {
                    source: "desktop.log".into(),
                    level: "error".into(),
                    message: format!(
                        "Failed auth: ANTHROPIC_API_KEY={} https://alice:{}@example.com Authorization: Bearer {} {} {} {}",
                        secret_values[0],
                        secret_values[6],
                        secret_values[5],
                        secret_values[1],
                        secret_values[2],
                        secret_values[3],
                    ),
                },
                LogErrorEntry {
                    source: "runtime.log".into(),
                    level: "warn".into(),
                    message: format!("Slack webhook {} rejected", secret_values[4]),
                },
            ],
            health_checks: vec![],
            environment: env,
        };

        let mut exported = build_redacted_export(&report);
        // Simulate a rogue sensitive env key injected before final redaction pass.
        exported["environment"]["OPENAI_API_KEY"] = json!("sk-proj-leaked1234567890");
        let redacted = redact_json_value(exported);
        let serialized = serde_json::to_string_pretty(&redacted).unwrap();

        for secret in &secret_values {
            assert!(!serialized.contains(secret), "secret leaked in export: {secret}");
        }
        assert!(!serialized.contains("sk-proj-leaked1234567890"));
        assert!(redacted["environment"].get("OPENAI_API_KEY").is_none());
        assert_eq!(redacted["environment"]["SHELL"], "/bin/zsh");
        assert_eq!(redacted["agents"][0]["path"], "/usr/local/bin/claude");
        assert_eq!(redacted["app"]["version"], "0.2.43");
    }

    #[test]
    fn feedback_fallback_url_includes_version_message_and_redacted_logs() {
        let app = LocalAppInfo {
            version: "0.2.43".into(),
            build: "release-aarch64".into(),
            identifier: "com.terminalx.next".into(),
        };
        let os = LocalOsInfo {
            platform: "macos".into(),
            version: "macOS 15.0".into(),
            arch: "aarch64".into(),
        };
        let submission = FeedbackSubmission {
            message: "Tab won't start after sleep".into(),
            include_logs: true,
            attachments: vec![FeedbackAttachment {
                name: "screenshot.png".into(),
                mime_type: "image/png".into(),
                data_base64: "iVBORw0KGgo=".into(),
            }],
        };
        let logs = vec![LogErrorEntry {
            source: "desktop.log".into(),
            level: "error".into(),
            message: "socket error with token ghp_1234567890abcdefghijklmnopqrstuv".into(),
        }];

        let result = submit_feedback_inner(None, &app, &os, &submission, None, Some(&logs)).unwrap();
        assert!(!result.submitted);
        let url = result.fallback_url.expect("fallback url");
        assert!(url.starts_with(FEEDBACK_FALLBACK_BASE_URL));
        assert!(url.contains("0.2.43"));
        assert!(url.contains("Tab"));
        assert!(!url.contains("ghp_1234567890"));
    }

    #[test]
    fn feedback_rejects_empty_message_and_more_than_five_attachments() {
        let app = LocalAppInfo {
            version: "0.2.43".into(),
            build: "dev-aarch64".into(),
            identifier: "com.terminalx.next".into(),
        };
        let os = LocalOsInfo {
            platform: "macos".into(),
            version: "macOS 15.0".into(),
            arch: "aarch64".into(),
        };
        let empty = FeedbackSubmission {
            message: "   ".into(),
            include_logs: false,
            attachments: vec![],
        };
        assert!(submit_feedback_inner(None, &app, &os, &empty, None, None).is_err());

        let too_many = FeedbackSubmission {
            message: "Hello".into(),
            include_logs: false,
            attachments: (0..6)
                .map(|idx| FeedbackAttachment {
                    name: format!("img-{idx}.png"),
                    mime_type: "image/png".into(),
                    data_base64: "AA==".into(),
                })
                .collect(),
        };
        assert!(submit_feedback_inner(None, &app, &os, &too_many, None, None).is_err());
    }
}
