//! Tauri command bridge for automatic usage-limit recovery timers.
//!
//! Always routes to the single owning `SessionManager::auto_resume()` instance
//! (directly when in-process, or over the local runtime session RPC when the
//! desktop attaches to the background serving runtime) so desktop controls and
//! runtime timers never split state or compete on persistence.

use tauri::{AppHandle, Emitter};

use super::{
    ArmAutoResumeRequest, AutoResumeEntry, AutoResumeEvent, SESSION_AUTO_RESUME_EVENT,
};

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
#[allow(clippy::too_many_arguments)]
pub async fn session_auto_resume_arm(
    app: AppHandle,
    app_state: tauri::State<'_, crate::AppState>,
    session_id: String,
    tab_id: String,
    resets_at_ms: i64,
    window: Option<String>,
    is_swarm_worker: Option<bool>,
    swarm_id: Option<String>,
    worker_name: Option<String>,
) -> Result<AutoResumeEntry, String> {
    let req = ArmAutoResumeRequest {
        session_id,
        tab_id,
        resets_at_ms,
        window,
        is_swarm_worker: is_swarm_worker.unwrap_or(false),
        swarm_id,
        worker_name,
    };
    let manager = app_state.manager();
    let sessions = app_state.sessions().ok();
    let entry = tauri::async_runtime::spawn_blocking(move || {
        if let Some(mgr) = manager {
            mgr.auto_resume().arm(req)
        } else if let Some(rpc) = sessions {
            rpc.auto_resume_arm(&req).map_err(|e| e.to_string())
        } else {
            Err("Session runtime is not attached.".to_string())
        }
    })
    .await
    .map_err(|e| format!("auto-resume arm task failed: {e}"))??;
    emit_to_windows(&app, "armed", &entry);
    Ok(entry)
}

#[tauri::command]
pub async fn session_auto_resume_cancel(
    app: AppHandle,
    app_state: tauri::State<'_, crate::AppState>,
    session_id: String,
    tab_id: String,
    reason: Option<String>,
) -> Result<Option<AutoResumeEntry>, String> {
    let why = super::normalize_cancel_reason(reason.as_deref().unwrap_or("user_cancelled"));
    let manager = app_state.manager();
    let sessions = app_state.sessions().ok();
    let entry = tauri::async_runtime::spawn_blocking(move || {
        if let Some(mgr) = manager {
            mgr.auto_resume().cancel(&session_id, &tab_id, why)
        } else if let Some(rpc) = sessions {
            rpc.auto_resume_cancel(&session_id, &tab_id, why)
                .map_err(|e| e.to_string())
        } else {
            Err("Session runtime is not attached.".to_string())
        }
    })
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
    session_id: String,
    tab_id: String,
    snooze_ms: Option<i64>,
) -> Result<Option<AutoResumeEntry>, String> {
    let manager = app_state.manager();
    let sessions = app_state.sessions().ok();
    let entry = tauri::async_runtime::spawn_blocking(move || {
        if let Some(mgr) = manager {
            mgr.auto_resume().snooze(&session_id, &tab_id, snooze_ms)
        } else if let Some(rpc) = sessions {
            rpc.auto_resume_snooze(&session_id, &tab_id, snooze_ms)
                .map_err(|e| e.to_string())
        } else {
            Err("Session runtime is not attached.".to_string())
        }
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
    session_id: String,
    tab_id: String,
) -> Result<Option<AutoResumeEntry>, String> {
    let manager = app_state.manager();
    let sessions = app_state.sessions().ok();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(mgr) = manager {
            Ok(mgr.auto_resume().get(&session_id, &tab_id))
        } else if let Some(rpc) = sessions {
            rpc.auto_resume_get(&session_id, &tab_id)
                .map_err(|e| e.to_string())
        } else {
            Ok(None)
        }
    })
    .await
    .map_err(|e| format!("auto-resume get task failed: {e}"))?
}

#[tauri::command]
pub async fn session_auto_resume_list(
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<AutoResumeEntry>, String> {
    let manager = app_state.manager();
    let sessions = app_state.sessions().ok();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(mgr) = manager {
            Ok(mgr.auto_resume().list())
        } else if let Some(rpc) = sessions {
            rpc.auto_resume_list().map_err(|e| e.to_string())
        } else {
            Ok(Vec::new())
        }
    })
    .await
    .map_err(|e| format!("auto-resume list task failed: {e}"))?
}
