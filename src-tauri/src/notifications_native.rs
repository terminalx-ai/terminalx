//! Native desktop notifications, click-to-focus routing, and OS hardening (PRO-607).
//!
//! Portions adapted from MIT-licensed reference designs:
//! - macOS `UNUserNotificationCenterDelegate` integration adapted from MonoCode (MIT).
//! - macOS Focus/Do Not Disturb `Assertions.json` inspection and Linux D-Bus 2s
//!   timeout guard adapted from Orca (MIT).
//!
//! Pure data structures, payload encoding, DND parsing, deep-link URL builders,
//! and timeout guards are always compiled (including headless `terminalx-serve`
//! builds with `--no-default-features`). Platform OS calls are strictly gated
//! behind `#[cfg(feature = "desktop")]` and `#[cfg(target_os = ...)]`.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

/// Event emitted to frontend windows when the user clicks a native OS notification.
pub const CLICK_EVENT: &str = "notification_clicked";

/// Hard upper bound for blocking Linux freedesktop D-Bus notification calls so a
/// hung or unresponsive notification daemon never stalls an app thread.
pub const LINUX_DBUS_TIMEOUT: Duration = Duration::from_secs(2);

/// Structured focus target carried inside native OS notifications so clicking
/// a banner activates the app and jumps directly to the originating session/tab/pane.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationFocusTarget {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
}

/// Request payload accepted by `show_native_notification`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationRequest {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    pub body: String,
    #[serde(default)]
    pub silent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<NotificationFocusTarget>,
}

/// Effective OS notification permission state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotificationPermissionStatus {
    Granted,
    Denied,
    Ask,
    Unknown,
}

impl NotificationPermissionStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Granted => "granted",
            Self::Denied => "denied",
            Self::Ask => "ask",
            Self::Unknown => "unknown",
        }
    }
}

/// Combined OS notification diagnostics exposed to Settings -> Notifications.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationOsStatus {
    pub permission: NotificationPermissionStatus,
    pub do_not_disturb: bool,
    pub settings_deep_link_supported: bool,
}

/// Logical target OS for pure URL/command construction and unit testing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetOs {
    Macos,
    Windows,
    Linux,
    Other,
}

impl TargetOs {
    pub const fn current() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self::Macos
        }
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(target_os = "linux")]
        {
            Self::Linux
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
        {
            Self::Other
        }
    }
}

const IDENTIFIER_PREFIX: &str = "terminalx:v1:";
const IDENTIFIER_NO_TARGET: &str = "none";

/// Encodes an optional focus target and unique timestamp into a `UNNotificationRequest`
/// identifier. Each notification carries a fresh timestamp so consecutive alerts for
/// the same session are not silently collapsed while the app is frontmost.
pub fn encode_request_identifier(
    target: Option<&NotificationFocusTarget>,
    timestamp_nanos: u128,
) -> String {
    let encoded = target
        .and_then(|value| serde_json::to_vec(value).ok())
        .map(|bytes| URL_SAFE_NO_PAD.encode(bytes))
        .unwrap_or_else(|| IDENTIFIER_NO_TARGET.to_string());
    format!("{IDENTIFIER_PREFIX}{encoded}/{timestamp_nanos}")
}

/// Decodes a `NotificationFocusTarget` from an encoded request identifier.
pub fn decode_request_identifier(identifier: &str) -> Option<NotificationFocusTarget> {
    let rest = identifier.strip_prefix(IDENTIFIER_PREFIX)?;
    let encoded = rest.split('/').next()?;
    if encoded.is_empty() || encoded == IDENTIFIER_NO_TARGET {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(encoded).ok()?;
    let target: NotificationFocusTarget = serde_json::from_slice(&bytes).ok()?;
    if target.session_id.is_empty() {
        return None;
    }
    Some(target)
}

/// Returns `true` when an encoded notification identifier belongs to `session_id`.
pub fn identifier_matches_session(identifier: &str, session_id: &str) -> bool {
    decode_request_identifier(identifier)
        .is_some_and(|target| target.session_id == session_id)
}

#[allow(dead_code)]
fn current_timestamp_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// Parses macOS `~/Library/DoNotDisturb/DB/Assertions.json` to detect whether any
/// Focus / Do Not Disturb assertion is currently active.
///
/// Fails open (`false`) on missing fields or malformed JSON so an unreadable
/// or changed system store never permanently mutes user notifications.
pub fn parse_macos_dnd_assertions(raw: &str) -> bool {
    let Ok(root) = serde_json::from_str::<serde_json::Value>(raw) else {
        return false;
    };
    let Some(entries) = root.get("data").and_then(serde_json::Value::as_array) else {
        return false;
    };
    entries.iter().any(|entry| {
        entry
            .get("storeAssertionRecords")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|records| !records.is_empty())
    })
}

/// Default location of the macOS Focus assertion store.
pub fn default_macos_dnd_assertions_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join("Library").join("DoNotDisturb").join("DB").join("Assertions.json"))
}

/// Reads an `Assertions.json` file gracefully, returning `false` on any IO or parse failure.
pub fn read_macos_dnd_assertions_file(path: &Path) -> bool {
    std::fs::read_to_string(path)
        .map(|raw| parse_macos_dnd_assertions(&raw))
        .unwrap_or(false)
}

/// Detects whether macOS Focus / Do Not Disturb is currently active.
/// Always returns `false` on non-macOS platforms or when the file cannot be read.
pub fn is_macos_do_not_disturb() -> bool {
    #[cfg(target_os = "macos")]
    {
        default_macos_dnd_assertions_path()
            .is_some_and(|path| read_macos_dnd_assertions_file(&path))
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

fn encode_query_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Builds the OS notification settings deep-link URL for `os`.
///
/// - macOS: `x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=<bundle_id>`
/// - Windows: `ms-settings:notifications`
/// - Linux: `None` (uses desktop-environment settings binaries via XDG)
pub fn notification_settings_url(os: TargetOs, bundle_id: Option<&str>) -> Option<String> {
    match os {
        TargetOs::Macos => {
            let base = "x-apple.systempreferences:com.apple.Notifications-Settings.extension";
            let trimmed = bundle_id.map(str::trim).filter(|id| !id.is_empty());
            Some(match trimmed {
                Some(id) => format!("{base}?id={}", encode_query_component(id)),
                None => base.to_string(),
            })
        }
        TargetOs::Windows => Some("ms-settings:notifications".to_string()),
        TargetOs::Linux | TargetOs::Other => None,
    }
}

/// Ordered candidate desktop settings launchers on Linux (GNOME, KDE, XFCE, XDG fallback).
pub fn linux_settings_candidates() -> &'static [(&'static str, &'static [&'static str])] {
    &[
        ("gnome-control-center", &["notifications"]),
        ("systemsettings", &["kcm_notifications"]),
        ("systemsettings5", &["kcm_notifications"]),
        ("xfce4-settings-manager", &[]),
    ]
}

/// Whether this platform has a known 1-click OS Notification Settings launcher.
pub fn settings_deep_link_supported(os: TargetOs) -> bool {
    match os {
        TargetOs::Macos | TargetOs::Windows => true,
        TargetOs::Linux => linux_settings_candidates()
            .iter()
            .any(|(bin, _)| which::which(bin).is_ok()),
        TargetOs::Other => false,
    }
}

/// Escapes freedesktop markup characters (`&`, `<`, `>`) for Linux notification bodies.
pub fn escape_linux_markup(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Runs a blocking notification operation on an isolated worker thread and enforces
/// a strict upper bound so a hung notification daemon (e.g. Linux D-Bus) never
/// blocks the caller thread.
pub fn run_with_timeout<T: Send + 'static>(
    timeout: Duration,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("notification-dispatch".into())
        .spawn(move || {
            let _ = tx.send(work());
        })
        .map_err(|err| format!("failed to spawn notification worker: {err}"))?;
    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            Err(format!("notification D-Bus dispatch timed out after {}ms", timeout.as_millis()))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("notification worker terminated unexpectedly".into())
        }
    }
}

/// Collects the combined OS notification permission, DND state, and deep-link support.
pub fn os_status() -> NotificationOsStatus {
    let permission = current_permission_status();
    NotificationOsStatus {
        permission,
        do_not_disturb: is_macos_do_not_disturb(),
        settings_deep_link_supported: settings_deep_link_supported(TargetOs::current()),
    }
}

/// Queries the effective OS permission status (blocking up to 2s on macOS).
pub fn current_permission_status() -> NotificationPermissionStatus {
    #[cfg(all(target_os = "macos", feature = "desktop"))]
    {
        macos::permission_blocking()
    }
    #[cfg(not(all(target_os = "macos", feature = "desktop")))]
    {
        NotificationPermissionStatus::Unknown
    }
}

/// Opens the OS Notification Settings pane for TerminalX.
#[cfg(feature = "desktop")]
pub fn open_notification_settings(bundle_id: Option<&str>) -> Result<(), String> {
    match TargetOs::current() {
        TargetOs::Macos => {
            let url = notification_settings_url(TargetOs::Macos, bundle_id)
                .ok_or_else(|| "missing macOS notification settings URL".to_string())?;
            std::process::Command::new("open")
                .arg(url)
                .spawn()
                .map(|_| ())
                .map_err(|err| err.to_string())
        }
        #[cfg(windows)]
        TargetOs::Windows => {
            let url = notification_settings_url(TargetOs::Windows, bundle_id)
                .ok_or_else(|| "missing Windows notification settings URL".to_string())?;
            // System32's cmd.exe, never one from PATH or the current folder, and no console window.
            let mut cmd = std::process::Command::new(crate::binpath::system_tool("cmd").ok_or_else(|| "cmd.exe is missing from System32".to_string())?);
            cmd.args(["/C", "start", "", &url]);
            crate::process_safety::configure_child(&mut cmd);
            cmd.spawn().map(|_| ()).map_err(|err| err.to_string())
        }
        #[cfg(not(windows))]
        TargetOs::Windows => unreachable!("TargetOs::current cannot return Windows on this platform"),
        TargetOs::Linux => {
            for (bin, args) in linux_settings_candidates() {
                if which::which(bin).is_ok() {
                    return std::process::Command::new(bin)
                        .args(*args)
                        .spawn()
                        .map(|_| ())
                        .map_err(|err| err.to_string());
                }
            }
            Err("No supported Linux desktop notification settings app found (tried GNOME, KDE, XFCE).".into())
        }
        TargetOs::Other => Err("Opening OS notification settings is not supported on this platform.".into()),
    }
}

#[cfg(feature = "desktop")]
fn handle_click(app: &tauri::AppHandle, target: NotificationFocusTarget) {
    use tauri::Emitter;
    #[cfg(target_os = "macos")]
    macos::activate_app();
    crate::account::focus_main_window(app);
    let _ = app.emit(CLICK_EVENT, target);
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
pub use macos::install_delegate;

/// Dispatches a native OS notification carrying `request.target` for click-to-focus.
///
/// Returns `Ok(true)` if the native backend delivered the notification, or
/// `Ok(false)` when running in a non-bundled dev binary / unsupported target so
/// the caller can fall back to `tauri-plugin-notification`.
#[cfg(feature = "desktop")]
pub async fn show_native(
    app: &tauri::AppHandle,
    request: NativeNotificationRequest,
) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        macos::show(app, request).await
    }
    #[cfg(target_os = "linux")]
    {
        linux::show(app, request).await
    }
    #[cfg(target_os = "windows")]
    {
        windows::show(app, request).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = (app, request);
        Ok(false)
    }
}

/// The Windows app identity a toast is sent under. An installed app has one
/// (its bundle identifier); a binary run from a source tree's `target\debug` or
/// `target\release` has none registered, so Windows' generic identity is used
/// there (`None`), as the notification plugin does.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn windows_toast_app_id(exe_dir: &Path, identifier: &str) -> Option<String> {
    let path = exe_dir.to_string_lossy();
    let mut parts = path.rsplit(['\\', '/']).filter(|part| !part.is_empty());
    let leaf = parts.next().unwrap_or_default();
    let parent = parts.next().unwrap_or_default();
    let dev_build = parent.eq_ignore_ascii_case("target")
        && (leaf.eq_ignore_ascii_case("debug") || leaf.eq_ignore_ascii_case("release"));
    (!dev_build).then(|| identifier.to_string())
}

/// What a Windows toast shows: the title, then the subtitle (when there is one)
/// and the body as its text lines, with the default sound unless silent.
#[derive(Debug, PartialEq, Eq)]
struct WindowsToastContent<'a> {
    title: &'a str,
    lines: Vec<&'a str>,
    sound: bool,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn windows_toast_content(request: &NativeNotificationRequest) -> WindowsToastContent<'_> {
    let subtitle = request.subtitle.as_deref().filter(|s| !s.is_empty());
    WindowsToastContent {
        title: &request.title,
        lines: subtitle.into_iter().chain(std::iter::once(request.body.as_str())).collect(),
        sound: !request.silent,
    }
}

#[cfg(all(target_os = "windows", feature = "desktop"))]
mod windows {
    use tauri::AppHandle;
    use tauri_winrt_notification::{Sound, Toast};

    use super::{handle_click, windows_toast_app_id, windows_toast_content, NativeNotificationRequest};

    /// Shows a toast whose click brings the app forward and opens the session it
    /// is about. The click handler runs in this process, so it covers clicks on
    /// the banner while the app runs; a click from the notification centre may
    /// instead relaunch the app through its registered identity.
    pub(super) async fn show(
        app: &AppHandle,
        request: NativeNotificationRequest,
    ) -> Result<bool, String> {
        let app = app.clone();
        let identifier = app.config().identifier.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let app_id = tauri::utils::platform::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|dir| windows_toast_app_id(dir, &identifier)))
                .flatten()
                .unwrap_or_else(|| Toast::POWERSHELL_APP_ID.to_string());
            let content = windows_toast_content(&request);
            let mut toast = Toast::new(&app_id).title(content.title);
            toast = match content.lines.as_slice() {
                [first, second, ..] => toast.text1(first).text2(second),
                [only] => toast.text1(only),
                [] => toast,
            };
            toast = toast.sound(if content.sound { Some(Sound::Default) } else { None });
            let target = request.target.clone();
            let click_app = app.clone();
            toast = toast.on_activated(move |_action| {
                match target.clone() {
                    Some(target) => handle_click(&click_app, target),
                    None => crate::account::focus_main_window(&click_app),
                }
                Ok(())
            });
            toast.show().map_err(|err| format!("{err:?}"))?;
            Ok(true)
        })
        .await
        .map_err(|err| err.to_string())?
    }
}

/// Dismisses any delivered native OS notifications belonging to `session_id`.
#[cfg(feature = "desktop")]
pub fn dismiss_session_notifications(session_id: &str) {
    #[cfg(target_os = "macos")]
    macos::dismiss_session(session_id);
    #[cfg(not(target_os = "macos"))]
    let _ = session_id;
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
mod macos {
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::sync::mpsc;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, AnyThread, DefinedClass, MainThreadMarker};
    use objc2_app_kit::NSApplication;
    use objc2_foundation::{NSArray, NSBundle, NSError, NSSet, NSString};
    use objc2_user_notifications::{
        UNAlertStyle, UNMutableNotificationContent, UNNotification, UNNotificationAction,
        UNNotificationActionOptions, UNNotificationCategory, UNNotificationCategoryOptions,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
        UNNotificationSetting, UNNotificationSettings, UNNotificationSound,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use tauri::AppHandle;

    use super::{
        current_timestamp_nanos, decode_request_identifier, encode_request_identifier,
        identifier_matches_session, NativeNotificationRequest, NotificationPermissionStatus,
    };

    const CATEGORY: &str = "terminalx.session";
    const SHOW_ACTION: &str = "terminalx.session.show";
    const PERMISSION_TIMEOUT: Duration = Duration::from_secs(2);
    const DISPATCH_TIMEOUT: Duration = Duration::from_secs(5);

    /// `UNUserNotificationCenter` raises an Objective-C exception when called
    /// from a bare binary (such as `cargo test` or `target/debug/raccoon`).
    pub(super) fn is_app_bundle() -> bool {
        let bundle = NSBundle::mainBundle();
        bundle.bundleIdentifier().is_some()
            && bundle.bundlePath().to_string().ends_with(".app")
    }

    /// Maps macOS authorization + alertSetting + alertStyle onto our status enum.
    ///
    /// Authorization alone does not guarantee a visible banner on macOS: users
    /// can leave alerts authorized while setting alert style to None or disabling
    /// alerts in System Settings.
    pub(super) fn map_permission(
        authorization: objc2_user_notifications::UNAuthorizationStatus,
        alert_setting: UNNotificationSetting,
        alert_style: UNAlertStyle,
    ) -> NotificationPermissionStatus {
        use objc2_user_notifications::UNAuthorizationStatus;
        match authorization {
            UNAuthorizationStatus::NotDetermined => NotificationPermissionStatus::Ask,
            UNAuthorizationStatus::Denied => NotificationPermissionStatus::Denied,
            _ if alert_setting == UNNotificationSetting::Disabled
                || alert_style == UNAlertStyle::None =>
            {
                NotificationPermissionStatus::Denied
            }
            _ => NotificationPermissionStatus::Granted,
        }
    }

    fn query_permission() -> Option<mpsc::Receiver<NotificationPermissionStatus>> {
        if !is_app_bundle() {
            return None;
        }
        let (tx, rx) = mpsc::channel();
        let handler = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            // SAFETY: UNUserNotificationCenter passes a valid settings reference for the callback duration.
            let settings = unsafe { settings.as_ref() };
            let status = map_permission(
                settings.authorizationStatus(),
                settings.alertSetting(),
                settings.alertStyle(),
            );
            let _ = tx.send(status);
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getNotificationSettingsWithCompletionHandler(&handler);
        Some(rx)
    }

    pub(super) fn permission_blocking() -> NotificationPermissionStatus {
        let Some(rx) = query_permission() else {
            return NotificationPermissionStatus::Unknown;
        };
        rx.recv_timeout(PERMISSION_TIMEOUT)
            .unwrap_or(NotificationPermissionStatus::Unknown)
    }

    pub(super) fn activate_app() {
        if let Some(mtm) = MainThreadMarker::new() {
            let app = NSApplication::sharedApplication(mtm);
            #[allow(deprecated)]
            app.activateIgnoringOtherApps(true);
        }
    }

    async fn wait<T: Send + 'static>(
        rx: mpsc::Receiver<T>,
        timeout: Duration,
    ) -> Option<T> {
        tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(timeout).ok())
            .await
            .ok()
            .flatten()
    }

    fn start_show(request: &NativeNotificationRequest) -> mpsc::Receiver<Result<(), String>> {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&request.title));
        if let Some(subtitle) = request.subtitle.as_deref().filter(|s| !s.is_empty()) {
            content.setSubtitle(&NSString::from_str(subtitle));
        }
        content.setBody(&NSString::from_str(&request.body));
        content.setCategoryIdentifier(&NSString::from_str(CATEGORY));
        if !request.silent {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        let id = encode_request_identifier(request.target.as_ref(), current_timestamp_nanos());
        let identifier = NSString::from_str(&id);
        let un_request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &identifier,
            &content,
            None,
        );
        let (tx, rx) = mpsc::channel();
        let handler = RcBlock::new(move |error: *mut NSError| {
            let result = match NonNull::new(error) {
                Some(err) => Err(format!("notification rejected: {}", unsafe { err.as_ref() })),
                None => Ok(()),
            };
            let _ = tx.send(result);
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&un_request, Some(&handler));
        rx
    }

    pub(super) async fn show(
        _app: &AppHandle,
        request: NativeNotificationRequest,
    ) -> Result<bool, String> {
        if !is_app_bundle() {
            return Ok(false);
        }
        let Some(perm_rx) = query_permission() else {
            return Ok(false);
        };
        if wait(perm_rx, DISPATCH_TIMEOUT).await != Some(NotificationPermissionStatus::Granted) {
            return Err("notifications are not authorized".into());
        }
        let rx = start_show(&request);
        match wait(rx, DISPATCH_TIMEOUT).await {
            Some(Ok(())) => Ok(true),
            Some(Err(err)) => Err(err),
            None => Err("notification dispatch timed out".into()),
        }
    }

    /// Removes delivered banners in macOS Notification Center belonging to `session_id`.
    pub(super) fn dismiss_session(session_id: &str) {
        if !is_app_bundle() || session_id.is_empty() {
            return;
        }
        let session_id = session_id.to_string();
        let handler = RcBlock::new(move |notifications: NonNull<NSArray<UNNotification>>| {
            // SAFETY: UNUserNotificationCenter supplies a valid array for the callback duration.
            let delivered = unsafe { notifications.as_ref() };
            let mut matching: Vec<Retained<NSString>> = Vec::new();
            for notification in delivered.iter() {
                let id = notification.request().identifier();
                if identifier_matches_session(&id.to_string(), &session_id) {
                    matching.push(id);
                }
            }
            if !matching.is_empty() {
                let ids = NSArray::from_retained_slice(&matching);
                UNUserNotificationCenter::currentNotificationCenter()
                    .removeDeliveredNotificationsWithIdentifiers(&ids);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getDeliveredNotificationsWithCompletionHandler(&handler);
    }

    struct DelegateIvars {
        app: AppHandle,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "TerminalXNotificationDelegate"]
        #[ivars = DelegateIvars]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            /// Allow banners while the app is frontmost (e.g. a different window or tab).
            /// When `silent: true` was set on the request, `content.sound` is nil so macOS
            /// plays no duplicate system sound even with `Sound` in presentation options.
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                completion: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                completion.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion: &block2::DynBlock<dyn Fn()>,
            ) {
                let identifier = response.notification().request().identifier().to_string();
                if let Some(target) = decode_request_identifier(&identifier) {
                    super::handle_click(&self.ivars().app, target);
                } else {
                    activate_app();
                    crate::account::focus_main_window(&self.ivars().app);
                }
                completion.call(());
            }
        }
    );

    thread_local! {
        static DELEGATE: RefCell<Option<Retained<Delegate>>> = const { RefCell::new(None) };
    }

    /// Registers TerminalX's `UNUserNotificationCenterDelegate` on the main thread.
    /// No-ops safely when invoked from a non-bundled dev/test binary.
    pub fn install_delegate(app: &AppHandle) {
        if MainThreadMarker::new().is_none() || !is_app_bundle() {
            return;
        }
        let delegate = Delegate::alloc().set_ivars(DelegateIvars { app: app.clone() });
        // SAFETY: NSObject's `init` takes no arguments and returns Self.
        let delegate: Retained<Delegate> = unsafe { objc2::msg_send![super(delegate), init] };
        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        DELEGATE.with(|slot| *slot.borrow_mut() = Some(delegate));

        let show = UNNotificationAction::actionWithIdentifier_title_options(
            &NSString::from_str(SHOW_ACTION),
            &NSString::from_str("Show"),
            UNNotificationActionOptions::Foreground,
        );
        let category =
            UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
                &NSString::from_str(CATEGORY),
                &NSArray::from_retained_slice(&[show]),
                &NSArray::new(),
                UNNotificationCategoryOptions::empty(),
            );
        center.setNotificationCategories(&NSSet::from_retained_slice(&[category]));
    }

    #[cfg(test)]
    mod macos_tests {
        use objc2::runtime::AnyProtocol;
        use objc2::{sel, ClassType};
        use objc2_user_notifications::{UNAlertStyle, UNAuthorizationStatus, UNNotificationSetting};

        use super::*;

        #[test]
        fn permission_requires_visible_alert_setting_and_style() {
            assert_eq!(
                map_permission(
                    UNAuthorizationStatus::NotDetermined,
                    UNNotificationSetting::NotSupported,
                    UNAlertStyle::None,
                ),
                NotificationPermissionStatus::Ask
            );
            assert_eq!(
                map_permission(
                    UNAuthorizationStatus::Denied,
                    UNNotificationSetting::Enabled,
                    UNAlertStyle::Banner,
                ),
                NotificationPermissionStatus::Denied
            );
            assert_eq!(
                map_permission(
                    UNAuthorizationStatus::Authorized,
                    UNNotificationSetting::Disabled,
                    UNAlertStyle::Banner,
                ),
                NotificationPermissionStatus::Denied
            );
            assert_eq!(
                map_permission(
                    UNAuthorizationStatus::Authorized,
                    UNNotificationSetting::Enabled,
                    UNAlertStyle::None,
                ),
                NotificationPermissionStatus::Denied
            );
            assert_eq!(
                map_permission(
                    UNAuthorizationStatus::Authorized,
                    UNNotificationSetting::Enabled,
                    UNAlertStyle::Banner,
                ),
                NotificationPermissionStatus::Granted
            );
            assert_eq!(
                map_permission(
                    UNAuthorizationStatus::Authorized,
                    UNNotificationSetting::Enabled,
                    UNAlertStyle::Alert,
                ),
                NotificationPermissionStatus::Granted
            );
        }

        #[test]
        fn delegate_conforms_to_user_notification_center_delegate() {
            let cls = Delegate::class();
            let proto =
                AnyProtocol::get(c"UNUserNotificationCenterDelegate").expect("protocol loaded");
            assert!(cls.conforms_to(proto));
            assert!(cls.responds_to(sel!(
                userNotificationCenter:willPresentNotification:withCompletionHandler:
            )));
            assert!(cls.responds_to(sel!(
                userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:
            )));
        }
    }
}

#[cfg(all(target_os = "linux", feature = "desktop"))]
mod linux {
    use tauri::AppHandle;

    use super::{
        escape_linux_markup, handle_click, run_with_timeout, NativeNotificationRequest,
        LINUX_DBUS_TIMEOUT,
    };

    pub(super) async fn show(
        app: &AppHandle,
        request: NativeNotificationRequest,
    ) -> Result<bool, String> {
        let app = app.clone();
        let summary = match request.subtitle.as_deref().filter(|s| !s.is_empty()) {
            Some(sub) => format!("{}: {sub}", request.title),
            None => request.title.clone(),
        };
        let body = escape_linux_markup(&request.body);
        let silent = request.silent;
        let target = request.target.clone();

        tauri::async_runtime::spawn_blocking(move || {
            let handle = run_with_timeout(LINUX_DBUS_TIMEOUT, move || {
                let mut notification = notify_rust::Notification::new();
                notification
                    .appname("TerminalX")
                    .summary(&summary)
                    .body(&body)
                    .action("default", "Show");
                if !silent {
                    notification.sound_name("message-new-instant");
                }
                notification.show().map_err(|err| err.to_string())
            })?;

            if let Some(target) = target {
                std::thread::spawn(move || {
                    handle.wait_for_action(|action| {
                        if action == "default" {
                            handle_click(&app, target.clone());
                        }
                    });
                });
            }
            Ok(true)
        })
        .await
        .map_err(|err| err.to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_toast_lays_out_title_subtitle_body_and_sound() {
        let mut req = NativeNotificationRequest {
            title: "Claude finished".into(),
            subtitle: Some("repo-main".into()),
            body: "Ready for review.".into(),
            silent: false,
            target: None,
        };
        assert_eq!(
            windows_toast_content(&req),
            WindowsToastContent { title: "Claude finished", lines: vec!["repo-main", "Ready for review."], sound: true },
        );
        // No subtitle, or an empty one, leaves the body as the only line.
        for subtitle in [None, Some(String::new())] {
            req.subtitle = subtitle;
            req.silent = true;
            assert_eq!(
                windows_toast_content(&req),
                WindowsToastContent { title: "Claude finished", lines: vec!["Ready for review."], sound: false },
            );
        }
    }

    #[test]
    fn windows_toast_uses_the_app_identity_only_for_an_installed_binary() {
        let id = "ai.terminalx.app";
        // A build run from the source tree has no registered app identity.
        assert_eq!(windows_toast_app_id(Path::new(r"C:\src\terminalx\src-tauri\target\debug"), id), None);
        assert_eq!(windows_toast_app_id(Path::new(r"C:\src\terminalx\target\release"), id), None);
        assert_eq!(windows_toast_app_id(Path::new("/src/terminalx/target/debug"), id), None);
        // An installed app speaks as itself.
        assert_eq!(windows_toast_app_id(Path::new(r"C:\Program Files\TerminalX"), id), Some(id.to_string()));
        assert_eq!(windows_toast_app_id(Path::new(r"C:\Apps\debug"), id), Some(id.to_string()));
    }

    #[test]
    fn dnd_assertions_parser_detects_active_focus() {
        let active = r#"{
            "data": [
                {
                    "storeAssertionRecords": [
                        { "assertionDetails": { "assertionDetailsModeIdentifier": "com.apple.donotdisturb.mode.default" } }
                    ]
                }
            ]
        }"#;
        assert!(parse_macos_dnd_assertions(active));
    }

    #[test]
    fn dnd_assertions_parser_fails_open_when_empty_or_invalid() {
        assert!(!parse_macos_dnd_assertions(r#"{"data":[{"storeAssertionRecords":[]}]}"#));
        assert!(!parse_macos_dnd_assertions(r#"{"data":[]}"#));
        assert!(!parse_macos_dnd_assertions(r#"{}"#));
        assert!(!parse_macos_dnd_assertions("not valid json"));
        assert!(!parse_macos_dnd_assertions(""));
    }

    #[test]
    fn dnd_assertions_file_reader_handles_missing_and_valid_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing = dir.path().join("missing.json");
        assert!(!read_macos_dnd_assertions_file(&missing));

        let active_path = dir.path().join("Assertions.json");
        std::fs::write(
            &active_path,
            r#"{"data":[{"storeAssertionRecords":[{"id":"focus-1"}]}]}"#,
        )
        .expect("write");
        assert!(read_macos_dnd_assertions_file(&active_path));
    }

    #[test]
    fn deep_link_url_builder_formats_platform_urls() {
        assert_eq!(
            notification_settings_url(TargetOs::Macos, Some("com.terminalx.next")).as_deref(),
            Some("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.terminalx.next")
        );
        assert_eq!(
            notification_settings_url(TargetOs::Macos, Some("com.terminalx.app with space")).as_deref(),
            Some("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.terminalx.app%20with%20space")
        );
        assert_eq!(
            notification_settings_url(TargetOs::Macos, None).as_deref(),
            Some("x-apple.systempreferences:com.apple.Notifications-Settings.extension")
        );
        assert_eq!(
            notification_settings_url(TargetOs::Windows, Some("com.terminalx.next")).as_deref(),
            Some("ms-settings:notifications")
        );
        assert_eq!(notification_settings_url(TargetOs::Linux, None), None);
        assert_eq!(notification_settings_url(TargetOs::Other, None), None);
    }

    #[test]
    fn request_identifier_round_trips_structured_focus_target() {
        let target = NotificationFocusTarget {
            session_id: "cloud:org:ws:s1".into(),
            tab_id: Some("tab/42".into()),
            pane_id: Some("pane:split:2".into()),
        };
        let encoded = encode_request_identifier(Some(&target), 123456789);
        assert!(encoded.starts_with(IDENTIFIER_PREFIX));
        assert!(encoded.ends_with("/123456789"));
        assert_eq!(decode_request_identifier(&encoded), Some(target));
        assert!(identifier_matches_session(&encoded, "cloud:org:ws:s1"));
        assert!(!identifier_matches_session(&encoded, "other-session"));

        let empty = encode_request_identifier(None, 999);
        assert_eq!(decode_request_identifier(&empty), None);
        assert_eq!(decode_request_identifier("unrelated-id"), None);
    }

    #[test]
    fn payload_serialization_uses_camel_case_fields() {
        let req = NativeNotificationRequest {
            title: "TerminalX — Claude finished".into(),
            subtitle: Some("repo-main".into()),
            body: "Ready for review.".into(),
            silent: true,
            target: Some(NotificationFocusTarget {
                session_id: "s1".into(),
                tab_id: Some("t1".into()),
                pane_id: Some("p1".into()),
            }),
        };
        let json = serde_json::to_value(&req).expect("serialize");
        assert_eq!(json["silent"], true);
        assert_eq!(json["target"]["sessionId"], "s1");
        assert_eq!(json["target"]["tabId"], "t1");
        assert_eq!(json["target"]["paneId"], "p1");
        let parsed: NativeNotificationRequest = serde_json::from_value(json).expect("deserialize");
        assert_eq!(parsed, req);

        let status = NotificationOsStatus {
            permission: NotificationPermissionStatus::Denied,
            do_not_disturb: true,
            settings_deep_link_supported: true,
        };
        let status_json = serde_json::to_value(&status).expect("serialize status");
        assert_eq!(status_json["permission"], "denied");
        assert_eq!(status_json["doNotDisturb"], true);
        assert_eq!(status_json["settingsDeepLinkSupported"], true);
    }

    #[test]
    fn timeout_guard_returns_value_within_deadline_and_errors_on_hung_daemon() {
        let fast = run_with_timeout(Duration::from_millis(200), || Ok::<_, String>(42));
        assert_eq!(fast, Ok(42));

        let slow = run_with_timeout(Duration::from_millis(30), || {
            std::thread::sleep(Duration::from_millis(250));
            Ok::<_, String>(())
        });
        let err = slow.expect_err("hung worker must time out");
        assert!(err.contains("timed out"), "unexpected error: {err}");
    }

    #[test]
    fn linux_markup_escapes_html_special_chars() {
        assert_eq!(
            escape_linux_markup("<b>done</b> & ready > 0"),
            "&lt;b&gt;done&lt;/b&gt; &amp; ready &gt; 0"
        );
    }
}
