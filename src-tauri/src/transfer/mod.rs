//! Bidirectional project and workspace transfer engine (`Local <-> Paired Machine / SSH / Tailscale / Cloud / Dynamic Adapter`).
//!
//! Uses non-interactive Git bundles with synthetic working-tree snapshot commits
//! (or secret-filtered `.tar.gz` archives for non-Git / 0-commit folders),
//! SHA-256 integrity verification, and atomic rollback on failure.

pub mod fingerprint;
pub mod git_bundle;
pub mod rpc;
pub mod session_artifacts;
#[cfg(feature = "desktop")]
pub mod commands;

pub use fingerprint::{
    compute_working_tree_fingerprint, verify_target_not_clobbered, AntiClobberConflict,
    WorkingTreeFingerprint,
};
pub use session_artifacts::{
    collect_session_artifacts, discover_session_artifact_sources,
    restore_session_artifacts_archive, scrub_transcript_secrets, write_session_artifacts_archive,
    SessionArtifactEntry, SessionArtifactKind, SessionArtifactPackage, SessionArtifactSources,
    SessionArtifactsManifest,
};

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, ensure, Result};
use serde::{Deserialize, Serialize};

/// Hard transfer size cap (50 MiB) enforced on both pack and apply.
pub const MAX_TRANSFER_BUNDLE_BYTES: usize = 50 * 1024 * 1024;
/// Default chunk size (256 KiB raw -> ~349 KiB base64, well below the 1 MiB RPC frame cap).
pub const DEFAULT_TRANSFER_CHUNK_BYTES: usize = 256 * 1024;
/// Maximum single chunk read size accepted by `transfer.readChunk`.
pub const MAX_TRANSFER_CHUNK_BYTES: usize = 512 * 1024;
/// Idle TTL for in-flight pack and apply transfer slots.
pub const TRANSFER_SLOT_TTL: Duration = Duration::from_secs(5 * 60);
/// Workspace RPC capability advertised by runtimes that support bidirectional transfers.
pub const TRANSFER_CAPABILITY: &str = "transfer/1";

/// Format of the transferred workspace payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferKind {
    GitBundle,
    FolderArchive,
}

/// Metadata returned by `transfer.pack` and `transfer_pack_local`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferPackResult {
    pub transfer_id: String,
    pub kind: TransferKind,
    pub project_name: String,
    pub branch: Option<String>,
    pub tip: Option<String>,
    pub snapshot: Option<String>,
    pub remote_url: Option<String>,
    pub has_uncommitted: bool,
    pub total_bytes: u64,
    pub sha256: String,
    pub chunk_size: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tree_fingerprint: Option<WorkingTreeFingerprint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_artifacts: Option<SessionArtifactsManifest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_artifacts_archive_b64: Option<String>,
}

/// One base64-encoded chunk returned by `transfer.readChunk` and `transfer_read_local_chunk`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferChunk {
    pub data_b64: String,
    pub offset: u64,
    pub eof: bool,
}

/// Request payload shared by `transfer.beginApply` and `transfer_begin_apply_local`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginApplyRequest {
    pub transfer_id: String,
    pub kind: TransferKind,
    pub project_name: String,
    #[serde(default)]
    pub destination_parent: Option<String>,
    #[serde(default)]
    pub target_project_id: Option<String>,
    #[serde(default)]
    pub target_project_path: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub tip: Option<String>,
    #[serde(default)]
    pub snapshot: Option<String>,
    #[serde(default)]
    pub remote_url: Option<String>,
    pub total_bytes: u64,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tree_fingerprint: Option<WorkingTreeFingerprint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_target_fingerprint: Option<String>,
    #[serde(default)]
    pub force_overwrite: bool,
    #[serde(default)]
    pub include_session_artifacts: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_artifacts: Option<SessionArtifactsManifest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_artifacts_archive_b64: Option<String>,
}

/// Response returned by `transfer.beginApply` and `transfer_begin_apply_local`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginApplyResponse {
    pub accepted: bool,
}

/// Response returned by `transfer.writeChunk` and `transfer_write_local_chunk`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteChunkResponse {
    pub received_bytes: u64,
}

/// Response returned by `transfer.cancel` and `transfer_cancel_local`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelTransferResponse {
    pub ok: bool,
}

/// Result returned by `transfer_commit_apply_local`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferCommitLocalResult {
    pub project_path: String,
    pub project_name: String,
    pub worktree_path: String,
    pub branch: Option<String>,
}

/// Sanitize a project name into a single safe directory name without traversal,
/// control characters, reserved `.git`, or platform device names.
pub fn sanitize_project_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "Project name cannot be empty.");
    ensure!(
        !trimmed.chars().any(char::is_control),
        "Project name cannot contain control characters."
    );
    let cleaned: String = trimmed
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            other => other,
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').trim_end_matches(' ').trim_matches('-');
    let truncated: String = cleaned.chars().take(128).collect();
    let truncated = truncated.trim().trim_matches('.').trim_end_matches(' ').to_string();
    ensure!(
        !truncated.is_empty() && truncated != "." && truncated != "..",
        "Project name is not a valid folder name."
    );
    let folded = crate::mirror_rules::fold(&truncated);
    if folded == ".git" || folded == "git" && truncated.starts_with('.') {
        bail!("Project name cannot be a reserved Git directory name.");
    }
    let device = folded
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let numbered_device = device
        .strip_prefix("COM")
        .or_else(|| device.strip_prefix("LPT"))
        .is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"));
    ensure!(
        !matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL") && !numbered_device,
        "Project name uses a reserved device name."
    );
    Ok(truncated)
}

/// Validate a transfer identifier used to key in-flight slots and temporary Git refs.
pub fn validate_transfer_id(id: &str) -> Result<()> {
    ensure!(
        !id.is_empty()
            && id.len() <= 128
            && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
        "Invalid transferId."
    );
    Ok(())
}

/// Validate and normalize a lowercase 64-character SHA-256 hex digest.
pub fn normalize_sha256(raw: &str) -> Result<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    ensure!(
        trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid SHA-256 digest."
    );
    Ok(trimmed)
}

/// Default local parent folder (`~/code` if present, else `~/Projects` if present, else `~/code`).
pub fn default_local_destination_parent() -> Result<PathBuf> {
    let home = dirs::home_dir().ok_or_else(|| anyhow::anyhow!("Could not resolve home directory."))?;
    Ok(default_destination_parent_for_home(&home, true))
}

/// Default destination parent folder under `home`.
/// When `prefer_code` is true (local desktop), prefers `~/code` then `~/Projects`;
/// when false (remote machine), prefers `~/projects` then `~/code` then `~/Projects`.
pub fn default_destination_parent_for_home(home: &Path, prefer_code: bool) -> PathBuf {
    let candidates: [&str; 3] = if prefer_code {
        ["code", "Projects", "projects"]
    } else {
        ["projects", "code", "Projects"]
    };
    for name in candidates {
        let candidate = home.join(name);
        if candidate.is_dir() {
            return candidate;
        }
    }
    home.join(candidates[0])
}
