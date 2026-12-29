//! 1-Click Live Cross-Device Session Handoff Engine.
//!
//! Orchestrates seamless live session migration (`Local <-> Paired Machine <-> Cloud VM`)
//! reusing [`crate::transfer`] primitives:
//! - **Source-tab fencing** ([`SessionFenceRegistry`]): atomically fences the source
//!   `(session_id, tab_id)` to prevent concurrent duplicate edits during and after handoff,
//!   rolling back cleanly on abort or anti-clobber conflict.
//! - **Fingerprinted workspace + scrubbed session artifacts transfer**: computes the
//!   source [`WorkingTreeFingerprint`], packs a git bundle (with synthetic uncommitted
//!   snapshot) or folder archive, collects and secret-scrubs session transcripts &
//!   checkpoints, enforces fail-closed [`AntiClobberConflict`] verification (requiring
//!   matching `expected_target_fingerprint` even with `force_overwrite: true`), and
//!   restores everything safely on the destination.
//! - **Automatic destination continuation**: creates and launches the continued live
//!   session on the destination host with optional provider/model/effort switching
//!   (`target_agent`, `target_model`, `target_effort`) and `Focused` or `Full` context.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::transfer::git_bundle::{
    apply_workspace, pack_workspace, ApplyWorkspaceOptions, ApplyWorkspaceResult,
};
use crate::transfer::session_artifacts::{
    restore_session_artifacts_archive_checked, validate_session_artifacts_archive,
};
use crate::transfer::{
    collect_session_artifacts, compute_working_tree_fingerprint,
    discover_session_artifact_sources, verify_target_not_clobbered,
    write_session_artifacts_archive, AntiClobberConflict, SessionArtifactSources,
    SessionArtifactsManifest, TransferKind, WorkingTreeFingerprint,
};
use sha2::{Digest, Sha256};

fn default_true() -> bool {
    true
}

/// Depth of session context included in the continuation prompt on the destination device.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HandoffContextMode {
    #[default]
    Focused,
    Full,
}

/// Terminal outcome of a live cross-device handoff invocation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HandoffStatus {
    Completed,
    Conflict,
    Failed,
}

/// Lifecycle state of a source-tab fence entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FenceState {
    InProgress,
    HandedOff,
    /// Destination launch outcome was ambiguous after workspace transfer succeeded;
    /// retain the fence until operator or destination status resolves ownership.
    Indeterminate,
}

/// Active fence protecting a source `(session_id, tab_id)` from concurrent edits.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFence {
    pub session_id: String,
    pub tab_id: String,
    pub handoff_id: String,
    pub target_token: String,
    pub fenced_at_ms: u64,
    pub state: FenceState,
}

/// Error returned when a write or duplicate handoff targets an already-fenced source tab.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{} [{handoff_id}]", fence_words(.state))]
pub struct SessionAlreadyFenced {
    pub handoff_id: String,
    pub target_token: String,
    pub state: FenceState,
}

/// Why a chat that was moved takes no message. The way out needs the handoff's id, which follows
/// these words in brackets.
fn fence_words(state: &FenceState) -> &'static str {
    match state {
        FenceState::HandedOff => "This chat was continued on another device. Go on there, or unlock it here with Continue on another device.",
        FenceState::InProgress => "This chat is being moved to another device, or its move stopped half way. Unlock it here with Continue on another device.",
        FenceState::Indeterminate => "This chat may already run on another device, which did not say so. Look there first, or unlock it here with Continue on another device.",
    }
}

/// Thread-safe registry fencing source `(session_id, tab_id)` pairs during and after handoff,
/// with optional atomic disk persistence so fences survive runtime restarts.
#[derive(Default, Debug)]
pub struct SessionFenceRegistry {
    fences: Mutex<HashMap<(String, String), SessionFence>>,
    storage_path: Option<PathBuf>,
    /// The file is behind `fences`, because it could not be written. Tried again with the next message.
    unsaved: AtomicBool,
    load_error: Option<String>,
}

impl SessionFenceRegistry {
    /// In-memory fence registry (for isolated unit tests).
    pub fn new() -> Self {
        Self::default()
    }

    /// Persistent fence registry backed by `$TERMINALX_HOME/handoff-fences.json`,
    /// restoring any persisted `InProgress`, `HandedOff`, or `Indeterminate` fences
    /// before admitting sends after a runtime restart.
    pub fn open_default() -> Self {
        match crate::store::root() {
            Ok(home) => Self::open_at(home.join("handoff-fences.json")),
            Err(err) => Self {
                fences: Mutex::new(HashMap::new()),
                storage_path: None,
                unsaved: AtomicBool::new(false),
                load_error: Some(format!("failed to resolve handoff fence store root: {err:#}")),
            },
        }
    }

    /// Persistent fence registry backed by an explicit file path.
    /// Fails closed if an existing fence registry file cannot be read or parsed.
    pub fn open_at(path: PathBuf) -> Self {
        if !path.exists() {
            return Self {
                fences: Mutex::new(HashMap::new()),
                storage_path: Some(path),
                unsaved: AtomicBool::new(false),
                load_error: None,
            };
        }
        match crate::store::read_json::<Vec<SessionFence>>(&path) {
            Ok(Some(initial)) => {
                let mut map = HashMap::with_capacity(initial.len());
                for fence in initial {
                    map.insert((fence.session_id.clone(), fence.tab_id.clone()), fence);
                }
                Self {
                    fences: Mutex::new(map),
                    storage_path: Some(path),
                    unsaved: AtomicBool::new(false),
                    load_error: None,
                }
            }
            Ok(None) => Self {
                fences: Mutex::new(HashMap::new()),
                storage_path: Some(path),
                unsaved: AtomicBool::new(false),
                load_error: Some(
                    "handoff fence registry file is empty or truncated (failing closed to prevent duplicate edits)"
                        .to_string(),
                ),
            },
            Err(err) => Self {
                fences: Mutex::new(HashMap::new()),
                storage_path: Some(path),
                unsaved: AtomicBool::new(false),
                load_error: Some(format!(
                    "handoff fence registry could not be restored (failing closed to prevent duplicate edits): {err:#}"
                )),
            },
        }
    }

    fn check_healthy(&self) -> Result<()> {
        if let Some(ref err) = self.load_error {
            anyhow::bail!("{err}");
        }
        Ok(())
    }

    fn persist_locked(&self, guard: &HashMap<(String, String), SessionFence>) -> Result<()> {
        let Some(ref path) = self.storage_path else {
            return Ok(());
        };
        let mut list: Vec<&SessionFence> = guard.values().collect();
        list.sort_by(|a, b| {
            a.session_id
                .cmp(&b.session_id)
                .then_with(|| a.tab_id.cmp(&b.tab_id))
        });
        let saved = crate::store::write_json(path, &list);
        self.unsaved.store(saved.is_err(), Ordering::SeqCst);
        saved
    }

    /// The lock changed, but not on disk: after a restart the chat would be locked as before. The
    /// change holds here, and is written again with the next message to any chat.
    fn persist_or_retry_later(&self, guard: &HashMap<(String, String), SessionFence>) {
        if let Err(err) = self.persist_locked(guard) {
            log::warn!("save the locks of moved chats: {err:#}");
        }
    }

    /// Atomically fence `(session_id, tab_id)` for `handoff_id`, failing closed if already fenced.
    pub fn try_fence(
        &self,
        session_id: &str,
        tab_id: &str,
        handoff_id: &str,
        target_token: &str,
        now_ms: u64,
    ) -> Result<SessionFence> {
        self.check_healthy()?;
        let key = (session_id.to_string(), tab_id.to_string());
        let mut guard = self.fences.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get(&key) {
            return Err(SessionAlreadyFenced {
                handoff_id: existing.handoff_id.clone(),
                target_token: existing.target_token.clone(),
                state: existing.state,
            }
            .into());
        }
        let fence = SessionFence {
            session_id: session_id.to_string(),
            tab_id: tab_id.to_string(),
            handoff_id: handoff_id.to_string(),
            target_token: target_token.to_string(),
            fenced_at_ms: now_ms,
            state: FenceState::InProgress,
        };
        guard.insert(key.clone(), fence.clone());
        if let Err(err) = self.persist_locked(&guard) {
            guard.remove(&key);
            return Err(err);
        }
        Ok(fence)
    }

    /// Transition an active `InProgress` fence to `HandedOff` once destination launch succeeds.
    pub fn mark_handed_off(&self, session_id: &str, tab_id: &str, handoff_id: &str) -> Result<()> {
        let key = (session_id.to_string(), tab_id.to_string());
        let mut guard = self.fences.lock().unwrap_or_else(|e| e.into_inner());
        let prev_state = {
            let fence = guard
                .get_mut(&key)
                .ok_or_else(|| anyhow::anyhow!("no active fence for handoff '{handoff_id}'"))?;
            ensure!(
                fence.handoff_id == handoff_id,
                "fence ownership mismatch for handoff '{handoff_id}'"
            );
            let prev = fence.state;
            fence.state = FenceState::HandedOff;
            prev
        };
        if let Err(err) = self.persist_locked(&guard) {
            if let Some(fence) = guard.get_mut(&key) {
                fence.state = prev_state;
            }
            return Err(err);
        }
        Ok(())
    }

    /// Transition an active fence to `Indeterminate` when destination launch outcome is ambiguous.
    pub fn mark_indeterminate(&self, session_id: &str, tab_id: &str, handoff_id: &str) {
        let key = (session_id.to_string(), tab_id.to_string());
        let mut guard = self.fences.lock().unwrap_or_else(|e| e.into_inner());
        let changed = if let Some(fence) = guard.get_mut(&key) {
            if fence.handoff_id == handoff_id {
                fence.state = FenceState::Indeterminate;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.persist_or_retry_later(&guard);
        }
    }

    /// Roll back and release a fence if it still belongs to `handoff_id`.
    pub fn unfence(&self, session_id: &str, tab_id: &str, handoff_id: &str) -> bool {
        let key = (session_id.to_string(), tab_id.to_string());
        let mut guard = self.fences.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .get(&key)
            .is_some_and(|existing| existing.handoff_id == handoff_id)
        {
            guard.remove(&key);
            self.persist_or_retry_later(&guard);
            return true;
        }
        false
    }

    /// Whether `(session_id, tab_id)` is currently fenced.
    pub fn is_fenced(&self, session_id: &str, tab_id: &str) -> bool {
        let key = (session_id.to_string(), tab_id.to_string());
        self.fences
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(&key)
    }

    /// Guard helper that blocks new prompts or edits on a fenced source tab (or corrupted fence store).
    pub fn ensure_writable(&self, session_id: &str, tab_id: &str) -> Result<()> {
        self.check_healthy()?;
        let key = (session_id.to_string(), tab_id.to_string());
        let guard = self.fences.lock().unwrap_or_else(|e| e.into_inner());
        if self.unsaved.load(Ordering::SeqCst) {
            self.persist_or_retry_later(&guard);
        }
        if let Some(existing) = guard.get(&key) {
            return Err(SessionAlreadyFenced {
                handoff_id: existing.handoff_id.clone(),
                target_token: existing.target_token.clone(),
                state: existing.state,
            }
            .into());
        }
        Ok(())
    }

    /// Retrieve a copy of the fence entry for `(session_id, tab_id)`, if present.
    pub fn get_fence(&self, session_id: &str, tab_id: &str) -> Option<SessionFence> {
        let key = (session_id.to_string(), tab_id.to_string());
        self.fences
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
    }
}

/// Optional explicit artifact file paths supplied to a handoff request.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffArtifactPaths {
    #[serde(default)]
    pub claude_transcripts: Vec<PathBuf>,
    #[serde(default)]
    pub codex_rollouts: Vec<PathBuf>,
    #[serde(default)]
    pub hidden_checkpoints: Vec<PathBuf>,
}

/// Wire request for 1-click live cross-device session handoff (ready for `commands.rs`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceHandoffRequest {
    pub source_session_id: String,
    pub source_tab_id: String,
    pub source_cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    /// Destination selector (`auto`, `local`, `machine:<id>`, `ssh:<host>`, `cloud:<org>:<ws>`).
    pub target_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_project_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_target_fingerprint: Option<String>,
    #[serde(default)]
    pub force_overwrite: bool,
    #[serde(default = "default_true")]
    pub include_session_artifacts: bool,
    #[serde(default)]
    pub context_mode: HandoffContextMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explicit_artifact_sources: Option<HandoffArtifactPaths>,
}

/// Wire response returned by [`SessionHandoffEngine::execute`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceHandoffResult {
    pub handoff_id: String,
    pub status: HandoffStatus,
    pub resolved_target_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_host_id: Option<String>,
    pub source_fenced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_project_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_fingerprint: Option<WorkingTreeFingerprint>,
    pub restored_artifact_count: usize,
    pub scrubbed_secret_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_effort: Option<String>,
    pub context_mode: HandoffContextMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict: Option<AntiClobberConflict>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Destination metadata resolved before fencing and transfer begin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedHandoffTarget {
    pub target_token: String,
    pub host_id: String,
    pub destination_parent: PathBuf,
    pub existing_target_path: Option<PathBuf>,
}

/// Packed workspace bundle + optional scrubbed session artifacts archive handed to the driver.
#[derive(Clone, Debug)]
pub struct HandoffTransferPayload {
    pub handoff_id: String,
    pub target: ResolvedHandoffTarget,
    pub kind: TransferKind,
    pub project_name: String,
    pub bundle_path: PathBuf,
    pub total_bytes: u64,
    pub sha256: String,
    pub branch: Option<String>,
    pub tip: Option<String>,
    pub snapshot: Option<String>,
    pub remote_url: Option<String>,
    pub has_uncommitted: bool,
    pub source_fingerprint: WorkingTreeFingerprint,
    pub expected_target_fingerprint: Option<String>,
    pub force_overwrite: bool,
    pub artifacts_manifest: Option<SessionArtifactsManifest>,
    pub artifacts_archive_path: Option<PathBuf>,
    pub artifacts_archive_sha256: Option<String>,
}

/// Outcome returned after applying workspace bundle + optional session artifacts on destination.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HandoffApplyOutcome {
    pub project_path: String,
    pub project_name: String,
    pub worktree_path: String,
    pub branch: Option<String>,
    pub restored_artifact_paths: Vec<PathBuf>,
    pub restored_artifact_count: usize,
    pub total_scrubbed_secrets: usize,
}

/// Request to create and start the continued live session on the destination host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DestinationSessionLaunchRequest {
    pub handoff_id: String,
    pub target_token: String,
    pub host_id: String,
    pub project_path: String,
    pub worktree_path: String,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub context_mode: HandoffContextMode,
    pub continuation_prompt: String,
}

/// Identifiers of the newly created continued session on the destination host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DestinationSessionLaunchResult {
    pub session_id: String,
    pub tab_id: String,
}

/// Driver bridging [`SessionHandoffEngine`] to live or simulated destination hosts.
pub trait HandoffDestinationDriver: Send + Sync {
    /// Resolve `"auto"` or explicit `target_token` to a concrete destination host.
    fn resolve_target(
        &self,
        target_token: &str,
        required_agent: Option<&str>,
        destination_parent_override: Option<&str>,
        target_project_path_override: Option<&str>,
    ) -> Result<ResolvedHandoffTarget>;

    /// Stop any in-flight turn on the source tab so packing sees a quiescent working tree.
    fn stop_source_turn(&self, session_id: &str, tab_id: &str) -> Result<()>;

    /// Verify anti-clobber preconditions, apply workspace bundle/archive, and restore
    /// scrubbed session artifacts on the destination host.
    fn apply_workspace_and_artifacts(
        &self,
        payload: &HandoffTransferPayload,
    ) -> Result<HandoffApplyOutcome>;

    /// Create the destination session/tab with the effective `(agent, model, effort)`
    /// and dispatch `continuation_prompt`.
    fn launch_destination_session(
        &self,
        req: &DestinationSessionLaunchRequest,
    ) -> Result<DestinationSessionLaunchResult>;
}

/// Apply a packed [`HandoffTransferPayload`] onto a destination filesystem path with
/// fail-closed anti-clobber verification and safe session-artifact restoration.
///
/// Restores session artifacts into `artifacts_restore_root` (when provided) or a sibling
/// `.terminalx-handoff/<handoff_id>` folder outside the repository working tree so the
/// transferred git working tree remains clean and faithful to the source.
pub fn apply_transfer_payload_to_path(
    payload: &HandoffTransferPayload,
    artifacts_restore_root: Option<&Path>,
) -> Result<HandoffApplyOutcome> {
    if let Some(existing_target) = payload.target.existing_target_path.as_deref() {
        if existing_target.exists() {
            verify_target_not_clobbered(
                existing_target,
                payload.expected_target_fingerprint.as_deref(),
                payload.force_overwrite,
            )?;
        }
    }

    // Validate session artifact archive digest and manifest BEFORE mutating the destination workspace.
    if let Some(archive_path) = payload.artifacts_archive_path.as_deref() {
        let expected_digest = payload
            .artifacts_archive_sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow::anyhow!("session artifacts archive requires a SHA-256 digest"))?;
        let bytes = std::fs::read(archive_path).with_context(|| {
            format!(
                "read session artifacts archive at {}",
                archive_path.display()
            )
        })?;
        let actual_digest = format!("{:x}", Sha256::digest(&bytes));
        ensure!(
            actual_digest == expected_digest,
            "session artifacts archive SHA-256 mismatch"
        );
        validate_session_artifacts_archive(archive_path, payload.artifacts_manifest.as_ref())?;
    }

    let apply_opts = ApplyWorkspaceOptions {
        transfer_id: payload.handoff_id.clone(),
        kind: payload.kind,
        project_name: payload.project_name.clone(),
        destination_parent: payload.target.destination_parent.clone(),
        target_project_path: payload.target.existing_target_path.clone(),
        branch: payload.branch.clone(),
        tip: payload.tip.clone(),
        snapshot: payload.snapshot.clone(),
        remote_url: payload.remote_url.clone(),
        expected_sha256: payload.sha256.clone(),
        create_worktree: false,
        expected_target_fingerprint: payload.expected_target_fingerprint.clone(),
        force_overwrite: payload.force_overwrite,
    };

    let applied: ApplyWorkspaceResult = apply_workspace(&payload.bundle_path, &apply_opts)?;

    let mut restored_paths = Vec::new();
    let mut extra_scrubbed = 0usize;
    if let Some(archive_path) = payload.artifacts_archive_path.as_deref() {
        let restore_dir = match artifacts_restore_root {
            Some(dir) => dir.to_path_buf(),
            None => payload
                .target
                .destination_parent
                .join(".terminalx-handoff")
                .join(&payload.handoff_id),
        };
        let report = restore_session_artifacts_archive_checked(
            archive_path,
            &restore_dir,
            payload.artifacts_manifest.as_ref(),
        )?;
        restored_paths = report.restored_paths;
        extra_scrubbed = report.total_scrubbed_secrets;
    }

    let manifest_scrubbed: usize = payload
        .artifacts_manifest
        .as_ref()
        .map(|m| m.entries.iter().map(|e| e.scrubbed_secret_count).sum())
        .unwrap_or(0);

    Ok(HandoffApplyOutcome {
        project_path: applied.project_path,
        project_name: applied.project_name,
        worktree_path: applied.worktree_path,
        branch: applied.branch,
        restored_artifact_count: restored_paths.len(),
        restored_artifact_paths: restored_paths,
        total_scrubbed_secrets: manifest_scrubbed.saturating_add(extra_scrubbed),
    })
}

/// Build the continuation prompt dispatched to the newly launched destination session.
pub fn build_continuation_prompt(
    request: &DeviceHandoffRequest,
    source_fp: &WorkingTreeFingerprint,
    apply_outcome: &HandoffApplyOutcome,
    effective_agent: Option<&str>,
    effective_model: Option<&str>,
    effective_effort: Option<&str>,
) -> String {
    let mut lines = Vec::new();
    lines.push(format!(
        "Live session handoff ({:?} context) into workspace `{}`.",
        request.context_mode, apply_outcome.worktree_path
    ));
    if let Some(ref branch) = apply_outcome.branch.as_deref().or(source_fp.branch.as_deref()) {
        lines.push(format!("Branch: {branch}"));
    }
    if source_fp.dirty {
        lines.push(format!(
            "Uncommitted working-tree state transferred ({} tracked dirty, {} untracked).",
            source_fp.tracked_dirty_count, source_fp.untracked_count
        ));
    }
    if let Some(agent) = effective_agent {
        let model_part = effective_model.unwrap_or("default");
        let effort_part = effective_effort.unwrap_or("default");
        lines.push(format!(
            "Active runtime configuration: agent={agent}, model={model_part}, effort={effort_part}."
        ));
    }
    if let Some(summary) = request
        .continuation_summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let (scrubbed_summary, _) =
            crate::transfer::session_artifacts::scrub_transcript_secrets(summary);
        lines.push(String::new());
        lines.push("Continuation summary:".to_string());
        lines.push(scrubbed_summary);
    }
    match request.context_mode {
        HandoffContextMode::Focused => {
            if apply_outcome.restored_artifact_count > 0 {
                lines.push(format!(
                    "Restored {} secret-scrubbed session artifact(s) for reference if needed.",
                    apply_outcome.restored_artifact_count
                ));
            }
            lines.push("Inspect the current working tree and continue seamlessly from where the previous device paused.".to_string());
        }
        HandoffContextMode::Full => {
            if !apply_outcome.restored_artifact_paths.is_empty() {
                lines.push(String::new());
                lines.push("Restored secret-scrubbed session artifacts:".to_string());
                for path in &apply_outcome.restored_artifact_paths {
                    lines.push(format!("- {}", path.display()));
                }
            }
            lines.push(
                "Review the restored transcript/checkpoint artifacts and current working tree, then continue seamlessly from where the previous device paused."
                    .to_string(),
            );
        }
    }
    lines.join("\n")
}

/// Orchestrator for 1-click live cross-device session handoffs.
pub struct SessionHandoffEngine {
    fences: Arc<SessionFenceRegistry>,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl std::fmt::Debug for SessionHandoffEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionHandoffEngine")
            .field("fences", &self.fences)
            .finish()
    }
}

impl SessionHandoffEngine {
    pub fn new(fences: Arc<SessionFenceRegistry>) -> Self {
        Self::with_clock(fences, Arc::new(crate::cloud_agents::now_ms))
    }

    pub fn with_clock(
        fences: Arc<SessionFenceRegistry>,
        clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        Self { fences, clock }
    }

    pub fn fences(&self) -> &Arc<SessionFenceRegistry> {
        &self.fences
    }

    /// Execute an end-to-end live cross-device session handoff.
    ///
    /// Guarantees:
    /// - Source `(source_session_id, source_tab_id)` is fenced before packing starts.
    /// - On any anti-clobber conflict or transfer/launch failure, the fence is rolled back
    ///   so the user can either resume on the source device or retry with `force_overwrite`.
    /// - On success, the source tab stays fenced in `FenceState::HandedOff` to prevent
    ///   concurrent duplicate edits across devices.
    pub fn execute(
        &self,
        request: &DeviceHandoffRequest,
        driver: &dyn HandoffDestinationDriver,
    ) -> Result<DeviceHandoffResult> {
        let source_session_id = request.source_session_id.trim();
        let source_tab_id = request.source_tab_id.trim();
        let source_cwd_raw = request.source_cwd.trim();
        ensure!(!source_session_id.is_empty(), "sourceSessionId cannot be empty");
        ensure!(!source_tab_id.is_empty(), "sourceTabId cannot be empty");
        ensure!(!source_cwd_raw.is_empty(), "sourceCwd cannot be empty");

        let effective_agent = pick_override(&request.target_agent, &request.source_agent);
        let effective_model = pick_override(&request.target_model, &request.source_model);
        let effective_effort = pick_override(&request.target_effort, &request.source_effort);

        let resolved = driver.resolve_target(
            request.target_token.trim(),
            effective_agent.as_deref(),
            request.destination_parent.as_deref(),
            request.target_project_path.as_deref(),
        )?;

        let handoff_id = format!("handoff-{}", Uuid::new_v4().simple());
        let now_ms = (self.clock)();
        self.fences.try_fence(
            source_session_id,
            source_tab_id,
            &handoff_id,
            &resolved.target_token,
            now_ms,
        )?;

        // Track whether destination transfer succeeded so an ambiguous launch failure
        // retains an `Indeterminate` fence instead of blindly releasing source writes.
        let mut launch_attempted = false;
        let result = self.execute_while_fenced(
            &handoff_id,
            request,
            &resolved,
            effective_agent,
            effective_model,
            effective_effort,
            driver,
            &mut launch_attempted,
        );

        match result {
            Ok(outcome) if outcome.status == HandoffStatus::Completed => {
                self.fences
                    .mark_handed_off(source_session_id, source_tab_id, &handoff_id)?;
                Ok(outcome)
            }
            Ok(outcome) => {
                // Conflict or non-completed status: roll back source fence so source stays usable.
                self.fences
                    .unfence(source_session_id, source_tab_id, &handoff_id);
                Ok(outcome)
            }
            Err(err) => {
                if launch_attempted {
                    self.fences
                        .mark_indeterminate(source_session_id, source_tab_id, &handoff_id);
                } else {
                    self.fences
                        .unfence(source_session_id, source_tab_id, &handoff_id);
                }
                Err(err)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_while_fenced(
        &self,
        handoff_id: &str,
        request: &DeviceHandoffRequest,
        resolved: &ResolvedHandoffTarget,
        effective_agent: Option<String>,
        effective_model: Option<String>,
        effective_effort: Option<String>,
        driver: &dyn HandoffDestinationDriver,
        launch_attempted: &mut bool,
    ) -> Result<DeviceHandoffResult> {
        driver.stop_source_turn(&request.source_session_id, &request.source_tab_id)?;

        let source_cwd = Path::new(request.source_cwd.trim());
        let source_fp = compute_working_tree_fingerprint(source_cwd)
            .with_context(|| format!("compute source fingerprint for {}", source_cwd.display()))?;

        let packed = pack_workspace(source_cwd, request.project_name.as_deref())?;

        // Collect & scrub optional session artifacts into a temporary gzipped archive.
        let _artifacts_temp_dir;
        let (artifacts_manifest, artifacts_archive_path, artifacts_archive_sha256) = if request.include_session_artifacts {
            let sources = match request.explicit_artifact_sources.as_ref() {
                Some(explicit) => SessionArtifactSources {
                    claude_transcripts: explicit.claude_transcripts.clone(),
                    codex_rollouts: explicit.codex_rollouts.clone(),
                    hidden_checkpoints: explicit.hidden_checkpoints.clone(),
                    source_tree_fingerprint: Some(source_fp.clone()),
                },
                None => discover_session_artifact_sources(
                    source_cwd,
                    Some(&request.source_session_id),
                    Some(source_fp.clone()),
                ),
            };
            let package = collect_session_artifacts(&sources)?;
            if package.items.is_empty() {
                _artifacts_temp_dir = None;
                (Some(package.manifest), None, None)
            } else {
                let dir = tempfile::Builder::new()
                    .prefix("terminalx-handoff-artifacts-")
                    .tempdir()
                    .context("create temporary handoff artifacts staging dir")?;
                let archive_path = dir.path().join("session-artifacts.json.gz");
                let digest = write_session_artifacts_archive(&package, &archive_path)?;
                let manifest = package.manifest;
                _artifacts_temp_dir = Some(dir);
                (Some(manifest), Some(archive_path), Some(digest))
            }
        } else {
            _artifacts_temp_dir = None;
            (None, None, None)
        };

        let payload = HandoffTransferPayload {
            handoff_id: handoff_id.to_string(),
            target: resolved.clone(),
            kind: packed.kind,
            project_name: packed.project_name.clone(),
            bundle_path: packed.payload_path.clone(),
            total_bytes: packed.total_bytes,
            sha256: packed.sha256.clone(),
            branch: packed.branch.clone(),
            tip: packed.tip.clone(),
            snapshot: packed.snapshot.clone(),
            remote_url: packed.remote_url.clone(),
            has_uncommitted: packed.has_uncommitted,
            source_fingerprint: source_fp.clone(),
            expected_target_fingerprint: request.expected_target_fingerprint.clone(),
            force_overwrite: request.force_overwrite,
            artifacts_manifest,
            artifacts_archive_path,
            artifacts_archive_sha256,
        };

        let apply_outcome = match driver.apply_workspace_and_artifacts(&payload) {
            Ok(outcome) => outcome,
            Err(err) => {
                if let Some(conflict) = find_anti_clobber_conflict(&err) {
                    return Ok(DeviceHandoffResult {
                        handoff_id: handoff_id.to_string(),
                        status: HandoffStatus::Conflict,
                        resolved_target_token: resolved.target_token.clone(),
                        resolved_host_id: Some(resolved.host_id.clone()),
                        source_fenced: false,
                        destination_session_id: None,
                        destination_tab_id: None,
                        destination_project_path: None,
                        destination_worktree_path: None,
                        branch: packed.branch.clone(),
                        source_fingerprint: Some(source_fp),
                        restored_artifact_count: 0,
                        scrubbed_secret_count: 0,
                        effective_agent,
                        effective_model,
                        effective_effort,
                        context_mode: request.context_mode,
                        error: Some(conflict.reason.clone()),
                        conflict: Some(conflict),
                    });
                }
                return Err(err);
            }
        };

        let continuation_prompt = build_continuation_prompt(
            request,
            &source_fp,
            &apply_outcome,
            effective_agent.as_deref(),
            effective_model.as_deref(),
            effective_effort.as_deref(),
        );

        *launch_attempted = true;
        let launch = driver.launch_destination_session(&DestinationSessionLaunchRequest {
            handoff_id: handoff_id.to_string(),
            target_token: resolved.target_token.clone(),
            host_id: resolved.host_id.clone(),
            project_path: apply_outcome.project_path.clone(),
            worktree_path: apply_outcome.worktree_path.clone(),
            agent: effective_agent.clone(),
            model: effective_model.clone(),
            effort: effective_effort.clone(),
            context_mode: request.context_mode,
            continuation_prompt,
        })?;

        Ok(DeviceHandoffResult {
            handoff_id: handoff_id.to_string(),
            status: HandoffStatus::Completed,
            resolved_target_token: resolved.target_token.clone(),
            resolved_host_id: Some(resolved.host_id.clone()),
            source_fenced: true,
            destination_session_id: Some(launch.session_id),
            destination_tab_id: Some(launch.tab_id),
            destination_project_path: Some(apply_outcome.project_path),
            destination_worktree_path: Some(apply_outcome.worktree_path),
            branch: apply_outcome.branch.or(packed.branch),
            source_fingerprint: Some(source_fp),
            restored_artifact_count: apply_outcome.restored_artifact_count,
            scrubbed_secret_count: apply_outcome.total_scrubbed_secrets,
            effective_agent,
            effective_model,
            effective_effort,
            context_mode: request.context_mode,
            conflict: None,
            error: None,
        })
    }
}

fn pick_override(preferred: &Option<String>, fallback: &Option<String>) -> Option<String> {
    preferred
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| fallback.as_deref().map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_string)
}

fn find_anti_clobber_conflict(err: &anyhow::Error) -> Option<AntiClobberConflict> {
    err.chain()
        .find_map(|cause| cause.downcast_ref::<AntiClobberConflict>().cloned())
}
