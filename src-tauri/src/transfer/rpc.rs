//! Stateful chunked transfer store and JSON-RPC helpers for `transfer/1`.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::Value;

use crate::remote::protocol::RpcError;

use super::git_bundle::{
    self, ApplyWorkspaceOptions, ApplyWorkspaceResult, MissingBaseCommits, Sha256Mismatch,
    TransferLimitExceeded,
};
use super::{
    default_destination_parent_for_home, normalize_sha256, sanitize_project_name,
    validate_transfer_id, AntiClobberConflict, BeginApplyRequest, BeginApplyResponse,
    CancelTransferResponse, TransferChunk, TransferKind, TransferPackResult, WriteChunkResponse,
    DEFAULT_TRANSFER_CHUNK_BYTES, MAX_TRANSFER_BUNDLE_BYTES, MAX_TRANSFER_CHUNK_BYTES,
    TRANSFER_SLOT_TTL,
};

const MAX_ACTIVE_SLOTS: usize = 16;

struct PackSlot {
    _temp_dir: tempfile::TempDir,
    payload_path: PathBuf,
    total_bytes: u64,
    last_accessed: Instant,
}

struct ApplySlot {
    _temp_dir: tempfile::TempDir,
    payload_path: PathBuf,
    kind: TransferKind,
    project_name: String,
    destination_parent: PathBuf,
    target_project_path: Option<PathBuf>,
    branch: Option<String>,
    tip: Option<String>,
    snapshot: Option<String>,
    remote_url: Option<String>,
    total_bytes: u64,
    received_bytes: u64,
    expected_sha256: String,
    expected_target_fingerprint: Option<String>,
    force_overwrite: bool,
    last_accessed: Instant,
}

/// Manages in-flight outbound (`pack`) and inbound (`apply`) chunked transfers
/// with automatic 5-minute idle TTL eviction and guaranteed temporary-file cleanup.
#[derive(Default)]
pub struct TransferStore {
    pack_slots: Mutex<HashMap<String, PackSlot>>,
    apply_slots: Mutex<HashMap<String, ApplySlot>>,
}

impl TransferStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn prune_pack(slots: &mut HashMap<String, PackSlot>) {
        slots.retain(|_, slot| slot.last_accessed.elapsed() < TRANSFER_SLOT_TTL);
    }

    fn prune_apply(slots: &mut HashMap<String, ApplySlot>) {
        slots.retain(|_, slot| slot.last_accessed.elapsed() < TRANSFER_SLOT_TTL);
    }

    /// Pack a workspace directory into a temporary bundle/archive and register an outbound slot.
    pub fn pack(
        &self,
        cwd: &Path,
        project_name_hint: Option<&str>,
    ) -> Result<TransferPackResult, RpcError> {
        {
            let mut slots = self.pack_slots.lock().unwrap_or_else(|e| e.into_inner());
            Self::prune_pack(&mut slots);
            if slots.len() >= MAX_ACTIVE_SLOTS {
                return Err(RpcError::new(
                    "backpressure",
                    "Too many active transfers in progress.",
                ));
            }
        }

        let packed = git_bundle::pack_workspace(cwd, project_name_hint)
            .map_err(map_transfer_error)?;
        let transfer_id = format!("tx-{}", uuid::Uuid::new_v4().simple());

        let result = TransferPackResult {
            transfer_id: transfer_id.clone(),
            kind: packed.kind,
            project_name: packed.project_name,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
            remote_url: packed.remote_url,
            has_uncommitted: packed.has_uncommitted,
            total_bytes: packed.total_bytes,
            sha256: packed.sha256,
            chunk_size: DEFAULT_TRANSFER_CHUNK_BYTES,
            source_tree_fingerprint: packed.source_tree_fingerprint,
            session_artifacts: None,
        };

        let mut slots = self.pack_slots.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_pack(&mut slots);
        if slots.len() >= MAX_ACTIVE_SLOTS {
            return Err(RpcError::new(
                "backpressure",
                "Too many active transfers in progress.",
            ));
        }
        slots.insert(
            transfer_id,
            PackSlot {
                _temp_dir: packed._temp_dir,
                payload_path: packed.payload_path,
                total_bytes: packed.total_bytes,
                last_accessed: Instant::now(),
            },
        );
        Ok(result)
    }

    /// Read one base64-encoded chunk from an active outbound slot.
    /// Automatically evicts the slot once EOF is reached.
    pub fn read_chunk(
        &self,
        transfer_id: &str,
        offset: u64,
        length: Option<usize>,
    ) -> Result<TransferChunk, RpcError> {
        validate_transfer_id(transfer_id).map_err(|e| RpcError::invalid(format!("{e:#}")))?;
        let chunk_len = length
            .unwrap_or(DEFAULT_TRANSFER_CHUNK_BYTES)
            .clamp(1, MAX_TRANSFER_CHUNK_BYTES);

        let mut slots = self.pack_slots.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_pack(&mut slots);
        let slot = slots
            .get_mut(transfer_id)
            .ok_or_else(|| RpcError::not_found("Transfer not found or expired."))?;

        if offset > slot.total_bytes {
            return Err(RpcError::invalid("Transfer offset exceeds payload size."));
        }
        let remaining = slot.total_bytes.saturating_sub(offset);
        let to_read = (remaining as usize).min(chunk_len);

        let mut file = File::open(&slot.payload_path).map_err(RpcError::internal)?;
        file.seek(SeekFrom::Start(offset))
            .map_err(RpcError::internal)?;
        let mut buf = vec![0u8; to_read];
        if to_read > 0 {
            file.read_exact(&mut buf).map_err(RpcError::internal)?;
        }

        let end_offset = offset.saturating_add(to_read as u64);
        let eof = end_offset >= slot.total_bytes;
        if eof {
            slots.remove(transfer_id);
        } else {
            slot.last_accessed = Instant::now();
        }

        Ok(TransferChunk {
            data_b64: STANDARD.encode(&buf),
            offset,
            eof,
        })
    }

    /// Initialize an inbound apply slot after validating metadata and size limits.
    pub fn begin_apply(
        &self,
        req: BeginApplyRequest,
        destination_parent: PathBuf,
        target_project_path: Option<PathBuf>,
    ) -> Result<BeginApplyResponse, RpcError> {
        validate_transfer_id(&req.transfer_id).map_err(|e| RpcError::invalid(format!("{e:#}")))?;
        if req.total_bytes > MAX_TRANSFER_BUNDLE_BYTES as u64 {
            return Err(RpcError::new(
                "too_large",
                "Unpushed changes exceed the 50 MB transfer limit. Push your branch first, then transfer again.",
            ));
        }
        let expected_sha256 =
            normalize_sha256(&req.sha256).map_err(|e| RpcError::invalid(format!("{e:#}")))?;
        let project_name = sanitize_project_name(&req.project_name)
            .map_err(|e| RpcError::invalid(format!("{e:#}")))?;

        let temp_dir = tempfile::Builder::new()
            .prefix("terminalx-transfer-apply-")
            .tempdir()
            .map_err(RpcError::internal)?;
        let payload_path = temp_dir.path().join("payload.bin");
        File::create(&payload_path).map_err(RpcError::internal)?;

        let mut slots = self.apply_slots.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_apply(&mut slots);
        if slots.contains_key(&req.transfer_id) {
            return Err(RpcError::new(
                "conflict",
                "A transfer with this transferId is already in progress.",
            ));
        }
        if slots.len() >= MAX_ACTIVE_SLOTS {
            return Err(RpcError::new(
                "backpressure",
                "Too many active transfers in progress.",
            ));
        }

        slots.insert(
            req.transfer_id,
            ApplySlot {
                _temp_dir: temp_dir,
                payload_path,
                kind: req.kind,
                project_name,
                destination_parent,
                target_project_path,
                branch: req.branch,
                tip: req.tip,
                snapshot: req.snapshot,
                remote_url: req.remote_url,
                total_bytes: req.total_bytes,
                received_bytes: 0,
                expected_sha256,
                expected_target_fingerprint: req.expected_target_fingerprint,
                force_overwrite: req.force_overwrite,
                last_accessed: Instant::now(),
            },
        );

        Ok(BeginApplyResponse { accepted: true })
    }

    /// Append a base64-encoded chunk at the exact expected byte offset.
    pub fn write_chunk(
        &self,
        transfer_id: &str,
        offset: u64,
        data_b64: &str,
    ) -> Result<WriteChunkResponse, RpcError> {
        validate_transfer_id(transfer_id).map_err(|e| RpcError::invalid(format!("{e:#}")))?;
        let decoded = STANDARD
            .decode(data_b64.as_bytes())
            .map_err(|_| RpcError::invalid("dataB64 is not valid base64."))?;

        let mut slots = self.apply_slots.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_apply(&mut slots);
        let slot = slots
            .get_mut(transfer_id)
            .ok_or_else(|| RpcError::not_found("Transfer not found or expired."))?;

        if offset != slot.received_bytes {
            return Err(RpcError::invalid(format!(
                "Unexpected chunk offset {offset}; expected {}.",
                slot.received_bytes
            )));
        }
        let next_total = slot.received_bytes.saturating_add(decoded.len() as u64);
        if next_total > slot.total_bytes || next_total > MAX_TRANSFER_BUNDLE_BYTES as u64 {
            return Err(RpcError::new(
                "too_large",
                "Transfer chunk exceeds declared totalBytes or 50 MB limit.",
            ));
        }

        if !decoded.is_empty() {
            let mut file = OpenOptions::new()
                .write(true)
                .open(&slot.payload_path)
                .map_err(RpcError::internal)?;
            file.seek(SeekFrom::Start(offset))
                .map_err(RpcError::internal)?;
            file.write_all(&decoded).map_err(RpcError::internal)?;
        }

        slot.received_bytes = next_total;
        slot.last_accessed = Instant::now();
        Ok(WriteChunkResponse {
            received_bytes: slot.received_bytes,
        })
    }

    /// Verify completeness & SHA-256 and atomically apply the received workspace.
    /// Always removes the transfer slot and deletes its temp file on return.
    pub fn commit_apply(
        &self,
        transfer_id: &str,
        create_worktree: bool,
    ) -> Result<ApplyWorkspaceResult, RpcError> {
        validate_transfer_id(transfer_id).map_err(|e| RpcError::invalid(format!("{e:#}")))?;
        let slot = {
            let mut slots = self.apply_slots.lock().unwrap_or_else(|e| e.into_inner());
            Self::prune_apply(&mut slots);
            slots
                .remove(transfer_id)
                .ok_or_else(|| RpcError::not_found("Transfer not found or expired."))?
        };

        if slot.received_bytes != slot.total_bytes {
            return Err(RpcError::invalid(format!(
                "Transfer incomplete: received {} of {} bytes.",
                slot.received_bytes, slot.total_bytes
            )));
        }

        let opts = ApplyWorkspaceOptions {
            transfer_id: transfer_id.to_string(),
            kind: slot.kind,
            project_name: slot.project_name,
            destination_parent: slot.destination_parent,
            target_project_path: slot.target_project_path,
            branch: slot.branch,
            tip: slot.tip,
            snapshot: slot.snapshot,
            remote_url: slot.remote_url,
            expected_sha256: slot.expected_sha256,
            create_worktree,
            expected_target_fingerprint: slot.expected_target_fingerprint,
            force_overwrite: slot.force_overwrite,
        };

        git_bundle::apply_workspace(&slot.payload_path, &opts).map_err(map_transfer_error)
    }

    /// Cancel an outbound or inbound transfer and clean up its temporary files immediately.
    pub fn cancel(&self, transfer_id: &str) -> Result<CancelTransferResponse, RpcError> {
        validate_transfer_id(transfer_id).map_err(|e| RpcError::invalid(format!("{e:#}")))?;
        self.pack_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(transfer_id);
        self.apply_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(transfer_id);
        Ok(CancelTransferResponse { ok: true })
    }

    #[cfg(test)]
    pub(crate) fn active_slot_counts(&self) -> (usize, usize) {
        let p = self.pack_slots.lock().unwrap_or_else(|e| e.into_inner()).len();
        let a = self.apply_slots.lock().unwrap_or_else(|e| e.into_inner()).len();
        (p, a)
    }
}

pub fn map_transfer_error(err: anyhow::Error) -> RpcError {
    if let Some(conflict) = err.downcast_ref::<AntiClobberConflict>() {
        let mut rpc_err = RpcError::new(AntiClobberConflict::CODE, conflict.to_string());
        if let Ok(data) = serde_json::to_value(conflict) {
            rpc_err = rpc_err.with_data(data);
        }
        return rpc_err;
    }
    if err.is::<TransferLimitExceeded>() {
        return RpcError::new("too_large", err.to_string());
    }
    if err.is::<Sha256Mismatch>() {
        return RpcError::new("conflict", err.to_string());
    }
    if err.is::<MissingBaseCommits>() {
        return RpcError::new("git_failed", err.to_string());
    }
    RpcError::internal(err)
}

/// Expand leading `~` or `~/` against `home` and reject `..` or control characters.
pub fn expand_tilde_path(raw: &str, home: &Path) -> Result<PathBuf, RpcError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err(RpcError::invalid("Path is empty or contains control characters."));
    }
    let expanded = if trimmed == "~" {
        home.to_path_buf()
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        home.join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    if !expanded.is_absolute() {
        return Err(RpcError::invalid("Destination path must be absolute or start with ~/"));
    }
    for comp in expanded.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(RpcError::new(
                "path_forbidden",
                "Destination path cannot contain parent directory segments (..).",
            ));
        }
    }
    Ok(expanded)
}

/// Resolve and confine a remote `destinationParent` path under `home` (or `workspace_root`
/// when serving a single cloud workspace). Allows non-existent leaf folders whose nearest
/// existing ancestor stays inside an allowed root.
pub fn resolve_remote_destination_parent(
    home: &Path,
    workspace_root: Option<&Path>,
    raw: Option<&str>,
) -> Result<PathBuf, RpcError> {
    let home_canon = crate::paths::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let ws_canon = workspace_root
        .map(|root| crate::paths::canonicalize(root).unwrap_or_else(|_| root.to_path_buf()));

    let candidate = match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(path_str) => expand_tilde_path(path_str, &home_canon)?,
        None => {
            if let Some(ws) = ws_canon {
                return Ok(ws);
            }
            return Ok(default_destination_parent_for_home(&home_canon, false));
        }
    };

    // Walk up until an existing ancestor is found, canonicalize it, and verify containment.
    let mut existing = candidate.as_path();
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return Err(RpcError::new(
                "path_forbidden",
                "Destination path is outside allowed folders.",
            ));
        };
        suffix.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return Err(RpcError::new(
                "path_forbidden",
                "Destination path is outside allowed folders.",
            ));
        };
        existing = parent;
    }

    let ancestor_canon = crate::paths::canonicalize(existing)
        .map_err(|_| RpcError::new("path_forbidden", "Destination path cannot be resolved."))?;
    if !ancestor_canon.is_dir() {
        return Err(RpcError::invalid("Destination parent is not a directory."));
    }
    let allowed = ancestor_canon.starts_with(&home_canon)
        || ws_canon
            .as_ref()
            .is_some_and(|ws| ancestor_canon.starts_with(ws));
    if !allowed {
        return Err(RpcError::new(
            "path_forbidden",
            format!("{} is outside allowed folders", candidate.display()),
        ));
    }

    let mut resolved = ancestor_canon;
    for part in suffix.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

pub fn parse_read_chunk_params(params: &Value) -> Result<(String, u64, Option<usize>), RpcError> {
    let transfer_id = params
        .get("transferId")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::invalid("transferId is required"))?
        .to_string();
    let offset = params
        .get("offset")
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::invalid("offset is required"))?;
    let length = match params.get("length") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| RpcError::invalid("length must be a positive integer"))?;
            Some(usize::try_from(n).unwrap_or(MAX_TRANSFER_CHUNK_BYTES))
        }
    };
    Ok((transfer_id, offset, length))
}

pub fn parse_begin_apply_params(params: &Value) -> Result<BeginApplyRequest, RpcError> {
    serde_json::from_value::<BeginApplyRequest>(params.clone())
        .map_err(|err| RpcError::invalid(format!("invalid beginApply params: {err}")))
}

pub fn parse_write_chunk_params(params: &Value) -> Result<(String, u64, String), RpcError> {
    let transfer_id = params
        .get("transferId")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::invalid("transferId is required"))?
        .to_string();
    let offset = params
        .get("offset")
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::invalid("offset is required"))?;
    let data_b64 = params
        .get("dataB64")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::invalid("dataB64 is required"))?
        .to_string();
    Ok((transfer_id, offset, data_b64))
}

pub fn parse_commit_apply_params(params: &Value) -> Result<(String, bool), RpcError> {
    let transfer_id = params
        .get("transferId")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::invalid("transferId is required"))?
        .to_string();
    let create_worktree = match params.get("createWorktree") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(v)) => *v,
        Some(_) => return Err(RpcError::invalid("createWorktree must be a boolean")),
    };
    Ok((transfer_id, create_worktree))
}

pub fn parse_cancel_params(params: &Value) -> Result<String, RpcError> {
    params
        .get("transferId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| RpcError::invalid("transferId is required"))
}

/// Optional string helper used by remote `transfer.pack` dispatch.
pub fn optional_str<'a>(params: &'a Value, name: &str) -> Result<Option<&'a str>, RpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(RpcError::invalid(format!("{name} must be a string"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn store_roundtrip_streams_chunks_enforces_limits_and_cleans_up_slots() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("chunk-proj");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("data.txt"), "hello chunked transfer\n".repeat(400)).unwrap();

        let store = TransferStore::new();
        let packed = store.pack(&src, None).unwrap();
        assert_eq!(store.active_slot_counts(), (1, 0));

        // Reject >50 MiB upfront in begin_apply.
        let too_big = store
            .begin_apply(
                BeginApplyRequest {
                    transfer_id: "tx-too-big".into(),
                    kind: TransferKind::GitBundle,
                    project_name: "huge".into(),
                    destination_parent: None,
                    target_project_id: None,
                    target_project_path: None,
                    branch: None,
                    tip: None,
                    snapshot: None,
                    remote_url: None,
                    total_bytes: (MAX_TRANSFER_BUNDLE_BYTES as u64) + 1,
                    sha256: "a".repeat(64),
                    source_tree_fingerprint: None,
                    expected_target_fingerprint: None,
                    force_overwrite: false,
                    session_artifacts: None,
                },
                tmp.path().join("dest"),
                None,
            )
            .unwrap_err();
        assert_eq!(too_big.code, "too_large");

        let dest_parent = tmp.path().join("dest");
        let accepted = store
            .begin_apply(
                BeginApplyRequest {
                    transfer_id: packed.transfer_id.clone(),
                    kind: packed.kind,
                    project_name: packed.project_name.clone(),
                    destination_parent: None,
                    target_project_id: None,
                    target_project_path: None,
                    branch: packed.branch.clone(),
                    tip: packed.tip.clone(),
                    snapshot: packed.snapshot.clone(),
                    remote_url: packed.remote_url.clone(),
                    total_bytes: packed.total_bytes,
                    sha256: packed.sha256.clone(),
                    source_tree_fingerprint: packed.source_tree_fingerprint.clone(),
                    expected_target_fingerprint: None,
                    force_overwrite: false,
                    session_artifacts: packed.session_artifacts.clone(),
                },
                dest_parent.clone(),
                None,
            )
            .unwrap();
        assert!(accepted.accepted);
        assert_eq!(store.active_slot_counts(), (1, 1));

        // Stream in tiny 128-byte chunks.
        let mut offset = 0u64;
        let mut chunks = 0usize;
        loop {
            let chunk = store
                .read_chunk(&packed.transfer_id, offset, Some(128))
                .unwrap();
            assert_eq!(chunk.offset, offset);
            let written = store
                .write_chunk(&packed.transfer_id, chunk.offset, &chunk.data_b64)
                .unwrap();
            offset = written.received_bytes;
            chunks += 1;
            if chunk.eof {
                break;
            }
        }
        assert!(chunks >= 2);
        assert_eq!(offset, packed.total_bytes);
        // Pack slot auto-evicted at EOF.
        assert_eq!(store.active_slot_counts(), (0, 1));

        let applied = store.commit_apply(&packed.transfer_id, false).unwrap();
        assert_eq!(store.active_slot_counts(), (0, 0));
        assert_eq!(
            std::fs::read_to_string(Path::new(&applied.worktree_path).join("data.txt")).unwrap(),
            "hello chunked transfer\n".repeat(400)
        );

        // Cancel cleans up active slots idempotently.
        let p2 = store.pack(&src, None).unwrap();
        assert_eq!(store.active_slot_counts(), (1, 0));
        assert!(store.cancel(&p2.transfer_id).unwrap().ok);
        assert_eq!(store.active_slot_counts(), (0, 0));
    }

    #[tokio::test]
    async fn remote_machine_rpc_serves_transfer_1_end_to_end() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let home_dir = tmp.path().join("home");
        let src = home_dir.join("code/alpha");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("hello.txt"), "rpc transfer ok\n").unwrap();
        std::fs::write(src.join(".env"), "SECRET=never\n").unwrap();

        let registered = crate::store::projects::add(src.to_str().unwrap()).unwrap();
        let project_id = crate::remote::machine::project_id(&registered.path);

        let rpc = crate::remote::server::WorkspaceRpc::machine(
            crate::remote::machine::Identity {
                machine_id: "m-transfer-test".into(),
                has_window: false,
            },
            1,
            Arc::new(crate::sink::BroadcastSink::new(16)),
            Arc::new(crate::pty::Terminals::new()),
            None,
        )
        .unwrap();
        rpc.set_home_for_tests(&home_dir);

        let (peer, _notifs) = crate::remote::server::Peer::new(
            "desk-1".into(),
            crate::remote::protocol::Authority::Manage,
        );
        let hello = rpc
            .handle(
                &peer,
                &json!({
                    "id": "h1",
                    "method": "rpc.hello",
                    "params": {
                        "protocol": crate::remote::protocol::PROTOCOL,
                        "want": ["machine/1", "machine/6", "transfer/1"]
                    }
                }),
            )
            .await;
        assert_eq!(hello["ok"], true, "{hello}");
        let caps: Vec<&str> = hello["result"]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(caps.contains(&"transfer/1"), "caps: {caps:?}");

        let pack_resp = rpc
            .handle(
                &peer,
                &json!({
                    "id": "p1",
                    "method": "transfer.pack",
                    "params": { "projectId": project_id }
                }),
            )
            .await;
        assert_eq!(pack_resp["ok"], true, "{pack_resp}");
        let pack = &pack_resp["result"];
        let tid = pack["transferId"].as_str().unwrap().to_string();
        assert_eq!(pack["kind"], "folderArchive");

        let dest_parent = home_dir.join("received");
        let begin_resp = rpc
            .handle(
                &peer,
                &json!({
                    "id": "b1",
                    "method": "transfer.beginApply",
                    "params": {
                        "transferId": tid,
                        "kind": pack["kind"],
                        "projectName": "alpha-copy",
                        "destinationParent": dest_parent.to_str().unwrap(),
                        "totalBytes": pack["totalBytes"],
                        "sha256": pack["sha256"]
                    }
                }),
            )
            .await;
        assert_eq!(begin_resp["ok"], true, "{begin_resp}");
        assert_eq!(begin_resp["result"]["accepted"], true);

        let mut offset = 0u64;
        loop {
            let chunk_resp = rpc
                .handle(
                    &peer,
                    &json!({
                        "id": "r1",
                        "method": "transfer.readChunk",
                        "params": { "transferId": tid, "offset": offset }
                    }),
                )
                .await;
            assert_eq!(chunk_resp["ok"], true, "{chunk_resp}");
            let data_b64 = chunk_resp["result"]["dataB64"].as_str().unwrap();
            let eof = chunk_resp["result"]["eof"].as_bool().unwrap();
            let write_resp = rpc
                .handle(
                    &peer,
                    &json!({
                        "id": "w1",
                        "method": "transfer.writeChunk",
                        "params": { "transferId": tid, "offset": offset, "dataB64": data_b64 }
                    }),
                )
                .await;
            assert_eq!(write_resp["ok"], true, "{write_resp}");
            offset = write_resp["result"]["receivedBytes"].as_u64().unwrap();
            if eof {
                break;
            }
        }

        let commit_resp = rpc
            .handle(
                &peer,
                &json!({
                    "id": "c1",
                    "method": "transfer.commitApply",
                    "params": { "transferId": tid, "createWorktree": false }
                }),
            )
            .await;
        assert_eq!(commit_resp["ok"], true, "{commit_resp}");
        let res = &commit_resp["result"];
        assert_eq!(res["project"]["name"], "alpha-copy");
        assert_eq!(res["project"]["kind"], "folder");
        assert!(res["project"]["projectId"].as_str().is_some());
        let wt = PathBuf::from(res["worktreePath"].as_str().unwrap());
        assert_eq!(std::fs::read_to_string(wt.join("hello.txt")).unwrap(), "rpc transfer ok\n");
        assert!(!wt.join(".env").exists());

        // Cancel returns { ok: true }.
        let cancel_resp = rpc
            .handle(
                &peer,
                &json!({
                    "id": "x1",
                    "method": "transfer.cancel",
                    "params": { "transferId": "tx-nonexistent" }
                }),
            )
            .await;
        assert_eq!(cancel_resp["ok"], true, "{cancel_resp}");
        assert_eq!(cancel_resp["result"]["ok"], true);
    }
}

