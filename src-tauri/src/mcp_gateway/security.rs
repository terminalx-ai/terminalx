//! Security primitives for the centralized shared loopback MCP gateway.
//!
//! Enforces three layers of defense-in-depth for the local `127.0.0.1` gateway:
//! 1. **Per-session HMAC-SHA256 bearer tokens** verified in constant time via
//!    `subtle::ConstantTimeEq`, with immediate per-session revocation and
//!    `zeroize` cleanup of the signing key on drop.
//! 2. **Strict `Host` header validation** rejecting DNS rebinding attacks
//!    (accepting only exact loopback host + bound port).
//! 3. **Strict `Origin` & `Sec-Fetch-Site` validation** rejecting cross-origin
//!    or browser-initiated requests against loopback.

use std::collections::HashMap;
use std::sync::RwLock;

use base64::Engine;
use hmac::{Hmac, Mac};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

type HmacSha256 = Hmac<Sha256>;

/// Wire prefix for gateway session bearer tokens.
pub const TOKEN_PREFIX: &str = "txgw1";

/// Default lifetime for an issued per-session gateway token (12 hours).
pub const DEFAULT_SESSION_TOKEN_TTL_MS: u64 = 12 * 60 * 60 * 1000;

/// Security validation failures surfaced by the loopback gateway middleware.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SecurityError {
    #[error("Missing or invalid Host header for loopback MCP gateway")]
    ForbiddenHost,
    #[error("Browser Origin / cross-site requests are not permitted on the loopback MCP gateway")]
    CrossOriginRejected,
    #[error("Missing or malformed Authorization bearer token")]
    MissingBearerToken,
    #[error("Invalid or tampered gateway bearer token")]
    InvalidBearerToken,
    #[error("Gateway bearer token has expired")]
    ExpiredBearerToken,
    #[error("Gateway bearer token has been revoked")]
    RevokedBearerToken,
}

impl SecurityError {
    pub fn http_status(&self) -> axum::http::StatusCode {
        match self {
            Self::ForbiddenHost | Self::CrossOriginRejected => {
                axum::http::StatusCode::FORBIDDEN
            }
            Self::MissingBearerToken
            | Self::InvalidBearerToken
            | Self::ExpiredBearerToken
            | Self::RevokedBearerToken => axum::http::StatusCode::UNAUTHORIZED,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::ForbiddenHost => "forbidden_host",
            Self::CrossOriginRejected => "cross_origin_rejected",
            Self::MissingBearerToken => "missing_bearer_token",
            Self::InvalidBearerToken => "invalid_bearer_token",
            Self::ExpiredBearerToken => "expired_bearer_token",
            Self::RevokedBearerToken => "revoked_bearer_token",
        }
    }
}

/// Validate the HTTP `Host` header strictly against the gateway's bound
/// loopback port to neutralize DNS rebinding attacks.
pub fn validate_host_header(host: Option<&str>, bound_port: u16) -> Result<(), SecurityError> {
    let raw = host.map(str::trim).filter(|h| !h.is_empty()).ok_or(SecurityError::ForbiddenHost)?;
    if raw.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        || raw.contains(['@', '/', '?', '#'])
    {
        return Err(SecurityError::ForbiddenHost);
    }

    let (hostname, port_str) = if let Some(rest) = raw.strip_prefix('[') {
        let (ipv6, after) = rest.split_once("]:").ok_or(SecurityError::ForbiddenHost)?;
        (format!("[{ipv6}]"), after)
    } else {
        let (h, p) = raw.rsplit_once(':').ok_or(SecurityError::ForbiddenHost)?;
        if h.contains(':') {
            return Err(SecurityError::ForbiddenHost);
        }
        (h.to_string(), p)
    };

    let parsed_port: u16 = port_str.parse().map_err(|_| SecurityError::ForbiddenHost)?;
    if parsed_port != bound_port {
        return Err(SecurityError::ForbiddenHost);
    }

    let is_loopback_host = hostname == "127.0.0.1"
        || hostname == "[::1]"
        || hostname.eq_ignore_ascii_case("localhost");
    if !is_loopback_host {
        return Err(SecurityError::ForbiddenHost);
    }

    Ok(())
}

/// Reject browser-originated requests (`Origin` header present, or
/// `Sec-Fetch-Site` indicating cross-site / same-site / same-origin browser
/// fetch). Native MCP CLI clients and local runtime callers never send browser
/// `Origin` headers.
pub fn validate_origin_headers(
    origin: Option<&str>,
    sec_fetch_site: Option<&str>,
) -> Result<(), SecurityError> {
    if origin.is_some() {
        return Err(SecurityError::CrossOriginRejected);
    }
    if let Some(site) = sec_fetch_site.map(str::trim).filter(|s| !s.is_empty()) {
        if !site.eq_ignore_ascii_case("none") {
            return Err(SecurityError::CrossOriginRejected);
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TokenClaims {
    sid: String,
    jti: String,
    iat: u64,
    exp: u64,
}

#[derive(Debug, Clone)]
struct ActiveTokenRecord {
    session_id: String,
    workspace_dir: Option<std::path::PathBuf>,
    expires_at_ms: u64,
}

/// Newly issued per-session bearer token returned to the authorized launcher.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedSessionToken {
    pub token_id: String,
    pub session_id: String,
    pub bearer_token: String,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
}

/// Verified token identity attached to an authenticated gateway request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedSessionToken {
    pub token_id: String,
    pub session_id: String,
    pub workspace_dir: Option<std::path::PathBuf>,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
}

/// Per-session HMAC-SHA256 token issuer & constant-time verifier.
pub struct SessionTokenAuthority {
    signing_key: Zeroizing<[u8; 32]>,
    active_tokens: RwLock<HashMap<String, ActiveTokenRecord>>,
}

impl Default for SessionTokenAuthority {
    fn default() -> Self {
        Self::new_random()
    }
}

impl SessionTokenAuthority {
    /// Generate a fresh 256-bit OS-random HMAC-SHA256 signing key.
    pub fn new_random() -> Self {
        let mut key = Zeroizing::new([0u8; 32]);
        OsRng.fill_bytes(&mut *key);
        Self {
            signing_key: key,
            active_tokens: RwLock::new(HashMap::new()),
        }
    }

    /// Construct an authority with a deterministic 32-byte key (tests only).
    #[cfg(test)]
    pub fn from_test_key(key: [u8; 32]) -> Self {
        Self {
            signing_key: Zeroizing::new(key),
            active_tokens: RwLock::new(HashMap::new()),
        }
    }

    /// Issue a new per-session HMAC-SHA256 bearer token valid for `ttl_ms`.
    pub fn issue_session_token(
        &self,
        session_id: &str,
        ttl_ms: u64,
        now_ms: u64,
    ) -> anyhow::Result<IssuedSessionToken> {
        self.issue_session_token_for_workspace(session_id, None, ttl_ms, now_ms)
    }

    /// Issue a new per-session HMAC-SHA256 bearer token optionally bound to the
    /// calling session's workspace directory for per-project security policy
    /// enforcement.
    pub fn issue_session_token_for_workspace(
        &self,
        session_id: &str,
        workspace_dir: Option<std::path::PathBuf>,
        ttl_ms: u64,
        now_ms: u64,
    ) -> anyhow::Result<IssuedSessionToken> {
        let sid = session_id.trim();
        anyhow::ensure!(!sid.is_empty(), "session_id cannot be empty");
        anyhow::ensure!(ttl_ms > 0, "token ttl_ms must be positive");

        let mut jti_bytes = [0u8; 16];
        OsRng.fill_bytes(&mut jti_bytes);
        let token_id = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(jti_bytes);
        let expires_at_ms = now_ms.saturating_add(ttl_ms);

        let claims = TokenClaims {
            sid: sid.to_string(),
            jti: token_id.clone(),
            iat: now_ms,
            exp: expires_at_ms,
        };
        let payload_json = serde_json::to_vec(&claims)?;
        let payload_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload_json);
        let signing_input = format!("{TOKEN_PREFIX}.{payload_b64}");
        let tag = self.compute_mac(signing_input.as_bytes());
        let tag_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(tag);
        let bearer_token = format!("{signing_input}.{tag_b64}");

        self.active_tokens
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                token_id.clone(),
                ActiveTokenRecord {
                    session_id: sid.to_string(),
                    workspace_dir,
                    expires_at_ms,
                },
            );

        Ok(IssuedSessionToken {
            token_id,
            session_id: sid.to_string(),
            bearer_token,
            issued_at_ms: now_ms,
            expires_at_ms,
        })
    }

    /// Verify an HTTP `Authorization: Bearer <token>` header in constant time.
    pub fn verify_authorization_header(
        &self,
        authorization: Option<&str>,
        now_ms: u64,
    ) -> Result<VerifiedSessionToken, SecurityError> {
        let raw = authorization
            .map(str::trim)
            .ok_or(SecurityError::MissingBearerToken)?;
        let token = raw
            .strip_prefix("Bearer ")
            .or_else(|| raw.strip_prefix("bearer "))
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .ok_or(SecurityError::MissingBearerToken)?;
        self.verify_token(token, now_ms)
    }

    /// Verify a raw `txgw1.<payload>.<mac>` token using constant-time HMAC
    /// comparison via `subtle::ConstantTimeEq`.
    pub fn verify_token(
        &self,
        token: &str,
        now_ms: u64,
    ) -> Result<VerifiedSessionToken, SecurityError> {
        let mut parts = token.split('.');
        let prefix = parts.next().ok_or(SecurityError::InvalidBearerToken)?;
        let payload_b64 = parts.next().ok_or(SecurityError::InvalidBearerToken)?;
        let tag_b64 = parts.next().ok_or(SecurityError::InvalidBearerToken)?;
        if parts.next().is_some() || prefix != TOKEN_PREFIX || payload_b64.is_empty() || tag_b64.is_empty() {
            return Err(SecurityError::InvalidBearerToken);
        }

        let provided_tag = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(tag_b64)
            .map_err(|_| SecurityError::InvalidBearerToken)?;
        let signing_input = format!("{prefix}.{payload_b64}");
        let expected_tag = self.compute_mac(signing_input.as_bytes());

        // Constant-time MAC verification via `subtle`.
        if provided_tag.len() != expected_tag.len()
            || !bool::from(provided_tag.as_slice().ct_eq(expected_tag.as_slice()))
        {
            return Err(SecurityError::InvalidBearerToken);
        }

        let payload_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload_b64)
            .map_err(|_| SecurityError::InvalidBearerToken)?;
        let claims: TokenClaims = serde_json::from_slice(&payload_bytes)
            .map_err(|_| SecurityError::InvalidBearerToken)?;

        if now_ms >= claims.exp {
            let mut active = self.active_tokens.write().unwrap_or_else(|e| e.into_inner());
            active.remove(&claims.jti);
            return Err(SecurityError::ExpiredBearerToken);
        }

        let active = self.active_tokens.read().unwrap_or_else(|e| e.into_inner());
        let Some(record) = active.get(&claims.jti) else {
            return Err(SecurityError::RevokedBearerToken);
        };
        if record.session_id != claims.sid || now_ms >= record.expires_at_ms {
            return Err(SecurityError::RevokedBearerToken);
        }

        Ok(VerifiedSessionToken {
            token_id: claims.jti,
            session_id: claims.sid,
            workspace_dir: record.workspace_dir.clone(),
            issued_at_ms: claims.iat,
            expires_at_ms: claims.exp,
        })
    }

    /// Revoke all active tokens issued for `session_id`.
    pub fn revoke_session(&self, session_id: &str) -> usize {
        let mut active = self.active_tokens.write().unwrap_or_else(|e| e.into_inner());
        let before = active.len();
        active.retain(|_, record| record.session_id != session_id);
        before.saturating_sub(active.len())
    }

    /// Revoke a single token by its `token_id`.
    pub fn revoke_token_id(&self, token_id: &str) -> bool {
        self.active_tokens
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(token_id)
            .is_some()
    }

    /// Count currently active (non-expired) tokens.
    pub fn active_token_count(&self, now_ms: u64) -> usize {
        let mut active = self.active_tokens.write().unwrap_or_else(|e| e.into_inner());
        active.retain(|_, record| now_ms < record.expires_at_ms);
        active.len()
    }

    /// Reap all expired session tokens as of `now_ms` and return the sorted
    /// list of `session_id`s that had expired tokens removed and no longer hold
    /// any active token.
    pub fn reap_expired_tokens(&self, now_ms: u64) -> Vec<String> {
        let mut active = self.active_tokens.write().unwrap_or_else(|e| e.into_inner());
        let mut expired_sessions = std::collections::BTreeSet::new();
        active.retain(|_, record| {
            if now_ms >= record.expires_at_ms {
                expired_sessions.insert(record.session_id.clone());
                false
            } else {
                true
            }
        });
        if expired_sessions.is_empty() {
            return Vec::new();
        }
        let still_active: std::collections::BTreeSet<&str> = active
            .values()
            .map(|record| record.session_id.as_str())
            .collect();
        expired_sessions
            .into_iter()
            .filter(|sid| !still_active.contains(sid.as_str()))
            .collect()
    }

    fn compute_mac(&self, data: &[u8]) -> [u8; 32] {
        let mut mac =
            HmacSha256::new_from_slice(&*self.signing_key).expect("HMAC-SHA256 accepts 32-byte key");
        mac.update(data);
        let result = mac.finalize().into_bytes();
        let mut out = [0u8; 32];
        out.copy_from_slice(&result);
        out
    }
}
