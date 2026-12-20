//! Server-side pending MCP server addition approval state machine.
//!
//! Enforces a mandatory minimum arming delay (`DEFAULT_MIN_ARM_MS = 400`)
//! between proposing a new MCP server and accepting an approval RPC, protecting
//! against clickjacking and race-triggered accidental confirmations. Rejection is
//! always permitted immediately.
//!
//! Each pending proposal attaches an immutable validated [`UpstreamServerSpec`]
//! so approving an addition registers that exact server in the gateway pool.
//! Terminal records (approved, rejected, expired) are bounded both by a
//! retention window and a hard total record cap.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::mcp_gateway::pool::{UpstreamServerSpec, UpstreamTransport};

/// Mandatory minimum arming delay (in milliseconds) before a pending MCP server
/// addition can be approved via RPC.
pub const DEFAULT_MIN_ARM_MS: u64 = 400;

/// Default expiration window for an unactioned pending addition (5 minutes).
pub const DEFAULT_APPROVAL_TTL_MS: u64 = 5 * 60 * 1000;

/// Default retention window for terminal (approved/rejected/expired) records (10 minutes).
pub const DEFAULT_RESOLVED_RETENTION_MS: u64 = 10 * 60 * 1000;

/// Maximum concurrent pending additions retained in memory.
const MAX_PENDING_ADDITIONS: usize = 64;

/// Hard upper bound on total stored approval records (pending + terminal).
pub const DEFAULT_MAX_TOTAL_RECORDS: usize = 256;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAdditionProposal {
    pub name: String,
    /// `"http"`, `"sse"`, or `"stdio"`.
    pub transport_kind: String,
    /// Target URL or command line summary presented for review.
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "oauthServerKey"
    )]
    pub registry_server_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_scopes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_by_session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Optional explicit validated upstream server spec; if omitted, an
    /// immutable spec is derived and validated from `name`, `transport_kind`,
    /// `target`, and optional transport metadata at proposal time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_spec: Option<UpstreamServerSpec>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AdditionDecision {
    Approve,
    Reject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PendingAdditionStatus {
    Pending,
    Approved,
    Rejected,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAdditionView {
    pub approval_id: String,
    pub server_id: String,
    pub name: String,
    pub transport_kind: String,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_scopes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_by_session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub status: PendingAdditionStatus,
    pub created_at_ms: u64,
    pub armed_at_ms: u64,
    pub expires_at_ms: u64,
    pub remaining_arm_ms: u64,
    pub min_arm_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ApprovalError {
    #[error("invalid_proposal: Invalid MCP server addition proposal: {0}")]
    InvalidProposal(String),
    #[error("proposal_not_found: Pending MCP addition '{0}' was not found")]
    NotFound(String),
    #[error(
        "not_armed_yet: Approval rejected: minimum {min_arm_ms}ms arming delay has not elapsed ({remaining_ms}ms remaining)"
    )]
    ArmingDelayNotElapsed {
        remaining_ms: u64,
        min_arm_ms: u64,
    },
    #[error("proposal_expired: Pending MCP addition has expired")]
    Expired,
    #[error("proposal_already_resolved: Pending MCP addition was already resolved ({0:?})")]
    AlreadyResolved(PendingAdditionStatus),
    #[error("approval_queue_full: Too many pending MCP server additions awaiting review")]
    QueueFull,
    #[error("mcp_server_policy_denied: {0}")]
    PolicyDenied(String),
}

impl ApprovalError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidProposal(_) => "invalid_proposal",
            Self::NotFound(_) => "proposal_not_found",
            Self::ArmingDelayNotElapsed { .. } => "arming_delay_not_elapsed",
            Self::Expired => "proposal_expired",
            Self::AlreadyResolved(_) => "proposal_already_resolved",
            Self::QueueFull => "approval_queue_full",
            Self::PolicyDenied(_) => "mcp_server_policy_denied",
        }
    }
}

fn validate_server_identifier(label: &str, value: &str) -> Result<String, ApprovalError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(ApprovalError::InvalidProposal(format!(
            "{label} cannot be empty"
        )));
    }
    if trimmed.len() > 64 || trimmed.chars().any(char::is_control) {
        return Err(ApprovalError::InvalidProposal(format!(
            "{label} must be 1..=64 non-control characters"
        )));
    }
    if trimmed.contains(['/', '\\', '?', '#']) {
        return Err(ApprovalError::InvalidProposal(format!(
            "{label} contains disallowed path or URL delimiter characters"
        )));
    }
    Ok(trimmed.to_string())
}

fn is_loopback_url(url: &url::Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

fn validate_http_url(raw: &str) -> Result<String, ApprovalError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return Err(ApprovalError::InvalidProposal(
            "endpoint URL is empty or malformed".into(),
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|err| ApprovalError::InvalidProposal(format!("invalid endpoint URL: {err}")))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApprovalError::InvalidProposal(
            "endpoint URL must not embed credentials".into(),
        ));
    }
    match parsed.scheme() {
        "https" => Ok(trimmed.to_string()),
        "http" if is_loopback_url(&parsed) => Ok(trimmed.to_string()),
        "http" => Err(ApprovalError::InvalidProposal(
            "non-loopback HTTP endpoints require https://".into(),
        )),
        scheme => Err(ApprovalError::InvalidProposal(format!(
            "unsupported endpoint URL scheme '{scheme}'"
        ))),
    }
}

fn split_command_words(text: &str) -> Result<Vec<String>, ApprovalError> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut started = false;
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            c if c.is_whitespace() => {
                if started {
                    words.push(std::mem::take(&mut word));
                    started = false;
                }
            }
            '\'' => {
                started = true;
                loop {
                    match chars.next() {
                        Some('\'') => break,
                        Some(ch) => word.push(ch),
                        None => {
                            return Err(ApprovalError::InvalidProposal(
                                "unterminated single quote in stdio target".into(),
                            ));
                        }
                    }
                }
            }
            '"' => {
                started = true;
                loop {
                    match chars.next() {
                        Some('"') => break,
                        Some('\\') => match chars.next() {
                            Some(ch @ ('"' | '\\' | '$' | '`')) => word.push(ch),
                            Some(ch) => {
                                word.push('\\');
                                word.push(ch);
                            }
                            None => {
                                return Err(ApprovalError::InvalidProposal(
                                    "unterminated double quote in stdio target".into(),
                                ));
                            }
                        },
                        Some(ch) => word.push(ch),
                        None => {
                            return Err(ApprovalError::InvalidProposal(
                                "unterminated double quote in stdio target".into(),
                            ));
                        }
                    }
                }
            }
            '\\' => {
                started = true;
                if let Some(ch) = chars.next() {
                    word.push(ch);
                }
            }
            ch => {
                started = true;
                word.push(ch);
            }
        }
    }
    if started {
        words.push(word);
    }
    Ok(words)
}

fn validate_and_build_upstream_spec(
    proposal: &PendingAdditionProposal,
) -> Result<UpstreamServerSpec, ApprovalError> {
    let name = validate_server_identifier("server name", &proposal.name)?;
    let transport_kind = proposal.transport_kind.trim().to_ascii_lowercase();
    if !matches!(transport_kind.as_str(), "http" | "sse" | "stdio") {
        return Err(ApprovalError::InvalidProposal(
            "transport_kind must be http, sse, or stdio".into(),
        ));
    }
    let target = proposal.target.trim();
    if target.is_empty() {
        return Err(ApprovalError::InvalidProposal(
            "target cannot be empty".into(),
        ));
    }
    if target.chars().any(char::is_control) {
        return Err(ApprovalError::InvalidProposal(
            "target contains disallowed control characters".into(),
        ));
    }

    if let Some(explicit) = &proposal.upstream_spec {
        let server_id = validate_server_identifier("server_id", &explicit.server_id)?;
        let spec_name = validate_server_identifier("server name", &explicit.name)?;
        if !spec_name.eq_ignore_ascii_case(&name) {
            return Err(ApprovalError::InvalidProposal(
                "upstream_spec.name must match proposal.name".into(),
            ));
        }
        let validated_transport = match (&explicit.transport, transport_kind.as_str()) {
            (UpstreamTransport::Http { url, headers }, "http") => {
                let spec_url = validate_http_url(url)?;
                let displayed_url = validate_http_url(target)?;
                if spec_url != displayed_url {
                    return Err(ApprovalError::InvalidProposal(
                        "upstream_spec.transport url must match proposal.target".into(),
                    ));
                }
                UpstreamTransport::Http {
                    url: spec_url,
                    headers: headers.clone(),
                }
            }
            (UpstreamTransport::Sse { url, headers }, "sse") => {
                let spec_url = validate_http_url(url)?;
                let displayed_url = validate_http_url(target)?;
                if spec_url != displayed_url {
                    return Err(ApprovalError::InvalidProposal(
                        "upstream_spec.transport url must match proposal.target".into(),
                    ));
                }
                UpstreamTransport::Sse {
                    url: spec_url,
                    headers: headers.clone(),
                }
            }
            (
                UpstreamTransport::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                },
                "stdio",
            ) => {
                let cmd = command.trim();
                if cmd.is_empty() || cmd.chars().any(char::is_control) {
                    return Err(ApprovalError::InvalidProposal(
                        "stdio command cannot be empty or contain control characters".into(),
                    ));
                }
                let (displayed_cmd, displayed_args) = if let Some(explicit_args) = &proposal.args {
                    (target.to_string(), explicit_args.clone())
                } else {
                    let mut words = split_command_words(target)?;
                    if words.is_empty() {
                        return Err(ApprovalError::InvalidProposal(
                            "stdio target command cannot be empty".into(),
                        ));
                    }
                    let c = words.remove(0);
                    (c, words)
                };
                if displayed_cmd.trim() != cmd || displayed_args != *args {
                    return Err(ApprovalError::InvalidProposal(
                        "upstream_spec.transport stdio command/args must match proposal.target"
                            .into(),
                    ));
                }
                UpstreamTransport::Stdio {
                    command: cmd.to_string(),
                    args: args.clone(),
                    env: env.clone(),
                    cwd: cwd.clone(),
                }
            }
            _ => {
                return Err(ApprovalError::InvalidProposal(
                    "upstream_spec.transport kind must match proposal.transport_kind".into(),
                ));
            }
        };
        return Ok(UpstreamServerSpec {
            server_id,
            name: spec_name,
            transport: validated_transport,
            registry_server_id: explicit
                .registry_server_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
        });
    }

    let server_id = match proposal.server_id.as_deref() {
        Some(raw) if !raw.trim().is_empty() => validate_server_identifier("server_id", raw)?,
        _ => name.clone(),
    };

    let transport = match transport_kind.as_str() {
        "http" => UpstreamTransport::Http {
            url: validate_http_url(target)?,
            headers: proposal.headers.clone().unwrap_or_default(),
        },
        "sse" => UpstreamTransport::Sse {
            url: validate_http_url(target)?,
            headers: proposal.headers.clone().unwrap_or_default(),
        },
        "stdio" => {
            let (command, args) = if let Some(explicit_args) = &proposal.args {
                (target.to_string(), explicit_args.clone())
            } else {
                let mut words = split_command_words(target)?;
                if words.is_empty() {
                    return Err(ApprovalError::InvalidProposal(
                        "stdio target command cannot be empty".into(),
                    ));
                }
                let cmd = words.remove(0);
                (cmd, words)
            };
            if command.trim().is_empty() || command.chars().any(char::is_control) {
                return Err(ApprovalError::InvalidProposal(
                    "stdio command cannot be empty or contain control characters".into(),
                ));
            }
            UpstreamTransport::Stdio {
                command,
                args,
                env: proposal.env.clone().unwrap_or_default(),
                cwd: proposal.cwd.clone(),
            }
        }
        _ => unreachable!(),
    };

    Ok(UpstreamServerSpec {
        server_id,
        name,
        transport,
        registry_server_id: proposal
            .registry_server_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
    })
}

struct StoredAddition {
    approval_id: String,
    proposal: PendingAdditionProposal,
    /// Immutable validated upstream server spec bound at proposal time.
    upstream_spec: UpstreamServerSpec,
    status: PendingAdditionStatus,
    created_at_ms: u64,
    armed_at_ms: u64,
    expires_at_ms: u64,
    resolved_at_ms: Option<u64>,
}

impl StoredAddition {
    fn to_view(&self, now_ms: u64, min_arm_ms: u64) -> PendingAdditionView {
        let effective_status = if self.status == PendingAdditionStatus::Pending
            && now_ms >= self.expires_at_ms
        {
            PendingAdditionStatus::Expired
        } else {
            self.status
        };
        let remaining_arm_ms = if effective_status == PendingAdditionStatus::Pending {
            self.armed_at_ms.saturating_sub(now_ms)
        } else {
            0
        };
        let (spec_transport_kind, spec_target) = match &self.upstream_spec.transport {
            UpstreamTransport::Http { url, .. } => ("http".to_string(), url.clone()),
            UpstreamTransport::Sse { url, .. } => ("sse".to_string(), url.clone()),
            UpstreamTransport::Stdio { command, args, .. } => {
                let rendered = if args.is_empty() {
                    command.clone()
                } else {
                    format!("{command} {}", args.join(" "))
                };
                ("stdio".to_string(), rendered)
            }
        };
        PendingAdditionView {
            approval_id: self.approval_id.clone(),
            server_id: self.upstream_spec.server_id.clone(),
            name: self.upstream_spec.name.clone(),
            transport_kind: spec_transport_kind,
            target: spec_target,
            requested_scopes: self.proposal.requested_scopes.clone(),
            requested_by_session: self.proposal.requested_by_session.clone(),
            source: self.proposal.source.clone(),
            status: effective_status,
            created_at_ms: self.created_at_ms,
            armed_at_ms: self.armed_at_ms,
            expires_at_ms: self.expires_at_ms,
            remaining_arm_ms,
            min_arm_ms,
        }
    }
}

/// Thread-safe server-side approval state machine enforcing `min_arm_ms`.
pub struct PendingAdditionStore {
    min_arm_ms: u64,
    ttl_ms: u64,
    resolved_retention_ms: u64,
    max_total_records: usize,
    entries: Mutex<HashMap<String, StoredAddition>>,
}

impl Default for PendingAdditionStore {
    fn default() -> Self {
        Self::new(DEFAULT_MIN_ARM_MS, DEFAULT_APPROVAL_TTL_MS)
    }
}

impl PendingAdditionStore {
    /// Create a new store enforcing at least [`DEFAULT_MIN_ARM_MS`] (400 ms)
    /// arming delay before approval.
    pub fn new(min_arm_ms: u64, ttl_ms: u64) -> Self {
        Self::with_limits(
            min_arm_ms,
            ttl_ms,
            DEFAULT_RESOLVED_RETENTION_MS,
            DEFAULT_MAX_TOTAL_RECORDS,
        )
    }

    /// Create a store with explicit retention and hard capacity limits.
    pub fn with_limits(
        min_arm_ms: u64,
        ttl_ms: u64,
        resolved_retention_ms: u64,
        max_total_records: usize,
    ) -> Self {
        Self {
            min_arm_ms: min_arm_ms.max(DEFAULT_MIN_ARM_MS),
            ttl_ms: ttl_ms.max(1_000),
            resolved_retention_ms: resolved_retention_ms.max(1),
            max_total_records: max_total_records.max(MAX_PENDING_ADDITIONS),
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub fn min_arm_ms(&self) -> u64 {
        self.min_arm_ms
    }

    pub fn total_record_count(&self) -> usize {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    /// Record a new pending MCP server addition proposal, validating and
    /// freezing its immutable [`UpstreamServerSpec`], and start its arming clock.
    pub fn propose(
        &self,
        mut proposal: PendingAdditionProposal,
        now_ms: u64,
    ) -> Result<PendingAdditionView, ApprovalError> {
        proposal.name = proposal.name.trim().to_string();
        proposal.transport_kind = proposal.transport_kind.trim().to_ascii_lowercase();
        proposal.target = proposal.target.trim().to_string();

        let upstream_spec = validate_and_build_upstream_spec(&proposal)?;

        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        self.expire_and_prune_locked(&mut guard, now_ms);

        let active_pending = guard
            .values()
            .filter(|e| e.status == PendingAdditionStatus::Pending)
            .count();
        if active_pending >= MAX_PENDING_ADDITIONS {
            return Err(ApprovalError::QueueFull);
        }

        let approval_id = format!("mcp-add-{}", Uuid::new_v4().simple());
        let armed_at_ms = now_ms.saturating_add(self.min_arm_ms);
        let expires_at_ms = now_ms.saturating_add(self.ttl_ms);

        let stored = StoredAddition {
            approval_id: approval_id.clone(),
            proposal,
            upstream_spec,
            status: PendingAdditionStatus::Pending,
            created_at_ms: now_ms,
            armed_at_ms,
            expires_at_ms,
            resolved_at_ms: None,
        };
        let view = stored.to_view(now_ms, self.min_arm_ms);
        guard.insert(approval_id, stored);
        self.enforce_total_cap_locked(&mut guard);
        Ok(view)
    }

    /// List all currently pending (non-expired) additions ordered oldest-first.
    pub fn list_pending(&self, now_ms: u64) -> Vec<PendingAdditionView> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        self.expire_and_prune_locked(&mut guard, now_ms);
        let mut out: Vec<PendingAdditionView> = guard
            .values()
            .filter(|e| e.status == PendingAdditionStatus::Pending)
            .map(|e| e.to_view(now_ms, self.min_arm_ms))
            .collect();
        out.sort_by_key(|v| v.created_at_ms);
        out
    }

    /// Fetch a specific addition record (pending or recently resolved).
    pub fn get(&self, approval_id: &str, now_ms: u64) -> Option<PendingAdditionView> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        self.expire_and_prune_locked(&mut guard, now_ms);
        guard
            .get(approval_id)
            .map(|e| e.to_view(now_ms, self.min_arm_ms))
    }

    /// Fetch the immutable validated [`UpstreamServerSpec`] attached to a
    /// pending addition (if it still exists and is pending).
    pub fn get_upstream_spec(&self, approval_id: &str, now_ms: u64) -> Option<UpstreamServerSpec> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        self.expire_and_prune_locked(&mut guard, now_ms);
        guard.get(approval_id).map(|e| e.upstream_spec.clone())
    }

    /// Prune expired and retention-elapsed terminal records and enforce the hard
    /// total record cap. Returns the number of records removed.
    pub fn prune(&self, now_ms: u64) -> usize {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let before = guard.len();
        self.expire_and_prune_locked(&mut guard, now_ms);
        before.saturating_sub(guard.len())
    }

    /// Apply a user decision (`Approve` or `Reject`) to a pending addition.
    ///
    /// `Approve` fails closed with [`ApprovalError::ArmingDelayNotElapsed`]
    /// whenever `now_ms < armed_at_ms` without consuming the pending entry.
    pub fn decide(
        &self,
        approval_id: &str,
        decision: AdditionDecision,
        now_ms: u64,
    ) -> Result<PendingAdditionView, ApprovalError> {
        self.decide_with_spec(approval_id, decision, now_ms)
            .map(|(view, _)| view)
    }

    /// Apply a user decision and, on `Approve`, return the immutable validated
    /// [`UpstreamServerSpec`] bound at proposal time so the caller can register
    /// it immediately in the gateway pool.
    pub fn decide_with_spec(
        &self,
        approval_id: &str,
        decision: AdditionDecision,
        now_ms: u64,
    ) -> Result<(PendingAdditionView, Option<UpstreamServerSpec>), ApprovalError> {
        self.decide_with_guard(approval_id, decision, now_ms, |_| Ok(()))
    }

    /// Apply a user decision while running a synchronous pre-approval check
    /// (such as OS sandbox MCP server allowlist enforcement) before committing
    /// the `Approved` transition.
    pub fn decide_with_guard<F>(
        &self,
        approval_id: &str,
        decision: AdditionDecision,
        now_ms: u64,
        before_approve: F,
    ) -> Result<(PendingAdditionView, Option<UpstreamServerSpec>), ApprovalError>
    where
        F: FnOnce(&UpstreamServerSpec) -> Result<(), ApprovalError>,
    {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        self.expire_stale_locked(&mut guard, now_ms);

        let entry = guard
            .get_mut(approval_id)
            .ok_or_else(|| ApprovalError::NotFound(approval_id.to_string()))?;

        if entry.status == PendingAdditionStatus::Expired {
            return Err(ApprovalError::Expired);
        }
        if entry.status != PendingAdditionStatus::Pending {
            return Err(ApprovalError::AlreadyResolved(entry.status));
        }

        let approved_spec = match decision {
            AdditionDecision::Approve => {
                if now_ms < entry.armed_at_ms {
                    return Err(ApprovalError::ArmingDelayNotElapsed {
                        remaining_ms: entry.armed_at_ms - now_ms,
                        min_arm_ms: self.min_arm_ms,
                    });
                }
                before_approve(&entry.upstream_spec)?;
                entry.status = PendingAdditionStatus::Approved;
                entry.resolved_at_ms = Some(now_ms);
                Some(entry.upstream_spec.clone())
            }
            AdditionDecision::Reject => {
                entry.status = PendingAdditionStatus::Rejected;
                entry.resolved_at_ms = Some(now_ms);
                None
            }
        };

        let view = entry.to_view(now_ms, self.min_arm_ms);
        self.prune_terminal_locked(&mut guard, now_ms);
        self.enforce_total_cap_locked(&mut guard);
        Ok((view, approved_spec))
    }

    fn expire_stale_locked(&self, entries: &mut HashMap<String, StoredAddition>, now_ms: u64) {
        for entry in entries.values_mut() {
            if entry.status == PendingAdditionStatus::Pending && now_ms >= entry.expires_at_ms {
                entry.status = PendingAdditionStatus::Expired;
                entry.resolved_at_ms.get_or_insert(entry.expires_at_ms);
            }
        }
    }

    fn prune_terminal_locked(&self, entries: &mut HashMap<String, StoredAddition>, now_ms: u64) {
        let retention = self.resolved_retention_ms;
        entries.retain(|_, entry| {
            if entry.status == PendingAdditionStatus::Pending {
                return true;
            }
            let resolved_at = entry.resolved_at_ms.unwrap_or(entry.created_at_ms);
            now_ms.saturating_sub(resolved_at) < retention
        });
    }

    fn enforce_total_cap_locked(&self, entries: &mut HashMap<String, StoredAddition>) {
        while entries.len() > self.max_total_records {
            let oldest_terminal = entries
                .iter()
                .filter(|(_, e)| e.status != PendingAdditionStatus::Pending)
                .min_by_key(|(_, e)| (e.resolved_at_ms.unwrap_or(e.created_at_ms), e.created_at_ms))
                .map(|(id, _)| id.clone());
            let Some(evict_id) = oldest_terminal else {
                break;
            };
            entries.remove(&evict_id);
        }
    }

    fn expire_and_prune_locked(&self, entries: &mut HashMap<String, StoredAddition>, now_ms: u64) {
        self.expire_stale_locked(entries, now_ms);
        self.prune_terminal_locked(entries, now_ms);
        self.enforce_total_cap_locked(entries);
    }
}
