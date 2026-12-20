//! Declarative [`SecurityProfile`] definitions, built-in presets, path/domain
//! validation, and settings structures for TerminalX's local OS-level sandbox.
//!
//! Built-in presets:
//! - [`PRESET_UNRESTRICTED`] (`"unrestricted"`): default; enforcement is off so
//!   existing sessions and commands incur zero overhead or behavioral change.
//! - [`PRESET_WORKSPACE_NETWORK`] (`"workspace-network"`): confines filesystem
//!   writes strictly to the workspace, temp directory, and tool caches while
//!   allowing reads of system libraries/toolchains and outbound network access
//!   (with optional domain allow/deny rules and configurable git push guard).
//! - [`PRESET_WORKSPACE_STRICT`] (`"workspace-strict"`): confines filesystem
//!   writes strictly to the workspace and scoped temp directory, denies all
//!   network access, blocks `git push`, and denies reads of sensitive home
//!   credential paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, macOS Keychain DBs, etc.).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Built-in unrestricted preset identifier (default).
pub const PRESET_UNRESTRICTED: &str = "unrestricted";
/// Built-in workspace-confined preset with network access allowed.
pub const PRESET_WORKSPACE_NETWORK: &str = "workspace-network";
/// Built-in workspace-confined preset with network denied and credential reads blocked.
pub const PRESET_WORKSPACE_STRICT: &str = "workspace-strict";

/// All built-in preset identifiers in canonical display order.
pub const BUILTIN_PRESET_IDS: [&str; 3] = [
    PRESET_UNRESTRICTED,
    PRESET_WORKSPACE_NETWORK,
    PRESET_WORKSPACE_STRICT,
];

/// Valid string representations of [`SandboxEnforcement`] for schema validation.
pub const ENFORCEMENT_MODES: [&str; 3] = ["off", "warn", "enforce"];

/// Valid string representations of [`NetworkMode`] for schema validation.
pub const NETWORK_MODES: [&str; 3] = ["allow", "deny", "allowlist"];

/// Maximum length for a profile identifier.
pub const MAX_PROFILE_ID_LEN: usize = 64;
/// Maximum length for a profile display name.
pub const MAX_PROFILE_NAME_LEN: usize = 120;
/// Maximum length for a single configured path entry.
pub const MAX_PATH_ENTRY_LEN: usize = 1024;
/// Maximum number of entries in any single path/domain/server list.
pub const MAX_LIST_ENTRIES: usize = 256;

/// Fail-closed diagnostic explanation when `networkMode == allowlist` is
/// requested under `enforcement == enforce` without an OS-enforced local egress
/// proxy.
pub const ALLOWLIST_ENFORCE_UNSUPPORTED_REASON: &str =
    "OS-level domain allowlisting cannot be enforced without a local egress proxy (macOS Seatbelt and Linux bwrap cannot filter outbound connections by DNS domain); use networkMode `deny` for kernel-enforced network isolation or set enforcement to `warn` for advisory pre-flight domain checks";

/// Non-sensitive advisory warning emitted when `networkMode == allowlist` is
/// used under `enforcement == warn`.
pub const ALLOWLIST_WARN_ADVISORY_WARNING: &str =
    "networkMode `allowlist` is advisory-only at the OS sandbox layer (macOS Seatbelt and Linux bwrap do not filter sockets by DNS domain); only pre-flight domain checks apply until a local egress proxy is configured";

/// Sensitive home-relative paths blocked by default in [`PRESET_WORKSPACE_STRICT`].
pub const DEFAULT_STRICT_DENIED_READ_PATHS: &[&str] = &[
    "~/.ssh",
    "~/.aws",
    "~/.gnupg",
    "~/Library/Keychains",
    "~/.config/gh",
    "~/.kube",
    "~/.docker/config.json",
    "~/.netrc",
    "~/.npmrc",
    "~/.pypirc",
    "~/.git-credentials",
];

/// Default cache directories allowed for writes in [`PRESET_WORKSPACE_NETWORK`].
pub const DEFAULT_NETWORK_WRITABLE_CACHE_PATHS: &[&str] = &[
    "~/.cache",
    "~/Library/Caches",
];

/// How sandbox violations and missing OS sandbox backends are handled.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SandboxEnforcement {
    /// Do not wrap child processes or block policy actions.
    #[default]
    Off,
    /// Emit diagnostic warnings when a policy denies or the OS sandbox backend
    /// is unavailable, without blocking child process execution.
    Warn,
    /// Fail closed: deny disallowed actions and refuse to launch if the OS
    /// sandbox backend is unavailable or profile compilation fails.
    Enforce,
}

impl SandboxEnforcement {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Warn => "warn",
            Self::Enforce => "enforce",
        }
    }
}

/// Outbound/inbound network access policy for a [`SecurityProfile`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NetworkMode {
    /// Allow network connections (subject to `denied_domains` pre-flight rules).
    #[default]
    Allow,
    /// Deny all network connections at the OS sandbox layer (`(deny network*)`
    /// on macOS Seatbelt, `--unshare-net` on Linux `bwrap`).
    Deny,
    /// Allow only domains matching `allowed_domains` (minus `denied_domains`).
    Allowlist,
}

impl NetworkMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Deny => "deny",
            Self::Allowlist => "allowlist",
        }
    }
}

/// Active OS sandbox backend selected for a host platform.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SandboxBackend {
    /// macOS Seatbelt (`/usr/bin/sandbox-exec`).
    Seatbelt,
    /// Linux Bubblewrap (`bwrap`) with optional seccomp-BPF filter.
    Bwrap,
    /// No OS sandbox applied (e.g. `unrestricted` / `off` or unsupported OS).
    #[default]
    None,
}

impl SandboxBackend {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Seatbelt => "seatbelt",
            Self::Bwrap => "bwrap",
            Self::None => "none",
        }
    }
}

/// Structured error returned by the OS sandbox engine.
#[derive(Debug, Error, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SandboxError {
    #[error("invalid security profile `{profile_id}`: {reason}")]
    InvalidProfile { profile_id: String, reason: String },
    #[error("security profile `{profile_id}` was not found")]
    ProfileNotFound { profile_id: String },
    #[error("invalid sandbox path: {reason}")]
    InvalidPath { reason: String },
    #[error("OS sandbox backend `{backend}` is unavailable: {reason}")]
    SandboxBinaryUnavailable { backend: String, reason: String },
    #[error("OS sandbox enforcement is not supported on platform `{platform}`")]
    UnsupportedPlatform { platform: String },
    #[error("security profile `{profile_id}` requires unsupported OS sandbox feature `{feature}`: {reason}")]
    UnsupportedFeature {
        profile_id: String,
        feature: String,
        reason: String,
    },
    #[error("security policy denied action ({rule}): {reason}")]
    PolicyDenied { rule: String, reason: String },
    #[error("failed to prepare OS sandbox artifacts: {reason}")]
    IoFailure { reason: String },
}

/// Declarative OS sandbox and pre-flight capability policy profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SecurityProfile {
    /// Unique identifier (`a-z0-9-_`).
    pub id: String,
    /// Human-readable display name.
    pub name: String,
    /// Short summary describing what the profile isolates.
    pub description: String,
    /// Whether this profile is a built-in preset provided by TerminalX.
    pub builtin: bool,
    /// Enforcement behavior (`off` | `warn` | `enforce`).
    pub enforcement: SandboxEnforcement,
    /// When `true`, filesystem writes are confined to the workspace directory,
    /// scoped temp directory, and explicit `writable_paths`.
    pub confine_writes_to_workspace: bool,
    /// Additional writable paths (absolute, `~/...`, or workspace-relative).
    pub writable_paths: Vec<String>,
    /// Paths blocked from reads (and writes) inside the sandbox.
    pub denied_read_paths: Vec<String>,
    /// Network policy (`allow` | `deny` | `allowlist`).
    pub network_mode: NetworkMode,
    /// Allowed DNS domains or wildcard patterns (`*.example.com`).
    pub allowed_domains: Vec<String>,
    /// Explicitly denied DNS domains or wildcard patterns (always take precedence).
    pub denied_domains: Vec<String>,
    /// Block `git push` / `git send-pack` commands before spawn.
    pub block_git_push: bool,
    /// Optional MCP server allowlist. `None` permits all configured MCP servers;
    /// `Some(list)` restricts access exclusively to the listed server names.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_mcp_servers: Option<Vec<String>>,
}

impl Default for SecurityProfile {
    fn default() -> Self {
        Self::unrestricted()
    }
}

impl SecurityProfile {
    /// Built-in `unrestricted` preset (default — zero regression to existing behavior).
    pub fn unrestricted() -> Self {
        Self {
            id: PRESET_UNRESTRICTED.to_owned(),
            name: "Unrestricted".to_owned(),
            description: "No OS sandbox restrictions applied. Preserves default local process permissions.".to_owned(),
            builtin: true,
            enforcement: SandboxEnforcement::Off,
            confine_writes_to_workspace: false,
            writable_paths: Vec::new(),
            denied_read_paths: Vec::new(),
            network_mode: NetworkMode::Allow,
            allowed_domains: Vec::new(),
            denied_domains: Vec::new(),
            block_git_push: false,
            allowed_mcp_servers: None,
        }
    }

    /// Built-in `workspace-network` preset: writes confined strictly to the
    /// workspace + temp/cache directories; system/toolchain reads and outbound
    /// network allowed.
    pub fn workspace_network() -> Self {
        Self {
            id: PRESET_WORKSPACE_NETWORK.to_owned(),
            name: "Workspace + Network".to_owned(),
            description: "Confines writes to the workspace, temp, and tool cache directories while allowing system/toolchain reads and network access.".to_owned(),
            builtin: true,
            enforcement: SandboxEnforcement::Enforce,
            confine_writes_to_workspace: true,
            writable_paths: DEFAULT_NETWORK_WRITABLE_CACHE_PATHS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            denied_read_paths: Vec::new(),
            network_mode: NetworkMode::Allow,
            allowed_domains: Vec::new(),
            denied_domains: Vec::new(),
            block_git_push: false,
            allowed_mcp_servers: None,
        }
    }

    /// Built-in `workspace-strict` preset: writes confined to workspace + scoped
    /// temp, network denied completely, `git push` blocked, sensitive home
    /// credential paths denied.
    pub fn workspace_strict() -> Self {
        Self {
            id: PRESET_WORKSPACE_STRICT.to_owned(),
            name: "Workspace Strict (Offline)".to_owned(),
            description: "Confines writes to the workspace and scoped temp directory, denies all network access, blocks git push, and blocks reads of sensitive home credentials.".to_owned(),
            builtin: true,
            enforcement: SandboxEnforcement::Enforce,
            confine_writes_to_workspace: true,
            writable_paths: Vec::new(),
            denied_read_paths: DEFAULT_STRICT_DENIED_READ_PATHS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            network_mode: NetworkMode::Deny,
            allowed_domains: Vec::new(),
            denied_domains: Vec::new(),
            block_git_push: true,
            allowed_mcp_servers: None,
        }
    }

    /// Returns all built-in presets in canonical order.
    pub fn builtins() -> Vec<Self> {
        vec![
            Self::unrestricted(),
            Self::workspace_network(),
            Self::workspace_strict(),
        ]
    }

    /// Looks up a built-in preset by identifier.
    pub fn builtin_by_id(id: &str) -> Option<Self> {
        match id {
            PRESET_UNRESTRICTED => Some(Self::unrestricted()),
            PRESET_WORKSPACE_NETWORK => Some(Self::workspace_network()),
            PRESET_WORKSPACE_STRICT => Some(Self::workspace_strict()),
            _ => None,
        }
    }

    /// Returns `true` when this profile imposes no OS sandbox or policy restriction.
    pub fn is_noop(&self) -> bool {
        self.enforcement == SandboxEnforcement::Off
            || (!self.confine_writes_to_workspace
                && self.denied_read_paths.is_empty()
                && self.network_mode == NetworkMode::Allow
                && self.denied_domains.is_empty()
                && !self.block_git_push
                && self.allowed_mcp_servers.is_none())
    }

    /// Returns `true` when OS-level process sandboxing (Seatbelt / bwrap) should
    /// wrap spawned child processes.
    pub fn requires_os_sandbox(&self) -> bool {
        self.enforcement != SandboxEnforcement::Off
            && (self.confine_writes_to_workspace
                || !self.denied_read_paths.is_empty()
                || self.network_mode == NetworkMode::Deny)
    }

    /// Returns an explicit fail-closed [`SandboxError::UnsupportedFeature`]
    /// when this profile requests `networkMode == allowlist` under
    /// `enforcement == enforce`, because neither macOS Seatbelt nor Linux
    /// `bwrap` can enforce DNS-domain filtering at the OS layer without a local
    /// egress proxy.
    pub fn allowlist_enforcement_error(&self) -> Option<SandboxError> {
        if self.network_mode == NetworkMode::Allowlist
            && self.enforcement == SandboxEnforcement::Enforce
        {
            Some(SandboxError::UnsupportedFeature {
                profile_id: self.id.clone(),
                feature: "network_allowlist".to_owned(),
                reason: ALLOWLIST_ENFORCE_UNSUPPORTED_REASON.to_owned(),
            })
        } else {
            None
        }
    }

    /// Validates this profile and returns structured errors and non-fatal warnings.
    pub fn validate(&self) -> SecurityProfileValidationResult {
        validate_profile(self, false)
    }

    /// Validates a user-defined custom profile, additionally ensuring its `id`
    /// does not shadow a built-in preset.
    pub fn validate_custom(&self) -> SecurityProfileValidationResult {
        validate_profile(self, true)
    }
}

/// Structured result returned by profile validation and the
/// `validate_security_profile` RPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityProfileValidationResult {
    pub valid: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
}

/// User settings section (`securityProfiles`) persisted in `settings.json`.
///
/// Defaults to `default_profile = "unrestricted"` with no override so existing
/// `settings.json` files and sessions remain 100% unaffected.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SecurityProfilesSettings {
    /// Active default profile id (`"unrestricted"`, `"workspace-network"`,
    /// `"workspace-strict"`, or a custom profile id).
    pub default_profile: String,
    /// Optional global enforcement override (`"off"`, `"warn"`, or `"enforce"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enforcement_override: Option<SandboxEnforcement>,
    /// User-defined custom security profiles.
    pub profiles: Vec<SecurityProfile>,
    /// Optional per-project profile ID assignments keyed by workspace/project path.
    pub project_profiles: BTreeMap<String, String>,
}

impl Default for SecurityProfilesSettings {
    fn default() -> Self {
        Self {
            default_profile: PRESET_UNRESTRICTED.to_owned(),
            enforcement_override: None,
            profiles: Vec::new(),
            project_profiles: BTreeMap::new(),
        }
    }
}

impl SecurityProfilesSettings {
    /// Returns the combined list of built-in presets followed by valid custom
    /// profiles (skipping any custom profile that shadows a built-in id).
    pub fn all_profiles(&self) -> Vec<SecurityProfile> {
        let mut out = SecurityProfile::builtins();
        let mut seen: BTreeSet<String> = out.iter().map(|p| p.id.clone()).collect();
        for custom in &self.profiles {
            if !custom.id.is_empty() && seen.insert(custom.id.clone()) {
                let mut entry = custom.clone();
                entry.builtin = false;
                out.push(entry);
            }
        }
        out
    }

    /// Resolves a profile by identifier, applying `enforcement_override` if set.
    pub fn resolve_by_id(&self, profile_id: &str) -> Option<SecurityProfile> {
        let mut profile = SecurityProfile::builtin_by_id(profile_id).or_else(|| {
            self.profiles
                .iter()
                .find(|p| p.id == profile_id && !BUILTIN_PRESET_IDS.contains(&p.id.as_str()))
                .cloned()
                .map(|mut p| {
                    p.builtin = false;
                    p
                })
        })?;
        if let Some(override_mode) = self.enforcement_override {
            profile.enforcement = override_mode;
        }
        Some(profile)
    }

    /// Resolves the active profile for a workspace directory, checking
    /// `project_profiles` (exact or longest matching path prefix) before
    /// falling back to `default_profile` (and ultimately `unrestricted`).
    pub fn resolve_for_workspace(&self, workspace_dir: &Path) -> SecurityProfile {
        let ws_str = workspace_dir.to_string_lossy();
        let selected_id = self
            .project_profiles
            .get(ws_str.as_ref())
            .map(String::as_str)
            .or_else(|| {
                self.project_profiles
                    .iter()
                    .filter(|(project_path, _)| {
                        !project_path.is_empty() && workspace_dir.starts_with(Path::new(project_path))
                    })
                    .max_by_key(|(project_path, _)| project_path.len())
                    .map(|(_, id)| id.as_str())
            })
            .unwrap_or(self.default_profile.as_str());

        self.resolve_by_id(selected_id)
            .or_else(|| self.resolve_by_id(PRESET_UNRESTRICTED))
            .unwrap_or_else(SecurityProfile::unrestricted)
    }
}

/// Checks whether a profile identifier is valid (`[a-z0-9][a-z0-9_-]{0,63}`).
pub fn is_valid_profile_id(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_PROFILE_ID_LEN {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// Checks whether a configured path entry is safe against traversal, control
/// characters, and sandbox profile injection characters.
pub fn validate_configured_path_entry(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("path entry must not be empty".to_owned());
    }
    if trimmed.len() > MAX_PATH_ENTRY_LEN {
        return Err(format!(
            "path entry exceeds maximum length of {MAX_PATH_ENTRY_LEN} bytes"
        ));
    }
    if trimmed != raw {
        return Err("path entry must not have leading or trailing whitespace".to_owned());
    }
    if raw.chars().any(|c| c.is_control() || matches!(c, '"' | '\\' | ';' | '(' | ')' | '`')) {
        return Err("path entry contains disallowed control or quoting characters".to_owned());
    }
    // Reject `..` path traversal segments anywhere in the path.
    if raw.split('/').any(|seg| seg == "..") {
        return Err("path entry must not contain `..` traversal segments".to_owned());
    }
    let check_path = if let Some(rest) = raw.strip_prefix("~/") {
        Path::new(rest)
    } else if raw == "~" {
        return Err("path entry `~` is too broad; specify a subdirectory under `~/`".to_owned());
    } else {
        Path::new(raw)
    };
    if check_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("path entry must not contain parent-directory traversal".to_owned());
    }
    Ok(())
}

/// Validates a DNS domain pattern (exact hostname like `api.github.com` or
/// wildcard subdomain `*.github.com`).
pub fn validate_domain_pattern(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.is_empty() || normalized.len() > 253 {
        return Err("domain pattern must be between 1 and 253 characters".to_owned());
    }
    if normalized.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("domain pattern must not contain whitespace or control characters".to_owned());
    }
    if normalized.contains("://") || normalized.contains('/') || normalized.contains(':') {
        return Err("domain pattern must be a bare hostname or `*.domain` without scheme, port, or path".to_owned());
    }
    let host = normalized.strip_prefix("*.").unwrap_or(&normalized);
    if host.contains('*') {
        return Err("wildcard `*` is only permitted as a leading `*.` subdomain prefix".to_owned());
    }
    if host.is_empty() || host.starts_with('.') || host.ends_with('.') {
        return Err("domain pattern has an invalid leading or trailing dot".to_owned());
    }
    for label in host.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err("domain label must be between 1 and 63 characters".to_owned());
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err("domain label must not start or end with `-`".to_owned());
        }
        if !label
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            return Err("domain label contains invalid characters".to_owned());
        }
    }
    Ok(normalized)
}

/// Validates an MCP server allowlist entry.
pub fn validate_mcp_server_name(raw: &str) -> Result<(), String> {
    if raw.is_empty() || raw.len() > 128 {
        return Err("MCP server name must be between 1 and 128 characters".to_owned());
    }
    if raw == "*" {
        return Ok(());
    }
    if !raw
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("MCP server name may only contain letters, digits, `.`, `-`, or `_`".to_owned());
    }
    Ok(())
}

/// Resolves a validated profile path entry against `workspace_dir` and `home_dir`,
/// canonicalizing the deepest existing ancestor so OS kernels (such as macOS
/// `/var` -> `/private/var`) evaluate the real path.
pub fn resolve_sandbox_path(
    raw: &str,
    workspace_dir: &Path,
    home_dir: Option<&Path>,
) -> Result<PathBuf, SandboxError> {
    validate_configured_path_entry(raw)
        .map_err(|reason| SandboxError::InvalidPath { reason })?;

    let expanded = if let Some(rest) = raw.strip_prefix("~/") {
        let home = home_dir
            .map(Path::to_path_buf)
            .or_else(dirs::home_dir)
            .ok_or_else(|| SandboxError::InvalidPath {
                reason: "unable to determine home directory for `~/` path".to_owned(),
            })?;
        home.join(rest)
    } else {
        let path = PathBuf::from(raw);
        if path.is_absolute() {
            path
        } else {
            workspace_dir.join(path)
        }
    };

    canonicalize_best_effort(&expanded)
}

/// Canonicalizes `path` if it exists; otherwise canonicalizes its deepest
/// existing ancestor and rejoins the remaining components.
pub fn canonicalize_best_effort(path: &Path) -> Result<PathBuf, SandboxError> {
    if !path.is_absolute() {
        return Err(SandboxError::InvalidPath {
            reason: "sandbox path must be absolute".to_owned(),
        });
    }
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(SandboxError::InvalidPath {
            reason: "sandbox path must not contain `..`".to_owned(),
        });
    }
    if let Ok(canon) = std::fs::canonicalize(path) {
        return Ok(canon);
    }
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut current = path.to_path_buf();
    while !current.exists() {
        let Some(name) = current.file_name() else {
            break;
        };
        suffix.push(name.to_os_string());
        if !current.pop() {
            break;
        }
    }
    let mut base = std::fs::canonicalize(&current).unwrap_or(current);
    for part in suffix.into_iter().rev() {
        base.push(part);
    }
    Ok(base)
}

/// Validates a [`SecurityProfile`]. When `forbid_builtin_shadow` is `true`,
/// custom profiles using a built-in preset id are rejected.
pub fn validate_profile(
    profile: &SecurityProfile,
    forbid_builtin_shadow: bool,
) -> SecurityProfileValidationResult {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();

    if !is_valid_profile_id(&profile.id) {
        errors.push(format!(
            "profile id must match `[a-z0-9][a-z0-9_-]{{0,{}}}`",
            MAX_PROFILE_ID_LEN - 1
        ));
    } else if forbid_builtin_shadow && BUILTIN_PRESET_IDS.contains(&profile.id.as_str()) {
        errors.push(format!(
            "custom profile id `{}` cannot override a built-in preset",
            profile.id
        ));
    }

    if profile.name.trim().is_empty()
        || profile.name.len() > MAX_PROFILE_NAME_LEN
        || profile.name.chars().any(char::is_control)
    {
        errors.push(format!(
            "profile name must be 1..={MAX_PROFILE_NAME_LEN} non-control characters"
        ));
    }

    if profile.description.chars().any(|c| c.is_control() && c != '\n') {
        errors.push("profile description contains disallowed control characters".to_owned());
    }

    if profile.writable_paths.len() > MAX_LIST_ENTRIES {
        errors.push(format!(
            "writablePaths exceeds maximum of {MAX_LIST_ENTRIES} entries"
        ));
    }
    for (idx, path) in profile.writable_paths.iter().enumerate() {
        if let Err(reason) = validate_configured_path_entry(path) {
            errors.push(format!("writablePaths[{idx}]: {reason}"));
        }
    }

    if profile.denied_read_paths.len() > MAX_LIST_ENTRIES {
        errors.push(format!(
            "deniedReadPaths exceeds maximum of {MAX_LIST_ENTRIES} entries"
        ));
    }
    for (idx, path) in profile.denied_read_paths.iter().enumerate() {
        if let Err(reason) = validate_configured_path_entry(path) {
            errors.push(format!("deniedReadPaths[{idx}]: {reason}"));
        }
    }

    let mut allowed_set = BTreeSet::new();
    if profile.allowed_domains.len() > MAX_LIST_ENTRIES {
        errors.push(format!(
            "allowedDomains exceeds maximum of {MAX_LIST_ENTRIES} entries"
        ));
    }
    for (idx, domain) in profile.allowed_domains.iter().enumerate() {
        match validate_domain_pattern(domain) {
            Ok(norm) => {
                allowed_set.insert(norm);
            }
            Err(reason) => errors.push(format!("allowedDomains[{idx}]: {reason}")),
        }
    }

    if profile.denied_domains.len() > MAX_LIST_ENTRIES {
        errors.push(format!(
            "deniedDomains exceeds maximum of {MAX_LIST_ENTRIES} entries"
        ));
    }
    for (idx, domain) in profile.denied_domains.iter().enumerate() {
        match validate_domain_pattern(domain) {
            Ok(norm) => {
                if allowed_set.contains(&norm) {
                    warnings.push(format!(
                        "domain `{norm}` appears in both allowedDomains and deniedDomains; deniedDomains takes precedence"
                    ));
                }
            }
            Err(reason) => errors.push(format!("deniedDomains[{idx}]: {reason}")),
        }
    }

    if let Some(servers) = &profile.allowed_mcp_servers {
        if servers.len() > MAX_LIST_ENTRIES {
            errors.push(format!(
                "allowedMcpServers exceeds maximum of {MAX_LIST_ENTRIES} entries"
            ));
        }
        for (idx, server) in servers.iter().enumerate() {
            if let Err(reason) = validate_mcp_server_name(server) {
                errors.push(format!("allowedMcpServers[{idx}]: {reason}"));
            }
        }
    }

    if profile.network_mode == NetworkMode::Allowlist {
        match profile.enforcement {
            SandboxEnforcement::Enforce => {
                errors.push(ALLOWLIST_ENFORCE_UNSUPPORTED_REASON.to_owned());
            }
            SandboxEnforcement::Warn => {
                warnings.push(ALLOWLIST_WARN_ADVISORY_WARNING.to_owned());
            }
            SandboxEnforcement::Off => {}
        }
        if profile.allowed_domains.is_empty() {
            warnings.push(
                "networkMode is `allowlist` with an empty allowedDomains list; all network domains will be denied"
                    .to_owned(),
            );
        }
    }

    if profile.enforcement == SandboxEnforcement::Off
        && (profile.confine_writes_to_workspace
            || profile.network_mode != NetworkMode::Allow
            || profile.block_git_push
            || !profile.denied_read_paths.is_empty())
    {
        warnings.push(
            "profile defines restrictions while enforcement is `off`; restrictions will not be applied until enforcement is set to `warn` or `enforce`"
                .to_owned(),
        );
    }

    SecurityProfileValidationResult {
        valid: errors.is_empty(),
        errors,
        warnings,
    }
}
