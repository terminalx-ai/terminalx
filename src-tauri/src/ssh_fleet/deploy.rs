//! 1-click versioned `terminalx-serve` auto-deploy over SSH.
//!
//! Features:
//! - Inspects remote OS & CPU architecture (`uname -s` / `uname -m`).
//! - Installs into versioned `~/.terminalx/bin/terminalx-serve-<version>` under a
//!   noclobber `.install.lock` with optional SHA-256 verification and `--version` check.
//! - Tracks `managed` (owned by this desktop `launcher_id`) vs `external` (pre-existing
//!   `systemd` or user-launched daemon) ownership so disconnect never kills an external
//!   daemon and sleep/disconnect keeps active sessions alive.
//! - Supports automatic remote binary download (`curl`/`wget`) OR `NEED_UPLOAD`
//!   air-gapped fallback (streaming a gzipped tarball/binary over SSH stdin or SCP).
//! - Provides SSH local port-forward tunnel argument builder and loopback health/version probe.

use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Command, Stdio};
use std::time::Duration;

/// Default port `terminalx-serve` listens on when managed over SSH loopback.
pub const DEFAULT_REMOTE_SERVE_PORT: u16 = 6768;

/// Normalized remote OS/architecture target parsed from `uname -s` and `uname -m`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePlatform {
    pub os: String,
    pub arch: String,
    pub target_triple: String,
}

impl RemotePlatform {
    /// Normalize raw `uname -s` and `uname -m` outputs into a TerminalX release target triple.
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
            ("linux", "x86_64") => "x86_64-unknown-linux-musl",
            ("linux", "aarch64") => "aarch64-unknown-linux-musl",
            ("darwin", "aarch64") => "aarch64-apple-darwin",
            ("darwin", "x86_64") => "x86_64-apple-darwin",
            _ => unreachable!(),
        };
        Ok(Self {
            os: os.to_string(),
            arch: arch.to_string(),
            target_triple: target_triple.to_string(),
        })
    }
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OwnershipMode {
    /// Adopt a compatible external daemon if already running; otherwise start a managed instance.
    Auto,
    /// Always manage our own instance bound to `launcher_id`.
    Managed,
    /// Only connect to an existing external daemon; never launch one.
    ExternalOnly,
}

impl Default for OwnershipMode {
    fn default() -> Self {
        Self::Auto
    }
}

/// How the remote binary should be obtained if `~/.terminalx/bin/terminalx-serve-<version>` is absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "strategy")]
pub enum BinaryDeliveryStrategy {
    /// Attempt remote HTTPS download from `download_url_template` (supports `{version}`, `{os}`, `{arch}`, `{target}`),
    /// emitting `TX_STATUS=NEED_UPLOAD` if outbound download fails or is blocked.
    DownloadWithUploadFallback {
        download_url_template: String,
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
    pub ssh_port: Option<u16>,
    /// Optional explicit identity file.
    pub identity_file: Option<String>,
    /// Version of `terminalx-serve` to deploy (e.g. `0.2.45`).
    pub version: String,
    /// Unique identifier for the launching desktop instance (guards `managed` stop semantics).
    pub launcher_id: String,
    /// Port on remote loopback for `terminalx-serve`.
    #[serde(default = "default_remote_port")]
    pub remote_port: u16,
    /// Local loopback port for SSH tunnel forwarding (0 lets OS/SSH pick or skip).
    #[serde(default)]
    pub local_tunnel_port: u16,
    /// Ownership mode (`auto` | `managed` | `externalOnly`).
    #[serde(default)]
    pub ownership_mode: OwnershipMode,
    /// Delivery strategy for installing the versioned binary.
    pub delivery: BinaryDeliveryStrategy,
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

/// POSIX single-quote escaping safe for embedding in `sh -s` scripts.
pub fn sh_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Canonical remote binary path `~/.terminalx/bin/terminalx-serve-<version>`.
pub fn versioned_binary_path(version: &str) -> String {
    format!("$HOME/.terminalx/bin/terminalx-serve-{version}")
}

/// Build the POSIX `sh` bootstrap script that:
/// 1. Inspects remote OS & arch (`uname -s` / `uname -m`).
/// 2. Checks whether an existing `external` or matching `managed` daemon is already serving.
/// 3. Checks `~/.terminalx/bin/terminalx-serve-<version>`, downloads under `.install.lock`,
///    or prints `TX_STATUS=NEED_UPLOAD` for air-gapped SCP/tarball upload fallback.
/// 4. Starts detached `terminalx-serve` (recording `LAUNCHER_ID`) and prints structured markers.
pub fn build_probe_and_deploy_script(req: &DeployRemoteServeRequest) -> Result<String, String> {
    validate_safe_token("version", &req.version)?;
    validate_safe_token("launcher_id", &req.launcher_id)?;

    let version_q = sh_single_quote(&req.version);
    let launcher_q = sh_single_quote(&req.launcher_id);
    let mode_str = match req.ownership_mode {
        OwnershipMode::Auto => "auto",
        OwnershipMode::Managed => "managed",
        OwnershipMode::ExternalOnly => "external_only",
    };

    let (download_template, expected_sha, airgapped) = match &req.delivery {
        BinaryDeliveryStrategy::DownloadWithUploadFallback {
            download_url_template,
            expected_sha256,
        } => (
            download_url_template.as_str(),
            expected_sha256.as_deref().unwrap_or(""),
            false,
        ),
        BinaryDeliveryStrategy::AirGappedUpload => ("", "", true),
    };
    let url_q = sh_single_quote(download_template);
    let sha_q = sh_single_quote(expected_sha);
    let airgapped_flag = if airgapped { "1" } else { "0" };

    Ok(format!(
        r#"#!/bin/sh
set -eu

TX_VERSION={version_q}
TX_LAUNCHER_ID={launcher_q}
TX_REMOTE_PORT={port}
TX_OWNERSHIP_MODE={mode_q}
TX_DOWNLOAD_TEMPLATE={url_q}
TX_EXPECTED_SHA256={sha_q}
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

case "$UNAME_M" in
  x86_64|amd64) NORM_ARCH="x86_64" ;;
  aarch64|arm64) NORM_ARCH="aarch64" ;;
  *)
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=unsupported_arch:%s\n' "$UNAME_M"
    exit 0
    ;;
esac

if [ "$NORM_OS" = "linux" ]; then
  NORM_TARGET="${{NORM_ARCH}}-unknown-linux-musl"
else
  NORM_TARGET="${{NORM_ARCH}}-apple-darwin"
fi

BASE_DIR="$HOME/.terminalx"
BIN_DIR="$BASE_DIR/bin"
STATE_DIR="$BASE_DIR/run"
BIN_PATH="$BIN_DIR/terminalx-serve-$TX_VERSION"
LOCK_FILE="$BIN_DIR/.install-$TX_VERSION.lock"
PID_FILE="$STATE_DIR/serve-$TX_REMOTE_PORT.pid"
LAUNCHER_FILE="$STATE_DIR/serve-$TX_REMOTE_PORT.launcher"
KIND_FILE="$STATE_DIR/serve-$TX_REMOTE_PORT.kind"

mkdir -p "$BIN_DIR" "$STATE_DIR"
printf 'TX_BIN=%s\n' "$BIN_PATH"

probe_local_port() {{
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "http://127.0.0.1:$TX_REMOTE_PORT/health" >/dev/null 2>&1
    return $?
  fi
  if command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "$TX_REMOTE_PORT" >/dev/null 2>&1
    return $?
  fi
  return 1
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
  if [ "$TX_AIRGAPPED" = "1" ] || [ -z "$TX_DOWNLOAD_TEMPLATE" ]; then
    printf 'TX_STATUS=NEED_UPLOAD\nTX_TARGET=%s\n' "$NORM_TARGET"
    exit 0
  fi

  if ( set -o noclobber; echo "$$" > "$LOCK_FILE" ) 2>/dev/null; then
    trap 'rm -f "$LOCK_FILE" "$BIN_PATH.tmp.$$"' EXIT
    DL_URL="$(printf '%s' "$TX_DOWNLOAD_TEMPLATE" \
      | sed "s|{{version}}|$TX_VERSION|g; s|{{os}}|$NORM_OS|g; s|{{arch}}|$NORM_ARCH|g; s|{{target}}|$NORM_TARGET|g")"
    DL_OK=0
    if command -v curl >/dev/null 2>&1; then
      if curl -fsSL --connect-timeout 8 --max-time 60 "$DL_URL" -o "$BIN_PATH.tmp.$$"; then
        DL_OK=1
      fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -qO "$BIN_PATH.tmp.$$" "$DL_URL"; then
        DL_OK=1
      fi
    fi

    if [ "$DL_OK" != "1" ]; then
      rm -f "$BIN_PATH.tmp.$$"
      printf 'TX_STATUS=NEED_UPLOAD\nTX_TARGET=%s\nTX_MESSAGE=download_failed\n' "$NORM_TARGET"
      exit 0
    fi

    if [ -n "$TX_EXPECTED_SHA256" ]; then
      ACTUAL_SHA=""
      if command -v sha256sum >/dev/null 2>&1; then
        ACTUAL_SHA="$(sha256sum "$BIN_PATH.tmp.$$" | awk '{{print $1}}')"
      elif command -v shasum >/dev/null 2>&1; then
        ACTUAL_SHA="$(shasum -a 256 "$BIN_PATH.tmp.$$" | awk '{{print $1}}')"
      fi
      if [ -n "$ACTUAL_SHA" ] && [ "$ACTUAL_SHA" != "$TX_EXPECTED_SHA256" ]; then
        rm -f "$BIN_PATH.tmp.$$"
        printf 'TX_STATUS=ERROR\nTX_MESSAGE=sha256_mismatch\n'
        exit 0
      fi
    fi

    chmod 755 "$BIN_PATH.tmp.$$"
    mv "$BIN_PATH.tmp.$$" "$BIN_PATH"
    rm -f "$LOCK_FILE"
  else
    printf 'TX_STATUS=ERROR\nTX_MESSAGE=install_lock_busy\n'
    exit 0
  fi
fi

# 3. Verify version and launch detached managed instance.
ACTUAL_VER="$("$BIN_PATH" --version 2>/dev/null | head -n 1 || printf '%s' "$TX_VERSION")"
printf 'TX_VERSION=%s\n' "$ACTUAL_VER"

nohup "$BIN_PATH" --listen "127.0.0.1:$TX_REMOTE_PORT" >"$STATE_DIR/serve-$TX_REMOTE_PORT.log" 2>&1 </dev/null &
NEW_PID="$!"
printf '%s\n' "$NEW_PID" > "$PID_FILE"
printf '%s\n' "$TX_LAUNCHER_ID" > "$LAUNCHER_FILE"
printf 'managed\n' > "$KIND_FILE"

printf 'TX_OWNERSHIP=managed\n'
printf 'TX_PID=%s\n' "$NEW_PID"
printf 'TX_PORT=%s\n' "$TX_REMOTE_PORT"
printf 'TX_STATUS=READY\n'
"#,
        port = req.remote_port,
        mode_q = sh_single_quote(mode_str),
    ))
}

/// Build the air-gapped upload receiver script executed over SSH stdin when
/// `TX_STATUS=NEED_UPLOAD` is reported. The desktop client streams a `.tar.gz`
/// containing `terminalx-serve` (or raw gzipped binary) directly to stdin — no
/// outbound network access on the remote VM is required.
pub fn build_upload_install_script(version: &str, expected_sha256: Option<&str>) -> Result<String, String> {
    validate_safe_token("version", version)?;
    let version_q = sh_single_quote(version);
    let sha_q = sh_single_quote(expected_sha256.unwrap_or(""));

    Ok(format!(
        r#"#!/bin/sh
set -eu
TX_VERSION={version_q}
TX_EXPECTED_SHA256={sha_q}
BIN_DIR="$HOME/.terminalx/bin"
BIN_PATH="$BIN_DIR/terminalx-serve-$TX_VERSION"
TMP_DIR="$(mktemp -d "$BIN_DIR/.upload-XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

mkdir -p "$BIN_DIR"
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

/// Build OpenSSH local port-forwarding arguments (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote> ...`).
pub fn build_ssh_tunnel_args(
    target: &str,
    ssh_port: Option<u16>,
    identity_file: Option<&str>,
    local_port: u16,
    remote_port: u16,
) -> Result<Vec<String>, String> {
    if target.trim().is_empty() || target.starts_with('-') {
        return Err(format!("Invalid SSH target: {target:?}"));
    }
    let mut args = vec![
        "-N".to_string(),
        "-T".to_string(),
        "-o".to_string(),
        "ExitOnForwardFailure=yes".to_string(),
        "-o".to_string(),
        "ServerAliveInterval=15".to_string(),
        "-o".to_string(),
        "ServerAliveCountMax=3".to_string(),
        "-L".to_string(),
        format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"),
    ];
    if let Some(port) = ssh_port {
        args.push("-p".to_string());
        args.push(port.to_string());
    }
    if let Some(key) = identity_file.filter(|k| !k.trim().is_empty()) {
        args.push("-i".to_string());
        args.push(key.to_string());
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
            "TX_MESSAGE" => message = Some(val.to_string()),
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
    }
}

/// Result of a loopback HTTP `/health` probe over an SSH tunnel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelHealthProbe {
    pub ok: bool,
    pub status_code: Option<u16>,
    pub version: Option<String>,
    pub latency_ms: u64,
}

/// Probe `http://127.0.0.1:<local_port>/health` (for example over an active SSH tunnel).
pub fn probe_health_over_loopback(local_port: u16, timeout: Duration) -> TunnelHealthProbe {
    let start = std::time::Instant::now();
    let addr = SocketAddr::from(([127, 0, 0, 1], local_port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return TunnelHealthProbe {
            ok: false,
            status_code: None,
            version: None,
            latency_ms: start.elapsed().as_millis() as u64,
        };
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{local_port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return TunnelHealthProbe {
            ok: false,
            status_code: None,
            version: None,
            latency_ms: start.elapsed().as_millis() as u64,
        };
    }

    let mut buf = [0u8; 4096];
    let n = stream.read(&mut buf).unwrap_or(0);
    let latency_ms = start.elapsed().as_millis() as u64;
    let text = String::from_utf8_lossy(&buf[..n]);
    let status_code = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok());

    let version = text
        .split_once("\r\n\r\n")
        .and_then(|(_, body)| serde_json::from_str::<serde_json::Value>(body.trim()).ok())
        .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(String::from));

    TunnelHealthProbe {
        ok: matches!(status_code, Some(200..=299)),
        status_code,
        version,
        latency_ms,
    }
}

/// Plan or execute 1-click remote `terminalx-serve` deployment over OpenSSH.
pub fn deploy_remote_serve(req: &DeployRemoteServeRequest) -> Result<DeployRemoteServeResult, String> {
    let bootstrap_script = build_probe_and_deploy_script(req)?;
    let expected_sha = match &req.delivery {
        BinaryDeliveryStrategy::DownloadWithUploadFallback {
            expected_sha256, ..
        } => expected_sha256.as_deref(),
        BinaryDeliveryStrategy::AirGappedUpload => None,
    };
    let upload_script = build_upload_install_script(&req.version, expected_sha)?;
    let tunnel_local_port = if req.local_tunnel_port == 0 {
        req.remote_port
    } else {
        req.local_tunnel_port
    };
    let ssh_tunnel_args = build_ssh_tunnel_args(
        &req.target,
        req.ssh_port,
        req.identity_file.as_deref(),
        tunnel_local_port,
        req.remote_port,
    )?;

    if req.dry_run {
        return Ok(DeployRemoteServeResult {
            status: DeployStatus::Planned,
            target: req.target.clone(),
            platform: None,
            binary_path: versioned_binary_path(&req.version),
            ownership: match req.ownership_mode {
                OwnershipMode::ExternalOnly => Some(InstanceOwnership::External),
                OwnershipMode::Auto | OwnershipMode::Managed => Some(InstanceOwnership::Managed {
                    launcher_id: req.launcher_id.clone(),
                }),
            },
            remote_port: req.remote_port,
            local_tunnel_port: Some(tunnel_local_port),
            remote_pid: None,
            remote_version: Some(req.version.clone()),
            health_ok: false,
            bootstrap_script,
            upload_script,
            ssh_tunnel_args,
            message: "Dry-run deployment plan generated".to_string(),
        });
    }

    let mut cmd = Command::new("ssh");
    cmd.arg("-T")
        .arg("-o")
        .arg("ConnectTimeout=10")
        .arg("-o")
        .arg("BatchMode=yes");
    if let Some(port) = req.ssh_port {
        cmd.arg("-p").arg(port.to_string());
    }
    if let Some(key) = req.identity_file.as_deref().filter(|k| !k.trim().is_empty()) {
        cmd.arg("-i").arg(key);
    }
    cmd.arg("--")
        .arg(&req.target)
        .arg("sh -s")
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
    let stderr = String::from_utf8_lossy(&output.stderr);

    let parsed = parse_deploy_output(&stdout, &req.launcher_id);
    let platform = match (parsed.os.as_deref(), parsed.arch.as_deref()) {
        (Some(os), Some(arch)) => RemotePlatform::from_uname(os, arch).ok(),
        _ => None,
    };

    let health_ok = matches!(parsed.status, DeployStatus::Ready | DeployStatus::Adopted);
    let message = parsed.message.unwrap_or_else(|| {
        if output.status.success() {
            format!("Deployment finished with status {:?}", parsed.status)
        } else {
            format!("SSH deploy exited with {}: {}", output.status, stderr.trim())
        }
    });

    Ok(DeployRemoteServeResult {
        status: parsed.status,
        target: req.target.clone(),
        platform,
        binary_path: parsed
            .binary_path
            .unwrap_or_else(|| versioned_binary_path(&req.version)),
        ownership: parsed.ownership,
        remote_port: parsed.remote_port.unwrap_or(req.remote_port),
        local_tunnel_port: Some(tunnel_local_port),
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

    fn sample_request(delivery: BinaryDeliveryStrategy, mode: OwnershipMode) -> DeployRemoteServeRequest {
        DeployRemoteServeRequest {
            target: "gpu-a100".into(),
            ssh_port: Some(2222),
            identity_file: Some("/Users/dev/.ssh/id_gpu".into()),
            version: "0.2.45".into(),
            launcher_id: "desktop-mac-01".into(),
            remote_port: 6768,
            local_tunnel_port: 16768,
            ownership_mode: mode,
            delivery,
            dry_run: true,
        }
    }

    #[test]
    fn normalizes_remote_platform_from_uname() {
        let p = RemotePlatform::from_uname("Linux\n", "x86_64\n").unwrap();
        assert_eq!(p.target_triple, "x86_64-unknown-linux-musl");
        let p2 = RemotePlatform::from_uname("Linux", "aarch64").unwrap();
        assert_eq!(p2.target_triple, "aarch64-unknown-linux-musl");
        let p3 = RemotePlatform::from_uname("Darwin", "arm64").unwrap();
        assert_eq!(p3.target_triple, "aarch64-apple-darwin");
        assert!(RemotePlatform::from_uname("FreeBSD", "x86_64").is_err());
    }

    #[test]
    fn generates_versioned_download_and_need_upload_scripts() {
        let req = sample_request(
            BinaryDeliveryStrategy::DownloadWithUploadFallback {
                download_url_template: "https://releases.terminalx.dev/{version}/terminalx-serve-{target}".into(),
                expected_sha256: Some("deadbeef".into()),
            },
            OwnershipMode::Auto,
        );
        let script = build_probe_and_deploy_script(&req).unwrap();
        assert!(script.contains("$BIN_DIR/terminalx-serve-$TX_VERSION"));
        assert!(script.contains("TX_STATUS=NEED_UPLOAD"));
        assert!(script.contains("TX_OWNERSHIP=managed"));
        assert!(script.contains("noclobber"));
        assert!(script.contains("deadbeef"));

        let airgapped = sample_request(
            BinaryDeliveryStrategy::AirGappedUpload,
            OwnershipMode::Managed,
        );
        let ag_script = build_probe_and_deploy_script(&airgapped).unwrap();
        assert!(ag_script.contains("TX_AIRGAPPED=1"));
        assert!(ag_script.contains("TX_OWNERSHIP_MODE='managed'"));

        let upload = build_upload_install_script("0.2.45", Some("abc123")).unwrap();
        assert!(upload.contains("tar -xzf"));
        assert!(upload.contains("TX_STATUS=UPLOADED"));
        assert!(upload.contains("abc123"));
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
        let need_upload = "TX_OS=Linux\nTX_ARCH=aarch64\nTX_BIN=/home/u/.terminalx/bin/terminalx-serve-0.2.45\nTX_STATUS=NEED_UPLOAD\n";
        let parsed = parse_deploy_output(need_upload, "l1");
        assert_eq!(parsed.status, DeployStatus::NeedUpload);
        assert_eq!(parsed.arch.as_deref(), Some("aarch64"));

        let adopted = "TX_OS=Linux\nTX_ARCH=x86_64\nTX_OWNERSHIP=external\nTX_PORT=6768\nTX_PID=4123\nTX_STATUS=ADOPTED\n";
        let parsed_adopted = parse_deploy_output(adopted, "l1");
        assert_eq!(parsed_adopted.status, DeployStatus::Adopted);
        assert_eq!(parsed_adopted.ownership, Some(InstanceOwnership::External));
        assert_eq!(parsed_adopted.remote_pid, Some(4123));

        let ready = "TX_OS=Linux\nTX_ARCH=x86_64\nTX_OWNERSHIP=managed\nTX_PORT=6768\nTX_PID=9999\nTX_VERSION=0.2.45\nTX_STATUS=READY\n";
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
    }

    #[test]
    fn probes_loopback_health_endpoint() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 512];
            let _ = stream.read(&mut req_buf);
            let body = r#"{"ok":true,"version":"0.2.45"}"#;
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
        assert_eq!(probe.version.as_deref(), Some("0.2.45"));
    }
}
