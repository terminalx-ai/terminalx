//! Desktop Tauri commands for local session artifacts (PRO-245).

use std::path::PathBuf;

use base64::Engine as _;
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;

use crate::artifacts::{self, ArtifactContent, ArtifactRecord, CHANGED_EVENT};

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    format!("{e:#}")
}

#[tauri::command]
pub async fn local_artifacts_list(session_id: String) -> CmdResult<Vec<ArtifactRecord>> {
    tauri::async_runtime::spawn_blocking(move || artifacts::list(&session_id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn local_artifact_content(
    session_id: String,
    slug: String,
    version: Option<u32>,
) -> CmdResult<ArtifactContent> {
    tauri::async_runtime::spawn_blocking(move || {
        artifacts::read_content(&session_id, &slug, version).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn local_artifact_publish_file(
    app: AppHandle,
    session_id: String,
    path: String,
    title: Option<String>,
    source_tab_id: Option<String>,
    source_tab_title: Option<String>,
) -> CmdResult<ArtifactRecord> {
    let sid = session_id.clone();
    let record = tauri::async_runtime::spawn_blocking(move || {
        artifacts::publish_file(
            &sid,
            &PathBuf::from(&path),
            title.as_deref(),
            source_tab_id.as_deref(),
            source_tab_title.as_deref(),
        )
        .map_err(err)
    })
    .await
    .map_err(err)??;
    let _ = app.emit(CHANGED_EVENT, json!({ "sessionId": session_id, "artifact": record }));
    Ok(record)
}

#[tauri::command]
pub async fn local_artifact_publish_bytes(
    app: AppHandle,
    session_id: String,
    filename: String,
    data_base64: String,
    title: Option<String>,
    source_tab_id: Option<String>,
    source_tab_title: Option<String>,
) -> CmdResult<ArtifactRecord> {
    let sid = session_id.clone();
    let record = tauri::async_runtime::spawn_blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data_base64.trim())
            .map_err(|e| format!("Invalid base64 artifact payload: {e}"))?;
        artifacts::publish_bytes(
            &sid,
            &filename,
            &bytes,
            title.as_deref(),
            source_tab_id.as_deref(),
            source_tab_title.as_deref(),
        )
        .map_err(err)
    })
    .await
    .map_err(err)??;
    let _ = app.emit(CHANGED_EVENT, json!({ "sessionId": session_id, "artifact": record }));
    Ok(record)
}

#[tauri::command]
pub async fn local_artifact_delete(
    app: AppHandle,
    session_id: String,
    slug: String,
) -> CmdResult<bool> {
    let sid = session_id.clone();
    let removed = tauri::async_runtime::spawn_blocking(move || {
        artifacts::delete(&sid, &slug).map_err(err)
    })
    .await
    .map_err(err)??;
    if removed {
        let _ = app.emit(CHANGED_EVENT, json!({ "sessionId": session_id }));
    }
    Ok(removed)
}

#[tauri::command]
pub async fn local_artifact_open_in_browser(
    app: AppHandle,
    session_id: String,
    slug: String,
    version: Option<u32>,
) -> CmdResult<()> {
    let (_, ver) = tauri::async_runtime::spawn_blocking(move || {
        artifacts::find_version(&session_id, &slug, version).map_err(err)
    })
    .await
    .map_err(err)??;
    app.opener()
        .open_path(ver.path, None::<&str>)
        .map_err(err)
}

#[tauri::command]
pub async fn local_artifact_reveal_file(
    app: AppHandle,
    session_id: String,
    slug: String,
    version: Option<u32>,
) -> CmdResult<()> {
    let (_, ver) = tauri::async_runtime::spawn_blocking(move || {
        artifacts::find_version(&session_id, &slug, version).map_err(err)
    })
    .await
    .map_err(err)??;
    app.opener()
        .reveal_item_in_dir(ver.path)
        .map_err(err)
}
