//! Deterministic runtime capability and policy evaluator plus Tauri RPC
//! handlers for TerminalX's OS sandbox and [`SecurityProfile`] engine.
//!
//! Pre-flight checks:
//! - Git remote-mutation guard (`git push`, `git send-pack`, including global
//!   flags such as `git -C repo -c key=val push` and shell-wrapped invocations)
//! - MCP server allowlist enforcement (`allowed_mcp_servers`)
//! - Network domain allow/deny evaluation (`network_mode`, `allowed_domains`,
//!   `denied_domains`, with exact and `*.example.com` subdomain wildcards)
//!
//! Desktop Tauri IPC commands (`#[cfg(feature = "desktop")]`):
//! - `os_sandbox_status`
//! - `list_security_profiles`
//! - `validate_security_profile`
//! - `preview_security_profile_command`

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use url::Url;

use super::bwrap;
use super::profile::{
    NetworkMode, SandboxBackend, SandboxEnforcement, SecurityProfile,
    SecurityProfileValidationResult, SecurityProfilesSettings, ALLOWLIST_ENFORCE_UNSUPPORTED_REASON,
};
use super::seatbelt;
use super::SandboxLaunchContext;

/// Effective decision returned by a pre-flight policy evaluator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PolicyAction {
    /// Action is permitted.
    Allow,
    /// Action violates policy under `enforcement == warn`; permitted with warning.
    Warn,
    /// Action violates policy under `enforcement == enforce`; blocked.
    Deny,
}

/// Deterministic structured policy evaluation result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyDecision {
    pub allowed: bool,
    pub action: PolicyAction,
    pub profile_id: String,
    pub rule: String,
    pub reason: String,
}

impl PolicyDecision {
    fn allow(profile: &SecurityProfile, rule: &str, reason: impl Into<String>) -> Self {
        Self {
            allowed: true,
            action: PolicyAction::Allow,
            profile_id: profile.id.clone(),
            rule: rule.to_owned(),
            reason: reason.into(),
        }
    }

    fn violation(profile: &SecurityProfile, rule: &str, reason: impl Into<String>) -> Self {
        match profile.enforcement {
            SandboxEnforcement::Off => Self::allow(
                profile,
                "enforcement_off",
                "profile enforcement is off; action allowed",
            ),
            SandboxEnforcement::Warn => Self {
                allowed: true,
                action: PolicyAction::Warn,
                profile_id: profile.id.clone(),
                rule: rule.to_owned(),
                reason: reason.into(),
            },
            SandboxEnforcement::Enforce => Self {
                allowed: false,
                action: PolicyAction::Deny,
                profile_id: profile.id.clone(),
                rule: rule.to_owned(),
                reason: reason.into(),
            },
        }
    }
}

/// Host OS sandbox capability report exposed via `os_sandbox_status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsSandboxStatus {
    pub platform: String,
    pub backend: SandboxBackend,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub supports_network_isolation: bool,
    pub supports_filesystem_isolation: bool,
    pub supports_seccomp: bool,
    pub diagnostics: Vec<String>,
}

/// Dry-run preview of how a command will be wrapped and evaluated under a
/// given [`SecurityProfile`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityProfileCommandPreview {
    pub profile_id: String,
    pub enforcement: SandboxEnforcement,
    pub backend: SandboxBackend,
    pub sandbox_applied: bool,
    pub program: String,
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seatbelt_profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bwrap_args: Option<Vec<String>>,
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

// ---------------------------------------------------------------------------
// Pre-flight Git Push Evaluator
// ---------------------------------------------------------------------------

/// Git global flags that consume the immediately following argument token.
const GIT_FLAGS_WITH_VALUE: &[&str] = &[
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--super-prefix",
    "--config-env",
    "--exec-path",
];

fn program_basename(program: &str) -> String {
    Path::new(program)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(program)
        .to_ascii_lowercase()
}

fn is_git_binary(program: &str) -> bool {
    matches!(program_basename(program).as_str(), "git" | "git.exe")
}

fn is_posix_shell(program: &str) -> bool {
    matches!(
        program_basename(program).as_str(),
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "fish" | "ash"
    )
}

/// Extracts the git subcommand from a direct `git ...` argv slice (skipping
/// `argv[0]` and any leading global git options).
pub fn extract_git_subcommand(argv: &[String]) -> Option<&str> {
    let first = argv.first()?;
    if !is_git_binary(first) {
        return None;
    }
    let mut i = 1usize;
    while i < argv.len() {
        let token = argv[i].as_str();
        if token == "--" {
            return argv.get(i + 1).map(String::as_str);
        }
        if GIT_FLAGS_WITH_VALUE.contains(&token) {
            i += 2;
            continue;
        }
        if token.starts_with('-') {
            i += 1;
            continue;
        }
        return Some(token);
    }
    None
}

/// Inspects a shell command string (e.g. passed via `sh -c "..."`) for a
/// blocked git remote-mutation invocation (`git push` / `git send-pack`).
fn shell_script_contains_git_push(script: &str) -> bool {
    // Split into shell command segments on common separators (`;`, `&&`, `||`, `|`, `\n`).
    for segment in split_shell_segments(script) {
        let tokens: Vec<String> = tokenize_shell_segment(&segment);
        if tokens.is_empty() {
            continue;
        }
        // Skip leading env assignments (`FOO=bar`) or `exec` / `command` prefixes.
        let mut start = 0usize;
        while start < tokens.len() {
            let t = tokens[start].as_str();
            if t == "exec" || t == "command" || t == "env" || is_env_assignment(t) {
                start += 1;
            } else {
                break;
            }
        }
        if let Some(sub) = extract_git_subcommand(&tokens[start..]) {
            if matches!(sub, "push" | "send-pack") {
                return true;
            }
        }
    }
    false
}

fn is_env_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn split_shell_segments(script: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let chars: Vec<char> = script.chars().collect();
    let mut i = 0usize;

    while i < chars.len() {
        let c = chars[i];
        if escaped {
            current.push(c);
            escaped = false;
            i += 1;
            continue;
        }
        if c == '\\' && !in_single {
            escaped = true;
            current.push(c);
            i += 1;
            continue;
        }
        if c == '\'' && !in_double {
            in_single = !in_single;
            current.push(c);
            i += 1;
            continue;
        }
        if c == '"' && !in_single {
            in_double = !in_double;
            current.push(c);
            i += 1;
            continue;
        }
        if !in_single && !in_double {
            if c == ';' || c == '\n' {
                segments.push(std::mem::take(&mut current));
                i += 1;
                continue;
            }
            if c == '&' && chars.get(i + 1) == Some(&'&') {
                segments.push(std::mem::take(&mut current));
                i += 2;
                continue;
            }
            if c == '|' {
                segments.push(std::mem::take(&mut current));
                if chars.get(i + 1) == Some(&'|') {
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
        }
        current.push(c);
        i += 1;
    }
    if !current.trim().is_empty() {
        segments.push(current);
    }
    segments
}

fn tokenize_shell_segment(segment: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;

    for c in segment.chars() {
        if escaped {
            cur.push(c);
            escaped = false;
            continue;
        }
        if c == '\\' && !in_single {
            escaped = true;
            continue;
        }
        if c == '\'' && !in_double {
            in_single = !in_single;
            continue;
        }
        if c == '"' && !in_single {
            in_double = !in_double;
            continue;
        }
        if c.is_whitespace() && !in_single && !in_double {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            continue;
        }
        cur.push(c);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Evaluates whether a command invocation (`argv[0]` + args) violates the
/// profile's `block_git_push` rule.
pub fn evaluate_git_command(profile: &SecurityProfile, argv: &[String]) -> PolicyDecision {
    if profile.enforcement == SandboxEnforcement::Off {
        return PolicyDecision::allow(
            profile,
            "enforcement_off",
            "profile enforcement is off; git command allowed",
        );
    }
    if !profile.block_git_push {
        return PolicyDecision::allow(
            profile,
            "git_push",
            "git push is permitted by this security profile",
        );
    }
    let Some(program) = argv.first() else {
        return PolicyDecision::allow(profile, "git_push", "empty command");
    };

    if let Some(sub) = extract_git_subcommand(argv) {
        if matches!(sub, "push" | "send-pack") {
            return PolicyDecision::violation(
                profile,
                "git_push",
                format!(
                    "git `{sub}` is blocked by security profile `{}`",
                    profile.id
                ),
            );
        }
    }

    // Also inspect `sh -c "<script>"` / `bash -lc "<script>"` invocations.
    if is_posix_shell(program) {
        let mut idx = 1usize;
        while idx < argv.len() {
            let arg = argv[idx].as_str();
            if arg == "-c" || arg == "-lc" || arg == "-cl" {
                if let Some(script) = argv.get(idx + 1) {
                    if shell_script_contains_git_push(script) {
                        return PolicyDecision::violation(
                            profile,
                            "git_push",
                            format!(
                                "shell-wrapped git push is blocked by security profile `{}`",
                                profile.id
                            ),
                        );
                    }
                }
                break;
            }
            idx += 1;
        }
    }

    PolicyDecision::allow(profile, "git_push", "command does not invoke git push")
}

// ---------------------------------------------------------------------------
// Pre-flight MCP Server Evaluator
// ---------------------------------------------------------------------------

/// Evaluates whether `server_name` is permitted by `profile.allowed_mcp_servers`.
pub fn evaluate_mcp_server(profile: &SecurityProfile, server_name: &str) -> PolicyDecision {
    if profile.enforcement == SandboxEnforcement::Off {
        return PolicyDecision::allow(
            profile,
            "enforcement_off",
            "profile enforcement is off; MCP server allowed",
        );
    }
    let trimmed = server_name.trim();
    if trimmed.is_empty() {
        return PolicyDecision::violation(
            profile,
            "mcp_server",
            "empty MCP server name is not permitted",
        );
    }

    let Some(allowed_list) = &profile.allowed_mcp_servers else {
        return PolicyDecision::allow(
            profile,
            "mcp_server",
            format!("no MCP server restriction configured; `{trimmed}` allowed"),
        );
    };

    let matched = allowed_list
        .iter()
        .any(|entry| entry == "*" || entry.eq_ignore_ascii_case(trimmed));

    if matched {
        PolicyDecision::allow(
            profile,
            "mcp_server",
            format!("MCP server `{trimmed}` is listed in allowedMcpServers"),
        )
    } else {
        PolicyDecision::violation(
            profile,
            "mcp_server",
            format!(
                "MCP server `{trimmed}` is not permitted by security profile `{}`",
                profile.id
            ),
        )
    }
}

// ---------------------------------------------------------------------------
// Pre-flight Network Domain Evaluator
// ---------------------------------------------------------------------------

/// Extracts a normalized lowercase hostname from either a raw domain,
/// `host:port`, or full URL (`https://api.github.com/repos`).
pub fn normalize_domain_target(host_or_url: &str) -> Option<String> {
    let trimmed = host_or_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let host = if trimmed.contains("://") {
        let parsed = Url::parse(trimmed).ok()?;
        parsed.host_str()?.to_ascii_lowercase()
    } else {
        // Strip optional path and port from bare host strings.
        let without_path = trimmed.split('/').next().unwrap_or(trimmed);
        let without_port = if without_path.starts_with('[') {
            without_path
                .trim_start_matches('[')
                .split(']')
                .next()
                .unwrap_or(without_path)
        } else {
            without_path.split(':').next().unwrap_or(without_path)
        };
        without_port.to_ascii_lowercase()
    };

    let clean = host.trim_end_matches('.');
    if clean.is_empty() || clean.chars().any(char::is_whitespace) {
        return None;
    }
    Some(clean.to_owned())
}

/// Checks if a normalized `domain` matches `pattern` (exact match or leading
/// `*.` subdomain wildcard).
pub fn domain_matches_pattern(domain: &str, pattern: &str) -> bool {
    let domain = domain.trim_end_matches('.').to_ascii_lowercase();
    let pattern = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
    if let Some(suffix) = pattern.strip_prefix("*.") {
        // `*.example.com` matches `api.example.com` and `a.b.example.com`,
        // but not bare `example.com` and not `evilexample.com`.
        domain.len() > suffix.len() + 1
            && domain.ends_with(suffix)
            && domain.as_bytes()[domain.len() - suffix.len() - 1] == b'.'
    } else {
        domain == pattern
    }
}

/// Evaluates whether a target host or URL is permitted under the profile's
/// `network_mode`, `allowed_domains`, and `denied_domains`.
pub fn evaluate_network_domain(profile: &SecurityProfile, host_or_url: &str) -> PolicyDecision {
    if profile.enforcement == SandboxEnforcement::Off {
        return PolicyDecision::allow(
            profile,
            "enforcement_off",
            "profile enforcement is off; network target allowed",
        );
    }

    let Some(domain) = normalize_domain_target(host_or_url) else {
        return PolicyDecision::violation(
            profile,
            "network_domain",
            "invalid or empty network target",
        );
    };

    if profile.network_mode == NetworkMode::Deny {
        return PolicyDecision::violation(
            profile,
            "network_domain",
            format!(
                "network access to `{domain}` is denied because profile `{}` sets networkMode=deny",
                profile.id
            ),
        );
    }

    if profile
        .denied_domains
        .iter()
        .any(|pat| domain_matches_pattern(&domain, pat))
    {
        return PolicyDecision::violation(
            profile,
            "network_domain",
            format!(
                "domain `{domain}` matches deniedDomains in security profile `{}`",
                profile.id
            ),
        );
    }

    match profile.network_mode {
        NetworkMode::Allow => PolicyDecision::allow(
            profile,
            "network_domain",
            format!("domain `{domain}` is allowed"),
        ),
        NetworkMode::Allowlist => {
            if profile
                .allowed_domains
                .iter()
                .any(|pat| domain_matches_pattern(&domain, pat))
            {
                PolicyDecision::allow(
                    profile,
                    "network_domain",
                    format!("domain `{domain}` matches allowedDomains"),
                )
            } else {
                PolicyDecision::violation(
                    profile,
                    "network_domain",
                    format!(
                        "domain `{domain}` is not in allowedDomains for security profile `{}`",
                        profile.id
                    ),
                )
            }
        }
        NetworkMode::Deny => unreachable!(),
    }
}

// ---------------------------------------------------------------------------
// Host Status & Command Preview
// ---------------------------------------------------------------------------

/// Probes the current OS sandbox backend and returns its capability report.
pub fn get_os_sandbox_status() -> OsSandboxStatus {
    let platform = std::env::consts::OS.to_owned();

    #[cfg(target_os = "macos")]
    {
        let probe = seatbelt::probe_seatbelt();
        let mut diagnostics = Vec::new();
        if let Some(reason) = probe.unavailable_reason {
            diagnostics.push(reason);
        }
        OsSandboxStatus {
            platform,
            backend: SandboxBackend::Seatbelt,
            available: probe.available,
            binary_path: probe
                .binary_path
                .map(|p| p.to_string_lossy().into_owned()),
            version: None,
            supports_network_isolation: probe.available,
            supports_filesystem_isolation: probe.available,
            supports_seccomp: false,
            diagnostics,
        }
    }

    #[cfg(target_os = "linux")]
    {
        let probe = bwrap::probe_bwrap();
        let mut diagnostics = Vec::new();
        if let Some(reason) = probe.unavailable_reason {
            diagnostics.push(reason);
        }
        OsSandboxStatus {
            platform,
            backend: SandboxBackend::Bwrap,
            available: probe.available,
            binary_path: probe
                .binary_path
                .map(|p| p.to_string_lossy().into_owned()),
            version: probe.version,
            supports_network_isolation: probe.available,
            supports_filesystem_isolation: probe.available,
            supports_seccomp: probe.available && bwrap::supports_seccomp_bpf(),
            diagnostics,
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        OsSandboxStatus {
            platform,
            backend: SandboxBackend::None,
            available: false,
            binary_path: None,
            version: None,
            supports_network_isolation: false,
            supports_filesystem_isolation: false,
            supports_seccomp: false,
            diagnostics: vec![format!(
                "local OS sandboxing is not implemented on `{}`",
                std::env::consts::OS
            )],
        }
    }
}

/// Returns built-in presets merged with configured custom profiles.
pub fn list_profiles_from_settings(settings: &SecurityProfilesSettings) -> Vec<SecurityProfile> {
    settings.all_profiles()
}

/// Generates a deterministic dry-run preview of how a command would be wrapped
/// and evaluated under `profile` for `workspace_dir`, without executing any
/// process or writing temp files.
pub fn preview_command(
    profile: &SecurityProfile,
    workspace_dir: &Path,
    program: &str,
    args: &[String],
) -> Result<SecurityProfileCommandPreview, String> {
    let validation = profile.validate();
    let mut warnings = validation.warnings.clone();

    if !validation.valid {
        let non_allowlist_errors: Vec<&String> = validation
            .errors
            .iter()
            .filter(|err| err.as_str() != ALLOWLIST_ENFORCE_UNSUPPORTED_REASON)
            .collect();
        if non_allowlist_errors.is_empty() {
            if let Some(err) = profile.allowlist_enforcement_error() {
                let status = get_os_sandbox_status();
                return Ok(SecurityProfileCommandPreview {
                    profile_id: profile.id.clone(),
                    enforcement: profile.enforcement,
                    backend: status.backend,
                    sandbox_applied: false,
                    program: program.to_owned(),
                    args: args.to_vec(),
                    seatbelt_profile: None,
                    bwrap_args: None,
                    warnings,
                    blocked_reason: Some(err.to_string()),
                });
            }
        }
        return Err(format!(
            "invalid security profile `{}`: {}",
            profile.id,
            validation.errors.join("; ")
        ));
    }

    let mut full_argv = Vec::with_capacity(args.len() + 1);
    full_argv.push(program.to_owned());
    full_argv.extend(args.iter().cloned());

    let git_decision = evaluate_git_command(profile, &full_argv);
    if git_decision.action == PolicyAction::Deny {
        return Ok(SecurityProfileCommandPreview {
            profile_id: profile.id.clone(),
            enforcement: profile.enforcement,
            backend: SandboxBackend::None,
            sandbox_applied: false,
            program: program.to_owned(),
            args: args.to_vec(),
            seatbelt_profile: None,
            bwrap_args: None,
            warnings,
            blocked_reason: Some(git_decision.reason),
        });
    } else if git_decision.action == PolicyAction::Warn {
        warnings.push(git_decision.reason);
    }

    if !profile.requires_os_sandbox() {
        return Ok(SecurityProfileCommandPreview {
            profile_id: profile.id.clone(),
            enforcement: profile.enforcement,
            backend: SandboxBackend::None,
            sandbox_applied: false,
            program: program.to_owned(),
            args: args.to_vec(),
            seatbelt_profile: None,
            bwrap_args: None,
            warnings,
            blocked_reason: None,
        });
    }

    let ctx = SandboxLaunchContext::new(workspace_dir.to_path_buf());
    let status = get_os_sandbox_status();

    if !status.available {
        let reason = status
            .diagnostics
            .first()
            .cloned()
            .unwrap_or_else(|| "OS sandbox binary is unavailable".to_owned());
        if profile.enforcement == SandboxEnforcement::Enforce {
            return Ok(SecurityProfileCommandPreview {
                profile_id: profile.id.clone(),
                enforcement: profile.enforcement,
                backend: status.backend,
                sandbox_applied: false,
                program: program.to_owned(),
                args: args.to_vec(),
                seatbelt_profile: None,
                bwrap_args: None,
                warnings,
                blocked_reason: Some(reason),
            });
        }
        warnings.push(reason);
        return Ok(SecurityProfileCommandPreview {
            profile_id: profile.id.clone(),
            enforcement: profile.enforcement,
            backend: status.backend,
            sandbox_applied: false,
            program: program.to_owned(),
            args: args.to_vec(),
            seatbelt_profile: None,
            bwrap_args: None,
            warnings,
            blocked_reason: None,
        });
    }

    match status.backend {
        SandboxBackend::Seatbelt => {
            let sbpl = seatbelt::generate_sbpl(profile, &ctx).map_err(|e| e.to_string())?;
            let binary = status
                .binary_path
                .unwrap_or_else(|| seatbelt::SEATBELT_BINARY.to_owned());
            let mut wrapped_args = vec![
                "-f".to_owned(),
                "<scoped-0600-profile.sb>".to_owned(),
                "--".to_owned(),
                program.to_owned(),
            ];
            wrapped_args.extend(args.iter().cloned());
            Ok(SecurityProfileCommandPreview {
                profile_id: profile.id.clone(),
                enforcement: profile.enforcement,
                backend: SandboxBackend::Seatbelt,
                sandbox_applied: true,
                program: binary,
                args: wrapped_args,
                seatbelt_profile: Some(sbpl),
                bwrap_args: None,
                warnings,
                blocked_reason: None,
            })
        }
        SandboxBackend::Bwrap => {
            let bwrap_args = bwrap::build_bwrap_args(profile, &ctx, program, args, None)
                .map_err(|e| e.to_string())?;
            let binary = status
                .binary_path
                .unwrap_or_else(|| bwrap::DEFAULT_BWRAP_BINARY.to_owned());
            Ok(SecurityProfileCommandPreview {
                profile_id: profile.id.clone(),
                enforcement: profile.enforcement,
                backend: SandboxBackend::Bwrap,
                sandbox_applied: true,
                program: binary,
                args: bwrap_args.clone(),
                seatbelt_profile: None,
                bwrap_args: Some(bwrap_args),
                warnings,
                blocked_reason: None,
            })
        }
        SandboxBackend::None => Ok(SecurityProfileCommandPreview {
            profile_id: profile.id.clone(),
            enforcement: profile.enforcement,
            backend: SandboxBackend::None,
            sandbox_applied: false,
            program: program.to_owned(),
            args: args.to_vec(),
            seatbelt_profile: None,
            bwrap_args: None,
            warnings,
            blocked_reason: None,
        }),
    }
}

// ---------------------------------------------------------------------------
// Desktop Tauri Commands
// ---------------------------------------------------------------------------

/// Reports host OS sandbox backend availability and supported isolation layers.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn os_sandbox_status() -> OsSandboxStatus {
    get_os_sandbox_status()
}

/// Lists all built-in presets and user-defined custom security profiles from
/// TerminalX settings.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn list_security_profiles() -> Vec<SecurityProfile> {
    let settings = crate::store::settings::load();
    list_profiles_from_settings(&settings.security_profiles)
}

/// Validates a candidate [`SecurityProfile`] and returns structured errors and
/// warnings.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn validate_security_profile(profile: SecurityProfile) -> SecurityProfileValidationResult {
    if profile.builtin {
        profile.validate()
    } else {
        profile.validate_custom()
    }
}

/// Produces a dry-run preview of the OS sandbox command and profile rules that
/// would wrap `program` + `args` in `workspace_dir`.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn preview_security_profile_command(
    profile_id: String,
    workspace_dir: String,
    program: String,
    args: Vec<String>,
    custom_profile: Option<SecurityProfile>,
) -> Result<SecurityProfileCommandPreview, String> {
    let profile = if let Some(custom) = custom_profile {
        custom
    } else {
        let settings = crate::store::settings::load();
        settings
            .security_profiles
            .resolve_by_id(&profile_id)
            .ok_or_else(|| format!("security profile `{profile_id}` not found"))?
    };

    let workspace_path = PathBuf::from(&workspace_dir);
    preview_command(&profile, &workspace_path, &program, &args)
}

/// Validates a full [`SecurityProfilesSettings`] document before persisting.
pub fn validate_security_profiles_settings(
    settings: &SecurityProfilesSettings,
) -> Result<(), String> {
    let mut seen_custom = std::collections::BTreeSet::new();
    for custom in &settings.profiles {
        if !seen_custom.insert(custom.id.clone()) {
            return Err(format!("duplicate custom security profile id `{}`", custom.id));
        }
        let result = custom.validate_custom();
        if !result.valid {
            return Err(format!(
                "invalid security profile `{}`: {}",
                custom.id,
                result.errors.join("; ")
            ));
        }
    }
    let Some(resolved_default) = settings.resolve_by_id(&settings.default_profile) else {
        return Err(format!(
            "default security profile `{}` was not found",
            settings.default_profile
        ));
    };
    let default_validation = resolved_default.validate();
    if !default_validation.valid {
        return Err(format!(
            "default security profile `{}` is invalid with current enforcement settings: {}",
            resolved_default.id,
            default_validation.errors.join("; ")
        ));
    }
    for (project_path, profile_id) in &settings.project_profiles {
        if project_path.trim().is_empty() {
            return Err("project profile path must not be empty".to_owned());
        }
        let Some(resolved_project) = settings.resolve_by_id(profile_id) else {
            return Err(format!(
                "project `{project_path}` references unknown security profile `{profile_id}`"
            ));
        };
        let project_validation = resolved_project.validate();
        if !project_validation.valid {
            return Err(format!(
                "project `{project_path}` security profile `{profile_id}` is invalid with current enforcement settings: {}",
                project_validation.errors.join("; ")
            ));
        }
    }
    Ok(())
}

/// Returns the persisted `securityProfiles` settings section.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn security_profiles_settings() -> SecurityProfilesSettings {
    crate::store::settings::load().security_profiles
}

/// Validates and persists the `securityProfiles` settings section to `settings.json`.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn set_security_profiles_settings(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    mut settings: SecurityProfilesSettings,
) -> Result<SecurityProfilesSettings, String> {
    use tauri::Emitter;
    crate::commands::require_main_window(&window)?;
    for custom in &mut settings.profiles {
        custom.builtin = false;
    }
    validate_security_profiles_settings(&settings)?;
    let mut all = crate::store::settings::load();
    all.security_profiles = settings;
    crate::store::settings::save(&all).map_err(|e| format!("{e:#}"))?;
    let _ = app.emit("security_profiles_changed", &all.security_profiles);
    Ok(all.security_profiles)
}
