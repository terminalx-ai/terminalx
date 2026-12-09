//! Native iOS Simulator and Android Emulator runtime for TerminalX.
//!
//! Designed for minimal CPU and memory overhead:
//! - Zero external Node.js helper daemons or heavy continuous H.264/WebRTC loops.
//! - Uses `xcrun simctl` (iOS) and `adb` + `emulator` (Android, without requiring
//!   `avdmanager`) directly.
//! - Adaptive, reference-counted screencast engine: high-FPS burst during active
//!   interaction, automatic idle backoff with FNV-1a frame deduplication (skips
//!   encoding & IPC when pixels are unchanged), and 0% CPU when hidden.

pub mod cli;
pub mod control;
pub mod devices;
pub mod ios_native;
pub mod stream;
pub mod ui;

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

pub const FRAME_EVENT: &str = "simulator_frame";
pub const STATE_EVENT: &str = "simulator_state";
pub const UI_EVENT: &str = "simulator_ui";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Ios,
    Android,
}

impl Platform {
    pub fn as_str(self) -> &'static str {
        match self {
            Platform::Ios => "ios",
            Platform::Android => "android",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ios" | "iphone" | "ipad" | "apple" => Some(Platform::Ios),
            "android" | "emu" | "emulator" => Some(Platform::Android),
            _ => None,
        }
    }
}

pub fn device_key(platform: Platform, device_id: &str) -> String {
    format!("{}:{}", platform.as_str(), device_id)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorDevice {
    /// Stable identifier: iOS UDID, Android adb serial (when booted/physical), or AVD name.
    pub id: String,
    pub platform: Platform,
    pub name: String,
    pub os_version: String,
    /// `"booted"` | `"shutdown"`
    pub state: String,
    pub booted: bool,
    pub physical: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avd_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adb_serial: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_type: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorPlatformStatus {
    pub platform: Platform,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_path: Option<String>,
    pub input_driver: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorRuntimeStatus {
    pub ios: SimulatorPlatformStatus,
    pub android: SimulatorPlatformStatus,
    pub active_streams: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorFramePayload {
    pub device_key: String,
    pub platform: Platform,
    pub device_id: String,
    pub mime: &'static str,
    pub data: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorStatePayload {
    pub device_key: String,
    pub platform: Platform,
    pub device_id: String,
    pub state: &'static str,
    pub idle: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorUiEvent {
    /// `"open"` | `"close"` | `"float"` | `"dock"`
    pub action: String,
    pub platform: Platform,
    pub device_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `"primary"` | `"secondary"`
    pub slot: String,
    /// `"floating"` | `"panel"`
    pub presentation: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SimulatorError {
    pub code: String,
    pub message: String,
}

impl SimulatorError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for SimulatorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for SimulatorError {}

pub type SimulatorResult<T> = Result<T, SimulatorError>;

pub struct SimulatorRuntime {
    pub streams: stream::SimulatorStreams,
    app: Mutex<Option<AppHandle>>,
}

impl Default for SimulatorRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl SimulatorRuntime {
    pub fn new() -> Self {
        Self {
            streams: stream::SimulatorStreams::default(),
            app: Mutex::new(None),
        }
    }

    pub fn attach_app(&self, app: AppHandle) {
        *self.app.lock().unwrap_or_else(|e| e.into_inner()) = Some(app);
    }

    pub fn emit<T: Serialize + Clone>(&self, event: &str, payload: T) {
        if let Some(app) = self.app.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let _ = app.emit(event, payload);
        }
    }

    pub fn status(&self) -> SimulatorRuntimeStatus {
        let ios = devices::ios_platform_status();
        let android = devices::android_platform_status();
        SimulatorRuntimeStatus {
            ios,
            android,
            active_streams: self.streams.active_keys(),
        }
    }

    pub fn shutdown_all_streams(&self) {
        self.streams.stop_all();
    }
}
