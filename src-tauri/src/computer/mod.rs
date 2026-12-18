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
pub mod killswitch;
pub mod live_controller;
pub mod macos_native;
pub mod permissions;
pub mod policy;
pub mod realtime;
pub mod screenshot;
pub mod stream;
pub mod validation;
pub mod verbs;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Manager};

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
    crate::store::settings::load().experimental.computer_use_own_app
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
        "allowOwnWindowsForTests": own_windows_allowed_for_tests() || own_app_setting_allowed(),
    })
}

fn own_app_protected() -> ComputerError {
    ComputerError::new(
        OWN_APP_PROTECTED,
        "Raw computer use cannot operate TerminalX. For explicitly authorized session controls use terminalx computer self-ui authorize; for Autopilot use terminalx pipelines start. Confirmations and security overrides remain person-only.",
    )
}

/// A failure the agent can act on: `code` is one of the guide's error codes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComputerError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub details: Option<Value>,
}

impl ComputerError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(code: &str, message: impl Into<String>, details: Option<Value>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details,
        }
    }

    pub fn confirmation_required(pending: &policy::PendingConfirmation) -> Self {
        Self {
            code: "confirmation_required".into(),
            message: format!(
                "Destructive action paused for human confirmation (confirm_id: {}): {}. {}",
                pending.confirm_id, pending.summary, pending.risk_reason
            ),
            details: Some(json!({
                "confirmId": pending.confirm_id,
                "action": pending.action,
                "app": pending.app,
                "summary": pending.summary,
                "riskReason": pending.risk_reason,
                "matchedRule": pending.matched_rule,
                "expiresAtMs": pending.expires_at_ms,
            })),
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
        "confirmation_required" => "Destructive action paused: wait for the person to click Approve Once or Deny in the HUD Confirm Pill. Never attempt to bypass confirmation.",
        "confirmation_mismatch" => "The supplied confirm_id belongs to a different action or parameters. Request a fresh confirmation if needed.",
        "killswitch_aborted" => "Computer use was halted by the emergency killswitch or physical user takeover. Stop acting until the person explicitly resets and resumes.",
        "killswitch_paused" => "Computer use is paused by the person. Stop acting until they resume.",
        "background_mode_violation" => "Background mode only permits non-focus-stealing accessibility actions (elementIndex AXPress/AXSetValue/AXScroll). Use an AX target or switch mode to drive.",
        "guide_mode_no_input" => "Guide ('Show Me') mode does not inject OS input. Use computer_annotate to highlight targets visually or ask to switch modes.",
        "window_not_found" | "window_stale" => "Run terminalx computer list-windows --app <app>, choose a current selector, then rerun get-app-state.",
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
    fn shutdown(&mut self);

    /// Start native frame streaming (e.g. macOS `SCStream`).
    fn start_stream(&mut self, _params: Value) -> Result<Value, ComputerError> {
        Err(ComputerError::new(
            "unsupported_capability",
            "active computer provider does not support native frame streaming (startStream)",
        ))
    }

    /// Stop native frame streaming.
    fn stop_stream(&mut self) -> Result<Value, ComputerError> {
        Err(ComputerError::new(
            "unsupported_capability",
            "active computer provider does not support native frame streaming (stopStream)",
        ))
    }

    /// Fetch the latest buffered stream keyframe (optionally newer than `afterSeq`).
    fn latest_frame(&mut self, _params: Value) -> Result<Value, ComputerError> {
        Err(ComputerError::new(
            "unsupported_capability",
            "active computer provider does not support native frame streaming (latestFrame)",
        ))
    }

    /// Immediately abort in-flight synthetic input on the provider.
    fn abort_provider(&mut self, _params: Value) -> Result<Value, ComputerError> {
        Err(ComputerError::new(
            "unsupported_capability",
            "active computer provider does not support out-of-band abort",
        ))
    }

    /// Synchronize the provider's native execution mode & physical takeover monitor.
    fn set_mode(&mut self, _params: Value) -> Result<Value, ComputerError> {
        Err(ComputerError::new(
            "unsupported_capability",
            "active computer provider does not support setMode",
        ))
    }

    /// Inspect native stream & physical takeover monitor status.
    fn stream_status(&mut self) -> Result<Value, ComputerError> {
        Err(ComputerError::new(
            "unsupported_capability",
            "active computer provider does not support streamStatus",
        ))
    }
}

/// Where the helper bundle may live, most specific first.
pub fn helper_app_candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os(HELPER_APP_PATH_ENV) {
        candidates.push(PathBuf::from(path));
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
fn resolve_helper(bundled: PathBuf, app_identifier: Option<&str>) -> Result<ResolvedHelper, ComputerError> {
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
const RESOLVED_HELPER_REUSE: Duration = Duration::from_secs(10);

type ResolvedCache = Arc<Mutex<Option<(Instant, ResolvedHelper)>>>;

/// The helper for `bundled`, reusing a resolution younger than `reuse`.
fn resolve_cached(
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

fn hud_mode_from_policy(mode: policy::ComputerExecutionMode) -> crate::computer_hud::HudExecutionMode {
    match mode {
        policy::ComputerExecutionMode::DryRun => crate::computer_hud::HudExecutionMode::DryRun,
        policy::ComputerExecutionMode::Guide => crate::computer_hud::HudExecutionMode::Guide,
        policy::ComputerExecutionMode::Background => crate::computer_hud::HudExecutionMode::Background,
        policy::ComputerExecutionMode::Drive => crate::computer_hud::HudExecutionMode::Drive,
    }
}

fn auto_show_hud_enabled() -> bool {
    crate::store::settings::load().live_dive.auto_show_hud_on_agent_use
}

fn extract_app_param(params: &Value) -> Option<String> {
    params
        .get("app")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Non-blocking, best-effort bridge pushing agent computer-use activity,
/// confirmations, overlay highlights/annotations, and killswitch halts to
/// `computer-hud` and `computer-overlay`. When no `AppHandle` is attached
/// (e.g. CLI or unit tests), every method is a safe no-op.
#[derive(Default)]
struct HudBridge {
    app: Mutex<Option<tauri::AppHandle>>,
}

impl HudBridge {
    fn attach(&self, app: tauri::AppHandle) {
        *self.app.lock().unwrap_or_else(|p| p.into_inner()) = Some(app);
    }

    fn app_handle(&self) -> Option<tauri::AppHandle> {
        self.app.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    fn ensure_windows_on_main(&self, app: &tauri::AppHandle) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let hud_visible = handle
                .get_webview_window(crate::computer_hud::LABEL)
                .is_some_and(|w| w.is_visible().unwrap_or(false));
            if !hud_visible {
                if let Err(err) = crate::computer_hud::show(&handle) {
                    log::debug!("auto-show computer_hud failed: {err}");
                }
            }
            let overlay_visible = handle
                .get_webview_window(crate::computer_overlay::LABEL)
                .is_some_and(|w| w.is_visible().unwrap_or(false));
            if !overlay_visible {
                if let Err(err) = crate::computer_overlay::show(&handle) {
                    log::debug!("auto-show computer_overlay failed: {err}");
                }
            }
        });
    }

    fn push_hud_status(
        &self,
        activity: crate::computer_hud::HudActivityState,
        mode: policy::ComputerExecutionMode,
        active_app: Option<String>,
        status_message: Option<String>,
        pending_confirmation: Option<crate::computer_hud::PendingConfirmationPayload>,
        auto_show: bool,
    ) {
        let Some(app) = self.app_handle() else {
            return;
        };
        if auto_show && !auto_show_hud_enabled() && pending_confirmation.is_none() {
            return;
        }
        let mut next = crate::computer_hud::global_state().snapshot();
        next.state = activity;
        next.mode = hud_mode_from_policy(mode);
        if active_app.is_some() {
            next.active_app = active_app;
        }
        next.status_message = status_message;
        if pending_confirmation.is_some() {
            next.pending_confirmation = pending_confirmation;
        } else if matches!(
            activity,
            crate::computer_hud::HudActivityState::PausedTakeover
                | crate::computer_hud::HudActivityState::Idle
        ) {
            next.pending_confirmation = None;
        }
        let should_show = auto_show || next.pending_confirmation.is_some();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if should_show {
                let hud_visible = handle
                    .get_webview_window(crate::computer_hud::LABEL)
                    .is_some_and(|w| w.is_visible().unwrap_or(false));
                if !hud_visible {
                    let _ = crate::computer_hud::show(&handle);
                }
                let overlay_visible = handle
                    .get_webview_window(crate::computer_overlay::LABEL)
                    .is_some_and(|w| w.is_visible().unwrap_or(false));
                if !overlay_visible {
                    let _ = crate::computer_overlay::show(&handle);
                }
            }
            let _ = crate::computer_hud::update_status(&handle, next);
        });
    }

    fn sync_mode(&self, mode: policy::ComputerExecutionMode) {
        let updated = crate::computer_hud::global_state().set_mode(hud_mode_from_policy(mode));
        if let Some(app) = self.app_handle() {
            let _ = app.emit(crate::computer_hud::STATUS_EVENT, &updated);
        }
    }

    fn push_action_overlay(&self, method: ActionMethod, params: &Value, is_dry_run: bool) {
        let Some(app) = self.app_handle() else {
            return;
        };
        if !auto_show_hud_enabled() {
            return;
        }
        let Some(frame) = build_action_overlay_frame(method, params, is_dry_run) else {
            return;
        };
        self.ensure_windows_on_main(&app);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = crate::computer_overlay::emit_frame(&handle, frame);
        });
    }

    fn push_annotations_overlay(&self, clear: bool, annotations: &[Value]) {
        let Some(app) = self.app_handle() else {
            return;
        };
        if !auto_show_hud_enabled() {
            return;
        }
        if clear && annotations.is_empty() {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                crate::computer_overlay::clear(&handle);
            });
            return;
        }
        let frame = build_annotations_overlay_frame(annotations);
        self.ensure_windows_on_main(&app);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = crate::computer_overlay::emit_frame(&handle, frame);
        });
    }

    fn on_killswitch_triggered(&self, reason: String) {
        let Some(app) = self.app_handle() else {
            return;
        };
        let mut next = crate::computer_hud::global_state().snapshot();
        next.state = crate::computer_hud::HudActivityState::PausedTakeover;
        next.pending_confirmation = None;
        next.mic_active = false;
        next.status_message = Some(reason);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            crate::computer_overlay::clear(&handle);
            let _ = crate::computer_hud::update_status(&handle, next);
        });
    }
}

fn build_action_overlay_frame(
    method: ActionMethod,
    params: &Value,
    is_dry_run: bool,
) -> Option<crate::computer_overlay::OverlayFrame> {
    use crate::computer_overlay::{
        CursorActionKind, CursorTrailPoint, HighlightTone, OverlayFrame, TargetHighlight,
        DEFAULT_CURSOR_TTL_MS, DEFAULT_TTL_MS, now_epoch_ms,
    };

    let now = now_epoch_ms();
    let mut frame = OverlayFrame {
        timestamp_ms: now,
        ..Default::default()
    };
    let tone = if is_dry_run {
        HighlightTone::Guide
    } else {
        HighlightTone::Action
    };
    let label_prefix = if is_dry_run { "Dry run: " } else { "" };

    match method {
        ActionMethod::Click => {
            if let (Some(x), Some(y)) = (
                params.get("x").and_then(Value::as_f64),
                params.get("y").and_then(Value::as_f64),
            ) {
                let kind = if params.get("clickCount").and_then(Value::as_u64).unwrap_or(1) >= 2 {
                    CursorActionKind::DoubleClick
                } else if params
                    .get("mouseButton")
                    .and_then(Value::as_str)
                    .is_some_and(|b| b.eq_ignore_ascii_case("right"))
                {
                    CursorActionKind::RightClick
                } else {
                    CursorActionKind::Click
                };
                frame.cursor_trail.push(CursorTrailPoint {
                    x,
                    y,
                    timestamp_ms: now,
                    action: kind,
                    ttl_ms: DEFAULT_CURSOR_TTL_MS,
                });
                let label = params
                    .get("elementLabel")
                    .or_else(|| params.get("targetLabel"))
                    .and_then(Value::as_str)
                    .map(|s| format!("{label_prefix}{s}"))
                    .or_else(|| Some(format!("{label_prefix}Click")));
                frame.highlights.push(TargetHighlight {
                    id: format!("act-click-{now}"),
                    x: (x - 18.0).max(0.0),
                    y: (y - 18.0).max(0.0),
                    width: 36.0,
                    height: 36.0,
                    label,
                    tone,
                    created_at_ms: now,
                    ttl_ms: 2_200,
                });
            }
        }
        ActionMethod::Drag => {
            if let (Some(fx), Some(fy), Some(tx), Some(ty)) = (
                params.get("fromX").and_then(Value::as_f64),
                params.get("fromY").and_then(Value::as_f64),
                params.get("toX").and_then(Value::as_f64),
                params.get("toY").and_then(Value::as_f64),
            ) {
                frame.cursor_trail.push(CursorTrailPoint {
                    x: fx,
                    y: fy,
                    timestamp_ms: now,
                    action: CursorActionKind::Drag,
                    ttl_ms: DEFAULT_CURSOR_TTL_MS,
                });
                frame.cursor_trail.push(CursorTrailPoint {
                    x: tx,
                    y: ty,
                    timestamp_ms: now,
                    action: CursorActionKind::Drag,
                    ttl_ms: DEFAULT_CURSOR_TTL_MS,
                });
                let min_x = fx.min(tx);
                let min_y = fy.min(ty);
                let w = (fx - tx).abs().max(24.0);
                let h = (fy - ty).abs().max(24.0);
                frame.highlights.push(TargetHighlight {
                    id: format!("act-drag-{now}"),
                    x: min_x,
                    y: min_y,
                    width: w,
                    height: h,
                    label: Some(format!("{label_prefix}Drag")),
                    tone,
                    created_at_ms: now,
                    ttl_ms: DEFAULT_TTL_MS,
                });
            }
        }
        ActionMethod::Scroll => {
            if let (Some(x), Some(y)) = (
                params.get("x").and_then(Value::as_f64),
                params.get("y").and_then(Value::as_f64),
            ) {
                frame.cursor_trail.push(CursorTrailPoint {
                    x,
                    y,
                    timestamp_ms: now,
                    action: CursorActionKind::Scroll,
                    ttl_ms: DEFAULT_CURSOR_TTL_MS,
                });
            }
        }
        ActionMethod::TypeText
        | ActionMethod::SetValue
        | ActionMethod::PressKey
        | ActionMethod::Hotkey
        | ActionMethod::PasteText => {
            if let (Some(x), Some(y)) = (
                params.get("x").and_then(Value::as_f64),
                params.get("y").and_then(Value::as_f64),
            ) {
                frame.cursor_trail.push(CursorTrailPoint {
                    x,
                    y,
                    timestamp_ms: now,
                    action: CursorActionKind::Type,
                    ttl_ms: DEFAULT_CURSOR_TTL_MS,
                });
            }
        }
        ActionMethod::PerformSecondaryAction => {}
    }

    if frame.is_empty() {
        None
    } else {
        Some(frame)
    }
}

fn build_annotations_overlay_frame(annotations: &[Value]) -> crate::computer_overlay::OverlayFrame {
    use crate::computer_overlay::{
        CalloutAnchor, GuideCallout, HighlightTone, OverlayFrame, SomBadge, TargetHighlight,
        DEFAULT_TTL_MS, now_epoch_ms,
    };

    let now = now_epoch_ms();
    let mut frame = OverlayFrame {
        timestamp_ms: now,
        ..Default::default()
    };

    for (idx, item) in annotations.iter().enumerate() {
        let kind = item
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("callout")
            .to_ascii_lowercase();
        let x = item.get("x").and_then(Value::as_f64).unwrap_or(0.0);
        let y = item.get("y").and_then(Value::as_f64).unwrap_or(0.0);
        let width = item.get("width").and_then(Value::as_f64);
        let height = item.get("height").and_then(Value::as_f64);
        let ttl_ms = item
            .get("ttlMs")
            .or_else(|| item.get("ttl_ms"))
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_TTL_MS);
        let label = item
            .get("label")
            .or_else(|| item.get("text"))
            .or_else(|| item.get("instruction"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("ann-{now}-{idx}"));

        match kind.as_str() {
            "badge" | "som" | "label" => {
                let badge_index = item
                    .get("index")
                    .or_else(|| item.get("elementIndex"))
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .unwrap_or((idx + 1) as u32);
                frame.som_badges.push(SomBadge {
                    index: badge_index,
                    x,
                    y,
                    width: width.unwrap_or(32.0),
                    height: height.unwrap_or(24.0),
                    role: item.get("role").and_then(Value::as_str).map(str::to_owned),
                    label,
                    created_at_ms: now,
                    ttl_ms,
                });
            }
            "highlight" | "box" => {
                let tone = match item
                    .get("tone")
                    .and_then(Value::as_str)
                    .unwrap_or("guide")
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "info" => HighlightTone::Info,
                    "action" => HighlightTone::Action,
                    "warning" => HighlightTone::Warning,
                    "destructive" => HighlightTone::Destructive,
                    _ => HighlightTone::Guide,
                };
                frame.highlights.push(TargetHighlight {
                    id,
                    x,
                    y,
                    width: width.unwrap_or(80.0),
                    height: height.unwrap_or(36.0),
                    label,
                    tone,
                    created_at_ms: now,
                    ttl_ms,
                });
            }
            "clear" => {
                frame.highlights.clear();
                frame.som_badges.clear();
                frame.callouts.clear();
            }
            _ => {
                let title = item
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| "Guide".to_string());
                let instruction = label.clone().unwrap_or_else(|| "Target".to_string());
                frame.callouts.push(GuideCallout {
                    id: id.clone(),
                    target_x: x,
                    target_y: y,
                    target_width: width,
                    target_height: height,
                    title,
                    instruction,
                    step_number: item
                        .get("stepNumber")
                        .and_then(Value::as_u64)
                        .and_then(|v| u32::try_from(v).ok()),
                    anchor: CalloutAnchor::Auto,
                    created_at_ms: now,
                    ttl_ms,
                });
                if let (Some(w), Some(h)) = (width, height) {
                    frame.highlights.push(TargetHighlight {
                        id: format!("{id}-box"),
                        x,
                        y,
                        width: w,
                        height: h,
                        label,
                        tone: HighlightTone::Guide,
                        created_at_ms: now,
                        ttl_ms,
                    });
                }
            }
        }
    }

    frame
}

/// The app-wide entry point. Lazily starts a provider on first use and tears
/// it down on shutdown so no helper outlives the app.
pub struct ComputerService {
    resource_dir: Mutex<Option<PathBuf>>,
    app_identifier: Mutex<Option<String>>,
    provider: Arc<Mutex<Option<Box<dyn ComputerProvider>>>>,
    provider_active: Arc<AtomicBool>,
    resolved: ResolvedCache,
    killswitch: killswitch::Killswitch,
    policy: policy::PolicyEngine,
    annotations: Mutex<Vec<Value>>,
    hud_bridge: Arc<HudBridge>,
}

impl ComputerService {
    pub fn new(resource_dir: Option<PathBuf>) -> Self {
        let killswitch = killswitch::Killswitch::new();
        let policy = policy::PolicyEngine::default();
        let provider: Arc<Mutex<Option<Box<dyn ComputerProvider>>>> = Arc::new(Mutex::new(None));
        let provider_active = Arc::new(AtomicBool::new(false));
        let hud_bridge = Arc::new(HudBridge::default());
        Self::register_killswitch_hooks(&killswitch, &policy, &provider, &provider_active, &hud_bridge);
        Self {
            resource_dir: Mutex::new(resource_dir),
            app_identifier: Mutex::new(None),
            provider,
            provider_active,
            resolved: Arc::new(Mutex::new(None)),
            killswitch,
            policy,
            annotations: Mutex::new(Vec::new()),
            hud_bridge,
        }
    }

    #[cfg(test)]
    pub fn with_test_provider(provider: Box<dyn ComputerProvider>, journal_dir: PathBuf) -> Self {
        let killswitch = killswitch::Killswitch::new();
        let policy = policy::PolicyEngine::with_journal_dir(
            policy::ComputerExecutionMode::Drive,
            journal_dir,
            "test-session",
        );
        let provider = Arc::new(Mutex::new(Some(provider)));
        let provider_active = Arc::new(AtomicBool::new(true));
        let hud_bridge = Arc::new(HudBridge::default());
        Self::register_killswitch_hooks(&killswitch, &policy, &provider, &provider_active, &hud_bridge);
        Self {
            resource_dir: Mutex::new(None),
            app_identifier: Mutex::new(None),
            provider,
            provider_active,
            resolved: Arc::new(Mutex::new(None)),
            killswitch,
            policy,
            annotations: Mutex::new(Vec::new()),
            hud_bridge,
        }
    }

    fn register_killswitch_hooks(
        killswitch: &killswitch::Killswitch,
        policy: &policy::PolicyEngine,
        provider: &Arc<Mutex<Option<Box<dyn ComputerProvider>>>>,
        provider_active: &Arc<AtomicBool>,
        hud_bridge: &Arc<HudBridge>,
    ) {
        let gate = policy.confirm_gate().clone();
        let bridge = hud_bridge.clone();
        let prov = provider.clone();
        let active = provider_active.clone();
        killswitch.register_cancel_callback(move |trigger| {
            gate.cancel_all_pending();
            bridge.on_killswitch_triggered(trigger.reason.clone());
            // Forward abort to the active provider off-thread so the lock-free
            // killswitch NEVER waits on the provider mutex.
            if active.load(Ordering::Acquire) {
                let prov_clone = prov.clone();
                let reason = trigger.reason.clone();
                let _ = std::thread::Builder::new()
                    .name("computer-provider-abort".into())
                    .spawn(move || {
                        let mut guard = prov_clone.lock().unwrap_or_else(|p| p.into_inner());
                        if let Some(p) = guard.as_mut() {
                            let _ = p.abort_provider(json!({ "reason": reason }));
                        }
                    });
            }
        });
    }

    /// Attach the running Tauri `AppHandle` so agent-triggered computer use
    /// automatically reveals the Dive Bar HUD, pushes overlay highlights, and
    /// surfaces destructive confirmation prompts.
    pub fn attach_app_handle(&self, app: tauri::AppHandle) {
        self.hud_bridge.attach(app);
    }

    /// Returns the attached `AppHandle`, if any.
    pub fn attached_app_handle(&self) -> Option<tauri::AppHandle> {
        self.hud_bridge.app_handle()
    }

    /// Lock-free emergency killswitch handle.
    pub fn killswitch(&self) -> &killswitch::Killswitch {
        &self.killswitch
    }

    /// Policy engine governing execution modes, risk classification, confirm gate, and journal.
    pub fn policy(&self) -> &policy::PolicyEngine {
        &self.policy
    }

    /// Non-bypassable confirmation gate for destructive actions.
    pub fn confirm_gate(&self) -> &Arc<policy::ConfirmGate> {
        self.policy.confirm_gate()
    }

    /// Current execution mode (`dryRun`, `guide`, `background`, `drive`).
    pub fn execution_mode(&self) -> policy::ComputerExecutionMode {
        self.policy.mode()
    }

    /// Switch the active execution mode without touching the provider mutex.
    pub fn set_execution_mode(&self, mode: policy::ComputerExecutionMode) {
        self.policy.set_mode(mode);
        self.hud_bridge.sync_mode(mode);
    }

    /// Lock-free emergency abort: never waits on the provider mutex.
    pub fn abort(&self, reason: impl Into<String>) {
        self.killswitch.abort(reason);
    }

    /// Lock-free physical user-takeover trigger: never waits on the provider mutex.
    pub fn trigger_user_takeover(&self, reason: impl Into<String>) {
        self.killswitch.trigger_user_takeover(reason);
    }

    /// Lock-free pause.
    pub fn pause(&self, reason: impl Into<String>) {
        self.killswitch.pause(reason);
    }

    /// Lock-free resume from pause.
    pub fn resume(&self) {
        self.killswitch.resume();
    }

    /// Lock-free reset after emergency abort or user takeover.
    pub fn reset_killswitch(&self) {
        self.killswitch.reset();
    }

    /// Direct privileged UI resolution for a pending destructive confirmation.
    /// Never reachable through `call()` or MCP tools.
    pub fn resolve_confirmation_from_privileged_ui(
        &self,
        confirm_id: &str,
        approved: bool,
    ) -> Result<policy::ConfirmVerdict, ComputerError> {
        self.policy
            .confirm_gate()
            .resolve_from_privileged_ui(confirm_id, approved)
    }

    /// Pending destructive confirmations awaiting human resolution on the HUD.
    pub fn pending_confirmations(&self) -> Vec<policy::PendingConfirmation> {
        self.policy.confirm_gate().pending_list()
    }

    /// Latest desktop overlay annotations posted via `annotate` or `show_labels`.
    pub fn latest_annotations(&self) -> Vec<Value> {
        self.annotations
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Tauri only knows `Contents/Resources` once the app is running. This
    /// is also the app-start hook, so stale socket directories from a
    /// previous crash are swept here.
    pub fn set_resource_dir(&self, dir: PathBuf, app_identifier: &str) {
        *self.resource_dir.lock().unwrap_or_else(|p| p.into_inner()) = Some(dir);
        *self.app_identifier.lock().unwrap_or_else(|p| p.into_inner()) = Some(app_identifier.to_owned());
        // Older helpers must lose their permissions before the current one
        // is started or probed (PRO-90). Off the main thread: it runs tccutil.
        let helper = self.bundled_helper_app_path();
        let identifier = app_identifier.to_owned();
        std::thread::spawn(move || {
            permissions::legacy_cleanup(Some(&identifier), helper.as_deref());
        });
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

    /// Dispatch one control command (`computer.<method>`), validating action
    /// parameters before they reach a provider and normalising the result so
    /// every action carries verification metadata.
    pub fn call(&self, method: &str, params: Value, request_id: &str) -> Result<Value, ComputerError> {
        let started = Instant::now();

        // Lock-free safety/control methods that must never block on the provider mutex.
        match method {
            "mode" => return self.handle_mode(params),
            "status" => return Ok(self.status_payload()),
            "annotate" => return self.handle_annotate(params, started),
            "verb" => {
                let verb_name = params
                    .get("verb")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ComputerError::invalid("verb is required"))?;
                let verb = verbs::LocalVerb::from_params(verb_name, &params)?;
                let result = verbs::dispatch_verb(self, verb, request_id)?;
                return serde_json::to_value(result)
                    .map_err(|e| ComputerError::accessibility(e.to_string()));
            }
            _ => {}
        }

        // A question of this app is waiting for the person (PRO-40). No
        // click, key or text goes anywhere until they have answered it: a key
        // sent "to another app" lands on whatever is in front, and that may
        // be the question. Looking (lists, app state) is not an action.
        let action_method = ActionMethod::from_wire(method);
        if action_method.is_some() && crate::cloud_control::confirming() {
            return Err(ComputerError::new(
                "confirmation_pending",
                "TerminalX is asking the person to confirm a request. Computer use cannot click, type or press keys until they have answered it themselves.",
            ));
        }

        // Lock-free killswitch check BEFORE touching the provider mutex.
        if action_method.is_some() {
            if let Err(err) = self.check_killswitch_for_action(method, &params, started) {
                return Err(err);
            }
        }

        // TerminalX's own windows are the person's to operate, always, not
        // only while a question is open (PRO-90). Reject actions as well as
        // observation/listing (`getAppState`, `listWindows`) targeting this
        // process or TerminalX/Raccoon before any provider is invoked.
        if (action_method.is_some() || matches!(method, "getAppState" | "listWindows"))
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
                return serde_json::to_value(permissions::status(self.helper()?.as_ref())?)
                    .map_err(|e| ComputerError::accessibility(e.to_string()));
            }
            "permissionsReset" => {
                return serde_json::to_value(permissions::reset(self.helper()?.as_ref())?)
                    .map_err(|e| ComputerError::accessibility(e.to_string()));
            }
            _ => {}
        }

        // Validate action parameters and run the safety policy engine BEFORE
        // acquiring the provider lock so DryRun, Guide, Background violations,
        // and Destructive confirmation pauses never block or launch helpers.
        let mut policy_meta: Option<(policy::ActionClassification, Option<String>)> = None;
        if let Some(action) = action_method {
            validation::validate_action_params(action, &params)?;
            match self.policy.evaluate(method, &params) {
                policy::PolicyDecision::DryRunPreview {
                    classification,
                    preview,
                } => {
                    self.policy.record_journal(
                        method,
                        &params,
                        classification.risk,
                        policy::PolicyVerdictKind::DryRunPreview,
                        Some(classification.reason),
                        None,
                        started.elapsed().as_millis() as u64,
                        "dry_run_preview",
                        None,
                    );
                    self.hud_bridge.push_hud_status(
                        crate::computer_hud::HudActivityState::Watching,
                        self.execution_mode(),
                        extract_app_param(&params),
                        Some(format!("Dry run preview: {method}")),
                        None,
                        true,
                    );
                    self.hud_bridge.push_action_overlay(action, &params, true);
                    return Ok(preview);
                }
                policy::PolicyDecision::Deny {
                    code,
                    message,
                    classification,
                    details,
                } => {
                    self.policy.record_journal(
                        method,
                        &params,
                        classification.risk,
                        policy::PolicyVerdictKind::Denied,
                        Some(message.clone()),
                        None,
                        started.elapsed().as_millis() as u64,
                        "denied",
                        Some(code.to_string()),
                    );
                    return Err(ComputerError::with_details(code, message, details));
                }
                policy::PolicyDecision::RequireConfirmation {
                    pending,
                    classification,
                } => {
                    self.policy.record_journal(
                        method,
                        &params,
                        classification.risk,
                        policy::PolicyVerdictKind::ConfirmationRequired,
                        Some(pending.risk_reason.clone()),
                        Some(pending.confirm_id.clone()),
                        started.elapsed().as_millis() as u64,
                        "awaiting_confirmation",
                        Some("confirmation_required".into()),
                    );
                    let hud_pending = crate::computer_hud::PendingConfirmationPayload {
                        confirm_id: pending.confirm_id.clone(),
                        summary: pending.summary.clone(),
                        risk_reason: pending.risk_reason.clone(),
                        crop_data_url: None,
                        action_label: Some(pending.action.clone()),
                        target_app: pending.app.clone(),
                    };
                    self.hud_bridge.push_hud_status(
                        crate::computer_hud::HudActivityState::AwaitingConfirm,
                        self.execution_mode(),
                        pending.app.clone().or_else(|| extract_app_param(&params)),
                        Some(pending.summary.clone()),
                        Some(hud_pending),
                        true,
                    );
                    return Err(ComputerError::confirmation_required(&pending));
                }
                policy::PolicyDecision::Allow {
                    classification,
                    consumed_confirm_id,
                } => {
                    policy_meta = Some((classification, consumed_confirm_id));
                }
            }
        }

        let mut guard = self.provider.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

        // Re-check lock-free killswitch after acquiring the provider lock in case
        // abort/takeover occurred while waiting in line.
        if action_method.is_some() {
            if let Err(err) = self.check_killswitch_for_action(method, &params, started) {
                return Err(err);
            }
        }

        if guard.is_none() {
            *guard = self.start_provider()?;
            self.provider_active.store(guard.is_some(), Ordering::Release);
        }
        let Some(provider) = guard.as_mut() else {
            return Err(ComputerError::new(
                "unsupported_capability",
                provider_unavailable_message(),
            ));
        };
        let outcome = match method {
            "capabilities" => provider.capabilities().map(|mut capabilities| {
                // A helper without its permissions answers the handshake all
                // the same; say so here instead of at the first action.
                if cfg!(target_os = "macos") {
                    if let Ok(status) = self.helper().and_then(|helper| permissions::status(helper.as_ref())) {
                        permissions::attach_to_capabilities(&mut capabilities, &status);
                    }
                }
                capabilities["supports"]["safety"]["selfUi"] = json!({"authorization": "person-approved", "window": "main", "transport": "semantic", "maxSeconds": 900});
                capabilities["supports"]["safety"]["executionModes"] = json!(["dryRun", "guide", "background", "drive"]);
                capabilities["supports"]["safety"]["confirmGate"] = json!(true);
                capabilities["supports"]["safety"]["killswitch"] = json!(true);
                capabilities["executionMode"] = json!(self.execution_mode());
                capabilities
            }),
            "listApps" => provider.list_apps(),
            "listWindows" => provider.list_windows(params),
            "getAppState" => {
                let target_app = extract_app_param(&params);
                self.hud_bridge.push_hud_status(
                    crate::computer_hud::HudActivityState::Watching,
                    self.execution_mode(),
                    target_app.clone(),
                    Some(match &target_app {
                        Some(app) => format!("Observing {app}"),
                        None => "Observing desktop".to_string(),
                    }),
                    None,
                    true,
                );
                provider
                    .snapshot(params)
                    .map(|mut result| {
                        screenshot::export_to_file(&mut result, request_id);
                        result
                    })
            }
            other => match action_method {
                Some(action) => {
                    let target_app = extract_app_param(&params);
                    self.hud_bridge.push_hud_status(
                        crate::computer_hud::HudActivityState::Driving,
                        self.execution_mode(),
                        target_app.clone(),
                        Some(match &target_app {
                            Some(app) => format!("{other} in {app}"),
                            None => format!("Running {other}"),
                        }),
                        None,
                        true,
                    );
                    self.hud_bridge.push_action_overlay(action, &params, false);
                    let provider_params = strip_policy_only_params(&params);
                    let res = provider.action(action, provider_params).map(|mut result| {
                        normalize_action_result(&mut result);
                        screenshot::export_to_file(&mut result, request_id);
                        result
                    });
                    if let Some((classification, consumed_confirm_id)) = policy_meta {
                        let verdict = if consumed_confirm_id.is_some() {
                            policy::PolicyVerdictKind::AllowedWithConfirmation
                        } else {
                            policy::PolicyVerdictKind::Allowed
                        };
                        let (verification_status, error_code) = match &res {
                            Ok(val) => (extract_verification_status(val), None),
                            Err(err) => ("error".to_string(), Some(err.code.clone())),
                        };
                        self.policy.record_journal(
                            other,
                            &params,
                            classification.risk,
                            verdict,
                            Some(classification.reason),
                            consumed_confirm_id,
                            started.elapsed().as_millis() as u64,
                            verification_status,
                            error_code,
                        );
                    }
                    if !self.killswitch.is_halted() && self.pending_confirmations().is_empty() {
                        self.hud_bridge.push_hud_status(
                            crate::computer_hud::HudActivityState::Idle,
                            self.execution_mode(),
                            target_app,
                            Some(if res.is_ok() {
                                format!("Completed {other}")
                            } else {
                                format!("{other} failed")
                            }),
                            None,
                            false,
                        );
                    }
                    res
                }
                None => Err(ComputerError::invalid(format!(
                    "unknown computer method '{other}'"
                ))),
            },
        };
        outcome
    }

    fn check_killswitch_for_action(
        &self,
        method: &str,
        params: &Value,
        started: Instant,
    ) -> Result<(), ComputerError> {
        if self.killswitch.is_aborted() {
            let status = self.killswitch.status();
            let reason = status
                .last_trigger
                .as_ref()
                .map(|t| t.reason.clone())
                .unwrap_or_else(|| "Emergency killswitch engaged".into());
            let class = policy::classify_action(method, params);
            self.policy.record_journal(
                method,
                params,
                class.risk,
                policy::PolicyVerdictKind::Aborted,
                Some(reason.clone()),
                None,
                started.elapsed().as_millis() as u64,
                "aborted",
                Some("killswitch_aborted".into()),
            );
            return Err(ComputerError::with_details(
                "killswitch_aborted",
                format!("Computer use aborted: {reason}"),
                serde_json::to_value(status).ok(),
            ));
        }
        if self.killswitch.is_paused() {
            let status = self.killswitch.status();
            let reason = status
                .last_trigger
                .as_ref()
                .map(|t| t.reason.clone())
                .unwrap_or_else(|| "Computer use is paused".into());
            let class = policy::classify_action(method, params);
            self.policy.record_journal(
                method,
                params,
                class.risk,
                policy::PolicyVerdictKind::Paused,
                Some(reason.clone()),
                None,
                started.elapsed().as_millis() as u64,
                "paused",
                Some("killswitch_paused".into()),
            );
            return Err(ComputerError::with_details(
                "killswitch_paused",
                format!("Computer use paused: {reason}"),
                serde_json::to_value(status).ok(),
            ));
        }
        Ok(())
    }

    fn status_payload(&self) -> Value {
        let pending = self.pending_confirmations();
        let annotation_count = self
            .annotations
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .len();
        json!({
            "mode": self.execution_mode(),
            "supportedModes": policy::ComputerExecutionMode::ALL,
            "killswitch": self.killswitch.status(),
            "pendingConfirmations": pending,
            "annotationCount": annotation_count,
        })
    }

    fn handle_mode(&self, params: Value) -> Result<Value, ComputerError> {
        if let Some(raw_mode) = params.get("mode").and_then(Value::as_str) {
            let parsed = policy::ComputerExecutionMode::parse(raw_mode).ok_or_else(|| {
                ComputerError::invalid(format!(
                    "Unsupported execution mode '{raw_mode}'; expected dryRun, guide, background, or drive."
                ))
            })?;
            self.set_execution_mode(parsed);
        } else if params.get("mode").is_some_and(|v| !v.is_null()) {
            return Err(ComputerError::invalid(
                "mode must be a string (dryRun, guide, background, or drive).",
            ));
        }
        Ok(self.status_payload())
    }

    fn handle_annotate(&self, params: Value, started: Instant) -> Result<Value, ComputerError> {
        let clear = params
            .get("clear")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let default_ttl_ms = params
            .get("ttlMs")
            .or_else(|| params.get("ttl_ms"))
            .and_then(Value::as_u64)
            .unwrap_or(5_000);
        let incoming = match params.get("annotations") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => {
                let mut normalized = Vec::with_capacity(items.len());
                for item in items {
                    let Some(obj) = item.as_object() else {
                        return Err(ComputerError::invalid(
                            "each annotation entry must be an object",
                        ));
                    };
                    let mut out = obj.clone();
                    if let Some(ttl) = out.remove("ttl_ms") {
                        out.entry("ttlMs".to_string()).or_insert(ttl);
                    }
                    out.entry("ttlMs".to_string())
                        .or_insert_with(|| json!(default_ttl_ms));
                    out.entry("kind".to_string())
                        .or_insert_with(|| json!("callout"));
                    normalized.push(Value::Object(out));
                }
                normalized
            }
            Some(_) => {
                return Err(ComputerError::invalid(
                    "annotations must be an array of annotation objects",
                ))
            }
        };

        let snapshot = {
            let mut store = self.annotations.lock().unwrap_or_else(|p| p.into_inner());
            if clear {
                store.clear();
            }
            store.extend(incoming);
            store.clone()
        };

        self.policy.record_journal(
            "annotate",
            &params,
            policy::ActionRiskClass::ReadOnly,
            policy::PolicyVerdictKind::Allowed,
            None,
            None,
            started.elapsed().as_millis() as u64,
            "annotated",
            None,
        );

        self.hud_bridge.push_hud_status(
            crate::computer_hud::HudActivityState::Watching,
            self.execution_mode(),
            extract_app_param(&params),
            Some(if clear && snapshot.is_empty() {
                "Cleared annotations".to_string()
            } else {
                format!("Showing {} annotation{}", snapshot.len(), if snapshot.len() == 1 { "" } else { "s" })
            }),
            None,
            true,
        );
        self.hud_bridge.push_annotations_overlay(clear, &snapshot);

        Ok(json!({
            "ok": true,
            "mode": self.execution_mode(),
            "cleared": clear,
            "count": snapshot.len(),
            "annotations": snapshot,
        }))
    }

    /// Start native frame streaming (macOS `SCStream`) when supported by the active provider.
    pub fn start_stream(&self, params: Value) -> Result<Value, ComputerError> {
        let mut guard = self.provider.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            *guard = self.start_provider()?;
            self.provider_active.store(guard.is_some(), Ordering::Release);
        }
        let Some(provider) = guard.as_mut() else {
            return Err(ComputerError::new("unsupported_capability", provider_unavailable_message()));
        };
        provider.start_stream(params)
    }

    /// Stop native frame streaming if a provider is active.
    pub fn stop_stream(&self) -> Result<Value, ComputerError> {
        let mut guard = self.provider.lock().unwrap_or_else(|p| p.into_inner());
        let Some(provider) = guard.as_mut() else {
            return Ok(json!({ "running": false }));
        };
        provider.stop_stream()
    }

    /// Fetch native stream and physical-takeover monitor status.
    pub fn stream_status(&self) -> Result<Value, ComputerError> {
        let mut guard = self.provider.lock().unwrap_or_else(|p| p.into_inner());
        let Some(provider) = guard.as_mut() else {
            return Ok(json!({ "running": false }));
        };
        provider.stream_status()
    }

    /// Poll the latest stream keyframe from the active provider (`SCStream` on macOS).
    /// Returns `Ok(None)` if the stream is running but no newer frame is ready yet,
    /// or `Err(unsupported_capability)` when the platform provider does not support streaming.
    pub fn latest_stream_frame(
        &self,
        after_seq: Option<u64>,
    ) -> Result<Option<stream::CapturedFrame>, ComputerError> {
        let mut guard = self.provider.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            *guard = self.start_provider()?;
            self.provider_active.store(guard.is_some(), Ordering::Release);
        }
        let Some(provider) = guard.as_mut() else {
            return Err(ComputerError::new("unsupported_capability", provider_unavailable_message()));
        };
        let mut params = serde_json::Map::new();
        params.insert("includeData".into(), json!(true));
        if let Some(seq) = after_seq {
            params.insert("afterSeq".into(), json!(seq));
        }
        let raw = provider.latest_frame(Value::Object(params))?;
        if raw.get("available").and_then(Value::as_bool) != Some(true) {
            return Ok(None);
        }
        let b64 = raw.get("data").and_then(Value::as_str).unwrap_or("");
        if b64.is_empty() {
            return Ok(None);
        }
        let jpeg_bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| ComputerError::accessibility(format!("decode stream frame base64: {e}")))?;
        let seq = raw
            .get("frameSeq")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| after_seq.unwrap_or(0).saturating_add(1));
        let timestamp_ms = raw
            .get("timestampMs")
            .and_then(Value::as_u64)
            .unwrap_or_else(crate::computer_overlay::now_epoch_ms);
        let width = raw.get("width").and_then(Value::as_u64).unwrap_or(0) as u32;
        let height = raw.get("height").and_then(Value::as_u64).unwrap_or(0) as u32;
        let window_id = raw.get("windowId").and_then(|v| {
            v.as_u64()
                .map(|n| n.to_string())
                .or_else(|| v.as_str().map(str::to_owned))
        });
        let app_name = raw.get("appName").and_then(Value::as_str).map(str::to_owned);
        Ok(Some(stream::CapturedFrame {
            seq,
            timestamp_ms,
            width,
            height,
            jpeg_bytes,
            window_id,
            app_name,
            ax_summary: None,
        }))
    }

    /// Best-effort sync of execution mode (and optional abort reset) to the native helper.
    pub fn set_provider_mode(
        &self,
        mode: policy::ComputerExecutionMode,
        reset_abort: bool,
    ) -> Result<Value, ComputerError> {
        let mut guard = self.provider.lock().unwrap_or_else(|p| p.into_inner());
        let Some(provider) = guard.as_mut() else {
            return Ok(json!({ "mode": mode.as_str(), "sessionActive": false }));
        };
        provider.set_mode(json!({
            "mode": mode.as_str(),
            "resetAbort": reset_abort,
        }))
    }

    pub fn shutdown(&self) {
        let mut guard = self.provider.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        self.provider_active.store(false, Ordering::Release);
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
        // Before every helper start, not only at launch: an old helper that
        // was granted again while the app runs loses the grant here. Provider
        // calls never run on the main thread.
        let takeover_ks = self.killswitch.clone();
        let provider = macos_native::MacosNativeProvider::new(resolve)
            .before_each_start(move || {
                permissions::legacy_cleanup(identifier.as_deref(), Some(&bundled));
            })
            .on_takeover(move |reason| {
                takeover_ks.trigger_user_takeover(reason);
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
    off_main(state, |computer| permissions::status(computer.helper().map_err(|e| e.to_string())?.as_ref()).map_err(|e| e.to_string())).await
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

/// Remove policy-only fields before forwarding parameters to a native helper.
fn strip_policy_only_params(params: &Value) -> Value {
    let Some(map) = params.as_object() else {
        return params.clone();
    };
    let mut cleaned = map.clone();
    for key in [
        "confirmId",
        "confirm_id",
        "approved",
        "bypassConfirm",
        "confirmVerdict",
        "elementLabel",
        "elementTitle",
        "elementRole",
        "elementDescription",
        "targetLabel",
        "windowTitle",
    ] {
        cleaned.remove(key);
    }
    Value::Object(cleaned)
}

fn extract_verification_status(result: &Value) -> String {
    let Some(verif) = result.get("action").and_then(|a| a.get("verification")) else {
        return "unreported".to_string();
    };
    let state = verif.get("state").and_then(Value::as_str).unwrap_or("unknown");
    match verif.get("reason").and_then(Value::as_str) {
        Some(reason) => format!("{state}:{reason}"),
        None => state.to_string(),
    }
}

/// Privileged UI command for the native HUD Confirm Pill to approve once or deny
/// a pending destructive confirmation. Never exposed via MCP.
#[tauri::command]
pub fn computer_resolve_confirmation(
    state: tauri::State<'_, crate::AppState>,
    confirm_id: String,
    approved: bool,
) -> Result<policy::ConfirmVerdict, String> {
    state
        .computer
        .resolve_confirmation_from_privileged_ui(&confirm_id, approved)
        .map_err(|e| e.to_string())
}

/// Privileged UI command to switch Live Dive execution mode from the Dive Bar HUD.
#[tauri::command]
pub fn computer_set_execution_mode(
    state: tauri::State<'_, crate::AppState>,
    mode: policy::ComputerExecutionMode,
) -> Result<Value, String> {
    state.computer.set_execution_mode(mode);
    Ok(state.computer.status_payload())
}

/// Privileged UI command to engage the lock-free emergency killswitch immediately.
#[tauri::command]
pub fn computer_killswitch_abort(
    state: tauri::State<'_, crate::AppState>,
    reason: Option<String>,
) -> Result<killswitch::KillswitchStatus, String> {
    state
        .computer
        .abort(reason.unwrap_or_else(|| "Stopped from HUD".into()));
    Ok(state.computer.killswitch().status())
}

/// Privileged UI command to reset/re-arm the killswitch after abort or user takeover.
#[tauri::command]
pub fn computer_killswitch_reset(
    state: tauri::State<'_, crate::AppState>,
) -> Result<killswitch::KillswitchStatus, String> {
    state.computer.reset_killswitch();
    Ok(state.computer.killswitch().status())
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
    fn helper_candidates_prefer_the_environment_override_then_resources() {
        let resources = Path::new("/tmp/Resources");
        let candidates = helper_app_candidates(Some(resources));
        assert!(candidates.contains(&resources.join(HELPER_APP_NAME)));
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

    struct StubProvider {
        calls: Arc<Mutex<Vec<(String, Value)>>>,
        block_on_click: Option<(Arc<std::sync::Barrier>, Arc<std::sync::Barrier>)>,
    }

    impl StubProvider {
        fn recording() -> (Self, Arc<Mutex<Vec<(String, Value)>>>) {
            let calls = Arc::new(Mutex::new(Vec::new()));
            (
                Self {
                    calls: calls.clone(),
                    block_on_click: None,
                },
                calls,
            )
        }
    }

    impl ComputerProvider for StubProvider {
        fn capabilities(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "supports": { "safety": {} } }))
        }
        fn list_apps(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "apps": [{ "name": "Finder" }] }))
        }
        fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
            Ok(json!({ "windows": [] }))
        }
        fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
            Ok(json!({ "app": { "name": "Finder" }, "elements": [] }))
        }
        fn action(&mut self, method: ActionMethod, params: Value) -> Result<Value, ComputerError> {
            if let Some((enter, release)) = &self.block_on_click {
                enter.wait();
                release.wait();
            }
            self.calls.lock().unwrap().push((method.wire().into(), params));
            Ok(json!({
                "action": { "path": "accessibility", "verification": { "state": "verified" } }
            }))
        }
        fn shutdown(&mut self) {}
    }

    #[test]
    fn service_enforces_modes_destructive_confirm_gate_and_lock_free_killswitch() {
        let dir = tempfile::tempdir().unwrap();
        let (provider, calls) = StubProvider::recording();
        let service = ComputerService::with_test_provider(Box::new(provider), dir.path().to_path_buf());

        // 1. DryRun returns preview without invoking provider.
        service.call("mode", json!({ "mode": "dryRun" }), "r1").unwrap();
        let preview = service
            .call("click", json!({ "app": "Safari", "elementIndex": 1 }), "r2")
            .unwrap();
        assert_eq!(preview["dryRun"], true);
        assert_eq!(preview["wouldExecute"], false);
        assert!(calls.lock().unwrap().is_empty());

        // 2. Guide mode blocks input actions, allows annotate.
        service.call("mode", json!({ "mode": "guide" }), "r3").unwrap();
        let err = service
            .call("click", json!({ "app": "Safari", "elementIndex": 1 }), "r4")
            .unwrap_err();
        assert_eq!(err.code, "guide_mode_no_input");
        let ann = service
            .call(
                "annotate",
                json!({ "annotations": [{ "kind": "callout", "x": 10, "y": 20, "text": "Click here" }], "clear": true }),
                "r5",
            )
            .unwrap();
        assert_eq!(ann["count"], 1);

        // 3. Background mode allows AX elementIndex click, rejects coordinate click.
        service.call("mode", json!({ "mode": "background" }), "r6").unwrap();
        let bg_err = service
            .call("click", json!({ "app": "Safari", "x": 40, "y": 50 }), "r7")
            .unwrap_err();
        assert_eq!(bg_err.code, "background_mode_violation");
        service
            .call("click", json!({ "app": "Safari", "elementIndex": 2 }), "r8")
            .unwrap();
        assert_eq!(calls.lock().unwrap().len(), 1);

        // 4. Drive mode pauses destructive action with confirmation_required + confirm_id.
        service.call("mode", json!({ "mode": "drive" }), "r9").unwrap();
        let destructive = json!({ "app": "Finder", "elementIndex": 3, "elementLabel": "Empty Trash" });
        let confirm_err = service.call("click", destructive.clone(), "r10").unwrap_err();
        assert_eq!(confirm_err.code, "confirmation_required");
        let confirm_id = confirm_err.details.as_ref().unwrap()["confirmId"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(confirm_err.message.contains(&confirm_id));

        // Direct privileged UI approval allows the exact action ONCE.
        let verdict = service
            .resolve_confirmation_from_privileged_ui(&confirm_id, true)
            .unwrap();
        assert_eq!(verdict, policy::ConfirmVerdict::ApprovedOnce);
        let mut approved_params = destructive.clone();
        approved_params["confirmId"] = json!(confirm_id);
        service.call("click", approved_params.clone(), "r11").unwrap();
        assert_eq!(calls.lock().unwrap().len(), 2);

        // Replaying the same confirmId fails closed.
        let replay = service.call("click", approved_params, "r12").unwrap_err();
        assert_eq!(replay.code, "confirmation_required");

        // 5. Killswitch blocks actions immediately and cancels pending confirmations.
        service.trigger_user_takeover("Mouse moved 30pt");
        assert!(service.pending_confirmations().is_empty());
        let aborted = service
            .call("click", json!({ "app": "Safari", "elementIndex": 1 }), "r13")
            .unwrap_err();
        assert_eq!(aborted.code, "killswitch_aborted");
        service.reset_killswitch();
        service
            .call("click", json!({ "app": "Safari", "elementIndex": 1 }), "r14")
            .unwrap();
        assert_eq!(calls.lock().unwrap().len(), 3);
    }

    #[test]
    fn abort_never_blocks_on_in_flight_provider_mutex() {
        let dir = tempfile::tempdir().unwrap();
        let enter = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        let provider = StubProvider {
            calls: Arc::new(Mutex::new(Vec::new())),
            block_on_click: Some((enter.clone(), release.clone())),
        };
        let service = Arc::new(ComputerService::with_test_provider(
            Box::new(provider),
            dir.path().to_path_buf(),
        ));

        let svc_bg = service.clone();
        let bg = std::thread::spawn(move || {
            svc_bg.call("click", json!({ "app": "Safari", "elementIndex": 1 }), "in-flight")
        });

        // Wait until the background thread holds the provider mutex inside provider.action().
        enter.wait();

        // Aborting AND rejecting a concurrent action must complete in <15ms without waiting!
        let started = Instant::now();
        service.abort("Emergency Esc+Esc");
        let rejected = service
            .call("click", json!({ "app": "Safari", "elementIndex": 2 }), "concurrent")
            .unwrap_err();
        let elapsed = started.elapsed();

        assert_eq!(rejected.code, "killswitch_aborted");
        assert!(elapsed < Duration::from_millis(15), "abort + lock-free check took {elapsed:?}");

        release.wait();
        let _ = bg.join().unwrap();
    }
}
