//! Local Tauri IPC commands for bidirectional project and workspace transfers.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use tauri::Emitter;

use crate::remote::protocol::RpcError;

use super::rpc::{expand_tilde_path, TransferStore};
use super::{
    default_local_destination_parent, BeginApplyRequest, BeginApplyResponse,
    CancelTransferResponse, TransferChunk, TransferCommitLocalResult, TransferPackResult,
    WriteChunkResponse,
};

fn local_store() -> &'static Arc<TransferStore> {
    static STORE: OnceLock<Arc<TransferStore>> = OnceLock::new();
    STORE.get_or_init(|| Arc::new(TransferStore::new()))
}

/// Serialize structured [`RpcError`] payloads (`code`, `message`, `data` — including
/// `AntiClobberConflict`) across local Tauri IPC instead of stripping them down to
/// `err.message`. Plain errors without structured `data` return `err.message`.
fn format_rpc_error(err: RpcError) -> String {
    if let Some(data) = err.data {
        serde_json::json!({
            "code": err.code,
            "message": err.message,
            "data": data,
        })
        .to_string()
    } else {
        err.message
    }
}

fn resolve_local_path(raw: &str) -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "Could not resolve home directory.".to_string())?;
    expand_tilde_path(raw, &home).map_err(format_rpc_error)
}

#[tauri::command]
pub async fn transfer_pack_local(
    path: String,
    include_session_artifacts: Option<bool>,
    session_id: Option<String>,
) -> Result<TransferPackResult, String> {
    let resolved = resolve_local_path(&path)?;
    let store = local_store().clone();
    let include_artifacts = include_session_artifacts.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        store
            .pack_with_options(&resolved, None, include_artifacts, session_id.as_deref())
            .map_err(format_rpc_error)
    })
    .await
    .map_err(|e| format!("Local transfer pack task failed: {e}"))?
}

#[tauri::command]
pub async fn transfer_read_local_chunk(
    transfer_id: String,
    offset: usize,
    length: Option<usize>,
) -> Result<TransferChunk, String> {
    let store = local_store().clone();
    tokio::task::spawn_blocking(move || {
        store
            .read_chunk(&transfer_id, offset as u64, length)
            .map_err(format_rpc_error)
    })
    .await
    .map_err(|e| format!("Local transfer read chunk task failed: {e}"))?
}

#[tauri::command]
pub async fn transfer_begin_apply_local(
    req: BeginApplyRequest,
) -> Result<BeginApplyResponse, String> {
    let destination_parent = match req
        .destination_parent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => resolve_local_path(raw)?,
        None => default_local_destination_parent().map_err(|e| format!("{e:#}"))?,
    };
    let target_project_path = match req
        .target_project_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(resolve_local_path(raw)?),
        None => None,
    };
    let store = local_store().clone();
    tokio::task::spawn_blocking(move || {
        store
            .begin_apply(req, destination_parent, target_project_path)
            .map_err(format_rpc_error)
    })
    .await
    .map_err(|e| format!("Local transfer beginApply task failed: {e}"))?
}

#[tauri::command]
pub async fn transfer_write_local_chunk(
    transfer_id: String,
    offset: usize,
    data_b64: String,
) -> Result<WriteChunkResponse, String> {
    let store = local_store().clone();
    tokio::task::spawn_blocking(move || {
        store
            .write_chunk(&transfer_id, offset as u64, &data_b64)
            .map_err(format_rpc_error)
    })
    .await
    .map_err(|e| format!("Local transfer write chunk task failed: {e}"))?
}

#[tauri::command]
pub async fn transfer_commit_apply_local(
    app: tauri::AppHandle,
    transfer_id: String,
    create_worktree: Option<bool>,
) -> Result<TransferCommitLocalResult, String> {
    let store = local_store().clone();
    let create_wt = create_worktree.unwrap_or(false);
    let applied = tokio::task::spawn_blocking(move || {
        let applied = store
            .commit_apply(&transfer_id, create_wt)
            .map_err(format_rpc_error)?;
        let project = crate::store::projects::add(&applied.project_path)
            .map_err(|e| format!("Register transferred project: {e:#}"))?;
        Ok::<_, String>(TransferCommitLocalResult {
            project_path: project.path,
            project_name: project.name,
            worktree_path: applied.worktree_path,
            branch: applied.branch,
        })
    })
    .await
    .map_err(|e| format!("Local transfer commit task failed: {e}"))??;

    let _ = app.emit("projects_changed", &());
    Ok(applied)
}

#[tauri::command]
pub async fn transfer_cancel_local(
    transfer_id: String,
) -> Result<CancelTransferResponse, String> {
    let store = local_store().clone();
    tokio::task::spawn_blocking(move || store.cancel(&transfer_id).map_err(format_rpc_error))
        .await
        .map_err(|e| format!("Local transfer cancel task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transfer::AntiClobberConflict;

    #[test]
    fn format_rpc_error_preserves_structured_anti_clobber_data() {
        let conflict = AntiClobberConflict {
            code: AntiClobberConflict::CODE.to_string(),
            target_path: "/tmp/repo".to_string(),
            expected_fingerprint: Some("a".repeat(64)),
            actual_fingerprint: "b".repeat(64),
            conflicting_paths: vec!["README.md".to_string()],
            reason: "Dirty target checkout.".to_string(),
        };
        let rpc_err = RpcError::new(AntiClobberConflict::CODE, conflict.to_string())
            .with_data(serde_json::to_value(&conflict).unwrap());
        let formatted = format_rpc_error(rpc_err);
        let parsed: serde_json::Value =
            serde_json::from_str(&formatted).expect("structured RpcError must serialize as JSON");
        assert_eq!(parsed["code"], AntiClobberConflict::CODE);
        assert_eq!(parsed["data"]["code"], AntiClobberConflict::CODE);
        assert_eq!(parsed["data"]["actualFingerprint"], "b".repeat(64));
        assert_eq!(parsed["data"]["conflictingPaths"][0], "README.md");

        let plain = RpcError::new("too_large", "Payload exceeds limit.");
        assert_eq!(format_rpc_error(plain), "Payload exceeds limit.");
    }
}
