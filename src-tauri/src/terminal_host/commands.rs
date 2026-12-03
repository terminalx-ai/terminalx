//! Tauri IPC commands for AES-256-GCM double-buffered encrypted terminal snapshots.

use super::snapshots::{
    LoadedTerminalSnapshot, SavedSnapshotReceipt, SnapshotKey, TerminalSnapshotPayload,
    TerminalSnapshotStore,
};

fn default_snapshot_store() -> Result<TerminalSnapshotStore, String> {
    let dir = crate::store::ensure_dir(
        crate::store::root()
            .map_err(|e| e.to_string())?
            .join("terminal-snapshots"),
    )
    .map_err(|e| e.to_string())?;
    let key = SnapshotKey::load_or_create(&dir.join("snapshot.key"))
        .map_err(|e| e.to_string())?;
    TerminalSnapshotStore::new(dir, key).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_terminal_snapshot(
    payload: TerminalSnapshotPayload,
) -> Result<SavedSnapshotReceipt, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = default_snapshot_store()?;
        store.save(payload).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("save_terminal_snapshot task failed: {e}"))?
}

#[tauri::command]
pub async fn load_terminal_snapshot(
    session_id: String,
    pane_id: String,
) -> Result<Option<LoadedTerminalSnapshot>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = default_snapshot_store()?;
        store.load(&session_id, &pane_id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("load_terminal_snapshot task failed: {e}"))?
}

#[tauri::command]
pub async fn delete_terminal_snapshot(
    session_id: String,
    pane_id: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = default_snapshot_store()?;
        store
            .delete(&session_id, &pane_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("delete_terminal_snapshot task failed: {e}"))?
}
