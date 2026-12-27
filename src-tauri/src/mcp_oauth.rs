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
//! Persistence:
//! Only SHA-256 digests of access and refresh tokens are persisted (atomically
//! with `0o600` permissions via `store::write_atomic`). Raw OAuth tokens are
//! never written to disk.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::Mutex;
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
const REFRESH_TOKEN_TTL_SECS: i64 = 7 * 24 * 3600; // 7 days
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
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedOAuthStore {
    clients: HashMap<String, RegisteredClient>,
    grants: HashMap<String, StoredGrant>,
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
}

#[derive(Debug, Clone)]
struct AuthCode {
    client_id: String,
    client_name: String,
    redirect_uri: String,
    code_challenge: String,
    scopes: McpScopes,
    expires_at: i64,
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
}

/// Thread-safe OAuth 2.1 state machine shared between the HTTP server and Desktop UI.
pub struct McpOAuthState {
    persist_path: Option<PathBuf>,
    inner: Mutex<OAuthInner>,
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
            }),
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
            }),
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
        guard.pending_auths.retain(|_, p| p.expires_at > now);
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
        let pending = PendingAuthorization {
            csrf_nonce: csrf_nonce.clone(),
            client_id: client.client_id,
            client_name: client.client_name,
            redirect_uri: redirect_uri.to_string(),
            state,
            code_challenge: code_challenge.to_string(),
            requested_scopes,
            expires_at: now + PENDING_AUTH_TTL_SECS,
        };
        guard.pending_auths.insert(csrf_nonce, pending.clone());
        Ok(pending)
    }

    /// Look up an active pending authorization by CSRF nonce (used to re-render
    /// the HTML consent page with an inline error banner on a mistyped PIN).
    pub fn pending_authorization(&self, csrf_nonce: &str) -> Option<PendingAuthorization> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = now_epoch_secs();
        guard.pending_auths.retain(|_, p| p.expires_at > now);
        guard.pending_auths.get(csrf_nonce).cloned()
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
            return Ok(build_redirect(
                &pending.redirect_uri,
                &[("error", "access_denied"), ("error_description", "User denied access")],
                pending.state.as_deref(),
            ));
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
                "Invalid or expired 6-digit TerminalX Consent PIN. Generate a fresh PIN in TerminalX Settings → MCP servers → Let other apps use TerminalX.",
            ));
        }

        // Consume both the PIN and pending auth record (single-use!).
        guard.pin = None;
        guard.pending_auths.remove(csrf_nonce);

        guard.auth_codes.retain(|_, c| c.expires_at > now);
        if guard.auth_codes.len() >= MAX_AUTH_CODES {
            return Err(OAuthError::new("temporarily_unavailable", "Too many pending authorization codes."));
        }

        let granted_scopes = chosen_scopes.clamp_to_policy(policy);
        let raw_code = format!("txmcp_code_{}", crate::hooks::mint_token());
        let code_hash = sha256_hex(&raw_code);
        guard.auth_codes.insert(
            code_hash,
            AuthCode {
                client_id: pending.client_id,
                client_name: pending.client_name,
                redirect_uri: pending.redirect_uri.clone(),
                code_challenge: pending.code_challenge,
                scopes: granted_scopes,
                expires_at: now + AUTH_CODE_TTL_SECS,
            },
        );

        Ok(build_redirect(
            &pending.redirect_uri,
            &[("code", &raw_code)],
            pending.state.as_deref(),
        ))
    }

    /// Exchange a single-use PKCE authorization code for access + refresh tokens.
    pub fn exchange_code(
        &self,
        code: &str,
        client_id: &str,
        redirect_uri: &str,
        code_verifier: &str,
        policy: ExternalMcpPolicy,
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
        };
        guard.store.grants.insert(entry.client_id, grant);
        self.persist_locked(&guard.store);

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
            })
            .collect();
        list.sort_by_key(|a| std::cmp::Reverse(a.created_at));
        list
    }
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

/// Render the self-contained HTML OAuth consent page requiring the local 6-digit PIN.
pub fn render_consent_html(
    pending: &PendingAuthorization,
    policy: ExternalMcpPolicy,
    error_banner: Option<&str>,
) -> String {
    let client_name = html_escape(&pending.client_name);
    let redirect = html_escape(&pending.redirect_uri);
    let nonce = html_escape(&pending.csrf_nonce);
    let error_html = error_banner
        .map(|e| format!(r#"<div class="err">{}</div>"#, html_escape(e)))
        .unwrap_or_default();

    let write_box = if !policy.read_only {
        let checked = if pending.requested_scopes.write { "checked" } else { "" };
        format!(
            r#"<label class="scope"><input type="checkbox" name="scope_write" value="1" {checked}/> <strong>mcp:write</strong> — Create &amp; prompt local sessions, manage local worktrees &amp; issues</label>"#
        )
    } else {
        r#"<div class="scope muted"><strong>mcp:write</strong> — Disabled (server is in Read-Only mode)</div>"#.into()
    };

    let machines_box = if policy.allow_paired_machines {
        let checked = if pending.requested_scopes.machines { "checked" } else { "" };
        format!(
            r#"<label class="scope warn"><input type="checkbox" name="scope_machines" value="1" {checked}/> <strong>mcp:machines</strong> — Access other paired machines (cross-machine)</label>"#
        )
    } else {
        r#"<div class="scope muted"><strong>mcp:machines</strong> — Blocked (paired machines are off in Settings)</div>"#.into()
    };

    let cloud_box = if policy.allow_cloud {
        let checked = if pending.requested_scopes.cloud { "checked" } else { "" };
        format!(
            r#"<label class="scope"><input type="checkbox" name="scope_cloud" value="1" {checked}/> <strong>mcp:cloud</strong> — Access TerminalX Cloud workspaces</label>"#
        )
    } else {
        r#"<div class="scope muted"><strong>mcp:cloud</strong> — Blocked (Cloud workspaces are off in Settings)</div>"#.into()
    };

    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Authorize {client_name} — TerminalX MCP</title>
<style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #0f1115; color: #f3f4f6; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }}
  .card {{ max-width: 460px; width: 100%; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-sizing: border-box; }}
  h1 {{ font-size: 18px; margin: 0 0 8px; }}
  p {{ font-size: 13px; color: #a1a8b8; line-height: 1.5; margin: 0 0 14px; }}
  .meta {{ font-size: 12px; color: #8c95a6; background: #111319; border: 1px solid #262b35; border-radius: 8px; padding: 10px 12px; margin-bottom: 16px; word-break: break-all; }}
  .scopes {{ display: flex; flex-direction: column; gap: 8px; margin-bottom: 18px; }}
  .scope {{ font-size: 13px; display: block; background: #12151c; border: 1px solid #262b35; border-radius: 8px; padding: 10px 12px; }}
  .scope.muted {{ color: #6b7280; }}
  .scope.warn {{ border-color: #7c4a1d; background: #1f170f; }}
  .pin-label {{ display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }}
  input[type="text"] {{ width: 100%; box-sizing: border-box; font-size: 22px; letter-spacing: 0.35em; text-align: center; padding: 10px; border-radius: 8px; border: 1px solid #3b4252; background: #0f1115; color: #fff; font-family: ui-monospace, SFMono-Regular, monospace; }}
  .err {{ background: #3b171b; border: 1px solid #8a2b36; color: #fecdd3; border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 14px; }}
  .actions {{ display: flex; gap: 10px; margin-top: 18px; }}
  button {{ flex: 1; padding: 10px 14px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; border: 1px solid transparent; }}
  button.primary {{ background: #e7806d; color: #111; }}
  button.secondary {{ background: transparent; border-color: #3b4252; color: #d1d5db; }}
</style>
</head>
<body>
  <div class="card">
    <h1>Authorize {client_name}</h1>
    <p>An external agent is requesting MCP access to TerminalX on this computer. Enter the 6-digit Consent PIN from <strong>TerminalX → Settings → MCP servers → Let other apps use TerminalX</strong> to approve.</p>
    <div class="meta"><strong>Redirect URI:</strong> {redirect}</div>
    {error_html}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf_nonce" value="{nonce}" />
      <div class="scopes">
        <div class="scope"><strong>mcp:read</strong> — Inspect local projects, sessions, transcripts &amp; status (always included)</div>
        {write_box}
        {machines_box}
        {cloud_box}
      </div>
      <label class="pin-label" for="pin">6-Digit TerminalX Consent PIN</label>
      <input id="pin" name="pin" type="text" inputmode="numeric" maxlength="12" autocomplete="one-time-code" placeholder="000 000" />
      <div class="actions">
        <button class="secondary" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
        <button class="primary" type="submit" name="decision" value="approve">Approve</button>
      </div>
    </form>
  </div>
</body>
</html>"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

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
            .exchange_code(&code, &client.client_id, &client.redirect_uris[0], verifier, policy)
            .unwrap();
        assert!(issued.access_token.starts_with("txmcp_at_"));
        assert!(issued.refresh_token.starts_with("txmcp_rt_"));

        // Replaying the same authorization code fails.
        assert!(oauth
            .exchange_code(&code, &client.client_id, &client.redirect_uris[0], verifier, policy)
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
            .begin_authorize(&client.client_id, &client.redirect_uris[0], "code", &challenge, "S256", None, None, policy)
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
