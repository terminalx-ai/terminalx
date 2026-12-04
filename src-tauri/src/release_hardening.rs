//! Release Hardening & Fleet Observability Engine (PRO-618).
//!
//! Covers:
//! 1. Deterministic 5% SHA-256 canary rollouts, 24h post-publish cooldown,
//!    `beta <-> stable` downgrade guard, and org team update policies.
//! 2. 2-phase mobile-triggered desktop updates (`RemoteUpdateCoordinator`)
//!    with constant-time SHA-256 verification, Ed25519 signature verification,
//!    active-turn drain checks, and atomic restart-state persistence.
//! 3. Cloud ARM64 / x86_64 `terminalx-serve` release manifest validation and
//!    `session-repository/1` external checkout scope validation.
//! 4. Linux `(pid, boot_id:starttime)` orphan reaper (safely parsing
//!    `/proc/<pid>/stat` even when `comm` contains spaces and parentheses),
//!    live per-child CPU/RAM telemetry aggregation, and UI hang watchdog
//!    threshold tracking.
//!
//! Compiles cleanly in both the full desktop build (`desktop` feature) and the
//! headless `terminalx-serve` workspace build (`--no-default-features`).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use base64::Engine as _;
use chrono::{DateTime, Duration, Utc};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;
use url::Url;

/// Scale for canary rollout buckets (`0..10_000` basis points = `0.00%..100.00%`).
pub const CANARY_BASIS_POINTS_SCALE: u32 = 10_000;
/// Default canary cohort size: `5%` (`500` basis points).
pub const DEFAULT_CANARY_BPS: u32 = 500;
/// Default post-publish cooldown window before general availability (`24` hours).
pub const DEFAULT_POST_PUBLISH_COOLDOWN_HOURS: i64 = 24;
/// Default per-install cooldown after an automatic update (`24` hours).
pub const DEFAULT_POST_INSTALL_COOLDOWN_HOURS: i64 = 24;
/// Domain separation prefix for deterministic canary SHA-256 hashing.
pub const CANARY_HASH_DOMAIN: &[u8] = b"terminalx-canary-v1\0";
/// Supported protocol identifier for external session repository checkouts.
pub const SESSION_REPOSITORY_PROTOCOL: &str = "session-repository/1";
/// Required multi-architecture target triples for `terminalx-serve` releases.
pub const REQUIRED_SERVE_TARGETS: &[&str] = &[
    "aarch64-unknown-linux-gnu",
    "x86_64-unknown-linux-gnu",
    "aarch64-apple-darwin",
];
/// Default UI hang watchdog stall threshold (`5` seconds).
pub const DEFAULT_HANG_STALL_MS: u64 = 5_000;
/// Default UI hang watchdog report cooldown (`60` seconds).
pub const DEFAULT_HANG_COOLDOWN_MS: u64 = 60_000;
/// Default UI hang watchdog poll period (`1` second).
pub const DEFAULT_HANG_POLL_PERIOD_MS: u64 = 1_000;
/// Default bounded ring buffer size for recorded UI hang events.
pub const DEFAULT_MAX_HANG_EVENTS: usize = 20;

/// Errors returned by release hardening validation and cryptographic checks.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ReleaseHardeningError {
    #[error("invalid semver version '{version}': {message}")]
    InvalidVersion { version: String, message: String },
    #[error("invalid SHA-256 hex digest: {0}")]
    InvalidSha256(String),
    #[error("SHA-256 checksum mismatch")]
    Sha256Mismatch,
    #[error("invalid Ed25519 public key: {0}")]
    InvalidEd25519PublicKey(String),
    #[error("invalid Ed25519 signature: {0}")]
    InvalidEd25519Signature(String),
    #[error("Ed25519 signature verification failed")]
    Ed25519VerificationFailed,
    #[error("untrusted Ed25519 signing key")]
    UntrustedSigningKey,
    #[error("invalid /proc stat format: {0}")]
    InvalidProcStat(String),
    #[error("invalid boot_id format: {0}")]
    InvalidBootId(String),
    #[error("I/O error: {0}")]
    Io(String),
}

// ---------------------------------------------------------------------------
// 1. Deterministic 5% SHA-256 Canary Rollouts, Downgrade Guard & Org Policy
// ---------------------------------------------------------------------------

/// Supported release update channels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReleaseChannel {
    Stable,
    Beta,
}

impl ReleaseChannel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }
}

/// Deterministic canary bucket in `0..10_000` basis points derived from
/// `SHA-256("terminalx-canary-v1\0" || install_id || "\0" || version)`.
///
/// Using both `install_id` and `version` guarantees the same install does not
/// permanently sit in the 5% canary cohort across every release while staying
/// 100% deterministic for a given release.
pub fn canary_bucket(install_id: &str, version: &str) -> u32 {
    let mut hasher = Sha256::new();
    hasher.update(CANARY_HASH_DOMAIN);
    hasher.update(install_id.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(normalize_version_str(version).as_bytes());
    let digest = hasher.finalize();
    let sample = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    sample % CANARY_BASIS_POINTS_SCALE
}

fn normalize_version_str(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed.strip_prefix('v').unwrap_or(trimmed)
}

fn parse_semver(raw: &str) -> Result<Version, ReleaseHardeningError> {
    let cleaned = normalize_version_str(raw);
    Version::parse(cleaned).map_err(|e| ReleaseHardeningError::InvalidVersion {
        version: raw.to_string(),
        message: e.to_string(),
    })
}

/// Time-bounded organizational release freeze window.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeWindow {
    pub id: String,
    pub start_at: DateTime<Utc>,
    pub end_at: DateTime<Utc>,
    #[serde(default)]
    pub reason: Option<String>,
}

impl FreezeWindow {
    /// Returns `true` when `now` falls inside `[start_at, end_at)`.
    pub fn is_active_at(&self, now: DateTime<Utc>) -> bool {
        self.start_at < self.end_at && now >= self.start_at && now < self.end_at
    }
}

/// Organizational update policy governing pins, bounds, freeze windows, and channels.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgUpdatePolicy {
    #[serde(default)]
    pub pinned_version: Option<String>,
    #[serde(default)]
    pub min_version: Option<String>,
    #[serde(default)]
    pub max_version: Option<String>,
    #[serde(default)]
    pub freeze_windows: Vec<FreezeWindow>,
    /// Empty means all channels (`stable` and `beta`) are permitted.
    #[serde(default)]
    pub allowed_channels: Vec<ReleaseChannel>,
    /// Optional canary cohort size in basis points (`0..=10_000`); defaults to `500` (5%).
    #[serde(default)]
    pub canary_percentage_bps: Option<u32>,
    /// Optional post-publish cooldown window in hours; defaults to `24`.
    #[serde(default)]
    pub post_publish_cooldown_hours: Option<i64>,
}

impl OrgUpdatePolicy {
    pub fn effective_canary_bps(&self) -> u32 {
        self.canary_percentage_bps
            .unwrap_or(DEFAULT_CANARY_BPS)
            .min(CANARY_BASIS_POINTS_SCALE)
    }

    pub fn effective_cooldown_hours(&self) -> i64 {
        self.post_publish_cooldown_hours
            .unwrap_or(DEFAULT_POST_PUBLISH_COOLDOWN_HOURS)
            .max(0)
    }

    pub fn active_freeze_at(&self, now: DateTime<Utc>) -> Option<&FreezeWindow> {
        self.freeze_windows.iter().find(|w| w.is_active_at(now))
    }

    pub fn is_channel_allowed(&self, channel: ReleaseChannel) -> bool {
        self.allowed_channels.is_empty() || self.allowed_channels.contains(&channel)
    }
}

/// Result of checking a `beta <-> stable` or version transition for accidental downgrades.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DowngradeGuardDecision {
    NotADowngrade,
    Blocked {
        current_version: String,
        target_version: String,
        from_channel: ReleaseChannel,
        to_channel: ReleaseChannel,
        reset_warning: String,
    },
    AllowedWithOptIn {
        current_version: String,
        target_version: String,
        from_channel: ReleaseChannel,
        to_channel: ReleaseChannel,
        reset_warning: String,
    },
}

/// Guard against accidental downgrades (especially `beta -> stable` where local state
/// migrations may not be backward-compatible). Downgrades are blocked unless the user
/// explicitly opts in with `allow_downgrade_with_reset = true`.
pub fn evaluate_downgrade_guard(
    current_version: &str,
    from_channel: ReleaseChannel,
    target_version: &str,
    to_channel: ReleaseChannel,
    allow_downgrade_with_reset: bool,
) -> Result<DowngradeGuardDecision, ReleaseHardeningError> {
    let current = parse_semver(current_version)?;
    let target = parse_semver(target_version)?;

    let is_version_downgrade = target < current;
    let is_beta_to_stable_regression =
        from_channel == ReleaseChannel::Beta && to_channel == ReleaseChannel::Stable && target < current;

    if !is_version_downgrade && !is_beta_to_stable_regression {
        return Ok(DowngradeGuardDecision::NotADowngrade);
    }

    let reset_warning = if from_channel == ReleaseChannel::Beta && to_channel == ReleaseChannel::Stable {
        format!(
            "Switching from Beta ({current}) to Stable ({target}) is a downgrade and may require resetting local workspace caches and state schemas."
        )
    } else {
        format!(
            "Installing {target} over {current} is a downgrade and may require resetting local TerminalX state."
        )
    };

    if allow_downgrade_with_reset {
        Ok(DowngradeGuardDecision::AllowedWithOptIn {
            current_version: current.to_string(),
            target_version: target.to_string(),
            from_channel,
            to_channel,
            reset_warning,
        })
    } else {
        Ok(DowngradeGuardDecision::Blocked {
            current_version: current.to_string(),
            target_version: target.to_string(),
            from_channel,
            to_channel,
            reset_warning,
        })
    }
}

/// Input to [`evaluate_release_rollout`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RolloutEvaluationRequest {
    pub install_id: String,
    pub current_version: String,
    pub current_channel: ReleaseChannel,
    pub target_version: String,
    pub target_channel: ReleaseChannel,
    pub published_at: DateTime<Utc>,
    #[serde(default = "Utc::now")]
    pub now: DateTime<Utc>,
    #[serde(default)]
    pub last_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub manual_check: bool,
    #[serde(default)]
    pub urgent_security_fix: bool,
    #[serde(default)]
    pub allow_downgrade_with_reset: bool,
    #[serde(default)]
    pub org_policy: Option<OrgUpdatePolicy>,
}

/// Detailed rollout decision emitted by [`evaluate_release_rollout`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RolloutDecision {
    Eligible {
        reason: String,
        in_canary_cohort: bool,
        downgrade_reset_warning: Option<String>,
    },
    UpToDate {
        reason: String,
    },
    DeferredByCanaryCooldown {
        cooldown_ends_at: DateTime<Utc>,
        reason: String,
    },
    DeferredByInstallCooldown {
        cooldown_ends_at: DateTime<Utc>,
        reason: String,
    },
    BlockedByDowngradeGuard {
        reset_warning: String,
    },
    BlockedByOrgPolicy {
        code: String,
        reason: String,
    },
}

/// Complete rollout evaluation response including deterministic canary telemetry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RolloutEvaluationResult {
    pub eligible: bool,
    pub canary_bucket: u32,
    pub canary_threshold_bps: u32,
    pub cooldown_hours: i64,
    pub cooldown_ends_at: DateTime<Utc>,
    pub outcome: RolloutDecision,
}

/// Evaluate whether an installation should receive `target_version` given deterministic
/// 5% SHA-256 canary bucketing, 24h post-publish cooldown, channel downgrade guards,
/// and any active organizational update policy.
pub fn evaluate_release_rollout(
    req: &RolloutEvaluationRequest,
) -> Result<RolloutEvaluationResult, ReleaseHardeningError> {
    let current = parse_semver(&req.current_version)?;
    let target = parse_semver(&req.target_version)?;
    let policy = req.org_policy.clone().unwrap_or_default();

    let bucket = canary_bucket(&req.install_id, &target.to_string());
    let threshold_bps = policy.effective_canary_bps();
    let cooldown_hours = policy.effective_cooldown_hours();
    let cooldown_ends_at = req.published_at + Duration::hours(cooldown_hours);

    let make_result = |eligible: bool, outcome: RolloutDecision| RolloutEvaluationResult {
        eligible,
        canary_bucket: bucket,
        canary_threshold_bps: threshold_bps,
        cooldown_hours,
        cooldown_ends_at,
        outcome,
    };

    // 1. Org channel allowlist.
    if !policy.is_channel_allowed(req.target_channel) {
        return Ok(make_result(
            false,
            RolloutDecision::BlockedByOrgPolicy {
                code: "channel_not_allowed".into(),
                reason: format!(
                    "Organization policy restricts updates away from the {} channel.",
                    req.target_channel.as_str()
                ),
            },
        ));
    }

    // 2. Org freeze windows.
    if let Some(window) = policy.active_freeze_at(req.now) {
        let reason = match &window.reason {
            Some(r) if !r.trim().is_empty() => format!(
                "Organization freeze window '{}' active until {}: {}",
                window.id,
                window.end_at.to_rfc3339(),
                r.trim()
            ),
            _ => format!(
                "Organization freeze window '{}' is active until {}.",
                window.id,
                window.end_at.to_rfc3339()
            ),
        };
        return Ok(make_result(
            false,
            RolloutDecision::BlockedByOrgPolicy {
                code: "freeze_window_active".into(),
                reason,
            },
        ));
    }

    // 3. Org pinned version.
    if let Some(ref pinned_raw) = policy.pinned_version {
        let pinned = parse_semver(pinned_raw)?;
        if target != pinned {
            return Ok(make_result(
                false,
                RolloutDecision::BlockedByOrgPolicy {
                    code: "version_pinned".into(),
                    reason: format!(
                        "Organization policy pins TerminalX to version {pinned}; target {target} is not allowed."
                    ),
                },
            ));
        }
    }

    // 4. Org min / max bounds.
    if let Some(ref min_raw) = policy.min_version {
        let min_v = parse_semver(min_raw)?;
        if target < min_v {
            return Ok(make_result(
                false,
                RolloutDecision::BlockedByOrgPolicy {
                    code: "below_min_version".into(),
                    reason: format!(
                        "Target version {target} is below organization minimum version {min_v}."
                    ),
                },
            ));
        }
    }
    if let Some(ref max_raw) = policy.max_version {
        let max_v = parse_semver(max_raw)?;
        if target > max_v {
            return Ok(make_result(
                false,
                RolloutDecision::BlockedByOrgPolicy {
                    code: "above_max_version".into(),
                    reason: format!(
                        "Target version {target} exceeds organization maximum version {max_v}."
                    ),
                },
            ));
        }
    }

    // 5. Downgrade guard (`beta <-> stable` or SemVer regression).
    let downgrade = evaluate_downgrade_guard(
        &req.current_version,
        req.current_channel,
        &req.target_version,
        req.target_channel,
        req.allow_downgrade_with_reset,
    )?;
    let downgrade_reset_warning = match downgrade {
        DowngradeGuardDecision::NotADowngrade => None,
        DowngradeGuardDecision::Blocked { reset_warning, .. } => {
            return Ok(make_result(
                false,
                RolloutDecision::BlockedByDowngradeGuard { reset_warning },
            ));
        }
        DowngradeGuardDecision::AllowedWithOptIn { reset_warning, .. } => Some(reset_warning),
    };

    // 6. Already at target version (and not performing an opt-in downgrade).
    if target == current && req.target_channel == req.current_channel {
        return Ok(make_result(
            false,
            RolloutDecision::UpToDate {
                reason: format!("Already running version {current} on {}.", req.current_channel.as_str()),
            },
        ));
    }

    // 7. Beta channel, manual checks, urgent security fixes, or opt-in downgrades
    // bypass the staged stable canary & cooldown holds.
    let in_canary_cohort = bucket < threshold_bps;
    if req.urgent_security_fix {
        return Ok(make_result(
            true,
            RolloutDecision::Eligible {
                reason: "Urgent security update bypasses canary and cooldown windows.".into(),
                in_canary_cohort,
                downgrade_reset_warning,
            },
        ));
    }
    if req.manual_check || downgrade_reset_warning.is_some() {
        return Ok(make_result(
            true,
            RolloutDecision::Eligible {
                reason: if downgrade_reset_warning.is_some() {
                    "Explicit user-approved downgrade with state reset warning.".into()
                } else {
                    "Manual update check bypasses staged rollout hold.".into()
                },
                in_canary_cohort,
                downgrade_reset_warning,
            },
        ));
    }
    if req.target_channel == ReleaseChannel::Beta {
        return Ok(make_result(
            true,
            RolloutDecision::Eligible {
                reason: "Beta channel receives prereleases immediately without canary hold.".into(),
                in_canary_cohort,
                downgrade_reset_warning,
            },
        ));
    }

    // 8. Stable channel 5% SHA-256 canary cohort & 24h post-publish cooldown.
    if req.now < cooldown_ends_at {
        if in_canary_cohort {
            return Ok(make_result(
                true,
                RolloutDecision::Eligible {
                    reason: format!(
                        "Selected in deterministic {:.2}% canary cohort (bucket {bucket}/{threshold_bps}).",
                        f64::from(threshold_bps) / 100.0
                    ),
                    in_canary_cohort: true,
                    downgrade_reset_warning,
                },
            ));
        }
        return Ok(make_result(
            false,
            RolloutDecision::DeferredByCanaryCooldown {
                cooldown_ends_at,
                reason: format!(
                    "Deferred until {}h post-publish cooldown completes at {} (bucket {bucket} >= {threshold_bps}).",
                    cooldown_hours,
                    cooldown_ends_at.to_rfc3339()
                ),
            },
        ));
    }

    // 9. Per-install 24h restart cooldown after the last automatic update.
    if let Some(last_updated_at) = req.last_updated_at {
        let install_cooldown_ends =
            last_updated_at + Duration::hours(DEFAULT_POST_INSTALL_COOLDOWN_HOURS);
        if req.now < install_cooldown_ends {
            return Ok(make_result(
                false,
                RolloutDecision::DeferredByInstallCooldown {
                    cooldown_ends_at: install_cooldown_ends,
                    reason: format!(
                        "Recent update installed at {}; waiting until {} before next automatic restart.",
                        last_updated_at.to_rfc3339(),
                        install_cooldown_ends.to_rfc3339()
                    ),
                },
            ));
        }
    }

    Ok(make_result(
        true,
        RolloutDecision::Eligible {
            reason: "Post-publish cooldown elapsed; release is generally available.".into(),
            in_canary_cohort,
            downgrade_reset_warning,
        },
    ))
}

// ---------------------------------------------------------------------------
// 2. Cryptographic Verification & 2-Phase Mobile-Triggered Desktop Updates
// ---------------------------------------------------------------------------

/// Cryptographic integrity and Ed25519 signature envelope attached to a release artifact.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureEnvelope {
    /// Expected SHA-256 digest of the signed payload (64 hex chars).
    pub sha256_hex: String,
    /// Ed25519 public key encoded as standard base64 (32 bytes) or OpenSSH `ssh-ed25519 <b64>`.
    pub ed25519_public_key: String,
    /// Ed25519 signature over the payload encoded as standard base64 (64 bytes).
    pub ed25519_signature_base64: String,
    #[serde(default)]
    pub key_id: Option<String>,
}

/// Verification seam so production uses `ring` Ed25519 while callers/tests can inject
/// custom verifiers if needed.
pub trait SignatureVerifier: Send + Sync {
    fn verify_envelope(
        &self,
        payload: &[u8],
        envelope: &SignatureEnvelope,
        trusted_public_keys: &[String],
    ) -> Result<(), ReleaseHardeningError>;
}

/// Production verifier using constant-time SHA-256 (`subtle`) and `ring::signature::ED25519`.
#[derive(Clone, Copy, Debug, Default)]
pub struct RingEd25519Verifier;

impl SignatureVerifier for RingEd25519Verifier {
    fn verify_envelope(
        &self,
        payload: &[u8],
        envelope: &SignatureEnvelope,
        trusted_public_keys: &[String],
    ) -> Result<(), ReleaseHardeningError> {
        verify_signature_envelope(payload, envelope, trusted_public_keys)
    }
}

/// Decode a 64-character hex SHA-256 digest into 32 raw bytes.
pub fn decode_sha256_hex(hex: &str) -> Result<[u8; 32], ReleaseHardeningError> {
    let trimmed = hex.trim();
    if trimmed.len() != 64 {
        return Err(ReleaseHardeningError::InvalidSha256(format!(
            "expected 64 hex characters, got {}",
            trimmed.len()
        )));
    }
    let bytes = trimmed.as_bytes();
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = hex_nibble(bytes[i * 2])?;
        let lo = hex_nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Result<u8, ReleaseHardeningError> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(ReleaseHardeningError::InvalidSha256(format!(
            "non-hex byte 0x{byte:02x}"
        ))),
    }
}

/// Compute lowercase hex SHA-256 digest of `payload`.
pub fn sha256_hex(payload: &[u8]) -> String {
    Sha256::digest(payload)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Constant-time SHA-256 verification using `subtle::ConstantTimeEq`.
pub fn verify_sha256_constant_time(
    payload: &[u8],
    expected_hex: &str,
) -> Result<(), ReleaseHardeningError> {
    let expected = decode_sha256_hex(expected_hex)?;
    let actual = Sha256::digest(payload);
    if bool::from(actual.as_slice().ct_eq(&expected)) {
        Ok(())
    } else {
        Err(ReleaseHardeningError::Sha256Mismatch)
    }
}

/// Parse an Ed25519 public key from either:
/// - Raw 32-byte standard base64, OR
/// - OpenSSH format `ssh-ed25519 <base64-blob> [optional-comment]`.
pub fn parse_ed25519_public_key(encoded: &str) -> Result<[u8; 32], ReleaseHardeningError> {
    let trimmed = encoded.trim();
    if trimmed.is_empty() {
        return Err(ReleaseHardeningError::InvalidEd25519PublicKey(
            "public key is empty".into(),
        ));
    }

    if let Some(rest) = trimmed.strip_prefix("ssh-ed25519 ") {
        let b64 = rest.split_whitespace().next().unwrap_or("");
        let blob = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| {
                ReleaseHardeningError::InvalidEd25519PublicKey(format!("invalid ssh-ed25519 base64: {e}"))
            })?;
        let mut cursor = blob.as_slice();
        let key_type = read_ssh_len_prefixed(&mut cursor)?;
        let raw_key = read_ssh_len_prefixed(&mut cursor)?;
        if key_type != b"ssh-ed25519" || !cursor.is_empty() {
            return Err(ReleaseHardeningError::InvalidEd25519PublicKey(
                "malformed ssh-ed25519 key blob".into(),
            ));
        }
        let key: [u8; 32] = raw_key.try_into().map_err(|_| {
            ReleaseHardeningError::InvalidEd25519PublicKey("malformed ssh-ed25519 key blob".into())
        })?;
        return Ok(key);
    }

    let raw = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| ReleaseHardeningError::InvalidEd25519PublicKey(format!("invalid base64: {e}")))?;
    let raw_len = raw.len();
    let key: [u8; 32] = raw.try_into().map_err(|_| {
        ReleaseHardeningError::InvalidEd25519PublicKey(format!(
            "expected 32 raw bytes, got {raw_len}"
        ))
    })?;
    Ok(key)
}

fn read_ssh_len_prefixed<'a>(cursor: &mut &'a [u8]) -> Result<&'a [u8], ReleaseHardeningError> {
    if cursor.len() < 4 {
        return Err(ReleaseHardeningError::InvalidEd25519PublicKey(
            "truncated ssh key blob".into(),
        ));
    }
    let len = u32::from_be_bytes([cursor[0], cursor[1], cursor[2], cursor[3]]) as usize;
    *cursor = &cursor[4..];
    if cursor.len() < len {
        return Err(ReleaseHardeningError::InvalidEd25519PublicKey(
            "ssh key blob length out of bounds".into(),
        ));
    }
    let (chunk, rest) = cursor.split_at(len);
    *cursor = rest;
    Ok(chunk)
}

/// Decode a 64-byte Ed25519 signature from standard base64.
pub fn parse_ed25519_signature(encoded: &str) -> Result<[u8; 64], ReleaseHardeningError> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|e| ReleaseHardeningError::InvalidEd25519Signature(format!("invalid base64: {e}")))?;
    if raw.len() != 64 {
        return Err(ReleaseHardeningError::InvalidEd25519Signature(format!(
            "expected 64 raw bytes, got {}",
            raw.len()
        )));
    }
    let mut sig = [0u8; 64];
    sig.copy_from_slice(&raw);
    Ok(sig)
}

/// Verify SHA-256 (constant-time), trusted-key membership (when non-empty), and Ed25519
/// signature over `payload`.
pub fn verify_signature_envelope(
    payload: &[u8],
    envelope: &SignatureEnvelope,
    trusted_public_keys: &[String],
) -> Result<(), ReleaseHardeningError> {
    verify_sha256_constant_time(payload, &envelope.sha256_hex)?;
    let pubkey = parse_ed25519_public_key(&envelope.ed25519_public_key)?;
    if !trusted_public_keys.is_empty() {
        let mut trusted = false;
        for allowed in trusted_public_keys {
            if let Ok(allowed_bytes) = parse_ed25519_public_key(allowed) {
                if bool::from(allowed_bytes.ct_eq(&pubkey)) {
                    trusted = true;
                    break;
                }
            }
        }
        if !trusted {
            return Err(ReleaseHardeningError::UntrustedSigningKey);
        }
    }
    let sig = parse_ed25519_signature(&envelope.ed25519_signature_base64)?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &pubkey)
        .verify(payload, &sig)
        .map_err(|_| ReleaseHardeningError::Ed25519VerificationFailed)
}

/// Durable restart state written atomically during Phase 2 (`Apply`) so the
/// relaunched desktop runtime correlates its commit boundary cleanly.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedRestartState {
    pub token: String,
    pub previous_version: String,
    pub target_version: String,
    pub target_channel: ReleaseChannel,
    pub sha256_hex: String,
    pub requested_by_device: String,
    pub active_turns_at_apply: u32,
    pub forced_after_drain_timeout: bool,
    pub persisted_at: DateTime<Utc>,
}

/// Atomic file persistence (write temporary sibling + `sync_all` + `rename`).
pub fn persist_restart_state_atomic(
    path: &Path,
    state: &PersistedRestartState,
) -> Result<(), ReleaseHardeningError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| ReleaseHardeningError::Io(e.to_string()))?;
    }
    let serialized = serde_json::to_vec_pretty(state)
        .map_err(|e| ReleaseHardeningError::Io(format!("serialize restart state: {e}")))?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("restart-state.json");
    let tmp_path = path.with_file_name(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4()));
    {
        let mut file =
            fs::File::create(&tmp_path).map_err(|e| ReleaseHardeningError::Io(e.to_string()))?;
        file.write_all(&serialized)
            .map_err(|e| ReleaseHardeningError::Io(e.to_string()))?;
        file.sync_all()
            .map_err(|e| ReleaseHardeningError::Io(e.to_string()))?;
    }
    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        ReleaseHardeningError::Io(e.to_string())
    })
}

/// State machine for 2-phase mobile-triggered desktop updates.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RemoteUpdatePhase {
    Idle,
    Prepared {
        token: String,
        previous_version: String,
        target_version: String,
        target_channel: ReleaseChannel,
        sha256_hex: String,
        requested_by_device: String,
        prepared_at: DateTime<Utc>,
    },
    Draining {
        token: String,
        previous_version: String,
        target_version: String,
        target_channel: ReleaseChannel,
        sha256_hex: String,
        requested_by_device: String,
        active_turns: u32,
        drain_deadline: DateTime<Utc>,
    },
    ReadyToApply {
        token: String,
        target_version: String,
        restart_state_path: Option<String>,
        persisted_state: PersistedRestartState,
        committed_at: DateTime<Utc>,
    },
    Rejected {
        reason: String,
    },
}

/// Request for Phase 1 (`Prepare`) of a mobile-triggered desktop update.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUpdatePrepareRequest {
    pub rollout: RolloutEvaluationRequest,
    pub requested_by_device: String,
    pub payload_bytes: Vec<u8>,
    pub signature: SignatureEnvelope,
    #[serde(default)]
    pub trusted_public_keys: Vec<String>,
}

/// Request for Phase 2 (`Apply`) of a mobile-triggered desktop update.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUpdateApplyRequest {
    pub token: String,
    pub active_turns: u32,
    #[serde(default = "Utc::now")]
    pub now: DateTime<Utc>,
    /// Drain timeout in seconds while waiting for running agent turns to finish.
    #[serde(default = "default_drain_timeout_secs")]
    pub drain_timeout_seconds: i64,
    /// When `true`, proceed with apply once `drain_timeout_seconds` has elapsed even if turns remain.
    #[serde(default)]
    pub force_after_timeout: bool,
}

fn default_drain_timeout_secs() -> i64 {
    60
}

/// Coordinator owning the 2-phase (`Prepare` -> `Apply`) remote desktop update lifecycle.
#[derive(Clone, Debug)]
pub struct RemoteUpdateCoordinator {
    phase: RemoteUpdatePhase,
    restart_state_path: Option<PathBuf>,
}

impl Default for RemoteUpdateCoordinator {
    fn default() -> Self {
        Self::new(None)
    }
}

impl RemoteUpdateCoordinator {
    pub fn new(restart_state_path: Option<PathBuf>) -> Self {
        Self {
            phase: RemoteUpdatePhase::Idle,
            restart_state_path,
        }
    }

    pub fn phase(&self) -> &RemoteUpdatePhase {
        &self.phase
    }

    pub fn reset(&mut self) {
        self.phase = RemoteUpdatePhase::Idle;
    }

    /// Phase 1 (`Prepare`): validate rollout/policy/downgrade guard + verify SHA-256 & Ed25519
    /// signature envelope, returning a prepare token to correlate with Phase 2 (`Apply`).
    pub fn prepare(
        &mut self,
        req: &RemoteUpdatePrepareRequest,
        verifier: &dyn SignatureVerifier,
    ) -> RemoteUpdatePhase {
        if req.requested_by_device.trim().is_empty() {
            self.phase = RemoteUpdatePhase::Rejected {
                reason: "requestedByDevice must not be empty".into(),
            };
            return self.phase.clone();
        }

        let evaluation = match evaluate_release_rollout(&req.rollout) {
            Ok(eval) => eval,
            Err(err) => {
                self.phase = RemoteUpdatePhase::Rejected {
                    reason: format!("rollout evaluation failed: {err}"),
                };
                return self.phase.clone();
            }
        };

        if !evaluation.eligible {
            let reason = match evaluation.outcome {
                RolloutDecision::BlockedByOrgPolicy { reason, .. }
                | RolloutDecision::DeferredByCanaryCooldown { reason, .. }
                | RolloutDecision::DeferredByInstallCooldown { reason, .. }
                | RolloutDecision::UpToDate { reason } => reason,
                RolloutDecision::BlockedByDowngradeGuard { reset_warning } => reset_warning,
                RolloutDecision::Eligible { reason, .. } => reason,
            };
            self.phase = RemoteUpdatePhase::Rejected { reason };
            return self.phase.clone();
        }

        if let Err(err) =
            verifier.verify_envelope(&req.payload_bytes, &req.signature, &req.trusted_public_keys)
        {
            self.phase = RemoteUpdatePhase::Rejected {
                reason: format!("artifact verification failed: {err}"),
            };
            return self.phase.clone();
        }

        let token = uuid::Uuid::new_v4().to_string();
        let target_version = normalize_version_str(&req.rollout.target_version).to_string();
        let previous_version = normalize_version_str(&req.rollout.current_version).to_string();
        self.phase = RemoteUpdatePhase::Prepared {
            token,
            previous_version,
            target_version,
            target_channel: req.rollout.target_channel,
            sha256_hex: req.signature.sha256_hex.trim().to_ascii_lowercase(),
            requested_by_device: req.requested_by_device.trim().to_string(),
            prepared_at: req.rollout.now,
        };
        self.phase.clone()
    }

    /// Phase 2 (`Apply`): verify prepare token, enforce `active_turns == 0` or explicit
    /// `drain_timeout`, persist restart state durably, and emit `ReadyToApply`.
    pub fn apply(&mut self, req: &RemoteUpdateApplyRequest) -> RemoteUpdatePhase {
        let (
            expected_token,
            previous_version,
            target_version,
            target_channel,
            sha256_hex,
            requested_by_device,
            existing_deadline,
        ) = match &self.phase {
            RemoteUpdatePhase::Prepared {
                token,
                previous_version,
                target_version,
                target_channel,
                sha256_hex,
                requested_by_device,
                ..
            } => (
                token.clone(),
                previous_version.clone(),
                target_version.clone(),
                *target_channel,
                sha256_hex.clone(),
                requested_by_device.clone(),
                None,
            ),
            RemoteUpdatePhase::Draining {
                token,
                previous_version,
                target_version,
                target_channel,
                sha256_hex,
                requested_by_device,
                drain_deadline,
                ..
            } => (
                token.clone(),
                previous_version.clone(),
                target_version.clone(),
                *target_channel,
                sha256_hex.clone(),
                requested_by_device.clone(),
                Some(*drain_deadline),
            ),
            _ => {
                return RemoteUpdatePhase::Rejected {
                    reason: "cannot apply update before Phase 1 prepare succeeds".into(),
                };
            }
        };

        // Constant-time token comparison prevents subtle token timing leaks.
        let token_matches = expected_token.len() == req.token.len()
            && bool::from(expected_token.as_bytes().ct_eq(req.token.as_bytes()));
        if !token_matches {
            return RemoteUpdatePhase::Rejected {
                reason: "remote update prepare token mismatch".into(),
            };
        }

        let mut forced_after_drain_timeout = false;
        if req.active_turns > 0 {
            let deadline = existing_deadline.unwrap_or_else(|| {
                req.now + Duration::seconds(req.drain_timeout_seconds.max(0))
            });
            if req.now < deadline {
                self.phase = RemoteUpdatePhase::Draining {
                    token: expected_token,
                    previous_version,
                    target_version,
                    target_channel,
                    sha256_hex,
                    requested_by_device,
                    active_turns: req.active_turns,
                    drain_deadline: deadline,
                };
                return self.phase.clone();
            }
            if !req.force_after_timeout {
                self.phase = RemoteUpdatePhase::Rejected {
                    reason: format!(
                        "drain timeout expired at {} with {} active agent turn(s) still running",
                        deadline.to_rfc3339(),
                        req.active_turns
                    ),
                };
                return self.phase.clone();
            }
            forced_after_drain_timeout = true;
        }

        let persisted_state = PersistedRestartState {
            token: expected_token.clone(),
            previous_version,
            target_version: target_version.clone(),
            target_channel,
            sha256_hex,
            requested_by_device,
            active_turns_at_apply: req.active_turns,
            forced_after_drain_timeout,
            persisted_at: req.now,
        };

        let persisted_path = if let Some(ref path) = self.restart_state_path {
            if let Err(err) = persist_restart_state_atomic(path, &persisted_state) {
                self.phase = RemoteUpdatePhase::Rejected {
                    reason: format!("failed to persist restart state: {err}"),
                };
                return self.phase.clone();
            }
            Some(path.display().to_string())
        } else {
            None
        };

        self.phase = RemoteUpdatePhase::ReadyToApply {
            token: expected_token,
            target_version,
            restart_state_path: persisted_path,
            persisted_state,
            committed_at: req.now,
        };
        self.phase.clone()
    }
}

// ---------------------------------------------------------------------------
// 3. Cloud ARM64/x86_64 Artifact Manifest & `session-repository/1` Validator
// ---------------------------------------------------------------------------

/// A single architecture artifact in a `terminalx-serve` release manifest.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServeArtifactEntry {
    pub target: String,
    pub url: String,
    pub sha256_hex: String,
    pub ed25519_signature_base64: String,
    pub size_bytes: u64,
}

/// Multi-architecture release manifest for `terminalx-serve`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServeReleaseManifest {
    pub schema_version: u32,
    pub version: String,
    pub channel: ReleaseChannel,
    pub published_at: DateTime<Utc>,
    pub ed25519_public_key: String,
    pub artifacts: Vec<ServeArtifactEntry>,
}

/// Validation summary for a [`ServeReleaseManifest`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestValidationReport {
    pub valid: bool,
    pub covered_targets: Vec<String>,
    pub missing_targets: Vec<String>,
    pub errors: Vec<String>,
}

/// Validate a multi-arch `terminalx-serve` release manifest ensuring mandatory ARM64/x86_64
/// targets, HTTPS URLs, 64-hex SHA-256 digests, and valid Ed25519 signature metadata.
pub fn validate_serve_manifest(
    manifest: &ServeReleaseManifest,
    required_targets: &[&str],
) -> ManifestValidationReport {
    let mut errors = Vec::new();
    let mut seen_targets = HashSet::new();
    let mut covered_targets = Vec::new();

    if manifest.schema_version != 1 {
        errors.push(format!(
            "unsupported manifest schemaVersion {} (expected 1)",
            manifest.schema_version
        ));
    }

    if let Err(err) = parse_semver(&manifest.version) {
        errors.push(err.to_string());
    }

    if let Err(err) = parse_ed25519_public_key(&manifest.ed25519_public_key) {
        errors.push(format!("manifest signing key invalid: {err}"));
    }

    for entry in &manifest.artifacts {
        let target = entry.target.trim();
        if target.is_empty() {
            errors.push("artifact entry has empty target triple".into());
            continue;
        }
        if !seen_targets.insert(target.to_string()) {
            errors.push(format!("duplicate artifact entry for target '{target}'"));
        } else {
            covered_targets.push(target.to_string());
        }

        if entry.size_bytes == 0 {
            errors.push(format!("artifact '{target}' has zero sizeBytes"));
        }

        match Url::parse(entry.url.trim()) {
            Ok(parsed) => {
                if parsed.scheme() != "https" {
                    errors.push(format!(
                        "artifact '{target}' URL must use https:// (got '{}://')",
                        parsed.scheme()
                    ));
                }
                if parsed.host_str().is_none_or(|h| h.is_empty()) {
                    errors.push(format!("artifact '{target}' URL is missing host"));
                }
                if !parsed.username().is_empty() || parsed.password().is_some() {
                    errors.push(format!(
                        "artifact '{target}' URL must not embed credentials"
                    ));
                }
                if entry.url.contains("..") || parsed.path().contains("..") {
                    errors.push(format!(
                        "artifact '{target}' URL path must not contain traversal segments"
                    ));
                }
            }
            Err(err) => errors.push(format!("artifact '{target}' has invalid URL: {err}")),
        }

        if let Err(err) = decode_sha256_hex(&entry.sha256_hex) {
            errors.push(format!("artifact '{target}' invalid sha256Hex: {err}"));
        }

        if let Err(err) = parse_ed25519_signature(&entry.ed25519_signature_base64) {
            errors.push(format!(
                "artifact '{target}' invalid ed25519SignatureBase64: {err}"
            ));
        }
    }

    let missing_targets: Vec<String> = required_targets
        .iter()
        .filter(|target| !seen_targets.contains(**target))
        .map(|target| (*target).to_string())
        .collect();

    for missing in &missing_targets {
        errors.push(format!("missing required release target '{missing}'"));
    }

    ManifestValidationReport {
        valid: errors.is_empty(),
        covered_targets,
        missing_targets,
        errors,
    }
}

/// Request to validate an external `session-repository/1` checkout scope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRepositoryScopeRequest {
    pub protocol: String,
    pub repository_url: String,
    pub git_ref: String,
    #[serde(default)]
    pub subpath: Option<String>,
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
}

/// Validation result for [`validate_session_repository_scope`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SessionRepositoryScopeDecision {
    Allowed {
        scheme: String,
        host: String,
        normalized_ref: String,
        normalized_subpath: Option<String>,
    },
    Denied {
        reason: String,
    },
}

/// Validate an external `session-repository/1` checkout scope:
/// - Protocol must be `"session-repository/1"`.
/// - Repository URL must be `https://`, `ssh://`, or SCP-style `git@host:owner/repo`
///   (rejecting `http://`, `file://`, `git://`, `ext::`, option injection `-...`,
///   embedded passwords, and path traversal).
/// - `git_ref` must be a safe branch/tag/SHA without option injection, `..`, `@{`,
///   glob/rev operators, `.lock` suffix, or disallowed pseudo-refs.
/// - Optional `subpath` must be strictly relative with no `..` or absolute roots.
pub fn validate_session_repository_scope(
    req: &SessionRepositoryScopeRequest,
) -> SessionRepositoryScopeDecision {
    fn deny(msg: impl Into<String>) -> SessionRepositoryScopeDecision {
        SessionRepositoryScopeDecision::Denied { reason: msg.into() }
    }

    if req.protocol.trim() != SESSION_REPOSITORY_PROTOCOL {
        return deny(format!(
            "unsupported protocol '{}' (expected '{SESSION_REPOSITORY_PROTOCOL}')",
            req.protocol.trim()
        ));
    }

    let raw_url = req.repository_url.trim();
    if raw_url.is_empty() {
        return deny("repositoryUrl must not be empty");
    }
    if raw_url.starts_with('-') {
        return deny("repositoryUrl must not start with '-' (git option injection)");
    }
    if raw_url.chars().any(|c| c.is_control() || c == '\\') {
        return deny("repositoryUrl contains forbidden control or backslash characters");
    }

    let (scheme, host, repo_path) = match parse_allowed_git_remote(raw_url) {
        Ok(parts) => parts,
        Err(reason) => return deny(reason),
    };

    if !req.allowed_hosts.is_empty() {
        let host_lc = host.to_ascii_lowercase();
        let host_allowed = req
            .allowed_hosts
            .iter()
            .any(|allowed| allowed.trim().eq_ignore_ascii_case(&host_lc));
        if !host_allowed {
            return deny(format!(
                "repository host '{host}' is not in allowedHosts"
            ));
        }
    }

    // Check raw path segments BEFORE `Url::parse` normalizes dot segments (`..`).
    if let Some((_, after_scheme)) = raw_url.split_once("://") {
        if let Some((_, raw_path_and_query)) = after_scheme.split_once('/') {
            let raw_path = raw_path_and_query
                .split(['?', '#'])
                .next()
                .unwrap_or(raw_path_and_query);
            if repo_path_has_traversal(raw_path) {
                return deny("repositoryUrl path contains forbidden traversal segments");
            }
        }
    }

    if repo_path_has_traversal(&repo_path) {
        return deny("repositoryUrl path contains forbidden traversal segments");
    }

    let normalized_ref = match validate_git_ref(&req.git_ref) {
        Ok(r) => r,
        Err(reason) => return deny(reason),
    };

    let normalized_subpath = match &req.subpath {
        Some(sub) => match validate_relative_subpath(sub) {
            Ok(norm) => Some(norm),
            Err(reason) => return deny(reason),
        },
        None => None,
    };

    SessionRepositoryScopeDecision::Allowed {
        scheme,
        host,
        normalized_ref,
        normalized_subpath,
    }
}

fn parse_allowed_git_remote(raw_url: &str) -> Result<(String, String, String), String> {
    if raw_url.contains("://") {
        let parsed = Url::parse(raw_url).map_err(|e| format!("invalid repositoryUrl: {e}"))?;
        let scheme = parsed.scheme().to_ascii_lowercase();
        if scheme != "https" && scheme != "ssh" {
            return Err(format!(
                "disallowed repository scheme '{scheme}://' (only https:// and ssh:// are permitted)"
            ));
        }
        if parsed.password().is_some() {
            return Err("repositoryUrl must not contain an embedded password".into());
        }
        let host = parsed
            .host_str()
            .filter(|h| !h.is_empty())
            .ok_or_else(|| "repositoryUrl is missing host".to_string())?
            .to_string();
        let path = parsed.path().trim_start_matches('/').to_string();
        if path.is_empty() {
            return Err("repositoryUrl must specify a repository path".into());
        }
        return Ok((scheme, host, path));
    }

    // Reject ext:: or other colon-prefixed non-SCP schemes.
    if raw_url.starts_with("ext:") || raw_url.starts_with("file:") || raw_url.starts_with("git:") {
        return Err("disallowed repository scheme (only HTTPS and SSH are permitted)".into());
    }

    // SCP-style SSH remote: `git@github.com:org/repo.git`
    let (user_host, path) = raw_url
        .split_once(':')
        .ok_or_else(|| "repositoryUrl must use https://, ssh://, or SCP-style user@host:path".to_string())?;
    let (user, host) = user_host
        .split_once('@')
        .ok_or_else(|| "SCP-style SSH remote must include user@host".to_string())?;
    if user.is_empty()
        || user.contains('/')
        || user.contains(':')
        || host.is_empty()
        || host.contains('/')
        || host.starts_with('-')
    {
        return Err("invalid SCP-style SSH user@host segment".into());
    }
    if path.is_empty() || path.starts_with('/') {
        return Err("SCP-style SSH repository path must be non-empty and relative".into());
    }
    Ok(("ssh".into(), host.to_string(), path.to_string()))
}

fn repo_path_has_traversal(path: &str) -> bool {
    let decoded_like = path.to_ascii_lowercase();
    if decoded_like.contains("%2e") || decoded_like.contains("%2f") || decoded_like.contains("%5c") {
        return true;
    }
    path.split('/').any(|segment| segment == ".." || segment == ".")
}

fn validate_git_ref(raw_ref: &str) -> Result<String, String> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() {
        return Err("gitRef must not be empty".into());
    }
    if trimmed.starts_with('-') {
        return Err("gitRef must not start with '-'".into());
    }
    if trimmed.starts_with('/') || trimmed.ends_with('/') || trimmed.contains("//") {
        return Err("gitRef has invalid slash placement".into());
    }
    if trimmed.ends_with('.') || trimmed.ends_with(".lock") {
        return Err("gitRef must not end with '.' or '.lock'".into());
    }
    if trimmed.contains("..") || trimmed.contains("@{") || trimmed == "@" {
        return Err("gitRef contains disallowed revision syntax".into());
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
    }) {
        return Err("gitRef contains disallowed characters".into());
    }
    const DISALLOWED_REFS: &[&str] = &["FETCH_HEAD", "ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD"];
    if DISALLOWED_REFS.iter().any(|bad| trimmed.eq_ignore_ascii_case(bad)) {
        return Err(format!("gitRef '{trimmed}' is a disallowed pseudo-ref"));
    }
    if trimmed.starts_with("refs/")
        && !trimmed.starts_with("refs/heads/")
        && !trimmed.starts_with("refs/tags/")
    {
        return Err(format!(
            "gitRef '{trimmed}' is outside allowed refs/heads/ and refs/tags/ namespaces"
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_relative_subpath(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("subpath must not be empty when specified".into());
    }
    if trimmed.chars().any(|c| c.is_control() || c == '\\') {
        return Err("subpath contains forbidden control or backslash characters".into());
    }
    if trimmed.starts_with('/') || trimmed.starts_with('~') {
        return Err("subpath must be relative to the repository root".into());
    }
    // Reject Windows drive prefixes even when running on Unix.
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("subpath must not contain a drive prefix".into());
    }

    let mut clean_parts = Vec::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.is_empty() {
                    return Err("subpath contains empty component".into());
                }
                clean_parts.push(s.into_owned());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("subpath must not traverse outside the repository root".into());
            }
        }
    }
    if clean_parts.is_empty() {
        return Err("subpath resolves to empty path".into());
    }
    Ok(clean_parts.join("/"))
}

// ---------------------------------------------------------------------------
// 4. Linux `(pid, boot_id:starttime)` Orphan Reaper & Resource/Hang Watchdog
// ---------------------------------------------------------------------------

/// Stable Linux process identity tuple `(pid, boot_id:starttime)` immune to PID reuse
/// across both process exit and host reboot.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessIdentity {
    pub pid: u32,
    pub boot_id: String,
    pub starttime_ticks: u64,
}

impl ProcessIdentity {
    pub fn identity_key(&self) -> String {
        format!("{}:{}:{}", self.pid, self.boot_id, self.starttime_ticks)
    }
}

/// Parsed metadata from `/proc/<pid>/stat`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcStatSnapshot {
    pub pid: u32,
    pub comm: String,
    pub state: char,
    pub ppid: i64,
    pub starttime_ticks: u64,
}

/// Parse `/proc/<pid>/stat` safely, extracting `pid`, `comm`, `state`, `ppid`, and field 22
/// (`starttime` in clock ticks since boot).
///
/// Correctly handles `comm` names that contain spaces and nested/extra parentheses by
/// anchoring on the FIRST `(` and the LAST `)` before tokenizing fields 3..N.
pub fn parse_proc_stat(contents: &str) -> Result<ProcStatSnapshot, ReleaseHardeningError> {
    let trimmed = contents.trim();
    let open_paren = trimmed
        .find('(')
        .ok_or_else(|| ReleaseHardeningError::InvalidProcStat("missing '(' around comm".into()))?;
    let close_paren = trimmed
        .rfind(')')
        .ok_or_else(|| ReleaseHardeningError::InvalidProcStat("missing ')' around comm".into()))?;
    if close_paren <= open_paren {
        return Err(ReleaseHardeningError::InvalidProcStat(
            "malformed comm parentheses order".into(),
        ));
    }

    let pid_str = trimmed[..open_paren].trim();
    let pid: u32 = pid_str
        .parse()
        .map_err(|e| ReleaseHardeningError::InvalidProcStat(format!("invalid pid '{pid_str}': {e}")))?;

    let comm = trimmed[open_paren + 1..close_paren].to_string();
    let tail = trimmed[close_paren + 1..].trim();
    let fields: Vec<&str> = tail.split_ascii_whitespace().collect();

    // Field 3 (state) is index 0; field 4 (ppid) is index 1; field 22 (starttime) is index 19.
    if fields.len() <= 19 {
        return Err(ReleaseHardeningError::InvalidProcStat(format!(
            "expected at least 20 fields after comm, got {}",
            fields.len()
        )));
    }

    let state = fields[0]
        .chars()
        .next()
        .ok_or_else(|| ReleaseHardeningError::InvalidProcStat("empty process state".into()))?;
    let ppid: i64 = fields[1]
        .parse()
        .map_err(|e| ReleaseHardeningError::InvalidProcStat(format!("invalid ppid: {e}")))?;
    let starttime_ticks: u64 = fields[19]
        .parse()
        .map_err(|e| ReleaseHardeningError::InvalidProcStat(format!("invalid starttime: {e}")))?;

    Ok(ProcStatSnapshot {
        pid,
        comm,
        state,
        ppid,
        starttime_ticks,
    })
}

/// Normalize and validate `/proc/sys/kernel/random/boot_id`.
pub fn parse_boot_id(contents: &str) -> Result<String, ReleaseHardeningError> {
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        return Err(ReleaseHardeningError::InvalidBootId("boot_id is empty".into()));
    }
    if trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == '-')
    {
        return Err(ReleaseHardeningError::InvalidBootId(format!(
            "unexpected characters in boot_id '{trimmed}'"
        )));
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Read live `(pid, boot_id:starttime)` from a `/proc`-compatible root directory.
/// Returns `Ok(None)` if the process directory no longer exists or is a zombie (`Z`/`X`).
pub fn read_process_identity_from_proc(
    proc_root: &Path,
    pid: u32,
) -> Result<Option<ProcessIdentity>, ReleaseHardeningError> {
    let boot_id_raw = fs::read_to_string(proc_root.join("sys/kernel/random/boot_id"))
        .map_err(|e| ReleaseHardeningError::Io(format!("read boot_id: {e}")))?;
    let boot_id = parse_boot_id(&boot_id_raw)?;

    let stat_path = proc_root.join(pid.to_string()).join("stat");
    let stat_raw = match fs::read_to_string(&stat_path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(ReleaseHardeningError::Io(format!(
                "read {}: {err}",
                stat_path.display()
            )))
        }
    };

    let stat = parse_proc_stat(&stat_raw)?;
    if stat.pid != pid {
        return Err(ReleaseHardeningError::InvalidProcStat(format!(
            "pid mismatch: path {pid} vs stat {}",
            stat.pid
        )));
    }
    if matches!(stat.state, 'Z' | 'X' | 'x') {
        return Ok(None);
    }

    Ok(Some(ProcessIdentity {
        pid: stat.pid,
        boot_id,
        starttime_ticks: stat.starttime_ticks,
    }))
}

/// Action decided by the PID-safe orphan reaper.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum OrphanReapDecision {
    Reap {
        pid: u32,
        identity_key: String,
    },
    SkipNotRunning {
        pid: u32,
    },
    SkipBootIdMismatch {
        pid: u32,
        recorded_boot_id: String,
        live_boot_id: String,
    },
    SkipStarttimeMismatch {
        pid: u32,
        recorded_starttime_ticks: u64,
        live_starttime_ticks: u64,
    },
}

/// Decide whether a recorded orphan PID may safely be signaled/reaped given the live
/// `(pid, boot_id:starttime)` tuple currently observed for that PID.
pub fn evaluate_orphan_reap(
    recorded: &ProcessIdentity,
    live: Option<&ProcessIdentity>,
) -> OrphanReapDecision {
    let Some(live) = live else {
        return OrphanReapDecision::SkipNotRunning { pid: recorded.pid };
    };
    if live.pid != recorded.pid {
        return OrphanReapDecision::SkipNotRunning { pid: recorded.pid };
    }
    if !recorded.boot_id.eq_ignore_ascii_case(&live.boot_id) {
        return OrphanReapDecision::SkipBootIdMismatch {
            pid: recorded.pid,
            recorded_boot_id: recorded.boot_id.clone(),
            live_boot_id: live.boot_id.clone(),
        };
    }
    if recorded.starttime_ticks != live.starttime_ticks {
        return OrphanReapDecision::SkipStarttimeMismatch {
            pid: recorded.pid,
            recorded_starttime_ticks: recorded.starttime_ticks,
            live_starttime_ticks: live.starttime_ticks,
        };
    }
    OrphanReapDecision::Reap {
        pid: recorded.pid,
        identity_key: recorded.identity_key(),
    }
}

/// Point-in-time CPU and RAM telemetry sample for a managed child process.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildResourceSample {
    pub pid: u32,
    pub label: String,
    pub cpu_percent: f64,
    pub rss_bytes: u64,
    pub sampled_at: DateTime<Utc>,
}

/// Threshold configuration for per-child resource telemetry alerts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildResourceThresholds {
    pub max_cpu_percent: f64,
    pub max_rss_bytes: u64,
    pub history_limit_per_child: usize,
}

impl Default for ChildResourceThresholds {
    fn default() -> Self {
        Self {
            max_cpu_percent: 250.0,
            max_rss_bytes: 2 * 1024 * 1024 * 1024, // 2 GiB
            history_limit_per_child: 60,
        }
    }
}

/// Per-child aggregated CPU/RAM telemetry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildTelemetryRecord {
    pub pid: u32,
    pub label: String,
    pub latest_cpu_percent: f64,
    pub avg_cpu_percent: f64,
    pub peak_cpu_percent: f64,
    pub latest_rss_bytes: u64,
    pub peak_rss_bytes: u64,
    pub sample_count: usize,
    pub last_sampled_at: DateTime<Utc>,
}

/// Alert raised when a child process breaches CPU or RAM thresholds.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ResourceAlert {
    CpuThresholdExceeded {
        pid: u32,
        label: String,
        cpu_percent: f64,
        threshold_percent: f64,
    },
    MemoryThresholdExceeded {
        pid: u32,
        label: String,
        rss_bytes: u64,
        threshold_bytes: u64,
    },
}

/// Fleet-wide snapshot produced by [`ChildTelemetryAggregator`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetResourceSummary {
    pub active_children: usize,
    pub total_cpu_percent: f64,
    pub total_rss_bytes: u64,
    pub children: Vec<ChildTelemetryRecord>,
    pub alerts: Vec<ResourceAlert>,
}

#[derive(Clone, Debug)]
struct ChildSeries {
    label: String,
    samples: VecDeque<ChildResourceSample>,
    peak_cpu_percent: f64,
    peak_rss_bytes: u64,
}

/// Live per-child CPU/RAM telemetry aggregator with bounded rolling history.
#[derive(Clone, Debug)]
pub struct ChildTelemetryAggregator {
    thresholds: ChildResourceThresholds,
    series: HashMap<u32, ChildSeries>,
}

impl Default for ChildTelemetryAggregator {
    fn default() -> Self {
        Self::new(ChildResourceThresholds::default())
    }
}

impl ChildTelemetryAggregator {
    pub fn new(thresholds: ChildResourceThresholds) -> Self {
        Self {
            thresholds,
            series: HashMap::new(),
        }
    }

    /// Record a new resource sample for a child process and return any threshold alerts.
    pub fn record(&mut self, sample: ChildResourceSample) -> Vec<ResourceAlert> {
        let limit = self.thresholds.history_limit_per_child.max(1);
        let entry = self.series.entry(sample.pid).or_insert_with(|| ChildSeries {
            label: sample.label.clone(),
            samples: VecDeque::with_capacity(limit),
            peak_cpu_percent: 0.0,
            peak_rss_bytes: 0,
        });
        entry.label = sample.label.clone();
        if sample.cpu_percent > entry.peak_cpu_percent {
            entry.peak_cpu_percent = sample.cpu_percent;
        }
        if sample.rss_bytes > entry.peak_rss_bytes {
            entry.peak_rss_bytes = sample.rss_bytes;
        }
        if entry.samples.len() >= limit {
            entry.samples.pop_front();
        }
        entry.samples.push_back(sample.clone());

        let mut alerts = Vec::new();
        if sample.cpu_percent > self.thresholds.max_cpu_percent {
            alerts.push(ResourceAlert::CpuThresholdExceeded {
                pid: sample.pid,
                label: sample.label.clone(),
                cpu_percent: sample.cpu_percent,
                threshold_percent: self.thresholds.max_cpu_percent,
            });
        }
        if sample.rss_bytes > self.thresholds.max_rss_bytes {
            alerts.push(ResourceAlert::MemoryThresholdExceeded {
                pid: sample.pid,
                label: sample.label,
                rss_bytes: sample.rss_bytes,
                threshold_bytes: self.thresholds.max_rss_bytes,
            });
        }
        alerts
    }

    /// Remove a child that has exited so it no longer counts toward live totals.
    pub fn remove_child(&mut self, pid: u32) -> bool {
        self.series.remove(&pid).is_some()
    }

    /// Build a deterministic fleet-wide summary sorted by PID.
    pub fn summary(&self) -> FleetResourceSummary {
        let ordered: BTreeMap<u32, &ChildSeries> = self
            .series
            .iter()
            .map(|(pid, series)| (*pid, series))
            .collect();

        let mut children = Vec::with_capacity(ordered.len());
        let mut alerts = Vec::new();
        let mut total_cpu = 0.0;
        let mut total_rss = 0u64;

        for (pid, series) in ordered {
            let Some(latest) = series.samples.back() else {
                continue;
            };
            let sum_cpu: f64 = series.samples.iter().map(|s| s.cpu_percent).sum();
            let avg_cpu = sum_cpu / (series.samples.len() as f64);
            total_cpu += latest.cpu_percent;
            total_rss = total_rss.saturating_add(latest.rss_bytes);

            if latest.cpu_percent > self.thresholds.max_cpu_percent {
                alerts.push(ResourceAlert::CpuThresholdExceeded {
                    pid,
                    label: series.label.clone(),
                    cpu_percent: latest.cpu_percent,
                    threshold_percent: self.thresholds.max_cpu_percent,
                });
            }
            if latest.rss_bytes > self.thresholds.max_rss_bytes {
                alerts.push(ResourceAlert::MemoryThresholdExceeded {
                    pid,
                    label: series.label.clone(),
                    rss_bytes: latest.rss_bytes,
                    threshold_bytes: self.thresholds.max_rss_bytes,
                });
            }

            children.push(ChildTelemetryRecord {
                pid,
                label: series.label.clone(),
                latest_cpu_percent: latest.cpu_percent,
                avg_cpu_percent: avg_cpu,
                peak_cpu_percent: series.peak_cpu_percent,
                latest_rss_bytes: latest.rss_bytes,
                peak_rss_bytes: series.peak_rss_bytes,
                sample_count: series.samples.len(),
                last_sampled_at: latest.sampled_at,
            });
        }

        FleetResourceSummary {
            active_children: children.len(),
            total_cpu_percent: total_cpu,
            total_rss_bytes: total_rss,
            children,
            alerts,
        }
    }
}

/// Recorded UI main-thread hang event.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHangEvent {
    pub detected_at_ms: u64,
    pub last_heartbeat_ms: u64,
    pub stall_duration_ms: u64,
}

/// Outcome of polling [`UiHangWatchdogTracker`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HangPollOutcome {
    Healthy,
    SystemWakeGrace,
    CooldownSuppressed { stall_duration_ms: u64 },
    HangDetected { event: UiHangEvent },
}

/// Threshold tracker for main-thread UI hang detection with sleep-wake grace,
/// cooldown suppression, and a bounded ring buffer of hang events.
#[derive(Clone, Debug)]
pub struct UiHangWatchdogTracker {
    poll_period_ms: u64,
    stall_threshold_ms: u64,
    cooldown_ms: u64,
    max_events: usize,
    last_polled_ms: Option<u64>,
    last_captured_ms: Option<u64>,
    last_seen_heartbeat_ms: Option<u64>,
    reported_for_current_stall: bool,
    events: VecDeque<UiHangEvent>,
}

impl Default for UiHangWatchdogTracker {
    fn default() -> Self {
        Self::new(
            DEFAULT_HANG_POLL_PERIOD_MS,
            DEFAULT_HANG_STALL_MS,
            DEFAULT_HANG_COOLDOWN_MS,
            DEFAULT_MAX_HANG_EVENTS,
        )
    }
}

impl UiHangWatchdogTracker {
    pub fn new(
        poll_period_ms: u64,
        stall_threshold_ms: u64,
        cooldown_ms: u64,
        max_events: usize,
    ) -> Self {
        Self {
            poll_period_ms: poll_period_ms.max(1),
            stall_threshold_ms: stall_threshold_ms.max(1),
            cooldown_ms,
            max_events: max_events.max(1),
            last_polled_ms: None,
            last_captured_ms: None,
            last_seen_heartbeat_ms: None,
            reported_for_current_stall: false,
            events: VecDeque::new(),
        }
    }

    pub fn poll(&mut self, now_ms: u64, heartbeat_ms: u64) -> HangPollOutcome {
        let paused = self
            .last_polled_ms
            .is_some_and(|prev| now_ms.saturating_sub(prev) > self.poll_period_ms.saturating_mul(3));
        self.last_polled_ms = Some(now_ms);

        if self.last_seen_heartbeat_ms != Some(heartbeat_ms) {
            self.last_seen_heartbeat_ms = Some(heartbeat_ms);
            self.reported_for_current_stall = false;
        }

        if paused {
            // System sleep/suspend woke the watchdog before the UI loop could tick once.
            self.reported_for_current_stall = true;
            return HangPollOutcome::SystemWakeGrace;
        }

        let stall_duration_ms = now_ms.saturating_sub(heartbeat_ms);
        if stall_duration_ms < self.stall_threshold_ms {
            return HangPollOutcome::Healthy;
        }

        if self.reported_for_current_stall {
            return HangPollOutcome::CooldownSuppressed { stall_duration_ms };
        }

        if let Some(captured) = self.last_captured_ms {
            if now_ms.saturating_sub(captured) < self.cooldown_ms {
                return HangPollOutcome::CooldownSuppressed { stall_duration_ms };
            }
        }

        self.last_captured_ms = Some(now_ms);
        self.reported_for_current_stall = true;

        let event = UiHangEvent {
            detected_at_ms: now_ms,
            last_heartbeat_ms: heartbeat_ms,
            stall_duration_ms,
        };
        if self.events.len() >= self.max_events {
            self.events.pop_front();
        }
        self.events.push_back(event.clone());

        HangPollOutcome::HangDetected { event }
    }

    pub fn events(&self) -> Vec<UiHangEvent> {
        self.events.iter().cloned().collect()
    }
}

// ---------------------------------------------------------------------------
// 5. Desktop Tauri IPC Commands (`#[cfg(feature = "desktop")]`)
// ---------------------------------------------------------------------------

/// Input for the `plan_remote_update` IPC command: runs Phase 1 (`Prepare`) and
/// optionally simulates/executes Phase 2 (`Apply`) readiness against active turns.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUpdatePlanRequest {
    pub prepare: RemoteUpdatePrepareRequest,
    #[serde(default)]
    pub active_turns: u32,
    #[serde(default = "default_drain_timeout_secs")]
    pub drain_timeout_seconds: i64,
    #[serde(default)]
    pub force_after_timeout: bool,
    #[serde(default)]
    pub apply_immediately: bool,
}

/// Output from the `plan_remote_update` IPC command.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUpdatePlanResponse {
    pub prepared: RemoteUpdatePhase,
    pub applied: Option<RemoteUpdatePhase>,
}

/// Execute the 2-phase remote update plan (usable from both headless tests and desktop IPC).
pub fn plan_remote_update_flow(
    request: &RemoteUpdatePlanRequest,
    restart_state_path: Option<PathBuf>,
) -> RemoteUpdatePlanResponse {
    let mut coordinator = RemoteUpdateCoordinator::new(restart_state_path);
    let verifier = RingEd25519Verifier;
    let prepared = coordinator.prepare(&request.prepare, &verifier);

    let applied = if request.apply_immediately {
        if let RemoteUpdatePhase::Prepared { ref token, .. } = prepared {
            Some(coordinator.apply(&RemoteUpdateApplyRequest {
                token: token.clone(),
                active_turns: request.active_turns,
                now: request.prepare.rollout.now,
                drain_timeout_seconds: request.drain_timeout_seconds,
                force_after_timeout: request.force_after_timeout,
            }))
        } else {
            None
        }
    } else {
        None
    };

    RemoteUpdatePlanResponse { prepared, applied }
}

#[cfg(feature = "desktop")]
pub mod commands {
    use super::{
        evaluate_release_rollout as eval_rollout, plan_remote_update_flow,
        RemoteUpdatePlanRequest, RemoteUpdatePlanResponse, RolloutEvaluationRequest,
        RolloutEvaluationResult,
    };

    #[tauri::command]
    pub fn evaluate_release_rollout(
        request: RolloutEvaluationRequest,
    ) -> Result<RolloutEvaluationResult, String> {
        eval_rollout(&request).map_err(|err| err.to_string())
    }

    #[tauri::command]
    pub fn plan_remote_update(
        request: RemoteUpdatePlanRequest,
    ) -> Result<RemoteUpdatePlanResponse, String> {
        Ok(plan_remote_update_flow(&request, None))
    }
}

// ---------------------------------------------------------------------------
// 6. Comprehensive Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair as _};

    fn dt(year: i32, month: u32, day: u32, hour: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(year, month, day, hour, 0, 0).unwrap()
    }

    fn generate_ed25519_keypair() -> (Ed25519KeyPair, String) {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pub_b64 = base64::engine::general_purpose::STANDARD.encode(kp.public_key().as_ref());
        (kp, pub_b64)
    }

    fn sign_envelope(kp: &Ed25519KeyPair, pub_b64: &str, payload: &[u8]) -> SignatureEnvelope {
        let sig = kp.sign(payload);
        SignatureEnvelope {
            sha256_hex: sha256_hex(payload),
            ed25519_public_key: pub_b64.to_string(),
            ed25519_signature_base64: base64::engine::general_purpose::STANDARD.encode(sig.as_ref()),
            key_id: Some("release-key-2026".into()),
        }
    }

    fn find_install_id_in_bucket_range(version: &str, want_in_canary: bool) -> String {
        for i in 0..10_000 {
            let candidate = format!("install-{i}");
            let b = canary_bucket(&candidate, version);
            if (b < DEFAULT_CANARY_BPS) == want_in_canary {
                return candidate;
            }
        }
        panic!("could not find install id for want_in_canary={want_in_canary}");
    }

    #[test]
    fn canary_bucket_is_deterministic_uniform_and_version_salted() {
        let b1 = canary_bucket("device-alpha", "0.3.0");
        let b2 = canary_bucket("device-alpha", "0.3.0");
        assert_eq!(b1, b2);
        assert!(b1 < CANARY_BASIS_POINTS_SCALE);

        // Approximate 5% distribution across 2000 distinct installs.
        let mut in_canary = 0usize;
        for i in 0..2_000 {
            if canary_bucket(&format!("inst-{i}"), "0.3.0") < DEFAULT_CANARY_BPS {
                in_canary += 1;
            }
        }
        // Expected ~100 (5% of 2000); allow wide statistical band [55, 145].
        assert!(
            (55..=145).contains(&in_canary),
            "expected ~5% canary cohort, got {in_canary}/2000"
        );

        // Changing version rotates cohorts.
        let mut changed = 0usize;
        for i in 0..50 {
            if canary_bucket(&format!("inst-{i}"), "0.3.0")
                != canary_bucket(&format!("inst-{i}"), "0.3.1")
            {
                changed += 1;
            }
        }
        assert!(changed > 45, "expected version salt to rotate buckets");
    }

    #[test]
    fn canary_rollout_respects_5_percent_cohort_and_24h_cooldown() {
        let published_at = dt(2026, 12, 1, 0);
        let during_cooldown = dt(2026, 12, 1, 12);
        let after_cooldown = dt(2026, 12, 2, 1);

        let canary_id = find_install_id_in_bucket_range("0.3.0", true);
        let non_canary_id = find_install_id_in_bucket_range("0.3.0", false);

        // In 5% cohort during 24h cooldown -> Eligible.
        let canary_res = evaluate_release_rollout(&RolloutEvaluationRequest {
            install_id: canary_id,
            current_version: "0.2.45".into(),
            current_channel: ReleaseChannel::Stable,
            target_version: "0.3.0".into(),
            target_channel: ReleaseChannel::Stable,
            published_at,
            now: during_cooldown,
            last_updated_at: None,
            manual_check: false,
            urgent_security_fix: false,
            allow_downgrade_with_reset: false,
            org_policy: None,
        })
        .unwrap();
        assert!(canary_res.eligible);
        assert!(matches!(
            canary_res.outcome,
            RolloutDecision::Eligible {
                in_canary_cohort: true,
                ..
            }
        ));

        // Outside 5% cohort during 24h cooldown -> Deferred.
        let deferred_res = evaluate_release_rollout(&RolloutEvaluationRequest {
            install_id: non_canary_id.clone(),
            current_version: "0.2.45".into(),
            current_channel: ReleaseChannel::Stable,
            target_version: "0.3.0".into(),
            target_channel: ReleaseChannel::Stable,
            published_at,
            now: during_cooldown,
            last_updated_at: None,
            manual_check: false,
            urgent_security_fix: false,
            allow_downgrade_with_reset: false,
            org_policy: None,
        })
        .unwrap();
        assert!(!deferred_res.eligible);
        assert!(matches!(
            deferred_res.outcome,
            RolloutDecision::DeferredByCanaryCooldown { .. }
        ));

        // Same non-canary install after 24h cooldown -> Eligible.
        let ga_res = evaluate_release_rollout(&RolloutEvaluationRequest {
            install_id: non_canary_id,
            current_version: "0.2.45".into(),
            current_channel: ReleaseChannel::Stable,
            target_version: "0.3.0".into(),
            target_channel: ReleaseChannel::Stable,
            published_at,
            now: after_cooldown,
            last_updated_at: None,
            manual_check: false,
            urgent_security_fix: false,
            allow_downgrade_with_reset: false,
            org_policy: None,
        })
        .unwrap();
        assert!(ga_res.eligible);
    }

    #[test]
    fn beta_to_stable_downgrade_guard_blocks_unless_opted_in() {
        // Beta 0.3.0-beta.2 -> Stable 0.2.45 is a downgrade -> Blocked by default.
        let blocked = evaluate_release_rollout(&RolloutEvaluationRequest {
            install_id: "inst-1".into(),
            current_version: "0.3.0-beta.2".into(),
            current_channel: ReleaseChannel::Beta,
            target_version: "0.2.45".into(),
            target_channel: ReleaseChannel::Stable,
            published_at: dt(2026, 12, 1, 0),
            now: dt(2026, 12, 3, 0),
            last_updated_at: None,
            manual_check: true,
            urgent_security_fix: false,
            allow_downgrade_with_reset: false,
            org_policy: None,
        })
        .unwrap();
        assert!(!blocked.eligible);
        assert!(matches!(
            blocked.outcome,
            RolloutDecision::BlockedByDowngradeGuard { ref reset_warning }
            if reset_warning.contains("resetting")
        ));

        // Same transition with explicit opt-in -> Allowed with reset warning.
        let opted_in = evaluate_release_rollout(&RolloutEvaluationRequest {
            install_id: "inst-1".into(),
            current_version: "0.3.0-beta.2".into(),
            current_channel: ReleaseChannel::Beta,
            target_version: "0.2.45".into(),
            target_channel: ReleaseChannel::Stable,
            published_at: dt(2026, 12, 1, 0),
            now: dt(2026, 12, 3, 0),
            last_updated_at: None,
            manual_check: false,
            urgent_security_fix: false,
            allow_downgrade_with_reset: true,
            org_policy: None,
        })
        .unwrap();
        assert!(opted_in.eligible);
        assert!(matches!(
            opted_in.outcome,
            RolloutDecision::Eligible {
                downgrade_reset_warning: Some(_),
                ..
            }
        ));

        // Beta 0.3.0-beta.2 -> Stable 0.3.0 is a promotion (upgrade), NOT a downgrade.
        let promoted = evaluate_downgrade_guard(
            "0.3.0-beta.2",
            ReleaseChannel::Beta,
            "0.3.0",
            ReleaseChannel::Stable,
            false,
        )
        .unwrap();
        assert_eq!(promoted, DowngradeGuardDecision::NotADowngrade);
    }

    #[test]
    fn org_update_policy_enforces_pin_bounds_channels_and_freeze_windows() {
        let base_req = RolloutEvaluationRequest {
            install_id: "inst-org".into(),
            current_version: "0.2.45".into(),
            current_channel: ReleaseChannel::Stable,
            target_version: "0.3.0".into(),
            target_channel: ReleaseChannel::Stable,
            published_at: dt(2026, 12, 1, 0),
            now: dt(2026, 12, 3, 12),
            last_updated_at: None,
            manual_check: true,
            urgent_security_fix: false,
            allow_downgrade_with_reset: false,
            org_policy: None,
        };

        // Freeze window blocks.
        let mut frozen = base_req.clone();
        frozen.org_policy = Some(OrgUpdatePolicy {
            freeze_windows: vec![FreezeWindow {
                id: "q4-code-freeze".into(),
                start_at: dt(2026, 12, 3, 0),
                end_at: dt(2026, 12, 4, 0),
                reason: Some("Year-end production freeze".into()),
            }],
            ..OrgUpdatePolicy::default()
        });
        let res = evaluate_release_rollout(&frozen).unwrap();
        assert!(!res.eligible);
        assert!(matches!(
            res.outcome,
            RolloutDecision::BlockedByOrgPolicy { ref code, .. } if code == "freeze_window_active"
        ));

        // Pinned version blocks non-matching targets.
        let mut pinned = base_req.clone();
        pinned.org_policy = Some(OrgUpdatePolicy {
            pinned_version: Some("0.2.99".into()),
            ..OrgUpdatePolicy::default()
        });
        let res = evaluate_release_rollout(&pinned).unwrap();
        assert!(!res.eligible);
        assert!(matches!(
            res.outcome,
            RolloutDecision::BlockedByOrgPolicy { ref code, .. } if code == "version_pinned"
        ));

        // Max version blocks targets above ceiling.
        let mut max_capped = base_req.clone();
        max_capped.org_policy = Some(OrgUpdatePolicy {
            min_version: Some("0.2.40".into()),
            max_version: Some("0.2.50".into()),
            ..OrgUpdatePolicy::default()
        });
        let res = evaluate_release_rollout(&max_capped).unwrap();
        assert!(!res.eligible);
        assert!(matches!(
            res.outcome,
            RolloutDecision::BlockedByOrgPolicy { ref code, .. } if code == "above_max_version"
        ));

        // Channel allowlist blocks beta when only stable is allowed.
        let mut beta_disallowed = base_req;
        beta_disallowed.target_channel = ReleaseChannel::Beta;
        beta_disallowed.target_version = "0.3.0-beta.1".into();
        beta_disallowed.org_policy = Some(OrgUpdatePolicy {
            allowed_channels: vec![ReleaseChannel::Stable],
            ..OrgUpdatePolicy::default()
        });
        let res = evaluate_release_rollout(&beta_disallowed).unwrap();
        assert!(!res.eligible);
        assert!(matches!(
            res.outcome,
            RolloutDecision::BlockedByOrgPolicy { ref code, .. } if code == "channel_not_allowed"
        ));
    }

    #[test]
    fn remote_update_coordinator_two_phase_prepare_drain_and_apply_persists_state() {
        let (kp, pub_b64) = generate_ed25519_keypair();
        let payload = b"terminalx-0.3.0-release-bundle-payload".to_vec();
        let envelope = sign_envelope(&kp, &pub_b64, &payload);

        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("pending-restart.json");
        let mut coordinator = RemoteUpdateCoordinator::new(Some(state_path.clone()));
        let verifier = RingEd25519Verifier;

        // Tampered payload fails Phase 1.
        let mut bad_req = RemoteUpdatePrepareRequest {
            rollout: RolloutEvaluationRequest {
                install_id: "desktop-1".into(),
                current_version: "0.2.45".into(),
                current_channel: ReleaseChannel::Stable,
                target_version: "0.3.0".into(),
                target_channel: ReleaseChannel::Stable,
                published_at: dt(2026, 12, 1, 0),
                now: dt(2026, 12, 3, 0),
                last_updated_at: None,
                manual_check: true,
                urgent_security_fix: false,
                allow_downgrade_with_reset: false,
                org_policy: None,
            },
            requested_by_device: "iphone-16-pro".into(),
            payload_bytes: b"tampered-bytes".to_vec(),
            signature: envelope.clone(),
            trusted_public_keys: vec![pub_b64.clone()],
        };
        let rejected = coordinator.prepare(&bad_req, &verifier);
        assert!(matches!(rejected, RemoteUpdatePhase::Rejected { .. }));

        // Valid Phase 1 succeeds and emits prepare token.
        bad_req.payload_bytes = payload;
        let prepared = coordinator.prepare(&bad_req, &verifier);
        let token = match prepared {
            RemoteUpdatePhase::Prepared { token, .. } => token,
            other => panic!("expected Prepared, got {other:?}"),
        };

        // Phase 2 with mismatched token is rejected without mutating Prepared state.
        let wrong_token = coordinator.apply(&RemoteUpdateApplyRequest {
            token: "wrong-token".into(),
            active_turns: 0,
            now: dt(2026, 12, 3, 0),
            drain_timeout_seconds: 60,
            force_after_timeout: false,
        });
        assert!(matches!(wrong_token, RemoteUpdatePhase::Rejected { .. }));

        // Phase 2 while 2 agent turns are running enters Draining.
        let draining = coordinator.apply(&RemoteUpdateApplyRequest {
            token: token.clone(),
            active_turns: 2,
            now: dt(2026, 12, 3, 0),
            drain_timeout_seconds: 120,
            force_after_timeout: false,
        });
        assert!(matches!(
            draining,
            RemoteUpdatePhase::Draining {
                active_turns: 2,
                ..
            }
        ));
        assert!(!state_path.exists());

        // Phase 2 once active_turns == 0 persists restart state atomically and emits ReadyToApply.
        let ready = coordinator.apply(&RemoteUpdateApplyRequest {
            token: token.clone(),
            active_turns: 0,
            now: dt(2026, 12, 3, 0) + Duration::seconds(30),
            drain_timeout_seconds: 120,
            force_after_timeout: false,
        });
        match ready {
            RemoteUpdatePhase::ReadyToApply {
                target_version,
                persisted_state,
                ..
            } => {
                assert_eq!(target_version, "0.3.0");
                assert_eq!(persisted_state.token, token);
                assert_eq!(persisted_state.requested_by_device, "iphone-16-pro");
                assert!(!persisted_state.forced_after_drain_timeout);
            }
            other => panic!("expected ReadyToApply, got {other:?}"),
        }

        let on_disk: PersistedRestartState =
            serde_json::from_str(&fs::read_to_string(&state_path).unwrap()).unwrap();
        assert_eq!(on_disk.target_version, "0.3.0");
        assert_eq!(on_disk.token, token);
    }

    #[test]
    fn openssh_ed25519_public_key_parses_and_verifies() {
        let (kp, _) = generate_ed25519_keypair();
        let raw_pk = kp.public_key().as_ref();
        let mut blob = Vec::new();
        let key_type = b"ssh-ed25519";
        blob.extend_from_slice(&(key_type.len() as u32).to_be_bytes());
        blob.extend_from_slice(key_type);
        blob.extend_from_slice(&(raw_pk.len() as u32).to_be_bytes());
        blob.extend_from_slice(raw_pk);
        let ssh_line = format!(
            "ssh-ed25519 {} release@terminalx.ai",
            base64::engine::general_purpose::STANDARD.encode(&blob)
        );

        let payload = b"manifest-body";
        let env = sign_envelope(&kp, &ssh_line, payload);
        verify_signature_envelope(payload, &env, std::slice::from_ref(&ssh_line)).unwrap();
    }

    #[test]
    fn serve_manifest_validation_enforces_multi_arch_and_signatures() {
        let (kp, pub_b64) = generate_ed25519_keypair();
        let sig = base64::engine::general_purpose::STANDARD.encode(kp.sign(b"bin").as_ref());
        let digest = sha256_hex(b"bin");

        let valid_manifest = ServeReleaseManifest {
            schema_version: 1,
            version: "0.3.0".into(),
            channel: ReleaseChannel::Stable,
            published_at: dt(2026, 12, 1, 0),
            ed25519_public_key: pub_b64.clone(),
            artifacts: REQUIRED_SERVE_TARGETS
                .iter()
                .map(|target| ServeArtifactEntry {
                    target: (*target).into(),
                    url: format!("https://releases.terminalx.ai/v0.3.0/terminalx-serve-{target}.tar.gz"),
                    sha256_hex: digest.clone(),
                    ed25519_signature_base64: sig.clone(),
                    size_bytes: 12_345_678,
                })
                .collect(),
        };
        let report = validate_serve_manifest(&valid_manifest, REQUIRED_SERVE_TARGETS);
        assert!(report.valid, "unexpected errors: {:?}", report.errors);
        assert!(report.missing_targets.is_empty());

        // Dropping ARM64 Linux and using http:// fails validation.
        let mut broken = valid_manifest;
        broken.artifacts.retain(|a| a.target != "aarch64-unknown-linux-gnu");
        broken.artifacts[0].url = "http://insecure.example/bin.tar.gz".into();
        let report = validate_serve_manifest(&broken, REQUIRED_SERVE_TARGETS);
        assert!(!report.valid);
        assert_eq!(report.missing_targets, vec!["aarch64-unknown-linux-gnu"]);
        assert!(report.errors.iter().any(|e| e.contains("https://")));
    }

    #[test]
    fn session_repository_scope_validator_blocks_unsafe_schemes_traversal_and_refs() {
        let ok_https = validate_session_repository_scope(&SessionRepositoryScopeRequest {
            protocol: SESSION_REPOSITORY_PROTOCOL.into(),
            repository_url: "https://github.com/terminalx-ai/terminalx.git".into(),
            git_ref: "refs/heads/revamp/phase-4".into(),
            subpath: Some("packages/serve".into()),
            allowed_hosts: vec!["github.com".into()],
        });
        assert!(matches!(
            ok_https,
            SessionRepositoryScopeDecision::Allowed {
                ref scheme,
                ref host,
                ..
            } if scheme == "https" && host == "github.com"
        ));

        let ok_scp = validate_session_repository_scope(&SessionRepositoryScopeRequest {
            protocol: SESSION_REPOSITORY_PROTOCOL.into(),
            repository_url: "git@github.com:terminalx-ai/terminalx.git".into(),
            git_ref: "main".into(),
            subpath: None,
            allowed_hosts: vec!["github.com".into()],
        });
        assert!(matches!(ok_scp, SessionRepositoryScopeDecision::Allowed { .. }));

        // Reject http://, file://, ext::, traversal subpath, and bad refs.
        let cases = [
            ("http://github.com/org/repo.git", "main", None),
            ("file:///etc/passwd", "main", None),
            ("ext::sh -c id", "main", None),
            ("https://github.com/org/../../etc", "main", None),
            ("https://github.com/org/repo.git", "--upload-pack=evil", None),
            ("https://github.com/org/repo.git", "main..HEAD", None),
            ("https://github.com/org/repo.git", "FETCH_HEAD", None),
            ("https://github.com/org/repo.git", "main", Some("../secrets")),
            ("https://github.com/org/repo.git", "main", Some("/abs/path")),
        ];
        for (url, git_ref, subpath) in cases {
            let decision = validate_session_repository_scope(&SessionRepositoryScopeRequest {
                protocol: SESSION_REPOSITORY_PROTOCOL.into(),
                repository_url: url.into(),
                git_ref: git_ref.into(),
                subpath: subpath.map(str::to_string),
                allowed_hosts: vec![],
            });
            assert!(
                matches!(decision, SessionRepositoryScopeDecision::Denied { .. }),
                "expected denial for url={url} ref={git_ref} subpath={subpath:?}, got {decision:?}"
            );
        }
    }

    #[test]
    fn proc_stat_parser_handles_comm_with_spaces_and_nested_parentheses() {
        // Real Linux /proc/<pid>/stat line shape with 22+ fields and nasty comm!
        // Fields after `)`:
        // 3:S 4:1 5:4242 6:4242 7:0 8:-1 9:4194304 10:100 11:0 12:0 13:0
        // 14:12 15:3 16:0 17:0 18:20 19:0 20:4 21:0 22:987654321 23:102400
        let raw = "4242 (agent (worker) v2 ) S 1 4242 4242 0 -1 4194304 100 0 0 0 12 3 0 0 20 0 4 0 987654321 102400 256";
        let stat = parse_proc_stat(raw).unwrap();
        assert_eq!(stat.pid, 4242);
        assert_eq!(stat.comm, "agent (worker) v2 ");
        assert_eq!(stat.state, 'S');
        assert_eq!(stat.ppid, 1);
        assert_eq!(stat.starttime_ticks, 987_654_321);
    }

    #[test]
    fn orphan_reaper_never_matches_recycled_pid_or_rebooted_host() {
        let dir = tempfile::tempdir().unwrap();
        let boot_dir = dir.path().join("sys/kernel/random");
        fs::create_dir_all(&boot_dir).unwrap();
        fs::write(
            boot_dir.join("boot_id"),
            "550e8400-e29b-41d4-a716-446655440000\n",
        )
        .unwrap();

        let proc_pid = dir.path().join("4242");
        fs::create_dir_all(&proc_pid).unwrap();
        fs::write(
            proc_pid.join("stat"),
            "4242 (claude (mcp) child) S 1 4242 4242 0 -1 4194304 10 0 0 0 1 1 0 0 20 0 1 0 555123 1024",
        )
        .unwrap();

        let live = read_process_identity_from_proc(dir.path(), 4242)
            .unwrap()
            .unwrap();
        assert_eq!(live.pid, 4242);
        assert_eq!(live.boot_id, "550e8400-e29b-41d4-a716-446655440000");
        assert_eq!(live.starttime_ticks, 555_123);

        // Exact match -> Reap.
        assert!(matches!(
            evaluate_orphan_reap(&live, Some(&live)),
            OrphanReapDecision::Reap { pid: 4242, .. }
        ));

        // Different starttime (PID recycled after exit) -> SkipStarttimeMismatch.
        let mut stale_starttime = live.clone();
        stale_starttime.starttime_ticks = 111_000;
        assert!(matches!(
            evaluate_orphan_reap(&stale_starttime, Some(&live)),
            OrphanReapDecision::SkipStarttimeMismatch { pid: 4242, .. }
        ));

        // Different boot_id (host rebooted) -> SkipBootIdMismatch.
        let mut stale_boot = live.clone();
        stale_boot.boot_id = "00000000-0000-4000-8000-000000000000".into();
        assert!(matches!(
            evaluate_orphan_reap(&stale_boot, Some(&live)),
            OrphanReapDecision::SkipBootIdMismatch { pid: 4242, .. }
        ));

        // Process gone -> SkipNotRunning.
        assert!(matches!(
            evaluate_orphan_reap(&live, None),
            OrphanReapDecision::SkipNotRunning { pid: 4242 }
        ));
    }

    #[test]
    fn child_telemetry_aggregator_tracks_peaks_and_alerts() {
        let mut agg = ChildTelemetryAggregator::new(ChildResourceThresholds {
            max_cpu_percent: 150.0,
            max_rss_bytes: 500 * 1024 * 1024,
            history_limit_per_child: 3,
        });

        let a1 = agg.record(ChildResourceSample {
            pid: 100,
            label: "codex-worker".into(),
            cpu_percent: 40.0,
            rss_bytes: 200 * 1024 * 1024,
            sampled_at: dt(2026, 12, 3, 1),
        });
        assert!(a1.is_empty());

        let a2 = agg.record(ChildResourceSample {
            pid: 100,
            label: "codex-worker".into(),
            cpu_percent: 180.0,
            rss_bytes: 600 * 1024 * 1024,
            sampled_at: dt(2026, 12, 3, 2),
        });
        assert_eq!(a2.len(), 2);

        let summary = agg.summary();
        assert_eq!(summary.active_children, 1);
        assert_eq!(summary.total_rss_bytes, 600 * 1024 * 1024);
        assert_eq!(summary.children[0].peak_cpu_percent, 180.0);
        assert!((summary.children[0].avg_cpu_percent - 110.0).abs() < 0.01);
        assert_eq!(summary.alerts.len(), 2);

        assert!(agg.remove_child(100));
        assert_eq!(agg.summary().active_children, 0);
    }

    #[test]
    fn ui_hang_watchdog_handles_stall_cooldown_sleep_grace_and_ring_buffer() {
        let mut wd = UiHangWatchdogTracker::new(1_000, 5_000, 10_000, 2);

        assert_eq!(wd.poll(1_000, 1_000), HangPollOutcome::Healthy);
        assert_eq!(wd.poll(2_000, 1_000), HangPollOutcome::Healthy);
        assert_eq!(wd.poll(4_000, 1_000), HangPollOutcome::Healthy);

        // Stall reaches 5s -> HangDetected.
        assert!(matches!(
            wd.poll(6_000, 1_000),
            HangPollOutcome::HangDetected {
                event: UiHangEvent {
                    stall_duration_ms: 5_000,
                    ..
                }
            }
        ));
        // Repeated poll for same stall is suppressed.
        assert!(matches!(
            wd.poll(7_000, 1_000),
            HangPollOutcome::CooldownSuppressed { .. }
        ));

        // System sleep jump (> 3 * poll_period_ms) triggers SystemWakeGrace, not false hang.
        assert_eq!(wd.poll(25_000, 7_000), HangPollOutcome::SystemWakeGrace);

        // Heartbeat resumes, then two more stalls fill & bound the ring buffer at max_events=2.
        assert_eq!(wd.poll(26_000, 26_000), HangPollOutcome::Healthy);
        assert_eq!(wd.poll(28_000, 26_000), HangPollOutcome::Healthy);
        assert!(matches!(
            wd.poll(31_000, 26_000),
            HangPollOutcome::HangDetected { .. }
        ));
        for t in (32_000..=42_000).step_by(2_000) {
            assert_eq!(wd.poll(t, t), HangPollOutcome::Healthy);
        }
        assert_eq!(wd.poll(44_000, 42_000), HangPollOutcome::Healthy);
        assert!(matches!(
            wd.poll(47_000, 42_000),
            HangPollOutcome::HangDetected { .. }
        ));

        let events = wd.events();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].detected_at_ms, 31_000);
        assert_eq!(events[1].detected_at_ms, 47_000);
    }
}
