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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Environment variable that opts into the target-window indicator rim.
pub const INDICATOR_RIM_ENV: &str = "TERMINALX_COMPUTER_INDICATOR_RIM";

/// Default indicator safety timeout in milliseconds.
pub const DEFAULT_INDICATOR_TIMEOUT_MS: u64 = 15_000;
/// Minimum configurable indicator timeout in milliseconds.
pub const MIN_INDICATOR_TIMEOUT_MS: u64 = 50;
/// Hard safety ceiling (30s) so an orphaned rim can never stick on screen.
pub const MAX_INDICATOR_TIMEOUT_MS: u64 = 30_000;
/// Maximum bounded wait for the helper's `READY\n` stdout ack so action
/// dispatch is never stalled if startup is slow or headless.
#[cfg(target_os = "macos")]
pub const OVERLAY_READY_ACK_TIMEOUT: Duration = Duration::from_millis(100);
/// Brief stdin-EOF grace period before escalating to SIGTERM (kept short so
/// teardown never stalls the action lease).
const TEARDOWN_EOF_GRACE: Duration = Duration::from_millis(50);
/// Brief SIGTERM grace period before escalating to SIGKILL + reap.
#[cfg(unix)]
const TEARDOWN_TERM_GRACE: Duration = Duration::from_millis(10);
/// Poll interval while waiting for helper teardown.
const TEARDOWN_POLL_INTERVAL: Duration = Duration::from_millis(5);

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

enum OverlayChild {
    Std(Child),
    #[cfg(target_os = "macos")]
    Checked(super::macos_native::HelperProcess),
}

impl OverlayChild {
    /// True only when the OS reports the child process is still running.
    fn is_alive(&mut self) -> bool {
        match self {
            Self::Std(child) => matches!(child.try_wait(), Ok(None)),
            #[cfg(target_os = "macos")]
            Self::Checked(helper) => matches!(helper.try_wait(), Ok(None)),
        }
    }

    fn has_exited(&mut self) -> bool {
        match self {
            Self::Std(child) => matches!(child.try_wait(), Ok(Some(_))),
            #[cfg(target_os = "macos")]
            Self::Checked(helper) => matches!(helper.try_wait(), Ok(Some(_))),
        }
    }

    #[cfg(unix)]
    fn send_sigterm(&mut self) {
        match self {
            Self::Std(child) => {
                let pid = child.id() as libc::pid_t;
                if pid > 0 {
                    unsafe { libc::kill(pid, libc::SIGTERM) };
                }
            }
            #[cfg(target_os = "macos")]
            Self::Checked(helper) => helper.kill(),
        }
    }

    fn force_kill_and_reap(&mut self) {
        match self {
            Self::Std(child) => {
                let _ = child.kill();
                let _ = child.wait();
            }
            #[cfg(target_os = "macos")]
            Self::Checked(helper) => {
                helper.force_kill();
                helper.wait();
            }
        }
    }
}

/// Held purely for RAII drop-to-close-stdin EOF signaling to the helper.
#[allow(dead_code)]
enum OverlayStdin {
    Std(ChildStdin),
    #[cfg(target_os = "macos")]
    Pipe(std::fs::File),
}

struct OverlayProcessInner {
    child: OverlayChild,
    stdin: Option<OverlayStdin>,
}

impl Drop for OverlayProcessInner {
    fn drop(&mut self) {
        // 1. Close stdin first so the helper sees EOF and tears down cleanly.
        drop(self.stdin.take());

        let eof_deadline = Instant::now() + TEARDOWN_EOF_GRACE;
        loop {
            if self.child.has_exited() {
                return;
            }
            if Instant::now() >= eof_deadline {
                break;
            }
            std::thread::sleep(TEARDOWN_POLL_INTERVAL);
        }

        // 2. Ask the helper to exit via SIGTERM before resorting to SIGKILL.
        #[cfg(unix)]
        {
            self.child.send_sigterm();
            let term_deadline = Instant::now() + TEARDOWN_TERM_GRACE;
            loop {
                if self.child.has_exited() {
                    return;
                }
                if Instant::now() >= term_deadline {
                    break;
                }
                std::thread::sleep(TEARDOWN_POLL_INTERVAL);
            }
        }

        // 3. Hard kill and unconditional reap to prevent zombies/orphans.
        self.child.force_kill_and_reap();
    }
}

/// RAII child-process handle for a live native indicator overlay helper.
///
/// Closing/terminating or dropping this handle immediately closes the helper's
/// stdin pipe (triggering EOF exit), polls briefly (<= 60ms total), then sends
/// `SIGTERM` / `SIGKILL` and unconditionally reaps the child so zero orphan or
/// zombie processes can remain.
pub struct OverlayProcessHandle {
    pid: u32,
    inner: Mutex<Option<OverlayProcessInner>>,
}

impl OverlayProcessHandle {
    pub fn new(child: Child, stdin: Option<ChildStdin>) -> Self {
        let pid = child.id();
        Self {
            pid,
            inner: Mutex::new(Some(OverlayProcessInner {
                child: OverlayChild::Std(child),
                stdin: stdin.map(OverlayStdin::Std),
            })),
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn from_checked(
        child: super::macos_native::HelperProcess,
        stdin: std::fs::File,
    ) -> Self {
        let pid = child.id();
        Self {
            pid,
            inner: Mutex::new(Some(OverlayProcessInner {
                child: OverlayChild::Checked(child),
                stdin: Some(OverlayStdin::Pipe(stdin)),
            })),
        }
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// True only when this handle still owns a child process that has not yet
    /// exited (verified via non-blocking `try_wait()`).
    pub fn is_alive(&self) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(inner) = guard.as_mut() else {
            return false;
        };
        inner.child.is_alive()
    }

    /// Immediately close stdin, terminate, and reap the overlay process if still
    /// owned. Safe to call multiple times (e.g. from `set_enabled(false)` and
    /// later `IndicatorGuard::drop`).
    pub fn terminate(&self) {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner()).take();
        drop(inner);
    }
}

impl Drop for OverlayProcessHandle {
    fn drop(&mut self) {
        self.terminate();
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

    /// Immediately hide and terminate all active overlays owned by this backend
    /// (invoked when the indicator is disabled globally via `set_enabled(false)`).
    fn hide_all(&self) {}

    /// Present the indicator overlay for `state`, optionally returning a shared
    /// RAII [`OverlayProcessHandle`] whose lifetime is owned by [`IndicatorGuard`]
    /// and tracked by the backend for immediate termination on disable.
    fn show_with_handle(&self, state: &IndicatorState) -> Option<Arc<OverlayProcessHandle>> {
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

#[cfg(target_os = "macos")]
type VerifiedHelperResolver =
    Arc<dyn Fn() -> Option<super::macos_native::HelperLaunch> + Send + Sync>;

#[cfg(target_os = "macos")]
fn make_cloexec_pipe() -> std::io::Result<(std::os::fd::OwnedFd, std::os::fd::OwnedFd)> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut read = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let mut write = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    for fd in [&mut read, &mut write] {
        if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // Keep pipe endpoints off stdio slots 0/1/2 so dup2 in posix_spawn
        // always clears FD_CLOEXEC cleanly on the child's stdio descriptors.
        if fd.as_raw_fd() <= 2 {
            let moved = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
            if moved < 0 {
                return Err(std::io::Error::last_os_error());
            }
            *fd = unsafe { OwnedFd::from_raw_fd(moved) };
        }
    }
    Ok((read, write))
}

/// Wait briefly (bounded by `timeout`) for the helper's `READY\n` stdout ack
/// using `poll(2)` on a non-blocking pipe. Returns `true` when `READY` is
/// observed, or `false` on early EOF / timeout without stalling action dispatch.
#[cfg(target_os = "macos")]
fn wait_for_ready_ack(read_fd: std::os::fd::OwnedFd, timeout: Duration) -> bool {
    use std::os::fd::AsRawFd;

    let fd = read_fd.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags >= 0 {
        unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
    }

    let deadline = Instant::now() + timeout;
    let mut buf = Vec::with_capacity(64);
    let mut chunk = [0u8; 64];

    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let timeout_ms = remaining.as_millis().min(i32::MAX as u128) as libc::c_int;
        let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if rc < 0 {
            if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return false;
        }
        if rc == 0 {
            return false;
        }
        if (pfd.revents & (libc::POLLIN | libc::POLLHUP)) != 0 {
            loop {
                let n = unsafe { libc::read(fd, chunk.as_mut_ptr().cast(), chunk.len()) };
                if n > 0 {
                    buf.extend_from_slice(&chunk[..n as usize]);
                    if let Some(newline_pos) = buf.iter().position(|&b| b == b'\n') {
                        let line = &buf[..newline_pos];
                        return line == b"READY" || line == b"READY\r";
                    }
                    if buf.len() >= 256 {
                        return false;
                    }
                } else if n == 0 {
                    return buf == b"READY" || buf == b"READY\r";
                } else {
                    let err = std::io::Error::last_os_error();
                    if err.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    if err.kind() == std::io::ErrorKind::WouldBlock {
                        break;
                    }
                    return false;
                }
            }
            if (pfd.revents & libc::POLLHUP) != 0 {
                return false;
            }
        }
        if (pfd.revents & (libc::POLLERR | libc::POLLNVAL)) != 0 {
            return false;
        }
    }
}

/// Native macOS non-activating overlay backend driven by the verified
/// `terminalx-computer-use-macos show-indicator` helper command.
///
/// Routes helper resolution and launch strictly through `macos_native`'s
/// code-identity verified launcher (`code_identity::expected_for` +
/// `macos_native::spawn_checked_with_stdio`). Reports
/// [`IndicatorBackend::is_visual_overlay_available`] as `true` ONLY when
/// running on macOS 14+ and the verified helper resolves cleanly.
#[cfg(target_os = "macos")]
pub struct MacosNonActivatingBackend {
    availability_resolver: VerifiedHelperResolver,
    launch_resolver: VerifiedHelperResolver,
    timeout_ms: u64,
    ready_timeout: Duration,
    active_overlays: Mutex<HashMap<u64, (String, Arc<OverlayProcessHandle>)>>,
    next_overlay_id: AtomicU64,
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
        let resolver: VerifiedHelperResolver =
            Arc::new(|| super::macos_native::resolve_verified_helper_launch(None, None));
        Self::with_verified_resolvers(resolver.clone(), resolver)
    }

    pub fn with_resource_dir(resource_dir: Arc<Mutex<Option<PathBuf>>>) -> Self {
        let resolver: VerifiedHelperResolver = Arc::new(move || {
            let dir = resource_dir.lock().unwrap_or_else(|p| p.into_inner()).clone();
            super::macos_native::resolve_verified_helper_launch(dir.as_deref(), None)
        });
        Self::with_verified_resolvers(resolver.clone(), resolver)
    }

    /// Wire the indicator backend to the exact same `resource_dir`,
    /// `app_identifier`, and verified [`super::ResolvedCache`] used by
    /// `ComputerService` and `MacosNativeProvider`.
    pub(crate) fn with_service_context(
        resource_dir: Arc<Mutex<Option<PathBuf>>>,
        app_identifier: Arc<Mutex<Option<String>>>,
        resolved: super::ResolvedCache,
    ) -> Self {
        let resolve_with_reuse = |reuse: Duration,
                                  resource_dir: Arc<Mutex<Option<PathBuf>>>,
                                  app_identifier: Arc<Mutex<Option<String>>>,
                                  resolved: super::ResolvedCache|
         -> VerifiedHelperResolver {
            Arc::new(move || {
                if !super::macos_native::is_macos_14_or_newer() {
                    return None;
                }
                let dir = resource_dir.lock().unwrap_or_else(|p| p.into_inner()).clone();
                let bundled = super::helper_app_path(dir.as_deref())?;
                let identifier = app_identifier.lock().unwrap_or_else(|p| p.into_inner()).clone();
                let helper = super::resolve_cached(
                    &resolved,
                    Some(bundled),
                    identifier.as_deref(),
                    reuse,
                )
                .ok()
                .flatten()?;
                let executable = helper
                    .executable()
                    .filter(|path| super::macos_native::is_executable_file(path))?;
                Some(super::macos_native::HelperLaunch {
                    executable,
                    check: helper.check,
                })
            })
        };

        let availability = resolve_with_reuse(
            super::RESOLVED_HELPER_REUSE,
            resource_dir.clone(),
            app_identifier.clone(),
            resolved.clone(),
        );
        // Every helper spawn resolves afresh (Duration::ZERO), mirroring MacosNativeProvider.
        let launch = resolve_with_reuse(Duration::ZERO, resource_dir, app_identifier, resolved);
        Self::with_verified_resolvers(availability, launch)
    }

    pub fn with_verified_resolvers(
        availability_resolver: VerifiedHelperResolver,
        launch_resolver: VerifiedHelperResolver,
    ) -> Self {
        Self {
            availability_resolver,
            launch_resolver,
            timeout_ms: DEFAULT_INDICATOR_TIMEOUT_MS,
            ready_timeout: OVERLAY_READY_ACK_TIMEOUT,
            active_overlays: Mutex::new(HashMap::new()),
            next_overlay_id: AtomicU64::new(1),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_unchecked_helper_path_for_tests(path: Option<PathBuf>) -> Self {
        let resolver: VerifiedHelperResolver = Arc::new(move || {
            let executable = path.clone()?;
            Some(super::macos_native::HelperLaunch {
                executable,
                check: Arc::new(|_| Ok(())),
            })
        });
        Self::with_verified_resolvers(resolver.clone(), resolver)
    }

    #[cfg(test)]
    pub(crate) fn with_checked_helper_for_tests(
        path: PathBuf,
        check: super::macos_native::CodeCheck,
    ) -> Self {
        let resolver: VerifiedHelperResolver = Arc::new(move || {
            Some(super::macos_native::HelperLaunch {
                executable: path.clone(),
                check: check.clone(),
            })
        });
        Self::with_verified_resolvers(resolver.clone(), resolver)
    }

    pub fn with_timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = timeout_ms.clamp(MIN_INDICATOR_TIMEOUT_MS, MAX_INDICATOR_TIMEOUT_MS);
        self
    }

    fn resolve_available_launch(&self) -> Option<super::macos_native::HelperLaunch> {
        if !super::macos_native::is_macos_14_or_newer() {
            return None;
        }
        let launch = (self.availability_resolver)()?;
        super::macos_native::is_executable_file(&launch.executable).then_some(launch)
    }

    fn resolve_fresh_launch(&self) -> Option<super::macos_native::HelperLaunch> {
        if !super::macos_native::is_macos_14_or_newer() {
            return None;
        }
        let launch = (self.launch_resolver)()?;
        super::macos_native::is_executable_file(&launch.executable).then_some(launch)
    }

    fn spawn_overlay(&self, state: &IndicatorState) -> Option<Arc<OverlayProcessHandle>> {
        use std::ffi::OsString;
        use std::os::fd::AsRawFd;

        if !state.contract.is_safe_non_activating() {
            return None;
        }
        let bounds = state.bounds.filter(WindowBounds::is_valid)?;
        let launch = self.resolve_fresh_launch()?;
        let capped_timeout_ms = self
            .timeout_ms
            .clamp(MIN_INDICATOR_TIMEOUT_MS, MAX_INDICATOR_TIMEOUT_MS);

        let (stdin_read, stdin_write) = match make_cloexec_pipe() {
            Ok(pipe) => pipe,
            Err(err) => {
                log::debug!("computer-use indicator overlay stdin pipe failed: {err}");
                return None;
            }
        };
        let (stdout_read, stdout_write) = match make_cloexec_pipe() {
            Ok(pipe) => pipe,
            Err(err) => {
                log::debug!("computer-use indicator overlay stdout pipe failed: {err}");
                return None;
            }
        };

        let mut args: Vec<OsString> = vec![
            "show-indicator".into(),
            "--x".into(),
            bounds.x.to_string().into(),
            "--y".into(),
            bounds.y.to_string().into(),
            "--width".into(),
            bounds.width.to_string().into(),
            "--height".into(),
            bounds.height.to_string().into(),
            "--timeout-ms".into(),
            capped_timeout_ms.to_string().into(),
            "--rim-width".into(),
            state.contract.rim_width_px.to_string().into(),
        ];

        if let Ok(window_id) = state.window_key.parse::<u32>() {
            args.push("--window-id".into());
            args.push(window_id.to_string().into());
        }

        let child = match super::macos_native::spawn_checked_with_stdio(
            &launch.executable,
            &args,
            Some(stdin_read.as_raw_fd()),
            Some(stdout_write.as_raw_fd()),
            None,
            &launch.check,
        ) {
            Ok(child) => child,
            Err(err) => {
                log::debug!("computer-use native macOS indicator overlay failed to launch: {err}");
                return None;
            }
        };

        // Parent closes child ends immediately so EOF propagation works reliably.
        drop(stdin_read);
        drop(stdout_write);

        let handle = Arc::new(OverlayProcessHandle::from_checked(
            child,
            std::fs::File::from(stdin_write),
        ));

        let ready = wait_for_ready_ack(stdout_read, self.ready_timeout);
        if !handle.is_alive() {
            // Helper exited cleanly before staying up (e.g. target window no longer visible).
            handle.terminate();
            return None;
        }

        let overlay_id = self.next_overlay_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut active = self
                .active_overlays
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            active.retain(|_, (_, existing)| existing.is_alive());
            active.insert(overlay_id, (state.window_key.clone(), handle.clone()));
        }

        log::debug!(
            "computer-use native macOS indicator overlay launched (borderless={}, ignoresMouseEvents={}, nonActivating={}, timeoutMs={}, readyAck={})",
            state.contract.borderless,
            state.contract.ignores_mouse_events,
            state.contract.non_activating,
            capped_timeout_ms,
            ready
        );
        Some(handle)
    }
}

#[cfg(target_os = "macos")]
impl IndicatorBackend for MacosNonActivatingBackend {
    fn is_visual_overlay_available(&self) -> bool {
        self.resolve_available_launch().is_some()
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

    fn show_with_handle(&self, state: &IndicatorState) -> Option<Arc<OverlayProcessHandle>> {
        self.show(state);
        self.spawn_overlay(state)
    }

    fn hide(&self, window_key: &str) {
        let to_terminate: Vec<Arc<OverlayProcessHandle>> = {
            let mut active = self
                .active_overlays
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let matching_ids: Vec<u64> = active
                .iter()
                .filter_map(|(&id, (key, _))| (key == window_key).then_some(id))
                .collect();
            matching_ids
                .into_iter()
                .filter_map(|id| active.remove(&id).map(|(_, handle)| handle))
                .collect()
        };
        for handle in to_terminate {
            handle.terminate();
        }
        log::debug!("computer-use indicator rim cleared");
    }

    fn hide_all(&self) {
        let to_terminate: Vec<Arc<OverlayProcessHandle>> = {
            let mut active = self
                .active_overlays
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            active.drain().map(|(_, (_, handle))| handle).collect()
        };
        for handle in to_terminate {
            handle.terminate();
        }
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

fn backend_for_service(
    resource_dir: Arc<Mutex<Option<PathBuf>>>,
    app_identifier: Arc<Mutex<Option<String>>>,
    resolved: super::ResolvedCache,
) -> Arc<dyn IndicatorBackend> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(MacosNonActivatingBackend::with_service_context(
            resource_dir,
            app_identifier,
            resolved,
        ))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (resource_dir, app_identifier, resolved);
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

/// Build the JSON payload for an in-process `showIndicator` RPC to the
/// persistent macOS helper session, matching the `show-indicator` CLI contract.
pub fn show_indicator_rpc_params(
    window_key: &str,
    bounds: WindowBounds,
    contract: &IndicatorWindowContract,
    timeout_ms: u64,
) -> Value {
    let capped_timeout_ms = timeout_ms.clamp(MIN_INDICATOR_TIMEOUT_MS, MAX_INDICATOR_TIMEOUT_MS);
    let mut map = serde_json::Map::new();
    map.insert("windowKey".into(), json!(window_key));
    if let Ok(window_id) = window_key.parse::<u32>() {
        map.insert("windowId".into(), json!(window_id));
    }
    map.insert("x".into(), json!(bounds.x));
    map.insert("y".into(), json!(bounds.y));
    map.insert("width".into(), json!(bounds.width));
    map.insert("height".into(), json!(bounds.height));
    map.insert("rimWidth".into(), json!(contract.rim_width_px));
    map.insert("timeoutMs".into(), json!(capped_timeout_ms));
    Value::Object(map)
}

type InProcessHideFn = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;
type InProcessHideRegistry = Arc<Mutex<HashMap<u64, (String, InProcessHideFn)>>>;
type InProcessHideSlot = (u64, InProcessHideFn, InProcessHideRegistry);

/// Opt-in controller tracking active leased windows and driving a non-activating
/// indicator rim while a computer-use action is in flight.
pub struct TargetWindowIndicator {
    enabled: AtomicBool,
    contract: IndicatorWindowContract,
    backend: Arc<dyn IndicatorBackend>,
    active: Arc<Mutex<HashMap<String, IndicatorState>>>,
    in_process_hides: InProcessHideRegistry,
    next_in_process_id: AtomicU64,
}

impl TargetWindowIndicator {
    pub fn new(enabled: bool, backend: Arc<dyn IndicatorBackend>) -> Self {
        Self {
            enabled: AtomicBool::new(enabled),
            contract: IndicatorWindowContract::default(),
            backend,
            active: Arc::new(Mutex::new(HashMap::new())),
            in_process_hides: Arc::new(Mutex::new(HashMap::new())),
            next_in_process_id: AtomicU64::new(1),
        }
    }

    /// Default controller: opt-in via `TERMINALX_COMPUTER_INDICATOR_RIM=1`.
    pub fn opt_in_default() -> Self {
        Self::new(env_enabled(), default_backend())
    }

    /// Opt-in controller wired to a shared Tauri resource directory so helper
    /// resolution reflects runtime `set_resource_dir` updates.
    pub fn opt_in_for_resource_dir(resource_dir: Arc<Mutex<Option<PathBuf>>>) -> Self {
        Self::opt_in_for_service(
            resource_dir,
            Arc::new(Mutex::new(None)),
            Arc::new(Mutex::new(None)),
        )
    }

    /// Opt-in controller wired to `ComputerService`'s shared `resource_dir`,
    /// `app_identifier`, and verified [`super::ResolvedCache`].
    pub(crate) fn opt_in_for_service(
        resource_dir: Arc<Mutex<Option<PathBuf>>>,
        app_identifier: Arc<Mutex<Option<String>>>,
        resolved: super::ResolvedCache,
    ) -> Self {
        Self::new(
            env_enabled(),
            backend_for_service(resource_dir, app_identifier, resolved),
        )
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
            let mut in_process_keys = std::collections::HashSet::new();
            let hides: Vec<InProcessHideFn> = {
                let mut guard = self
                    .in_process_hides
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard
                    .drain()
                    .map(|(_, (key, hide))| {
                        in_process_keys.insert(key);
                        hide
                    })
                    .collect()
            };
            for hide in hides {
                if let Some(cb) = hide.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    cb();
                }
            }
            let keys: Vec<String> = {
                let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
                guard.drain().map(|(k, _)| k).collect()
            };
            for key in keys {
                if !in_process_keys.contains(&key) {
                    self.backend.hide(&key);
                }
            }
            self.backend.hide_all();
        }
    }

    pub fn contract(&self) -> &IndicatorWindowContract {
        &self.contract
    }

    /// Activate the indicator rim, first attempting an optional in-process
    /// `showIndicator` RPC on an already running persistent helper session and
    /// cleanly falling back to [`Self::activate`] (the out-of-process overlay
    /// helper) when unsupported or unavailable.
    pub fn activate_with_in_process(
        &self,
        window_key: impl Into<String>,
        bounds: Option<WindowBounds>,
        try_show_rpc: impl FnOnce(Value) -> bool,
        make_hide_rpc: impl FnOnce(String) -> Box<dyn FnOnce() + Send>,
    ) -> IndicatorGuard {
        let key = window_key.into();
        if !self.is_enabled() {
            return IndicatorGuard {
                window_key: None,
                overlay: None,
                in_process_hide: None,
                backend: self.backend.clone(),
                active: self.active.clone(),
            };
        }
        let valid_bounds = bounds.filter(WindowBounds::is_valid);
        if let Some(b) = valid_bounds {
            if self.contract.is_safe_non_activating() {
                let rpc_params = show_indicator_rpc_params(
                    &key,
                    b,
                    &self.contract,
                    DEFAULT_INDICATOR_TIMEOUT_MS,
                );
                if try_show_rpc(rpc_params) {
                    let state = IndicatorState {
                        window_key: key.clone(),
                        bounds: Some(b),
                        active: true,
                        contract: self.contract.clone(),
                        activated_at_ms: now_epoch_ms(),
                    };
                    {
                        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
                        guard.insert(key.clone(), state);
                    }
                    let hide_cb = make_hide_rpc(key.clone());
                    if !self.is_enabled() {
                        hide_cb();
                        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
                        guard.remove(&key);
                        return IndicatorGuard {
                            window_key: None,
                            overlay: None,
                            in_process_hide: None,
                            backend: self.backend.clone(),
                            active: self.active.clone(),
                        };
                    }
                    let id = self.next_in_process_id.fetch_add(1, Ordering::Relaxed);
                    let shared_hide: InProcessHideFn = Arc::new(Mutex::new(Some(hide_cb)));
                    {
                        let mut hides = self
                            .in_process_hides
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        hides.insert(id, (key.clone(), shared_hide.clone()));
                    }
                    return IndicatorGuard {
                        window_key: Some(key),
                        overlay: None,
                        in_process_hide: Some((id, shared_hide, self.in_process_hides.clone())),
                        backend: self.backend.clone(),
                        active: self.active.clone(),
                    };
                }
            }
        }
        self.activate(key, bounds)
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
                in_process_hide: None,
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
        // Close the race window if `set_enabled(false)` ran concurrently while
        // the overlay process was launching.
        if !self.is_enabled() {
            if let Some(handle) = overlay {
                handle.terminate();
            }
            {
                let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&key);
            }
            self.backend.hide(&key);
            return IndicatorGuard {
                window_key: None,
                overlay: None,
                in_process_hide: None,
                backend: self.backend.clone(),
                active: self.active.clone(),
            };
        }
        IndicatorGuard {
            window_key: Some(key),
            overlay,
            in_process_hide: None,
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
    overlay: Option<Arc<OverlayProcessHandle>>,
    in_process_hide: Option<InProcessHideSlot>,
    backend: Arc<dyn IndicatorBackend>,
    active: Arc<Mutex<HashMap<String, IndicatorState>>>,
}

impl IndicatorGuard {
    /// True only when this guard currently owns a live native overlay helper
    /// process confirmed running via `try_wait()`.
    pub fn has_live_overlay(&self) -> bool {
        self.overlay.as_ref().is_some_and(|handle| handle.is_alive())
    }

    /// True when this guard is backed by an in-process helper `showIndicator`
    /// RPC rather than an out-of-process overlay subprocess.
    pub fn is_in_process(&self) -> bool {
        self.in_process_hide.as_ref().is_some_and(|(_, hide, _)| {
            hide.lock().unwrap_or_else(|e| e.into_inner()).is_some()
        })
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn overlay_pid(&self) -> Option<u32> {
        self.overlay.as_ref().map(|handle| handle.pid())
    }
}

impl Drop for IndicatorGuard {
    fn drop(&mut self) {
        // Close stdin + terminate & reap the native overlay process immediately.
        if let Some(handle) = self.overlay.take() {
            handle.terminate();
        }

        let handled_in_process = if let Some((id, hide, registry)) = self.in_process_hide.take() {
            registry
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
            if let Some(cb) = hide.lock().unwrap_or_else(|e| e.into_inner()).take() {
                cb();
            }
            true
        } else {
            false
        };

        if let Some(key) = self.window_key.take() {
            let removed = {
                let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&key).is_some()
            };
            if removed && !handled_in_process {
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
    fn in_process_indicator_activates_hides_on_drop_and_disable_and_falls_back_when_unsupported() {
        let backend = Arc::new(RecordingBackend::default());
        let indicator = TargetWindowIndicator::new(true, backend.clone());
        let bounds = WindowBounds {
            x: 15.0,
            y: 25.0,
            width: 500.0,
            height: 350.0,
        };

        // 1. Supported in-process RPC bypasses backend subprocess and hides on drop.
        let rpc_events = Arc::new(Mutex::new(Vec::<String>::new()));
        let show_log = rpc_events.clone();
        let hide_log = rpc_events.clone();
        let guard = indicator.activate_with_in_process(
            "42",
            Some(bounds),
            move |params| {
                assert_eq!(params["windowKey"], "42");
                assert_eq!(params["windowId"], 42);
                assert_eq!(params["width"], 500.0);
                show_log.lock().unwrap().push("rpc-show:42".into());
                true
            },
            move |key| {
                Box::new(move || {
                    hide_log.lock().unwrap().push(format!("rpc-hide:{key}"));
                })
            },
        );
        assert!(guard.is_in_process());
        assert!(backend.events.lock().unwrap().is_empty());
        assert_eq!(indicator.active_windows().len(), 1);
        drop(guard);
        assert_eq!(
            *rpc_events.lock().unwrap(),
            vec!["rpc-show:42".to_string(), "rpc-hide:42".to_string()]
        );
        assert!(indicator.active_windows().is_empty());

        // 2. Disabling while active invokes hide immediately (and drop does not double-hide).
        let disable_hides = Arc::new(Mutex::new(0usize));
        let disable_hides_cb = disable_hides.clone();
        let guard2 = indicator.activate_with_in_process(
            "99",
            Some(bounds),
            |_| true,
            move |_| {
                Box::new(move || {
                    *disable_hides_cb.lock().unwrap() += 1;
                })
            },
        );
        indicator.set_enabled(false);
        assert_eq!(*disable_hides.lock().unwrap(), 1);
        assert!(!guard2.is_in_process());
        drop(guard2);
        assert_eq!(*disable_hides.lock().unwrap(), 1);

        // 3. Unsupported in-process RPC (returns false) falls back cleanly to backend.
        indicator.set_enabled(true);
        let fallback_guard = indicator.activate_with_in_process(
            "77",
            Some(bounds),
            |_| false,
            |_| Box::new(|| panic!("hide rpc must not run when show fell back")),
        );
        assert!(!fallback_guard.is_in_process());
        drop(fallback_guard);
        assert_eq!(
            *backend.events.lock().unwrap(),
            vec!["show:77".to_string(), "hide:77".to_string()]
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
            Arc::new(
                MacosNonActivatingBackend::with_unchecked_helper_path_for_tests(Some(
                    PathBuf::from("/definitely/missing/terminalx-computer-use-macos"),
                )),
            ),
        );
        assert!(!missing.target_window_indicator_available());

        let none = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_unchecked_helper_path_for_tests(None)),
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
            Arc::new(MacosNonActivatingBackend::with_unchecked_helper_path_for_tests(Some(
                non_exec,
            ))),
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
    fn macos_backend_spawns_show_indicator_with_ready_ack_and_reaps_cleanly_on_stdin_eof() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let argv_tmp = dir.path().join("argv.tmp");
        let argv_file = dir.path().join("argv.txt");
        let eof_file = dir.path().join("eof.txt");
        let fake_helper = dir.path().join("terminalx-computer-use-macos");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nmv \"{}\" \"{}\"\nprintf 'READY\\n'\nwhile IFS= read -r _line; do :; done\necho eof > \"{}\"\nexit 0\n",
            argv_tmp.display(),
            argv_tmp.display(),
            argv_file.display(),
            eof_file.display()
        );
        std::fs::write(&fake_helper, script).unwrap();
        std::fs::set_permissions(&fake_helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let backend = Arc::new(
            MacosNonActivatingBackend::with_unchecked_helper_path_for_tests(Some(fake_helper))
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
    fn macos_backend_terminates_quickly_when_helper_ignores_stdin_eof() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let fake_helper = dir.path().join("terminalx-computer-use-macos");
        std::fs::write(&fake_helper, "#!/bin/sh\nexec /bin/sleep 30\n").unwrap();
        std::fs::set_permissions(&fake_helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let indicator = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_unchecked_helper_path_for_tests(Some(
                fake_helper,
            ))),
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
        assert!(guard.has_live_overlay());
        assert!(process_alive(pid));

        let drop_started = Instant::now();
        drop(guard);
        let drop_elapsed = drop_started.elapsed();
        assert!(
            !process_alive(pid),
            "unresponsive helper must be terminated and reaped on guard drop"
        );
        assert!(
            drop_elapsed < Duration::from_millis(250),
            "teardown must stay well below 500ms stall budget (was {:?})",
            drop_elapsed
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn disabling_indicator_immediately_terminates_active_overlay_and_updates_liveness() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let fake_helper = dir.path().join("terminalx-computer-use-macos");
        std::fs::write(
            &fake_helper,
            "#!/bin/sh\nprintf 'READY\\n'\nwhile IFS= read -r _line; do :; done\nexit 0\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let indicator = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_unchecked_helper_path_for_tests(Some(
                fake_helper,
            ))),
        );
        let guard = indicator.activate(
            "88",
            Some(WindowBounds {
                x: 10.0,
                y: 20.0,
                width: 300.0,
                height: 200.0,
            }),
        );
        let pid = guard.overlay_pid().unwrap();
        assert!(guard.has_live_overlay());
        assert!(process_alive(pid));

        // Disabling while the guard is still held must immediately terminate the helper.
        indicator.set_enabled(false);
        assert!(
            !process_alive(pid),
            "set_enabled(false) must immediately terminate and reap active overlay helpers"
        );
        assert!(
            !guard.has_live_overlay(),
            "guard.has_live_overlay() must reflect terminated helper"
        );
        assert!(indicator.active_windows().is_empty());

        // Subsequent drop must be an instant no-op.
        drop(guard);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn has_live_overlay_checks_real_child_liveness_via_try_wait() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let fake_helper = dir.path().join("terminalx-computer-use-macos");
        // Emits READY, then exits on its own after 30ms.
        std::fs::write(
            &fake_helper,
            "#!/bin/sh\nprintf 'READY\\n'\n/bin/sleep 0.03\nexit 0\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let indicator = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_unchecked_helper_path_for_tests(Some(
                fake_helper,
            ))),
        );
        let guard = indicator.activate(
            "99",
            Some(WindowBounds {
                x: 10.0,
                y: 20.0,
                width: 300.0,
                height: 200.0,
            }),
        );
        assert!(guard.has_live_overlay());

        let deadline = Instant::now() + Duration::from_secs(2);
        while guard.has_live_overlay() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            !guard.has_live_overlay(),
            "has_live_overlay() must return false once the child process exits"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_backend_refuses_helper_failing_code_identity_check_before_it_runs() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let ran_marker = dir.path().join("ran.txt");
        let fake_helper = dir.path().join("terminalx-computer-use-macos");
        std::fs::write(
            &fake_helper,
            format!("#!/bin/sh\necho ran > \"{}\"\nexec /bin/sleep 10\n", ran_marker.display()),
        )
        .unwrap();
        std::fs::set_permissions(&fake_helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let refuse: super::super::macos_native::CodeCheck =
            Arc::new(|_| Err("code identity mismatch".into()));
        let indicator = TargetWindowIndicator::new(
            true,
            Arc::new(MacosNonActivatingBackend::with_checked_helper_for_tests(
                fake_helper,
                refuse,
            )),
        );
        let guard = indicator.activate(
            "105",
            Some(WindowBounds {
                x: 0.0,
                y: 0.0,
                width: 200.0,
                height: 150.0,
            }),
        );
        assert!(!guard.has_live_overlay());
        assert!(
            !ran_marker.exists(),
            "a helper rejected by code-identity verification must never execute a single line"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn default_macos_indicator_availability_matches_verified_helper() {
        let resolved = super::super::macos_native::resolve_verified_helper_launch(None, None);
        let indicator = TargetWindowIndicator::opt_in_default();
        assert_eq!(
            indicator.target_window_indicator_available(),
            resolved.is_some()
        );

        // If a real signed native helper is built locally, verify spawn + drop leaves zero orphans
        // and an invalid --window-id exits cleanly without floating a ghost rim.
        if resolved.is_some() {
            indicator.set_enabled(true);
            let ghost_guard = indicator.activate(
                "999999999",
                Some(WindowBounds {
                    x: 100.0,
                    y: 100.0,
                    width: 320.0,
                    height: 200.0,
                }),
            );
            // The helper looks the window up once it has started, which on a
            // busy machine takes longer than the READY wait. It must end by
            // itself, well before its own timeout would end it.
            let deadline = Instant::now() + Duration::from_millis(DEFAULT_INDICATOR_TIMEOUT_MS / 2);
            while ghost_guard.has_live_overlay() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(
                !ghost_guard.has_live_overlay(),
                "non-existent windowId must exit cleanly without floating a ghost rim"
            );
            drop(ghost_guard);

            let guard = indicator.activate(
                "overlay-test",
                Some(WindowBounds {
                    x: 100.0,
                    y: 100.0,
                    width: 320.0,
                    height: 200.0,
                }),
            );
            if let Some(pid) = guard.overlay_pid() {
                drop(guard);
                assert!(
                    !process_alive(pid),
                    "real Swift helper overlay must exit cleanly on guard drop"
                );
            }
        }
    }
}
