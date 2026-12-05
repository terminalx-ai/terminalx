//! 1-Click SSH auto-pairing (`pair --ssh-accept`), remote account device-code login
//! (`login --json`), and remote phone QR pairing (`pair --phone --json`) over hardened
//! `ssh -T` pipes.
//!
//! Security guarantees:
//! - Secrets (`txm2.` codes, tokens, client keys) travel ONLY over stdin/stdout pipes in
//!   `Zeroizing<String>` — never on argv, environment variables, or temp files.
//! - Every SSH command uses `StrictHostKeyChecking=yes`, `ForwardAgent=no`, and
//!   `ClearAllForwardings=yes`.
//! - All stderr/error strings pass through [`redact_ssh_output`].

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

use super::deploy::{
    build_ssh_exec_args, redact_ssh_output, sh_single_quote,
    validate_config_path_is_regular_file, validate_identity_file_is_regular_file,
    validate_ssh_target,
};
use super::host_key::format_host_key_ssh_error;

/// Tauri event emitted asynchronously when a remote `login --json` completes or errors.
pub const SSH_REMOTE_LOGIN_STATUS_EVENT: &str = "ssh_remote_login_status";
/// Tauri event emitted asynchronously when a remote `pair --phone --json` reports pending/approved/rejected/expired/error.
pub const SSH_PHONE_PAIR_EVENT: &str = "ssh_phone_pair_event";

const FIRST_EVENT_TIMEOUT: Duration = Duration::from_secs(25);
const PHONE_DECISION_TIMEOUT: Duration = Duration::from_secs(12);
const DEFAULT_LOGIN_MAX_WAIT_SECS: u64 = 600;

/// Build a safe POSIX `sh -c` snippet that locates `terminalx-serve` (preferring an explicit
/// `binary_path`, falling back to `~/.terminalx/bin/terminalx-serve-*` and `PATH`) and `exec`s
/// it with `subcommand_args` and `--data-dir "$HOME/.terminalx/data"`.
///
/// Using `exec` preserves the `sshd` ancestor chain checked by `consent.rs`.
pub fn build_remote_serve_exec_command(
    preferred_binary: Option<&str>,
    subcommand_args: &[&str],
) -> Result<String, String> {
    let mut pref_check = String::new();
    if let Some(raw) = preferred_binary.map(str::trim).filter(|s| !s.is_empty()) {
        if raw.chars().any(|c| c.is_control() || c == '\0') {
            return Err("Invalid remote binary path".to_string());
        }
        // Allow literal `$HOME/...` prefix returned by dry-run/fallback paths without letting
        // arbitrary shell metacharacters expand.
        if let Some(suffix) = raw.strip_prefix("$HOME/") {
            let suffix_q = sh_single_quote(suffix);
            pref_check = format!(
                "CAND=\"$HOME/\"'{raw_suffix}'; [ -x \"$CAND\" ] && BIN=\"$CAND\"; ",
                raw_suffix = suffix_q.trim_matches('\'')
            );
        } else {
            let q = sh_single_quote(raw);
            pref_check = format!("[ -x {q} ] && BIN={q}; ");
        }
    }

    let mut quoted_args = String::new();
    for arg in subcommand_args {
        if arg.chars().any(|c| c.is_control() || c == '\0') {
            return Err(format!("Invalid remote CLI argument: {arg:?}"));
        }
        quoted_args.push(' ');
        quoted_args.push_str(&sh_single_quote(arg));
    }

    // Search order: explicit preferred binary -> newest ~/.terminalx/bin/terminalx-serve-* -> PATH.
    Ok(format!(
        "BIN=''; {pref_check}\
         if [ -z \"$BIN\" ]; then \
           for f in $(ls -1t \"$HOME/.terminalx/bin\"/terminalx-serve-* 2>/dev/null || true); do \
             if [ -x \"$f\" ]; then BIN=\"$f\"; break; fi; \
           done; \
         fi; \
         if [ -z \"$BIN\" ]; then BIN=\"$(command -v terminalx-serve 2>/dev/null || true)\"; fi; \
         if [ -z \"$BIN\" ]; then echo 'terminalx-serve binary not found on remote host' >&2; exit 127; fi; \
         exec \"$BIN\"{quoted_args} --data-dir \"$HOME/.terminalx/data\""
    ))
}

/// Detect whether remote `terminalx-serve pair --ssh-accept` failed because the remote VM runs a
/// legacy `<0.2.52` binary that does not recognize `--ssh-accept`.
pub fn is_legacy_ssh_accept_unsupported(exit_code: Option<i32>, stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("usage: terminalx-serve pair") && !lower.contains("--ssh-accept") {
        return true;
    }
    if exit_code == Some(2)
        && (lower.contains("usage:")
            || lower.contains("unknown")
            || lower.contains("unrecognized")
            || lower.contains("--ssh-accept"))
    {
        return true;
    }
    false
}

/// Parsed first stdout line of `terminalx-serve pair --ssh-accept`.
#[derive(Debug, Clone)]
pub enum SshAcceptFirstLine {
    Code {
        code: Zeroizing<String>,
        expires_at: i64,
        host_name: Option<String>,
    },
    Error(String),
}

/// Parse line 1 emitted by `terminalx-serve pair --ssh-accept`.
pub fn parse_ssh_accept_first_line(line: &str) -> Result<SshAcceptFirstLine, String> {
    let val: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|_| "Unexpected non-JSON response from remote pair --ssh-accept".to_string())?;
    if val.get("status").and_then(|v| v.as_str()) == Some("error") {
        let msg = val
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Remote pair --ssh-accept reported an error");
        return Ok(SshAcceptFirstLine::Error(redact_ssh_output(msg)));
    }
    let Some(code_str) = val.get("code").and_then(|v| v.as_str()) else {
        return Err("Remote pair --ssh-accept response missing `code` field".to_string());
    };
    if !code_str.starts_with("txm2.") {
        return Err("Remote pair --ssh-accept returned an unrecognized pairing code format".to_string());
    }
    let expires_at = val
        .get("expiresAt")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let host_name = val
        .get("hostName")
        .and_then(|v| v.as_str())
        .map(String::from);
    Ok(SshAcceptFirstLine::Code {
        code: Zeroizing::new(code_str.to_string()),
        expires_at,
        host_name,
    })
}

/// Spawn a remote `ssh -T ... terminalx-serve pair --ssh-accept`, write `clientPublicKeyB64`
/// over stdin, and return `(child, stdout_reader, first_line)` or detect legacy `<0.2.52` fallback.
pub struct ActiveSshAcceptProcess {
    pub child: Child,
    pub stdout_reader: BufReader<std::process::ChildStdout>,
    pub first_code: Zeroizing<String>,
    pub expires_at: i64,
    pub host_name: Option<String>,
}

impl Drop for ActiveSshAcceptProcess {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

pub enum StartSshAcceptOutcome {
    Ready(ActiveSshAcceptProcess),
    LegacyFallback(String),
}

pub fn start_remote_ssh_accept(
    target: &str,
    ssh_port: Option<u16>,
    identity_file: Option<&str>,
    config_path: Option<&str>,
    preferred_binary: Option<&str>,
    client_public_key_b64: &str,
) -> Result<StartSshAcceptOutcome, String> {
    validate_ssh_target(target)?;
    if let Some(key) = identity_file.filter(|k| !k.is_empty()) {
        validate_identity_file_is_regular_file(key)?;
    }
    if let Some(cfg) = config_path.filter(|c| !c.is_empty()) {
        validate_config_path_is_regular_file(cfg)?;
    }

    let remote_cmd =
        build_remote_serve_exec_command(preferred_binary, &["pair", "--ssh-accept"])?;
    let ssh_args = build_ssh_exec_args(target, ssh_port, identity_file, config_path, &remote_cmd)?;

    let mut child = Command::new("ssh")
        .args(&ssh_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed spawning ssh for auto-pair on {target}: {e}"))?;

    // Send client X25519 public key strictly over stdin (never argv).
    let payload = Zeroizing::new(format!(
        "{}\n",
        serde_json::json!({ "clientPublicKeyB64": client_public_key_b64 })
    ));
    if let Some(mut stdin) = child.stdin.take() {
        if let Err(e) = stdin.write_all(payload.as_bytes()).and_then(|_| stdin.flush()) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Failed sending SSH auto-pair handshake over stdin: {e}"));
        }
        // Drop stdin so remote reads EOF cleanly after line 1.
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout pipe on SSH auto-pair child".to_string())?;
    let mut reader = BufReader::new(stdout);

    // Read line 1 with a bounded timeout on a helper thread so a stuck remote never hangs.
    let (tx, rx) = mpsc::channel();
    let reader_handle = std::thread::spawn(move || {
        let mut line = Zeroizing::new(String::new());
        let res = reader.read_line(&mut line).map(|n| (n, line));
        let _ = tx.send((reader, res));
    });

    let (reader, read_res) = match rx.recv_timeout(FIRST_EVENT_TIMEOUT) {
        Ok(pair) => {
            let _ = reader_handle.join();
            pair
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Timed out waiting for remote terminalx-serve pair --ssh-accept".to_string());
        }
    };

    let (bytes_read, line) = match read_res {
        Ok(v) => v,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Failed reading remote pair --ssh-accept output: {e}"));
        }
    };

    if bytes_read == 0 {
        let status = child.wait().ok();
        let stderr = read_stderr_redacted(&mut child);
        if let Some(host_key_err) =
            format_host_key_ssh_error(&stderr, target, ssh_port, config_path)
        {
            return Err(host_key_err);
        }
        let exit_code = status.and_then(|s| s.code());
        if is_legacy_ssh_accept_unsupported(exit_code, &stderr) {
            return Ok(StartSshAcceptOutcome::LegacyFallback(
                "Remote terminalx-serve does not support --ssh-accept (legacy <0.2.52). Active SSH tunnel is ready for manual code pairing.".to_string(),
            ));
        }
        let detail = if stderr.is_empty() {
            format!("remote process exited ({:?})", status)
        } else {
            stderr
        };
        return Err(format!("Remote SSH auto-pair failed: {detail}"));
    }

    match parse_ssh_accept_first_line(&line) {
        Ok(SshAcceptFirstLine::Code {
            code,
            expires_at,
            host_name,
        }) => Ok(StartSshAcceptOutcome::Ready(ActiveSshAcceptProcess {
            child,
            stdout_reader: reader,
            first_code: code,
            expires_at,
            host_name,
        })),
        Ok(SshAcceptFirstLine::Error(msg)) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(format!("Remote SSH auto-pair refused: {msg}"))
        }
        Err(parse_err) => {
            let status = child.wait().ok();
            let stderr = read_stderr_redacted(&mut child);
            let exit_code = status.and_then(|s| s.code());
            if is_legacy_ssh_accept_unsupported(exit_code, &stderr)
                || line.to_ascii_lowercase().contains("usage: terminalx-serve pair")
            {
                return Ok(StartSshAcceptOutcome::LegacyFallback(
                    "Remote terminalx-serve does not support --ssh-accept (legacy <0.2.52). Active SSH tunnel is ready for manual code pairing.".to_string(),
                ));
            }
            Err(redact_ssh_output(&format!("{parse_err}: {stderr}")))
        }
    }
}

/// Wait for `terminalx-serve pair --ssh-accept` to emit `{"status":"approved"}` and exit 0.
pub fn finish_remote_ssh_accept(mut proc: ActiveSshAcceptProcess) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(35);
    let mut line = Zeroizing::new(String::new());
    let mut saw_approved = false;

    loop {
        line.clear();
        match proc.stdout_reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(line.trim()) {
                    match val.get("status").and_then(|v| v.as_str()) {
                        Some("approved") => {
                            saw_approved = true;
                            break;
                        }
                        Some("error") => {
                            let msg = val
                                .get("message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("remote approval failed");
                            let _ = proc.child.kill();
                            let _ = proc.child.wait();
                            return Err(redact_ssh_output(msg));
                        }
                        _ => {}
                    }
                }
            }
            Err(_) => break,
        }
        if Instant::now() >= deadline {
            let _ = proc.child.kill();
            let _ = proc.child.wait();
            return Err("Timed out waiting for remote SSH auto-pair approval".to_string());
        }
    }

    let wait_deadline = Instant::now() + Duration::from_secs(5);
    let exit_status = loop {
        match proc.child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < wait_deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            _ => {
                let _ = proc.child.kill();
                break proc.child.wait().ok();
            }
        }
    };

    if saw_approved || exit_status.is_some_and(|s| s.success()) {
        return Ok(());
    }
    let stderr = read_stderr_redacted(&mut proc.child);
    let detail = if stderr.is_empty() {
        format!("remote process exited with {:?}", exit_status)
    } else {
        stderr
    };
    Err(format!("Remote SSH auto-pair did not approve: {detail}"))
}

fn read_stderr_redacted(child: &mut Child) -> String {
    let mut err = String::new();
    if let Some(stderr) = child.stderr.take() {
        let _ = stderr.take(4096).read_to_string(&mut err);
    }
    redact_ssh_output(err.trim())
}

// ---------------------------------------------------------------- Remote account login (`login --json`)

/// Request to start non-interactive `terminalx-serve login --json` on a remote SSH host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshRemoteLoginRequest {
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub ssh_port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub config_path: Option<String>,
    #[serde(default)]
    pub remote_port: Option<u16>,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
}

/// Immediate result returned by `ssh_remote_account_login` once `device_code` or `authenticated` is emitted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshRemoteLoginResult {
    pub login_id: String,
    pub already_authenticated: bool,
    pub verification_uri: Option<String>,
    pub verification_uri_complete: Option<String>,
    pub user_code: Option<String>,
    pub expires_in: Option<u64>,
    pub account: Option<String>,
    pub message: Option<String>,
}

/// Async status event emitted on [`SSH_REMOTE_LOGIN_STATUS_EVENT`] when device-code polling finishes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshRemoteLoginStatusEvent {
    pub login_id: String,
    pub status: String,
    pub account: Option<String>,
    pub message: Option<String>,
}

/// Parsed JSON event line from `terminalx-serve login --json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteLoginJsonLine {
    DeviceCode {
        verification_uri: String,
        verification_uri_complete: Option<String>,
        user_code: String,
        expires_in: Option<u64>,
    },
    Authenticated {
        account: Option<String>,
    },
    Error {
        message: String,
    },
}

pub fn parse_remote_login_line(line: &str) -> Result<RemoteLoginJsonLine, String> {
    let val: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|_| "Unexpected non-JSON output from remote login --json".to_string())?;
    match val.get("event").and_then(|v| v.as_str()) {
        Some("device_code") => {
            let verification_uri = val
                .get("verificationUri")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing verificationUri in device_code event".to_string())?
                .to_string();
            let verification_uri_complete = val
                .get("verificationUriComplete")
                .and_then(|v| v.as_str())
                .map(String::from);
            let user_code = val
                .get("userCode")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing userCode in device_code event".to_string())?
                .to_string();
            let expires_in = val.get("expiresIn").and_then(|v| v.as_u64());
            Ok(RemoteLoginJsonLine::DeviceCode {
                verification_uri,
                verification_uri_complete,
                user_code,
                expires_in,
            })
        }
        Some("authenticated") | Some("already_authenticated") => {
            let account = val.get("account").and_then(|v| {
                v.as_str().map(String::from).or_else(|| {
                    v.get("email")
                        .or_else(|| v.get("who"))
                        .and_then(|s| s.as_str())
                        .map(String::from)
                })
            });
            Ok(RemoteLoginJsonLine::Authenticated { account })
        }
        Some("error") => {
            let msg = val
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Remote login failed");
            Ok(RemoteLoginJsonLine::Error {
                message: redact_ssh_output(msg),
            })
        }
        other => Err(format!("Unexpected remote login event: {other:?}")),
    }
}

/// Start `terminalx-serve login --json` over SSH, returning as soon as `device_code` (or
/// `authenticated`) arrives, and monitoring completion in a background thread that invokes
/// `on_status` with the final result.
pub fn run_ssh_remote_account_login(
    req: &SshRemoteLoginRequest,
    on_status: impl Fn(SshRemoteLoginStatusEvent) + Send + 'static,
) -> Result<SshRemoteLoginResult, String> {
    let target = validate_ssh_target(&req.target)?;
    if let Some(key) = req.identity_file.as_deref().filter(|k| !k.is_empty()) {
        validate_identity_file_is_regular_file(key)?;
    }
    if let Some(cfg) = req.config_path.as_deref().filter(|c| !c.is_empty()) {
        validate_config_path_is_regular_file(cfg)?;
    }

    let remote_cmd =
        build_remote_serve_exec_command(req.binary_path.as_deref(), &["login", "--json"])?;
    let ssh_args = build_ssh_exec_args(
        target,
        req.ssh_port,
        req.identity_file.as_deref(),
        req.config_path.as_deref(),
        &remote_cmd,
    )?;

    let mut child = Command::new("ssh")
        .args(&ssh_args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed spawning ssh for remote login on {target}: {e}"))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout pipe on SSH login child".to_string())?;
    let mut reader = BufReader::new(stdout);
    let login_id = uuid::Uuid::new_v4().to_string();

    let (tx, rx) = mpsc::channel();
    let first_reader = std::thread::spawn(move || {
        let mut line = String::new();
        let res = reader.read_line(&mut line).map(|n| (n, line));
        let _ = tx.send((reader, res));
    });

    let (mut reader, read_res) = match rx.recv_timeout(FIRST_EVENT_TIMEOUT) {
        Ok(pair) => {
            let _ = first_reader.join();
            pair
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Timed out waiting for remote terminalx-serve login --json".to_string());
        }
    };

    let (bytes_read, line) = match read_res {
        Ok(v) => v,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Failed reading remote login output: {e}"));
        }
    };

    if bytes_read == 0 {
        let _ = child.wait();
        let stderr = read_stderr_redacted(&mut child);
        if let Some(host_key_err) = format_host_key_ssh_error(
            &stderr,
            target,
            req.ssh_port,
            req.config_path.as_deref(),
        ) {
            return Err(host_key_err);
        }
        if stderr.to_ascii_lowercase().contains("usage: terminalx-serve login") {
            return Err(
                "Remote terminalx-serve does not support `login --json` yet. Upgrade terminalx-serve on the VM to >=0.2.52."
                    .to_string(),
            );
        }
        return Err(if stderr.is_empty() {
            "Remote login exited before returning a device code".to_string()
        } else {
            format!("Remote login failed: {stderr}")
        });
    }

    match parse_remote_login_line(&line)? {
        RemoteLoginJsonLine::Authenticated { account } => {
            let _ = child.wait();
            Ok(SshRemoteLoginResult {
                login_id,
                already_authenticated: true,
                verification_uri: None,
                verification_uri_complete: None,
                user_code: None,
                expires_in: None,
                account,
                message: Some("Remote machine is already signed in.".to_string()),
            })
        }
        RemoteLoginJsonLine::Error { message } => {
            let _ = child.kill();
            let _ = child.wait();
            Err(message)
        }
        RemoteLoginJsonLine::DeviceCode {
            verification_uri,
            verification_uri_complete,
            user_code,
            expires_in,
        } => {
            let bg_login_id = login_id.clone();
            let max_wait = Duration::from_secs(
                expires_in
                    .unwrap_or(DEFAULT_LOGIN_MAX_WAIT_SECS)
                    .clamp(60, 900)
                    + 30,
            );

            // Watch the background SSH login process until authenticated/error or timeout.
            std::thread::spawn(move || {
                let deadline = Instant::now() + max_wait;
                let mut buf = String::new();
                let mut emitted = false;

                loop {
                    buf.clear();
                    match reader.read_line(&mut buf) {
                        Ok(0) => break,
                        Ok(_) => {
                            if let Ok(parsed) = parse_remote_login_line(&buf) {
                                match parsed {
                                    RemoteLoginJsonLine::Authenticated { account } => {
                                        on_status(SshRemoteLoginStatusEvent {
                                            login_id: bg_login_id.clone(),
                                            status: "authenticated".to_string(),
                                            account,
                                            message: None,
                                        });
                                        emitted = true;
                                        break;
                                    }
                                    RemoteLoginJsonLine::Error { message } => {
                                        on_status(SshRemoteLoginStatusEvent {
                                            login_id: bg_login_id.clone(),
                                            status: "error".to_string(),
                                            account: None,
                                            message: Some(message),
                                        });
                                        emitted = true;
                                        break;
                                    }
                                    RemoteLoginJsonLine::DeviceCode { .. } => {}
                                }
                            }
                        }
                        Err(_) => break,
                    }
                    if Instant::now() >= deadline {
                        break;
                    }
                }

                if matches!(child.try_wait(), Ok(None)) {
                    let _ = child.kill();
                }
                let exit = child.wait().ok();
                if !emitted {
                    let stderr = read_stderr_redacted(&mut child);
                    let msg = if !stderr.is_empty() {
                        stderr
                    } else if exit.is_some_and(|s| s.success()) {
                        "Remote login finished".to_string()
                    } else {
                        "Remote login expired or closed before completing".to_string()
                    };
                    on_status(SshRemoteLoginStatusEvent {
                        login_id: bg_login_id,
                        status: if exit.is_some_and(|s| s.success()) {
                            "authenticated".to_string()
                        } else {
                            "error".to_string()
                        },
                        account: None,
                        message: Some(msg),
                    });
                }
            });

            Ok(SshRemoteLoginResult {
                login_id,
                already_authenticated: false,
                verification_uri: Some(verification_uri),
                verification_uri_complete,
                user_code: Some(user_code),
                expires_in,
                account: None,
                message: None,
            })
        }
    }
}

// ---------------------------------------------------------------- Remote phone QR pair (`pair --phone --json`)

/// Request to start a remote `terminalx-serve pair --phone --json` session over SSH.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshStartPhonePairRequest {
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub ssh_port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub config_path: Option<String>,
    #[serde(default)]
    pub remote_port: Option<u16>,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
}

/// Immediate QR/link offer returned by `ssh_start_phone_pair`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPhonePairOffer {
    pub session_id: String,
    pub code: String,
    pub link: String,
    pub expires_at: i64,
}

/// Async event emitted on [`SSH_PHONE_PAIR_EVENT`] for an active phone-pair SSH session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPhonePairEvent {
    pub session_id: String,
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn default_true() -> bool {
    true
}

/// Request to approve or reject a pending phone pairing over an active SSH session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshApprovePhonePairRequest {
    pub session_id: String,
    #[serde(default = "default_true")]
    pub approve: bool,
}

/// Result of `ssh_approve_phone_pair`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshApprovePhonePairResult {
    pub session_id: String,
    pub approved: bool,
    pub status: String,
    pub message: Option<String>,
}

/// Parsed JSON event line from `terminalx-serve pair --phone --json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemotePhonePairJsonLine {
    Offer {
        code: String,
        link: String,
        expires_at: i64,
    },
    Pending {
        fingerprint: String,
        device_name: Option<String>,
    },
    Approved,
    Rejected,
    Expired,
    Error {
        message: String,
    },
}

pub fn parse_remote_phone_pair_line(line: &str) -> Result<RemotePhonePairJsonLine, String> {
    let val: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|_| "Unexpected non-JSON output from remote pair --phone --json".to_string())?;
    match val.get("event").and_then(|v| v.as_str()) {
        Some("offer") => {
            let link = val
                .get("link")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing `link` in phone pair offer".to_string())?
                .to_string();
            let code = val
                .get("code")
                .and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| link.clone());
            let expires_at = val
                .get("expiresAt")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            Ok(RemotePhonePairJsonLine::Offer {
                code,
                link,
                expires_at,
            })
        }
        Some("pending") => {
            let fingerprint = val
                .get("fingerprint")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing `fingerprint` in phone pair pending event".to_string())?
                .to_string();
            let device_name = val
                .get("deviceName")
                .and_then(|v| v.as_str())
                .map(String::from);
            Ok(RemotePhonePairJsonLine::Pending {
                fingerprint,
                device_name,
            })
        }
        Some("approved") => Ok(RemotePhonePairJsonLine::Approved),
        Some("rejected") => Ok(RemotePhonePairJsonLine::Rejected),
        Some("expired") => Ok(RemotePhonePairJsonLine::Expired),
        Some("error") => {
            let message = val
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Phone pairing failed");
            Ok(RemotePhonePairJsonLine::Error {
                message: redact_ssh_output(message),
            })
        }
        other => Err(format!("Unexpected phone pair event: {other:?}")),
    }
}

type PhonePairOutcome = (String, Option<String>);

struct PhonePairSessionHandle {
    stdin: Mutex<Option<ChildStdin>>,
    outcome_rx: Mutex<Option<mpsc::Receiver<PhonePairOutcome>>>,
    child: Arc<Mutex<Option<Child>>>,
}

fn phone_sessions() -> &'static Mutex<HashMap<String, Arc<PhonePairSessionHandle>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<PhonePairSessionHandle>>>> =
        OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Start `terminalx-serve pair --phone --json` over SSH, returning the QR/link offer immediately
/// and streaming `pending`/`approved`/`rejected`/`expired`/`error` events to `on_event`.
pub fn run_ssh_start_phone_pair(
    req: &SshStartPhonePairRequest,
    on_event: impl Fn(SshPhonePairEvent) + Send + 'static,
) -> Result<SshPhonePairOffer, String> {
    let target = validate_ssh_target(&req.target)?;
    if let Some(key) = req.identity_file.as_deref().filter(|k| !k.is_empty()) {
        validate_identity_file_is_regular_file(key)?;
    }
    if let Some(cfg) = req.config_path.as_deref().filter(|c| !c.is_empty()) {
        validate_config_path_is_regular_file(cfg)?;
    }

    let remote_cmd = build_remote_serve_exec_command(
        req.binary_path.as_deref(),
        &["pair", "--phone", "--json"],
    )?;
    let ssh_args = build_ssh_exec_args(
        target,
        req.ssh_port,
        req.identity_file.as_deref(),
        req.config_path.as_deref(),
        &remote_cmd,
    )?;

    let mut child = Command::new("ssh")
        .args(&ssh_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed spawning ssh for phone pair on {target}: {e}"))?;

    let stdin = child.stdin.take();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout pipe on SSH phone-pair child".to_string())?;
    let mut reader = BufReader::new(stdout);

    let (tx, rx) = mpsc::channel();
    let first_reader = std::thread::spawn(move || {
        let mut line = String::new();
        let res = reader.read_line(&mut line).map(|n| (n, line));
        let _ = tx.send((reader, res));
    });

    let (mut reader, read_res) = match rx.recv_timeout(FIRST_EVENT_TIMEOUT) {
        Ok(pair) => {
            let _ = first_reader.join();
            pair
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Timed out waiting for remote terminalx-serve pair --phone --json".to_string());
        }
    };

    let (bytes_read, line) = match read_res {
        Ok(v) => v,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Failed reading remote phone pair output: {e}"));
        }
    };

    if bytes_read == 0 {
        let _ = child.wait();
        let stderr = read_stderr_redacted(&mut child);
        if let Some(host_key_err) = format_host_key_ssh_error(
            &stderr,
            target,
            req.ssh_port,
            req.config_path.as_deref(),
        ) {
            return Err(host_key_err);
        }
        if stderr.to_ascii_lowercase().contains("usage: terminalx-serve pair") {
            return Err(
                "Remote terminalx-serve does not support `pair --phone --json` yet. Upgrade terminalx-serve on the VM to >=0.2.52."
                    .to_string(),
            );
        }
        return Err(if stderr.is_empty() {
            "Remote phone pair exited before returning a pairing offer".to_string()
        } else {
            format!("Remote phone pair failed: {stderr}")
        });
    }

    let (code, link, expires_at) = match parse_remote_phone_pair_line(&line)? {
        RemotePhonePairJsonLine::Offer {
            code,
            link,
            expires_at,
        } => (code, link, expires_at),
        RemotePhonePairJsonLine::Error { message } => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(message);
        }
        other => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "Expected phone pair offer as first event, got {other:?}"
            ));
        }
    };

    let session_id = uuid::Uuid::new_v4().to_string();
    let (outcome_tx, outcome_rx) = mpsc::channel();
    let shared_child = Arc::new(Mutex::new(Some(child)));
    let handle = Arc::new(PhonePairSessionHandle {
        stdin: Mutex::new(stdin),
        outcome_rx: Mutex::new(Some(outcome_rx)),
        child: shared_child.clone(),
    });

    phone_sessions()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(session_id.clone(), handle);

    let bg_session_id = session_id.clone();
    std::thread::spawn(move || {
        let mut buf = String::new();
        let mut final_outcome: Option<(String, Option<String>)> = None;

        loop {
            buf.clear();
            match reader.read_line(&mut buf) {
                Ok(0) => break,
                Ok(_) => {
                    if let Ok(parsed) = parse_remote_phone_pair_line(&buf) {
                        match parsed {
                            RemotePhonePairJsonLine::Pending {
                                fingerprint,
                                device_name,
                            } => {
                                on_event(SshPhonePairEvent {
                                    session_id: bg_session_id.clone(),
                                    event: "pending".to_string(),
                                    fingerprint: Some(fingerprint),
                                    device_name,
                                    message: None,
                                });
                            }
                            RemotePhonePairJsonLine::Approved => {
                                on_event(SshPhonePairEvent {
                                    session_id: bg_session_id.clone(),
                                    event: "approved".to_string(),
                                    fingerprint: None,
                                    device_name: None,
                                    message: None,
                                });
                                final_outcome = Some(("approved".to_string(), None));
                                break;
                            }
                            RemotePhonePairJsonLine::Rejected => {
                                on_event(SshPhonePairEvent {
                                    session_id: bg_session_id.clone(),
                                    event: "rejected".to_string(),
                                    fingerprint: None,
                                    device_name: None,
                                    message: None,
                                });
                                final_outcome = Some(("rejected".to_string(), None));
                                break;
                            }
                            RemotePhonePairJsonLine::Expired => {
                                on_event(SshPhonePairEvent {
                                    session_id: bg_session_id.clone(),
                                    event: "expired".to_string(),
                                    fingerprint: None,
                                    device_name: None,
                                    message: Some("Phone pairing code expired.".to_string()),
                                });
                                final_outcome = Some((
                                    "expired".to_string(),
                                    Some("Phone pairing code expired.".to_string()),
                                ));
                                break;
                            }
                            RemotePhonePairJsonLine::Error { message } => {
                                on_event(SshPhonePairEvent {
                                    session_id: bg_session_id.clone(),
                                    event: "error".to_string(),
                                    fingerprint: None,
                                    device_name: None,
                                    message: Some(message.clone()),
                                });
                                final_outcome = Some(("error".to_string(), Some(message)));
                                break;
                            }
                            RemotePhonePairJsonLine::Offer { .. } => {}
                        }
                    }
                }
                Err(_) => break,
            }
        }

        if let Some(mut c) = shared_child
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            if matches!(c.try_wait(), Ok(None)) {
                let _ = c.kill();
            }
            let _ = c.wait();
            if final_outcome.is_none() {
                let stderr = read_stderr_redacted(&mut c);
                let msg = if stderr.is_empty() {
                    Some("Phone pairing session ended".to_string())
                } else {
                    Some(stderr)
                };
                final_outcome = Some(("error".to_string(), msg));
            }
        }

        let _ = outcome_tx.send(
            final_outcome.unwrap_or_else(|| ("ended".to_string(), None)),
        );
        phone_sessions()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&bg_session_id);
    });

    Ok(SshPhonePairOffer {
        session_id,
        code,
        link,
        expires_at,
    })
}

/// Write `approve\n` or `reject\n` to an active `ssh_start_phone_pair` session and wait for
/// remote confirmation.
pub fn run_ssh_approve_phone_pair(
    req: &SshApprovePhonePairRequest,
) -> Result<SshApprovePhonePairResult, String> {
    let handle = phone_sessions()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&req.session_id)
        .ok_or_else(|| {
            format!(
                "No active phone pairing session found for sessionId {}",
                req.session_id
            )
        })?;

    let command = if req.approve { "approve\n" } else { "reject\n" };
    if let Some(mut stdin) = handle.stdin.lock().unwrap_or_else(|p| p.into_inner()).take() {
        let _ = stdin.write_all(command.as_bytes()).and_then(|_| stdin.flush());
        // Drop stdin after writing the decision.
    }

    let rx = handle
        .outcome_rx
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take();
    let (status, message) = match rx.and_then(|rx| rx.recv_timeout(PHONE_DECISION_TIMEOUT).ok()) {
        Some(outcome) => outcome,
        None => {
            // Reap the child cleanly if it did not exit within the decision timeout.
            if let Some(mut c) = handle
                .child
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
            {
                let _ = c.kill();
                let _ = c.wait();
            }
            if req.approve {
                return Err("Timed out waiting for remote host to confirm phone pairing approval".to_string());
            }
            ("rejected".to_string(), None)
        }
    };

    Ok(SshApprovePhonePairResult {
        session_id: req.session_id.clone(),
        approved: status == "approved",
        status,
        message,
    })
}

// ---------------------------------------------------------------- Desktop 1-Click Auto-Pair

#[cfg(feature = "desktop")]
mod desktop_autopair {
    use super::*;
    use crate::machines::store::{MachineRoute, PairedMachine, SshMachineTransport};
    use crate::machines::{MachinePairResult, Machines};
    use crate::ssh_fleet::deploy::{
        deploy_remote_serve, BinaryDeliveryStrategy, DeployRemoteServeRequest,
        DeployRemoteServeResult, OwnershipMode, DEFAULT_REMOTE_SERVE_PORT,
    };
    use crate::ssh_fleet::host_key::{trust_ssh_host_key, TrustSshHostKeyRequest};
    use crate::ssh_fleet::tunnel::{
        start_ssh_tunnel, SshTunnelStatus, StartSshTunnelRequest,
    };

    fn default_remote_port() -> u16 {
        DEFAULT_REMOTE_SERVE_PORT
    }

    fn default_launcher_id() -> String {
        "terminalx-desktop".to_string()
    }

    fn default_delivery() -> BinaryDeliveryStrategy {
        BinaryDeliveryStrategy::DownloadWithUploadFallback {
            download_url_template: String::new(),
            expected_sha256: None,
        }
    }

    /// Request payload for 1-click SSH deploy + ephemeral tunnel + auto-pairing into `Your machines`.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct SshConnectAndPairRequest {
        pub target: String,
        #[serde(default)]
        pub ssh_port: Option<u16>,
        #[serde(default)]
        pub identity_file: Option<String>,
        #[serde(default)]
        pub config_path: Option<String>,
        #[serde(default)]
        pub version: String,
        #[serde(default = "default_launcher_id")]
        pub launcher_id: String,
        #[serde(default = "default_remote_port")]
        pub remote_port: u16,
        #[serde(default)]
        pub local_port: Option<u16>,
        #[serde(default)]
        pub ownership_mode: OwnershipMode,
        #[serde(default = "default_delivery")]
        pub delivery: BinaryDeliveryStrategy,
        #[serde(default)]
        pub route: Option<MachineRoute>,
        #[serde(default)]
        pub trust_host_key: Option<TrustSshHostKeyRequest>,
    }

    /// Result payload of `ssh_connect_and_pair`.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct SshConnectAndPairResult {
        pub machine: Option<PairedMachine>,
        pub tunnel: Option<SshTunnelStatus>,
        pub deploy: DeployRemoteServeResult,
        pub fallback_to_manual_pair: bool,
        pub fallback_reason: Option<String>,
    }

    /// End-to-end 1-click SSH connect & auto-pair orchestrator:
    /// 1. Optionally writes user-approved first-time host key (`trustHostKey`) to `~/.ssh/known_hosts`.
    /// 2. Deploys/adopts loopback-only `terminalx-serve` over SSH (`StrictHostKeyChecking=yes`).
    /// 3. Opens an ephemeral local SSH tunnel (`127.0.0.1:<ephemeral> -> 127.0.0.1:<remotePort>`).
    /// 4. Runs `terminalx-serve pair --ssh-accept` over `ssh -T` with this installation's X25519
    ///    public key on stdin (never argv), returning `fallbackToManualPair: true` cleanly if the
    ///    remote VM runs a legacy `<0.2.52` daemon without `--ssh-accept`.
    /// 5. Pairs E2EE v2 over the active tunnel, waits for remote fingerprint-verified approval, and
    ///    persists `PairedMachine` with `ssh: Some(SshMachineTransport)` in `machines.json`.
    pub async fn ssh_connect_and_pair(
        req: SshConnectAndPairRequest,
        machines: Arc<Machines>,
    ) -> Result<SshConnectAndPairResult, String> {
        validate_ssh_target(&req.target)?;
        crate::ssh_fleet::deploy::validate_remote_port(req.remote_port)?;

        let deploy_req = DeployRemoteServeRequest {
            target: req.target.clone(),
            ssh_port: req.ssh_port,
            identity_file: req.identity_file.clone(),
            config_path: req.config_path.clone(),
            version: req.version.clone(),
            launcher_id: req.launcher_id.clone(),
            remote_port: req.remote_port,
            local_tunnel_port: req.local_port.unwrap_or(0),
            ownership_mode: req.ownership_mode,
            delivery: req.delivery.clone(),
            trust_host_key: None,
            dry_run: false,
        };

        let trust_req = req.trust_host_key.clone();
        let deploy = tokio::task::spawn_blocking(move || -> Result<DeployRemoteServeResult, String> {
            if let Some(trust) = trust_req {
                trust_ssh_host_key(&trust)?;
            }
            deploy_remote_serve(&deploy_req)
        })
        .await
        .map_err(|e| format!("SSH deploy task failed: {e}"))??;

        if !deploy.health_ok {
            return Ok(SshConnectAndPairResult {
                machine: None,
                tunnel: None,
                deploy,
                fallback_to_manual_pair: false,
                fallback_reason: None,
            });
        }

        let tunnel_req = StartSshTunnelRequest {
            target: req.target.clone(),
            ssh_port: req.ssh_port,
            identity_file: req.identity_file.clone(),
            config_path: req.config_path.clone(),
            remote_port: deploy.remote_port,
            local_port: req.local_port,
        };
        let tunnel = tokio::task::spawn_blocking(move || start_ssh_tunnel(&tunnel_req))
            .await
            .map_err(|e| format!("SSH tunnel task failed: {e}"))??;

        let machines_for_key = machines.clone();
        let client_pub_b64 = tokio::task::spawn_blocking(move || {
            machines_for_key
                .client_public_key_b64()
                .map_err(|e| format!("Failed loading client E2EE key: {e:#}"))
        })
        .await
        .map_err(|e| format!("Client key task failed: {e}"))??;

        let target_clone = req.target.clone();
        let ssh_port = req.ssh_port;
        let identity_file = req.identity_file.clone();
        let config_path = req.config_path.clone();
        let preferred_bin = Some(deploy.binary_path.clone());
        let accept_outcome = tokio::task::spawn_blocking(move || {
            start_remote_ssh_accept(
                &target_clone,
                ssh_port,
                identity_file.as_deref(),
                config_path.as_deref(),
                preferred_bin.as_deref(),
                &client_pub_b64,
            )
        })
        .await
        .map_err(|e| format!("SSH auto-pair start task failed: {e}"))??;

        let accept_proc = match accept_outcome {
            StartSshAcceptOutcome::Ready(proc) => proc,
            StartSshAcceptOutcome::LegacyFallback(reason) => {
                return Ok(SshConnectAndPairResult {
                    machine: None,
                    tunnel: Some(tunnel),
                    deploy,
                    fallback_to_manual_pair: true,
                    fallback_reason: Some(reason),
                });
            }
        };

        let raw_code = accept_proc.first_code.clone();
        let ssh_transport = SshMachineTransport {
            target: req.target.clone(),
            ssh_port: req.ssh_port,
            identity_file: req.identity_file.clone(),
            remote_port: deploy.remote_port,
            config_path: req.config_path.clone(),
        };
        let route = req.route.unwrap_or(MachineRoute::RelayAndNearby);

        // Run client-side E2EE pairing over the tunnel concurrently with remote fingerprint
        // verification + APPROVE on the `ssh -T` process.
        let remote_wait = tokio::task::spawn_blocking(move || finish_remote_ssh_accept(accept_proc));
        let pair_result = machines
            .pair_over_ssh_tunnel(
                raw_code.to_string(),
                tunnel.endpoint.clone(),
                ssh_transport,
                route,
            )
            .await
            .map_err(|e| redact_ssh_output(&format!("SSH auto-pairing failed: {e:#}")))?;

        let remote_res = remote_wait
            .await
            .map_err(|e| format!("SSH auto-pair remote task failed: {e}"))?;

        match pair_result {
            MachinePairResult::Paired { machine, .. } => {
                if let Err(err) = remote_res {
                    log::debug!(
                        "ssh_fleet: remote pair --ssh-accept post-approval note: {}",
                        redact_ssh_output(&err)
                    );
                }
                Ok(SshConnectAndPairResult {
                    machine: Some(*machine),
                    tunnel: Some(tunnel),
                    deploy,
                    fallback_to_manual_pair: false,
                    fallback_reason: None,
                })
            }
            MachinePairResult::NotPaired { reason, message, .. } => {
                let remote_detail = match remote_res {
                    Err(e) => format!(" (remote: {})", redact_ssh_output(&e)),
                    Ok(()) => String::new(),
                };
                Err(redact_ssh_output(&format!(
                    "SSH auto-pairing did not complete ({reason}): {message}{remote_detail}"
                )))
            }
        }
    }
}

#[cfg(feature = "desktop")]
pub use desktop_autopair::{
    ssh_connect_and_pair, SshConnectAndPairRequest, SshConnectAndPairResult,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_safe_remote_serve_exec_command_using_exec() {
        let cmd = build_remote_serve_exec_command(
            Some("/home/ubuntu/.terminalx/bin/terminalx-serve-0.2.52"),
            &["pair", "--ssh-accept"],
        )
        .unwrap();
        assert!(cmd.contains("exec \"$BIN\" 'pair' '--ssh-accept' --data-dir \"$HOME/.terminalx/data\""));
        assert!(cmd.contains("/home/ubuntu/.terminalx/bin/terminalx-serve-0.2.52"));
        assert!(build_remote_serve_exec_command(Some("/bad\npath"), &["login", "--json"]).is_err());
    }

    #[test]
    fn parses_ssh_accept_and_detects_legacy_fallback() {
        let line = r#"{"code":"txm2.AbCdEf12345","expiresAt":1790000000000,"hostName":"gpu-vm"}"#;
        match parse_ssh_accept_first_line(line).unwrap() {
            SshAcceptFirstLine::Code {
                code,
                expires_at,
                host_name,
            } => {
                assert_eq!(code.as_str(), "txm2.AbCdEf12345");
                assert_eq!(expires_at, 1790000000000);
                assert_eq!(host_name.as_deref(), Some("gpu-vm"));
            }
            other => panic!("expected Code, got {other:?}"),
        }

        let err_line = r#"{"status":"error","message":"code txm2.SecretLeak123 refused"}"#;
        match parse_ssh_accept_first_line(err_line).unwrap() {
            SshAcceptFirstLine::Error(msg) => {
                assert!(!msg.contains("SecretLeak123"), "{msg}");
                assert!(msg.contains("txm2.[REDACTED]"), "{msg}");
            }
            other => panic!("expected Error, got {other:?}"),
        }

        assert!(is_legacy_ssh_accept_unsupported(
            Some(2),
            "Usage: terminalx-serve pair [--phone] [--data-dir <dir>]\n"
        ));
        assert!(!is_legacy_ssh_accept_unsupported(
            Some(1),
            "terminalx-serve pair: permission denied"
        ));
    }

    #[test]
    fn parses_remote_login_and_phone_pair_json_lines() {
        let dc = parse_remote_login_line(
            r#"{"event":"device_code","verificationUri":"https://app.terminalx.ai/device","verificationUriComplete":"https://app.terminalx.ai/device?code=ABCD-1234","userCode":"ABCD-1234","expiresIn":600}"#,
        )
        .unwrap();
        assert_eq!(
            dc,
            RemoteLoginJsonLine::DeviceCode {
                verification_uri: "https://app.terminalx.ai/device".into(),
                verification_uri_complete: Some("https://app.terminalx.ai/device?code=ABCD-1234".into()),
                user_code: "ABCD-1234".into(),
                expires_in: Some(600),
            }
        );

        let auth = parse_remote_login_line(
            r#"{"event":"authenticated","account":"dev@example.com"}"#,
        )
        .unwrap();
        assert_eq!(
            auth,
            RemoteLoginJsonLine::Authenticated {
                account: Some("dev@example.com".into()),
            }
        );

        let offer = parse_remote_phone_pair_line(
            r#"{"event":"offer","code":"abc123","link":"terminalx://pair?code=abc123","expiresAt":1790000123456}"#,
        )
        .unwrap();
        assert_eq!(
            offer,
            RemotePhonePairJsonLine::Offer {
                code: "abc123".into(),
                link: "terminalx://pair?code=abc123".into(),
                expires_at: 1790000123456,
            }
        );

        let pending = parse_remote_phone_pair_line(
            r#"{"event":"pending","fingerprint":"CEF4·2468·FE26·9E4B","deviceName":"iPhone"}"#,
        )
        .unwrap();
        assert_eq!(
            pending,
            RemotePhonePairJsonLine::Pending {
                fingerprint: "CEF4·2468·FE26·9E4B".into(),
                device_name: Some("iPhone".into()),
            }
        );

        assert_eq!(
            parse_remote_phone_pair_line(r#"{"event":"approved"}"#).unwrap(),
            RemotePhonePairJsonLine::Approved
        );
        assert_eq!(
            parse_remote_phone_pair_line(r#"{"event":"rejected"}"#).unwrap(),
            RemotePhonePairJsonLine::Rejected
        );
        assert_eq!(
            parse_remote_phone_pair_line(r#"{"event":"expired"}"#).unwrap(),
            RemotePhonePairJsonLine::Expired
        );
    }
}
