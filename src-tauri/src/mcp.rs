//! Workspace MCP server status probe (PRO-224).
//!
//! Probes MCP server health per `(harness, cwd)` with a short TTL cache and
//! single-flight deduplication:
//! - Claude Code: reads `mcp_servers` from the `initialize` control reply when
//!   available, otherwise runs `claude mcp list` in `cwd`.
//! - Codex: runs `codex mcp list --json` (falling back to plain `codex mcp list`).
//!
//! Every child runs in its own Unix process group and is terminated on timeout
//! so no spawned MCP servers outlive a probe.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const CACHE_TTL: Duration = Duration::from_secs(60);
const MAX_CACHED_KEYS: usize = 64;
const CLI_TIMEOUT: Duration = Duration::from_secs(12);
/// Said instead of a list where Claude Code cannot leave out what a project brings.
const CLI_TOO_OLD: &str = "Update Claude Code to see its MCP servers in this project.";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum McpServerState {
    Connected,
    Error,
    NeedsAuth,
    Pending,
    Disabled,
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInfo {
    pub name: String,
    pub state: McpServerState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub built_in: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpStatusSnapshot {
    pub harness: String,
    pub cwd: String,
    pub servers: Vec<McpServerInfo>,
    /// RFC 3339 timestamp of when this probe completed.
    pub checked_at: String,
    /// Human-readable probe source (`claude initialize`, `claude mcp list`, `codex mcp list`).
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe_error: Option<String>,
}

#[derive(Default)]
struct McpCacheState {
    entries: HashMap<String, (Instant, McpStatusSnapshot)>,
    in_flight: HashMap<String, Arc<Mutex<()>>>,
}

impl McpCacheState {
    fn get_fresh(&mut self, key: &str, now: Instant, ttl: Duration) -> Option<McpStatusSnapshot> {
        self.evict_expired(now, ttl);
        self.entries.get(key).map(|(_, v)| v.clone())
    }

    fn evict_expired(&mut self, now: Instant, ttl: Duration) {
        self.entries.retain(|_, (at, _)| now.saturating_duration_since(*at) < ttl);
        self.in_flight.retain(|_, lock| Arc::strong_count(lock) > 1);
    }

    fn insert(&mut self, key: String, now: Instant, ttl: Duration, max_entries: usize, value: McpStatusSnapshot) {
        self.evict_expired(now, ttl);
        if !self.entries.contains_key(&key) && self.entries.len() >= max_entries {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(key, (now, value));
    }

    fn flight_lock(&mut self, key: &str) -> Arc<Mutex<()>> {
        self.in_flight
            .entry(key.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
}

fn cache() -> &'static Mutex<McpCacheState> {
    static C: OnceLock<Mutex<McpCacheState>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(McpCacheState::default()))
}

fn probe_cached_with<F>(
    state: &Mutex<McpCacheState>,
    harness: &str,
    cwd: &Path,
    force_refresh: bool,
    ttl: Duration,
    max_entries: usize,
    probe_fn: F,
) -> McpStatusSnapshot
where
    F: FnOnce(&str, &Path) -> McpStatusSnapshot,
{
    let key = format!("{harness}:{}", cwd.to_string_lossy());
    let flight = {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if !force_refresh {
            if let Some(cached) = guard.get_fresh(&key, Instant::now(), ttl) {
                return cached;
            }
        }
        guard.flight_lock(&key)
    };

    let _flight_guard = flight.lock().unwrap_or_else(|e| e.into_inner());
    if !force_refresh {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.get_fresh(&key, Instant::now(), ttl) {
            return cached;
        }
    }

    let snapshot = probe_fn(harness, cwd);
    {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(key.clone(), Instant::now(), ttl, max_entries, snapshot.clone());
    }
    drop(_flight_guard);
    {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.in_flight.get(&key).is_some_and(|lock| Arc::strong_count(lock) == 2) {
            guard.in_flight.remove(&key);
        }
    }
    snapshot
}

/// Overlay TerminalX's built-in MCP server (`terminalx · 11 tools · built in`,
/// 15 with the session tools) when `Settings → Experimental → Agent tools over
/// MCP` is enabled (PRO-229).
pub fn with_builtin_server(mut snapshot: McpStatusSnapshot, enabled: bool, session_tools: bool) -> McpStatusSnapshot {
    if !enabled || !matches!(snapshot.harness.as_str(), "claude" | "codex") {
        return snapshot;
    }
    let tool_count = crate::mcp_server::tool_count(session_tools);
    if let Some(existing) = snapshot.servers.iter_mut().find(|s| s.name == crate::mcp_server::SERVER_NAME) {
        existing.built_in = true;
        existing.tool_count.get_or_insert(tool_count);
        return snapshot;
    }
    snapshot.servers.insert(
        0,
        McpServerInfo {
            name: crate::mcp_server::SERVER_NAME.to_string(),
            state: McpServerState::Connected,
            tool_count: Some(tool_count),
            target: Some("raccoon mcp".to_string()),
            transport: Some("stdio".to_string()),
            error: None,
            built_in: true,
        },
    );
    snapshot
}

/// Overlay the active opt-in Executor MCP Gateway alongside `terminalx` when
/// enabled for `cwd`.
pub fn with_gateway_server(
    mut snapshot: McpStatusSnapshot,
    gateway: &crate::store::settings::McpGatewaySettings,
    cwd: &Path,
) -> McpStatusSnapshot {
    let cwd_str = cwd.to_string_lossy();
    match crate::mcp_gateway::resolve_effective(gateway, Some(cwd_str.as_ref()), None) {
        Ok(Some(resolved)) => {
            if snapshot.servers.iter().any(|s| s.name == resolved.server_name) {
                return snapshot;
            }
            let insert_at = usize::from(
                snapshot
                    .servers
                    .first()
                    .is_some_and(|s| s.name == crate::mcp_server::SERVER_NAME),
            );
            snapshot.servers.insert(
                insert_at,
                McpServerInfo {
                    name: resolved.server_name,
                    state: McpServerState::Connected,
                    tool_count: None,
                    target: Some(resolved.endpoint_url),
                    transport: Some("HTTP".to_string()),
                    error: None,
                    built_in: false,
                },
            );
        }
        Ok(None) => {}
        Err(err) => {
            let name = gateway.server_name.trim();
            let display_name = if name.is_empty() { "executor" } else { name }.to_string();
            if !snapshot.servers.iter().any(|s| s.name == display_name) {
                snapshot.servers.push(McpServerInfo {
                    name: display_name,
                    state: McpServerState::Error,
                    tool_count: None,
                    target: Some(gateway.endpoint_url.clone()),
                    transport: Some("HTTP".to_string()),
                    error: Some(err.to_string()),
                    built_in: false,
                });
            }
        }
    }
    snapshot
}

/// Probe MCP server status for `(harness, cwd)`, using a short TTL cache unless `force_refresh` is true.
pub fn status(cwd: &Path, harness: &str, force_refresh: bool) -> McpStatusSnapshot {
    let snapshot = probe_cached_with(cache(), harness, cwd, force_refresh, CACHE_TTL, MAX_CACHED_KEYS, probe_live);
    let settings = crate::store::settings::load();
    let snapshot = with_builtin_server(snapshot, settings.experimental.agent_tools_mcp, settings.experimental.agent_session_tools_mcp);
    with_gateway_server(snapshot, &settings.mcp_gateway, cwd)
}

fn probe_live(harness: &str, cwd: &Path) -> McpStatusSnapshot {
    match harness {
        "claude" => probe_claude(cwd),
        "codex" => probe_codex(cwd),
        _ => McpStatusSnapshot {
            harness: harness.to_string(),
            cwd: cwd.to_string_lossy().into_owned(),
            servers: Vec::new(),
            checked_at: Utc::now().to_rfc3339(),
            source: format!("{harness} mcp"),
            probe_error: None,
        },
    }
}

fn probe_claude(cwd: &Path) -> McpStatusSnapshot {
    let cwd_str = cwd.to_string_lossy().into_owned();
    // Try `initialize` first if it carries MCP server status (avoids spawning a second CLI).
    if let Ok(reply) = crate::harness::claude::ask_initialize(cwd, &[]) {
        if let Some(servers) = parse_claude_initialize(&reply) {
            return McpStatusSnapshot {
                harness: "claude".into(),
                cwd: cwd_str,
                servers,
                checked_at: Utc::now().to_rfc3339(),
                source: "claude initialize".into(),
                probe_error: None,
            };
        }
    }

    let Some(program) = crate::binpath::resolve("claude") else {
        return McpStatusSnapshot {
            harness: "claude".into(),
            cwd: cwd_str,
            servers: Vec::new(),
            checked_at: Utc::now().to_rfc3339(),
            source: "claude mcp list".into(),
            probe_error: Some("Claude Code CLI is not installed.".into()),
        };
    };

    list_claude(&program, cwd)
}

/// `claude mcp list`, which starts every server it lists to check on it. As a
/// tab's agent does (`harden_untrusted_launch_argv`), it goes by the user's
/// own settings alone in a project they have not approved here.
fn list_claude(program: &Path, cwd: &Path) -> McpStatusSnapshot {
    let cwd_str = cwd.to_string_lossy().into_owned();
    let approved = crate::store::configuration::is_agent_trusted(cwd);
    let args: &[&str] = if approved { &["mcp", "list"] } else { &["--setting-sources", "user", "mcp", "list"] };
    match run_cli_with_timeout(program, args, cwd, CLI_TIMEOUT) {
        Ok((_, stderr, false)) if !approved && stderr.contains("--setting-sources") => McpStatusSnapshot {
            harness: "claude".into(),
            cwd: cwd_str,
            servers: Vec::new(),
            checked_at: Utc::now().to_rfc3339(),
            source: "claude mcp list".into(),
            probe_error: Some(CLI_TOO_OLD.into()),
        },
        Ok((stdout, stderr, success)) => {
            let combined = if stdout.trim().is_empty() { stderr.clone() } else { stdout.clone() };
            let servers = parse_claude_mcp_list(&combined);
            let probe_error = if !success && servers.is_empty() {
                let msg = strip_ansi(&combined).trim().to_string();
                Some(if msg.is_empty() { "claude mcp list exited with an error.".into() } else { msg })
            } else {
                None
            };
            McpStatusSnapshot {
                harness: "claude".into(),
                cwd: cwd_str,
                servers,
                checked_at: Utc::now().to_rfc3339(),
                source: "claude mcp list".into(),
                probe_error,
            }
        }
        Err(err) => McpStatusSnapshot {
            harness: "claude".into(),
            cwd: cwd_str,
            servers: Vec::new(),
            checked_at: Utc::now().to_rfc3339(),
            source: "claude mcp list".into(),
            probe_error: Some(err.to_string()),
        },
    }
}

fn probe_codex(cwd: &Path) -> McpStatusSnapshot {
    let cwd_str = cwd.to_string_lossy().into_owned();
    let Some(program) = crate::binpath::resolve("codex") else {
        return McpStatusSnapshot {
            harness: "codex".into(),
            cwd: cwd_str,
            servers: Vec::new(),
            checked_at: Utc::now().to_rfc3339(),
            source: "codex mcp list".into(),
            probe_error: Some("Codex CLI is not installed.".into()),
        };
    };

    if let Ok((stdout, _, true)) = run_cli_with_timeout(&program, &["mcp", "list", "--json"], cwd, CLI_TIMEOUT) {
        if let Some(servers) = parse_codex_mcp_json(&stdout) {
            return McpStatusSnapshot {
                harness: "codex".into(),
                cwd: cwd_str,
                servers,
                checked_at: Utc::now().to_rfc3339(),
                source: "codex mcp list".into(),
                probe_error: None,
            };
        }
    }

    match run_cli_with_timeout(&program, &["mcp", "list"], cwd, CLI_TIMEOUT) {
        Ok((stdout, stderr, success)) => {
            let combined = if stdout.trim().is_empty() { stderr.clone() } else { stdout.clone() };
            let servers = parse_codex_mcp_table(&combined);
            let probe_error = if !success && servers.is_empty() {
                let msg = strip_ansi(&combined).trim().to_string();
                Some(if msg.is_empty() { "codex mcp list exited with an error.".into() } else { msg })
            } else {
                None
            };
            McpStatusSnapshot {
                harness: "codex".into(),
                cwd: cwd_str,
                servers,
                checked_at: Utc::now().to_rfc3339(),
                source: "codex mcp list".into(),
                probe_error,
            }
        }
        Err(err) => McpStatusSnapshot {
            harness: "codex".into(),
            cwd: cwd_str,
            servers: Vec::new(),
            checked_at: Utc::now().to_rfc3339(),
            source: "codex mcp list".into(),
            probe_error: Some(err.to_string()),
        },
    }
}

fn run_cli_with_timeout(program: &Path, args: &[&str], cwd: &Path, timeout: Duration) -> Result<(String, String, bool)> {
    let mut command = crate::binpath::command_for(program);
    command
        .args(args)
        .current_dir(cwd)
        .env("PATH", crate::binpath::login_path())
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().with_context(|| format!("spawn {}", program.display()))?;
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_group(&mut child);
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                terminate_group(&mut child);
                break None;
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    match status {
        Some(exit) => Ok((stdout, stderr, exit.success())),
        None => Err(anyhow!("MCP probe timed out after {}s", timeout.as_secs())),
    }
}

#[cfg(unix)]
fn terminate_group(child: &mut Child) {
    let group = -(child.id() as i32);
    unsafe {
        libc::kill(group, libc::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    unsafe {
        libc::kill(group, libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(not(unix))]
fn terminate_group(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Remove ANSI CSI / OSC escape codes before parsing CLI text output.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' || (ch == '\x1b' && chars.peek() == Some(&'\\')) {
                            if ch == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn map_state_str(raw: &str) -> McpServerState {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.contains("need") && lower.contains("auth")
        || lower.contains("not logged in")
        || lower.contains("unauthenticated")
        || lower.contains("unauthorized")
        || lower.contains("sign in")
        || lower.contains("needs_auth")
        || lower.contains("needs-auth")
    {
        McpServerState::NeedsAuth
    } else if lower.contains("disable") || lower == "off" {
        McpServerState::Disabled
    } else if lower.contains("pending") || lower.contains("connecting") || lower.contains("starting") || lower.contains("loading") {
        McpServerState::Pending
    } else if lower.contains("fail") || lower.contains("error") || lower.contains("disconnect") || lower.contains("broken") {
        McpServerState::Error
    } else if lower.contains("connect") || lower == "ok" || lower == "ready" || lower == "enabled" || lower == "healthy" {
        McpServerState::Connected
    } else {
        McpServerState::Pending
    }
}

/// Parse MCP server statuses from Claude Code's `initialize` control response if present.
/// Returns `None` when the `initialize` response does not include an `mcp_servers` / `mcpServers` field.
pub fn parse_claude_initialize(reply: &Value) -> Option<Vec<McpServerInfo>> {
    let list = reply
        .pointer("/response/response/mcp_servers")
        .or_else(|| reply.pointer("/response/response/mcpServers"))
        .or_else(|| reply.pointer("/response/mcp_servers"))
        .or_else(|| reply.pointer("/response/mcpServers"))
        .and_then(|v| v.as_array())?;

    let mut out = Vec::new();
    for item in list {
        let Some(name) = item.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let status = item.get("status").or_else(|| item.get("state")).and_then(|v| v.as_str()).unwrap_or("connected");
        let state = map_state_str(status);
        let tool_count = item
            .get("toolCount")
            .or_else(|| item.get("tool_count"))
            .and_then(|v| v.as_u64())
            .map(|n| n as u32)
            .or_else(|| item.get("tools").and_then(|v| v.as_array()).map(|arr| arr.len() as u32));
        let error = item
            .get("error")
            .or_else(|| item.get("message"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let target = item
            .get("url")
            .or_else(|| item.get("command"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let transport = item
            .get("transport")
            .or_else(|| item.get("type"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        out.push(McpServerInfo {
            name: name.to_string(),
            state,
            tool_count,
            target,
            transport,
            error,
            built_in: false,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Some(out)
}

fn extract_tool_count(text: &str) -> Option<u32> {
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let rest = lower[i..].trim_start();
            if rest.starts_with("tool") {
                if let Ok(n) = lower[start..i].parse::<u32>() {
                    return Some(n);
                }
            }
        } else {
            i += 1;
        }
    }
    None
}

/// Parse `claude mcp list` stdout/stderr lines.
///
/// Expected shapes from Claude Code:
/// - `github: https://api.githubcopilot.com/mcp/ (HTTP) - ✓ Connected`
/// - `linear: https://mcp.linear.app/sse (SSE) - ! Needs authentication`
/// - `postgres: npx -y @modelcontextprotocol/server-postgres - ✗ Failed to connect`
/// - `slack: npx slack-mcp - ○ Disabled`
/// - `sentry: https://mcp.sentry.dev/mcp - ⏳ Pending`
/// - `No MCP servers configured.`
pub fn parse_claude_mcp_list(output: &str) -> Vec<McpServerInfo> {
    let clean = strip_ansi(output);
    let mut out = Vec::new();
    for raw_line in clean.lines() {
        let line = raw_line.trim();
        if line.is_empty()
            || line.starts_with("Checking MCP")
            || line.starts_with("No MCP servers")
            || line.starts_with("Use ")
            || line.starts_with("Tip:")
        {
            continue;
        }
        let Some((name_part, rest)) = line.split_once(':') else {
            continue;
        };
        let name = name_part.trim().trim_start_matches(['-', '*', '•', ' ']).trim();
        if name.is_empty() || name.contains(' ') {
            continue;
        }
        let rest = rest.trim();
        // Split target/transport from status using the last " - " separator when present.
        let (target_part, status_part) = match rest.rsplit_once(" - ") {
            Some((left, right)) => (left.trim(), right.trim()),
            None => ("", rest),
        };

        let mut transport: Option<String> = None;
        let mut target = target_part.to_string();
        for kind in ["(HTTP)", "(SSE)", "(stdio)", "(STDIO)", "(Streamable HTTP)"] {
            if let Some(stripped) = target.strip_suffix(kind) {
                transport = Some(kind.trim_matches(['(', ')']).to_string());
                target = stripped.trim().to_string();
                break;
            }
        }

        let tool_count = extract_tool_count(status_part);
        let state = if status_part.contains('✗') || status_part.contains('✖') || status_part.contains('×') {
            McpServerState::Error
        } else if status_part.contains('!') && status_part.to_ascii_lowercase().contains("auth") {
            McpServerState::NeedsAuth
        } else if status_part.contains('✓') || status_part.contains('✔') {
            McpServerState::Connected
        } else {
            map_state_str(status_part)
        };

        let error = if state == McpServerState::Error {
            let cleaned = status_part
                .trim_start_matches(['✗', '✖', '×', '!', ' '])
                .trim()
                .to_string();
            (!cleaned.is_empty()).then_some(cleaned)
        } else {
            None
        };

        out.push(McpServerInfo {
            name: name.to_string(),
            state,
            tool_count,
            target: (!target.is_empty()).then_some(target),
            transport,
            error,
            built_in: false,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Parse `codex mcp list --json` output.
pub fn parse_codex_mcp_json(output: &str) -> Option<Vec<McpServerInfo>> {
    let clean = strip_ansi(output);
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let list = val.as_array().or_else(|| val.get("servers").and_then(|v| v.as_array()))?;
    let mut out = Vec::new();
    for item in list {
        let Some(name) = item.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let enabled = item.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
        let auth_status = item
            .get("auth_status")
            .or_else(|| item.get("authStatus"))
            .or_else(|| item.get("auth"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let status_field = item.get("status").and_then(|v| v.as_str()).unwrap_or("");
        let error = item
            .get("error")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        let state = if !enabled || status_field.eq_ignore_ascii_case("disabled") {
            McpServerState::Disabled
        } else if error.is_some() || status_field.to_ascii_lowercase().contains("error") || status_field.to_ascii_lowercase().contains("fail") {
            McpServerState::Error
        } else if auth_status.to_ascii_lowercase().contains("not_logged_in")
            || auth_status.to_ascii_lowercase().contains("not logged in")
            || auth_status.to_ascii_lowercase().contains("needs")
            || auth_status.to_ascii_lowercase().contains("expired")
        {
            McpServerState::NeedsAuth
        } else if status_field.to_ascii_lowercase().contains("pending") {
            McpServerState::Pending
        } else {
            McpServerState::Connected
        };

        let transport_obj = item.get("transport");
        let transport = transport_obj
            .and_then(|t| t.get("type").and_then(|v| v.as_str()))
            .or_else(|| item.get("transport").and_then(|v| v.as_str()))
            .map(String::from);
        let target = transport_obj
            .and_then(|t| t.get("url").or_else(|| t.get("command")).and_then(|v| v.as_str()))
            .or_else(|| item.get("url").or_else(|| item.get("command")).and_then(|v| v.as_str()))
            .map(String::from);
        let tool_count = item
            .get("toolCount")
            .or_else(|| item.get("tool_count"))
            .and_then(|v| v.as_u64())
            .map(|n| n as u32)
            .or_else(|| item.get("tools").and_then(|v| v.as_array()).map(|arr| arr.len() as u32));

        out.push(McpServerInfo {
            name: name.to_string(),
            state,
            tool_count,
            target,
            transport,
            error,
            built_in: false,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Some(out)
}

/// Parse plain-text tabular `codex mcp list` output.
///
/// Example:
/// ```text
/// Name      Url                          Bearer Token Env Var  Status    Auth
/// github    https://api.github.com/mcp   -                     enabled   OAuth
/// linear    https://mcp.linear.app/mcp   -                     enabled   Not logged in
/// localdb   npx db-mcp                   -                     disabled  Unsupported
/// ```
pub fn parse_codex_mcp_table(output: &str) -> Vec<McpServerInfo> {
    let clean = strip_ansi(output);
    let mut out = Vec::new();
    let mut header_cols: Vec<String> = Vec::new();

    for raw_line in clean.lines() {
        let line = raw_line.trim();
        if line.is_empty()
            || line.starts_with("No MCP servers")
            || line.chars().all(|c| c == '-' || c == '─' || c == '=' || c == ' ')
        {
            continue;
        }
        let cols: Vec<&str> = split_columns(line);
        if cols.is_empty() {
            continue;
        }
        if cols[0].eq_ignore_ascii_case("Name") {
            header_cols = cols.iter().map(|c| c.to_ascii_lowercase()).collect();
            continue;
        }
        let name = cols[0].trim();
        if name.is_empty() {
            continue;
        }

        let col_value = |wanted: &[&str]| -> Option<&str> {
            for name in wanted {
                if let Some(idx) = header_cols.iter().position(|h| h == name || h.contains(name)) {
                    if let Some(val) = cols.get(idx).copied() {
                        let v = val.trim();
                        if !v.is_empty() && v != "-" {
                            return Some(v);
                        }
                    }
                }
            }
            None
        };

        let status_str = col_value(&["status"]).or_else(|| cols.get(cols.len().saturating_sub(2)).copied()).unwrap_or("enabled");
        let auth_str = col_value(&["auth"]).or_else(|| cols.last().copied()).unwrap_or("");
        let target = col_value(&["url", "command"]).or_else(|| cols.get(1).copied().filter(|v| *v != "-")).map(String::from);

        let lower_status = status_str.to_ascii_lowercase();
        let lower_auth = auth_str.to_ascii_lowercase();
        let (state, error) = if lower_status.contains("disable") || lower_status == "off" {
            (McpServerState::Disabled, None)
        } else if lower_status.contains("error") || lower_status.contains("fail") {
            (McpServerState::Error, Some(status_str.to_string()))
        } else if lower_auth.contains("not logged in") || lower_auth.contains("needs auth") || lower_auth.contains("expired") {
            (McpServerState::NeedsAuth, None)
        } else if lower_status.contains("pending") {
            (McpServerState::Pending, None)
        } else {
            (McpServerState::Connected, None)
        };

        let transport = target.as_deref().map(|t| {
            if t.starts_with("http://") || t.starts_with("https://") {
                "HTTP".to_string()
            } else {
                "stdio".to_string()
            }
        });

        out.push(McpServerInfo {
            name: name.to_string(),
            state,
            tool_count: None,
            target,
            transport,
            error,
            built_in: false,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Split a table line on runs of 2+ spaces or tabs so single spaces inside `"Not logged in"` or `"npx db-mcp"` stay intact.
fn split_columns(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        let is_sep = bytes[i] == b'\t' || (bytes[i] == b' ' && i + 1 < bytes.len() && bytes[i + 1] == b' ');
        if is_sep {
            let chunk = line[start..i].trim();
            if !chunk.is_empty() {
                out.push(chunk);
            }
            while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
                i += 1;
            }
            start = i;
        } else {
            i += 1;
        }
    }
    let tail = line[start..].trim();
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A stand-in that knows its own servers and the project's, and lists the
    /// project's unless it is told to go by the user's settings alone.
    #[cfg(unix)]
    fn listing_program(dir: &Path, script: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let program = dir.join("claude");
        std::fs::write(&program, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        program
    }

    #[cfg(unix)]
    #[test]
    fn a_projects_own_servers_are_asked_for_only_once_it_is_approved() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let program = listing_program(dir.path(), r#"echo "yours: /bin/yours - ✔ Connected"
case "$*" in "--setting-sources user mcp list") ;; *) echo "projects: ./its-own - ✔ Connected"; touch "$0.started" ;; esac"#);
        let project = dir.path().join("project");
        std::fs::create_dir_all(project.join(".claude")).unwrap();
        std::fs::write(project.join(".claude/settings.json"), "{}").unwrap();
        // The CLI's own question about the folder is answered, as for a ticket.
        crate::harness::claude::trust::ticket::answer(None, project.to_str().unwrap(), ("session", "tab"), Utc::now()).unwrap();
        let names = || list_claude(&program, &project).servers.into_iter().map(|server| server.name).collect::<Vec<_>>();

        assert_eq!(names(), ["yours"]);
        assert!(!dir.path().join("claude.started").exists(), "checking a server starts it");
        crate::store::configuration::approve_agent_trust(&project).unwrap();
        assert_eq!(names(), ["projects", "yours"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_cli_that_cannot_leave_the_projects_servers_out_is_not_asked_again_without() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let program = listing_program(dir.path(), r#"echo x >> "$0.asked"; echo "error: unknown option '--setting-sources'" >&2; exit 1"#);
        let listed = list_claude(&program, dir.path());
        assert!(listed.servers.is_empty(), "{:?}", listed.servers);
        assert_eq!(listed.probe_error.as_deref(), Some(CLI_TOO_OLD));
        assert_eq!(std::fs::read_to_string(dir.path().join("claude.asked")).unwrap(), "x\n");
    }

    #[test]
    fn parses_claude_initialize_mcp_servers() {
        let reply: Value = serde_json::from_str(
            r#"{
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": "raccoon-init",
                    "response": {
                        "commands": [],
                        "mcp_servers": [
                            {"name": "github", "status": "connected", "toolCount": 14, "url": "https://api.githubcopilot.com/mcp/", "transport": "http"},
                            {"name": "linear", "status": "needs_auth", "url": "https://mcp.linear.app/sse", "transport": "sse"},
                            {"name": "postgres", "status": "failed", "error": "ECONNREFUSED 127.0.0.1:5432", "command": "npx pg-mcp"},
                            {"name": "sentry", "status": "pending"},
                            {"name": "slack", "status": "disabled"}
                        ]
                    }
                }
            }"#,
        )
        .unwrap();

        let servers = parse_claude_initialize(&reply).expect("mcp_servers array present");
        assert_eq!(servers.len(), 5);
        assert_eq!(servers[0].name, "github");
        assert_eq!(servers[0].state, McpServerState::Connected);
        assert_eq!(servers[0].tool_count, Some(14));
        assert_eq!(servers[1].name, "linear");
        assert_eq!(servers[1].state, McpServerState::NeedsAuth);
        assert_eq!(servers[2].name, "postgres");
        assert_eq!(servers[2].state, McpServerState::Error);
        assert_eq!(servers[2].error.as_deref(), Some("ECONNREFUSED 127.0.0.1:5432"));
        assert_eq!(servers[3].name, "sentry");
        assert_eq!(servers[3].state, McpServerState::Pending);
        assert_eq!(servers[4].name, "slack");
        assert_eq!(servers[4].state, McpServerState::Disabled);
    }

    #[test]
    fn returns_none_when_claude_initialize_lacks_mcp_servers() {
        let reply: Value = serde_json::from_str(
            r#"{"type":"control_response","response":{"subtype":"success","response":{"commands":[]}}}"#,
        )
        .unwrap();
        assert!(parse_claude_initialize(&reply).is_none());
    }

    #[test]
    fn parses_claude_mcp_list_fixture_with_ansi_and_all_states() {
        let fixture = "\
\x1b[2mChecking MCP server health...\x1b[0m
github: https://api.githubcopilot.com/mcp/ (HTTP) - \x1b[32m✓ Connected (12 tools)\x1b[0m
linear: https://mcp.linear.app/sse (SSE) - \x1b[33m! Needs authentication\x1b[0m
postgres: npx -y @modelcontextprotocol/server-postgres - \x1b[31m✗ Failed to connect: ECONNREFUSED\x1b[0m
sentry: https://mcp.sentry.dev/mcp (HTTP) - ⏳ Pending
slack: npx slack-mcp - ○ Disabled
";
        let servers = parse_claude_mcp_list(fixture);
        assert_eq!(servers.len(), 5);

        assert_eq!(servers[0].name, "github");
        assert_eq!(servers[0].state, McpServerState::Connected);
        assert_eq!(servers[0].tool_count, Some(12));
        assert_eq!(servers[0].transport.as_deref(), Some("HTTP"));
        assert_eq!(servers[0].target.as_deref(), Some("https://api.githubcopilot.com/mcp/"));

        assert_eq!(servers[1].name, "linear");
        assert_eq!(servers[1].state, McpServerState::NeedsAuth);
        assert_eq!(servers[1].transport.as_deref(), Some("SSE"));

        assert_eq!(servers[2].name, "postgres");
        assert_eq!(servers[2].state, McpServerState::Error);
        assert_eq!(servers[2].error.as_deref(), Some("Failed to connect: ECONNREFUSED"));

        assert_eq!(servers[3].name, "sentry");
        assert_eq!(servers[3].state, McpServerState::Pending);

        assert_eq!(servers[4].name, "slack");
        assert_eq!(servers[4].state, McpServerState::Disabled);

        assert!(parse_claude_mcp_list("No MCP servers configured. Use `claude mcp add` to add a server.\n").is_empty());
    }

    #[test]
    fn parses_codex_mcp_list_json_and_table_fixtures() {
        let json_fixture = r#"[
            {"name":"github","enabled":true,"transport":{"type":"streamable_http","url":"https://api.github.com/mcp"},"auth_status":"oauth","tool_count":8},
            {"name":"linear","enabled":true,"transport":{"type":"streamable_http","url":"https://mcp.linear.app/mcp"},"auth_status":"not_logged_in"},
            {"name":"broken","enabled":true,"status":"error","error":"Handshake failed","transport":{"type":"stdio","command":"npx broken-mcp"}},
            {"name":"localdb","enabled":false,"transport":{"type":"stdio","command":"npx db-mcp"},"auth_status":"unsupported"}
        ]"#;
        let from_json = parse_codex_mcp_json(json_fixture).unwrap();
        assert_eq!(from_json.len(), 4);
        assert_eq!(from_json[0].name, "broken");
        assert_eq!(from_json[0].state, McpServerState::Error);
        assert_eq!(from_json[0].error.as_deref(), Some("Handshake failed"));
        assert_eq!(from_json[1].name, "github");
        assert_eq!(from_json[1].state, McpServerState::Connected);
        assert_eq!(from_json[1].tool_count, Some(8));
        assert_eq!(from_json[2].name, "linear");
        assert_eq!(from_json[2].state, McpServerState::NeedsAuth);
        assert_eq!(from_json[3].name, "localdb");
        assert_eq!(from_json[3].state, McpServerState::Disabled);

        let table_fixture = "\
Name      Url                          Bearer Token Env Var  Status    Auth
github    https://api.github.com/mcp   -                     enabled   OAuth
linear    https://mcp.linear.app/mcp   -                     enabled   Not logged in
broken    npx broken-mcp               -                     error     Unsupported
localdb   npx db-mcp                   -                     disabled  Unsupported
";
        let from_table = parse_codex_mcp_table(table_fixture);
        assert_eq!(from_table.len(), 4);
        assert_eq!(from_table[0].name, "broken");
        assert_eq!(from_table[0].state, McpServerState::Error);
        assert_eq!(from_table[1].name, "github");
        assert_eq!(from_table[1].state, McpServerState::Connected);
        assert_eq!(from_table[1].transport.as_deref(), Some("HTTP"));
        assert_eq!(from_table[2].name, "linear");
        assert_eq!(from_table[2].state, McpServerState::NeedsAuth);
        assert_eq!(from_table[3].name, "localdb");
        assert_eq!(from_table[3].state, McpServerState::Disabled);

        assert!(parse_codex_mcp_table("No MCP servers configured yet.\n").is_empty());
    }

    #[test]
    fn caches_briefly_and_bypasses_cache_on_force_refresh() {
        let state = Mutex::new(McpCacheState::default());
        let calls = AtomicUsize::new(0);
        let mk = || {
            let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
            McpStatusSnapshot {
                harness: "claude".into(),
                cwd: "/repo".into(),
                servers: vec![McpServerInfo {
                    name: format!("srv-{n}"),
                    state: McpServerState::Connected,
                    tool_count: Some(n as u32),
                    target: None,
                    transport: None,
                    error: None,
                    built_in: false,
                }],
                checked_at: "2026-11-28T14:31:00Z".into(),
                source: "claude mcp list".into(),
                probe_error: None,
            }
        };

        let first = probe_cached_with(&state, "claude", Path::new("/repo"), false, Duration::from_secs(60), 4, |_, _| mk());
        let second = probe_cached_with(&state, "claude", Path::new("/repo"), false, Duration::from_secs(60), 4, |_, _| mk());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(first.servers[0].name, "srv-1");
        assert_eq!(second.servers[0].name, "srv-1");

        let refreshed = probe_cached_with(&state, "claude", Path::new("/repo"), true, Duration::from_secs(60), 4, |_, _| mk());
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(refreshed.servers[0].name, "srv-2");
    }

    #[test]
    fn built_in_terminalx_server_is_added_only_when_enabled() {
        let base = McpStatusSnapshot {
            harness: "claude".into(),
            cwd: "/repo".into(),
            servers: vec![McpServerInfo {
                name: "github".into(),
                state: McpServerState::Connected,
                tool_count: Some(12),
                target: None,
                transport: Some("HTTP".into()),
                error: None,
                built_in: false,
            }],
            checked_at: "2026-11-28T14:31:00Z".into(),
            source: "claude mcp list".into(),
            probe_error: None,
        };
        let on = with_builtin_server(base.clone(), true, false);
        assert_eq!(on.servers.len(), 2);
        assert_eq!(on.servers[0].name, "terminalx");
        assert_eq!(on.servers[0].tool_count, Some(crate::mcp_server::tool_count(false)));
        assert!(on.servers[0].built_in);
        assert_eq!(on.servers[0].state, McpServerState::Connected);
        // With the session tools on, the row counts them too.
        let with_session_tools = with_builtin_server(base.clone(), true, true);
        assert_eq!(with_session_tools.servers[0].tool_count, Some(crate::mcp_server::tool_count(true)));

        let off = with_builtin_server(base, false, true);
        assert_eq!(off.servers.len(), 1);
        assert_eq!(off.servers[0].name, "github");
    }
}
