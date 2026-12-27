//! Security policy, OAuth scope intersection, cross-machine/cloud guards, and
//! redacted audit logging for the external TerminalX MCP server.
//!
//! Security invariants:
//! - Safe defaults: `read_only = true`, `allow_paired_machines = false`,
//!   `allow_cloud = false`.
//! - Cross-machine lateral movement (`machine.*`, `machine:...` keys,
//!   `allMachines: true`, `machines_manage`) is blocked unless BOTH server
//!   policy (`allow_paired_machines`) AND the caller's token scope
//!   (`mcp:machines`) explicitly permit it.
//! - Cloud workspace access (`cloud.*`, `cloud:...` keys, `cloud: true`,
//!   `cloud_manage`) is blocked unless BOTH `allow_cloud` AND `mcp:cloud`
//!   explicitly permit it.
//! - Audit entries record tool/resource names and allow/deny outcomes only —
//!   never prompts, credentials, or file contents.

use std::collections::VecDeque;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SCOPE_READ: &str = "mcp:read";
pub const SCOPE_WRITE: &str = "mcp:write";
pub const SCOPE_MACHINES: &str = "mcp:machines";
pub const SCOPE_CLOUD: &str = "mcp:cloud";
pub const ALL_SCOPES: [&str; 4] = [SCOPE_READ, SCOPE_WRITE, SCOPE_MACHINES, SCOPE_CLOUD];

const MAX_AUDIT_ENTRIES: usize = 200;

/// Live server-side security policy for external MCP clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpPolicy {
    pub read_only: bool,
    pub allow_paired_machines: bool,
    pub allow_cloud: bool,
}

impl Default for ExternalMcpPolicy {
    fn default() -> Self {
        Self::safe_default()
    }
}

impl ExternalMcpPolicy {
    /// Strictest default for Desktop External MCP: read-only, local machine only.
    pub const fn safe_default() -> Self {
        Self {
            read_only: true,
            allow_paired_machines: false,
            allow_cloud: false,
        }
    }

    /// Policy for CLI `terminalx mcp --full` / `terminalx mcp http`: local-only
    /// by default unless `--allow-machines` / `--allow-cloud` are passed.
    pub const fn cli_full(read_only: bool, allow_paired_machines: bool, allow_cloud: bool) -> Self {
        Self {
            read_only,
            allow_paired_machines,
            allow_cloud,
        }
    }

    /// Compute the effective policy for a caller holding `scopes`.
    /// A token can NEVER exceed the live server policy.
    pub const fn intersect_with_scopes(&self, scopes: McpScopes) -> Self {
        Self {
            read_only: self.read_only || !scopes.write,
            allow_paired_machines: self.allow_paired_machines && scopes.machines,
            allow_cloud: self.allow_cloud && scopes.cloud,
        }
    }

    /// Scopes that this server policy permits granting via OAuth.
    pub fn supported_scopes(&self) -> Vec<&'static str> {
        let mut out = vec![SCOPE_READ];
        if !self.read_only {
            out.push(SCOPE_WRITE);
        }
        if self.allow_paired_machines {
            out.push(SCOPE_MACHINES);
        }
        if self.allow_cloud {
            out.push(SCOPE_CLOUD);
        }
        out
    }
}

/// Parsed OAuth 2.1 scopes granted to an authorized MCP client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpScopes {
    pub read: bool,
    pub write: bool,
    pub machines: bool,
    pub cloud: bool,
}

impl McpScopes {
    pub const fn read_only() -> Self {
        Self {
            read: true,
            write: false,
            machines: false,
            cloud: false,
        }
    }

    pub const fn all() -> Self {
        Self {
            read: true,
            write: true,
            machines: true,
            cloud: true,
        }
    }

    /// Parse space-separated OAuth scope strings. Empty input defaults to `mcp:read`.
    /// Unknown scope tokens are ignored (strict allowlist).
    pub fn parse_space_separated(raw: &str) -> Self {
        let mut scopes = Self {
            read: false,
            write: false,
            machines: false,
            cloud: false,
        };
        for token in raw.split_whitespace() {
            match token {
                SCOPE_READ => scopes.read = true,
                SCOPE_WRITE => scopes.write = true,
                SCOPE_MACHINES => scopes.machines = true,
                SCOPE_CLOUD => scopes.cloud = true,
                _ => {}
            }
        }
        // Any valid MCP grant always includes read visibility.
        scopes.read = true;
        scopes
    }

    /// Restrict requested scopes to what `policy` permits.
    pub const fn clamp_to_policy(self, policy: ExternalMcpPolicy) -> Self {
        Self {
            read: true,
            write: self.write && !policy.read_only,
            machines: self.machines && policy.allow_paired_machines,
            cloud: self.cloud && policy.allow_cloud,
        }
    }

    pub fn to_vec(self) -> Vec<String> {
        let mut out = Vec::new();
        if self.read {
            out.push(SCOPE_READ.to_string());
        }
        if self.write {
            out.push(SCOPE_WRITE.to_string());
        }
        if self.machines {
            out.push(SCOPE_MACHINES.to_string());
        }
        if self.cloud {
            out.push(SCOPE_CLOUD.to_string());
        }
        out
    }

    pub fn to_space_separated(self) -> String {
        self.to_vec().join(" ")
    }
}

/// Shared loopback host check for URLs (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`).
pub fn is_loopback_host(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Domain(d) => {
            let lower = d.trim_end_matches('.').to_ascii_lowercase();
            lower == "localhost" || lower.ends_with(".localhost")
        }
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    }
}

fn value_has_prefix(val: Option<&Value>, prefix: &str) -> bool {
    val.and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|s| s.starts_with(prefix))
}

fn non_empty_str(val: Option<&Value>) -> bool {
    val.and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
}

/// Returns `true` if calling `tool` with `arguments` would access or enumerate
/// other paired machines.
pub fn targets_paired_machine(tool: &str, arguments: &Value) -> bool {
    if tool == "machines_manage" {
        return true;
    }
    let Some(obj) = arguments.as_object() else {
        return false;
    };
    if obj.get("allMachines").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if non_empty_str(obj.get("machine")) {
        return true;
    }
    for key in ["project", "session", "sessionId", "target", "worktree", "childrenOf"] {
        if value_has_prefix(obj.get(key), "machine:") {
            return true;
        }
    }
    for arr_key in ["sessions", "targets"] {
        if obj
            .get(arr_key)
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|item| value_has_prefix(Some(item), "machine:")))
        {
            return true;
        }
    }
    false
}

/// Returns `true` if calling `tool` with `arguments` would access TerminalX Cloud.
pub fn targets_cloud(tool: &str, arguments: &Value) -> bool {
    if matches!(tool, "cloud_manage" | "artifacts_manage") {
        return true;
    }
    let Some(obj) = arguments.as_object() else {
        return false;
    };
    if obj.get("cloud").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if matches!(tool, "projects_list" | "sessions_list")
        && non_empty_str(obj.get("org"))
    {
        return true;
    }
    for key in ["project", "session", "sessionId", "target", "workspace"] {
        if value_has_prefix(obj.get(key), "cloud:") {
            return true;
        }
    }
    obj.get("targets")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(|item| value_has_prefix(Some(item), "cloud:")))
}

/// Defense-in-depth policy check on the resolved control command name.
pub fn check_resolved_control_command_policy(
    command: &str,
    policy: ExternalMcpPolicy,
) -> Result<(), String> {
    if command.starts_with("machine.") && !policy.allow_paired_machines {
        return Err(format!(
            "Control command `{command}` targets a paired machine, which is blocked by server policy."
        ));
    }
    if (command.starts_with("cloud.") || command.starts_with("artifacts.")) && !policy.allow_cloud {
        return Err(format!(
            "Control command `{command}` targets TerminalX Cloud, which is blocked by server policy."
        ));
    }
    Ok(())
}

/// Enforce cross-machine and cloud boundaries on an MCP resource URI.
pub fn check_resource_uri_policy(uri: &str, policy: ExternalMcpPolicy) -> Result<(), String> {
    let trimmed = uri.trim();
    if let Some(rest) = trimmed.strip_prefix("terminalx://sessions/") {
        let session = rest.strip_suffix("/transcript").unwrap_or(rest).trim();
        if session.starts_with("machine:") && !policy.allow_paired_machines {
            return Err(
                "Cross-machine access is disabled for external MCP clients. Enable 'Include your other computers' in Settings → MCP servers → Let other apps use TerminalX (and grant mcp:machines) to access remote machines."
                    .into(),
            );
        }
        if session.starts_with("cloud:") && !policy.allow_cloud {
            return Err(
                "Cloud workspace access is disabled for external MCP clients. Enable 'Include cloud VMs' in Settings → MCP servers → Let other apps use TerminalX (and grant mcp:cloud) to access Cloud sessions."
                    .into(),
            );
        }
    }
    Ok(())
}

/// Enforce cross-machine and cloud boundaries on a full-mode MCP tool call.
pub fn check_tool_boundary_policy(
    tool: &str,
    arguments: &Value,
    policy: ExternalMcpPolicy,
) -> Result<(), String> {
    if !policy.allow_paired_machines && targets_paired_machine(tool, arguments) {
        return Err(format!(
            "Tool `{tool}` targets a paired machine, which is blocked for external MCP clients. Enable 'Include your other computers' in Settings → MCP servers → Let other apps use TerminalX (and grant the `{SCOPE_MACHINES}` scope) to permit cross-machine access."
        ));
    }
    if !policy.allow_cloud && targets_cloud(tool, arguments) {
        return Err(format!(
            "Tool `{tool}` targets TerminalX Cloud, which is blocked for external MCP clients. Enable 'Include cloud VMs' in Settings → MCP servers → Let other apps use TerminalX (and grant the `{SCOPE_CLOUD}` scope) to permit Cloud access."
        ));
    }
    Ok(())
}

/// One redacted audit log record for an external MCP call.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpAuditEntry {
    pub timestamp: String,
    pub client: String,
    pub auth_kind: String,
    pub method: String,
    pub target: String,
    pub allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Thread-safe bounded ring buffer of recent external MCP audit events.
#[derive(Default)]
pub struct McpAuditLog {
    entries: Mutex<VecDeque<McpAuditEntry>>,
}

impl McpAuditLog {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(
        &self,
        client: impl Into<String>,
        auth_kind: impl Into<String>,
        method: impl Into<String>,
        target: impl Into<String>,
        allowed: bool,
        reason: Option<String>,
    ) {
        let entry = McpAuditEntry {
            timestamp: chrono::Utc::now().to_rfc3339(),
            client: client.into(),
            auth_kind: auth_kind.into(),
            method: method.into(),
            target: target.into(),
            allowed,
            reason,
        };
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_AUDIT_ENTRIES {
            guard.pop_front();
        }
        guard.push_back(entry);
    }

    /// Return up to `limit` most recent audit entries, newest first.
    pub fn recent(&self, limit: usize) -> Vec<McpAuditEntry> {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.iter().rev().take(limit).cloned().collect()
    }

    pub fn clear(&self) {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn safe_default_blocks_writes_paired_machines_and_cloud() {
        let p = ExternalMcpPolicy::safe_default();
        assert!(p.read_only);
        assert!(!p.allow_paired_machines);
        assert!(!p.allow_cloud);

        // Even a token with all scopes cannot exceed server policy.
        let eff = p.intersect_with_scopes(McpScopes::all());
        assert_eq!(eff, p);

        // Conversely, a read-only token cannot write even when server allows writes.
        let rw_server = ExternalMcpPolicy::cli_full(false, true, true);
        let ro_eff = rw_server.intersect_with_scopes(McpScopes::read_only());
        assert!(ro_eff.read_only);
        assert!(!ro_eff.allow_paired_machines);
        assert!(!ro_eff.allow_cloud);
    }

    #[test]
    fn cross_machine_and_cloud_detectors_catch_every_vector() {
        assert!(targets_paired_machine("machines_manage", &json!({"action": "list"})));
        assert!(targets_paired_machine("sessions_list", &json!({"allMachines": true})));
        assert!(targets_paired_machine("sessions_list", &json!({"machine": "mac-mini"})));
        assert!(targets_paired_machine("send_prompt", &json!({"target": "machine:mac-1:s1", "text": "hi"})));
        assert!(targets_paired_machine("sessions_archive", &json!({"sessions": ["machine:mac-1:s1"]})));
        assert!(targets_paired_machine("worktrees_delete", &json!({"worktree": "machine:mac-1:wt1"})));
        assert!(!targets_paired_machine("sessions_list", &json!({"project": "terminalx"})));

        assert!(targets_cloud("cloud_manage", &json!({"action": "status"})));
        assert!(targets_cloud("artifacts_manage", &json!({"action": "show", "artifact": "spec-1"})));
        assert!(targets_cloud("artifacts_manage", &json!({"action": "list"})));
        assert!(targets_cloud("projects_list", &json!({"cloud": true})));
        assert!(targets_cloud("sessions_list", &json!({"org": "procyon"})));
        assert!(targets_cloud("send_prompt", &json!({"target": "cloud:ws1/s1", "text": "hi"})));
        assert!(targets_cloud("share_manage", &json!({"action": "status", "sessionId": "cloud:ws1/s1"})));
        assert!(targets_paired_machine("share_manage", &json!({"action": "status", "sessionId": "machine:mac1:s1"})));
        assert!(!targets_cloud("issues_list", &json!({"project": "terminalx", "provider": "github"})));
        assert!(check_resolved_control_command_policy("machine.status", ExternalMcpPolicy::safe_default()).is_err());
        assert!(check_resolved_control_command_policy("artifacts.show", ExternalMcpPolicy::safe_default()).is_err());
        assert!(check_resolved_control_command_policy("cloud.list", ExternalMcpPolicy::safe_default()).is_err());
        assert!(check_resolved_control_command_policy("sessions.list", ExternalMcpPolicy::safe_default()).is_ok());
    }

    #[test]
    fn resource_uri_policy_blocks_remote_machine_and_cloud_sessions_by_default() {
        let local_only = ExternalMcpPolicy::safe_default();
        assert!(check_resource_uri_policy("terminalx://sessions/abc123", local_only).is_ok());
        assert!(check_resource_uri_policy("terminalx://sessions/machine:mac1:s1", local_only).is_err());
        assert!(check_resource_uri_policy("terminalx://sessions/machine:mac1:s1/transcript", local_only).is_err());
        assert!(check_resource_uri_policy("terminalx://sessions/cloud:ws1/s1", local_only).is_err());

        let with_machines = ExternalMcpPolicy::cli_full(true, true, false);
        assert!(check_resource_uri_policy("terminalx://sessions/machine:mac1:s1", with_machines).is_ok());
        assert!(check_resource_uri_policy("terminalx://sessions/cloud:ws1/s1", with_machines).is_err());
    }

    #[test]
    fn audit_log_caps_entries_and_returns_newest_first() {
        let log = McpAuditLog::new();
        for i in 0..(MAX_AUDIT_ENTRIES + 25) {
            log.record("ChatGPT", "oauth", "tools/call", format!("tool_{i}"), true, None);
        }
        let recent = log.recent(5);
        assert_eq!(recent.len(), 5);
        assert_eq!(recent[0].target, format!("tool_{}", MAX_AUDIT_ENTRIES + 24));
        assert_eq!(log.recent(500).len(), MAX_AUDIT_ENTRIES);
    }
}
