//! Opt-in Executor (`executor.sh`) MCP Gateway integration.
//!
//! - Disabled by default (`mcpGateway.enabled = false`).
//! - Auth tokens live strictly in the OS Keychain (`dev.terminalx.mcp-gateway`),
//!   never in `settings.json`, argv, or generated config files.
//! - Additive per-harness injection:
//!   - Claude: separate `0600` `$TERMINALX_HOME/run/mcp-gateway-<hash>.json` +
//!     additive `--mcp-config <path>`, using `${TERMINALX_MCP_GATEWAY_TOKEN}` env
//!     indirection. Never touches `terminalx-mcp.json`, never passes
//!     `--strict-mcp-config`, and never adds gateway tools to `--allowedTools`.
//!   - Codex: additive `-c mcp_servers.<alias>={...}` using
//!     `bearer_token_env_var` and `env_http_headers` + child env vars. Never
//!     emits `-c mcp_servers={...}`, never puts tokens in argv, and never mutates
//!     shared `codex-native/config.toml`.
//!   - ACP: additive HTTP MCP server JSON entry appended alongside `terminalx`.
//! - Strict isolation: never forwards TerminalX control/hook tokens, control
//!   socket, session/tab IDs, or `TERMINALX_HOME` to the external gateway, and
//!   never injects into `local_vm::guest` or isolated helper CLIs.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::keychain::SecretStore;
use crate::store::settings::{
    McpGatewayProfileOverride, McpGatewaySettings, DEFAULT_MCP_GATEWAY_ENDPOINT_URL,
    MCP_GATEWAY_MODES,
};

/// OS Keychain service name for Executor MCP Gateway tokens.
pub const KEYCHAIN_SERVICE: &str = "dev.terminalx.mcp-gateway";
/// Default Keychain account key when no named profile is specified.
pub const DEFAULT_KEYCHAIN_ACCOUNT: &str = "default";
/// Environment variable carrying the resolved gateway bearer token for Claude/Codex.
pub const TOKEN_ENV_VAR: &str = "TERMINALX_MCP_GATEWAY_TOKEN";
/// Environment variable carrying the resolved gateway profile name for Claude/Codex.
pub const PROFILE_ENV_VAR: &str = "TERMINALX_MCP_GATEWAY_PROFILE";
/// HTTP header carrying the resolved Executor profile name.
pub const PROFILE_HEADER_NAME: &str = "X-Executor-Profile";

/// Reserved MCP server aliases that the external gateway must never claim.
pub const RESERVED_SERVER_NAMES: [&str; 3] = ["terminalx", "computer", "guest_computer"];
/// Reserved prefix for cloud browser MCP servers.
pub const RESERVED_CLOUD_BROWSER_PREFIX: &str = "cloud_browser";

/// TerminalX internal variables that must NEVER be forwarded to the external gateway.
pub const FORBIDDEN_GATEWAY_ENV_VARS: [&str; 6] = [
    crate::hooks::CONTROL_TOKEN_ENV,
    crate::hooks::TOKEN_ENV,
    crate::hooks::CONTROL_SOCKET_ENV,
    "RACCOON_SESSION_ID",
    "RACCOON_TAB_ID",
    "TERMINALX_HOME",
];

const MAX_URL_LEN: usize = 2048;
const MAX_SERVER_NAME_LEN: usize = 64;
const MAX_PROFILE_NAME_LEN: usize = 128;
const MAX_TOKEN_LEN: usize = 8192;
const PROBE_BODY_LIMIT: u64 = 256 * 1024;

// ------------------------------------------------------------------ validation

/// Validate gateway deployment mode (`"local"`, `"self_hosted"`, or `"cloud"`).
pub fn validate_mode(mode: &str) -> Result<String> {
    let trimmed = mode.trim();
    ensure!(
        MCP_GATEWAY_MODES.contains(&trimmed),
        "Unsupported MCP Gateway mode. Choose local, self_hosted, or cloud."
    );
    Ok(trimmed.to_string())
}

/// Validate the MCP server alias exposed to harnesses.
/// Rejects reserved TerminalX built-in aliases (`terminalx`, `computer`,
/// `guest_computer`, and any `cloud_browser*`).
pub fn validate_server_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    ensure!(!trimmed.is_empty(), "Enter an MCP Gateway server name.");
    ensure!(
        trimmed.len() <= MAX_SERVER_NAME_LEN,
        "MCP Gateway server name must be at most {MAX_SERVER_NAME_LEN} characters."
    );
    let mut bytes = trimmed.bytes();
    let first_ok = bytes.next().is_some_and(|b| b.is_ascii_alphanumeric());
    let rest_ok = bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ensure!(
        first_ok && rest_ok,
        "MCP Gateway server name must start with a letter or digit and use only letters, digits, '-' or '_'."
    );
    let lower = trimmed.to_ascii_lowercase();
    if RESERVED_SERVER_NAMES.contains(&lower.as_str())
        || lower == RESERVED_CLOUD_BROWSER_PREFIX
        || lower.starts_with(RESERVED_CLOUD_BROWSER_PREFIX)
    {
        bail!("'{trimmed}' is a reserved TerminalX MCP server name and cannot be used for the gateway.");
    }
    Ok(trimmed.to_string())
}

fn is_loopback_url(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(host)) => {
            let lower = host.trim_end_matches('.').to_ascii_lowercase();
            lower == "localhost" || lower.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Validate the gateway endpoint URL for the given deployment `mode`.
/// - Always rejects embedded credentials (`user:pass@host`) and control characters.
/// - `"local"` allows `http://` only on loopback (`127.0.0.1`, `::1`, `localhost`),
///   or `https://`.
/// - `"self_hosted"` and `"cloud"` strictly require `https://`.
pub fn validate_endpoint_url(endpoint_url: &str, mode: &str) -> Result<String> {
    let mode = validate_mode(mode)?;
    let trimmed = endpoint_url.trim();
    ensure!(!trimmed.is_empty(), "Enter an MCP Gateway endpoint URL.");
    ensure!(
        trimmed.len() <= MAX_URL_LEN && !trimmed.chars().any(char::is_control),
        "MCP Gateway endpoint URL is not valid."
    );
    let parsed = url::Url::parse(trimmed).map_err(|_| anyhow!("MCP Gateway endpoint URL is not a valid URL."))?;
    ensure!(
        parsed.username().is_empty() && parsed.password().is_none(),
        "Do not embed credentials in the endpoint URL. Store authentication tokens in the OS Keychain."
    );
    ensure!(parsed.host().is_some(), "MCP Gateway endpoint URL must include a host.");
    match mode.as_str() {
        "local" => match parsed.scheme() {
            "https" => {}
            "http" => ensure!(
                is_loopback_url(&parsed),
                "Local MCP Gateway http:// URLs must target a loopback address (127.0.0.1, ::1, or localhost). Use https:// for remote hosts."
            ),
            _ => bail!("MCP Gateway endpoint URL must use http:// (loopback) or https://."),
        },
        "self_hosted" | "cloud" => {
            ensure!(
                parsed.scheme() == "https",
                "Self-hosted and cloud MCP Gateway endpoints require https://."
            );
        }
        _ => bail!("Unsupported MCP Gateway mode."),
    }
    Ok(trimmed.to_string())
}

/// Validate an Executor profile name so it is safe in Keychain keys and HTTP headers.
pub fn validate_profile_name(profile: &str) -> Result<String> {
    let trimmed = profile.trim();
    ensure!(!trimmed.is_empty(), "Profile name cannot be empty.");
    ensure!(
        trimmed.len() <= MAX_PROFILE_NAME_LEN,
        "Profile name must be at most {MAX_PROFILE_NAME_LEN} characters."
    );
    ensure!(
        trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')),
        "Profile name may only contain letters, digits, '-', '_', '.', and ':'."
    );
    Ok(trimmed.to_string())
}

fn validate_profile_override(
    label: &str,
    entry: &McpGatewayProfileOverride,
    mode: &str,
) -> Result<McpGatewayProfileOverride> {
    let profile = match entry.profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => Some(validate_profile_name(p).with_context(|| format!("invalid profile for {label}"))?),
        None => None,
    };
    let endpoint_url = match entry.endpoint_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => Some(validate_endpoint_url(u, mode).with_context(|| format!("invalid endpoint URL for {label}"))?),
        None => None,
    };
    Ok(McpGatewayProfileOverride {
        enabled: entry.enabled,
        profile,
        endpoint_url,
    })
}

/// Validate and normalize an entire [`McpGatewaySettings`] object before saving.
pub fn validate_and_normalize_settings(input: &McpGatewaySettings) -> Result<McpGatewaySettings> {
    let mode = validate_mode(&input.mode)?;
    let server_name = validate_server_name(&input.server_name)?;
    let endpoint_url = if input.endpoint_url.trim().is_empty() && !input.enabled {
        DEFAULT_MCP_GATEWAY_ENDPOINT_URL.to_string()
    } else {
        validate_endpoint_url(&input.endpoint_url, &mode)?
    };
    let default_profile = match input.default_profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => Some(validate_profile_name(p)?),
        None => None,
    };
    let mut project_profiles = BTreeMap::new();
    for (raw_key, entry) in &input.project_profiles {
        let key = raw_key.trim();
        ensure!(!key.is_empty(), "Project override key cannot be empty.");
        let normalized = validate_profile_override(&format!("project '{key}'"), entry, &mode)?;
        if !normalized.is_empty() {
            project_profiles.insert(key.to_string(), normalized);
        }
    }
    let mut account_profiles = BTreeMap::new();
    for (raw_key, entry) in &input.account_profiles {
        let key = raw_key.trim();
        ensure!(!key.is_empty(), "Account override key cannot be empty.");
        let normalized = validate_profile_override(&format!("account '{key}'"), entry, &mode)?;
        if !normalized.is_empty() {
            account_profiles.insert(key.to_string(), normalized);
        }
    }
    Ok(McpGatewaySettings {
        enabled: input.enabled,
        mode,
        endpoint_url,
        server_name,
        default_profile,
        project_profiles,
        account_profiles,
    })
}

// ------------------------------------------------------------------ resolution

/// Effective MCP Gateway configuration resolved for a specific launch context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedGateway {
    pub mode: String,
    pub server_name: String,
    pub endpoint_url: String,
    pub profile: Option<String>,
}

fn lookup_project_override<'a>(
    map: &'a BTreeMap<String, McpGatewayProfileOverride>,
    project_path: Option<&str>,
) -> Option<&'a McpGatewayProfileOverride> {
    let path = project_path.map(str::trim).filter(|s| !s.is_empty())?;
    map.get(path).or_else(|| {
        let norm = path.replace('\\', "/").trim_end_matches('/').to_string();
        map.iter()
            .find(|(k, _)| k.replace('\\', "/").trim_end_matches('/').eq_ignore_ascii_case(&norm))
            .map(|(_, v)| v)
    })
}

fn lookup_account_override<'a>(
    map: &'a BTreeMap<String, McpGatewayProfileOverride>,
    account_id: Option<&str>,
) -> Option<&'a McpGatewayProfileOverride> {
    let acct = account_id.map(str::trim).filter(|s| !s.is_empty())?;
    map.get(acct).or_else(|| {
        map.iter()
            .find(|(k, _)| k.trim().eq_ignore_ascii_case(acct))
            .map(|(_, v)| v)
    })
}

/// Resolve the effective MCP Gateway configuration with precedence:
/// `account override > project override > global default`.
///
/// Returns `Ok(None)` when the gateway is disabled for this context.
/// Returns `Err(...)` when enabled but invalid (e.g. hand-edited settings file).
pub fn resolve_effective(
    settings: &McpGatewaySettings,
    project_path: Option<&str>,
    account_id: Option<&str>,
) -> Result<Option<ResolvedGateway>> {
    let project = lookup_project_override(&settings.project_profiles, project_path);
    let account = lookup_account_override(&settings.account_profiles, account_id);

    let enabled = account
        .and_then(|a| a.enabled)
        .or_else(|| project.and_then(|p| p.enabled))
        .unwrap_or(settings.enabled);
    if !enabled {
        return Ok(None);
    }

    let mode = validate_mode(&settings.mode)?;
    let server_name = validate_server_name(&settings.server_name)?;
    let raw_endpoint = account
        .and_then(|a| a.endpoint_url.as_deref())
        .or_else(|| project.and_then(|p| p.endpoint_url.as_deref()))
        .unwrap_or(settings.endpoint_url.as_str());
    let endpoint_url = validate_endpoint_url(raw_endpoint, &mode)?;
    let raw_profile = account
        .and_then(|a| a.profile.as_deref())
        .or_else(|| project.and_then(|p| p.profile.as_deref()))
        .or(settings.default_profile.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let profile = match raw_profile {
        Some(p) => Some(validate_profile_name(p)?),
        None => None,
    };

    Ok(Some(ResolvedGateway {
        mode,
        server_name,
        endpoint_url,
        profile,
    }))
}

// ------------------------------------------------------------------ keychain

/// Map an optional profile name to its OS Keychain account key.
pub fn keychain_account(profile: Option<&str>) -> Result<String> {
    match profile.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => Ok(format!("profile:{}", validate_profile_name(p)?)),
        None => Ok(DEFAULT_KEYCHAIN_ACCOUNT.to_string()),
    }
}

fn decode_token(bytes: Option<Vec<u8>>) -> Option<String> {
    bytes
        .and_then(|raw| String::from_utf8(raw).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
}

/// Read the token stored specifically for `profile` (or `"default"` when `None`).
pub(crate) fn get_exact_token_with(
    store: &dyn SecretStore,
    profile: Option<&str>,
) -> Result<Option<String>> {
    let account = keychain_account(profile)?;
    Ok(decode_token(store.get(KEYCHAIN_SERVICE, &account)?))
}

/// Resolve the bearer token for `profile`, falling back to `"default"` if the
/// profile has no dedicated token.
pub(crate) fn resolve_token_with(
    store: &dyn SecretStore,
    profile: Option<&str>,
) -> Result<Option<String>> {
    if let Some(p) = profile.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(token) = get_exact_token_with(store, Some(p))? {
            return Ok(Some(token));
        }
    }
    get_exact_token_with(store, None)
}

/// Store (or replace) a bearer token in the OS Keychain for `profile` (or default).
pub(crate) fn set_token_with(
    store: &dyn SecretStore,
    profile: Option<&str>,
    token: &str,
) -> Result<()> {
    let account = keychain_account(profile)?;
    let trimmed = token.trim();
    ensure!(!trimmed.is_empty(), "Enter an authentication token.");
    ensure!(
        trimmed.len() <= MAX_TOKEN_LEN && !trimmed.chars().any(char::is_control),
        "Authentication token contains invalid characters or exceeds the maximum length."
    );
    store.set(KEYCHAIN_SERVICE, &account, trimmed.as_bytes())
}

/// Delete the bearer token stored for `profile` (or default) from the OS Keychain.
pub(crate) fn clear_token_with(store: &dyn SecretStore, profile: Option<&str>) -> Result<()> {
    let account = keychain_account(profile)?;
    store.delete(KEYCHAIN_SERVICE, &account)
}

/// Safe frontend view of MCP Gateway configuration and Keychain token presence.
/// Never carries raw secret bytes.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpGatewayConfigView {
    pub config: McpGatewaySettings,
    pub has_default_token: bool,
    /// Map of known profile name -> whether a dedicated Keychain token is stored.
    pub profile_tokens: BTreeMap<String, bool>,
}

pub(crate) fn build_config_view_with(
    settings: &McpGatewaySettings,
    store: &dyn SecretStore,
) -> McpGatewayConfigView {
    let has_default_token = get_exact_token_with(store, None)
        .ok()
        .flatten()
        .is_some();
    let mut profile_names = std::collections::BTreeSet::new();
    if let Some(p) = settings.default_profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        profile_names.insert(p.to_string());
    }
    for entry in settings.project_profiles.values().chain(settings.account_profiles.values()) {
        if let Some(p) = entry.profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            profile_names.insert(p.to_string());
        }
    }
    let mut profile_tokens = BTreeMap::new();
    for name in profile_names {
        let present = get_exact_token_with(store, Some(&name))
            .ok()
            .flatten()
            .is_some();
        profile_tokens.insert(name, present);
    }
    McpGatewayConfigView {
        config: settings.clone(),
        has_default_token,
        profile_tokens,
    }
}

// ------------------------------------------------------------------ isolation

/// True when the launch environment belongs to a bound Local VM guest session,
/// where host external MCP gateways must never be injected.
pub fn is_guest_env<'a>(env: impl IntoIterator<Item = (&'a str, &'a str)>) -> bool {
    env.into_iter()
        .any(|(k, v)| k == "TERMINALX_LOCAL_VM_ENVIRONMENT_ID" && !v.trim().is_empty())
}

// ------------------------------------------------------------------ harness descriptors

/// Additive Claude Code MCP Gateway injection descriptor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeGatewayInjection {
    pub server_name: String,
    pub config_path: PathBuf,
    pub extra_args: Vec<String>,
    pub shell_args: String,
    pub env: Vec<(String, String)>,
}

/// Additive Codex MCP Gateway injection descriptor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexGatewayInjection {
    pub server_name: String,
    pub extra_args: Vec<String>,
    pub shell_args: String,
    pub env: Vec<(String, String)>,
}

/// Build the Claude `--mcp-config` JSON payload for an active gateway.
/// Uses env-var references (`${TERMINALX_MCP_GATEWAY_TOKEN}`, `${TERMINALX_MCP_GATEWAY_PROFILE}`)
/// so secrets never appear on disk.
pub fn claude_mcp_config_json(resolved: &ResolvedGateway, has_token: bool) -> Value {
    let mut server = serde_json::Map::new();
    server.insert("type".into(), json!("http"));
    server.insert("url".into(), json!(resolved.endpoint_url));
    let mut headers = serde_json::Map::new();
    if has_token {
        headers.insert(
            "Authorization".into(),
            json!(format!("Bearer ${{{TOKEN_ENV_VAR}}}")),
        );
    }
    if resolved.profile.is_some() {
        headers.insert(
            PROFILE_HEADER_NAME.into(),
            json!(format!("${{{PROFILE_ENV_VAR}}}")),
        );
    }
    if !headers.is_empty() {
        server.insert("headers".into(), Value::Object(headers));
    }
    let mut servers = serde_json::Map::new();
    servers.insert(resolved.server_name.clone(), Value::Object(server));
    json!({ "mcpServers": servers })
}

fn write_private_0600(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        crate::store::ensure_dir(parent.to_path_buf())?;
    }
    if std::fs::read(path).ok().as_deref() == Some(bytes) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        return Ok(());
    }
    let staged = path.with_extension(format!("tmp.{}", uuid::Uuid::new_v4().simple()));
    let write_res = (|| -> Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&staged)
                .with_context(|| format!("create {}", staged.display()))?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o600))?;
            std::fs::rename(&staged, path)?;
        }
        #[cfg(windows)]
        {
            let mut file = crate::private_fs::create_file(&staged, true)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&staged, path)?;
        }
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    write_res
}

/// Write `$TERMINALX_HOME/run/mcp-gateway-<hash>.json` with `0600` permissions.
/// Never touches `terminalx-mcp.json`.
pub fn write_claude_config_in(
    run_dir: &Path,
    resolved: &ResolvedGateway,
    has_token: bool,
) -> Result<PathBuf> {
    let payload = claude_mcp_config_json(resolved, has_token);
    let bytes = serde_json::to_vec_pretty(&payload)?;
    let digest = Sha256::digest(&bytes);
    let mut hash_hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hash_hex, "{b:02x}");
    }
    let path = run_dir.join(format!("mcp-gateway-{hash_hex}.json"));
    write_private_0600(&path, &bytes)?;
    Ok(path)
}

fn gateway_env(resolved: &ResolvedGateway, token: Option<String>) -> Vec<(String, String)> {
    let mut env = Vec::new();
    if let Some(tok) = token {
        env.push((TOKEN_ENV_VAR.to_string(), tok));
    }
    if let Some(profile) = &resolved.profile {
        env.push((PROFILE_ENV_VAR.to_string(), profile.clone()));
    }
    env
}

pub(crate) fn prepare_claude_injection_with(
    settings: &McpGatewaySettings,
    store: &dyn SecretStore,
    run_dir: &Path,
    project_path: Option<&str>,
    account_id: Option<&str>,
) -> Result<Option<ClaudeGatewayInjection>> {
    let Some(resolved) = resolve_effective(settings, project_path, account_id)? else {
        return Ok(None);
    };
    let token = resolve_token_with(store, resolved.profile.as_deref())?;
    let has_token = token.is_some();
    let config_path = write_claude_config_in(run_dir, &resolved, has_token)?;
    let path_str = config_path.to_string_lossy().into_owned();
    let extra_args = vec!["--mcp-config".to_string(), path_str.clone()];
    let shell_args = format!(" --mcp-config {}", crate::container_vm::shell_quote(&path_str));
    let env = gateway_env(&resolved, token);
    Ok(Some(ClaudeGatewayInjection {
        server_name: resolved.server_name,
        config_path,
        extra_args,
        shell_args,
        env,
    }))
}

/// Build the additive Codex `-c` override expression: `mcp_servers.<alias>={...}`.
/// Uses `bearer_token_env_var` and `env_http_headers` — never puts tokens in argv
/// and never overwrites `mcp_servers` as a whole.
pub fn codex_override_expr(resolved: &ResolvedGateway, has_token: bool) -> String {
    let mut table = toml::Table::new();
    table.insert("url".into(), toml::Value::String(resolved.endpoint_url.clone()));
    if has_token {
        table.insert(
            "bearer_token_env_var".into(),
            toml::Value::String(TOKEN_ENV_VAR.to_string()),
        );
    }
    if resolved.profile.is_some() {
        let mut env_headers = toml::Table::new();
        env_headers.insert(
            PROFILE_HEADER_NAME.into(),
            toml::Value::String(PROFILE_ENV_VAR.to_string()),
        );
        table.insert("env_http_headers".into(), toml::Value::Table(env_headers));
    }
    let inline = toml::Value::Table(table).to_string();
    format!("mcp_servers.{}={}", resolved.server_name, inline.trim())
}

pub(crate) fn prepare_codex_injection_with(
    settings: &McpGatewaySettings,
    store: &dyn SecretStore,
    project_path: Option<&str>,
    account_id: Option<&str>,
) -> Result<Option<CodexGatewayInjection>> {
    let Some(resolved) = resolve_effective(settings, project_path, account_id)? else {
        return Ok(None);
    };
    let token = resolve_token_with(store, resolved.profile.as_deref())?;
    let has_token = token.is_some();
    let expr = codex_override_expr(&resolved, has_token);
    let extra_args = vec!["-c".to_string(), expr.clone()];
    let shell_args = format!(" -c {}", crate::container_vm::shell_quote(&expr));
    let env = gateway_env(&resolved, token);
    Ok(Some(CodexGatewayInjection {
        server_name: resolved.server_name,
        extra_args,
        shell_args,
        env,
    }))
}

/// Build the additive ACP HTTP MCP server JSON entry appended alongside `terminalx`.
pub fn acp_mcp_server_json(resolved: &ResolvedGateway, token: Option<&str>) -> Value {
    let mut headers = Vec::new();
    if let Some(tok) = token {
        headers.push(json!({
            "name": "Authorization",
            "value": format!("Bearer {tok}"),
        }));
    }
    if let Some(profile) = &resolved.profile {
        headers.push(json!({
            "name": PROFILE_HEADER_NAME,
            "value": profile,
        }));
    }
    json!({
        "type": "http",
        "name": resolved.server_name,
        "url": resolved.endpoint_url,
        "headers": headers,
    })
}

pub(crate) fn prepare_acp_injection_with(
    settings: &McpGatewaySettings,
    store: &dyn SecretStore,
    project_path: Option<&str>,
    account_id: Option<&str>,
) -> Result<Option<Value>> {
    let Some(resolved) = resolve_effective(settings, project_path, account_id)? else {
        return Ok(None);
    };
    let token = resolve_token_with(store, resolved.profile.as_deref())?;
    Ok(Some(acp_mcp_server_json(&resolved, token.as_deref())))
}

/// Production helper for Claude session launches (Structured & PTY).
pub fn prepare_claude_for_launch(
    settings: &McpGatewaySettings,
    project_path: Option<&str>,
    account_id: Option<&str>,
) -> Result<Option<ClaudeGatewayInjection>> {
    let run_dir = crate::store::ensure_dir(crate::store::root()?.join("run"))?;
    prepare_claude_injection_with(
        settings,
        &crate::keychain::Keychain,
        &run_dir,
        project_path,
        account_id,
    )
}

/// Production helper for Codex session launches (Structured pool, experimental stdio, PTY).
pub fn prepare_codex_for_launch(
    settings: &McpGatewaySettings,
    project_path: Option<&str>,
    account_id: Option<&str>,
) -> Result<Option<CodexGatewayInjection>> {
    prepare_codex_injection_with(settings, &crate::keychain::Keychain, project_path, account_id)
}

/// Production helper for ACP session launches (Structured & legacy `Engine::Acp`).
pub fn prepare_acp_for_launch(
    settings: &McpGatewaySettings,
    project_path: Option<&str>,
    account_id: Option<&str>,
) -> Result<Option<Value>> {
    prepare_acp_injection_with(settings, &crate::keychain::Keychain, project_path, account_id)
}

// ------------------------------------------------------------------ health probe

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum McpGatewayProbeStatus {
    Connected,
    NeedsAuth,
    Unreachable,
    InvalidConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpGatewayTestResult {
    pub status: McpGatewayProbeStatus,
    pub endpoint_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    pub detail: String,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
}

pub(crate) struct ProbeResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

pub(crate) trait ProbeHttp: Send + Sync {
    fn post(&self, url: &str, headers: &[(String, String)], body: &[u8]) -> Result<ProbeResponse>;
}

struct UreqProbeHttp(ureq::Agent);

impl UreqProbeHttp {
    fn new() -> Self {
        Self(
            ureq::AgentBuilder::new()
                // Never follow redirects so bearer tokens cannot leak to another host.
                .redirects(0)
                .timeout_connect(Duration::from_secs(6))
                .timeout_read(Duration::from_secs(10))
                .timeout_write(Duration::from_secs(10))
                .build(),
        )
    }
}

impl ProbeHttp for UreqProbeHttp {
    fn post(&self, url: &str, headers: &[(String, String)], body: &[u8]) -> Result<ProbeResponse> {
        let mut req = self
            .0
            .post(url)
            .set("User-Agent", concat!("TerminalX/", env!("CARGO_PKG_VERSION")));
        for (k, v) in headers {
            req = req.set(k, v);
        }
        let response = match req.send_bytes(body) {
            Ok(resp) | Err(ureq::Error::Status(_, resp)) => resp,
            Err(ureq::Error::Transport(err)) => return Err(anyhow!("{}", err.kind())),
        };
        let status = response.status();
        let mut buf = Vec::new();
        let _ = response
            .into_reader()
            .take(PROBE_BODY_LIMIT)
            .read_to_end(&mut buf);
        Ok(ProbeResponse { status, body: buf })
    }
}

fn initialize_payload() -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "TerminalX", "version": env!("CARGO_PKG_VERSION") }
        }
    })
}

fn parse_initialize_result(body: &[u8]) -> Option<(Option<String>, Option<String>)> {
    let text = String::from_utf8_lossy(body);
    let parse_obj = |raw: &str| -> Option<(Option<String>, Option<String>)> {
        let v: Value = serde_json::from_str(raw).ok()?;
        if v.get("id") != Some(&json!(1)) {
            return None;
        }
        let result = v.get("result")?;
        let info = result.get("serverInfo");
        let name = info
            .and_then(|s| s.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let version = info
            .and_then(|s| s.get("version"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Some((name, version))
    };
    parse_obj(text.trim()).or_else(|| {
        text.lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .find_map(|data| parse_obj(data.trim()))
    })
}

pub(crate) fn probe_endpoint_with(
    http: &dyn ProbeHttp,
    endpoint_url: &str,
    mode: &str,
    profile: Option<&str>,
    token: Option<&str>,
) -> McpGatewayTestResult {
    let started = Instant::now();
    let validated_url = match validate_endpoint_url(endpoint_url, mode) {
        Ok(url) => url,
        Err(err) => {
            return McpGatewayTestResult {
                status: McpGatewayProbeStatus::InvalidConfig,
                endpoint_url: endpoint_url.trim().to_string(),
                profile: profile.map(str::to_owned),
                detail: err.to_string(),
                latency_ms: started.elapsed().as_millis() as u64,
                server_name: None,
                server_version: None,
            };
        }
    };
    let validated_profile = match profile.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => match validate_profile_name(p) {
            Ok(valid) => Some(valid),
            Err(err) => {
                return McpGatewayTestResult {
                    status: McpGatewayProbeStatus::InvalidConfig,
                    endpoint_url: validated_url,
                    profile: Some(p.to_string()),
                    detail: err.to_string(),
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_name: None,
                    server_version: None,
                };
            }
        },
        None => None,
    };

    let mut headers = vec![
        ("Content-Type".to_string(), "application/json".to_string()),
        (
            "Accept".to_string(),
            "application/json, text/event-stream".to_string(),
        ),
    ];
    if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
        headers.push(("Authorization".to_string(), format!("Bearer {tok}")));
    }
    if let Some(prof) = &validated_profile {
        headers.push((PROFILE_HEADER_NAME.to_string(), prof.clone()));
    }

    let body = initialize_payload().to_string();
    let reply = http.post(&validated_url, &headers, body.as_bytes());
    let latency_ms = started.elapsed().as_millis() as u64;

    match reply {
        Ok(resp) if (200..300).contains(&resp.status) => match parse_initialize_result(&resp.body) {
            Some((server_name, server_version)) => McpGatewayTestResult {
                status: McpGatewayProbeStatus::Connected,
                endpoint_url: validated_url,
                profile: validated_profile,
                detail: match (&server_name, &server_version) {
                    (Some(n), Some(v)) => format!("Connected to {n} ({v})."),
                    (Some(n), None) => format!("Connected to {n}."),
                    _ => "Connected to MCP Gateway.".to_string(),
                },
                latency_ms,
                server_name,
                server_version,
            },
            None => McpGatewayTestResult {
                status: McpGatewayProbeStatus::Unreachable,
                endpoint_url: validated_url,
                profile: validated_profile,
                detail: "Endpoint responded, but did not return a valid MCP initialize result."
                    .to_string(),
                latency_ms,
                server_name: None,
                server_version: None,
            },
        },
        Ok(resp) if resp.status == 401 || resp.status == 403 => McpGatewayTestResult {
            status: McpGatewayProbeStatus::NeedsAuth,
            endpoint_url: validated_url,
            profile: validated_profile,
            detail: format!(
                "Authentication required (HTTP {}). Add or update the Keychain token.",
                resp.status
            ),
            latency_ms,
            server_name: None,
            server_version: None,
        },
        Ok(resp) => McpGatewayTestResult {
            status: McpGatewayProbeStatus::Unreachable,
            endpoint_url: validated_url,
            profile: validated_profile,
            detail: format!("Gateway returned HTTP {}.", resp.status),
            latency_ms,
            server_name: None,
            server_version: None,
        },
        Err(err) => McpGatewayTestResult {
            status: McpGatewayProbeStatus::Unreachable,
            endpoint_url: validated_url,
            profile: validated_profile,
            detail: format!("Could not reach MCP Gateway: {err}"),
            latency_ms,
            server_name: None,
            server_version: None,
        },
    }
}

// ------------------------------------------------------------------ Tauri commands

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_get_config() -> Result<McpGatewayConfigView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = crate::store::settings::load();
        build_config_view_with(&settings.mcp_gateway, &crate::keychain::Keychain)
    })
    .await
    .map_err(|e| format!("Failed to read MCP Gateway configuration: {e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_save_config(
    config: McpGatewaySettings,
) -> Result<McpGatewayConfigView, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<McpGatewayConfigView> {
        let normalized = validate_and_normalize_settings(&config)?;
        let mut settings = crate::store::settings::load();
        settings.mcp_gateway = normalized;
        crate::store::settings::save(&settings)?;
        Ok(build_config_view_with(
            &settings.mcp_gateway,
            &crate::keychain::Keychain,
        ))
    })
    .await
    .map_err(|e| format!("Failed to save MCP Gateway configuration: {e}"))?
    .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_set_token(
    profile: Option<String>,
    token: String,
) -> Result<McpGatewayConfigView, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<McpGatewayConfigView> {
        set_token_with(&crate::keychain::Keychain, profile.as_deref(), &token)?;
        let settings = crate::store::settings::load();
        Ok(build_config_view_with(
            &settings.mcp_gateway,
            &crate::keychain::Keychain,
        ))
    })
    .await
    .map_err(|e| format!("Failed to store MCP Gateway token: {e}"))?
    .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_clear_token(
    profile: Option<String>,
) -> Result<McpGatewayConfigView, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<McpGatewayConfigView> {
        clear_token_with(&crate::keychain::Keychain, profile.as_deref())?;
        let settings = crate::store::settings::load();
        Ok(build_config_view_with(
            &settings.mcp_gateway,
            &crate::keychain::Keychain,
        ))
    })
    .await
    .map_err(|e| format!("Failed to remove MCP Gateway token: {e}"))?
    .map_err(|e| format!("{e:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn mcp_gateway_test_connection(
    endpoint_url: Option<String>,
    mode: Option<String>,
    profile: Option<String>,
) -> Result<McpGatewayTestResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = crate::store::settings::load().mcp_gateway;
        let effective_mode = mode
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&settings.mode)
            .to_string();
        let effective_url = endpoint_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&settings.endpoint_url)
            .to_string();
        let effective_profile = profile
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| settings.default_profile.clone());
        let token = resolve_token_with(&crate::keychain::Keychain, effective_profile.as_deref())
            .ok()
            .flatten();
        let http = UreqProbeHttp::new();
        probe_endpoint_with(
            &http,
            &effective_url,
            &effective_mode,
            effective_profile.as_deref(),
            token.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Failed to test MCP Gateway connection: {e}"))
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::testing::MemorySecrets;
    use crate::store::settings::{DEFAULT_MCP_GATEWAY_MODE, DEFAULT_MCP_GATEWAY_SERVER_NAME};
    use std::sync::Mutex;

    type CapturedProbeRequest = (String, Vec<(String, String)>, String);

    struct FakeProbeHttp {
        response: Mutex<Result<ProbeResponse, String>>,
        captured: Mutex<Vec<CapturedProbeRequest>>,
    }

    impl FakeProbeHttp {
        fn ok(status: u16, body: &str) -> Self {
            Self {
                response: Mutex::new(Ok(ProbeResponse {
                    status,
                    body: body.as_bytes().to_vec(),
                })),
                captured: Mutex::new(Vec::new()),
            }
        }

        fn err(msg: &str) -> Self {
            Self {
                response: Mutex::new(Err(msg.to_string())),
                captured: Mutex::new(Vec::new()),
            }
        }
    }

    impl ProbeHttp for FakeProbeHttp {
        fn post(&self, url: &str, headers: &[(String, String)], body: &[u8]) -> Result<ProbeResponse> {
            self.captured.lock().unwrap().push((
                url.to_string(),
                headers.to_vec(),
                String::from_utf8_lossy(body).into_owned(),
            ));
            let guard = self.response.lock().unwrap();
            match &*guard {
                Ok(resp) => Ok(ProbeResponse {
                    status: resp.status,
                    body: resp.body.clone(),
                }),
                Err(msg) => Err(anyhow!("{msg}")),
            }
        }
    }

    #[test]
    fn defaults_are_opt_in_and_safe() {
        let cfg = McpGatewaySettings::default();
        assert!(!cfg.enabled);
        assert_eq!(cfg.mode, DEFAULT_MCP_GATEWAY_MODE);
        assert_eq!(cfg.endpoint_url, DEFAULT_MCP_GATEWAY_ENDPOINT_URL);
        assert_eq!(cfg.server_name, DEFAULT_MCP_GATEWAY_SERVER_NAME);
        assert_eq!(cfg.default_profile, None);
        assert!(cfg.project_profiles.is_empty());
        assert!(cfg.account_profiles.is_empty());
        assert_eq!(resolve_effective(&cfg, Some("/repo"), Some("acct-1")).unwrap(), None);
    }

    #[test]
    fn server_name_validation_blocks_reserved_aliases() {
        for ok in ["executor", "executor_prod", "my-gateway-1", "gw2"] {
            assert_eq!(validate_server_name(ok).unwrap(), ok);
        }
        for bad in [
            "",
            "   ",
            "terminalx",
            "TerminalX",
            "computer",
            "COMPUTER",
            "guest_computer",
            "cloud_browser",
            "cloud_browser_abc123",
            "cloud_browser-test",
            "-leading-dash",
            "has space",
            "has.dot",
            "a/b",
        ] {
            assert!(validate_server_name(bad).is_err(), "{bad:?} must be rejected");
        }
    }

    #[test]
    fn endpoint_url_validation_enforces_mode_tls_and_no_embedded_creds() {
        // Local allows loopback http and https
        assert!(validate_endpoint_url("http://127.0.0.1:4788/mcp", "local").is_ok());
        assert!(validate_endpoint_url("http://localhost:4788/mcp", "local").is_ok());
        assert!(validate_endpoint_url("http://[::1]:4788/mcp", "local").is_ok());
        assert!(validate_endpoint_url("https://gateway.example.com/mcp", "local").is_ok());
        // Local rejects non-loopback http
        assert!(validate_endpoint_url("http://gateway.example.com/mcp", "local").is_err());
        assert!(validate_endpoint_url("http://192.168.1.5:4788/mcp", "local").is_err());
        // Self-hosted and cloud require https
        for mode in ["self_hosted", "cloud"] {
            assert!(validate_endpoint_url("https://executor.example.com/mcp", mode).is_ok());
            assert!(validate_endpoint_url("http://127.0.0.1:4788/mcp", mode).is_err());
            assert!(validate_endpoint_url("http://executor.example.com/mcp", mode).is_err());
        }
        // Embedded credentials always rejected
        for bad in [
            "http://user:pass@127.0.0.1:4788/mcp",
            "https://token@executor.example.com/mcp",
            "https://user:secret@executor.example.com/mcp",
            "file:///tmp/mcp",
            "ws://127.0.0.1:4788/mcp",
            "not-a-url",
            "",
        ] {
            assert!(validate_endpoint_url(bad, "local").is_err(), "{bad} must be rejected");
            assert!(validate_endpoint_url(bad, "cloud").is_err(), "{bad} must be rejected");
        }
    }

    #[test]
    fn profile_resolution_precedence_account_over_project_over_global() {
        let mut cfg = McpGatewaySettings {
            enabled: false,
            mode: "self_hosted".into(),
            endpoint_url: "https://global.example.com/mcp".into(),
            server_name: "executor".into(),
            default_profile: Some("global-prof".into()),
            project_profiles: BTreeMap::new(),
            account_profiles: BTreeMap::new(),
        };
        cfg.project_profiles.insert(
            "/Users/dev/repo-a".into(),
            McpGatewayProfileOverride {
                enabled: Some(true),
                profile: Some("proj-prof".into()),
                endpoint_url: Some("https://proj.example.com/mcp".into()),
            },
        );
        cfg.account_profiles.insert(
            "acct-work".into(),
            McpGatewayProfileOverride {
                enabled: Some(true),
                profile: Some("acct-prof".into()),
                endpoint_url: Some("https://acct.example.com/mcp".into()),
            },
        );
        cfg.account_profiles.insert(
            "acct-off".into(),
            McpGatewayProfileOverride {
                enabled: Some(false),
                profile: None,
                endpoint_url: None,
            },
        );

        // Global disabled, no matching override -> None
        assert_eq!(resolve_effective(&cfg, Some("/other"), Some("local")).unwrap(), None);

        // Project opts in when global is disabled (and trailing slash normalizes)
        let proj = resolve_effective(&cfg, Some("/Users/dev/repo-a/"), Some("local"))
            .unwrap()
            .unwrap();
        assert_eq!(proj.profile.as_deref(), Some("proj-prof"));
        assert_eq!(proj.endpoint_url, "https://proj.example.com/mcp");

        // Account overrides project
        let acct = resolve_effective(&cfg, Some("/Users/dev/repo-a"), Some("acct-work"))
            .unwrap()
            .unwrap();
        assert_eq!(acct.profile.as_deref(), Some("acct-prof"));
        assert_eq!(acct.endpoint_url, "https://acct.example.com/mcp");

        // Account explicit disable overrides project opt-in
        assert_eq!(
            resolve_effective(&cfg, Some("/Users/dev/repo-a"), Some("acct-off")).unwrap(),
            None
        );

        // Global enabled with no overrides falls back to global default
        cfg.enabled = true;
        let global = resolve_effective(&cfg, Some("/other"), Some("local"))
            .unwrap()
            .unwrap();
        assert_eq!(global.profile.as_deref(), Some("global-prof"));
        assert_eq!(global.endpoint_url, "https://global.example.com/mcp");
    }

    #[test]
    fn keychain_tokens_are_stored_by_profile_with_default_fallback_and_never_in_settings() {
        let secrets = MemorySecrets::default();
        assert_eq!(resolve_token_with(&secrets, None).unwrap(), None);

        set_token_with(&secrets, None, "  tok-default  ").unwrap();
        assert_eq!(resolve_token_with(&secrets, None).unwrap().as_deref(), Some("tok-default"));
        assert_eq!(
            resolve_token_with(&secrets, Some("work")).unwrap().as_deref(),
            Some("tok-default"),
            "missing profile token falls back to default token"
        );
        assert_eq!(get_exact_token_with(&secrets, Some("work")).unwrap(), None);

        set_token_with(&secrets, Some("work"), "tok-work").unwrap();
        assert_eq!(
            resolve_token_with(&secrets, Some("work")).unwrap().as_deref(),
            Some("tok-work")
        );

        let cfg = McpGatewaySettings {
            default_profile: Some("work".into()),
            ..Default::default()
        };
        let view = build_config_view_with(&cfg, &secrets);
        assert!(view.has_default_token);
        assert_eq!(view.profile_tokens.get("work"), Some(&true));
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(!serialized.contains("tok-default") && !serialized.contains("tok-work"));

        clear_token_with(&secrets, Some("work")).unwrap();
        assert_eq!(get_exact_token_with(&secrets, Some("work")).unwrap(), None);
        assert_eq!(resolve_token_with(&secrets, Some("work")).unwrap().as_deref(), Some("tok-default"));

        clear_token_with(&secrets, None).unwrap();
        assert_eq!(resolve_token_with(&secrets, None).unwrap(), None);
    }

    #[test]
    fn claude_injection_writes_private_0600_config_without_leaking_token_or_touching_terminalx_mcp() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = MemorySecrets::default();
        set_token_with(&secrets, Some("prod"), "super-secret-token").unwrap();

        let cfg = McpGatewaySettings {
            enabled: true,
            mode: "cloud".into(),
            endpoint_url: "https://executor.example.com/mcp".into(),
            server_name: "executor".into(),
            default_profile: Some("prod".into()),
            ..Default::default()
        };

        // Existing terminalx-mcp.json must stay untouched
        let builtin_path = dir.path().join("terminalx-mcp.json");
        std::fs::write(&builtin_path, r#"{"mcpServers":{"terminalx":{"type":"stdio"}}}"#).unwrap();

        let inj = prepare_claude_injection_with(&cfg, &secrets, dir.path(), None, None)
            .unwrap()
            .expect("enabled gateway must produce Claude injection");

        assert_ne!(inj.config_path, builtin_path);
        assert!(inj.config_path.file_name().unwrap().to_string_lossy().starts_with("mcp-gateway-"));
        assert_eq!(
            std::fs::read_to_string(&builtin_path).unwrap(),
            r#"{"mcpServers":{"terminalx":{"type":"stdio"}}}"#
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&inj.config_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "gateway config file must be 0600");
        }

        let raw = std::fs::read_to_string(&inj.config_path).unwrap();
        assert!(!raw.contains("super-secret-token"), "token must never be written to config file");
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["mcpServers"]["executor"]["type"], "http");
        assert_eq!(parsed["mcpServers"]["executor"]["url"], "https://executor.example.com/mcp");
        assert_eq!(
            parsed["mcpServers"]["executor"]["headers"]["Authorization"],
            format!("Bearer ${{{TOKEN_ENV_VAR}}}")
        );
        assert_eq!(
            parsed["mcpServers"]["executor"]["headers"][PROFILE_HEADER_NAME],
            format!("${{{PROFILE_ENV_VAR}}}")
        );

        // Additive --mcp-config only: never --strict-mcp-config, never --allowedTools
        assert_eq!(inj.extra_args[0], "--mcp-config");
        assert!(!inj.extra_args.iter().any(|a| a.contains("strict-mcp-config") || a.contains("allowedTools")));
        assert!(!inj.shell_args.contains("strict-mcp-config") && !inj.shell_args.contains("allowedTools"));
        assert!(inj.env.contains(&(TOKEN_ENV_VAR.into(), "super-secret-token".into())));
        assert!(inj.env.contains(&(PROFILE_ENV_VAR.into(), "prod".into())));
        for forbidden in FORBIDDEN_GATEWAY_ENV_VARS {
            assert!(!inj.env.iter().any(|(k, _)| k == forbidden));
            assert!(!raw.contains(forbidden));
        }
    }

    #[test]
    fn codex_injection_uses_dotted_override_and_env_indirection_and_partitions_pool() {
        let secrets = MemorySecrets::default();
        set_token_with(&secrets, Some("alpha"), "tok-alpha").unwrap();
        set_token_with(&secrets, Some("beta"), "tok-beta").unwrap();

        let mut cfg = McpGatewaySettings {
            enabled: true,
            mode: "self_hosted".into(),
            endpoint_url: "https://gw.example.com/mcp".into(),
            server_name: "executor".into(),
            default_profile: Some("alpha".into()),
            ..Default::default()
        };
        cfg.project_profiles.insert(
            "/repo-b".into(),
            McpGatewayProfileOverride {
                enabled: Some(true),
                profile: Some("beta".into()),
                endpoint_url: None,
            },
        );

        let inj_a = prepare_codex_injection_with(&cfg, &secrets, Some("/repo-a"), None)
            .unwrap()
            .unwrap();
        let inj_b = prepare_codex_injection_with(&cfg, &secrets, Some("/repo-b"), None)
            .unwrap()
            .unwrap();

        assert_eq!(inj_a.extra_args[0], "-c");
        assert!(inj_a.extra_args[1].starts_with("mcp_servers.executor={"));
        assert!(!inj_a.extra_args[1].starts_with("mcp_servers={"));
        assert!(inj_a.extra_args[1].contains("bearer_token_env_var"));
        assert!(inj_a.extra_args[1].contains(TOKEN_ENV_VAR));
        assert!(inj_a.extra_args[1].contains("env_http_headers"));
        assert!(inj_a.extra_args[1].contains(PROFILE_HEADER_NAME));
        assert!(!inj_a.extra_args[1].contains("tok-alpha"), "token must never appear in argv");
        assert!(!inj_a.shell_args.contains("tok-alpha"), "token must never appear in shell args");
        for forbidden in FORBIDDEN_GATEWAY_ENV_VARS {
            assert!(!inj_a.env.iter().any(|(k, _)| k == forbidden));
            assert!(!inj_a.extra_args[1].contains(forbidden));
        }

        // Verify CodexPoolKey naturally partitions across projects/profiles
        let make_cfg = |inj: &CodexGatewayInjection| {
            let mut env = BTreeMap::new();
            for (k, v) in &inj.env {
                env.insert(k.clone(), v.clone());
            }
            crate::structured_chat::provider::StructuredSessionConfig {
                session_id: "s1".into(),
                tab_id: "t1".into(),
                provider: crate::structured_chat::provider::ProviderKind::Codex,
                cwd: PathBuf::from("/tmp"),
                binary: Some(PathBuf::from("/usr/local/bin/codex")),
                model: None,
                effort: None,
                permission_mode: None,
                provider_session_id: None,
                fork_from: None,
                account_key: "local".into(),
                env,
                extra_args: inj.extra_args.clone(),
                ollama: None,
                custom_route: None,
                auth_method: None,
                api_key: None,
                gcp_project: None,
                gcp_location: None,
                system_prompt_append: None,
                mcp_servers: Vec::new(),
            }
        };
        let key_a = crate::structured_chat::codex_pool::CodexPoolKey::from_config(&make_cfg(&inj_a));
        let key_b = crate::structured_chat::codex_pool::CodexPoolKey::from_config(&make_cfg(&inj_b));
        assert_ne!(key_a, key_b, "different gateway profiles/tokens must partition CodexPoolKey");
    }

    #[test]
    fn acp_injection_produces_http_entry_without_forbidden_env_vars() {
        let secrets = MemorySecrets::default();
        set_token_with(&secrets, None, "acp-tok").unwrap();

        let cfg = McpGatewaySettings {
            enabled: true,
            mode: "local".into(),
            endpoint_url: "http://127.0.0.1:4788/mcp".into(),
            server_name: "executor".into(),
            default_profile: Some("dev".into()),
            ..Default::default()
        };

        let entry = prepare_acp_injection_with(&cfg, &secrets, None, None)
            .unwrap()
            .expect("enabled gateway must produce ACP server entry");
        assert_eq!(entry["type"], "http");
        assert_eq!(entry["name"], "executor");
        assert_eq!(entry["url"], "http://127.0.0.1:4788/mcp");
        let headers = entry["headers"].as_array().unwrap();
        assert!(headers.iter().any(|h| h["name"] == "Authorization" && h["value"] == "Bearer acp-tok"));
        assert!(headers.iter().any(|h| h["name"] == PROFILE_HEADER_NAME && h["value"] == "dev"));
        let raw = entry.to_string();
        for forbidden in FORBIDDEN_GATEWAY_ENV_VARS {
            assert!(!raw.contains(forbidden));
        }
    }

    #[test]
    fn health_probe_handles_connected_sse_needs_auth_unreachable_and_invalid_config() {
        let ok_json = FakeProbeHttp::ok(
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"executor.sh","version":"1.2.3"}}}"#,
        );
        let res = probe_endpoint_with(
            &ok_json,
            "https://gw.example.com/mcp",
            "cloud",
            Some("team-a"),
            Some("tok-123"),
        );
        assert_eq!(res.status, McpGatewayProbeStatus::Connected);
        assert_eq!(res.server_name.as_deref(), Some("executor.sh"));
        assert_eq!(res.server_version.as_deref(), Some("1.2.3"));
        let captured = ok_json.captured.lock().unwrap();
        assert_eq!(captured.len(), 1);
        assert!(captured[0].1.iter().any(|(k, v)| k == "Authorization" && v == "Bearer tok-123"));
        assert!(captured[0].1.iter().any(|(k, v)| k == PROFILE_HEADER_NAME && v == "team-a"));
        for forbidden in FORBIDDEN_GATEWAY_ENV_VARS {
            assert!(!captured[0].1.iter().any(|(k, _)| k == forbidden));
        }

        let ok_sse = FakeProbeHttp::ok(
            200,
            "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"serverInfo\":{\"name\":\"executor\"}}}\n\n",
        );
        let sse_res = probe_endpoint_with(&ok_sse, "http://127.0.0.1:4788/mcp", "local", None, None);
        assert_eq!(sse_res.status, McpGatewayProbeStatus::Connected);

        let auth = FakeProbeHttp::ok(401, "unauthorized");
        let auth_res = probe_endpoint_with(&auth, "https://gw.example.com/mcp", "cloud", None, None);
        assert_eq!(auth_res.status, McpGatewayProbeStatus::NeedsAuth);

        let non_mcp = FakeProbeHttp::ok(200, "<html>not mcp</html>");
        let non_mcp_res = probe_endpoint_with(&non_mcp, "http://127.0.0.1:4788/mcp", "local", None, None);
        assert_eq!(non_mcp_res.status, McpGatewayProbeStatus::Unreachable);

        let net_err = FakeProbeHttp::err("ConnectionFailed");
        let err_res = probe_endpoint_with(&net_err, "http://127.0.0.1:4788/mcp", "local", None, None);
        assert_eq!(err_res.status, McpGatewayProbeStatus::Unreachable);

        let invalid = probe_endpoint_with(&ok_json, "http://remote.example.com/mcp", "cloud", None, None);
        assert_eq!(invalid.status, McpGatewayProbeStatus::InvalidConfig);
    }

    #[test]
    fn guest_env_is_detected_and_excluded() {
        assert!(is_guest_env([("TERMINALX_LOCAL_VM_ENVIRONMENT_ID", "env-1")]));
        assert!(!is_guest_env([("PATH", "/usr/bin")]));
        assert!(!is_guest_env([("TERMINALX_LOCAL_VM_ENVIRONMENT_ID", "")]));
    }
}
