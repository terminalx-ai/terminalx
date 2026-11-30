//! Desktop Tauri commands for local session artifacts (PRO-245).

use std::io::Read as _;
use std::path::PathBuf;

use base64::Engine as _;
use serde_json::json;
use tauri::{AppHandle, Emitter, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::artifacts::{self, ArtifactContent, ArtifactRecord, CHANGED_EVENT, MAX_ARTIFACT_BYTES};

/// Maximum encoded base64 length that could possibly decode to `MAX_ARTIFACT_BYTES`.
const MAX_ARTIFACT_BASE64_BYTES: usize = MAX_ARTIFACT_BYTES.div_ceil(3) * 4 + 16;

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
    window: WebviewWindow,
    app: AppHandle,
    session_id: String,
    path: String,
    title: Option<String>,
    source_tab_id: Option<String>,
    source_tab_title: Option<String>,
) -> CmdResult<ArtifactRecord> {
    crate::commands::require_main_window(&window)?;
    let sid = session_id.clone();
    let record = tauri::async_runtime::spawn_blocking(move || -> CmdResult<ArtifactRecord> {
        let roots = crate::files::allowed_read_roots();
        let (canonical, file) = crate::files::open_confined_read_in(&PathBuf::from(&path), &roots, true, false)
            .map_err(err)?;
        let filename = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "Artifact path has no filename.".to_string())?;
        if artifacts::is_secret_filename(filename) {
            return Err(format!("{filename} looks like a secret file and cannot be published."));
        }
        let mut bytes = Vec::new();
        file.take(MAX_ARTIFACT_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(err)?;
        if bytes.len() > MAX_ARTIFACT_BYTES {
            return Err("Artifact exceeds the 25 MiB local limit.".into());
        }
        artifacts::publish_bytes(
            &sid,
            filename,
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
#[allow(clippy::too_many_arguments)]
pub async fn local_artifact_publish_bytes(
    window: WebviewWindow,
    app: AppHandle,
    session_id: String,
    filename: String,
    data_base64: String,
    title: Option<String>,
    source_tab_id: Option<String>,
    source_tab_title: Option<String>,
) -> CmdResult<ArtifactRecord> {
    crate::commands::require_main_window(&window)?;
    let sid = session_id.clone();
    let record = tauri::async_runtime::spawn_blocking(move || {
        let trimmed = data_base64.trim();
        if trimmed.len() > MAX_ARTIFACT_BASE64_BYTES {
            return Err("Artifact exceeds the 25 MiB local limit.".to_string());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(trimmed)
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
    window: WebviewWindow,
    app: AppHandle,
    session_id: String,
    slug: String,
    version: Option<u32>,
) -> CmdResult<()> {
    crate::commands::require_main_window(&window)?;
    let (_, ver) = tauri::async_runtime::spawn_blocking(move || {
        artifacts::find_version(&session_id, &slug, version).map_err(err)
    })
    .await
    .map_err(err)??;
    if std::path::Path::new(&ver.path).extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("svg")) {
        return Err("SVG artifacts cannot be opened directly in an external application. View them in the sandboxed viewer or reveal in your file manager instead.".into());
    }
    app.opener()
        .open_path(ver.path, None::<&str>)
        .map_err(err)
}

#[tauri::command]
pub async fn local_artifact_reveal_file(
    window: WebviewWindow,
    app: AppHandle,
    session_id: String,
    slug: String,
    version: Option<u32>,
) -> CmdResult<()> {
    crate::commands::require_main_window(&window)?;
    let (_, ver) = tauri::async_runtime::spawn_blocking(move || {
        artifacts::find_version(&session_id, &slug, version).map_err(err)
    })
    .await
    .map_err(err)??;
    app.opener()
        .reveal_item_in_dir(ver.path)
        .map_err(err)
}
