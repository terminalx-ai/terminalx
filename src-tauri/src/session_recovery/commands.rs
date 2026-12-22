//! Tauri command bridge for automatic usage-limit recovery timers.

use std::sync::Arc;

use tauri::{AppHandle, Emitter};

use super::{
    ArmAutoResumeRequest, AutoResumeEntry, AutoResumeEvent, AutoResumeWorker,
    SESSION_AUTO_RESUME_EVENT,
};

fn active_worker(
    app_state: &tauri::State<'_, crate::AppState>,
    fallback: &tauri::State<'_, Arc<AutoResumeWorker>>,
) -> Arc<AutoResumeWorker> {
    app_state
        .manager()
        .map(|m| m.auto_resume())
        .unwrap_or_else(|| fallback.inner().clone())
}

fn emit_to_windows(app: &AppHandle, action: &str, entry: &AutoResumeEntry) {
    let _ = app.emit(
        SESSION_AUTO_RESUME_EVENT,
        AutoResumeEvent {
            action: action.to_string(),
            entry: entry.clone(),
        },
    );
}

#[tauri::command]
pub async fn session_auto_resume_arm(
    app: AppHandle,
    app_state: tauri::State<'_, crate::AppState>,
    worker: tauri::State<'_, Arc<AutoResumeWorker>>,
    session_id: String,
    tab_id: String,
    resets_at_ms: i64,
    window: Option<String>,
    is_swarm_worker: Option<bool>,
    swarm_id: Option<String>,
    worker_name: Option<String>,
) -> Result<AutoResumeEntry, String> {
    let target = active_worker(&app_state, &worker);
    let req = ArmAutoResumeRequest {
        session_id,
        tab_id,
        resets_at_ms,
        window,
        is_swarm_worker: is_swarm_worker.unwrap_or(false),
        swarm_id,
        worker_name,
    };
    let entry = tauri::async_runtime::spawn_blocking(move || target.arm(req))
        .await
        .map_err(|e| format!("auto-resume arm task failed: {e}"))??;
    emit_to_windows(&app, "armed", &entry);
    Ok(entry)
}

#[tauri::command]
pub async fn session_auto_resume_cancel(
    app: AppHandle,
    app_state: tauri::State<'_, crate::AppState>,
    worker: tauri::State<'_, Arc<AutoResumeWorker>>,
    session_id: String,
    tab_id: String,
    reason: Option<String>,
) -> Result<Option<AutoResumeEntry>, String> {
    let target = active_worker(&app_state, &worker);
    let why = super::normalize_cancel_reason(reason.as_deref().unwrap_or("user_cancelled"));
    let entry =
        tauri::async_runtime::spawn_blocking(move || target.cancel(&session_id, &tab_id, why))
            .await
            .map_err(|e| format!("auto-resume cancel task failed: {e}"))??;
    if let Some(ref e) = entry {
        emit_to_windows(&app, "cancelled", e);
    }
    Ok(entry)
}

#[tauri::command]
pub async fn session_auto_resume_snooze(
    app: AppHandle,
    app_state: tauri::State<'_, crate::AppState>,
    worker: tauri::State<'_, Arc<AutoResumeWorker>>,
    session_id: String,
    tab_id: String,
    snooze_ms: Option<i64>,
) -> Result<Option<AutoResumeEntry>, String> {
    let target = active_worker(&app_state, &worker);
    let entry = tauri::async_runtime::spawn_blocking(move || {
        target.snooze(&session_id, &tab_id, snooze_ms)
    })
    .await
    .map_err(|e| format!("auto-resume snooze task failed: {e}"))??;
    if let Some(ref e) = entry {
        emit_to_windows(&app, "snoozed", e);
    }
    Ok(entry)
}

#[tauri::command]
pub async fn session_auto_resume_get(
    app_state: tauri::State<'_, crate::AppState>,
    worker: tauri::State<'_, Arc<AutoResumeWorker>>,
    session_id: String,
    tab_id: String,
) -> Result<Option<AutoResumeEntry>, String> {
    let target = active_worker(&app_state, &worker);
    tauri::async_runtime::spawn_blocking(move || target.get(&session_id, &tab_id))
        .await
        .map_err(|e| format!("auto-resume get task failed: {e}"))
}

#[tauri::command]
pub async fn session_auto_resume_list(
    app_state: tauri::State<'_, crate::AppState>,
    worker: tauri::State<'_, Arc<AutoResumeWorker>>,
) -> Result<Vec<AutoResumeEntry>, String> {
    let target = active_worker(&app_state, &worker);
    tauri::async_runtime::spawn_blocking(move || target.list())
        .await
        .map_err(|e| format!("auto-resume list task failed: {e}"))
}
