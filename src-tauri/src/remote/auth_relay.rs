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
    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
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
    desktop_state: Zeroizing<String>,
    remote_state: Zeroizing<String>,
    browser_authorize_url: String,
    created_at: Instant,
    ttl: Duration,
    consumed: bool,
}

impl StateSwapSession {
    /// Construct a new desktop-owned state-swap session and rewrite the
    /// authorize URL for the local browser with `desktop_state` and the
    /// desktop's one-shot loopback port.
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
        let mut restored_query: Vec<(String, String)> = Vec::new();

        for (k, v) in parsed.query_pairs() {
            let key_str = k.into_owned();
            let val_str = v.into_owned();
            if key_str == "state" {
                incoming_states.push(val_str);
            } else if key_str == "iss" {
                // RFC 9207 issuer check: must be HTTPS on an allowlisted host.
                let Ok(iss_url) = url::Url::parse(&val_str) else {
                    return Err(CallbackRejection::InvalidIssuer);
                };
                if iss_url.scheme() != "https"
                    || iss_url.host_str().is_none_or(|host| !self.cli.host_allowed(host))
                {
                    return Err(CallbackRejection::InvalidIssuer);
                }
                restored_query.push((key_str, val_str));
            } else {
                if key_str == "code" && !val_str.trim().is_empty() {
                    incoming_codes.push(val_str.clone());
                } else if key_str == "error" && !val_str.trim().is_empty() {
                    incoming_errors.push(val_str.clone());
                }
                restored_query.push((key_str, val_str));
            }
        }

        if incoming_states.len() != 1 {
            return Err(CallbackRejection::CsrfStateMismatch);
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
    let pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();

    let local_redirect = format!("http://127.0.0.1:{local_port}{callback_path}");
    let mut replaced_state = false;
    {
        let mut serializer = parsed.query_pairs_mut();
        serializer.clear();
        for (k, v) in pairs {
            if k == "state" {
                serializer.append_pair("state", desktop_state);
                replaced_state = true;
            } else if k == "redirect_uri" {
                if let Ok(redirect) = url::Url::parse(&v) {
                    if redirect.scheme() == "http"
                        && redirect
                            .host_str()
                            .is_some_and(|h| matches!(h, "127.0.0.1" | "localhost" | "[::1]"))
                    {
                        serializer.append_pair("redirect_uri", &local_redirect);
                    } else {
                        serializer.append_pair(&k, &v);
                    }
                } else {
                    serializer.append_pair(&k, &v);
                }
            } else {
                serializer.append_pair(&k, &v);
            }
        }
        if !replaced_state {
            serializer.append_pair("state", desktop_state);
        }
    }
    Ok(parsed.into())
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

fn has_access_credential(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            let lower = k.to_ascii_lowercase();
            let looks_like_access = matches!(
                lower.as_str(),
                "accesstoken" | "access_token" | "apikey" | "api_key" | "idtoken" | "id_token" | "openai_api_key"
            );
            if looks_like_access {
                v.as_str().is_some_and(|s| !s.trim().is_empty())
            } else {
                has_access_credential(v)
            }
        }),
        Value::Array(items) => items.iter().any(has_access_credential),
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
        has_access_credential(&stripped),
        "ephemeral grant must include a non-empty access credential"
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
    /// Zeroized in-memory JSON payload (never includes refresh tokens).
    material_json: Zeroizing<Vec<u8>>,
    /// Tmpfs file written with 0600 permissions, removed on replace/revoke/drop.
    tmpfs_file: PathBuf,
}

impl Drop for ActiveLentGrant {
    fn drop(&mut self) {
        cloud_grants::remove_if_present(&self.tmpfs_file);
    }
}

/// Remote-side Path B store: X25519 grant keypair, tmpfs-only placement,
/// anti-rollback epoch tracking, and zeroized active grants.
pub struct EphemeralGrantStore {
    workspace_id: String,
    runtime_generation: u64,
    recipient_secret: StaticSecret,
    recipient_public: [u8; 32],
    tmpfs_override: Mutex<Option<PathBuf>>,
    disable_system_tmpfs: std::sync::atomic::AtomicBool,
    state: Mutex<GrantStoreState>,
}

#[derive(Default)]
struct GrantStoreState {
    highest_epoch: HashMap<String, u64>,
    active: HashMap<RelayCli, ActiveLentGrant>,
}

impl EphemeralGrantStore {
    pub fn new(workspace_id: String, runtime_generation: u64, tmpfs_override: Option<PathBuf>) -> Self {
        let recipient_secret = StaticSecret::random_from_rng(OsRng);
        let recipient_public = PublicKey::from(&recipient_secret).to_bytes();
        Self {
            workspace_id,
            runtime_generation,
            recipient_secret,
            recipient_public,
            tmpfs_override: Mutex::new(tmpfs_override),
            disable_system_tmpfs: std::sync::atomic::AtomicBool::new(false),
            state: Mutex::new(GrantStoreState::default()),
        }
    }

    #[cfg(test)]
    pub(crate) fn set_tmpfs_override(&self, dir: Option<PathBuf>, disable_system: bool) {
        *self.tmpfs_override.lock().unwrap_or_else(|e| e.into_inner()) = dir;
        self.disable_system_tmpfs
            .store(disable_system, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn key_info(&self) -> AuthGrantKeyInfo {
        AuthGrantKeyInfo {
            v: 1,
            alg: cloud_grants::ALG.to_string(),
            workspace_id: self.workspace_id.clone(),
            runtime_generation: self.runtime_generation,
            grant_public_key_b64: general_purpose::STANDARD.encode(self.recipient_public),
            key_thumbprint: cloud_grants::thumbprint(&self.recipient_public),
            tmpfs_available: self.resolve_tmpfs_dir().is_some(),
            max_ttl_seconds: MAX_LENT_GRANT_TTL_SECS,
        }
    }

    /// Resolve a tmpfs-only private directory (`0700`). Never falls back to
    /// persistent home/config directories.
    pub fn resolve_tmpfs_dir(&self) -> Option<PathBuf> {
        let candidates = self.tmpfs_candidates();
        for base in candidates {
            let scoped = base.join("lent-grants");
            if cloud_grants::prepare_private_dir(&base).is_ok()
                && cloud_grants::prepare_private_dir(&scoped).is_ok()
            {
                return Some(scoped);
            }
        }
        None
    }

    fn tmpfs_candidates(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Some(dir) = self.tmpfs_override.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            out.push(dir);
            return out;
        }
        if self.disable_system_tmpfs.load(std::sync::atomic::Ordering::Relaxed) {
            return out;
        }
        if let Ok(override_dir) = std::env::var(AUTH_RELAY_TMPFS_ENV) {
            let trimmed = override_dir.trim();
            if !trimmed.is_empty() {
                out.push(PathBuf::from(trimmed));
            }
        }
        let shm = Path::new("/dev/shm");
        if shm.is_dir() {
            #[cfg(unix)]
            let user_num = unsafe { libc::geteuid() };
            #[cfg(not(unix))]
            let user_num = 0u32;
            out.push(shm.join(format!("terminalx-auth-{user_num}")));
        }
        if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                out.push(Path::new(trimmed).join("terminalx-auth"));
            }
        }
        out
    }

    pub fn apply_sealed_grant(&self, sealed: &SealedGrant, now_ms: u64) -> std::result::Result<AppliedGrantSummary, RpcError> {
        let expected_thumbprint = cloud_grants::thumbprint(&self.recipient_public);
        let header = &sealed.header;
        if header.workspace_id != self.workspace_id {
            return Err(RpcError::forbidden("grant workspace mismatch"));
        }
        if header.runtime_generation != self.runtime_generation {
            return Err(RpcError::new("conflict", "grant runtime generation mismatch"));
        }
        if header.key_thumbprint != expected_thumbprint {
            return Err(RpcError::forbidden("grant recipient thumbprint mismatch"));
        }
        let Some(provider) = RelayCli::parse(&header.provider) else {
            return Err(RpcError::invalid("unsupported grant provider"));
        };
        if header.epoch == 0 {
            return Err(RpcError::invalid("grant epoch must be positive"));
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

        // Open AEAD sealed envelope with full AAD verification.
        let plaintext = cloud_grants::open(&self.recipient_secret, sealed)
            .map_err(|_| RpcError::new("auth_failed", "ephemeral grant failed cryptographic verification"))?;

        let parsed: Value = serde_json::from_slice(&plaintext)
            .map_err(|_| RpcError::invalid("ephemeral grant plaintext is not valid JSON"))?;

        // Defense in depth: strictly reject any payload carrying refresh tokens.
        if contains_non_empty_refresh_field(&parsed) {
            return Err(RpcError::invalid("refresh tokens are strictly forbidden in ephemeral grants"));
        }

        let material = parsed
            .get("material")
            .unwrap_or(&parsed);
        let stripped = strip_refresh_fields(material);
        if !has_access_credential(&stripped) {
            return Err(RpcError::invalid("ephemeral grant lacks an access credential"));
        }

        let Some(tmpfs_dir) = self.resolve_tmpfs_dir() else {
            return Err(RpcError::new(
                "unavailable",
                "no private tmpfs directory (/dev/shm or XDG_RUNTIME_DIR) is available; refusing persistent disk storage",
            ));
        };

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let epoch_scope = format!("{}:{}", provider.id(), header.credential_id);
        if let Some(&highest) = guard.highest_epoch.get(&epoch_scope) {
            if header.epoch <= highest {
                return Err(RpcError::new("conflict", "ephemeral grant anti-rollback epoch rejected"));
            }
        }

        // Serialize stripped material into tmpfs-only 0600 file.
        let disk_payload = json!({
            "v": 1,
            "provider": provider.id(),
            "credentialId": header.credential_id,
            "grantId": header.grant_id,
            "epoch": header.epoch,
            "expiresAt": header.expires_at,
            "ephemeral": true,
            "material": stripped,
        });
        let disk_bytes = Zeroizing::new(
            serde_json::to_vec(&disk_payload).map_err(|e| RpcError::internal(e.to_string()))?,
        );
        let file_path = tmpfs_dir.join(format!("{}.json", provider.id()));
        cloud_grants::write_private(&file_path, &disk_bytes)
            .map_err(|e| RpcError::internal(e.to_string()))?;

        guard.highest_epoch.insert(epoch_scope, header.epoch);
        let active = ActiveLentGrant {
            provider,
            credential_id: header.credential_id.clone(),
            grant_id: header.grant_id.clone(),
            epoch: header.epoch,
            expires_at: header.expires_at,
            material_json: disk_bytes,
            tmpfs_file: file_path,
        };
        // Dropping any prior entry for this provider zeroizes its in-memory bytes;
        // overwrite only after the new file is atomically renamed in place so we
        // don't delete the newly written file!
        if let Some(mut old) = guard.active.remove(&provider) {
            old.tmpfs_file = PathBuf::new();
            drop(old);
        }
        guard.active.insert(provider, active);

        Ok(AppliedGrantSummary {
            provider: provider.id().to_string(),
            credential_id: header.credential_id.clone(),
            grant_id: header.grant_id.clone(),
            epoch: header.epoch,
            expires_at: header.expires_at,
            tmpfs_backed: true,
        })
    }

    pub fn revoke(&self, provider: RelayCli) -> RevokedGrantSummary {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let revoked = guard.active.remove(&provider).is_some();
        RevokedGrantSummary {
            provider: provider.id().to_string(),
            revoked,
        }
    }

    /// Inspect the tmpfs path of an active lent grant (for tests/diagnostics).
    pub fn active_tmpfs_path(&self, provider: RelayCli) -> Option<PathBuf> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active.get(&provider).map(|g| g.tmpfs_file.clone())
    }

    /// Inspect active grant metadata without exposing secret bytes.
    pub fn active_summary(&self, provider: RelayCli) -> Option<AppliedGrantSummary> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active.get(&provider).map(|g| AppliedGrantSummary {
            provider: g.provider.id().to_string(),
            credential_id: g.credential_id.clone(),
            grant_id: g.grant_id.clone(),
            epoch: g.epoch,
            expires_at: g.expires_at,
            tmpfs_backed: true,
        })
    }

    /// Read in-memory zeroized bytes length (for tests verifying zeroize/drop).
    #[cfg(test)]
    pub(crate) fn active_material_len(&self, provider: RelayCli) -> Option<usize> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active.get(&provider).map(|g| g.material_json.len())
    }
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

struct AntigravityCliHandle;

impl RemoteCliHandle for AntigravityCliHandle {
    fn phase(&self) -> RelayPhase {
        match crate::agent_accounts::antigravity_login::sign_in_status().phase.as_str() {
            "signed_in" => RelayPhase::Completed,
            "verifying" => RelayPhase::Relaying,
            "cancelled" => RelayPhase::Cancelled,
            "failed" => RelayPhase::Failed,
            _ => RelayPhase::Waiting,
        }
    }

    fn cancel(&self) {
        let _ = crate::agent_accounts::antigravity_login::cancel_sign_in();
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
                antigravity_flow_id: Some(flow_id),
                handle: Some(Box::new(AntigravityCliHandle)),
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
        } else {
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

fn extract_allowed_url(cli: RelayCli, line: &str) -> Option<String> {
    line.split(|c: char| c.is_whitespace() || c == '\u{1b}')
        .map(|word| word.trim_matches(|c: char| matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | ',' | '.')))
        .find(|word| word.starts_with("https://") && cli.allowed_authorize_url(word))
        .map(str::to_string)
}

fn extract_device_code(line: &str) -> Option<String> {
    for raw in line.split(|c: char| c.is_whitespace() || c == '\u{1b}') {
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
    pub fn new(runtime_generation: u64) -> Self {
        let workspace_id = format!("runtime-gen-{runtime_generation}");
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
        // Cancel any prior active attempt for the same CLI so only one runs at a time.
        let stale: Vec<String> = guard
            .iter()
            .filter(|(_, existing)| existing.cli == cli)
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            if let Some(prev) = guard.remove(&id) {
                if let Some(handle) = prev.handle {
                    handle.cancel();
                }
            }
        }
        guard.insert(attempt_id, attempt);

        serde_json::to_value(response).map_err(|e| RpcError::internal(e.to_string()))
    }

    fn rpc_relay_callback(&self, params: &Value) -> std::result::Result<Value, RpcError> {
        let cb: ValidatedRelayCallback = serde_json::from_value(params.clone())
            .map_err(|_| RpcError::invalid("invalid auth.relayCallback parameters"))?;

        let (flow, local_port, callback_path, antigravity_flow_id) = {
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
            if let Some(expected_state) = attempt.remote_state.as_ref() {
                let supplied = cb
                    .restored_state
                    .as_deref()
                    .or_else(|| {
                        cb.query
                            .iter()
                            .find(|(k, _)| k == "state")
                            .map(|(_, v)| v.as_str())
                    })
                    .unwrap_or("");
                let eq = supplied.len() == expected_state.len()
                    && bool::from(supplied.as_bytes().ct_eq(expected_state.as_bytes()));
                if !eq {
                    return Err(RpcError::new("auth_failed", "OAuth state mismatch"));
                }
            }

            // Single-use latch set before releasing lock and performing local loopback HTTP forward.
            attempt.consumed = true;
            attempt.phase = RelayPhase::Relaying;
            (
                attempt.flow,
                attempt.local_port,
                attempt.callback_path.clone(),
                attempt.antigravity_flow_id.clone(),
            )
        };

        let result = match flow {
            RelayFlow::OauthLoopback => {
                let port = local_port
                    .ok_or_else(|| RpcError::internal("missing server-side loopback port"))?;
                let path = callback_path
                    .as_deref()
                    .ok_or_else(|| RpcError::internal("missing server-side callback path"))?;
                let status = forward_to_local_loopback(port, path, &cb.query)
                    .map_err(|e| RpcError::new("unavailable", e.to_string()))?;
                let phase = if (200..400).contains(&status) {
                    RelayPhase::Completed
                } else {
                    RelayPhase::Failed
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
        let mut guard = self.attempts.lock().unwrap_or_else(|e| e.into_inner());
        let Some(id) = attempt_id else {
            return serde_json::to_value(RelayStatusResponse {
                attempt_id: None,
                cli: None,
                phase: RelayPhase::Completed,
                error: None,
            })
            .map_err(|e| RpcError::internal(e.to_string()));
        };
        let attempt = guard
            .get_mut(id)
            .ok_or_else(|| RpcError::not_found("unknown auth relay attempt"))?;

        if matches!(attempt.phase, RelayPhase::Waiting | RelayPhase::Relaying) {
            if attempt.created_at.elapsed() > attempt.ttl {
                attempt.phase = RelayPhase::Expired;
                if let Some(ref handle) = attempt.handle {
                    handle.cancel();
                }
            } else if let Some(ref handle) = attempt.handle {
                let live = handle.phase();
                if live != RelayPhase::Waiting {
                    attempt.phase = live;
                }
            }
        }

        serde_json::to_value(RelayStatusResponse {
            attempt_id: Some(attempt.attempt_id.clone()),
            cli: Some(attempt.cli.id().to_string()),
            phase: attempt.phase,
            error: attempt.error.clone(),
        })
        .map_err(|e| RpcError::internal(e.to_string()))
    }

    fn rpc_relay_cancel(&self, params: &Value) -> std::result::Result<Value, RpcError> {
        let attempt_id = params["attemptId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| RpcError::invalid("attemptId is required"))?;
        let mut guard = self.attempts.lock().unwrap_or_else(|e| e.into_inner());
        let Some(mut attempt) = guard.remove(attempt_id) else {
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
