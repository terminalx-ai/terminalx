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

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use parking_lot::Mutex;
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;
use url::Url;
use zeroize::{Zeroize, Zeroizing};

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

    /// Invokes `setter(env_var, raw_secret)` for every secret in this map so
    /// child command builders such as `portable_pty::CommandBuilder` can inject
    /// secrets directly without allocating unzeroized intermediate copies.
    pub fn apply_with(&self, mut setter: impl FnMut(&str, &str)) {
        for (name, secret) in &self.vars {
            setter(name, secret.expose_secret());
        }
    }

    /// Scrubs every secret held by this injection map from arbitrary stdout,
    /// stderr, or transcript text before it can reach an LLM or log sink.
    pub fn scrub_text(&self, text: &str) -> String {
        let refs: Vec<&RedactedSecret> = self.vars.values().collect();
        scrub_secrets_from_text(text, &refs)
    }

    /// Returns a zeroizing snapshot of all secrets in this injection map so child output
    /// can still be scrubbed even if the store handle is concurrently revoked or expires.
    pub fn snapshot_secrets(&self) -> Vec<RedactedSecret> {
        self.vars.values().cloned().collect()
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

/// Replaces all occurrences of any active credential value (and, for values >= 8 bytes,
/// their common base64 encodings) with `[REDACTED]`.
pub fn redact_values_from_text(text: &str, patterns: &[&RedactedSecret]) -> String {
    if text.is_empty() || patterns.is_empty() {
        return text.to_string();
    }

    let mut needles: Vec<String> = Vec::with_capacity(patterns.len() * 2);
    for pattern in patterns {
        let raw = pattern.expose_secret();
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
    // remnants of a longer value unredacted.
    needles.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    needles.dedup();

    let mut redacted = text.to_string();
    for needle in &needles {
        if !needle.is_empty() && redacted.contains(needle.as_str()) {
            redacted = redacted.replace(needle.as_str(), REDACTED_PLACEHOLDER);
        }
    }
    for needle in &mut needles {
        needle.zeroize();
    }
    redacted
}

/// Replaces all occurrences of any active secret (and, for secrets >= 8 bytes,
/// their common base64 encodings) with `[REDACTED]`.
pub fn scrub_secrets_from_text(text: &str, secrets: &[&RedactedSecret]) -> String {
    redact_values_from_text(text, secrets)
}

fn build_secret_needles(secrets: &[&RedactedSecret]) -> Vec<Zeroizing<Vec<u8>>> {
    let mut raw_needles: Vec<Vec<u8>> = Vec::with_capacity(secrets.len() * 4);
    for secret in secrets {
        let raw = secret.expose_secret();
        if raw.is_empty() {
            continue;
        }
        raw_needles.push(raw.as_bytes().to_vec());
        if raw.len() >= 8 {
            raw_needles.push(STANDARD.encode(raw.as_bytes()).into_bytes());
            raw_needles.push(STANDARD_NO_PAD.encode(raw.as_bytes()).into_bytes());
            raw_needles.push(URL_SAFE_NO_PAD.encode(raw.as_bytes()).into_bytes());
        }
    }
    // Longest needles first so substrings never leave partial remnants of a longer secret.
    raw_needles.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    raw_needles.dedup();
    raw_needles.into_iter().map(Zeroizing::new).collect()
}

fn replace_bytes_all(haystack: &[u8], needle: &[u8], replacement: &[u8]) -> Option<Vec<u8>> {
    let nlen = needle.len();
    if nlen == 0 || haystack.len() < nlen {
        return None;
    }
    let first = needle[0];
    let last = needle[nlen - 1];
    let limit = haystack.len() - nlen + 1;
    let mut out: Option<Vec<u8>> = None;
    let mut i = 0;
    let mut last_copied = 0;
    while i < limit {
        let Some(rel) = haystack[i..limit].iter().position(|&b| b == first) else {
            break;
        };
        i += rel;
        if haystack[i + nlen - 1] == last && &haystack[i..i + nlen] == needle {
            let buf = out.get_or_insert_with(|| Vec::with_capacity(haystack.len()));
            buf.extend_from_slice(&haystack[last_copied..i]);
            buf.extend_from_slice(replacement);
            i += nlen;
            last_copied = i;
        } else {
            i += 1;
        }
    }
    if let Some(mut buf) = out {
        buf.extend_from_slice(&haystack[last_copied..]);
        Some(buf)
    } else {
        None
    }
}

#[inline]
fn pair_bucket(b0: u8, b1: u8) -> usize {
    (((b0 as usize).wrapping_mul(31)) ^ (b1 as usize)) & 1023
}

fn hash_raw_secret(raw: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(raw);
    hasher.finalize().into()
}

/// Stateful per-stream redactor that catches raw and base64 secret echoes even when
/// split across arbitrary chunk boundaries (PTY reads, streaming deltas, command output).
///
/// Only holds back bytes when the current buffer ends with a genuine strict prefix of
/// an active secret needle (at most `max_needle_len - 1` bytes), so non-matching
/// interactive output streams with zero latency. All buffers are zeroized on drop.
pub struct StreamingSecretScrubber {
    needles: Vec<Zeroizing<Vec<u8>>>,
    /// SHA-256 digests of raw secret values registered on this scrubber (distinct
    /// from derived base64 needles) so `merge_secrets` skips work only when every
    /// incoming raw secret has already had its full needle set generated.
    known_raw_hashes: HashSet<[u8; 32]>,
    pending: Zeroizing<Vec<u8>>,
    /// True whenever `pending` is known to contain only valid UTF-8, enabling
    /// O(1) char-boundary checks during `push_str` instead of re-validating
    /// the entire prefix on every candidate hold length.
    pending_valid_utf8: bool,
    min_needle_len: usize,
    first_byte_mask: [u64; 4],
    pair_mask: [u64; 16],
}

impl StreamingSecretScrubber {
    pub fn new(secrets: &[&RedactedSecret]) -> Self {
        let mut known_raw_hashes = HashSet::with_capacity(secrets.len());
        for secret in secrets {
            let raw = secret.expose_secret().as_bytes();
            if !raw.is_empty() {
                known_raw_hashes.insert(hash_raw_secret(raw));
            }
        }
        let mut scrubber = Self {
            needles: build_secret_needles(secrets),
            known_raw_hashes,
            pending: Zeroizing::new(Vec::new()),
            pending_valid_utf8: true,
            min_needle_len: usize::MAX,
            first_byte_mask: [0u64; 4],
            pair_mask: [0u64; 16],
        };
        scrubber.rebuild_index();
        scrubber
    }

    pub fn from_slice(secrets: &[RedactedSecret]) -> Self {
        let refs: Vec<&RedactedSecret> = secrets.iter().collect();
        Self::new(&refs)
    }

    pub fn is_active(&self) -> bool {
        !self.needles.is_empty() || !self.pending.is_empty()
    }

    fn rebuild_index(&mut self) {
        self.min_needle_len = usize::MAX;
        self.first_byte_mask = [0u64; 4];
        self.pair_mask = [0u64; 16];
        for needle in &self.needles {
            if needle.is_empty() {
                continue;
            }
            if needle.len() < self.min_needle_len {
                self.min_needle_len = needle.len();
            }
            let b0 = needle[0] as usize;
            self.first_byte_mask[b0 >> 6] |= 1u64 << (b0 & 63);
            if needle.len() >= 2 {
                let bucket = pair_bucket(needle[0], needle[1]);
                self.pair_mask[bucket >> 6] |= 1u64 << (bucket & 63);
            }
        }
    }

    /// Single-pass prefilter that quickly rules out any secret match in the
    /// common non-matching case before invoking longest-first replacement.
    fn has_any_match(&self, haystack: &[u8]) -> bool {
        let hlen = haystack.len();
        if self.needles.is_empty() || hlen < self.min_needle_len {
            return false;
        }
        if self.min_needle_len >= 2 {
            let limit = hlen - self.min_needle_len;
            let mut i = 0;
            while i <= limit {
                let b0 = haystack[i];
                let b1 = haystack[i + 1];
                let bucket = pair_bucket(b0, b1);
                if (self.pair_mask[bucket >> 6] & (1u64 << (bucket & 63))) != 0 {
                    for needle in &self.needles {
                        let nlen = needle.len();
                        if needle[0] == b0
                            && needle[1] == b1
                            && i + nlen <= hlen
                            && haystack[i + nlen - 1] == needle[nlen - 1]
                            && &haystack[i..i + nlen] == needle.as_slice()
                        {
                            return true;
                        }
                    }
                }
                i += 1;
            }
            false
        } else {
            for (i, &b0) in haystack.iter().enumerate() {
                let idx = b0 as usize;
                if (self.first_byte_mask[idx >> 6] & (1u64 << (idx & 63))) != 0 {
                    for needle in &self.needles {
                        let nlen = needle.len();
                        if needle[0] == b0
                            && i + nlen <= hlen
                            && &haystack[i..i + nlen] == needle.as_slice()
                        {
                            return true;
                        }
                    }
                }
            }
            false
        }
    }

    /// Merges any newly active secrets into this scrubber without dropping buffered state.
    pub fn merge_secrets(&mut self, secrets: &[&RedactedSecret]) {
        if secrets.is_empty() {
            return;
        }
        // Only skip rebuilding when every incoming raw secret has itself been
        // registered (not merely matched by another secret's base64 encoding).
        let mut new_secrets: Vec<&RedactedSecret> = Vec::new();
        for &secret in secrets {
            let raw = secret.expose_secret().as_bytes();
            if !raw.is_empty() && self.known_raw_hashes.insert(hash_raw_secret(raw)) {
                new_secrets.push(secret);
            }
        }
        if new_secrets.is_empty() {
            return;
        }
        let mut combined: Vec<Vec<u8>> = self.needles.iter().map(|n| n.as_slice().to_vec()).collect();
        for n in build_secret_needles(&new_secrets) {
            combined.push(n.as_slice().to_vec());
        }
        combined.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        combined.dedup();
        self.needles = combined.into_iter().map(Zeroizing::new).collect();
        self.rebuild_index();
    }

    fn scrub_pending_in_place(&mut self) {
        if !self.has_any_match(&self.pending) {
            return;
        }
        let replacement = REDACTED_PLACEHOLDER.as_bytes();
        for needle in &self.needles {
            if let Some(replaced) = replace_bytes_all(&self.pending, needle, replacement) {
                self.pending.zeroize();
                *self.pending = replaced;
            }
        }
    }

    fn longest_matching_prefix_tail_slice(
        &self,
        buf: &[u8],
        utf8_boundaries_only: bool,
        buf_is_valid_utf8: bool,
    ) -> usize {
        let len = buf.len();
        if len == 0 || self.needles.is_empty() {
            return 0;
        }
        let mut hold = 0usize;
        for needle in &self.needles {
            if needle.len() <= 1 {
                continue;
            }
            let max_k = (needle.len() - 1).min(len);
            if max_k <= hold {
                continue;
            }
            let first = needle[0];
            for k in (hold + 1..=max_k).rev() {
                let split_at = len - k;
                if buf[split_at] != first {
                    continue;
                }
                if buf[split_at..] != needle[..k] {
                    continue;
                }
                if utf8_boundaries_only {
                    let is_boundary = if buf_is_valid_utf8 {
                        split_at == 0 || split_at == len || (buf[split_at] & 0b1100_0000) != 0b1000_0000
                    } else {
                        std::str::from_utf8(&buf[..split_at]).is_ok()
                    };
                    if !is_boundary {
                        continue;
                    }
                }
                hold = k;
                break;
            }
        }
        hold
    }

    /// Feeds a byte chunk (e.g., from a PTY stream) and returns all safe-to-emit bytes.
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<u8> {
        if self.needles.is_empty() && self.pending.is_empty() {
            return chunk.to_vec();
        }
        if self.pending.is_empty() && !self.has_any_match(chunk) {
            let hold = self.longest_matching_prefix_tail_slice(chunk, false, false);
            if hold == 0 {
                return chunk.to_vec();
            }
            let emit_len = chunk.len() - hold;
            self.pending.extend_from_slice(&chunk[emit_len..]);
            self.pending_valid_utf8 = false;
            return chunk[..emit_len].to_vec();
        }
        self.pending.extend_from_slice(chunk);
        self.pending_valid_utf8 = false;
        self.scrub_pending_in_place();
        let hold = self.longest_matching_prefix_tail_slice(&self.pending, false, false);
        let emit_len = self.pending.len() - hold;
        let emit = self.pending[..emit_len].to_vec();
        let remaining = self.pending[emit_len..].to_vec();
        self.pending.zeroize();
        *self.pending = remaining;
        if self.pending.is_empty() {
            self.pending_valid_utf8 = true;
        }
        emit
    }

    /// Flushes and scrubs any held tail bytes at EOF or stream close.
    pub fn finish_bytes(&mut self) -> Vec<u8> {
        if self.pending.is_empty() {
            self.pending_valid_utf8 = true;
            return Vec::new();
        }
        self.scrub_pending_in_place();
        let emit = self.pending.as_slice().to_vec();
        self.pending.zeroize();
        self.pending.clear();
        self.pending_valid_utf8 = true;
        emit
    }

    /// Feeds a UTF-8 text chunk (e.g., `TokenDelta`, `ThinkingDelta`, `CommandOutputDelta`)
    /// and returns all safe-to-emit UTF-8 text.
    pub fn push_str(&mut self, chunk: &str) -> String {
        if self.needles.is_empty() && self.pending.is_empty() {
            return chunk.to_string();
        }
        let chunk_bytes = chunk.as_bytes();
        if self.pending.is_empty() && !self.has_any_match(chunk_bytes) {
            let hold = self.longest_matching_prefix_tail_slice(chunk_bytes, true, true);
            if hold == 0 {
                return chunk.to_string();
            }
            let emit_len = chunk_bytes.len() - hold;
            self.pending.extend_from_slice(&chunk_bytes[emit_len..]);
            self.pending_valid_utf8 = true;
            return chunk[..emit_len].to_string();
        }
        self.pending.extend_from_slice(chunk_bytes);
        self.scrub_pending_in_place();
        let hold = self.longest_matching_prefix_tail_slice(
            &self.pending,
            true,
            self.pending_valid_utf8,
        );
        let emit_len = self.pending.len() - hold;
        let emit = String::from_utf8_lossy(&self.pending[..emit_len]).into_owned();
        let remaining = self.pending[emit_len..].to_vec();
        self.pending.zeroize();
        *self.pending = remaining;
        if self.pending.is_empty() {
            self.pending_valid_utf8 = true;
        }
        emit
    }

    /// Flushes and scrubs any held UTF-8 tail at turn/tool end or EOF.
    pub fn finish_str(&mut self) -> String {
        let bytes = self.finish_bytes();
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

/// Recursively scrubs every JSON string value AND object key using only `secrets`.
pub fn scrub_json_value_with_secrets(
    value: &mut serde_json::Value,
    secrets: &[RedactedSecret],
) -> bool {
    if secrets.is_empty() {
        return false;
    }
    let refs: Vec<&RedactedSecret> = secrets.iter().collect();
    scrub_json_value_refs(value, &refs)
}

fn scrub_json_value_refs(
    value: &mut serde_json::Value,
    secrets: &[&RedactedSecret],
) -> bool {
    match value {
        serde_json::Value::String(s) => {
            let scrubbed = scrub_secrets_from_text(s, secrets);
            if scrubbed != *s {
                *s = scrubbed;
                true
            } else {
                false
            }
        }
        serde_json::Value::Array(items) => {
            let mut changed = false;
            for item in items {
                if scrub_json_value_refs(item, secrets) {
                    changed = true;
                }
            }
            changed
        }
        serde_json::Value::Object(map) => {
            let mut changed = false;
            let keys_changed = map
                .keys()
                .any(|k| scrub_secrets_from_text(k, secrets) != *k);
            if keys_changed {
                changed = true;
                let old = std::mem::take(map);
                for (k, mut v) in old {
                    let new_k = scrub_secrets_from_text(&k, secrets);
                    scrub_json_value_refs(&mut v, secrets);
                    map.insert(new_k, v);
                }
            } else {
                for v in map.values_mut() {
                    if scrub_json_value_refs(v, secrets) {
                        changed = true;
                    }
                }
            }
            changed
        }
        _ => false,
    }
}

/// Scrubs a single protocol line using ONLY `secrets`. When `line` is valid JSON,
/// parses it first and redacts string values and object keys only (preventing numeric
/// secrets from corrupting JSON syntax), falling back to raw line redaction for non-JSON lines.
pub fn scrub_json_line_with_secrets(line: &str, secrets: &[RedactedSecret]) -> String {
    if line.is_empty() || secrets.is_empty() {
        return line.to_string();
    }
    if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(line) {
        if scrub_json_value_with_secrets(&mut parsed, secrets) {
            if let Ok(serialized) = serde_json::to_string(&parsed) {
                return serialized;
            }
        } else {
            return line.to_string();
        }
    }
    let refs: Vec<&RedactedSecret> = secrets.iter().collect();
    scrub_secrets_from_text(line, &refs)
}

/// Redacts any active credential values from `text` in place.
pub fn redact_text_in_place(text: &mut String, patterns: &[RedactedSecret]) {
    if text.is_empty() || patterns.is_empty() {
        return;
    }
    let refs: Vec<&RedactedSecret> = patterns.iter().collect();
    let redacted = redact_values_from_text(text, &refs);
    if redacted != *text {
        *text = redacted;
    }
}

/// Redacts any active credential values from a protocol line in place, preserving JSON structure.
pub fn redact_json_line_in_place(line: &mut String, patterns: &[RedactedSecret]) {
    if line.is_empty() || patterns.is_empty() {
        return;
    }
    if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(line) {
        if scrub_json_value_with_secrets(&mut parsed, patterns) {
            if let Ok(serialized) = serde_json::to_string(&parsed) {
                *line = serialized;
            }
        }
        return;
    }
    redact_text_in_place(line, patterns);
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
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(20))
            .build();
        let response = agent
            .get(&req.url)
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
// Live 1Password CLI Provider & Isolated Child-Env Handle Store
// ---------------------------------------------------------------------------

/// Default time-to-live (5 minutes) for an approved in-memory child-process secret handle.
pub const DEFAULT_SECRET_HANDLE_TTL_MS: u64 = 5 * 60 * 1_000;

/// Hard upper bound on concurrently retained secret handles in memory.
pub const MAX_ACTIVE_SECRET_HANDLES: usize = 64;

/// Hard upper bound on concurrently tracked server-side pending secret requests.
pub const MAX_PENDING_SECRET_REQUESTS: usize = 128;

/// Default timeout for `op read` subprocess resolution so interactive prompts never hang threads.
pub const DEFAULT_OP_CLI_TIMEOUT: Duration = Duration::from_secs(30);

/// Default timeout for isolated child command execution via `execute_with_handle`.
pub const DEFAULT_CHILD_EXEC_TIMEOUT: Duration = Duration::from_secs(60);

/// Maximum bytes captured from a subprocess stdout or stderr pipe.
const MAX_CAPTURED_PIPE_BYTES: usize = 4 * 1024 * 1024;

/// Current wall-clock timestamp in milliseconds since Unix epoch.
pub fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn read_pipe_bounded<R: std::io::Read + Send + 'static>(
    mut reader: R,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8 * 1024];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let remaining = MAX_CAPTURED_PIPE_BYTES.saturating_sub(buf.len());
                    if remaining > 0 {
                        buf.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                }
            }
        }
        chunk.zeroize();
        buf
    })
}

fn run_command_with_timeout(
    cmd: &mut std::process::Command,
    timeout: Duration,
) -> Result<std::process::Output, std::io::Error> {
    let mut child = cmd.spawn()?;
    let stdout_handle = child.stdout.take().map(read_pipe_bounded);
    let stderr_handle = child.stderr.take().map(read_pipe_bounded);

    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stdout_handle {
                if let Ok(mut leaked) = h.join() {
                    leaked.zeroize();
                }
            }
            if let Some(h) = stderr_handle {
                if let Ok(mut leaked) = h.join() {
                    leaked.zeroize();
                }
            }
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("subprocess timed out after {}s", timeout.as_secs()),
            ));
        }
        std::thread::sleep(Duration::from_millis(15));
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

/// Availability status of the local 1Password resolution backend (Connect Server or `op` CLI).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretProviderStatus {
    pub available: bool,
    pub provider: String,
    pub message: String,
}

/// Checks whether a live 1Password backend (`OP_CONNECT_HOST`+`OP_CONNECT_TOKEN` or `op` CLI)
/// is available in the current environment without reading or returning any secret material.
pub fn check_environment_secret_provider() -> SecretProviderStatus {
    let connect_host = std::env::var("OP_CONNECT_HOST").ok().filter(|v| !v.trim().is_empty());
    let connect_token_set = std::env::var("OP_CONNECT_TOKEN")
        .ok()
        .is_some_and(|v| !v.trim().is_empty());
    if let (Some(host), true) = (connect_host, connect_token_set) {
        return SecretProviderStatus {
            available: true,
            provider: "1password-connect".into(),
            message: format!("1Password Connect configured ({host})"),
        };
    }
    if crate::binpath::resolve("op").is_some() {
        return SecretProviderStatus {
            available: true,
            provider: "1password-cli".into(),
            message: "1Password CLI (`op`) detected".into(),
        };
    }
    SecretProviderStatus {
        available: false,
        provider: "none".into(),
        message: "1Password CLI (`op`) was not found on PATH and OP_CONNECT_HOST/OP_CONNECT_TOKEN are not configured.".into(),
    }
}

/// Resolves validated `op://` references via the local 1Password CLI (`op read --no-newline`).
#[derive(Debug, Clone)]
pub struct OnePasswordCliProvider {
    binary_override: Option<PathBuf>,
    timeout: Duration,
}

impl Default for OnePasswordCliProvider {
    fn default() -> Self {
        Self {
            binary_override: None,
            timeout: DEFAULT_OP_CLI_TIMEOUT,
        }
    }
}

impl OnePasswordCliProvider {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_binary(binary: impl Into<PathBuf>) -> Self {
        Self {
            binary_override: Some(binary.into()),
            timeout: DEFAULT_OP_CLI_TIMEOUT,
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout.max(Duration::from_millis(50));
        self
    }

    fn resolve_binary(&self) -> Result<PathBuf, EnterpriseSecretsError> {
        if let Some(path) = &self.binary_override {
            return Ok(path.clone());
        }
        crate::binpath::resolve("op").ok_or_else(|| EnterpriseSecretsError::ProviderFailure {
            provider: self.provider_name().into(),
            reason: "1Password CLI (`op`) is not installed or not on PATH. Install `op` and sign in, or configure 1Password Connect.".into(),
        })
    }
}

impl SecretProvider for OnePasswordCliProvider {
    fn provider_name(&self) -> &'static str {
        "1password-cli"
    }

    fn resolve(&self, secret_ref: &OpSecretRef) -> Result<RedactedSecret, EnterpriseSecretsError> {
        let bin = self.resolve_binary()?;
        let args = OnePasswordConnectClient::build_service_account_cli_args(secret_ref);
        let mut cmd = std::process::Command::new(&bin);
        cmd.args(&args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut output = run_command_with_timeout(&mut cmd, self.timeout).map_err(|err| {
            let reason = if err.kind() == std::io::ErrorKind::NotFound {
                "1Password CLI (`op`) was not found. Install `op` and sign in before approving secret injection.".to_string()
            } else if err.kind() == std::io::ErrorKind::TimedOut {
                format!(
                    "1Password CLI (`op read`) timed out after {}s; unlock 1Password or sign in and retry.",
                    self.timeout.as_secs()
                )
            } else {
                format!("failed to launch 1Password CLI (`op`): {err}")
            };
            EnterpriseSecretsError::ProviderFailure {
                provider: self.provider_name().into(),
                reason,
            }
        })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            output.stdout.zeroize();
            output.stderr.zeroize();
            let detail = if stderr.is_empty() {
                format!("`op read` exited with status {}", output.status)
            } else if stderr.to_ascii_lowercase().contains("sign in")
                || stderr.to_ascii_lowercase().contains("not signed in")
                || stderr.to_ascii_lowercase().contains("account is not signed in")
            {
                format!("1Password CLI is signed out or locked: {stderr}")
            } else {
                stderr
            };
            return Err(EnterpriseSecretsError::ProviderFailure {
                provider: self.provider_name().into(),
                reason: detail,
            });
        }

        output.stderr.zeroize();
        let mut raw = String::from_utf8(std::mem::take(&mut output.stdout)).map_err(|err| {
            let mut bad_bytes = err.into_bytes();
            bad_bytes.zeroize();
            EnterpriseSecretsError::ProviderFailure {
                provider: self.provider_name().into(),
                reason: "1Password CLI returned non-UTF-8 secret output".into(),
            }
        })?;
        // Trim trailing CR/LF emitted by Windows wrappers without touching inner whitespace.
        while raw.ends_with('\n') || raw.ends_with('\r') {
            raw.pop();
        }
        if raw.is_empty() {
            raw.zeroize();
            return Err(EnterpriseSecretsError::SecretNotFound {
                uri: secret_ref.to_uri(),
            });
        }
        Ok(RedactedSecret::new(raw))
    }
}

/// Resolves a secret using Connect Server when `OP_CONNECT_HOST` + `OP_CONNECT_TOKEN` are set,
/// otherwise falling back to the local `op` CLI.
pub fn resolve_with_environment_provider(
    secret_ref: &OpSecretRef,
) -> Result<(RedactedSecret, &'static str), EnterpriseSecretsError> {
    if let (Ok(host), Ok(mut token)) = (
        std::env::var("OP_CONNECT_HOST"),
        std::env::var("OP_CONNECT_TOKEN"),
    ) {
        if !host.trim().is_empty() && !token.trim().is_empty() {
            let redacted_token = RedactedSecret::new(token);
            let client = OnePasswordConnectClient::new(host, redacted_token)?;
            let secret = client.resolve(secret_ref)?;
            return Ok((secret, client.provider_name()));
        }
        token.zeroize();
    }

    let cli = OnePasswordCliProvider::new();
    let secret = cli.resolve(secret_ref)?;
    Ok((secret, cli.provider_name()))
}

/// Safe, display/IPC-only metadata returned after resolving an approved secret into an
/// isolated child-process environment handle. Never contains raw secret values, lengths, or hashes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSecretHandleMetadata {
    pub handle_id: String,
    pub request_id: String,
    pub env_var: String,
    pub op_uri: String,
    pub provider: String,
    pub expires_at_ms: u64,
    pub injected_into_child_env: bool,
}

/// Result of scrubbing text against one or all active secret handles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrubbedSecretOutput {
    pub scrubbed_text: String,
    pub redactions_applied: bool,
}

/// Result of executing a child process with an isolated secret handle applied.
/// Both `stdout` and `stderr` are guaranteed to be scrubbed against the injected secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrubbedCommandExecution {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub redactions_applied: bool,
}

/// Session/tab authorization scope bound to an approved secret handle.
/// Once bound, only child processes spawned for the exact matching `(session_id, tab_id)`
/// may consume the handle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretHandleScope {
    pub session_id: String,
    pub tab_id: Option<String>,
}

/// Borrowed execution scope passed to scoped command execution APIs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SecretExecScope<'a> {
    pub session_id: &'a str,
    pub tab_id: Option<&'a str>,
}

impl SecretHandleScope {
    fn matches_exact(&self, session_id: &str, tab_id: Option<&str>) -> bool {
        self.session_id == session_id && self.tab_id.as_deref() == tab_id
    }
}

struct StoredSecretHandle {
    metadata: ResolvedSecretHandleMetadata,
    injection: ChildEnvInjection,
    scope: Option<SecretHandleScope>,
    single_use: bool,
}

/// Approvals taken out of the store for the length of one restart.
pub(crate) struct UnusedApprovals(Vec<(String, StoredSecretHandle)>);

impl UnusedApprovals {
    pub(crate) fn is_empty(&self) -> bool { self.0.is_empty() }
}

impl fmt::Debug for StoredSecretHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredSecretHandle")
            .field("metadata", &self.metadata)
            .field("scope", &self.scope)
            .field("single_use", &self.single_use)
            .field("injection", &self.injection)
            .finish()
    }
}

#[derive(Debug, Clone)]
struct RegisteredSecretRequest {
    request: SecretRequest,
    parent_scopes: Option<Vec<String>>,
    requested_scopes: Option<Vec<String>>,
}

/// Thread-safe, zeroizing in-memory store holding isolated [`ChildEnvInjection`] handles
/// and server-registered pending requests for approved 1Password secret requests.
/// Secret values never leave Rust memory over IPC.
#[derive(Default)]
pub struct ApprovedSecretHandleStore {
    handles: Mutex<HashMap<String, StoredSecretHandle>>,
    pending_requests: Mutex<HashMap<String, RegisteredSecretRequest>>,
    has_scrub_targets: AtomicBool,
    /// What the agents of each `(session, tab)` were started with, only to
    /// clean what is said there. An agent holds the value for as long as it
    /// runs, which is longer than its approval, and may have written it into
    /// its own history, from which a later start can say it again: so it is
    /// kept until the tab is closed, not only until its agent is stopped. It
    /// can only clean, and is never handed to another process.
    given: Mutex<HashMap<(String, String), Vec<RedactedSecret>>>,
}

impl fmt::Debug for ApprovedSecretHandleStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.handles.lock().len();
        let pending = self.pending_requests.lock().len();
        f.debug_struct("ApprovedSecretHandleStore")
            .field("active_handles", &count)
            .field("pending_requests", &pending)
            .field("values", &REDACTED_PLACEHOLDER)
            .finish()
    }
}

fn validate_optional_scope_pair(
    parent_scopes: Option<&[String]>,
    requested_scopes: Option<&[String]>,
) -> Result<(), EnterpriseSecretsError> {
    match (parent_scopes, requested_scopes) {
        (None, None) => Ok(()),
        (Some(_), None) | (None, Some(_)) => Err(EnterpriseSecretsError::InvalidScopePolicy {
            reason: "both parentScopes and requestedScopes must be provided together".into(),
        }),
        (Some(parent), Some(requested)) => {
            let decision = ScopedTokenPolicy::default().evaluate_narrowing(parent, requested);
            if !decision.escalated_scopes.is_empty() {
                return Err(EnterpriseSecretsError::ScopeEscalation {
                    escalated_scopes: decision.escalated_scopes,
                });
            }
            if !decision.allowed {
                return Err(EnterpriseSecretsError::InvalidScopePolicy {
                    reason: decision
                        .reason
                        .unwrap_or_else(|| "requested scopes violate monotonic narrowing".into()),
                });
            }
            Ok(())
        }
    }
}

impl ApprovedSecretHandleStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a server-side pending [`SecretRequest`] so that later operator approval can
    /// only resolve the exact URI, env var, and scopes originally requested.
    pub fn register_pending_request(
        &self,
        request: SecretRequest,
        parent_scopes: Option<Vec<String>>,
        requested_scopes: Option<Vec<String>>,
        now_ms: u64,
    ) -> Result<(), EnterpriseSecretsError> {
        if !matches!(request.status, SecretRequestStatus::Pending) {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: request.status.label().into(),
                action: "register_pending_request".into(),
            });
        }
        if request.expires_at_ms <= now_ms {
            return Err(EnterpriseSecretsError::RequestExpired {
                request_id: request.request_id,
            });
        }
        if parent_scopes.is_some() != requested_scopes.is_some() {
            return Err(EnterpriseSecretsError::InvalidScopePolicy {
                reason: "both parentScopes and requestedScopes must be provided together".into(),
            });
        }

        let mut pending = self.pending_requests.lock();
        pending.retain(|_, entry| entry.request.expires_at_ms > now_ms);
        if let Some(existing) = pending.get(&request.request_id) {
            if existing.request.secret_ref == request.secret_ref
                && existing.request.env_var == request.env_var
                && existing.parent_scopes == parent_scopes
                && existing.requested_scopes == requested_scopes
            {
                return Ok(());
            }
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: "pending".into(),
                action: format!(
                    "conflicting registration for secret request `{}`",
                    request.request_id
                ),
            });
        }
        if pending.len() >= MAX_PENDING_SECRET_REQUESTS {
            if let Some(oldest_key) = pending
                .iter()
                .min_by_key(|(_, entry)| entry.request.expires_at_ms)
                .map(|(k, _)| k.clone())
            {
                pending.remove(&oldest_key);
            }
        }
        pending.insert(
            request.request_id.clone(),
            RegisteredSecretRequest {
                request,
                parent_scopes,
                requested_scopes,
            },
        );
        Ok(())
    }

    /// Returns whether a non-expired server-side pending secret request exists for `request_id`.
    pub fn has_pending_request(&self, request_id: &str, now_ms: u64) -> bool {
        let mut pending = self.pending_requests.lock();
        pending.retain(|_, entry| entry.request.expires_at_ms > now_ms);
        pending.contains_key(request_id)
    }

    /// Fast lock-free check indicating whether any active secret handles exist
    /// that require output scrubbing on hot paths (PTY / structured events).
    pub fn has_scrub_targets(&self) -> bool {
        self.has_scrub_targets.load(Ordering::Acquire)
    }

    /// Register a redaction-only secret for `(session_id, tab_id)` (such as an ephemeral
    /// lent OAuth token) so PTY scrollback, `AgentEvent` streams, and persisted transcripts
    /// scrub it without re-injecting it into unrelated child environments.
    pub fn register_redaction_secret_for_tab(
        &self,
        session_id: &str,
        tab_id: &str,
        env_var: &str,
        secret: RedactedSecret,
        ttl_ms: u64,
        now_ms: u64,
    ) {
        let handle_id = format!("lent-redact-{}", uuid::Uuid::new_v4());
        let mut injection = ChildEnvInjection::new();
        if injection.insert(env_var, secret).is_err() {
            return;
        }
        let entry = StoredSecretHandle {
            metadata: ResolvedSecretHandleMetadata {
                handle_id: handle_id.clone(),
                request_id: format!("lent:{session_id}:{tab_id}"),
                env_var: env_var.to_string(),
                op_uri: "auth-relay://ephemeral".to_string(),
                provider: "auth-relay".to_string(),
                expires_at_ms: now_ms.saturating_add(ttl_ms.max(60_000)),
                injected_into_child_env: true,
            },
            injection,
            scope: Some(SecretHandleScope {
                session_id: session_id.to_string(),
                tab_id: Some(tab_id.to_string()),
            }),
            single_use: true,
        };
        let mut map = self.handles.lock();
        map.insert(handle_id, entry);
        self.refresh_scrub_flag(&map);
    }

    /// Snapshot all non-expired secret values scoped to `(session_id, tab_id)` for
    /// streaming PTY/stdio redaction (including redaction-only lent-grant secrets).
    pub fn redaction_snapshot_for_tab(
        &self,
        session_id: &str,
        tab_id: Option<&str>,
        now_ms: u64,
    ) -> Vec<RedactedSecret> {
        if !self.has_scrub_targets() {
            return Vec::new();
        }
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        let mut out = Vec::new();
        for entry in map.values() {
            if entry
                .scope
                .as_ref()
                .is_some_and(|s| s.matches_exact(session_id, tab_id))
            {
                for v in entry.injection.vars.values() {
                    out.push(RedactedSecret::new(v.expose_secret().to_string()));
                }
            }
        }
        out
    }

    /// Returns whether any non-expired credential handle applies to `(session_id, tab_id)`
    /// (exact tab scope, session-wide scope, or unscoped global redaction handle).
    /// Used by handover admission to ensure sessions with live redaction snapshots are
    /// never handed over across `exec()`.
    pub fn has_active_redaction_scope(
        &self,
        session_id: &str,
        tab_id: Option<&str>,
        now_ms: u64,
    ) -> bool {
        if !self.has_scrub_targets() {
            return false;
        }
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        map.values().any(|entry| match &entry.scope {
            None => true,
            Some(scope) => {
                scope.session_id == session_id
                    && (scope.tab_id.is_none() || scope.tab_id.as_deref() == tab_id)
            }
        })
    }

    fn refresh_scrub_flag(&self, map: &HashMap<String, StoredSecretHandle>) {
        self.has_scrub_targets
            .store(!map.is_empty(), Ordering::Release);
    }

    /// Evicts expired handles and pending requests, dropping and zeroizing underlying buffers.
    pub fn evict_expired(&self, now_ms: u64) -> usize {
        {
            let mut pending = self.pending_requests.lock();
            pending.retain(|_, entry| entry.request.expires_at_ms > now_ms);
        }
        let mut map = self.handles.lock();
        let before = map.len();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        before.saturating_sub(map.len())
    }

    /// Stores a resolved [`ChildEnvInjection`] under a fresh opaque handle ID and returns
    /// strictly secret-free [`ResolvedSecretHandleMetadata`].
    /// `injected_into_child_env` starts `false` until a child command actually consumes the handle.
    #[allow(clippy::too_many_arguments)]
    pub fn store_injection(
        &self,
        request_id: impl Into<String>,
        op_uri: impl Into<String>,
        env_var: impl Into<String>,
        provider: impl Into<String>,
        injection: ChildEnvInjection,
        now_ms: u64,
        ttl_ms: u64,
    ) -> ResolvedSecretHandleMetadata {
        let handle_id = format!("sec-handle-{}", uuid::Uuid::new_v4());
        let metadata = ResolvedSecretHandleMetadata {
            handle_id: handle_id.clone(),
            request_id: request_id.into(),
            env_var: env_var.into(),
            op_uri: op_uri.into(),
            provider: provider.into(),
            expires_at_ms: now_ms.saturating_add(ttl_ms.max(1_000)),
            injected_into_child_env: false,
        };
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        if map.len() >= MAX_ACTIVE_SECRET_HANDLES {
            if let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, entry)| entry.metadata.expires_at_ms)
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }
        }
        map.insert(
            handle_id,
            StoredSecretHandle {
                metadata: metadata.clone(),
                injection,
                scope: None,
                single_use: true,
            },
        );
        self.refresh_scrub_flag(&map);
        metadata
    }

    /// Validates against a server-registered pending request, enforces monotonic scope narrowing
    /// (failing closed on missing/mismatched scopes), resolves the secret on demand, and stores it
    /// into an isolated handle without ever exposing the raw secret to callers.
    ///
    /// On transient provider errors (e.g. locked 1Password CLI), the pending request remains
    /// registered so the operator can unlock and retry.
    #[allow(clippy::too_many_arguments)]
    pub fn resolve_and_store_approved_request(
        &self,
        provider: &dyn SecretProvider,
        request_id: &str,
        op_uri: &str,
        env_var: &str,
        _command: &str,
        _reason: &str,
        parent_scopes: Option<&[String]>,
        requested_scopes: Option<&[String]>,
        now_ms: u64,
    ) -> Result<ResolvedSecretHandleMetadata, EnterpriseSecretsError> {
        let parsed_uri = OpSecretRef::parse(op_uri)?;
        validate_env_var_name(env_var)?;

        let registered = {
            let mut pending = self.pending_requests.lock();
            pending.retain(|_, entry| entry.request.expires_at_ms > now_ms);
            pending.get(request_id).cloned().ok_or_else(|| {
                EnterpriseSecretsError::InvalidStateTransition {
                    from: "unregistered".into(),
                    action: format!(
                        "resolve_approved_secret_env: no pending server-side secret request `{request_id}`"
                    ),
                }
            })?
        };

        if registered.request.secret_ref != parsed_uri {
            return Err(EnterpriseSecretsError::InvalidOpUri {
                reason: "opUri does not match the registered pending secret request".into(),
            });
        }
        if registered.request.env_var != env_var {
            return Err(EnterpriseSecretsError::InvalidEnvVar {
                name: env_var.to_string(),
                reason: "envVar does not match the registered pending secret request".into(),
            });
        }

        // Enforce server-recorded scopes strictly; fail closed if caller omits or alters them.
        let effective_parent = registered.parent_scopes.as_deref().or(parent_scopes);
        let effective_requested = registered.requested_scopes.as_deref().or(requested_scopes);
        if registered.parent_scopes.is_some() || registered.requested_scopes.is_some() {
            if parent_scopes.is_some() && parent_scopes != registered.parent_scopes.as_deref() {
                return Err(EnterpriseSecretsError::InvalidScopePolicy {
                    reason: "parentScopes do not match the registered pending secret request".into(),
                });
            }
            if requested_scopes.is_some()
                && requested_scopes != registered.requested_scopes.as_deref()
            {
                return Err(EnterpriseSecretsError::InvalidScopePolicy {
                    reason: "requestedScopes do not match the registered pending secret request"
                        .into(),
                });
            }
        }
        validate_optional_scope_pair(effective_parent, effective_requested)?;

        let mut req = registered.request;
        req.approve("desktop-operator", now_ms)?;
        let canonical_uri = req.secret_ref.to_uri();
        // Resolve outside the store mutex so a slow provider never blocks other operations;
        // if resolution fails transiently, keep the pending registration for operator retry.
        let injection = req.resolve_into_child_env(provider, now_ms)?;

        // Consume the pending registration atomically only after successful resolution.
        {
            let mut pending = self.pending_requests.lock();
            if pending.remove(request_id).is_none() {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "consumed".into(),
                    action: format!("secret request `{request_id}` was already resolved"),
                });
            }
        }

        Ok(self.store_injection(
            req.request_id,
            canonical_uri,
            req.env_var,
            provider.provider_name(),
            injection,
            now_ms,
            DEFAULT_SECRET_HANDLE_TTL_MS,
        ))
    }

    /// Binds an approved, unconsumed handle to an authorized `(session_id, tab_id)`
    /// scope and verifies that it matches `request_id`. Prevents cross-session or
    /// cross-request handle hijacking.
    pub fn bind_handle_to_scope(
        &self,
        handle_id: &str,
        request_id: &str,
        session_id: &str,
        tab_id: Option<&str>,
        now_ms: u64,
    ) -> Result<ResolvedSecretHandleMetadata, EnterpriseSecretsError> {
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        let Some(entry) = map.get_mut(handle_id) else {
            return Err(EnterpriseSecretsError::RequestExpired {
                request_id: handle_id.to_string(),
            });
        };
        if entry.metadata.request_id != request_id {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: "bound".into(),
                action: format!(
                    "bind_handle_to_scope: handle `{handle_id}` does not match request `{request_id}`"
                ),
            });
        }
        if entry.single_use && entry.metadata.injected_into_child_env {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: "consumed".into(),
                action: format!("bind_handle_to_scope: handle `{handle_id}` was already consumed"),
            });
        }
        let target_scope = SecretHandleScope {
            session_id: session_id.to_string(),
            tab_id: tab_id.map(str::to_string),
        };
        if let Some(existing) = &entry.scope {
            if existing != &target_scope {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "bound".into(),
                    action: format!(
                        "bind_handle_to_scope: handle `{handle_id}` is already bound to another session"
                    ),
                });
            }
        } else {
            entry.scope = Some(target_scope);
        }
        Ok(entry.metadata.clone())
    }

    /// Returns secret-free metadata for a single non-expired handle, if present.
    pub fn metadata_for_handle(
        &self,
        handle_id: &str,
        now_ms: u64,
    ) -> Option<ResolvedSecretHandleMetadata> {
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        map.get(handle_id).map(|entry| entry.metadata.clone())
    }

    /// Validates any `explicit_handle_ids` (failing closed if any handle is missing,
    /// expired, unbound, bound to a different `(session_id, tab_id)`, or already consumed)
    /// and returns whether at least one unconsumed secret handle will be injected for
    /// this `(session_id, tab_id)` spawn. Used before selecting pooled vs dedicated servers.
    pub fn validate_and_check_handles_for_scope(
        &self,
        session_id: &str,
        tab_id: Option<&str>,
        explicit_handle_ids: &[String],
        now_ms: u64,
    ) -> Result<bool, EnterpriseSecretsError> {
        if explicit_handle_ids.is_empty() && !self.has_scrub_targets() {
            return Ok(false);
        }
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        for id in explicit_handle_ids {
            let Some(entry) = map.get(id) else {
                return Err(EnterpriseSecretsError::RequestExpired {
                    request_id: id.clone(),
                });
            };
            let Some(bound) = &entry.scope else {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "unbound".into(),
                    action: format!(
                        "validate_handles: explicit handle `{id}` is not bound to any session/tab"
                    ),
                });
            };
            if !bound.matches_exact(session_id, tab_id) {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "bound".into(),
                    action: format!(
                        "validate_handles: handle `{id}` is not authorized for this session/tab"
                    ),
                });
            }
            if entry.single_use && entry.metadata.injected_into_child_env {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "consumed".into(),
                    action: format!("validate_handles: single-use handle `{id}` was already consumed"),
                });
            }
        }
        if !explicit_handle_ids.is_empty() {
            return Ok(true);
        }
        if tab_id.is_none() {
            return Ok(false);
        }
        Ok(map.values().any(|entry| {
            entry
                .scope
                .as_ref()
                .is_some_and(|scope| scope.matches_exact(session_id, tab_id))
                && !(entry.single_use && entry.metadata.injected_into_child_env)
        }))
    }

    fn consume_entry_checked<'a>(
        entry: &'a mut StoredSecretHandle,
        handle_id: &str,
        scope_check: Option<SecretExecScope<'_>>,
        action: &str,
    ) -> Result<&'a ChildEnvInjection, EnterpriseSecretsError> {
        if let Some(scope) = scope_check {
            let Some(bound) = &entry.scope else {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "unbound".into(),
                    action: format!(
                        "{action}: handle `{handle_id}` is not bound to any session/tab"
                    ),
                });
            };
            if !bound.matches_exact(scope.session_id, scope.tab_id) {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "bound".into(),
                    action: format!(
                        "{action}: handle `{handle_id}` is not authorized for this session/tab"
                    ),
                });
            }
        }
        if entry.single_use && entry.metadata.injected_into_child_env {
            return Err(EnterpriseSecretsError::InvalidStateTransition {
                from: "consumed".into(),
                action: format!("{action}: single-use handle `{handle_id}` was already consumed"),
            });
        }
        entry.metadata.injected_into_child_env = true;
        Ok(&entry.injection)
    }

    /// Injects an active single-use handle's secrets directly into a `std::process::Command`.
    pub fn apply_handle_to_command(
        &self,
        handle_id: &str,
        cmd: &mut std::process::Command,
        now_ms: u64,
    ) -> Result<Vec<String>, EnterpriseSecretsError> {
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        let Some(entry) = map.get_mut(handle_id) else {
            return Err(EnterpriseSecretsError::RequestExpired {
                request_id: handle_id.to_string(),
            });
        };
        let injection = Self::consume_entry_checked(entry, handle_id, None, "apply_handle_to_command")?;
        injection.apply_to_command(cmd);
        Ok(injection.env_names().into_iter().map(String::from).collect())
    }

    /// Injects an active single-use handle's secrets directly into a `tokio::process::Command`.
    pub fn apply_handle_to_tokio_command(
        &self,
        handle_id: &str,
        cmd: &mut tokio::process::Command,
        now_ms: u64,
    ) -> Result<Vec<String>, EnterpriseSecretsError> {
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        let Some(entry) = map.get_mut(handle_id) else {
            return Err(EnterpriseSecretsError::RequestExpired {
                request_id: handle_id.to_string(),
            });
        };
        let injection =
            Self::consume_entry_checked(entry, handle_id, None, "apply_handle_to_tokio_command")?;
        injection.apply_to_tokio_command(cmd);
        Ok(injection.env_names().into_iter().map(String::from).collect())
    }

    /// Consumes authorized, unconsumed handles for `(session_id, tab_id)` and/or
    /// explicitly requested `explicit_handle_ids`, applying their secrets directly via `setter`.
    ///
    /// Security invariants:
    /// - Every explicit handle ID must be bound and match the exact `(session_id, tab_id)`.
    ///   Unbound or wrong-scope explicit handles fail closed.
    /// - Ordinary session shells (`tab_id == None`) NEVER opportunistically consume any handle
    ///   when `explicit_handle_ids` is empty; only exact tab-scoped launches (`tab_id == Some(..)`)
    ///   may consume handles bound specifically to that exact tab.
    pub fn apply_bound_handles_with(
        &self,
        session_id: &str,
        tab_id: Option<&str>,
        explicit_handle_ids: &[String],
        mut setter: impl FnMut(&str, &str),
        now_ms: u64,
    ) -> Result<(Vec<String>, Vec<RedactedSecret>), EnterpriseSecretsError> {
        if explicit_handle_ids.is_empty() && (tab_id.is_none() || !self.has_scrub_targets()) {
            return Ok((Vec::new(), Vec::new()));
        }
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);

        let mut target_ids: Vec<String> = Vec::new();
        // Validate every explicit handle ID first so we fail closed before injecting anything.
        for id in explicit_handle_ids {
            let Some(entry) = map.get(id) else {
                return Err(EnterpriseSecretsError::RequestExpired {
                    request_id: id.clone(),
                });
            };
            let Some(bound) = &entry.scope else {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "unbound".into(),
                    action: format!(
                        "apply_bound_handles: explicit handle `{id}` is not bound to any session/tab"
                    ),
                });
            };
            if !bound.matches_exact(session_id, tab_id) {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "bound".into(),
                    action: format!(
                        "apply_bound_handles: handle `{id}` is not authorized for this session/tab"
                    ),
                });
            }
            if entry.single_use && entry.metadata.injected_into_child_env {
                return Err(EnterpriseSecretsError::InvalidStateTransition {
                    from: "consumed".into(),
                    action: format!(
                        "apply_bound_handles: single-use handle `{id}` was already consumed"
                    ),
                });
            }
            if !target_ids.contains(id) {
                target_ids.push(id.clone());
            }
        }

        // Only exact tab-scoped agent spawns (tab_id == Some(..)) may collect handles
        // explicitly bound to that exact `(session_id, Some(tab_id))`. Ordinary session
        // shells (`tab_id == None`) never opportunistically collect handles.
        if tab_id.is_some() {
            let mut scoped_ids: Vec<String> = map
                .iter()
                .filter(|(id, entry)| {
                    !target_ids.contains(*id)
                        && entry
                            .scope
                            .as_ref()
                            .is_some_and(|scope| scope.matches_exact(session_id, tab_id))
                        && !(entry.single_use && entry.metadata.injected_into_child_env)
                })
                .map(|(id, _)| id.clone())
                .collect();
            scoped_ids.sort();
            target_ids.extend(scoped_ids);
        }

        if target_ids.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }

        let mut env_names = Vec::new();
        let mut snapshot: Vec<RedactedSecret> = Vec::new();
        for id in &target_ids {
            if let Some(entry) = map.get_mut(id) {
                entry.injection.apply_with(&mut setter);
                entry.metadata.injected_into_child_env = true;
                env_names.extend(entry.injection.env_names().into_iter().map(String::from));
                snapshot.extend(entry.injection.snapshot_secrets());
            }
        }
        if let Some(tab_id) = tab_id.filter(|_| !snapshot.is_empty()) {
            let mut given = self.given.lock();
            let known = given.entry((session_id.into(), tab_id.into())).or_default();
            for secret in &snapshot { if !known.contains(secret) { known.push(secret.clone()); } }
        }
        Ok((env_names, snapshot))
    }

    /// Consumes authorized handles for `(session_id, tab_id)` + `explicit_handle_ids`
    /// directly into a `std::process::Command`.
    pub fn apply_bound_handles_to_command(
        &self,
        session_id: &str,
        tab_id: Option<&str>,
        explicit_handle_ids: &[String],
        cmd: &mut std::process::Command,
        now_ms: u64,
    ) -> Result<(Vec<String>, Vec<RedactedSecret>), EnterpriseSecretsError> {
        self.apply_bound_handles_with(
            session_id,
            tab_id,
            explicit_handle_ids,
            |k, v| {
                cmd.env(k, v);
            },
            now_ms,
        )
    }

    /// Consumes authorized handles for `(session_id, tab_id)` + `explicit_handle_ids`
    /// directly into a `tokio::process::Command`.
    pub fn apply_bound_handles_to_tokio_command(
        &self,
        session_id: &str,
        tab_id: Option<&str>,
        explicit_handle_ids: &[String],
        cmd: &mut tokio::process::Command,
        now_ms: u64,
    ) -> Result<(Vec<String>, Vec<RedactedSecret>), EnterpriseSecretsError> {
        self.apply_bound_handles_with(
            session_id,
            tab_id,
            explicit_handle_ids,
            |k, v| {
                cmd.env(k, v);
            },
            now_ms,
        )
    }

    /// Runs a child command with the handle's secret injected directly into its isolated env,
    /// scrubbing both stdout and stderr against a zeroizing snapshot of the injected secrets
    /// so accidental echoes are ALWAYS redacted even if the handle is revoked or expires mid-run.
    pub fn execute_with_handle(
        &self,
        handle_id: &str,
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
        now_ms: u64,
    ) -> Result<ScrubbedCommandExecution, EnterpriseSecretsError> {
        self.execute_with_handle_inner(handle_id, None, program, args, cwd, now_ms)
    }

    /// Scoped variant of [`Self::execute_with_handle`] that also verifies `scope`
    /// matches the handle's exact bound `(session_id, tab_id)` before spawning.
    pub fn execute_with_handle_for_scope(
        &self,
        handle_id: &str,
        scope: SecretExecScope<'_>,
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
        now_ms: u64,
    ) -> Result<ScrubbedCommandExecution, EnterpriseSecretsError> {
        self.execute_with_handle_inner(handle_id, Some(scope), program, args, cwd, now_ms)
    }

    fn execute_with_handle_inner(
        &self,
        handle_id: &str,
        scope_check: Option<SecretExecScope<'_>>,
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
        now_ms: u64,
    ) -> Result<ScrubbedCommandExecution, EnterpriseSecretsError> {
        let mut cmd = crate::binpath::command_for(program);
        cmd.args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        // Apply env and snapshot the injected secrets under the lock BEFORE spawning.
        let secret_snapshot: Vec<RedactedSecret> = {
            let mut map = self.handles.lock();
            map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
            self.refresh_scrub_flag(&map);
            let Some(entry) = map.get_mut(handle_id) else {
                return Err(EnterpriseSecretsError::RequestExpired {
                    request_id: handle_id.to_string(),
                });
            };
            let injection =
                Self::consume_entry_checked(entry, handle_id, scope_check, "execute_with_handle")?;
            injection.apply_to_command(&mut cmd);
            injection.snapshot_secrets()
        };

        let mut output = run_command_with_timeout(&mut cmd, DEFAULT_CHILD_EXEC_TIMEOUT).map_err(
            |err| EnterpriseSecretsError::ProviderFailure {
                provider: "child-exec".into(),
                reason: format!("failed to execute `{program}`: {err}"),
            },
        )?;

        let raw_stdout = Zeroizing::new(String::from_utf8_lossy(&output.stdout).into_owned());
        let raw_stderr = Zeroizing::new(String::from_utf8_lossy(&output.stderr).into_owned());
        output.stdout.zeroize();
        output.stderr.zeroize();

        let final_stdout = self.scrub_text(&raw_stdout, &secret_snapshot, now_ms);
        let final_stderr = self.scrub_text(&raw_stderr, &secret_snapshot, now_ms);

        let redactions_applied = final_stdout.scrubbed_text != *raw_stdout
            || final_stderr.scrubbed_text != *raw_stderr;

        Ok(ScrubbedCommandExecution {
            exit_code: output.status.code(),
            stdout: final_stdout.scrubbed_text,
            stderr: final_stderr.scrubbed_text,
            redactions_applied,
        })
    }

    /// Async counterpart to [`Self::execute_with_handle`] using `tokio::process::Command`
    /// and [`Self::apply_handle_to_tokio_command`] with guaranteed zeroized output scrubbing.
    pub async fn execute_with_handle_async(
        &self,
        handle_id: &str,
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
        now_ms: u64,
    ) -> Result<ScrubbedCommandExecution, EnterpriseSecretsError> {
        let mut cmd = tokio::process::Command::from(crate::binpath::command_for(program));
        cmd.args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let secret_snapshot: Vec<RedactedSecret> = {
            let mut map = self.handles.lock();
            map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
            self.refresh_scrub_flag(&map);
            let Some(entry) = map.get_mut(handle_id) else {
                return Err(EnterpriseSecretsError::RequestExpired {
                    request_id: handle_id.to_string(),
                });
            };
            let injection = Self::consume_entry_checked(
                entry,
                handle_id,
                None,
                "execute_with_handle_async",
            )?;
            injection.apply_to_tokio_command(&mut cmd);
            injection.snapshot_secrets()
        };

        let mut output = tokio::time::timeout(DEFAULT_CHILD_EXEC_TIMEOUT, cmd.output())
            .await
            .map_err(|_| EnterpriseSecretsError::ProviderFailure {
                provider: "child-exec".into(),
                reason: format!(
                    "command `{program}` timed out after {}s",
                    DEFAULT_CHILD_EXEC_TIMEOUT.as_secs()
                ),
            })?
            .map_err(|err| EnterpriseSecretsError::ProviderFailure {
                provider: "child-exec".into(),
                reason: format!("failed to execute `{program}`: {err}"),
            })?;

        let raw_stdout = Zeroizing::new(String::from_utf8_lossy(&output.stdout).into_owned());
        let raw_stderr = Zeroizing::new(String::from_utf8_lossy(&output.stderr).into_owned());
        output.stdout.zeroize();
        output.stderr.zeroize();

        let final_stdout = self.scrub_text(&raw_stdout, &secret_snapshot, now_ms);
        let final_stderr = self.scrub_text(&raw_stderr, &secret_snapshot, now_ms);

        let redactions_applied = final_stdout.scrubbed_text != *raw_stdout
            || final_stderr.scrubbed_text != *raw_stderr;

        Ok(ScrubbedCommandExecution {
            exit_code: output.status.code(),
            stdout: final_stdout.scrubbed_text,
            stderr: final_stderr.scrubbed_text,
            redactions_applied,
        })
    }

    /// Scrubs accidental secret echoes (raw + base64 variants) from `text` using either
    /// a specific handle or all active handles in the store. Strictly internal to Rust
    /// (never exposed over webview IPC).
    pub fn scrub_text_for_handle(
        &self,
        handle_id: Option<&str>,
        text: &str,
        now_ms: u64,
    ) -> ScrubbedSecretOutput {
        if text.is_empty() || !self.has_scrub_targets() {
            return ScrubbedSecretOutput {
                scrubbed_text: text.to_string(),
                redactions_applied: false,
            };
        }
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);

        let mut scrubbed = text.to_string();
        if let Some(id) = handle_id {
            if let Some(entry) = map.get(id) {
                scrubbed = entry.injection.scrub_text(&scrubbed);
            }
        } else {
            for entry in map.values() {
                scrubbed = entry.injection.scrub_text(&scrubbed);
            }
        }
        let redactions_applied = scrubbed != text;
        ScrubbedSecretOutput {
            scrubbed_text: scrubbed,
            redactions_applied,
        }
    }

    /// Scrubs `text` against both caller-owned child snapshots (`extra_secrets`) and
    /// all currently active handles in the store. Fast-paths with zero locking when
    /// neither source contains secrets.
    pub fn scrub_text(
        &self,
        text: &str,
        extra_secrets: &[RedactedSecret],
        now_ms: u64,
    ) -> ScrubbedSecretOutput {
        if text.is_empty() || (extra_secrets.is_empty() && !self.has_scrub_targets()) {
            return ScrubbedSecretOutput {
                scrubbed_text: text.to_string(),
                redactions_applied: false,
            };
        }
        let mut scrubbed = if extra_secrets.is_empty() {
            text.to_string()
        } else {
            let refs: Vec<&RedactedSecret> = extra_secrets.iter().collect();
            scrub_secrets_from_text(text, &refs)
        };
        if self.has_scrub_targets() {
            let store_out = self.scrub_text_for_handle(None, &scrubbed, now_ms);
            scrubbed = store_out.scrubbed_text;
        }
        let redactions_applied = scrubbed != text;
        ScrubbedSecretOutput {
            scrubbed_text: scrubbed,
            redactions_applied,
        }
    }

    /// Scrubs raw/base64 secret occurrences from PTY byte chunks. Returns `Some(scrubbed)`
    /// only when at least one redaction occurred so non-matching binary/ANSI terminal
    /// frames pass through untouched without extra allocations.
    pub fn scrub_bytes_lossy(
        &self,
        bytes: &[u8],
        extra_secrets: &[RedactedSecret],
        now_ms: u64,
    ) -> Option<Vec<u8>> {
        if bytes.is_empty() || (extra_secrets.is_empty() && !self.has_scrub_targets()) {
            return None;
        }
        let lossy = Zeroizing::new(String::from_utf8_lossy(bytes).into_owned());
        let out = self.scrub_text(&lossy, extra_secrets, now_ms);
        if out.redactions_applied {
            Some(out.scrubbed_text.into_bytes())
        } else {
            None
        }
    }

    /// Snapshots all currently active secrets in this store (zeroizing on drop) so
    /// streaming scrubbers can refresh their active needle set.
    pub fn snapshot_active_secrets(&self, now_ms: u64) -> Vec<RedactedSecret> {
        if !self.has_scrub_targets() {
            return Vec::new();
        }
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        map.values()
            .flat_map(|entry| entry.injection.snapshot_secrets())
            .collect()
    }

    /// Recursively scrubs every string value AND object key inside a `serde_json::Value`
    /// against `extra_secrets` and all active handles in this store.
    pub fn scrub_json_value(
        &self,
        value: &mut serde_json::Value,
        extra_secrets: &[RedactedSecret],
        now_ms: u64,
    ) -> bool {
        if extra_secrets.is_empty() && !self.has_scrub_targets() {
            return false;
        }
        match value {
            serde_json::Value::String(s) => {
                let out = self.scrub_text(s, extra_secrets, now_ms);
                if out.redactions_applied {
                    *s = out.scrubbed_text;
                    true
                } else {
                    false
                }
            }
            serde_json::Value::Array(items) => {
                let mut changed = false;
                for item in items {
                    if self.scrub_json_value(item, extra_secrets, now_ms) {
                        changed = true;
                    }
                }
                changed
            }
            serde_json::Value::Object(map) => {
                let mut changed = false;
                let keys_need_scrub = map
                    .keys()
                    .any(|k| self.scrub_text(k, extra_secrets, now_ms).redactions_applied);
                if keys_need_scrub {
                    changed = true;
                    let old = std::mem::take(map);
                    for (k, mut v) in old {
                        let new_k = self.scrub_text(&k, extra_secrets, now_ms).scrubbed_text;
                        self.scrub_json_value(&mut v, extra_secrets, now_ms);
                        map.insert(new_k, v);
                    }
                } else {
                    for val in map.values_mut() {
                        if self.scrub_json_value(val, extra_secrets, now_ms) {
                            changed = true;
                        }
                    }
                }
                changed
            }
            _ => false,
        }
    }

    /// The secrets the agents of `(session_id, tab_id)` were started with,
    /// whether or not their approval still holds.
    pub(crate) fn given_to_tab(&self, session_id: &str, tab_id: &str) -> Vec<RedactedSecret> {
        let given = self.given.lock();
        if given.is_empty() { return Vec::new(); }
        given.get(&(session_id.to_string(), tab_id.to_string())).cloned().unwrap_or_default()
    }

    /// [`Self::scrub_payload_with`] against the active handles alone.
    pub fn scrub_payload(&self, payload: &mut crate::events::Payload, now_ms: u64) -> bool {
        self.scrub_payload_with(payload, &[], now_ms)
    }

    /// Exhaustively scrubs all text and structured JSON fields of a [`crate::events::Payload`]
    /// before persistence or emission to the UI, against `extra_secrets` and all active handles.
    pub fn scrub_payload_with(&self, payload: &mut crate::events::Payload, extra_secrets: &[RedactedSecret], now_ms: u64) -> bool {
        if extra_secrets.is_empty() && !self.has_scrub_targets() {
            return false;
        }
        let mut changed = false;
        let scrub_str = |s: &mut String, changed: &mut bool| {
            let out = self.scrub_text(s, extra_secrets, now_ms);
            if out.redactions_applied {
                *s = out.scrubbed_text;
                *changed = true;
            }
        };
        let scrub_opt = |opt: &mut Option<String>, changed: &mut bool| {
            if let Some(s) = opt.as_mut() {
                scrub_str(s, changed);
            }
        };

        use crate::events::{Delta, Payload};
        match payload {
            Payload::HeldQueue { queue } => {
                for item in &mut queue.items {
                    scrub_str(&mut item.text, &mut changed);
                }
            }
            Payload::GoalUpdated { goal } => {
                scrub_str(&mut goal.objective, &mut changed);
            }
            Payload::GoalCleared
            | Payload::TurnCheckpoint { .. }
            | Payload::SettingsChanged { .. }
            | Payload::ProviderSettings { .. }
            | Payload::PromptAbsorbed { .. }
            | Payload::InputOccupied { .. }
            | Payload::PromptReplaced { .. }
            | Payload::PromptJoined { .. }
            | Payload::PromptWithdrawn { .. }
            | Payload::Recovery { .. }
            | Payload::Conversation { .. }
            | Payload::ModelRequestStarted
            | Payload::UsageUpdate(_)
            | Payload::ContextWindowChanged { .. }
            | Payload::ContextCompactionStarted
            | Payload::ContextCompactionLifecycle { .. }
            | Payload::ContextCompacted { .. }
            | Payload::Unknown { .. } => {}
            Payload::TurnStarted {
                model,
                provider_session_id: _,
                prompt_seq: _,
                started_by,
                initiating_prompt,
            } => {
                scrub_opt(model, &mut changed);
                scrub_opt(started_by, &mut changed);
                scrub_opt(initiating_prompt, &mut changed);
            }
            Payload::TurnCompleted {
                status: _,
                final_text,
                usage: _,
                duration_ms: _,
                head: _,
                auth_failed: _,
                detail,
            } => {
                scrub_opt(final_text, &mut changed);
                scrub_opt(detail, &mut changed);
            }
            Payload::UserMessage {
                author: _,
                bot,
                text,
                images: _,
                files: _,
                baseline: _,
                queued: _,
                cwd,
            } => {
                scrub_str(text, &mut changed);
                scrub_opt(cwd, &mut changed);
                if let Some(b) = bot.as_mut() {
                    scrub_str(&mut b.title, &mut changed);
                    scrub_str(&mut b.body, &mut changed);
                    scrub_str(&mut b.note, &mut changed);
                }
            }
            Payload::PromptChanged { prompt_seq: _, text } => scrub_str(text, &mut changed),
            Payload::AssistantText { block: _, text } => scrub_str(text, &mut changed),
            Payload::Reasoning { block: _, text } => scrub_str(text, &mut changed),
            Payload::Delta(delta) => match delta {
                Delta::TextDelta { block: _, text } | Delta::ThinkingDelta { block: _, text } => {
                    scrub_str(text, &mut changed)
                }
                Delta::InputDelta {
                    block: _,
                    partial_json,
                } => scrub_str(partial_json, &mut changed),
                Delta::BlockStart { .. } | Delta::BlockStop { .. } | Delta::Unsaved { .. } => {}
            },
            Payload::ToolCallStarted {
                call_id: _,
                name,
                tool_type: _,
                input,
                title,
            } => {
                scrub_str(name, &mut changed);
                if self.scrub_json_value(input, extra_secrets, now_ms) {
                    changed = true;
                }
                scrub_opt(title, &mut changed);
            }
            Payload::ToolCallCompleted { call_id: _, result } => {
                scrub_str(&mut result.text, &mut changed);
                if let Some(structured) = result.structured.as_mut() {
                    if self.scrub_json_value(structured, extra_secrets, now_ms) {
                        changed = true;
                    }
                }
                scrub_opt(&mut result.safety_check, &mut changed);
            }
            Payload::FileEdits { call_id: _, edits } => {
                for edit in edits {
                    scrub_str(&mut edit.path, &mut changed);
                    scrub_opt(&mut edit.old_text, &mut changed);
                    scrub_opt(&mut edit.new_text, &mut changed);
                    scrub_opt(&mut edit.unified, &mut changed);
                }
            }
            Payload::SubagentStarted {
                agent_id: _,
                call_id: _,
                label,
            } => scrub_opt(label, &mut changed),
            Payload::SubagentCompleted {
                agent_id: _,
                call_id: _,
                summary,
            } => scrub_opt(summary, &mut changed),
            Payload::BackgroundTasksChanged { tasks } => {
                for task in tasks {
                    scrub_opt(&mut task.label, &mut changed);
                    scrub_opt(&mut task.kind, &mut changed);
                    scrub_opt(&mut task.command, &mut changed);
                    scrub_opt(&mut task.output_file, &mut changed);
                }
            }
            Payload::BackgroundTaskCancelled {
                task_id: _,
                label,
                kind,
                command,
                cwd,
                output,
                output_file,
            } => {
                scrub_str(label, &mut changed);
                scrub_opt(kind, &mut changed);
                scrub_opt(command, &mut changed);
                scrub_opt(cwd, &mut changed);
                scrub_opt(output, &mut changed);
                scrub_opt(output_file, &mut changed);
            }
            Payload::PermissionRequested {
                request_id: _,
                tool_use_id: _,
                tool_name,
                input,
                cwd,
                title,
                description,
                reason,
                agent_id: _,
                agent_type,
                options,
            } => {
                scrub_str(tool_name, &mut changed);
                if self.scrub_json_value(input, extra_secrets, now_ms) {
                    changed = true;
                }
                scrub_opt(cwd, &mut changed);
                scrub_opt(title, &mut changed);
                scrub_opt(description, &mut changed);
                scrub_opt(reason, &mut changed);
                scrub_opt(agent_type, &mut changed);
                for opt in options {
                    scrub_str(&mut opt.label, &mut changed);
                }
            }
            Payload::QuestionsAsked {
                request_id: _,
                tool_use_id: _,
                questions,
            } => {
                for q in questions {
                    scrub_str(&mut q.question, &mut changed);
                    scrub_opt(&mut q.header, &mut changed);
                    for opt in &mut q.options {
                        scrub_str(&mut opt.label, &mut changed);
                        scrub_opt(&mut opt.description, &mut changed);
                    }
                }
            }
            Payload::PermissionDecided {
                request_id: _,
                tool_use_id: _,
                allowed: _,
                label,
                automatic: _,
            } => scrub_str(label, &mut changed),
            Payload::PermissionDenied {
                tool_name,
                tool_use_id: _,
                message,
            } => {
                scrub_str(tool_name, &mut changed);
                scrub_str(message, &mut changed);
            }
            Payload::TerminalPrompt { prompt } => {
                if let Some(p) = prompt.as_mut() {
                    scrub_opt(&mut p.title, &mut changed);
                    scrub_opt(&mut p.text, &mut changed);
                    scrub_opt(&mut p.dismiss, &mut changed);
                    scrub_opt(&mut p.hint, &mut changed);
                    for opt in &mut p.options {
                        scrub_str(&mut opt.label, &mut changed);
                        scrub_opt(&mut opt.description, &mut changed);
                    }
                }
            }
            Payload::CompactionSummary { text } => scrub_str(text, &mut changed),
            Payload::ApiRetry {
                attempt: _,
                max_retries: _,
                reason,
            } => scrub_opt(reason, &mut changed),
            Payload::RateLimited {
                status: _,
                resets_at: _,
                window: _,
                message,
            } => scrub_opt(message, &mut changed),
            Payload::Status { text, handoff } => {
                scrub_str(text, &mut changed);
                if let Some(h) = handoff.as_mut() {
                    scrub_str(&mut h.title, &mut changed);
                }
            }
            Payload::Error {
                message,
                fatal: _,
                detail,
            } => {
                scrub_str(message, &mut changed);
                scrub_opt(detail, &mut changed);
            }
        }
        changed
    }

    /// Exhaustively scrubs all text, command output, tool input/results, background tasks,
    /// subagent metadata, config options, and error fields on a
    /// [`crate::structured_chat::provider::StructuredEvent`] before spooling or emission.
    pub fn scrub_structured_event(
        &self,
        event: &mut crate::structured_chat::provider::StructuredEvent,
        extra_secrets: &[RedactedSecret],
        now_ms: u64,
    ) -> bool {
        if extra_secrets.is_empty() && !self.has_scrub_targets() {
            return false;
        }
        let mut changed = false;
        let scrub_str = |s: &mut String, changed: &mut bool| {
            let out = self.scrub_text(s, extra_secrets, now_ms);
            if out.redactions_applied {
                *s = out.scrubbed_text;
                *changed = true;
            }
        };
        let scrub_opt = |opt: &mut Option<String>, changed: &mut bool| {
            if let Some(s) = opt.as_mut() {
                scrub_str(s, changed);
            }
        };

        use crate::structured_chat::provider::StructuredEvent;
        match event {
            StructuredEvent::TokenDelta { text, block_id: _ }
            | StructuredEvent::AssistantMessage { text, block_id: _ }
            | StructuredEvent::ThinkingDelta { text, block_id: _ }
            | StructuredEvent::Status { text } => scrub_str(text, &mut changed),
            StructuredEvent::ToolUse {
                call_id: _,
                name,
                input,
                status: _,
            } => {
                scrub_str(name, &mut changed);
                if self.scrub_json_value(input, extra_secrets, now_ms) {
                    changed = true;
                }
            }
            StructuredEvent::ToolResult {
                call_id: _,
                output,
                is_error: _,
                exit_code: _,
            } => scrub_str(output, &mut changed),
            StructuredEvent::BackgroundTask {
                task_id: _,
                tool_use_id: _,
                running: _,
                label,
                output_file,
            } => {
                scrub_opt(label, &mut changed);
                scrub_opt(output_file, &mut changed);
            }
            StructuredEvent::CommandOutputDelta { call_id: _, chunk } => {
                scrub_str(chunk, &mut changed)
            }
            StructuredEvent::RuntimeRequest { request } => {
                scrub_str(&mut request.title, &mut changed);
                scrub_opt(&mut request.tool_name, &mut changed);
                scrub_opt(&mut request.cancel_reason, &mut changed);
                if self.scrub_json_value(&mut request.input, extra_secrets, now_ms) {
                    changed = true;
                }
                for q in &mut request.questions {
                    scrub_str(&mut q.prompt, &mut changed);
                    scrub_opt(&mut q.header, &mut changed);
                    for opt in &mut q.options {
                        scrub_str(&mut opt.label, &mut changed);
                        scrub_opt(&mut opt.description, &mut changed);
                    }
                }
            }
            StructuredEvent::RuntimeRequestResolved {
                request_id: _,
                reason,
            } => scrub_opt(reason, &mut changed),
            StructuredEvent::TurnStarted {
                turn_id: _,
                provider_session_id: _,
                model,
            } => scrub_opt(model, &mut changed),
            StructuredEvent::TurnCompleted {
                turn_id: _,
                status: _,
                final_text,
                usage: _,
            } => scrub_opt(final_text, &mut changed),
            StructuredEvent::TurnFailed {
                turn_id: _,
                message,
                recoverable: _,
            } => scrub_str(message, &mut changed),
            StructuredEvent::ProviderExited { code: _, stderr } => scrub_str(stderr, &mut changed),
            StructuredEvent::AuthRequired {
                provider,
                message,
                retry_attempts: _,
            } => {
                scrub_str(provider, &mut changed);
                scrub_str(message, &mut changed);
            }
            StructuredEvent::SubagentUpdate {
                child_id: _,
                label,
                state: _,
                tokens: _,
                error,
            } => {
                scrub_opt(label, &mut changed);
                scrub_opt(error, &mut changed);
            }
            StructuredEvent::OfSubagent { parent: _, event } => {
                if self.scrub_structured_event(event, extra_secrets, now_ms) {
                    changed = true;
                }
            }
            StructuredEvent::ConfigOptionsUpdated {
                models,
                current_model,
                thinking_levels,
                current_thinking,
                modes,
            } => {
                for m in models {
                    scrub_str(&mut m.label, &mut changed);
                    scrub_opt(&mut m.description, &mut changed);
                    for effort in &mut m.efforts {
                        scrub_str(effort, &mut changed);
                    }
                    scrub_opt(&mut m.default_effort, &mut changed);
                }
                scrub_opt(current_model, &mut changed);
                for level in thinking_levels {
                    scrub_str(level, &mut changed);
                }
                scrub_opt(current_thinking, &mut changed);
                for mode in modes {
                    scrub_str(mode, &mut changed);
                }
            }
            StructuredEvent::SlashCommandsUpdated { commands } => {
                for cmd in commands {
                    scrub_str(cmd, &mut changed);
                }
            }
            StructuredEvent::RetryNotice { cause } => scrub_str(cause, &mut changed),
        }
        changed
    }

    /// Immediately revokes and zeroizes a secret handle.
    pub fn revoke_handle(&self, handle_id: &str) -> bool {
        let mut map = self.handles.lock();
        let removed = map.remove(handle_id).is_some();
        self.refresh_scrub_flag(&map);
        removed
    }

    /// Revokes and zeroizes any active handles and pending registrations for `request_id`.
    pub fn revoke_for_request(&self, request_id: &str) -> usize {
        self.pending_requests.lock().remove(request_id);
        let mut map = self.handles.lock();
        let before = map.len();
        map.retain(|_, entry| entry.metadata.request_id != request_id);
        self.refresh_scrub_flag(&map);
        before.saturating_sub(map.len())
    }

    /// The tab is closed: nothing more is said in it, so what its agents were
    /// started with is no longer needed to clean it. Zeroized.
    pub(crate) fn forget_given_to_tab(&self, session_id: &str, tab_id: &str) {
        self.given.lock().remove(&(session_id.to_string(), tab_id.to_string()));
    }

    /// Revokes and zeroizes all handles bound to `(session_id, tab_id)`.
    pub fn revoke_for_tab(&self, session_id: &str, tab_id: &str) -> usize {
        let mut map = self.handles.lock();
        let before = map.len();
        map.retain(|_, entry| {
            !entry.scope.as_ref().is_some_and(|scope| {
                scope.session_id == session_id && scope.tab_id.as_deref() == Some(tab_id)
            })
        });
        self.refresh_scrub_flag(&map);
        before.saturating_sub(map.len())
    }

    /// Takes out the approvals bound to exactly this tab that no process has
    /// had yet, so that the stop of the tab's own restart does not revoke them.
    /// One a process has had stays, and goes with that process. Dropped, what
    /// was taken out is zeroized: a restart that fails leaves nothing behind.
    pub(crate) fn take_unused_for_tab(&self, session_id: &str, tab_id: &str, now_ms: u64) -> UnusedApprovals {
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        let ids: Vec<String> = map.iter()
            .filter(|(_, entry)| !entry.metadata.injected_into_child_env && entry.scope.as_ref().is_some_and(|scope| scope.matches_exact(session_id, Some(tab_id))))
            .map(|(id, _)| id.clone())
            .collect();
        let taken = ids.into_iter().filter_map(|id| map.remove(&id).map(|entry| (id, entry))).collect();
        self.refresh_scrub_flag(&map);
        UnusedApprovals(taken)
    }

    /// Whether an approval bound to exactly this tab still waits for a process.
    pub(crate) fn has_unused_for_tab(&self, session_id: &str, tab_id: &str, now_ms: u64) -> bool {
        self.handles.lock().values().any(|entry| entry.metadata.expires_at_ms > now_ms && !entry.metadata.injected_into_child_env
            && entry.scope.as_ref().is_some_and(|scope| scope.matches_exact(session_id, Some(tab_id))))
    }

    /// Puts back what [`Self::take_unused_for_tab`] took, with the scope and
    /// the end each had. Returns how many still hold.
    pub(crate) fn put_back(&self, approvals: UnusedApprovals, now_ms: u64) -> usize {
        let mut map = self.handles.lock();
        let still: Vec<_> = approvals.0.into_iter().filter(|(_, entry)| entry.metadata.expires_at_ms > now_ms).collect();
        let count = still.len();
        map.extend(still);
        self.refresh_scrub_flag(&map);
        count
    }

    /// Revokes and zeroizes all handles bound to `session_id` (any tab or shell).
    pub fn revoke_for_session(&self, session_id: &str) -> usize {
        self.given.lock().retain(|(session, _), _| session != session_id);
        let mut map = self.handles.lock();
        let before = map.len();
        map.retain(|_, entry| {
            !entry
                .scope
                .as_ref()
                .is_some_and(|scope| scope.session_id == session_id)
        });
        self.refresh_scrub_flag(&map);
        before.saturating_sub(map.len())
    }

    /// Revokes and zeroizes every active handle and pending request (used on shutdown).
    pub fn revoke_all(&self) -> usize {
        self.pending_requests.lock().clear();
        self.given.lock().clear();
        let mut map = self.handles.lock();
        let count = map.len();
        map.clear();
        self.refresh_scrub_flag(&map);
        count
    }

    /// Lists secret-free metadata for all non-expired handles.
    pub fn active_handles(&self, now_ms: u64) -> Vec<ResolvedSecretHandleMetadata> {
        let mut map = self.handles.lock();
        map.retain(|_, entry| entry.metadata.expires_at_ms > now_ms);
        self.refresh_scrub_flag(&map);
        map.values().map(|entry| entry.metadata.clone()).collect()
    }

    /// Registers a server-side pending secret request from a live pending permission payload.
    #[allow(clippy::too_many_arguments)]
    pub fn register_pending_from_permission(
        &self,
        request_id: &str,
        tool_name: &str,
        input: &serde_json::Value,
        fallback_command: &str,
        fallback_reason: &str,
        now_ms: u64,
    ) -> Result<(), String> {
        if !is_secret_request_permission(tool_name, input) {
            return Err(format!(
                "pending permission `{request_id}` is not a 1Password secret request"
            ));
        }
        let input_obj = input.as_object().ok_or_else(|| {
            "pending secret request payload is missing structured metadata".to_string()
        })?;
        let server_op_uri = json_pick_string(
            input_obj,
            &["opUri", "op_uri", "secretRef", "secret_ref", "uri"],
        )
        .ok_or_else(|| "pending secret request is missing `opUri`".to_string())?;
        let server_env_var = json_pick_string(
            input_obj,
            &["envVar", "env_var", "targetEnvVar", "target_env_var"],
        )
        .ok_or_else(|| "pending secret request is missing `envVar`".to_string())?;
        let server_command = json_pick_string(input_obj, &["command", "cmd"])
            .unwrap_or_else(|| fallback_command.to_string());
        let server_reason = json_pick_string(input_obj, &["reason", "justification"])
            .unwrap_or_else(|| fallback_reason.to_string());
        let server_parent_scopes =
            json_pick_string_vec(input_obj, &["parentScopes", "parent_scopes"]);
        let server_requested_scopes =
            json_pick_string_vec(input_obj, &["requestedScopes", "requested_scopes"]);

        let req = SecretRequest::new(
            request_id,
            &server_op_uri,
            &server_env_var,
            &server_command,
            &server_reason,
            now_ms,
            now_ms.saturating_add(DEFAULT_SECRET_HANDLE_TTL_MS),
        )
        .map_err(|err| err.to_string())?;
        self.register_pending_request(req, server_parent_scopes, server_requested_scopes, now_ms)
            .map_err(|err| err.to_string())
    }
}

/// Environment-backed [`SecretProvider`] delegating to Connect Server when configured,
/// or local `op` CLI otherwise.
pub struct EnvironmentSecretProvider;

impl SecretProvider for EnvironmentSecretProvider {
    fn provider_name(&self) -> &'static str {
        let connect_ready = std::env::var("OP_CONNECT_HOST")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
            && std::env::var("OP_CONNECT_TOKEN")
                .ok()
                .is_some_and(|v| !v.trim().is_empty());
        if connect_ready {
            "1password-connect"
        } else {
            "1password-cli"
        }
    }

    fn resolve(&self, secret_ref: &OpSecretRef) -> Result<RedactedSecret, EnterpriseSecretsError> {
        let (secret, _) = resolve_with_environment_provider(secret_ref)?;
        Ok(secret)
    }
}

fn json_pick_string(
    obj: &serde_json::Map<String, serde_json::Value>,
    keys: &[&str],
) -> Option<String> {
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(|v| v.as_str()) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn json_pick_string_vec(
    obj: &serde_json::Map<String, serde_json::Value>,
    keys: &[&str],
) -> Option<Vec<String>> {
    for key in keys {
        if let Some(arr) = obj.get(*key).and_then(|v| v.as_array()) {
            let mut out = Vec::with_capacity(arr.len());
            let mut all_strings = true;
            for item in arr {
                if let Some(s) = item.as_str() {
                    out.push(s.to_string());
                } else {
                    all_strings = false;
                    break;
                }
            }
            if all_strings {
                return Some(out);
            }
        }
    }
    None
}

pub fn is_secret_request_permission(tool_name: &str, input: &serde_json::Value) -> bool {
    let lower = tool_name.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "secret_request" | "terminalx_secrets.secret_request"
    ) || (lower.starts_with("mcp__")
        && (lower.contains("secret") || lower.contains("1password"))
        && lower.ends_with("__secret_request"))
    {
        return true;
    }
    let Some(obj) = input.as_object() else {
        return false;
    };
    let kind = obj
        .get("kind")
        .or_else(|| obj.get("type"))
        .and_then(|v| v.as_str());
    if kind == Some("secret_request") {
        return true;
    }
    let has_op = obj.contains_key("opUri") || obj.contains_key("op_uri");
    let has_env = obj.contains_key("envVar") || obj.contains_key("env_var");
    has_op && has_env && lower.contains("secret")
}

/// Resolves a validated 1Password `op://` URI on behalf of host-scoped egress
/// secret proxy rules (`secret_proxy.rs`), keeping the raw value inside
/// [`RedactedSecret`].
pub fn resolve_proxied_op_uri(
    provider: &dyn SecretProvider,
    op_uri: &str,
) -> Result<RedactedSecret, EnterpriseSecretsError> {
    let secret_ref = OpSecretRef::parse(op_uri)?;
    provider.resolve(&secret_ref)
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

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn check_secret_provider_status() -> SecretProviderStatus {
    check_environment_secret_provider()
}

/// Resolves an approved `op://` secret on demand via 1Password Connect or `op` CLI and stores
/// it strictly inside an isolated child-process environment handle. Never returns raw secret bytes.
///
/// When the background `local_runtime` is attached, delegates resolution into the runtime's
/// `SessionManager::secret_handles` store so spawned agent/shell child processes in the runtime
/// can consume the handle directly without raw secret bytes ever crossing IPC.
///
/// Requires a matching server-side pending secret permission request (either pre-registered in
/// [`ApprovedSecretHandleStore`] or currently pending in [`crate::AppState`] sessions) so the
/// webview cannot fabricate arbitrary `op://` lookups or bypass scope attenuation.
#[cfg(feature = "desktop")]
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn resolve_approved_secret_env(
    app_state: tauri::State<'_, crate::AppState>,
    store: tauri::State<'_, std::sync::Arc<ApprovedSecretHandleStore>>,
    request_id: String,
    op_uri: String,
    env_var: String,
    command: String,
    reason: String,
    parent_scopes: Option<Vec<String>>,
    requested_scopes: Option<Vec<String>>,
) -> Result<ResolvedSecretHandleMetadata, String> {
    let store = std::sync::Arc::clone(store.inner());
    let sessions = app_state.sessions().ok();
    tokio::task::spawn_blocking(move || {
        if let Some(ref sessions) = sessions {
            return sessions
                .resolve_approved_secret_env(
                    &request_id,
                    &op_uri,
                    &env_var,
                    &command,
                    &reason,
                    parent_scopes.as_deref(),
                    requested_scopes.as_deref(),
                )
                .map_err(|err| format!("{err:#}"));
        }

        let now_ms = current_unix_ms();
        if !store.has_pending_request(&request_id, now_ms) {
            return Err(format!(
                "no pending server-side secret request found for `{request_id}`"
            ));
        }

        let provider = EnvironmentSecretProvider;
        store
            .resolve_and_store_approved_request(
                &provider,
                &request_id,
                &op_uri,
                &env_var,
                &command,
                &reason,
                parent_scopes.as_deref(),
                requested_scopes.as_deref(),
                now_ms,
            )
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| format!("secret resolution task failed: {err}"))?
}

/// Immediately revokes and zeroizes an active isolated secret handle in both the
/// attached local runtime and the desktop fallback store.
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn revoke_secret_handle(
    app_state: tauri::State<'_, crate::AppState>,
    store: tauri::State<'_, std::sync::Arc<ApprovedSecretHandleStore>>,
    handle_id: String,
) -> Result<bool, String> {
    let local_revoked = store.revoke_handle(&handle_id);
    let sessions = app_state.sessions().ok();
    if let Some(sessions) = sessions {
        let runtime_revoked = tokio::task::spawn_blocking(move || {
            sessions
                .revoke_secret_handle(&handle_id)
                .map_err(|err| format!("{err:#}"))
        })
        .await
        .map_err(|err| format!("secret revocation task failed: {err}"))??;
        return Ok(local_revoked || runtime_revoked);
    }
    Ok(local_revoked)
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
        assert!(!format!("{item_req:?}").contains("connect_jwt_secret"));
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

    // --- Live 1Password CLI provider & ApprovedSecretHandleStore tests ---

    #[test]
    fn op_cli_provider_reports_clean_error_when_binary_is_missing() {
        let provider = OnePasswordCliProvider::with_binary("terminalx-nonexistent-op-binary-999");
        let parsed = OpSecretRef::parse("op://Engineering/Deploy/token").unwrap();
        let err = provider.resolve(&parsed).unwrap_err();
        match err {
            EnterpriseSecretsError::ProviderFailure { provider: name, reason } => {
                assert_eq!(name, "1password-cli");
                assert!(
                    reason.contains("not found") || reason.contains("failed to launch"),
                    "unexpected reason: {reason}"
                );
            }
            other => panic!("expected ProviderFailure, got {other:?}"),
        }
    }

    #[test]
    fn approved_secret_handle_store_isolates_secrets_scrubs_output_and_enforces_scopes() {
        let sentinel = "sk_live_ISOLATED_HANDLE_SENTINEL_991122";
        let mut provider = InMemorySecretProvider::new();
        provider
            .insert("op://Engineering/Release/api_key", RedactedSecret::new(sentinel))
            .unwrap();

        let store = ApprovedSecretHandleStore::new();

        // Unregistered requests must be rejected (no arbitrary URI fabrication).
        let unregistered = store.resolve_and_store_approved_request(
            &provider,
            "req-unregistered",
            "op://Engineering/Release/api_key",
            "RELEASE_API_KEY",
            "pnpm release",
            "Publish signed bundle",
            None,
            None,
            10_000,
        );
        assert!(matches!(
            unregistered,
            Err(EnterpriseSecretsError::InvalidStateTransition { .. })
        ));

        // Escalated scopes are rejected before resolution.
        let esc_req = SecretRequest::new(
            "req-esc",
            "op://Engineering/Release/api_key",
            "RELEASE_API_KEY",
            "pnpm release",
            "Publish signed bundle",
            10_000,
            60_000,
        )
        .unwrap();
        store
            .register_pending_request(
                esc_req,
                Some(vec!["secrets:read".into()]),
                Some(vec!["secrets:read".into(), "secrets:admin".into()]),
                10_000,
            )
            .unwrap();
        let escalated = store.resolve_and_store_approved_request(
            &provider,
            "req-esc",
            "op://Engineering/Release/api_key",
            "RELEASE_API_KEY",
            "pnpm release",
            "Publish signed bundle",
            Some(&["secrets:read".into()]),
            Some(&["secrets:read".into(), "secrets:admin".into()]),
            10_000,
        );
        assert!(matches!(
            escalated,
            Err(EnterpriseSecretsError::ScopeEscalation { .. })
        ));
        assert!(store.active_handles(10_000).is_empty());

        // Partial scopes (parent without requested) fail closed.
        let partial_req = SecretRequest::new(
            "req-partial",
            "op://Engineering/Release/api_key",
            "RELEASE_API_KEY",
            "pnpm release",
            "Publish signed bundle",
            10_000,
            60_000,
        )
        .unwrap();
        assert!(matches!(
            store.register_pending_request(
                partial_req,
                Some(vec!["secrets:read".into()]),
                None,
                10_000,
            ),
            Err(EnterpriseSecretsError::InvalidScopePolicy { .. })
        ));

        // Forbidden env vars are rejected.
        let forbidden = store.resolve_and_store_approved_request(
            &provider,
            "req-bad-env",
            "op://Engineering/Release/api_key",
            "LD_PRELOAD",
            "pnpm release",
            "Publish signed bundle",
            None,
            None,
            10_000,
        );
        assert!(matches!(
            forbidden,
            Err(EnterpriseSecretsError::InvalidEnvVar { .. })
        ));

        // Register a valid narrowed request and verify URI substitution is rejected.
        let ok_req = SecretRequest::new(
            "req-ok",
            "op://Engineering/Release/api_key",
            "RELEASE_API_KEY",
            "pnpm release",
            "Publish signed bundle",
            10_000,
            60_000,
        )
        .unwrap();
        store
            .register_pending_request(
                ok_req,
                Some(vec!["secrets:read".into(), "releases:write".into()]),
                Some(vec!["secrets:read".into()]),
                10_000,
            )
            .unwrap();

        let swapped_uri = store.resolve_and_store_approved_request(
            &provider,
            "req-ok",
            "op://Engineering/Other/api_key",
            "RELEASE_API_KEY",
            "pnpm release",
            "Publish signed bundle",
            Some(&["secrets:read".into(), "releases:write".into()]),
            Some(&["secrets:read".into()]),
            10_000,
        );
        assert!(matches!(
            swapped_uri,
            Err(EnterpriseSecretsError::InvalidOpUri { .. })
        ));

        // Valid narrowed request resolves into an isolated handle without claiming premature injection.
        let meta = store
            .resolve_and_store_approved_request(
                &provider,
                "req-ok",
                "op://Engineering/Release/api_key",
                "RELEASE_API_KEY",
                "pnpm release",
                "Publish signed bundle",
                Some(&["secrets:read".into(), "releases:write".into()]),
                Some(&["secrets:read".into()]),
                10_000,
            )
            .unwrap();
        assert!(meta.handle_id.starts_with("sec-handle-"));
        assert_eq!(meta.env_var, "RELEASE_API_KEY");
        assert_eq!(meta.op_uri, "op://Engineering/Release/api_key");
        assert!(!meta.injected_into_child_env);

        // Single-use: replaying the same request_id is rejected.
        assert!(store
            .resolve_and_store_approved_request(
                &provider,
                "req-ok",
                "op://Engineering/Release/api_key",
                "RELEASE_API_KEY",
                "pnpm release",
                "Publish signed bundle",
                Some(&["secrets:read".into(), "releases:write".into()]),
                Some(&["secrets:read".into()]),
                10_000,
            )
            .is_err());

        let serialized_meta = serde_json::to_string(&meta).unwrap();
        assert!(!serialized_meta.contains(sentinel));
        assert!(!format!("{store:?}").contains(sentinel));

        // Output scrubbing redacts both raw secret and base64-encoded echoes.
        let b64 = STANDARD.encode(sentinel.as_bytes());
        let leaked = format!("token={sentinel} encoded={b64}");
        let scrubbed = store.scrub_text_for_handle(Some(&meta.handle_id), &leaked, 10_100);
        assert!(scrubbed.redactions_applied);
        assert_eq!(scrubbed.scrubbed_text, "token=[REDACTED] encoded=[REDACTED]");

        // Child process execution receives the secret in its isolated env, while echoed stdout is scrubbed.
        #[cfg(windows)]
        let exec = store
            .execute_with_handle(
                &meta.handle_id,
                "cmd",
                &["/C".into(), "echo injected=%RELEASE_API_KEY%".into()],
                None,
                10_200,
            )
            .unwrap();
        #[cfg(not(windows))]
        let exec = store
            .execute_with_handle(
                &meta.handle_id,
                "sh",
                &["-c".into(), "printf 'injected=%s' \"$RELEASE_API_KEY\"".into()],
                None,
                10_200,
            )
            .unwrap();

        assert_eq!(exec.exit_code, Some(0));
        assert!(exec.redactions_applied);
        assert!(exec.stdout.contains("injected=[REDACTED]"));
        assert!(!exec.stdout.contains(sentinel));

        // Once consumed by a child process, handle metadata accurately reports injected_into_child_env = true.
        let active = store.active_handles(10_200);
        assert_eq!(active.len(), 1);
        assert!(active[0].injected_into_child_env);

        // Revocation removes the handle cleanly.
        assert!(store.revoke_handle(&meta.handle_id));
        assert!(!store.revoke_handle(&meta.handle_id));
        assert!(store.active_handles(10_300).is_empty());
    }

    #[test]
    fn execute_with_handle_still_scrubs_output_when_handle_is_revoked_mid_command() {
        let sentinel = "sk_live_CONCURRENT_REVOKE_SENTINEL_774411";
        let store = std::sync::Arc::new(ApprovedSecretHandleStore::new());
        let mut injection = ChildEnvInjection::new();
        injection
            .insert("CONCURRENT_SECRET", RedactedSecret::new(sentinel))
            .unwrap();
        let meta = store.store_injection(
            "req-concurrent",
            "op://Engineering/Deploy/secret",
            "CONCURRENT_SECRET",
            "in-memory",
            injection,
            1_000,
            DEFAULT_SECRET_HANDLE_TTL_MS,
        );

        let store_for_revoke = std::sync::Arc::clone(&store);
        let handle_for_revoke = meta.handle_id.clone();
        let revoker = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(60));
            store_for_revoke.revoke_handle(&handle_for_revoke)
        });

        #[cfg(windows)]
        let exec = store
            .execute_with_handle(
                &meta.handle_id,
                "cmd",
                &[
                    "/C".into(),
                    "ping -n 2 127.0.0.1 >nul && echo secret=%CONCURRENT_SECRET%".into(),
                ],
                None,
                1_100,
            )
            .unwrap();
        #[cfg(not(windows))]
        let exec = store
            .execute_with_handle(
                &meta.handle_id,
                "sh",
                &[
                    "-c".into(),
                    "sleep 0.15; printf 'secret=%s' \"$CONCURRENT_SECRET\"".into(),
                ],
                None,
                1_100,
            )
            .unwrap();

        assert!(revoker.join().unwrap());
        assert!(store.active_handles(1_200).is_empty());
        assert_eq!(exec.exit_code, Some(0));
        assert!(exec.redactions_applied);
        assert!(exec.stdout.contains("secret=[REDACTED]"));
        assert!(!exec.stdout.contains(sentinel));
    }

    #[test]
    fn transient_provider_failure_preserves_pending_request_for_retry() {
        let store = ApprovedSecretHandleStore::new();
        let req = SecretRequest::new(
            "req-retry",
            "op://Engineering/Deploy/key",
            "DEPLOY_KEY",
            "pnpm deploy",
            "Deploy release",
            1_000,
            60_000,
        )
        .unwrap();
        store
            .register_pending_request(req, None, None, 1_000)
            .unwrap();

        let missing_cli = OnePasswordCliProvider::with_binary("terminalx-nonexistent-op-999");
        let failed = store.resolve_and_store_approved_request(
            &missing_cli,
            "req-retry",
            "op://Engineering/Deploy/key",
            "DEPLOY_KEY",
            "pnpm deploy",
            "Deploy release",
            None,
            None,
            1_100,
        );
        assert!(failed.is_err());
        assert!(store.has_pending_request("req-retry", 1_200));

        // After unlocking/fixing provider, retrying the same request_id succeeds.
        let mut ok_provider = InMemorySecretProvider::new();
        ok_provider
            .insert(
                "op://Engineering/Deploy/key",
                RedactedSecret::new("sk_live_retry_success_12345"),
            )
            .unwrap();
        let meta = store
            .resolve_and_store_approved_request(
                &ok_provider,
                "req-retry",
                "op://Engineering/Deploy/key",
                "DEPLOY_KEY",
                "pnpm deploy",
                "Deploy release",
                None,
                None,
                1_200,
            )
            .unwrap();
        assert_eq!(meta.request_id, "req-retry");
        assert!(!store.has_pending_request("req-retry", 1_300));
    }

    #[test]
    fn handle_store_enforces_maximum_active_handle_cap() {
        let store = ApprovedSecretHandleStore::new();
        for idx in 0..(MAX_ACTIVE_SECRET_HANDLES + 5) {
            let mut inj = ChildEnvInjection::new();
            inj.insert("CAP_SECRET", RedactedSecret::new(format!("secret-val-{idx}")))
                .unwrap();
            store.store_injection(
                format!("req-{idx}"),
                "op://Engineering/Cap/val",
                "CAP_SECRET",
                "in-memory",
                inj,
                1_000 + idx as u64,
                DEFAULT_SECRET_HANDLE_TTL_MS,
            );
        }
        assert_eq!(store.active_handles(2_000).len(), MAX_ACTIVE_SECRET_HANDLES);
    }

    #[cfg(not(windows))]
    #[test]
    fn op_cli_provider_enforces_subprocess_timeout() {
        let tmp = tempfile::tempdir().unwrap();
        let slow_script = tmp.path().join("slow-op.sh");
        std::fs::write(&slow_script, "#!/bin/sh\nsleep 5\necho never\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&slow_script).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&slow_script, perms).unwrap();
        }
        let provider =
            OnePasswordCliProvider::with_binary(&slow_script).with_timeout(Duration::from_millis(120));
        let parsed = OpSecretRef::parse("op://Engineering/Deploy/token").unwrap();
        let err = provider.resolve(&parsed).unwrap_err();
        match err {
            EnterpriseSecretsError::ProviderFailure { reason, .. } => {
                assert!(reason.contains("timed out"), "expected timeout error, got: {reason}");
            }
            other => panic!("expected ProviderFailure timeout, got {other:?}"),
        }
    }

    #[test]
    fn scope_binding_enforces_session_isolation_request_matching_and_single_use() {
        let sentinel = "sk_live_SCOPE_SINGLE_USE_SENTINEL_883322";
        let mut provider = InMemorySecretProvider::new();
        provider
            .insert("op://Engineering/Deploy/api_key", RedactedSecret::new(sentinel))
            .unwrap();

        let store = ApprovedSecretHandleStore::new();
        assert!(!store.has_scrub_targets());

        let req = SecretRequest::new(
            "req-scope-1",
            "op://Engineering/Deploy/api_key",
            "DEPLOY_SECRET_KEY",
            "pnpm deploy",
            "Deploy release",
            1_000,
            60_000,
        )
        .unwrap();
        store.register_pending_request(req, None, None, 1_000).unwrap();

        let meta = store
            .resolve_and_store_approved_request(
                &provider,
                "req-scope-1",
                "op://Engineering/Deploy/api_key",
                "DEPLOY_SECRET_KEY",
                "pnpm deploy",
                "Deploy release",
                None,
                None,
                1_100,
            )
            .unwrap();
        assert!(!meta.injected_into_child_env);
        assert!(store.has_scrub_targets());

        // Mismatched request_id must fail closed.
        assert!(matches!(
            store.bind_handle_to_scope(&meta.handle_id, "req-other", "sess-a", Some("tab-1"), 1_200),
            Err(EnterpriseSecretsError::InvalidStateTransition { .. })
        ));

        // Bind strictly to (sess-a, tab-1).
        let bound = store
            .bind_handle_to_scope(&meta.handle_id, "req-scope-1", "sess-a", Some("tab-1"), 1_200)
            .unwrap();
        assert!(!bound.injected_into_child_env);

        // Re-binding to another session must fail closed.
        assert!(matches!(
            store.bind_handle_to_scope(&meta.handle_id, "req-scope-1", "sess-b", Some("tab-1"), 1_200),
            Err(EnterpriseSecretsError::InvalidStateTransition { .. })
        ));

        // Another session must NOT receive or consume this handle.
        let mut unauthorized_cmd = std::process::Command::new("sh");
        assert!(matches!(
            store.apply_bound_handles_to_command(
                "sess-b",
                Some("tab-1"),
                std::slice::from_ref(&meta.handle_id),
                &mut unauthorized_cmd,
                1_250,
            ),
            Err(EnterpriseSecretsError::InvalidStateTransition { .. })
        ));
        let (other_names, other_snaps) = store
            .apply_bound_handles_to_command("sess-b", Some("tab-1"), &[], &mut unauthorized_cmd, 1_250)
            .unwrap();
        assert!(other_names.is_empty());
        assert!(other_snaps.is_empty());
        assert!(!store.metadata_for_handle(&meta.handle_id, 1_250).unwrap().injected_into_child_env);

        // Authorized (sess-a, tab-1) child consumes the handle and receives the env var.
        #[cfg(windows)]
        let mut cmd = {
            let mut c = std::process::Command::new("cmd");
            c.args(["/C", "echo val=%DEPLOY_SECRET_KEY%"]);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = std::process::Command::new("sh");
            c.args(["-c", "printf 'val=%s' \"$DEPLOY_SECRET_KEY\""]);
            c
        };
        let (applied, snapshot) = store
            .apply_bound_handles_to_command("sess-a", Some("tab-1"), &[], &mut cmd, 1_300)
            .unwrap();
        assert_eq!(applied, vec!["DEPLOY_SECRET_KEY".to_string()]);
        assert_eq!(snapshot.len(), 1);
        assert!(store.metadata_for_handle(&meta.handle_id, 1_300).unwrap().injected_into_child_env);

        let output = cmd.output().unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert_eq!(stdout.trim_end_matches(&['\r', '\n'][..]), format!("val={sentinel}"));

        // Strict single-use: a second consumption attempt on the same handle is rejected.
        let mut second_cmd = std::process::Command::new("sh");
        assert!(matches!(
            store.apply_handle_to_command(&meta.handle_id, &mut second_cmd, 1_350),
            Err(EnterpriseSecretsError::InvalidStateTransition { .. })
        ));
        let (repeat_names, repeat_snaps) = store
            .apply_bound_handles_to_command("sess-a", Some("tab-1"), &[], &mut second_cmd, 1_350)
            .unwrap();
        assert!(repeat_names.is_empty());
        assert!(repeat_snaps.is_empty());

        // Scoped tab revocation clears and zeroizes the handle.
        assert_eq!(store.revoke_for_tab("sess-a", "tab-1"), 1);
        assert!(!store.has_scrub_targets());
        assert!(store.metadata_for_handle(&meta.handle_id, 1_400).is_none());
    }

    #[test]
    fn execute_with_handle_async_injects_via_tokio_command_and_scrubs_raw_and_base64_output() {
        let sentinel = "sk_live_TOKIO_ASYNC_HANDLE_994411";
        let b64 = STANDARD.encode(sentinel.as_bytes());
        let store = ApprovedSecretHandleStore::new();
        let mut injection = ChildEnvInjection::new();
        injection
            .insert("TOKIO_DEPLOY_KEY", RedactedSecret::new(sentinel))
            .unwrap();
        let meta = store.store_injection(
            "req-tokio-1",
            "op://Engineering/Deploy/tokio_key",
            "TOKIO_DEPLOY_KEY",
            "1password-cli",
            injection,
            2_000,
            DEFAULT_SECRET_HANDLE_TTL_MS,
        );
        assert!(!meta.injected_into_child_env);

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let exec = rt
            .block_on(async {
                #[cfg(windows)]
                {
                    store
                        .execute_with_handle_async(
                            &meta.handle_id,
                            "cmd",
                            &[
                                "/C".into(),
                                format!("echo out=%TOKIO_DEPLOY_KEY% {b64} & echo err=%TOKIO_DEPLOY_KEY% 1>&2"),
                            ],
                            None,
                            2_100,
                        )
                        .await
                }
                #[cfg(not(windows))]
                {
                    store
                        .execute_with_handle_async(
                            &meta.handle_id,
                            "sh",
                            &[
                                "-c".into(),
                                format!(
                                    "printf 'out=%s b64={b64}' \"$TOKIO_DEPLOY_KEY\"; printf 'err=%s' \"$TOKIO_DEPLOY_KEY\" >&2"
                                ),
                            ],
                            None,
                            2_100,
                        )
                        .await
                }
            })
            .unwrap();

        assert_eq!(exec.exit_code, Some(0));
        assert!(exec.redactions_applied);
        assert!(exec.stdout.contains("out=[REDACTED]"));
        assert!(!exec.stdout.contains(sentinel));
        assert!(!exec.stdout.contains(&b64));
        assert!(exec.stderr.contains("err=[REDACTED]"));
        assert!(!exec.stderr.contains(sentinel));
        assert!(store.metadata_for_handle(&meta.handle_id, 2_200).unwrap().injected_into_child_env);

        // Single-use: second async execution on the same handle is rejected.
        let second = rt.block_on(store.execute_with_handle_async(
            &meta.handle_id,
            "sh",
            &["-c".into(), "true".into()],
            None,
            2_300,
        ));
        assert!(matches!(
            second,
            Err(EnterpriseSecretsError::InvalidStateTransition { .. })
        ));
    }

    #[test]
    fn scrub_payload_structured_event_and_pty_bytes_redact_raw_and_base64_and_revoke_lifecycle() {
        let sentinel = "sk_live_TRANSCRIPT_SCRUB_SENTINEL_556677";
        let b64 = STANDARD.encode(sentinel.as_bytes());
        let url_b64 = URL_SAFE_NO_PAD.encode(sentinel.as_bytes());
        let store = ApprovedSecretHandleStore::new();
        let mut inj = ChildEnvInjection::new();
        inj.insert("SCRUB_KEY", RedactedSecret::new(sentinel)).unwrap();
        let meta = store.store_injection(
            "req-scrub-1",
            "op://Engineering/Scrub/key",
            "SCRUB_KEY",
            "1password-cli",
            inj,
            5_000,
            60_000,
        );
        store
            .bind_handle_to_scope(&meta.handle_id, "req-scrub-1", "sess-scrub", Some("tab-1"), 5_000)
            .unwrap();

        // 1. Scrub AgentEvent Payload (ToolCallCompleted text + nested JSON, AssistantText, Delta, Error).
        let mut tool_payload = crate::events::Payload::ToolCallCompleted {
            call_id: "c1".into(),
            result: crate::events::ToolResult {
                text: format!("stdout raw={sentinel} b64={b64}"),
                is_error: false,
                structured: Some(json!({ "nested": { "token": url_b64, "ok": "safe" } })),
                exit_code: Some(0),
                images: Vec::new(),
                safety_check: None,
            },
        };
        assert!(store.scrub_payload(&mut tool_payload, 5_100));
        let serialized_tool = serde_json::to_string(&tool_payload).unwrap();
        assert!(!serialized_tool.contains(sentinel));
        assert!(!serialized_tool.contains(&b64));
        assert!(!serialized_tool.contains(&url_b64));
        assert!(serialized_tool.contains(REDACTED_PLACEHOLDER));

        // 2. Scrub StructuredEvent (CommandOutputDelta + ToolResult + ProviderExited stderr).
        let mut cmd_delta = crate::structured_chat::provider::StructuredEvent::CommandOutputDelta {
            call_id: "cmd-1".into(),
            chunk: format!("echo {sentinel} {b64}"),
        };
        assert!(store.scrub_structured_event(&mut cmd_delta, &[], 5_100));
        match cmd_delta {
            crate::structured_chat::provider::StructuredEvent::CommandOutputDelta { chunk, .. } => {
                assert_eq!(chunk, "echo [REDACTED] [REDACTED]");
            }
            _ => unreachable!(),
        }

        // 3. Scrub PTY byte chunks (matching returns Some, non-matching returns None).
        let clean_bytes = b"normal terminal output \x1b[32mok\x1b[0m\r\n";
        assert!(store.scrub_bytes_lossy(clean_bytes, &[], 5_100).is_none());
        let dirty_bytes = format!("leaked={sentinel} enc={b64}\r\n").into_bytes();
        let scrubbed_bytes = store.scrub_bytes_lossy(&dirty_bytes, &[], 5_100).unwrap();
        assert_eq!(String::from_utf8(scrubbed_bytes).unwrap(), "leaked=[REDACTED] enc=[REDACTED]\r\n");

        // 4. Session revocation & TTL expiry clear scrub targets cleanly.
        assert_eq!(store.revoke_for_session("sess-scrub"), 1);
        assert!(!store.has_scrub_targets());

        // Verify TTL eviction also drops and zeroizes expired handles.
        let mut ttl_inj = ChildEnvInjection::new();
        ttl_inj.insert("TTL_KEY", RedactedSecret::new(sentinel)).unwrap();
        store.store_injection(
            "req-ttl-1",
            "op://Engineering/Ttl/key",
            "TTL_KEY",
            "1password-cli",
            ttl_inj,
            10_000,
            5_000,
        );
        assert!(store.has_scrub_targets());
        assert_eq!(store.evict_expired(15_001), 1);
        assert!(!store.has_scrub_targets());
        assert!(store.active_handles(15_001).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn runtime_secrets_rpc_executes_scoped_handle_scrubs_output_and_revokes_on_session_stop() {
        let _home = crate::store::temp_home();
        let sink = std::sync::Arc::new(crate::sink::BroadcastSink::new(64));
        let host = std::sync::Arc::new(crate::harness::host::Host::new());
        let terminals = std::sync::Arc::new(crate::pty::Terminals::new());
        let manager = crate::session::SessionManager::new(
            sink.clone(),
            std::sync::Arc::new(crate::sink::NoObserver),
            host,
            terminals,
            std::sync::Arc::default(),
            std::sync::Arc::default(),
            crate::hooks::prepare_control().unwrap(),
        );

        let sentinel = "sk_live_RUNTIME_RPC_SENTINEL_778899";
        let b64 = STANDARD.encode(sentinel.as_bytes());
        let mut inj = ChildEnvInjection::new();
        inj.insert("RUNTIME_RPC_SECRET", RedactedSecret::new(sentinel))
            .unwrap();
        let now_ms = current_unix_ms();
        let meta = manager.secret_handles().store_injection(
            "req-rpc-1",
            "op://Engineering/Runtime/rpc_secret",
            "RUNTIME_RPC_SECRET",
            "1password-cli",
            inj,
            now_ms,
            60_000,
        );
        manager
            .secret_handles()
            .bind_handle_to_scope(&meta.handle_id, "req-rpc-1", "sess-rpc-1", Some("tab-rpc-1"), now_ms)
            .unwrap();

        // Cross-session execution via local_runtime RPC must be rejected.
        let cross_session = crate::local_runtime::calls::execute(
            &manager,
            &(sink.clone() as std::sync::Arc<dyn crate::sink::EventSink>),
            "runtime.secrets.execute",
            json!({
                "handleId": meta.handle_id,
                "sessionId": "sess-other",
                "tabId": "tab-rpc-1",
                "program": "sh",
                "args": ["-c", "echo $RUNTIME_RPC_SECRET"],
            }),
        );
        assert!(cross_session.is_err());

        // Authorized session execution injects the env var and scrubs raw + base64 stdout/stderr.
        let exec_val = crate::local_runtime::calls::execute(
            &manager,
            &(sink.clone() as std::sync::Arc<dyn crate::sink::EventSink>),
            "runtime.secrets.execute",
            json!({
                "handleId": meta.handle_id,
                "sessionId": "sess-rpc-1",
                "tabId": "tab-rpc-1",
                "program": "sh",
                "args": ["-c", format!("printf 'rpc=%s b64={b64}' \"$RUNTIME_RPC_SECRET\"")],
            }),
        )
        .unwrap();
        let exec: ScrubbedCommandExecution = serde_json::from_value(exec_val).unwrap();
        assert_eq!(exec.exit_code, Some(0));
        assert!(exec.redactions_applied);
        assert_eq!(exec.stdout, "rpc=[REDACTED] b64=[REDACTED]");
        assert!(!exec.stdout.contains(sentinel));

        // Metadata RPC confirms injectedIntoChildEnv flipped to true and contains zero secret bytes.
        let meta_val = crate::local_runtime::calls::execute(
            &manager,
            &(sink.clone() as std::sync::Arc<dyn crate::sink::EventSink>),
            "runtime.secrets.metadata",
            json!({ "handleId": meta.handle_id }),
        )
        .unwrap();
        assert!(!meta_val.to_string().contains(sentinel));
        let queried: ResolvedSecretHandleMetadata = serde_json::from_value(meta_val).unwrap();
        assert!(queried.injected_into_child_env);

        // Revoke RPC removes and zeroizes the handle cleanly.
        let revoked_val = crate::local_runtime::calls::execute(
            &manager,
            &(sink as std::sync::Arc<dyn crate::sink::EventSink>),
            "runtime.secrets.revoke",
            json!({ "handleId": meta.handle_id }),
        )
        .unwrap();
        assert_eq!(revoked_val, json!(true));
        assert!(!manager.secret_handles().has_scrub_targets());
    }

    #[test]
    fn a_restart_keeps_only_its_own_tabs_unused_approvals_and_only_until_they_end() {
        let store = ApprovedSecretHandleStore::new();
        let now = 100_000;
        let approve = |request: &str, variable: &str, tab: &str| {
            let mut injection = ChildEnvInjection::new();
            injection.insert(variable, RedactedSecret::new(format!("sk_{request}_000111"))).unwrap();
            let meta = store.store_injection(request, "op://Shop/Orders/key", variable, "1password-cli", injection, now, 60_000);
            store.bind_handle_to_scope(&meta.handle_id, request, "s", Some(tab), now).unwrap();
            meta.handle_id
        };
        let env = |tab: &str, at: u64| {
            let mut command = std::process::Command::new("echo");
            store.apply_bound_handles_to_command("s", Some(tab), &[], &mut command, at).unwrap().0
        };
        // One the running agent was started with, one it has not had, and another tab's.
        let used = approve("used", "OLD_KEY", "a");
        assert_eq!(env("a", now), ["OLD_KEY"]);
        let unused = approve("unused", "NEW_KEY", "a");
        let other = approve("other", "OTHER_KEY", "b");

        let kept = store.take_unused_for_tab("s", "a", now);
        assert!(store.metadata_for_handle(&unused, now).is_none() && store.metadata_for_handle(&other, now).is_some());
        assert_eq!(store.revoke_for_tab("s", "a"), 1, "what the old agent had goes with it");
        assert!(!store.has_unused_for_tab("s", "a", now));
        assert_eq!(store.put_back(kept, now), 1);
        assert!(store.has_unused_for_tab("s", "a", now) && !store.has_unused_for_tab("s", "a", now + 60_000));
        assert!(store.metadata_for_handle(&used, now).is_none());
        assert!(env("b", now).iter().all(|name| name == "OTHER_KEY"), "it is still that tab's alone");
        assert_eq!(env("a", now), ["NEW_KEY"]);
        assert!(!store.has_unused_for_tab("s", "a", now));
        assert!(env("a", now).is_empty(), "once");

        // Its five minutes are not made longer, and an ordinary stop ends it.
        approve("late", "LATE_KEY", "a");
        let kept = store.take_unused_for_tab("s", "a", now);
        assert_eq!(store.put_back(kept, now + 60_000), 0);
        approve("stopped", "STOPPED_KEY", "a");
        assert_eq!(store.revoke_for_tab("s", "a"), 2, "with the one the agent was started with again");
        assert!(store.take_unused_for_tab("s", "a", now).is_empty());
    }

    #[test]
    fn what_an_agent_was_given_is_cleaned_after_its_approval_and_after_a_stop_until_its_tab_is_closed() {
        let store = ApprovedSecretHandleStore::new();
        let (now, late) = (10_000, 10_000 + DEFAULT_SECRET_HANDLE_TTL_MS + 1);
        let start = |request: &str, value: &str, tab: &str| {
            let mut injection = ChildEnvInjection::new();
            injection.insert("ORDERS_KEY", RedactedSecret::new(value)).unwrap();
            let meta = store.store_injection(request, "op://Shop/Orders/key", "ORDERS_KEY", "1password-cli", injection, now, DEFAULT_SECRET_HANDLE_TTL_MS);
            store.bind_handle_to_scope(&meta.handle_id, request, "s", Some(tab), now).unwrap();
            store.apply_bound_handles_to_command("s", Some(tab), &[], &mut std::process::Command::new("echo"), now).unwrap();
        };
        let said = |tab: &str, value: &str| {
            let mut payload = crate::events::Payload::AssistantText { block: None, text: format!("the key is {value}") };
            store.scrub_payload_with(&mut payload, &store.given_to_tab("s", tab), late);
            serde_json::to_string(&payload).unwrap()
        };
        start("one", "sk_first_000111", "a");
        start("two", "sk_second_000222", "b");
        store.evict_expired(late);
        assert!(!store.has_scrub_targets(), "the approvals are over");
        assert!(said("a", "sk_first_000111").contains("the key is [REDACTED]"));
        // It is kept to clean with, and nothing else: the next start does not get it.
        assert!(store.apply_bound_handles_to_command("s", Some("a"), &[], &mut std::process::Command::new("echo"), late).unwrap().0.is_empty());
        // Stopped and started again, it can still know the value from its own history.
        store.revoke_for_tab("s", "a");
        assert!(said("a", "sk_first_000111").contains("the key is [REDACTED]"));
        start("again", "sk_first_000111", "a");
        assert_eq!(store.given_to_tab("s", "a").len(), 1, "kept once");
        // A closed tab lets go of its own only.
        store.forget_given_to_tab("s", "a");
        assert!(store.given_to_tab("s", "a").is_empty());
        assert!(said("b", "sk_second_000222").contains("[REDACTED]"));
        store.revoke_for_session("s");
        assert!(store.given_to_tab("s", "b").is_empty());
        start("three", "sk_third_000333", "a");
        store.revoke_all();
        assert!(store.given_to_tab("s", "a").is_empty());
    }

    #[test]
    fn scope_isolation_rejects_unrelated_shells_cross_tab_and_unbound_handles() {
        let store = ApprovedSecretHandleStore::new();
        let now_ms = 100_000;

        // 1. Unbound handle MUST be rejected even when passed explicitly.
        let mut unbound_inj = ChildEnvInjection::new();
        unbound_inj
            .insert("UNBOUND_KEY", RedactedSecret::new("sk_unbound_000111"))
            .unwrap();
        let unbound = store.store_injection(
            "req-unbound",
            "op://Eng/Unbound/key",
            "UNBOUND_KEY",
            "1password-cli",
            unbound_inj,
            now_ms,
            60_000,
        );
        let err = store
            .apply_bound_handles_to_command(
                "sess-1",
                Some("tab-a"),
                std::slice::from_ref(&unbound.handle_id),
                &mut std::process::Command::new("echo"),
                now_ms,
            )
            .unwrap_err();
        assert!(err.to_string().contains("not bound"), "got: {err}");

        // 2. Tab A bound handle MUST NOT be consumed by an ordinary session shell (tab_id: None)
        //    with no explicit handle IDs, NOR when passed explicitly to tab_id: None or tab-b.
        let mut tab_a_inj = ChildEnvInjection::new();
        tab_a_inj
            .insert("TAB_A_SECRET", RedactedSecret::new("sk_tab_a_999888"))
            .unwrap();
        let tab_a = store.store_injection(
            "req-tab-a",
            "op://Eng/TabA/key",
            "TAB_A_SECRET",
            "1password-cli",
            tab_a_inj,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(&tab_a.handle_id, "req-tab-a", "sess-1", Some("tab-a"), now_ms)
            .unwrap();

        // Ordinary shell in same session (tab_id: None, no explicit handles): consumes 0 handles!
        let (shell_consumed, shell_secrets) = store
            .apply_bound_handles_to_command(
                "sess-1",
                None,
                &[],
                &mut std::process::Command::new("echo"),
                now_ms,
            )
            .unwrap();
        assert!(shell_consumed.is_empty());
        assert!(shell_secrets.is_empty());
        assert!(!store
            .metadata_for_handle(&tab_a.handle_id, now_ms)
            .unwrap()
            .injected_into_child_env);

        // Explicit Tab A handle on session shell (tab_id: None): REJECTED!
        let err_none = store
            .apply_bound_handles_to_command(
                "sess-1",
                None,
                std::slice::from_ref(&tab_a.handle_id),
                &mut std::process::Command::new("echo"),
                now_ms,
            )
            .unwrap_err();
        assert!(err_none.to_string().contains("not authorized"), "got: {err_none}");

        // Explicit Tab A handle on Tab B: REJECTED!
        let err_tab_b = store
            .apply_bound_handles_to_command(
                "sess-1",
                Some("tab-b"),
                std::slice::from_ref(&tab_a.handle_id),
                &mut std::process::Command::new("echo"),
                now_ms,
            )
            .unwrap_err();
        assert!(err_tab_b.to_string().contains("not authorized"), "got: {err_tab_b}");

        // Session-level handle (tab_id: None) MUST NOT be opportunistically consumed by
        // an ordinary shell with empty explicit_handle_ids; it requires an explicit handle ID.
        let mut sess_inj = ChildEnvInjection::new();
        sess_inj
            .insert("SESS_SECRET", RedactedSecret::new("sk_sess_only_555444"))
            .unwrap();
        let sess_h = store.store_injection(
            "req-sess",
            "op://Eng/Sess/key",
            "SESS_SECRET",
            "1password-cli",
            sess_inj,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(&sess_h.handle_id, "req-sess", "sess-1", None, now_ms)
            .unwrap();
        let (implicit_shell, _) = store
            .apply_bound_handles_to_command(
                "sess-1",
                None,
                &[],
                &mut std::process::Command::new("echo"),
                now_ms,
            )
            .unwrap();
        assert!(implicit_shell.is_empty());

        // Passing sess_h explicitly with exact matching scope (sess-1, None) succeeds.
        let (explicit_shell, _) = store
            .apply_bound_handles_to_command(
                "sess-1",
                None,
                std::slice::from_ref(&sess_h.handle_id),
                &mut std::process::Command::new("echo"),
                now_ms,
            )
            .unwrap();
        assert_eq!(explicit_shell.len(), 1);
    }

    #[test]
    fn streaming_secret_scrubber_redacts_raw_and_base64_across_every_split_position() {
        let sentinel = "sk_live_STREAM_SPLIT_BOUNDARY_019283";
        let b64 = STANDARD.encode(sentinel.as_bytes());
        let secret = RedactedSecret::new(sentinel);

        // Test every possible 2-chunk split position for raw secret (bytes + str).
        let raw_payload = format!("prefix:{sentinel}:suffix");
        for split in 1..raw_payload.len() {
            let mut byte_scrubber = StreamingSecretScrubber::from_slice(std::slice::from_ref(&secret));
            let mut out_bytes = byte_scrubber.push_bytes(&raw_payload.as_bytes()[..split]);
            out_bytes.extend(byte_scrubber.push_bytes(&raw_payload.as_bytes()[split..]));
            out_bytes.extend(byte_scrubber.finish_bytes());
            assert_eq!(
                String::from_utf8(out_bytes).unwrap(),
                "prefix:[REDACTED]:suffix",
                "byte split at {split}"
            );

            let mut str_scrubber = StreamingSecretScrubber::from_slice(std::slice::from_ref(&secret));
            let mut out_str = str_scrubber.push_str(&raw_payload[..split]);
            out_str.push_str(&str_scrubber.push_str(&raw_payload[split..]));
            out_str.push_str(&str_scrubber.finish_str());
            assert_eq!(out_str, "prefix:[REDACTED]:suffix", "str split at {split}");
        }

        // Test every possible 2-chunk split position for base64 secret.
        let b64_payload = format!("b64={b64}!");
        for split in 1..b64_payload.len() {
            let mut scrubber = StreamingSecretScrubber::from_slice(std::slice::from_ref(&secret));
            let mut out = scrubber.push_str(&b64_payload[..split]);
            out.push_str(&scrubber.push_str(&b64_payload[split..]));
            out.push_str(&scrubber.finish_str());
            assert_eq!(out, "b64=[REDACTED]!", "b64 split at {split}");
        }

        // Test 1-byte-at-a-time streaming for combined raw + base64 + non-matching prefix at EOF.
        let partial_prefix = &sentinel[..8];
        let combined = format!("a={sentinel} b={b64} tail={partial_prefix}");
        let mut one_by_one = StreamingSecretScrubber::from_slice(std::slice::from_ref(&secret));
        let mut streamed = Vec::new();
        for b in combined.as_bytes() {
            streamed.extend(one_by_one.push_bytes(std::slice::from_ref(b)));
        }
        streamed.extend(one_by_one.finish_bytes());
        assert_eq!(
            String::from_utf8(streamed).unwrap(),
            format!("a=[REDACTED] b=[REDACTED] tail={partial_prefix}")
        );

        // Merging already-known secrets is idempotent, and multibyte UTF-8 + 1-byte needles remain accurate.
        let mut multibyte_scrubber = StreamingSecretScrubber::from_slice(std::slice::from_ref(&secret));
        multibyte_scrubber.merge_secrets(&[&secret]);
        let mut out = multibyte_scrubber.push_str("café 🦀 ");
        out.push_str(&multibyte_scrubber.push_str(&sentinel[..10]));
        out.push_str(&multibyte_scrubber.push_str(&sentinel[10..]));
        out.push_str(&multibyte_scrubber.push_str(" done"));
        out.push_str(&multibyte_scrubber.finish_str());
        assert_eq!(out, "café 🦀 [REDACTED] done");

        let single = RedactedSecret::new("X");
        let mut tiny = StreamingSecretScrubber::from_slice(std::slice::from_ref(&single));
        let mut tiny_out = tiny.push_str("aXbXc");
        tiny_out.push_str(&tiny.finish_str());
        assert_eq!(tiny_out, "a[REDACTED]b[REDACTED]c");

        // Merging secret B whose raw value equals base64(A) must still generate and scrub base64(B).
        let secret_b = RedactedSecret::new(b64.clone());
        let b64_of_b = STANDARD.encode(b64.as_bytes());
        let mut nested = StreamingSecretScrubber::from_slice(std::slice::from_ref(&secret));
        nested.merge_secrets(&[&secret_b]);
        let mut nested_out = nested.push_str(&format!("double={b64_of_b};"));
        nested_out.push_str(&nested.finish_str());
        assert_eq!(nested_out, "double=[REDACTED];");
    }

    #[test]
    fn exhaustive_event_and_payload_scrubbing_redacts_all_fields_and_json_keys() {
        use crate::events::{BackgroundTask, Payload, ToolType, TurnStatus};
        use crate::harness::tui::{ScreenOption, ScreenPrompt};
        use crate::structured_chat::provider::{
            DiscoveredModel, StructuredEvent, SubagentState, ToolCallStatus,
        };
        use crate::structured_chat::runtime_request::{
            ResponseCapability, RuntimeQuestionItem, RuntimeQuestionOption, RuntimeRequest,
            RuntimeRequestKind, RuntimeRequestStatus,
        };

        let sentinel = "sk_live_EXHAUSTIVE_FIELD_SENTINEL_776655";
        let store = ApprovedSecretHandleStore::new();
        let mut inj = ChildEnvInjection::new();
        inj.insert("EXHAUSTIVE_KEY", RedactedSecret::new(sentinel))
            .unwrap();
        let now_ms = 200_000;
        let _meta = store.store_injection(
            "req-ex-1",
            "op://Eng/Ex/key",
            "EXHAUSTIVE_KEY",
            "1password-cli",
            inj,
            now_ms,
            60_000,
        );

        let mut events = vec![
            StructuredEvent::BackgroundTask {
                task_id: "bg-1".into(),
                tool_use_id: Some("tu-1".into()),
                running: true,
                label: Some(format!("deploy {sentinel}")),
                output_file: Some(format!("/tmp/{sentinel}.log")),
            },
            StructuredEvent::SubagentUpdate {
                child_id: "ag-1".into(),
                label: Some(format!("worker {sentinel}")),
                state: SubagentState::Failed,
                tokens: None,
                error: Some(format!("boom {sentinel}")),
            },
            StructuredEvent::ToolUse {
                call_id: "c-1".into(),
                name: format!("tool_{sentinel}"),
                input: json!({
                    format!("key_{sentinel}"): format!("val_{sentinel}"),
                    "nested": { format!("inner_{sentinel}"): [sentinel] },
                }),
                status: ToolCallStatus::Running,
            },
            StructuredEvent::RuntimeRequest {
                request: RuntimeRequest {
                    request_id: "rr-1".into(),
                    session_key: "s:t".into(),
                    kind: RuntimeRequestKind::Question,
                    status: RuntimeRequestStatus::Pending,
                    capability: ResponseCapability::Live {
                        provider_session_id: "ps-1".into(),
                    },
                    title: format!("title {sentinel}"),
                    tool_name: Some(format!("tn_{sentinel}")),
                    tool_use_id: None,
                    input: json!({ format!("rk_{sentinel}"): sentinel }),
                    questions: vec![RuntimeQuestionItem {
                        id: "q-1".into(),
                        prompt: format!("prompt {sentinel}"),
                        header: Some(format!("hdr {sentinel}")),
                        multi_select: false,
                        options: vec![RuntimeQuestionOption {
                            label: format!("lbl {sentinel}"),
                            description: Some(format!("desc {sentinel}")),
                        }],
                        free_text: false,
                        secret: false,
                    }],
                    can_allow_session: false,
                    created_at_ms: now_ms,
                    resolved_at_ms: None,
                    cancel_reason: Some(format!("cancel {sentinel}")),
                },
            },
            StructuredEvent::ConfigOptionsUpdated {
                models: vec![DiscoveredModel {
                    id: "m-1".into(),
                    label: format!("label {sentinel}"),
                    description: Some(format!("desc {sentinel}")),
                    efforts: vec![format!("eff {sentinel}")],
                    default_effort: Some(format!("def {sentinel}")),
                    is_default: true,
                }],
                current_model: Some(format!("cur {sentinel}")),
                thinking_levels: vec![format!("lvl {sentinel}")],
                current_thinking: Some(format!("curt {sentinel}")),
                modes: vec![format!("mode {sentinel}")],
            },
            StructuredEvent::SlashCommandsUpdated {
                commands: vec![format!("cmd_{sentinel}")],
            },
            StructuredEvent::RetryNotice {
                cause: format!("retry {sentinel}"),
            },
            StructuredEvent::OfSubagent {
                parent: "c-1".into(),
                event: Box::new(StructuredEvent::ToolResult {
                    call_id: "c-2".into(),
                    output: format!("read {sentinel}"),
                    is_error: false,
                    exit_code: None,
                }),
            },
        ];

        for ev in &mut events {
            assert!(store.scrub_structured_event(ev, &[], now_ms));
            let serialized = serde_json::to_string(ev).unwrap();
            assert!(
                !serialized.contains(sentinel),
                "sentinel leaked in StructuredEvent: {serialized}"
            );
            assert!(serialized.contains("[REDACTED]"));
        }

        let mut payloads = vec![
            Payload::ToolCallStarted {
                call_id: "t-1".into(),
                name: format!("tool_{sentinel}"),
                tool_type: ToolType::Shell,
                input: json!({ format!("pk_{sentinel}"): format!("pv_{sentinel}") }),
                title: Some(format!("title {sentinel}")),
            },
            Payload::BackgroundTasksChanged {
                tasks: vec![BackgroundTask {
                    id: "bg-1".into(),
                    label: Some(format!("bg {sentinel}")),
                    kind: Some("shell".into()),
                    command: Some(format!("run {sentinel}")),
                    output_file: Some(format!("/tmp/{sentinel}")),
                }],
            },
            Payload::TerminalPrompt {
                prompt: Some(ScreenPrompt {
                    id: "sp-1".into(),
                    title: Some(format!("t {sentinel}")),
                    text: Some(format!("txt {sentinel}")),
                    options: vec![ScreenOption {
                        label: format!("opt {sentinel}"),
                        description: Some(format!("optd {sentinel}")),
                    }],
                    selected: Some(0),
                    dismiss: Some(format!("esc {sentinel}")),
                    hint: Some(format!("hint {sentinel}")),
                }),
            },
            Payload::TurnCompleted {
                status: TurnStatus::Error,
                final_text: Some(format!("final {sentinel}")),
                usage: None,
                duration_ms: None,
                head: None,
                auth_failed: false,
                detail: Some(format!("err {sentinel}")),
            },
        ];

        for payload in &mut payloads {
            assert!(store.scrub_payload(payload, now_ms));
            let serialized = serde_json::to_string(payload).unwrap();
            assert!(
                !serialized.contains(sentinel),
                "sentinel leaked in Payload: {serialized}"
            );
            assert!(serialized.contains("[REDACTED]"));
        }
    }

    #[test]
    fn json_line_scrubbing_preserves_json_structure_and_isolates_child_secrets() {
        let child_secret = RedactedSecret::new("12345678");
        let line = r#"{"id":12345678,"text":"tok=12345678","k_12345678":"ok","other":"87654321"}"#;
        let scrubbed = scrub_json_line_with_secrets(line, std::slice::from_ref(&child_secret));
        let parsed: serde_json::Value =
            serde_json::from_str(&scrubbed).expect("scrubbed JSON line must remain valid JSON");
        assert_eq!(parsed["id"], json!(12345678), "numeric JSON fields must stay valid numbers");
        assert_eq!(parsed["text"], json!("tok=[REDACTED]"));
        assert_eq!(parsed["k_[REDACTED]"], json!("ok"));
        assert_eq!(parsed["other"], json!("87654321"), "unrelated secrets must not be scrubbed");

        // Non-JSON lines still fall back to raw/base64 scrubbing.
        let plain = "plain log 12345678";
        assert_eq!(
            scrub_json_line_with_secrets(plain, std::slice::from_ref(&child_secret)),
            "plain log [REDACTED]"
        );
    }
}
