//! Opt-in non-activating target-window indicator rim hook for Computer Use.
//!
//! When enabled, [`TargetWindowIndicator`] tracks the bounds of desktop windows
//! currently leased by background computer-use actions and forwards overlay
//! lifecycle events (`show` / `hide`) to a platform [`IndicatorBackend`].
//!
//! On macOS the overlay contract enforces non-focus-stealing presentation via
//! the native `terminalx-computer-use-macos show-indicator` helper mode:
//! - borderless non-activating panel (`[.borderless, .nonactivatingPanel]`)
//! - pointer pass-through (`ignoresMouseEvents = true`)
//! - never becomes key or main window (`canBecomeKey = false`, `canBecomeMain = false`)
//! - bounded lifetime via piped stdin EOF, `SIGTERM`/`SIGINT`, and a 30s hard ceiling
//!
//! Headless builds, Linux/Windows environments, macOS systems without the
//! native helper binary, and unit tests default to non-rendering / safe
//! behavior so indicator hooks never falsely advertise an overlay or leak
//! orphaned processes.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, ChildStdin};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Environment variable that opts into the target-window indicator rim.
pub const INDICATOR_RIM_ENV: &str = "TERMINALX_COMPUTER_INDICATOR_RIM";

/// Default indicator safety timeout in milliseconds.
pub const DEFAULT_INDICATOR_TIMEOUT_MS: u64 = 15_000;
/// Minimum configurable indicator timeout in milliseconds.
pub const MIN_INDICATOR_TIMEOUT_MS: u64 = 50;
/// Hard safety ceiling (30s) so an orphaned rim can never stick on screen.
pub const MAX_INDICATOR_TIMEOUT_MS: u64 = 30_000;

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
    /// True when all coordinates are finite and dimensions are strictly positive.
    pub fn is_valid(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0
    }

    /// Extract finite positive bounds from an action `params["windowBounds"]` object.
    pub fn from_params(params: &Value) -> Option<Self> {
        let obj = params.get("windowBounds")?.as_object()?;
        Self::from_map(obj)
    }

    /// Extract finite positive bounds from a `listWindows` window entry object.
    pub fn from_window_entry(entry: &Value) -> Option<Self> {
        let obj = entry.as_object()?;
        if let Some(nested) = obj.get("bounds").and_then(Value::as_object) {
            if let Some(bounds) = Self::from_map(nested) {
                return Some(bounds);
            }
        }
        Self::from_map(obj)
    }

    fn from_map(obj: &serde_json::Map<String, Value>) -> Option<Self> {
        let x = obj.get("x").and_then(Value::as_f64).unwrap_or(0.0);
        let y = obj.get("y").and_then(Value::as_f64).unwrap_or(0.0);
        let width = obj.get("width").and_then(Value::as_f64)?;
        let height = obj.get("height").and_then(Value::as_f64)?;
        let candidate = Self { x, y, width, height };
        candidate.is_valid().then_some(candidate)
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
    /// Onyx accent color `[r, g, b, a]` in `0.0..=1.0` (`#2F71E3`).
    pub accent_rgba: [f64; 4],
}

impl Default for IndicatorWindowContract {
    fn default() -> Self {
        Self {
            borderless: true,
            ignores_mouse_events: true,
            non_activating: true,
            rim_width_px: 2.5,
            accent_rgba: [47.0 / 255.0, 113.0 / 255.0, 227.0 / 255.0, 0.90],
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

/// RAII child-process handle for a live native indicator overlay helper.
///
/// Dropping this handle immediately closes the helper's stdin pipe (triggering
/// EOF exit), waits briefly for a graceful teardown, then sends `SIGTERM` /
/// `SIGKILL` and unconditionally reaps the child so zero orphan or zombie
/// processes can remain.
pub struct OverlayProcessHandle {
    child: Child,
    stdin: Option<ChildStdin>,
}

impl OverlayProcessHandle {
    pub fn new(child: Child, stdin: Option<ChildStdin>) -> Self {
        Self { child, stdin }
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }
}

impl Drop for OverlayProcessHandle {
    fn drop(&mut self) {
        // 1. Close stdin first so the helper sees EOF and tears down cleanly.
        drop(self.stdin.take());

        let eof_deadline = Instant::now() + Duration::from_millis(300);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < eof_deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                _ => break,
            }
        }

        // 2. Ask the helper to exit via SIGTERM before resorting to SIGKILL.
        #[cfg(unix)]
        {
            let pid = self.child.id() as libc::pid_t;
            if pid > 0 {
                unsafe { libc::kill(pid, libc::SIGTERM) };
            }
            let term_deadline = Instant::now() + Duration::from_millis(200);
            loop {
                match self.child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) if Instant::now() < term_deadline => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    _ => break,
                }
            }
        }

        // 3. Hard kill and unconditional reap to prevent zombies/orphans.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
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

    /// Present the indicator overlay for `state`, optionally returning an RAII
    /// [`OverlayProcessHandle`] whose lifetime is owned by [`IndicatorGuard`].
    fn show_with_handle(&self, state: &IndicatorState) -> Option<OverlayProcessHandle> {
        self.show(state);
        None
    }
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

/// Native macOS non-activating overlay backend driven by the
/// `terminalx-computer-use-macos show-indicator` helper command.
///
/// Reports [`IndicatorBackend::is_visual_overlay_available`] as `true` ONLY
/// when running on macOS 14+ and the native helper executable is actually
/// resolved and executable on disk.
#[cfg(target_os = "macos")]
pub struct MacosNonActivatingBackend {
    resolver: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    timeout_ms: u64,
}

#[cfg(target_os = "macos")]
impl std::fmt::Debug for MacosNonActivatingBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MacosNonActivatingBackend")
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

#[cfg(target_os = "macos")]
impl Default for MacosNonActivatingBackend {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(target_os = "macos")]
impl MacosNonActivatingBackend {
    pub fn new() -> Self {
        Self::with_resolver(Arc::new(|| super::macos_native::resolve_helper_executable(None)))
    }

    pub fn with_resource_dir(resource_dir: Arc<Mutex<Option<PathBuf>>>) -> Self {
        Self::with_resolver(Arc::new(move || {
            let dir = resource_dir.lock().unwrap_or_else(|p| p.into_inner()).clone();
            super::macos_native::resolve_helper_executable(dir.as_deref())
        }))
    }

    pub fn with_helper_path(path: Option<PathBuf>) -> Self {
        Self::with_resolver(Arc::new(move || path.clone()))
    }

    pub fn with_resolver(resolver: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>) -> Self {
        Self {
            resolver,
            timeout_ms: DEFAULT_INDICATOR_TIMEOUT_MS,
        }
    }

    pub fn with_timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = timeout_ms.clamp(MIN_INDICATOR_TIMEOUT_MS, MAX_INDICATOR_TIMEOUT_MS);
        self
    }

    pub fn resolved_helper_executable(&self) -> Option<PathBuf> {
        let candidate = (self.resolver)()?;
        super::macos_native::is_executable_file(&candidate).then_some(candidate)
    }

    fn spawn_overlay(&self, state: &IndicatorState) -> Option<OverlayProcessHandle> {
        if !state.contract.is_safe_non_activating() {
            return None;
        }
        let bounds = state.bounds.filter(WindowBounds::is_valid)?;
        let helper_exe = self.resolved_helper_executable()?;
        let capped_timeout_ms = self
            .timeout_ms
            .clamp(MIN_INDICATOR_TIMEOUT_MS, MAX_INDICATOR_TIMEOUT_MS);

        let mut command = std::process::Command::new(&helper_exe);
        command
            .arg("show-indicator")
            .arg("--x")
            .arg(bounds.x.to_string())
            .arg("--y")
            .arg(bounds.y.to_string())
            .arg("--width")
            .arg(bounds.width.to_string())
            .arg("--height")
            .arg(bounds.height.to_string())
            .arg("--timeout-ms")
            .arg(capped_timeout_ms.to_string())
            .arg("--rim-width")
            .arg(state.contract.rim_width_px.to_string())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());

        if let Ok(window_id) = state.window_key.parse::<u32>() {
            command.arg("--window-id").arg(window_id.to_string());
        }

        match command.spawn() {
            Ok(mut child) => {
                let stdin = child.stdin.take();
                log::debug!(
                    "computer-use native macOS indicator overlay launched (borderless={}, ignoresMouseEvents={}, nonActivating={}, timeoutMs={})",
                    state.contract.borderless,
                    state.contract.ignores_mouse_events,
                    state.contract.non_activating,
                    capped_timeout_ms
                );
                Some(OverlayProcessHandle::new(child, stdin))
            }
            Err(err) => {
                log::debug!("computer-use native macOS indicator overlay failed to launch: {err}");
                None
            }
        }
    }
}

#[cfg(target_os = "macos")]
impl IndicatorBackend for MacosNonActivatingBackend {
    fn is_visual_overlay_available(&self) -> bool {
        self.resolved_helper_executable().is_some()
    }

    fn show(&self, state: &IndicatorState) {
        debug_assert!(state.contract.is_safe_non_activating());
        log::debug!(
            "computer-use indicator rim state tracked (borderless={}, ignoresMouseEvents={}, nonActivating={}, hasBounds={})",
            state.contract.borderless,
            state.contract.ignores_mouse_events,
            state.contract.non_activating,
            state.bounds.is_some_and(|b| b.is_valid())
        );
    }

    fn show_with_handle(&self, state: &IndicatorState) -> Option<OverlayProcessHandle> {
        self.show(state);
        self.spawn_overlay(state)
    }

    fn hide(&self, _window_key: &str) {
        log::debug!("computer-use indicator rim cleared");
    }
}

fn default_backend() -> Arc<dyn IndicatorBackend> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(MacosNonActivatingBackend::new())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Arc::new(NoopIndicatorBackend)
    }
}

fn backend_for_resource_dir(resource_dir: Arc<Mutex<Option<PathBuf>>>) -> Arc<dyn IndicatorBackend> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(MacosNonActivatingBackend::with_resource_dir(resource_dir))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = resource_dir;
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

    /// Opt-in controller wired to a shared Tauri resource directory so helper
    /// resolution reflects runtime `set_resource_dir` updates.
    pub fn opt_in_for_resource_dir(resource_dir: Arc<Mutex<Option<PathBuf>>>) -> Self {
        Self::new(env_enabled(), backend_for_resource_dir(resource_dir))
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    /// Whether the active backend actually renders a visible target-window
    /// overlay (`false` for stub/no-op backends or when the native helper is absent).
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
    /// that closes stdin, terminates & reaps the overlay process, and clears
    /// tracked state automatically on drop.
    pub fn activate(
        &self,
        window_key: impl Into<String>,
        bounds: Option<WindowBounds>,
    ) -> IndicatorGuard {
        let key = window_key.into();
        if !self.is_enabled() {
            return IndicatorGuard {
                window_key: None,
                overlay: None,
                backend: self.backend.clone(),
                active: self.active.clone(),
            };
        }
        let valid_bounds = bounds.filter(WindowBounds::is_valid);
        let state = IndicatorState {
            window_key: key.clone(),
            bounds: valid_bounds,
            active: true,
            contract: self.contract.clone(),
            activated_at_ms: now_epoch_ms(),
        };
        {
            let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(key.clone(), state.clone());
        }
        let overlay = self.backend.show_with_handle(&state);
        IndicatorGuard {
            window_key: Some(key),
            overlay,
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
    overlay: Option<OverlayProcessHandle>,
    backend: Arc<dyn IndicatorBackend>,
    active: Arc<Mutex<HashMap<String, IndicatorState>>>,
}

impl IndicatorGuard {
    /// True when this guard currently owns a live native overlay helper process.
    pub fn has_live_overlay(&self) -> bool {
        self.overlay.is_some()
    }

    #[cfg(test)]
    pub(crate) fn overlay_pid(&self) -> Option<u32> {
        self.overlay.as_ref().map(OverlayProcessHandle::pid)
    }
}

impl Drop for IndicatorGuard {
    fn drop(&mut self) {
        // Close stdin + terminate & reap the native overlay process immediately.
        drop(self.overlay.take());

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
    fn noop_backend_reports_indicator_unavailable() {
        let noop = TargetWindowIndicator::new(true, Arc::new(NoopIndicatorBackend));
        assert!(!noop.target_window_indicator_available());
    }

    #[test]
    fn window_bounds_validates_positive_finite_dimensions() {
        assert!(WindowBounds::from_params(&json!({
            "windowBounds": { "x": 0, "y": 0, "width": 0, "height": 100 }
        }))
        .is_none());
        assert!(WindowBounds::from_params(&json!({
            "windowBounds": { "x": 0, "y": 0, "width": 100, "height": -1 }
        }))
        .is_none());
        assert_eq!(
            WindowBounds::from_window_entry(&json!({
                "id": 99, "x": 50, "y": 60, "width": 1200, "height": 800
            })),
            Some(WindowBounds {
                x: 50.0,
                y: 60.0,
                width: 1200.0,
                height: 800.0,
            })
        );
    }

    #[cfg(target_os = "macos")]
    fn process_alive(pid: u32) -> bool {
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_backend_reports_unavailable_when_helper_missing_or_non_executable() {
        let missing = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_helper_path(Some(
                PathBuf::from("/definitely/missing/terminalx-computer-use-macos"),
            ))),
        );
        assert!(!missing.target_window_indicator_available());

        let none = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_helper_path(None)),
        );
        assert!(!none.target_window_indicator_available());

        // Non-executable file must honestly report unavailable.
        let dir = tempfile::tempdir().unwrap();
        let non_exec = dir.path().join("terminalx-computer-use-macos");
        std::fs::write(&non_exec, b"#!/bin/sh\nexit 0\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&non_exec, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        let indicator = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_helper_path(Some(non_exec))),
        );
        assert!(!indicator.target_window_indicator_available());
        let guard = indicator.activate(
            "42",
            Some(WindowBounds {
                x: 10.0,
                y: 20.0,
                width: 400.0,
                height: 300.0,
            }),
        );
        assert!(!guard.has_live_overlay());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_backend_spawns_show_indicator_and_reaps_cleanly_on_stdin_eof() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let argv_tmp = dir.path().join("argv.tmp");
        let argv_file = dir.path().join("argv.txt");
        let eof_file = dir.path().join("eof.txt");
        let fake_helper = dir.path().join("terminalx-computer-use-macos");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nmv \"{}\" \"{}\"\nwhile IFS= read -r _line; do :; done\necho eof > \"{}\"\nexit 0\n",
            argv_tmp.display(),
            argv_tmp.display(),
            argv_file.display(),
            eof_file.display()
        );
        std::fs::write(&fake_helper, script).unwrap();
        std::fs::set_permissions(&fake_helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let backend = Arc::new(
            MacosNonActivatingBackend::with_helper_path(Some(fake_helper))
                .with_timeout_ms(999_999),
        );
        let indicator = TargetWindowIndicator::new(true, backend);
        assert!(indicator.target_window_indicator_available());

        // Missing or zero bounds must not spawn an overlay.
        let no_bounds_guard = indicator.activate("42", None);
        assert!(!no_bounds_guard.has_live_overlay());
        drop(no_bounds_guard);

        let zero_bounds_guard = indicator.activate(
            "42",
            Some(WindowBounds {
                x: 10.0,
                y: 20.0,
                width: 0.0,
                height: 300.0,
            }),
        );
        assert!(!zero_bounds_guard.has_live_overlay());
        drop(zero_bounds_guard);

        // Valid bounds spawn helper in show-indicator mode with capped timeout.
        let guard = indicator.activate(
            "42",
            Some(WindowBounds {
                x: 100.0,
                y: 120.0,
                width: 640.0,
                height: 480.0,
            }),
        );
        assert!(guard.has_live_overlay());
        let pid = guard.overlay_pid().unwrap();

        // Wait briefly for the helper script to record its arguments.
        let deadline = Instant::now() + Duration::from_secs(2);
        while !argv_file.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(process_alive(pid), "helper should stay alive while guard is held");

        // Dropping the guard closes stdin, causing clean EOF exit & reap.
        drop(guard);
        assert!(
            !process_alive(pid),
            "helper process must be exited and reaped after IndicatorGuard drop"
        );
        assert!(
            eof_file.exists(),
            "helper should have exited via stdin EOF when guard dropped"
        );

        let args: Vec<String> = std::fs::read_to_string(&argv_file)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(args.first().map(String::as_str), Some("show-indicator"));
        assert!(args.windows(2).any(|w| w == ["--x", "100"]));
        assert!(args.windows(2).any(|w| w == ["--y", "120"]));
        assert!(args.windows(2).any(|w| w == ["--width", "640"]));
        assert!(args.windows(2).any(|w| w == ["--height", "480"]));
        assert!(args.windows(2).any(|w| w == ["--timeout-ms", "30000"]));
        assert!(args.windows(2).any(|w| w == ["--window-id", "42"]));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_backend_terminates_and_reaps_helper_ignoring_stdin_eof() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let fake_helper = dir.path().join("terminalx-computer-use-macos");
        std::fs::write(&fake_helper, "#!/bin/sh\nexec /bin/sleep 30\n").unwrap();
        std::fs::set_permissions(&fake_helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let indicator = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_helper_path(Some(fake_helper))),
        );
        let guard = indicator.activate(
            "77",
            Some(WindowBounds {
                x: 0.0,
                y: 0.0,
                width: 200.0,
                height: 150.0,
            }),
        );
        let pid = guard.overlay_pid().unwrap();
        assert!(process_alive(pid));

        drop(guard);
        assert!(
            !process_alive(pid),
            "unresponsive helper must be terminated and reaped on guard drop"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn default_macos_indicator_availability_matches_resolved_helper() {
        let resolved = super::super::macos_native::resolve_helper_executable(None);
        let indicator = TargetWindowIndicator::opt_in_default();
        assert_eq!(
            indicator.target_window_indicator_available(),
            resolved.is_some()
        );

        // If the real native helper is built locally, verify spawn + drop leaves zero orphans.
        if resolved.is_some() {
            indicator.set_enabled(true);
            let guard = indicator.activate(
                "101",
                Some(WindowBounds {
                    x: 100.0,
                    y: 100.0,
                    width: 320.0,
                    height: 200.0,
                }),
            );
            assert!(guard.has_live_overlay());
            let pid = guard.overlay_pid().unwrap();
            std::thread::sleep(Duration::from_millis(50));
            drop(guard);
            assert!(
                !process_alive(pid),
                "real Swift helper overlay must exit cleanly on guard drop"
            );
        }
    }
}
