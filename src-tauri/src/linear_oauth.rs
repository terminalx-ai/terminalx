//! Linear OAuth 2.0 connection and Keychain token lifecycle (PRO-161).
//!
//! OAuth tokens live in the OS secret store (`keychain.rs`) and refresh
//! automatically before expiry through the TerminalX OAuth broker on
//! `terminalx-server`. Personal API keys remain supported as a fallback and
//! can coexist until the user switches to OAuth or disconnects.

use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::keychain::{Keychain, SecretStore};

pub const STATUS_EVENT: &str = "linear_status";

const LINEAR_OAUTH_SERVICE: &str = "com.terminalx.next.integrations";
const LINEAR_OAUTH_ACCOUNT: &str = "linear-oauth-session";

const START_PATH: &str = "/v1/desktop/integrations/linear/oauth/start";
const EXCHANGE_PATH: &str = "/v1/desktop/integrations/linear/oauth/exchange";
const REFRESH_PATH: &str = "/v1/desktop/integrations/linear/oauth/refresh";
const REVOKE_PATH: &str = "/v1/desktop/integrations/linear/oauth/revoke";

const AUTH_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Refresh proactively 2 minutes before expiry.
const REFRESH_SKEW_MS: i64 = 120_000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredLinearOAuth {
    access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at_ms: Option<i64>,
    #[serde(default)]
    scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    viewer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace_url_key: Option<String>,
}

impl std::fmt::Debug for StoredLinearOAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredLinearOAuth")
            .field("access_token", &"[REDACTED]")
            .field("refresh_token", &self.refresh_token.as_ref().map(|_| "[REDACTED]"))
            .field("expires_at_ms", &self.expires_at_ms)
            .field("scopes", &self.scopes)
            .field("viewer", &self.viewer)
            .field("workspace", &self.workspace)
            .field("workspace_url_key", &self.workspace_url_key)
            .finish()
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinearStatus {
    pub connected: bool,
    /// `"oauth"` or `"api_key"`, absent when not connected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
    /// True when a personal API key is also stored (used to offer switching to OAuth).
    #[serde(default)]
    pub has_api_key: bool,
    #[serde(default)]
    pub connecting: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

#[derive(Clone)]
struct PendingOAuth {
    state: String,
    verifier: Zeroizing<String>,
    redirect_uri: String,
    started_at: Instant,
    generation: u64,
}

#[derive(Default)]
struct Inner {
    loaded: bool,
    session: Option<StoredLinearOAuth>,
    pending: Option<PendingOAuth>,
    connecting: bool,
    last_error: Option<String>,
    generation: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerTokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    scope: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinearIdentityInfo {
    pub viewer: Option<String>,
    pub workspace: Option<String>,
    pub workspace_url_key: Option<String>,
}

pub struct LinearOAuthManager {
    secrets: Arc<dyn SecretStore>,
    api_base_url: Option<String>,
    inner: Mutex<Inner>,
    /// Serializes token refreshes so concurrent API calls trigger only one refresh.
    refresh_gate: Mutex<()>,
}

impl Default for LinearOAuthManager {
    fn default() -> Self {
        Self {
            secrets: Arc::new(Keychain),
            api_base_url: None,
            inner: Mutex::new(Inner::default()),
            refresh_gate: Mutex::new(()),
        }
    }
}

static GLOBAL: LazyLock<Arc<LinearOAuthManager>> = LazyLock::new(|| Arc::new(LinearOAuthManager::default()));

/// Shared manager used by both Tauri commands and non-UI Linear callers.
pub fn global() -> Arc<LinearOAuthManager> {
    GLOBAL.clone()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn oauth_http_agent() -> &'static ureq::Agent {
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    AGENT.get_or_init(|| crate::data_privacy::http_agent().timeout(REQUEST_TIMEOUT).build())
}

fn random_pkce_string() -> String {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

fn default_api_base_url() -> String {
    #[cfg(feature = "desktop")]
    {
        crate::account::api_base_url()
    }
    #[cfg(not(feature = "desktop"))]
    {
        "https://login.terminalx.ai".to_string()
    }
}

impl LinearOAuthManager {
    #[cfg(test)]
    pub(crate) fn with_store(secrets: Arc<dyn SecretStore>, api_base_url: String) -> Arc<Self> {
        Arc::new(Self {
            secrets,
            api_base_url: Some(api_base_url),
            inner: Mutex::new(Inner::default()),
            refresh_gate: Mutex::new(()),
        })
    }

    fn base_url(&self) -> String {
        self.api_base_url
            .clone()
            .unwrap_or_else(default_api_base_url)
            .trim_end_matches('/')
            .to_string()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Populate the in-memory session from the secret store (run on a blocking thread).
    pub fn ensure_loaded(&self) {
        if self.lock().loaded {
            return;
        }
        let loaded = match self.secrets.get(LINEAR_OAUTH_SERVICE, LINEAR_OAUTH_ACCOUNT) {
            Ok(Some(bytes)) => serde_json::from_slice::<StoredLinearOAuth>(&bytes)
                .ok()
                .filter(|s| !s.access_token.trim().is_empty()),
            Ok(None) => None,
            Err(error) => {
                log::warn!("could not read Linear OAuth session from secret store: {error:#}");
                None
            }
        };
        let mut inner = self.lock();
        if !inner.loaded {
            inner.session = loaded;
            inner.loaded = true;
        }
    }

    fn persist_session(&self, session: &StoredLinearOAuth) -> Result<()> {
        let bytes = Zeroizing::new(serde_json::to_vec(session)?);
        self.secrets
            .set(LINEAR_OAUTH_SERVICE, LINEAR_OAUTH_ACCOUNT, &bytes)
            .context("Could not save the Linear OAuth tokens to the Keychain.")
    }

    fn clear_stored_session(&self) -> Result<()> {
        self.secrets
            .delete(LINEAR_OAUTH_SERVICE, LINEAR_OAUTH_ACCOUNT)
            .context("Could not remove the Linear OAuth tokens from the Keychain.")
    }

    /// Current status combining Keychain OAuth session and any settings personal API key.
    pub fn status(&self) -> LinearStatus {
        self.ensure_loaded();
        let settings = crate::store::settings::load();
        let has_api_key = settings
            .linear_api_key
            .as_deref()
            .is_some_and(|k| !k.trim().is_empty());
        let inner = self.lock();
        if let Some(session) = &inner.session {
            LinearStatus {
                connected: true,
                method: Some("oauth".into()),
                viewer: session.viewer.clone(),
                workspace: session.workspace.clone(),
                scopes: session.scopes.clone(),
                has_api_key,
                connecting: inner.connecting,
                last_error: inner.last_error.clone(),
            }
        } else if has_api_key {
            LinearStatus {
                connected: true,
                method: Some("api_key".into()),
                viewer: settings.linear_viewer,
                workspace: None,
                scopes: Vec::new(),
                has_api_key: true,
                connecting: inner.connecting,
                last_error: inner.last_error.clone(),
            }
        } else {
            LinearStatus {
                connected: false,
                method: None,
                viewer: None,
                workspace: None,
                scopes: Vec::new(),
                has_api_key: false,
                connecting: inner.connecting,
                last_error: inner.last_error.clone(),
            }
        }
    }

    /// Build the browser authorization URL and record pending PKCE state.
    pub fn begin_oauth(&self, redirect_uri: &str) -> Result<String> {
        let state = random_pkce_string();
        let verifier = Zeroizing::new(random_pkce_string());
        let challenge = pkce_challenge(&verifier);
        let mut url = Url::parse(&format!("{}{START_PATH}", self.base_url()))
            .context("invalid Linear OAuth start URL")?;
        url.query_pairs_mut()
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("redirect_uri", redirect_uri);
        let mut inner = self.lock();
        inner.generation += 1;
        let generation = inner.generation;
        inner.pending = Some(PendingOAuth {
            state,
            verifier,
            redirect_uri: redirect_uri.to_string(),
            started_at: Instant::now(),
            generation,
        });
        inner.connecting = true;
        inner.last_error = None;
        Ok(url.to_string())
    }

    /// Validate a callback URL against pending state and exchange the code for
    /// OAuth tokens, persisting them to the Keychain.
    pub fn complete_callback(&self, callback_url: &Url) -> Result<LinearStatus> {
        let returned_state = callback_url
            .query_pairs()
            .find_map(|(k, v)| (k == "state").then(|| v.into_owned()));
        let oauth_error = callback_url
            .query_pairs()
            .find_map(|(k, v)| (k == "error").then(|| v.into_owned()));
        let error_desc = callback_url
            .query_pairs()
            .find_map(|(k, v)| (k == "error_description").then(|| v.into_owned()));
        let code = callback_url
            .query_pairs()
            .find_map(|(k, v)| (k == "code").then(|| v.into_owned()));

        let pending = {
            let mut inner = self.lock();
            let Some(expected) = inner.pending.as_ref() else {
                bail!("No Linear sign-in is in progress.");
            };
            if returned_state.as_deref() != Some(expected.state.as_str()) {
                bail!("That Linear callback belongs to another sign-in attempt.");
            }
            let pending = inner.pending.take().unwrap();
            if pending.started_at.elapsed() > AUTH_TIMEOUT {
                inner.connecting = false;
                let msg = "That Linear sign-in link expired. Try connecting again.".to_string();
                inner.last_error = Some(msg.clone());
                bail!("{msg}");
            }
            pending
        };

        if let Some(err_code) = oauth_error {
            let message = match err_code.as_str() {
                "access_denied" => "Linear sign-in was cancelled.".to_string(),
                _ => error_desc
                    .filter(|d| !d.trim().is_empty())
                    .unwrap_or_else(|| format!("Linear sign-in failed ({err_code}).")),
            };
            let mut inner = self.lock();
            if inner.generation == pending.generation {
                inner.connecting = false;
                inner.last_error = Some(message.clone());
            }
            bail!("{message}");
        }

        let Some(code) = code.filter(|c| !c.trim().is_empty()) else {
            let mut inner = self.lock();
            if inner.generation == pending.generation {
                inner.connecting = false;
                inner.last_error = Some("Linear did not return an authorization code.".into());
            }
            bail!("Linear did not return an authorization code.");
        };

        let exchanged = self.exchange_code(&code, &pending.verifier, &pending.redirect_uri);
        match exchanged {
            Ok(tokens) => {
                let auth_header = format!("Bearer {}", tokens.access_token);
                let identity = fetch_linear_identity(&auth_header).unwrap_or(LinearIdentityInfo {
                    viewer: None,
                    workspace: None,
                    workspace_url_key: None,
                });
                let expires_at_ms = tokens.expires_in.map(|secs| now_ms() + secs * 1000);
                let session = StoredLinearOAuth {
                    access_token: tokens.access_token,
                    refresh_token: tokens.refresh_token,
                    expires_at_ms,
                    scopes: tokens.scope,
                    viewer: identity.viewer,
                    workspace: identity.workspace,
                    workspace_url_key: identity.workspace_url_key,
                };
                self.persist_session(&session)?;
                {
                    let mut inner = self.lock();
                    if inner.generation == pending.generation {
                        inner.session = Some(session);
                        inner.loaded = true;
                        inner.connecting = false;
                        inner.last_error = None;
                    }
                }
                Ok(self.status())
            }
            Err(error) => {
                let message = error.to_string();
                let mut inner = self.lock();
                if inner.generation == pending.generation {
                    inner.connecting = false;
                    inner.last_error = Some(message.clone());
                }
                Err(error)
            }
        }
    }

    fn exchange_code(&self, code: &str, verifier: &str, redirect_uri: &str) -> Result<BrokerTokenResponse> {
        let url = format!("{}{EXCHANGE_PATH}", self.base_url());
        let response = oauth_http_agent()
            .post(&url)
            .set("Content-Type", "application/json")
            .send_json(json!({
                "code": code,
                "codeVerifier": verifier,
                "redirectUri": redirect_uri,
            }));
        parse_broker_response(response, "Could not complete Linear sign-in.")
    }

    fn call_refresh(&self, refresh_token: &str) -> Result<BrokerTokenResponse> {
        let url = format!("{}{REFRESH_PATH}", self.base_url());
        let response = oauth_http_agent()
            .post(&url)
            .set("Content-Type", "application/json")
            .send_json(json!({ "refreshToken": refresh_token }));
        parse_broker_response(response, "Could not refresh the Linear session. Reconnect Linear in Settings.")
    }

    fn call_revoke(&self, token: &str) -> Result<()> {
        let url = format!("{}{REVOKE_PATH}", self.base_url());
        let response = oauth_http_agent()
            .post(&url)
            .set("Content-Type", "application/json")
            .send_json(json!({ "token": token }));
        match response {
            Ok(_) => Ok(()),
            Err(ureq::Error::Status(400, _)) => Ok(()),
            Err(ureq::Error::Status(code, _)) => bail!("Linear revoke failed with HTTP {code}."),
            Err(error) => bail!("Could not reach Linear to revoke the token: {error}"),
        }
    }

    /// Return the active `Authorization` header value for Linear GraphQL calls,
    /// automatically refreshing the OAuth access token when near/past expiry.
    pub fn auth_header(&self) -> Result<Option<String>> {
        self.ensure_loaded();
        let current = self.lock().session.clone();
        if let Some(session) = current {
            let needs_refresh = session
                .expires_at_ms
                .is_some_and(|exp| now_ms() + REFRESH_SKEW_MS >= exp);
            if needs_refresh {
                let refreshed = self.refresh_session_if_needed(false)?;
                return Ok(Some(format!("Bearer {}", refreshed.access_token)));
            }
            return Ok(Some(format!("Bearer {}", session.access_token)));
        }
        let api_key = crate::store::settings::load()
            .linear_api_key
            .filter(|k| !k.trim().is_empty());
        Ok(api_key)
    }

    fn refresh_session_if_needed(&self, force: bool) -> Result<StoredLinearOAuth> {
        let _gate = self.refresh_gate.lock().unwrap_or_else(PoisonError::into_inner);
        self.ensure_loaded();
        let current = self
            .lock()
            .session
            .clone()
            .ok_or_else(|| anyhow!("Linear is not connected with OAuth."))?;
        let needs_refresh = force
            || current
                .expires_at_ms
                .is_some_and(|exp| now_ms() + REFRESH_SKEW_MS >= exp);
        if !needs_refresh {
            return Ok(current);
        }
        let Some(refresh_token) = current.refresh_token.as_deref().filter(|t| !t.trim().is_empty()) else {
            if !force && current.expires_at_ms.is_none_or(|exp| now_ms() < exp) {
                return Ok(current);
            }
            bail!("Linear session expired and has no refresh token. Reconnect Linear in Settings.");
        };
        let tokens = self.call_refresh(refresh_token)?;
        let updated = StoredLinearOAuth {
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token.or(current.refresh_token),
            expires_at_ms: tokens.expires_in.map(|secs| now_ms() + secs * 1000),
            scopes: if tokens.scope.is_empty() { current.scopes } else { tokens.scope },
            viewer: current.viewer,
            workspace: current.workspace,
            workspace_url_key: current.workspace_url_key,
        };
        self.persist_session(&updated)?;
        {
            let mut inner = self.lock();
            inner.session = Some(updated.clone());
            inner.last_error = None;
        }
        Ok(updated)
    }

    /// Re-verify (and refresh if expiring) the active Linear connection and update
    /// cached viewer/workspace metadata.
    pub fn refresh_status(&self) -> Result<LinearStatus> {
        self.ensure_loaded();
        let has_oauth = self.lock().session.is_some();
        if has_oauth {
            let session = self.refresh_session_if_needed(false)?;
            let auth = format!("Bearer {}", session.access_token);
            let identity = fetch_linear_identity(&auth)?;
            let updated = StoredLinearOAuth {
                viewer: identity.viewer.or(session.viewer),
                workspace: identity.workspace.or(session.workspace),
                workspace_url_key: identity.workspace_url_key.or(session.workspace_url_key),
                ..session
            };
            self.persist_session(&updated)?;
            self.lock().session = Some(updated);
            return Ok(self.status());
        }
        let mut settings = crate::store::settings::load();
        if let Some(key) = settings.linear_api_key.as_deref().filter(|k| !k.trim().is_empty()) {
            let identity = fetch_linear_identity(key)?;
            if let Some(viewer) = identity.viewer {
                settings.linear_viewer = Some(viewer);
                let _ = crate::store::settings::save(&settings);
            }
        }
        Ok(self.status())
    }

    /// Revoke the Linear OAuth token on Linear, remove the Keychain item, and
    /// optionally clear a stored personal API key as well.
    pub fn disconnect(&self, clear_api_key: bool) -> Result<LinearStatus> {
        self.ensure_loaded();
        let existing = {
            let mut inner = self.lock();
            inner.pending = None;
            inner.connecting = false;
            inner.last_error = None;
            inner.session.take()
        };
        let mut revoke_err = None;
        if let Some(session) = existing {
            let token_to_revoke = session
                .refresh_token
                .as_deref()
                .unwrap_or(&session.access_token);
            if let Err(error) = self.call_revoke(token_to_revoke) {
                log::warn!("Linear token revoke failed during disconnect: {error:#}");
                revoke_err = Some(error);
            }
            self.clear_stored_session()?;
        }
        if clear_api_key {
            let mut settings = crate::store::settings::load();
            if settings.linear_api_key.is_some() || settings.linear_viewer.is_some() {
                settings.linear_api_key = None;
                settings.linear_viewer = None;
                crate::store::settings::save(&settings)?;
            }
        }
        if let Some(error) = revoke_err {
            self.lock().last_error = Some(error.to_string());
        }
        Ok(self.status())
    }

    /// Cancel an in-progress OAuth attempt without clearing an existing session.
    pub fn cancel_pending(&self) -> LinearStatus {
        let mut inner = self.lock();
        inner.pending = None;
        inner.connecting = false;
        inner.last_error = None;
        drop(inner);
        self.status()
    }

    #[cfg(feature = "desktop")]
    pub fn emit(&self, app: &tauri::AppHandle) {
        use tauri::Emitter;
        let _ = app.emit(STATUS_EVENT, self.status());
    }

    #[cfg(feature = "desktop")]
    pub fn start_oauth(self: &Arc<Self>, app: &tauri::AppHandle) -> Result<LinearStatus> {
        use tauri_plugin_opener::OpenerExt;
        let links = crate::desktop_links::DesktopLinks::for_identifier(&app.config().identifier);
        let url = self.begin_oauth(links.linear_redirect_uri())?;
        app.opener()
            .open_url(&url, None::<&str>)
            .context("Could not open your browser for Linear sign-in.")?;
        self.emit(app);
        Ok(self.status())
    }

    #[cfg(feature = "desktop")]
    pub fn handle_deep_link(self: &Arc<Self>, app: &tauri::AppHandle, url: &Url) -> bool {
        let links = crate::desktop_links::DesktopLinks::for_identifier(&app.config().identifier);
        if !links.is_linear_callback(url) {
            return false;
        }
        let manager = self.clone();
        let app_handle = app.clone();
        let callback = url.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = manager.complete_callback(&callback) {
                log::warn!("Linear OAuth callback failed: {error:#}");
            }
            manager.emit(&app_handle);
        });
        true
    }

    #[cfg(feature = "desktop")]
    pub fn paste_callback(self: &Arc<Self>, app: &tauri::AppHandle, link: &str) -> Result<LinearStatus> {
        let url = Url::parse(link.trim())
            .map_err(|_| anyhow!("That isn't a valid callback link."))?;
        let links = crate::desktop_links::DesktopLinks::for_identifier(&app.config().identifier);
        if !links.is_linear_callback(&url) {
            bail!("That isn't a Linear sign-in callback link for this app.");
        }
        let status = self.complete_callback(&url)?;
        self.emit(app);
        Ok(status)
    }
}

fn parse_broker_response(
    response: std::result::Result<ureq::Response, ureq::Error>,
    fallback: &str,
) -> Result<BrokerTokenResponse> {
    match response {
        Ok(resp) => {
            let parsed: BrokerTokenResponse = resp
                .into_json()
                .context("Linear OAuth server returned an invalid JSON response.")?;
            if parsed.access_token.trim().is_empty() {
                bail!("{fallback}");
            }
            Ok(parsed)
        }
        Err(ureq::Error::Status(503, _)) => {
            bail!("Linear OAuth is not configured on the TerminalX server yet. You can use a personal API key instead.");
        }
        Err(ureq::Error::Status(401, _)) => {
            bail!("Linear rejected the authorization. Try connecting again.");
        }
        Err(ureq::Error::Status(code, _)) => {
            bail!("{fallback} (HTTP {code})");
        }
        Err(error) => {
            bail!("{fallback} ({error})");
        }
    }
}

/// Query Linear's viewer and organization (workspace) using either `Bearer <oauth>` or an API key.
pub fn fetch_linear_identity(auth_header: &str) -> Result<LinearIdentityInfo> {
    let data = crate::issues::graphql(
        auth_header,
        "query { viewer { id name displayName } organization { id name urlKey } }",
        json!({}),
    )?;
    let viewer = data["viewer"]["displayName"]
        .as_str()
        .or_else(|| data["viewer"]["name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let workspace = data["organization"]["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let workspace_url_key = data["organization"]["urlKey"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    Ok(LinearIdentityInfo {
        viewer,
        workspace,
        workspace_url_key,
    })
}

/// Unified credential resolver for every Linear GraphQL caller: prefers Keychain
/// OAuth (auto-refreshing before expiry) and falls back to the stored API key.
pub fn active_auth_header() -> Result<Option<String>> {
    global().auth_header()
}

/// Convenience helper for callers expecting a required Linear credential string.
pub fn require_auth_header() -> Result<String> {
    active_auth_header()?.ok_or_else(|| {
        anyhow!("Linear is not connected. Connect Linear in Settings → Account or Settings → Connections.")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::testing::MemorySecrets;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn spawn_mock_server(
        handler: impl Fn(&str, &str) -> (u16, String) + Send + Sync + 'static,
    ) -> (String, Arc<AtomicUsize>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let count = Arc::new(AtomicUsize::new(0));
        let counter = count.clone();
        let handler = Arc::new(handler);
        let handle = std::thread::spawn(move || {
            listener.set_nonblocking(false).unwrap();
            while let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let mut header_end: Option<usize> = None;
                let mut content_length: usize = 0;
                loop {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            raw.extend_from_slice(&chunk[..n]);
                            if header_end.is_none() {
                                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                    let end = pos + 4;
                                    header_end = Some(end);
                                    let headers = String::from_utf8_lossy(&raw[..pos]);
                                    for line in headers.lines().skip(1) {
                                        if let Some((name, val)) = line.split_once(':') {
                                            if name.trim().eq_ignore_ascii_case("content-length") {
                                                content_length = val.trim().parse().unwrap_or(0);
                                            }
                                        }
                                    }
                                }
                            }
                            if let Some(end) = header_end {
                                if raw.len() >= end + content_length {
                                    break;
                                }
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                let req = String::from_utf8_lossy(&raw).into_owned();
                let first_line = req.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                if path == "/__shutdown" {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                    break;
                }
                let body = header_end
                    .and_then(|end| raw.get(end..))
                    .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                    .unwrap_or_default();
                counter.fetch_add(1, Ordering::SeqCst);
                let (status, resp_body) = handler(path, &body);
                let status_text = match status {
                    200 => "200 OK",
                    400 => "400 Bad Request",
                    401 => "401 Unauthorized",
                    503 => "503 Service Unavailable",
                    _ => "500 Internal Server Error",
                };
                let resp = format!(
                    "HTTP/1.1 {status_text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (format!("http://{addr}"), count, handle)
    }

    fn shutdown_mock_server(base_url: &str, handle: std::thread::JoinHandle<()>) {
        let _ = ureq::get(&format!("{base_url}/__shutdown")).call();
        let _ = handle.join();
    }

    #[test]
    fn oauth_callback_stores_tokens_in_keychain_and_loads_workspace() {
        let seen_requests = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let seen_clone = seen_requests.clone();
        let (base_url, _count, handle) = spawn_mock_server(move |path, body| {
            seen_clone.lock().unwrap().push((path.to_string(), body.to_string()));
            match path {
                "/v1/desktop/integrations/linear/oauth/exchange" => (
                    200,
                    json!({
                        "accessToken": "lin_oauth_tok_1",
                        "refreshToken": "lin_oauth_ref_1",
                        "expiresIn": 3600,
                        "scope": ["read", "write", "issues:create"],
                        "tokenType": "Bearer"
                    })
                    .to_string(),
                ),
                "/graphql" => (
                    200,
                    json!({
                        "data": {
                            "viewer": { "id": "u1", "name": "Paresh D", "displayName": "Paresh" },
                            "organization": { "id": "org1", "name": "Procyon Labs", "urlKey": "procyonlabs" }
                        }
                    })
                    .to_string(),
                ),
                _ => (404, json!({"error": "not_found"}).to_string()),
            }
        });

        let secrets = Arc::new(MemorySecrets::default());
        let manager = LinearOAuthManager::with_store(secrets.clone(), base_url.clone());

        let start_url = manager.begin_oauth("terminalx://linear/callback").unwrap();
        let parsed_start = Url::parse(&start_url).unwrap();
        let state = parsed_start
            .query_pairs()
            .find_map(|(k, v)| (k == "state").then(|| v.into_owned()))
            .unwrap();
        assert!(parsed_start.query_pairs().any(|(k, v)| k == "code_challenge_method" && v == "S256"));

        // Mismatched state is rejected without consuming the pending flow.
        let wrong_cb = Url::parse("terminalx://linear/callback?code=abc&state=wrong").unwrap();
        assert!(manager.complete_callback(&wrong_cb).is_err());

        // Matching state completes exchange, fetches workspace/viewer, and stores in Keychain.
        let good_cb = Url::parse(&format!("terminalx://linear/callback?code=code-123&state={state}")).unwrap();
        let status = crate::issues::with_linear_api(format!("{base_url}/graphql"), || {
            manager.complete_callback(&good_cb)
        })
        .unwrap();

        assert!(status.connected);
        assert_eq!(status.method.as_deref(), Some("oauth"));
        assert_eq!(status.viewer.as_deref(), Some("Paresh"));
        assert_eq!(status.workspace.as_deref(), Some("Procyon Labs"));
        assert_eq!(status.scopes, vec!["read", "write", "issues:create"]);
        assert!(secrets.stored(LINEAR_OAUTH_SERVICE, LINEAR_OAUTH_ACCOUNT).is_some());
        assert_eq!(manager.auth_header().unwrap().as_deref(), Some("Bearer lin_oauth_tok_1"));

        shutdown_mock_server(&base_url, handle);
    }

    #[test]
    fn expired_oauth_token_refreshes_automatically_and_disconnect_revokes_and_clears_keychain() {
        let seen_paths = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let seen_clone = seen_paths.clone();
        let (base_url, _count, handle) = spawn_mock_server(move |path, body| {
            seen_clone.lock().unwrap().push((path.to_string(), body.to_string()));
            match path {
                "/v1/desktop/integrations/linear/oauth/refresh" => (
                    200,
                    json!({
                        "accessToken": "lin_oauth_fresh_2",
                        "refreshToken": "lin_oauth_ref_2",
                        "expiresIn": 7200,
                        "scope": ["read", "write"],
                        "tokenType": "Bearer"
                    })
                    .to_string(),
                ),
                "/v1/desktop/integrations/linear/oauth/revoke" => (200, json!({ "revoked": true }).to_string()),
                _ => (404, json!({"error": "not_found"}).to_string()),
            }
        });

        let secrets = Arc::new(MemorySecrets::default());
        let expired_session = StoredLinearOAuth {
            access_token: "lin_oauth_expired_1".into(),
            refresh_token: Some("lin_oauth_ref_1".into()),
            expires_at_ms: Some(now_ms() - 60_000), // already expired
            scopes: vec!["read".into()],
            viewer: Some("Paresh".into()),
            workspace: Some("Procyon Labs".into()),
            workspace_url_key: Some("procyonlabs".into()),
        };
        secrets
            .set(
                LINEAR_OAUTH_SERVICE,
                LINEAR_OAUTH_ACCOUNT,
                &serde_json::to_vec(&expired_session).unwrap(),
            )
            .unwrap();

        let manager = LinearOAuthManager::with_store(secrets.clone(), base_url.clone());

        // Calling auth_header automatically refreshes without user action and updates Keychain.
        let header = manager.auth_header().unwrap();
        assert_eq!(header.as_deref(), Some("Bearer lin_oauth_fresh_2"));
        let stored_after_refresh: StoredLinearOAuth =
            serde_json::from_slice(&secrets.stored(LINEAR_OAUTH_SERVICE, LINEAR_OAUTH_ACCOUNT).unwrap()).unwrap();
        assert_eq!(stored_after_refresh.access_token, "lin_oauth_fresh_2");
        assert_eq!(stored_after_refresh.refresh_token.as_deref(), Some("lin_oauth_ref_2"));

        // Disconnect revokes on Linear via broker and deletes the Keychain item.
        let status = manager.disconnect(false).unwrap();
        assert!(!status.connected);
        assert!(secrets.stored(LINEAR_OAUTH_SERVICE, LINEAR_OAUTH_ACCOUNT).is_none());

        let recorded = seen_paths.lock().unwrap();
        assert!(recorded.iter().any(|(p, b)| p == "/v1/desktop/integrations/linear/oauth/refresh" && b.contains("lin_oauth_ref_1")));
        assert!(recorded.iter().any(|(p, b)| p == "/v1/desktop/integrations/linear/oauth/revoke" && b.contains("lin_oauth_ref_2")));

        shutdown_mock_server(&base_url, handle);
    }
}
