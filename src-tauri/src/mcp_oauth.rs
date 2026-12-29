//! OAuth 2.1 + PKCE (`S256`) + Dynamic Client Registration (RFC 7591) +
//! Protected Resource Metadata (RFC 9728) + Local Consent PIN for the External
//! TerminalX MCP HTTP server.
//!
//! Why the local Consent PIN matters:
//! When the user exposes `127.0.0.1:<port>` over an HTTPS tunnel so cloud
//! agents like ChatGPT web or Grok can connect, anyone who discovers the
//! tunnel URL can reach `/oauth/authorize`. Requiring a short-lived, single-use
//! 6-digit PIN displayed ONLY inside the local TerminalX app prevents drive-by
//! authorization from any other machine on the network or internet.
//!
//! In the desktop app the person does not type that code. The sign-in page
//! shows a number and waits; TerminalX asks who may connect and shows three
//! numbers, and pressing the one on the page is the approval
//! ([`McpOAuthState::ask_in_app`]). A sign-in someone else started has another
//! number, so approving it by habit does not let it in. The code remains for
//! `terminalx mcp http`, which has no window to ask in, and for when too many
//! sign-ins ask at once.
//!
//! Persistence:
//! Only SHA-256 digests of access and refresh tokens are persisted (atomically
//! with `0o600` permissions via `store::write_atomic`). Raw OAuth tokens are
//! never written to disk.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::mcp_policy::{ExternalMcpPolicy, McpScopes};

const PIN_TTL_SECS: i64 = 300; // 5 minutes
const PIN_MAX_ATTEMPTS: u32 = 5;
const AUTH_CODE_TTL_SECS: i64 = 60;
const PENDING_AUTH_TTL_SECS: i64 = 300;
const ACCESS_TOKEN_TTL_SECS: i64 = 3600; // 1 hour
/// Counted from the last use, so an app that is used now and then stays connected.
const REFRESH_TOKEN_TTL_SECS: i64 = 30 * 24 * 3600; // 30 days
/// Sign-ins TerminalX asks about at the same time, and in [`PROMPT_WINDOW`]. Past either, the page asks for the
/// one-time code instead, so nobody who finds the address can fill the window with questions.
const MAX_WAITING_PROMPTS: usize = 3;
const MAX_PROMPTS_PER_WINDOW: usize = 8;
const PROMPT_WINDOW: Duration = Duration::from_secs(600);
const MAX_CLIENTS: usize = 64;
const MAX_PENDING_AUTHS: usize = 32;
const MAX_AUTH_CODES: usize = 32;
const RATE_WINDOW: Duration = Duration::from_secs(60);
const MAX_FAILURES_PER_WINDOW: usize = 15;

fn now_epoch_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn pkce_s256_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hasher.finalize())
}

/// Three different two-digit numbers, of which the first is the one the sign-in page shows.
fn mint_match_numbers() -> [u8; 3] {
    let mut numbers = Vec::with_capacity(3);
    while numbers.len() < 3 {
        for byte in uuid::Uuid::new_v4().as_bytes() {
            // 180 is the largest multiple of 90 a byte can hold, so every number is as likely as the next.
            let number = 10 + byte % 90;
            if *byte < 180 && numbers.len() < 3 && !numbers.contains(&number) {
                numbers.push(number);
            }
        }
    }
    [numbers[0], numbers[1], numbers[2]]
}

fn mint_six_digit_pin() -> String {
    // Rejection-sampled CSPRNG using UUID v4 random bytes (no modulo bias).
    const LIMIT: u32 = (u32::MAX / 1_000_000) * 1_000_000;
    loop {
        let bytes = *uuid::Uuid::new_v4().as_bytes();
        let val = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        if val < LIMIT {
            return format!("{:06}", val % 1_000_000);
        }
    }
}

/// Validate a redirect URI per OAuth 2.1 / RFC 8252:
/// - `https://` with non-empty host, no credentials, no fragment; OR
/// - `http://` strictly on loopback (`localhost`, `127.0.0.1`, `::1`); OR
/// - RFC 8252 §7.1 private-use app schemes (e.g. `cursor://...`, `vscode://...`,
///   `com.example.app://...`), explicitly blocking dangerous browser schemes.
pub fn validate_redirect_uri(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return Err("Invalid redirect_uri.".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "redirect_uri must be a valid URL.".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return Err("redirect_uri must not contain credentials or a fragment.".into());
    }
    let scheme = parsed.scheme();
    match scheme {
        "https" => {
            if parsed.host().is_none() {
                return Err("redirect_uri must include a host.".into());
            }
            Ok(trimmed.to_string())
        }
        "http" => {
            let Some(host) = parsed.host() else {
                return Err("redirect_uri must include a host.".into());
            };
            if crate::mcp_policy::is_loopback_host(&host) {
                Ok(trimmed.to_string())
            } else {
                Err("Non-loopback redirect_uri must use https://.".into())
            }
        }
        "javascript" | "data" | "vbscript" | "file" | "blob" | "about" | "ftp" | "ws" | "wss" => {
            Err("redirect_uri scheme is not allowed.".into())
        }
        custom => {
            // RFC 8252 §7.1 private-use URI scheme for native desktop MCP clients (e.g. Cursor).
            let valid_scheme = custom.len() >= 2
                && custom.len() <= 64
                && custom.as_bytes()[0].is_ascii_lowercase()
                && custom
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'+' | b'-'));
            if valid_scheme && trimmed.starts_with(&format!("{custom}://")) && parsed.host().is_some() {
                Ok(trimmed.to_string())
            } else {
                Err("redirect_uri must use https://, loopback http://, or a valid native app scheme.".into())
            }
        }
    }
}

/// Where a sign-in sends the person, and so where the access goes: a website, an app on this computer that listens
/// on loopback, or an app opened through a link scheme of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "name")]
pub enum GoesTo {
    Website(String),
    ThisComputer,
    /// A loopback address in a sign-in that came in over the internet: that is the computer of whoever has the page
    /// open, which need not be this one.
    AnotherComputer,
    App(String),
}

impl GoesTo {
    pub fn of(redirect_uri: &str, outside: bool) -> Self {
        let Ok(parsed) = url::Url::parse(redirect_uri) else { return GoesTo::App(String::new()) };
        match (parsed.scheme(), parsed.host()) {
            ("http" | "https", Some(host)) if crate::mcp_policy::is_loopback_host(&host) => if outside { GoesTo::AnotherComputer } else { GoesTo::ThisComputer },
            ("http" | "https", Some(host)) => GoesTo::Website(host.to_string().to_ascii_lowercase()),
            (scheme, _) => GoesTo::App(scheme.to_string()),
        }
    }

    fn sentence(&self) -> String {
        match self {
            GoesTo::Website(host) => format!("The access goes to {host}."),
            GoesTo::ThisComputer => "The access goes to an app on this computer.".into(),
            GoesTo::AnotherComputer => "The access goes to an app on the computer that has this page open.".into(),
            GoesTo::App(scheme) => format!("The access goes to the app that opens {scheme}: links."),
        }
    }
}

/// Build the per-response Content-Security-Policy header for the OAuth consent page
/// so browsers allow the `302 Found` redirect after form POST to `redirect_uri`'s
/// origin (or native app scheme) while blocking every other form destination.
pub fn consent_csp_for_redirect(redirect_uri: &str) -> String {
    let extra = url::Url::parse(redirect_uri).ok().map(|u| match u.scheme() {
        "http" | "https" => u.origin().ascii_serialization(),
        other => format!("{other}:"),
    });
    match extra {
        Some(target) if !target.is_empty() && !target.contains([';', '\r', '\n', ' ']) => format!(
            "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' {target}; frame-ancestors 'none'"
        ),
        _ => "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'".into(),
    }
}

fn validate_pkce_challenge(challenge: &str) -> bool {
    (43..=128).contains(&challenge.len())
        && challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn validate_pkce_verifier(verifier: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredClient {
    pub client_id: String,
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGrant {
    client_id: String,
    client_name: String,
    scopes: McpScopes,
    access_token_hash: String,
    access_expires_at: i64,
    refresh_token_hash: String,
    refresh_expires_at: i64,
    /// Previously rotated refresh token hashes: reuse triggers full grant revocation.
    rotated_refresh_hashes: Vec<String>,
    created_at: i64,
    last_used_at: Option<i64>,
    /// The address this app signed in at. A temporary address changes when it is turned on again, and the app then
    /// has to be given the new one. Absent on a grant written before this was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    goes_to: Option<GoesTo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedOAuthStore {
    clients: HashMap<String, RegisteredClient>,
    grants: HashMap<String, StoredGrant>,
    /// What the fixed token may do at most. Set when a person let one app do more than was allowed until then: that
    /// was meant for the app, so the token keeps what it had. Absent, it follows the settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token_access: Option<McpScopes>,
}

/// Public view of an authorized external OAuth client (for Desktop Settings UI).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedClientView {
    pub client_id: String,
    pub client_name: String,
    pub scopes: Vec<String>,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    pub access_expires_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goes_to: Option<GoesTo>,
}

/// A sign-in that waits for a person's answer in TerminalX. Which of the numbers is right stays here: the window
/// sends back the one that was pressed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SignInRequestView {
    pub id: String,
    /// The name the app gave itself, which proves nothing.
    pub client_name: String,
    pub goes_to: GoesTo,
    /// Its page was opened through the public address.
    pub outside: bool,
    pub numbers: Vec<u8>,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SignInAnswer {
    Allowed(McpScopes),
    Refused,
}

/// The question TerminalX puts to the person for one sign-in.
#[derive(Debug, Clone)]
pub struct SignInPrompt {
    id: String,
    /// The first is the right one; [`SignInPrompt::shown`] is the order they are offered in.
    numbers: [u8; 3],
    answer: Option<SignInAnswer>,
}

impl SignInPrompt {
    /// The number the sign-in page shows.
    pub fn number(&self) -> u8 {
        self.numbers[0]
    }

    fn shown(&self) -> Vec<u8> {
        let mut shown = self.numbers.to_vec();
        shown.sort_unstable();
        shown
    }
}

/// How a sign-in that asked in TerminalX stands, for the page that waits for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignInProgress {
    Waiting,
    /// Answered: where the browser goes now, with a code or a refusal.
    Answered(String),
    /// It ran out, or nobody knows it.
    Gone,
}

/// Active one-time 6-digit consent PIN shown only inside the local TerminalX app.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConsentPinView {
    pub pin: String,
    pub expires_at: i64,
    pub remaining_attempts: u32,
}

struct ActivePin {
    pin: String,
    expires_at: i64,
    failed_attempts: u32,
}

/// Who opened a sign-in page.
#[derive(Debug, Clone)]
pub struct OpenedBy {
    /// What this browser's cookie holds. Only the browser that opened a sign-in sees its number and gets its answer:
    /// otherwise a stranger could send a person the link to their own sign-in and collect the access themselves.
    pub browser: String,
    /// It came through the public address, not from this computer.
    pub outside: bool,
}

#[derive(Debug, Clone)]
pub struct PendingAuthorization {
    pub csrf_nonce: String,
    pub client_id: String,
    pub client_name: String,
    pub redirect_uri: String,
    pub state: Option<String>,
    pub code_challenge: String,
    pub requested_scopes: McpScopes,
    pub expires_at: i64,
    /// Set while TerminalX asks about this sign-in; absent when the page asks for the one-time code.
    pub prompt: Option<SignInPrompt>,
    browser_hash: String,
    outside: bool,
}

impl PendingAuthorization {
    fn goes_to(&self) -> GoesTo {
        GoesTo::of(&self.redirect_uri, self.outside)
    }
}

#[derive(Debug, Clone)]
struct AuthCode {
    client_id: String,
    client_name: String,
    redirect_uri: String,
    code_challenge: String,
    scopes: McpScopes,
    expires_at: i64,
    goes_to: GoesTo,
}

#[derive(Debug, Clone)]
pub struct VerifiedOAuthClient {
    pub client_id: String,
    pub client_name: String,
    pub scopes: McpScopes,
}

#[derive(Debug, Clone, Serialize)]
pub struct IssuedTokenResponse {
    pub access_token: String,
    pub token_type: &'static str,
    pub expires_in: i64,
    pub refresh_token: String,
    pub scope: String,
}

#[derive(Debug, Clone)]
pub struct OAuthError {
    pub code: &'static str,
    pub description: String,
}

impl OAuthError {
    pub fn new(code: &'static str, description: impl Into<String>) -> Self {
        Self {
            code,
            description: description.into(),
        }
    }
}

struct OAuthInner {
    store: PersistedOAuthStore,
    pin: Option<ActivePin>,
    pending_auths: HashMap<String, PendingAuthorization>,
    auth_codes: HashMap<String, AuthCode>,
    failures_by_ip: HashMap<IpAddr, VecDeque<Instant>>,
    prompted_at: VecDeque<Instant>,
}

type ChangeListener = Arc<dyn Fn() + Send + Sync>;

/// Thread-safe OAuth 2.1 state machine shared between the HTTP server and Desktop UI.
pub struct McpOAuthState {
    persist_path: Option<PathBuf>,
    inner: Mutex<OAuthInner>,
    /// Told when a sign-in asks, is answered or completes. Set by a program with a window to ask in.
    listener: OnceLock<ChangeListener>,
}

impl McpOAuthState {
    /// Load persisted clients & hashed grants from `$TERMINALX_HOME/run/mcp-oauth-state.json`.
    pub fn load_default() -> Result<Self> {
        let dir = crate::store::ensure_dir(crate::store::root()?.join("run"))?;
        crate::private_fs::verify_dir(&dir, "TerminalX run directory")?;
        let path = dir.join("mcp-oauth-state.json");
        let store = match std::fs::symlink_metadata(&path) {
            Ok(_) => {
                let raw = crate::private_fs::read_secret(&path, 512 * 1024, "MCP OAuth state")
                    .with_context(|| format!("read {}", path.display()))?;
                serde_json::from_str::<PersistedOAuthStore>(&raw).unwrap_or_default()
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => PersistedOAuthStore::default(),
            Err(err) => return Err(err).with_context(|| format!("inspect {}", path.display())),
        };
        Ok(Self {
            persist_path: Some(path),
            inner: Mutex::new(OAuthInner {
                store,
                pin: None,
                pending_auths: HashMap::new(),
                auth_codes: HashMap::new(),
                failures_by_ip: HashMap::new(),
                prompted_at: VecDeque::new(),
            }),
            listener: OnceLock::new(),
        })
    }

    /// Ephemeral in-memory OAuth state for tests.
    pub fn in_memory() -> Self {
        Self {
            persist_path: None,
            inner: Mutex::new(OAuthInner {
                store: PersistedOAuthStore::default(),
                pin: None,
                pending_auths: HashMap::new(),
                auth_codes: HashMap::new(),
                failures_by_ip: HashMap::new(),
                prompted_at: VecDeque::new(),
            }),
            listener: OnceLock::new(),
        }
    }

    /// From now on a sign-in asks the person in TerminalX, and `changed` is called whenever there is something new to
    /// show. Without this, the sign-in page asks for the one-time code.
    pub fn ask_in_app(&self, changed: ChangeListener) {
        let _ = self.listener.set(changed);
    }

    /// There is something new for the window to show.
    pub fn changed(&self) {
        if let Some(listener) = self.listener.get() {
            listener();
        }
    }

    fn persist_locked(&self, store: &PersistedOAuthStore) {
        let Some(path) = &self.persist_path else {
            return;
        };
        if let Ok(bytes) = serde_json::to_vec_pretty(store) {
            let _ = crate::store::write_atomic(path, &bytes);
        }
    }

    /// Returns `true` if `ip` is currently rate-limited due to auth/registration failures.
    pub fn is_rate_limited(&self, ip: IpAddr) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let entry = guard.failures_by_ip.entry(ip).or_default();
        while entry.front().is_some_and(|t| now.duration_since(*t) > RATE_WINDOW) {
            entry.pop_front();
        }
        entry.len() >= MAX_FAILURES_PER_WINDOW
    }

    /// Record a failed auth/PIN/registration attempt from `ip`.
    pub fn record_failure(&self, ip: IpAddr) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let entry = guard.failures_by_ip.entry(ip).or_default();
        while entry.front().is_some_and(|t| now.duration_since(*t) > RATE_WINDOW) {
            entry.pop_front();
        }
        entry.push_back(now);
    }

    /// Generate a fresh single-use 6-digit Consent PIN (valid 5 minutes).
    pub fn generate_consent_pin(&self) -> ConsentPinView {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let pin = mint_six_digit_pin();
        let expires_at = now_epoch_secs() + PIN_TTL_SECS;
        guard.pin = Some(ActivePin {
            pin: pin.clone(),
            expires_at,
            failed_attempts: 0,
        });
        ConsentPinView {
            pin,
            expires_at,
            remaining_attempts: PIN_MAX_ATTEMPTS,
        }
    }

    /// Return the currently active (unexpired) Consent PIN, if any.
    pub fn active_consent_pin(&self) -> Option<ConsentPinView> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_epoch_secs();
        if guard.pin.as_ref().is_some_and(|p| p.expires_at <= now || p.failed_attempts >= PIN_MAX_ATTEMPTS) {
            guard.pin = None;
        }
        guard.pin.as_ref().map(|p| ConsentPinView {
            pin: p.pin.clone(),
            expires_at: p.expires_at,
            remaining_attempts: PIN_MAX_ATTEMPTS.saturating_sub(p.failed_attempts),
        })
    }

    /// RFC 9728 Protected Resource Metadata JSON.
    pub fn protected_resource_metadata(base_url: &str, policy: ExternalMcpPolicy) -> Value {
        let base = base_url.trim_end_matches('/');
        json!({
            "resource": format!("{base}/mcp"),
            "authorization_servers": [base],
            "bearer_methods_supported": ["header"],
            "scopes_supported": policy.supported_scopes(),
        })
    }

    /// RFC 8414 Authorization Server Metadata JSON.
    pub fn authorization_server_metadata(base_url: &str, policy: ExternalMcpPolicy) -> Value {
        let base = base_url.trim_end_matches('/');
        json!({
            "issuer": base,
            "authorization_endpoint": format!("{base}/oauth/authorize"),
            "token_endpoint": format!("{base}/oauth/token"),
            "registration_endpoint": format!("{base}/oauth/register"),
            "revocation_endpoint": format!("{base}/oauth/revoke"),
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none"],
            "scopes_supported": policy.supported_scopes(),
            // RFC 9207: the answer names this server, so an app signed in to several cannot mix them up.
            "authorization_response_iss_parameter_supported": true,
        })
    }

    /// RFC 7591 Dynamic Client Registration (public PKCE clients only).
    pub fn register_client(
        &self,
        client_name: Option<&str>,
        redirect_uris: Vec<String>,
    ) -> Result<RegisteredClient, OAuthError> {
        if redirect_uris.is_empty() || redirect_uris.len() > 8 {
            return Err(OAuthError::new(
                "invalid_redirect_uri",
                "Provide between 1 and 8 valid redirect_uris.",
            ));
        }
        let mut validated = Vec::with_capacity(redirect_uris.len());
        for uri in redirect_uris {
            let clean = validate_redirect_uri(&uri)
                .map_err(|e| OAuthError::new("invalid_redirect_uri", e))?;
            if !validated.contains(&clean) {
                validated.push(clean);
            }
        }
        let name = client_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(80).collect::<String>())
            .unwrap_or_else(|| "External MCP Client".to_string());

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.store.clients.len() >= MAX_CLIENTS {
            // Evict oldest client with no active grant to avoid unbounded growth.
            let granted: std::collections::HashSet<String> =
                guard.store.grants.keys().cloned().collect();
            let evict_id = guard
                .store
                .clients
                .values()
                .filter(|c| !granted.contains(&c.client_id))
                .min_by_key(|c| c.created_at)
                .map(|c| c.client_id.clone());
            if let Some(id) = evict_id {
                guard.store.clients.remove(&id);
            } else {
                return Err(OAuthError::new(
                    "invalid_client_metadata",
                    "Maximum number of registered MCP OAuth clients reached. Revoke an existing client in TerminalX Settings.",
                ));
            }
        }
        let client = RegisteredClient {
            client_id: format!("txmcp_client_{}", uuid::Uuid::new_v4().simple()),
            client_name: name,
            redirect_uris: validated,
            created_at: now_epoch_secs(),
        };
        guard
            .store
            .clients
            .insert(client.client_id.clone(), client.clone());
        self.persist_locked(&guard.store);
        Ok(client)
    }

    /// Validate `/oauth/authorize` query params and mint a pending consent CSRF record.
    #[allow(clippy::too_many_arguments)]
    pub fn begin_authorize(
        &self,
        client_id: &str,
        redirect_uri: &str,
        response_type: &str,
        code_challenge: &str,
        code_challenge_method: &str,
        scope: Option<&str>,
        state: Option<String>,
        policy: ExternalMcpPolicy,
        by: &OpenedBy,
    ) -> Result<PendingAuthorization, OAuthError> {
        if response_type != "code" {
            return Err(OAuthError::new("unsupported_response_type", "Only response_type=code is supported."));
        }
        if code_challenge_method != "S256" {
            return Err(OAuthError::new("invalid_request", "PKCE code_challenge_method=S256 is required."));
        }
        if !validate_pkce_challenge(code_challenge) {
            return Err(OAuthError::new("invalid_request", "Invalid PKCE code_challenge."));
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(client) = guard.store.clients.get(client_id).cloned() else {
            return Err(OAuthError::new("invalid_client", "Unknown client_id."));
        };
        if !client.redirect_uris.iter().any(|u| u == redirect_uri) {
            return Err(OAuthError::new("invalid_request", "redirect_uri does not match registered URI."));
        }
        let now = now_epoch_secs();
        let browser_hash = sha256_hex(&by.browser);
        guard.pending_auths.retain(|_, p| p.expires_at > now);
        // The same page loaded again in the same browser is the same sign-in: one question, and the same number. In
        // another browser it is a sign-in of its own.
        if let Some(same) = guard.pending_auths.values().find(|p| {
            p.browser_hash == browser_hash && p.client_id == client_id && p.redirect_uri == redirect_uri && p.code_challenge == code_challenge && p.state == state
                && p.prompt.as_ref().is_some_and(|prompt| prompt.answer.is_none())
        }) {
            return Ok(same.clone());
        }
        // An app that starts over has given up its earlier sign-in, so that question goes.
        guard.pending_auths.retain(|_, p| p.client_id != client_id || p.browser_hash != browser_hash || p.prompt.is_none());
        // Evict the oldest pending authorization when full so an attacker cannot
        // exhaust MAX_PENDING_AUTHS and lock out legitimate consent prompts.
        while guard.pending_auths.len() >= MAX_PENDING_AUTHS {
            let Some(oldest_key) = guard
                .pending_auths
                .iter()
                .min_by_key(|(_, p)| p.expires_at)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            guard.pending_auths.remove(&oldest_key);
        }
        let requested_scopes = McpScopes::parse_space_separated(scope.unwrap_or("mcp:read"))
            .clamp_to_policy(policy);
        let csrf_nonce = crate::hooks::mint_token();
        let prompt = (self.listener.get().is_some() && may_prompt(&mut guard)).then(|| SignInPrompt {
            id: uuid::Uuid::new_v4().to_string(),
            numbers: mint_match_numbers(),
            answer: None,
        });
        let asks = prompt.is_some();
        let pending = PendingAuthorization {
            csrf_nonce: csrf_nonce.clone(),
            client_id: client.client_id,
            client_name: client.client_name,
            redirect_uri: redirect_uri.to_string(),
            state,
            code_challenge: code_challenge.to_string(),
            requested_scopes,
            expires_at: now + PENDING_AUTH_TTL_SECS,
            prompt,
            browser_hash,
            outside: by.outside,
        };
        guard.pending_auths.insert(csrf_nonce, pending.clone());
        drop(guard);
        if asks {
            self.changed();
        }
        Ok(pending)
    }

    /// The sign-ins that wait for an answer in TerminalX, the longest waiting first.
    pub fn sign_in_requests(&self) -> Vec<SignInRequestView> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_epoch_secs();
        guard.pending_auths.retain(|_, p| p.expires_at > now);
        let mut waiting: Vec<SignInRequestView> = guard
            .pending_auths
            .values()
            .filter_map(|p| {
                let prompt = p.prompt.as_ref().filter(|prompt| prompt.answer.is_none())?;
                Some(SignInRequestView {
                    id: prompt.id.clone(),
                    client_name: p.client_name.clone(),
                    goes_to: p.goes_to(),
                    outside: p.outside,
                    numbers: prompt.shown(),
                    expires_at: p.expires_at,
                })
            })
            .collect();
        waiting.sort_by(|a, b| (a.expires_at, &a.id).cmp(&(b.expires_at, &b.id)));
        waiting
    }

    /// Whether `number` is the one on the page of sign-in `id`. A wrong one refuses the sign-in for good: the person
    /// looked at another page than the one that asked, which is exactly what the number is there to catch.
    pub fn check_sign_in_number(&self, id: &str, number: u8) -> Result<(), OAuthError> {
        let right = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            waiting_prompt(&guard, id)?.number() == number
        };
        if right {
            return Ok(());
        }
        self.answer_sign_in(id, None)?;
        Err(OAuthError::new("wrong_number", "That is not the number on the sign-in page, so the app was not let in. Start the sign-in again from the app."))
    }

    /// Answer sign-in `id`: with the access it gets, or `None` to refuse it. The page that waits for it goes on.
    pub fn answer_sign_in(&self, id: &str, access: Option<McpScopes>) -> Result<(), OAuthError> {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            waiting_prompt(&guard, id)?;
            let prompt = guard.pending_auths.values_mut().filter_map(|p| p.prompt.as_mut()).find(|prompt| prompt.id == id);
            if let Some(prompt) = prompt {
                prompt.answer = Some(access.map_or(SignInAnswer::Refused, SignInAnswer::Allowed));
            }
        }
        self.changed();
        Ok(())
    }

    /// How the sign-in behind a waiting page stands. An answer is handed out once.
    pub fn sign_in_progress(&self, csrf_nonce: &str, policy: ExternalMcpPolicy) -> Result<SignInProgress, OAuthError> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_epoch_secs();
        guard.pending_auths.retain(|_, p| p.expires_at > now);
        let Some(answer) = guard.pending_auths.get(csrf_nonce).and_then(|p| p.prompt.as_ref()).map(|prompt| prompt.answer.clone()) else {
            return Ok(SignInProgress::Gone);
        };
        let Some(answer) = answer else { return Ok(SignInProgress::Waiting) };
        let Some(pending) = guard.pending_auths.remove(csrf_nonce) else { return Ok(SignInProgress::Gone) };
        Ok(SignInProgress::Answered(match answer {
            SignInAnswer::Refused => refused_redirect(&pending),
            SignInAnswer::Allowed(scopes) => issue_code(&mut guard, pending, scopes, policy, now)?,
        }))
    }

    /// The person would rather type the one-time code: TerminalX stops asking about this sign-in.
    pub fn use_code_instead(&self, csrf_nonce: &str) -> Option<PendingAuthorization> {
        let pending = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let now = now_epoch_secs();
            guard.pending_auths.retain(|_, p| p.expires_at > now);
            let pending = guard.pending_auths.get_mut(csrf_nonce)?;
            pending.prompt = None;
            pending.clone()
        };
        self.changed();
        Some(pending)
    }

    /// Look up an active pending authorization by CSRF nonce (used to re-render
    /// the HTML consent page with an inline error banner on a mistyped PIN).
    pub fn pending_authorization(&self, csrf_nonce: &str) -> Option<PendingAuthorization> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_epoch_secs();
        guard.pending_auths.retain(|_, p| p.expires_at > now);
        guard.pending_auths.get(csrf_nonce).cloned()
    }

    /// The sign-in behind a page, for the browser that opened it and no other.
    pub fn pending_in_browser(&self, csrf_nonce: &str, browser: &str) -> Option<PendingAuthorization> {
        self.pending_authorization(csrf_nonce).filter(|pending| pending.browser_hash == sha256_hex(browser))
    }

    /// Everyone who is connected already keeps what `policy` allows them and gets no more, whatever is allowed from
    /// now on. Called before a person lets one app do more than that.
    pub fn keep_others_at(&self, policy: ExternalMcpPolicy) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        for grant in guard.store.grants.values_mut() {
            grant.scopes = grant.scopes.clamp_to_policy(policy);
        }
        let token = guard.store.token_access.unwrap_or(McpScopes::all()).clamp_to_policy(policy);
        guard.store.token_access = Some(token);
        self.persist_locked(&guard.store);
    }

    /// The person changed in Settings what connected apps may do, so the fixed token follows that again.
    pub fn token_follows_settings(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.store.token_access.take().is_some() {
            self.persist_locked(&guard.store);
        }
    }

    /// What the fixed token may do at most.
    pub fn token_access(&self) -> McpScopes {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).store.token_access.unwrap_or(McpScopes::all())
    }

    /// Whether a person decides here what each app gets. Then a sign-in may ask for everything.
    pub fn asks_in_app(&self) -> bool {
        self.listener.get().is_some()
    }

    /// Complete the interactive consent form submission: verifies CSRF nonce,
    /// single-use 6-digit local Consent PIN, and clamps approved scopes to live
    /// server policy. Returns the redirect URL (`redirect_uri?code=...` or `error=...`).
    pub fn complete_authorize(
        &self,
        csrf_nonce: &str,
        submitted_pin: &str,
        approved: bool,
        chosen_scopes: McpScopes,
        policy: ExternalMcpPolicy,
    ) -> Result<String, OAuthError> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_epoch_secs();
        guard.pending_auths.retain(|_, p| p.expires_at > now);
        let Some(pending) = guard.pending_auths.get(csrf_nonce).cloned() else {
            return Err(OAuthError::new(
                "invalid_request",
                "Authorization session expired or invalid. Restart sign-in from your MCP client.",
            ));
        };

        if !approved {
            guard.pending_auths.remove(csrf_nonce);
            return Ok(refused_redirect(&pending));
        }

        // Verify local 6-digit Consent PIN (strip formatting spaces like "482 910",
        // constant-time compare, brute-force bounded, single-use).
        let normalized_pin: String = submitted_pin.chars().filter(|c| !c.is_whitespace()).collect();
        let pin_ok = match guard.pin.as_mut() {
            Some(active) if active.expires_at > now && active.failed_attempts < PIN_MAX_ATTEMPTS => {
                if crate::hooks::token_matches(&active.pin, &normalized_pin) {
                    true
                } else {
                    active.failed_attempts += 1;
                    if active.failed_attempts >= PIN_MAX_ATTEMPTS {
                        guard.pin = None;
                    }
                    false
                }
            }
            _ => {
                guard.pin = None;
                false
            }
        };
        if !pin_ok {
            return Err(OAuthError::new(
                "invalid_pin",
                "That one-time code is wrong or has expired. Make a new one in TerminalX Settings → MCP servers → Address, codes and log.",
            ));
        }

        // Consume both the PIN and pending auth record (single-use!).
        guard.pin = None;
        guard.pending_auths.remove(csrf_nonce);

        issue_code(&mut guard, pending, chosen_scopes, policy, now)
    }

    /// Exchange a single-use PKCE authorization code for access + refresh tokens.
    pub fn exchange_code(
        &self,
        code: &str,
        client_id: &str,
        redirect_uri: &str,
        code_verifier: &str,
        policy: ExternalMcpPolicy,
        address: &str,
    ) -> Result<IssuedTokenResponse, OAuthError> {
        if !validate_pkce_verifier(code_verifier) {
            return Err(OAuthError::new("invalid_grant", "Invalid PKCE code_verifier."));
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_epoch_secs();
        let code_hash = sha256_hex(code.trim());
        // Always consume code on first attempt (single-use, prevents replay).
        let Some(entry) = guard.auth_codes.remove(&code_hash) else {
            return Err(OAuthError::new("invalid_grant", "Invalid or already-used authorization code."));
        };
        if entry.expires_at <= now {
            return Err(OAuthError::new("invalid_grant", "Authorization code expired."));
        }
        if entry.client_id != client_id || entry.redirect_uri != redirect_uri {
            return Err(OAuthError::new("invalid_grant", "client_id or redirect_uri mismatch."));
        }
        let computed = pkce_s256_challenge(code_verifier);
        if !crate::hooks::token_matches(&entry.code_challenge, &computed) {
            return Err(OAuthError::new("invalid_grant", "PKCE code_verifier verification failed."));
        }

        let effective_scopes = entry.scopes.clamp_to_policy(policy);
        let access_token = format!("txmcp_at_{}", crate::hooks::mint_token());
        let refresh_token = format!("txmcp_rt_{}", crate::hooks::mint_token());
        let grant = StoredGrant {
            client_id: entry.client_id.clone(),
            client_name: entry.client_name,
            scopes: effective_scopes,
            access_token_hash: sha256_hex(&access_token),
            access_expires_at: now + ACCESS_TOKEN_TTL_SECS,
            refresh_token_hash: sha256_hex(&refresh_token),
            refresh_expires_at: now + REFRESH_TOKEN_TTL_SECS,
            rotated_refresh_hashes: Vec::new(),
            created_at: now,
            last_used_at: None,
            address: Some(address.to_string()),
            goes_to: Some(entry.goes_to),
        };
        // The same app connected again at a new address: its old connection leads nowhere, so it is not kept beside it.
        guard.store.grants.retain(|_, old| {
            old.client_name != grant.client_name || old.goes_to != grant.goes_to || old.address.is_none() || old.address == grant.address
        });
        guard.store.grants.insert(entry.client_id, grant);
        self.persist_locked(&guard.store);
        drop(guard);
        self.changed();

        Ok(IssuedTokenResponse {
            access_token,
            token_type: "Bearer",
            expires_in: ACCESS_TOKEN_TTL_SECS,
            refresh_token,
            scope: effective_scopes.to_space_separated(),
        })
    }

    /// Rotate a refresh token for a fresh access + refresh token pair.
    /// Presenting a previously rotated refresh token revokes the entire client grant!
    pub fn refresh_token(
        &self,
        refresh_token: &str,
        client_id: Option<&str>,
        policy: ExternalMcpPolicy,
    ) -> Result<IssuedTokenResponse, OAuthError> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_epoch_secs();
        let hash = sha256_hex(refresh_token.trim());

        // Check for refresh-token reuse attack first!
        if let Some(reused_client_id) = guard
            .store
            .grants
            .iter()
            .find(|(_, g)| g.rotated_refresh_hashes.iter().any(|h| crate::hooks::token_matches(h, &hash)))
            .map(|(cid, _)| cid.clone())
        {
            guard.store.grants.remove(&reused_client_id);
            self.persist_locked(&guard.store);
            return Err(OAuthError::new(
                "invalid_grant",
                "Refresh token reuse detected; client authorization has been revoked.",
            ));
        }

        let Some(target_cid) = guard
            .store
            .grants
            .iter()
            .find(|(cid, g)| {
                crate::hooks::token_matches(&g.refresh_token_hash, &hash)
                    && client_id.is_none_or(|c| c == cid.as_str())
            })
            .map(|(cid, _)| cid.clone())
        else {
            return Err(OAuthError::new("invalid_grant", "Unknown or revoked refresh token."));
        };

        let grant = guard.store.grants.get_mut(&target_cid).expect("grant exists");
        if grant.refresh_expires_at <= now {
            guard.store.grants.remove(&target_cid);
            self.persist_locked(&guard.store);
            return Err(OAuthError::new("invalid_grant", "Refresh token expired."));
        }

        let effective_scopes = grant.scopes.clamp_to_policy(policy);
        let new_access = format!("txmcp_at_{}", crate::hooks::mint_token());
        let new_refresh = format!("txmcp_rt_{}", crate::hooks::mint_token());
        grant.rotated_refresh_hashes.push(grant.refresh_token_hash.clone());
        if grant.rotated_refresh_hashes.len() > 16 {
            grant.rotated_refresh_hashes.remove(0);
        }
        grant.access_token_hash = sha256_hex(&new_access);
        grant.access_expires_at = now + ACCESS_TOKEN_TTL_SECS;
        grant.refresh_token_hash = sha256_hex(&new_refresh);
        grant.refresh_expires_at = now + REFRESH_TOKEN_TTL_SECS;
        grant.scopes = effective_scopes;
        grant.last_used_at = Some(now);
        self.persist_locked(&guard.store);

        Ok(IssuedTokenResponse {
            access_token: new_access,
            token_type: "Bearer",
            expires_in: ACCESS_TOKEN_TTL_SECS,
            refresh_token: new_refresh,
            scope: effective_scopes.to_space_separated(),
        })
    }

    /// Verify a presented OAuth Bearer access token and return the client identity & scopes.
    pub fn verify_access_token(&self, token: &str) -> Option<VerifiedOAuthClient> {
        let trimmed = token.trim();
        if !trimmed.starts_with("txmcp_at_") {
            return None;
        }
        let hash = sha256_hex(trimmed);
        let now = now_epoch_secs();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        for grant in guard.store.grants.values_mut() {
            if crate::hooks::token_matches(&grant.access_token_hash, &hash) {
                if grant.access_expires_at <= now {
                    return None;
                }
                grant.last_used_at = Some(now);
                return Some(VerifiedOAuthClient {
                    client_id: grant.client_id.clone(),
                    client_name: grant.client_name.clone(),
                    scopes: grant.scopes,
                });
            }
        }
        None
    }

    /// RFC 7009 token revocation (revokes the grant matching either access or refresh token).
    pub fn revoke_token(&self, token: &str) -> bool {
        let hash = sha256_hex(token.trim());
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let target = guard
            .store
            .grants
            .iter()
            .find(|(_, g)| {
                crate::hooks::token_matches(&g.access_token_hash, &hash)
                    || crate::hooks::token_matches(&g.refresh_token_hash, &hash)
            })
            .map(|(cid, _)| cid.clone());
        if let Some(cid) = target {
            guard.store.grants.remove(&cid);
            self.persist_locked(&guard.store);
            return true;
        }
        false
    }

    pub fn revoke_client(&self, client_id: &str) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let removed_grant = guard.store.grants.remove(client_id).is_some();
        let removed_client = guard.store.clients.remove(client_id).is_some();
        if removed_grant || removed_client {
            self.persist_locked(&guard.store);
            return true;
        }
        false
    }

    pub fn revoke_all_clients(&self) -> usize {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let count = guard.store.grants.len();
        guard.store.grants.clear();
        guard.store.clients.clear();
        guard.auth_codes.clear();
        guard.pending_auths.clear();
        guard.pin = None;
        self.persist_locked(&guard.store);
        count
    }

    pub fn list_authorized_clients(&self) -> Vec<AuthorizedClientView> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<AuthorizedClientView> = guard
            .store
            .grants
            .values()
            .map(|g| AuthorizedClientView {
                client_id: g.client_id.clone(),
                client_name: g.client_name.clone(),
                scopes: g.scopes.to_vec(),
                created_at: g.created_at,
                last_used_at: g.last_used_at,
                access_expires_at: g.access_expires_at,
                address: g.address.clone(),
                goes_to: g.goes_to.clone(),
            })
            .collect();
        list.sort_by_key(|a| std::cmp::Reverse(a.created_at));
        list
    }
}

/// Whether TerminalX may put one more sign-in to the person now, counting it if so.
fn may_prompt(inner: &mut OAuthInner) -> bool {
    let now = Instant::now();
    while inner.prompted_at.front().is_some_and(|at| now.duration_since(*at) > PROMPT_WINDOW) {
        inner.prompted_at.pop_front();
    }
    let waiting = inner.pending_auths.values().filter(|p| p.prompt.as_ref().is_some_and(|prompt| prompt.answer.is_none())).count();
    if waiting >= MAX_WAITING_PROMPTS || inner.prompted_at.len() >= MAX_PROMPTS_PER_WINDOW {
        return false;
    }
    inner.prompted_at.push_back(now);
    true
}

fn waiting_prompt<'a>(inner: &'a OAuthInner, id: &str) -> Result<&'a SignInPrompt, OAuthError> {
    let now = now_epoch_secs();
    inner
        .pending_auths
        .values()
        .filter(|p| p.expires_at > now)
        .filter_map(|p| p.prompt.as_ref())
        .find(|prompt| prompt.id == id && prompt.answer.is_none())
        .ok_or_else(|| OAuthError::new("sign_in_gone", "This sign-in has run out or was already answered. Start it again from the app."))
}

/// A single-use code for an approved sign-in, as the address the browser goes to with it.
fn issue_code(inner: &mut OAuthInner, pending: PendingAuthorization, scopes: McpScopes, policy: ExternalMcpPolicy, now: i64) -> Result<String, OAuthError> {
    inner.auth_codes.retain(|_, c| c.expires_at > now);
    if inner.auth_codes.len() >= MAX_AUTH_CODES {
        return Err(OAuthError::new("temporarily_unavailable", "Too many pending authorization codes."));
    }
    let raw_code = format!("txmcp_code_{}", crate::hooks::mint_token());
    let goes_to = pending.goes_to();
    let redirect = build_redirect(&pending.redirect_uri, &[("code", &raw_code)], pending.state.as_deref());
    inner.auth_codes.insert(
        sha256_hex(&raw_code),
        AuthCode {
            client_id: pending.client_id,
            client_name: pending.client_name,
            redirect_uri: pending.redirect_uri,
            code_challenge: pending.code_challenge,
            scopes: scopes.clamp_to_policy(policy),
            expires_at: now + AUTH_CODE_TTL_SECS,
            goes_to,
        },
    );
    Ok(redirect)
}

fn refused_redirect(pending: &PendingAuthorization) -> String {
    build_redirect(
        &pending.redirect_uri,
        &[("error", "access_denied"), ("error_description", "User denied access")],
        pending.state.as_deref(),
    )
}

/// The address with `iss` (RFC 9207), which says which server answered.
pub fn with_issuer(redirect: &str, issuer: &str) -> String {
    build_redirect(redirect, &[("iss", issuer.trim_end_matches('/'))], None)
}

fn build_redirect(base: &str, params: &[(&str, &str)], state: Option<&str>) -> String {
    let Ok(mut parsed) = url::Url::parse(base) else {
        return base.to_string();
    };
    {
        let mut pairs = parsed.query_pairs_mut();
        for (k, v) in params {
            pairs.append_pair(k, v);
        }
        if let Some(st) = state {
            pairs.append_pair("state", st);
        }
    }
    parsed.to_string()
}

/// Escape untrusted text for safe HTML interpolation in the consent screen.
pub fn html_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            _ => out.push(ch),
        }
    }
    out
}

const PAGE_STYLE: &str = r#"
  :root { color-scheme: light dark; --ground: #f6f6f7; --card: #ffffff; --line: #e3e3e6; --text: #1b1b1f; --quiet: #66666e; --field: #ffffff; --solid: #1b1b1f; --on-solid: #ffffff; --bad: #b42318; }
  @media (prefers-color-scheme: dark) { :root { --ground: #101012; --card: #19191c; --line: #2c2c31; --text: #f2f2f4; --quiet: #a0a0a9; --field: #101012; --solid: #f2f2f4; --on-solid: #19191c; --bad: #ff8a7a; } }
  body { font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--ground); color: var(--text); margin: 0; min-height: 100vh; box-sizing: border-box; padding: 32px 16px; display: flex; align-items: center; justify-content: center; }
  main { max-width: 420px; width: 100%; background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 28px; box-sizing: border-box; }
  h1 { font-size: 20px; line-height: 1.3; margin: 0 0 8px; overflow-wrap: anywhere; }
  p { margin: 0 0 12px; color: var(--quiet); overflow-wrap: anywhere; }
  p strong, label { color: var(--text); }
  .number { font-size: 72px; line-height: 1; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: 0.02em; text-align: center; margin: 28px 0; color: var(--text); }
  .small { font-size: 13px; }
  fieldset { border: 0; margin: 20px 0; padding: 0; display: grid; gap: 10px; }
  fieldset label { display: flex; gap: 10px; align-items: baseline; }
  .code { display: block; font-weight: 600; margin-bottom: 6px; }
  input[type="text"] { width: 100%; box-sizing: border-box; font: 24px/1.4 ui-monospace, SFMono-Regular, monospace; letter-spacing: 0.25em; text-align: center; padding: 8px; border-radius: 10px; border: 1px solid var(--line); background: var(--field); color: var(--text); }
  .err { color: var(--bad); }
  .actions { display: flex; gap: 10px; margin-top: 20px; }
  button, .button { flex: 1; font: inherit; font-weight: 600; padding: 10px 14px; border-radius: 10px; cursor: pointer; border: 1px solid var(--line); background: transparent; color: var(--text); text-align: center; text-decoration: none; }
  .solid { background: var(--solid); border-color: var(--solid); color: var(--on-solid); }
  a { color: inherit; }
"#;

/// A whole page of the sign-in, with no script in it. `refresh`: seconds, then the address the browser goes to by itself.
fn page(title: &str, refresh: Option<(u32, &str)>, body: &str) -> String {
    let refresh = refresh.map(|(seconds, to)| format!(r#"<meta http-equiv="refresh" content="{seconds};url={}" />"#, html_escape(to))).unwrap_or_default();
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="referrer" content="no-referrer" />
{refresh}
<title>{}</title>
<style>{PAGE_STYLE}</style>
</head>
<body><main>{body}</main></body>
</html>"#,
        html_escape(title)
    )
}

/// The page a sign-in shows while TerminalX asks about it: the number to press there. It asks this server how things
/// stand by itself, and stays as it is until there is an answer. `again` is the pause before it asks.
pub fn render_waiting_html(pending: &PendingAuthorization, number: u8, again: u32) -> String {
    let name = html_escape(&pending.client_name);
    let nonce = html_escape(&pending.csrf_nonce);
    let goes_to = html_escape(&pending.goes_to().sentence());
    page(
        &format!("Let {} use TerminalX?", pending.client_name),
        Some((again, &format!("/oauth/authorize/wait?request={}", pending.csrf_nonce))),
        &format!(
            r#"<h1>Let {name} use TerminalX?</h1>
<p>Open TerminalX on your computer. It asks about this sign-in: press this number there.</p>
<div class="number" data-number="{number}">{number}</div>
<p class="small">{goes_to} “{name}” is the name the app gave itself. If you did not start this, close the page.</p>
<p class="small"><a href="/oauth/authorize/code?request={nonce}">Use a one-time code instead</a></p>"#
        ),
    )
}

/// The page after an approval that goes back to an app through its own link scheme. A browser may hold such a link
/// back until it is pressed, so there is something to press.
pub fn render_back_to_app_html(client_name: &str, redirect: &str) -> String {
    let name = html_escape(client_name);
    page(
        &format!("Back to {client_name}"),
        Some((0, redirect)),
        &format!(r#"<h1>Back to {name}</h1><p>Your answer is in. If {name} does not open by itself, press the button.</p><div class="actions"><a class="button solid" href="{}">Open {name}</a></div>"#, html_escape(redirect)),
    )
}

/// The page of a sign-in that ran out, or that nobody knows.
pub fn render_gone_html() -> String {
    page("This sign-in has run out", None, "<h1>This sign-in has run out</h1><p>Go back to the app and connect it to TerminalX again. The page has to stay in the browser it was opened in, with cookies allowed.</p>")
}

/// The page that asks for the one-time code, where TerminalX does not ask by itself.
pub fn render_consent_html(
    pending: &PendingAuthorization,
    policy: ExternalMcpPolicy,
    error_banner: Option<&str>,
) -> String {
    let name = html_escape(&pending.client_name);
    let nonce = html_escape(&pending.csrf_nonce);
    let goes_to = html_escape(&pending.goes_to().sentence());
    let error_html = error_banner
        .map(|e| format!(r#"<p class="err" role="alert">{}</p>"#, html_escape(e)))
        .unwrap_or_default();
    // Only what this server allows at all is offered; the rest would be a choice that does nothing.
    let choice = |offered: bool, asked: bool, field: &str, words: &str| {
        if !offered {
            return String::new();
        }
        let checked = if asked { " checked" } else { "" };
        format!(r#"<label><input type="checkbox" name="{field}" value="1"{checked}/> <span>{words}</span></label>"#)
    };
    let choices = [
        choice(!policy.read_only, pending.requested_scopes.write, "scope_write", "Start sessions, send messages and change things"),
        choice(policy.allow_paired_machines, pending.requested_scopes.machines, "scope_machines", "Your other computers too"),
        choice(policy.allow_cloud, pending.requested_scopes.cloud, "scope_cloud", "Your cloud VMs too"),
    ]
    .concat();
    let choices = if choices.is_empty() { String::new() } else { format!("<fieldset><legend class=\"small\">Also let it</legend>{choices}</fieldset>") };
    page(
        &format!("Let {} use TerminalX?", pending.client_name),
        None,
        &format!(
            r#"<h1>Let {name} use TerminalX?</h1>
<p>It can see your projects, sessions, changes and terminals on this computer.</p>
<p class="small">{goes_to} “{name}” is the name the app gave itself.</p>
{error_html}
<form method="POST" action="/oauth/authorize">
<input type="hidden" name="csrf_nonce" value="{nonce}" />
{choices}
<label class="code" for="pin">One-time code</label>
<input id="pin" name="pin" type="text" inputmode="numeric" maxlength="12" autocomplete="one-time-code" placeholder="000 000" />
<p class="small" style="margin-top:8px">In TerminalX: Settings → MCP servers → Address, codes and log → Make a code.</p>
<div class="actions">
<button type="submit" name="decision" value="deny" formnovalidate>Refuse</button>
<button class="solid" type="submit" name="decision" value="approve">Allow</button>
</div>
</form>"#
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const ADDRESS: &str = "https://quiet-river.trycloudflare.com";
    const VERIFIER: &str = "a-very-long-pkce-code-verifier-with-43-plus-characters-12345";

    fn browser(name: &str) -> OpenedBy {
        OpenedBy { browser: name.into(), outside: true }
    }

    /// A server whose sign-ins ask in TerminalX, and how often it said there is something new to show.
    fn asking() -> (McpOAuthState, Arc<AtomicUsize>) {
        let oauth = McpOAuthState::in_memory();
        let told = Arc::new(AtomicUsize::new(0));
        let count = told.clone();
        oauth.ask_in_app(Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
        }));
        (oauth, told)
    }

    fn sign_in(oauth: &McpOAuthState, name: &str, redirect: &str, policy: ExternalMcpPolicy) -> PendingAuthorization {
        let client = oauth.register_client(Some(name), vec![redirect.into()]).unwrap();
        let challenge = pkce_s256_challenge(VERIFIER);
        oauth.begin_authorize(&client.client_id, redirect, "code", &challenge, "S256", Some("mcp:read mcp:write"), Some("st".into()), policy, &browser("a")).unwrap()
    }

    fn query(address: &str, key: &str) -> Option<String> {
        url::Url::parse(address).unwrap().query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.to_string())
    }

    #[test]
    fn pressing_the_number_on_the_page_lets_the_app_in() {
        let (oauth, told) = asking();
        let policy = ExternalMcpPolicy::cli_full(false, false, false);
        let redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
        let pending = sign_in(&oauth, "ChatGPT", redirect, policy);
        let number = pending.prompt.as_ref().unwrap().number();
        assert_eq!(told.load(Ordering::SeqCst), 1);

        let asked = oauth.sign_in_requests();
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0].client_name, "ChatGPT");
        assert_eq!(asked[0].goes_to, GoesTo::Website("chatgpt.com".into()));
        assert_eq!(asked[0].numbers.len(), 3);
        assert!(asked[0].numbers.contains(&number));
        assert_ne!(asked[0].id, pending.csrf_nonce, "the window must not learn the page's own secret");
        assert_eq!(oauth.sign_in_progress(&pending.csrf_nonce, policy).unwrap(), SignInProgress::Waiting);

        oauth.check_sign_in_number(&asked[0].id, number).unwrap();
        oauth.answer_sign_in(&asked[0].id, Some(McpScopes { read: true, write: true, machines: true, cloud: true })).unwrap();
        assert!(oauth.sign_in_requests().is_empty());

        let SignInProgress::Answered(back) = oauth.sign_in_progress(&pending.csrf_nonce, policy).unwrap() else { panic!("not answered") };
        assert_eq!(query(&back, "state").as_deref(), Some("st"));
        let code = query(&back, "code").unwrap();
        assert_eq!(oauth.sign_in_progress(&pending.csrf_nonce, policy).unwrap(), SignInProgress::Gone, "an answer is handed out once");

        oauth.exchange_code(&code, &pending.client_id, redirect, VERIFIER, policy, ADDRESS).unwrap();
        let clients = oauth.list_authorized_clients();
        assert_eq!(clients[0].address.as_deref(), Some(ADDRESS));
        assert_eq!(clients[0].goes_to, Some(GoesTo::Website("chatgpt.com".into())));
        assert_eq!(clients[0].scopes, ["mcp:read", "mcp:write"], "an answer never gives more than the server allows");
    }

    #[test]
    fn a_wrong_number_refuses_the_sign_in_for_good() {
        let (oauth, _) = asking();
        let policy = ExternalMcpPolicy::cli_full(false, false, false);
        let pending = sign_in(&oauth, "ChatGPT", "https://chatgpt.com/cb", policy);
        let right = pending.prompt.as_ref().unwrap().number();
        let asked = oauth.sign_in_requests().remove(0);
        let wrong = *asked.numbers.iter().find(|n| **n != right).unwrap();
        assert_eq!(oauth.check_sign_in_number(&asked.id, wrong).unwrap_err().code, "wrong_number");
        assert_eq!(oauth.check_sign_in_number(&asked.id, right).unwrap_err().code, "sign_in_gone", "no second guess");
        let SignInProgress::Answered(back) = oauth.sign_in_progress(&pending.csrf_nonce, policy).unwrap() else { panic!("not answered") };
        assert_eq!(query(&back, "error").as_deref(), Some("access_denied"));
        assert!(query(&back, "code").is_none());
    }

    #[test]
    fn a_reloaded_page_keeps_its_number_and_a_flood_of_sign_ins_falls_back_to_the_code() {
        let (oauth, _) = asking();
        let policy = ExternalMcpPolicy::safe_default();
        let first = sign_in(&oauth, "ChatGPT", "https://chatgpt.com/cb", policy);
        let challenge = pkce_s256_challenge(VERIFIER);
        let again = oauth.begin_authorize(&first.client_id, "https://chatgpt.com/cb", "code", &challenge, "S256", None, Some("st".into()), policy, &browser("a")).unwrap();
        assert_eq!(again.csrf_nonce, first.csrf_nonce);
        assert_eq!(oauth.sign_in_requests().len(), 1);

        let asked = (0..10).filter(|i| sign_in(&oauth, &format!("App {i}"), "https://example.com/cb", policy).prompt.is_some()).count();
        assert_eq!(asked, MAX_WAITING_PROMPTS - 1);
        assert_eq!(oauth.sign_in_requests().len(), MAX_WAITING_PROMPTS);
        for request in oauth.sign_in_requests() {
            oauth.answer_sign_in(&request.id, None).unwrap();
        }
        let later = (0..20)
            .filter(|i| {
                let asks = sign_in(&oauth, &format!("Late {i}"), "https://example.com/cb", policy).prompt.is_some();
                oauth.sign_in_requests().iter().for_each(|r| oauth.answer_sign_in(&r.id, None).unwrap());
                asks
            })
            .count();
        assert_eq!(later, MAX_PROMPTS_PER_WINDOW - MAX_WAITING_PROMPTS, "answering quickly does not buy more questions");
    }

    #[test]
    fn a_person_can_use_the_code_after_all_and_a_server_without_a_window_always_does() {
        let policy = ExternalMcpPolicy::safe_default();
        assert!(sign_in(&McpOAuthState::in_memory(), "ChatGPT", "https://chatgpt.com/cb", policy).prompt.is_none());

        let (oauth, _) = asking();
        let pending = sign_in(&oauth, "ChatGPT", "https://chatgpt.com/cb", policy);
        assert!(oauth.use_code_instead(&pending.csrf_nonce).unwrap().prompt.is_none());
        assert!(oauth.sign_in_requests().is_empty());
        let pin = oauth.generate_consent_pin().pin;
        assert!(oauth.complete_authorize(&pending.csrf_nonce, &pin, true, McpScopes::read_only(), policy).unwrap().contains("code="));
    }

    #[test]
    fn connecting_again_at_a_new_address_replaces_the_dead_connection_only() {
        let (oauth, _) = asking();
        let policy = ExternalMcpPolicy::safe_default();
        let connect = |name: &str, redirect: &str, address: &str| {
            let pending = sign_in(&oauth, name, redirect, policy);
            let asked = oauth.sign_in_requests().remove(0);
            oauth.answer_sign_in(&asked.id, Some(McpScopes::read_only())).unwrap();
            let SignInProgress::Answered(back) = oauth.sign_in_progress(&pending.csrf_nonce, policy).unwrap() else { panic!("not answered") };
            oauth.exchange_code(&query(&back, "code").unwrap(), &pending.client_id, redirect, VERIFIER, policy, address).unwrap();
        };
        connect("ChatGPT", "https://chatgpt.com/cb", "https://old.example.com");
        connect("Claude", "https://claude.ai/cb", "https://old.example.com");
        connect("ChatGPT", "https://chatgpt.com/cb", "https://new.example.com");
        let mut left: Vec<_> = oauth.list_authorized_clients().into_iter().map(|c| (c.client_name, c.address.unwrap())).collect();
        left.sort();
        assert_eq!(left, [("ChatGPT".to_string(), "https://new.example.com".to_string()), ("Claude".into(), "https://old.example.com".into())]);
    }

    #[test]
    fn the_same_link_in_another_browser_is_another_sign_in() {
        let (oauth, _) = asking();
        let policy = ExternalMcpPolicy::safe_default();
        let theirs = sign_in(&oauth, "ChatGPT", "https://chatgpt.com/cb", policy);
        let challenge = pkce_s256_challenge(VERIFIER);
        let mine = oauth.begin_authorize(&theirs.client_id, "https://chatgpt.com/cb", "code", &challenge, "S256", None, Some("st".into()), policy, &browser("b")).unwrap();
        assert_ne!(mine.csrf_nonce, theirs.csrf_nonce);
        assert_eq!(oauth.sign_in_requests().len(), 2, "the first one is still asked about, by itself");
        assert!(oauth.pending_in_browser(&theirs.csrf_nonce, "a").is_some());
        assert!(oauth.pending_in_browser(&theirs.csrf_nonce, "b").is_none());
        // Letting mine in says nothing about theirs.
        let request = oauth.sign_in_requests().into_iter().find(|request| request.numbers == mine.prompt.as_ref().unwrap().shown()).unwrap();
        oauth.answer_sign_in(&request.id, Some(McpScopes::read_only())).unwrap();
        assert_eq!(oauth.sign_in_progress(&theirs.csrf_nonce, policy).unwrap(), SignInProgress::Waiting);
    }

    #[test]
    fn letting_one_app_do_more_changes_nothing_for_the_others() {
        let (oauth, _) = asking();
        let open = ExternalMcpPolicy::cli_full(false, true, true);
        let pending = sign_in(&oauth, "ChatGPT", "https://chatgpt.com/cb", open);
        oauth.answer_sign_in(&oauth.sign_in_requests()[0].id, Some(McpScopes::all())).unwrap();
        let SignInProgress::Answered(back) = oauth.sign_in_progress(&pending.csrf_nonce, open).unwrap() else { panic!("not answered") };
        let tokens = oauth.exchange_code(&query(&back, "code").unwrap(), &pending.client_id, "https://chatgpt.com/cb", VERIFIER, open, ADDRESS).unwrap();
        assert_eq!(oauth.token_access(), McpScopes::all(), "the token follows the settings until then");

        oauth.keep_others_at(ExternalMcpPolicy::safe_default());
        assert_eq!(oauth.verify_access_token(&tokens.access_token).unwrap().scopes, McpScopes::read_only());
        assert_eq!(oauth.token_access(), McpScopes::read_only());
        oauth.keep_others_at(open);
        assert_eq!(oauth.token_access(), McpScopes::read_only(), "a second app gives the token nothing either");
        oauth.token_follows_settings();
        assert_eq!(oauth.token_access(), McpScopes::all());
    }

    #[test]
    fn a_loopback_sign_in_from_the_internet_is_not_this_computer() {
        assert_eq!(GoesTo::of("http://127.0.0.1:5000/cb", false), GoesTo::ThisComputer);
        assert_eq!(GoesTo::of("http://127.0.0.1:5000/cb", true), GoesTo::AnotherComputer);
        assert_eq!(serde_json::to_value(GoesTo::AnotherComputer).unwrap(), json!({ "kind": "anotherComputer" }));
    }

    #[test]
    fn the_numbers_differ_and_have_two_digits() {
        for _ in 0..500 {
            let [a, b, c] = mint_match_numbers();
            assert!(a != b && b != c && a != c);
            assert!([a, b, c].iter().all(|n| (10..100).contains(n)));
        }
    }

    #[test]
    fn a_name_an_app_gives_itself_cannot_write_into_the_page() {
        let (oauth, _) = asking();
        let policy = ExternalMcpPolicy::safe_default();
        let pending = sign_in(&oauth, "<b>\"x\"</b>", "https://chatgpt.com/cb", policy);
        let waiting = render_waiting_html(&pending, 42, 1);
        assert!(!waiting.contains("<b>") && waiting.contains("&lt;b&gt;"));
        assert!(!render_back_to_app_html("<b>x</b>", "cursor://cb?code=1&state=\"><script>").contains("<script>"));
        assert!(!render_consent_html(&pending, policy, None).contains("<b>"));
    }

    #[test]
    fn oauth_pkce_flow_with_consent_pin_and_refresh_reuse_revocation() {
        let oauth = McpOAuthState::in_memory();
        let policy = ExternalMcpPolicy::cli_full(false, false, false);

        // Register client (rejects non-loopback http redirect URI).
        assert!(oauth.register_client(Some("Bad"), vec!["http://evil.example/cb".into()]).is_err());
        let client = oauth
            .register_client(Some("ChatGPT"), vec!["https://chatgpt.com/connector_platform_oauth_redirect".into()])
            .unwrap();

        let verifier = "a-very-long-pkce-code-verifier-with-43-plus-characters-12345";
        let challenge = pkce_s256_challenge(verifier);

        // Rejects `plain` PKCE method.
        assert!(oauth
            .begin_authorize(
                &client.client_id,
                &client.redirect_uris[0],
                "code",
                &challenge,
                "plain",
                Some("mcp:read mcp:write mcp:machines"),
                Some("st-1".into()),
                policy,
                &browser("a"),
            )
            .is_err());

        // Valid authorize request clamps requested scopes to server policy (`mcp:machines` stripped).
        let pending = oauth
            .begin_authorize(
                &client.client_id,
                &client.redirect_uris[0],
                "code",
                &challenge,
                "S256",
                Some("mcp:read mcp:write mcp:machines"),
                Some("st-1".into()),
                policy,
                &browser("a"),
            )
            .unwrap();
        assert!(pending.requested_scopes.write);
        assert!(!pending.requested_scopes.machines);

        // Without generating a PIN, approval fails.
        assert!(oauth
            .complete_authorize(&pending.csrf_nonce, "123456", true, pending.requested_scopes, policy)
            .is_err());

        // Generate PIN; wrong PIN fails, right PIN succeeds and is single-use.
        let pin_view = oauth.generate_consent_pin();
        let wrong = if pin_view.pin == "000000" { "111111" } else { "000000" };
        assert!(oauth
            .complete_authorize(&pending.csrf_nonce, wrong, true, pending.requested_scopes, policy)
            .is_err());

        let redirect_url = oauth
            .complete_authorize(&pending.csrf_nonce, &pin_view.pin, true, pending.requested_scopes, policy)
            .unwrap();
        assert!(oauth.active_consent_pin().is_none(), "PIN must be consumed after approval");

        let parsed = url::Url::parse(&redirect_url).unwrap();
        let code = parsed.query_pairs().find(|(k, _)| k == "code").unwrap().1.to_string();
        assert_eq!(parsed.query_pairs().find(|(k, _)| k == "state").unwrap().1, "st-1");

        // Exchange code with valid PKCE verifier.
        let issued = oauth
            .exchange_code(&code, &client.client_id, &client.redirect_uris[0], verifier, policy, ADDRESS)
            .unwrap();
        assert!(issued.access_token.starts_with("txmcp_at_"));
        assert!(issued.refresh_token.starts_with("txmcp_rt_"));

        // Replaying the same authorization code fails.
        assert!(oauth
            .exchange_code(&code, &client.client_id, &client.redirect_uris[0], verifier, policy, ADDRESS)
            .is_err());

        // Access token verifies with granted scopes.
        let verified = oauth.verify_access_token(&issued.access_token).unwrap();
        assert_eq!(verified.client_name, "ChatGPT");
        assert!(verified.scopes.write);
        assert!(!verified.scopes.machines);

        // Refresh rotates tokens.
        let rotated = oauth
            .refresh_token(&issued.refresh_token, Some(&client.client_id), policy)
            .unwrap();
        assert_ne!(rotated.access_token, issued.access_token);
        assert_ne!(rotated.refresh_token, issued.refresh_token);
        assert!(oauth.verify_access_token(&rotated.access_token).is_some());

        // Reusing the OLD refresh token revokes the entire client grant!
        assert!(oauth
            .refresh_token(&issued.refresh_token, Some(&client.client_id), policy)
            .is_err());
        assert!(oauth.verify_access_token(&rotated.access_token).is_none());
        assert!(oauth.list_authorized_clients().is_empty());
    }

    #[test]
    fn consent_pin_invalidates_after_five_wrong_attempts() {
        let oauth = McpOAuthState::in_memory();
        let policy = ExternalMcpPolicy::safe_default();
        let client = oauth
            .register_client(Some("Test"), vec!["http://127.0.0.1:9999/cb".into()])
            .unwrap();
        let challenge = pkce_s256_challenge("verifier-with-more-than-43-characters-abcdef123456");
        let pending = oauth
            .begin_authorize(&client.client_id, &client.redirect_uris[0], "code", &challenge, "S256", None, None, policy, &browser("a"))
            .unwrap();
        let pin = oauth.generate_consent_pin();
        let wrong = if pin.pin == "000000" { "111111" } else { "000000" };
        for _ in 0..PIN_MAX_ATTEMPTS {
            assert!(oauth.complete_authorize(&pending.csrf_nonce, wrong, true, McpScopes::read_only(), policy).is_err());
        }
        assert!(oauth.active_consent_pin().is_none(), "PIN must be invalidated after 5 failed attempts");
        assert!(oauth.complete_authorize(&pending.csrf_nonce, &pin.pin, true, McpScopes::read_only(), policy).is_err());
    }

    #[test]
    fn redirect_uri_allows_cursor_native_scheme_and_spaced_pin_and_evicts_oldest_pending() {
        assert!(validate_redirect_uri("cursor://anysphere.cursor-mcp/oauth/callback").is_ok());
        assert!(validate_redirect_uri("vscode://terminalx.mcp/callback").is_ok());
        assert!(validate_redirect_uri("javascript://alert(1)").is_err());
        assert!(validate_redirect_uri("file:///etc/passwd").is_err());
        assert!(validate_redirect_uri("http://evil.example.com/cb").is_err());

        let csp = consent_csp_for_redirect("https://chatgpt.com/connector_platform_oauth_redirect");
        assert!(csp.contains("form-action 'self' https://chatgpt.com;"));
        let cursor_csp = consent_csp_for_redirect("cursor://anysphere.cursor-mcp/oauth/callback");
        assert!(cursor_csp.contains("form-action 'self' cursor:;"));

        let oauth = McpOAuthState::in_memory();
        let policy = ExternalMcpPolicy::safe_default();
        let client = oauth
            .register_client(
                Some("Cursor"),
                vec!["cursor://anysphere.cursor-mcp/oauth/callback".into()],
            )
            .unwrap();
        let challenge = pkce_s256_challenge("verifier-with-more-than-43-characters-abcdef123456");
        // Fill past MAX_PENDING_AUTHS: oldest pending entry is evicted so legitimate consent never deadlocks.
        let mut last_nonce = String::new();
        for _ in 0..(MAX_PENDING_AUTHS + 5) {
            let p = oauth
                .begin_authorize(
                    &client.client_id,
                    &client.redirect_uris[0],
                    "code",
                    &challenge,
                    "S256",
                    None,
                    None,
                    policy,
                    &browser("a"),
                )
                .unwrap();
            last_nonce = p.csrf_nonce;
        }
        // Formatted PIN with a space ("123 456") succeeds.
        let pin = oauth.generate_consent_pin().pin;
        let spaced = format!("{} {}", &pin[..3], &pin[3..]);
        let redir = oauth
            .complete_authorize(&last_nonce, &spaced, true, McpScopes::read_only(), policy)
            .unwrap();
        assert!(redir.starts_with("cursor://anysphere.cursor-mcp/oauth/callback?code="));
    }
}
