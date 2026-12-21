//! Opt-in non-activating target-window indicator rim hook for Computer Use.
//!
//! When enabled, [`TargetWindowIndicator`] tracks the bounds of desktop windows
//! currently leased by background computer-use actions and forwards overlay
//! lifecycle events (`show` / `hide`) to a platform [`IndicatorBackend`].
//!
//! On macOS the overlay contract enforces non-focus-stealing presentation:
//! - borderless window style (`NSWindowStyleMaskBorderless`)
//! - pointer pass-through (`ignoresMouseEvents = true`)
//! - never becomes key or main window (`canBecomeKey = false`, `canBecomeMain = false`)
//!
//! Headless builds, Linux/Windows environments, and unit tests default to
//! [`NoopIndicatorBackend`] so indicator hooks never block or crash without a
//! display server.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Environment variable that opts into the target-window indicator rim.
pub const INDICATOR_RIM_ENV: &str = "TERMINALX_COMPUTER_INDICATOR_RIM";

/// Screen-space or window-space bounds of the target window being controlled.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl WindowBounds {
    /// Extract finite positive bounds from an action `params["windowBounds"]` object.
    pub fn from_params(params: &Value) -> Option<Self> {
        let obj = params.get("windowBounds")?.as_object()?;
        let x = obj.get("x").and_then(Value::as_f64).unwrap_or(0.0);
        let y = obj.get("y").and_then(Value::as_f64).unwrap_or(0.0);
        let width = obj.get("width").and_then(Value::as_f64)?;
        let height = obj.get("height").and_then(Value::as_f64)?;
        if x.is_finite() && y.is_finite() && width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0 {
            Some(Self { x, y, width, height })
        } else {
            None
        }
    }
}

/// Non-activating overlay window contract guaranteed for the indicator rim.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndicatorWindowContract {
    /// Mirrors `NSWindowStyleMaskBorderless` on macOS.
    pub borderless: bool,
    /// Mirrors `NSWindow.ignoresMouseEvents = true` so clicks pass through.
    pub ignores_mouse_events: bool,
    /// Mirrors `canBecomeKey = false` and `canBecomeMain = false` so focus is never stolen.
    pub non_activating: bool,
    /// Subtle rim stroke width in logical pixels.
    pub rim_width_px: f64,
    /// Subtle translucent accent color `[r, g, b, a]` in `0.0..=1.0`.
    pub accent_rgba: [f64; 4],
}

impl Default for IndicatorWindowContract {
    fn default() -> Self {
        Self {
            borderless: true,
            ignores_mouse_events: true,
            non_activating: true,
            rim_width_px: 2.5,
            accent_rgba: [0.22, 0.74, 0.97, 0.72],
        }
    }
}

impl IndicatorWindowContract {
    /// Assert that the contract preserves non-activating, click-through invariants.
    pub fn is_safe_non_activating(&self) -> bool {
        self.borderless
            && self.ignores_mouse_events
            && self.non_activating
            && self.rim_width_px.is_finite()
            && self.rim_width_px > 0.0
    }
}

/// Snapshot of one active leased window's indicator rim state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndicatorState {
    pub window_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<WindowBounds>,
    pub active: bool,
    pub contract: IndicatorWindowContract,
    pub activated_at_ms: u64,
}

/// Platform rendering backend for [`TargetWindowIndicator`].
pub trait IndicatorBackend: Send + Sync {
    /// Whether this backend renders an actual visible non-activating overlay
    /// window on screen. Stub/no-op backends MUST return `false` so capability
    /// reporting never falsely advertises a visual rim that is not rendered.
    fn is_visual_overlay_available(&self) -> bool {
        false
    }
    fn show(&self, state: &IndicatorState);
    fn hide(&self, window_key: &str);
}

/// Safe no-op backend used on headless systems, Linux/Windows, and tests.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopIndicatorBackend;

impl IndicatorBackend for NoopIndicatorBackend {
    fn is_visual_overlay_available(&self) -> bool {
        false
    }
    fn show(&self, _state: &IndicatorState) {}
    fn hide(&self, _window_key: &str) {}
}

/// macOS non-activating overlay hook metadata adapter (stub/logging-only).
///
/// Enforces the `NSWindowStyleMaskBorderless` + `ignoresMouseEvents = true`
/// contract before logging overlay state transitions without ever activating
/// the host app or blocking worker threads. Until a real non-activating
/// `NSWindow` overlay is wired, [`IndicatorBackend::is_visual_overlay_available`]
/// returns `false`.
#[cfg(target_os = "macos")]
#[derive(Debug, Default, Clone, Copy)]
pub struct MacosNonActivatingBackend;

#[cfg(target_os = "macos")]
impl IndicatorBackend for MacosNonActivatingBackend {
    fn is_visual_overlay_available(&self) -> bool {
        false
    }

    fn show(&self, state: &IndicatorState) {
        debug_assert!(state.contract.is_safe_non_activating());
        log::debug!(
            "computer-use indicator rim state tracked (no visual NSWindow backend yet) for window '{}' (borderless={}, ignoresMouseEvents={}, nonActivating={})",
            state.window_key,
            state.contract.borderless,
            state.contract.ignores_mouse_events,
            state.contract.non_activating
        );
    }

    fn hide(&self, window_key: &str) {
        log::debug!("computer-use indicator rim cleared for window '{window_key}'");
    }
}

fn default_backend() -> Arc<dyn IndicatorBackend> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(MacosNonActivatingBackend)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Arc::new(NoopIndicatorBackend)
    }
}

fn env_enabled() -> bool {
    std::env::var(INDICATOR_RIM_ENV)
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Opt-in controller tracking active leased windows and driving a non-activating
/// indicator rim while a computer-use action is in flight.
pub struct TargetWindowIndicator {
    enabled: AtomicBool,
    contract: IndicatorWindowContract,
    backend: Arc<dyn IndicatorBackend>,
    active: Arc<Mutex<HashMap<String, IndicatorState>>>,
}

impl TargetWindowIndicator {
    pub fn new(enabled: bool, backend: Arc<dyn IndicatorBackend>) -> Self {
        Self {
            enabled: AtomicBool::new(enabled),
            contract: IndicatorWindowContract::default(),
            backend,
            active: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Default controller: opt-in via `TERMINALX_COMPUTER_INDICATOR_RIM=1`.
    pub fn opt_in_default() -> Self {
        Self::new(env_enabled(), default_backend())
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    /// Whether the active backend actually renders a visible target-window
    /// overlay (`false` for stub/no-op backends).
    pub fn target_window_indicator_available(&self) -> bool {
        self.backend.is_visual_overlay_available()
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
        if !enabled {
            let keys: Vec<String> = {
                let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
                guard.drain().map(|(k, _)| k).collect()
            };
            for key in keys {
                self.backend.hide(&key);
            }
        }
    }

    pub fn contract(&self) -> &IndicatorWindowContract {
        &self.contract
    }

    /// Activate the indicator rim for `window_key` and return an RAII guard
    /// that clears it automatically on drop.
    pub fn activate(
        &self,
        window_key: impl Into<String>,
        bounds: Option<WindowBounds>,
    ) -> IndicatorGuard {
        let key = window_key.into();
        if !self.is_enabled() {
            return IndicatorGuard {
                window_key: None,
                backend: self.backend.clone(),
                active: self.active.clone(),
            };
        }
        let state = IndicatorState {
            window_key: key.clone(),
            bounds,
            active: true,
            contract: self.contract.clone(),
            activated_at_ms: now_epoch_ms(),
        };
        {
            let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(key.clone(), state.clone());
        }
        self.backend.show(&state);
        IndicatorGuard {
            window_key: Some(key),
            backend: self.backend.clone(),
            active: self.active.clone(),
        }
    }

    /// Snapshot of currently tracked active target-window rims.
    pub fn active_windows(&self) -> Vec<IndicatorState> {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        guard.values().cloned().collect()
    }
}

/// RAII guard that removes and hides the indicator rim when the leased action completes.
pub struct IndicatorGuard {
    window_key: Option<String>,
    backend: Arc<dyn IndicatorBackend>,
    active: Arc<Mutex<HashMap<String, IndicatorState>>>,
}

impl Drop for IndicatorGuard {
    fn drop(&mut self) {
        if let Some(key) = self.window_key.take() {
            let removed = {
                let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&key).is_some()
            };
            if removed {
                self.backend.hide(&key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Default)]
    struct RecordingBackend {
        events: Mutex<Vec<String>>,
    }

    impl IndicatorBackend for RecordingBackend {
        fn show(&self, state: &IndicatorState) {
            assert!(state.contract.is_safe_non_activating());
            self.events
                .lock()
                .unwrap()
                .push(format!("show:{}", state.window_key));
        }

        fn hide(&self, window_key: &str) {
            self.events
                .lock()
                .unwrap()
                .push(format!("hide:{window_key}"));
        }
    }

    #[test]
    fn opt_in_indicator_tracks_bounds_and_clears_on_drop() {
        let backend = Arc::new(RecordingBackend::default());
        let indicator = TargetWindowIndicator::new(false, backend.clone());

        // Disabled by default: activate is a safe no-op.
        let noop_guard = indicator.activate("42", None);
        assert!(indicator.active_windows().is_empty());
        drop(noop_guard);
        assert!(backend.events.lock().unwrap().is_empty());

        // Enabled: tracks bounds with non-activating contract and clears on drop.
        indicator.set_enabled(true);
        let bounds = WindowBounds::from_params(&json!({
            "windowBounds": { "x": 10, "y": 20, "width": 800, "height": 600 }
        }))
        .unwrap();
        let guard = indicator.activate("42", Some(bounds));
        let active = indicator.active_windows();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].window_key, "42");
        assert_eq!(active[0].bounds, Some(bounds));
        assert!(active[0].contract.borderless);
        assert!(active[0].contract.ignores_mouse_events);
        assert!(active[0].contract.non_activating);

        drop(guard);
        assert!(indicator.active_windows().is_empty());
        assert_eq!(
            *backend.events.lock().unwrap(),
            vec!["show:42".to_string(), "hide:42".to_string()]
        );
    }

    #[test]
    fn stub_and_noop_backends_report_indicator_unavailable() {
        let noop = TargetWindowIndicator::new(true, Arc::new(NoopIndicatorBackend));
        assert!(!noop.target_window_indicator_available());

        let default_indicator = TargetWindowIndicator::opt_in_default();
        assert!(
            !default_indicator.target_window_indicator_available(),
            "default stub backend must not falsely advertise a rendered visual rim"
        );
    }
}
