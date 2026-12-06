//! Local Tauri IPC commands for bidirectional project and workspace transfers.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use tauri::Emitter;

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

fn resolve_local_path(raw: &str) -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "Could not resolve home directory.".to_string())?;
    expand_tilde_path(raw, &home).map_err(|e| e.message)
}

#[tauri::command]
pub async fn transfer_pack_local(path: String) -> Result<TransferPackResult, String> {
    let resolved = resolve_local_path(&path)?;
    let store = local_store().clone();
    tokio::task::spawn_blocking(move || store.pack(&resolved, None).map_err(|e| e.message))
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
            .map_err(|e| e.message)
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
            .map_err(|e| e.message)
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
            .map_err(|e| e.message)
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
            .map_err(|e| e.message)?;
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
    tokio::task::spawn_blocking(move || store.cancel(&transfer_id).map_err(|e| e.message))
        .await
        .map_err(|e| format!("Local transfer cancel task failed: {e}"))?
}
