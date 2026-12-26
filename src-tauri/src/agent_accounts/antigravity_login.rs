//! Terminal-free Google Antigravity (`agy acp --login`) authentication and
//! 4-method instance auth configuration (`oauth-personal`, `oauth-business`,
//! `gemini-api-key`, `agent-platform`).
//!
//! Strictly honors Antigravity's TOS by following the official website
//! OAuth code-exchange flow:
//! - `agy acp --login` generates an official Google OAuth URL redirecting to
//!   `https://antigravity.google/oauth-callback`.
//! - The user completes sign-in on Google / Antigravity's official website and
//!   pastes the temporary code (or full `https://antigravity.google/oauth-callback`
//!   URL) back into TerminalX.
//! - TerminalX validates the redirect URI and OAuth `state` before forwarding
//!   the code to `agy acp --login` stdin.
//! - API keys for `gemini-api-key` and `agent-platform` are stored in a `0600`
//!   secret file outside `settings.json`, never inside plain settings JSON.

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::structured_chat::acp::dialects::antigravity::default_antigravity_profile_dir;
use crate::structured_chat::acp::{invalidate_cache, resolve_provider_binary};
use crate::structured_chat::provider::ProviderKind;

/// Official Antigravity OAuth callback page where `agy acp --login` displays
/// the temporary verification code for the user to paste back.
pub const ANTIGRAVITY_CODE_REDIRECT_URI: &str = "https://antigravity.google/oauth-callback";

/// Isolated Antigravity profile slot used for per-workspace cloud VM sign-in
/// (`agy acp --login` over workspace RPC `antigravity-login/1`).
pub const WORKSPACE_ACCOUNT_KEY: &str = "workspace";

/// Supported Antigravity authentication methods (matching `agy acp` `authMethods`).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AntigravityAuthMethod {
    #[default]
    OauthPersonal,
    OauthBusiness,
    GeminiApiKey,
    AgentPlatform,
}

impl AntigravityAuthMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OauthPersonal => "oauth-personal",
            Self::OauthBusiness => "oauth-business",
            Self::GeminiApiKey => "gemini-api-key",
            Self::AgentPlatform => "agent-platform",
        }
    }

    #[allow(dead_code)]
    pub fn uses_browser(self) -> bool {
        matches!(self, Self::OauthPersonal | Self::OauthBusiness)
    }
}

/// Parsed & validated official Google/Antigravity authorization URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAuthorizationUrl {
    pub authorization_url: String,
    pub redirect_uri: String,
    pub state: String,
}

/// Non-secret auth configuration persisted per Antigravity account slot.
/// API keys live in a `0600` secret file outside `settings.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityAuthConfig {
    #[serde(default)]
    pub account_key: String,
    #[serde(default)]
    pub auth_method: AntigravityAuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gcp_project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gcp_location: Option<String>,
    /// True when an API key is saved in the profile's `0600` credential file.
    #[serde(default)]
    pub has_api_key: bool,
    /// Masked preview of the saved API key (e.g. `AIza••••…9x1a`), never the raw secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_masked: Option<String>,
}

/// Live state of an in-flight `agy acp --login` flow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravitySignInStatus {
    pub flow_id: Option<String>,
    pub account_key: String,
    pub phase: String, // idle | starting | waiting | verifying | signed_in | failed | cancelled
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct ActiveFlow {
    flow_id: String,
    #[allow(dead_code)]
    account_key: String,
    pending_auth: Option<ParsedAuthorizationUrl>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    child: Arc<Mutex<Child>>,
    answered: bool,
}

struct SignInManager {
    status: AntigravitySignInStatus,
    active: Option<ActiveFlow>,
}

static MANAGER: OnceLock<Mutex<SignInManager>> = OnceLock::new();

fn manager() -> &'static Mutex<SignInManager> {
    MANAGER.get_or_init(|| {
        Mutex::new(SignInManager {
            status: AntigravitySignInStatus {
                flow_id: None,
                account_key: "local".into(),
                phase: "idle".into(),
                authorization_url: None,
                redirect_uri: None,
                error: None,
            },
            active: None,
        })
    })
}

fn normalized_key(account_key: &str) -> &str {
    let trimmed = account_key.trim();
    if trimmed.is_empty() {
        "local"
    } else {
        trimmed
    }
}

fn config_file_path(account_key: &str) -> PathBuf {
    default_antigravity_profile_dir(normalized_key(account_key)).join("terminalx-auth.json")
}

fn api_key_secret_path(account_key: &str) -> PathBuf {
    default_antigravity_profile_dir(normalized_key(account_key)).join("api-key.secret")
}

/// Mask an API key for safe display in Settings (never leaks full key).
pub fn mask_api_key(key: &str) -> String {
    let trimmed = key.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let prefix: String = chars[..4].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}••••••••{suffix}")
}

/// Read the saved API key from the `0600` secret file (never stored in `settings.json`).
pub fn read_saved_api_key(account_key: &str) -> Option<String> {
    let path = api_key_secret_path(account_key);
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Save an API key for `gemini-api-key` or `agent-platform` into a `0600`
/// secret file outside `settings.json`.
pub fn save_api_key(account_key: &str, api_key: &str) -> anyhow::Result<AntigravityAuthConfig> {
    let trimmed = api_key.trim();
    if trimmed.is_empty() {
        anyhow::bail!("Enter a valid API key.");
    }
    if trimmed.contains('\n') || trimmed.contains('\r') || trimmed.len() > 4096 {
        anyhow::bail!("API key must be a single line.");
    }
    let key = normalized_key(account_key);
    let profile_dir = default_antigravity_profile_dir(key);
    std::fs::create_dir_all(&profile_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&profile_dir, std::fs::Permissions::from_mode(0o700));
    }

    let secret_path = api_key_secret_path(key);
    std::fs::write(&secret_path, format!("{trimmed}\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&secret_path, std::fs::Permissions::from_mode(0o600));
    }

    let existing = load_auth_config(key);
    let method = if matches!(
        existing.auth_method,
        AntigravityAuthMethod::GeminiApiKey | AntigravityAuthMethod::AgentPlatform
    ) {
        existing.auth_method
    } else {
        AntigravityAuthMethod::GeminiApiKey
    };
    save_auth_config(
        key,
        method,
        existing.gcp_project,
        existing.gcp_location,
        true,
    )
}

/// Delete the saved API key secret file for `account_key`.
pub fn remove_api_key(account_key: &str) -> anyhow::Result<AntigravityAuthConfig> {
    let key = normalized_key(account_key);
    {
        let _cred_guard = profile_credential_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let secret_path = api_key_secret_path(key);
        if secret_path.exists() {
            std::fs::remove_file(&secret_path)?;
        }
        crate::outside_work::remove_all_antigravity_isolated_dirs_locked()?;
    }
    let existing = load_auth_config(key);
    save_auth_config(
        key,
        existing.auth_method,
        existing.gcp_project,
        existing.gcp_location,
        false,
    )
}

/// Whether the `agy` CLI binary is installed and resolvable on this runtime.
pub fn cli_available() -> bool {
    resolve_provider_binary(&ProviderKind::Antigravity, None).is_some()
}

/// Canonical Antigravity OAuth credential filenames inside TerminalX's isolated
/// per-account Antigravity profile directory.
pub const OAUTH_CREDENTIAL_FILES: &[&str] = &[
    "antigravity-acp/antigravity-oauth-token",
    "antigravity-acp/oauth_creds.json",
    "antigravity-cli/antigravity-oauth-token",
    "oauth_creds.json",
    "credentials.json",
];

/// Antigravity-exclusive OAuth credential filenames under the shared host `~/.gemini/`
/// directory. Deliberately excludes `~/.gemini/oauth_creds.json` and
/// `~/.gemini/credentials.json` so Gemini CLI's own login can never trigger false
/// Antigravity readiness or be destroyed by Antigravity sign-out.
pub const HOST_ANTIGRAVITY_OAUTH_FILES: &[&str] = &[
    "antigravity-acp/antigravity-oauth-token",
    "antigravity-acp/oauth_creds.json",
    "antigravity-cli/antigravity-oauth-token",
];

/// Shared authentication-method-aware profile resolver matching
/// `structured_chat/acp/dialects/antigravity.rs`: non-local slots and
/// explicit non-personal auth methods (`oauth-business`, API key, Vertex)
/// use an isolated per-account profile; local `oauth-personal` uses host `~/.gemini`.
pub fn uses_isolated_profile(account_key: &str, auth_method: &str) -> bool {
    normalized_key(account_key) != "local"
        || matches!(
            auth_method,
            "gemini-api-key" | "agent-platform" | "oauth-business"
        )
}

/// Whether the Antigravity profile slot already holds saved `agy` OAuth credentials
/// on disk at the exact credential location selected for its active `auth_method`.
pub fn has_saved_oauth_credentials(account_key: &str) -> bool {
    let key = normalized_key(account_key);
    let cfg = load_auth_config(key);
    if uses_isolated_profile(key, cfg.auth_method.as_str()) {
        let profile_dir = default_antigravity_profile_dir(key);
        has_oauth_credentials_in_dir(&profile_dir, OAUTH_CREDENTIAL_FILES)
    } else if let Some(home) = dirs::home_dir() {
        has_oauth_credentials_in_dir(&home.join(".gemini"), HOST_ANTIGRAVITY_OAUTH_FILES)
    } else {
        false
    }
}

fn has_oauth_credentials_in_dir(profile_dir: &std::path::Path, files: &[&str]) -> bool {
    files.iter().any(|rel| {
        let path = profile_dir.join(rel);
        std::fs::metadata(&path).is_ok_and(|meta| meta.is_file() && meta.len() > 2)
    })
}

/// Process-wide lock serializing Antigravity OAuth credential cleanup in `sign_out`
/// with isolated usage-home token staging in `status/usage/antigravity.rs`.
pub(crate) fn profile_credential_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn remove_file_if_present(path: &std::path::Path, label: &str) -> anyhow::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(anyhow::Error::new(err)
            .context(format!("remove {label} {}", path.display()))),
    }
}

/// Sign out of Antigravity for `account_key`: cancels any active login flow,
/// removes saved OAuth credentials from the exact credential store selected by
/// the active `auth_method` (either isolated profile + staged usage token, or
/// host `~/.gemini` for local personal OAuth), propagates all non-NotFound
/// filesystem errors, and clears cached models.
pub fn sign_out(account_key: &str) -> anyhow::Result<AntigravitySignInStatus> {
    let key = normalized_key(account_key);
    let _ = cancel_sign_in();
    let cfg = load_auth_config(key);
    {
        let _cred_guard = profile_credential_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if uses_isolated_profile(key, cfg.auth_method.as_str()) {
            let profile_dir = default_antigravity_profile_dir(key);
            for rel in OAUTH_CREDENTIAL_FILES {
                let p = profile_dir.join(rel);
                remove_file_if_present(&p, "Antigravity OAuth credential")?;
            }
            // Also remove any staged usage-reader OAuth token copy under `usage-home`.
            let staged_token = profile_dir
                .join("usage-home")
                .join(".gemini")
                .join("antigravity-cli")
                .join("antigravity-oauth-token");
            remove_file_if_present(&staged_token, "staged Antigravity usage OAuth token")?;
        } else {
            let home = dirs::home_dir().ok_or_else(|| {
                anyhow::anyhow!("cannot determine home directory to remove Antigravity OAuth credentials")
            })?;
            let host_gemini_dir = home.join(".gemini");
            for rel in HOST_ANTIGRAVITY_OAUTH_FILES {
                let p = host_gemini_dir.join(rel);
                remove_file_if_present(&p, "Antigravity host OAuth credential")?;
            }
        }
        crate::outside_work::remove_all_antigravity_isolated_dirs_locked()?;
    }
    invalidate_cache(&ProviderKind::Antigravity);
    let mut mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
    mgr.status = AntigravitySignInStatus {
        flow_id: None,
        account_key: key.to_string(),
        phase: "idle".into(),
        authorization_url: None,
        redirect_uri: None,
        error: None,
    };
    Ok(mgr.status.clone())
}

/// Load persisted non-secret Antigravity auth config for an account slot.
pub fn load_auth_config(account_key: &str) -> AntigravityAuthConfig {
    let key = normalized_key(account_key);
    let path = config_file_path(key);
    let mut cfg: AntigravityAuthConfig = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if cfg.account_key.is_empty() {
        cfg.account_key = key.to_string();
    }
    let saved = read_saved_api_key(key);
    cfg.has_api_key = saved.is_some();
    cfg.api_key_masked = saved.as_deref().map(mask_api_key);
    cfg
}

/// Save Antigravity auth config (`auth_method`, optional `gcp_project`/`gcp_location`)
/// and write the clean `settings.json` expected by `agy acp` inside the isolated
/// profile directory (never writes API keys to `settings.json`).
pub fn save_auth_config(
    account_key: &str,
    auth_method: AntigravityAuthMethod,
    gcp_project: Option<String>,
    gcp_location: Option<String>,
    _has_api_key_hint: bool,
) -> anyhow::Result<AntigravityAuthConfig> {
    let key = normalized_key(account_key);
    let profile_dir = default_antigravity_profile_dir(key);
    std::fs::create_dir_all(&profile_dir)?;

    let saved = read_saved_api_key(key);
    let cfg = AntigravityAuthConfig {
        account_key: key.to_string(),
        auth_method,
        gcp_project: gcp_project
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        gcp_location: gcp_location
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        has_api_key: saved.is_some(),
        api_key_masked: saved.as_deref().map(mask_api_key),
    };

    // Write agy's own profile settings.json (auth.type + gcp only; NEVER secrets).
    let mut agy_settings = json!({ "auth": { "type": auth_method.as_str() } });
    let mut gcp = serde_json::Map::new();
    if let Some(p) = &cfg.gcp_project {
        gcp.insert("project".into(), json!(p));
    }
    if let Some(l) = &cfg.gcp_location {
        gcp.insert("location".into(), json!(l));
    }
    if !gcp.is_empty() {
        agy_settings["gcp"] = serde_json::Value::Object(gcp);
    }
    std::fs::write(
        profile_dir.join("settings.json"),
        format!("{agy_settings}\n"),
    )?;
    // Persist non-secret metadata only (omit masked key from file; re-computed on read).
    let persisted = AntigravityAuthConfig {
        api_key_masked: None,
        ..cfg.clone()
    };
    std::fs::write(
        config_file_path(key),
        serde_json::to_string_pretty(&persisted)?,
    )?;
    invalidate_cache(&ProviderKind::Antigravity);
    Ok(cfg)
}

/// Strictly validate an authorization URL emitted by `agy acp --login`
/// (matching T3 Code's `parseAntigravityAuthorizationUrl`).
/// Only accepts `https://accounts.google.com/o/oauth2/...` with
/// `response_type=code`, non-empty `state`, and `redirect_uri` equal to either
/// `https://antigravity.google/oauth-callback` or `http://127.0.0.1:<port>/`.
pub fn parse_authorization_url(raw_url: &str) -> Option<ParsedAuthorizationUrl> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > 16_384 || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("accounts.google.com") {
        return None;
    }
    if !matches!(parsed.path(), "/o/oauth2/auth" | "/o/oauth2/v2/auth") {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return None;
    }

    let mut response_types = Vec::new();
    let mut states = Vec::new();
    let mut redirects = Vec::new();
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "response_type" => response_types.push(v.into_owned()),
            "state" => states.push(v.into_owned()),
            "redirect_uri" => redirects.push(v.into_owned()),
            _ => {}
        }
    }
    if response_types.len() != 1 || response_types[0] != "code" {
        return None;
    }
    if states.len() != 1 || states[0].is_empty() || states[0].len() > 512 {
        return None;
    }
    if redirects.len() != 1 {
        return None;
    }
    let redirect_uri = &redirects[0];
    let valid_redirect = redirect_uri == ANTIGRAVITY_CODE_REDIRECT_URI
        || is_valid_loopback_redirect(redirect_uri);
    if !valid_redirect {
        return None;
    }
    Some(ParsedAuthorizationUrl {
        authorization_url: trimmed.to_string(),
        redirect_uri: redirect_uri.clone(),
        state: states[0].clone(),
    })
}

fn is_valid_loopback_redirect(uri: &str) -> bool {
    let Ok(u) = url::Url::parse(uri) else {
        return false;
    };
    u.scheme() == "http"
        && u.host_str() == Some("127.0.0.1")
        && u.port().is_some_and(|p| p >= 1024)
        && u.path() == "/"
        && u.query().is_none()
        && u.fragment().is_none()
}

/// Extract a validated Google/Antigravity OAuth URL from a line printed by `agy acp --login`.
pub fn extract_login_url(line: &str) -> Option<ParsedAuthorizationUrl> {
    for token in line.split_whitespace() {
        let cleaned = token.trim_matches(|c| matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | ','));
        if let Some(parsed) = parse_authorization_url(cleaned) {
            return Some(parsed);
        }
    }
    None
}

/// Validate and normalize the user's pasted code or `https://antigravity.google/oauth-callback`
/// URL against the active OAuth `state` and `redirect_uri` (matching T3 Code's
/// `antigravityLoginResponse`).
pub fn validate_login_response(
    pending: Option<&ParsedAuthorizationUrl>,
    pasted: &str,
) -> Option<String> {
    let value = pasted.trim();
    if value.is_empty() || value.len() > 16_384 || value.chars().any(char::is_whitespace) {
        return None;
    }
    // 1. Raw temporary code copied from https://antigravity.google/oauth-callback
    if value.len() <= 2048
        && !value.starts_with("http://")
        && !value.starts_with("https://")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'~' | b'-'))
    {
        return Some(value.to_string());
    }
    // 2. Full callback URL copied from https://antigravity.google/oauth-callback?state=...&code=...
    let u = url::Url::parse(value).ok()?;
    if !u.username().is_empty() || u.password().is_some() {
        return None;
    }
    let origin_and_path = format!(
        "{}://{}{}{}",
        u.scheme(),
        u.host_str()?,
        u.port().map(|p| format!(":{p}")).unwrap_or_default(),
        u.path()
    );
    let mut states = Vec::new();
    let mut codes = Vec::new();
    for (k, v) in u.query_pairs() {
        match k.as_ref() {
            "state" => states.push(v.into_owned()),
            "code" => codes.push(v.into_owned()),
            _ => {}
        }
    }
    if codes.len() != 1 || codes[0].trim().is_empty() {
        return None;
    }
    if let Some(p) = pending {
        if origin_and_path != p.redirect_uri {
            return None;
        }
        if states.len() != 1 || states[0] != p.state {
            return None;
        }
    } else if origin_and_path != ANTIGRAVITY_CODE_REDIRECT_URI
        && !is_valid_loopback_redirect(&origin_and_path)
    {
        return None;
    }
    // Pass the validated callback URL (or extracted code) cleanly to `agy acp --login`.
    Some(value.to_string())
}

/// Read the current Antigravity sign-in flow status.
pub fn sign_in_status() -> AntigravitySignInStatus {
    manager()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .status
        .clone()
}

/// Start a TOS-compliant `agy acp --login` flow for `account_key`.
/// Always forces website code-exchange mode (`SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0`)
/// so `agy acp --login` prints the official `https://accounts.google.com/...`
/// URL pointing to `https://antigravity.google/oauth-callback` and waits for
/// the user to complete sign-in on Antigravity's website and paste the code.
pub fn start_sign_in(account_key: &str) -> anyhow::Result<AntigravitySignInStatus> {
    let key = normalized_key(account_key).to_string();

    // Cancel any existing flow cleanly first.
    let _ = cancel_sign_in();

    let binary = resolve_provider_binary(&ProviderKind::Antigravity, None)
        .ok_or_else(|| anyhow::anyhow!("Antigravity CLI (`agy`) is not installed. Install it first, then try signing in again."))?;

    let mut cmd = Command::new(&binary);
    cmd.args(["acp", "--login"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .env("PYTHONUNBUFFERED", "1")
        // Force code-exchange via official `https://antigravity.google/oauth-callback`
        // rather than silently launching an uncontrolled host browser.
        .env("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 0");

    let cfg = load_auth_config(&key);
    if uses_isolated_profile(&key, cfg.auth_method.as_str()) {
        let profile_dir = default_antigravity_profile_dir(&key);
        std::fs::create_dir_all(&profile_dir)?;
        cmd.env("GEMINI_HOME", &profile_dir)
            .env("AGY_ACP_FORCE_FILE_STORAGE", "1");
    } else {
        // Match `structured_chat/acp/dialects/antigravity.rs`, which scrubs inherited
        // `GEMINI_HOME` so local personal OAuth login, launch, and readiness all target host `~/.gemini`.
        cmd.env_remove("GEMINI_HOME");
    }

    let mut child = cmd.spawn()?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let flow_id = uuid::Uuid::new_v4().to_string();

    let status = AntigravitySignInStatus {
        flow_id: Some(flow_id.clone()),
        account_key: key.clone(),
        phase: "starting".into(),
        authorization_url: None,
        redirect_uri: None,
        error: None,
    };

    let child_arc = Arc::new(Mutex::new(child));
    {
        let mut mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
        mgr.status = status.clone();
        mgr.active = Some(ActiveFlow {
            flow_id: flow_id.clone(),
            account_key: key.clone(),
            pending_auth: None,
            stdin: Arc::new(Mutex::new(stdin)),
            child: Arc::clone(&child_arc),
            answered: false,
        });
    }

    let spawn_reader = |stream: Box<dyn std::io::Read + Send>, fid: String| {
        let _ = thread::Builder::new()
            .name("tx-agy-login-read".into())
            .spawn(move || {
                let reader = BufReader::new(stream);
                for line in reader.lines().map_while(Result::ok) {
                    if let Some(parsed) = extract_login_url(&line) {
                        let mut mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
                        if mgr.status.flow_id.as_deref() == Some(fid.as_str())
                            && matches!(mgr.status.phase.as_str(), "starting" | "waiting")
                        {
                            mgr.status.phase = "waiting".into();
                            mgr.status.authorization_url = Some(parsed.authorization_url.clone());
                            mgr.status.redirect_uri = Some(parsed.redirect_uri.clone());
                            if let Some(active) = mgr.active.as_mut() {
                                if active.flow_id == fid {
                                    active.pending_auth = Some(parsed);
                                }
                            }
                        }
                    }
                }
            });
    };

    if let Some(out) = stdout {
        spawn_reader(Box::new(out), flow_id.clone());
    }
    if let Some(err) = stderr {
        spawn_reader(Box::new(err), flow_id.clone());
    }

    let fid_wait = flow_id.clone();
    let _ = thread::Builder::new()
        .name("tx-agy-login-wait".into())
        .spawn(move || {
            // Poll with `try_wait()` under short-lived lock acquisition so concurrent
            // cancellation can acquire `child_arc` immediately to kill a hung CLI.
            let exit = loop {
                let poll = match child_arc.lock() {
                    Ok(mut c) => c.try_wait().ok(),
                    Err(_) => break None,
                };
                match poll {
                    Some(Some(status)) => break Some(status),
                    Some(None) => thread::sleep(std::time::Duration::from_millis(100)),
                    None => break None,
                }
            };
            let mut mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
            if mgr.status.flow_id.as_deref() == Some(fid_wait.as_str())
                && !matches!(mgr.status.phase.as_str(), "cancelled" | "signed_in" | "failed")
            {
                if exit.is_some_and(|s| s.success()) {
                    mgr.status.phase = "signed_in".into();
                    mgr.status.error = None;
                    invalidate_cache(&ProviderKind::Antigravity);
                } else {
                    mgr.status.phase = "failed".into();
                    mgr.status.error = Some(
                        "Antigravity sign-in did not complete. Start sign-in again.".into(),
                    );
                }
            }
            if mgr.active.as_ref().is_some_and(|a| a.flow_id == fid_wait) {
                mgr.active = None;
            }
        });

    Ok(status)
}

/// Start an `agy acp --login` flow for `auth-relay/1` and wait up to `wait`
/// for the CLI to emit its validated Google/Antigravity authorization URL.
pub fn start_sign_in_for_relay(
    account_key: &str,
    wait: std::time::Duration,
) -> anyhow::Result<(String, ParsedAuthorizationUrl)> {
    let started = start_sign_in(account_key)?;
    let flow_id = started
        .flow_id
        .ok_or_else(|| anyhow::anyhow!("Antigravity sign-in did not produce a flow id."))?;
    let deadline = std::time::Instant::now() + wait;
    loop {
        {
            let mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
            if let Some(active) = mgr.active.as_ref().filter(|a| a.flow_id == flow_id) {
                if let Some(parsed) = active.pending_auth.clone() {
                    return Ok((flow_id, parsed));
                }
            }
            if matches!(mgr.status.phase.as_str(), "failed" | "cancelled") {
                let msg = mgr
                    .status
                    .error
                    .clone()
                    .unwrap_or_else(|| "Antigravity sign-in did not emit an authorize URL.".into());
                anyhow::bail!("{msg}");
            }
        }
        if std::time::Instant::now() >= deadline {
            let _ = cancel_sign_in_flow(&flow_id);
            anyhow::bail!("Antigravity sign-in timed out before emitting an authorize URL.");
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// Submit the pasted verification code or `https://antigravity.google/oauth-callback`
/// URL to the running `agy acp --login` process after verifying `redirect_uri` & `state`.
pub fn complete_sign_in(flow_id: &str, pasted: &str) -> anyhow::Result<AntigravitySignInStatus> {
    let mut mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
    let active = mgr
        .active
        .as_mut()
        .filter(|a| a.flow_id == flow_id)
        .ok_or_else(|| anyhow::anyhow!("This Antigravity sign-in flow is no longer active."))?;
    if active.answered {
        anyhow::bail!("That sign-in code was already submitted. Waiting for verification.");
    }
    let validated = validate_login_response(active.pending_auth.as_ref(), pasted).ok_or_else(|| {
        anyhow::anyhow!(
            "Paste the temporary code shown on antigravity.google/oauth-callback, or that page's full URL."
        )
    })?;
    if let Some(mut stdin) = active.stdin.lock().unwrap_or_else(|e| e.into_inner()).take() {
        writeln!(stdin, "{validated}")?;
        stdin.flush()?;
    } else {
        anyhow::bail!("Antigravity login stdin is already closed.");
    }
    active.answered = true;
    mgr.status.phase = "verifying".into();
    Ok(mgr.status.clone())
}

/// Read the Antigravity sign-in flow status only if it belongs to `flow_id`.
pub fn sign_in_status_for_flow(flow_id: &str) -> Option<AntigravitySignInStatus> {
    let mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
    let matches_active = mgr
        .active
        .as_ref()
        .is_some_and(|a| a.flow_id == flow_id);
    if matches_active || mgr.status.flow_id.as_deref() == Some(flow_id) {
        Some(mgr.status.clone())
    } else {
        None
    }
}

fn terminate_active_child(active: ActiveFlow) {
    let _ = active.stdin.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Ok(mut child) = active.child.lock() {
        let _ = child.kill();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) => thread::sleep(std::time::Duration::from_millis(25)),
            }
        }
    }
}

/// Cancel only the specific Antigravity sign-in flow `flow_id`, never terminating
/// a newer replacement login flow started concurrently or afterward.
pub fn cancel_sign_in_flow(flow_id: &str) -> bool {
    let taken = {
        let mut mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
        let matches_active = mgr
            .active
            .as_ref()
            .is_some_and(|a| a.flow_id == flow_id);
        if !matches_active {
            return false;
        }
        let active = mgr.active.take();
        if active.is_some() {
            mgr.status.phase = "cancelled".into();
            mgr.status.authorization_url = None;
            mgr.status.redirect_uri = None;
        }
        active
    };
    if let Some(active) = taken {
        terminate_active_child(active);
    }
    true
}

/// Cancel any active `agy acp --login` flow and terminate its child process.
pub fn cancel_sign_in() -> AntigravitySignInStatus {
    let (taken, status) = {
        let mut mgr = manager().lock().unwrap_or_else(|e| e.into_inner());
        let active = mgr.active.take();
        if active.is_some() {
            mgr.status.phase = "cancelled".into();
            mgr.status.authorization_url = None;
            mgr.status.redirect_uri = None;
        }
        (active, mgr.status.clone())
    };
    if let Some(active) = taken {
        terminate_active_child(active);
    }
    status
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_official_antigravity_website_oauth_url_and_state() {
        let line = "Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_123";
        let parsed = extract_login_url(line).expect("official antigravity URL must parse");
        assert_eq!(parsed.redirect_uri, ANTIGRAVITY_CODE_REDIRECT_URI);
        assert_eq!(parsed.state, "st_123");

        // Accepts raw code from antigravity.google completion page.
        assert_eq!(
            validate_login_response(Some(&parsed), "  4/0AfJohX-code_123  ").as_deref(),
            Some("4/0AfJohX-code_123")
        );
        // Accepts full matching callback URL with matching state.
        let matching_cb =
            "https://antigravity.google/oauth-callback?state=st_123&code=4%2F0AfJohX_ok";
        assert_eq!(
            validate_login_response(Some(&parsed), matching_cb).as_deref(),
            Some(matching_cb)
        );
        // Rejects mismatched CSRF state or wrong origin!
        assert_eq!(
            validate_login_response(
                Some(&parsed),
                "https://antigravity.google/oauth-callback?state=WRONG&code=abc"
            ),
            None
        );
        assert_eq!(
            validate_login_response(
                Some(&parsed),
                "https://evil.example/oauth-callback?state=st_123&code=abc"
            ),
            None
        );
        // Rejects non-Google OAuth URLs.
        assert!(parse_authorization_url("https://evil.example/o/oauth2/auth?response_type=code&state=1&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback").is_none());
    }

    #[test]
    fn masks_api_keys_safely() {
        assert_eq!(mask_api_key("AIzaSyD1234567890abcd"), "AIza••••••••abcd");
        assert_eq!(mask_api_key("short"), "••••••••");
    }
}
