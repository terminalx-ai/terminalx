//! Host-scoped egress secret proxy rules, placeholder synthesis, and header
//! injection.
//!
//! Pure-Rust core compiles identically in both desktop (`--features desktop`)
//! and headless (`terminalx-serve --no-default-features`) builds.
//!
//! Security invariants:
//! - Child processes receive only deterministic placeholder values
//!   (`<matched_prefix>tx_proxy_placeholder`) in their environment and never
//!   see raw secret values in `process.env`.
//! - Real secrets stay in the OS secret store (Keychain / DPAPI / Secret
//!   Service) or 1Password (`op://`) and are never written to `secret_proxy.json`.
//! - Real `RedactedSecret` headers are injected onto outbound HTTP/HTTPS
//!   requests ONLY when the target host exactly matches an allowlisted host,
//!   the active project is in scope, and the request is not a cross-host
//!   redirect.

use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::net::IpAddr;
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use zeroize::Zeroizing;

use crate::enterprise_secrets::{
    resolve_proxied_op_uri, validate_env_var_name, EnvironmentSecretProvider, OpSecretRef,
    RedactedSecret, SecretProvider, REDACTED_PLACEHOLDER,
};
use crate::keychain;

/// Default HTTP header name injected by the egress proxy.
pub const DEFAULT_HEADER_NAME: &str = "authorization";

/// Default prefix prepended before the real secret in the injected header.
pub const DEFAULT_HEADER_PREFIX: &str = "Bearer ";

/// Suffix used in placeholder environment values handed to child processes.
pub const PROXY_PLACEHOLDER_SUFFIX: &str = "tx_proxy_placeholder";

/// Keychain / OS secret store service identifier for proxied secret values.
pub const SECRET_PROXY_KEYCHAIN_SERVICE: &str = "dev.terminalx.secret_proxy";

const SECRET_PROXY_FILE: &str = "secret_proxy.json";
const SECRET_PROXY_LOCK: &str = "secret_proxy.lock";
const MAX_RULES: usize = 256;
const MAX_HOSTS_PER_RULE: usize = 32;
const MAX_VALUE_PREFIXES: usize = 16;
const MAX_VALUE_PREFIX_LEN: usize = 64;
const MAX_PROJECTS_PER_RULE: usize = 64;
const MAX_HEADER_NAME_LEN: usize = 128;
const MAX_HEADER_PREFIX_LEN: usize = 128;
const MAX_SECRET_BYTES: usize = 64 * 1024;

/// Hop-by-hop and request-framing headers that egress secret injection must
/// never overwrite.
const FORBIDDEN_HEADER_NAMES: &[&str] = &[
    "connection",
    "content-length",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// Structured errors for host-scoped secret proxy validation, persistence, and
/// egress injection.
#[derive(Debug, Error, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SecretProxyError {
    #[error("invalid environment variable `{name}`: {reason}")]
    InvalidEnvName { name: String, reason: String },
    #[error("invalid host `{host}`: {reason}")]
    InvalidHost { host: String, reason: String },
    #[error("add at least one allowed host")]
    EmptyHosts,
    #[error("invalid secret source: {reason}")]
    InvalidSource { reason: String },
    #[error("invalid header configuration: {reason}")]
    InvalidHeader { reason: String },
    #[error("invalid value prefix `{prefix}`: {reason}")]
    InvalidValuePrefix { prefix: String, reason: String },
    #[error("a proxied secret for `{env_name}` already exists")]
    DuplicateEnvName { env_name: String },
    #[error("proxied secret rule `{id}` was not found")]
    RuleNotFound { id: String },
    #[error("secret value for `{env_name}` is missing from its store")]
    SecretMissing { rule_id: String, env_name: String },
    #[error("could not access proxied secret storage: {reason}")]
    StorageFailure { reason: String },
    #[error("could not resolve proxied secret: {reason}")]
    ProviderFailure { reason: String },
}

/// Where the real secret value lives. Metadata persisted to disk never holds
/// plaintext secret values.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ProxiedSecretSource {
    /// Stored in the OS secret store under [`SECRET_PROXY_KEYCHAIN_SERVICE`]
    /// and account `key_id`.
    Keychain { key_id: String },
    /// Referenced via a validated 1Password `op://` URI.
    OnePassword { op_uri: String },
}

fn default_header_name() -> String {
    DEFAULT_HEADER_NAME.to_string()
}

fn default_header_prefix() -> String {
    DEFAULT_HEADER_PREFIX.to_string()
}

/// Persisted metadata for a host-scoped proxied secret.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxiedSecretRule {
    pub id: String,
    pub env_name: String,
    pub source: ProxiedSecretSource,
    pub hosts: Vec<String>,
    #[serde(default = "default_header_name")]
    pub header_name: String,
    #[serde(default = "default_header_prefix")]
    pub header_prefix: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub value_prefixes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projects: Vec<String>,
}

/// Source payload sent when creating or updating a proxied secret.
/// Intentionally does not implement `Serialize` so raw secret inputs cannot be
/// echoed back over IPC or written to disk.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ProxiedSecretSourceInput {
    Keychain {
        #[serde(default)]
        secret_value: Option<String>,
    },
    OnePassword {
        op_uri: String,
    },
}

impl fmt::Debug for ProxiedSecretSourceInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Keychain { secret_value } => f
                .debug_struct("Keychain")
                .field(
                    "secret_value",
                    &secret_value.as_ref().map(|_| REDACTED_PLACEHOLDER),
                )
                .finish(),
            Self::OnePassword { op_uri } => f
                .debug_struct("OnePassword")
                .field("op_uri", op_uri)
                .finish(),
        }
    }
}

/// Input payload for creating or updating a proxied secret rule.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxiedSecretInput {
    #[serde(default)]
    pub id: Option<String>,
    pub env_name: String,
    pub source: ProxiedSecretSourceInput,
    pub hosts: Vec<String>,
    #[serde(default)]
    pub header_name: Option<String>,
    #[serde(default)]
    pub header_prefix: Option<String>,
    #[serde(default)]
    pub value_prefixes: Vec<String>,
    #[serde(default)]
    pub projects: Vec<String>,
}

impl fmt::Debug for ProxiedSecretInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProxiedSecretInput")
            .field("id", &self.id)
            .field("env_name", &self.env_name)
            .field("source", &self.source)
            .field("hosts", &self.hosts)
            .field("header_name", &self.header_name)
            .field("header_prefix", &self.header_prefix)
            .field("value_prefixes", &self.value_prefixes)
            .field("projects", &self.projects)
            .finish()
    }
}

/// Outbound HTTP/HTTPS request evaluated by the host-scoped egress injector.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutboundHttpRequest {
    pub host: String,
    pub headers: Vec<(String, String)>,
    /// When following an HTTP redirect, the previous request's host so
    /// cross-host redirects never receive injected credentials.
    pub redirect_from_host: Option<String>,
}

/// Secret-free audit record of a header injected onto an outbound request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedEgressInjection {
    pub rule_id: String,
    pub env_name: String,
    pub header_name: String,
    pub host: String,
}

/// Result of evaluating outbound request egress injection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum EgressHeaderOutcome {
    Injected {
        applied: Vec<AppliedEgressInjection>,
    },
    NoMatch {
        reason: String,
    },
    BlockedRedirect {
        from_host: String,
        to_host: String,
    },
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedProxyRules {
    #[serde(default = "persisted_version")]
    version: u32,
    #[serde(default)]
    rules: Vec<ProxiedSecretRule>,
}

fn persisted_version() -> u32 {
    1
}

/// Validates an environment variable name for a proxied secret, rejecting
/// invalid syntax, reserved TerminalX names, and shell/loader hijack variables.
pub fn validate_proxied_env_name(name: &str) -> Result<(), SecretProxyError> {
    validate_env_var_name(name).map_err(|err| SecretProxyError::InvalidEnvName {
        name: name.to_string(),
        reason: err.to_string(),
    })?;
    crate::store::environment::validate_name(name).map_err(|err| SecretProxyError::InvalidEnvName {
        name: name.to_string(),
        reason: err.to_string(),
    })?;
    Ok(())
}

/// Validates and canonicalizes an exact lowercase hostname for the allowlist.
/// Rejects wildcards, IP addresses, localhost, schemes, paths, ports, and
/// malformed DNS names.
pub fn validate_host(raw: &str) -> Result<String, SecretProxyError> {
    if raw.is_empty() || raw != raw.trim() {
        return Err(SecretProxyError::InvalidHost {
            host: raw.to_string(),
            reason: "host cannot be empty or contain leading or trailing spaces".into(),
        });
    }
    if raw.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(SecretProxyError::InvalidHost {
            host: raw.to_string(),
            reason: "host must not contain whitespace or control characters".into(),
        });
    }
    if raw.contains('*') {
        return Err(SecretProxyError::InvalidHost {
            host: raw.to_string(),
            reason: "wildcards are not allowed; list exact host names".into(),
        });
    }
    if raw.contains("://")
        || raw.contains('/')
        || raw.contains('?')
        || raw.contains('#')
        || raw.contains('@')
        || raw.contains('\\')
    {
        return Err(SecretProxyError::InvalidHost {
            host: raw.to_string(),
            reason: "enter only a bare host name without a scheme, path, or credentials".into(),
        });
    }
    if raw.contains(':') || raw.contains('[') || raw.contains(']') {
        return Err(SecretProxyError::InvalidHost {
            host: raw.to_string(),
            reason: "host must not include a port or IPv6 address".into(),
        });
    }

    let host = raw.to_ascii_lowercase();
    if host.len() > 253 {
        return Err(SecretProxyError::InvalidHost {
            host,
            reason: "host name exceeds 253 characters".into(),
        });
    }
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".localdomain")
        || host == "ip6-localhost"
        || host == "ip6-loopback"
    {
        return Err(SecretProxyError::InvalidHost {
            host,
            reason: "localhost addresses cannot receive proxied secrets".into(),
        });
    }
    if host.parse::<IpAddr>().is_ok() {
        return Err(SecretProxyError::InvalidHost {
            host,
            reason: "IP addresses are not allowed; use an exact domain name".into(),
        });
    }
    if host.starts_with('.') || host.ends_with('.') || host.contains("..") {
        return Err(SecretProxyError::InvalidHost {
            host,
            reason: "host name has an empty label or leading/trailing dot".into(),
        });
    }

    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return Err(SecretProxyError::InvalidHost {
            host,
            reason: "host name must be a full domain name (for example api.stripe.com)".into(),
        });
    }
    for label in &labels {
        if label.is_empty() || label.len() > 63 {
            return Err(SecretProxyError::InvalidHost {
                host,
                reason: "each host label must be between 1 and 63 characters".into(),
            });
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err(SecretProxyError::InvalidHost {
                host,
                reason: "host labels cannot start or end with a hyphen".into(),
            });
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(SecretProxyError::InvalidHost {
                host,
                reason: "host name contains invalid characters".into(),
            });
        }
    }
    let tld = labels[labels.len() - 1];
    if tld.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SecretProxyError::InvalidHost {
            host,
            reason: "numeric IP-style hosts are not allowed".into(),
        });
    }
    Ok(host)
}

/// Validates and deduplicates a non-empty list of allowlisted hosts.
pub fn validate_hosts(hosts: &[String]) -> Result<Vec<String>, SecretProxyError> {
    if hosts.is_empty() {
        return Err(SecretProxyError::EmptyHosts);
    }
    if hosts.len() > MAX_HOSTS_PER_RULE {
        return Err(SecretProxyError::InvalidHost {
            host: String::new(),
            reason: format!("at most {MAX_HOSTS_PER_RULE} allowed hosts per secret"),
        });
    }
    let mut out = Vec::with_capacity(hosts.len());
    let mut seen = HashSet::new();
    for raw in hosts {
        let host = validate_host(raw)?;
        if seen.insert(host.clone()) {
            out.push(host);
        }
    }
    Ok(out)
}

fn is_rfc9110_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

/// Validates and normalizes an outbound HTTP header name.
pub fn validate_header_name(raw: &str) -> Result<String, SecretProxyError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_HEADER_NAME_LEN {
        return Err(SecretProxyError::InvalidHeader {
            reason: format!("header name must be 1 to {MAX_HEADER_NAME_LEN} characters"),
        });
    }
    if !trimmed.bytes().all(is_rfc9110_token_byte) {
        return Err(SecretProxyError::InvalidHeader {
            reason: "header name contains invalid HTTP token characters".into(),
        });
    }
    let normalized = trimmed.to_ascii_lowercase();
    if FORBIDDEN_HEADER_NAMES.contains(&normalized.as_str()) {
        return Err(SecretProxyError::InvalidHeader {
            reason: format!("header `{normalized}` cannot be used for secret injection"),
        });
    }
    Ok(normalized)
}

/// Validates an outbound HTTP header value prefix (such as `"Bearer "`).
pub fn validate_header_prefix(raw: &str) -> Result<String, SecretProxyError> {
    if raw.len() > MAX_HEADER_PREFIX_LEN {
        return Err(SecretProxyError::InvalidHeader {
            reason: format!("header prefix exceeds {MAX_HEADER_PREFIX_LEN} characters"),
        });
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(SecretProxyError::InvalidHeader {
            reason: "header prefix must not contain control characters or newlines".into(),
        });
    }
    Ok(raw.to_string())
}

/// Validates and deduplicates optional CLI-checked value prefixes.
pub fn validate_value_prefixes(prefixes: &[String]) -> Result<Vec<String>, SecretProxyError> {
    if prefixes.len() > MAX_VALUE_PREFIXES {
        return Err(SecretProxyError::InvalidValuePrefix {
            prefix: String::new(),
            reason: format!("at most {MAX_VALUE_PREFIXES} value prefixes per secret"),
        });
    }
    let mut out = Vec::with_capacity(prefixes.len());
    let mut seen = HashSet::new();
    for raw in prefixes {
        if raw.is_empty() || raw.len() > MAX_VALUE_PREFIX_LEN {
            return Err(SecretProxyError::InvalidValuePrefix {
                prefix: raw.clone(),
                reason: format!("value prefix must be 1 to {MAX_VALUE_PREFIX_LEN} characters"),
            });
        }
        if raw.bytes().any(|b| b <= 0x20 || b >= 0x7f) {
            return Err(SecretProxyError::InvalidValuePrefix {
                prefix: raw.clone(),
                reason: "value prefix must contain only printable ASCII without spaces".into(),
            });
        }
        if seen.insert(raw.clone()) {
            out.push(raw.clone());
        }
    }
    Ok(out)
}

fn normalize_project_path(raw: &str) -> String {
    raw.trim().trim_end_matches(['/', '\\']).to_string()
}

fn validate_projects(projects: &[String]) -> Result<Vec<String>, SecretProxyError> {
    if projects.len() > MAX_PROJECTS_PER_RULE {
        return Err(SecretProxyError::InvalidSource {
            reason: format!("at most {MAX_PROJECTS_PER_RULE} projects per secret"),
        });
    }
    let mut out = Vec::with_capacity(projects.len());
    let mut seen = HashSet::new();
    for raw in projects {
        let normalized = normalize_project_path(raw);
        if normalized.is_empty() || normalized.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(SecretProxyError::InvalidSource {
                reason: "project scope contains an empty or invalid path".into(),
            });
        }
        if seen.insert(normalized.clone()) {
            out.push(normalized);
        }
    }
    Ok(out)
}

/// Validates a complete [`ProxiedSecretRule`] and returns its canonicalized form.
pub fn validate_rule(rule: &ProxiedSecretRule) -> Result<ProxiedSecretRule, SecretProxyError> {
    if rule.id.trim().is_empty() || rule.id.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(SecretProxyError::InvalidSource {
            reason: "rule id cannot be empty".into(),
        });
    }
    validate_proxied_env_name(&rule.env_name)?;
    let source = match &rule.source {
        ProxiedSecretSource::Keychain { key_id } => {
            if key_id.trim().is_empty() || key_id.bytes().any(|b| b < 0x20 || b == 0x7f) {
                return Err(SecretProxyError::InvalidSource {
                    reason: "keychain entry identifier cannot be empty".into(),
                });
            }
            ProxiedSecretSource::Keychain {
                key_id: key_id.clone(),
            }
        }
        ProxiedSecretSource::OnePassword { op_uri } => {
            let parsed =
                OpSecretRef::parse(op_uri).map_err(|err| SecretProxyError::InvalidSource {
                    reason: err.to_string(),
                })?;
            ProxiedSecretSource::OnePassword {
                op_uri: parsed.to_uri(),
            }
        }
    };
    Ok(ProxiedSecretRule {
        id: rule.id.clone(),
        env_name: rule.env_name.clone(),
        source,
        hosts: validate_hosts(&rule.hosts)?,
        header_name: validate_header_name(&rule.header_name)?,
        header_prefix: validate_header_prefix(&rule.header_prefix)?,
        value_prefixes: validate_value_prefixes(&rule.value_prefixes)?,
        projects: validate_projects(&rule.projects)?,
    })
}

/// Returns whether `rule` applies to `active_project`. An empty `projects`
/// list applies to all projects.
pub fn rule_matches_project(rule: &ProxiedSecretRule, active_project: Option<&str>) -> bool {
    if rule.projects.is_empty() {
        return true;
    }
    let Some(active) = active_project else {
        return false;
    };
    let normalized = normalize_project_path(active);
    if normalized.is_empty() {
        return false;
    }
    rule.projects
        .iter()
        .any(|scoped| normalize_project_path(scoped) == normalized)
}

/// Generates the deterministic placeholder value exposed to child processes in
/// `process.env` so CLIs pass prefix validation without ever seeing the real
/// secret.
pub fn placeholder_for_rule(rule: &ProxiedSecretRule, secret: Option<&RedactedSecret>) -> String {
    if rule.value_prefixes.is_empty() {
        return PROXY_PLACEHOLDER_SUFFIX.to_string();
    }
    let matched_prefix = secret
        .and_then(|value| {
            let raw = value.expose_secret();
            rule.value_prefixes
                .iter()
                .filter(|prefix| !prefix.is_empty() && raw.starts_with(prefix.as_str()))
                .max_by_key(|prefix| prefix.len())
        })
        .unwrap_or(&rule.value_prefixes[0]);
    format!("{matched_prefix}{PROXY_PLACEHOLDER_SUFFIX}")
}

/// Builds the placeholder environment map for an active project scope. Real
/// secret bytes are never placed in the returned map.
pub fn build_placeholder_env(
    rules: &[ProxiedSecretRule],
    active_project: Option<&str>,
    secret_lookup: impl Fn(&ProxiedSecretRule) -> Option<RedactedSecret>,
) -> Result<BTreeMap<String, String>, SecretProxyError> {
    let mut env = BTreeMap::new();
    for rule in rules {
        validate_proxied_env_name(&rule.env_name)?;
        if !rule_matches_project(rule, active_project) {
            continue;
        }
        let secret = if rule.value_prefixes.is_empty() {
            None
        } else {
            secret_lookup(rule)
        };
        env.insert(
            rule.env_name.clone(),
            placeholder_for_rule(rule, secret.as_ref()),
        );
    }
    Ok(env)
}

/// Normalizes an outbound request host (stripping an optional numeric `:port`
/// and lowercasing) and rejects invalid hosts, IP literals, wildcards, and
/// localhost.
pub fn normalize_request_host(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.contains('[') || raw.contains(']') {
        return None;
    }
    let bare = match raw.rsplit_once(':') {
        Some((host_part, port_part))
            if !host_part.contains(':')
                && !port_part.is_empty()
                && port_part.parse::<u16>().is_ok() =>
        {
            host_part
        }
        Some(_) => return None,
        None => raw,
    };
    validate_host(bare).ok()
}

/// Matches allowlisted rules for an outbound request without resolving secret
/// values.
pub fn match_rules_for_request<'a>(
    rules: &'a [ProxiedSecretRule],
    host: &str,
    active_project: Option<&str>,
    redirect_from_host: Option<&str>,
) -> Result<Vec<&'a ProxiedSecretRule>, EgressHeaderOutcome> {
    if let Some(from_raw) = redirect_from_host {
        let from_norm = normalize_request_host(from_raw);
        let to_norm = normalize_request_host(host);
        if from_norm.is_none() || to_norm.is_none() || from_norm != to_norm {
            return Err(EgressHeaderOutcome::BlockedRedirect {
                from_host: from_raw.to_string(),
                to_host: host.to_string(),
            });
        }
    }

    let Some(normalized_host) = normalize_request_host(host) else {
        return Ok(Vec::new());
    };

    let matched = rules
        .iter()
        .filter(|rule| {
            validate_proxied_env_name(&rule.env_name).is_ok()
                && validate_header_name(&rule.header_name).is_ok()
                && validate_header_prefix(&rule.header_prefix).is_ok()
                && rule_matches_project(rule, active_project)
                && rule
                    .hosts
                    .iter()
                    .any(|allowed| validate_host(allowed).ok().as_deref() == Some(normalized_host.as_str()))
        })
        .collect();
    Ok(matched)
}

/// Injects real [`RedactedSecret`] headers onto an outbound request ONLY when
/// the host matches an allowlisted host, the project is in scope, and the
/// request is not a cross-host redirect.
pub fn inject_egress_headers(
    rules: &[ProxiedSecretRule],
    request: &mut OutboundHttpRequest,
    active_project: Option<&str>,
    resolve_secret: impl Fn(&ProxiedSecretRule) -> Result<RedactedSecret, SecretProxyError>,
) -> Result<EgressHeaderOutcome, SecretProxyError> {
    let matched = match match_rules_for_request(
        rules,
        &request.host,
        active_project,
        request.redirect_from_host.as_deref(),
    ) {
        Ok(list) => list,
        Err(blocked) => return Ok(blocked),
    };

    let Some(normalized_host) = normalize_request_host(&request.host) else {
        return Ok(EgressHeaderOutcome::NoMatch {
            reason: "request host is not eligible for secret injection".into(),
        });
    };

    if matched.is_empty() {
        return Ok(EgressHeaderOutcome::NoMatch {
            reason: format!("no proxied secret allows host `{normalized_host}` in this scope"),
        });
    }

    let mut applied = Vec::with_capacity(matched.len());
    for rule in matched {
        let header_name = validate_header_name(&rule.header_name)?;
        let header_prefix = validate_header_prefix(&rule.header_prefix)?;
        let secret = resolve_secret(rule)?;
        if secret
            .expose_secret()
            .bytes()
            .any(|b| b == b'\r' || b == b'\n' || b == 0)
        {
            return Err(SecretProxyError::InvalidHeader {
                reason: "secret value contains newline or NUL bytes and cannot be placed in an HTTP header".into(),
            });
        }
        let header_value = Zeroizing::new(format!("{header_prefix}{}", secret.expose_secret()));
        request
            .headers
            .retain(|(existing_name, _)| !existing_name.eq_ignore_ascii_case(&header_name));
        request
            .headers
            .push((header_name.clone(), header_value.to_string()));
        applied.push(AppliedEgressInjection {
            rule_id: rule.id.clone(),
            env_name: rule.env_name.clone(),
            header_name,
            host: normalized_host.clone(),
        });
    }

    Ok(EgressHeaderOutcome::Injected { applied })
}

/// Resolves real secret bytes for a [`ProxiedSecretRule`] from Keychain or
/// 1Password.
pub trait ProxiedSecretResolver: Send + Sync {
    fn resolve(&self, rule: &ProxiedSecretRule) -> Result<RedactedSecret, SecretProxyError>;
}

/// Secret-store backend used by [`SecretProxyStore`] and
/// [`DefaultProxiedSecretResolver`]. Production code uses
/// [`KeychainSecretBackend`].
pub trait SecretProxyBackend: Send + Sync {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), String>;
    fn delete(&self, service: &str, account: &str) -> Result<(), String>;
}

/// Production OS secret store backend (macOS Keychain, Windows DPAPI store,
/// Linux Secret Service).
pub struct KeychainSecretBackend;

impl SecretProxyBackend for KeychainSecretBackend {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
        keychain::get(service, account).map_err(|err| err.to_string())
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), String> {
        keychain::set(service, account, secret).map_err(|err| err.to_string())
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        keychain::delete(service, account).map_err(|err| err.to_string())
    }
}

/// Default secret resolver backed by [`SecretProxyBackend`] (Keychain) and
/// [`SecretProvider`] (1Password).
pub struct DefaultProxiedSecretResolver<'a> {
    pub keychain: &'a dyn SecretProxyBackend,
    pub one_password: &'a dyn SecretProvider,
}

impl ProxiedSecretResolver for DefaultProxiedSecretResolver<'_> {
    fn resolve(&self, rule: &ProxiedSecretRule) -> Result<RedactedSecret, SecretProxyError> {
        match &rule.source {
            ProxiedSecretSource::Keychain { key_id } => {
                let bytes = self
                    .keychain
                    .get(SECRET_PROXY_KEYCHAIN_SERVICE, key_id)
                    .map_err(|reason| SecretProxyError::StorageFailure { reason })?
                    .ok_or_else(|| SecretProxyError::SecretMissing {
                        rule_id: rule.id.clone(),
                        env_name: rule.env_name.clone(),
                    })?;
                let bytes = Zeroizing::new(bytes);
                let text =
                    std::str::from_utf8(&bytes).map_err(|_| SecretProxyError::StorageFailure {
                        reason: "stored secret value is not valid UTF-8".into(),
                    })?;
                Ok(RedactedSecret::new(text))
            }
            ProxiedSecretSource::OnePassword { op_uri } => {
                resolve_proxied_op_uri(self.one_password, op_uri).map_err(|err| {
                    SecretProxyError::ProviderFailure {
                        reason: err.to_string(),
                    }
                })
            }
        }
    }
}

/// Persistent metadata store for proxied secret rules. Rule metadata lives in
/// `$TERMINALX_HOME/secret_proxy.json`; Keychain secret bytes live only in the
/// OS secret store.
pub struct SecretProxyStore<'a> {
    root: PathBuf,
    secrets: &'a dyn SecretProxyBackend,
}

impl<'a> SecretProxyStore<'a> {
    pub fn new(root: PathBuf, secrets: &'a dyn SecretProxyBackend) -> Self {
        Self { root, secrets }
    }

    fn metadata_path(&self) -> PathBuf {
        self.root.join(SECRET_PROXY_FILE)
    }

    fn lock_path(&self) -> PathBuf {
        self.root.join(SECRET_PROXY_LOCK)
    }

    fn read_persisted(&self) -> Result<PersistedProxyRules, SecretProxyError> {
        crate::store::read_json::<PersistedProxyRules>(&self.metadata_path())
            .map(|opt| opt.unwrap_or_default())
            .map_err(|_| SecretProxyError::StorageFailure {
                reason: "could not read proxied secret metadata".into(),
            })
    }

    fn write_persisted(&self, state: &PersistedProxyRules) -> Result<(), SecretProxyError> {
        crate::store::write_json(&self.metadata_path(), state).map_err(|err| {
            SecretProxyError::StorageFailure {
                reason: err.to_string(),
            }
        })
    }

    pub fn list(&self) -> Result<Vec<ProxiedSecretRule>, SecretProxyError> {
        Ok(self.read_persisted()?.rules)
    }

    pub fn save(&self, input: ProxiedSecretInput) -> Result<ProxiedSecretRule, SecretProxyError> {
        validate_proxied_env_name(&input.env_name)?;
        let hosts = validate_hosts(&input.hosts)?;
        let header_name =
            validate_header_name(input.header_name.as_deref().unwrap_or(DEFAULT_HEADER_NAME))?;
        let header_prefix = validate_header_prefix(
            input
                .header_prefix
                .as_deref()
                .unwrap_or(DEFAULT_HEADER_PREFIX),
        )?;
        let value_prefixes = validate_value_prefixes(&input.value_prefixes)?;
        let projects = validate_projects(&input.projects)?;

        // Inspect existing rule before any Keychain writes (Keychain operations
        // happen outside the file lock to avoid holding disk locks during OS prompts).
        let before = self.read_persisted()?;
        let existing_rule = match &input.id {
            Some(id) => Some(
                before
                    .rules
                    .iter()
                    .find(|rule| rule.id == *id)
                    .cloned()
                    .ok_or_else(|| SecretProxyError::RuleNotFound { id: id.clone() })?,
            ),
            None => None,
        };

        if before.rules.iter().any(|rule| {
            rule.env_name == input.env_name
                && existing_rule.as_ref().is_none_or(|old| old.id != rule.id)
        }) {
            return Err(SecretProxyError::DuplicateEnvName {
                env_name: input.env_name,
            });
        }
        if existing_rule.is_none() && before.rules.len() >= MAX_RULES {
            return Err(SecretProxyError::StorageFailure {
                reason: format!("at most {MAX_RULES} proxied secrets can be saved"),
            });
        }

        let mut new_key_id_written: Option<String> = None;
        let mut old_key_id_to_delete: Option<String> = None;

        let source = match &input.source {
            ProxiedSecretSourceInput::Keychain { secret_value } => {
                let existing_key_id = existing_rule.as_ref().and_then(|rule| match &rule.source {
                    ProxiedSecretSource::Keychain { key_id } => Some(key_id.clone()),
                    ProxiedSecretSource::OnePassword { .. } => None,
                });
                match secret_value.as_deref() {
                    Some(raw) if !raw.is_empty() => {
                        if raw.len() > MAX_SECRET_BYTES
                            || raw.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n')
                        {
                            return Err(SecretProxyError::InvalidSource {
                                reason: "secret value must not contain NUL/newlines or exceed 64 KiB".into(),
                            });
                        }
                        let key_id = uuid::Uuid::new_v4().to_string();
                        self.secrets
                            .set(SECRET_PROXY_KEYCHAIN_SERVICE, &key_id, raw.as_bytes())
                            .map_err(|reason| SecretProxyError::StorageFailure { reason })?;
                        new_key_id_written = Some(key_id.clone());
                        old_key_id_to_delete = existing_key_id;
                        ProxiedSecretSource::Keychain { key_id }
                    }
                    _ => {
                        let key_id = existing_key_id.ok_or_else(|| {
                            SecretProxyError::InvalidSource {
                                reason: "enter a secret value to store in the system secret store".into(),
                            }
                        })?;
                        ProxiedSecretSource::Keychain { key_id }
                    }
                }
            }
            ProxiedSecretSourceInput::OnePassword { op_uri } => {
                let parsed =
                    OpSecretRef::parse(op_uri).map_err(|err| SecretProxyError::InvalidSource {
                        reason: err.to_string(),
                    })?;
                if let Some(ProxiedSecretSource::Keychain { key_id }) =
                    existing_rule.as_ref().map(|rule| &rule.source)
                {
                    old_key_id_to_delete = Some(key_id.clone());
                }
                ProxiedSecretSource::OnePassword {
                    op_uri: parsed.to_uri(),
                }
            }
        };

        let rule = validate_rule(&ProxiedSecretRule {
            id: existing_rule
                .as_ref()
                .map(|old| old.id.clone())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            env_name: input.env_name,
            source,
            hosts,
            header_name,
            header_prefix,
            value_prefixes,
            projects,
        })?;

        let commit = crate::store::transaction::run(&self.lock_path(), Duration::from_secs(10), || {
            let mut state = self
                .read_persisted()
                .map_err(|err| anyhow::anyhow!("{err}"))?;
            if let Some(pos) = state.rules.iter().position(|r| r.id == rule.id) {
                state.rules[pos] = rule.clone();
            } else {
                if state.rules.iter().any(|r| r.env_name == rule.env_name) {
                    anyhow::bail!("a proxied secret for `{}` already exists", rule.env_name);
                }
                state.rules.push(rule.clone());
            }
            state.version = 1;
            self.write_persisted(&state)
                .map_err(|err| anyhow::anyhow!("{err}"))?;
            Ok(())
        });

        if let Err(err) = commit {
            if let Some(key_id) = new_key_id_written {
                let _ = self.secrets.delete(SECRET_PROXY_KEYCHAIN_SERVICE, &key_id);
            }
            return Err(SecretProxyError::StorageFailure {
                reason: err.to_string(),
            });
        }

        if let Some(old_key_id) = old_key_id_to_delete {
            let _ = self
                .secrets
                .delete(SECRET_PROXY_KEYCHAIN_SERVICE, &old_key_id);
        }

        Ok(rule)
    }

    pub fn delete(&self, id: &str) -> Result<bool, SecretProxyError> {
        let removed: Option<ProxiedSecretRule> =
            crate::store::transaction::run(&self.lock_path(), Duration::from_secs(10), || {
                let mut state = self
                    .read_persisted()
                    .map_err(|err| anyhow::anyhow!("{err}"))?;
                let Some(pos) = state.rules.iter().position(|rule| rule.id == id) else {
                    return Ok(None);
                };
                let rule = state.rules.remove(pos);
                state.version = 1;
                self.write_persisted(&state)
                    .map_err(|err| anyhow::anyhow!("{err}"))?;
                Ok(Some(rule))
            })
            .map_err(|err| SecretProxyError::StorageFailure {
                reason: err.to_string(),
            })?;

        let Some(removed_rule) = removed else {
            return Ok(false);
        };
        if let ProxiedSecretSource::Keychain { key_id } = removed_rule.source {
            let _ = self.secrets.delete(SECRET_PROXY_KEYCHAIN_SERVICE, &key_id);
        }
        Ok(true)
    }

    pub fn resolve_secret(
        &self,
        rule: &ProxiedSecretRule,
        one_password: &dyn SecretProvider,
    ) -> Result<RedactedSecret, SecretProxyError> {
        let resolver = DefaultProxiedSecretResolver {
            keychain: self.secrets,
            one_password,
        };
        resolver.resolve(rule)
    }
}

pub fn list_rules() -> Result<Vec<ProxiedSecretRule>, SecretProxyError> {
    let root = crate::store::root().map_err(|err| SecretProxyError::StorageFailure {
        reason: err.to_string(),
    })?;
    SecretProxyStore::new(root, &KeychainSecretBackend).list()
}

pub fn save_rule(input: ProxiedSecretInput) -> Result<ProxiedSecretRule, SecretProxyError> {
    let root = crate::store::root().map_err(|err| SecretProxyError::StorageFailure {
        reason: err.to_string(),
    })?;
    SecretProxyStore::new(root, &KeychainSecretBackend).save(input)
}

pub fn delete_rule(id: &str) -> Result<bool, SecretProxyError> {
    let root = crate::store::root().map_err(|err| SecretProxyError::StorageFailure {
        reason: err.to_string(),
    })?;
    SecretProxyStore::new(root, &KeychainSecretBackend).delete(id)
}

pub fn resolve_rule_secret(rule: &ProxiedSecretRule) -> Result<RedactedSecret, SecretProxyError> {
    let provider = EnvironmentSecretProvider;
    let resolver = DefaultProxiedSecretResolver {
        keychain: &KeychainSecretBackend,
        one_password: &provider,
    };
    resolver.resolve(rule)
}

/// Environment variable exposing the local loopback secret-proxy URL to child sessions.
pub const SECRET_PROXY_URL_ENV: &str = "TERMINALX_SECRET_PROXY_URL";

const MAX_PROXY_HEAD_BYTES: usize = 64 * 1024;
const MAX_PROXY_BODY_BYTES: usize = 4 * 1024 * 1024;

struct RuntimeSecretResolver;

impl ProxiedSecretResolver for RuntimeSecretResolver {
    fn resolve(&self, rule: &ProxiedSecretRule) -> Result<RedactedSecret, SecretProxyError> {
        resolve_rule_secret(rule)
    }
}

/// Real local loopback HTTP egress proxy that intercepts outbound HTTP requests,
/// injects real secret headers via [`inject_egress_headers`] ONLY for allowlisted
/// hosts within the active project scope (never on cross-host redirects), and
/// forwards the request upstream.
pub struct EgressProxyServer {
    addr: std::net::SocketAddr,
    stopped: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl EgressProxyServer {
    /// Bind a loopback listener on `127.0.0.1:0` and serve outbound HTTP proxy
    /// requests until dropped.
    pub fn start(
        active_project: Option<String>,
        rules_loader: std::sync::Arc<dyn Fn() -> Vec<ProxiedSecretRule> + Send + Sync>,
        resolver: std::sync::Arc<dyn ProxiedSecretResolver + Send + Sync>,
        upstream_override: Option<std::net::SocketAddr>,
    ) -> Result<Self, SecretProxyError> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|err| {
            SecretProxyError::StorageFailure {
                reason: format!("could not bind local secret proxy listener: {err}"),
            }
        })?;
        let addr = listener
            .local_addr()
            .map_err(|err| SecretProxyError::StorageFailure {
                reason: format!("could not read local secret proxy address: {err}"),
            })?;
        let stopped = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_flag = stopped.clone();
        let _ = std::thread::Builder::new()
            .name("secret-egress-proxy".into())
            .spawn(move || {
                for incoming in listener.incoming() {
                    if stop_flag.load(std::sync::atomic::Ordering::Acquire) {
                        break;
                    }
                    let Ok(stream) = incoming else { continue };
                    let project = active_project.clone();
                    let loader = rules_loader.clone();
                    let res = resolver.clone();
                    let _ = std::thread::Builder::new()
                        .name("secret-egress-conn".into())
                        .spawn(move || {
                            let _ = handle_proxy_connection(
                                stream,
                                project.as_deref(),
                                &*loader,
                                &*res,
                                upstream_override,
                            );
                        });
                }
            });
        Ok(Self { addr, stopped })
    }

    pub fn addr(&self) -> std::net::SocketAddr {
        self.addr
    }

    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }
}

impl Drop for EgressProxyServer {
    fn drop(&mut self) {
        self.stopped
            .store(true, std::sync::atomic::Ordering::Release);
        let _ = std::net::TcpStream::connect_timeout(&self.addr, Duration::from_millis(100));
    }
}

fn write_proxy_error(
    stream: &mut std::net::TcpStream,
    status: u16,
    reason: &str,
    message: &str,
) {
    use std::io::Write;
    let body = format!("{message}\n");
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
}

fn parse_http_target(target: &str, host_header: Option<&str>) -> Option<(String, u16, String)> {
    if let Some(rest) = target
        .strip_prefix("http://")
        .or_else(|| target.strip_prefix("HTTP://"))
    {
        let (authority, path) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, "/"),
        };
        let authority = authority.rsplit('@').next().unwrap_or(authority);
        let (host, port) = split_host_port(authority, 80)?;
        return Some((host, port, path.to_string()));
    }
    let header = host_header?.trim();
    if header.is_empty() {
        return None;
    }
    let (host, port) = split_host_port(header, 80)?;
    let path = if target.starts_with('/') {
        target.to_string()
    } else {
        format!("/{target}")
    };
    Some((host, port, path))
}

fn split_host_port(authority: &str, default_port: u16) -> Option<(String, u16)> {
    let trimmed = authority.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((h, p)) = trimmed.rsplit_once(':') {
        if !h.is_empty() && !h.contains(':') {
            if let Ok(port) = p.parse::<u16>() {
                return Some((h.to_string(), port));
            }
        }
    }
    Some((trimmed.to_string(), default_port))
}

fn handle_proxy_connection(
    mut client: std::net::TcpStream,
    active_project: Option<&str>,
    rules_loader: &(dyn Fn() -> Vec<ProxiedSecretRule> + Send + Sync),
    resolver: &(dyn ProxiedSecretResolver + Send + Sync),
    upstream_override: Option<std::net::SocketAddr>,
) -> std::io::Result<()> {
    use std::io::{Read, Write};

    let _ = client.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = client.set_write_timeout(Some(Duration::from_secs(10)));

    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= MAX_PROXY_HEAD_BYTES {
            write_proxy_error(&mut client, 431, "Request Header Fields Too Large", "Request headers too large.");
            return Ok(());
        }
        let read = client.read(&mut chunk)?;
        if read == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..read]);
    };

    let head_text = match std::str::from_utf8(&buf[..head_end - 4]) {
        Ok(text) => text,
        Err(_) => {
            write_proxy_error(&mut client, 400, "Bad Request", "Malformed HTTP request.");
            return Ok(());
        }
    };
    let mut lines = head_text.split("\r\n");
    let Some(request_line) = lines.next() else {
        write_proxy_error(&mut client, 400, "Bad Request", "Empty HTTP request.");
        return Ok(());
    };
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(target), Some(_version)) = (parts.next(), parts.next(), parts.next())
    else {
        write_proxy_error(&mut client, 400, "Bad Request", "Invalid HTTP request line.");
        return Ok(());
    };
    if method.eq_ignore_ascii_case("CONNECT") {
        write_proxy_error(
            &mut client,
            501,
            "Not Implemented",
            "HTTPS CONNECT tunneling is not supported by the local header-injecting secret proxy.",
        );
        return Ok(());
    }

    let mut raw_headers: Vec<(String, String)> = Vec::new();
    let mut host_header: Option<String> = None;
    let mut content_length: usize = 0;
    let mut redirect_from_host: Option<String> = None;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name_trim = name.trim();
        let val_trim = value.trim();
        if name_trim.eq_ignore_ascii_case("host") {
            host_header = Some(val_trim.to_string());
        } else if name_trim.eq_ignore_ascii_case("content-length") {
            content_length = val_trim.parse::<usize>().unwrap_or(0);
        } else if name_trim.eq_ignore_ascii_case("x-terminalx-redirect-from") {
            if !val_trim.is_empty() {
                redirect_from_host = Some(val_trim.to_string());
            }
            continue;
        } else if name_trim.eq_ignore_ascii_case("proxy-connection")
            || name_trim.eq_ignore_ascii_case("proxy-authorization")
            || name_trim.eq_ignore_ascii_case("connection")
        {
            continue;
        }
        raw_headers.push((name_trim.to_string(), val_trim.to_string()));
    }

    if content_length > MAX_PROXY_BODY_BYTES {
        write_proxy_error(&mut client, 413, "Payload Too Large", "Request body too large.");
        return Ok(());
    }
    let mut body = buf[head_end..].to_vec();
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let to_read = remaining.min(chunk.len());
        let read = client.read(&mut chunk[..to_read])?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);

    let Some((host, port, path_and_query)) = parse_http_target(target, host_header.as_deref())
    else {
        write_proxy_error(&mut client, 400, "Bad Request", "Missing target host.");
        return Ok(());
    };

    let rules = rules_loader();
    let mut outbound = OutboundHttpRequest {
        host: host.clone(),
        headers: raw_headers,
        redirect_from_host,
    };
    if inject_egress_headers(&rules, &mut outbound, active_project, |rule| {
        resolver.resolve(rule)
    })
    .is_err()
    {
        write_proxy_error(
            &mut client,
            502,
            "Bad Gateway",
            "Could not resolve a proxied secret for this request.",
        );
        return Ok(());
    }

    let mut upstream = match upstream_override {
        Some(addr) => std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(10)),
        None => std::net::TcpStream::connect((host.as_str(), port)),
    }
    .inspect_err(|_| {
        write_proxy_error(&mut client, 502, "Bad Gateway", "Could not reach upstream host.");
    })?;
    let _ = upstream.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = upstream.set_write_timeout(Some(Duration::from_secs(10)));

    let mut out_head = format!("{method} {path_and_query} HTTP/1.1\r\n");
    let has_host = outbound
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("host"));
    if !has_host {
        if port == 80 {
            out_head.push_str(&format!("Host: {host}\r\n"));
        } else {
            out_head.push_str(&format!("Host: {host}:{port}\r\n"));
        }
    }
    for (name, value) in &outbound.headers {
        out_head.push_str(&format!("{name}: {value}\r\n"));
    }
    out_head.push_str("Connection: close\r\n\r\n");
    upstream.write_all(out_head.as_bytes())?;
    if !body.is_empty() {
        upstream.write_all(&body)?;
    }
    let _ = std::io::copy(&mut upstream, &mut client);
    Ok(())
}

fn runtime_proxy_url(active_project: Option<&str>) -> Option<String> {
    static SERVERS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<EgressProxyServer>>>,
    > = std::sync::OnceLock::new();
    let key = active_project.map(normalize_project_path).unwrap_or_default();
    let map = SERVERS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.get(&key) {
        return Some(existing.url());
    }
    let project_opt = if key.is_empty() {
        None
    } else {
        Some(key.clone())
    };
    let loader: std::sync::Arc<dyn Fn() -> Vec<ProxiedSecretRule> + Send + Sync> =
        std::sync::Arc::new(|| list_rules().unwrap_or_default());
    let resolver: std::sync::Arc<dyn ProxiedSecretResolver + Send + Sync> =
        std::sync::Arc::new(RuntimeSecretResolver);
    let server = match EgressProxyServer::start(project_opt, loader, resolver, None) {
        Ok(server) => std::sync::Arc::new(server),
        Err(err) => {
            log::warn!("secret proxy listener could not start: {err}");
            return None;
        }
    };
    let url = server.url();
    guard.insert(key, server);
    Some(url)
}

/// Prepares child-process environment overrides for a session or PTY in `active_project`.
///
/// When at least one proxied secret rule applies to `active_project`, returns the
/// deterministic placeholder values (from [`build_placeholder_env`]) plus the local
/// loopback egress proxy URL (`TERMINALX_SECRET_PROXY_URL` and `HTTP_PROXY`/`http_proxy`)
/// so outbound HTTP requests inject real credentials only for allowlisted hosts while
/// child processes never see raw secret values.
pub fn prepare_session_env(active_project: Option<&str>) -> BTreeMap<String, String> {
    let rules = match list_rules() {
        Ok(rules) if !rules.is_empty() => rules,
        _ => return BTreeMap::new(),
    };
    let mut env = match build_placeholder_env(&rules, active_project, |rule| {
        resolve_rule_secret(rule).ok()
    }) {
        Ok(env) if !env.is_empty() => env,
        _ => return BTreeMap::new(),
    };
    if let Some(url) = runtime_proxy_url(active_project) {
        env.insert(SECRET_PROXY_URL_ENV.to_string(), url.clone());
        env.insert("HTTP_PROXY".to_string(), url.clone());
        env.insert("http_proxy".to_string(), url);
        env.entry("NO_PROXY".to_string())
            .or_insert_with(|| "127.0.0.1,localhost".to_string());
        env.entry("no_proxy".to_string())
            .or_insert_with(|| "127.0.0.1,localhost".to_string());
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::enterprise_secrets::EnterpriseSecretsError;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    #[derive(Default)]
    struct TestKeyBackend {
        items: Mutex<BTreeMap<(String, String), Vec<u8>>>,
    }

    impl SecretProxyBackend for TestKeyBackend {
        fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
            Ok(self
                .items
                .lock()
                .unwrap()
                .get(&(service.to_string(), account.to_string()))
                .cloned())
        }

        fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), String> {
            self.items
                .lock()
                .unwrap()
                .insert((service.to_string(), account.to_string()), secret.to_vec());
            Ok(())
        }

        fn delete(&self, service: &str, account: &str) -> Result<(), String> {
            self.items
                .lock()
                .unwrap()
                .remove(&(service.to_string(), account.to_string()));
            Ok(())
        }
    }

    struct StaticOpProvider {
        secrets: BTreeMap<String, String>,
    }

    impl SecretProvider for StaticOpProvider {
        fn provider_name(&self) -> &'static str {
            "static-test-op"
        }

        fn resolve(
            &self,
            secret_ref: &OpSecretRef,
        ) -> Result<RedactedSecret, EnterpriseSecretsError> {
            let uri = secret_ref.to_uri();
            self.secrets
                .get(&uri)
                .map(|val| RedactedSecret::new(val.clone()))
                .ok_or(EnterpriseSecretsError::SecretNotFound { uri })
        }
    }

    fn stripe_rule(projects: Vec<String>) -> ProxiedSecretRule {
        ProxiedSecretRule {
            id: "rule-stripe".into(),
            env_name: "STRIPE_SECRET_KEY".into(),
            source: ProxiedSecretSource::OnePassword {
                op_uri: "op://Engineering/Stripe/api_key".into(),
            },
            hosts: vec!["api.stripe.com".into()],
            header_name: DEFAULT_HEADER_NAME.into(),
            header_prefix: DEFAULT_HEADER_PREFIX.into(),
            value_prefixes: vec!["rk_test_".into(), "sk_test_".into()],
            projects,
        }
    }

    #[test]
    fn host_allowlist_accepts_exact_hosts_and_canonicalizes_lowercase() {
        assert_eq!(validate_host("API.Stripe.COM").unwrap(), "api.stripe.com");
        assert_eq!(
            validate_hosts(&[
                "API.Stripe.com".into(),
                "api.stripe.com".into(),
                "files.stripe.com".into()
            ])
            .unwrap(),
            vec!["api.stripe.com".to_string(), "files.stripe.com".to_string()]
        );
    }

    #[test]
    fn host_allowlist_rejects_wildcards_ips_localhost_empty_and_urls() {
        assert_eq!(validate_hosts(&[]), Err(SecretProxyError::EmptyHosts));
        for bad in [
            "",
            "   ",
            "*.stripe.com",
            "*",
            "api.*.com",
            "localhost",
            "LOCALHOST",
            "api.localhost",
            "foo.localdomain",
            "127.0.0.1",
            "0.0.0.0",
            "10.0.0.1",
            "169.254.169.254",
            "::1",
            "[::1]",
            "2130706433",
            "127.1",
            "https://api.stripe.com",
            "api.stripe.com/v1/charges",
            "api.stripe.com:443",
            "user@api.stripe.com",
            "api.stripe.com ",
            " api.stripe.com",
            ".api.stripe.com",
            "api.stripe.com.",
            "api..stripe.com",
            "-api.stripe.com",
            "api-.stripe.com",
            "intranet",
            "api.stripe.com\r\nX-Evil: 1",
        ] {
            assert!(
                validate_host(bad).is_err(),
                "expected host `{bad}` to be rejected"
            );
        }
    }

    #[test]
    fn placeholder_preserves_matched_value_prefix_without_exposing_secret() {
        let rule = stripe_rule(vec![]);
        let real_rk = RedactedSecret::new("rk_test_51RealSecretValue99999");
        let placeholder = placeholder_for_rule(&rule, Some(&real_rk));
        assert_eq!(placeholder, "rk_test_tx_proxy_placeholder");
        assert!(!placeholder.contains("RealSecretValue"));

        let real_sk = RedactedSecret::new("sk_test_51AnotherSecretValue888");
        assert_eq!(
            placeholder_for_rule(&rule, Some(&real_sk)),
            "sk_test_tx_proxy_placeholder"
        );

        assert_eq!(
            placeholder_for_rule(&rule, None),
            "rk_test_tx_proxy_placeholder"
        );

        let mut plain_rule = stripe_rule(vec![]);
        plain_rule.value_prefixes.clear();
        assert_eq!(
            placeholder_for_rule(&plain_rule, Some(&real_rk)),
            "tx_proxy_placeholder"
        );

        let scoped = stripe_rule(vec!["/code/storefront".into()]);
        let matching =
            build_placeholder_env(std::slice::from_ref(&scoped), Some("/code/storefront"), |_| {
            Some(RedactedSecret::new("rk_test_SUPER_SECRET_123"))
        })
        .unwrap();
        assert_eq!(
            matching.get("STRIPE_SECRET_KEY").map(String::as_str),
            Some("rk_test_tx_proxy_placeholder")
        );
        assert!(
            !matching.values().any(|v| v.contains("SUPER_SECRET_123")),
            "real secret must never appear in child env"
        );

        let other_project = build_placeholder_env(&[scoped], Some("/code/other"), |_| {
            Some(RedactedSecret::new("rk_test_SUPER_SECRET_123"))
        })
        .unwrap();
        assert!(other_project.is_empty());
    }

    #[test]
    fn egress_injector_injects_only_for_exact_host_and_matching_project() {
        let rule = stripe_rule(vec!["/code/storefront".into()]);
        let real = "rk_test_real_live_key_abcdef";
        let resolve_calls = AtomicUsize::new(0);

        let resolver = |_: &ProxiedSecretRule| {
            resolve_calls.fetch_add(1, Ordering::SeqCst);
            Ok(RedactedSecret::new(real))
        };

        let mut req = OutboundHttpRequest {
            host: "API.Stripe.COM:443".into(),
            headers: vec![
                (
                    "Authorization".into(),
                    "Bearer rk_test_tx_proxy_placeholder".into(),
                ),
                ("Accept".into(), "application/json".into()),
            ],
            redirect_from_host: None,
        };
        let outcome = inject_egress_headers(
            std::slice::from_ref(&rule),
            &mut req,
            Some("/code/storefront/"),
            resolver,
        )
        .unwrap();
        assert_eq!(resolve_calls.load(Ordering::SeqCst), 1);
        assert!(matches!(outcome, EgressHeaderOutcome::Injected { ref applied } if applied.len() == 1 && applied[0].header_name == "authorization" && applied[0].host == "api.stripe.com"));
        let auth_headers: Vec<&str> = req
            .headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .map(|(_, v)| v.as_str())
            .collect();
        assert_eq!(auth_headers, vec![format!("Bearer {real}").as_str()]);

        for disallowed in [
            "evil.com",
            "evil.api.stripe.com",
            "api.stripe.com.evil.com",
            "stripe.com",
            "127.0.0.1",
            "localhost",
        ] {
            let mut bad_req = OutboundHttpRequest {
                host: disallowed.into(),
                headers: vec![("Accept".into(), "application/json".into())],
                redirect_from_host: None,
            };
            let res = inject_egress_headers(
                std::slice::from_ref(&rule),
                &mut bad_req,
                Some("/code/storefront"),
                resolver,
            )
            .unwrap();
            assert!(
                matches!(res, EgressHeaderOutcome::NoMatch { .. }),
                "expected NoMatch for host `{disallowed}`"
            );
            assert!(
                !bad_req.headers.iter().any(|(_, v)| v.contains(real)),
                "secret leaked to disallowed host `{disallowed}`"
            );
        }
        assert_eq!(
            resolve_calls.load(Ordering::SeqCst),
            1,
            "resolver must never be called for disallowed hosts"
        );

        let mut wrong_project_req = OutboundHttpRequest {
            host: "api.stripe.com".into(),
            headers: vec![],
            redirect_from_host: None,
        };
        let res = inject_egress_headers(
            std::slice::from_ref(&rule),
            &mut wrong_project_req,
            Some("/code/unrelated"),
            resolver,
        )
        .unwrap();
        assert!(matches!(res, EgressHeaderOutcome::NoMatch { .. }));
        assert!(wrong_project_req.headers.is_empty());
        assert_eq!(resolve_calls.load(Ordering::SeqCst), 1);

        let mut redirect_req = OutboundHttpRequest {
            host: "api.stripe.com".into(),
            headers: vec![],
            redirect_from_host: Some("attacker.example".into()),
        };
        let res = inject_egress_headers(
            std::slice::from_ref(&rule),
            &mut redirect_req,
            Some("/code/storefront"),
            resolver,
        )
        .unwrap();
        assert!(matches!(res, EgressHeaderOutcome::BlockedRedirect { .. }));
        assert!(redirect_req.headers.is_empty());
        assert_eq!(resolve_calls.load(Ordering::SeqCst), 1);

        let mut outbound_redirect = OutboundHttpRequest {
            host: "attacker.example".into(),
            headers: vec![],
            redirect_from_host: Some("api.stripe.com".into()),
        };
        let res = inject_egress_headers(
            &[rule],
            &mut outbound_redirect,
            Some("/code/storefront"),
            resolver,
        )
        .unwrap();
        assert!(matches!(res, EgressHeaderOutcome::BlockedRedirect { .. }));
        assert!(outbound_redirect.headers.is_empty());
        assert_eq!(resolve_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn rejects_forbidden_env_vars_and_unsafe_headers() {
        for bad_env in [
            "PATH",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "BASH_ENV",
            "NODE_OPTIONS",
            "GIT_SSH_COMMAND",
            "TERMINALX_NEXT_TOKEN",
            "RACCOON_HOOK_TOKEN",
            "HOME",
            "lowercase",
            "1STARTS_WITH_DIGIT",
        ] {
            assert!(
                validate_proxied_env_name(bad_env).is_err(),
                "expected forbidden env var `{bad_env}` to be rejected"
            );
        }

        for bad_header in [
            "host",
            "Host",
            "content-length",
            "Transfer-Encoding",
            "bad header",
            "X-Bad\r\nInjected",
        ] {
            assert!(
                validate_header_name(bad_header).is_err(),
                "expected unsafe header `{bad_header}` to be rejected"
            );
        }
        assert!(validate_header_prefix("Bearer \r\nEvil: 1").is_err());

        let mut tampered = stripe_rule(vec![]);
        tampered.env_name = "LD_PRELOAD".into();
        assert!(build_placeholder_env(std::slice::from_ref(&tampered), None, |_| None).is_err());
        let mut req = OutboundHttpRequest {
            host: "api.stripe.com".into(),
            headers: vec![],
            redirect_from_host: None,
        };
        let res = inject_egress_headers(&[tampered], &mut req, None, |_| {
            Ok(RedactedSecret::new("should-never-inject"))
        })
        .unwrap();
        assert!(matches!(res, EgressHeaderOutcome::NoMatch { .. }));
        assert!(req.headers.is_empty());
    }

    #[test]
    fn store_persists_metadata_without_plaintext_secrets_and_supports_crud() {
        let dir = tempfile::tempdir().unwrap();
        let keychain = TestKeyBackend::default();
        let store = SecretProxyStore::new(dir.path().to_path_buf(), &keychain);

        let keychain_secret = "sk_test_top_secret_keychain_value_12345";
        let created = store
            .save(ProxiedSecretInput {
                id: None,
                env_name: "OPENAI_API_KEY".into(),
                source: ProxiedSecretSourceInput::Keychain {
                    secret_value: Some(keychain_secret.into()),
                },
                hosts: vec!["API.OpenAI.com".into()],
                header_name: None,
                header_prefix: None,
                value_prefixes: vec!["sk_test_".into()],
                projects: vec!["/code/storefront".into()],
            })
            .unwrap();
        assert_eq!(created.env_name, "OPENAI_API_KEY");
        assert_eq!(created.hosts, vec!["api.openai.com".to_string()]);
        assert_eq!(created.header_name, "authorization");
        assert_eq!(created.header_prefix, "Bearer ");
        let ProxiedSecretSource::Keychain { ref key_id } = created.source else {
            panic!("expected keychain source");
        };

        let disk_json = std::fs::read_to_string(dir.path().join(SECRET_PROXY_FILE)).unwrap();
        assert!(!disk_json.contains(keychain_secret));
        assert!(disk_json.contains("OPENAI_API_KEY"));
        assert!(disk_json.contains("api.openai.com"));

        let op_provider = StaticOpProvider {
            secrets: BTreeMap::from([(
                "op://Engineering/Stripe/api_key".into(),
                "rk_test_from_1password".into(),
            )]),
        };
        let resolved = store.resolve_secret(&created, &op_provider).unwrap();
        assert_eq!(resolved.expose_secret(), keychain_secret);

        let updated = store
            .save(ProxiedSecretInput {
                id: Some(created.id.clone()),
                env_name: "OPENAI_API_KEY".into(),
                source: ProxiedSecretSourceInput::Keychain { secret_value: None },
                hosts: vec!["api.openai.com".into(), "uploads.openai.com".into()],
                header_name: Some("X-API-Key".into()),
                header_prefix: Some(String::new()),
                value_prefixes: vec!["sk_test_".into()],
                projects: vec![],
            })
            .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.header_name, "x-api-key");
        assert_eq!(updated.header_prefix, "");
        assert_eq!(updated.hosts.len(), 2);
        assert_eq!(
            store
                .resolve_secret(&updated, &op_provider)
                .unwrap()
                .expose_secret(),
            keychain_secret
        );

        let op_rule = store
            .save(ProxiedSecretInput {
                id: None,
                env_name: "STRIPE_SECRET_KEY".into(),
                source: ProxiedSecretSourceInput::OnePassword {
                    op_uri: "op://Engineering/Stripe/api_key".into(),
                },
                hosts: vec!["api.stripe.com".into()],
                header_name: None,
                header_prefix: None,
                value_prefixes: vec!["rk_test_".into()],
                projects: vec!["/code/storefront".into()],
            })
            .unwrap();
        assert_eq!(
            store
                .resolve_secret(&op_rule, &op_provider)
                .unwrap()
                .expose_secret(),
            "rk_test_from_1password"
        );
        assert_eq!(store.list().unwrap().len(), 2);

        assert!(store.delete(&created.id).unwrap());
        assert_eq!(
            keychain
                .get(SECRET_PROXY_KEYCHAIN_SERVICE, key_id)
                .unwrap(),
            None
        );
        assert_eq!(store.list().unwrap().len(), 1);
    }
}
