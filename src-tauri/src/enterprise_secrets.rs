//! Enterprise Secrets (1Password Connect / Service Account), RFC 9449 DPoP
//! Proof-of-Possession verification, and Monotonic Scoped Token Attenuation
//! (PRO-619).
//!
//! Pure-Rust core compiles identically in both desktop (`--features desktop`)
//! and headless (`terminalx-serve --no-default-features`) builds. Desktop Tauri
//! IPC commands are gated under `#[cfg(feature = "desktop")]`.
//!
//! Security invariants:
//! - Secrets resolved from 1Password flow through [`RedactedSecret`] directly
//!   into [`ChildEnvInjection`] and are applied straight to a child process
//!   environment, never entering agent LLM context, logs, or transcripts.
//! - [`RedactedSecret`] zeroizes its buffer on drop, always formats as
//!   `[REDACTED]` in `Debug` and `Display`, and refuses `serde::Serialize`.
//! - [`DpopVerifier`] enforces RFC 9449 `typ == "dpop+jwt"`, public-only JWK
//!   thumbprint (`jkt`) computation, ES256/EdDSA cryptographic signature
//!   verification, `htm`/`htu` normalization, `iat` clock-skew bounds, `ath`
//!   access-token binding, and single-use `jti` replay protection with TTL
//!   eviction.
//! - [`ScopedTokenPolicy`] enforces monotonic scope narrowing: delegated tokens
//!   for sub-agents or remote machines may only request a strict subset of
//!   their parent's scopes and may never extend expiry.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::str::FromStr;

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use parking_lot::Mutex;
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;
use url::Url;
use zeroize::Zeroize;

/// Redaction placeholder emitted by [`RedactedSecret`] and transcript scrubbing.
pub const REDACTED_PLACEHOLDER: &str = "[REDACTED]";

/// RFC 9449 DPoP JWT media type header value.
pub const DPOP_JWT_TYP: &str = "dpop+jwt";

const MAX_OP_SEGMENT_LEN: usize = 128;
const MAX_ENV_VAR_LEN: usize = 128;
const MAX_SCOPE_LEN: usize = 128;

/// Dangerous loader, interpreter, or shell-hijack environment variables that
/// secret injection must never overwrite.
const FORBIDDEN_ENV_VARS: &[&str] = &[
    "BASH_ENV",
    "DYLD_FRAMEWORK_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "ENV",
    "GIT_PROXY_COMMAND",
    "GIT_SSH_COMMAND",
    "IFS",
    "LD_AUDIT",
    "LD_LIBRARY_PATH",
    "LD_PRELOAD",
    "NODE_OPTIONS",
    "PATH",
    "PERL5OPT",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "RUBYOPT",
];

/// Structured errors for 1Password secret handling, DPoP verification, and
/// scoped token policy evaluation.
#[derive(Debug, Error, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum EnterpriseSecretsError {
    #[error("invalid 1Password secret URI: {reason}")]
    InvalidOpUri { reason: String },
    #[error("invalid target environment variable `{name}`: {reason}")]
    InvalidEnvVar { name: String, reason: String },
    #[error("invalid 1Password Connect configuration: {reason}")]
    InvalidConnectConfig { reason: String },
    #[error("invalid secret request transition from `{from}` via `{action}`")]
    InvalidStateTransition { from: String, action: String },
    #[error("secret request `{request_id}` has expired")]
    RequestExpired { request_id: String },
    #[error("secret not found for reference `{uri}`")]
    SecretNotFound { uri: String },
    #[error("secret provider `{provider}` failed: {reason}")]
    ProviderFailure { provider: String, reason: String },
    #[error("invalid DPoP proof: {reason}")]
    InvalidDpopProof { reason: String },
    #[error("invalid DPoP proof signature: {reason}")]
    InvalidDpopSignature { reason: String },
    #[error("DPoP proof replay detected for jti `{jti}`")]
    DpopReplayDetected { jti: String },
    #[error("DPoP proof JWK thumbprint mismatch")]
    DpopThumbprintMismatch,
    #[error("DPoP HTTP method mismatch: expected `{expected}`, got `{actual}`")]
    DpopMethodMismatch { expected: String, actual: String },
    #[error("DPoP HTTP target URI mismatch: expected `{expected}`, got `{actual}`")]
    DpopUriMismatch { expected: String, actual: String },
    #[error("DPoP proof timestamp `{iat}` is outside allowed window around `{now}`")]
    DpopClockSkewExceeded { iat: i64, now: i64 },
    #[error("DPoP access token hash (`ath`) mismatch or missing")]
    DpopAccessTokenHashMismatch,
    #[error("DPoP server nonce mismatch or missing")]
    DpopNonceMismatch,
    #[error("scope escalation denied: {escalated_scopes:?}")]
    ScopeEscalation { escalated_scopes: Vec<String> },
    #[error("invalid scope policy: {reason}")]
    InvalidScopePolicy { reason: String },
    #[error("delegation depth exceeded maximum of {max_depth}")]
    DelegationDepthExceeded { max_depth: u8 },
    #[error("scoped token `{token_id}` is expired")]
    TokenExpired { token_id: String },
}

// ---------------------------------------------------------------------------
// 1Password URI Parser & Validator
// ---------------------------------------------------------------------------

/// Validated 1Password secret reference (`op://<vault>/<item>[/<section>]/<field>`).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpSecretRef {
    pub vault: String,
    pub item: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    pub field: String,
}

impl OpSecretRef {
    /// Strictly parses and validates an `op://<vault>/<item>[/<section>]/<field>` URI.
    pub fn parse(uri: &str) -> Result<Self, EnterpriseSecretsError> {
        if uri.is_empty() {
            return Err(EnterpriseSecretsError::InvalidOpUri {
                reason: "URI cannot be empty".into(),
            });
        }
        if uri != uri.trim() {
            return Err(EnterpriseSecretsError::InvalidOpUri {
                reason: "URI must not contain leading or trailing whitespace".into(),
            });
        }
        let Some(rest) = uri.strip_prefix("op://") else {
            return Err(EnterpriseSecretsError::InvalidOpUri {
                reason: "URI must begin with `op://`".into(),
            });
        };
        if rest.is_empty() {
            return Err(EnterpriseSecretsError::InvalidOpUri {
                reason: "missing vault, item, and field segments".into(),
            });
        }
        if rest.contains(['?', '#', '\\']) {
            return Err(EnterpriseSecretsError::InvalidOpUri {
                reason: "URI must not contain query (`?`), fragment (`#`), or backslash (`\\`)".into(),
            });
        }
        if rest.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(EnterpriseSecretsError::InvalidOpUri {
                reason: "URI must not contain ASCII control characters".into(),
            });
        }

        let segments: Vec<&str> = rest.split('/').collect();
        match segments.as_slice() {
            [vault, item, field] => {
                validate_op_segment("vault", vault)?;
                validate_op_segment("item", item)?;
                validate_op_segment("field", field)?;
                Ok(Self {
                    vault: (*vault).to_string(),
                    item: (*item).to_string(),
                    section: None,
                    field: (*field).to_string(),
                })
            }
            [vault, item, section, field] => {
                validate_op_segment("vault", vault)?;
                validate_op_segment("item", item)?;
                validate_op_segment("section", section)?;
                validate_op_segment("field", field)?;
                Ok(Self {
                    vault: (*vault).to_string(),
                    item: (*item).to_string(),
                    section: Some((*section).to_string()),
                    field: (*field).to_string(),
                })
            }
            _ => Err(EnterpriseSecretsError::InvalidOpUri {
                reason: format!(
                    "expected `op://<vault>/<item>[/<section>]/<field>` (3 or 4 segments), got {}",
                    segments.len()
                ),
            }),
        }
    }

    /// Reconstructs the canonical `op://` URI string.
    pub fn to_uri(&self) -> String {
        match &self.section {
            Some(section) => format!("op://{}/{}/{}/{}", self.vault, self.item, section, self.field),
            None => format!("op://{}/{}/{}", self.vault, self.item, self.field),
        }
    }
}

impl fmt::Display for OpSecretRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_uri())
    }
}

impl FromStr for OpSecretRef {
    type Err = EnterpriseSecretsError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

fn validate_op_segment(label: &str, segment: &str) -> Result<(), EnterpriseSecretsError> {
    if segment.is_empty() {
        return Err(EnterpriseSecretsError::InvalidOpUri {
            reason: format!("{label} segment cannot be empty"),
        });
    }
    if segment != segment.trim() {
        return Err(EnterpriseSecretsError::InvalidOpUri {
            reason: format!("{label} segment must not have leading or trailing whitespace"),
        });
    }
    if segment.len() > MAX_OP_SEGMENT_LEN {
        return Err(EnterpriseSecretsError::InvalidOpUri {
            reason: format!("{label} segment exceeds {MAX_OP_SEGMENT_LEN} bytes"),
        });
    }
    if segment == "." || segment == ".." {
        return Err(EnterpriseSecretsError::InvalidOpUri {
            reason: format!("{label} segment must not be path traversal (`{segment}`)"),
        });
    }
    Ok(())
}

/// Validates a POSIX environment variable name and rejects loader/shell hijack
/// variables.
pub fn validate_env_var_name(name: &str) -> Result<(), EnterpriseSecretsError> {
    if name.is_empty() {
        return Err(EnterpriseSecretsError::InvalidEnvVar {
            name: name.to_string(),
            reason: "environment variable name cannot be empty".into(),
        });
    }
    if name.len() > MAX_ENV_VAR_LEN {
        return Err(EnterpriseSecretsError::InvalidEnvVar {
            name: name.to_string(),
            reason: format!("environment variable name exceeds {MAX_ENV_VAR_LEN} bytes"),
        });
    }
    let mut bytes = name.bytes();
    let first = bytes.next().unwrap();
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return Err(EnterpriseSecretsError::InvalidEnvVar {
            name: name.to_string(),
            reason: "must start with an ASCII letter or underscore".into(),
        });
    }
    if !bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return Err(EnterpriseSecretsError::InvalidEnvVar {
            name: name.to_string(),
            reason: "must contain only ASCII letters, digits, or underscores".into(),
        });
    }
    let upper = name.to_ascii_uppercase();
    if FORBIDDEN_ENV_VARS.contains(&upper.as_str()) {
        return Err(EnterpriseSecretsError::InvalidEnvVar {
            name: name.to_string(),
            reason: "protected runtime/loader environment variable cannot be overwritten".into(),
        });
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// RedactedSecret Wrapper (Zeroize-on-drop, [REDACTED] Debug/Display, No Serde)
// ---------------------------------------------------------------------------

/// Secret string wrapper that:
/// - zeroizes its backing allocation on drop,
/// - always renders `[REDACTED]` in `Debug` and `Display`,
/// - uses constant-time equality, and
/// - refuses `serde::Serialize` so secrets can never accidentally leak into
///   RPC responses, logs, or transcripts.
#[derive(Clone)]
pub struct RedactedSecret {
    inner: String,
}

impl RedactedSecret {
    /// Wraps a raw secret string.
    pub fn new(value: impl Into<String>) -> Self {
        Self { inner: value.into() }
    }

    /// Explicitly exposes the raw secret solely at isolated injection or
    /// transcript-scrubbing boundaries.
    pub fn expose_secret(&self) -> &str {
        &self.inner
    }

    pub fn len(&self) -> usize {
        self.inner.len()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.is_empty()
    }
}

impl Drop for RedactedSecret {
    fn drop(&mut self) {
        self.inner.zeroize();
    }
}

impl fmt::Debug for RedactedSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED_PLACEHOLDER)
    }
}

impl fmt::Display for RedactedSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED_PLACEHOLDER)
    }
}

impl PartialEq for RedactedSecret {
    fn eq(&self, other: &Self) -> bool {
        self.inner.as_bytes().ct_eq(other.inner.as_bytes()).into()
    }
}

impl Eq for RedactedSecret {}

impl Serialize for RedactedSecret {
    fn serialize<S>(&self, _serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        Err(serde::ser::Error::custom(
            "RedactedSecret cannot be serialized; inject directly into ChildEnvInjection",
        ))
    }
}

// ---------------------------------------------------------------------------
// Isolated Child-Process Env Injection & Transcript Leakage Scrubber
// ---------------------------------------------------------------------------

/// Isolated environment variable injection map applied directly to a spawned
/// child process (`Command::envs`) without ever exposing values to agent
/// context, parent process environment, or serialized IPC transcripts.
#[derive(Default)]
pub struct ChildEnvInjection {
    vars: BTreeMap<String, RedactedSecret>,
}

impl ChildEnvInjection {
    pub fn new() -> Self {
        Self { vars: BTreeMap::new() }
    }

    /// Inserts a validated environment variable and its redacted secret value.
    pub fn insert(
        &mut self,
        env_var: impl Into<String>,
        secret: RedactedSecret,
    ) -> Result<(), EnterpriseSecretsError> {
        let env_var = env_var.into();
        validate_env_var_name(&env_var)?;
        self.vars.insert(env_var, secret);
        Ok(())
    }

    /// Returns the sorted list of environment variable names to be injected.
    pub fn env_names(&self) -> Vec<&str> {
        self.vars.keys().map(String::as_str).collect()
    }

    pub fn len(&self) -> usize {
        self.vars.len()
    }

    pub fn is_empty(&self) -> bool {
        self.vars.is_empty()
    }

    pub fn contains_var(&self, name: &str) -> bool {
        self.vars.contains_key(name)
    }

    /// Injects all secrets directly into a standard library child process.
    pub fn apply_to_command(&self, cmd: &mut std::process::Command) {
        for (name, secret) in &self.vars {
            cmd.env(name, secret.expose_secret());
        }
    }

    /// Injects all secrets directly into an async `tokio::process::Command`.
    pub fn apply_to_tokio_command(&self, cmd: &mut tokio::process::Command) {
        for (name, secret) in &self.vars {
            cmd.env(name, secret.expose_secret());
        }
    }

    /// Scrubs every secret held by this injection map from arbitrary stdout,
    /// stderr, or transcript text before it can reach an LLM or log sink.
    pub fn scrub_text(&self, text: &str) -> String {
        let refs: Vec<&RedactedSecret> = self.vars.values().collect();
        scrub_secrets_from_text(text, &refs)
    }
}

impl fmt::Debug for ChildEnvInjection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChildEnvInjection")
            .field("env_vars", &self.env_names())
            .field("values", &REDACTED_PLACEHOLDER)
            .finish()
    }
}

impl Serialize for ChildEnvInjection {
    fn serialize<S>(&self, _serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        Err(serde::ser::Error::custom(
            "ChildEnvInjection cannot be serialized to protect injected secret values",
        ))
    }
}

/// Replaces all occurrences of any active secret (and, for secrets >= 8 bytes,
/// their common base64 encodings) with `[REDACTED]`.
pub fn scrub_secrets_from_text(text: &str, secrets: &[&RedactedSecret]) -> String {
    if text.is_empty() || secrets.is_empty() {
        return text.to_string();
    }

    let mut needles: Vec<String> = Vec::with_capacity(secrets.len() * 2);
    for secret in secrets {
        let raw = secret.expose_secret();
        if raw.is_empty() {
            continue;
        }
        needles.push(raw.to_string());
        if raw.len() >= 8 {
            needles.push(STANDARD.encode(raw.as_bytes()));
            needles.push(STANDARD_NO_PAD.encode(raw.as_bytes()));
            needles.push(URL_SAFE_NO_PAD.encode(raw.as_bytes()));
        }
    }

    // Match longest needles first so shorter substrings do not leave partial
    // remnants of a longer secret unredacted.
    needles.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    needles.dedup();

    let mut scrubbed = text.to_string();
    for needle in &needles {
        if !needle.is_empty() && scrubbed.contains(needle.as_str()) {
            scrubbed = scrubbed.replace(needle.as_str(), REDACTED_PLACEHOLDER);
        }
    }
    for needle in &mut needles {
        needle.zeroize();
    }
    scrubbed
}

// ---------------------------------------------------------------------------
// SecretRequest Approval State Machine
// ---------------------------------------------------------------------------

/// Lifecycle state of an interactive enterprise secret injection request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SecretRequestStatus {
    Pending,
    Approved {
        approved_by: String,
        approved_at_ms: u64,
    },
    Denied {
        denied_by: String,
        denied_at_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Expired {
        expired_at_ms: u64,
    },
}

impl SecretRequestStatus {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved { .. } => "approved",
            Self::Denied { .. } => "denied",
            Self::Expired { .. } => "expired",
        }
    }
}

/// Approval state machine for injecting a 1Password secret into a child
/// process without exposing the raw value to the requesting agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretRequest {
    pub request_id: String,
    pub secret_ref: OpSecretRef,
    pub env_var: String,
    pub command: String,
    pub reason: String,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
    pub status: SecretRequestStatus,
}

impl SecretRequest {
    /// Creates a new `Pending` secret injection request after validating the
    /// `op://` URI, environment variable name, and expiry bounds.
    pub fn new(
        request_id: impl Into<String>,
        op_uri: &str,
        env_var: impl Into<String>,
        command: impl Into<String>,
        reason: impl Into<String>,
        created_at_ms: u64,
        expires_at_ms: u64,
    ) -> Result<Self, EnterpriseSecretsError> {
        let request_id = request_id.into();
        if request_id.trim().is_empty() {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: "none".into(),
                action: "create: request_id cannot be empty".into(),
            });
        }
        let secret_ref = OpSecretRef::parse(op_uri)?;
        let env_var = env_var.into();
        validate_env_var_name(&env_var)?;
        if expires_at_ms <= created_at_ms {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: "none".into(),
                action: "create: expires_at_ms must be greater than created_at_ms".into(),
            });
        }
        Ok(Self {
            request_id,
            secret_ref,
            env_var,
            command: command.into(),
            reason: reason.into(),
            created_at_ms,
            expires_at_ms,
            status: SecretRequestStatus::Pending,
        })
    }

    /// Transitions `Pending` -> `Expired` when `now_ms >= expires_at_ms`.
    pub fn expire_if_due(&mut self, now_ms: u64) -> bool {
        if matches!(self.status, SecretRequestStatus::Pending) && now_ms >= self.expires_at_ms {
            self.status = SecretRequestStatus::Expired { expired_at_ms: now_ms };
            return true;
        }
        false
    }

    /// Transitions `Pending` -> `Approved`.
    pub fn approve(
        &mut self,
        approver: impl Into<String>,
        now_ms: u64,
    ) -> Result<(), EnterpriseSecretsError> {
        if self.expire_if_due(now_ms) {
            return Err(EnterpriseSecretsError::RequestExpired {
                request_id: self.request_id.clone(),
            });
        }
        if !matches!(self.status, SecretRequestStatus::Pending) {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: self.status.label().into(),
                action: "approve".into(),
            });
        }
        let approver = approver.into();
        if approver.trim().is_empty() {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: "pending".into(),
                action: "approve: approver cannot be empty".into(),
            });
        }
        self.status = SecretRequestStatus::Approved {
            approved_by: approver,
            approved_at_ms: now_ms,
        };
        Ok(())
    }

    /// Transitions `Pending` -> `Denied`.
    pub fn deny(
        &mut self,
        denier: impl Into<String>,
        reason: Option<String>,
        now_ms: u64,
    ) -> Result<(), EnterpriseSecretsError> {
        if self.expire_if_due(now_ms) {
            return Err(EnterpriseSecretsError::RequestExpired {
                request_id: self.request_id.clone(),
            });
        }
        if !matches!(self.status, SecretRequestStatus::Pending) {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: self.status.label().into(),
                action: "deny".into(),
            });
        }
        let denier = denier.into();
        if denier.trim().is_empty() {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: "pending".into(),
                action: "deny: denier cannot be empty".into(),
            });
        }
        self.status = SecretRequestStatus::Denied {
            denied_by: denier,
            denied_at_ms: now_ms,
            reason,
        };
        Ok(())
    }

    /// Resolves an `Approved` (and unexpired) secret request directly into an
    /// isolated [`ChildEnvInjection`], bypassing agent LLM context entirely.
    pub fn resolve_into_child_env(
        &mut self,
        provider: &dyn SecretProvider,
        now_ms: u64,
    ) -> Result<ChildEnvInjection, EnterpriseSecretsError> {
        if self.expire_if_due(now_ms) {
            return Err(EnterpriseSecretsError::RequestExpired {
                request_id: self.request_id.clone(),
            });
        }
        match &self.status {
            SecretRequestStatus::Approved { .. } => {
                if now_ms >= self.expires_at_ms {
                    self.status = SecretRequestStatus::Expired { expired_at_ms: now_ms };
                    return Err(EnterpriseSecretsError::RequestExpired {
                        request_id: self.request_id.clone(),
                    });
                }
            }
            other => {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: other.label().into(),
                    action: "resolve_into_child_env".into(),
                });
            }
        }
        let secret = provider.resolve(&self.secret_ref)?;
        let mut injection = ChildEnvInjection::new();
        injection.insert(self.env_var.clone(), secret)?;
        Ok(injection)
    }
}

// ---------------------------------------------------------------------------
// SecretProvider Trait & 1Password Connect / Service Account Client
// ---------------------------------------------------------------------------

/// Provider abstraction for resolving validated 1Password secret references.
pub trait SecretProvider: Send + Sync {
    fn provider_name(&self) -> &'static str;
    fn resolve(&self, secret_ref: &OpSecretRef) -> Result<RedactedSecret, EnterpriseSecretsError>;
}

/// Pure HTTP request descriptor for a 1Password Connect Server API call.
#[derive(Clone, PartialEq, Eq)]
pub struct ConnectHttpRequest {
    pub method: String,
    pub url: String,
    pub authorization_header: RedactedSecret,
    pub accept_header: String,
}

impl fmt::Debug for ConnectHttpRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnectHttpRequest")
            .field("method", &self.method)
            .field("url", &self.url)
            .field("authorization_header", &self.authorization_header)
            .field("accept_header", &self.accept_header)
            .finish()
    }
}

/// 1Password Connect Server request builder and `op` Service Account CLI
/// argument builder.
pub struct OnePasswordConnectClient {
    base_url: String,
    access_token: RedactedSecret,
}

impl fmt::Debug for OnePasswordConnectClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OnePasswordConnectClient")
            .field("base_url", &self.base_url)
            .field("access_token", &self.access_token)
            .finish()
    }
}

impl OnePasswordConnectClient {
    /// Creates a new Connect client, enforcing HTTPS (or loopback HTTP for a
    /// local Connect sidecar) and a non-empty bearer token.
    pub fn new(
        base_url: impl Into<String>,
        access_token: RedactedSecret,
    ) -> Result<Self, EnterpriseSecretsError> {
        let raw_url = base_url.into();
        let parsed = Url::parse(raw_url.trim()).map_err(|err| {
            EnterpriseSecretsError::InvalidConnectConfig {
                reason: format!("invalid Connect base URL: {err}"),
            }
        })?;

        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(EnterpriseSecretsError::InvalidConnectConfig {
                reason: "Connect base URL must not contain embedded credentials".into(),
            });
        }
        if parsed.query().is_some() || parsed.fragment().is_some() {
            return Err(EnterpriseSecretsError::InvalidConnectConfig {
                reason: "Connect base URL must not contain query or fragment".into(),
            });
        }

        let host = parsed.host_str().ok_or_else(|| {
            EnterpriseSecretsError::InvalidConnectConfig {
                reason: "Connect base URL must specify a host".into(),
            }
        })?;
        let is_loopback = matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1");
        match parsed.scheme() {
            "https" => {}
            "http" if is_loopback => {}
            other => {
                return Err(EnterpriseSecretsError::InvalidConnectConfig {
                    reason: format!(
                        "Connect base URL scheme `{other}` is disallowed for non-loopback host `{host}`; use `https`"
                    ),
                });
            }
        }

        if access_token.expose_secret().trim().is_empty() {
            return Err(EnterpriseSecretsError::InvalidConnectConfig {
                reason: "Connect access token cannot be empty".into(),
            });
        }

        let normalized = parsed.as_str().trim_end_matches('/').to_string();
        Ok(Self {
            base_url: normalized,
            access_token,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Builds `GET /v1/vaults` to list vaults accessible to the Connect token.
    pub fn build_list_vaults_request(&self) -> ConnectHttpRequest {
        self.build_get_request(format!("{}/v1/vaults", self.base_url))
    }

    /// Builds `GET /v1/vaults/{vault}/items` to enumerate items in a vault.
    pub fn build_list_items_request(
        &self,
        vault: &str,
    ) -> Result<ConnectHttpRequest, EnterpriseSecretsError> {
        validate_op_segment("vault", vault)?;
        Ok(self.build_get_request(format!(
            "{}/v1/vaults/{}/items",
            self.base_url,
            percent_encode_path_segment(vault)
        )))
    }

    /// Builds `GET /v1/vaults/{vault}/items/{item}` for a validated [`OpSecretRef`].
    pub fn build_get_item_request(&self, secret_ref: &OpSecretRef) -> ConnectHttpRequest {
        self.build_get_request(format!(
            "{}/v1/vaults/{}/items/{}",
            self.base_url,
            percent_encode_path_segment(&secret_ref.vault),
            percent_encode_path_segment(&secret_ref.item),
        ))
    }

    /// Builds safe argv arguments for 1Password Service Account CLI resolution:
    /// `op read --no-newline op://<vault>/<item>[/<section>]/<field>`.
    pub fn build_service_account_cli_args(secret_ref: &OpSecretRef) -> Vec<String> {
        vec![
            "read".to_string(),
            "--no-newline".to_string(),
            secret_ref.to_uri(),
        ]
    }

    /// Extracts the requested field value from a 1Password Connect Item JSON
    /// payload (`fields: [{ id, label, value, section: { id, label } }]`).
    pub fn extract_field_from_item_json(
        item_json: &serde_json::Value,
        secret_ref: &OpSecretRef,
    ) -> Result<RedactedSecret, EnterpriseSecretsError> {
        let Some(fields) = item_json.get("fields").and_then(|v| v.as_array()) else {
            return Err(EnterpriseSecretsError::SecretNotFound {
                uri: secret_ref.to_uri(),
            });
        };

        let mut fallback_match: Option<&str> = None;
        for field in fields {
            let id = field.get("id").and_then(|v| v.as_str());
            let label = field.get("label").and_then(|v| v.as_str());
            let value = field.get("value").and_then(|v| v.as_str());
            let Some(value) = value else { continue };

            let field_matches = id == Some(secret_ref.field.as_str())
                || label == Some(secret_ref.field.as_str());
            if !field_matches {
                continue;
            }

            let section_obj = field.get("section");
            let section_id = section_obj.and_then(|s| s.get("id")).and_then(|v| v.as_str());
            let section_label = section_obj
                .and_then(|s| s.get("label"))
                .and_then(|v| v.as_str());

            match &secret_ref.section {
                Some(expected_section) => {
                    if section_id == Some(expected_section.as_str())
                        || section_label == Some(expected_section.as_str())
                    {
                        return Ok(RedactedSecret::new(value));
                    }
                }
                None => {
                    if section_id.is_none() && section_label.is_none() {
                        return Ok(RedactedSecret::new(value));
                    }
                    if fallback_match.is_none() {
                        fallback_match = Some(value);
                    }
                }
            }
        }

        if let Some(value) = fallback_match {
            return Ok(RedactedSecret::new(value));
        }

        Err(EnterpriseSecretsError::SecretNotFound {
            uri: secret_ref.to_uri(),
        })
    }

    fn build_get_request(&self, url: String) -> ConnectHttpRequest {
        ConnectHttpRequest {
            method: "GET".to_string(),
            url,
            authorization_header: RedactedSecret::new(format!(
                "Bearer {}",
                self.access_token.expose_secret()
            )),
            accept_header: "application/json".to_string(),
        }
    }
}

impl SecretProvider for OnePasswordConnectClient {
    fn provider_name(&self) -> &'static str {
        "1password-connect"
    }

    fn resolve(&self, secret_ref: &OpSecretRef) -> Result<RedactedSecret, EnterpriseSecretsError> {
        let req = self.build_get_item_request(secret_ref);
        let response = ureq::get(&req.url)
            .set("Authorization", req.authorization_header.expose_secret())
            .set("Accept", &req.accept_header)
            .call()
            .map_err(|err| EnterpriseSecretsError::ProviderFailure {
                provider: self.provider_name().into(),
                reason: format!("Connect HTTP request failed: {err}"),
            })?;
        let item_json: serde_json::Value = response.into_json().map_err(|err| {
            EnterpriseSecretsError::ProviderFailure {
                provider: self.provider_name().into(),
                reason: format!("failed to parse Connect item JSON: {err}"),
            }
        })?;
        Self::extract_field_from_item_json(&item_json, secret_ref)
    }
}

/// Deterministic in-memory secret provider for unit tests and offline harnesses.
#[derive(Default)]
pub struct InMemorySecretProvider {
    entries: HashMap<String, RedactedSecret>,
}

impl InMemorySecretProvider {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(
        &mut self,
        op_uri: &str,
        secret: RedactedSecret,
    ) -> Result<(), EnterpriseSecretsError> {
        let parsed = OpSecretRef::parse(op_uri)?;
        self.entries.insert(parsed.to_uri(), secret);
        Ok(())
    }
}

impl SecretProvider for InMemorySecretProvider {
    fn provider_name(&self) -> &'static str {
        "in-memory"
    }

    fn resolve(&self, secret_ref: &OpSecretRef) -> Result<RedactedSecret, EnterpriseSecretsError> {
        self.entries
            .get(&secret_ref.to_uri())
            .cloned()
            .ok_or_else(|| EnterpriseSecretsError::SecretNotFound {
                uri: secret_ref.to_uri(),
            })
    }
}

fn percent_encode_path_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use fmt::Write as _;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

// ---------------------------------------------------------------------------
// RFC 9449 DPoP Proof-of-Possession Verifier
// ---------------------------------------------------------------------------

/// Public JSON Web Key carried in a DPoP proof header (RFC 9449 §4.2).
/// Private key parameters (`d`) are explicitly rejected during validation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DpopJwk {
    pub kty: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crv: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<String>,
    /// Private key parameter — must ALWAYS be `None` in a DPoP proof header.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub d: Option<serde_json::Value>,
}

impl DpopJwk {
    /// Computes the RFC 7638 SHA-256 JWK Thumbprint (`jkt`) encoded as
    /// base64url without padding, validating key structure and rejecting any
    /// private key material.
    pub fn thumbprint_sha256(&self) -> Result<String, EnterpriseSecretsError> {
        if self.d.is_some() {
            return Err(EnterpriseSecretsError::InvalidDpopProof {
                reason: "DPoP JWK header must not include private key parameter `d`".into(),
            });
        }
        let canonical = match (self.kty.as_str(), self.crv.as_deref()) {
            ("EC", Some("P-256")) => {
                let x = self.x.as_deref().ok_or_else(|| {
                    EnterpriseSecretsError::InvalidDpopProof {
                        reason: "EC P-256 JWK missing `x` coordinate".into(),
                    }
                })?;
                let y = self.y.as_deref().ok_or_else(|| {
                    EnterpriseSecretsError::InvalidDpopProof {
                        reason: "EC P-256 JWK missing `y` coordinate".into(),
                    }
                })?;
                decode_fixed_b64url::<32>(x, "EC JWK `x`")?;
                decode_fixed_b64url::<32>(y, "EC JWK `y`")?;
                format!(
                    r#"{{"crv":"P-256","kty":"EC","x":{},"y":{}}}"#,
                    serde_json::to_string(x).expect("string json"),
                    serde_json::to_string(y).expect("string json")
                )
            }
            ("OKP", Some("Ed25519")) => {
                let x = self.x.as_deref().ok_or_else(|| {
                    EnterpriseSecretsError::InvalidDpopProof {
                        reason: "OKP Ed25519 JWK missing `x` public key".into(),
                    }
                })?;
                decode_fixed_b64url::<32>(x, "OKP JWK `x`")?;
                format!(
                    r#"{{"crv":"Ed25519","kty":"OKP","x":{}}}"#,
                    serde_json::to_string(x).expect("string json")
                )
            }
            (kty, crv) => {
                return Err(EnterpriseSecretsError::InvalidDpopProof {
                    reason: format!("unsupported DPoP JWK key type `{kty}` / curve `{crv:?}`"),
                });
            }
        };

        let digest = Sha256::digest(canonical.as_bytes());
        Ok(URL_SAFE_NO_PAD.encode(digest))
    }

    /// Cryptographically verifies a JWS signature over `signing_input` using
    /// the public key carried in this JWK.
    pub fn verify_signature(
        &self,
        alg: &str,
        signing_input: &[u8],
        signature: &[u8],
    ) -> Result<(), EnterpriseSecretsError> {
        if self.d.is_some() {
            return Err(EnterpriseSecretsError::InvalidDpopProof {
                reason: "DPoP JWK header must not include private key parameter `d`".into(),
            });
        }
        match (alg, self.kty.as_str(), self.crv.as_deref()) {
            ("ES256", "EC", Some("P-256")) => {
                let x = decode_fixed_b64url::<32>(
                    self.x.as_deref().unwrap_or_default(),
                    "EC JWK `x`",
                )?;
                let y = decode_fixed_b64url::<32>(
                    self.y.as_deref().unwrap_or_default(),
                    "EC JWK `y`",
                )?;
                let mut uncompressed = [0u8; 65];
                uncompressed[0] = 0x04;
                uncompressed[1..33].copy_from_slice(&x);
                uncompressed[33..65].copy_from_slice(&y);
                let verifier = UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &uncompressed);
                verifier.verify(signing_input, signature).map_err(|_| {
                    EnterpriseSecretsError::InvalidDpopSignature {
                        reason: "ES256 signature verification failed".into(),
                    }
                })
            }
            ("EdDSA", "OKP", Some("Ed25519")) => {
                let x = decode_fixed_b64url::<32>(
                    self.x.as_deref().unwrap_or_default(),
                    "OKP JWK `x`",
                )?;
                let verifier = UnparsedPublicKey::new(&ED25519, &x);
                verifier.verify(signing_input, signature).map_err(|_| {
                    EnterpriseSecretsError::InvalidDpopSignature {
                        reason: "EdDSA signature verification failed".into(),
                    }
                })
            }
            (alg, kty, crv) => Err(EnterpriseSecretsError::InvalidDpopProof {
                reason: format!(
                    "unsupported or mismatched DPoP alg `{alg}` for key `{kty}`/`{crv:?}`"
                ),
            }),
        }
    }
}

fn decode_fixed_b64url<const N: usize>(
    encoded: &str,
    label: &str,
) -> Result<[u8; N], EnterpriseSecretsError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|err| EnterpriseSecretsError::InvalidDpopProof {
            reason: format!("invalid base64url in {label}: {err}"),
        })?;
    if bytes.len() != N {
        return Err(EnterpriseSecretsError::InvalidDpopProof {
            reason: format!("{label} must be {N} bytes, got {}", bytes.len()),
        });
    }
    let mut out = [0u8; N];
    out.copy_from_slice(&bytes);
    Ok(out)
}

/// Decoded JOSE header of an RFC 9449 DPoP proof JWT.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DpopProofHeader {
    pub typ: String,
    pub alg: String,
    pub jwk: DpopJwk,
}

/// Decoded JWT claims set of an RFC 9449 DPoP proof.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DpopProofClaims {
    pub jti: String,
    pub htm: String,
    pub htu: String,
    pub iat: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ath: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
}

/// Normalizes an HTTP target URI per RFC 9449 §4.2: lowercase scheme/host,
/// default port stripped by `url::Url`, and query/fragment removed.
pub fn normalize_htu(raw_url: &str) -> Result<String, EnterpriseSecretsError> {
    let mut parsed = Url::parse(raw_url).map_err(|err| EnterpriseSecretsError::InvalidDpopProof {
        reason: format!("invalid HTTP URI `{raw_url}`: {err}"),
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(EnterpriseSecretsError::InvalidDpopProof {
            reason: format!("DPoP `htu` must use http or https scheme, got `{}`", parsed.scheme()),
        });
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(EnterpriseSecretsError::InvalidDpopProof {
            reason: "DPoP `htu` must not contain embedded userinfo".into(),
        });
    }
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed.into())
}

/// Computes the RFC 9449 §4.2 access token hash (`ath`):
/// `BASE64URL-NO-PAD(SHA-256(ASCII(access_token)))`.
pub fn compute_access_token_hash(access_token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(access_token.as_bytes()))
}

/// Configuration knobs for [`DpopVerifier`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DpopVerifierConfig {
    /// Allowed future clock skew for `iat` (seconds).
    pub max_clock_skew_secs: u64,
    /// Maximum accepted age of a DPoP proof since `iat` (seconds).
    pub max_proof_age_secs: u64,
    /// Retention TTL for seen `jti` entries in the replay cache (seconds).
    pub jti_ttl_secs: u64,
    /// Upper bound on cached `jti` entries to prevent memory exhaustion.
    pub max_replay_entries: usize,
}

impl Default for DpopVerifierConfig {
    fn default() -> Self {
        Self {
            max_clock_skew_secs: 60,
            max_proof_age_secs: 300,
            jti_ttl_secs: 600,
            max_replay_entries: 16_384,
        }
    }
}

/// Expected request context supplied to [`DpopVerifier::verify_proof`].
#[derive(Debug, Clone)]
pub struct DpopVerifyRequest<'a> {
    pub http_method: &'a str,
    pub http_uri: &'a str,
    pub now_unix_secs: i64,
    pub access_token: Option<&'a str>,
    pub expected_jkt: Option<&'a str>,
    pub expected_nonce: Option<&'a str>,
}

/// Verified DPoP proof output returned on successful validation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedDpopProof {
    pub jkt: String,
    pub jti: String,
    pub htm: String,
    pub htu: String,
    pub iat: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ath: Option<String>,
}

/// Pure-Rust RFC 9449 DPoP proof verifier with single-use `jti` replay cache
/// and TTL eviction.
pub struct DpopVerifier {
    config: DpopVerifierConfig,
    /// Map of `jti` -> expiration unix timestamp (seconds).
    replay_cache: Mutex<HashMap<String, i64>>,
}

impl Default for DpopVerifier {
    fn default() -> Self {
        Self::new(DpopVerifierConfig::default())
    }
}

impl DpopVerifier {
    pub fn new(config: DpopVerifierConfig) -> Self {
        Self {
            config,
            replay_cache: Mutex::new(HashMap::new()),
        }
    }

    /// Evicts expired `jti` entries at `now_unix_secs` and returns how many
    /// entries remain in the replay cache.
    pub fn evict_expired(&self, now_unix_secs: i64) -> usize {
        let mut cache = self.replay_cache.lock();
        cache.retain(|_, &mut expires_at| expires_at > now_unix_secs);
        cache.len()
    }

    /// Returns the current number of tracked `jti` entries.
    pub fn replay_cache_len(&self) -> usize {
        self.replay_cache.lock().len()
    }

    /// Verifies a compact JWS DPoP proof against `expected`.
    pub fn verify_proof(
        &self,
        compact_jwt: &str,
        expected: &DpopVerifyRequest<'_>,
    ) -> Result<VerifiedDpopProof, EnterpriseSecretsError> {
        let parts: Vec<&str> = compact_jwt.split('.').collect();
        if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
            return Err(EnterpriseSecretsError::InvalidDpopProof {
                reason: "DPoP proof must be a 3-part compact JWS".into(),
            });
        }
        let (header_b64, claims_b64, sig_b64) = (parts[0], parts[1], parts[2]);

        let header_bytes = URL_SAFE_NO_PAD.decode(header_b64).map_err(|err| {
            EnterpriseSecretsError::InvalidDpopProof {
                reason: format!("invalid header base64url: {err}"),
            }
        })?;
        let header: DpopProofHeader = serde_json::from_slice(&header_bytes).map_err(|err| {
            EnterpriseSecretsError::InvalidDpopProof {
                reason: format!("invalid DPoP header JSON: {err}"),
            }
        })?;

        if header.typ != DPOP_JWT_TYP {
            return Err(EnterpriseSecretsError::InvalidDpopProof {
                reason: format!(
                    "DPoP header `typ` must be `{DPOP_JWT_TYP}`, got `{}`",
                    header.typ
                ),
            });
        }

        let jkt = header.jwk.thumbprint_sha256()?;

        if let Some(expected_jkt) = expected.expected_jkt {
            let matches: bool = jkt.as_bytes().ct_eq(expected_jkt.as_bytes()).into();
            if !matches {
                return Err(EnterpriseSecretsError::DpopThumbprintMismatch);
            }
        }

        let sig_bytes = URL_SAFE_NO_PAD.decode(sig_b64).map_err(|err| {
            EnterpriseSecretsError::InvalidDpopProof {
                reason: format!("invalid signature base64url: {err}"),
            }
        })?;
        let signing_input = format!("{header_b64}.{claims_b64}");
        header
            .jwk
            .verify_signature(&header.alg, signing_input.as_bytes(), &sig_bytes)?;

        let claims_bytes = URL_SAFE_NO_PAD.decode(claims_b64).map_err(|err| {
            EnterpriseSecretsError::InvalidDpopProof {
                reason: format!("invalid claims base64url: {err}"),
            }
        })?;
        let claims: DpopProofClaims = serde_json::from_slice(&claims_bytes).map_err(|err| {
            EnterpriseSecretsError::InvalidDpopProof {
                reason: format!("invalid DPoP claims JSON: {err}"),
            }
        })?;

        if claims.jti.trim().is_empty() {
            return Err(EnterpriseSecretsError::InvalidDpopProof {
                reason: "DPoP claim `jti` cannot be empty".into(),
            });
        }

        let expected_htm = expected.http_method.trim().to_ascii_uppercase();
        let actual_htm = claims.htm.trim().to_ascii_uppercase();
        if actual_htm != expected_htm {
            return Err(EnterpriseSecretsError::DpopMethodMismatch {
                expected: expected_htm,
                actual: claims.htm,
            });
        }

        // RFC 9449 §4.2: `htu` in the proof must not contain query or fragment.
        if claims.htu.contains(['?', '#']) {
            return Err(EnterpriseSecretsError::InvalidDpopProof {
                reason: "DPoP claim `htu` must not include query or fragment".into(),
            });
        }
        let expected_htu = normalize_htu(expected.http_uri)?;
        let actual_htu = normalize_htu(&claims.htu)?;
        if actual_htu != expected_htu {
            return Err(EnterpriseSecretsError::DpopUriMismatch {
                expected: expected_htu,
                actual: actual_htu,
            });
        }

        let now = expected.now_unix_secs;
        let max_skew = self.config.max_clock_skew_secs as i64;
        let max_age = self.config.max_proof_age_secs as i64;
        let earliest = now.saturating_sub(max_age).saturating_sub(max_skew);
        let latest = now.saturating_add(max_skew);
        if claims.iat < earliest || claims.iat > latest {
            return Err(EnterpriseSecretsError::DpopClockSkewExceeded {
                iat: claims.iat,
                now,
            });
        }

        if let Some(access_token) = expected.access_token {
            let expected_ath = compute_access_token_hash(access_token);
            let actual_ath = claims
                .ath
                .as_deref()
                .ok_or(EnterpriseSecretsError::DpopAccessTokenHashMismatch)?;
            let matches: bool = actual_ath.as_bytes().ct_eq(expected_ath.as_bytes()).into();
            if !matches {
                return Err(EnterpriseSecretsError::DpopAccessTokenHashMismatch);
            }
        }

        if let Some(expected_nonce) = expected.expected_nonce {
            let actual_nonce = claims
                .nonce
                .as_deref()
                .ok_or(EnterpriseSecretsError::DpopNonceMismatch)?;
            let matches: bool = actual_nonce
                .as_bytes()
                .ct_eq(expected_nonce.as_bytes())
                .into();
            if !matches {
                return Err(EnterpriseSecretsError::DpopNonceMismatch);
            }
        }

        // Single-use `jti` replay protection with TTL eviction.
        {
            let mut cache = self.replay_cache.lock();
            cache.retain(|_, &mut expires_at| expires_at > now);
            if cache.contains_key(&claims.jti) {
                return Err(EnterpriseSecretsError::DpopReplayDetected { jti: claims.jti });
            }
            if cache.len() >= self.config.max_replay_entries {
                // Evict the oldest-expiring entry to stay strictly bounded.
                if let Some(oldest_key) = cache
                    .iter()
                    .min_by_key(|(_, exp)| **exp)
                    .map(|(k, _)| k.clone())
                {
                    cache.remove(&oldest_key);
                }
            }
            let expires_at = now.saturating_add(self.config.jti_ttl_secs as i64);
            cache.insert(claims.jti.clone(), expires_at);
        }

        Ok(VerifiedDpopProof {
            jkt,
            jti: claims.jti,
            htm: actual_htm,
            htu: actual_htu,
            iat: claims.iat,
            ath: claims.ath,
        })
    }
}

// ---------------------------------------------------------------------------
// ScopedTokenPolicy — Monotonic Scope Narrowing
// ---------------------------------------------------------------------------

/// A DPoP-bound scoped token grant issued to a user, sub-agent, or remote
/// machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedTokenGrant {
    pub token_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_token_id: Option<String>,
    pub subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_jkt: Option<String>,
    pub scopes: BTreeSet<String>,
    pub expires_at_unix: i64,
    pub delegation_depth: u8,
}

/// Evaluation result of a scope-narrowing check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeNarrowingDecision {
    pub allowed: bool,
    pub strict_subset: bool,
    pub granted_scopes: Vec<String>,
    pub escalated_scopes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Policy enforcing monotonic scope narrowing for delegated tokens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScopedTokenPolicy {
    pub max_delegation_depth: u8,
    pub require_strict_subset: bool,
}

impl Default for ScopedTokenPolicy {
    fn default() -> Self {
        Self {
            max_delegation_depth: 4,
            require_strict_subset: true,
        }
    }
}

impl ScopedTokenPolicy {
    pub fn new(max_delegation_depth: u8, require_strict_subset: bool) -> Self {
        Self {
            max_delegation_depth,
            require_strict_subset,
        }
    }

    /// Evaluates whether `requested_scopes` is a valid monotonic narrowing of
    /// `parent_scopes`.
    pub fn evaluate_narrowing(
        &self,
        parent_scopes: &[String],
        requested_scopes: &[String],
    ) -> ScopeNarrowingDecision {
        let parent_set = match parse_scope_set(parent_scopes) {
            Ok(set) if !set.is_empty() => set,
            Ok(_) => {
                return ScopeNarrowingDecision {
                    allowed: false,
                    strict_subset: false,
                    granted_scopes: Vec::new(),
                    escalated_scopes: Vec::new(),
                    reason: Some("parent token has no scopes to delegate".into()),
                };
            }
            Err(err) => {
                return ScopeNarrowingDecision {
                    allowed: false,
                    strict_subset: false,
                    granted_scopes: Vec::new(),
                    escalated_scopes: Vec::new(),
                    reason: Some(err.to_string()),
                };
            }
        };

        let requested_set = match parse_scope_set(requested_scopes) {
            Ok(set) if !set.is_empty() => set,
            Ok(_) => {
                return ScopeNarrowingDecision {
                    allowed: false,
                    strict_subset: false,
                    granted_scopes: Vec::new(),
                    escalated_scopes: Vec::new(),
                    reason: Some("requested scopes cannot be empty".into()),
                };
            }
            Err(err) => {
                return ScopeNarrowingDecision {
                    allowed: false,
                    strict_subset: false,
                    granted_scopes: Vec::new(),
                    escalated_scopes: Vec::new(),
                    reason: Some(err.to_string()),
                };
            }
        };

        let escalated: Vec<String> = requested_set
            .difference(&parent_set)
            .cloned()
            .collect();
        if !escalated.is_empty() {
            return ScopeNarrowingDecision {
                allowed: false,
                strict_subset: false,
                granted_scopes: Vec::new(),
                escalated_scopes: escalated,
                reason: Some("requested scopes escalate beyond parent token scopes".into()),
            };
        }

        let strict_subset = requested_set.len() < parent_set.len();
        if self.require_strict_subset && !strict_subset {
            return ScopeNarrowingDecision {
                allowed: false,
                strict_subset: false,
                granted_scopes: Vec::new(),
                escalated_scopes: Vec::new(),
                reason: Some(
                    "delegated token must request a strict subset of its parent scopes".into(),
                ),
            };
        }

        ScopeNarrowingDecision {
            allowed: true,
            strict_subset,
            granted_scopes: requested_set.into_iter().collect(),
            escalated_scopes: Vec::new(),
            reason: None,
        }
    }

    /// Mints a delegated child [`ScopedTokenGrant`] from `parent`, enforcing:
    /// - parent token is unexpired,
    /// - delegation depth stays within `max_delegation_depth`,
    /// - child scopes are a strict (monotonic) subset of parent scopes, and
    /// - child expiry does not exceed parent expiry.
    #[allow(clippy::too_many_arguments)]
    pub fn delegate(
        &self,
        parent: &ScopedTokenGrant,
        child_token_id: impl Into<String>,
        child_subject: impl Into<String>,
        requested_scopes: &[String],
        requested_expires_at_unix: i64,
        child_bound_jkt: Option<String>,
        now_unix: i64,
    ) -> Result<ScopedTokenGrant, EnterpriseSecretsError> {
        if now_unix >= parent.expires_at_unix {
            return Err(EnterpriseSecretsError::TokenExpired {
                token_id: parent.token_id.clone(),
            });
        }
        if parent.delegation_depth >= self.max_delegation_depth {
            return Err(EnterpriseSecretsError::DelegationDepthExceeded {
                max_depth: self.max_delegation_depth,
            });
        }
        if requested_expires_at_unix <= now_unix {
            return Err(EnterpriseSecretsError::InvalidScopePolicy {
                reason: "delegated token expiry must be in the future".into(),
            });
        }
        if requested_expires_at_unix > parent.expires_at_unix {
            return Err(EnterpriseSecretsError::InvalidScopePolicy {
                reason: "delegated token cannot outlive its parent token".into(),
            });
        }

        let parent_vec: Vec<String> = parent.scopes.iter().cloned().collect();
        let decision = self.evaluate_narrowing(&parent_vec, requested_scopes);
        if !decision.escalated_scopes.is_empty() {
            return Err(EnterpriseSecretsError::ScopeEscalation {
                escalated_scopes: decision.escalated_scopes,
            });
        }
        if !decision.allowed {
            return Err(EnterpriseSecretsError::InvalidScopePolicy {
                reason: decision
                    .reason
                    .unwrap_or_else(|| "scope narrowing policy denied delegation".into()),
            });
        }

        Ok(ScopedTokenGrant {
            token_id: child_token_id.into(),
            parent_token_id: Some(parent.token_id.clone()),
            subject: child_subject.into(),
            bound_jkt: child_bound_jkt,
            scopes: decision.granted_scopes.into_iter().collect(),
            expires_at_unix: requested_expires_at_unix,
            delegation_depth: parent.delegation_depth + 1,
        })
    }
}

fn parse_scope_set(scopes: &[String]) -> Result<BTreeSet<String>, EnterpriseSecretsError> {
    let mut set = BTreeSet::new();
    for scope in scopes {
        if scope.is_empty() || scope.len() > MAX_SCOPE_LEN {
            return Err(EnterpriseSecretsError::InvalidScopePolicy {
                reason: format!("invalid scope length for `{scope}`"),
            });
        }
        if scope.contains('*') {
            return Err(EnterpriseSecretsError::InvalidScopePolicy {
                reason: format!("wildcard scope `{scope}` is forbidden"),
            });
        }
        if !scope
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-' | b'.' | b'/'))
        {
            return Err(EnterpriseSecretsError::InvalidScopePolicy {
                reason: format!("scope `{scope}` contains invalid characters"),
            });
        }
        set.insert(scope.clone());
    }
    Ok(set)
}

// ---------------------------------------------------------------------------
// Desktop Tauri Commands
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn parse_op_secret_ref(uri: String) -> Result<OpSecretRef, String> {
    OpSecretRef::parse(&uri).map_err(|err| err.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn evaluate_dpop_scope_narrowing(
    parent_scopes: Vec<String>,
    requested_scopes: Vec<String>,
) -> ScopeNarrowingDecision {
    ScopedTokenPolicy::default().evaluate_narrowing(&parent_scopes, &requested_scopes)
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{EcdsaKeyPair, Ed25519KeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
    use serde_json::json;

    // --- 1Password URI parser tests ---

    #[test]
    fn parses_valid_3_and_4_segment_op_uris() {
        let three = OpSecretRef::parse("op://Engineering/Stripe/api_key").unwrap();
        assert_eq!(three.vault, "Engineering");
        assert_eq!(three.item, "Stripe");
        assert_eq!(three.section, None);
        assert_eq!(three.field, "api_key");
        assert_eq!(three.to_uri(), "op://Engineering/Stripe/api_key");

        let four = OpSecretRef::parse("op://Prod Vault/GitHub App/Credentials/private_key").unwrap();
        assert_eq!(four.vault, "Prod Vault");
        assert_eq!(four.item, "GitHub App");
        assert_eq!(four.section.as_deref(), Some("Credentials"));
        assert_eq!(four.field, "private_key");
        assert_eq!(
            four.to_uri(),
            "op://Prod Vault/GitHub App/Credentials/private_key"
        );
    }

    #[test]
    fn rejects_malformed_or_dangerous_op_uris() {
        for bad in [
            "",
            "https://vault/item/field",
            "OP://vault/item/field",
            "op://",
            "op://vault/item",
            "op://vault/item/sec/field/extra",
            "op:///item/field",
            "op://vault//field",
            "op://vault/../field",
            "op://vault/./field",
            "op://vault/item/field?query=1",
            "op://vault/item/field#frag",
            "op://vault/item/field\n",
            " op://vault/item/field",
            "op://vault/item\\evil/field",
        ] {
            assert!(
                OpSecretRef::parse(bad).is_err(),
                "expected URI `{bad}` to be rejected"
            );
        }
    }

    // --- RedactedSecret & ChildEnvInjection tests ---

    #[test]
    fn redacted_secret_hides_value_in_debug_display_and_refuses_serialization() {
        let secret = RedactedSecret::new("sk_live_super_secret_token_987654");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(format!("{secret}"), "[REDACTED]");
        assert!(!format!("{secret:?}").contains("super_secret"));
        assert!(serde_json::to_string(&secret).is_err());

        let mut env = ChildEnvInjection::new();
        env.insert("STRIPE_API_KEY", secret).unwrap();
        let dbg = format!("{env:?}");
        assert!(dbg.contains("STRIPE_API_KEY"));
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("sk_live_super_secret"));
        assert!(serde_json::to_string(&env).is_err());
    }

    #[test]
    fn rejects_dangerous_loader_env_vars() {
        for forbidden in ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PATH", "NODE_OPTIONS", "1BAD", "BAD-VAR"] {
            assert!(
                validate_env_var_name(forbidden).is_err(),
                "expected `{forbidden}` to be rejected"
            );
        }
        assert!(validate_env_var_name("STRIPE_API_KEY").is_ok());
        assert!(validate_env_var_name("_INTERNAL_TOKEN_2").is_ok());
    }

    #[test]
    fn scrubs_raw_and_base64_secrets_from_transcript_text() {
        let s1 = RedactedSecret::new("ghp_1234567890abcdefXYZ");
        let s2 = RedactedSecret::new("ghp_1234567890abcdefXYZ_extra");
        let b64 = STANDARD.encode(s1.expose_secret().as_bytes());
        let transcript = format!(
            "running curl with token={} and longer={} and encoded={}",
            s1.expose_secret(),
            s2.expose_secret(),
            b64
        );
        let scrubbed = scrub_secrets_from_text(&transcript, &[&s1, &s2]);
        assert!(!scrubbed.contains(s1.expose_secret()));
        assert!(!scrubbed.contains(s2.expose_secret()));
        assert!(!scrubbed.contains(&b64));
        assert_eq!(
            scrubbed,
            "running curl with token=[REDACTED] and longer=[REDACTED] and encoded=[REDACTED]"
        );
    }

    // --- SecretRequest state machine tests ---

    #[test]
    fn secret_request_state_machine_and_direct_child_env_injection() {
        let mut provider = InMemorySecretProvider::new();
        provider
            .insert(
                "op://Engineering/Deploy/token",
                RedactedSecret::new("tok_enterprise_secret_42"),
            )
            .unwrap();

        let mut req = SecretRequest::new(
            "req-1",
            "op://Engineering/Deploy/token",
            "DEPLOY_TOKEN",
            "deploy --prod",
            "Authenticate release upload",
            1_000,
            61_000,
        )
        .unwrap();

        // Pending request cannot resolve before approval.
        assert!(req.resolve_into_child_env(&provider, 2_000).is_err());

        // Approve and resolve directly into child env injection.
        req.approve("operator@example.com", 2_000).unwrap();
        assert!(matches!(req.status, SecretRequestStatus::Approved { .. }));

        // Double-approval is rejected.
        assert!(req.approve("operator@example.com", 2_500).is_err());

        let injection = req.resolve_into_child_env(&provider, 3_000).unwrap();
        assert_eq!(injection.env_names(), vec!["DEPLOY_TOKEN"]);

        // Scrubbing protects transcripts if child stdout accidentally echoes the secret.
        let leaked = "stdout: header Authorization: Bearer tok_enterprise_secret_42";
        assert_eq!(
            injection.scrub_text(leaked),
            "stdout: header Authorization: Bearer [REDACTED]"
        );

        // Verify the request struct itself serializes cleanly with ZERO secret material.
        let req_json = serde_json::to_string(&req).unwrap();
        assert!(!req_json.contains("tok_enterprise_secret_42"));
        assert!(req_json.contains("\"status\":\"approved\""));
    }

    #[test]
    fn secret_request_denial_and_expiration() {
        let provider = InMemorySecretProvider::new();
        let mut denied = SecretRequest::new(
            "req-deny",
            "op://Vault/Item/field",
            "API_KEY",
            "cmd",
            "reason",
            100,
            500,
        )
        .unwrap();
        denied.deny("alice", Some("not needed".into()), 200).unwrap();
        assert!(matches!(denied.status, SecretRequestStatus::Denied { .. }));
        assert!(denied.approve("alice", 250).is_err());
        assert!(denied.resolve_into_child_env(&provider, 250).is_err());

        let mut expired = SecretRequest::new(
            "req-exp",
            "op://Vault/Item/field",
            "API_KEY",
            "cmd",
            "reason",
            100,
            500,
        )
        .unwrap();
        assert!(matches!(
            expired.approve("alice", 500),
            Err(EnterpriseSecretsError::RequestExpired { .. })
        ));
        assert!(matches!(expired.status, SecretRequestStatus::Expired { .. }));
    }

    // --- 1Password Connect request & CLI builder tests ---

    #[test]
    fn connect_client_builds_requests_cli_args_and_extracts_fields() {
        // Non-loopback plaintext HTTP must be refused.
        assert!(OnePasswordConnectClient::new(
            "http://connect.corp.internal",
            RedactedSecret::new("token")
        )
        .is_err());

        let client = OnePasswordConnectClient::new(
            "https://connect.corp.internal:8443/",
            RedactedSecret::new("connect_jwt_secret"),
        )
        .unwrap();
        let secret_ref = OpSecretRef::parse("op://Prod Vault/Stripe Key/API/secret_key").unwrap();

        let item_req = client.build_get_item_request(&secret_ref);
        assert_eq!(item_req.method, "GET");
        assert_eq!(
            item_req.url,
            "https://connect.corp.internal:8443/v1/vaults/Prod%20Vault/items/Stripe%20Key"
        );
        assert_eq!(format!("{item_req:?}").contains("connect_jwt_secret"), false);
        assert_eq!(
            item_req.authorization_header.expose_secret(),
            "Bearer connect_jwt_secret"
        );

        let cli_args = OnePasswordConnectClient::build_service_account_cli_args(&secret_ref);
        assert_eq!(
            cli_args,
            vec!["read", "--no-newline", "op://Prod Vault/Stripe Key/API/secret_key"]
        );

        let payload = json!({
            "id": "item-1",
            "fields": [
                { "id": "other", "label": "secret_key", "value": "wrong-section", "section": { "id": "sec-other", "label": "Other" } },
                { "id": "f1", "label": "secret_key", "value": "sk_live_from_connect", "section": { "id": "sec-api", "label": "API" } }
            ]
        });
        let extracted =
            OnePasswordConnectClient::extract_field_from_item_json(&payload, &secret_ref).unwrap();
        assert_eq!(extracted.expose_secret(), "sk_live_from_connect");
    }

    // --- RFC 9449 DPoP Verifier tests ---

    fn make_ed25519_dpop_proof(
        key_pair: &Ed25519KeyPair,
        typ: &str,
        claims: &DpopProofClaims,
    ) -> (String, String) {
        let jwk = DpopJwk {
            kty: "OKP".into(),
            crv: Some("Ed25519".into()),
            x: Some(URL_SAFE_NO_PAD.encode(key_pair.public_key().as_ref())),
            y: None,
            d: None,
        };
        let jkt = jwk.thumbprint_sha256().unwrap();
        let header = DpopProofHeader {
            typ: typ.into(),
            alg: "EdDSA".into(),
            jwk,
        };
        let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
        let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
        let signing_input = format!("{h}.{p}");
        let sig = key_pair.sign(signing_input.as_bytes());
        let s = URL_SAFE_NO_PAD.encode(sig.as_ref());
        (format!("{signing_input}.{s}"), jkt)
    }

    fn make_es256_dpop_proof(
        key_pair: &EcdsaKeyPair,
        rng: &SystemRandom,
        claims: &DpopProofClaims,
    ) -> (String, String) {
        let pub_bytes = key_pair.public_key().as_ref();
        assert_eq!(pub_bytes.len(), 65);
        assert_eq!(pub_bytes[0], 0x04);
        let jwk = DpopJwk {
            kty: "EC".into(),
            crv: Some("P-256".into()),
            x: Some(URL_SAFE_NO_PAD.encode(&pub_bytes[1..33])),
            y: Some(URL_SAFE_NO_PAD.encode(&pub_bytes[33..65])),
            d: None,
        };
        let jkt = jwk.thumbprint_sha256().unwrap();
        let header = DpopProofHeader {
            typ: DPOP_JWT_TYP.into(),
            alg: "ES256".into(),
            jwk,
        };
        let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
        let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
        let signing_input = format!("{h}.{p}");
        let sig = key_pair.sign(rng, signing_input.as_bytes()).unwrap();
        let s = URL_SAFE_NO_PAD.encode(sig.as_ref());
        (format!("{signing_input}.{s}"), jkt)
    }

    #[test]
    fn dpop_verifier_validates_eddsa_es256_ath_and_blocks_replays_with_ttl_eviction() {
        let rng = SystemRandom::new();
        let ed_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let ed_kp = Ed25519KeyPair::from_pkcs8(ed_pkcs8.as_ref()).unwrap();

        let access_token = "eyJhbGciOiJFZERTQSJ9.scoped-access-token";
        let ath = compute_access_token_hash(access_token);
        let now = 1_750_000_000;

        let claims = DpopProofClaims {
            jti: "jti-unique-1".into(),
            htm: "POST".into(),
            htu: "https://serve.terminalx.internal/v1/sessions".into(),
            iat: now - 5,
            ath: Some(ath.clone()),
            nonce: Some("srv-nonce-9".into()),
        };
        let (proof, jkt) = make_ed25519_dpop_proof(&ed_kp, DPOP_JWT_TYP, &claims);

        let verifier = DpopVerifier::new(DpopVerifierConfig {
            max_clock_skew_secs: 30,
            max_proof_age_secs: 120,
            jti_ttl_secs: 60,
            max_replay_entries: 128,
        });

        let req = DpopVerifyRequest {
            http_method: "post",
            // Query & fragment on incoming request URI are stripped per RFC 9449.
            http_uri: "HTTPS://SERVE.TERMINALX.INTERNAL:443/v1/sessions?foo=bar#sec",
            now_unix_secs: now,
            access_token: Some(access_token),
            expected_jkt: Some(&jkt),
            expected_nonce: Some("srv-nonce-9"),
        };

        let verified = verifier.verify_proof(&proof, &req).unwrap();
        assert_eq!(verified.jkt, jkt);
        assert_eq!(verified.htm, "POST");
        assert_eq!(verified.htu, "https://serve.terminalx.internal/v1/sessions");
        assert_eq!(verified.ath.as_deref(), Some(ath.as_str()));
        assert_eq!(verifier.replay_cache_len(), 1);

        // Immediate replay of the same `jti` must fail.
        assert!(matches!(
            verifier.verify_proof(&proof, &req),
            Err(EnterpriseSecretsError::DpopReplayDetected { .. })
        ));

        // After TTL passes, replay cache evicts the expired `jti`.
        assert_eq!(verifier.evict_expired(now + 61), 0);

        // Also verify ES256 (P-256) proof support.
        let ec_pkcs8 =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let ec_kp = EcdsaKeyPair::from_pkcs8(
            &ECDSA_P256_SHA256_FIXED_SIGNING,
            ec_pkcs8.as_ref(),
            &rng,
        )
        .unwrap();
        let ec_claims = DpopProofClaims {
            jti: "jti-es256-1".into(),
            htm: "GET".into(),
            htu: "https://serve.terminalx.internal/v1/secrets".into(),
            iat: now,
            ath: Some(ath),
            nonce: None,
        };
        let (ec_proof, ec_jkt) = make_es256_dpop_proof(&ec_kp, &rng, &ec_claims);
        let ec_req = DpopVerifyRequest {
            http_method: "GET",
            http_uri: "https://serve.terminalx.internal/v1/secrets",
            now_unix_secs: now,
            access_token: Some(access_token),
            expected_jkt: Some(&ec_jkt),
            expected_nonce: None,
        };
        let ec_verified = verifier.verify_proof(&ec_proof, &ec_req).unwrap();
        assert_eq!(ec_verified.jkt, ec_jkt);
    }

    #[test]
    fn dpop_verifier_rejects_wrong_typ_skew_ath_and_private_jwk() {
        let rng = SystemRandom::new();
        let ed_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let ed_kp = Ed25519KeyPair::from_pkcs8(ed_pkcs8.as_ref()).unwrap();
        let now = 1_750_000_000;
        let verifier = DpopVerifier::default();

        // Wrong `typ` header.
        let claims = DpopProofClaims {
            jti: "jti-bad-typ".into(),
            htm: "GET".into(),
            htu: "https://api.example/v1/x".into(),
            iat: now,
            ath: None,
            nonce: None,
        };
        let (bad_typ_proof, _) = make_ed25519_dpop_proof(&ed_kp, "JWT", &claims);
        assert!(matches!(
            verifier.verify_proof(
                &bad_typ_proof,
                &DpopVerifyRequest {
                    http_method: "GET",
                    http_uri: "https://api.example/v1/x",
                    now_unix_secs: now,
                    access_token: None,
                    expected_jkt: None,
                    expected_nonce: None,
                }
            ),
            Err(EnterpriseSecretsError::InvalidDpopProof { .. })
        ));

        // Private JWK parameter `d` must be rejected.
        let bad_jwk = DpopJwk {
            kty: "OKP".into(),
            crv: Some("Ed25519".into()),
            x: Some(URL_SAFE_NO_PAD.encode(ed_kp.public_key().as_ref())),
            y: None,
            d: Some(json!("leaked-private-key")),
        };
        assert!(bad_jwk.thumbprint_sha256().is_err());

        // Clock skew exceeded.
        let stale_claims = DpopProofClaims {
            jti: "jti-stale".into(),
            htm: "GET".into(),
            htu: "https://api.example/v1/x".into(),
            iat: now - 10_000,
            ath: None,
            nonce: None,
        };
        let (stale_proof, _) = make_ed25519_dpop_proof(&ed_kp, DPOP_JWT_TYP, &stale_claims);
        assert!(matches!(
            verifier.verify_proof(
                &stale_proof,
                &DpopVerifyRequest {
                    http_method: "GET",
                    http_uri: "https://api.example/v1/x",
                    now_unix_secs: now,
                    access_token: None,
                    expected_jkt: None,
                    expected_nonce: None,
                }
            ),
            Err(EnterpriseSecretsError::DpopClockSkewExceeded { .. })
        ));

        // Missing or wrong `ath` when access token is presented.
        let valid_claims = DpopProofClaims {
            jti: "jti-ath".into(),
            htm: "GET".into(),
            htu: "https://api.example/v1/x".into(),
            iat: now,
            ath: Some(compute_access_token_hash("wrong-token")),
            nonce: None,
        };
        let (ath_proof, _) = make_ed25519_dpop_proof(&ed_kp, DPOP_JWT_TYP, &valid_claims);
        assert!(matches!(
            verifier.verify_proof(
                &ath_proof,
                &DpopVerifyRequest {
                    http_method: "GET",
                    http_uri: "https://api.example/v1/x",
                    now_unix_secs: now,
                    access_token: Some("real-token"),
                    expected_jkt: None,
                    expected_nonce: None,
                }
            ),
            Err(EnterpriseSecretsError::DpopAccessTokenHashMismatch)
        ));
    }

    // --- ScopedTokenPolicy monotonic narrowing tests ---

    #[test]
    fn scoped_token_policy_enforces_strict_monotonic_narrowing() {
        let policy = ScopedTokenPolicy::default();
        let parent = ScopedTokenGrant {
            token_id: "tok-root".into(),
            parent_token_id: None,
            subject: "user:alice".into(),
            bound_jkt: Some("jkt-root".into()),
            scopes: ["sessions:read", "sessions:write", "secrets:request"]
                .into_iter()
                .map(String::from)
                .collect(),
            expires_at_unix: 2_000,
            delegation_depth: 0,
        };

        // Strict subset succeeds.
        let child = policy
            .delegate(
                &parent,
                "tok-subagent-1",
                "subagent:reviewer",
                &["sessions:read".into()],
                1_500,
                Some("jkt-subagent".into()),
                1_000,
            )
            .unwrap();
        assert_eq!(child.parent_token_id.as_deref(), Some("tok-root"));
        assert_eq!(child.delegation_depth, 1);
        assert_eq!(
            child.scopes,
            ["sessions:read".to_string()].into_iter().collect()
        );

        // Escalation beyond parent scopes is denied.
        let escalation = policy.delegate(
            &parent,
            "tok-escalate",
            "subagent:evil",
            &["sessions:read".into(), "admin:org".into()],
            1_500,
            None,
            1_000,
        );
        assert_eq!(
            escalation,
            Err(EnterpriseSecretsError::ScopeEscalation {
                escalated_scopes: vec!["admin:org".into()],
            })
        );

        // Equal scope set (non-strict) is denied under default strict policy.
        let non_strict = policy.delegate(
            &parent,
            "tok-same",
            "subagent:clone",
            &[
                "sessions:read".into(),
                "sessions:write".into(),
                "secrets:request".into(),
            ],
            1_500,
            None,
            1_000,
        );
        assert!(matches!(
            non_strict,
            Err(EnterpriseSecretsError::InvalidScopePolicy { .. })
        ));

        // Extending expiry beyond parent is denied.
        let extended_ttl = policy.delegate(
            &parent,
            "tok-ttl",
            "subagent:long",
            &["sessions:read".into()],
            2_500,
            None,
            1_000,
        );
        assert!(matches!(
            extended_ttl,
            Err(EnterpriseSecretsError::InvalidScopePolicy { .. })
        ));

        // Wildcard scope is denied.
        let wildcard = policy.evaluate_narrowing(
            &["sessions:read".into(), "sessions:write".into()],
            &["sessions:*".into()],
        );
        assert!(!wildcard.allowed);
    }
}
