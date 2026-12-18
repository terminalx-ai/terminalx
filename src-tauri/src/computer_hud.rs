//! Compact interactive floating Dive Bar & Confirm Pill window (`computer-hud`)
//! for Terminal X Live Dive.
//!
//! Positioned top-center below any macOS display notch (`NSScreen.safeAreaInsets`),
//! always-on-top, and capture-excluded (`NSWindowSharingType::None` on macOS,
//! `WDA_EXCLUDEFROMCAPTURE` on Windows) so screenshots never capture or loop on
//! Terminal X's own controls.
//!
//! Security invariant:
//! - Confirmation resolution (`computer_hud_resolve_confirm`) is a privileged
//!   Tauri command restricted strictly to the trusted `computer-hud` (or `main`)
//!   window. MCP tools and model outputs can never invoke it, and each
//!   `confirmId` is single-use.

use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Size, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::computer_overlay::{self, DisplaySafeAreaInsets, now_epoch_ms};

/// Tauri webview window label for the interactive Dive Bar & Confirm Pill.
pub const LABEL: &str = "computer-hud";

/// Tauri event emitted whenever `HudStatusPayload` changes.
pub const STATUS_EVENT: &str = "computer_hud_status";

/// Tauri event emitted when the user clicks Approve Once or Deny in the Confirm Pill.
pub const CONFIRM_RESOLVED_EVENT: &str = "computer_hud_confirm_resolved";

/// Tauri event emitted when the user clicks Stop (`Esc×2`) on the Dive Bar.
pub const STOP_REQUESTED_EVENT: &str = "computer_hud_stop_requested";

/// Tauri event emitted when the user switches execution mode in the Dive Bar.
pub const MODE_CHANGE_REQUESTED_EVENT: &str = "computer_hud_mode_changed";

/// Tauri event emitted when the user switches capture scope in the Dive Bar.
pub const SCOPE_CHANGE_REQUESTED_EVENT: &str = "computer_hud_scope_changed";

/// Tauri event emitted when the user submits a quick command from the Dive Bar.
pub const COMMAND_SUBMITTED_EVENT: &str = "computer_hud_command_submitted";

/// Tauri event emitted when the user toggles the Dive Bar microphone control.
pub const VOICE_TOGGLE_REQUESTED_EVENT: &str = "computer_hud_voice_toggled";

/// Default compact Dive Bar logical dimensions (width, height).
pub const COMPACT_SIZE: (f64, f64) = (640.0, 56.0);

/// Expanded logical dimensions when the quick text composer is open.
pub const COMPOSER_EXPANDED_SIZE: (f64, f64) = (640.0, 120.0);

/// Expanded logical dimensions when the Confirm Pill card is active.
pub const CONFIRM_EXPANDED_SIZE: (f64, f64) = (640.0, 292.0);

/// Logical pixel breathing room below the display top edge or notch safe area.
pub const TOP_MARGIN_PX: f64 = 10.0;

/// Live operational state shown in the Dive Bar status badge.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HudActivityState {
    #[default]
    Idle,
    Listening,
    Watching,
    Driving,
    PausedTakeover,
    AwaitingConfirm,
}

/// Computer execution mode selectable from the Dive Bar.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HudExecutionMode {
    DryRun,
    #[default]
    Guide,
    Background,
    Drive,
}

impl From<HudExecutionMode> for crate::computer::policy::ComputerExecutionMode {
    fn from(mode: HudExecutionMode) -> Self {
        match mode {
            HudExecutionMode::DryRun => Self::DryRun,
            HudExecutionMode::Guide => Self::Guide,
            HudExecutionMode::Background => Self::Background,
            HudExecutionMode::Drive => Self::Drive,
        }
    }
}

/// Screen capture privacy scope toggleable from the Dive Bar.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HudCaptureScope {
    #[default]
    ActiveWindow,
    FullDisplay,
}

/// Pending destructive-action confirmation displayed in the expanded Confirm Pill.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingConfirmationPayload {
    pub confirm_id: String,
    pub summary: String,
    pub risk_reason: String,
    #[serde(default)]
    pub crop_data_url: Option<String>,
    #[serde(default)]
    pub action_label: Option<String>,
    #[serde(default)]
    pub target_app: Option<String>,
}

/// Complete Dive Bar & Confirm Pill state synchronized with the HUD webview.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HudStatusPayload {
    #[serde(default)]
    pub state: HudActivityState,
    #[serde(default)]
    pub mode: HudExecutionMode,
    #[serde(default)]
    pub scope: HudCaptureScope,
    #[serde(default)]
    pub active_app: Option<String>,
    #[serde(default)]
    pub active_window_title: Option<String>,
    #[serde(default)]
    pub pending_confirmation: Option<PendingConfirmationPayload>,
    #[serde(default)]
    pub capture_excluded: bool,
    #[serde(default)]
    pub mic_active: bool,
    #[serde(default)]
    pub status_message: Option<String>,
    #[serde(default)]
    pub safe_area_top: f64,
}

impl Default for HudStatusPayload {
    fn default() -> Self {
        Self {
            state: HudActivityState::Idle,
            mode: HudExecutionMode::Guide,
            scope: HudCaptureScope::ActiveWindow,
            active_app: None,
            active_window_title: None,
            pending_confirmation: None,
            capture_excluded: computer_overlay::capture_exclusion_supported(),
            mic_active: false,
            status_message: None,
            safe_area_top: 0.0,
        }
    }
}

/// Event payload emitted on `computer_hud_confirm_resolved` for coordinator / ConfirmGate integration.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmResolutionPayload {
    pub confirm_id: String,
    pub approved: bool,
    pub resolved_by_window: String,
    pub timestamp_ms: u64,
}

/// Event payload emitted on `computer_hud_stop_requested` for Killswitch integration.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HudStopPayload {
    pub reason: Option<String>,
    pub source_window: String,
    pub timestamp_ms: u64,
}

/// Event payload emitted on `computer_hud_mode_changed`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HudModeChangePayload {
    pub mode: HudExecutionMode,
    pub source_window: String,
    pub timestamp_ms: u64,
}

/// Event payload emitted on `computer_hud_scope_changed`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HudScopeChangePayload {
    pub scope: HudCaptureScope,
    pub source_window: String,
    pub timestamp_ms: u64,
}

/// Event payload emitted on `computer_hud_command_submitted`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HudCommandSubmittedPayload {
    pub text: String,
    pub mode: HudExecutionMode,
    pub scope: HudCaptureScope,
    pub timestamp_ms: u64,
}

/// Event payload emitted on `computer_hud_voice_toggled`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HudVoiceTogglePayload {
    pub active: bool,
    pub timestamp_ms: u64,
}

/// Computed top-center logical geometry for the HUD pill window.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HudWindowGeometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Computes notch-aware top-center placement in logical screen coordinates.
pub fn compute_top_center_geometry(
    monitor_origin_x: f64,
    monitor_origin_y: f64,
    monitor_width: f64,
    monitor_height: f64,
    safe_area_top: f64,
    pill_width: f64,
    pill_height: f64,
) -> HudWindowGeometry {
    let safe_top = if safe_area_top.is_finite() && safe_area_top > 0.0 {
        safe_area_top
    } else {
        0.0
    };
    let max_width = (monitor_width - 16.0).max(240.0);
    let max_height = (monitor_height - safe_top - TOP_MARGIN_PX - 16.0).max(48.0);
    let width = pill_width.clamp(240.0, max_width);
    let height = pill_height.clamp(48.0, max_height);
    let x = monitor_origin_x + ((monitor_width - width) / 2.0).max(0.0);
    let y = monitor_origin_y + safe_top + TOP_MARGIN_PX;
    HudWindowGeometry { x, y, width, height }
}

/// Desired pill dimensions for the current HUD state and composer expansion.
pub fn desired_window_size(status: &HudStatusPayload, composer_expanded: bool) -> (f64, f64) {
    if status.pending_confirmation.is_some() {
        CONFIRM_EXPANDED_SIZE
    } else if composer_expanded {
        COMPOSER_EXPANDED_SIZE
    } else {
        COMPACT_SIZE
    }
}

/// Validates that an optional screenshot crop URL uses a safe inline image data URI.
pub fn sanitize_crop_data_url(url: Option<String>) -> Option<String> {
    let value = url?.trim().to_string();
    let allowed = value.starts_with("data:image/png;base64,")
        || value.starts_with("data:image/jpeg;base64,")
        || value.starts_with("data:image/webp;base64,");
    if allowed { Some(value) } else { None }
}

/// Thread-safe store backing the Dive Bar & Confirm Pill window.
#[derive(Default)]
pub struct ComputerHudState {
    inner: Mutex<HudStore>,
}

struct HudStore {
    status: HudStatusPayload,
    composer_expanded: bool,
    safe_area_insets: DisplaySafeAreaInsets,
}

impl Default for HudStore {
    fn default() -> Self {
        Self {
            status: HudStatusPayload::default(),
            composer_expanded: false,
            safe_area_insets: DisplaySafeAreaInsets::default(),
        }
    }
}

static HUD_STATE: LazyLock<ComputerHudState> = LazyLock::new(ComputerHudState::default);

impl ComputerHudState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn snapshot(&self) -> HudStatusPayload {
        self.inner.lock().unwrap().status.clone()
    }

    pub fn set_window_metrics(&self, capture_excluded: bool, insets: DisplaySafeAreaInsets) -> HudStatusPayload {
        let mut store = self.inner.lock().unwrap();
        store.safe_area_insets = insets.sanitized();
        store.status.capture_excluded = capture_excluded;
        store.status.safe_area_top = store.safe_area_insets.notch_top_offset();
        store.status.clone()
    }

    pub fn update_status(&self, mut next: HudStatusPayload) -> (HudStatusPayload, bool) {
        let mut store = self.inner.lock().unwrap();
        if let Some(ref mut pending) = next.pending_confirmation {
            pending.crop_data_url = sanitize_crop_data_url(pending.crop_data_url.take());
            next.state = HudActivityState::AwaitingConfirm;
        }
        if next.safe_area_top <= 0.0 {
            next.safe_area_top = store.safe_area_insets.notch_top_offset();
        }
        next.capture_excluded = store.status.capture_excluded || next.capture_excluded;
        store.status = next.clone();
        (next, store.composer_expanded)
    }

    pub fn set_mode(&self, mode: HudExecutionMode) -> HudStatusPayload {
        let mut store = self.inner.lock().unwrap();
        store.status.mode = mode;
        store.status.clone()
    }

    pub fn set_scope(&self, scope: HudCaptureScope) -> HudStatusPayload {
        let mut store = self.inner.lock().unwrap();
        store.status.scope = scope;
        store.status.clone()
    }

    pub fn set_mic_active(&self, active: bool) -> HudStatusPayload {
        let mut store = self.inner.lock().unwrap();
        store.status.mic_active = active;
        if active && store.status.state == HudActivityState::Idle {
            store.status.state = HudActivityState::Listening;
        } else if !active && store.status.state == HudActivityState::Listening {
            store.status.state = HudActivityState::Idle;
        }
        store.status.clone()
    }

    pub fn set_composer_expanded(&self, expanded: bool) -> (HudStatusPayload, bool) {
        let mut store = self.inner.lock().unwrap();
        store.composer_expanded = expanded;
        (store.status.clone(), store.composer_expanded)
    }

    /// Atomically consumes a matching `pending_confirmation` by `confirm_id`.
    /// Rejects empty, missing, or mismatched IDs so confirmations cannot be
    /// forged or replayed.
    pub fn resolve_confirmation(
        &self,
        confirm_id: &str,
        approved: bool,
        resolved_by_window: &str,
        now_ms: u64,
    ) -> Result<(ConfirmResolutionPayload, HudStatusPayload, bool), String> {
        let trimmed = confirm_id.trim();
        if trimmed.is_empty() {
            return Err("Confirmation ID cannot be empty.".into());
        }
        let mut store = self.inner.lock().unwrap();
        let Some(pending) = store.status.pending_confirmation.as_ref() else {
            return Err("No pending confirmation is waiting for approval.".into());
        };
        if pending.confirm_id != trimmed {
            return Err("Confirmation ID does not match the active pending action.".into());
        }
        store.status.pending_confirmation = None;
        store.status.state = if approved {
            HudActivityState::Driving
        } else {
            HudActivityState::Idle
        };
        store.status.status_message = Some(if approved {
            "Approved once".into()
        } else {
            "Action denied".into()
        });
        let resolution = ConfirmResolutionPayload {
            confirm_id: trimmed.to_string(),
            approved,
            resolved_by_window: resolved_by_window.to_string(),
            timestamp_ms: now_ms,
        };
        Ok((resolution, store.status.clone(), store.composer_expanded))
    }

    /// Stops any active session, clears pending confirmation, and transitions
    /// the HUD to `idle`.
    pub fn stop(
        &self,
        reason: Option<String>,
        source_window: &str,
        now_ms: u64,
    ) -> (HudStopPayload, HudStatusPayload, bool) {
        let mut store = self.inner.lock().unwrap();
        store.status.state = HudActivityState::Idle;
        store.status.mic_active = false;
        store.status.pending_confirmation = None;
        store.status.status_message = reason.clone().or_else(|| Some("Stopped".into()));
        let event = HudStopPayload {
            reason,
            source_window: source_window.to_string(),
            timestamp_ms: now_ms,
        };
        (event, store.status.clone(), store.composer_expanded)
    }
}

/// Global HUD state accessor for coordinator integration and Tauri commands.
pub fn global_state() -> &'static ComputerHudState {
    &HUD_STATE
}

/// Only the HUD window itself or the main TerminalX window may invoke
/// privileged HUD control and confirmation commands.
pub fn require_trusted_hud_caller(label: &str) -> Result<(), String> {
    if matches!(label, LABEL | "main") {
        Ok(())
    } else {
        Err("Only the TerminalX Live Dive HUD or main window can resolve confirmations or control the Dive Bar.".into())
    }
}

// ------------------------------------------------------------------ windowing

fn active_monitor_logical_bounds(app: &AppHandle) -> (f64, f64, f64, f64) {
    let monitor = app
        .get_webview_window("main")
        .and_then(|window| window.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return (0.0, 0.0, 1440.0, 900.0);
    };
    let scale = monitor.scale_factor().max(1.0);
    let pos = monitor.position();
    let size = monitor.size();
    (
        pos.x as f64 / scale,
        pos.y as f64 / scale,
        size.width as f64 / scale,
        size.height as f64 / scale,
    )
}

fn position_hud_window(app: &AppHandle, window: &WebviewWindow, status: &HudStatusPayload, composer_expanded: bool) {
    let (mx, my, mw, mh) = active_monitor_logical_bounds(app);
    let insets = computer_overlay::read_safe_area_insets(window);
    let safe_top = insets.notch_top_offset().max(status.safe_area_top);
    let (pill_w, pill_h) = desired_window_size(status, composer_expanded);
    let geom = compute_top_center_geometry(mx, my, mw, mh, safe_top, pill_w, pill_h);
    let _ = window.set_size(Size::Logical(LogicalSize::new(geom.width, geom.height)));
    let _ = window.set_position(Position::Logical(LogicalPosition::new(geom.x, geom.y)));
}

fn build_hud_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    let (mx, my, mw, mh) = active_monitor_logical_bounds(app);
    let status = HUD_STATE.snapshot();
    let (pill_w, pill_h) = desired_window_size(&status, false);
    let initial = compute_top_center_geometry(mx, my, mw, mh, status.safe_area_top, pill_w, pill_h);

    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("computer-hud.html".into()))
        .title("TerminalX Live Dive")
        .position(initial.x, initial.y)
        .inner_size(initial.width, initial.height)
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .transparent(true)
        .shadow(false)
        .visible(false)
        .on_navigation(crate::is_allowed_webview_navigation)
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
        .build()
        .map_err(|error| error.to_string())?;

    let (capture_excluded, insets) = match computer_overlay::configure_capture_excluded_window(&window) {
        Ok(result) => result,
        Err(error) => {
            log::warn!("computer HUD capture exclusion failed: {error}");
            (false, computer_overlay::read_safe_area_insets(&window))
        }
    };
    let updated = HUD_STATE.set_window_metrics(capture_excluded, insets);
    position_hud_window(app, &window, &updated, false);
    Ok(window)
}

fn announce_status(app: &AppHandle, status: &HudStatusPayload) {
    let _ = app.emit(STATUS_EVENT, status);
}

/// Shows the Dive Bar HUD top-center below the notch with capture exclusion.
pub fn show(app: &AppHandle) -> Result<HudStatusPayload, String> {
    let window = match app.get_webview_window(LABEL) {
        Some(existing) => {
            let (capture_excluded, insets) = computer_overlay::configure_capture_excluded_window(&existing)
                .unwrap_or_else(|_| (computer_overlay::capture_exclusion_supported(), computer_overlay::read_safe_area_insets(&existing)));
            let updated = HUD_STATE.set_window_metrics(capture_excluded, insets);
            let expanded = HUD_STATE.inner.lock().unwrap().composer_expanded;
            position_hud_window(app, &existing, &updated, expanded);
            existing
        }
        None => build_hud_window(app)?,
    };
    window.show().map_err(|error| error.to_string())?;
    let snapshot = HUD_STATE.snapshot();
    announce_status(app, &snapshot);
    Ok(snapshot)
}

/// Hides the Dive Bar HUD window.
pub fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
}

/// Updates the Dive Bar status, resizes/repositions for Confirm Pill if needed,
/// and broadcasts `computer_hud_status`.
pub fn update_status(app: &AppHandle, status: HudStatusPayload) -> Result<HudStatusPayload, String> {
    let has_confirm = status.pending_confirmation.is_some();
    let (updated, composer_expanded) = HUD_STATE.update_status(status);
    if has_confirm {
        let _ = show(app)?;
    }
    if let Some(window) = app.get_webview_window(LABEL) {
        position_hud_window(app, &window, &updated, composer_expanded);
    }
    announce_status(app, &updated);
    Ok(updated)
}

// ------------------------------------------------------------------ commands

#[tauri::command]
pub async fn computer_hud_show(app: AppHandle, window: WebviewWindow) -> Result<HudStatusPayload, String> {
    require_trusted_hud_caller(window.label())?;
    show(&app)
}

#[tauri::command]
pub fn computer_hud_hide(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_trusted_hud_caller(window.label())?;
    hide(&app);
    Ok(())
}

#[tauri::command]
pub fn computer_hud_status(window: WebviewWindow) -> Result<HudStatusPayload, String> {
    require_trusted_hud_caller(window.label())?;
    Ok(HUD_STATE.snapshot())
}

#[tauri::command]
pub async fn computer_hud_update_status(
    app: AppHandle,
    window: WebviewWindow,
    status: HudStatusPayload,
) -> Result<HudStatusPayload, String> {
    require_trusted_hud_caller(window.label())?;
    update_status(&app, status)
}

#[tauri::command]
pub fn computer_hud_resolve_confirm(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    confirm_id: String,
    approved: bool,
) -> Result<ConfirmResolutionPayload, String> {
    require_trusted_hud_caller(window.label())?;
    let (resolution, status, composer_expanded) =
        HUD_STATE.resolve_confirmation(&confirm_id, approved, window.label(), now_epoch_ms())?;
    if let Err(err) = state
        .computer
        .resolve_confirmation_from_privileged_ui(&confirm_id, approved)
    {
        if err.code != "confirmation_not_found" {
            return Err(err.to_string());
        }
    }
    if let Some(hud_window) = app.get_webview_window(LABEL) {
        position_hud_window(&app, &hud_window, &status, composer_expanded);
    }
    let _ = app.emit(CONFIRM_RESOLVED_EVENT, &resolution);
    announce_status(&app, &status);
    Ok(resolution)
}

#[tauri::command]
pub fn computer_hud_stop(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    reason: Option<String>,
) -> Result<HudStopPayload, String> {
    require_trusted_hud_caller(window.label())?;
    let (event, status, composer_expanded) = HUD_STATE.stop(reason, window.label(), now_epoch_ms());
    let stop_reason = event
        .reason
        .clone()
        .unwrap_or_else(|| "Stopped from Dive Bar HUD".to_string());
    state.computer.abort(stop_reason.clone());
    state.live_dive.stop_from_panic(&app, &stop_reason);
    crate::computer_overlay::clear(&app);
    if let Some(hud_window) = app.get_webview_window(LABEL) {
        position_hud_window(&app, &hud_window, &status, composer_expanded);
    }
    let _ = app.emit(STOP_REQUESTED_EVENT, &event);
    announce_status(&app, &status);
    Ok(event)
}

#[tauri::command]
pub fn computer_hud_set_mode(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    mode: HudExecutionMode,
) -> Result<HudStatusPayload, String> {
    require_trusted_hud_caller(window.label())?;
    let status = HUD_STATE.set_mode(mode);
    state.computer.set_execution_mode(mode.into());
    state.live_dive.note_hud_mode_changed(mode);
    let event = HudModeChangePayload {
        mode,
        source_window: window.label().to_string(),
        timestamp_ms: now_epoch_ms(),
    };
    let _ = app.emit(MODE_CHANGE_REQUESTED_EVENT, &event);
    announce_status(&app, &status);
    Ok(status)
}

#[tauri::command]
pub fn computer_hud_set_scope(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    scope: HudCaptureScope,
) -> Result<HudStatusPayload, String> {
    require_trusted_hud_caller(window.label())?;
    let status = HUD_STATE.set_scope(scope);
    state.live_dive.note_hud_scope_changed(scope);
    let event = HudScopeChangePayload {
        scope,
        source_window: window.label().to_string(),
        timestamp_ms: now_epoch_ms(),
    };
    let _ = app.emit(SCOPE_CHANGE_REQUESTED_EVENT, &event);
    announce_status(&app, &status);
    Ok(status)
}

#[tauri::command]
pub fn computer_hud_toggle_voice(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    active: bool,
) -> Result<HudStatusPayload, String> {
    require_trusted_hud_caller(window.label())?;
    let status = HUD_STATE.set_mic_active(active);
    let event = HudVoiceTogglePayload {
        active,
        timestamp_ms: now_epoch_ms(),
    };
    let _ = app.emit(VOICE_TOGGLE_REQUESTED_EVENT, &event);
    announce_status(&app, &status);
    let live_dive = std::sync::Arc::clone(&state.live_dive);
    tauri::async_runtime::spawn(async move {
        if let Err(err) = live_dive.set_mic(active).await {
            log::warn!("live dive mic toggle from HUD failed: {err}");
        }
    });
    Ok(status)
}

#[tauri::command]
pub fn computer_hud_submit_command(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    text: String,
) -> Result<HudCommandSubmittedPayload, String> {
    require_trusted_hud_caller(window.label())?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("Command text cannot be empty.".into());
    }
    let snapshot = HUD_STATE.snapshot();
    let payload = HudCommandSubmittedPayload {
        text: trimmed.to_string(),
        mode: snapshot.mode,
        scope: snapshot.scope,
        timestamp_ms: now_epoch_ms(),
    };
    let _ = app.emit(COMMAND_SUBMITTED_EVENT, &payload);
    let live_dive = std::sync::Arc::clone(&state.live_dive);
    let command_text = payload.text.clone();
    let mode = payload.mode;
    let scope = payload.scope;
    tauri::async_runtime::spawn(async move {
        if let Err(err) = live_dive.handle_hud_command(command_text, mode, scope).await {
            log::warn!("live dive command from HUD failed: {err}");
        }
    });
    Ok(payload)
}

#[tauri::command]
pub fn computer_hud_set_expanded(
    app: AppHandle,
    window: WebviewWindow,
    expanded: bool,
) -> Result<(), String> {
    require_trusted_hud_caller(window.label())?;
    let (status, composer_expanded) = HUD_STATE.set_composer_expanded(expanded);
    if let Some(hud_window) = app.get_webview_window(LABEL) {
        position_hud_window(&app, &hud_window, &status, composer_expanded);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hud_status_payload_serializes_expected_wire_names() {
        let payload = HudStatusPayload {
            state: HudActivityState::AwaitingConfirm,
            mode: HudExecutionMode::DryRun,
            scope: HudCaptureScope::ActiveWindow,
            active_app: Some("Safari".into()),
            active_window_title: Some("Checkout".into()),
            pending_confirmation: Some(PendingConfirmationPayload {
                confirm_id: "cfm-123".into(),
                summary: "Click Place Order ($49.00)".into(),
                risk_reason: "Financial checkout action".into(),
                crop_data_url: Some("data:image/png;base64,AAAA".into()),
                action_label: Some("click".into()),
                target_app: Some("Safari".into()),
            }),
            capture_excluded: true,
            mic_active: false,
            status_message: Some("Waiting for your confirmation".into()),
            safe_area_top: 37.0,
        };

        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["state"], "awaiting_confirm");
        assert_eq!(json["mode"], "dryRun");
        assert_eq!(json["scope"], "activeWindow");
        assert_eq!(json["activeApp"], "Safari");
        assert_eq!(json["pendingConfirmation"]["confirmId"], "cfm-123");
        assert_eq!(json["pendingConfirmation"]["summary"], "Click Place Order ($49.00)");
        assert_eq!(json["pendingConfirmation"]["riskReason"], "Financial checkout action");
        assert_eq!(json["pendingConfirmation"]["cropDataUrl"], "data:image/png;base64,AAAA");
        assert_eq!(json["safeAreaTop"], 37.0);

        let decoded: HudStatusPayload = serde_json::from_value(json).unwrap();
        assert_eq!(decoded, payload);

        // Verify paused_takeover and fullDisplay variants as well.
        assert_eq!(
            serde_json::to_value(HudActivityState::PausedTakeover).unwrap(),
            "paused_takeover"
        );
        assert_eq!(
            serde_json::to_value(HudCaptureScope::FullDisplay).unwrap(),
            "fullDisplay"
        );
    }

    #[test]
    fn notch_aware_top_center_geometry_clears_camera_housing_and_clamps() {
        let macbook = compute_top_center_geometry(0.0, 0.0, 1512.0, 982.0, 37.0, 640.0, 56.0);
        assert_eq!(macbook.x, 436.0);
        assert_eq!(macbook.y, 47.0);
        assert_eq!(macbook.width, 640.0);
        assert_eq!(macbook.height, 56.0);

        // External display with negative/NaN inset on secondary monitor to the right.
        let external = compute_top_center_geometry(1512.0, 0.0, 1920.0, 1080.0, f64::NAN, 640.0, 292.0);
        assert_eq!(external.x, 1512.0 + 640.0);
        assert_eq!(external.y, TOP_MARGIN_PX);
        assert_eq!(external.height, 292.0);

        // Narrow display clamps pill width inside monitor bounds.
        let narrow = compute_top_center_geometry(0.0, 0.0, 500.0, 400.0, 0.0, 640.0, 56.0);
        assert_eq!(narrow.width, 484.0);
        assert_eq!(narrow.x, 8.0);
    }

    #[test]
    fn confirmation_resolution_is_single_use_and_validates_id() {
        let state = ComputerHudState::new();
        let (updated, _) = state.update_status(HudStatusPayload {
            state: HudActivityState::Driving,
            mode: HudExecutionMode::Drive,
            pending_confirmation: Some(PendingConfirmationPayload {
                confirm_id: "cfm-once".into(),
                summary: "Delete ~/Downloads/archive.zip".into(),
                risk_reason: "Destructive file deletion".into(),
                crop_data_url: Some("javascript:alert(1)".into()),
                action_label: None,
                target_app: Some("Finder".into()),
            }),
            ..Default::default()
        });
        // Malicious non-image data URL is stripped, state coerced to awaiting_confirm.
        assert_eq!(updated.state, HudActivityState::AwaitingConfirm);
        assert_eq!(updated.pending_confirmation.as_ref().unwrap().crop_data_url, None);

        // Wrong ID and empty ID are rejected.
        assert!(state.resolve_confirmation("", true, LABEL, 1_000).is_err());
        assert!(state.resolve_confirmation("cfm-other", true, LABEL, 1_000).is_err());

        // Matching ID succeeds once and clears pending confirmation.
        let (resolution, next_status, _) = state
            .resolve_confirmation("cfm-once", true, LABEL, 1_050)
            .expect("expected valid resolution");
        assert_eq!(resolution.confirm_id, "cfm-once");
        assert!(resolution.approved);
        assert_eq!(resolution.resolved_by_window, LABEL);
        assert_eq!(next_status.state, HudActivityState::Driving);
        assert!(next_status.pending_confirmation.is_none());

        // Replay is rejected.
        assert!(state.resolve_confirmation("cfm-once", true, LABEL, 1_100).is_err());
    }

    #[test]
    fn stop_resets_state_and_clears_pending_confirmation() {
        let state = ComputerHudState::new();
        state.update_status(HudStatusPayload {
            state: HudActivityState::AwaitingConfirm,
            mic_active: true,
            pending_confirmation: Some(PendingConfirmationPayload {
                confirm_id: "cfm-stop".into(),
                summary: "Send email".into(),
                risk_reason: "External communication".into(),
                crop_data_url: None,
                action_label: None,
                target_app: Some("Mail".into()),
            }),
            ..Default::default()
        });

        let (event, after, _) = state.stop(Some("Esc×2".into()), LABEL, 2_000);
        assert_eq!(event.reason.as_deref(), Some("Esc×2"));
        assert_eq!(after.state, HudActivityState::Idle);
        assert!(!after.mic_active);
        assert!(after.pending_confirmation.is_none());
    }

    #[test]
    fn only_trusted_windows_may_invoke_hud_commands() {
        assert!(require_trusted_hud_caller(LABEL).is_ok());
        assert!(require_trusted_hud_caller("main").is_ok());
        assert!(require_trusted_hud_caller("floating").is_err());
        assert!(require_trusted_hud_caller("chat-abc").is_err());
        assert!(require_trusted_hud_caller(computer_overlay::LABEL).is_err());
    }
}
