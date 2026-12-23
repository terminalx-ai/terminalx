//! `auth-relay/1`: Zero-terminal subscription auth for paired SSH machines over
//! the existing E2EE `WorkspaceRpc` channel.
//!
//! Two complementary paths:
//!
//! - **Path A — One-shot state-swapped OAuth callback relay:**
//!   The remote `terminalx-serve` starts a headless CLI sign-in (`claude`,
//!   `codex`, `antigravity`, `gemini`, `opencode`, `copilot`, `kimi`) with a
//!   copy-only `$BROWSER` capture interceptor, parses the authorize URL +
//!   loopback callback path + remote `state`, and returns them over E2EE RPC
//!   without ever exposing remote localhost ports.
//!   The primary desktop binds a one-shot loopback callback listener on
//!   `127.0.0.1:0` with a fresh desktop-owned CSRF `state`, opens the local
//!   browser with the swapped state, verifies exact callback path, constant-time
//!   desktop `state`, issuer allowlist, single-use, and TTL, restores the
//!   original remote `state`, and relays ONLY the validated authorization
//!   callback over E2EE RPC back to remote `terminalx-serve`, which forwards it
//!   solely to its own local loopback callback listener.
//!
//! - **Path B — Opt-in ephemeral access-token grant lending:**
//!   The primary desktop seals a short-lived access-token grant to the remote
//!   runtime's X25519 grant public key using `cloud_grants` (`X25519-HKDF-SHA256
//!   / A256GCM-KW / A256GCM` + AAD). The remote side enforces header binding,
//!   TTL bounds, strict monotonic anti-rollback epoch, strict refresh-token
//!   stripping/rejection (never writing refresh tokens to remote disk),
//!   zeroized in-memory storage, and `0700` tmpfs-only (`/dev/shm` or
//!   `$XDG_RUNTIME_DIR`) file placement (`0600` atomic `O_NOFOLLOW`).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, ensure, Context, Result};
use base64::{engine::general_purpose, Engine as _};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use subtle::ConstantTimeEq;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use super::protocol::RpcError;
use crate::cloud_grants::{self, GrantHeader, SealedGrant};

/// Default TTL for an in-flight OAuth callback relay attempt (5 minutes).
pub const DEFAULT_RELAY_TTL: Duration = Duration::from_secs(5 * 60);
/// Hard upper bound for any OAuth callback relay attempt (15 minutes).
pub const MAX_RELAY_TTL: Duration = Duration::from_secs(15 * 60);
/// Default short-lived TTL for an opt-in lent ephemeral access-token grant (15 minutes).
pub const DEFAULT_LENT_GRANT_TTL_SECS: u64 = 15 * 60;
/// Hard upper bound for any lent ephemeral access-token grant (60 minutes).
pub const MAX_LENT_GRANT_TTL_SECS: u64 = 60 * 60;
/// Maximum HTTP request bytes accepted by the one-shot loopback callback listener.
const MAX_LOOPBACK_HTTP_BYTES: usize = 16 * 1024;
/// How long remote `auth.relayStart` waits for a headless CLI to emit its authorize URL.
const INITIAL_URL_WAIT: Duration = Duration::from_secs(5);
/// Environment override for tmpfs grant storage (matches `cloud_grants`).
pub const AUTH_RELAY_TMPFS_ENV: &str = cloud_grants::GRANT_DIR_ENV;

// ------------------------------------------------------------------ CLI catalog

/// All 7 supported CLIs for zero-terminal paired SSH machine auth.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelayCli {
    Claude,
    Codex,
    Antigravity,
    Gemini,
    OpenCode,
    Copilot,
    Kimi,
}

impl RelayCli {
    pub const ALL: [RelayCli; 7] = [
        Self::Claude,
        Self::Codex,
        Self::Antigravity,
        Self::Gemini,
        Self::OpenCode,
        Self::Copilot,
        Self::Kimi,
    ];

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "antigravity" | "agy" => Some(Self::Antigravity),
            "gemini" => Some(Self::Gemini),
            "opencode" => Some(Self::OpenCode),
            "copilot" => Some(Self::Copilot),
            "kimi" => Some(Self::Kimi),
            _ => None,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::Gemini => "gemini",
            Self::OpenCode => "opencode",
            Self::Copilot => "copilot",
            Self::Kimi => "kimi",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Antigravity => "Antigravity",
            Self::Gemini => "Gemini CLI",
            Self::OpenCode => "OpenCode",
            Self::Copilot => "GitHub Copilot",
            Self::Kimi => "Kimi",
        }
    }

    pub fn binary(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "agy",
            Self::Gemini => "gemini",
            Self::OpenCode => "opencode",
            Self::Copilot => "copilot",
            Self::Kimi => "kimi",
        }
    }

    pub fn login_args(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["auth", "login", "--claudeai"],
            Self::Codex => &["login", "--device-auth"],
            Self::Antigravity => &["acp", "--login"],
            Self::Gemini => &["auth", "login"],
            Self::OpenCode => &["auth", "login"],
            Self::Copilot => &["login"],
            Self::Kimi => &["login"],
        }
    }

    /// Strict HTTPS host allowlist for authorize URLs and RFC 9207 `iss` checks.
    pub fn allowed_hosts(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["claude.ai", "claude.com", "anthropic.com"],
            Self::Codex => &["auth.openai.com", "chatgpt.com", "openai.com"],
            Self::Antigravity => &["accounts.google.com", "antigravity.google"],
            Self::Gemini => &["accounts.google.com", "oauth2.googleapis.com", "google.com", "gemini.google.com"],
            Self::OpenCode => &["opencode.ai", "auth.openai.com", "claude.ai", "claude.com", "accounts.google.com", "github.com"],
            Self::Copilot => &["github.com", "api.github.com"],
            Self::Kimi => &["kimi.com", "code.kimi.com", "auth.kimi.com", "moonshot.cn", "moonshot.ai"],
        }
    }

    pub fn supports_ephemeral_grant(self) -> bool {
        matches!(self, Self::Claude | Self::Codex)
    }

    pub fn host_allowed(self, host: &str) -> bool {
        let lower = host.to_ascii_lowercase();
        self.allowed_hosts()
            .iter()
            .any(|domain| lower == *domain || lower.strip_suffix(domain).is_some_and(|rest| rest.ends_with('.')))
    }

    pub fn allowed_authorize_url(self, raw: &str) -> bool {
        let trimmed = raw.trim();
        let max_len = if self == Self::Antigravity { 16_384 } else { 4096 };
        if trimmed.is_empty() || trimmed.len() > max_len || trimmed.chars().any(char::is_whitespace) {
            return false;
        }
        let Ok(parsed) = url::Url::parse(trimmed) else {
            return false;
        };
        if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
            return false;
        }
        let Some(host) = parsed.host_str() else {
            return false;
        };
        self.host_allowed(host)
    }
}

// ------------------------------------------------------------------ Wire types

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RelayFlow {
    /// Browser OAuth with loopback redirect URI captured and state-swapped.
    OauthLoopback,
    /// Device-code sign-in (user enters short code at verification URL).
    DeviceCode,
    /// Official website code-exchange flow (e.g. Antigravity `antigravity.google/oauth-callback`).
    CodeExchange,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RelayPhase {
    Waiting,
    Relaying,
    Completed,
    Expired,
    Cancelled,
    Failed,
}

/// Returned by remote `auth.relayStart`. Never exposes the remote loopback port.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStartResponse {
    pub attempt_id: String,
    pub cli: String,
    pub flow: RelayFlow,
    pub authorize_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    pub expires_in_seconds: u64,
}

/// Validated callback sent from primary desktop to remote `auth.relayCallback`.
/// Carries the restored remote `state`, never the desktop-only CSRF `state`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedRelayCallback {
    pub attempt_id: String,
    pub callback_path: String,
    /// Query string parameters with the original remote `state` restored.
    pub query: Vec<(String, String)>,
    /// The restored remote `state` (or code-exchange pasted value for Antigravity).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restored_state: Option<String>,
    /// Raw code/URL for `CodeExchange` flows (e.g. Antigravity).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exchange_response: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayCallbackResult {
    pub attempt_id: String,
    pub phase: RelayPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatusResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<String>,
    pub phase: RelayPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Returned by remote `auth.grantKey` for opt-in Path B sealed grant minting.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthGrantKeyInfo {
    pub v: u8,
    pub alg: String,
    pub workspace_id: String,
    pub runtime_generation: u64,
    pub grant_public_key_b64: String,
    pub key_thumbprint: String,
    pub tmpfs_available: bool,
    pub max_ttl_seconds: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedGrantSummary {
    pub provider: String,
    pub credential_id: String,
    pub grant_id: String,
    pub epoch: u64,
    pub expires_at: u64,
    pub tmpfs_backed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokedGrantSummary {
    pub provider: String,
    pub revoked: bool,
}

// ------------------------------------------------ URL parsing & Path A swap

/// Extracted loopback redirect details from a CLI's OAuth authorize URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedLoopbackAuthorize {
    pub authorize_url: String,
    pub local_port: u16,
    pub callback_path: String,
    pub remote_state: String,
}

pub fn valid_callback_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 256
        && path.starts_with('/')
        && !path.contains("..")
        && !path.contains('?')
        && !path.contains('#')
        && !path.chars().any(|c| c.is_control() || c.is_whitespace())
}

pub fn valid_oauth_state(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && !value.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// Parse an OAuth authorize URL that redirects to a loopback callback URI
/// (`http://127.0.0.1:<port><path>` or `http://localhost:<port><path>`, port >= 1024).
pub fn parse_loopback_authorize_url(cli: RelayCli, raw: &str) -> Option<ParsedLoopbackAuthorize> {
    if !cli.allowed_authorize_url(raw) {
        return None;
    }
    let parsed = url::Url::parse(raw.trim()).ok()?;
    let mut redirects = Vec::new();
    let mut states = Vec::new();
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "redirect_uri" => redirects.push(v.into_owned()),
            "state" => states.push(v.into_owned()),
            _ => {}
        }
    }
    if redirects.len() != 1 || states.len() != 1 {
        return None;
    }
    let remote_state = states.remove(0);
    if !valid_oauth_state(&remote_state) {
        return None;
    }
    let redirect = url::Url::parse(&redirects[0]).ok()?;
    if redirect.scheme() != "http"
        || !redirect.username().is_empty()
        || redirect.password().is_some()
        || redirect.query().is_some()
        || redirect.fragment().is_some()
    {
        return None;
    }
    let host = redirect.host_str()?;
    // Enforce literal IPv4 `127.0.0.1` loopback only so `localhost` IPv6 resolution
    // can never mismatch our IPv4 listener/forwarder.
    if host != "127.0.0.1" {
        return None;
    }
    let local_port = redirect.port()?;
    if local_port < 1024 {
        return None;
    }
    let callback_path = redirect.path().to_string();
    if !valid_callback_path(&callback_path) {
        return None;
    }
    Some(ParsedLoopbackAuthorize {
        authorize_url: raw.trim().to_string(),
        local_port,
        callback_path,
        remote_state,
    })
}

/// Why a desktop one-shot callback request was rejected before relaying.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallbackRejection {
    InvalidMethod,
    Expired,
    Replayed,
    WrongPath,
    InvalidIssuer,
    CsrfStateMismatch,
    MissingCode,
    MalformedRequest,
}

impl CallbackRejection {
    pub fn http_status(&self) -> (u16, &'static str) {
        match self {
            Self::InvalidMethod => (405, "Method Not Allowed"),
            Self::Expired => (410, "Gone"),
            Self::Replayed => (409, "Conflict"),
            Self::WrongPath => (404, "Not Found"),
            Self::InvalidIssuer | Self::CsrfStateMismatch | Self::MissingCode | Self::MalformedRequest => {
                (400, "Bad Request")
            }
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidMethod => "invalid_method",
            Self::Expired => "expired",
            Self::Replayed => "replayed",
            Self::WrongPath => "wrong_path",
            Self::InvalidIssuer => "invalid_issuer",
            Self::CsrfStateMismatch => "csrf_state_mismatch",
            Self::MissingCode => "missing_code",
            Self::MalformedRequest => "malformed_request",
        }
    }
}

/// Primary-desktop CSRF state-swap verifier for one Path A OAuth relay attempt.
pub struct StateSwapSession {
    attempt_id: String,
    cli: RelayCli,
    expected_path: String,
    /// Expected RFC 9207 issuer origin (`https://<host>[:port]`) bound to this attempt.
    expected_issuer_origin: String,
    desktop_state: Zeroizing<String>,
    remote_state: Zeroizing<String>,
    browser_authorize_url: String,
    created_at: Instant,
    ttl: Duration,
    consumed: bool,
}

fn url_origin(parsed: &url::Url) -> Option<String> {
    let host = parsed.host_str()?.to_ascii_lowercase();
    let scheme = parsed.scheme().to_ascii_lowercase();
    match parsed.port() {
        Some(port) => Some(format!("{scheme}://{host}:{port}")),
        None => Some(format!("{scheme}://{host}")),
    }
}

/// Extract the exact loopback port from the authorize URL's `redirect_uri` query
/// parameter so the desktop can bind the identical port and preserve RFC 6749 §4.1.3
/// `redirect_uri` equality across authorization and token exchange.
pub fn extract_loopback_redirect_port(authorize_url: &str) -> Result<Option<u16>> {
    let parsed = url::Url::parse(authorize_url.trim()).context("parse authorize URL")?;
    let mut found: Option<u16> = None;
    for (k, v) in parsed.query_pairs() {
        if k != "redirect_uri" {
            continue;
        }
        let redirect = url::Url::parse(v.as_ref())
            .context("authorize URL contains a malformed redirect_uri")?;
        ensure!(
            redirect.scheme() == "http"
                && redirect.host_str() == Some("127.0.0.1"),
            "authorize URL redirect_uri must use literal http://127.0.0.1:<port>"
        );
        let port = redirect
            .port()
            .context("authorize URL loopback redirect_uri is missing an explicit port")?;
        ensure!(port >= 1024, "authorize URL loopback redirect_uri port must be unprivileged");
        if let Some(prev) = found {
            ensure!(prev == port, "authorize URL contains conflicting redirect_uri parameters");
        }
        found = Some(port);
    }
    Ok(found)
}

impl StateSwapSession {
    /// Construct a new desktop-owned state-swap session and rewrite the
    /// authorize URL for the local browser with `desktop_state` and the
    /// validated loopback port.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        attempt_id: String,
        cli: RelayCli,
        authorize_url: &str,
        callback_path: &str,
        remote_state: &str,
        local_port: u16,
        ttl: Duration,
        now: Instant,
    ) -> Result<Self> {
        ensure!(!attempt_id.trim().is_empty(), "attempt id is required");
        ensure!(cli.allowed_authorize_url(authorize_url), "authorize URL is not on an allowed host for {}", cli.label());
        ensure!(valid_callback_path(callback_path), "invalid callback path");
        ensure!(valid_oauth_state(remote_state), "invalid remote OAuth state");
        ensure!(local_port >= 1024, "loopback port must be unprivileged");

        let parsed_auth = url::Url::parse(authorize_url.trim()).context("parse authorize URL")?;
        let expected_issuer_origin =
            url_origin(&parsed_auth).context("authorize URL missing issuer origin")?;

        let mut random_bytes = [0u8; 32];
        OsRng.fill_bytes(&mut random_bytes);
        let desktop_state = Zeroizing::new(general_purpose::URL_SAFE_NO_PAD.encode(random_bytes));

        let capped_ttl = ttl.clamp(Duration::from_secs(1), MAX_RELAY_TTL);
        let browser_authorize_url = rewrite_authorize_url(
            authorize_url,
            callback_path,
            local_port,
            &desktop_state,
        )?;

        Ok(Self {
            attempt_id,
            cli,
            expected_path: callback_path.to_string(),
            expected_issuer_origin,
            desktop_state,
            remote_state: Zeroizing::new(remote_state.to_string()),
            browser_authorize_url,
            created_at: now,
            ttl: capped_ttl,
            consumed: false,
        })
    }

    pub fn browser_authorize_url(&self) -> &str {
        &self.browser_authorize_url
    }

    pub fn desktop_state(&self) -> &str {
        &self.desktop_state
    }

    pub fn expected_path(&self) -> &str {
        &self.expected_path
    }

    pub fn is_consumed(&self) -> bool {
        self.consumed
    }

    pub fn is_expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.created_at) > self.ttl
    }

    /// Validate an incoming loopback HTTP callback request.
    /// Enforces: GET method, TTL, single-use (replay rejection), exact path,
    /// RFC 9207 `iss` allowlist (when present), constant-time desktop CSRF
    /// `state` verification, and presence of `code` (or `error`).
    /// On success, marks the session consumed and returns ONLY the validated
    /// callback with the original `remote_state` restored.
    pub fn verify_callback(
        &mut self,
        method: &str,
        request_target: &str,
        now: Instant,
    ) -> std::result::Result<ValidatedRelayCallback, CallbackRejection> {
        if method != "GET" {
            return Err(CallbackRejection::InvalidMethod);
        }
        if self.consumed {
            return Err(CallbackRejection::Replayed);
        }
        if self.is_expired(now) {
            return Err(CallbackRejection::Expired);
        }
        if !request_target.starts_with('/') || request_target.len() > 8192 {
            return Err(CallbackRejection::MalformedRequest);
        }
        let dummy = format!("http://127.0.0.1{request_target}");
        let parsed = url::Url::parse(&dummy).map_err(|_| CallbackRejection::MalformedRequest)?;
        if parsed.path() != self.expected_path {
            return Err(CallbackRejection::WrongPath);
        }

        let mut incoming_states = Vec::new();
        let mut incoming_codes = Vec::new();
        let mut incoming_errors = Vec::new();
        let mut incoming_error_descs = Vec::new();
        let mut incoming_issuers = Vec::new();
        let mut incoming_scopes = Vec::new();

        for (k, v) in parsed.query_pairs() {
            let key_str = k.into_owned();
            let val_str = v.into_owned();
            match key_str.as_str() {
                "state" => incoming_states.push(val_str),
                "iss" => {
                    // RFC 9207 §2.4: bind issuer strictly to this attempt's exact authorize origin
                    // and reject duplicate `iss` parameters.
                    let Ok(iss_url) = url::Url::parse(&val_str) else {
                        return Err(CallbackRejection::InvalidIssuer);
                    };
                    if iss_url.scheme() != "https"
                        || iss_url.host_str().is_none_or(|host| !self.cli.host_allowed(host))
                        || url_origin(&iss_url).as_deref() != Some(self.expected_issuer_origin.as_str())
                    {
                        return Err(CallbackRejection::InvalidIssuer);
                    }
                    incoming_issuers.push(val_str);
                }
                "code" => {
                    if val_str.trim().is_empty() {
                        return Err(CallbackRejection::MalformedRequest);
                    }
                    incoming_codes.push(val_str);
                }
                "error" => {
                    if val_str.trim().is_empty() {
                        return Err(CallbackRejection::MalformedRequest);
                    }
                    incoming_errors.push(val_str);
                }
                "error_description" => incoming_error_descs.push(val_str),
                "scope" => incoming_scopes.push(val_str),
                _ => {}
            }
        }

        if incoming_states.len() != 1 {
            return Err(CallbackRejection::CsrfStateMismatch);
        }
        if incoming_issuers.len() > 1 || incoming_codes.len() > 1 || incoming_errors.len() > 1 {
            return Err(CallbackRejection::MalformedRequest);
        }
        if !incoming_codes.is_empty() && !incoming_errors.is_empty() {
            return Err(CallbackRejection::MalformedRequest);
        }
        let provided_state = incoming_states[0].as_bytes();
        let expected_state = self.desktop_state.as_bytes();
        let states_match = provided_state.len() == expected_state.len()
            && bool::from(provided_state.ct_eq(expected_state));
        if !states_match {
            return Err(CallbackRejection::CsrfStateMismatch);
        }

        if incoming_codes.is_empty() && incoming_errors.is_empty() {
            return Err(CallbackRejection::MissingCode);
        }

        // Single-use latch: mark consumed immediately before returning.
        self.consumed = true;

        // Reconstruct forwarded query strictly from validated fields so desktop and
        // remote CLI always observe identical, unambiguous parameters.
        let mut restored_query: Vec<(String, String)> = Vec::new();
        if let Some(code) = incoming_codes.into_iter().next() {
            restored_query.push(("code".to_string(), code));
        }
        if let Some(err) = incoming_errors.into_iter().next() {
            restored_query.push(("error".to_string(), err));
        }
        if let Some(desc) = incoming_error_descs.into_iter().next() {
            restored_query.push(("error_description".to_string(), desc));
        }
        if let Some(iss) = incoming_issuers.into_iter().next() {
            restored_query.push(("iss".to_string(), iss));
        }
        if let Some(scope) = incoming_scopes.into_iter().next() {
            restored_query.push(("scope".to_string(), scope));
        }
        restored_query.push(("state".to_string(), self.remote_state.to_string()));

        Ok(ValidatedRelayCallback {
            attempt_id: self.attempt_id.clone(),
            callback_path: self.expected_path.clone(),
            query: restored_query,
            restored_state: Some(self.remote_state.to_string()),
            exchange_response: None,
        })
    }
}

fn rewrite_authorize_url(
    raw_url: &str,
    callback_path: &str,
    local_port: u16,
    desktop_state: &str,
) -> Result<String> {
    let mut parsed = url::Url::parse(raw_url.trim()).context("parse authorize URL")?;
    ensure!(parsed.scheme() == "https", "authorize URL must use https");
    let pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();

    let mut replaced_state = false;
    let mut saw_redirect = false;
    {
        let mut serializer = parsed.query_pairs_mut();
        serializer.clear();
        for (k, v) in pairs {
            if k == "state" {
                serializer.append_pair("state", desktop_state);
                replaced_state = true;
            } else if k == "redirect_uri" {
                let redirect = url::Url::parse(&v)
                    .context("authorize URL contains a malformed redirect_uri")?;
                ensure!(
                    redirect.scheme() == "http"
                        && redirect.host_str() == Some("127.0.0.1"),
                    "authorize URL redirect_uri must use literal http://127.0.0.1:<port>"
                );
                let local_redirect = format!("http://127.0.0.1:{local_port}{callback_path}");
                serializer.append_pair("redirect_uri", &local_redirect);
                saw_redirect = true;
            } else {
                serializer.append_pair(&k, &v);
            }
        }
        if !replaced_state {
            serializer.append_pair("state", desktop_state);
        }
    }
    ensure!(saw_redirect, "authorize URL is missing a loopback redirect_uri");
    Ok(parsed.into())
}

/// Bind a one-shot loopback TCP listener. When `preferred_port` is provided,
/// binds that exact loopback port so `redirect_uri` stays byte-for-byte identical
/// across browser authorization and remote token exchange (RFC 6749 §4.1.3).
pub fn bind_loopback_listener_on_port(preferred_port: Option<u16>) -> Result<(TcpListener, u16)> {
    match preferred_port {
        Some(port) => {
            ensure!(port >= 1024, "loopback port must be unprivileged");
            let listener = TcpListener::bind(("127.0.0.1", port)).with_context(|| {
                format!(
                    "port {port} on 127.0.0.1 is currently in use on this computer; close the conflicting listener or use device-code sign-in"
                )
            })?;
            Ok((listener, port))
        }
        None => bind_loopback_listener(),
    }
}

/// Bind a one-shot loopback TCP listener (`127.0.0.1:0`) for desktop Path A.
pub fn bind_loopback_listener() -> Result<(TcpListener, u16)> {
    let listener = TcpListener::bind("127.0.0.1:0").context("bind one-shot loopback callback listener")?;
    let port = listener.local_addr()?.port();
    Ok((listener, port))
}

/// Parse the HTTP/1.1 request line (`METHOD /target HTTP/1.1`) from a loopback stream.
pub fn read_http_request_line(stream: &mut impl Read) -> std::result::Result<(String, String), CallbackRejection> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 512];
    loop {
        let n = stream.read(&mut chunk).map_err(|_| CallbackRejection::MalformedRequest)?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_LOOPBACK_HTTP_BYTES {
            return Err(CallbackRejection::MalformedRequest);
        }
        if buf.windows(2).any(|w| w == b"\r\n") || buf.contains(&b'\n') {
            break;
        }
    }
    let line_end = buf
        .iter()
        .position(|&b| b == b'\n')
        .unwrap_or(buf.len());
    let line = std::str::from_utf8(&buf[..line_end])
        .map_err(|_| CallbackRejection::MalformedRequest)?
        .trim_end_matches('\r');
    let mut parts = line.split_whitespace();
    let method = parts.next().ok_or(CallbackRejection::MalformedRequest)?;
    let target = parts.next().ok_or(CallbackRejection::MalformedRequest)?;
    let version = parts.next().ok_or(CallbackRejection::MalformedRequest)?;
    if !version.starts_with("HTTP/1.") {
        return Err(CallbackRejection::MalformedRequest);
    }
    Ok((method.to_string(), target.to_string()))
}

pub fn write_http_response(stream: &mut impl Write, status: u16, reason: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// Serve a single accepted TCP connection against `session`, writing the HTTP
/// response and returning the validated callback if accepted.
pub fn handle_loopback_connection(
    stream: &mut (impl Read + Write),
    session: &mut StateSwapSession,
    now: Instant,
) -> std::result::Result<ValidatedRelayCallback, CallbackRejection> {
    let (method, target) = match read_http_request_line(stream) {
        Ok(parsed) => parsed,
        Err(rejection) => {
            let (status, reason) = rejection.http_status();
            write_http_response(stream, status, reason, "<html><body><p>Invalid sign-in callback.</p></body></html>");
            return Err(rejection);
        }
    };
    match session.verify_callback(&method, &target, now) {
        Ok(validated) => {
            write_http_response(
                stream,
                200,
                "OK",
                "<html><body><h3>Sign-in received</h3><p>Returning to TerminalX. You can close this tab.</p></body></html>",
            );
            Ok(validated)
        }
        Err(rejection) => {
            let (status, reason) = rejection.http_status();
            write_http_response(
                stream,
                status,
                reason,
                "<html><body><h3>Sign-in callback rejected</h3><p>Please restart sign-in from TerminalX.</p></body></html>",
            );
            Err(rejection)
        }
    }
}

// ------------------------------------------ Path B: Sealed Ephemeral Grants

/// Recursively remove every JSON key whose lowercase name contains `"refresh"`
/// so long-lived refresh tokens are strictly stripped before sealing or writing.
pub fn strip_refresh_fields(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if k.to_ascii_lowercase().contains("refresh") {
                    continue;
                }
                out.insert(k.clone(), strip_refresh_fields(v));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(strip_refresh_fields).collect()),
        other => other.clone(),
    }
}

/// Returns `true` if any key anywhere in `value` contains `"refresh"` (case-insensitive)
/// and holds a non-empty value.
pub fn contains_non_empty_refresh_field(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            if k.to_ascii_lowercase().contains("refresh") {
                match v {
                    Value::Null => false,
                    Value::String(s) => !s.trim().is_empty(),
                    Value::Array(a) => !a.is_empty(),
                    Value::Object(o) => !o.is_empty(),
                    _ => true,
                }
            } else {
                contains_non_empty_refresh_field(v)
            }
        }),
        Value::Array(items) => items.iter().any(contains_non_empty_refresh_field),
        _ => false,
    }
}

fn looks_like_static_api_key(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.starts_with("sk-ant-api")
        || trimmed.starts_with("sk-proj-")
        || trimmed.starts_with("sk-svcacct-")
        || trimmed.starts_with("AIza")
}

fn has_access_credential(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            let lower = k.to_ascii_lowercase();
            let looks_like_oauth_access = matches!(
                lower.as_str(),
                "accesstoken" | "access_token"
            );
            if looks_like_oauth_access {
                v.as_str()
                    .is_some_and(|s| !s.trim().is_empty() && !looks_like_static_api_key(s))
            } else {
                has_access_credential(v)
            }
        }),
        Value::Array(items) => items.iter().any(has_access_credential),
        _ => false,
    }
}

/// Reject static API key fields outright so permanent API keys can never be exported
/// as ephemeral OAuth grants.
fn contains_static_api_key_field(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            let lower = k.to_ascii_lowercase();
            let is_api_key_name = matches!(
                lower.as_str(),
                "apikey" | "api_key" | "openai_api_key" | "anthropic_api_key" | "gemini_api_key"
            );
            if is_api_key_name && v.as_str().is_some_and(|s| !s.trim().is_empty()) {
                return true;
            }
            if matches!(lower.as_str(), "accesstoken" | "access_token")
                && v.as_str().is_some_and(looks_like_static_api_key)
            {
                return true;
            }
            contains_static_api_key_field(v)
        }),
        Value::Array(items) => items.iter().any(contains_static_api_key_field),
        _ => false,
    }
}

/// Primary desktop Path B helper: strip all refresh fields from `raw_material`,
/// enforce short-lived TTL bounds, and seal with `cloud_grants::seal`
/// (`X25519-HKDF-SHA256/A256GCM-KW/A256GCM` + AAD).
#[allow(clippy::too_many_arguments)]
pub fn mint_sealed_ephemeral_grant(
    recipient_public_b64: &str,
    workspace_id: &str,
    runtime_generation: u64,
    provider: RelayCli,
    credential_id: &str,
    epoch: u64,
    ttl_seconds: u64,
    raw_material: &Value,
    now_ms: u64,
) -> Result<SealedGrant> {
    ensure!(!workspace_id.trim().is_empty() && !workspace_id.contains('\n'), "invalid workspace id");
    ensure!(!credential_id.trim().is_empty() && !credential_id.contains('\n'), "invalid credential id");
    ensure!(
        provider.supports_ephemeral_grant(),
        "Ephemeral grant lending is only supported for Claude Code and Codex; use \"Sign in from this computer\" for {}.",
        provider.label()
    );
    ensure!(epoch > 0, "ephemeral grant epoch must be positive");
    ensure!(
        (1..=MAX_LENT_GRANT_TTL_SECS).contains(&ttl_seconds),
        "ephemeral grant TTL must be between 1 and {MAX_LENT_GRANT_TTL_SECS} seconds"
    );

    let decoded = general_purpose::STANDARD
        .decode(recipient_public_b64.trim())
        .or_else(|_| general_purpose::URL_SAFE_NO_PAD.decode(recipient_public_b64.trim()))
        .context("decode recipient public bytes")?;
    let recipient_bytes: [u8; 32] = decoded
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("recipient public bytes must be 32 bytes"))?;

    let stripped = strip_refresh_fields(raw_material);
    ensure!(
        !contains_non_empty_refresh_field(&stripped),
        "refresh material must not remain after stripping"
    );
    ensure!(
        !contains_static_api_key_field(&stripped),
        "permanent API keys cannot be lent as ephemeral OAuth grants"
    );
    ensure!(
        has_access_credential(&stripped),
        "ephemeral grant must include a non-empty OAuth access credential"
    );

    let payload = json!({
        "v": 1,
        "provider": provider.id(),
        "ephemeral": true,
        "material": stripped,
    });
    let plaintext = Zeroizing::new(serde_json::to_vec(&payload).context("serialize ephemeral grant")?);
    let expires_at = now_ms.saturating_add(ttl_seconds.saturating_mul(1000));
    let header = GrantHeader {
        workspace_id: workspace_id.to_string(),
        provider: provider.id().to_string(),
        credential_id: credential_id.to_string(),
        key_thumbprint: cloud_grants::thumbprint(&recipient_bytes),
        epoch,
        runtime_generation,
        grant_id: format!("lent-{}", uuid::Uuid::new_v4().simple()),
        issued_at: now_ms,
        expires_at,
    };
    cloud_grants::seal(&recipient_bytes, header, &plaintext)
}

struct ActiveLentGrant {
    provider: RelayCli,
    credential_id: String,
    grant_id: String,
    epoch: u64,
    expires_at: u64,
    /// Zeroized in-memory OAuth access token string (never includes refresh tokens).
    access_token: Zeroizing<String>,
    /// Zeroized in-memory JSON payload (never includes refresh tokens).
    material_json: Zeroizing<Vec<u8>>,
    /// Dedicated per-grant tmpfs directory holding auth.json + isolated homes (Codex only).
    grant_dir: Option<PathBuf>,
    /// Immutable per-grant tmpfs file (Codex only; Claude stays strictly in-memory with zero disk footprint).
    tmpfs_file: Option<PathBuf>,
    /// Isolated per-grant managed Codex home directory on tmpfs (Codex only).
    isolated_codex_home: Option<PathBuf>,
}

impl Drop for ActiveLentGrant {
    fn drop(&mut self) {
        if let Some(ref file) = self.tmpfs_file {
            if !file.as_os_str().is_empty() {
                cloud_grants::remove_if_present(file);
            }
        }
        if let Some(ref home) = self.isolated_codex_home {
            if !home.as_os_str().is_empty() {
                let _ = std::fs::remove_dir_all(home);
            }
        }
        if let Some(ref gdir) = self.grant_dir {
            if !gdir.as_os_str().is_empty() {
                let _ = std::fs::remove_dir_all(gdir);
            }
        }
    }
}

#[cfg(unix)]
fn pid_is_dead(pid: u32) -> bool {
    if pid == 0 {
        return true;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return false;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(not(unix))]
fn pid_is_dead(_pid: u32) -> bool {
    false
}

#[cfg(unix)]
fn resolve_system_binary(candidates: &[&'static str]) -> Option<&'static Path> {
    candidates.iter().find_map(|&p| {
        let path = Path::new(p);
        let meta = std::fs::metadata(path).ok()?;
        use std::os::unix::fs::PermissionsExt;
        (meta.is_file() && (meta.permissions().mode() & 0o111) != 0).then_some(path)
    })
}

#[cfg(unix)]
fn spawn_independent_expiry_cleanup(ttl_secs: u64, grant_dir: &Path) -> Result<()> {
    // Detached, zero-secret OS deadline guard that survives abrupt SIGKILL of the
    // runtime so borrowed tmpfs Codex directories (including temp files & homes)
    // never remain readable beyond the lending TTL. Resolves absolute binaries
    // without relying on inherited PATH, propagates `setsid()` errors, and requires
    // an explicit startup `READY` acknowledgement BEFORE credential bytes are written.
    let sleep_bin = resolve_system_binary(&["/bin/sleep", "/usr/bin/sleep"])
        .ok_or_else(|| anyhow!("missing system sleep binary for independent expiry enforcement"))?;
    let rm_bin = resolve_system_binary(&["/bin/rm", "/usr/bin/rm"])
        .ok_or_else(|| anyhow!("missing system rm binary for independent expiry enforcement"))?;
    let bounded_secs = ttl_secs.clamp(1, MAX_LENT_GRANT_TTL_SECS);
    let mut cmd = std::process::Command::new("/bin/sh");
    // Verify BOTH absolute binaries execute cleanly (`sleep 0` and `rm -f` probe),
    // start the real countdown timer in the background and confirm its PID is alive,
    // and ONLY THEN print `READY`. Crucially, cleanup runs UNCONDITIONALLY after
    // `wait "$spid"` even if the timer exits non-zero (fail-closed: never leaves
    // credentials on tmpfs if the timer fails or is interrupted).
    cmd.args([
        "-c",
        r#""$2" 0 >/dev/null 2>&1 || exit 1; "$3" -f -- "$4/.tx-expiry-probe" >/dev/null 2>&1 || exit 1; "$2" "$1" >/dev/null 2>&1 & spid=$!; kill -0 "$spid" 2>/dev/null || exit 1; printf 'READY\n'; exec >/dev/null 2>&1; wait "$spid"; rc=$?; "$3" -rf -- "$4"; exit "$rc""#,
        "tx-grant-ttl",
    ])
    .arg(bounded_secs.to_string())
    .arg(sleep_bin)
    .arg(rm_bin)
    .arg(grant_dir)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    // Detach into its own session; fail closed if detachment itself fails.
    unsafe {
        use std::os::unix::process::CommandExt;
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd
        .spawn()
        .context("failed spawning independent tmpfs expiry guard")?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("expiry guard missing readiness pipe"))?;
    let mut reader = BufReader::new(stdout);
    let mut ack = String::new();
    let n = reader
        .read_line(&mut ack)
        .context("failed reading expiry guard readiness handshake")?;
    if n == 0 || ack.trim() != "READY" {
        let _ = child.kill();
        let _ = child.wait();
        bail!("independent tmpfs expiry guard failed startup verification");
    }
    Ok(())
}

#[cfg(not(unix))]
fn spawn_independent_expiry_cleanup(_ttl_secs: u64, _grant_dir: &Path) -> Result<()> {
    Ok(())
}

/// RAII guard ensuring every expired or replaced grant removed under lock ALWAYS
/// dispatches retirement notifications on every return path (including early errors)
/// AFTER releasing the store mutex.
struct RetireOnDrop(Vec<(RelayCli, String)>);

impl Drop for RetireOnDrop {
    fn drop(&mut self) {
        for (cli, gid) in self.0.drain(..) {
            notify_lent_grant_retired(cli.id(), &gid);
        }
    }
}

/// Reclaim abandoned grant namespace directories left behind by crashed or
/// expired runtimes so borrowed tmpfs credentials never linger beyond expiry.
fn reclaim_abandoned_namespaces(grants_root: &Path, current_ws_ns: &str, now_ms: u64) {
    let Ok(entries) = std::fs::read_dir(grants_root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str == current_ws_ns || !name_str.starts_with("ws-") {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let owner_dead = std::fs::read_to_string(path.join(".owner.pid"))
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .is_some_and(pid_is_dead);
        let expired = std::fs::read_to_string(path.join(".expires_at"))
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .is_some_and(|exp| now_ms >= exp);
        if owner_dead || expired {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}

/// Verify that `dir` resides on an in-memory tmpfs/ramfs filesystem on Linux so
/// ephemeral grants never land on persistent storage.
#[cfg(target_os = "linux")]
fn is_verified_tmpfs(dir: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let Ok(cpath) = CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statfs(cpath.as_ptr(), &mut stat) };
    if rc != 0 {
        return false;
    }
    let f_type = stat.f_type as i64;
    // Linux TMPFS_MAGIC = 0x01021994, RAMFS_MAGIC = 0x858458f6
    f_type == 0x0102_1994 || f_type == 0x8584_58f6
}

#[cfg(not(target_os = "linux"))]
fn is_verified_tmpfs(_dir: &Path) -> bool {
    // macOS / Windows do not provide Linux /dev/shm tmpfs by default.
    // Outside explicit test overrides, refuse writing ephemeral credentials to persistent disk.
    false
}

fn sanitize_namespace_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len().min(48));
    for ch in input.chars().take(48) {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "default".to_string()
    } else {
        out
    }
}

fn extract_access_token_from_value(value: &Value) -> Option<Zeroizing<String>> {
    let obj = value.as_object()?;
    for field in ["accessToken", "access_token"] {
        if let Some(s) = obj.get(field).and_then(Value::as_str).map(str::trim) {
            if !s.is_empty() && !looks_like_static_api_key(s) {
                return Some(Zeroizing::new(s.to_string()));
            }
        }
    }
    if let Some(inner) = obj.get("material") {
        return extract_access_token_from_value(inner);
    }
    if let Some(tokens) = obj.get("tokens") {
        return extract_access_token_from_value(tokens);
    }
    if let Some(oauth) = obj.get("claudeAiOauth") {
        return extract_access_token_from_value(oauth);
    }
    None
}

/// Remote-side Path B store: X25519 grant keypair, verified tmpfs-only placement
/// namespaced by `(workspace_id, runtime_generation)`, provider-scoped anti-rollback
/// epoch tracking, automatic expiration enforcement, and zeroized active grants.
pub struct EphemeralGrantStore {
    workspace_id: String,
    tmpfs_override: Mutex<Option<PathBuf>>,
    disable_system_tmpfs: std::sync::atomic::AtomicBool,
    state: Arc<Mutex<GrantStoreState>>,
    /// Dedicated fast, side-effect-free `(grant_id, expires_at)` mirror used by
    /// leaf physical writers under `WRITE_FENCE_MUTEX`. Never held across
    /// filesystem I/O, helper handshakes, or `self.state`.
    fast_active: Arc<Mutex<HashMap<RelayCli, (String, u64)>>>,
}

struct GrantStoreState {
    runtime_generation: u64,
    recipient_secret: StaticSecret,
    recipient_public: [u8; 32],
    /// Anti-rollback epochs scoped per provider slot so switching credential IDs
    /// cannot roll back a provider's active grant to an older epoch.
    highest_epoch: HashMap<RelayCli, u64>,
    active: HashMap<RelayCli, ActiveLentGrant>,
}

impl EphemeralGrantStore {
    pub fn new(workspace_id: String, runtime_generation: u64, tmpfs_override: Option<PathBuf>) -> Self {
        let recipient_secret = StaticSecret::random_from_rng(OsRng);
        let recipient_public = PublicKey::from(&recipient_secret).to_bytes();
        let store = Self {
            workspace_id,
            tmpfs_override: Mutex::new(tmpfs_override),
            disable_system_tmpfs: std::sync::atomic::AtomicBool::new(false),
            state: Arc::new(Mutex::new(GrantStoreState {
                runtime_generation,
                recipient_secret,
                recipient_public,
                highest_epoch: HashMap::new(),
                active: HashMap::new(),
            })),
            fast_active: Arc::new(Mutex::new(HashMap::new())),
        };
        // Proactively sweep abandoned or expired grant namespaces left by prior
        // crashed runtimes immediately at startup without waiting for a new grant.
        store.reclaim_abandoned_on_startup();
        store
    }

    fn reclaim_abandoned_on_startup(&self) {
        let ws_ns = format!("ws-{}", sanitize_namespace_segment(&self.workspace_id));
        let now_ms = current_unix_ms();
        for (base, is_test_override) in self.tmpfs_candidates() {
            if !base.is_dir() {
                continue;
            }
            if !is_test_override && !is_verified_tmpfs(&base) {
                continue;
            }
            let grants_root = base.join("lent-grants");
            if grants_root.is_dir() {
                reclaim_abandoned_namespaces(&grants_root, &ws_ns, now_ms);
            }
        }
    }

    /// Rotate the recipient X25519 keypair and drop/wipe all active lent grants
    /// whenever the workspace runtime generation advances.
    pub fn set_generation(&self, new_generation: u64) {
        let retired: Vec<(RelayCli, String)> = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if new_generation <= guard.runtime_generation {
                return;
            }
            guard.runtime_generation = new_generation;
            let next_secret = StaticSecret::random_from_rng(OsRng);
            let next_public = PublicKey::from(&next_secret).to_bytes();
            guard.recipient_secret = next_secret;
            guard.recipient_public = next_public;
            guard.highest_epoch.clear();
            let drained: Vec<(RelayCli, String)> = guard
                .active
                .drain()
                .map(|(cli, g)| (cli, g.grant_id.clone()))
                .collect();
            self.fast_active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            drained
        };
        if !retired.is_empty() {
            drop(crate::store::workstreams::lock_in_proc_delivery());
        }
        for (cli, gid) in retired {
            notify_lent_grant_retired(cli.id(), &gid);
        }
    }

    #[cfg(test)]
    pub(crate) fn set_tmpfs_override(&self, dir: Option<PathBuf>, disable_system: bool) {
        *self.tmpfs_override.lock().unwrap_or_else(|e| e.into_inner()) = dir;
        self.disable_system_tmpfs
            .store(disable_system, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn key_info(&self) -> AuthGrantKeyInfo {
        let (runtime_generation, recipient_public) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (guard.runtime_generation, guard.recipient_public)
        };
        AuthGrantKeyInfo {
            v: 1,
            alg: cloud_grants::ALG.to_string(),
            workspace_id: self.workspace_id.clone(),
            runtime_generation,
            grant_public_key_b64: general_purpose::STANDARD.encode(recipient_public),
            key_thumbprint: cloud_grants::thumbprint(&recipient_public),
            tmpfs_available: self.resolve_tmpfs_dir_for_gen(runtime_generation).is_some(),
            max_ttl_seconds: MAX_LENT_GRANT_TTL_SECS,
        }
    }

    /// Resolve a verified tmpfs-only private directory (`0700`) namespaced by
    /// workspace and runtime generation. Never writes to persistent disk.
    pub fn resolve_tmpfs_dir(&self) -> Option<PathBuf> {
        let runtime_generation = self.state.lock().unwrap_or_else(|e| e.into_inner()).runtime_generation;
        self.resolve_tmpfs_dir_for_gen(runtime_generation)
    }

    fn resolve_tmpfs_dir_for_gen(&self, runtime_generation: u64) -> Option<PathBuf> {
        let ws_ns = format!("ws-{}", sanitize_namespace_segment(&self.workspace_id));
        let gen_ns = format!("gen-{runtime_generation}");
        for (base, is_test_override) in self.tmpfs_candidates() {
            if cloud_grants::prepare_private_dir(&base).is_err() {
                continue;
            }
            if !is_test_override && !is_verified_tmpfs(&base) {
                continue;
            }
            let grants_root = base.join("lent-grants");
            let ws_dir = grants_root.join(&ws_ns);
            let scoped = ws_dir.join(&gen_ns);
            if cloud_grants::prepare_private_dir(&grants_root).is_ok() {
                reclaim_abandoned_namespaces(&grants_root, &ws_ns, current_unix_ms());
                if cloud_grants::prepare_private_dir(&ws_dir).is_ok()
                    && cloud_grants::prepare_private_dir(&scoped).is_ok()
                {
                    let _ = std::fs::write(ws_dir.join(".owner.pid"), std::process::id().to_string());
                    return Some(scoped);
                }
            }
        }
        None
    }

    fn tmpfs_candidates(&self) -> Vec<(PathBuf, bool)> {
        let mut out = Vec::new();
        if let Some(dir) = self.tmpfs_override.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            out.push((dir, true));
            return out;
        }
        if self.disable_system_tmpfs.load(std::sync::atomic::Ordering::Relaxed) {
            return out;
        }
        if let Ok(override_dir) = std::env::var(AUTH_RELAY_TMPFS_ENV) {
            let trimmed = override_dir.trim();
            if !trimmed.is_empty() {
                out.push((PathBuf::from(trimmed), false));
            }
        }
        let shm = Path::new("/dev/shm");
        if shm.is_dir() {
            #[cfg(unix)]
            let user_num = unsafe { libc::geteuid() };
            #[cfg(not(unix))]
            let user_num = 0u32;
            out.push((shm.join(format!("terminalx-auth-{user_num}")), false));
        }
        if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                out.push((Path::new(trimmed).join("terminalx-auth"), false));
            }
        }
        out
    }

    fn prune_expired_locked(guard: &mut GrantStoreState, now_ms: u64) -> Vec<(RelayCli, String)> {
        let expired: Vec<RelayCli> = guard
            .active
            .iter()
            .filter(|(_, grant)| now_ms >= grant.expires_at)
            .map(|(cli, _)| *cli)
            .collect();
        let mut retired = Vec::with_capacity(expired.len());
        for cli in expired {
            if let Some(old) = guard.active.remove(&cli) {
                retired.push((cli, old.grant_id.clone()));
            }
        }
        retired
    }

    pub fn apply_sealed_grant(&self, sealed: &SealedGrant, now_ms: u64) -> std::result::Result<AppliedGrantSummary, RpcError> {
        let header = &sealed.header;
        if header.workspace_id != self.workspace_id {
            return Err(RpcError::forbidden("grant workspace mismatch"));
        }
        let Some(provider) = RelayCli::parse(&header.provider) else {
            return Err(RpcError::invalid("unsupported grant provider"));
        };
        if !provider.supports_ephemeral_grant() {
            return Err(RpcError::invalid(
                "ephemeral grants are only supported for claude and codex",
            ));
        }
        if header.epoch == 0 {
            return Err(RpcError::invalid("grant epoch must be positive"));
        }
        if header.issued_at > now_ms.saturating_add(60_000) {
            return Err(RpcError::invalid("grant issuedAt is too far in the future"));
        }
        if header.expires_at <= header.issued_at {
            return Err(RpcError::invalid("grant expiry must be after issuedAt"));
        }
        let lifetime_ms = header.expires_at - header.issued_at;
        if lifetime_ms > MAX_LENT_GRANT_TTL_SECS * 1000 {
            return Err(RpcError::invalid("ephemeral grant exceeds maximum allowed TTL"));
        }
        if now_ms >= header.expires_at {
            return Err(RpcError::new("auth_failed", "ephemeral grant has expired"));
        }

        let (runtime_generation, plaintext) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if header.runtime_generation != guard.runtime_generation {
                return Err(RpcError::new("conflict", "grant runtime generation mismatch"));
            }
            let expected_thumbprint = cloud_grants::thumbprint(&guard.recipient_public);
            if header.key_thumbprint != expected_thumbprint {
                return Err(RpcError::forbidden("grant recipient thumbprint mismatch"));
            }
            let plaintext = cloud_grants::open(&guard.recipient_secret, sealed)
                .map_err(|_| RpcError::new("auth_failed", "ephemeral grant failed cryptographic verification"))?;
            (guard.runtime_generation, plaintext)
        };

        let parsed: Value = serde_json::from_slice(&plaintext)
            .map_err(|_| RpcError::invalid("ephemeral grant plaintext is not valid JSON"))?;

        // Defense in depth: strictly reject any payload carrying refresh tokens or static API keys.
        if contains_non_empty_refresh_field(&parsed) {
            return Err(RpcError::invalid("refresh tokens are strictly forbidden in ephemeral grants"));
        }
        if contains_static_api_key_field(&parsed) {
            return Err(RpcError::invalid("permanent API keys are strictly forbidden in ephemeral grants"));
        }

        let material = parsed.get("material").unwrap_or(&parsed);
        let stripped = strip_refresh_fields(material);
        let Some(access_token) = extract_access_token_from_value(&stripped) else {
            return Err(RpcError::invalid("ephemeral grant lacks a valid OAuth access credential"));
        };

        // Claude grants stay strictly in zeroized memory (injected via CLAUDE_CODE_OAUTH_TOKEN)
        // with zero disk or tmpfs files. Codex requires a verified private tmpfs directory for
        // its immutable auth.json + isolated managed CODEX_HOME.
        let tmpfs_dir = match provider {
            RelayCli::Codex => {
                let Some(dir) = self.resolve_tmpfs_dir_for_gen(runtime_generation) else {
                    return Err(RpcError::new(
                        "unavailable",
                        "no verified private tmpfs directory (/dev/shm or XDG_RUNTIME_DIR) is available; refusing persistent disk storage",
                    ));
                };
                Some(dir)
            }
            RelayCli::Claude => None,
            _ => None,
        };

        let mut retire_after_unlock = RetireOnDrop(Vec::new());
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        retire_after_unlock
            .0
            .extend(Self::prune_expired_locked(&mut guard, now_ms));
        if header.runtime_generation != guard.runtime_generation {
            drop(guard);
            return Err(RpcError::new("conflict", "grant runtime generation advanced during apply"));
        }
        if let Some(&highest) = guard.highest_epoch.get(&provider) {
            if header.epoch <= highest {
                drop(guard);
                return Err(RpcError::new("conflict", "ephemeral grant anti-rollback epoch rejected"));
            }
        }

        let (disk_bytes, grant_dir, tmpfs_file, isolated_codex_home, tmpfs_backed) = match provider {
            RelayCli::Codex => {
                let id_tok = stripped
                    .get("idToken")
                    .or_else(|| stripped.get("id_token"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        RpcError::invalid(
                            "Codex ephemeral grant requires a valid id_token alongside access_token",
                        )
                    })?;
                let acct_id = stripped
                    .get("accountId")
                    .or_else(|| stripped.get("account_id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let bytes = cloud_grants::serialize_codex_chatgpt_auth_json(
                    access_token.as_str(),
                    id_tok,
                    acct_id,
                )
                .ok_or_else(|| RpcError::internal("failed serializing Codex auth.json"))?;
                let dir = tmpfs_dir.as_ref().expect("Codex requires tmpfs_dir");
                let grant_seg = sanitize_namespace_segment(&header.grant_id);
                let per_grant_dir = dir.join(format!("codex-{grant_seg}"));
                cloud_grants::prepare_private_dir(&per_grant_dir)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                // Establish and verify independent OS deadline enforcement covering the
                // entire per-grant directory BEFORE materializing any credential bytes.
                if !cfg!(test) {
                    let ttl_secs = header.expires_at.saturating_sub(now_ms).div_ceil(1000);
                    if let Err(err) = spawn_independent_expiry_cleanup(ttl_secs, &per_grant_dir) {
                        let _ = std::fs::remove_dir_all(&per_grant_dir);
                        return Err(RpcError::internal(format!(
                            "failed starting independent tmpfs expiry enforcement: {err:#}"
                        )));
                    }
                }
                let file_path = per_grant_dir.join("auth.json");
                let home_path = per_grant_dir.join("home");
                if let Err(err) = cloud_grants::write_private(&file_path, &bytes) {
                    let _ = std::fs::remove_dir_all(&per_grant_dir);
                    return Err(RpcError::internal(err.to_string()));
                }
                if let Some(ws_dir) = dir.parent() {
                    let _ = std::fs::write(ws_dir.join(".expires_at"), header.expires_at.to_string());
                }
                (bytes, Some(per_grant_dir), Some(file_path), Some(home_path), true)
            }
            RelayCli::Claude => {
                // Keep Claude OAuth access material strictly in zeroized RAM — zero files on disk/tmpfs.
                let mem_bytes = Zeroizing::new(access_token.as_bytes().to_vec());
                (mem_bytes, None, None, None, false)
            }
            _ => unreachable!("filtered by supports_ephemeral_grant"),
        };

        let active = ActiveLentGrant {
            provider,
            credential_id: header.credential_id.clone(),
            grant_id: header.grant_id.clone(),
            epoch: header.epoch,
            expires_at: header.expires_at,
            access_token,
            material_json: disk_bytes,
            grant_dir,
            tmpfs_file,
            isolated_codex_home,
        };

        // Schedule the proactive wall-clock expiry reaper BEFORE publishing `active`
        // into `guard.active` (while still holding `guard` so no concurrent launch can
        // observe the grant before the reaper exists, and if thread spawn fails, `active`
        // is never exposed and drops cleanly while `retire_after_unlock` still fires
        // after `guard` unlocks).
        let expires_at_abs = header.expires_at;
        let grant_id_for_reaper = header.grant_id.clone();
        let weak_state = Arc::downgrade(&self.state);
        let weak_fast = Arc::downgrade(&self.fast_active);
        if let Err(err) = std::thread::Builder::new()
            .name("tx-grant-expiry-reaper".into())
            .spawn(move || {
                let step = Duration::from_secs(5);
                loop {
                    let now_wall = current_unix_ms();
                    if now_wall >= expires_at_abs {
                        break;
                    }
                    let remaining_ms = expires_at_abs.saturating_sub(now_wall);
                    std::thread::sleep(Duration::from_millis(remaining_ms).min(step));
                    let Some(state_arc) = weak_state.upgrade() else {
                        return;
                    };
                    let guard = state_arc.lock().unwrap_or_else(|e| e.into_inner());
                    let still_same = guard
                        .active
                        .get(&provider)
                        .is_some_and(|g| g.grant_id == grant_id_for_reaper);
                    if !still_same {
                        return;
                    }
                }
                if let Some(state_arc) = weak_state.upgrade() {
                    let removed_gid = {
                        let mut guard = state_arc.lock().unwrap_or_else(|e| e.into_inner());
                        if guard
                            .active
                            .get(&provider)
                            .is_some_and(|g| g.grant_id == grant_id_for_reaper)
                        {
                            if let Some(fast_arc) = weak_fast.upgrade() {
                                let mut fast = fast_arc.lock().unwrap_or_else(|e| e.into_inner());
                                if fast
                                    .get(&provider)
                                    .is_some_and(|(gid, _)| gid == &grant_id_for_reaper)
                                {
                                    fast.remove(&provider);
                                }
                            }
                            guard.active.remove(&provider).map(|g| g.grant_id.clone())
                        } else {
                            None
                        }
                    };
                    if let Some(gid) = removed_gid {
                        notify_lent_grant_retired(provider.id(), &gid);
                    }
                }
            })
        {
            drop(active);
            drop(guard);
            drop(retire_after_unlock);
            return Err(RpcError::internal(format!(
                "failed to schedule ephemeral grant expiry reaper: {err}"
            )));
        }

        guard.highest_epoch.insert(provider, header.epoch);
        // Replacing an older grant drops its unique immutable files via ActiveLentGrant::drop
        // without touching the newly created grant's files, and retires running agents using it.
        if let Some(old) = guard.active.insert(provider, active) {
            retire_after_unlock.0.push((provider, old.grant_id.clone()));
        }
        self.fast_active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(provider, (header.grant_id.clone(), header.expires_at));
        drop(guard);
        if !retire_after_unlock.0.is_empty() {
            drop(crate::store::workstreams::lock_in_proc_delivery());
        }
        drop(retire_after_unlock);

        Ok(AppliedGrantSummary {
            provider: provider.id().to_string(),
            credential_id: header.credential_id.clone(),
            grant_id: header.grant_id.clone(),
            epoch: header.epoch,
            expires_at: header.expires_at,
            tmpfs_backed,
        })
    }

    pub fn revoke(&self, provider: RelayCli) -> RevokedGrantSummary {
        let removed = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            self.fast_active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&provider);
            guard.active.remove(&provider)
        };
        let revoked = removed.is_some();
        if let Some(old) = removed {
            drop(crate::store::workstreams::lock_in_proc_delivery());
            notify_lent_grant_retired(provider.id(), &old.grant_id);
        }
        RevokedGrantSummary {
            provider: provider.id().to_string(),
            revoked,
        }
    }

    /// Fast, nonblocking, side-effect-free liveness check used under leaf write
    /// fences (`WRITE_FENCE_MUTEX`). Samples `current_unix_ms()` after acquiring
    /// `fast_active` so expiry is never validated against a stale timestamp.
    pub fn is_grant_active_fast(&self, provider: RelayCli, grant_id: &str) -> bool {
        let guard = self.fast_active.lock().unwrap_or_else(|e| e.into_inner());
        let now_ms = current_unix_ms();
        guard
            .get(&provider)
            .is_some_and(|(gid, expires_at)| gid == grant_id && now_ms < *expires_at)
    }

    pub fn is_grant_active_now(&self, provider: RelayCli, grant_id: &str) -> bool {
        let (active, retired) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let now_ms = current_unix_ms();
            let retired = Self::prune_expired_locked(&mut guard, now_ms);
            if !retired.is_empty() {
                let mut fast = self.fast_active.lock().unwrap_or_else(|e| e.into_inner());
                for (cli, gid) in &retired {
                    if fast.get(cli).is_some_and(|(cur, _)| cur == gid) {
                        fast.remove(cli);
                    }
                }
            }
            let active = guard
                .active
                .get(&provider)
                .is_some_and(|g| g.grant_id == grant_id && now_ms < g.expires_at);
            (active, retired)
        };
        for (cli, gid) in retired {
            notify_lent_grant_retired(cli.id(), &gid);
        }
        active
    }

    #[cfg(test)]
    pub fn is_grant_active(&self, provider: RelayCli, grant_id: &str, now_ms: u64) -> bool {
        let (active, retired) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let retired = Self::prune_expired_locked(&mut guard, now_ms);
            if !retired.is_empty() {
                let mut fast = self.fast_active.lock().unwrap_or_else(|e| e.into_inner());
                for (cli, gid) in &retired {
                    if fast.get(cli).is_some_and(|(cur, _)| cur == gid) {
                        fast.remove(cli);
                    }
                }
            }
            let active = guard
                .active
                .get(&provider)
                .is_some_and(|g| g.grant_id == grant_id && now_ms < g.expires_at);
            (active, retired)
        };
        for (cli, gid) in retired {
            notify_lent_grant_retired(cli.id(), &gid);
        }
        active
    }

    /// Build a production `LaunchGrant` for an active, unexpired lent ephemeral grant
    /// ONLY when no explicit account override was requested (`requested_account.is_none()`),
    /// so explicit account assignments (`local` or named accounts) are never overridden.
    pub fn launch_grant_for(
        &self,
        harness: &str,
        requested_account: Option<&str>,
        now_ms: u64,
    ) -> Option<crate::cloud_grants::LaunchGrant> {
        let provider = RelayCli::parse(harness)?;
        if !provider.supports_ephemeral_grant() {
            return None;
        }
        if requested_account.is_some_and(|s| !s.trim().is_empty()) {
            return None;
        }
        let (result, retired) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let retired = Self::prune_expired_locked(&mut guard, now_ms);
            let lg = guard.active.get(&provider).and_then(|grant| match provider {
                RelayCli::Claude => {
                    let mut lg = crate::cloud_grants::LaunchGrant::local(
                        vec![
                            ("CLAUDE_CODE_OAUTH_TOKEN".to_string(), Some(grant.access_token.to_string())),
                            ("ANTHROPIC_API_KEY".to_string(), None),
                            ("ANTHROPIC_AUTH_TOKEN".to_string(), None),
                        ],
                        None,
                    );
                    lg.account = Some(grant.credential_id.clone());
                    lg.lent_grant_id = Some(grant.grant_id.clone());
                    Some(lg)
                }
                RelayCli::Codex => {
                    let mut lg = crate::cloud_grants::LaunchGrant::local(
                        vec![("OPENAI_API_KEY".to_string(), None), ("CODEX_API_KEY".to_string(), None)],
                        None,
                    );
                    lg.codex_auth = Some(grant.tmpfs_file.clone());
                    lg.isolated_codex_home = grant.isolated_codex_home.clone();
                    if let Some(ref isolated_home) = grant.isolated_codex_home {
                        lg.after_profile.push((
                            "CODEX_HOME".to_string(),
                            isolated_home.join("pty").to_string_lossy().into_owned(),
                        ));
                    }
                    lg.account = Some(grant.credential_id.clone());
                    lg.lent_grant_id = Some(grant.grant_id.clone());
                    Some(lg)
                }
                _ => None,
            });
            (lg, retired)
        };
        for (cli, gid) in retired {
            notify_lent_grant_retired(cli.id(), &gid);
        }
        result
    }

    /// Inspect the tmpfs path of an active unexpired lent grant (for tests/diagnostics).
    pub fn active_tmpfs_path(&self, provider: RelayCli) -> Option<PathBuf> {
        let now_ms = current_unix_ms();
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_expired_locked(&mut guard, now_ms);
        guard.active.get(&provider).and_then(|g| g.tmpfs_file.clone())
    }

    /// Inspect active unexpired grant metadata without exposing secret bytes.
    pub fn active_summary(&self, provider: RelayCli) -> Option<AppliedGrantSummary> {
        let now_ms = current_unix_ms();
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_expired_locked(&mut guard, now_ms);
        guard.active.get(&provider).map(|g| AppliedGrantSummary {
            provider: g.provider.id().to_string(),
            credential_id: g.credential_id.clone(),
            grant_id: g.grant_id.clone(),
            epoch: g.epoch,
            expires_at: g.expires_at,
            tmpfs_backed: g.tmpfs_file.is_some(),
        })
    }

    /// Read in-memory zeroized bytes length (for tests verifying zeroize/drop).
    #[cfg(test)]
    pub(crate) fn active_material_len(&self, provider: RelayCli) -> Option<usize> {
        let now_ms = current_unix_ms();
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_expired_locked(&mut guard, now_ms);
        guard.active.get(&provider).map(|g| g.material_json.len())
    }
}

static INSTALLED_AUTH_RELAY: std::sync::OnceLock<Mutex<Option<std::sync::Weak<AuthRelayService>>>> =
    std::sync::OnceLock::new();

/// Register `service` as the active runtime's ephemeral lent-grant consumer for agent launches.
pub fn install_active_service(service: &Arc<AuthRelayService>) {
    let slot = INSTALLED_AUTH_RELAY.get_or_init(|| Mutex::new(None));
    *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::downgrade(service));
}

/// Extract secret credential strings (`access_token`, plus `id_token` for Codex `auth.json`)
/// from an active lent grant solely to populate output/transcript redaction snapshots so
/// borrowed Claude or Codex OAuth credentials can never leak to scrollback or transcripts.
pub(crate) fn lent_grant_redaction_secrets(
    provider: &str,
    grant_id: &str,
) -> Vec<crate::enterprise_secrets::RedactedSecret> {
    let Some(cli) = RelayCli::parse(provider) else {
        return Vec::new();
    };
    let Some(slot) = INSTALLED_AUTH_RELAY.get() else {
        return Vec::new();
    };
    let Some(service) = slot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|w| w.upgrade())
    else {
        return Vec::new();
    };
    let guard = service
        .grant_store()
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let Some(active) = guard.active.get(&cli).filter(|g| g.grant_id == grant_id) else {
        return Vec::new();
    };
    let mut secrets = Vec::new();
    if !active.access_token.trim().is_empty() {
        secrets.push(crate::enterprise_secrets::RedactedSecret::new(
            active.access_token.to_string(),
        ));
    }
    if let Ok(parsed) = serde_json::from_slice::<Value>(&active.material_json) {
        for ptr in [
            "/tokens/access_token",
            "/tokens/id_token",
            "/access_token",
            "/id_token",
        ] {
            if let Some(tok) = parsed.pointer(ptr).and_then(Value::as_str).map(str::trim) {
                if !tok.is_empty() && tok != active.access_token.as_str() {
                    secrets.push(crate::enterprise_secrets::RedactedSecret::new(
                        tok.to_string(),
                    ));
                }
            }
        }
    }
    secrets
}

/// Resolve any active, unexpired lent ephemeral grant for `harness` in `agent_keys::launch_grant_on`,
/// honoring explicit non-matching account assignments.
pub fn active_lent_launch_grant(
    harness: &str,
    requested_account: Option<&str>,
) -> Option<crate::cloud_grants::LaunchGrant> {
    let slot = INSTALLED_AUTH_RELAY.get()?;
    let service = slot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|w| w.upgrade())?;
    service
        .grant_store()
        .launch_grant_for(harness, requested_account, current_unix_ms())
}

type LentGrantRetireHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

fn lent_grant_retire_hooks() -> &'static Mutex<Vec<LentGrantRetireHook>> {
    static HOOKS: std::sync::OnceLock<Mutex<Vec<LentGrantRetireHook>>> = std::sync::OnceLock::new();
    HOOKS.get_or_init(|| Mutex::new(Vec::new()))
}

fn lent_grant_retire_dispatcher() -> &'static std::sync::mpsc::Sender<(String, String)> {
    static TX: std::sync::OnceLock<std::sync::mpsc::Sender<(String, String)>> =
        std::sync::OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<(String, String)>();
        std::thread::Builder::new()
            .name("tx-lent-grant-retire".into())
            .spawn(move || {
                while let Ok((provider, grant_id)) = rx.recv() {
                    let hooks: Vec<LentGrantRetireHook> = lent_grant_retire_hooks()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                    for hook in hooks {
                        hook(&provider, &grant_id);
                    }
                }
            })
            .expect("spawn lent-grant retirement dispatcher thread");
        tx
    })
}

/// Register a runtime callback invoked whenever an ephemeral lent grant is
/// revoked, replaced, or expired so dependent live agent processes and cached
/// launch configurations are retired immediately.
pub fn register_lent_grant_retire_hook(hook: LentGrantRetireHook) {
    // Establish the background retirement worker eagerly at hook registration so
    // retirement delivery never depends on spawning a thread under resource pressure.
    let _ = lent_grant_retire_dispatcher();
    lent_grant_retire_hooks()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(hook);
}

fn notify_lent_grant_retired(provider: &str, grant_id: &str) {
    let has_hooks = !lent_grant_retire_hooks()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_empty();
    if !has_hooks {
        return;
    }
    // Always enqueue onto the established asynchronous retirement worker so callers
    // holding a `TabRuntime` mutex can never deadlock and notifications are never dropped.
    if let Err(err) = lent_grant_retire_dispatcher().send((provider.to_string(), grant_id.to_string())) {
        log::error!("auth_relay: lent-grant retirement queue closed unexpectedly: {err}");
    }
}

/// Verify whether `grant_id` is still active and unexpired on the active
/// `AuthRelayService`. Returns `false` if revoked, replaced, expired, or unmounted.
pub fn is_lent_grant_active(harness: &str, grant_id: &str) -> bool {
    let Some(provider) = RelayCli::parse(harness) else {
        return false;
    };
    let Some(slot) = INSTALLED_AUTH_RELAY.get() else {
        return false;
    };
    let Some(service) = slot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|w| w.upgrade())
    else {
        return false;
    };
    service
        .grant_store()
        .is_grant_active_now(provider, grant_id)
}

/// Nonblocking, side-effect-free lent-grant liveness check for leaf physical
/// writers holding `WRITE_FENCE_MUTEX` (never acquires `GrantStoreState`).
pub fn is_lent_grant_active_fast(harness: &str, grant_id: &str) -> bool {
    let Some(provider) = RelayCli::parse(harness) else {
        return false;
    };
    let Some(slot) = INSTALLED_AUTH_RELAY.get() else {
        return false;
    };
    let Some(service) = slot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|w| w.upgrade())
    else {
        return false;
    };
    service
        .grant_store()
        .is_grant_active_fast(provider, grant_id)
}

fn current_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// ------------------------------------------- Remote CLI launcher & dispatch

/// What a remote headless CLI launcher produces when starting sign-in.
pub struct LaunchedRemoteCli {
    pub flow: RelayFlow,
    pub authorize_url: String,
    pub local_port: Option<u16>,
    pub callback_path: Option<String>,
    pub remote_state: Option<String>,
    pub user_code: Option<String>,
    pub antigravity_flow_id: Option<String>,
    pub handle: Option<Box<dyn RemoteCliHandle>>,
}

/// Lifecycle handle for a running headless CLI login process on the remote host.
pub trait RemoteCliHandle: Send + Sync {
    fn phase(&self) -> RelayPhase;
    fn cancel(&self);
}

/// Pluggable CLI launcher so production runs real headless CLIs and tests can
/// inject deterministic mock CLIs with real local loopback servers.
pub trait RemoteCliLauncher: Send + Sync {
    fn launch(&self, cli: RelayCli, account_id: Option<&str>) -> Result<LaunchedRemoteCli>;
}

struct ProductionCliHandle {
    inner: Arc<Mutex<ProdInner>>,
}

struct ProdInner {
    phase: RelayPhase,
    child: Option<Child>,
    lifeline: Option<ChildStdin>,
    #[cfg(unix)]
    _browser_dir: Option<tempfile::TempDir>,
}

impl RemoteCliHandle for ProductionCliHandle {
    fn phase(&self) -> RelayPhase {
        self.inner.lock().map(|g| g.phase).unwrap_or(RelayPhase::Failed)
    }

    fn cancel(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(guard.phase, RelayPhase::Waiting | RelayPhase::Relaying) {
            guard.phase = RelayPhase::Cancelled;
        }
        guard.lifeline = None;
        if let Some(mut child) = guard.child.take() {
            crate::process_safety::retire_child_with_grace(
                &mut child,
                crate::process_safety::EXIT_GRACE,
                crate::process_safety::TERM_GRACE,
            );
        }
    }
}

impl Drop for ProductionCliHandle {
    fn drop(&mut self) {
        self.cancel();
    }
}

struct AntigravityCliHandle {
    flow_id: String,
}

impl RemoteCliHandle for AntigravityCliHandle {
    fn phase(&self) -> RelayPhase {
        let Some(status) =
            crate::agent_accounts::antigravity_login::sign_in_status_for_flow(&self.flow_id)
        else {
            return RelayPhase::Cancelled;
        };
        match status.phase.as_str() {
            "signed_in" => RelayPhase::Completed,
            "verifying" => RelayPhase::Relaying,
            "cancelled" => RelayPhase::Cancelled,
            "failed" => RelayPhase::Failed,
            _ => RelayPhase::Waiting,
        }
    }

    fn cancel(&self) {
        let _ = crate::agent_accounts::antigravity_login::cancel_sign_in_flow(&self.flow_id);
    }
}

/// Default production launcher for `terminalx-serve`: spawns the requested CLI
/// headlessly with `BROWSER=` copy-only capture (never opens a remote browser
/// and never exposes a remote port).
pub struct ProductionCliLauncher;

impl RemoteCliLauncher for ProductionCliLauncher {
    fn launch(&self, cli: RelayCli, account_id: Option<&str>) -> Result<LaunchedRemoteCli> {
        if cli == RelayCli::Antigravity {
            let slot = account_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(crate::agent_accounts::antigravity_login::WORKSPACE_ACCOUNT_KEY);
            let (flow_id, parsed) =
                crate::agent_accounts::antigravity_login::start_sign_in_for_relay(slot, INITIAL_URL_WAIT)?;
            return Ok(LaunchedRemoteCli {
                flow: RelayFlow::CodeExchange,
                authorize_url: parsed.authorization_url,
                local_port: None,
                callback_path: Some("/oauth-callback".to_string()),
                remote_state: Some(parsed.state),
                user_code: None,
                antigravity_flow_id: Some(flow_id.clone()),
                handle: Some(Box::new(AntigravityCliHandle { flow_id })),
            });
        }

        let program = crate::binpath::resolve(cli.binary())
            .filter(|p| p.is_file())
            .with_context(|| format!("{} is not installed on this machine", cli.label()))?;

        #[cfg(unix)]
        let (browser_dir, script_path, url_path) = {
            use std::os::unix::fs::PermissionsExt;
            let mut builder = tempfile::Builder::new();
            builder.prefix("terminalx-relay-browser-");
            builder.permissions(std::fs::Permissions::from_mode(0o700));
            let dir = builder.tempdir().context("create private browser capture dir")?;
            let script = dir.path().join("capture-browser");
            let url_file = dir.path().join("capture-browser.url");
            std::fs::write(&script, crate::harness::setup::browser_capture_script(false))
                .context("write browser capture script")?;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))
                .context("chmod browser capture script")?;
            (Some(dir), Some(script), Some(url_file))
        };

        let mut command = Command::new(&program);
        command
            .args(cli.login_args())
            .env("PATH", crate::binpath::login_path())
            .env("NO_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        if let Some(ref script) = script_path {
            command.env("BROWSER", script);
        }
        #[cfg(unix)]
        crate::process_safety::isolate(&mut command);

        let mut child = command
            .spawn()
            .with_context(|| format!("{} headless sign-in could not start", cli.label()))?;
        let lifeline = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let captured_url: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let captured_code: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

        let spawn_reader = |stream: Box<dyn Read + Send>,
                            url_slot: Arc<Mutex<Option<String>>>,
                            code_slot: Arc<Mutex<Option<String>>>| {
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream);
                loop {
                    let mut line = Zeroizing::new(String::new());
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if let Some(url) = extract_allowed_url(cli, &line) {
                                if let Ok(mut slot) = url_slot.lock() {
                                    slot.get_or_insert(url);
                                }
                            }
                            if let Some(code) = extract_device_code(&line) {
                                if let Ok(mut slot) = code_slot.lock() {
                                    slot.get_or_insert(code);
                                }
                            }
                        }
                    }
                }
            });
        };
        if let Some(out) = stdout {
            spawn_reader(Box::new(out), captured_url.clone(), captured_code.clone());
        }
        if let Some(err) = stderr {
            spawn_reader(Box::new(err), captured_url.clone(), captured_code.clone());
        }

        let inner = Arc::new(Mutex::new(ProdInner {
            phase: RelayPhase::Waiting,
            child: Some(child),
            lifeline,
            #[cfg(unix)]
            _browser_dir: browser_dir,
        }));

        let watched = inner.clone();
        std::thread::spawn(move || loop {
            {
                let Ok(mut guard) = watched.lock() else { return };
                let Some(child) = guard.child.as_mut() else { return };
                match child.try_wait() {
                    Ok(Some(status)) => {
                        guard.child = None;
                        guard.lifeline = None;
                        if matches!(guard.phase, RelayPhase::Waiting | RelayPhase::Relaying) {
                            guard.phase = if status.success() {
                                RelayPhase::Completed
                            } else {
                                RelayPhase::Failed
                            };
                        }
                        return;
                    }
                    Ok(None) => {}
                    Err(_) => {
                        guard.phase = RelayPhase::Failed;
                        return;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        });

        let deadline = Instant::now() + INITIAL_URL_WAIT;
        let mut found_url: Option<String> = None;
        let mut found_code: Option<String> = None;
        while Instant::now() < deadline {
            if let Ok(slot) = captured_url.lock() {
                if slot.is_some() {
                    found_url = slot.clone();
                }
            }
            #[cfg(unix)]
            if found_url.is_none() {
                if let Some(ref path) = url_path {
                    if let Ok(raw) = std::fs::read_to_string(path) {
                        let trimmed = raw.trim();
                        if cli.allowed_authorize_url(trimmed) {
                            found_url = Some(trimmed.to_string());
                        }
                    }
                }
            }
            if let Ok(slot) = captured_code.lock() {
                if slot.is_some() {
                    found_code = slot.clone();
                }
            }
            if found_url.is_some() && (found_code.is_some() || !matches!(cli, RelayCli::Codex | RelayCli::Copilot | RelayCli::Kimi)) {
                break;
            }
            if inner.lock().map(|g| g.phase != RelayPhase::Waiting).unwrap_or(true) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        let authorize_url = found_url.ok_or_else(|| {
            let handle = ProductionCliHandle { inner: inner.clone() };
            handle.cancel();
            anyhow!("{} did not emit an authorize URL within {}s", cli.label(), INITIAL_URL_WAIT.as_secs())
        })?;

        let handle: Box<dyn RemoteCliHandle> = Box::new(ProductionCliHandle { inner });
        let parsed_url = url::Url::parse(authorize_url.trim())
            .context("CLI emitted a malformed authorize URL")?;
        let looks_like_oauth_redirect = parsed_url
            .query_pairs()
            .any(|(k, _)| matches!(k.as_ref(), "redirect_uri" | "response_type" | "state"));
        if let Some(parsed) = parse_loopback_authorize_url(cli, &authorize_url) {
            Ok(LaunchedRemoteCli {
                flow: RelayFlow::OauthLoopback,
                authorize_url: parsed.authorize_url,
                local_port: Some(parsed.local_port),
                callback_path: Some(parsed.callback_path),
                remote_state: Some(parsed.remote_state),
                user_code: found_code,
                antigravity_flow_id: None,
                handle: Some(handle),
            })
        } else if looks_like_oauth_redirect {
            handle.cancel();
            bail!(
                "{} emitted an invalid or unsupported OAuth loopback URL (rejected instead of falling back to device code)",
                cli.label()
            );
        } else {
            let path_lower = parsed_url.path().to_ascii_lowercase();
            let valid_device_flow = found_code.is_some()
                || path_lower.contains("device")
                || path_lower.contains("activate");
            if !valid_device_flow {
                handle.cancel();
                bail!(
                    "{} emitted an unrecognized non-device sign-in URL",
                    cli.label()
                );
            }
            Ok(LaunchedRemoteCli {
                flow: RelayFlow::DeviceCode,
                authorize_url,
                local_port: None,
                callback_path: None,
                remote_state: None,
                user_code: found_code,
                antigravity_flow_id: None,
                handle: Some(handle),
            })
        }
    }
}

/// Strip ANSI CSI (`\x1b[...`) and OSC (`\x1b]...`) escape sequences before parsing
/// CLI login output so colored device-code URLs and user codes are extracted cleanly.
pub(crate) fn strip_ansi_sequences(line: &str) -> Zeroizing<String> {
    let mut out = Zeroizing::new(String::with_capacity(line.len()));
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.peek().copied() {
                Some('[') => {
                    let _ = chars.next();
                    for next in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    let _ = chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\u{07}' {
                            break;
                        }
                        if next == '\u{1b}' && chars.peek() == Some(&'\\') {
                            let _ = chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn extract_allowed_url(cli: RelayCli, line: &str) -> Option<String> {
    let cleaned = strip_ansi_sequences(line);
    cleaned
        .split_whitespace()
        .map(|word| word.trim_matches(|c: char| matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | ',' | '.')))
        .find(|word| word.starts_with("https://") && cli.allowed_authorize_url(word))
        .map(str::to_string)
}

fn extract_device_code(line: &str) -> Option<String> {
    let cleaned = strip_ansi_sequences(line);
    for raw in cleaned.split_whitespace() {
        let word = raw.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
        if let Some((left, right)) = word.split_once('-') {
            if left.len() >= 3
                && right.len() >= 3
                && word.len() <= 16
                && left.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                && right.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            {
                return Some(word.to_string());
            }
        }
    }
    None
}

struct ServerRelayAttempt {
    attempt_id: String,
    cli: RelayCli,
    flow: RelayFlow,
    local_port: Option<u16>,
    callback_path: Option<String>,
    remote_state: Option<Zeroizing<String>>,
    antigravity_flow_id: Option<String>,
    created_at: Instant,
    ttl: Duration,
    consumed: bool,
    phase: RelayPhase,
    error: Option<String>,
    handle: Option<Box<dyn RemoteCliHandle>>,
}

/// Remote `terminalx-serve` service backing the `auth-relay/1` capability.
pub struct AuthRelayService {
    launcher: Mutex<Arc<dyn RemoteCliLauncher>>,
    relay_ttl: Mutex<Duration>,
    attempts: Mutex<HashMap<String, ServerRelayAttempt>>,
    grants: EphemeralGrantStore,
}

impl AuthRelayService {
    pub fn new(workspace_identity: &str, runtime_generation: u64) -> Self {
        let mut digest = sha2::Sha256::new();
        use sha2::Digest;
        digest.update(workspace_identity.as_bytes());
        let id_hash = general_purpose::URL_SAFE_NO_PAD.encode(&digest.finalize()[..8]);
        let instance_salt = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let workspace_id = format!("ws-{id_hash}-{instance_salt}");
        Self::with_components(
            workspace_id,
            runtime_generation,
            Arc::new(ProductionCliLauncher),
            DEFAULT_RELAY_TTL,
            None,
        )
    }

    pub fn with_components(
        workspace_id: String,
        runtime_generation: u64,
        launcher: Arc<dyn RemoteCliLauncher>,
        relay_ttl: Duration,
        tmpfs_override: Option<PathBuf>,
    ) -> Self {
        Self {
            launcher: Mutex::new(launcher),
            relay_ttl: Mutex::new(relay_ttl.clamp(Duration::from_secs(1), MAX_RELAY_TTL)),
            attempts: Mutex::new(HashMap::new()),
            grants: EphemeralGrantStore::new(workspace_id, runtime_generation, tmpfs_override),
        }
    }

    #[cfg(test)]
    pub(crate) fn configure_for_tests(
        &self,
        launcher: Arc<dyn RemoteCliLauncher>,
        relay_ttl: Duration,
        tmpfs_override: Option<PathBuf>,
    ) {
        *self.launcher.lock().unwrap_or_else(|e| e.into_inner()) = launcher;
        *self.relay_ttl.lock().unwrap_or_else(|e| e.into_inner()) = relay_ttl;
        self.grants.set_tmpfs_override(tmpfs_override, false);
    }

    pub fn grant_store(&self) -> &EphemeralGrantStore {
        &self.grants
    }

    /// Advance runtime generation: rotates X25519 grant keypair and clears prior lent grants.
    pub fn set_generation(&self, generation: u64) {
        self.grants.set_generation(generation);
    }

    /// Dispatch any `auth-relay/1` JSON-RPC method from `WorkspaceRpc`.
    pub fn call(&self, method: &str, params: &Value) -> std::result::Result<Value, RpcError> {
        match method {
            "auth.relayStart" => self.rpc_relay_start(params),
            "auth.relayCallback" => self.rpc_relay_callback(params),
            "auth.relayStatus" => self.rpc_relay_status(params),
            "auth.relayCancel" => self.rpc_relay_cancel(params),
            "auth.grantKey" => serde_json::to_value(self.grants.key_info())
                .map_err(|e| RpcError::internal(e.to_string())),
            "auth.grantApply" => self.rpc_grant_apply(params),
            "auth.grantRevoke" => self.rpc_grant_revoke(params),
            _ => Err(RpcError::new("method_not_found", format!("{method} is not an auth-relay method"))),
        }
    }

    fn rpc_relay_start(&self, params: &Value) -> std::result::Result<Value, RpcError> {
        let cli_raw = params["cli"]
            .as_str()
            .ok_or_else(|| RpcError::invalid("cli is required"))?;
        let cli = RelayCli::parse(cli_raw)
            .ok_or_else(|| RpcError::invalid("unsupported cli for auth relay"))?;
        let account_id = params.get("accountId").and_then(Value::as_str);

        // Retire prior active attempts for this CLI under lock, then cancel their
        // handles AFTER releasing `self.attempts` so cancellation never blocks the registry.
        let stale_handles: Vec<Box<dyn RemoteCliHandle>> = {
            let mut guard = self.attempts.lock().unwrap_or_else(|e| e.into_inner());
            let stale: Vec<String> = guard
                .iter()
                .filter(|(_, existing)| existing.cli == cli)
                .map(|(id, _)| id.clone())
                .collect();
            let mut handles = Vec::new();
            for id in stale {
                if let Some(prev) = guard.remove(&id) {
                    if let Some(handle) = prev.handle {
                        handles.push(handle);
                    }
                }
            }
            handles
        };
        for handle in stale_handles {
            handle.cancel();
        }

        let launcher = self.launcher.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let ttl = *self.relay_ttl.lock().unwrap_or_else(|e| e.into_inner());
        let launched = launcher
            .launch(cli, account_id)
            .map_err(|e| RpcError::new("unavailable", e.to_string()))?;

        if !cli.allowed_authorize_url(&launched.authorize_url) {
            if let Some(handle) = launched.handle {
                handle.cancel();
            }
            return Err(RpcError::new("auth_failed", "CLI emitted an authorize URL outside its allowlist"));
        }

        let attempt_id = format!("auth-relay-{}", uuid::Uuid::new_v4().simple());
        let response = RelayStartResponse {
            attempt_id: attempt_id.clone(),
            cli: cli.id().to_string(),
            flow: launched.flow,
            authorize_url: launched.authorize_url,
            callback_path: launched.callback_path.clone(),
            remote_state: launched.remote_state.clone(),
            user_code: launched.user_code,
            expires_in_seconds: ttl.as_secs(),
        };

        let attempt = ServerRelayAttempt {
            attempt_id: attempt_id.clone(),
            cli,
            flow: launched.flow,
            local_port: launched.local_port,
            callback_path: launched.callback_path,
            remote_state: launched.remote_state.map(Zeroizing::new),
            antigravity_flow_id: launched.antigravity_flow_id,
            created_at: Instant::now(),
            ttl,
            consumed: false,
            phase: RelayPhase::Waiting,
            error: None,
            handle: launched.handle,
        };

        let mut guard = self.attempts.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(attempt_id, attempt);

        serde_json::to_value(response).map_err(|e| RpcError::internal(e.to_string()))
    }

    fn rpc_relay_callback(&self, params: &Value) -> std::result::Result<Value, RpcError> {
        let cb: ValidatedRelayCallback = serde_json::from_value(params.clone())
            .map_err(|_| RpcError::invalid("invalid auth.relayCallback parameters"))?;

        let (flow, local_port, callback_path, antigravity_flow_id, has_handle, validated_query) = {
            let mut guard = self.attempts.lock().unwrap_or_else(|e| e.into_inner());
            let attempt = guard
                .get_mut(&cb.attempt_id)
                .ok_or_else(|| RpcError::not_found("unknown auth relay attempt"))?;

            if attempt.consumed {
                return Err(RpcError::new("conflict", "auth relay callback already consumed"));
            }
            if attempt.created_at.elapsed() > attempt.ttl {
                attempt.phase = RelayPhase::Expired;
                if let Some(ref handle) = attempt.handle {
                    handle.cancel();
                }
                return Err(RpcError::new("auth_failed", "auth relay attempt expired"));
            }
            if matches!(attempt.phase, RelayPhase::Cancelled | RelayPhase::Expired | RelayPhase::Failed) {
                return Err(RpcError::new("conflict", "auth relay attempt is no longer active"));
            }

            if let Some(expected_path) = attempt.callback_path.as_deref() {
                if cb.callback_path != expected_path {
                    return Err(RpcError::invalid("callback path mismatch"));
                }
            }

            // Enforce identical callback parameter cardinality on the remote server too
            // (single `state` required when expected, at most one `code`/`error`/`iss`/`scope`/`error_description`,
            // never both `code` and `error`).
            let mut query_states: Vec<&str> = Vec::new();
            let mut code_count = 0usize;
            let mut error_count = 0usize;
            let mut iss_count = 0usize;
            let mut scope_count = 0usize;
            let mut error_desc_count = 0usize;
            let mut filtered_query: Vec<(String, String)> = Vec::new();
            for (k, v) in &cb.query {
                match k.as_str() {
                    "state" => query_states.push(v.as_str()),
                    "code" => {
                        if v.trim().is_empty() {
                            return Err(RpcError::invalid("empty code parameter in relay callback"));
                        }
                        code_count += 1;
                        filtered_query.push((k.clone(), v.clone()));
                    }
                    "error" => {
                        if v.trim().is_empty() {
                            return Err(RpcError::invalid("empty error parameter in relay callback"));
                        }
                        error_count += 1;
                        filtered_query.push((k.clone(), v.clone()));
                    }
                    "iss" => {
                        iss_count += 1;
                        filtered_query.push((k.clone(), v.clone()));
                    }
                    "scope" => {
                        scope_count += 1;
                        filtered_query.push((k.clone(), v.clone()));
                    }
                    "error_description" => {
                        error_desc_count += 1;
                        filtered_query.push((k.clone(), v.clone()));
                    }
                    _ => {}
                }
            }
            if query_states.len() > 1
                || code_count > 1
                || error_count > 1
                || iss_count > 1
                || scope_count > 1
                || error_desc_count > 1
            {
                return Err(RpcError::invalid("duplicate parameters in relay callback"));
            }
            if code_count > 0 && error_count > 0 {
                return Err(RpcError::invalid("conflicting code and error parameters in relay callback"));
            }
            if attempt.flow == RelayFlow::OauthLoopback && code_count == 0 && error_count == 0 {
                return Err(RpcError::invalid("relay callback must include code or error"));
            }
            if let (Some(restored), Some(q_state)) = (cb.restored_state.as_deref(), query_states.first().copied()) {
                let eq = restored.len() == q_state.len()
                    && bool::from(restored.as_bytes().ct_eq(q_state.as_bytes()));
                if !eq {
                    return Err(RpcError::new("auth_failed", "OAuth state mismatch between restoredState and query"));
                }
            }

            if let Some(expected_state) = attempt.remote_state.as_ref() {
                if query_states.len() != 1 {
                    return Err(RpcError::new("auth_failed", "OAuth callback query is missing required state"));
                }
                let q_state = query_states[0];
                let eq = q_state.len() == expected_state.len()
                    && bool::from(q_state.as_bytes().ct_eq(expected_state.as_bytes()));
                if !eq {
                    return Err(RpcError::new("auth_failed", "OAuth state mismatch"));
                }
                filtered_query.push(("state".to_string(), expected_state.to_string()));
            } else if let Some(q_state) = query_states.first() {
                filtered_query.push(("state".to_string(), (*q_state).to_string()));
            }

            // Single-use latch set before releasing lock and performing local loopback HTTP forward.
            attempt.consumed = true;
            attempt.phase = RelayPhase::Relaying;
            (
                attempt.flow,
                attempt.local_port,
                attempt.callback_path.clone(),
                attempt.antigravity_flow_id.clone(),
                attempt.handle.is_some(),
                filtered_query,
            )
        };

        let result = match flow {
            RelayFlow::OauthLoopback => {
                let port = local_port
                    .ok_or_else(|| RpcError::internal("missing server-side loopback port"))?;
                let path = callback_path
                    .as_deref()
                    .ok_or_else(|| RpcError::internal("missing server-side callback path"))?;
                let status = forward_to_local_loopback(port, path, &validated_query)
                    .map_err(|e| RpcError::new("unavailable", e.to_string()))?;
                // When a real remote CLI child handle is running, keep phase `Relaying`
                // until `rpc_relay_status` observes clean CLI exit / credential completion
                // instead of treating an HTTP 2xx/3xx callback response as final auth success.
                let phase = if !(200..400).contains(&status) {
                    RelayPhase::Failed
                } else if has_handle {
                    RelayPhase::Relaying
                } else {
                    RelayPhase::Completed
                };
                if let Ok(mut guard) = self.attempts.lock() {
                    if let Some(attempt) = guard.get_mut(&cb.attempt_id) {
                        attempt.phase = phase;
                        if phase == RelayPhase::Failed {
                            attempt.error = Some(format!("local CLI callback returned HTTP {status}"));
                        }
                    }
                }
                RelayCallbackResult {
                    attempt_id: cb.attempt_id,
                    phase,
                    status_code: Some(status),
                }
            }
            RelayFlow::CodeExchange => {
                let fid = antigravity_flow_id
                    .ok_or_else(|| RpcError::internal("missing Antigravity flow id"))?;
                let response_text = cb
                    .exchange_response
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| RpcError::invalid("exchangeResponse is required for codeExchange flow"))?;
                crate::agent_accounts::antigravity_login::complete_sign_in(&fid, response_text)
                    .map_err(|e| RpcError::invalid(e.to_string()))?;
                if let Ok(mut guard) = self.attempts.lock() {
                    if let Some(attempt) = guard.get_mut(&cb.attempt_id) {
                        attempt.phase = RelayPhase::Relaying;
                    }
                }
                RelayCallbackResult {
                    attempt_id: cb.attempt_id,
                    phase: RelayPhase::Relaying,
                    status_code: None,
                }
            }
            RelayFlow::DeviceCode => {
                return Err(RpcError::invalid("deviceCode flow does not accept callbacks"));
            }
        };

        serde_json::to_value(result).map_err(|e| RpcError::internal(e.to_string()))
    }

    fn rpc_relay_status(&self, params: &Value) -> std::result::Result<Value, RpcError> {
        let attempt_id = params.get("attemptId").and_then(Value::as_str);
        let Some(id) = attempt_id else {
            return serde_json::to_value(RelayStatusResponse {
                attempt_id: None,
                cli: None,
                phase: RelayPhase::Completed,
                error: None,
            })
            .map_err(|e| RpcError::internal(e.to_string()));
        };
        let (response, expired_handle) = {
            let mut guard = self.attempts.lock().unwrap_or_else(|e| e.into_inner());
            let attempt = guard
                .get_mut(id)
                .ok_or_else(|| RpcError::not_found("unknown auth relay attempt"))?;

            let mut expired_handle = None;
            if matches!(attempt.phase, RelayPhase::Waiting | RelayPhase::Relaying) {
                if attempt.created_at.elapsed() > attempt.ttl {
                    attempt.phase = RelayPhase::Expired;
                    expired_handle = attempt.handle.take();
                } else if let Some(ref handle) = attempt.handle {
                    let live = handle.phase();
                    if live != RelayPhase::Waiting {
                        attempt.phase = live;
                    }
                }
            }
            (
                RelayStatusResponse {
                    attempt_id: Some(attempt.attempt_id.clone()),
                    cli: Some(attempt.cli.id().to_string()),
                    phase: attempt.phase,
                    error: attempt.error.clone(),
                },
                expired_handle,
            )
        };
        if let Some(handle) = expired_handle {
            handle.cancel();
        }
        serde_json::to_value(response).map_err(|e| RpcError::internal(e.to_string()))
    }

    fn rpc_relay_cancel(&self, params: &Value) -> std::result::Result<Value, RpcError> {
        let attempt_id = params["attemptId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| RpcError::invalid("attemptId is required"))?;
        let removed = {
            let mut guard = self.attempts.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(attempt_id)
        };
        let Some(mut attempt) = removed else {
            return serde_json::to_value(RelayStatusResponse {
                attempt_id: Some(attempt_id.to_string()),
                cli: None,
                phase: RelayPhase::Cancelled,
                error: None,
            })
            .map_err(|e| RpcError::internal(e.to_string()));
        };
        if let Some(handle) = attempt.handle.take() {
            handle.cancel();
        }
        attempt.phase = RelayPhase::Cancelled;
        serde_json::to_value(RelayStatusResponse {
            attempt_id: Some(attempt.attempt_id),
            cli: Some(attempt.cli.id().to_string()),
            phase: RelayPhase::Cancelled,
            error: None,
        })
        .map_err(|e| RpcError::internal(e.to_string()))
    }

    fn rpc_grant_apply(&self, params: &Value) -> std::result::Result<Value, RpcError> {
        let grant_val = params.get("grant").unwrap_or(params);
        let sealed: SealedGrant = serde_json::from_value(grant_val.clone())
            .map_err(|_| RpcError::invalid("invalid sealed ephemeral grant"))?;
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let summary = self.grants.apply_sealed_grant(&sealed, now_ms)?;
        serde_json::to_value(summary).map_err(|e| RpcError::internal(e.to_string()))
    }

    fn rpc_grant_revoke(&self, params: &Value) -> std::result::Result<Value, RpcError> {
        let provider_raw = params["provider"]
            .as_str()
            .ok_or_else(|| RpcError::invalid("provider is required"))?;
        let provider = RelayCli::parse(provider_raw)
            .ok_or_else(|| RpcError::invalid("unsupported grant provider"))?;
        let summary = self.grants.revoke(provider);
        serde_json::to_value(summary).map_err(|e| RpcError::internal(e.to_string()))
    }
}

/// Forward ONLY the validated callback to the remote host's own `127.0.0.1:<port><path>`.
fn forward_to_local_loopback(port: u16, path: &str, query: &[(String, String)]) -> Result<u16> {
    ensure!(port >= 1024, "loopback port must be unprivileged");
    ensure!(valid_callback_path(path), "invalid callback path");
    let mut target = url::Url::parse(&format!("http://127.0.0.1:{port}{path}"))
        .context("build local loopback callback URL")?;
    {
        let mut pairs = target.query_pairs_mut();
        pairs.clear();
        for (k, v) in query {
            pairs.append_pair(k, v);
        }
    }
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(10))
        .redirects(0)
        .build();
    match agent.get(target.as_str()).call() {
        Ok(resp) => Ok(resp.status()),
        Err(ureq::Error::Status(status, _)) => Ok(status),
        Err(ureq::Error::Transport(err)) => bail!("local loopback callback forward failed: {err}"),
    }
}

#[cfg(test)]
#[path = "auth_relay_tests.rs"]
mod tests;
