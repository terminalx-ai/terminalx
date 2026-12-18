//! Full-screen click-through, capture-excluded desktop annotation overlay for
//! Terminal X Live Dive (`computer-overlay`).
//!
//! Renders animated agent cursor trails, click ripples, target bounding boxes,
//! Set-of-Mark (SoM) numbered element badges, and Guide / "Show Me" callouts
//! without stealing focus, intercepting pointer input, or polluting screenshots
//! taken by the agent.
//!
//! Capture exclusion:
//! - **macOS**: sets `NSWindowSharingType::None` (`NSWindow.setSharingType`) so
//!   `SCStream` / `CGWindowListCreateImage` omit the overlay window, joins all
//!   Spaces including full-screen Spaces (`CanJoinAllSpaces | FullScreenAuxiliary`),
//!   and reads `NSScreen.safeAreaInsets` for notch-aware layout.
//! - **Windows**: sets `WDA_EXCLUDEFROMCAPTURE` via `SetWindowDisplayAffinity`.
//! - **Linux**: `capture_exclusion_supported()` returns `false`; screen capture
//!   masks or skips overlay geometry by window bounds/XID.

use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Size, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// Tauri webview window label for the full-screen annotation overlay.
pub const LABEL: &str = "computer-overlay";

/// Tauri event emitted to the overlay webview whenever the active frame changes.
pub const UPDATE_EVENT: &str = "computer_overlay_update";

/// Default lifetime for transient overlay items when callers omit `ttlMs`.
pub const DEFAULT_TTL_MS: u64 = 4_000;

/// Default lifetime for cursor trail points so trails fade crisply.
pub const DEFAULT_CURSOR_TTL_MS: u64 = 1_600;

/// Upper bound on any single item TTL so stale annotations never linger forever.
pub const MAX_TTL_MS: u64 = 60_000;

/// Maximum cursor trail points retained in one frame.
pub const MAX_CURSOR_TRAIL_POINTS: usize = 64;

fn default_ttl_ms() -> u64 {
    DEFAULT_TTL_MS
}

fn default_cursor_ttl_ms() -> u64 {
    DEFAULT_CURSOR_TTL_MS
}

/// Safe-area insets (logical points) reported by the active display — notably
/// the top camera housing ("notch") height on MacBook displays.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DisplaySafeAreaInsets {
    pub top: f64,
    pub left: f64,
    pub bottom: f64,
    pub right: f64,
}

impl DisplaySafeAreaInsets {
    /// Returns a sanitized non-negative top notch offset in logical pixels.
    pub fn notch_top_offset(&self) -> f64 {
        sanitize_inset(self.top)
    }

    /// Returns a copy with negative or non-finite values clamped to `0.0`.
    pub fn sanitized(&self) -> Self {
        Self {
            top: sanitize_inset(self.top),
            left: sanitize_inset(self.left),
            bottom: sanitize_inset(self.bottom),
            right: sanitize_inset(self.right),
        }
    }
}

fn sanitize_inset(value: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        0.0
    }
}

/// Kind of action represented by a cursor trail sample.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CursorActionKind {
    #[default]
    Move,
    Click,
    DoubleClick,
    RightClick,
    Drag,
    Type,
    Scroll,
}

/// A timestamped cursor position and optional click/action pulse on the overlay.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CursorTrailPoint {
    pub x: f64,
    pub y: f64,
    pub timestamp_ms: u64,
    #[serde(default)]
    pub action: CursorActionKind,
    #[serde(default = "default_cursor_ttl_ms")]
    pub ttl_ms: u64,
}

/// Semantic visual tone for target highlight bounding boxes.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HighlightTone {
    #[default]
    Info,
    Action,
    Guide,
    Warning,
    Destructive,
}

/// A highlighted target rectangle (bounding box) drawn on the desktop overlay.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TargetHighlight {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub tone: HighlightTone,
    pub created_at_ms: u64,
    #[serde(default = "default_ttl_ms")]
    pub ttl_ms: u64,
}

/// A numbered Set-of-Mark (SoM) grounding badge anchored to a UI element.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SomBadge {
    pub index: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    pub created_at_ms: u64,
    #[serde(default = "default_ttl_ms")]
    pub ttl_ms: u64,
}

/// Preferred tooltip placement relative to the callout target point.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CalloutAnchor {
    #[default]
    Auto,
    Top,
    Bottom,
    Left,
    Right,
}

/// A Guide / "Show Me" instructional callout pointing to a screen target.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GuideCallout {
    pub id: String,
    pub target_x: f64,
    pub target_y: f64,
    #[serde(default)]
    pub target_width: Option<f64>,
    #[serde(default)]
    pub target_height: Option<f64>,
    pub title: String,
    pub instruction: String,
    #[serde(default)]
    pub step_number: Option<u32>,
    #[serde(default)]
    pub anchor: CalloutAnchor,
    pub created_at_ms: u64,
    #[serde(default = "default_ttl_ms")]
    pub ttl_ms: u64,
}

/// Complete snapshot of all annotations currently visible on the overlay canvas.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayFrame {
    #[serde(default)]
    pub seq: u64,
    #[serde(default)]
    pub timestamp_ms: u64,
    #[serde(default)]
    pub viewport_width: f64,
    #[serde(default)]
    pub viewport_height: f64,
    #[serde(default)]
    pub safe_area_insets: DisplaySafeAreaInsets,
    #[serde(default)]
    pub capture_excluded: bool,
    #[serde(default)]
    pub cursor_trail: Vec<CursorTrailPoint>,
    #[serde(default)]
    pub highlights: Vec<TargetHighlight>,
    #[serde(default)]
    pub som_badges: Vec<SomBadge>,
    #[serde(default)]
    pub callouts: Vec<GuideCallout>,
}

/// Capability report exposed to the UI and host diagnostics.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayCapabilities {
    pub capture_exclusion_supported: bool,
    pub click_through_fail_closed: bool,
    pub platform: String,
}

/// Returns `true` on platforms where OS-level window capture exclusion is wired
/// (`NSWindowSharingType::None` on macOS, `WDA_EXCLUDEFROMCAPTURE` on Windows).
pub fn capture_exclusion_supported() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

/// Returns a structured capabilities summary for the current platform.
pub fn capabilities() -> OverlayCapabilities {
    OverlayCapabilities {
        capture_exclusion_supported: capture_exclusion_supported(),
        click_through_fail_closed: true,
        platform: std::env::consts::OS.to_string(),
    }
}

/// Clamps an item TTL into `[0, MAX_TTL_MS]`.
pub fn clamp_ttl_ms(ttl_ms: u64) -> u64 {
    ttl_ms.min(MAX_TTL_MS)
}

/// Returns `true` when an annotation created at `created_at_ms` with `ttl_ms`
/// has reached or passed its expiry at `now_ms`.
pub fn is_expired(created_at_ms: u64, ttl_ms: u64, now_ms: u64) -> bool {
    let clamped = clamp_ttl_ms(ttl_ms);
    if clamped == 0 {
        return true;
    }
    now_ms.saturating_sub(created_at_ms) >= clamped
}

/// Current epoch timestamp in milliseconds.
pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

impl OverlayFrame {
    /// Removes all expired cursor trail points, highlights, SoM badges, and
    /// Guide callouts at `now_ms`. Returns the number of pruned elements.
    pub fn prune_expired(&mut self, now_ms: u64) -> usize {
        let before = self.item_count();
        self.cursor_trail.retain(|point| !is_expired(point.timestamp_ms, point.ttl_ms, now_ms));
        if self.cursor_trail.len() > MAX_CURSOR_TRAIL_POINTS {
            let excess = self.cursor_trail.len() - MAX_CURSOR_TRAIL_POINTS;
            self.cursor_trail.drain(0..excess);
        }
        self.highlights.retain(|item| !is_expired(item.created_at_ms, item.ttl_ms, now_ms));
        self.som_badges.retain(|item| !is_expired(item.created_at_ms, item.ttl_ms, now_ms));
        self.callouts.retain(|item| !is_expired(item.created_at_ms, item.ttl_ms, now_ms));
        before.saturating_sub(self.item_count())
    }

    /// Total number of renderable items across all overlay layers.
    pub fn item_count(&self) -> usize {
        self.cursor_trail.len() + self.highlights.len() + self.som_badges.len() + self.callouts.len()
    }

    /// Returns `true` when there are no active annotations in this frame.
    pub fn is_empty(&self) -> bool {
        self.item_count() == 0
    }

    /// Earliest epoch millisecond at which at least one active item expires.
    pub fn next_expiry_ms(&self) -> Option<u64> {
        let cursor = self
            .cursor_trail
            .iter()
            .map(|item| item.timestamp_ms.saturating_add(clamp_ttl_ms(item.ttl_ms)));
        let highlights = self
            .highlights
            .iter()
            .map(|item| item.created_at_ms.saturating_add(clamp_ttl_ms(item.ttl_ms)));
        let badges = self
            .som_badges
            .iter()
            .map(|item| item.created_at_ms.saturating_add(clamp_ttl_ms(item.ttl_ms)));
        let callouts = self
            .callouts
            .iter()
            .map(|item| item.created_at_ms.saturating_add(clamp_ttl_ms(item.ttl_ms)));
        cursor.chain(highlights).chain(badges).chain(callouts).min()
    }
}

/// Thread-safe overlay state holding the latest frame, display safe-area
/// insets, and monotonic sequence counter.
#[derive(Default)]
pub struct ComputerOverlayState {
    inner: Mutex<OverlayStore>,
}

#[derive(Default)]
struct OverlayStore {
    seq: u64,
    frame: OverlayFrame,
    safe_area_insets: DisplaySafeAreaInsets,
    capture_excluded: bool,
    viewport_width: f64,
    viewport_height: f64,
}

static OVERLAY_STATE: LazyLock<ComputerOverlayState> = LazyLock::new(ComputerOverlayState::default);

impl ComputerOverlayState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records the display geometry, notch safe-area insets, and capture
    /// exclusion status observed when configuring the native window.
    pub fn set_window_metrics(
        &self,
        viewport_width: f64,
        viewport_height: f64,
        safe_area_insets: DisplaySafeAreaInsets,
        capture_excluded: bool,
    ) {
        let mut store = self.inner.lock().unwrap();
        store.viewport_width = viewport_width.max(0.0);
        store.viewport_height = viewport_height.max(0.0);
        store.safe_area_insets = safe_area_insets.sanitized();
        store.capture_excluded = capture_excluded;
        store.frame.viewport_width = store.viewport_width;
        store.frame.viewport_height = store.viewport_height;
        store.frame.safe_area_insets = store.safe_area_insets;
        store.frame.capture_excluded = capture_excluded;
    }

    /// Returns the latest sanitized safe-area insets observed for the display.
    pub fn safe_area_insets(&self) -> DisplaySafeAreaInsets {
        self.inner.lock().unwrap().safe_area_insets
    }

    /// Replaces the current frame, prunes expired items at `now_ms`, stamps
    /// sequence/display metadata, and returns the resulting frame.
    pub fn update_frame(&self, mut frame: OverlayFrame, now_ms: u64) -> OverlayFrame {
        let mut store = self.inner.lock().unwrap();
        store.seq = store.seq.saturating_add(1);
        frame.seq = store.seq;
        if frame.timestamp_ms == 0 {
            frame.timestamp_ms = now_ms;
        }
        if frame.viewport_width <= 0.0 {
            frame.viewport_width = store.viewport_width;
        }
        if frame.viewport_height <= 0.0 {
            frame.viewport_height = store.viewport_height;
        }
        if frame.safe_area_insets == DisplaySafeAreaInsets::default() {
            frame.safe_area_insets = store.safe_area_insets;
        } else {
            frame.safe_area_insets = frame.safe_area_insets.sanitized();
        }
        frame.capture_excluded = store.capture_excluded || frame.capture_excluded;
        frame.prune_expired(now_ms);
        store.frame = frame.clone();
        frame
    }

    /// Prunes expired items at `now_ms` and returns `Some(frame)` only if items
    /// were removed (and `expected_seq` still matches when provided).
    pub fn prune_if_changed(&self, now_ms: u64, expected_seq: Option<u64>) -> Option<OverlayFrame> {
        let mut store = self.inner.lock().unwrap();
        if let Some(seq) = expected_seq {
            if store.seq != seq {
                return None;
            }
        }
        let removed = store.frame.prune_expired(now_ms);
        if removed == 0 {
            return None;
        }
        store.seq = store.seq.saturating_add(1);
        store.frame.seq = store.seq;
        store.frame.timestamp_ms = now_ms;
        Some(store.frame.clone())
    }

    /// Clears every annotation layer and returns the empty frame.
    pub fn clear(&self, now_ms: u64) -> OverlayFrame {
        let mut store = self.inner.lock().unwrap();
        store.seq = store.seq.saturating_add(1);
        store.frame = OverlayFrame {
            seq: store.seq,
            timestamp_ms: now_ms,
            viewport_width: store.viewport_width,
            viewport_height: store.viewport_height,
            safe_area_insets: store.safe_area_insets,
            capture_excluded: store.capture_excluded,
            cursor_trail: Vec::new(),
            highlights: Vec::new(),
            som_badges: Vec::new(),
            callouts: Vec::new(),
        };
        store.frame.clone()
    }

    /// Returns a snapshot of the current frame, pruned at `now_ms`.
    pub fn snapshot(&self, now_ms: u64) -> OverlayFrame {
        let mut store = self.inner.lock().unwrap();
        let mut frame = store.frame.clone();
        frame.prune_expired(now_ms);
        store.frame = frame.clone();
        frame
    }
}

/// Global overlay state accessor for coordinator integration and Tauri commands.
pub fn global_state() -> &'static ComputerOverlayState {
    &OVERLAY_STATE
}

// ------------------------------------------------------------------ platform

/// Configures capture exclusion and all-spaces behavior on a Tauri window, and
/// returns `(capture_excluded, safe_area_insets)`. Shared by `computer-overlay`
/// and `computer-hud`.
pub(crate) fn configure_capture_excluded_window(window: &WebviewWindow) -> Result<(bool, DisplaySafeAreaInsets), String> {
    platform::configure_window(window)
}

/// Reads the display safe-area insets for the screen hosting `window`.
pub(crate) fn read_safe_area_insets(window: &WebviewWindow) -> DisplaySafeAreaInsets {
    platform::read_safe_area_insets(window)
}

#[cfg(target_os = "macos")]
mod platform {
    use std::sync::mpsc;
    use std::time::Duration;

    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior, NSWindowSharingType};
    use tauri::WebviewWindow;

    use super::DisplaySafeAreaInsets;

    fn configure_ns_window(window: &WebviewWindow) -> Result<(bool, DisplaySafeAreaInsets), String> {
        let pointer = window.ns_window().map_err(|error| error.to_string())?;
        if pointer.is_null() {
            return Err("overlay NSWindow pointer was null".into());
        }
        // SAFETY: Tauri hands out the live NSWindow pointer for an existing
        // window, and callers invoke this strictly on the AppKit main thread.
        let ns_window = unsafe { &*(pointer as *const NSWindow) };
        ns_window.setSharingType(NSWindowSharingType::None);
        ns_window.setCollectionBehavior(
            ns_window.collectionBehavior()
                | NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::FullScreenAuxiliary,
        );
        let insets = ns_window
            .screen()
            .map(|screen| {
                let raw = screen.safeAreaInsets();
                DisplaySafeAreaInsets {
                    top: raw.top,
                    left: raw.left,
                    bottom: raw.bottom,
                    right: raw.right,
                }
                .sanitized()
            })
            .unwrap_or_default();
        Ok((true, insets))
    }

    pub fn configure_window(window: &WebviewWindow) -> Result<(bool, DisplaySafeAreaInsets), String> {
        if MainThreadMarker::new().is_some() {
            return configure_ns_window(window);
        }
        let target = window.clone();
        let (tx, rx) = mpsc::channel();
        window
            .run_on_main_thread(move || {
                let _ = tx.send(configure_ns_window(&target));
            })
            .map_err(|error| error.to_string())?;
        rx.recv_timeout(Duration::from_secs(2))
            .map_err(|error| format!("timed out configuring macOS overlay window: {error}"))?
    }

    pub fn read_safe_area_insets(window: &WebviewWindow) -> DisplaySafeAreaInsets {
        let read_on_main = |target: &WebviewWindow| -> DisplaySafeAreaInsets {
            let Ok(pointer) = target.ns_window() else {
                return DisplaySafeAreaInsets::default();
            };
            if pointer.is_null() {
                return DisplaySafeAreaInsets::default();
            }
            // SAFETY: live NSWindow accessed on the main thread.
            let ns_window = unsafe { &*(pointer as *const NSWindow) };
            ns_window
                .screen()
                .map(|screen| {
                    let raw = screen.safeAreaInsets();
                    DisplaySafeAreaInsets {
                        top: raw.top,
                        left: raw.left,
                        bottom: raw.bottom,
                        right: raw.right,
                    }
                    .sanitized()
                })
                .unwrap_or_default()
        };
        if MainThreadMarker::new().is_some() {
            return read_on_main(window);
        }
        let target = window.clone();
        let (tx, rx) = mpsc::channel();
        if window
            .run_on_main_thread(move || {
                let _ = tx.send(read_on_main(&target));
            })
            .is_err()
        {
            return DisplaySafeAreaInsets::default();
        }
        rx.recv_timeout(Duration::from_secs(1)).unwrap_or_default()
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use tauri::WebviewWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE};

    use super::DisplaySafeAreaInsets;

    pub fn configure_window(window: &WebviewWindow) -> Result<(bool, DisplaySafeAreaInsets), String> {
        let hwnd = window.hwnd().map_err(|error| error.to_string())?;
        // SAFETY: `hwnd.0` is the live Win32 HWND owned by this Tauri window.
        let ok = unsafe { SetWindowDisplayAffinity(hwnd.0 as _, WDA_EXCLUDEFROMCAPTURE) };
        if ok == 0 {
            return Err("SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) failed".into());
        }
        Ok((true, DisplaySafeAreaInsets::default()))
    }

    pub fn read_safe_area_insets(_window: &WebviewWindow) -> DisplaySafeAreaInsets {
        DisplaySafeAreaInsets::default()
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use tauri::WebviewWindow;

    use super::DisplaySafeAreaInsets;

    pub fn configure_window(_window: &WebviewWindow) -> Result<(bool, DisplaySafeAreaInsets), String> {
        Ok((false, DisplaySafeAreaInsets::default()))
    }

    pub fn read_safe_area_insets(_window: &WebviewWindow) -> DisplaySafeAreaInsets {
        DisplaySafeAreaInsets::default()
    }
}

// ------------------------------------------------------------------ windowing

/// Computes the logical `(x, y, width, height)` spanning the monitor of the
/// main window (falling back to the primary monitor).
fn active_display_logical_bounds(app: &AppHandle) -> (f64, f64, f64, f64) {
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

fn build_overlay_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    let (x, y, width, height) = active_display_logical_bounds(app);
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("computer-overlay.html".into()))
        .title("TerminalX Computer Overlay")
        .position(x, y)
        .inner_size(width, height)
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .focusable(false)
        .focused(false)
        .skip_taskbar(true)
        .transparent(true)
        .shadow(false)
        .visible(false)
        .on_navigation(crate::is_allowed_webview_navigation)
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
        .build()
        .map_err(|error| error.to_string())?;

    // Fail closed if this platform cannot guarantee click-through behavior.
    // Never leave a full-screen interactive window blocking the user's desktop.
    if let Err(error) = window.set_ignore_cursor_events(true) {
        let _ = window.destroy();
        return Err(error.to_string());
    }

    let (capture_excluded, insets) = match configure_capture_excluded_window(&window) {
        Ok(result) => result,
        Err(error) => {
            log::warn!("computer overlay capture exclusion failed: {error}");
            (false, read_safe_area_insets(&window))
        }
    };

    OVERLAY_STATE.set_window_metrics(width, height, insets, capture_excluded);
    Ok(window)
}

fn sync_window_to_active_display(app: &AppHandle, window: &WebviewWindow) {
    let (x, y, width, height) = active_display_logical_bounds(app);
    let _ = window.set_position(Position::Logical(LogicalPosition::new(x, y)));
    let _ = window.set_size(Size::Logical(LogicalSize::new(width, height)));
    let (capture_excluded, insets) = configure_capture_excluded_window(window)
        .unwrap_or_else(|_| (capture_exclusion_supported(), read_safe_area_insets(window)));
    OVERLAY_STATE.set_window_metrics(width, height, insets, capture_excluded);
}

fn schedule_expiry_prune(app: &AppHandle, frame: &OverlayFrame) {
    let Some(next_expiry) = frame.next_expiry_ms() else {
        return;
    };
    let expected_seq = frame.seq;
    let now = now_epoch_ms();
    let delay_ms = next_expiry.saturating_sub(now).saturating_add(16).min(MAX_TTL_MS);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        if let Some(pruned) = OVERLAY_STATE.prune_if_changed(now_epoch_ms(), Some(expected_seq)) {
            let _ = handle.emit_to(LABEL, UPDATE_EVENT, &pruned);
            if !pruned.is_empty() {
                schedule_expiry_prune(&handle, &pruned);
            }
        }
    });
}

/// Ensures the full-screen click-through overlay exists, spans the active
/// display, has capture exclusion applied, and is visible without stealing focus.
pub fn show(app: &AppHandle) -> Result<(), String> {
    let window = match app.get_webview_window(LABEL) {
        Some(existing) => {
            sync_window_to_active_display(app, &existing);
            if let Err(error) = existing.set_ignore_cursor_events(true) {
                let _ = existing.destroy();
                return Err(error.to_string());
            }
            existing
        }
        None => build_overlay_window(app)?,
    };
    if let Err(error) = window.show() {
        let _ = window.destroy();
        return Err(error.to_string());
    }
    let snapshot = OVERLAY_STATE.snapshot(now_epoch_ms());
    let _ = app.emit_to(LABEL, UPDATE_EVENT, &snapshot);
    Ok(())
}

/// Hides the overlay window if it exists.
pub fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
}

/// Clears all active overlay annotations and emits the empty frame.
pub fn clear(app: &AppHandle) -> OverlayFrame {
    let frame = OVERLAY_STATE.clear(now_epoch_ms());
    let _ = app.emit_to(LABEL, UPDATE_EVENT, &frame);
    frame
}

/// Updates the overlay frame, prunes expired items, emits `computer_overlay_update`,
/// and schedules automatic expiry cleanup.
pub fn emit_frame(app: &AppHandle, frame: OverlayFrame) -> Result<OverlayFrame, String> {
    let now = now_epoch_ms();
    let updated = OVERLAY_STATE.update_frame(frame, now);
    if !updated.is_empty() && app.get_webview_window(LABEL).is_none() {
        show(app)?;
    }
    app.emit_to(LABEL, UPDATE_EVENT, &updated)
        .map_err(|error| error.to_string())?;
    schedule_expiry_prune(app, &updated);
    Ok(updated)
}

// ------------------------------------------------------------------ commands

fn require_trusted_overlay_caller(label: &str) -> Result<(), String> {
    if matches!(label, "main" | LABEL | crate::computer_hud::LABEL) {
        Ok(())
    } else {
        Err("Only TerminalX host surfaces may control the desktop overlay.".into())
    }
}

#[tauri::command]
pub async fn computer_overlay_show(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_trusted_overlay_caller(window.label())?;
    show(&app)
}

#[tauri::command]
pub fn computer_overlay_hide(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_trusted_overlay_caller(window.label())?;
    hide(&app);
    Ok(())
}

#[tauri::command]
pub async fn computer_overlay_update(
    app: AppHandle,
    window: WebviewWindow,
    frame: OverlayFrame,
) -> Result<OverlayFrame, String> {
    require_trusted_overlay_caller(window.label())?;
    emit_frame(&app, frame)
}

#[tauri::command]
pub fn computer_overlay_clear(app: AppHandle, window: WebviewWindow) -> Result<OverlayFrame, String> {
    require_trusted_overlay_caller(window.label())?;
    Ok(clear(&app))
}

#[tauri::command]
pub fn computer_overlay_state(window: WebviewWindow) -> Result<OverlayFrame, String> {
    require_trusted_overlay_caller(window.label())?;
    Ok(OVERLAY_STATE.snapshot(now_epoch_ms()))
}

#[tauri::command]
pub fn computer_overlay_capabilities() -> OverlayCapabilities {
    capabilities()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_frame_serializes_in_camel_case_and_roundtrips() {
        let frame = OverlayFrame {
            seq: 7,
            timestamp_ms: 1_700_000_000_000,
            viewport_width: 1512.0,
            viewport_height: 982.0,
            safe_area_insets: DisplaySafeAreaInsets {
                top: 37.0,
                left: 0.0,
                bottom: 0.0,
                right: 0.0,
            },
            capture_excluded: true,
            cursor_trail: vec![CursorTrailPoint {
                x: 420.5,
                y: 310.25,
                timestamp_ms: 1_700_000_000_000,
                action: CursorActionKind::DoubleClick,
                ttl_ms: 1_500,
            }],
            highlights: vec![TargetHighlight {
                id: "hl-1".into(),
                x: 100.0,
                y: 200.0,
                width: 180.0,
                height: 44.0,
                label: Some("Submit".into()),
                tone: HighlightTone::Guide,
                created_at_ms: 1_700_000_000_000,
                ttl_ms: 4_000,
            }],
            som_badges: vec![SomBadge {
                index: 12,
                x: 104.0,
                y: 204.0,
                width: 60.0,
                height: 28.0,
                role: Some("AXButton".into()),
                label: Some("Save".into()),
                created_at_ms: 1_700_000_000_000,
                ttl_ms: 5_000,
            }],
            callouts: vec![GuideCallout {
                id: "guide-1".into(),
                target_x: 190.0,
                target_y: 222.0,
                target_width: Some(180.0),
                target_height: Some(44.0),
                title: "Click Save".into(),
                instruction: "Confirm your changes in Finder".into(),
                step_number: Some(2),
                anchor: CalloutAnchor::Bottom,
                created_at_ms: 1_700_000_000_000,
                ttl_ms: 6_000,
            }],
        };

        let json = serde_json::to_value(&frame).unwrap();
        assert_eq!(json["timestampMs"], 1_700_000_000_000u64);
        assert_eq!(json["viewportWidth"], 1512.0);
        assert_eq!(json["viewportHeight"], 982.0);
        assert_eq!(json["safeAreaInsets"]["top"], 37.0);
        assert_eq!(json["captureExcluded"], true);
        assert_eq!(json["cursorTrail"][0]["action"], "doubleClick");
        assert_eq!(json["cursorTrail"][0]["ttlMs"], 1_500);
        assert_eq!(json["highlights"][0]["createdAtMs"], 1_700_000_000_000u64);
        assert_eq!(json["somBadges"][0]["index"], 12);
        assert_eq!(json["callouts"][0]["targetX"], 190.0);
        assert_eq!(json["callouts"][0]["stepNumber"], 2);
        assert_eq!(json["callouts"][0]["anchor"], "bottom");

        let decoded: OverlayFrame = serde_json::from_value(json).unwrap();
        assert_eq!(decoded, frame);
    }

    #[test]
    fn ttl_pruner_drops_only_expired_items_and_computes_next_expiry() {
        let mut frame = OverlayFrame {
            cursor_trail: vec![
                CursorTrailPoint {
                    x: 10.0,
                    y: 20.0,
                    timestamp_ms: 1_000,
                    action: CursorActionKind::Move,
                    ttl_ms: 500,
                },
                CursorTrailPoint {
                    x: 30.0,
                    y: 40.0,
                    timestamp_ms: 1_400,
                    action: CursorActionKind::Click,
                    ttl_ms: 1_000,
                },
            ],
            highlights: vec![TargetHighlight {
                id: "stale".into(),
                x: 0.0,
                y: 0.0,
                width: 50.0,
                height: 20.0,
                label: None,
                tone: HighlightTone::Action,
                created_at_ms: 1_000,
                ttl_ms: 500,
            }],
            som_badges: vec![SomBadge {
                index: 1,
                x: 50.0,
                y: 50.0,
                width: 40.0,
                height: 20.0,
                role: None,
                label: None,
                created_at_ms: 1_200,
                ttl_ms: 2_000,
            }],
            callouts: vec![GuideCallout {
                id: "keep".into(),
                target_x: 100.0,
                target_y: 100.0,
                target_width: None,
                target_height: None,
                title: "Step 1".into(),
                instruction: "Click here".into(),
                step_number: Some(1),
                anchor: CalloutAnchor::Auto,
                created_at_ms: 1_300,
                ttl_ms: 3_000,
            }],
            ..Default::default()
        };

        let removed = frame.prune_expired(1_500);
        assert_eq!(removed, 2);
        assert_eq!(frame.cursor_trail.len(), 1);
        assert_eq!(frame.cursor_trail[0].x, 30.0);
        assert!(frame.highlights.is_empty());
        assert_eq!(frame.som_badges.len(), 1);
        assert_eq!(frame.callouts.len(), 1);
        // Earliest remaining expiry: cursor_trail at 1_400 + 1_000 = 2_400.
        assert_eq!(frame.next_expiry_ms(), Some(2_400));

        let removed_all = frame.prune_expired(5_000);
        assert_eq!(removed_all, 3);
        assert!(frame.is_empty());
        assert_eq!(frame.next_expiry_ms(), None);
    }

    #[test]
    fn overlay_state_monotonically_increments_seq_and_applies_window_metrics() {
        let state = ComputerOverlayState::new();
        state.set_window_metrics(
            1728.0,
            1117.0,
            DisplaySafeAreaInsets {
                top: 38.0,
                left: -4.0,
                bottom: f64::NAN,
                right: 0.0,
            },
            true,
        );

        let updated = state.update_frame(
            OverlayFrame {
                highlights: vec![TargetHighlight {
                    id: "box".into(),
                    x: 20.0,
                    y: 40.0,
                    width: 120.0,
                    height: 36.0,
                    label: Some("Run".into()),
                    tone: HighlightTone::Action,
                    created_at_ms: 10_000,
                    ttl_ms: 1_000,
                }],
                ..Default::default()
            },
            10_000,
        );
        assert_eq!(updated.seq, 1);
        assert_eq!(updated.viewport_width, 1728.0);
        assert_eq!(updated.viewport_height, 1117.0);
        assert_eq!(updated.safe_area_insets.notch_top_offset(), 38.0);
        assert_eq!(updated.safe_area_insets.left, 0.0);
        assert_eq!(updated.safe_area_insets.bottom, 0.0);
        assert!(updated.capture_excluded);

        // Stale sequence does not prune.
        assert!(state.prune_if_changed(12_000, Some(999)).is_none());
        let pruned = state.prune_if_changed(12_000, Some(1)).expect("expected prune");
        assert_eq!(pruned.seq, 2);
        assert!(pruned.is_empty());

        let cleared = state.clear(13_000);
        assert_eq!(cleared.seq, 3);
        assert!(cleared.is_empty());
    }

    #[test]
    fn capture_exclusion_capability_matches_platform() {
        let caps = capabilities();
        assert!(caps.click_through_fail_closed);
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        assert!(capture_exclusion_supported());
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        assert!(!capture_exclusion_supported());
        assert_eq!(caps.capture_exclusion_supported, capture_exclusion_supported());
    }

    #[test]
    fn untrusted_windows_cannot_control_overlay_commands() {
        assert!(require_trusted_overlay_caller("main").is_ok());
        assert!(require_trusted_overlay_caller(LABEL).is_ok());
        assert!(require_trusted_overlay_caller(crate::computer_hud::LABEL).is_ok());
        assert!(require_trusted_overlay_caller("floating").is_err());
        assert!(require_trusted_overlay_caller("chat-123").is_err());
    }
}
