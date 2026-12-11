#![cfg_attr(not(feature = "desktop"), allow(dead_code))]
//! Real Google OAuth 2.0 loopback sign-in for Google Workspace plugins.
//!
//! Uses RFC 8252 loopback redirect (`http://127.0.0.1:<port>/google/oauth/callback`)
//! with PKCE (S256), exchanges the authorization code with Google's token endpoint,
//! reads the signed-in email from Google's userinfo endpoint, and stores tokens
//! in the OS secret store (`crate::keychain`). Tokens never leave Rust.

use std::collections::{BTreeSet, HashMap};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use crate::keychain::{Keychain, SecretStore};

const KEYCHAIN_SERVICE: &str = "com.terminalx.next.plugins";
const KEYCHAIN_ACCOUNT: &str = "google-oauth-accounts";
const KEYCHAIN_CUSTOM_OAUTH_CLIENT: &str = "google-oauth-custom-client";
const CALLBACK_PATH: &str = "/google/oauth/callback";
const GOOGLE_AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_ENDPOINT: &str = "https://www.googleapis.com/oauth2/v2/userinfo";
const GOOGLE_REVOKE_ENDPOINT: &str = "https://oauth2.googleapis.com/revoke";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);
/// Refresh proactively 2 minutes before expiry.
const REFRESH_SKEW_MS: i64 = 120_000;
const BODY_LIMIT: u64 = 256 * 1024;

#[cfg(feature = "desktop")]
type CmdResult<T> = std::result::Result<T, String>;

#[derive(Debug, Clone, PartialEq, Eq)]
struct OAuthCredentials {
    client_id: String,
    client_secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct StoredCustomOAuthClient {
    client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_secret: Option<String>,
}

/// Sanitized OAuth client configuration metadata returned to the frontend.
/// Never includes raw client secrets or the full client ID.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoogleOAuthConfigView {
    pub configured: bool,
    /// `"env"` (process env / `.env.local`), `"custom"` (saved in OS Keychain), or `"none"`.
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id_masked: Option<String>,
    pub has_client_secret: bool,
    pub has_custom_saved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGoogleAccount {
    email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(default)]
    scopes: Vec<String>,
    access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at_ms: Option<i64>,
    #[serde(default)]
    connected_at_ms: i64,
}

/// Sanitized account view returned to the frontend (never includes tokens).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GooglePluginAccountView {
    pub email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub scopes: Vec<String>,
    pub connected_at_ms: i64,
}

impl From<&StoredGoogleAccount> for GooglePluginAccountView {
    fn from(account: &StoredGoogleAccount) -> Self {
        Self {
            email: account.email.clone(),
            name: account.name.clone(),
            label: account.label.clone(),
            scopes: account.scopes.clone(),
            connected_at_ms: account.connected_at_ms,
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

fn parse_env_file_contents(contents: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map(str::trim).unwrap_or(line);
        let Some((key, raw_value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let mut value = raw_value.trim().to_string();
        if (value.starts_with('"') && value.ends_with('"') && value.len() >= 2)
            || (value.starts_with('\'') && value.ends_with('\'') && value.len() >= 2)
        {
            value = value[1..value.len() - 1].to_string();
        }
        if !value.is_empty() {
            map.insert(key.to_string(), value);
        }
    }
    map
}

fn candidate_env_files() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut push_ancestors = |start: &Path| {
        for ancestor in start.ancestors().take(6) {
            for name in [".env.local", ".env"] {
                let candidate = ancestor.join(name);
                if candidate.is_file() && !paths.contains(&candidate) {
                    paths.push(candidate);
                }
            }
        }
    };
    if let Ok(cwd) = std::env::current_dir() {
        push_ancestors(&cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            push_ancestors(dir);
        }
    }
    paths
}

fn read_env_value(keys: &[&str], file_values: &HashMap<String, String>) -> Option<String> {
    for &key in keys {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
        if let Some(val) = file_values.get(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn mask_client_id(id: &str) -> String {
    let trimmed = id.trim();
    const SUFFIX: &str = ".apps.googleusercontent.com";
    if let Some(prefix) = trimmed.strip_suffix(SUFFIX) {
        let chars: Vec<char> = prefix.chars().collect();
        if chars.len() <= 8 {
            return format!("••••{SUFFIX}");
        }
        let head: String = chars.iter().take(6).collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        return format!("{head}…{tail}{SUFFIX}");
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 10 {
        return "••••••".to_string();
    }
    let head: String = chars.iter().take(6).collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

fn read_env_credentials() -> Option<OAuthCredentials> {
    let mut file_values = HashMap::new();
    // Later candidates (e.g. `.env` or parent dirs) only fill keys not already set in `.env.local`.
    for path in candidate_env_files() {
        if let Ok(contents) = std::fs::read_to_string(&path) {
            for (k, v) in parse_env_file_contents(&contents) {
                file_values.entry(k).or_insert(v);
            }
        }
    }

    let client_id = read_env_value(
        &["TERMINALX_GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_ID"],
        &file_values,
    )?;

    let client_secret = read_env_value(
        &["TERMINALX_GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_CLIENT_SECRET"],
        &file_values,
    );

    Some(OAuthCredentials {
        client_id,
        client_secret,
    })
}

fn load_custom_oauth_client(store: &dyn SecretStore) -> Result<Option<StoredCustomOAuthClient>> {
    let Some(bytes) = store.get(KEYCHAIN_SERVICE, KEYCHAIN_CUSTOM_OAUTH_CLIENT)? else {
        return Ok(None);
    };
    if bytes.is_empty() {
        return Ok(None);
    }
    let parsed: StoredCustomOAuthClient = serde_json::from_slice(&bytes)
        .context("Stored custom Google OAuth client could not be read.")?;
    if parsed.client_id.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(parsed))
}

fn save_custom_oauth_client_in(
    store: &dyn SecretStore,
    client_id: &str,
    client_secret: Option<&str>,
) -> Result<StoredCustomOAuthClient> {
    let trimmed_id = client_id.trim();
    if trimmed_id.is_empty() {
        bail!("Enter a Google OAuth Client ID before saving.");
    }
    if trimmed_id.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("Google OAuth Client ID cannot contain spaces or line breaks.");
    }

    let cleaned_secret = match client_secret.map(str::trim).filter(|s| !s.is_empty()) {
        Some(secret) => {
            if secret.chars().any(|c| c.is_control()) {
                bail!("Google OAuth Client Secret cannot contain line breaks or control characters.");
            }
            Some(secret.to_string())
        }
        None => {
            // Preserve an existing secret when updating the same client ID without re-pasting the secret.
            load_custom_oauth_client(store)
                .ok()
                .flatten()
                .filter(|prev| prev.client_id == trimmed_id)
                .and_then(|prev| prev.client_secret)
        }
    };

    let record = StoredCustomOAuthClient {
        client_id: trimmed_id.to_string(),
        client_secret: cleaned_secret,
    };
    let bytes = serde_json::to_vec(&record)?;
    store.set(KEYCHAIN_SERVICE, KEYCHAIN_CUSTOM_OAUTH_CLIENT, &bytes)?;
    Ok(record)
}

fn clear_custom_oauth_client_in(store: &dyn SecretStore) -> Result<()> {
    let _ = store.delete(KEYCHAIN_SERVICE, KEYCHAIN_CUSTOM_OAUTH_CLIENT);
    Ok(())
}

fn resolve_credentials_with(
    env_creds: Option<OAuthCredentials>,
    store: &dyn SecretStore,
) -> Result<OAuthCredentials> {
    if let Some(creds) = env_creds {
        return Ok(creds);
    }
    if let Some(custom) = load_custom_oauth_client(store)? {
        return Ok(OAuthCredentials {
            client_id: custom.client_id,
            client_secret: custom.client_secret,
        });
    }
    bail!(
        "Google OAuth client ID is not configured. Open Custom Google OAuth client below to enter your own Desktop OAuth Client ID, or set TERMINALX_GOOGLE_OAUTH_CLIENT_ID in .env.local."
    )
}

fn oauth_config_view_with(
    env_creds: Option<OAuthCredentials>,
    store: &dyn SecretStore,
) -> Result<GoogleOAuthConfigView> {
    let custom = load_custom_oauth_client(store)?;
    let has_custom_saved = custom.is_some();
    if let Some(creds) = env_creds {
        return Ok(GoogleOAuthConfigView {
            configured: true,
            source: "env".to_string(),
            client_id_masked: Some(mask_client_id(&creds.client_id)),
            has_client_secret: creds.client_secret.is_some(),
            has_custom_saved,
        });
    }
    if let Some(saved) = custom {
        return Ok(GoogleOAuthConfigView {
            configured: true,
            source: "custom".to_string(),
            client_id_masked: Some(mask_client_id(&saved.client_id)),
            has_client_secret: saved.client_secret.is_some(),
            has_custom_saved: true,
        });
    }
    Ok(GoogleOAuthConfigView {
        configured: false,
        source: "none".to_string(),
        client_id_masked: None,
        has_client_secret: false,
        has_custom_saved: false,
    })
}

fn read_credentials() -> Result<OAuthCredentials> {
    resolve_credentials_with(read_env_credentials(), &Keychain)
}

fn load_stored_accounts(store: &dyn SecretStore) -> Result<Vec<StoredGoogleAccount>> {
    let Some(bytes) = store.get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)? else {
        return Ok(Vec::new());
    };
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let accounts: Vec<StoredGoogleAccount> =
        serde_json::from_slice(&bytes).context("Stored Google plugin accounts could not be read.")?;
    Ok(accounts)
}

fn save_stored_accounts(store: &dyn SecretStore, accounts: &[StoredGoogleAccount]) -> Result<()> {
    if accounts.is_empty() {
        let _ = store.delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
        return Ok(());
    }
    let bytes = serde_json::to_vec(accounts)?;
    store.set(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, &bytes)
}

fn upsert_account(
    store: &dyn SecretStore,
    incoming: StoredGoogleAccount,
) -> Result<Vec<GooglePluginAccountView>> {
    let mut accounts = load_stored_accounts(store).unwrap_or_default();
    if let Some(existing) = accounts
        .iter_mut()
        .find(|entry| entry.email.eq_ignore_ascii_case(&incoming.email))
    {
        let mut merged_scopes: BTreeSet<String> = existing.scopes.iter().cloned().collect();
        merged_scopes.extend(incoming.scopes.into_iter());
        existing.scopes = merged_scopes.into_iter().collect();
        existing.access_token = incoming.access_token;
        if incoming.refresh_token.is_some() {
            existing.refresh_token = incoming.refresh_token;
        }
        existing.expires_at_ms = incoming.expires_at_ms;
        if incoming.name.is_some() {
            existing.name = incoming.name;
        }
        existing.connected_at_ms = incoming.connected_at_ms;
    } else {
        accounts.push(incoming);
    }
    save_stored_accounts(store, &accounts)?;
    Ok(accounts.iter().map(GooglePluginAccountView::from).collect())
}

fn normalize_scopes(requested: &[String]) -> Vec<String> {
    let mut scopes = BTreeSet::new();
    scopes.insert("openid".to_string());
    scopes.insert("https://www.googleapis.com/auth/userinfo.email".to_string());
    scopes.insert("https://www.googleapis.com/auth/userinfo.profile".to_string());
    for scope in requested {
        let trimmed = scope.trim();
        if !trimmed.is_empty() {
            scopes.insert(trimmed.to_string());
        }
    }
    scopes.into_iter().collect()
}

fn build_auth_url(
    client_id: &str,
    redirect_uri: &str,
    scopes: &[String],
    state: &str,
    challenge: &str,
) -> Result<String> {
    let mut url = Url::parse(GOOGLE_AUTH_ENDPOINT)?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &scopes.join(" "))
        .append_pair("access_type", "offline")
        .append_pair("prompt", "select_account consent")
        .append_pair("include_granted_scopes", "true")
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state);
    Ok(url.into())
}

#[derive(Debug, PartialEq, Eq)]
enum CallbackOutcome {
    Code(String),
    Denied(String),
    Other,
}

fn parse_callback_line(request_line: &str, expected_state: &str) -> CallbackOutcome {
    let Some(target) = request_line
        .strip_prefix("GET ")
        .and_then(|rest| rest.split(' ').next())
    else {
        return CallbackOutcome::Other;
    };
    let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else {
        return CallbackOutcome::Other;
    };
    if url.path() != CALLBACK_PATH {
        return CallbackOutcome::Other;
    }
    let query: HashMap<String, String> = url.query_pairs().into_owned().collect();
    if query.get("state").map(String::as_str) != Some(expected_state) {
        return CallbackOutcome::Other;
    }
    if let Some(error) = query.get("error") {
        let desc = query
            .get("error_description")
            .cloned()
            .unwrap_or_else(|| error.clone());
        return CallbackOutcome::Denied(desc);
    }
    match query.get("code") {
        Some(code) if !code.is_empty() => CallbackOutcome::Code(code.clone()),
        _ => CallbackOutcome::Denied("Google did not return an authorization code.".into()),
    }
}

fn read_request_line(stream: &mut TcpStream) -> Option<String> {
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let mut buffer = Vec::new();
    let mut byte = [0u8; 1];
    while buffer.len() < 8192 {
        if stream.read(&mut byte).ok()? == 0 {
            break;
        }
        if byte[0] == b'\n' {
            break;
        }
        buffer.push(byte[0]);
    }
    Some(String::from_utf8_lossy(&buffer).trim_end().to_string())
}

fn reply_html(mut stream: TcpStream, status: &str, title: &str, message: &str) {
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>{title}</title><body style=\"font:15px -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;background:#0e0f12;color:#f3f4f6;padding:3.5em 1.5em;text-align:center\"><h2 style=\"margin:0 0 .5em;font-weight:600\">{title}</h2><p style=\"color:#9ca3af;margin:0\">{message}</p></body>"
    );
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn wait_for_code(listener: &TcpListener, state: &str, deadline: Instant) -> Result<String> {
    listener.set_nonblocking(true)?;
    while Instant::now() < deadline {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let line = read_request_line(&mut stream).unwrap_or_default();
                match parse_callback_line(&line, state) {
                    CallbackOutcome::Code(code) => {
                        reply_html(
                            stream,
                            "200 OK",
                            "Connected to TerminalX",
                            "Google sign-in completed. You can close this tab and return to TerminalX.",
                        );
                        return Ok(code);
                    }
                    CallbackOutcome::Denied(reason) => {
                        reply_html(
                            stream,
                            "200 OK",
                            "Sign-in cancelled",
                            "Google sign-in was not completed. You can close this tab.",
                        );
                        bail!("Google sign-in was cancelled: {reason}");
                    }
                    CallbackOutcome::Other => {
                        reply_html(stream, "404 Not Found", "Not found", "");
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(error) => return Err(error.into()),
        }
    }
    bail!("Google sign-in timed out. Please try again.")
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(15))
        .timeout_write(Duration::from_secs(15))
        .build()
}

fn read_response_body(response: ureq::Response) -> Vec<u8> {
    let mut body = Vec::new();
    let _ = response.into_reader().take(BODY_LIMIT).read_to_end(&mut body);
    body
}

#[derive(Deserialize)]
struct GoogleTokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Deserialize)]
struct GoogleErrorResponse {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

#[derive(Deserialize)]
struct GoogleUserInfo {
    email: String,
    #[serde(default)]
    name: Option<String>,
}

fn exchange_code_for_tokens(
    agent: &ureq::Agent,
    creds: &OAuthCredentials,
    code: &str,
    redirect_uri: &str,
    verifier: &str,
) -> Result<GoogleTokenResponse> {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer
        .append_pair("grant_type", "authorization_code")
        .append_pair("code", code)
        .append_pair("client_id", &creds.client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("code_verifier", verifier);
    if let Some(secret) = creds.client_secret.as_deref() {
        serializer.append_pair("client_secret", secret);
    }
    let body = serializer.finish();

    let answer = agent
        .post(GOOGLE_TOKEN_ENDPOINT)
        .set("Content-Type", "application/x-www-form-urlencoded")
        .set("Accept", "application/json")
        .send_string(&body);

    let (status, bytes) = match answer {
        Ok(resp) => (resp.status(), read_response_body(resp)),
        Err(ureq::Error::Status(code, resp)) => (code, read_response_body(resp)),
        Err(ureq::Error::Transport(err)) => {
            bail!("Could not reach Google token endpoint: {}", err.kind())
        }
    };

    if !(200..300).contains(&status) {
        if let Ok(err) = serde_json::from_slice::<GoogleErrorResponse>(&bytes) {
            let msg = err
                .error_description
                .or(err.error)
                .unwrap_or_else(|| format!("HTTP {status}"));
            bail!("Google token exchange failed: {msg}");
        }
        bail!("Google token exchange failed (HTTP {status}).");
    }

    let parsed: GoogleTokenResponse =
        serde_json::from_slice(&bytes).context("Could not parse Google token response.")?;
    if parsed.access_token.is_empty() {
        bail!("Google returned an empty access token.");
    }
    Ok(parsed)
}

fn fetch_user_info(agent: &ureq::Agent, access_token: &str) -> Result<GoogleUserInfo> {
    let answer = agent
        .get(GOOGLE_USERINFO_ENDPOINT)
        .set("Authorization", &format!("Bearer {access_token}"))
        .set("Accept", "application/json")
        .call();

    let (status, bytes) = match answer {
        Ok(resp) => (resp.status(), read_response_body(resp)),
        Err(ureq::Error::Status(code, resp)) => (code, read_response_body(resp)),
        Err(ureq::Error::Transport(err)) => {
            bail!("Could not read Google account profile: {}", err.kind())
        }
    };

    if !(200..300).contains(&status) {
        bail!("Google account profile request failed (HTTP {status}).");
    }

    let info: GoogleUserInfo =
        serde_json::from_slice(&bytes).context("Could not parse Google account profile.")?;
    if info.email.trim().is_empty() {
        bail!("Google did not return an email address for this account.");
    }
    Ok(info)
}

fn revoke_token_best_effort(token: &str) {
    let agent = http_agent();
    let body = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("token", token)
        .finish();
    let _ = agent
        .post(GOOGLE_REVOKE_ENDPOINT)
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send_string(&body);
}

fn token_needs_refresh(expires_at_ms: Option<i64>, now: i64) -> bool {
    expires_at_ms.is_some_and(|exp| exp - now < REFRESH_SKEW_MS)
}

fn find_account_index(accounts: &[StoredGoogleAccount], hint: Option<&str>) -> Option<usize> {
    if accounts.is_empty() {
        return None;
    }
    let Some(raw) = hint.map(str::trim).filter(|s| !s.is_empty()) else {
        return Some(0);
    };
    accounts
        .iter()
        .position(|entry| entry.email.eq_ignore_ascii_case(raw))
        .or_else(|| {
            accounts.iter().position(|entry| {
                entry
                    .label
                    .as_deref()
                    .is_some_and(|label| label.eq_ignore_ascii_case(raw))
            })
        })
}

fn refresh_access_token(
    agent: &ureq::Agent,
    creds: &OAuthCredentials,
    refresh_token: &str,
) -> Result<GoogleTokenResponse> {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer
        .append_pair("grant_type", "refresh_token")
        .append_pair("refresh_token", refresh_token)
        .append_pair("client_id", &creds.client_id);
    if let Some(secret) = creds.client_secret.as_deref() {
        serializer.append_pair("client_secret", secret);
    }
    let body = serializer.finish();

    let answer = agent
        .post(GOOGLE_TOKEN_ENDPOINT)
        .set("Content-Type", "application/x-www-form-urlencoded")
        .set("Accept", "application/json")
        .send_string(&body);

    let (status, bytes) = match answer {
        Ok(resp) => (resp.status(), read_response_body(resp)),
        Err(ureq::Error::Status(code, resp)) => (code, read_response_body(resp)),
        Err(ureq::Error::Transport(err)) => {
            bail!("Could not reach Google token endpoint to refresh token: {}", err.kind())
        }
    };

    if !(200..300).contains(&status) {
        if let Ok(err) = serde_json::from_slice::<GoogleErrorResponse>(&bytes) {
            let msg = err
                .error_description
                .or(err.error)
                .unwrap_or_else(|| format!("HTTP {status}"));
            bail!("Google token refresh failed ({msg}). Please sign in again in Plugins -> Accounts.");
        }
        bail!("Google token refresh failed (HTTP {status}). Please sign in again in Plugins -> Accounts.");
    }

    let parsed: GoogleTokenResponse =
        serde_json::from_slice(&bytes).context("Could not parse refreshed Google token response.")?;
    if parsed.access_token.is_empty() {
        bail!("Google returned an empty refreshed access token.");
    }
    Ok(parsed)
}

/// List sanitized connected Google accounts (never includes tokens).
pub fn list_account_views() -> Result<Vec<GooglePluginAccountView>> {
    let stored = load_stored_accounts(&Keychain)?;
    Ok(stored.iter().map(GooglePluginAccountView::from).collect())
}

/// Return `(email, valid_access_token)` for the requested account (email or label, or default first account),
/// automatically refreshing via Google's token endpoint if within `REFRESH_SKEW_MS` of expiry.
pub fn get_valid_access_token(account_hint: Option<&str>) -> Result<(String, String)> {
    let mut accounts = load_stored_accounts(&Keychain)?;
    let Some(idx) = find_account_index(&accounts, account_hint) else {
        if let Some(hint) = account_hint.map(str::trim).filter(|s| !s.is_empty()) {
            bail!(
                "No connected Google account matched '{hint}'. Connect an account in TerminalX -> Plugins -> Accounts."
            );
        }
        bail!("No Google account is connected. Sign in from TerminalX -> Plugins -> Google Workspace -> Accounts.");
    };

    let now = now_ms();
    if token_needs_refresh(accounts[idx].expires_at_ms, now) {
        let Some(refresh_tok) = accounts[idx].refresh_token.clone() else {
            bail!(
                "Google access token for {} expired and no refresh token is stored. Sign in again in Plugins -> Accounts.",
                accounts[idx].email
            );
        };
        let creds = read_credentials()?;
        let agent = http_agent();
        let refreshed = refresh_access_token(&agent, &creds, &refresh_tok)?;
        accounts[idx].access_token = refreshed.access_token;
        if let Some(rotated) = refreshed.refresh_token.filter(|t| !t.is_empty()) {
            accounts[idx].refresh_token = Some(rotated);
        }
        accounts[idx].expires_at_ms = refreshed.expires_in.map(|secs| now_ms() + secs * 1000);
        save_stored_accounts(&Keychain, &accounts)?;
    }

    Ok((accounts[idx].email.clone(), accounts[idx].access_token.clone()))
}

#[cfg(feature = "desktop")]
fn run_sign_in(
    scopes: &[String],
    open_browser: &dyn Fn(&str) -> Result<()>,
) -> Result<Vec<GooglePluginAccountView>> {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _guard = ONE_AT_A_TIME
        .try_lock()
        .map_err(|_| anyhow!("Another Google sign-in is already open in your browser. Complete or close it first."))?;

    let creds = read_credentials()?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .context("Could not start local OAuth callback listener.")?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");

    let normalized_scopes = normalize_scopes(scopes);
    let state = random_token();
    let verifier = random_token();
    let challenge = pkce_challenge(&verifier);
    let auth_url = build_auth_url(
        &creds.client_id,
        &redirect_uri,
        &normalized_scopes,
        &state,
        &challenge,
    )?;

    open_browser(&auth_url)?;
    let code = wait_for_code(&listener, &state, Instant::now() + SIGN_IN_TIMEOUT)?;

    let agent = http_agent();
    let tokens = exchange_code_for_tokens(&agent, &creds, &code, &redirect_uri, &verifier)?;
    let user = fetch_user_info(&agent, &tokens.access_token)?;

    let granted_scopes: Vec<String> = tokens
        .scope
        .as_deref()
        .map(|raw| raw.split_whitespace().map(str::to_string).collect())
        .filter(|list: &Vec<String>| !list.is_empty())
        .unwrap_or(normalized_scopes);

    let now = now_ms();
    let expires_at_ms = tokens.expires_in.map(|secs| now + secs * 1000);
    let record = StoredGoogleAccount {
        email: user.email.trim().to_string(),
        name: user.name.filter(|n| !n.trim().is_empty()),
        label: None,
        scopes: granted_scopes,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at_ms,
        connected_at_ms: now,
    };

    upsert_account(&Keychain, record)
}

#[cfg(feature = "desktop")]
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn google_plugin_accounts() -> CmdResult<Vec<GooglePluginAccountView>> {
    blocking(list_account_views).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn google_plugin_oauth_config() -> CmdResult<GoogleOAuthConfigView> {
    blocking(|| oauth_config_view_with(read_env_credentials(), &Keychain)).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn google_plugin_save_oauth_config(
    client_id: String,
    client_secret: Option<String>,
) -> CmdResult<GoogleOAuthConfigView> {
    blocking(move || {
        save_custom_oauth_client_in(&Keychain, &client_id, client_secret.as_deref())?;
        oauth_config_view_with(read_env_credentials(), &Keychain)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn google_plugin_clear_oauth_config() -> CmdResult<GoogleOAuthConfigView> {
    blocking(|| {
        clear_custom_oauth_client_in(&Keychain)?;
        oauth_config_view_with(read_env_credentials(), &Keychain)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn google_plugin_sign_in(
    scopes: Vec<String>,
    app: tauri::AppHandle,
) -> CmdResult<Vec<GooglePluginAccountView>> {
    use tauri_plugin_opener::OpenerExt;
    let app_for_focus = app.clone();
    blocking(move || {
        let open = |url: &str| -> Result<()> {
            app.opener()
                .open_url(url, None::<&str>)
                .map_err(|_| anyhow!("Could not open your browser for Google sign-in."))
        };
        let result = run_sign_in(&scopes, &open)?;
        crate::account::focus_main_window(&app_for_focus);
        Ok(result)
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn google_plugin_set_label(
    email: String,
    label: Option<String>,
) -> CmdResult<Vec<GooglePluginAccountView>> {
    blocking(move || {
        let mut stored = load_stored_accounts(&Keychain)?;
        let cleaned = label
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        for entry in &mut stored {
            if entry.email.eq_ignore_ascii_case(email.trim()) {
                entry.label = cleaned.clone();
            }
        }
        save_stored_accounts(&Keychain, &stored)?;
        Ok(stored.iter().map(GooglePluginAccountView::from).collect())
    })
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn google_plugin_sign_out(email: String) -> CmdResult<Vec<GooglePluginAccountView>> {
    blocking(move || {
        let mut stored = load_stored_accounts(&Keychain)?;
        let target = email.trim().to_string();
        let mut removed_tokens = Vec::new();
        stored.retain(|entry| {
            if entry.email.eq_ignore_ascii_case(&target) {
                if let Some(refresh) = entry.refresh_token.clone() {
                    removed_tokens.push(refresh);
                }
                removed_tokens.push(entry.access_token.clone());
                false
            } else {
                true
            }
        });
        save_stored_accounts(&Keychain, &stored)?;
        for token in removed_tokens {
            revoke_token_best_effort(&token);
        }
        Ok(stored.iter().map(GooglePluginAccountView::from).collect())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct MemoryStore(Mutex<HashMap<(String, String), Vec<u8>>>);

    impl MemoryStore {
        fn new() -> Self {
            Self(Mutex::new(HashMap::new()))
        }
    }

    impl SecretStore for MemoryStore {
        fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>> {
            Ok(self
                .0
                .lock()
                .unwrap()
                .get(&(service.to_string(), account.to_string()))
                .cloned())
        }
        fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<()> {
            self.0
                .lock()
                .unwrap()
                .insert((service.to_string(), account.to_string()), secret.to_vec());
            Ok(())
        }
        fn delete(&self, service: &str, account: &str) -> Result<()> {
            self.0
                .lock()
                .unwrap()
                .remove(&(service.to_string(), account.to_string()));
            Ok(())
        }
    }

    #[test]
    fn parses_dotenv_files_with_quotes_and_comments() {
        let map = parse_env_file_contents(
            r#"
            # comment line
            TERMINALX_GOOGLE_OAUTH_CLIENT_ID="123-abc.apps.googleusercontent.com"
            export TERMINALX_GOOGLE_OAUTH_CLIENT_SECRET='sec-456'
            EMPTY=
            "#,
        );
        assert_eq!(
            map.get("TERMINALX_GOOGLE_OAUTH_CLIENT_ID").map(String::as_str),
            Some("123-abc.apps.googleusercontent.com")
        );
        assert_eq!(
            map.get("TERMINALX_GOOGLE_OAUTH_CLIENT_SECRET").map(String::as_str),
            Some("sec-456")
        );
        assert!(!map.contains_key("EMPTY"));
    }

    #[test]
    fn parses_loopback_oauth_callbacks_safely() {
        assert_eq!(
            parse_callback_line("GET /google/oauth/callback?state=st1&code=4%2Fabc HTTP/1.1", "st1"),
            CallbackOutcome::Code("4/abc".into())
        );
        assert_eq!(
            parse_callback_line("GET /google/oauth/callback?state=wrong&code=abc HTTP/1.1", "st1"),
            CallbackOutcome::Other
        );
        assert_eq!(
            parse_callback_line("GET /favicon.ico HTTP/1.1", "st1"),
            CallbackOutcome::Other
        );
        assert_eq!(
            parse_callback_line("GET /google/oauth/callback?state=st1&error=access_denied HTTP/1.1", "st1"),
            CallbackOutcome::Denied("access_denied".into())
        );
    }

    #[test]
    fn builds_google_auth_url_with_pkce_and_account_chooser() {
        let scopes = normalize_scopes(&["https://www.googleapis.com/auth/documents".into()]);
        let url = build_auth_url(
            "cid.apps.googleusercontent.com",
            "http://127.0.0.1:44444/google/oauth/callback",
            &scopes,
            "state-xyz",
            "challenge-abc",
        )
        .unwrap();
        let parsed = Url::parse(&url).unwrap();
        let q: HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(parsed.host_str(), Some("accounts.google.com"));
        assert_eq!(q.get("client_id").map(String::as_str), Some("cid.apps.googleusercontent.com"));
        assert_eq!(q.get("prompt").map(String::as_str), Some("select_account consent"));
        assert_eq!(q.get("code_challenge_method").map(String::as_str), Some("S256"));
        assert!(q.get("scope").unwrap().contains("documents"));
        assert!(q.get("scope").unwrap().contains("userinfo.email"));
    }

    #[test]
    fn upserts_multiple_accounts_and_preserves_labels_and_merged_scopes() {
        let store = MemoryStore::new();
        let first = StoredGoogleAccount {
            email: "gopal@gmail.com".into(),
            name: Some("Gopal".into()),
            label: Some("personal".into()),
            scopes: vec!["https://www.googleapis.com/auth/documents".into()],
            access_token: "tok-1".into(),
            refresh_token: Some("ref-1".into()),
            expires_at_ms: Some(1000),
            connected_at_ms: 100,
        };
        let list = upsert_account(&store, first).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].label.as_deref(), Some("personal"));

        // Re-signing in with the same email merges new scopes and keeps the existing label.
        let updated = StoredGoogleAccount {
            email: "Gopal@gmail.com".into(),
            name: None,
            label: None,
            scopes: vec!["https://www.googleapis.com/auth/spreadsheets".into()],
            access_token: "tok-2".into(),
            refresh_token: None,
            expires_at_ms: Some(2000),
            connected_at_ms: 200,
        };
        let list = upsert_account(&store, updated).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].label.as_deref(), Some("personal"));
        assert!(list[0].scopes.contains(&"https://www.googleapis.com/auth/documents".into()));
        assert!(list[0].scopes.contains(&"https://www.googleapis.com/auth/spreadsheets".into()));

        // Adding a second Google account appends alongside the first.
        let second = StoredGoogleAccount {
            email: "work@company.com".into(),
            name: Some("Work".into()),
            label: None,
            scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
            access_token: "tok-3".into(),
            refresh_token: Some("ref-3".into()),
            expires_at_ms: Some(3000),
            connected_at_ms: 300,
        };
        let list = upsert_account(&store, second).unwrap();
        assert_eq!(list.len(), 2);
    }

    #[test]
    fn resolves_accounts_by_default_email_or_label_and_checks_refresh_skew() {
        let accounts = vec![
            StoredGoogleAccount {
                email: "personal@gmail.com".into(),
                name: None,
                label: Some("personal".into()),
                scopes: vec![],
                access_token: "t1".into(),
                refresh_token: Some("r1".into()),
                expires_at_ms: Some(1_000_000),
                connected_at_ms: 1,
            },
            StoredGoogleAccount {
                email: "work@company.com".into(),
                name: None,
                label: Some("work".into()),
                scopes: vec![],
                access_token: "t2".into(),
                refresh_token: Some("r2".into()),
                expires_at_ms: Some(2_000_000),
                connected_at_ms: 2,
            },
        ];
        assert_eq!(find_account_index(&accounts, None), Some(0));
        assert_eq!(find_account_index(&accounts, Some("WORK@company.com")), Some(1));
        assert_eq!(find_account_index(&accounts, Some("work")), Some(1));
        assert_eq!(find_account_index(&accounts, Some("missing")), None);

        assert!(token_needs_refresh(Some(1_000_000), 950_000)); // within 120s skew
        assert!(!token_needs_refresh(Some(1_000_000), 800_000)); // 200s remaining
        assert!(!token_needs_refresh(None, 950_000));
    }

    #[test]
    fn saves_masks_and_clears_custom_byo_oauth_client_with_env_precedence() {
        let store = MemoryStore::new();

        // Unconfigured initially.
        let empty = oauth_config_view_with(None, &store).unwrap();
        assert!(!empty.configured);
        assert_eq!(empty.source, "none");
        assert!(!empty.has_custom_saved);
        assert!(resolve_credentials_with(None, &store).is_err());

        // Rejects empty or whitespace-containing client IDs.
        assert!(save_custom_oauth_client_in(&store, "   ", None).is_err());
        assert!(save_custom_oauth_client_in(&store, "bad id", None).is_err());

        // Saves custom BYO client ID + secret in Keychain and masks client ID in view.
        let cid = "1234567890-abcdef987654.apps.googleusercontent.com";
        save_custom_oauth_client_in(&store, cid, Some("GOCSPX-secret")).unwrap();
        let custom_view = oauth_config_view_with(None, &store).unwrap();
        assert!(custom_view.configured);
        assert_eq!(custom_view.source, "custom");
        assert!(custom_view.has_client_secret);
        assert!(custom_view.has_custom_saved);
        let masked = custom_view.client_id_masked.unwrap();
        assert!(masked.starts_with("123456…"));
        assert!(masked.ends_with(".apps.googleusercontent.com"));
        assert!(!masked.contains("abcdef"));

        // Re-saving the same client ID with no secret preserves the stored secret.
        save_custom_oauth_client_in(&store, cid, None).unwrap();
        let resolved = resolve_credentials_with(None, &store).unwrap();
        assert_eq!(resolved.client_id, cid);
        assert_eq!(resolved.client_secret.as_deref(), Some("GOCSPX-secret"));

        // Env credentials take precedence over Keychain custom client while reporting has_custom_saved.
        let env_creds = OAuthCredentials {
            client_id: "9999990000-envid12345.apps.googleusercontent.com".into(),
            client_secret: None,
        };
        let env_view = oauth_config_view_with(Some(env_creds.clone()), &store).unwrap();
        assert!(env_view.configured);
        assert_eq!(env_view.source, "env");
        assert!(!env_view.has_client_secret);
        assert!(env_view.has_custom_saved);
        let env_resolved = resolve_credentials_with(Some(env_creds), &store).unwrap();
        assert!(env_resolved.client_id.starts_with("9999990000"));

        // Clearing custom client removes it cleanly.
        clear_custom_oauth_client_in(&store).unwrap();
        let cleared = oauth_config_view_with(None, &store).unwrap();
        assert!(!cleared.configured);
        assert_eq!(cleared.source, "none");
        assert!(!cleared.has_custom_saved);
    }
}
