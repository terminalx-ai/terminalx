//! Computer use: let agents observe and operate desktop apps through the
//! `terminalx computer …` command family.
//!
//! The agent-facing contract (commands, flags, result shapes, error codes)
//! is inherited from the Legacy TerminalX app so the `computer-use` skill
//! already installed on user machines keeps working unchanged. The runtime
//! is different: instead of a Node sidecar, a [`ComputerService`] owned by
//! the app picks a [`ComputerProvider`] for the platform and speaks to it
//! directly.
//!
//! On macOS the provider is a signed helper app, "TerminalX Computer Use Helper.app",
//! which owns the Accessibility and Screen Recording grants. Because the
//! grants belong to that bundle rather than to whichever process asks, a
//! plain agent shell can drive desktop apps without holding any permission
//! itself. That permission architecture is the whole reason the helper is a
//! separate bundle and not a library linked into the app.

pub mod cli;
pub mod code_identity;
pub mod desktop_script;
#[cfg(unix)]
pub mod helper_install;
pub mod hid_gate;
pub mod indicator;
pub mod macos_native;
pub mod password_guard;
pub mod permissions;
pub mod screenshot;
pub mod skycua;
pub mod validation;
pub mod window_lease;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Wire name of the helper app bundle inside `Contents/Resources`.
pub const HELPER_APP_NAME: &str = "TerminalX Computer Use Helper.app";
/// Executable inside the helper bundle.
pub const HELPER_EXECUTABLE_NAME: &str = "terminalx-computer-use-macos";
/// Environment override for the helper location (dev builds, smoke tests).
pub const HELPER_APP_PATH_ENV: &str = "TERMINALX_COMPUTER_MACOS_HELPER_APP_PATH";
/// The helper protocol this app speaks; the handshake must agree.
pub const REQUIRED_PROTOCOL_VERSION: u64 = 1;
/// The error an action on TerminalX's own windows answers.
pub const OWN_APP_PROTECTED: &str = "own_app_protected";
/// The released TerminalX bundle identifier; never automated even in dev/test builds.
pub const RELEASE_APP_BUNDLE_ID: &str = "com.terminalx.next";
/// Case-insensitive selector fragments identifying TerminalX / Raccoon windows or bundles.
const OWN_APP_SELECTOR_FRAGMENTS: &[&str] = &[
    "terminalx",
    "terminal-x",
    "terminal x",
    "com.terminalx",
    "raccoon",
];
/// Escape hatch for TerminalX's own UI tests: a test build started with this
/// set to `1` may drive its own windows. It is read from this process's own
/// environment, once, and only in a debug build. A child process (an agent)
/// cannot set it for the app, cannot pass it in a request (it travels in the
/// helper handshake, which only the app sends), and a released app and a
/// released helper both ignore it. Starting a second test build with it set
/// only lets that build drive itself.
pub const ALLOW_OWN_WINDOWS_ENV: &str = "TERMINALX_COMPUTER_USE_TEST_ALLOW_OWN_WINDOWS";

pub fn own_windows_allowed_for_tests() -> bool {
    static ALLOWED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ALLOWED.get_or_init(|| own_windows_allowed(cfg!(debug_assertions), std::env::var(ALLOW_OWN_WINDOWS_ENV).ok().as_deref()))
}

fn own_windows_allowed(test_build: bool, value: Option<&str>) -> bool {
    test_build && value == Some("1")
}

/// Whether the user's `experimental.computerUseOwnApp` setting allows Computer
/// Use to observe and operate TerminalX's own windows (default `true`).
pub fn own_app_setting_allowed() -> bool {
    crate::store::settings::load_arc().experimental.computer_use_own_app
}

/// True when `params["app"]` targets this process or TerminalX/Raccoon by PID,
/// app name, bundle id, or window title selector.
///
/// The released app identifier (`com.terminalx.next`) remains protected when
/// only `allow_own_windows` (the debug test escape hatch) is set; passing
/// `allow_own_app_setting = true` lifts both checks when the user has enabled
/// `experimental.computerUseOwnApp`.
pub(crate) fn targets_own_app_with_setting(
    params: &Value,
    this_pid: u32,
    app_identifier: Option<&str>,
    allow_own_windows: bool,
    allow_own_app_setting: bool,
) -> bool {
    if allow_own_app_setting {
        return false;
    }
    targets_own_app(params, this_pid, app_identifier, allow_own_windows)
}

/// True when `params["app"]` targets this process or TerminalX/Raccoon by PID,
/// app name, bundle id, or window title selector.
///
/// The released app identifier (`com.terminalx.next`) is unconditionally
/// protected even when `allow_own_windows` is true (mirroring macOS
/// `OwnAppProtection.swift`).
pub(crate) fn targets_own_app(
    params: &Value,
    this_pid: u32,
    app_identifier: Option<&str>,
    allow_own_windows: bool,
) -> bool {
    let Some(raw) = params.get("app").and_then(Value::as_str) else {
        return false;
    };
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    if normalized == RELEASE_APP_BUNDLE_ID || normalized.contains(RELEASE_APP_BUNDLE_ID) {
        return true;
    }
    if allow_own_windows {
        return false;
    }
    if let Some(pid_text) = normalized.strip_prefix("pid:").map(str::trim) {
        if pid_text.parse::<u32>().ok() == Some(this_pid) {
            return true;
        }
    } else if normalized.parse::<u32>().ok() == Some(this_pid) {
        return true;
    }
    if let Some(id) = app_identifier.map(str::trim).filter(|s| !s.is_empty()) {
        let lower_id = id.to_ascii_lowercase();
        if normalized == lower_id || normalized.contains(&lower_id) {
            return true;
        }
    }
    OWN_APP_SELECTOR_FRAGMENTS
        .iter()
        .any(|fragment| normalized.contains(fragment))
}

/// True when an `--app` selector names this process or TerminalX/Raccoon.
#[cfg(test)]
fn targets_this_process(params: &Value, this_pid: u32) -> bool {
    targets_own_app(params, this_pid, None, false)
}

/// Metadata describing this TerminalX host process, attached by the trusted
/// Rust bridge to Linux/Windows helper operations so they enforce the same
/// `own_app_protected` isolation as macOS `OwnAppProtection.swift`.
pub fn own_app_context(app_identifier: Option<&str>) -> Value {
    let pid = std::process::id();
    let exe_path = std::env::current_exe()
        .ok()
        .map(|p| std::fs::canonicalize(&p).unwrap_or(p))
        .map(|p| p.to_string_lossy().into_owned());
    let exe_name = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()));
    #[cfg(unix)]
    let process_group_id = Some(unsafe { libc::getpgrp() } as u32);
    #[cfg(not(unix))]
    let process_group_id: Option<u32> = None;
    json!({
        "pid": pid,
        "processGroupId": process_group_id,
        "executablePath": exe_path,
        "executableName": exe_name,
        "appIdentifier": app_identifier,
        "releaseBundleId": RELEASE_APP_BUNDLE_ID,
        "appNames": ["TerminalX", "TerminalX Next", "Raccoon"],
        "windowClasses": ["terminalx", "terminalx-next", RELEASE_APP_BUNDLE_ID, "raccoon"],
        "allowOwnWindowsForTests": own_windows_allowed_for_tests(),
        "allowOwnApp": own_app_setting_allowed(),
    })
}

fn own_app_protected() -> ComputerError {
    ComputerError::new(
        OWN_APP_PROTECTED,
        "Raw computer use cannot operate TerminalX. For explicitly authorized session controls use terminalx computer self-ui authorize; for Autopilot use terminalx pipelines start. Confirmations and security overrides remain person-only.",
    )
}

fn check_confirmation_gate() -> Result<(), ComputerError> {
    if crate::cloud_control::confirming() {
        return Err(ComputerError::new(
            "confirmation_pending",
            "TerminalX is asking the person to confirm a request. Computer use cannot click, type or press keys until they have answered it themselves.",
        ));
    }
    Ok(())
}

/// A failure the agent can act on: `code` is one of the guide's error codes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComputerError {
    pub code: String,
    pub message: String,
}

impl ComputerError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_argument", message)
    }

    pub fn accessibility(message: impl Into<String>) -> Self {
        Self::new("accessibility_error", message)
    }

    /// The recovery line printed under an error, mirroring the skill guide's
    /// error section so a pretty-output failure teaches the same next step.
    pub fn recovery(&self) -> String {
        recovery_for(&self.code).into()
    }
}

impl std::fmt::Display for ComputerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ComputerError {}

pub fn recovery_for(code: &str) -> &'static str {
    match code {
        "app_not_found" => "Run terminalx computer list-apps and retry with the bundle id or pid:<n>; website names are not desktop apps.",
        "app_not_running" => "The target quit and computer use never launches apps: start it, run terminalx computer list-apps, then retry with pid:<n>.",
        "app_blocked" => "Stop; this app is intentionally blocked from computer use.",
        "own_app_protected" => "Use terminalx computer self-ui authorize for scoped, person-approved session controls, or terminalx pipelines start SESSION-OR-TAB --adopt-pr for an existing PR. Raw clicks, screenshots, confirmations and security overrides remain protected.",
        "confirmation_pending" => "Stop and wait for the person: only they can answer a TerminalX confirmation. Do not retry in a loop.",
        "window_not_found" | "window_stale" => "Run terminalx computer list-windows --app <app>, choose a current selector, then rerun get-app-state.",
        "window_busy" => "Another computer-use action holds this window's exclusive lease; wait briefly and retry.",
        "user_actively_typing" => "The user is actively typing or moving the pointer; wait until host input is quiet before retrying.",
        "secure_field_blocked" => "Password and secure input fields cannot be read by computer use; ask the user to enter credentials directly.",
        "window_not_focused" => "Retry once with --restore-window; if restore was already requested, bring the app forward manually.",
        "element_not_found" => "Run get-app-state again and use a fresh element index from the returned tree.",
        "unsupported_capability" => "Use a semantic alternative; if the message names a missing helper, build or reinstall TerminalX.",
        "action_not_supported" => "Inspect the element's listed actions and retry with one of those names, or use click or set-value.",
        "value_not_settable" => "Focus the element and use type-text, then inspect the returned state before assuming it landed.",
        "element_not_clickable" => "Use a parent or child element with a frame, or window-local coordinates from the latest screenshot.",
        "invalid_argument" => "Fix the command flags; do not retry the same command unchanged.",
        "action_timeout" => "Inspect current state before retrying; use --no-screenshot if observation is slow.",
        "screenshot_failed" => "Use --no-screenshot if the tree is enough; if Screen Recording is named, run terminalx computer permissions --id screenshots.",
        "accessibility_error" => "Run terminalx computer capabilities; if Accessibility is named, run terminalx computer permissions --id accessibility.",
        "permission_denied" => "Run terminalx computer permissions --json and follow the platform prerequisites, then retry.",
        "provider_incompatible" => "Update TerminalX so the app and its computer-use helper match, then retry.",
        _ => "Report this error and stop rather than guessing at desktop state.",
    }
}

/// The action methods every provider may implement. Observation methods
/// (`listApps`, `listWindows`, `getAppState`) are separate trait methods.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionMethod {
    Click,
    PerformSecondaryAction,
    Scroll,
    Drag,
    TypeText,
    PressKey,
    Hotkey,
    PasteText,
    SetValue,
}

impl ActionMethod {
    pub fn from_wire(name: &str) -> Option<Self> {
        Some(match name {
            "click" => Self::Click,
            "performSecondaryAction" => Self::PerformSecondaryAction,
            "scroll" => Self::Scroll,
            "drag" => Self::Drag,
            "typeText" => Self::TypeText,
            "pressKey" => Self::PressKey,
            "hotkey" => Self::Hotkey,
            "pasteText" => Self::PasteText,
            "setValue" => Self::SetValue,
            _ => return None,
        })
    }

    /// The helper's method name.
    pub fn wire(self) -> &'static str {
        match self {
            Self::Click => "click",
            Self::PerformSecondaryAction => "performSecondaryAction",
            Self::Scroll => "scroll",
            Self::Drag => "drag",
            Self::TypeText => "typeText",
            Self::PressKey => "pressKey",
            Self::Hotkey => "hotkey",
            Self::PasteText => "pasteText",
            Self::SetValue => "setValue",
        }
    }

    /// The `supports.actions` key that must be true before the action is sent.
    pub fn capability_key(self) -> &'static str {
        match self {
            Self::PerformSecondaryAction => "performAction",
            other => other.wire(),
        }
    }
}

/// One platform backend. Methods take `&mut self` because a provider owns a
/// connection; the service serialises calls with a mutex.
pub trait ComputerProvider: Send {
    fn capabilities(&mut self) -> Result<Value, ComputerError>;
    fn list_apps(&mut self) -> Result<Value, ComputerError>;
    fn list_windows(&mut self, params: Value) -> Result<Value, ComputerError>;
    fn snapshot(&mut self, params: Value) -> Result<Value, ComputerError>;
    fn action(&mut self, method: ActionMethod, params: Value) -> Result<Value, ComputerError>;
    /// Optional fast in-band permission status query when a persistent helper
    /// session is already running. Returns `None` when unsupported or idle so
    /// callers fall back to the out-of-band probe.
    fn try_permission_status_in_band(&mut self) -> Option<std::collections::HashMap<String, String>> {
        None
    }
    /// Optional in-process indicator rim presentation over an already running
    /// helper session. Returns `Ok(true)` when handled in-process, `Ok(false)`
    /// to fall back to the out-of-process overlay helper.
    fn try_show_indicator(&mut self, _params: Value) -> Result<bool, ComputerError> {
        Ok(false)
    }
    /// Optional in-process indicator rim dismissal matching [`Self::try_show_indicator`].
    fn try_hide_indicator(&mut self, _window_key: &str) -> Result<bool, ComputerError> {
        Ok(false)
    }
    /// Optional visual-only fast-path frame capture (`captureFrame` RPC) with
    /// zero AX tree crawl. Returns `Ok(None)` when the provider does not
    /// implement `captureFrame`, letting [`ComputerService`] fall back cleanly
    /// to `snapshot`.
    fn try_capture_frame(&mut self, _params: Value) -> Result<Option<Value>, ComputerError> {
        Ok(None)
    }
    /// Optional single-IPC multi-action batch execution (`executeBatch` RPC)
    /// with zero AX tree crawl. Returns `Ok(None)` when the provider does not
    /// implement `executeBatch`, letting [`ComputerService`] fall back cleanly
    /// to sequential single-action RPCs.
    fn try_execute_batch(&mut self, _params: Value) -> Result<Option<Value>, ComputerError> {
        Ok(None)
    }
    fn shutdown(&mut self);
}

/// Where the helper bundle may live, most specific first.
///
/// The `TERMINALX_COMPUTER_MACOS_HELPER_APP_PATH` environment override is only
/// honored in debug builds; release builds strictly use the bundled helper.
pub fn helper_app_candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let env_override = std::env::var_os(HELPER_APP_PATH_ENV);
    helper_app_candidates_with_env(
        resource_dir,
        cfg!(debug_assertions),
        env_override.as_deref(),
    )
}

fn helper_app_candidates_with_env(
    resource_dir: Option<&Path>,
    allow_env_override: bool,
    env_override: Option<&std::ffi::OsStr>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if allow_env_override {
        if let Some(path) = env_override.filter(|p| !p.is_empty()) {
            candidates.push(PathBuf::from(path));
        }
    }
    if let Some(dir) = resource_dir {
        candidates.push(dir.join(HELPER_APP_NAME));
    }
    if let Ok(exe) = std::env::current_exe() {
        // <App>.app/Contents/MacOS/<exe> → <App>.app/Contents/Resources
        if let Some(contents) = exe.parent().and_then(Path::parent) {
            candidates.push(contents.join("Resources").join(HELPER_APP_NAME));
        }
    }
    if cfg!(debug_assertions) {
        let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("../native/computer-use-macos/.build");
        candidates.push(package.join("release-dev").join(HELPER_APP_NAME));
        candidates.push(package.join("release").join(HELPER_APP_NAME));
    }
    candidates
}

pub fn helper_app_path(resource_dir: Option<&Path>) -> Option<PathBuf> {
    helper_app_candidates(resource_dir)
        .into_iter()
        .find(|candidate| helper_executable_in(candidate).is_some())
}

/// A helper ready to use: where it is shipped, where it runs from, which
/// identity its signature declares, and how to recognise it running.
#[derive(Clone)]
pub struct ResolvedHelper {
    /// Inside the app (or a dev build's output): read-only to the app.
    pub bundled: PathBuf,
    /// The bundle to run: `bundled`, or its copy outside the app (#480).
    pub run: PathBuf,
    /// The signing identifier of the bundled helper; the id its TCC rows
    /// carry. Never read from the copy, which anyone of this user can edit.
    pub bundle_id: String,
    /// Accepts only a process running the bundled helper's exact code.
    pub check: macos_native::CodeCheck,
}

impl ResolvedHelper {
    pub fn executable(&self) -> Option<PathBuf> {
        helper_executable_in(&self.run)
    }
}

/// Where copies of a shipped helper run from: the app's own folder, not
/// temporary and not inside any app.
#[cfg(target_os = "macos")]
fn helper_copy_base() -> Option<PathBuf> {
    Some(dirs::data_dir()?.join("TerminalX").join("computer-use-helper"))
}

/// Read the bundled helper's identity, then put its copy in place (#480).
/// macOS charges a helper's screen captures to the app around it, so a
/// helper inside TerminalX.app runs from a copy outside it; see
/// [`helper_install`] and [`code_identity`].
#[cfg(target_os = "macos")]
pub(crate) fn resolve_helper(bundled: PathBuf, app_identifier: Option<&str>) -> Result<ResolvedHelper, ComputerError> {
    let expected = code_identity::expected_for(&bundled, app_identifier).map_err(|detail| {
        ComputerError::new("provider_incompatible", format!("{HELPER_APP_NAME} cannot be used: {detail}"))
    })?;
    let unavailable = |detail: String| {
        ComputerError::new(
            "unsupported_capability",
            format!("TerminalX could not set up {HELPER_APP_NAME} outside the app, where macOS needs it to be to honour its Screen Recording permission: {detail}"),
        )
    };
    let base = helper_copy_base().ok_or_else(|| unavailable("no Application Support folder".into()))?;
    let run = helper_install::helper_to_run(&bundled, &base).map_err(|e| unavailable(e.to_string()))?;
    let bundle_id = expected.identifier.clone();
    let check: macos_native::CodeCheck = Arc::new(move |peer| code_identity::check(peer, &expected));
    Ok(ResolvedHelper { bundled, run, bundle_id, check })
}

/// How long a resolution may be reused by status and permission requests.
/// A helper start always resolves afresh.
pub(crate) const RESOLVED_HELPER_REUSE: Duration = Duration::from_secs(10);

pub(crate) type ResolvedCache = Arc<Mutex<Option<(Instant, ResolvedHelper)>>>;

/// The helper for `bundled`, reusing a resolution younger than `reuse`.
pub(crate) fn resolve_cached(
    cache: &ResolvedCache,
    bundled: Option<PathBuf>,
    app_identifier: Option<&str>,
    reuse: Duration,
) -> Result<Option<ResolvedHelper>, ComputerError> {
    if !cfg!(target_os = "macos") {
        return Ok(None);
    }
    let Some(bundled) = bundled else {
        return Ok(None);
    };
    let mut cached = cache.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((at, helper)) = cached.as_ref() {
        if helper.bundled == bundled && at.elapsed() < reuse {
            return Ok(Some(helper.clone()));
        }
    }
    *cached = None;
    #[cfg(target_os = "macos")]
    {
        let helper = resolve_helper(bundled, app_identifier)?;
        *cached = Some((Instant::now(), helper.clone()));
        Ok(Some(helper))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app_identifier;
        Ok(None)
    }
}

pub fn helper_executable_in(app: &Path) -> Option<PathBuf> {
    let executable = app.join("Contents/MacOS").join(HELPER_EXECUTABLE_NAME);
    executable.is_file().then_some(executable)
}

pub fn provider_unavailable_message() -> String {
    if cfg!(target_os = "macos") {
        format!(
            "computer-use has no native provider for macOS because {HELPER_APP_NAME} was not found or this macOS version is older than 14. For local development, run pnpm build:computer-macos and restart TerminalX from this worktree."
        )
    } else {
        format!(
            "computer-use has no native provider for {} because the desktop provider runtime file was not found. Reinstall TerminalX or set TERMINALX_COMPUTER_DESKTOP_SCRIPT_PROVIDER_PATH to the runtime file.",
            std::env::consts::OS
        )
    }
}

/// The app-wide entry point. Lazily starts a provider on first use and tears
/// it down on shutdown so no helper outlives the app.
pub struct ComputerService {
    resource_dir: Arc<Mutex<Option<PathBuf>>>,
    app_identifier: Arc<Mutex<Option<String>>>,
    provider: Arc<Mutex<Option<Box<dyn ComputerProvider>>>>,
    cached_capabilities: Arc<RwLock<Option<Value>>>,
    resolved: ResolvedCache,
    lease_config: window_lease::LeaseConfig,
    hid_gate: Arc<hid_gate::HidTypingGate>,
    indicator: Arc<indicator::TargetWindowIndicator>,
}

impl ComputerService {
    pub fn new(resource_dir: Option<PathBuf>) -> Self {
        let resource_dir = Arc::new(Mutex::new(resource_dir));
        let app_identifier = Arc::new(Mutex::new(None));
        let resolved: ResolvedCache = Arc::new(Mutex::new(None));
        let indicator = Arc::new(indicator::TargetWindowIndicator::opt_in_for_service(
            resource_dir.clone(),
            app_identifier.clone(),
            resolved.clone(),
        ));
        Self {
            resource_dir,
            app_identifier,
            provider: Arc::new(Mutex::new(None)),
            cached_capabilities: Arc::new(RwLock::new(None)),
            resolved,
            lease_config: window_lease::LeaseConfig::default(),
            hid_gate: Arc::new(hid_gate::HidTypingGate::system_default()),
            indicator,
        }
    }

    /// Access the opt-in non-activating target-window indicator controller.
    pub fn indicator(&self) -> &Arc<indicator::TargetWindowIndicator> {
        &self.indicator
    }

    /// Enable or disable the target-window indicator rim overlay.
    pub fn set_indicator_enabled(&self, enabled: bool) {
        self.indicator.set_enabled(enabled);
    }

    #[cfg(test)]
    pub(crate) fn with_test_harness(
        provider: Box<dyn ComputerProvider>,
        lease_config: window_lease::LeaseConfig,
        hid_gate: Arc<hid_gate::HidTypingGate>,
        indicator: Arc<indicator::TargetWindowIndicator>,
    ) -> Self {
        Self {
            resource_dir: Arc::new(Mutex::new(None)),
            app_identifier: Arc::new(Mutex::new(None)),
            provider: Arc::new(Mutex::new(Some(provider))),
            cached_capabilities: Arc::new(RwLock::new(None)),
            resolved: Arc::new(Mutex::new(None)),
            lease_config,
            hid_gate,
            indicator,
        }
    }

    /// Tauri only knows `Contents/Resources` once the app is running. This
    /// is also the app-start hook, so stale socket directories from a
    /// previous crash are swept here.
    pub fn set_resource_dir(&self, dir: PathBuf, app_identifier: &str) {
        *self.resource_dir.lock().unwrap_or_else(|p| p.into_inner()) = Some(dir);
        *self.app_identifier.lock().unwrap_or_else(|p| p.into_inner()) = Some(app_identifier.to_owned());
        *self.resolved.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.cached_capabilities.write().unwrap_or_else(|p| p.into_inner()) = None;
        permissions::invalidate_status_cache();
        // Older helpers must lose their permissions before the current one
        // is started or probed (PRO-90). Off the main thread: it runs tccutil.
        let helper = self.bundled_helper_app_path();
        permissions::schedule_legacy_cleanup_async(Some(app_identifier.to_owned()), helper);
        #[cfg(unix)]
        {
            let removed = macos_native::sweep_stale_socket_dirs();
            if removed > 0 {
                log::info!("removed {removed} stale computer-use socket director{}", if removed == 1 { "y" } else { "ies" });
            }
        }
    }

    /// The helper bundle shipped with (or built for) this app.
    pub fn bundled_helper_app_path(&self) -> Option<PathBuf> {
        let dir = self.resource_dir.lock().unwrap_or_else(|p| p.into_inner()).clone();
        helper_app_path(dir.as_deref())
    }

    fn app_identifier(&self) -> Option<String> {
        self.app_identifier.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// The helper to probe and ask permissions for (macOS only).
    pub fn helper(&self) -> Result<Option<ResolvedHelper>, ComputerError> {
        resolve_cached(&self.resolved, self.bundled_helper_app_path(), self.app_identifier().as_deref(), RESOLVED_HELPER_REUSE)
    }

    /// Acquire `self.provider` ONLY for the duration of one provider RPC,
    /// lazily starting the provider if needed.
    fn with_provider<T>(
        &self,
        f: impl FnOnce(&mut dyn ComputerProvider) -> Result<T, ComputerError>,
    ) -> Result<T, ComputerError> {
        let mut guard = self
            .provider
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.is_none() {
            *guard = self.start_provider()?;
        }
        let Some(provider) = guard.as_deref_mut() else {
            return Err(ComputerError::new(
                "unsupported_capability",
                provider_unavailable_message(),
            ));
        };
        f(provider)
    }

    fn ensure_provider_ready(&self) -> Result<(), ComputerError> {
        self.with_provider(|_| Ok(()))
    }

    /// Return cached static handshake capabilities when valid (without touching
    /// `self.provider.lock()`), or fetch and cache them in a short lock scope.
    fn cached_or_fetch_capabilities(&self, own_app_allowed: bool) -> Result<Value, ComputerError> {
        {
            let guard = self
                .cached_capabilities
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.as_ref() {
                let setting_matches = cached["supports"]["safety"]["ownAppAllowedBySetting"]
                    .as_bool()
                    .is_none_or(|v| v == own_app_allowed);
                if setting_matches {
                    return Ok(cached.clone());
                }
            }
        }
        let fetched = self.with_provider(|provider| provider.capabilities())?;
        *self
            .cached_capabilities
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(fetched.clone());
        Ok(fetched)
    }

    /// Query permission status, trying an in-band `permissionStatus` RPC first
    /// when a persistent helper session is already running and uncontended,
    /// then falling back to the short-TTL `--no-settle` subprocess probe.
    pub fn permission_status(&self) -> Result<permissions::PermissionStatusResult, ComputerError> {
        if cfg!(target_os = "macos") {
            let in_band_raw = self
                .provider
                .try_lock()
                .ok()
                .and_then(|mut guard| guard.as_deref_mut().and_then(|p| p.try_permission_status_in_band()));
            if let Some(raw) = in_band_raw {
                if let Ok(Some(helper)) = self.helper() {
                    let result = permissions::status_from_raw(&helper, &raw);
                    permissions::cache_status(&helper, &result);
                    return Ok(result);
                }
                let state = |id: permissions::PermissionId| permissions::PermissionState {
                    id,
                    status: raw
                        .get(id.wire())
                        .cloned()
                        .unwrap_or_else(|| "not-granted".into()),
                };
                return Ok(permissions::PermissionStatusResult {
                    platform: std::env::consts::OS.into(),
                    helper_app_path: self
                        .bundled_helper_app_path()
                        .map(|p| p.to_string_lossy().into_owned()),
                    helper_unavailable_reason: None,
                    legacy_helper: permissions::legacy_cleanup_result(),
                    permissions: vec![
                        state(permissions::PermissionId::Accessibility),
                        state(permissions::PermissionId::Screenshots),
                    ],
                });
            }
        }
        permissions::status_cached(self.helper()?.as_ref())
    }

    /// Capture one visual-only frame (`captureFrame` RPC, zero AX crawl) with
    /// clean fallback to `snapshot` when a provider does not implement
    /// `captureFrame`.
    pub fn capture_frame(&self, params: Value, _request_id: &str) -> Result<Value, ComputerError> {
        if targets_own_app_with_setting(
            &params,
            std::process::id(),
            self.app_identifier().as_deref(),
            own_windows_allowed_for_tests(),
            own_app_setting_allowed(),
        ) {
            return Err(own_app_protected());
        }
        validate_capture_frame_params(&params)?;
        password_guard::check_pre_read_params(&params)?;

        if let Some(frame) = self.with_provider(|provider| provider.try_capture_frame(params.clone()))? {
            return Ok(frame);
        }

        // Clean fallback for legacy helpers and non-macOS providers: use `snapshot`
        // and project into the exact flat `captureFrame` response schema.
        let started = Instant::now();
        let mut snap_params = json!({
            "app": params["app"],
        });
        if let Some(wid) = params.get("windowId").filter(|v| !v.is_null()) {
            snap_params["windowId"] = wid.clone();
        }
        if let Some(widx) = params.get("windowIndex").filter(|v| !v.is_null()) {
            snap_params["windowIndex"] = widx.clone();
        }
        if params.get("restoreWindow").and_then(Value::as_bool) == Some(true) {
            snap_params["restoreWindow"] = json!(true);
        }

        let mut snap = self.with_provider(|provider| provider.snapshot(snap_params))?;
        password_guard::sanitize_snapshot(&mut snap);
        let capture_ms = (started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

        let shot = snap.get("screenshot").filter(|v| v.is_object()).ok_or_else(|| {
            let msg = snap
                .get("screenshotStatus")
                .and_then(|s| s.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("screenshot fallback captured no image");
            ComputerError::new("screenshot_failed", msg)
        })?;

        let data_b64 = shot
            .get("data")
            .and_then(Value::as_str)
            .filter(|d| !d.is_empty())
            .ok_or_else(|| {
                ComputerError::new("screenshot_failed", "snapshot fallback returned empty screenshot data")
            })?;
        let raw_bytes = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            data_b64.as_bytes(),
        )
        .map_err(|e| ComputerError::new("screenshot_failed", format!("invalid fallback base64: {e}")))?;

        let frame_hash = skycua::fnv1a_64_hex(&raw_bytes);
        let format = shot
            .get("format")
            .and_then(Value::as_str)
            .unwrap_or("png");
        let width = shot.get("width").and_then(Value::as_u64).unwrap_or(0);
        let height = shot.get("height").and_then(Value::as_u64).unwrap_or(0);
        let scale = shot.get("scale").and_then(Value::as_f64).unwrap_or(1.0);
        let window = snap
            .get("snapshot")
            .and_then(|s| s.get("window"))
            .cloned()
            .unwrap_or(Value::Null);
        let app = snap
            .get("snapshot")
            .and_then(|s| s.get("app"))
            .cloned()
            .unwrap_or(Value::Null);

        let unchanged = params
            .get("ifNoneMatch")
            .and_then(Value::as_str)
            .is_some_and(|etag| etag == frame_hash);
        let inline = params.get("inline").and_then(Value::as_bool).unwrap_or(true);

        Ok(json!({
            "unchanged": unchanged,
            "frameHash": frame_hash,
            "format": format,
            "data": if unchanged || !inline { Value::Null } else { Value::String(data_b64.to_string()) },
            "width": width,
            "height": height,
            "scale": scale,
            "bytes": if unchanged || !inline { 0 } else { raw_bytes.len() },
            "captureMs": capture_ms,
            "encodeMs": 0.0,
            "engine": "snapshotFallback",
            "window": window,
            "app": app,
        }))
    }

    /// Execute a validated sequence of actions in ONE IPC round-trip
    /// (`executeBatch` RPC, zero AX crawl) while enforcing `WindowLease`,
    /// `HidTypingGate`, `OwnAppProtection`, and confirmation-gate safety.
    /// Falls back cleanly to sequential single-action RPCs when a provider
    /// does not support `executeBatch`.
    pub fn execute_batch(&self, params: Value, request_id: &str) -> Result<Value, ComputerError> {
        check_confirmation_gate()?;
        if targets_own_app_with_setting(
            &params,
            std::process::id(),
            self.app_identifier().as_deref(),
            own_windows_allowed_for_tests(),
            own_app_setting_allowed(),
        ) {
            return Err(own_app_protected());
        }
        let has_hid_action = validate_execute_batch_params(&params)?;
        password_guard::check_pre_read_params(&params)?;

        let mut batch_params = params;
        let mut pre_action_windows: Option<Value> = None;
        let (window_key, resolved_window_id) =
            if window_lease::has_explicit_window_id(&batch_params) {
                self.ensure_provider_ready()?;
                window_lease::resolve_window_target(&batch_params, |_| None)
            } else {
                let mut provider_err: Option<ComputerError> = None;
                let resolved = window_lease::resolve_window_target(&batch_params, |app_name| {
                    match self.with_provider(|provider| {
                        provider.list_windows(json!({ "app": app_name }))
                    }) {
                        Ok(windows) => {
                            pre_action_windows = Some(windows.clone());
                            Some(windows)
                        }
                        Err(err) => {
                            if err.code == "unsupported_capability" {
                                provider_err = Some(err);
                            }
                            None
                        }
                    }
                });
                if let Some(err) = provider_err {
                    return Err(err);
                }
                if pre_action_windows.is_none() {
                    self.ensure_provider_ready()?;
                }
                resolved
            };

        if let Some(wid) = resolved_window_id {
            if !window_lease::has_explicit_window_id(&batch_params) {
                if let Some(obj) = batch_params.as_object_mut() {
                    obj.insert("windowId".to_string(), json!(wid));
                    obj.remove("windowIndex");
                }
            }
        }

        let _lease =
            window_lease::WindowLease::acquire_with_config(&window_key, &self.lease_config)?;
        let lease_waited = _lease.waited();
        let hid_waited = if has_hid_action {
            self.hid_gate.wait_until_quiet()?.waited_ms > 0
        } else {
            false
        };
        let waited_for_gate = lease_waited || hid_waited;
        check_confirmation_gate()?;

        let indicator_bounds = if self.indicator.is_enabled() {
            let reused_bounds = if !waited_for_gate {
                bounds_from_windows_response(pre_action_windows.as_ref(), resolved_window_id)
            } else {
                None
            };
            reused_bounds.or_else(|| indicator::WindowBounds::from_params(&batch_params))
        } else {
            None
        };

        let provider_for_show = Arc::clone(&self.provider);
        let provider_for_hide = Arc::clone(&self.provider);
        let _indicator_guard = self.indicator.activate_with_in_process(
            window_key,
            indicator_bounds,
            move |rpc_params| {
                let mut guard = provider_for_show
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                guard
                    .as_deref_mut()
                    .and_then(|p| p.try_show_indicator(rpc_params).ok())
                    .unwrap_or(false)
            },
            move |key| {
                Box::new(move || {
                    let mut guard = provider_for_hide
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    if let Some(provider) = guard.as_deref_mut() {
                        let _ = provider.try_hide_indicator(&key);
                    }
                })
            },
        );

        let native_attempt = self.with_provider(|provider| {
            provider.try_execute_batch(batch_params.clone())
        })?;

        if let Some(result) = native_attempt {
            drop(_lease);
            drop(_indicator_guard);
            return Ok(result);
        }

        // Sequential fallback when helper/provider does not support `executeBatch`.
        let fallback_result =
            self.execute_batch_fallback(&batch_params, resolved_window_id, request_id);
        drop(_lease);
        drop(_indicator_guard);
        fallback_result
    }

    fn execute_batch_fallback(
        &self,
        batch_params: &Value,
        resolved_window_id: Option<u64>,
        request_id: &str,
    ) -> Result<Value, ComputerError> {
        let started = Instant::now();
        let app = batch_params["app"].as_str().unwrap_or_default();
        let actions = batch_params["actions"]
            .as_array()
            .ok_or_else(|| ComputerError::invalid("executeBatch requires an actions array"))?;
        let fast_path = batch_params
            .get("fastPath")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let capture_after = batch_params
            .get("captureFrameAfter")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let mut results = Vec::with_capacity(actions.len());
        let mut completed_count: usize = 0;

        for (index, item) in actions.iter().enumerate() {
            let item_t0 = Instant::now();
            let raw_type = item
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let normalized = raw_type.trim().to_ascii_lowercase();

            if normalized == "wait" {
                let ms = item
                    .get("ms")
                    .or_else(|| item.get("durationMs"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    .min(skycua::MAX_WAIT_ACTION_MS);
                if ms > 0 {
                    std::thread::sleep(Duration::from_millis(ms));
                }
                completed_count += 1;
                results.push(json!({
                    "index": index,
                    "type": "wait",
                    "ok": true,
                    "path": "wait",
                    "durationMs": (item_t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0,
                }));
                continue;
            }

            if matches!(normalized.as_str(), "move" | "hover") {
                completed_count += 1;
                results.push(json!({
                    "index": index,
                    "type": "move",
                    "ok": true,
                    "path": "fallback_noop",
                    "durationMs": (item_t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0,
                }));
                continue;
            }

            let (method, mut single_params, repeat) =
                batch_item_to_single_action(app, batch_params, item)?;
            if let Some(wid) = resolved_window_id {
                single_params["windowId"] = json!(wid);
            }
            single_params["skipSnapshot"] = json!(true);
            single_params["noScreenshot"] = json!(true);
            if fast_path && method == ActionMethod::Click {
                single_params["fastPath"] = json!(true);
            }

            for _ in 0..repeat {
                check_confirmation_gate()?;
                self.with_provider(|provider| provider.action(method, single_params.clone()))?;
            }

            completed_count += 1;
            results.push(json!({
                "index": index,
                "type": raw_type,
                "ok": true,
                "path": "fallback",
                "durationMs": (item_t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0,
            }));
        }

        let frame = if capture_after {
            let mut cap_params = json!({
                "app": app,
                "format": batch_params.get("frameFormat").and_then(Value::as_str).unwrap_or("jpeg"),
                "quality": batch_params.get("frameQuality").and_then(Value::as_f64).unwrap_or(0.80),
                "maxEdge": batch_params.get("frameMaxEdge").and_then(Value::as_u64).unwrap_or(1280),
                "inline": true,
            });
            if let Some(wid) = resolved_window_id.or_else(|| batch_params.get("windowId").and_then(Value::as_u64)) {
                cap_params["windowId"] = json!(wid);
            }
            Some(self.capture_frame(cap_params, &format!("{request_id}-after"))?)
        } else {
            None
        };

        let total_ms = (started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
        Ok(json!({
            "ok": true,
            "completedCount": completed_count,
            "totalCount": actions.len(),
            "fastPath": fast_path,
            "fallback": true,
            "totalMs": total_ms,
            "targetWindowId": resolved_window_id,
            "results": results,
            "frame": frame,
        }))
    }

    /// Run a real-time dual-path SkyCUA episode against `params` using
    /// `captureFrame` + `executeBatch` while enforcing all TerminalX safety gates.
    pub fn run_skycua(&self, params: Value, request_id: &str) -> Result<Value, ComputerError> {
        check_confirmation_gate()?;
        if targets_own_app_with_setting(
            &params,
            std::process::id(),
            self.app_identifier().as_deref(),
            own_windows_allowed_for_tests(),
            own_app_setting_allowed(),
        ) {
            return Err(own_app_protected());
        }
        let config = skycua::SkyCuaConfig::from_params(&params)?;
        let report = skycua::run_skycua_loop(self, config, request_id)?;
        serde_json::to_value(report).map_err(|e| ComputerError::accessibility(e.to_string()))
    }

    /// Dispatch one control command (`computer.<method>`), validating action
    /// parameters before they reach a provider and normalising the result so
    /// every action carries verification metadata.
    pub fn call(&self, method: &str, params: Value, request_id: &str) -> Result<Value, ComputerError> {
        // A question of this app is waiting for the person (PRO-40). No
        // click, key or text goes anywhere until they have answered it: a key
        // sent "to another app" lands on whatever is in front, and that may
        // be the question. Looking (lists, app state) is not an action.
        if ActionMethod::from_wire(method).is_some()
            || matches!(method, "executeBatch" | "runSkycua")
        {
            check_confirmation_gate()?;
        }
        // TerminalX's own windows are the person's to operate, always, not
        // only while a question is open (PRO-90). Reject actions as well as
        // observation/listing (`getAppState`, `listWindows`, `captureFrame`)
        // targeting this process or TerminalX/Raccoon before any provider is invoked.
        if (ActionMethod::from_wire(method).is_some()
            || matches!(
                method,
                "getAppState" | "listWindows" | "captureFrame" | "executeBatch" | "runSkycua"
            ))
            && targets_own_app_with_setting(
                &params,
                std::process::id(),
                self.app_identifier().as_deref(),
                own_windows_allowed_for_tests(),
                own_app_setting_allowed(),
            )
        {
            return Err(own_app_protected());
        }
        match method {
            "permissions" => {
                let id = params.get("id").and_then(Value::as_str).map(str::to_owned);
                let id = match id.as_deref() {
                    None => None,
                    Some("accessibility") => Some(permissions::PermissionId::Accessibility),
                    Some("screenshots") => Some(permissions::PermissionId::Screenshots),
                    Some(_) => {
                        return Err(ComputerError::invalid(
                            "--id must be \"accessibility\" or \"screenshots\"",
                        ))
                    }
                };
                return serde_json::to_value(permissions::open_setup(self.helper()?.as_ref(), id)?)
                    .map_err(|e| ComputerError::accessibility(e.to_string()));
            }
            "permissionsStatus" => {
                return serde_json::to_value(self.permission_status()?)
                    .map_err(|e| ComputerError::accessibility(e.to_string()));
            }
            "permissionsReset" => {
                return serde_json::to_value(permissions::reset(self.helper()?.as_ref())?)
                    .map_err(|e| ComputerError::accessibility(e.to_string()));
            }
            "capabilities" => {
                let own_app_allowed = own_app_setting_allowed();
                let mut capabilities = self.cached_or_fetch_capabilities(own_app_allowed)?;
                // A helper without its permissions answers the handshake all
                // the same; say so here instead of at the first action.
                // Runs outside `self.provider.lock()` so permission probes
                // never block concurrent provider calls.
                if cfg!(target_os = "macos") {
                    if let Ok(status) = self.permission_status() {
                        permissions::attach_to_capabilities(&mut capabilities, &status);
                    }
                }
                if capabilities["supports"]["safety"].get("ownAppProtection").is_none() {
                    capabilities["supports"]["safety"]["ownAppProtection"] = json!(!own_app_allowed);
                }
                if capabilities["supports"]["safety"].get("ownAppAllowedBySetting").is_none() {
                    capabilities["supports"]["safety"]["ownAppAllowedBySetting"] = json!(own_app_allowed);
                }
                capabilities["supports"]["safety"]["selfUi"] = json!({"authorization": "person-approved", "window": "main", "transport": "semantic", "maxSeconds": 900});
                capabilities["supports"]["safety"]["windowLease"] = json!({"transport": "flock", "mode": "0600"});
                capabilities["supports"]["safety"]["hidTypingGate"] = json!({
                    "enabled": self.hid_gate.config().enabled,
                    "quietThresholdMs": self.hid_gate.config().quiet_threshold.as_millis() as u64,
                    "graceWindowMs": self.hid_gate.config().grace_window.as_millis() as u64,
                });
                capabilities["supports"]["safety"]["passwordGuard"] = json!({
                    "phases": 2,
                    "redactionMarker": password_guard::REDACTED_SECURE_FIELD,
                });
                let indicator_available = self.indicator.target_window_indicator_available();
                capabilities["supports"]["safety"]["target_window_indicator_available"] =
                    json!(indicator_available);
                capabilities["supports"]["safety"]["targetIndicator"] = json!({
                    "available": indicator_available,
                    "target_window_indicator_available": indicator_available,
                    "enabled": self.indicator.is_enabled() && indicator_available,
                    "configuredEnabled": self.indicator.is_enabled(),
                    "nonActivating": self.indicator.contract().non_activating,
                });
                return Ok(capabilities);
            }
            "listApps" => return self.with_provider(|provider| provider.list_apps()),
            "listWindows" => return self.with_provider(|provider| provider.list_windows(params)),
            "getAppState" => {
                password_guard::check_pre_read_params(&params)?;
                let mut result = self.with_provider(|provider| provider.snapshot(params))?;
                // Sanitization and screenshot file export run outside `self.provider.lock()`.
                password_guard::sanitize_snapshot(&mut result);
                screenshot::export_to_file(&mut result, request_id);
                return Ok(result);
            }
            "captureFrame" => return self.capture_frame(params, request_id),
            "executeBatch" => return self.execute_batch(params, request_id),
            "runSkycua" => return self.run_skycua(params, request_id),
            _ => {}
        }

        let Some(action) = ActionMethod::from_wire(method) else {
            return Err(ComputerError::invalid(format!(
                "unknown computer method '{method}'"
            )));
        };

        let mut action_params = params;
        validation::validate_action_params(action, &action_params)?;
        password_guard::check_pre_read_params(&action_params)?;

        // Resolve canonical window target while holding `self.provider.lock()`
        // ONLY for the `list_windows` RPC (if needed), capturing the response
        // so fresh bounds can be reused when no lease/HID wait occurs.
        let mut pre_action_windows: Option<Value> = None;
        let (window_key, resolved_window_id) =
            if window_lease::has_explicit_window_id(&action_params) {
                self.ensure_provider_ready()?;
                window_lease::resolve_window_target(&action_params, |_| None)
            } else {
                let mut provider_err: Option<ComputerError> = None;
                let resolved = window_lease::resolve_window_target(&action_params, |app_name| {
                    match self.with_provider(|provider| {
                        provider.list_windows(json!({ "app": app_name }))
                    }) {
                        Ok(windows) => {
                            pre_action_windows = Some(windows.clone());
                            Some(windows)
                        }
                        Err(err) => {
                            if err.code == "unsupported_capability" {
                                provider_err = Some(err);
                            }
                            None
                        }
                    }
                });
                if let Some(err) = provider_err {
                    return Err(err);
                }
                if pre_action_windows.is_none() {
                    self.ensure_provider_ready()?;
                }
                resolved
            };

        // Pin the resolved native windowId onto outgoing action params so
        // window reordering while waiting on the lease or HID gate cannot
        // redirect an index/title-addressed action to a different window.
        if let Some(wid) = resolved_window_id {
            if !window_lease::has_explicit_window_id(&action_params) {
                if let Some(obj) = action_params.as_object_mut() {
                    obj.insert("windowId".to_string(), json!(wid));
                    obj.remove("windowIndex");
                }
            }
        }

        // Acquire the per-window flock lease and wait on the HID quiet gate
        // completely OUTSIDE `self.provider.lock()` so concurrent requests
        // (`listApps`, `capabilities`, actions on other windows) never stall.
        let _lease = if window_lease::requires_window_lease(action) {
            Some(window_lease::WindowLease::acquire_with_config(
                &window_key,
                &self.lease_config,
            )?)
        } else {
            None
        };
        let lease_waited = _lease
            .as_ref()
            .is_some_and(window_lease::WindowLease::waited);
        let hid_waited = if hid_gate::is_hid_injecting_action(action) {
            self.hid_gate.wait_until_quiet()?.waited_ms > 0
        } else {
            false
        };
        let waited_for_gate = lease_waited || hid_waited;

        // Recheck the human-confirmation boundary immediately before
        // dispatching the provider action so a dialog opened while
        // waiting on the window lease or HID quiet gate is never crossed.
        check_confirmation_gate()?;

        // Reuse pre-action `list_windows` bounds when already fetched and no
        // lease/HID wait occurred; otherwise query live bounds post-wait.
        let indicator_bounds = if self.indicator.is_enabled() {
            let reused_bounds = if !waited_for_gate {
                bounds_from_windows_response(pre_action_windows.as_ref(), resolved_window_id)
            } else {
                None
            };
            let live_bounds = reused_bounds.or_else(|| {
                action_params
                    .get("app")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|app_name| {
                        let fresh_windows = self
                            .with_provider(|provider| {
                                provider.list_windows(json!({ "app": app_name }))
                            })
                            .ok()?;
                        bounds_from_windows_response(Some(&fresh_windows), resolved_window_id)
                    })
            });
            live_bounds.or_else(|| indicator::WindowBounds::from_params(&action_params))
        } else {
            None
        };

        // Activate indicator OUTSIDE `self.provider.lock()`: first try a fast
        // in-process `showIndicator` RPC when supported by the running helper,
        // otherwise fall back to the out-of-process overlay helper cleanly.
        let provider_for_show = Arc::clone(&self.provider);
        let provider_for_hide = Arc::clone(&self.provider);
        let _indicator_guard = self.indicator.activate_with_in_process(
            window_key,
            indicator_bounds,
            move |rpc_params| {
                let mut guard = provider_for_show
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                guard
                    .as_deref_mut()
                    .and_then(|p| p.try_show_indicator(rpc_params).ok())
                    .unwrap_or(false)
            },
            move |key| {
                Box::new(move || {
                    let mut guard = provider_for_hide
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    if let Some(provider) = guard.as_deref_mut() {
                        let _ = provider.try_hide_indicator(&key);
                    }
                })
            },
        );

        let action_result = self.with_provider(|provider| provider.action(action, action_params));

        // Release the window lease before tearing down the indicator overlay so
        // teardown can never stall another agent's lease acquisition, and keep
        // teardown + post-processing completely outside `self.provider.lock()`.
        drop(_lease);
        drop(_indicator_guard);
        action_result.map(|mut result| {
            password_guard::sanitize_snapshot(&mut result);
            normalize_action_result(&mut result);
            screenshot::export_to_file(&mut result, request_id);
            result
        })
    }

    pub fn shutdown(&self) {
        *self
            .cached_capabilities
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        permissions::invalidate_status_cache();
        let mut guard = self.provider.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(mut provider) = guard.take() {
            provider.shutdown();
        }
    }

    fn start_provider(&self) -> Result<Option<Box<dyn ComputerProvider>>, ComputerError> {
        if let Some(platform) = desktop_script::Platform::current() {
            let resources = self.resource_dir.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let identifier = self.app_identifier();
            return Ok(desktop_script::script_path(platform, resources.as_deref())
                .map(|path| Box::new(desktop_script::DesktopScriptProvider::new(platform, path).with_app_identifier(identifier)) as Box<dyn ComputerProvider>));
        }
        if !cfg!(target_os = "macos") || !macos_native::is_macos_14_or_newer() {
            return Ok(None);
        }
        let Some(bundled) = self.bundled_helper_app_path() else {
            return Ok(None);
        };
        // Resolved again before every start, a restart included: the copy
        // may have been changed since. A helper from before PRO-90 (it
        // trusts whoever starts it), an unsigned one, and any code that is
        // not exactly the bundled helper are refused (see code_identity).
        let identifier = self.app_identifier();
        let cache = self.resolved.clone();
        let resolve_bundled = bundled.clone();
        let resolve_identifier = identifier.clone();
        let resolve = move || {
            let helper = resolve_cached(&cache, Some(resolve_bundled.clone()), resolve_identifier.as_deref(), Duration::ZERO)?
                .ok_or_else(|| ComputerError::new("unsupported_capability", provider_unavailable_message()))?;
            let executable = helper
                .executable()
                .ok_or_else(|| ComputerError::new("unsupported_capability", provider_unavailable_message()))?;
            Ok(macos_native::HelperLaunch { executable, check: helper.check })
        };
        // Schedule periodic legacy cleanup asynchronously on a background
        // thread before every helper start/restart so cold starts never block
        // the request path or provider mutex for ~1s waiting on tccutil.
        let provider = macos_native::MacosNativeProvider::new(resolve).before_each_start(move || {
            permissions::schedule_legacy_cleanup_async(identifier.clone(), Some(bundled.clone()));
        });
        Ok(Some(Box::new(provider)))
    }
}

impl Drop for ComputerService {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// ------------------------------------------------------- settings UI commands

// These reach the Computer Use helper, starting it when it is not running,
// which takes seconds. A synchronous command runs on the app's main thread,
// the one that draws the window, so they run on a blocking thread instead:
// Settings → General froze for over four seconds while one did.

/// Runs `work` against the computer service off the main thread.
async fn off_main<T: Send + 'static>(state: tauri::State<'_, crate::AppState>, work: impl FnOnce(&ComputerService) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let computer = state.computer.clone();
    tauri::async_runtime::spawn_blocking(move || work(&computer)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn computer_permission_status(
    state: tauri::State<'_, crate::AppState>,
) -> Result<permissions::PermissionStatusResult, String> {
    off_main(state, |computer| computer.permission_status().map_err(|e| e.to_string())).await
}

#[tauri::command]
pub async fn computer_open_permission(
    state: tauri::State<'_, crate::AppState>,
    id: Option<permissions::PermissionId>,
) -> Result<permissions::PermissionSetupResult, String> {
    off_main(state, move |computer| permissions::open_setup(computer.helper().map_err(|e| e.to_string())?.as_ref(), id).map_err(|e| e.to_string())).await
}

#[tauri::command]
pub async fn computer_reset_permissions(
    state: tauri::State<'_, crate::AppState>,
) -> Result<permissions::PermissionResetResult, String> {
    off_main(state, |computer| {
        let result = permissions::reset(computer.helper().map_err(|e| e.to_string())?.as_ref()).map_err(|e| e.to_string())?;
        // A helper that already holds a session keeps its old TCC decision
        // cached; restart it so the next call sees the reset.
        computer.shutdown();
        Ok(result)
    }).await
}

/// Maximum actions permitted in one `executeBatch` RPC (matches Swift helper).
const MAX_BATCH_ACTIONS: usize = 64;

fn validate_capture_frame_params(params: &Value) -> Result<(), ComputerError> {
    let app = params
        .get("app")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if app.is_empty() {
        return Err(ComputerError::invalid("Missing app"));
    }
    validation::validate_window_target(params)?;
    if let Some(fmt) = params.get("format").filter(|v| !v.is_null()) {
        let fmt = fmt
            .as_str()
            .ok_or_else(|| ComputerError::invalid("format must be \"jpeg\" or \"png\""))?;
        if !matches!(fmt.to_ascii_lowercase().as_str(), "jpeg" | "png") {
            return Err(ComputerError::invalid("format must be \"jpeg\" or \"png\""));
        }
    }
    if let Some(q) = params.get("quality").filter(|v| !v.is_null()) {
        let q = q
            .as_f64()
            .filter(|v| v.is_finite() && *v > 0.0 && *v <= 1.0)
            .ok_or_else(|| ComputerError::invalid("quality must be a number in (0.0, 1.0]"))?;
        let _ = q;
    }
    if let Some(edge) = params.get("maxEdge").filter(|v| !v.is_null()) {
        let edge = edge
            .as_u64()
            .filter(|v| (64..=4096).contains(v))
            .ok_or_else(|| ComputerError::invalid("maxEdge must be an integer in [64, 4096]"))?;
        let _ = edge;
    }
    Ok(())
}

/// Validate `executeBatch` parameters and return `true` when at least one action
/// injects synthetic HID keyboard/pointer events.
fn validate_execute_batch_params(params: &Value) -> Result<bool, ComputerError> {
    let app = params
        .get("app")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if app.is_empty() {
        return Err(ComputerError::invalid("Missing app"));
    }
    validation::validate_window_target(params)?;
    let actions = params
        .get("actions")
        .and_then(Value::as_array)
        .ok_or_else(|| ComputerError::invalid("executeBatch requires a non-empty actions array"))?;
    if actions.is_empty() {
        return Err(ComputerError::invalid("executeBatch requires at least one action"));
    }
    if actions.len() > MAX_BATCH_ACTIONS {
        return Err(ComputerError::invalid(format!(
            "executeBatch supports at most {MAX_BATCH_ACTIONS} actions per call"
        )));
    }
    let mut has_hid = false;
    for (i, item) in actions.iter().enumerate() {
        let raw_type = item
            .get("type")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ComputerError::invalid(format!("Batch action #{i} is missing type")))?;
        let kind = raw_type.to_ascii_lowercase();
        match kind.as_str() {
            "wait" => {
                let ms = item
                    .get("ms")
                    .or_else(|| item.get("durationMs"))
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        ComputerError::invalid(format!("Batch action #{i} (wait) requires non-negative integer ms"))
                    })?;
                if ms > skycua::MAX_WAIT_ACTION_MS {
                    return Err(ComputerError::invalid(format!(
                        "Batch action #{i} (wait) exceeds maximum {} ms",
                        skycua::MAX_WAIT_ACTION_MS
                    )));
                }
            }
            "move" | "hover" => {
                has_hid = true;
                for coord in ["x", "y"] {
                    let v = item
                        .get(coord)
                        .and_then(Value::as_f64)
                        .filter(|n| n.is_finite() && *n >= 0.0)
                        .ok_or_else(|| {
                            ComputerError::invalid(format!(
                                "Batch action #{i} ({raw_type}) requires non-negative finite {coord}"
                            ))
                        })?;
                    let _ = v;
                }
            }
            _ => {
                has_hid = true;
                let (method, single, _) = batch_item_to_single_action(app, params, item)?;
                validation::validate_action_params(method, &single)?;
            }
        }
    }
    Ok(has_hid)
}

fn batch_item_to_single_action(
    app: &str,
    batch_params: &Value,
    item: &Value,
) -> Result<(ActionMethod, Value, u32), ComputerError> {
    let raw_type = item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let mut single = serde_json::Map::new();
    single.insert("app".into(), json!(app));
    if let Some(wid) = batch_params.get("windowId").filter(|v| !v.is_null()) {
        single.insert("windowId".into(), wid.clone());
    } else if let Some(widx) = batch_params.get("windowIndex").filter(|v| !v.is_null()) {
        single.insert("windowIndex".into(), widx.clone());
    }
    let mut repeat = 1u32;
    let method = match raw_type.as_str() {
        "click" => {
            for k in ["x", "y", "elementIndex", "mouseButton", "clickCount", "modifiers"] {
                if let Some(v) = item.get(k).filter(|v| !v.is_null()) {
                    single.insert(k.into(), v.clone());
                }
            }
            ActionMethod::Click
        }
        "doubleclick" | "double_click" => {
            for k in ["x", "y", "elementIndex", "modifiers"] {
                if let Some(v) = item.get(k).filter(|v| !v.is_null()) {
                    single.insert(k.into(), v.clone());
                }
            }
            single.insert("mouseButton".into(), json!("left"));
            single.insert("clickCount".into(), json!(2));
            ActionMethod::Click
        }
        "tripleclick" | "triple_click" => {
            for k in ["x", "y", "elementIndex", "modifiers"] {
                if let Some(v) = item.get(k).filter(|v| !v.is_null()) {
                    single.insert(k.into(), v.clone());
                }
            }
            single.insert("mouseButton".into(), json!("left"));
            single.insert("clickCount".into(), json!(3));
            ActionMethod::Click
        }
        "rightclick" | "right_click" => {
            for k in ["x", "y", "elementIndex", "modifiers"] {
                if let Some(v) = item.get(k).filter(|v| !v.is_null()) {
                    single.insert(k.into(), v.clone());
                }
            }
            single.insert("mouseButton".into(), json!("right"));
            single.insert("clickCount".into(), json!(1));
            ActionMethod::Click
        }
        "middleclick" | "middle_click" => {
            for k in ["x", "y", "elementIndex", "modifiers"] {
                if let Some(v) = item.get(k).filter(|v| !v.is_null()) {
                    single.insert(k.into(), v.clone());
                }
            }
            single.insert("mouseButton".into(), json!("middle"));
            single.insert("clickCount".into(), json!(1));
            ActionMethod::Click
        }
        "drag" => {
            for k in ["fromX", "fromY", "toX", "toY", "fromElementIndex", "toElementIndex"] {
                if let Some(v) = item.get(k).filter(|v| !v.is_null()) {
                    single.insert(k.into(), v.clone());
                }
            }
            ActionMethod::Drag
        }
        "typetext" | "type_text" | "type" => {
            if let Some(v) = item.get("text").filter(|v| !v.is_null()) {
                single.insert("text".into(), v.clone());
            }
            ActionMethod::TypeText
        }
        "pastetext" | "paste_text" | "paste" => {
            if let Some(v) = item.get("text").filter(|v| !v.is_null()) {
                single.insert("text".into(), v.clone());
            }
            ActionMethod::PasteText
        }
        "presskey" | "press_key" | "key" => {
            if let Some(v) = item.get("key").filter(|v| !v.is_null()) {
                single.insert("key".into(), v.clone());
            }
            repeat = item
                .get("repeat")
                .and_then(Value::as_u64)
                .map(|r| r.clamp(1, 20) as u32)
                .unwrap_or(1);
            ActionMethod::PressKey
        }
        "hotkey" => {
            if let Some(v) = item.get("key").and_then(Value::as_str) {
                single.insert("key".into(), json!(v));
            } else if let Some(arr) = item.get("keys").and_then(Value::as_array) {
                let parts: Vec<String> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(skycua::normalize_key_name)
                    .collect();
                single.insert("key".into(), json!(parts.join("+")));
            }
            ActionMethod::Hotkey
        }
        "scroll" => {
            let x = item.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = item.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            if let Some(el) = item.get("elementIndex").filter(|v| !v.is_null()) {
                single.insert("elementIndex".into(), el.clone());
            } else {
                single.insert("x".into(), json!(x));
                single.insert("y".into(), json!(y));
            }
            if let Some(dir) = item.get("direction").filter(|v| !v.is_null()) {
                single.insert("direction".into(), dir.clone());
            }
            if let Some(pages) = item.get("pages").filter(|v| !v.is_null()) {
                single.insert("pages".into(), pages.clone());
            } else if let Some(amount) = item.get("amount").and_then(Value::as_f64).filter(|a| *a > 0.0) {
                single.insert("pages".into(), json!((amount / 3.0).max(0.25)));
            }
            ActionMethod::Scroll
        }
        other => {
            return Err(ComputerError::invalid(format!(
                "Unsupported executeBatch action type '{other}'"
            )));
        }
    };
    Ok((method, Value::Object(single), repeat))
}

/// Extract screen bounds for `resolved_window_id` from a `listWindows` payload.
fn bounds_from_windows_response(
    response: Option<&Value>,
    resolved_window_id: Option<u64>,
) -> Option<indicator::WindowBounds> {
    let target_id = resolved_window_id?;
    let windows = response?.get("windows")?.as_array()?;
    let entry = windows.iter().find(|w| {
        window_lease::extract_window_id_from_entry(w)
            .and_then(|(_, numeric_id)| numeric_id)
            == Some(target_id)
    })?;
    indicator::WindowBounds::from_window_entry(entry)
}

/// Every action must say how it was verified. A helper that reports the
/// delivery path but no verification gets the matching "unverified" reason so
/// agents never mistake silence for success.
pub fn normalize_action_result(result: &mut Value) {
    let Some(action) = result.get_mut("action").and_then(Value::as_object_mut) else {
        return;
    };
    if action.get("verification").is_some_and(|v| !v.is_null()) {
        return;
    }
    let reason = match action.get("path").and_then(Value::as_str) {
        Some("synthetic") => "synthetic_input",
        Some("clipboard") => "clipboard_paste",
        Some("accessibility") => "accessibility_action_unasserted",
        _ => return,
    };
    action.insert(
        "verification".into(),
        json!({"state": "unverified", "reason": reason}),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalization_adds_the_reason_that_matches_the_delivery_path() {
        let mut synthetic = json!({"action": {"path": "synthetic"}});
        normalize_action_result(&mut synthetic);
        assert_eq!(synthetic["action"]["verification"]["reason"], "synthetic_input");

        let mut clipboard = json!({"action": {"path": "clipboard"}});
        normalize_action_result(&mut clipboard);
        assert_eq!(clipboard["action"]["verification"]["reason"], "clipboard_paste");

        let mut ax = json!({"action": {"path": "accessibility"}});
        normalize_action_result(&mut ax);
        assert_eq!(
            ax["action"]["verification"]["reason"],
            "accessibility_action_unasserted"
        );
    }

    #[test]
    fn normalization_keeps_existing_verification_and_missing_action() {
        let mut verified = json!({"action": {"path": "accessibility", "verification": {"state": "verified", "property": "value"}}});
        normalize_action_result(&mut verified);
        assert_eq!(verified["action"]["verification"]["state"], "verified");

        let mut none = json!({"snapshot": {}});
        normalize_action_result(&mut none);
        assert!(none.get("action").is_none());
    }

    #[test]
    fn action_methods_round_trip_and_map_to_capability_keys() {
        for name in [
            "click",
            "performSecondaryAction",
            "scroll",
            "drag",
            "typeText",
            "pressKey",
            "hotkey",
            "pasteText",
            "setValue",
        ] {
            let method = ActionMethod::from_wire(name).unwrap();
            assert_eq!(method.wire(), name);
        }
        assert_eq!(
            ActionMethod::PerformSecondaryAction.capability_key(),
            "performAction"
        );
        assert_eq!(ActionMethod::Click.capability_key(), "click");
        assert!(ActionMethod::from_wire("open").is_none());
    }

    #[test]
    fn every_guide_error_code_has_recovery_copy_in_the_terminalx_identity() {
        for code in [
            "app_not_found",
            "app_not_running",
            "app_blocked",
            "window_not_found",
            "window_busy",
            "user_actively_typing",
            "secure_field_blocked",
            "window_stale",
            "window_not_focused",
            "element_not_found",
            "unsupported_capability",
            "action_not_supported",
            "value_not_settable",
            "element_not_clickable",
            "invalid_argument",
            "action_timeout",
            "screenshot_failed",
            "accessibility_error",
            "permission_denied",
            "own_app_protected",
            "confirmation_pending",
        ] {
            let copy = recovery_for(code);
            assert!(!copy.is_empty());
            assert!(!copy.contains("terminalx-legacy"));
        }
    }

    #[test]
    fn helper_candidates_prefer_the_environment_override_only_in_debug_builds() {
        let resources = Path::new("/tmp/Resources");
        let override_path = std::ffi::OsStr::new("/tmp/Override.app");

        let debug_candidates =
            helper_app_candidates_with_env(Some(resources), true, Some(override_path));
        assert_eq!(debug_candidates.first(), Some(&PathBuf::from(override_path)));
        assert!(debug_candidates.contains(&resources.join(HELPER_APP_NAME)));

        let release_candidates =
            helper_app_candidates_with_env(Some(resources), false, Some(override_path));
        assert!(
            !release_candidates.contains(&PathBuf::from(override_path)),
            "release builds must reject HELPER_APP_PATH_ENV override"
        );
        assert!(release_candidates.contains(&resources.join(HELPER_APP_NAME)));
        assert!(helper_executable_in(Path::new("/definitely/missing.app")).is_none());
    }

    #[test]
    fn an_action_or_observation_on_this_app_or_terminalx_is_refused_with_own_app_protected() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::Settings::default();
        settings.experimental.computer_use_own_app = false;
        crate::store::settings::save(&settings).unwrap();
        let service = ComputerService::new(None);
        let own_pid = std::process::id();
        let own = format!("pid:{own_pid}");
        let bare = own_pid.to_string();
        let methods = [
            "click",
            "typeText",
            "pressKey",
            "hotkey",
            "pasteText",
            "setValue",
            "performSecondaryAction",
            "scroll",
            "drag",
            "getAppState",
            "listWindows",
        ];
        for method in methods {
            for selector in [
                own.clone(),
                format!("  {own} "),
                format!("PID:{own_pid}"),
                bare.clone(),
                "TerminalX".into(),
                "TerminalX Next".into(),
                "TerminalX — workspace".into(),
                "com.terminalx.next".into(),
                "com.terminalx.dev".into(),
                "Raccoon".into(),
                "raccoon.exe".into(),
            ] {
                let error = service
                    .call(
                        method,
                        serde_json::json!({ "app": selector, "elementIndex": 1, "x": 1, "y": 1 }),
                        "r",
                    )
                    .unwrap_err();
                assert_eq!(error.code, OWN_APP_PROTECTED, "{method} selector={selector}");
                assert!(error.message.contains("self-ui authorize"), "{method}");
                assert!(error.recovery().contains("person-approved"), "{method}");
            }
        }
        // Unrelated apps (including system Terminal) are not refused as own-app.
        for benign in ["pid:1", "Finder", "Terminal", "com.apple.Terminal"] {
            let other = service.call("click", serde_json::json!({ "app": benign, "elementIndex": 1 }), "r");
            assert!(other.err().is_none_or(|error| error.code != OWN_APP_PROTECTED), "benign={benign}");
        }
        // Enabling `experimental.computerUseOwnApp` lifts own-app refusal for both dev and release selectors.
        settings.experimental.computer_use_own_app = true;
        crate::store::settings::save(&settings).unwrap();
        for allowed in [own.as_str(), "TerminalX", "com.terminalx.next"] {
            let res = service.call("click", serde_json::json!({ "app": allowed, "elementIndex": 1 }), "r");
            assert!(res.err().is_none_or(|error| error.code != OWN_APP_PROTECTED), "allowed={allowed}");
        }
    }

    #[test]
    fn own_app_selectors_cover_pid_name_bundle_and_window_titles() {
        assert!(targets_this_process(&serde_json::json!({ "app": "pid:42" }), 42));
        assert!(targets_this_process(&serde_json::json!({ "app": " PID:42\n" }), 42));
        assert!(targets_this_process(&serde_json::json!({ "app": "42" }), 42));
        assert!(targets_this_process(&serde_json::json!({ "app": "TerminalX" }), 42));
        assert!(targets_this_process(&serde_json::json!({ "app": "Terminal-X Dev" }), 42));
        assert!(targets_this_process(&serde_json::json!({ "app": "Terminal X" }), 42));
        assert!(targets_this_process(&serde_json::json!({ "app": "com.terminalx.next" }), 42));
        assert!(targets_this_process(&serde_json::json!({ "app": "Raccoon — Approval" }), 42));
        assert!(targets_own_app(
            &serde_json::json!({ "app": "com.custom.host" }),
            42,
            Some("com.custom.host"),
            false
        ));
        // Release bundle id remains protected even when test escape hatch is enabled.
        assert!(targets_own_app(
            &serde_json::json!({ "app": "com.terminalx.next" }),
            42,
            None,
            true
        ));
        assert!(!targets_own_app(
            &serde_json::json!({ "app": "pid:42" }),
            42,
            None,
            true
        ));
        assert!(!targets_this_process(&serde_json::json!({ "app": "pid:43" }), 42));
        assert!(!targets_this_process(&serde_json::json!({ "app": "Terminal" }), 42));
        assert!(!targets_this_process(&serde_json::json!({ "app": "com.apple.Terminal" }), 42));
        assert!(!targets_this_process(&serde_json::json!({ "app": 42 }), 42));
        assert!(!targets_this_process(&serde_json::json!({}), 42));

        let ctx = own_app_context(Some("com.terminalx.dev"));
        assert_eq!(ctx["pid"], std::process::id());
        assert_eq!(ctx["appIdentifier"], "com.terminalx.dev");
        assert_eq!(ctx["releaseBundleId"], RELEASE_APP_BUNDLE_ID);
        assert!(ctx["executablePath"].as_str().is_some_and(|s| !s.is_empty()));
        assert!(ctx["allowOwnApp"].is_boolean());
    }

    #[test]
    fn capabilities_and_own_app_context_reflect_computer_use_own_app_setting() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::Settings::default();
        settings.experimental.computer_use_own_app = true;
        crate::store::settings::save(&settings).unwrap();

        assert_eq!(own_app_context(None)["allowOwnApp"], serde_json::json!(true));

        let lease_dir = tempfile::tempdir().unwrap();
        let service = ComputerService::with_test_harness(
            Box::new(MockProvider {
                snapshot_response: json!({}),
                action_response: json!({}),
            }),
            window_lease::LeaseConfig {
                lock_dir: lease_dir.path().to_path_buf(),
                ..Default::default()
            },
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(StaticIdleProbe(None)),
                hid_gate::HidGateConfig {
                    enabled: false,
                    ..Default::default()
                },
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                false,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        );
        let caps_on = service.call("capabilities", serde_json::json!({}), "c1").unwrap();
        assert_eq!(caps_on["supports"]["safety"]["ownAppProtection"], false);
        assert_eq!(caps_on["supports"]["safety"]["ownAppAllowedBySetting"], true);

        settings.experimental.computer_use_own_app = false;
        crate::store::settings::save(&settings).unwrap();
        assert_eq!(own_app_context(None)["allowOwnApp"], serde_json::json!(false));
        let caps_off = service.call("capabilities", serde_json::json!({}), "c2").unwrap();
        assert_eq!(caps_off["supports"]["safety"]["ownAppProtection"], true);
        assert_eq!(caps_off["supports"]["safety"]["ownAppAllowedBySetting"], false);
    }

    #[test]
    fn the_test_escape_hatch_needs_a_test_build_and_the_exact_value() {
        assert!(own_windows_allowed(true, Some("1")));
        assert!(!own_windows_allowed(false, Some("1")), "a released app ignores it");
        assert!(!own_windows_allowed(true, None));
        assert!(!own_windows_allowed(true, Some("true")));
        assert!(!own_windows_allowed(true, Some("")));
    }

    #[test]
    fn no_action_goes_anywhere_while_a_confirmation_of_this_app_is_open() {
        let service = ComputerService::new(None);
        let open = crate::cloud_control::Confirming::begin();
        for method in ["click", "typeText", "pressKey", "hotkey", "pasteText", "setValue", "performSecondaryAction", "scroll", "drag"] {
            let error = service.call(method, serde_json::json!({ "app": "Finder", "x": 1, "y": 1 }), "r").unwrap_err();
            assert_eq!(error.code, "confirmation_pending", "{method}");
            assert!(error.recovery().contains("only they can answer"), "{method}");
        }
        // Looking is not paused.
        let looked = service.call("permissionsStatus", serde_json::json!({}), "r");
        assert!(looked.as_ref().err().is_none_or(|error| error.code != "confirmation_pending"));
        drop(open);
        // Closed: actions are judged as before (here: refused for their own reasons, or run).
        let after = service.call("click", serde_json::json!({ "app": "Finder" }), "r");
        assert!(after.err().is_none_or(|error| error.code != "confirmation_pending"));
    }

    struct MockProvider {
        snapshot_response: Value,
        action_response: Value,
    }

    impl ComputerProvider for MockProvider {
        fn capabilities(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
        }
        fn list_apps(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "apps": [] }))
        }
        fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
            Ok(json!({ "windows": [] }))
        }
        fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
            Ok(self.snapshot_response.clone())
        }
        fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
            Ok(self.action_response.clone())
        }
        fn shutdown(&mut self) {}
    }

    struct StaticIdleProbe(Option<Duration>);
    impl hid_gate::HidIdleProbe for StaticIdleProbe {
        fn idle_duration(&self) -> Option<Duration> {
            self.0
        }
    }

    #[test]
    fn service_enforces_window_lease_hid_gate_password_redaction_and_indicator() {
        let dir = tempfile::tempdir().unwrap();
        let lease_cfg = window_lease::LeaseConfig {
            lock_dir: dir.path().join("locks"),
            wait_timeout: Duration::from_millis(30),
            poll_interval: Duration::from_millis(5),
        };
        let idle_gate = Arc::new(hid_gate::HidTypingGate::new(
            Arc::new(StaticIdleProbe(Some(Duration::from_millis(2000)))),
            hid_gate::HidGateConfig::default(),
        ));
        let indicator = Arc::new(indicator::TargetWindowIndicator::new(
            true,
            Arc::new(indicator::NoopIndicatorBackend),
        ));
        let provider = MockProvider {
            snapshot_response: json!({
                "elements": [
                    { "role": "AXSecureTextField", "value": "my-secret-pw" },
                    { "role": "AXTextField", "label": "Name", "value": "Alice" }
                ]
            }),
            action_response: json!({
                "action": { "path": "accessibility" },
                "snapshot": {
                    "focusedElement": {
                        "role": "AXTextField",
                        "subrole": "AXSecureTextField",
                        "axValue": "leaked-after-click"
                    }
                }
            }),
        };
        let service = ComputerService::with_test_harness(
            Box::new(provider),
            lease_cfg.clone(),
            idle_gate,
            indicator.clone(),
        );

        // Phase 2 redaction on getAppState.
        let state = service
            .call("getAppState", json!({ "app": "Safari" }), "req-1")
            .unwrap();
        assert_eq!(state["elements"][0]["value"], password_guard::REDACTED_SECURE_FIELD);
        assert_eq!(state["elements"][1]["value"], "Alice");

        // Phase 1 refusal when explicit secure targetNode is passed.
        let blocked = service
            .call(
                "getAppState",
                json!({ "app": "Safari", "targetElement": { "role": "AXSecureTextField" } }),
                "req-2",
            )
            .unwrap_err();
        assert_eq!(blocked.code, password_guard::SECURE_FIELD_BLOCKED_CODE);

        // Contended window lease rejects mutating action with `window_busy`.
        let held = window_lease::WindowLease::acquire_with_config("555", &lease_cfg).unwrap();
        let busy = service
            .call(
                "click",
                json!({ "app": "Safari", "windowId": 555, "elementIndex": 1 }),
                "req-3",
            )
            .unwrap_err();
        assert_eq!(busy.code, window_lease::WINDOW_BUSY_CODE);
        drop(held);

        // Uncontended action succeeds, scrubs returned snapshot, and clears indicator after drop.
        let clicked = service
            .call(
                "click",
                json!({
                    "app": "Safari",
                    "windowId": 555,
                    "elementIndex": 1,
                    "windowBounds": { "x": 0, "y": 0, "width": 800, "height": 600 }
                }),
                "req-4",
            )
            .unwrap();
        assert_eq!(
            clicked["snapshot"]["focusedElement"]["axValue"],
            password_guard::REDACTED_SECURE_FIELD
        );
        assert!(indicator.active_windows().is_empty());

        // Active typing aborts HID-injecting action with `user_actively_typing`.
        let busy_typing_service = ComputerService::with_test_harness(
            Box::new(MockProvider {
                snapshot_response: json!({}),
                action_response: json!({}),
            }),
            lease_cfg,
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(StaticIdleProbe(Some(Duration::from_millis(50)))),
                hid_gate::HidGateConfig {
                    quiet_threshold: Duration::from_millis(750),
                    grace_window: Duration::from_millis(40),
                    poll_interval: Duration::from_millis(10),
                    enabled: true,
                },
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                false,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        );
        let typing_err = busy_typing_service
            .call("typeText", json!({ "app": "Safari", "text": "hello" }), "req-5")
            .unwrap_err();
        assert_eq!(typing_err.code, hid_gate::USER_ACTIVELY_TYPING_CODE);
    }

    #[test]
    fn rechecks_confirmation_gate_after_lease_and_hid_wait_before_provider_action() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingProvider {
            action_calls: Arc<AtomicUsize>,
        }
        impl ComputerProvider for CountingProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "windows": [{ "index": 0, "id": 555 }] }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({}))
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                self.action_calls.fetch_add(1, Ordering::SeqCst);
                Ok(json!({ "action": { "path": "synthetic" } }))
            }
            fn shutdown(&mut self) {}
        }

        struct ConfirmDuringWaitProbe {
            held_confirm: Mutex<Option<crate::cloud_control::Confirming>>,
        }
        impl hid_gate::HidIdleProbe for ConfirmDuringWaitProbe {
            fn idle_duration(&self) -> Option<Duration> {
                let mut slot = self.held_confirm.lock().unwrap();
                if slot.is_none() {
                    *slot = Some(crate::cloud_control::Confirming::begin());
                }
                Some(Duration::from_millis(2000))
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let lease_cfg = window_lease::LeaseConfig {
            lock_dir: dir.path().join("locks"),
            wait_timeout: Duration::from_millis(30),
            poll_interval: Duration::from_millis(5),
        };
        let probe = Arc::new(ConfirmDuringWaitProbe {
            held_confirm: Mutex::new(None),
        });
        let action_calls = Arc::new(AtomicUsize::new(0));
        let service = ComputerService::with_test_harness(
            Box::new(CountingProvider {
                action_calls: action_calls.clone(),
            }),
            lease_cfg,
            Arc::new(hid_gate::HidTypingGate::new(
                probe.clone(),
                hid_gate::HidGateConfig::default(),
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                true,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        );

        let err = service
            .call("click", json!({ "app": "Safari", "windowId": 555, "elementIndex": 1 }), "req-confirm")
            .unwrap_err();
        assert_eq!(err.code, "confirmation_pending");
        assert_eq!(
            action_calls.load(Ordering::SeqCst),
            0,
            "provider action must never run once confirmation opened during wait"
        );
        // Clean up confirmation guard.
        drop(probe.held_confirm.lock().unwrap().take());
    }

    #[test]
    fn canonical_window_id_lease_contends_across_window_id_and_app_index_and_capabilities_honest() {
        struct MultiWindowProvider;
        impl ComputerProvider for MultiWindowProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({
                    "app": { "name": "Safari" },
                    "windows": [
                        { "index": 0, "id": 555, "title": "Primary" },
                        { "index": 1, "id": 777, "title": "Secondary" }
                    ]
                }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({}))
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "action": { "path": "accessibility" } }))
            }
            fn shutdown(&mut self) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let lease_cfg = window_lease::LeaseConfig {
            lock_dir: dir.path().join("locks"),
            wait_timeout: Duration::from_millis(30),
            poll_interval: Duration::from_millis(5),
        };
        let service = ComputerService::with_test_harness(
            Box::new(MultiWindowProvider),
            lease_cfg.clone(),
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(StaticIdleProbe(Some(Duration::from_millis(2000)))),
                hid_gate::HidGateConfig::default(),
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                true,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        );

        // Capabilities honestly reports unavailable visual rim even when configured enabled.
        let caps = service.call("capabilities", json!({}), "req-caps").unwrap();
        assert_eq!(
            caps["supports"]["safety"]["target_window_indicator_available"],
            json!(false)
        );
        assert_eq!(
            caps["supports"]["safety"]["targetIndicator"]["available"],
            json!(false)
        );
        assert_eq!(
            caps["supports"]["safety"]["targetIndicator"]["enabled"],
            json!(false)
        );

        // Holding lease on canonical windowId 555 blocks `app` + `windowIndex: 0` (and implicit index 0).
        let held = window_lease::WindowLease::acquire_with_config("555", &lease_cfg).unwrap();
        let err_idx = service
            .call(
                "click",
                json!({ "app": "Safari", "windowIndex": 0, "elementIndex": 1 }),
                "req-idx0",
            )
            .unwrap_err();
        assert_eq!(err_idx.code, window_lease::WINDOW_BUSY_CODE);

        let err_default = service
            .call(
                "click",
                json!({ "app": "Safari", "elementIndex": 1 }),
                "req-default-idx",
            )
            .unwrap_err();
        assert_eq!(err_default.code, window_lease::WINDOW_BUSY_CODE);

        // Different physical window (windowIndex 1 -> id 777) does NOT contend with 555.
        let ok_other = service
            .call(
                "click",
                json!({ "app": "Safari", "windowIndex": 1, "elementIndex": 1 }),
                "req-idx1",
            )
            .unwrap();
        assert_eq!(ok_other["action"]["path"], "accessibility");
        drop(held);
    }

    #[test]
    fn bounds_from_windows_response_extracts_matching_window_bounds() {
        let resp = json!({
            "windows": [
                { "id": 100, "x": 10, "y": 20, "width": 800, "height": 600 },
                { "id": 200, "x": 30, "y": 40, "width": 0, "height": 500 }
            ]
        });
        assert_eq!(
            bounds_from_windows_response(Some(&resp), Some(100)),
            Some(indicator::WindowBounds {
                x: 10.0,
                y: 20.0,
                width: 800.0,
                height: 600.0,
            })
        );
        assert_eq!(bounds_from_windows_response(Some(&resp), Some(200)), None);
        assert_eq!(bounds_from_windows_response(Some(&resp), Some(999)), None);
        assert_eq!(bounds_from_windows_response(None, Some(100)), None);
    }

    #[test]
    fn explicit_window_id_and_implicit_selection_resolve_fresh_bounds_after_lease_and_hid_gate() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct BoundsRecordingBackend {
            shown: Mutex<Vec<indicator::IndicatorState>>,
        }
        impl indicator::IndicatorBackend for BoundsRecordingBackend {
            fn is_visual_overlay_available(&self) -> bool {
                true
            }
            fn show(&self, state: &indicator::IndicatorState) {
                self.shown.lock().unwrap().push(state.clone());
            }
            fn hide(&self, _window_key: &str) {}
        }

        struct MovingWindowProvider {
            list_calls: Arc<AtomicUsize>,
        }
        impl ComputerProvider for MovingWindowProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                let call = self.list_calls.fetch_add(1, Ordering::SeqCst);
                if call == 0 {
                    // Explicit windowId call: returns live bounds post-lease/HID gate.
                    Ok(json!({
                        "windows": [
                            { "index": 0, "id": 555, "x": 120, "y": 140, "width": 900, "height": 700 }
                        ]
                    }))
                } else if call == 1 {
                    // Implicit selection pre-lease lookup: old geometry before window moved.
                    Ok(json!({
                        "windows": [
                            { "index": 0, "id": 777, "x": 10, "y": 20, "width": 400, "height": 300 }
                        ]
                    }))
                } else {
                    // Implicit selection post-lease/HID lookup: fresh moved geometry!
                    Ok(json!({
                        "windows": [
                            { "index": 0, "id": 777, "x": 500, "y": 250, "width": 1024, "height": 768 }
                        ]
                    }))
                }
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({}))
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "action": { "path": "accessibility" } }))
            }
            fn shutdown(&mut self) {}
        }

        struct OneWaitIdleProbe {
            calls: std::sync::atomic::AtomicUsize,
        }
        impl hid_gate::HidIdleProbe for OneWaitIdleProbe {
            fn idle_duration(&self) -> Option<Duration> {
                // Call 0 (explicit windowId): already idle (no wait).
                // Call 1 (implicit selection): briefly active -> triggers one HID wait.
                // Call 2+ (implicit selection retry): idle -> proceeds with fresh bounds.
                match self.calls.fetch_add(1, Ordering::SeqCst) {
                    1 => Some(Duration::from_millis(100)),
                    _ => Some(Duration::from_millis(2000)),
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let lease_cfg = window_lease::LeaseConfig {
            lock_dir: dir.path().join("locks"),
            wait_timeout: Duration::from_millis(30),
            poll_interval: Duration::from_millis(5),
        };
        let backend = Arc::new(BoundsRecordingBackend::default());
        let indicator = Arc::new(indicator::TargetWindowIndicator::new(true, backend.clone()));
        let list_calls = Arc::new(AtomicUsize::new(0));
        let service = ComputerService::with_test_harness(
            Box::new(MovingWindowProvider {
                list_calls: list_calls.clone(),
            }),
            lease_cfg,
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(OneWaitIdleProbe {
                    calls: std::sync::atomic::AtomicUsize::new(0),
                }),
                hid_gate::HidGateConfig {
                    quiet_threshold: Duration::from_millis(750),
                    grace_window: Duration::from_millis(200),
                    poll_interval: Duration::from_millis(5),
                    enabled: true,
                },
            )),
            indicator,
        );

        // 1. Explicit windowId without windowBounds still resolves live bounds and activates rim!
        service
            .call(
                "click",
                json!({ "app": "Safari", "windowId": 555, "elementIndex": 1 }),
                "req-explicit",
            )
            .unwrap();
        // 2. Implicit selection gets fresh post-lease/HID bounds rather than stale pre-lease bounds!
        service
            .call(
                "click",
                json!({ "app": "Safari", "elementIndex": 1 }),
                "req-implicit",
            )
            .unwrap();

        let shown = backend.shown.lock().unwrap().clone();
        assert_eq!(shown.len(), 2);
        assert_eq!(shown[0].window_key, "555");
        assert_eq!(
            shown[0].bounds,
            Some(indicator::WindowBounds {
                x: 120.0,
                y: 140.0,
                width: 900.0,
                height: 700.0,
            })
        );
        assert_eq!(shown[1].window_key, "777");
        assert_eq!(
            shown[1].bounds,
            Some(indicator::WindowBounds {
                x: 500.0,
                y: 250.0,
                width: 1024.0,
                height: 768.0,
            })
        );
        assert_eq!(list_calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn service_indicator_requires_verified_signed_helper_bundle() {
        use std::os::unix::fs::PermissionsExt;

        let resources = tempfile::tempdir().unwrap();
        let app_dir = resources.path().join(HELPER_APP_NAME);
        let exec = app_dir
            .join("Contents/MacOS")
            .join(HELPER_EXECUTABLE_NAME);
        std::fs::create_dir_all(exec.parent().unwrap()).unwrap();
        std::fs::write(&exec, b"#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&exec, std::fs::Permissions::from_mode(0o755)).unwrap();

        // Unsigned helper executable MUST NOT advertise visual overlay availability.
        let unsigned_service = ComputerService::new(Some(resources.path().to_path_buf()));
        assert!(!unsigned_service.indicator().target_window_indicator_available());

        // Properly signed helper bundle passes verification and reports available on macOS 14+.
        std::fs::write(
            app_dir.join("Contents/Info.plist"),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>CFBundleIdentifier</key><string>com.terminalx.test.service.indicator</string>\n<key>CFBundleExecutable</key><string>{HELPER_EXECUTABLE_NAME}</string>\n<key>CFBundlePackageType</key><string>APPL</string>\n</dict></plist>\n"
            ),
        )
        .unwrap();
        std::fs::copy(std::env::current_exe().unwrap(), &exec).unwrap();
        let status = std::process::Command::new("/usr/bin/codesign")
            .args([
                "--force",
                "--sign",
                "-",
                "--identifier",
                "com.terminalx.test.service.indicator",
            ])
            .arg(&app_dir)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());

        let signed_service = ComputerService::new(Some(resources.path().to_path_buf()));
        assert_eq!(
            signed_service.indicator().target_window_indicator_available(),
            macos_native::is_macos_14_or_newer()
        );
    }

    #[test]
    fn reuses_pre_action_list_windows_bounds_when_no_lease_or_hid_wait_occurred() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct RecordingBoundsBackend {
            shown: Mutex<Vec<indicator::IndicatorState>>,
        }
        impl indicator::IndicatorBackend for RecordingBoundsBackend {
            fn is_visual_overlay_available(&self) -> bool {
                true
            }
            fn show(&self, state: &indicator::IndicatorState) {
                self.shown.lock().unwrap().push(state.clone());
            }
            fn hide(&self, _window_key: &str) {}
        }

        struct CountingListProvider {
            list_calls: Arc<AtomicUsize>,
        }
        impl ComputerProvider for CountingListProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                self.list_calls.fetch_add(1, Ordering::SeqCst);
                Ok(json!({
                    "windows": [
                        { "index": 0, "id": 888, "x": 40, "y": 50, "width": 640, "height": 480 }
                    ]
                }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({}))
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "action": { "path": "accessibility" } }))
            }
            fn shutdown(&mut self) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let backend = Arc::new(RecordingBoundsBackend::default());
        let list_calls = Arc::new(AtomicUsize::new(0));
        let service = ComputerService::with_test_harness(
            Box::new(CountingListProvider {
                list_calls: list_calls.clone(),
            }),
            window_lease::LeaseConfig {
                lock_dir: dir.path().join("locks"),
                wait_timeout: Duration::from_millis(30),
                poll_interval: Duration::from_millis(5),
            },
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(StaticIdleProbe(Some(Duration::from_millis(2000)))),
                hid_gate::HidGateConfig::default(),
            )),
            Arc::new(indicator::TargetWindowIndicator::new(true, backend.clone())),
        );

        service
            .call("click", json!({ "app": "Safari", "elementIndex": 1 }), "req-reuse")
            .unwrap();

        assert_eq!(
            list_calls.load(Ordering::SeqCst),
            1,
            "should reuse pre-action list_windows bounds without a duplicate RPC when no wait occurred"
        );
        let shown = backend.shown.lock().unwrap().clone();
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].window_key, "888");
        assert_eq!(
            shown[0].bounds,
            Some(indicator::WindowBounds {
                x: 40.0,
                y: 50.0,
                width: 640.0,
                height: 480.0,
            })
        );
    }

    #[test]
    fn concurrent_list_apps_and_capabilities_do_not_block_behind_hid_gate_or_slow_snapshot() {
        use std::sync::atomic::{AtomicBool, Ordering};

        struct SlowSnapshotProvider {
            entered_snapshot: Arc<AtomicBool>,
        }
        impl ComputerProvider for SlowSnapshotProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [{ "name": "Finder", "pid": 1 }] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "windows": [{ "index": 0, "id": 100, "x": 0, "y": 0, "width": 800, "height": 600 }] }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                self.entered_snapshot.store(true, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(450));
                Ok(json!({ "snapshot": { "elements": [] } }))
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "action": { "path": "synthetic" } }))
            }
            fn shutdown(&mut self) {}
        }

        struct BlockingHidProbe {
            entered: Arc<AtomicBool>,
            unblock_at: Mutex<Option<Instant>>,
        }
        impl hid_gate::HidIdleProbe for BlockingHidProbe {
            fn idle_duration(&self) -> Option<Duration> {
                let mut guard = self.unblock_at.lock().unwrap();
                let target = *guard.get_or_insert_with(|| {
                    self.entered.store(true, Ordering::SeqCst);
                    Instant::now() + Duration::from_millis(450)
                });
                if Instant::now() < target {
                    Some(Duration::from_millis(50))
                } else {
                    Some(Duration::from_millis(2000))
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let hid_entered = Arc::new(AtomicBool::new(false));
        let snap_entered = Arc::new(AtomicBool::new(false));
        let service = Arc::new(ComputerService::with_test_harness(
            Box::new(SlowSnapshotProvider {
                entered_snapshot: snap_entered.clone(),
            }),
            window_lease::LeaseConfig {
                lock_dir: dir.path().join("locks"),
                wait_timeout: Duration::from_millis(50),
                poll_interval: Duration::from_millis(5),
            },
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(BlockingHidProbe {
                    entered: hid_entered.clone(),
                    unblock_at: Mutex::new(None),
                }),
                hid_gate::HidGateConfig {
                    quiet_threshold: Duration::from_millis(750),
                    grace_window: Duration::from_millis(1500),
                    poll_interval: Duration::from_millis(15),
                    enabled: true,
                },
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                false,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        ));

        // Warm capabilities cache.
        let _ = service.call("capabilities", json!({}), "warm").unwrap();

        // 1. listApps must NOT block while an action waits in HidTypingGate.
        let svc1 = service.clone();
        let t_action = std::thread::spawn(move || {
            svc1.call("typeText", json!({ "app": "Safari", "windowId": 100, "text": "hi" }), "act")
                .unwrap()
        });
        while !hid_entered.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(2));
        }
        let t0 = Instant::now();
        let apps = service.call("listApps", json!({}), "apps").unwrap();
        let list_elapsed = t0.elapsed();
        assert!(apps["apps"].is_array());
        assert!(
            list_elapsed < Duration::from_millis(150),
            "listApps blocked behind HidTypingGate ({list_elapsed:?})"
        );
        t_action.join().unwrap();

        // 2. capabilities must NOT block behind a slow getAppState crawl.
        let svc2 = service.clone();
        let t_snap = std::thread::spawn(move || {
            svc2.call("getAppState", json!({ "app": "Safari" }), "snap")
                .unwrap()
        });
        while !snap_entered.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(2));
        }
        let t1 = Instant::now();
        let caps = service.call("capabilities", json!({}), "caps").unwrap();
        let caps_elapsed = t1.elapsed();
        assert_eq!(caps["protocolVersion"], 1);
        assert!(
            caps_elapsed < Duration::from_millis(150),
            "capabilities blocked behind slow getAppState ({caps_elapsed:?})"
        );
        t_snap.join().unwrap();
    }

    #[test]
    fn in_band_permission_status_and_in_process_indicator_work_through_service() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct InBandProvider {
            show_calls: Arc<AtomicUsize>,
            hide_calls: Arc<AtomicUsize>,
            perm_calls: Arc<AtomicUsize>,
        }
        impl ComputerProvider for InBandProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({
                    "windows": [{ "index": 0, "id": 321, "x": 10, "y": 20, "width": 500, "height": 400 }]
                }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({}))
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "action": { "path": "accessibility" } }))
            }
            fn try_permission_status_in_band(
                &mut self,
            ) -> Option<std::collections::HashMap<String, String>> {
                self.perm_calls.fetch_add(1, Ordering::SeqCst);
                let mut map = std::collections::HashMap::new();
                map.insert("accessibility".into(), "granted".into());
                map.insert("screenshots".into(), "not-granted".into());
                Some(map)
            }
            fn try_show_indicator(&mut self, params: Value) -> Result<bool, ComputerError> {
                assert_eq!(params["windowId"], 321);
                assert_eq!(params["width"], 500.0);
                self.show_calls.fetch_add(1, Ordering::SeqCst);
                Ok(true)
            }
            fn try_hide_indicator(&mut self, window_key: &str) -> Result<bool, ComputerError> {
                assert_eq!(window_key, "321");
                self.hide_calls.fetch_add(1, Ordering::SeqCst);
                Ok(true)
            }
            fn shutdown(&mut self) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let show_calls = Arc::new(AtomicUsize::new(0));
        let hide_calls = Arc::new(AtomicUsize::new(0));
        let perm_calls = Arc::new(AtomicUsize::new(0));
        let service = ComputerService::with_test_harness(
            Box::new(InBandProvider {
                show_calls: show_calls.clone(),
                hide_calls: hide_calls.clone(),
                perm_calls: perm_calls.clone(),
            }),
            window_lease::LeaseConfig {
                lock_dir: dir.path().join("locks"),
                ..Default::default()
            },
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(StaticIdleProbe(Some(Duration::from_millis(2000)))),
                hid_gate::HidGateConfig::default(),
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                true,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        );

        service
            .call("click", json!({ "app": "Safari", "elementIndex": 1 }), "req-inproc")
            .unwrap();
        assert_eq!(show_calls.load(Ordering::SeqCst), 1);
        assert_eq!(hide_calls.load(Ordering::SeqCst), 1);

        if cfg!(target_os = "macos") {
            let status = service.call("permissionsStatus", json!({}), "req-perm").unwrap();
            assert_eq!(perm_calls.load(Ordering::SeqCst), 1);
            assert_eq!(status["permissions"][0]["status"], "granted");
            assert_eq!(status["permissions"][1]["status"], "not-granted");
        }
    }

    #[test]
    #[ignore]
    fn bench_concurrency_head_of_line_blocking() {
        use std::sync::atomic::{AtomicBool, Ordering};

        struct SlowSnapshotProvider {
            entered_snapshot: Arc<AtomicBool>,
            snapshot_delay: Duration,
        }
        impl ComputerProvider for SlowSnapshotProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [{ "name": "Finder", "pid": 1 }] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "windows": [{ "index": 0, "id": 100, "x": 0, "y": 0, "width": 800, "height": 600 }] }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                self.entered_snapshot.store(true, Ordering::SeqCst);
                std::thread::sleep(self.snapshot_delay);
                Ok(json!({ "snapshot": { "elements": [] } }))
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "action": { "path": "synthetic" } }))
            }
            fn shutdown(&mut self) {}
        }

        struct BlockingHidProbe {
            entered: Arc<AtomicBool>,
            unblock_at: Mutex<Option<Instant>>,
            block_for: Duration,
        }
        impl hid_gate::HidIdleProbe for BlockingHidProbe {
            fn idle_duration(&self) -> Option<Duration> {
                let mut guard = self.unblock_at.lock().unwrap();
                let target = *guard.get_or_insert_with(|| {
                    self.entered.store(true, Ordering::SeqCst);
                    Instant::now() + self.block_for
                });
                if Instant::now() < target {
                    Some(Duration::from_millis(50))
                } else {
                    Some(Duration::from_millis(2000))
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let lease_cfg = window_lease::LeaseConfig {
            lock_dir: dir.path().join("locks"),
            wait_timeout: Duration::from_millis(50),
            poll_interval: Duration::from_millis(5),
        };
        let hid_entered = Arc::new(AtomicBool::new(false));
        let snap_entered = Arc::new(AtomicBool::new(false));
        let service = Arc::new(ComputerService::with_test_harness(
            Box::new(SlowSnapshotProvider {
                entered_snapshot: snap_entered.clone(),
                snapshot_delay: Duration::from_millis(1200),
            }),
            lease_cfg,
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(BlockingHidProbe {
                    entered: hid_entered.clone(),
                    unblock_at: Mutex::new(None),
                    block_for: Duration::from_millis(1500),
                }),
                hid_gate::HidGateConfig {
                    quiet_threshold: Duration::from_millis(750),
                    grace_window: Duration::from_millis(2500),
                    poll_interval: Duration::from_millis(20),
                    enabled: true,
                },
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                false,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        ));

        // Warm capabilities first.
        let _ = service.call("capabilities", json!({}), "warm").unwrap();

        // Scenario 1: listApps during a 1.5s HidTypingGate wait.
        let svc1 = service.clone();
        let t_action = std::thread::spawn(move || {
            svc1.call("typeText", json!({ "app": "Safari", "windowId": 100, "text": "hi" }), "act-1")
                .unwrap()
        });
        while !hid_entered.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let t0 = Instant::now();
        let _ = service.call("listApps", json!({}), "apps-during-hid").unwrap();
        let list_apps_during_hid_ms = t0.elapsed().as_secs_f64() * 1000.0;
        t_action.join().unwrap();

        // Scenario 2: capabilities during a 1.2s slow getAppState crawl.
        let svc2 = service.clone();
        let t_snap = std::thread::spawn(move || {
            svc2.call("getAppState", json!({ "app": "Safari" }), "snap-1")
                .unwrap()
        });
        while !snap_entered.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let t1 = Instant::now();
        let _ = service.call("capabilities", json!({}), "caps-during-snap").unwrap();
        let caps_during_snap_ms = t1.elapsed().as_secs_f64() * 1000.0;
        t_snap.join().unwrap();

        println!(
            "BENCH concurrency: listApps_during_1500ms_hid_gate={list_apps_during_hid_ms:.2}ms, capabilities_during_1200ms_getAppState={caps_during_snap_ms:.2}ms"
        );
    }

    #[test]
    fn capture_frame_and_execute_batch_fall_back_cleanly_and_enforce_safety() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct FallbackOnlyProvider {
            action_calls: Arc<Mutex<Vec<(ActionMethod, Value)>>>,
            snapshot_calls: Arc<AtomicUsize>,
        }
        impl ComputerProvider for FallbackOnlyProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": { "safety": {} } }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({
                    "windows": [{ "index": 0, "id": 512, "title": "Tab", "x": 0, "y": 0, "width": 1200, "height": 800 }]
                }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                self.snapshot_calls.fetch_add(1, Ordering::SeqCst);
                let png = base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    b"\x89PNG\r\n\x1a\nfallback-frame",
                );
                Ok(json!({
                    "snapshot": {
                        "app": { "name": "Safari", "bundleId": "com.apple.Safari", "pid": 44 },
                        "window": { "id": 512, "index": 0, "title": "Tab", "x": 0, "y": 0, "width": 1200, "height": 800 }
                    },
                    "screenshot": { "format": "png", "data": png, "width": 1200, "height": 800, "scale": 1.0 },
                    "screenshotStatus": { "state": "captured" }
                }))
            }
            fn action(&mut self, method: ActionMethod, params: Value) -> Result<Value, ComputerError> {
                self.action_calls.lock().unwrap().push((method, params));
                Ok(json!({ "action": { "path": "synthetic" } }))
            }
            fn shutdown(&mut self) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let action_calls = Arc::new(Mutex::new(Vec::new()));
        let snapshot_calls = Arc::new(AtomicUsize::new(0));
        let service = ComputerService::with_test_harness(
            Box::new(FallbackOnlyProvider {
                action_calls: action_calls.clone(),
                snapshot_calls: snapshot_calls.clone(),
            }),
            window_lease::LeaseConfig {
                lock_dir: dir.path().join("locks"),
                ..Default::default()
            },
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(StaticIdleProbe(Some(Duration::from_millis(2000)))),
                hid_gate::HidGateConfig::default(),
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                false,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        );

        // 1. captureFrame falls back cleanly to snapshot, computes frameHash, and honors ifNoneMatch.
        let frame = service
            .call("captureFrame", json!({ "app": "Safari", "format": "jpeg" }), "cf-1")
            .unwrap();
        assert_eq!(frame["unchanged"], false);
        assert_eq!(frame["engine"], "snapshotFallback");
        assert!(frame["data"].as_str().is_some_and(|s| !s.is_empty()));
        let hash = frame["frameHash"].as_str().unwrap().to_string();

        let unchanged = service
            .call(
                "captureFrame",
                json!({ "app": "Safari", "ifNoneMatch": hash }),
                "cf-2",
            )
            .unwrap();
        assert_eq!(unchanged["unchanged"], true);
        assert!(unchanged["data"].is_null());
        assert_eq!(unchanged["bytes"], 0);

        // 2. executeBatch falls back cleanly to sequential single actions with skipSnapshot=true.
        let batch = service
            .call(
                "executeBatch",
                json!({
                    "app": "Safari",
                    "fastPath": true,
                    "captureFrameAfter": true,
                    "actions": [
                        { "type": "doubleClick", "x": 100, "y": 200 },
                        { "type": "typeText", "text": "hello" },
                        { "type": "wait", "ms": 1 },
                        { "type": "pressKey", "key": "Return" }
                    ]
                }),
                "eb-1",
            )
            .unwrap();
        assert_eq!(batch["ok"], true);
        assert_eq!(batch["fallback"], true);
        assert_eq!(batch["completedCount"], 4);
        assert_eq!(batch["totalCount"], 4);
        assert_eq!(batch["targetWindowId"], 512);
        assert!(batch["frame"].is_object());

        let recorded = action_calls.lock().unwrap();
        assert_eq!(recorded.len(), 3);
        assert_eq!(recorded[0].0, ActionMethod::Click);
        assert_eq!(recorded[0].1["clickCount"], 2);
        assert_eq!(recorded[0].1["skipSnapshot"], true);
        assert_eq!(recorded[0].1["fastPath"], true);
        assert_eq!(recorded[1].0, ActionMethod::TypeText);
        assert_eq!(recorded[2].0, ActionMethod::PressKey);

        // 3. Own-app protection blocks captureFrame, executeBatch, and runSkycua.
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::Settings::default();
        settings.experimental.computer_use_own_app = false;
        crate::store::settings::save(&settings).unwrap();
        for (method, payload) in [
            ("captureFrame", json!({ "app": RELEASE_APP_BUNDLE_ID })),
            (
                "executeBatch",
                json!({ "app": RELEASE_APP_BUNDLE_ID, "actions": [{ "type": "wait", "ms": 1 }] }),
            ),
            (
                "runSkycua",
                json!({ "app": RELEASE_APP_BUNDLE_ID, "task": "click something" }),
            ),
        ] {
            let err = service.call(method, payload, "own-check").unwrap_err();
            assert_eq!(err.code, OWN_APP_PROTECTED, "method {method} must reject own app");
        }
    }

    #[test]
    fn execute_batch_enforces_hid_typing_gate_when_user_is_actively_typing() {
        struct NoopProvider;
        impl ComputerProvider for NoopProvider {
            fn capabilities(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "protocolVersion": 1, "supports": {} }))
            }
            fn list_apps(&mut self) -> Result<Value, ComputerError> {
                Ok(json!({ "apps": [] }))
            }
            fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({ "windows": [{ "index": 0, "id": 77 }] }))
            }
            fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({}))
            }
            fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
                Ok(json!({}))
            }
            fn shutdown(&mut self) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let service = ComputerService::with_test_harness(
            Box::new(NoopProvider),
            window_lease::LeaseConfig {
                lock_dir: dir.path().join("locks"),
                ..Default::default()
            },
            Arc::new(hid_gate::HidTypingGate::new(
                Arc::new(StaticIdleProbe(Some(Duration::from_millis(20)))),
                hid_gate::HidGateConfig {
                    quiet_threshold: Duration::from_millis(750),
                    grace_window: Duration::from_millis(40),
                    poll_interval: Duration::from_millis(10),
                    enabled: true,
                },
            )),
            Arc::new(indicator::TargetWindowIndicator::new(
                false,
                Arc::new(indicator::NoopIndicatorBackend),
            )),
        );

        let err = service
            .call(
                "executeBatch",
                json!({
                    "app": "Safari",
                    "windowId": 77,
                    "actions": [{ "type": "click", "x": 10, "y": 20 }]
                }),
                "hid-batch",
            )
            .unwrap_err();
        assert_eq!(err.code, hid_gate::USER_ACTIVELY_TYPING_CODE);
    }
}
