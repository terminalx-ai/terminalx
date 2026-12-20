//! Server-side pending MCP server addition approval state machine.
//!
//! Enforces a mandatory minimum arming delay (`DEFAULT_MIN_ARM_MS = 400`)
//! between proposing a new MCP server and accepting an approval RPC, protecting
//! against clickjacking and race-triggered accidental confirmations. Rejection is
//! always permitted immediately.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Mandatory minimum arming delay (in milliseconds) before a pending MCP server
/// addition can be approved via RPC.
pub const DEFAULT_MIN_ARM_MS: u64 = 400;

/// Default expiration window for an unactioned pending addition (5 minutes).
pub const DEFAULT_APPROVAL_TTL_MS: u64 = 5 * 60 * 1000;

/// Maximum concurrent pending additions retained in memory.
const MAX_PENDING_ADDITIONS: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAdditionProposal {
    pub name: String,
    /// `"http"`, `"sse"`, or `"stdio"`.
    pub transport_kind: String,
    /// Target URL or command line summary presented for review.
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_by_session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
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
    pub name: String,
    pub transport_kind: String,
    pub target: String,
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
    #[error("Invalid MCP server addition proposal: {0}")]
    InvalidProposal(String),
    #[error("Pending MCP addition '{0}' was not found")]
    NotFound(String),
    #[error(
        "Approval rejected: minimum {min_arm_ms}ms arming delay has not elapsed ({remaining_ms}ms remaining)"
    )]
    ArmingDelayNotElapsed {
        remaining_ms: u64,
        min_arm_ms: u64,
    },
    #[error("Pending MCP addition has expired")]
    Expired,
    #[error("Pending MCP addition was already resolved ({0:?})")]
    AlreadyResolved(PendingAdditionStatus),
    #[error("Too many pending MCP server additions awaiting review")]
    QueueFull,
}

impl ApprovalError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidProposal(_) => "invalid_proposal",
            Self::NotFound(_) => "approval_not_found",
            Self::ArmingDelayNotElapsed { .. } => "arming_delay_not_elapsed",
            Self::Expired => "approval_expired",
            Self::AlreadyResolved(_) => "approval_already_resolved",
            Self::QueueFull => "approval_queue_full",
        }
    }
}

struct StoredAddition {
    approval_id: String,
    proposal: PendingAdditionProposal,
    status: PendingAdditionStatus,
    created_at_ms: u64,
    armed_at_ms: u64,
    expires_at_ms: u64,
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
        PendingAdditionView {
            approval_id: self.approval_id.clone(),
            name: self.proposal.name.clone(),
            transport_kind: self.proposal.transport_kind.clone(),
            target: self.proposal.target.clone(),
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
        Self {
            min_arm_ms: min_arm_ms.max(DEFAULT_MIN_ARM_MS),
            ttl_ms: ttl_ms.max(1_000),
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub fn min_arm_ms(&self) -> u64 {
        self.min_arm_ms
    }

    /// Record a new pending MCP server addition proposal and start its arming clock.
    pub fn propose(
        &self,
        mut proposal: PendingAdditionProposal,
        now_ms: u64,
    ) -> Result<PendingAdditionView, ApprovalError> {
        proposal.name = proposal.name.trim().to_string();
        proposal.transport_kind = proposal.transport_kind.trim().to_ascii_lowercase();
        proposal.target = proposal.target.trim().to_string();

        if proposal.name.is_empty() {
            return Err(ApprovalError::InvalidProposal(
                "server name cannot be empty".into(),
            ));
        }
        if !matches!(proposal.transport_kind.as_str(), "http" | "sse" | "stdio") {
            return Err(ApprovalError::InvalidProposal(
                "transport_kind must be http, sse, or stdio".into(),
            ));
        }
        if proposal.target.is_empty() {
            return Err(ApprovalError::InvalidProposal(
                "target cannot be empty".into(),
            ));
        }

        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Self::expire_stale(&mut guard, now_ms);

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
            status: PendingAdditionStatus::Pending,
            created_at_ms: now_ms,
            armed_at_ms,
            expires_at_ms,
        };
        let view = stored.to_view(now_ms, self.min_arm_ms);
        guard.insert(approval_id, stored);
        Ok(view)
    }

    /// List all currently pending (non-expired) additions ordered oldest-first.
    pub fn list_pending(&self, now_ms: u64) -> Vec<PendingAdditionView> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Self::expire_stale(&mut guard, now_ms);
        let mut out: Vec<PendingAdditionView> = guard
            .values()
            .filter(|e| e.status == PendingAdditionStatus::Pending)
            .map(|e| e.to_view(now_ms, self.min_arm_ms))
            .collect();
        out.sort_by_key(|v| v.created_at_ms);
        out
    }

    /// Fetch a specific addition record (pending or resolved).
    pub fn get(&self, approval_id: &str, now_ms: u64) -> Option<PendingAdditionView> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Self::expire_stale(&mut guard, now_ms);
        guard
            .get(approval_id)
            .map(|e| e.to_view(now_ms, self.min_arm_ms))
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
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard
            .get_mut(approval_id)
            .ok_or_else(|| ApprovalError::NotFound(approval_id.to_string()))?;

        if entry.status == PendingAdditionStatus::Pending && now_ms >= entry.expires_at_ms {
            entry.status = PendingAdditionStatus::Expired;
        }

        if entry.status == PendingAdditionStatus::Expired {
            return Err(ApprovalError::Expired);
        }
        if entry.status != PendingAdditionStatus::Pending {
            return Err(ApprovalError::AlreadyResolved(entry.status));
        }

        match decision {
            AdditionDecision::Approve => {
                if now_ms < entry.armed_at_ms {
                    return Err(ApprovalError::ArmingDelayNotElapsed {
                        remaining_ms: entry.armed_at_ms - now_ms,
                        min_arm_ms: self.min_arm_ms,
                    });
                }
                entry.status = PendingAdditionStatus::Approved;
            }
            AdditionDecision::Reject => {
                entry.status = PendingAdditionStatus::Rejected;
            }
        }

        Ok(entry.to_view(now_ms, self.min_arm_ms))
    }

    fn expire_stale(entries: &mut HashMap<String, StoredAddition>, now_ms: u64) {
        for entry in entries.values_mut() {
            if entry.status == PendingAdditionStatus::Pending && now_ms >= entry.expires_at_ms {
                entry.status = PendingAdditionStatus::Expired;
            }
        }
    }
}
