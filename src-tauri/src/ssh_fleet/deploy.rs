//! 1-click versioned `terminalx-serve` auto-deploy over SSH.
//!
//! Features:
//! - Inspects remote OS & CPU architecture (`uname -s` / `uname -m`) and maps to real
//!   `terminalx-serve` release targets (`linux-x64`, `linux-arm64`, `macos-arm64`).
//! - Resolves the newest compatible `runtime-v<ver>-<ts>-<sha7>` prerelease from
//!   `terminalx-ai/terminalx` (or honors an explicit custom URL template override) and
//!   verifies downloaded binaries against `SHA256SUMS` (or an explicit SHA-256).
//! - Installs into versioned `~/.terminalx/bin/terminalx-serve-<version>` under a
//!   noclobber `.install.lock` with `--version` execution check.
//! - Launches `terminalx-serve` with real CLI arguments (`--data-dir`, `--log-file`,
//!   `TERMINALX_MACHINE_HOST_PORT`), verifies the PID stays alive (`kill -0`) AND the
//!   listener answers `/health` (HTTP 200) or `/machine/1` (WebSocket 101) before
//!   reporting `TX_STATUS=READY`.
//! - Tracks `managed` (owned by this desktop `launcher_id`) vs `external` (pre-existing
//!   `systemd` or user-launched daemon) ownership so disconnect never kills an external
//!   daemon and sleep/disconnect keeps active sessions alive.
//! - Supports automatic remote binary download (`curl`/`wget`) OR `NEED_UPLOAD`
//!   air-gapped fallback (streaming a gzipped tarball/binary over SSH stdin or SCP).
//! - Provides OpenSSH deploy, exec & port-forward argument builders (with
//!   `StrictHostKeyChecking=yes`, `ForwardAgent=no`, `ClearAllForwardings=yes` on
//!   deploy/exec, and `IdentitiesOnly=yes` when `-i` is supplied) and loopback
//!   health/WebSocket probes.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use super::host_key::{format_host_key_ssh_error, trust_ssh_host_key, TrustSshHostKeyRequest};

/// Default port `terminalx-serve` listens on when managed over SSH loopback.
pub const DEFAULT_REMOTE_SERVE_PORT: u16 = 6768;

/// GitHub Releases API endpoint for resolving `runtime-v*` prereleases.
pub const DEFAULT_RUNTIME_RELEASES_API_URL: &str =
    "https://api.github.com/repos/terminalx-ai/terminalx/releases?per_page=100";

/// Base URL for downloading `terminalx-serve` runtime release assets and `SHA256SUMS`.
pub const DEFAULT_RUNTIME_DOWNLOAD_BASE_URL: &str =
    "https://github.com/terminalx-ai/terminalx/releases/download";

/// Normalized remote OS/architecture target parsed from `uname -s` and `uname -m`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePlatform {
    pub os: String,
    pub arch: String,
    pub target_triple: String,
}

impl RemotePlatform {
    /// Normalize raw `uname -s` and `uname -m` outputs into a TerminalX runtime release target
    /// (`linux-x64`, `linux-arm64`, `macos-arm64`).
    pub fn from_uname(uname_s: &str, uname_m: &str) -> Result<Self, String> {
        let os = match uname_s.trim().to_ascii_lowercase().as_str() {
            "linux" => "linux",
            "darwin" => "darwin",
            other => return Err(format!("Unsupported remote OS: {other}")),
        };
        let arch = match uname_m.trim().to_ascii_lowercase().as_str() {
            "x86_64" | "amd64" => "x86_64",
            "aarch64" | "arm64" => "aarch64",
            other => return Err(format!("Unsupported remote architecture: {other}")),
        };
        let target_triple = match (os, arch) {
            ("linux", "x86_64") => "linux-x64",
            ("linux", "aarch64") => "linux-arm64",
            ("darwin", "aarch64") => "macos-arm64",
            ("darwin", "x86_64") => {
                return Err(
                    "Unsupported remote platform: macOS Intel (x86_64) has no terminalx-serve runtime; Apple Silicon (arm64) is required"
                        .to_string(),
                );
            }
            _ => unreachable!(),
        };
        Ok(Self {
            os: os.to_string(),
            arch: arch.to_string(),
            target_triple: target_triple.to_string(),
        })
    }

    /// Release asset filename for this platform (e.g. `terminalx-serve-linux-x64`).
    pub fn asset_name(&self) -> String {
        format!("terminalx-serve-{}", self.target_triple)
    }
}

/// Resolved `runtime-v<ver>-<ts>-<sha7>` prerelease from `terminalx-ai/terminalx`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRuntimeRelease {
    pub tag: String,
    pub version: String,
    pub download_url_template: String,
    pub sha256sums_url: String,
}

/// Parse a `runtime-v<semver>-<14-digit-ts>-<7-hex-sha>` tag into `(version, timestamp)`.
pub fn parse_runtime_tag(tag: &str) -> Option<(String, String)> {
    let rest = tag.strip_prefix("runtime-v")?;
    let mut parts = rest.split('-');
    let version = parts.next()?;
    let timestamp = parts.next()?;
    let sha7 = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let version_segments: Vec<&str> = version.split('.').collect();
    if version_segments.len() != 3
        || version_segments
            .iter()
            .any(|seg| seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    if timestamp.len() != 14 || !timestamp.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if sha7.len() != 7 || !sha7.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    Some((version.to_string(), timestamp.to_string()))
}

/// Returns `true` when `template` should trigger automatic `runtime-v*` release resolution:
/// either blank/empty or the legacy broken `terminalx-ai/raccoon/releases/download` template.
pub fn is_auto_resolve_download_template(template: &str) -> bool {
    let trimmed = template.trim();
    trimmed.is_empty() || trimmed.contains("github.com/terminalx-ai/raccoon/releases/download")
}

/// Pick the newest compatible `runtime-v*` prerelease from a GitHub Releases JSON payload.
///
/// If `requested_version` is a specific semver (not empty / `"latest"`) and a published
/// `runtime-v<requested_version>-*` release carries `SHA256SUMS` and the target asset, that
/// matching release is preferred; otherwise the newest published `runtime-v*` release wins.
pub fn select_runtime_release_from_json(
    releases_json: &str,
    requested_version: Option<&str>,
    required_asset: Option<&str>,
) -> Option<ResolvedRuntimeRelease> {
    select_runtime_release_from_json_with_base(
        releases_json,
        requested_version,
        required_asset,
        DEFAULT_RUNTIME_DOWNLOAD_BASE_URL,
    )
}

fn select_runtime_release_from_json_with_base(
    releases_json: &str,
    requested_version: Option<&str>,
    required_asset: Option<&str>,
    download_base_url: &str,
) -> Option<ResolvedRuntimeRelease> {
    let releases: Vec<serde_json::Value> = serde_json::from_str(releases_json).ok()?;
    let desired_version = requested_version
        .map(str::trim)
        .map(|v| v.strip_prefix('v').unwrap_or(v))
        .filter(|v| !v.is_empty() && !v.eq_ignore_ascii_case("latest"));

    #[derive(Debug)]
    struct Candidate {
        exact_version: bool,
        timestamp: String,
        signed: bool,
        tag: String,
        version: String,
    }

    let mut candidates = Vec::new();
    for release in releases {
        if release.get("draft").and_then(serde_json::Value::as_bool) == Some(true) {
            continue;
        }
        let Some(tag) = release.get("tag_name").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some((version, timestamp)) = parse_runtime_tag(tag) else {
            continue;
        };
        let Some(assets) = release.get("assets").and_then(serde_json::Value::as_array) else {
            continue;
        };
        let asset_names: Vec<&str> = assets
            .iter()
            .filter_map(|a| a.get("name").and_then(serde_json::Value::as_str))
            .collect();
        if !asset_names.contains(&"SHA256SUMS") {
            continue;
        }
        let has_binary = match required_asset {
            Some(asset) => asset_names.contains(&asset),
            None => asset_names.iter().any(|name| {
                matches!(
                    *name,
                    "terminalx-serve-linux-x64"
                        | "terminalx-serve-linux-arm64"
                        | "terminalx-serve-macos-arm64"
                )
            }),
        };
        if !has_binary {
            continue;
        }
        let signed = asset_names.contains(&"SHA256SUMS.sig");
        let exact_version = desired_version.is_some_and(|want| want == version);
        candidates.push(Candidate {
            exact_version,
            timestamp,
            signed,
            tag: tag.to_string(),
            version,
        });
    }

    candidates.sort_by(|a, b| {
        b.exact_version
            .cmp(&a.exact_version)
            .then_with(|| b.timestamp.cmp(&a.timestamp))
            .then_with(|| b.signed.cmp(&a.signed))
            .then_with(|| b.tag.cmp(&a.tag))
    });

    let best = candidates.into_iter().next()?;
    let base = download_base_url.trim_end_matches('/');
    Some(ResolvedRuntimeRelease {
        download_url_template: format!("{base}/{}/terminalx-serve-{{target}}", best.tag),
        sha256sums_url: format!("{base}/{}/SHA256SUMS", best.tag),
        tag: best.tag,
        version: best.version,
    })
}

/// Fetch the GitHub Releases feed and select the newest compatible `runtime-v*` prerelease.
pub fn resolve_latest_runtime_release(
    api_url: &str,
    requested_version: Option<&str>,
) -> Result<ResolvedRuntimeRelease, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(8))
        .build();
    let response = agent
        .get(api_url)
        .set("User-Agent", "terminalx-ssh-fleet")
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("Failed querying runtime releases from {api_url}: {e}"))?;

    let mut body = String::new();
    response
        .into_reader()
        .take(4 * 1024 * 1024)
        .read_to_string(&mut body)
        .map_err(|e| format!("Failed reading runtime releases response: {e}"))?;

    select_runtime_release_from_json(&body, requested_version, None)
        .ok_or_else(|| "No compatible runtime-v* release with terminalx-serve assets and SHA256SUMS found".to_string())
}

/// Lifecycle ownership of a remote `terminalx-serve` daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum InstanceOwnership {
    /// Spawned and owned by this desktop client (`launcher_id`); may be stopped on explicit disconnect.
    Managed { launcher_id: String },
    /// Pre-existing `systemd` / user-managed daemon adopted by TerminalX; never stopped by disconnect.
    External,
}

/// Requested ownership policy when deploying.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OwnershipMode {
    /// Adopt a compatible external daemon if already running; otherwise start a managed instance.
    #[default]
    Auto,
    /// Always manage our own instance bound to `launcher_id`.
    Managed,
    /// Only connect to an existing external daemon; never launch one.
    ExternalOnly,
}

/// How the remote binary should be obtained if `~/.terminalx/bin/terminalx-serve-<version>` is absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "strategy")]
pub enum BinaryDeliveryStrategy {
    /// Attempt remote HTTPS download from `download_url_template` (supports `{version}`, `{os}`, `{arch}`, `{target}`),
    /// or automatically resolve the newest compatible `runtime-v*` prerelease when blank,
    /// emitting `TX_STATUS=NEED_UPLOAD` if outbound download fails or is blocked.
    DownloadWithUploadFallback {
        #[serde(default)]
        download_url_template: String,
        #[serde(default)]
        expected_sha256: Option<String>,
    },
    /// Air-gapped host: skip remote download and immediately request local SCP/tarball upload.
    AirGappedUpload,
}

/// Request specification for 1-click remote `terminalx-serve` deployment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployRemoteServeRequest {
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
    /// Version of `terminalx-serve` to deploy (e.g. `0.2.52`, `latest`, or empty for auto).
    #[serde(default)]
    pub version: String,
    /// Unique identifier for the launching desktop instance (guards `managed` stop semantics).
    pub launcher_id: String,
    /// Port on remote loopback for `terminalx-serve`.
    #[serde(default = "default_remote_port")]
    pub remote_port: u16,
    /// Local loopback port for SSH tunnel forwarding (0 selects an ephemeral port -> `None`).
    #[serde(default)]
    pub local_tunnel_port: u16,
    /// Ownership mode (`auto` | `managed` | `externalOnly`).
    #[serde(default)]
    pub ownership_mode: OwnershipMode,
    /// Delivery strategy for installing the versioned binary.
    pub delivery: BinaryDeliveryStrategy,
    /// Optional explicitly approved first-time SSH host key to write to `~/.ssh/known_hosts` (0600)
    /// before connecting with `StrictHostKeyChecking=yes`.
    #[serde(default)]
    pub trust_host_key: Option<TrustSshHostKeyRequest>,
    /// When `true`, generate the plan & shell scripts without spawning `ssh`.
    #[serde(default)]
    pub dry_run: bool,
}

fn default_remote_port() -> u16 {
    DEFAULT_REMOTE_SERVE_PORT
}

/// Structured status reported by the remote bootstrap script.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeployStatus {
    Ready,
    Adopted,
    NeedUpload,
    Planned,
    Error,
}

/// Result of inspecting, deploying, or planning a remote `terminalx-serve` deployment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployRemoteServeResult {
    pub status: DeployStatus,
    pub target: String,
    pub platform: Option<RemotePlatform>,
    pub binary_path: String,
    pub ownership: Option<InstanceOwnership>,
    pub remote_port: u16,
    pub local_tunnel_port: Option<u16>,
    pub remote_pid: Option<u32>,
    pub remote_version: Option<String>,
    pub health_ok: bool,
    pub bootstrap_script: String,
    pub upload_script: String,
    pub ssh_tunnel_args: Vec<String>,
    pub message: String,
}

/// Strip sensitive tokens (`txm2.*`, `deviceToken`, `inviteToken`, `resumeToken`, `access_token`,
/// etc.) from SSH stdout/stderr logs and error messages before logging or returning to callers.
pub fn redact_ssh_output(input: &str) -> String {
    static RULES: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    let rules = RULES.get_or_init(|| {
        vec![
            (
                Regex::new(r"txm2\.[A-Za-z0-9_-]+").expect("valid txm2 regex"),
                "txm2.[REDACTED]",
            ),
            (
                Regex::new(
                    r#"(?i)("(?:deviceToken|device_token|inviteToken|invite_token|resumeToken|resume_token|access_token|accessToken|refresh_token|refreshToken)"\s*:\s*")([^"]*)(")"#,
                )
                .expect("valid json secret regex"),
                "${1}[REDACTED]${3}",
            ),
            (
                Regex::new(
                    r#"(?i)\b(deviceToken|device_token|inviteToken|invite_token|resumeToken|resume_token|access_token|accessToken|refresh_token|refreshToken)(\s*[:=]\s*)([^\s&;,"'\}\]]+)"#,
                )
                .expect("valid kv secret regex"),
                "${1}${2}[REDACTED]",
            ),
        ]
    });

    let mut out = input.to_string();
    for (re, replacement) in rules {
        out = re.replace_all(&out, *replacement).into_owned();
    }
    out
}

/// Strictly validate an SSH target (`alias` or `user@host`): reject empty, leading `-`,
/// whitespace, control characters, or NUL bytes.
pub fn validate_ssh_target(target: &str) -> Result<&str, String> {
    if target.is_empty()
        || target.len() > 256
        || target.starts_with('-')
        || target
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\0')
    {
        return Err(format!("Invalid SSH target: {target:?}"));
    }
    Ok(target)
}

/// Strictly validate a remote port (must be non-zero).
pub fn validate_remote_port(remote_port: u16) -> Result<u16, String> {
    if remote_port == 0 {
        return Err("Remote serve port must be greater than 0".to_string());
    }
    Ok(remote_port)
}

/// Validate an SSH identity file path syntactically (reject leading `-`, whitespace, control
/// characters, and NUL) and return its `~`-expanded path.
pub fn validate_identity_file_syntax(raw: &str) -> Result<String, String> {
    if raw.is_empty()
        || raw.len() > 4096
        || raw.starts_with('-')
        || raw
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\0')
    {
        return Err("Invalid SSH identity file path".to_string());
    }
    Ok(expand_tilde_path(raw))
}

/// Validate an SSH identity file path syntactically AND verify it exists as a regular file.
pub fn validate_identity_file_is_regular_file(raw: &str) -> Result<String, String> {
    let expanded = validate_identity_file_syntax(raw)?;
    let meta = std::fs::metadata(&expanded)
        .map_err(|e| format!("SSH identity file is not accessible ({expanded}): {e}"))?;
    if !meta.is_file() {
        return Err(format!("SSH identity file must be a regular file: {expanded}"));
    }
    Ok(expanded)
}

/// Validate an SSH config path (`-F`) syntactically and return its `~`-expanded path.
pub fn validate_config_path_syntax(raw: &str) -> Result<String, String> {
    if raw.is_empty()
        || raw.len() > 4096
        || raw.starts_with('-')
        || raw
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\0')
    {
        return Err("Invalid SSH config path".to_string());
    }
    Ok(expand_tilde_path(raw))
}

/// Validate an SSH config path (`-F`) syntactically AND verify it exists as a regular file.
pub fn validate_config_path_is_regular_file(raw: &str) -> Result<String, String> {
    let expanded = validate_config_path_syntax(raw)?;
    let meta = std::fs::metadata(&expanded)
        .map_err(|e| format!("SSH config file is not accessible ({expanded}): {e}"))?;
    if !meta.is_file() {
        return Err(format!("SSH config path must be a regular file: {expanded}"));
    }
    Ok(expanded)
}

/// Validate version / launcher identifiers so shell interpolation cannot be abused.
pub fn validate_safe_token(label: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 128 {
        return Err(format!("{label} must be 1..=128 characters"));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err(format!(
            "{label} contains disallowed characters (allowed: A-Z, a-z, 0-9, '.', '-', '_')"
        ));
    }
    Ok(())
}

/// Normalize an optional/blank version string into a validated install token (defaulting to `"latest"`).
pub fn normalize_install_version(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let cleaned = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let token = if cleaned.is_empty() { "latest" } else { cleaned };
    validate_safe_token("version", token)?;
    Ok(token.to_string())
}

/// Expand leading `~` or `~/` using the current user's home directory so `ssh -i ~/.ssh/key`
/// works cleanly without shell globbing.
pub fn expand_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "~" {
        if let Some(home) = dirs::home_dir() {
            return home.to_string_lossy().into_owned();
        }
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    trimmed.to_string()
}

/// POSIX single-quote escaping safe for embedding in `sh -s` scripts.
pub fn sh_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Canonical remote binary path `~/.terminalx/bin/terminalx-serve-<version>`.
pub fn versioned_binary_path(version: &str) -> String {
    format!("$HOME/.terminalx/bin/terminalx-serve-{version}")
}

/// Build the POSIX `sh` bootstrap script that:
/// 1. Inspects remote OS & arch (`uname -s` / `uname -m`) -> `linux-x64` / `linux-arm64` / `macos-arm64`.
/// 2. Checks whether an existing `external` or matching `managed` daemon is already serving
///    (accepting HTTP 200 on `/health` OR WebSocket 101 on `/machine/1`).
/// 3. Checks `~/.terminalx/bin/terminalx-serve-<version>`, downloads under `.install.lock`
///    (from an explicit template, a pre-resolved `runtime-v*` release, or remote GitHub API lookup)
///    with `SHA256SUMS` / explicit SHA-256 verification, or emits `TX_STATUS=NEED_UPLOAD`.
/// 4. Starts detached `terminalx-serve --data-dir ... --log-file ...` (with `TERMINALX_MACHINE_HOST_PORT`),
///    verifies the PID stays alive (`kill -0`) AND the port genuinely answers before printing `TX_STATUS=READY`.
pub fn build_probe_and_deploy_script(req: &DeployRemoteServeRequest) -> Result<String, String> {
    let effective_version = normalize_install_version(&req.version)?;
    let (download_template, expected_sha, airgapped) = match &req.delivery {
        BinaryDeliveryStrategy::DownloadWithUploadFallback {
            download_url_template,
            expected_sha256,
        } => {
            let tpl = if is_auto_resolve_download_template(download_url_template) {
                ""
            } else {
                download_url_template.trim()
            };
            (tpl, expected_sha256.as_deref().unwrap_or(""), false)
        }
        BinaryDeliveryStrategy::AirGappedUpload => ("", "", true),
    };

    build_probe_and_deploy_script_internal(
        &effective_version,
        &req.launcher_id,
        req.remote_port,
        req.ownership_mode,
        download_template,
        "",
        expected_sha,
        airgapped,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_probe_and_deploy_script_internal(
    effective_version: &str,
    launcher_id: &str,
    remote_port: u16,
    ownership_mode: OwnershipMode,
    download_template: &str,
    sha256sums_url: &str,
    expected_sha: &str,
    airgapped: bool,
) -> Result<String, String> {
    validate_safe_token("version", effective_version)?;
    validate_safe_token("launcher_id", launcher_id)?;
    validate_remote_port(remote_port)?;

    let version_q = sh_single_quote(effective_version);
    let launcher_q = sh_single_quote(launcher_id);
    let mode_str = match ownership_mode {
        OwnershipMode::Auto => "auto",
        OwnershipMode::Managed => "managed",
        OwnershipMode::ExternalOnly => "external_only",
    };

    let url_q = sh_single_quote(download_template);
    let sums_url_q = sh_single_quote(sha256sums_url);
    let sha_q = sh_single_quote(expected_sha);
    let api_url_q = sh_single_quote(DEFAULT_RUNTIME_RELEASES_API_URL);
    let base_url_q = sh_single_quote(DEFAULT_RUNTIME_DOWNLOAD_BASE_URL);
    let airgapped_flag = if airgapped { "1" } else { "0" };

    Ok(format!(
        r#"#!/bin/sh
set -eu
umask 077

TX_VERSION={version_q}
TX_LAUNCHER_ID={launcher_q}
TX_REMOTE_PORT={port}
TX_OWNERSHIP_MODE={mode_q}
TX_DOWNLOAD_TEMPLATE={url_q}
TX_SHA256SUMS_URL={sums_url_q}
TX_EXPECTED_SHA256={sha_q}
TX_RELEASES_API_URL={api_url_q}
TX_DOWNLOAD_BASE_URL={base_url_q}
TX_AIRGAPPED={airgapped_flag}

UNAME_S="$(uname -s)"
UNAME_M="$(uname -m)"
printf 'TX_OS=%s\n' "$UNAME_S"
printf 'TX_ARCH=%s\n' "$UNAME_M"

case "$UNAME_S" in
  Linux) NORM_OS="linux" ;;
  Darwin) NORM_OS="darwin" ;;
  *)
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=unsupported_os:%s\n' "$UNAME_S"
    exit 0
    ;;
esac

if [ "$NORM_OS" = "darwin" ] && [ "$UNAME_M" = "x86_64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || printf 0)" = "1" ]; then
  UNAME_M="arm64"
fi

case "$UNAME_M" in
  x86_64|amd64) NORM_ARCH="x86_64" ;;
  aarch64|arm64) NORM_ARCH="aarch64" ;;
  *)
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=unsupported_arch:%s\n' "$UNAME_M"
    exit 0
    ;;
esac

case "$NORM_OS:$NORM_ARCH" in
  linux:x86_64) NORM_TARGET="linux-x64" ;;
  linux:aarch64) NORM_TARGET="linux-arm64" ;;
  darwin:aarch64) NORM_TARGET="macos-arm64" ;;
  *)
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=unsupported_platform:%s-%s\n' "$NORM_OS" "$NORM_ARCH"
    exit 0
    ;;
esac

ASSET_NAME="terminalx-serve-$NORM_TARGET"

BASE_DIR="$HOME/.terminalx"
BIN_DIR="$BASE_DIR/bin"
STATE_DIR="$BASE_DIR/run"
DATA_DIR="$BASE_DIR/data"
LOG_DIR="$BASE_DIR/logs"
BIN_PATH="$BIN_DIR/terminalx-serve-$TX_VERSION"
LOCK_FILE="$BIN_DIR/.install-$TX_VERSION.lock"
PID_FILE="$STATE_DIR/serve-$TX_REMOTE_PORT.pid"
LAUNCHER_FILE="$STATE_DIR/serve-$TX_REMOTE_PORT.launcher"
KIND_FILE="$STATE_DIR/serve-$TX_REMOTE_PORT.kind"
LOG_FILE="$LOG_DIR/serve-$TX_REMOTE_PORT.log"
BOOT_LOG="$STATE_DIR/serve-$TX_REMOTE_PORT.boot.log"

mkdir -p "$BIN_DIR" "$STATE_DIR" "$DATA_DIR" "$LOG_DIR"
chmod 700 "$BASE_DIR" "$DATA_DIR" "$STATE_DIR" "$LOG_DIR" 2>/dev/null || true
printf 'TX_BIN=%s\n' "$BIN_PATH"

probe_local_port() {{
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS --max-time 2 "http://127.0.0.1:$TX_REMOTE_PORT/health" >/dev/null 2>&1; then
      return 0
    fi
    WS_CODE="$(curl --http1.1 -sS --max-time 1 -o /dev/null -w '%{{http_code}}' \
      -H 'Connection: Upgrade' \
      -H 'Upgrade: websocket' \
      -H 'Sec-WebSocket-Version: 13' \
      -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
      "http://127.0.0.1:$TX_REMOTE_PORT/machine/1" 2>/dev/null || true)"
    if [ "$WS_CODE" = "101" ]; then
      return 0
    fi
    return 1
  fi
  if command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "$TX_REMOTE_PORT" >/dev/null 2>&1
    return $?
  fi
  return 1
}}

fetch_url() {{
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 8 --max-time 60 -H 'User-Agent: terminalx-ssh-fleet' "$1" -o "$2"
    return $?
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
    return $?
  fi
  return 1
}}

sha256_file() {{
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{{print $1}}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{{print $1}}'
  fi
}}

resolve_runtime_tag() {{
  LIST_FILE="$1"
  TAG_RE='^runtime-v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*-[0-9]\{{14\}}-[0-9a-f]\{{7\}}$'
  URLS="$(tr ',{{}}[]' '\n\n\n\n\n' <"$LIST_FILE" | sed -n 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  printf '%s\n' "$URLS" \
    | sed -n "s#.*/download/\([^/]*\)/$ASSET_NAME\$#\1#p" \
    | sort -u \
    | while IFS= read -r tag; do
        printf '%s\n' "$tag" | grep -q "$TAG_RE" || continue
        printf '%s\n' "$URLS" | grep -q "/download/$tag/SHA256SUMS$" || continue
        TS="$(printf '%s\n' "$tag" | sed 's/^runtime-v[0-9.]*-\([0-9]*\)-.*/\1/')"
        printf '%s %s\n' "$TS" "$tag"
      done \
    | sort -r \
    | awk 'NR == 1 {{ print $2 }}'
}}

ensure_loopback_settings() {{
  SETTINGS_FILE="$DATA_DIR/settings.json"
  DESIRED_LISTEN="all"
  if "$BIN_PATH" hosting --help 2>&1 </dev/null | grep -q 'loopback'; then
    DESIRED_LISTEN="loopback"
  else
    printf 'TX_WARN=legacy_daemon_no_loopback_fallback_all\n'
  fi
  if [ ! -f "$SETTINGS_FILE" ]; then
    (umask 077 && printf '{{"machines":{{"allowOperating":true,"listen":"%s","allowPublic":false}}}}\n' "$DESIRED_LISTEN" > "$SETTINGS_FILE")
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    (umask 077 && python3 - "$SETTINGS_FILE" "$DESIRED_LISTEN" <<'PY' >/dev/null 2>&1 || true
import json, os, sys
path = sys.argv[1]
desired = sys.argv[2]
try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        data = {{}}
except Exception:
    data = {{}}
machines = data.get("machines")
if not isinstance(machines, dict):
    machines = {{}}
machines["allowOperating"] = True
if desired == "loopback":
    if machines.get("listen") in (None, "", "relay", "all"):
        machines["listen"] = "loopback"
elif machines.get("listen") in (None, "", "relay"):
    machines["listen"] = "all"
machines["allowPublic"] = False
data["machines"] = machines
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
    )
  else
    "$BIN_PATH" hosting --listen "$DESIRED_LISTEN" --data-dir "$DATA_DIR" >/dev/null 2>&1 || true
  fi
}}

# 1. Check whether an external or previously managed instance is already healthy.
if probe_local_port; then
  EXIST_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  EXIST_KIND="$(cat "$KIND_FILE" 2>/dev/null || printf 'external')"
  if [ "$TX_OWNERSHIP_MODE" = "external_only" ] || [ "$TX_OWNERSHIP_MODE" = "auto" ]; then
    printf 'TX_OWNERSHIP=%s\n' "$EXIST_KIND"
    [ -n "$EXIST_PID" ] && printf 'TX_PID=%s\n' "$EXIST_PID"
    printf 'TX_PORT=%s\n' "$TX_REMOTE_PORT"
    printf 'TX_STATUS=ADOPTED\n'
    exit 0
  fi
fi

if [ "$TX_OWNERSHIP_MODE" = "external_only" ]; then
  printf 'TX_STATUS=ERROR\nTX_MESSAGE=external_daemon_not_running\n'
  exit 0
fi

# 2. Ensure versioned binary exists under noclobber .install.lock.
if [ ! -x "$BIN_PATH" ]; then
  if [ "$TX_AIRGAPPED" = "1" ]; then
    printf 'TX_STATUS=NEED_UPLOAD\nTX_TARGET=%s\n' "$NORM_TARGET"
    exit 0
  fi

  if ( set -o noclobber; echo "$$" > "$LOCK_FILE" ) 2>/dev/null; then
    trap 'rm -f "$LOCK_FILE" "$BIN_PATH.tmp.$$" "$BIN_PATH.sums.$$" "$BIN_PATH.releases.$$"' EXIT

    DL_URL=""
    SUMS_URL="$TX_SHA256SUMS_URL"
    if [ -n "$TX_DOWNLOAD_TEMPLATE" ]; then
      DL_URL="$(printf '%s' "$TX_DOWNLOAD_TEMPLATE" \
        | sed "s|{{version}}|$TX_VERSION|g; s|{{os}}|$NORM_OS|g; s|{{arch}}|$NORM_ARCH|g; s|{{target}}|$NORM_TARGET|g")"
    else
      if fetch_url "$TX_RELEASES_API_URL" "$BIN_PATH.releases.$$"; then
        RESOLVED_TAG="$(resolve_runtime_tag "$BIN_PATH.releases.$$" || true)"
        if [ -n "$RESOLVED_TAG" ]; then
          DL_URL="$TX_DOWNLOAD_BASE_URL/$RESOLVED_TAG/$ASSET_NAME"
          SUMS_URL="$TX_DOWNLOAD_BASE_URL/$RESOLVED_TAG/SHA256SUMS"
        fi
      fi
    fi

    if [ -z "$DL_URL" ]; then
      printf 'TX_STATUS=NEED_UPLOAD\nTX_TARGET=%s\nTX_MESSAGE=download_failed\n' "$NORM_TARGET"
      exit 0
    fi

    if ! fetch_url "$DL_URL" "$BIN_PATH.tmp.$$"; then
      rm -f "$BIN_PATH.tmp.$$"
      printf 'TX_STATUS=NEED_UPLOAD\nTX_TARGET=%s\nTX_MESSAGE=download_failed\n' "$NORM_TARGET"
      exit 0
    fi

    EXPECTED_SHA="$TX_EXPECTED_SHA256"
    if [ -z "$EXPECTED_SHA" ] && [ -n "$SUMS_URL" ]; then
      if ! fetch_url "$SUMS_URL" "$BIN_PATH.sums.$$"; then
        rm -f "$BIN_PATH.tmp.$$" "$BIN_PATH.sums.$$"
        printf 'TX_STATUS=NEED_UPLOAD\nTX_TARGET=%s\nTX_MESSAGE=sha256sums_download_failed\n' "$NORM_TARGET"
        exit 0
      fi
      EXPECTED_SHA="$(awk -v name="$ASSET_NAME" '($2 == name || $2 == "*" name) && $1 ~ /^[0-9a-f]+$/ && length($1) == 64 {{ print $1; exit }}' "$BIN_PATH.sums.$$")"
      if [ -z "$EXPECTED_SHA" ]; then
        rm -f "$BIN_PATH.tmp.$$" "$BIN_PATH.sums.$$"
        printf 'TX_STATUS=ERROR\nTX_MESSAGE=sha256sums_missing_entry\n'
        exit 0
      fi
    fi

    if [ -n "$EXPECTED_SHA" ]; then
      ACTUAL_SHA="$(sha256_file "$BIN_PATH.tmp.$$" || true)"
      if [ -n "$ACTUAL_SHA" ] && [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
        rm -f "$BIN_PATH.tmp.$$" "$BIN_PATH.sums.$$"
        printf 'TX_STATUS=ERROR\nTX_MESSAGE=sha256_mismatch\n'
        exit 0
      fi
    fi

    chmod 755 "$BIN_PATH.tmp.$$"
    mv "$BIN_PATH.tmp.$$" "$BIN_PATH"
    rm -f "$LOCK_FILE" "$BIN_PATH.sums.$$" "$BIN_PATH.releases.$$"
    trap - EXIT
  else
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=install_lock_busy\n'
    exit 0
  fi
fi

# 3. Verify version, ensure loopback hosting config, and launch detached managed instance.
if ! ACTUAL_VER="$("$BIN_PATH" --version 2>&1 </dev/null | head -n 1)"; then
  ERR_VER="$(printf '%s' "$ACTUAL_VER" | tr '\n' ' ' | sed 's/  */ /g' | cut -c 1-200)"
  printf 'TX_STATUS=ERROR\nTX_MESSAGE=binary_exec_failed:%s\n' "${{ERR_VER:-exec_failed}}"
  exit 0
fi
printf 'TX_VERSION=%s\n' "$ACTUAL_VER"

ensure_loopback_settings

: > "$BOOT_LOG"
TERMINALX_MACHINE_HOST_PORT="$TX_REMOTE_PORT" \
  nohup "$BIN_PATH" --data-dir "$DATA_DIR" --log-file "$LOG_FILE" \
  >"$BOOT_LOG" 2>&1 </dev/null &
NEW_PID="$!"

READY_OK=0
WAIT_ATTEMPTS=0
while [ "$WAIT_ATTEMPTS" -lt 30 ]; do
  if ! kill -0 "$NEW_PID" 2>/dev/null; then
    ERR_TAIL="$(tail -n 5 "$BOOT_LOG" "$LOG_FILE" 2>/dev/null | tr '\n' ' ' | sed 's/  */ /g' | cut -c 1-240 || true)"
    rm -f "$PID_FILE" "$LAUNCHER_FILE" "$KIND_FILE"
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=serve_exited:%s\n' "${{ERR_TAIL:-process_exited_early}}"
    exit 0
  fi
  if probe_local_port; then
    READY_OK=1
    break
  fi
  WAIT_ATTEMPTS=$((WAIT_ATTEMPTS + 1))
  sleep 0.2 2>/dev/null || sleep 1
done

if [ "$READY_OK" != "1" ]; then
  ERR_TAIL="$(tail -n 5 "$BOOT_LOG" "$LOG_FILE" 2>/dev/null | tr '\n' ' ' | sed 's/  */ /g' | cut -c 1-240 || true)"
  if ! kill -0 "$NEW_PID" 2>/dev/null; then
    rm -f "$PID_FILE" "$LAUNCHER_FILE" "$KIND_FILE"
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=serve_exited:%s\n' "${{ERR_TAIL:-process_exited_early}}"
    exit 0
  fi
  printf 'TX_STATUS=ERROR\nTX_MESSAGE=serve_not_listening_on_%s:%s\n' "$TX_REMOTE_PORT" "${{ERR_TAIL:-listener_timeout}}"
  exit 0
fi

printf '%s\n' "$NEW_PID" > "$PID_FILE"
printf '%s\n' "$TX_LAUNCHER_ID" > "$LAUNCHER_FILE"
printf 'managed\n' > "$KIND_FILE"

printf 'TX_OWNERSHIP=managed\n'
printf 'TX_PID=%s\n' "$NEW_PID"
printf 'TX_PORT=%s\n' "$TX_REMOTE_PORT"
printf 'TX_STATUS=READY\n'
"#,
        port = remote_port,
        mode_q = sh_single_quote(mode_str),
    ))
}

/// Build the air-gapped upload receiver script executed over SSH stdin when
/// `TX_STATUS=NEED_UPLOAD` is reported. The desktop client streams a `.tar.gz`
/// containing `terminalx-serve` (or raw gzipped binary) directly to stdin — no
/// outbound network access on the remote VM is required.
pub fn build_upload_install_script(
    version: &str,
    expected_sha256: Option<&str>,
) -> Result<String, String> {
    let effective_version = normalize_install_version(version)?;
    let version_q = sh_single_quote(&effective_version);
    let sha_q = sh_single_quote(expected_sha256.unwrap_or(""));

    Ok(format!(
        r#"#!/bin/sh
set -eu
umask 077
TX_VERSION={version_q}
TX_EXPECTED_SHA256={sha_q}
BIN_DIR="$HOME/.terminalx/bin"
BIN_PATH="$BIN_DIR/terminalx-serve-$TX_VERSION"
mkdir -p "$BIN_DIR"
TMP_DIR="$(mktemp -d "$BIN_DIR/.upload-XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

cat > "$TMP_DIR/payload.tar.gz"
tar -xzf "$TMP_DIR/payload.tar.gz" -C "$TMP_DIR"

EXTRACTED="$(find "$TMP_DIR" -maxdepth 2 -type f -name 'terminalx-serve*' | head -n 1)"
if [ -z "$EXTRACTED" ]; then
  printf 'TX_STATUS=ERROR\nTX_MESSAGE=missing_binary_in_tarball\n'
  exit 1
fi

if [ -n "$TX_EXPECTED_SHA256" ]; then
  ACTUAL_SHA=""
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_SHA="$(sha256sum "$EXTRACTED" | awk '{{print $1}}')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL_SHA="$(shasum -a 256 "$EXTRACTED" | awk '{{print $1}}')"
  fi
  if [ -n "$ACTUAL_SHA" ] && [ "$ACTUAL_SHA" != "$TX_EXPECTED_SHA256" ]; then
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=upload_sha256_mismatch\n'
    exit 1
  fi
fi

chmod 755 "$EXTRACTED"
mv "$EXTRACTED" "$BIN_PATH"
printf 'TX_BIN=%s\nTX_STATUS=UPLOADED\n' "$BIN_PATH"
"#
    ))
}

/// Build the disconnect script that stops a `managed` instance ONLY if its recorded
/// `LAUNCHER_ID` matches ours, and NEVER touches an `external` (`systemd`/pre-existing) daemon.
pub fn build_disconnect_script(remote_port: u16, launcher_id: &str) -> Result<String, String> {
    validate_safe_token("launcher_id", launcher_id)?;
    let launcher_q = sh_single_quote(launcher_id);
    Ok(format!(
        r#"#!/bin/sh
set -eu
TX_LAUNCHER_ID={launcher_q}
STATE_DIR="$HOME/.terminalx/run"
PID_FILE="$STATE_DIR/serve-{remote_port}.pid"
LAUNCHER_FILE="$STATE_DIR/serve-{remote_port}.launcher"
KIND_FILE="$STATE_DIR/serve-{remote_port}.kind"

KIND="$(cat "$KIND_FILE" 2>/dev/null || printf 'external')"
if [ "$KIND" != "managed" ]; then
  printf 'TX_DISCONNECT=SKIPPED_EXTERNAL\n'
  exit 0
fi

RECORDED_LAUNCHER="$(cat "$LAUNCHER_FILE" 2>/dev/null || true)"
if [ "$RECORDED_LAUNCHER" != "$TX_LAUNCHER_ID" ]; then
  printf 'TX_DISCONNECT=SKIPPED_OTHER_LAUNCHER\n'
  exit 0
fi

PID="$(cat "$PID_FILE" 2>/dev/null || true)"
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
  kill -TERM "$PID" 2>/dev/null || true
fi
rm -f "$PID_FILE" "$LAUNCHER_FILE" "$KIND_FILE"
printf 'TX_DISCONNECT=STOPPED\n'
"#
    ))
}

/// Build hardened OpenSSH command execution arguments (`ssh -T ... -- <target> <remote_command>`).
/// Enforces `StrictHostKeyChecking=yes`, `ForwardAgent=no`, and `ClearAllForwardings=yes`.
pub fn build_ssh_exec_args(
    target: &str,
    ssh_port: Option<u16>,
    identity_file: Option<&str>,
    config_path: Option<&str>,
    remote_command: &str,
) -> Result<Vec<String>, String> {
    let target = validate_ssh_target(target)?;
    if let Some(port) = ssh_port {
        if port == 0 {
            return Err("SSH port must be greater than 0".to_string());
        }
    }
    let mut args = vec![
        "-T".to_string(),
        "-o".to_string(),
        "ConnectTimeout=10".to_string(),
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=yes".to_string(),
        "-o".to_string(),
        "ForwardAgent=no".to_string(),
        "-o".to_string(),
        "ClearAllForwardings=yes".to_string(),
    ];
    if let Some(cfg) = config_path.filter(|c| !c.is_empty()) {
        args.push("-F".to_string());
        args.push(validate_config_path_syntax(cfg)?);
    }
    if let Some(port) = ssh_port {
        args.push("-p".to_string());
        args.push(port.to_string());
    }
    if let Some(key) = identity_file.filter(|k| !k.is_empty()) {
        args.push("-i".to_string());
        args.push(validate_identity_file_syntax(key)?);
        args.push("-o".to_string());
        args.push("IdentitiesOnly=yes".to_string());
    }
    args.push("--".to_string());
    args.push(target.to_string());
    args.push(remote_command.to_string());
    Ok(args)
}

/// Build OpenSSH bootstrap execution arguments (`ssh -T ... -- <target> "sh -s"`).
pub fn build_ssh_deploy_args(
    target: &str,
    ssh_port: Option<u16>,
    identity_file: Option<&str>,
) -> Result<Vec<String>, String> {
    build_ssh_exec_args(target, ssh_port, identity_file, None, "sh -s")
}

/// Build OpenSSH bootstrap execution arguments with an optional `-F <config_path>`.
pub fn build_ssh_deploy_args_with_config(
    target: &str,
    ssh_port: Option<u16>,
    identity_file: Option<&str>,
    config_path: Option<&str>,
) -> Result<Vec<String>, String> {
    build_ssh_exec_args(target, ssh_port, identity_file, config_path, "sh -s")
}

/// Build OpenSSH local port-forwarding arguments (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote> ...`).
pub fn build_ssh_tunnel_args(
    target: &str,
    ssh_port: Option<u16>,
    identity_file: Option<&str>,
    local_port: u16,
    remote_port: u16,
) -> Result<Vec<String>, String> {
    build_ssh_tunnel_args_with_config(target, ssh_port, identity_file, None, local_port, remote_port)
}

/// Build hardened OpenSSH local port-forwarding arguments with an optional `-F <config_path>`.
/// Enforces `StrictHostKeyChecking=yes` and `ForwardAgent=no`.
pub fn build_ssh_tunnel_args_with_config(
    target: &str,
    ssh_port: Option<u16>,
    identity_file: Option<&str>,
    config_path: Option<&str>,
    local_port: u16,
    remote_port: u16,
) -> Result<Vec<String>, String> {
    let target = validate_ssh_target(target)?;
    validate_remote_port(remote_port)?;
    if let Some(port) = ssh_port {
        if port == 0 {
            return Err("SSH port must be greater than 0".to_string());
        }
    }
    let mut args = vec![
        "-N".to_string(),
        "-T".to_string(),
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=10".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=yes".to_string(),
        "-o".to_string(),
        "ForwardAgent=no".to_string(),
        "-o".to_string(),
        "ExitOnForwardFailure=yes".to_string(),
        "-o".to_string(),
        "ServerAliveInterval=15".to_string(),
        "-o".to_string(),
        "ServerAliveCountMax=3".to_string(),
        "-L".to_string(),
        format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"),
    ];
    if let Some(cfg) = config_path.filter(|c| !c.is_empty()) {
        args.push("-F".to_string());
        args.push(validate_config_path_syntax(cfg)?);
    }
    if let Some(port) = ssh_port {
        args.push("-p".to_string());
        args.push(port.to_string());
    }
    if let Some(key) = identity_file.filter(|k| !k.is_empty()) {
        args.push("-i".to_string());
        args.push(validate_identity_file_syntax(key)?);
        args.push("-o".to_string());
        args.push("IdentitiesOnly=yes".to_string());
    }
    args.push("--".to_string());
    args.push(target.to_string());
    Ok(args)
}

/// Parsed structured output emitted by the remote bootstrap script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDeployOutput {
    pub os: Option<String>,
    pub arch: Option<String>,
    pub status: DeployStatus,
    pub ownership: Option<InstanceOwnership>,
    pub remote_port: Option<u16>,
    pub remote_pid: Option<u32>,
    pub remote_version: Option<String>,
    pub binary_path: Option<String>,
    pub message: Option<String>,
    pub warning: Option<String>,
}

/// Parse `KEY=VALUE` lines produced by [`build_probe_and_deploy_script`].
pub fn parse_deploy_output(stdout: &str, launcher_id: &str) -> ParsedDeployOutput {
    let mut os = None;
    let mut arch = None;
    let mut status = DeployStatus::Error;
    let mut ownership_raw = None;
    let mut remote_port = None;
    let mut remote_pid = None;
    let mut remote_version = None;
    let mut binary_path = None;
    let mut message = None;
    let mut warning = None;

    for line in stdout.lines() {
        let Some((key, val)) = line.trim().split_once('=') else {
            continue;
        };
        match key {
            "TX_OS" => os = Some(val.to_string()),
            "TX_ARCH" => arch = Some(val.to_string()),
            "TX_BIN" => binary_path = Some(val.to_string()),
            "TX_OWNERSHIP" => ownership_raw = Some(val.to_string()),
            "TX_PORT" => remote_port = val.parse::<u16>().ok(),
            "TX_PID" => remote_pid = val.parse::<u32>().ok(),
            "TX_VERSION" => remote_version = Some(val.to_string()),
            "TX_MESSAGE" => message = Some(redact_ssh_output(val)),
            "TX_WARN" => warning = Some(redact_ssh_output(val)),
            "TX_STATUS" => {
                status = match val {
                    "READY" => DeployStatus::Ready,
                    "ADOPTED" => DeployStatus::Adopted,
                    "NEED_UPLOAD" => DeployStatus::NeedUpload,
                    _ => DeployStatus::Error,
                };
            }
            _ => {}
        }
    }

    let ownership = match ownership_raw.as_deref() {
        Some("managed") => Some(InstanceOwnership::Managed {
            launcher_id: launcher_id.to_string(),
        }),
        Some("external") => Some(InstanceOwnership::External),
        _ => None,
    };

    ParsedDeployOutput {
        os,
        arch,
        status,
        ownership,
        remote_port,
        remote_pid,
        remote_version,
        binary_path,
        message,
        warning,
    }
}

/// Result of a loopback HTTP `/health` or WebSocket `/machine/1` probe over an SSH tunnel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelHealthProbe {
    pub ok: bool,
    pub status_code: Option<u16>,
    pub version: Option<String>,
    pub latency_ms: u64,
}

fn parse_http_status_code(text: &str) -> Option<u16> {
    text.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
}

fn probe_http_once(
    addr: SocketAddr,
    timeout: Duration,
    raw_request: &str,
) -> Option<(Option<u16>, String)> {
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    if stream.write_all(raw_request.as_bytes()).is_err() {
        return None;
    }
    let mut buf = [0u8; 4096];
    let n = stream.read(&mut buf).unwrap_or(0);
    if n == 0 {
        return Some((None, String::new()));
    }
    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
    let status_code = parse_http_status_code(&text);
    Some((status_code, text))
}

/// Probe `127.0.0.1:<local_port>` (for example over an active SSH tunnel), accepting either:
/// 1. Plain HTTP `200 OK` on `GET /health` (new `terminalx-serve` builds), OR
/// 2. WebSocket `101 Switching Protocols` handshake on `GET /machine/1` (existing `runtime-v0.2.46`
///    and newer builds).
pub fn probe_health_over_loopback(local_port: u16, timeout: Duration) -> TunnelHealthProbe {
    let start = Instant::now();
    let addr = SocketAddr::from(([127, 0, 0, 1], local_port));

    let health_req = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{local_port}\r\nConnection: close\r\n\r\n"
    );
    let Some((health_status, health_text)) = probe_http_once(addr, timeout, &health_req) else {
        return TunnelHealthProbe {
            ok: false,
            status_code: None,
            version: None,
            latency_ms: start.elapsed().as_millis() as u64,
        };
    };

    if matches!(health_status, Some(200..=299)) {
        let version = health_text
            .split_once("\r\n\r\n")
            .and_then(|(_, body)| serde_json::from_str::<serde_json::Value>(body.trim()).ok())
            .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(String::from));
        return TunnelHealthProbe {
            ok: true,
            status_code: health_status,
            version,
            latency_ms: start.elapsed().as_millis() as u64,
        };
    }

    // Fallback for already-published `runtime-v0.2.46` builds that only serve WebSocket on `/machine/1`.
    // Give the fallback its own full `timeout` so a slow WAN `/health` close cannot starve `/machine/1`.
    let ws_req = format!(
        "GET /machine/1 HTTP/1.1\r\nHost: 127.0.0.1:{local_port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    let ws_status = probe_http_once(addr, timeout, &ws_req).and_then(|(code, _)| code);
    let latency_ms = start.elapsed().as_millis() as u64;

    if ws_status == Some(101) {
        return TunnelHealthProbe {
            ok: true,
            status_code: Some(101),
            version: None,
            latency_ms,
        };
    }

    TunnelHealthProbe {
        ok: false,
        status_code: ws_status.or(health_status),
        version: None,
        latency_ms,
    }
}

/// Plan or execute 1-click remote `terminalx-serve` deployment over OpenSSH.
pub fn deploy_remote_serve(
    req: &DeployRemoteServeRequest,
) -> Result<DeployRemoteServeResult, String> {
    validate_ssh_target(&req.target)?;
    validate_remote_port(req.remote_port)?;
    let mut effective_version = normalize_install_version(&req.version)?;
    let mut resolved_template = String::new();
    let mut resolved_sums_url = String::new();

    if !req.dry_run {
        if let Some(key) = req.identity_file.as_deref().filter(|k| !k.is_empty()) {
            validate_identity_file_is_regular_file(key)?;
        }
        if let Some(cfg) = req.config_path.as_deref().filter(|c| !c.is_empty()) {
            validate_config_path_is_regular_file(cfg)?;
        }
        if let Some(trust) = &req.trust_host_key {
            trust_ssh_host_key(trust)?;
        }
    }

    let (expected_sha, airgapped) = match &req.delivery {
        BinaryDeliveryStrategy::DownloadWithUploadFallback {
            download_url_template,
            expected_sha256,
        } => {
            if is_auto_resolve_download_template(download_url_template) {
                if !req.dry_run {
                    if let Ok(resolved) = resolve_latest_runtime_release(
                        DEFAULT_RUNTIME_RELEASES_API_URL,
                        Some(&effective_version),
                    ) {
                        effective_version = resolved.version;
                        resolved_template = resolved.download_url_template;
                        resolved_sums_url = resolved.sha256sums_url;
                    }
                }
            } else {
                resolved_template = download_url_template.trim().to_string();
            }
            (expected_sha256.as_deref(), false)
        }
        BinaryDeliveryStrategy::AirGappedUpload => (None, true),
    };

    let bootstrap_script = build_probe_and_deploy_script_internal(
        &effective_version,
        &req.launcher_id,
        req.remote_port,
        req.ownership_mode,
        &resolved_template,
        &resolved_sums_url,
        expected_sha.unwrap_or(""),
        airgapped,
    )?;
    let upload_script = build_upload_install_script(&effective_version, expected_sha)?;
    let reported_local_tunnel_port = if req.local_tunnel_port == 0 {
        None
    } else {
        Some(req.local_tunnel_port)
    };
    let ssh_tunnel_args = build_ssh_tunnel_args_with_config(
        &req.target,
        req.ssh_port,
        req.identity_file.as_deref(),
        req.config_path.as_deref(),
        req.local_tunnel_port,
        req.remote_port,
    )?;

    if req.dry_run {
        return Ok(DeployRemoteServeResult {
            status: DeployStatus::Planned,
            target: req.target.clone(),
            platform: None,
            binary_path: versioned_binary_path(&effective_version),
            ownership: match req.ownership_mode {
                OwnershipMode::ExternalOnly => Some(InstanceOwnership::External),
                OwnershipMode::Auto | OwnershipMode::Managed => {
                    Some(InstanceOwnership::Managed {
                        launcher_id: req.launcher_id.clone(),
                    })
                }
            },
            remote_port: req.remote_port,
            local_tunnel_port: reported_local_tunnel_port,
            remote_pid: None,
            remote_version: Some(effective_version),
            health_ok: false,
            bootstrap_script,
            upload_script,
            ssh_tunnel_args,
            message: "Dry-run deployment plan generated".to_string(),
        });
    }

    let ssh_args = build_ssh_deploy_args_with_config(
        &req.target,
        req.ssh_port,
        req.identity_file.as_deref(),
        req.config_path.as_deref(),
    )?;
    let mut cmd = Command::new("ssh");
    cmd.args(&ssh_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed spawning ssh for {}: {e}", req.target))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(bootstrap_script.as_bytes())
            .map_err(|e| format!("Failed streaming bootstrap script over SSH stdin: {e}"))?;
    }

    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed waiting for ssh deploy: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr_raw = String::from_utf8_lossy(&output.stderr);
    let stderr = redact_ssh_output(stderr_raw.trim());

    if !output.status.success() {
        if let Some(host_key_err) = format_host_key_ssh_error(
            &stderr,
            &req.target,
            req.ssh_port,
            req.config_path.as_deref(),
        ) {
            return Err(host_key_err);
        }
    }

    let parsed = parse_deploy_output(&stdout, &req.launcher_id);
    if let Some(warn) = &parsed.warning {
        log::warn!("ssh_fleet deploy warning for {}: {warn}", req.target);
    }
    let platform = match (parsed.os.as_deref(), parsed.arch.as_deref()) {
        (Some(os), Some(arch)) => RemotePlatform::from_uname(os, arch).ok(),
        _ => None,
    };

    let health_ok = matches!(parsed.status, DeployStatus::Ready | DeployStatus::Adopted);
    let message = parsed.message.unwrap_or_else(|| {
        if output.status.success() {
            if let Some(warn) = &parsed.warning {
                format!(
                    "Deployment finished with status {:?} (warning: {warn})",
                    parsed.status
                )
            } else {
                format!("Deployment finished with status {:?}", parsed.status)
            }
        } else {
            redact_ssh_output(&format!(
                "SSH deploy exited with {}: {}",
                output.status, stderr
            ))
        }
    });

    Ok(DeployRemoteServeResult {
        status: parsed.status,
        target: req.target.clone(),
        platform,
        binary_path: parsed
            .binary_path
            .unwrap_or_else(|| versioned_binary_path(&effective_version)),
        ownership: parsed.ownership,
        remote_port: parsed.remote_port.unwrap_or(req.remote_port),
        local_tunnel_port: reported_local_tunnel_port,
        remote_pid: parsed.remote_pid,
        remote_version: parsed.remote_version,
        health_ok,
        bootstrap_script,
        upload_script,
        ssh_tunnel_args,
        message,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn sample_request(
        delivery: BinaryDeliveryStrategy,
        mode: OwnershipMode,
    ) -> DeployRemoteServeRequest {
        DeployRemoteServeRequest {
            target: "gpu-a100".into(),
            ssh_port: Some(2222),
            identity_file: Some("/Users/dev/.ssh/id_gpu".into()),
            config_path: None,
            version: "0.2.52".into(),
            launcher_id: "desktop-mac-01".into(),
            remote_port: 6768,
            local_tunnel_port: 16768,
            ownership_mode: mode,
            delivery,
            trust_host_key: None,
            dry_run: true,
        }
    }

    #[test]
    fn normalizes_remote_platform_to_real_runtime_asset_targets() {
        let p = RemotePlatform::from_uname("Linux\n", "x86_64\n").unwrap();
        assert_eq!(p.target_triple, "linux-x64");
        assert_eq!(p.asset_name(), "terminalx-serve-linux-x64");

        let p2 = RemotePlatform::from_uname("Linux", "aarch64").unwrap();
        assert_eq!(p2.target_triple, "linux-arm64");
        assert_eq!(p2.asset_name(), "terminalx-serve-linux-arm64");

        let p3 = RemotePlatform::from_uname("Darwin", "arm64").unwrap();
        assert_eq!(p3.target_triple, "macos-arm64");
        assert_eq!(p3.asset_name(), "terminalx-serve-macos-arm64");

        assert!(RemotePlatform::from_uname("Darwin", "x86_64").is_err());
        assert!(RemotePlatform::from_uname("FreeBSD", "x86_64").is_err());
    }

    #[test]
    fn resolves_newest_runtime_prerelease_from_github_json() {
        let releases_json = r#"[
            {
                "tag_name": "v0.2.52",
                "draft": false,
                "assets": [
                    { "name": "TerminalX_0.2.52_aarch64.dmg" }
                ]
            },
            {
                "tag_name": "runtime-v0.2.45-20261130130700-80f05fb",
                "draft": false,
                "assets": [
                    { "name": "SHA256SUMS" },
                    { "name": "terminalx-serve-linux-x64" },
                    { "name": "terminalx-serve-linux-arm64" },
                    { "name": "terminalx-serve-macos-arm64" }
                ]
            },
            {
                "tag_name": "runtime-v0.2.46-20261203162021-b77ff37",
                "draft": false,
                "assets": [
                    { "name": "SHA256SUMS" },
                    { "name": "terminalx-serve-linux-x64" },
                    { "name": "terminalx-serve-linux-arm64" },
                    { "name": "terminalx-serve-macos-arm64" }
                ]
            },
            {
                "tag_name": "runtime-v0.2.52-20261205190000-abcdef1",
                "draft": true,
                "assets": [
                    { "name": "SHA256SUMS" },
                    { "name": "terminalx-serve-linux-x64" }
                ]
            }
        ]"#;

        // Desktop 0.2.52 falls back cleanly to newest published runtime-v0.2.46 when 0.2.52 is still draft.
        let resolved =
            select_runtime_release_from_json(releases_json, Some("0.2.52"), Some("terminalx-serve-linux-x64"))
                .expect("should resolve newest published runtime");
        assert_eq!(resolved.tag, "runtime-v0.2.46-20261203162021-b77ff37");
        assert_eq!(resolved.version, "0.2.46");
        assert_eq!(
            resolved.download_url_template,
            "https://github.com/terminalx-ai/terminalx/releases/download/runtime-v0.2.46-20261203162021-b77ff37/terminalx-serve-{target}"
        );
        assert_eq!(
            resolved.sha256sums_url,
            "https://github.com/terminalx-ai/terminalx/releases/download/runtime-v0.2.46-20261203162021-b77ff37/SHA256SUMS"
        );

        // Requesting an explicit published version prefers that exact version.
        let pinned = select_runtime_release_from_json(releases_json, Some("0.2.45"), None)
            .expect("should prefer matching version");
        assert_eq!(pinned.tag, "runtime-v0.2.45-20261130130700-80f05fb");
        assert_eq!(pinned.version, "0.2.45");

        // Legacy raccoon URL and empty URL both trigger auto-resolution.
        assert!(is_auto_resolve_download_template(""));
        assert!(is_auto_resolve_download_template(
            "https://github.com/terminalx-ai/raccoon/releases/download/v{version}/terminalx-serve-{target}"
        ));
        assert!(!is_auto_resolve_download_template(
            "https://mirror.internal/releases/{version}/terminalx-serve-{target}"
        ));
    }

    #[test]
    fn generates_real_launch_and_liveness_checks_without_broken_listen_flag() {
        let req = sample_request(
            BinaryDeliveryStrategy::DownloadWithUploadFallback {
                download_url_template: String::new(),
                expected_sha256: None,
            },
            OwnershipMode::Auto,
        );
        let script = build_probe_and_deploy_script(&req).unwrap();

        // Must map to real runtime targets and NOT old musl/darwin triples.
        assert!(script.contains("NORM_TARGET=\"linux-x64\""));
        assert!(script.contains("NORM_TARGET=\"linux-arm64\""));
        assert!(script.contains("NORM_TARGET=\"macos-arm64\""));
        assert!(!script.contains("unknown-linux-musl"));

        // Must NOT invoke broken `--listen 127.0.0.1:...` top-level flag.
        assert!(!script.contains("\"$BIN_PATH\" --listen"));
        assert!(script.contains("TERMINALX_MACHINE_HOST_PORT=\"$TX_REMOTE_PORT\""));
        assert!(script.contains("\"$BIN_PATH\" --data-dir \"$DATA_DIR\" --log-file \"$LOG_FILE\""));

        // Must verify PID stays alive and probe accepts both /health and WebSocket /machine/1.
        assert!(script.contains("kill -0 \"$NEW_PID\""));
        assert!(script.contains("serve_exited:"));
        assert!(script.contains("serve_not_listening_on_"));
        assert!(script.contains("/health"));
        assert!(script.contains("/machine/1"));
        assert!(script.contains("Upgrade: websocket"));
        assert!(script.contains("SHA256SUMS"));
        assert!(script.contains("terminalx-ai/terminalx/releases"));

        // Explicit custom download template override is preserved.
        let custom = sample_request(
            BinaryDeliveryStrategy::DownloadWithUploadFallback {
                download_url_template:
                    "https://releases.terminalx.dev/{version}/terminalx-serve-{target}".into(),
                expected_sha256: Some("deadbeef".into()),
            },
            OwnershipMode::Auto,
        );
        let custom_script = build_probe_and_deploy_script(&custom).unwrap();
        assert!(custom_script.contains("https://releases.terminalx.dev/{version}/terminalx-serve-{target}"));
        assert!(custom_script.contains("deadbeef"));

        // Air-gapped strategy still works cleanly.
        let airgapped = sample_request(
            BinaryDeliveryStrategy::AirGappedUpload,
            OwnershipMode::Managed,
        );
        let ag_script = build_probe_and_deploy_script(&airgapped).unwrap();
        assert!(ag_script.contains("TX_AIRGAPPED=1"));
        assert!(ag_script.contains("TX_OWNERSHIP_MODE='managed'"));

        let upload = build_upload_install_script("0.2.52", Some("abc123")).unwrap();
        assert!(upload.contains("tar -xzf"));
        assert!(upload.contains("TX_STATUS=UPLOADED"));
        assert!(upload.contains("abc123"));
    }

    #[test]
    fn ssh_deploy_and_tunnel_args_enforce_strict_host_key_and_no_forwarding_leak() {
        let deploy_args =
            build_ssh_deploy_args("root@37.27.224.90", Some(22), Some("/tmp/id_test")).unwrap();
        assert!(deploy_args.windows(2).any(|w| w == ["-o", "StrictHostKeyChecking=yes"]));
        assert!(!deploy_args.iter().any(|a| a.contains("accept-new")));
        assert!(deploy_args.windows(2).any(|w| w == ["-o", "ForwardAgent=no"]));
        assert!(deploy_args.windows(2).any(|w| w == ["-o", "ClearAllForwardings=yes"]));
        assert!(deploy_args.windows(2).any(|w| w == ["-o", "BatchMode=yes"]));
        assert!(deploy_args.windows(2).any(|w| w == ["-i", "/tmp/id_test"]));
        assert!(deploy_args.windows(2).any(|w| w == ["-o", "IdentitiesOnly=yes"]));

        // Without identity file, IdentitiesOnly should not be forced.
        let deploy_no_key = build_ssh_deploy_args("gpu-box", None, None).unwrap();
        assert!(deploy_no_key.windows(2).any(|w| w == ["-o", "StrictHostKeyChecking=yes"]));
        assert!(deploy_no_key.windows(2).any(|w| w == ["-o", "ForwardAgent=no"]));
        assert!(deploy_no_key.windows(2).any(|w| w == ["-o", "ClearAllForwardings=yes"]));
        assert!(!deploy_no_key.iter().any(|a| a == "IdentitiesOnly=yes"));

        let tunnel_args =
            build_ssh_tunnel_args("root@37.27.224.90", Some(2222), Some("/tmp/id_test"), 16768, 6768)
                .unwrap();
        assert!(tunnel_args.windows(2).any(|w| w == ["-o", "StrictHostKeyChecking=yes"]));
        assert!(!tunnel_args.iter().any(|a| a.contains("accept-new")));
        assert!(tunnel_args.windows(2).any(|w| w == ["-o", "ForwardAgent=no"]));
        assert!(!tunnel_args.iter().any(|a| a == "ClearAllForwardings=yes"));
        assert!(tunnel_args.windows(2).any(|w| w == ["-o", "IdentitiesOnly=yes"]));
        assert!(tunnel_args.windows(2).any(|w| w == ["-i", "/tmp/id_test"]));
        assert!(tunnel_args.contains(&"127.0.0.1:16768:127.0.0.1:6768".to_string()));
    }

    #[test]
    fn bootstrap_script_reports_dead_pid_as_error_not_ready() {
        // Bind a free port then drop it so nothing is listening on it.
        let unused_port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut req = sample_request(
            BinaryDeliveryStrategy::AirGappedUpload,
            OwnershipMode::Managed,
        );
        req.remote_port = unused_port;
        let script = build_probe_and_deploy_script(&req).unwrap();

        #[cfg(unix)]
        {
            // Run the generated script locally in a scratch HOME with a fake binary that exits 2
            // immediately, proving it NEVER emits false-positive TX_STATUS=READY.
            let tmp = tempfile::tempdir().unwrap();
            let fake_bin_dir = tmp.path().join(".terminalx/bin");
            std::fs::create_dir_all(&fake_bin_dir).unwrap();
            let fake_bin = fake_bin_dir.join("terminalx-serve-0.2.52");
            std::fs::write(
                &fake_bin,
                "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'terminalx-serve 0.2.52'; exit 0; fi\necho 'simulated crash: bad config' >&2\nexit 2\n",
            )
            .unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

            let mut child = Command::new("sh")
                .arg("-s")
                .env("HOME", tmp.path())
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(script.as_bytes())
                .unwrap();
            let output = child.wait_with_output().unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            let parsed = parse_deploy_output(&stdout, &req.launcher_id);
            assert_eq!(parsed.status, DeployStatus::Error, "stdout was:\n{stdout}");
            let msg = parsed.message.unwrap_or_default();
            assert!(
                msg.contains("serve_exited:") && msg.contains("simulated crash"),
                "unexpected error message: {msg}"
            );
        }

        #[cfg(not(unix))]
        {
            // Native Windows hosts lack POSIX `sh` and Unix execute bits; verify the generated
            // remote bootstrap script guards dead PIDs and emits TX_STATUS=ERROR (never READY),
            // and that parse_deploy_output surfaces the serve_exited failure cleanly.
            assert!(script.contains("if ! kill -0 \"$NEW_PID\" 2>/dev/null; then"));
            assert!(script.contains("printf 'TX_STATUS=ERROR\\nTX_MESSAGE=serve_exited:%s\\n'"));
            let simulated_stdout = format!(
                "TX_OS=Linux\nTX_ARCH=x86_64\nTX_PORT={unused_port}\nTX_STATUS=ERROR\nTX_MESSAGE=serve_exited:simulated crash: bad config\n"
            );
            let parsed = parse_deploy_output(&simulated_stdout, &req.launcher_id);
            assert_eq!(parsed.status, DeployStatus::Error);
            let msg = parsed.message.unwrap_or_default();
            assert!(
                msg.contains("serve_exited:") && msg.contains("simulated crash"),
                "unexpected error message: {msg}"
            );
        }
    }

    #[test]
    fn disconnect_script_respects_managed_vs_external_ownership() {
        let script = build_disconnect_script(6768, "desktop-mac-01").unwrap();
        assert!(script.contains("SKIPPED_EXTERNAL"));
        assert!(script.contains("SKIPPED_OTHER_LAUNCHER"));
        assert!(script.contains("TX_LAUNCHER_ID='desktop-mac-01'"));
        assert!(script.contains("TX_DISCONNECT=STOPPED"));
    }

    #[test]
    fn parses_ready_adopted_and_need_upload_outputs() {
        let need_upload = "TX_OS=Linux\nTX_ARCH=aarch64\nTX_BIN=/home/u/.terminalx/bin/terminalx-serve-0.2.52\nTX_STATUS=NEED_UPLOAD\n";
        let parsed = parse_deploy_output(need_upload, "l1");
        assert_eq!(parsed.status, DeployStatus::NeedUpload);
        assert_eq!(parsed.arch.as_deref(), Some("aarch64"));

        let adopted = "TX_OS=Linux\nTX_ARCH=x86_64\nTX_OWNERSHIP=external\nTX_PORT=6768\nTX_PID=4123\nTX_STATUS=ADOPTED\n";
        let parsed_adopted = parse_deploy_output(adopted, "l1");
        assert_eq!(parsed_adopted.status, DeployStatus::Adopted);
        assert_eq!(parsed_adopted.ownership, Some(InstanceOwnership::External));
        assert_eq!(parsed_adopted.remote_pid, Some(4123));

        let ready = "TX_OS=Linux\nTX_ARCH=x86_64\nTX_OWNERSHIP=managed\nTX_PORT=6768\nTX_PID=9999\nTX_VERSION=terminalx-serve 0.2.52\nTX_STATUS=READY\n";
        let parsed_ready = parse_deploy_output(ready, "desktop-1");
        assert_eq!(parsed_ready.status, DeployStatus::Ready);
        assert_eq!(
            parsed_ready.ownership,
            Some(InstanceOwnership::Managed {
                launcher_id: "desktop-1".into()
            })
        );
    }

    #[test]
    fn dry_run_deploy_returns_tunnel_args_and_plan() {
        let req = sample_request(BinaryDeliveryStrategy::AirGappedUpload, OwnershipMode::Auto);
        let result = deploy_remote_serve(&req).unwrap();
        assert_eq!(result.status, DeployStatus::Planned);
        assert_eq!(result.local_tunnel_port, Some(16768));
        assert!(result
            .ssh_tunnel_args
            .contains(&"127.0.0.1:16768:127.0.0.1:6768".to_string()));
        assert!(result.ssh_tunnel_args.contains(&"2222".to_string()));
        assert!(result
            .ssh_tunnel_args
            .contains(&"StrictHostKeyChecking=yes".to_string()));
        assert!(result
            .ssh_tunnel_args
            .contains(&"ForwardAgent=no".to_string()));
        assert!(result
            .ssh_tunnel_args
            .contains(&"IdentitiesOnly=yes".to_string()));

        // When local_tunnel_port == 0, deploy_remote_serve returns None (ephemeral selection).
        let mut ephemeral_req = sample_request(BinaryDeliveryStrategy::AirGappedUpload, OwnershipMode::Auto);
        ephemeral_req.local_tunnel_port = 0;
        let ephemeral_result = deploy_remote_serve(&ephemeral_req).unwrap();
        assert_eq!(ephemeral_result.local_tunnel_port, None);
    }

    #[test]
    fn probes_loopback_health_endpoint_200_ok() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 512];
            let _ = stream.read(&mut req_buf);
            let body = r#"{"ok":true,"product":"terminalx-serve","version":"0.2.52"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let probe = probe_health_over_loopback(port, Duration::from_secs(2));
        handle.join().unwrap();
        assert!(probe.ok);
        assert_eq!(probe.status_code, Some(200));
        assert_eq!(probe.version.as_deref(), Some("0.2.52"));
    }

    #[test]
    fn probes_loopback_websocket_machine_endpoint_when_health_closes_empty() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            // Connection 1: `/health` closed with empty reply (emulating runtime-v0.2.46).
            let (mut s1, _) = listener.accept().unwrap();
            let mut buf = [0u8; 512];
            let _ = s1.read(&mut buf);
            drop(s1);

            // Connection 2: `/machine/1` WebSocket upgrade returns 101 Switching Protocols.
            let (mut s2, _) = listener.accept().unwrap();
            let n = s2.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("GET /machine/1 HTTP/1.1"), "{req}");
            let resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
            let _ = s2.write_all(resp.as_bytes());
        });

        let probe = probe_health_over_loopback(port, Duration::from_secs(2));
        handle.join().unwrap();
        assert!(probe.ok);
        assert_eq!(probe.status_code, Some(101));
    }

    #[test]
    fn probes_loopback_websocket_fallback_gets_full_timeout_after_slow_health_close() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            // Simulate a slow WAN SSH channel closing `/health` empty after 1.2s.
            let (mut s1, _) = listener.accept().unwrap();
            let mut buf = [0u8; 512];
            let _ = s1.read(&mut buf);
            std::thread::sleep(Duration::from_millis(1_200));
            drop(s1);

            // Simulate a 1s WAN RTT on the `/machine/1` WebSocket upgrade fallback.
            let (mut s2, _) = listener.accept().unwrap();
            let _ = s2.read(&mut buf);
            std::thread::sleep(Duration::from_millis(1_000));
            let resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
            let _ = s2.write_all(resp.as_bytes());
        });

        // Together the two exceed the per-step 2s timeout, proving `/machine/1` gets its own
        // full budget instead of being starved by `/health`. Each alone stays 800ms or more
        // below it, as a busy computer may wake a thread that much later than asked.
        let probe = probe_health_over_loopback(port, Duration::from_secs(2));
        handle.join().unwrap();
        assert!(probe.ok);
        assert_eq!(probe.status_code, Some(101));
    }

    #[test]
    fn expands_tilde_and_normalizes_optional_version_tokens() {
        let expanded = expand_tilde_path("~/.ssh/projectx");
        assert!(
            !expanded.starts_with("~/") && expanded.ends_with(".ssh/projectx"),
            "unexpected expansion: {expanded}"
        );
        assert_eq!(expand_tilde_path("/tmp/id_ed25519"), "/tmp/id_ed25519");

        assert_eq!(normalize_install_version("").unwrap(), "latest");
        assert_eq!(normalize_install_version("latest").unwrap(), "latest");
        assert_eq!(normalize_install_version("v0.2.52").unwrap(), "0.2.52");
        assert_eq!(normalize_install_version("0.2.52").unwrap(), "0.2.52");
        assert!(normalize_install_version("0.2.52;rm -rf /").is_err());

        // Frontend request omitting `version` and passing empty `downloadUrlTemplate` deserializes cleanly.
        let json = r#"{
            "target": "root@37.27.224.90",
            "identityFile": "~/.ssh/projectx",
            "launcherId": "desktop-1",
            "delivery": {
                "strategy": "downloadWithUploadFallback",
                "downloadUrlTemplate": ""
            }
        }"#;
        let req: DeployRemoteServeRequest = serde_json::from_str(json).unwrap();
        assert_eq!(req.version, "");
        assert_eq!(req.remote_port, 6768);
        let script = build_probe_and_deploy_script(&req).unwrap();
        assert!(script.contains("TX_VERSION='latest'"));
    }

    #[cfg(unix)]
    #[test]
    fn bootstrap_script_succeeds_with_live_websocket_only_fake_serve() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let fake_bin_dir = tmp.path().join(".terminalx/bin");
        std::fs::create_dir_all(&fake_bin_dir).unwrap();
        let fake_bin = fake_bin_dir.join("terminalx-serve-0.2.46");
        // Fake runtime-v0.2.46: drops /health empty and answers 101 on /machine/1!
        let fake_script = r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "terminalx-serve 0.2.46"
  exit 0
fi
if [ "$1" = "hosting" ]; then
  echo "Usage: terminalx-serve hosting [--listen relay|tailscale|lan|all]"
  exit 0
fi
exec python3 -u -c '
import os, socket, sys
port = int(os.environ.get("TERMINALX_MACHINE_HOST_PORT", "6768"))
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", port))
srv.listen(8)
for _ in range(4):
    conn, _ = srv.accept()
    data = conn.recv(4096).decode("utf-8", "ignore")
    if data.startswith("GET /machine/1 "):
        conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n")
    conn.close()
srv.close()
'
"#;
        std::fs::write(&fake_bin, fake_script).unwrap();
        std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut req = sample_request(
            BinaryDeliveryStrategy::AirGappedUpload,
            OwnershipMode::Managed,
        );
        req.version = "0.2.46".into();
        req.remote_port = port;
        let script = build_probe_and_deploy_script(&req).unwrap();

        let mut child = Command::new("sh")
            .arg("-s")
            .env("HOME", tmp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
        let output = child.wait_with_output().unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let parsed = parse_deploy_output(&stdout, &req.launcher_id);

        // Clean up background fake daemon before asserting.
        if let Some(pid) = parsed.remote_pid {
            let _ = Command::new("kill").arg("-TERM").arg(pid.to_string()).status();
        }

        assert_eq!(parsed.status, DeployStatus::Ready, "stdout:\n{stdout}");
        assert_eq!(parsed.remote_port, Some(port));
        assert!(parsed.remote_pid.is_some());
        assert_eq!(parsed.remote_version.as_deref(), Some("terminalx-serve 0.2.46"));
        // Verify settings.json was written with allowOperating=true, listen=all (legacy 0.2.46 fallback), allowPublic=false
        let settings_text = std::fs::read_to_string(tmp.path().join(".terminalx/data/settings.json")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&settings_text).unwrap();
        assert_eq!(settings["machines"]["allowOperating"], true);
        assert_eq!(settings["machines"]["listen"], "all");
        assert_eq!(settings["machines"]["allowPublic"], false);
        assert_eq!(
            parsed.warning.as_deref(),
            Some("legacy_daemon_no_loopback_fallback_all")
        );
    }

    #[cfg(unix)]
    #[test]
    fn bootstrap_script_writes_loopback_listen_when_daemon_supports_loopback() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let fake_bin_dir = tmp.path().join(".terminalx/bin");
        std::fs::create_dir_all(&fake_bin_dir).unwrap();
        let fake_bin = fake_bin_dir.join("terminalx-serve-0.2.52");
        let fake_script = r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "terminalx-serve 0.2.52"
  exit 0
fi
if [ "$1" = "hosting" ] && [ "$2" = "--help" ]; then
  echo "Usage: terminalx-serve hosting --listen relay|loopback|tailscale|lan|all"
  exit 0
fi
exec python3 -u -c '
import os, socket
port = int(os.environ.get("TERMINALX_MACHINE_HOST_PORT", "6768"))
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", port))
srv.listen(8)
for _ in range(4):
    conn, _ = srv.accept()
    data = conn.recv(4096).decode("utf-8", "ignore")
    if data.startswith("GET /health "):
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}")
    conn.close()
srv.close()
'
"#;
        std::fs::write(&fake_bin, fake_script).unwrap();
        std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut req = sample_request(BinaryDeliveryStrategy::AirGappedUpload, OwnershipMode::Managed);
        req.version = "0.2.52".into();
        req.remote_port = port;
        let script = build_probe_and_deploy_script(&req).unwrap();
        assert!(script.contains("umask 077"));
        assert!(script.contains("chmod 700 \"$BASE_DIR\" \"$DATA_DIR\" \"$STATE_DIR\" \"$LOG_DIR\""));

        let mut child = Command::new("sh")
            .arg("-s")
            .env("HOME", tmp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
        let output = child.wait_with_output().unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let parsed = parse_deploy_output(&stdout, &req.launcher_id);

        if let Some(pid) = parsed.remote_pid {
            let _ = Command::new("kill").arg("-TERM").arg(pid.to_string()).status();
        }

        assert_eq!(parsed.status, DeployStatus::Ready, "stdout:\n{stdout}");
        assert!(parsed.warning.is_none());
        let settings_text = std::fs::read_to_string(tmp.path().join(".terminalx/data/settings.json")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&settings_text).unwrap();
        assert_eq!(settings["machines"]["allowOperating"], true);
        assert_eq!(settings["machines"]["listen"], "loopback");
        assert_eq!(settings["machines"]["allowPublic"], false);

        let state_mode = std::fs::metadata(tmp.path().join(".terminalx/run")).unwrap().permissions().mode() & 0o777;
        let log_mode = std::fs::metadata(tmp.path().join(".terminalx/logs")).unwrap().permissions().mode() & 0o777;
        assert_eq!(state_mode, 0o700);
        assert_eq!(log_mode, 0o700);
    }

    #[test]
    fn redacts_sensitive_tokens_from_ssh_output() {
        let raw = r#"code=txm2.AbCdEf_1234-5678 {"deviceToken":"dev_secret_1","inviteToken":"inv_secret_2","resumeToken":"res_secret_3","access_token":"acc_secret_4"} deviceToken=inline_dev access_token=inline_acc"#;
        let redacted = redact_ssh_output(raw);
        assert!(!redacted.contains("AbCdEf_1234-5678"), "{redacted}");
        assert!(!redacted.contains("dev_secret_1"), "{redacted}");
        assert!(!redacted.contains("inv_secret_2"), "{redacted}");
        assert!(!redacted.contains("res_secret_3"), "{redacted}");
        assert!(!redacted.contains("acc_secret_4"), "{redacted}");
        assert!(!redacted.contains("inline_dev"), "{redacted}");
        assert!(!redacted.contains("inline_acc"), "{redacted}");
        assert!(redacted.contains("txm2.[REDACTED]"), "{redacted}");
        assert!(redacted.contains("\"deviceToken\":\"[REDACTED]\""), "{redacted}");
        assert!(redacted.contains("\"inviteToken\":\"[REDACTED]\""), "{redacted}");
        assert!(redacted.contains("\"resumeToken\":\"[REDACTED]\""), "{redacted}");
        assert!(redacted.contains("\"access_token\":\"[REDACTED]\""), "{redacted}");
    }

    #[test]
    fn validates_target_remote_port_and_identity_file_regular_file() {
        assert!(validate_ssh_target("root@37.27.224.90").is_ok());
        assert!(validate_ssh_target("").is_err());
        assert!(validate_ssh_target("-oProxyCommand=evil").is_err());
        assert!(validate_ssh_target("host with space").is_err());
        assert!(validate_ssh_target("host\nnewline").is_err());
        assert!(validate_ssh_target("host\0nul").is_err());

        assert!(validate_remote_port(6768).is_ok());
        assert!(validate_remote_port(0).is_err());

        assert!(validate_identity_file_syntax("/tmp/key with space").is_err());
        assert!(validate_identity_file_syntax("/tmp/key\nctl").is_err());
        assert!(validate_identity_file_syntax("/tmp/key\0nul").is_err());

        let dir = tempfile::tempdir().unwrap();
        // A directory must be rejected as an identity file.
        assert!(validate_identity_file_is_regular_file(dir.path().to_str().unwrap()).is_err());
        // A regular file is accepted.
        let key_file = dir.path().join("id_ed25519");
        std::fs::write(&key_file, "fake-key").unwrap();
        assert!(validate_identity_file_is_regular_file(key_file.to_str().unwrap()).is_ok());
    }
}
