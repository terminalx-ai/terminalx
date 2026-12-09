//! Tauri commands backing the floating Simulator mini-player and Right Panel Simulator tab.

use std::path::PathBuf;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::State;

use super::{
    device_key, devices, Platform, SimulatorDevice, SimulatorRuntime, SimulatorRuntimeStatus,
    SimulatorUiEvent, UI_EVENT,
};

type CmdResult<T> = Result<T, String>;

fn runtime(state: &State<'_, crate::AppState>) -> Arc<SimulatorRuntime> {
    state.simulator.clone()
}

fn err(e: impl std::fmt::Display) -> String {
    format!("{e}")
}

#[tauri::command]
pub async fn simulator_status(state: State<'_, crate::AppState>) -> CmdResult<SimulatorRuntimeStatus> {
    let rt = runtime(&state);
    tauri::async_runtime::spawn_blocking(move || rt.status())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn simulator_list(
    _state: State<'_, crate::AppState>,
    platform: Option<Platform>,
) -> CmdResult<Vec<SimulatorDevice>> {
    tauri::async_runtime::spawn_blocking(move || devices::list_devices(platform))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn simulator_boot(
    state: State<'_, crate::AppState>,
    platform: Platform,
    device_id: String,
    open_ui: Option<bool>,
    slot: Option<String>,
    presentation: Option<String>,
) -> CmdResult<SimulatorDevice> {
    let rt = runtime(&state);
    let device = tauri::async_runtime::spawn_blocking(move || devices::boot_device(platform, &device_id))
        .await
        .map_err(err)?
        .map_err(err)?;
    if open_ui.unwrap_or(false) {
        rt.emit(
            UI_EVENT,
            SimulatorUiEvent {
                action: "open".into(),
                platform: device.platform,
                device_id: device.id.clone(),
                name: Some(device.name.clone()),
                slot: slot.unwrap_or_else(|| "primary".into()),
                presentation: presentation.unwrap_or_else(|| "floating".into()),
            },
        );
    }
    Ok(device)
}

#[tauri::command]
pub async fn simulator_shutdown(
    state: State<'_, crate::AppState>,
    platform: Platform,
    device_id: String,
) -> CmdResult<()> {
    let rt = runtime(&state);
    let key = device_key(platform, &device_id);
    rt.streams.stop(&key);
    tauri::async_runtime::spawn_blocking(move || devices::shutdown_device(platform, &device_id))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub async fn simulator_stream(
    state: State<'_, crate::AppState>,
    platform: Platform,
    device_id: String,
    live: bool,
) -> CmdResult<()> {
    let rt = runtime(&state);
    let key = device_key(platform, &device_id);
    if live {
        rt.streams.start(rt.clone(), platform, &device_id).map_err(err)
    } else {
        rt.streams.stop(&key);
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SimulatorInputPayload {
    Tap { x: f64, y: f64 },
    Swipe { x1: f64, y1: f64, x2: f64, y2: f64, duration_ms: Option<u32> },
    Type { text: String },
    Button { button: String },
    Rotate { orientation: Option<String> },
}

#[tauri::command]
pub async fn simulator_input(
    state: State<'_, crate::AppState>,
    platform: Platform,
    device_id: String,
    input: SimulatorInputPayload,
) -> CmdResult<()> {
    let rt = runtime(&state);
    let key = device_key(platform, &device_id);
    rt.streams.bump_activity(&key);
    let res = tauri::async_runtime::spawn_blocking(move || match input {
        SimulatorInputPayload::Tap { x, y } => devices::tap(platform, &device_id, x, y),
        SimulatorInputPayload::Swipe { x1, y1, x2, y2, duration_ms } => {
            devices::swipe(platform, &device_id, x1, y1, x2, y2, duration_ms.unwrap_or(280))
        }
        SimulatorInputPayload::Type { text } => devices::type_text(platform, &device_id, &text),
        SimulatorInputPayload::Button { button } => devices::press_button(platform, &device_id, &button),
        SimulatorInputPayload::Rotate { orientation } => {
            devices::rotate(platform, &device_id, orientation.as_deref())
        }
    })
    .await
    .map_err(err)?
    .map_err(err);
    rt.streams.bump_activity(&key);
    res
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SimulatorActionPayload {
    OpenUrl { url: String },
    InstallApp { path: String },
    LaunchApp { app_id: String },
    TerminateApp { app_id: String },
    Appearance { mode: String },
    Logs { lines: Option<usize> },
}

#[tauri::command]
pub async fn simulator_action(
    state: State<'_, crate::AppState>,
    platform: Platform,
    device_id: String,
    action: SimulatorActionPayload,
) -> CmdResult<Value> {
    let rt = runtime(&state);
    let key = device_key(platform, &device_id);
    let out = tauri::async_runtime::spawn_blocking(move || match action {
        SimulatorActionPayload::OpenUrl { url } => {
            devices::open_url(platform, &device_id, &url).map(|_| json!({ "ok": true }))
        }
        SimulatorActionPayload::InstallApp { path } => {
            devices::install_app(platform, &device_id, &path).map(|_| json!({ "ok": true }))
        }
        SimulatorActionPayload::LaunchApp { app_id } => {
            devices::launch_app(platform, &device_id, &app_id).map(|_| json!({ "ok": true }))
        }
        SimulatorActionPayload::TerminateApp { app_id } => {
            devices::terminate_app(platform, &device_id, &app_id).map(|_| json!({ "ok": true }))
        }
        SimulatorActionPayload::Appearance { mode } => {
            devices::set_appearance(platform, &device_id, &mode).map(|_| json!({ "ok": true }))
        }
        SimulatorActionPayload::Logs { lines } => {
            devices::read_logs(platform, &device_id, lines.unwrap_or(100))
                .map(|logs| json!({ "logs": logs }))
        }
    })
    .await
    .map_err(err)?
    .map_err(err);
    rt.streams.bump_activity(&key);
    out
}

#[tauri::command]
pub async fn simulator_screenshot(
    state: State<'_, crate::AppState>,
    platform: Platform,
    device_id: String,
    path: Option<String>,
) -> CmdResult<Value> {
    let rt = runtime(&state);
    let out_path = path.filter(|s| !s.trim().is_empty()).map(PathBuf::from);
    let (saved, width, height) = tauri::async_runtime::spawn_blocking(move || {
        rt.streams.save_screenshot(platform, &device_id, out_path.as_deref())
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    Ok(json!({
        "path": saved.to_string_lossy(),
        "width": width,
        "height": height,
    }))
}
