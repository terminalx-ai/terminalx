//! macOS permission status and setup for the computer-use helper.
//!
//! TCC keys consent to the helper's own identity, so every probe has to run
//! *as* the helper: the status probe (`--permission-status`) and the setup
//! window (`--permission <id>`) are spawned directly with the responsibility
//! disclaim, started suspended and checked against the bundled helper's code
//! before they run (`macos_native::spawn_checked`, #480). A helper nested in
//! TerminalX.app runs from its copy outside the app, since Screen Recording
//! is charged to the outermost app around the executable.

use crate::paths::Canonical;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::ComputerError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionId {
    Accessibility,
    Screenshots,
}

impl PermissionId {
    pub fn wire(self) -> &'static str {
        match self {
            Self::Accessibility => "accessibility",
            Self::Screenshots => "screenshots",
        }
    }

    pub fn human(self) -> &'static str {
        match self {
            Self::Accessibility => "Accessibility",
            Self::Screenshots => "Screen Recording",
        }
    }

    /// The TCC service name `tccutil reset` expects.
    pub fn tcc_service(self) -> &'static str {
        match self {
            Self::Accessibility => "Accessibility",
            Self::Screenshots => "ScreenCapture",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionState {
    pub id: PermissionId,
    /// `granted`, `not-granted`, or `unsupported` (non-macOS).
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionStatusResult {
    pub platform: String,
    pub helper_app_path: Option<String>,
    pub helper_unavailable_reason: Option<String>,
    /// What this launch's removal of older helpers' permissions reported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_helper: Option<LegacyHelperCleanup>,
    pub permissions: Vec<PermissionState>,
}

/// Helpers released before PRO-90 trust whoever starts them and act on
/// TerminalX's own windows. macOS keys a permission to the signing identity,
/// not the version, so while one of these is still granted Accessibility any
/// program can run an old copy and use it. The current helper therefore has a
/// new bundle id, and the app takes the old ones' permissions away. This
/// module is the only code that may name the old ids.
pub const LEGACY_HELPER_BUNDLE_IDS: [&str; 2] = ["com.terminalx.next.computer-use", "com.terminalx.next.dev.computer-use"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyHelperCleanup {
    /// True when, in this launch, macOS reported every reset done. Never read
    /// from a file. False means the person has to remove the old entry in
    /// System Settings themselves.
    pub removed: bool,
    pub bundle_ids: Vec<String>,
}

pub fn is_legacy_helper(bundle_id: &str) -> bool {
    LEGACY_HELPER_BUNDLE_IDS.iter().any(|legacy| legacy.eq_ignore_ascii_case(bundle_id.trim()))
}

/// The released TerminalX app. Only it clears the released helper's old
/// permission.
pub const RELEASE_APP_IDENTIFIER: &str = "com.terminalx.next";

/// Which old identities this app clears, decided by the app's own bundle id
/// and not by how it was compiled: a Dev build, or any local build under
/// another id, leaves the released helper's permission alone, because an
/// older installed TerminalX may still be in use on that Mac. The old dev id
/// is cleared by every build. The id of the helper in use is never reset.
pub fn legacy_ids_to_reset(app_identifier: Option<&str>, current_helper: Option<&str>) -> Vec<&'static str> {
    let release_app = app_identifier.is_some_and(|id| id == RELEASE_APP_IDENTIFIER);
    LEGACY_HELPER_BUNDLE_IDS
        .into_iter()
        .filter(|id| release_app || id.contains(".dev."))
        .filter(|id| current_helper.is_none_or(|current| !current.eq_ignore_ascii_case(id)))
        .collect()
}

pub const TCCUTIL: &str = "/usr/bin/tccutil";
pub const LSREGISTER: &str =
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const STUB_APP_NAME: &str = "Old Helper Removal.app";

/// `tccutil reset` both services for one id. Both are attempted.
fn reset_both(id: &str, run: &mut dyn FnMut(&str, &[String]) -> bool) -> bool {
    let mut ok = true;
    for service in [PermissionId::Accessibility, PermissionId::Screenshots] {
        ok &= run(TCCUTIL, &["reset".into(), service.tcc_service().into(), id.into()]);
    }
    ok
}

/// A bundle that does nothing and declares `bundle_id`. `tccutil` refuses an
/// id LaunchServices cannot resolve, and after an update the old helper is no
/// longer on disk; this gives the id something to resolve to for the moment
/// of the reset. LaunchServices needs an executable in it, and ignores
/// bundles in temporary directories.
fn write_stub(app: &Path, bundle_id: &str) -> std::io::Result<()> {
    use std::io::Write;
    // Every directory and file is created new: anything already at one of
    // these paths (a symlink planted to redirect the writes) is an error.
    let macos = app.join("Contents/MacOS");
    for dir in [app, &app.join("Contents"), &macos] {
        std::fs::create_dir(dir)?;
    }
    let create = |path: &Path, text: &str| -> std::io::Result<()> {
        std::fs::OpenOptions::new().write(true).create_new(true).open(path)?.write_all(text.as_bytes())
    };
    create(
        &app.join("Contents/Info.plist"),
        &format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>CFBundleIdentifier</key><string>{bundle_id}</string>\n<key>CFBundleName</key><string>Old Helper Removal</string>\n<key>CFBundleExecutable</key><string>stub</string>\n<key>CFBundlePackageType</key><string>APPL</string>\n<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>\n<key>CFBundleVersion</key><string>1</string>\n<key>LSUIElement</key><true/>\n</dict></plist>\n"
        ),
    )?;
    let executable = macos.join("stub");
    create(&executable, "#!/bin/sh\nexit 0\n")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// A real directory, not a symlink to one.
fn is_plain_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_dir())
}

/// Whether `path` lies inside `parent`, symlinks resolved (`/tmp` and
/// `/var` are links on macOS). The path need not exist yet: its nearest
/// existing ancestor is resolved and the rest appended.
pub fn is_under(path: &Path, parent: &Path) -> bool {
    fn resolve(path: &Path) -> PathBuf {
        let mut missing = Vec::new();
        let mut existing = path;
        loop {
            if let Ok(resolved) = existing.canonical() {
                return missing.iter().rev().fold(resolved, |joined, part| joined.join(part));
            }
            match (existing.parent(), existing.file_name()) {
                (Some(up), Some(name)) => {
                    missing.push(name.to_owned());
                    existing = up;
                }
                _ => return path.to_path_buf(),
            }
        }
    }
    resolve(path).starts_with(resolve(parent))
}

/// Register a stub for `id` under `base`, reset, then unregister and delete
/// it, whatever happened in between. The holder has a random name and is
/// created new, and neither the base, the holder nor the bundle may be a
/// symlink: another program of this user must not be able to choose where
/// the stub is written or what gets registered.
fn reset_through_stub(base: &Path, id: &str, run: &mut dyn FnMut(&str, &[String]) -> bool) -> bool {
    if std::fs::create_dir_all(base).is_err() || !is_plain_dir(base) {
        return false;
    }
    let holder = base.join(uuid::Uuid::new_v4().simple().to_string());
    if std::fs::create_dir(&holder).is_err() {
        return false;
    }
    let app = holder.join(STUB_APP_NAME);
    let mut ok = write_stub(&app, id).is_ok() && is_plain_dir(&holder) && is_plain_dir(&app);
    if ok {
        let path = app.to_string_lossy().into_owned();
        ok = run(LSREGISTER, &["-f".into(), path.clone()]) && reset_both(id, run);
        // Unregistered even when registering reported a failure or timed out.
        run(LSREGISTER, &["-u".into(), path]);
    }
    remove_holder(&holder);
    ok
}

/// Delete a holder without following a symlink that replaced it.
fn remove_holder(holder: &Path) {
    if is_plain_dir(holder) {
        let _ = std::fs::remove_dir_all(holder);
    } else {
        let _ = std::fs::remove_file(holder);
    }
}

/// How long a holder may exist before it is taken for a leftover: longer than
/// one reset can take with every tool timing out.
const STALE_HOLDER_AGE: Duration = Duration::from_secs(5 * 60);

/// A crash between registering a stub and unregistering it leaves a bundle
/// with an old id registered. Unregister and delete every holder older than
/// `older_than` (a younger one may belong to another instance in the middle
/// of its own reset). Returns how many were removed.
pub fn sweep_stale_stubs(base: &Path, older_than: Duration, run: &mut dyn FnMut(&str, &[String]) -> bool) -> usize {
    if !is_plain_dir(base) {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(base) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let holder = entry.path();
        let age = std::fs::symlink_metadata(&holder)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok());
        if age.is_none_or(|age| age < older_than) {
            continue;
        }
        let app = holder.join(STUB_APP_NAME);
        if is_plain_dir(&holder) && is_plain_dir(&app) {
            run(LSREGISTER, &["-u".into(), app.to_string_lossy().into_owned()]);
        }
        remove_holder(&holder);
        removed += 1;
    }
    removed
}

/// Remove the old helpers' permissions. `run(program, args)` is the only way
/// out to the system, so tests never run `tccutil`. `stub_base` must not be a
/// temporary directory (`None` when there is no such place: no stub is tried).
pub fn reset_legacy_helpers(
    stub_base: Option<&Path>,
    ids: &[&str],
    mut run: impl FnMut(&str, &[String]) -> bool,
) -> LegacyHelperCleanup {
    let mut removed = true;
    if let Some(base) = stub_base {
        sweep_stale_stubs(base, STALE_HOLDER_AGE, &mut run);
    }
    for id in ids {
        // macOS still knows the old helper (a copy is on disk somewhere).
        let mut ok = reset_both(id, &mut run);
        if !ok {
            if let Some(base) = stub_base {
                ok = reset_through_stub(base, id, &mut run);
            }
        }
        removed &= ok;
    }
    if let Some(base) = stub_base {
        // Only if empty: another instance may be in the middle of its own.
        let _ = std::fs::remove_dir(base);
    }
    LegacyHelperCleanup {
        removed,
        bundle_ids: ids.iter().map(|id| id.to_string()).collect(),
    }
}

/// Where stubs are written: a folder of the app's own that is not temporary.
fn stub_base() -> Option<PathBuf> {
    let base = dirs::data_dir()?.join("TerminalX").join("old-helper-removal");
    (!is_under(&base, &std::env::temp_dir()) && !is_under(&base, Path::new("/tmp"))).then_some(base)
}

/// Run a system tool, giving it ten seconds. A tool that hangs is killed and
/// counts as failed.
fn run_with_timeout(program: &str, args: &[String]) -> bool {
    let Ok(mut child) = std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// The last removal: when it finished and what it reported.
static LEGACY_CLEANUP: std::sync::Mutex<Option<(Instant, Option<LegacyHelperCleanup>)>> = std::sync::Mutex::new(None);
/// What the last finished removal reported, readable without waiting.
static LEGACY_RESULT: std::sync::RwLock<Option<LegacyHelperCleanup>> = std::sync::RwLock::new(None);
/// Prevents spawning overlapping background cleanup threads.
static LEGACY_CLEANUP_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

/// Two removals closer together than this are one: the launch and the first
/// helper start usually coincide.
const LEGACY_CLEANUP_MIN_INTERVAL: Duration = Duration::from_secs(30);

pub fn cleanup_is_due(last: Option<Instant>, now: Instant, min_interval: Duration) -> bool {
    last.is_none_or(|last| now.saturating_duration_since(last) >= min_interval)
}

/// Schedule periodic legacy helper TCC cleanup on a background thread so
/// helper cold starts and restarts never block the request path or provider
/// mutex for ~1s waiting on `tccutil` / `lsregister`.
///
/// Returns `true` if a background cleanup thread was spawned, or `false` when
/// skipped (non-macOS, tests, already in flight, or recently completed within
/// [`LEGACY_CLEANUP_MIN_INTERVAL`]).
pub fn schedule_legacy_cleanup_async(
    app_identifier: Option<String>,
    helper_app: Option<PathBuf>,
) -> bool {
    if cfg!(test) || !cfg!(target_os = "macos") {
        return false;
    }
    if let Ok(last) = LEGACY_CLEANUP.try_lock() {
        if let Some((finished, _)) = last.as_ref() {
            if !cleanup_is_due(Some(*finished), Instant::now(), LEGACY_CLEANUP_MIN_INTERVAL) {
                return false;
            }
        }
    } else {
        // Another thread is already executing `legacy_cleanup`.
        return false;
    }
    if LEGACY_CLEANUP_IN_FLIGHT
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return false;
    }
    struct ResetInFlight;
    impl Drop for ResetInFlight {
        fn drop(&mut self) {
            LEGACY_CLEANUP_IN_FLIGHT.store(false, Ordering::Release);
        }
    }
    if std::thread::Builder::new()
        .name("computer-legacy-cleanup".into())
        .spawn(move || {
            let _guard = ResetInFlight;
            legacy_cleanup(app_identifier.as_deref(), helper_app.as_deref());
        })
        .is_err()
    {
        LEGACY_CLEANUP_IN_FLIGHT.store(false, Ordering::Release);
        return false;
    }
    true
}

/// Take the old helpers' permissions away. Runs at every launch and again
/// before every helper start, so an old helper granted again while the app
/// is running is cleared the next time computer use starts. Nothing on disk
/// says "already done": anything on disk could be written by an agent to
/// switch this off. Never called on the main thread; blocks until it has
/// run. `None` off macOS and in tests, which never run `tccutil`.
pub fn legacy_cleanup(app_identifier: Option<&str>, helper_app: Option<&Path>) -> Option<LegacyHelperCleanup> {
    if cfg!(test) || !cfg!(target_os = "macos") {
        return None;
    }
    let mut last = LEGACY_CLEANUP.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((finished, result)) = last.as_ref() {
        if !cleanup_is_due(Some(*finished), Instant::now(), LEGACY_CLEANUP_MIN_INTERVAL) {
            return result.clone();
        }
    }
    let current = helper_app.and_then(|app| read_bundle_id(app).ok());
    let ids = legacy_ids_to_reset(app_identifier, current.as_deref());
    let result = (!ids.is_empty()).then(|| {
        let cleanup = reset_legacy_helpers(stub_base().as_deref(), &ids, run_with_timeout);
        if cleanup.removed {
            log::info!("computer use: permissions of older helpers removed ({})", ids.join(", "));
        } else {
            log::warn!("computer use: macOS would not remove the permissions of older helpers ({}); trying again at the next helper start", ids.join(", "));
        }
        cleanup
    });
    *LEGACY_RESULT.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = result.clone();
    *last = Some((Instant::now(), result.clone()));
    result
}

/// What the last removal reported, without waiting for one in progress:
/// `None` before the first has finished (and where it never runs).
pub fn legacy_cleanup_result() -> Option<LegacyHelperCleanup> {
    LEGACY_RESULT.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
}

/// Said wherever a failed removal must be visible: Settings, and the CLI.
pub const LEGACY_REMOVAL_FAILED: &str = "TerminalX could not remove the permission of the computer-use helper from an older version. Open System Settings > Privacy & Security and remove \"TerminalX Computer Use\" (not \"TerminalX Computer Use Helper\") from Accessibility and from Screen Recording: while it is listed, any program on this Mac can use that old helper.";

/// `terminalx computer capabilities` must not look fine while the helper has
/// no permission: add the permission states and, when one is missing, how to
/// give it.
pub fn attach_to_capabilities(capabilities: &mut serde_json::Value, status: &PermissionStatusResult) {
    let Some(object) = capabilities.as_object_mut() else {
        return;
    };
    object.insert("permissions".into(), serde_json::json!(status.permissions));
    if let Some(warning) = legacy_warning(status) {
        object.insert("warning".into(), serde_json::json!(warning));
    }
    if let Some(step) = next_step(&status.permissions, status.legacy_helper.as_ref()) {
        object.insert(
            "nextStep".into(),
            serde_json::json!(format!("{step} Run `terminalx computer permissions`, or open TerminalX Settings → Limits and safety.")),
        );
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionSetupResult {
    pub platform: String,
    pub helper_app_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_id: Option<PermissionId>,
    pub opened_settings: bool,
    pub launched_helper: bool,
    pub permissions: Vec<PermissionState>,
    pub next_step: Option<String>,
    /// Set when this launch could not remove an older helper's permission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

fn legacy_warning(status: &PermissionStatusResult) -> Option<String> {
    status
        .legacy_helper
        .as_ref()
        .is_some_and(|legacy| !legacy.removed)
        .then(|| LEGACY_REMOVAL_FAILED.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionResetResult {
    #[serde(flatten)]
    pub status: PermissionStatusResult,
    pub bundle_id: Option<String>,
}

fn platform() -> String {
    std::env::consts::OS.into()
}

fn unsupported_states() -> Vec<PermissionState> {
    [PermissionId::Accessibility, PermissionId::Screenshots]
        .into_iter()
        .map(|id| PermissionState {
            id,
            status: "unsupported".into(),
        })
        .collect()
}

fn not_granted_states() -> Vec<PermissionState> {
    [PermissionId::Accessibility, PermissionId::Screenshots]
        .into_iter()
        .map(|id| PermissionState {
            id,
            status: "not-granted".into(),
        })
        .collect()
}

pub fn next_step(permissions: &[PermissionState], legacy: Option<&LegacyHelperCleanup>) -> Option<String> {
    permissions
        .iter()
        .find(|permission| permission.status != "granted")
        .map(|missing| {
            format!(
                "Grant {} to TerminalX Computer Use Helper, then retry get-app-state. {}",
                missing.id.human(),
                upgrade_note(legacy)
            )
        })
}

/// Why someone who granted computer use before is asked again. What it says
/// about the old helper's permission is what the last removal reported, and
/// nothing when none has reported.
pub fn upgrade_note(legacy: Option<&LegacyHelperCleanup>) -> String {
    let outcome = match legacy.map(|legacy| legacy.removed) {
        Some(true) => " The old helper's permission has been removed.",
        Some(false) => " TerminalX could not remove the old helper's permission; see the warning.",
        None => "",
    };
    format!("If you allowed computer use in an earlier TerminalX: its helper was replaced for security and macOS treats the new one as a new app, so grant it here once more.{outcome}")
}

/// Short TTL for cached permission status polls (`capabilities` and Settings UI
/// polling) so repeated probes do not spawn redundant helper subprocesses.
pub const PERMISSION_STATUS_CACHE_TTL: Duration = Duration::from_secs(2);

struct CachedPermissionStatus {
    helper_run: PathBuf,
    bundle_id: String,
    fetched_at: Instant,
    result: PermissionStatusResult,
}

static PERMISSION_STATUS_CACHE: std::sync::Mutex<Option<CachedPermissionStatus>> =
    std::sync::Mutex::new(None);

/// Clear the short-TTL permission status cache (called on reset, setup launch,
/// resource-dir changes, and provider shutdown).
pub fn invalidate_status_cache() {
    *PERMISSION_STATUS_CACHE
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = None;
}

/// Record a fresh permission status result in the short-TTL cache (used both
/// by in-band `permissionStatus` RPC replies and subprocess probes).
pub fn cache_status(helper: &super::ResolvedHelper, result: &PermissionStatusResult) {
    *PERMISSION_STATUS_CACHE
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(CachedPermissionStatus {
        helper_run: helper.run.clone(),
        bundle_id: helper.bundle_id.clone(),
        fetched_at: Instant::now(),
        result: result.clone(),
    });
}

/// Build a [`PermissionStatusResult`] from a raw `{accessibility, screenshots}`
/// status map returned either in-band over the helper socket or from the
/// `--permission-status` subprocess probe.
pub fn status_from_raw(
    helper: &super::ResolvedHelper,
    raw: &HashMap<String, String>,
) -> PermissionStatusResult {
    let state = |id: PermissionId| PermissionState {
        id,
        status: raw
            .get(id.wire())
            .cloned()
            .unwrap_or_else(|| "not-granted".into()),
    };
    PermissionStatusResult {
        platform: platform(),
        helper_app_path: Some(helper.run.to_string_lossy().into_owned()),
        helper_unavailable_reason: None,
        legacy_helper: legacy_cleanup_result(),
        permissions: vec![
            state(PermissionId::Accessibility),
            state(PermissionId::Screenshots),
        ],
    }
}

pub fn status(helper: Option<&super::ResolvedHelper>) -> Result<PermissionStatusResult, ComputerError> {
    status_with_timeout(helper, Duration::from_secs(5))
}

/// Poll permission status using a short TTL cache and `--no-settle` on the
/// helper subprocess probe so repeated `capabilities` / Settings UI polls
/// avoid 1.5s–2.0s settling loops and repeated subprocess spawns.
pub fn status_cached(
    helper: Option<&super::ResolvedHelper>,
) -> Result<PermissionStatusResult, ComputerError> {
    status_cached_with_options(helper, PERMISSION_STATUS_CACHE_TTL, Duration::from_secs(5))
}

pub(crate) fn status_cached_with_options(
    helper: Option<&super::ResolvedHelper>,
    ttl: Duration,
    timeout: Duration,
) -> Result<PermissionStatusResult, ComputerError> {
    if !cfg!(target_os = "macos") {
        return Ok(PermissionStatusResult {
            platform: platform(),
            helper_app_path: None,
            helper_unavailable_reason: None,
            legacy_helper: None,
            permissions: unsupported_states(),
        });
    }
    let Some(helper) = helper else {
        return Ok(unavailable(
            format!("{} was not found", super::HELPER_APP_NAME),
            None,
        ));
    };
    let app = helper.run.as_path();
    if helper.executable().is_none() {
        return Ok(unavailable(
            format!(
                "{}/Contents/MacOS/{} was not found",
                app.display(),
                super::HELPER_EXECUTABLE_NAME
            ),
            Some(app),
        ));
    }
    if !ttl.is_zero() {
        let guard = PERMISSION_STATUS_CACHE
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(entry) = guard.as_ref() {
            if entry.helper_run == helper.run
                && entry.bundle_id == helper.bundle_id
                && entry.fetched_at.elapsed() < ttl
            {
                let mut result = entry.result.clone();
                if result.legacy_helper.is_none() {
                    result.legacy_helper = legacy_cleanup_result();
                }
                return Ok(result);
            }
        }
    }
    let raw = read_status_via_helper_with_options(helper, timeout, true)?;
    let result = status_from_raw(helper, &raw);
    if !ttl.is_zero() {
        cache_status(helper, &result);
    }
    Ok(result)
}

fn status_with_timeout(helper: Option<&super::ResolvedHelper>, timeout: Duration) -> Result<PermissionStatusResult, ComputerError> {
    if !cfg!(target_os = "macos") {
        return Ok(PermissionStatusResult {
            platform: platform(),
            helper_app_path: None,
            helper_unavailable_reason: None,
            legacy_helper: None,
            permissions: unsupported_states(),
        });
    }
    let Some(helper) = helper else {
        return Ok(unavailable(
            format!("{} was not found", super::HELPER_APP_NAME),
            None,
        ));
    };
    let app = helper.run.as_path();
    if helper.executable().is_none() {
        return Ok(unavailable(
            format!(
                "{}/Contents/MacOS/{} was not found",
                app.display(),
                super::HELPER_EXECUTABLE_NAME
            ),
            Some(app),
        ));
    }
    let raw = read_status_via_helper_with_options(helper, timeout, false)?;
    Ok(status_from_raw(helper, &raw))
}

fn unavailable(reason: String, app: Option<&Path>) -> PermissionStatusResult {
    PermissionStatusResult {
        platform: platform(),
        helper_app_path: app.map(|p| p.to_string_lossy().into_owned()),
        helper_unavailable_reason: Some(reason),
        legacy_helper: None,
        permissions: not_granted_states(),
    }
}

/// Run the helper's status probe and read its answer from its stdout. The
/// probe is spawned directly (not through `open`) with its own TCC
/// identity, suspended until its code is confirmed to be the bundled
/// helper's, so a swapped copy cannot answer "granted".
///
/// When `no_settle` is `true`, passes `--no-settle` after `--permission-status`
/// so helpers supporting fast probes skip the 1.5s–2.0s settling loop (older
/// helpers check `arguments.first == "--permission-status"` and safely ignore
/// the extra flag).
#[cfg(unix)]
fn read_status_via_helper_with_options(
    helper: &super::ResolvedHelper,
    timeout: Duration,
    no_settle: bool,
) -> Result<HashMap<String, String>, ComputerError> {
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let executable = helper
        .executable()
        .ok_or_else(|| ComputerError::accessibility("Could not check permissions: the helper has no executable"))?;
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(ComputerError::accessibility(format!("Could not check permissions: {}", std::io::Error::last_os_error())));
    }
    let (read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    for fd in [&read, &write] {
        unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    let mut args: Vec<std::ffi::OsString> = vec!["--permission-status".into()];
    if no_settle {
        args.push("--no-settle".into());
    }
    let mut child = super::macos_native::spawn_checked(
        &executable,
        &args,
        Some(write.as_raw_fd()),
        None,
        &helper.check,
    )
    .map_err(|e| ComputerError::accessibility(format!("Could not check permissions: {e}")))?;
    drop(write);
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = std::fs::File::from(read).take(64 * 1024).read_to_string(&mut text);
        let _ = sender.send(text);
    });
    let outcome = match receiver.recv_timeout(timeout) {
        Ok(text) => serde_json::from_str(text.trim())
            .map_err(|e| ComputerError::accessibility(format!("Could not read permission status: {e}"))),
        Err(_) => Err(ComputerError::accessibility("Timed out checking permissions")),
    };
    child.kill();
    child.wait();
    outcome
}

#[cfg(not(unix))]
fn read_status_via_helper_with_options(
    _helper: &super::ResolvedHelper,
    _timeout: Duration,
    _no_settle: bool,
) -> Result<HashMap<String, String>, ComputerError> {
    Err(ComputerError::accessibility("Could not check permissions on this platform"))
}

/// Open the system prompt (or the helper's setup window when no id is given).
pub fn open_setup(
    helper: Option<&super::ResolvedHelper>,
    permission: Option<PermissionId>,
) -> Result<PermissionSetupResult, ComputerError> {
    if !cfg!(target_os = "macos") {
        return Ok(PermissionSetupResult {
            platform: platform(),
            helper_app_path: None,
            permission_id: permission,
            opened_settings: false,
            launched_helper: false,
            permissions: unsupported_states(),
            next_step: Some(desktop_preconditions().join("\n")),
            warning: None,
        });
    }
    let Some(helper) = helper else {
        return Err(ComputerError::accessibility(format!(
            "{} was not found",
            super::HELPER_APP_NAME
        )));
    };
    let current = status(Some(helper))?;
    if let Some(reason) = current.helper_unavailable_reason {
        return Err(ComputerError::accessibility(reason));
    }
    let next = next_step(&current.permissions, current.legacy_helper.as_ref());
    if permission.is_none() && next.is_none() {
        let warning = legacy_warning(&current);
        return Ok(PermissionSetupResult {
            platform: platform(),
            helper_app_path: current.helper_app_path,
            permission_id: None,
            opened_settings: false,
            launched_helper: false,
            warning,
            permissions: current.permissions,
            next_step: None,
        });
    }
    close_setup_helpers(&helper.run);
    invalidate_status_cache();
    launch_setup(helper, permission)?;
    let warning = legacy_warning(&current);
    Ok(PermissionSetupResult {
        platform: platform(),
        helper_app_path: current.helper_app_path,
        permission_id: permission,
        opened_settings: permission.is_some(),
        launched_helper: true,
        warning,
        permissions: current.permissions,
        next_step: next,
    })
}

/// Start the helper's setup window, spawned directly with its own TCC
/// identity and checked before it runs, like every other helper process: the
/// Screen Recording request it makes is then the helper's, and a swapped copy
/// never gets to show a window. The drag tile offers the helper inside the
/// app (`--drag-source`), not the copy, so what the person drags into
/// System Settings is never a file an agent can replace.
#[cfg(unix)]
fn launch_setup(helper: &super::ResolvedHelper, permission: Option<PermissionId>) -> Result<(), ComputerError> {
    let executable = helper
        .executable()
        .ok_or_else(|| ComputerError::accessibility("Could not open permission setup: the helper has no executable"))?;
    let mut args: Vec<std::ffi::OsString> = match permission {
        Some(id) => vec!["--permission".into(), id.wire().into()],
        None => vec!["--permissions".into()],
    };
    args.push("--drag-source".into());
    args.push(helper.bundled.clone().into_os_string());
    let mut child = super::macos_native::spawn_checked(&executable, &args, None, None, &helper.check)
        .map_err(|e| ComputerError::accessibility(format!("Could not open permission setup: {e}")))?;
    // Reap it when the person closes it.
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[cfg(not(unix))]
fn launch_setup(_helper: &super::ResolvedHelper, _permission: Option<PermissionId>) -> Result<(), ComputerError> {
    Err(ComputerError::accessibility("Could not open permission setup on this platform"))
}

/// Setup helpers are windowed; only one should be open. The pattern is
/// anchored on this helper's executable path so another TerminalX build's
/// setup window is left alone, and status probes (`--permission-status-file`)
/// are deliberately not matched.
fn close_setup_helpers(app: &Path) {
    let Some(executable) = super::helper_executable_in(app) else {
        return;
    };
    let executable = regex::escape(&executable.to_string_lossy());
    for pattern in [
        format!("^{executable}[[:space:]]+--permission([[:space:]]|$)"),
        format!("^{executable}[[:space:]]+--permissions([[:space:]]|$)"),
    ] {
        let _ = std::process::Command::new("/usr/bin/pkill")
            .args(["-f", &pattern])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

/// Clear the helper's TCC rows so a stale denial can be re-prompted.
pub fn reset(helper: Option<&super::ResolvedHelper>) -> Result<PermissionResetResult, ComputerError> {
    if !cfg!(target_os = "macos") {
        return Ok(PermissionResetResult {
            status: PermissionStatusResult {
                platform: platform(),
                helper_app_path: None,
                helper_unavailable_reason: None,
                legacy_helper: None,
                permissions: unsupported_states(),
            },
            bundle_id: None,
        });
    }
    let Some(helper) = helper else {
        return Err(ComputerError::accessibility(format!(
            "{} was not found",
            super::HELPER_APP_NAME
        )));
    };
    let current = status(Some(helper))?;
    if let Some(reason) = current.helper_unavailable_reason {
        return Err(ComputerError::accessibility(reason));
    }
    // The id from the bundled helper's verified signature, never from the
    // copy's Info.plist: whoever edits the copy must not choose whose
    // permissions are cleared.
    let bundle_id = resettable_helper_id(&helper.bundle_id)?.to_owned();
    close_setup_helpers(&helper.run);
    invalidate_status_cache();
    reset_current_helper(&bundle_id, &helper.bundled, &mut run_capturing)?;
    Ok(PermissionResetResult {
        status: status(Some(helper))?,
        bundle_id: Some(bundle_id),
    })
}

/// Runs a system tool for a reset; `Err` carries what the tool said.
pub type ToolRunner<'a> = dyn FnMut(&str, &[String]) -> Result<(), String> + 'a;

/// Run a system tool and return its error output on failure.
fn run_capturing(program: &str, args: &[String]) -> Result<(), String> {
    let output = std::process::Command::new(program).args(args).output().map_err(|e| e.to_string())?;
    if output.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let detail = if detail.is_empty() { String::from_utf8_lossy(&output.stdout).trim().to_string() } else { detail };
    Err(if detail.is_empty() { format!("exit {}", output.status.code().unwrap_or(-1)) } else { detail })
}

/// `tccutil reset` both services for the current helper. `tccutil` refuses
/// an id LaunchServices cannot resolve, and the helper is no longer opened
/// through LaunchServices (#480), so when a reset fails the bundled helper
/// inside the app is registered and the reset tried once more. The copy is
/// never registered: its files are not trusted.
pub fn reset_current_helper(
    bundle_id: &str,
    bundled: &Path,
    run: &mut ToolRunner,
) -> Result<(), ComputerError> {
    let reset = |run: &mut ToolRunner| {
        for service in [PermissionId::Accessibility, PermissionId::Screenshots] {
            run(TCCUTIL, &["reset".into(), service.tcc_service().into(), bundle_id.into()])
                .map_err(|detail| ComputerError::accessibility(format!("Could not reset {}: {detail}", service.tcc_service())))?;
        }
        Ok(())
    };
    if reset(run).is_ok() {
        return Ok(());
    }
    run(LSREGISTER, &["-f".into(), bundled.to_string_lossy().into_owned()])
        .map_err(|detail| ComputerError::accessibility(format!("Could not register {} with LaunchServices: {detail}", bundled.display())))?;
    reset(run)
}

/// Reset clears the current helper's rows only: an id that is not a
/// computer-use helper's (TerminalX's own, or any other app's) is refused.
pub fn resettable_helper_id(id: &str) -> Result<&str, ComputerError> {
    if id.ends_with(".computer-use.v2") && !is_legacy_helper(id) {
        Ok(id)
    } else {
        Err(ComputerError::accessibility(format!("{id} is not a computer-use helper's id; nothing was reset")))
    }
}

/// The bundle id is whatever the built helper declares; dev and release
/// helpers differ so their TCC rows stay apart, which is why a reset must
/// never guess: resetting the wrong identity would clear another build's
/// grants.
pub fn read_bundle_id(app: &Path) -> Result<String, ComputerError> {
    let plist: PathBuf = app.join("Contents/Info.plist");
    let output = std::process::Command::new("/usr/libexec/PlistBuddy")
        .args(["-c", "Print :CFBundleIdentifier"])
        .arg(&plist)
        .output()
        .map_err(|e| ComputerError::accessibility(format!("Could not read the helper bundle id: {e}")))?;
    let id = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() || id.is_empty() {
        return Err(ComputerError::accessibility(format!(
            "Could not read the helper bundle id from {}",
            plist.display()
        )));
    }
    Ok(id)
}

/// Read-only prerequisites, shared by CLI setup output and Settings.
fn desktop_preconditions() -> Vec<String> {
    if cfg!(target_os = "linux") {
        let wayland = std::env::var("XDG_SESSION_TYPE").is_ok_and(|value| value.eq_ignore_ascii_case("wayland"))
            || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty());
        vec![
            "AT-SPI: install python3-gi gir1.2-atspi-2.0 at-spi2-core (and Gdk/GdkPixbuf for X11 screenshots).".into(),
            format!("Desktop session: XDG_RUNTIME_DIR={}, DBUS_SESSION_BUS_ADDRESS={}.",
                if std::env::var_os("XDG_RUNTIME_DIR").is_some_and(|v| !v.is_empty()) { "set" } else { "missing" },
                if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some_and(|v| !v.is_empty()) { "set" } else { "missing" }),
            format!("Session type: {}. Screenshots and hotkeys require X11; Wayland supports accessibility state and semantic actions.", if wayland { "Wayland" } else { "X11 or unspecified" }),
            format!("Optional X11 hotkeys, modifier clicks, and reliable text/key synthesis on older AT-SPI: xdotool {}.", if which::which("xdotool").is_ok() { "available" } else { "not found" }),
            format!("Optional clipboard paste: install wl-copy, xclip, or xsel ({}).", if ["wl-copy", "xclip", "xsel"].iter().any(|tool| which::which(tool).is_ok()) { "a clipboard tool is available" } else { "none found" }),
        ]
    } else if cfg!(windows) {
        vec!["UI Automation requires no permission grant. Windows PowerShell 5.1 or PowerShell 7 must be installed.".into(),
            "Elevated and UIPI-protected windows cannot be reached from a non-elevated TerminalX app.".into(),
            "Screenshots capture the desktop region: use --restore-window to bring the target forward.".into()]
    } else { vec!["Computer use has no provider for this platform.".into()] }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn next_step_names_the_first_missing_permission() {
        let all = vec![
            PermissionState { id: PermissionId::Accessibility, status: "granted".into() },
            PermissionState { id: PermissionId::Screenshots, status: "granted".into() },
        ];
        assert_eq!(next_step(&all, None), None);
        let missing = vec![
            PermissionState { id: PermissionId::Accessibility, status: "granted".into() },
            PermissionState { id: PermissionId::Screenshots, status: "not-granted".into() },
        ];
        assert!(next_step(&missing, None)
            .unwrap()
            .starts_with("Grant Screen Recording to TerminalX Computer Use Helper, then retry get-app-state."));
    }

    #[test]
    fn a_missing_helper_reports_unavailable_without_launching_anything() {
        let result = status(None).unwrap();
        if cfg!(target_os = "macos") {
            assert!(result.helper_unavailable_reason.unwrap().contains("was not found"));
            assert!(result.permissions.iter().all(|p| p.status == "not-granted"));
            assert_eq!(open_setup(None, None).unwrap_err().code, "accessibility_error");
        } else {
            assert!(result.permissions.iter().all(|p| p.status == "unsupported"));
        }
    }

    /// A helper bundle whose "probe" answers that both permissions are
    /// granted, as a swapped copy would.
    #[cfg(target_os = "macos")]
    fn lying_helper(dir: &Path, check: super::super::macos_native::CodeCheck) -> super::super::ResolvedHelper {
        use std::os::unix::fs::PermissionsExt;
        let app = dir.join("H.app");
        let executable = app.join("Contents/MacOS").join(super::super::HELPER_EXECUTABLE_NAME);
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(&executable, "#!/bin/sh\necho '{\"accessibility\":\"granted\",\"screenshots\":\"granted\"}'\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        super::super::ResolvedHelper { bundled: app.clone(), run: app, bundle_id: "com.terminalx.test.computer-use.v2".into(), check }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_status_probe_that_is_not_the_bundled_helper_is_never_believed() {
        let dir = tempfile::tempdir().unwrap();
        let refused = lying_helper(&dir.path().join("refused"), std::sync::Arc::new(|_| Err("swapped".into())));
        // This tests code identity, not startup speed on a loaded test machine.
        let timeout = Duration::from_secs(60);
        let error = status_with_timeout(Some(&refused), timeout).unwrap_err();
        assert!(error.message.contains("swapped"), "{}", error.message);
        assert!(open_setup(Some(&refused), Some(PermissionId::Screenshots)).is_err());

        // The same probe, accepted, is read from its own stdout.
        let accepted = lying_helper(&dir.path().join("accepted"), std::sync::Arc::new(|_| Ok(())));
        let result = status_with_timeout(Some(&accepted), timeout).unwrap();
        assert!(result.permissions.iter().all(|p| p.status == "granted"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_status_probe_timeout_reaps_the_helper() {
        use std::sync::atomic::{AtomicI32, Ordering};
        use super::super::code_identity::Peer;

        let dir = tempfile::tempdir().unwrap();
        let pid = std::sync::Arc::new(AtomicI32::new(0));
        let checked_pid = pid.clone();
        let helper = lying_helper(dir.path(), std::sync::Arc::new(move |peer| {
            let Peer::Pid(pid) = peer else { panic!("expected the suspended helper's pid") };
            checked_pid.store(pid, Ordering::SeqCst);
            Ok(())
        }));
        // Keep stdout open without spawning descendants or relying on startup speed.
        std::fs::write(helper.executable().unwrap(), "#!/bin/sh\nwhile :; do :; done\n").unwrap();
        let error = status_with_timeout(Some(&helper), Duration::ZERO).unwrap_err();
        assert_eq!(error.message, "Timed out checking permissions");
        let pid = pid.load(Ordering::SeqCst);
        assert!(pid > 0);
        let mut status = 0;
        assert_eq!(unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) }, -1);
        assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ECHILD));
    }

    #[test]
    fn reset_clears_only_a_current_helpers_rows() {
        assert!(resettable_helper_id("com.terminalx.next.computer-use.v2").is_ok());
        assert!(resettable_helper_id("com.terminalx.next.dev.computer-use.v2").is_ok());
        for refused in ["com.terminalx.next", "com.apple.Terminal", "com.terminalx.next.computer-use", ""] {
            assert!(resettable_helper_id(refused).is_err(), "{refused}");
        }
    }

    #[test]
    fn a_reset_that_cannot_find_the_helper_registers_the_bundled_one_and_tries_again() {
        let bundled = Path::new("/Applications/TerminalX.app/Contents/Resources/TerminalX Computer Use Helper.app");
        let id = "com.terminalx.next.computer-use.v2";
        let calls = std::cell::RefCell::new(Vec::new());
        let mut registered = false;
        let mut run = |program: &str, args: &[String]| {
            calls.borrow_mut().push(format!("{program} {}", args.join(" ")));
            if program == LSREGISTER {
                registered = true;
                return Ok(());
            }
            if registered { Ok(()) } else { Err("No such bundle identifier".to_string()) }
        };
        reset_current_helper(id, bundled, &mut run).unwrap();
        let calls = calls.into_inner();
        assert_eq!(
            calls,
            vec![
                format!("{TCCUTIL} reset Accessibility {id}"),
                format!("{LSREGISTER} -f {}", bundled.display()),
                format!("{TCCUTIL} reset Accessibility {id}"),
                format!("{TCCUTIL} reset ScreenCapture {id}"),
            ]
        );

        // Found at once: nothing is registered.
        let mut calls = Vec::new();
        reset_current_helper(id, bundled, &mut |program: &str, _: &[String]| {
            calls.push(program.to_string());
            Ok(())
        })
        .unwrap();
        assert_eq!(calls, vec![TCCUTIL, TCCUTIL]);

        // Still not found after registering: the error says which service.
        let error = reset_current_helper(id, bundled, &mut |program: &str, _: &[String]| {
            if program == LSREGISTER { Ok(()) } else { Err("No such bundle identifier".to_string()) }
        })
        .unwrap_err();
        assert!(error.message.contains("Could not reset Accessibility: No such bundle identifier"), "{}", error.message);
    }

    #[test]
    fn a_helper_without_a_readable_bundle_id_cannot_be_reset() {
        let dir = tempfile::tempdir().unwrap();
        let error = read_bundle_id(dir.path()).unwrap_err();
        assert_eq!(error.code, "accessibility_error");
        assert!(error.message.contains("bundle id"));
        let app = dir.path().join("Helper.app");
        std::fs::create_dir_all(app.join("Contents")).unwrap();
        std::fs::write(
            app.join("Contents/Info.plist"),
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>com.terminalx.next.dev.computer-use.v2</string></dict></plist>\n",
        )
        .unwrap();
        if cfg!(target_os = "macos") {
            assert_eq!(read_bundle_id(&app).unwrap(), "com.terminalx.next.dev.computer-use.v2");
        }
    }

    #[test]
    fn permission_results_serialize_in_the_legacy_shape() {
        let setup = PermissionSetupResult {
            platform: "macos".into(),
            helper_app_path: Some("/x.app".into()),
            permission_id: Some(PermissionId::Screenshots),
            opened_settings: true,
            launched_helper: true,
            permissions: vec![PermissionState { id: PermissionId::Screenshots, status: "not-granted".into() }],
            next_step: Some("step".into()),
            warning: None,
        };
        let json = serde_json::to_value(&setup).unwrap();
        assert_eq!(json["permissionId"], "screenshots");
        assert_eq!(json["helperAppPath"], "/x.app");
        assert_eq!(json["permissions"][0]["id"], "screenshots");
        assert_eq!(json["launchedHelper"], true);
    }
    #[test]
    fn only_the_released_app_clears_the_released_helpers_old_permission() {
        let new_release = Some("com.terminalx.next.computer-use.v2");
        assert_eq!(
            legacy_ids_to_reset(Some("com.terminalx.next"), new_release),
            ["com.terminalx.next.computer-use", "com.terminalx.next.dev.computer-use"]
        );
        // A Dev build, a smoke build under its own id, and an app whose id is
        // unknown all leave the installed release helper alone, however they
        // were compiled.
        for app in [Some("com.terminalx.next.dev"), Some("dev.terminalx.smoke-a"), Some("COM.TERMINALX.NEXT"), None] {
            assert_eq!(legacy_ids_to_reset(app, new_release), ["com.terminalx.next.dev.computer-use"], "{app:?}");
        }
    }

    #[test]
    fn the_helper_in_use_is_never_reset_even_if_it_carries_an_old_id() {
        assert_eq!(
            legacy_ids_to_reset(Some("com.terminalx.next"), Some("com.terminalx.next.computer-use")),
            ["com.terminalx.next.dev.computer-use"]
        );
        assert!(legacy_ids_to_reset(Some("com.terminalx.next.dev"), Some("COM.terminalx.next.dev.computer-use")).is_empty());
    }

    #[test]
    fn old_identities_are_recognised_and_the_new_ones_are_not() {
        assert!(is_legacy_helper("com.terminalx.next.computer-use"));
        assert!(is_legacy_helper(" com.terminalx.next.dev.computer-use\n"));
        assert!(!is_legacy_helper("com.terminalx.next.computer-use.v2"));
        assert!(!is_legacy_helper("com.terminalx.next.dev.computer-use.v2"));
        assert!(!is_legacy_helper("com.terminalx.next"));
    }

    /// Records every command and answers from `answer`. Nothing real runs.
    fn recorder<'a>(log: &'a std::cell::RefCell<Vec<String>>, answer: impl Fn(&str, &[String]) -> bool + 'a) -> impl FnMut(&str, &[String]) -> bool + 'a {
        move |program, args| {
            let name = Path::new(program).file_name().unwrap().to_string_lossy().into_owned();
            log.borrow_mut().push(format!("{name} {}", args.join(" ")));
            answer(program, args)
        }
    }

    #[test]
    fn an_old_helper_macos_still_knows_is_reset_directly_without_a_stub() {
        let base = tempfile::tempdir().unwrap();
        let log = std::cell::RefCell::new(Vec::new());
        let done = reset_legacy_helpers(Some(base.path()), &["scratch.old"], recorder(&log, |_, _| true));
        assert!(done.removed);
        assert_eq!(*log.borrow(), ["tccutil reset Accessibility scratch.old", "tccutil reset ScreenCapture scratch.old"]);
        assert_eq!(done.bundle_ids, ["scratch.old"]);
    }

    #[test]
    fn an_old_helper_macos_no_longer_knows_is_reset_through_a_registered_stub_that_is_then_removed() {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().join("old-helper-removal");
        let log = std::cell::RefCell::new(Vec::new());
        let registered = std::cell::Cell::new(false);
        let stub_seen = std::cell::RefCell::new(None::<(String, String)>);
        let done = reset_legacy_helpers(
            Some(&base),
            &["scratch.old.a", "scratch.old.b"],
            recorder(&log, |program, args| {
                if program == LSREGISTER {
                    let app = Path::new(&args[1]);
                    if args[0] == "-f" {
                        // The stub exists, declares the old id and has an executable.
                        let plist = std::fs::read_to_string(app.join("Contents/Info.plist")).unwrap();
                        let script = std::fs::read_to_string(app.join("Contents/MacOS/stub")).unwrap();
                        *stub_seen.borrow_mut() = Some((plist, script));
                    }
                    registered.set(args[0] == "-f");
                    return true;
                }
                // tccutil only works while the id resolves.
                registered.get()
            }),
        );
        assert!(done.removed);
        let log = log.borrow();
        let shape: Vec<String> = log.iter().map(|line| line.split(' ').take(3).collect::<Vec<_>>().join(" ")).collect();
        let per_id = |id: &str| vec![
            "tccutil reset Accessibility".to_string(), "tccutil reset ScreenCapture".into(),
            "lsregister -f".into(), "tccutil reset Accessibility".into(), "tccutil reset ScreenCapture".into(), "lsregister -u".into(),
        ].into_iter().map(move |line| (line, id.to_string())).collect::<Vec<_>>();
        let expected: Vec<(String, String)> = per_id("scratch.old.a").into_iter().chain(per_id("scratch.old.b")).collect();
        assert_eq!(shape.len(), expected.len());
        for (line, (prefix, id)) in log.iter().zip(&expected) {
            assert!(line.starts_with(prefix.as_str()), "{line}");
            if prefix.starts_with("tccutil") {
                assert!(line.ends_with(id.as_str()), "{line}");
            } else {
                assert!(line.ends_with("Old Helper Removal.app") && line.contains(&*base.to_string_lossy()), "{line}");
            }
        }
        let (plist, script) = stub_seen.borrow().clone().unwrap();
        assert!(plist.contains("<key>CFBundleIdentifier</key><string>scratch.old.b</string>"));
        assert!(plist.contains("<key>CFBundleExecutable</key><string>stub</string>"));
        assert_eq!(script, "#!/bin/sh\nexit 0\n");
        assert!(!base.exists(), "nothing is left on disk");
    }

    #[test]
    fn the_stub_is_unregistered_and_deleted_even_when_the_reset_fails_or_times_out() {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().join("old-helper-removal");
        // A timed-out or failed tool is `false` to this code.
        for failing in ["tccutil", "lsregister -f"] {
            let log = std::cell::RefCell::new(Vec::new());
            let done = reset_legacy_helpers(
                Some(&base),
                &["scratch.old"],
                recorder(&log, |program, args| match failing {
                    "tccutil" => program == LSREGISTER,
                    _ => !(program == LSREGISTER && args[0] == "-f") && program != TCCUTIL,
                }),
            );
            assert!(!done.removed, "{failing}");
            let log = log.borrow();
            assert!(log.last().unwrap().starts_with("lsregister -u "), "{failing}: {log:?}");
            assert_eq!(log.iter().filter(|l| l.starts_with("lsregister -f")).count(), 1);
            assert!(!base.exists(), "{failing}: the stub is deleted");
        }
        // Without a place that is not temporary, no stub is tried at all.
        let log = std::cell::RefCell::new(Vec::new());
        assert!(!reset_legacy_helpers(None, &["scratch.old"], recorder(&log, |_, _| false)).removed);
        assert!(log.borrow().iter().all(|l| l.starts_with("tccutil")));
    }

    /// The stub paths registered in a log, in order.
    fn registered(log: &std::cell::RefCell<Vec<String>>) -> Vec<PathBuf> {
        log.borrow().iter().filter_map(|line| line.strip_prefix("lsregister -f ")).map(PathBuf::from).collect()
    }

    #[test]
    fn the_stub_holder_has_a_random_name_and_is_created_new() {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().join("old-helper-removal");
        let log = std::cell::RefCell::new(Vec::new());
        for _ in 0..2 {
            reset_legacy_helpers(Some(&base), &["scratch.old.a", "scratch.old.b"], recorder(&log, |program, _| program == LSREGISTER));
        }
        let holders: Vec<String> = registered(&log)
            .iter()
            .map(|app| app.parent().unwrap().file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(holders.len(), 4);
        let distinct: std::collections::HashSet<_> = holders.iter().collect();
        assert_eq!(distinct.len(), 4, "{holders:?}");
        let pid = std::process::id().to_string();
        for name in &holders {
            assert_eq!(name.len(), 32, "{name}");
            assert!(name.bytes().all(|b| b.is_ascii_hexdigit()) && !name.starts_with(&format!("{pid}-")), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_where_the_stub_would_go_is_refused_and_nothing_is_written_through_it() {
        let home = tempfile::tempdir().unwrap();
        let elsewhere = home.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        // The base itself is a link to somewhere else.
        let base = home.path().join("old-helper-removal");
        std::os::unix::fs::symlink(&elsewhere, &base).unwrap();
        let log = std::cell::RefCell::new(Vec::new());
        let done = reset_legacy_helpers(Some(&base), &["scratch.old"], recorder(&log, |program, _| program == LSREGISTER));
        assert!(!done.removed);
        assert!(registered(&log).is_empty(), "nothing is registered through a link");
        assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0, "nothing is written through a link");
        assert!(std::fs::symlink_metadata(&base).unwrap().file_type().is_symlink(), "the link itself is left alone");

        // A stub is only ever written into directories it created itself.
        let planted = home.path().join("planted.app");
        std::os::unix::fs::symlink(&elsewhere, &planted).unwrap();
        assert!(write_stub(&planted, "scratch.old").is_err());
        std::fs::create_dir(home.path().join("existing.app")).unwrap();
        assert!(write_stub(&home.path().join("existing.app"), "scratch.old").is_err());
        assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0);
    }

    #[test]
    fn stubs_left_by_a_crash_are_unregistered_and_deleted_before_the_reset() {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().join("old-helper-removal");
        let stale = base.join("0123456789abcdef0123456789abcdef");
        write_stub_tree(&stale);
        let log = std::cell::RefCell::new(Vec::new());

        // Too young: it may belong to another instance in the middle of its reset.
        assert_eq!(sweep_stale_stubs(&base, Duration::from_secs(3600), &mut recorder(&log, |_, _| true)), 0);
        assert!(stale.exists() && log.borrow().is_empty());

        assert_eq!(sweep_stale_stubs(&base, Duration::ZERO, &mut recorder(&log, |_, _| true)), 1);
        assert_eq!(*log.borrow(), [format!("lsregister -u {}", stale.join("Old Helper Removal.app").display())]);
        assert!(!stale.exists());
        // A missing base is nothing to sweep.
        assert_eq!(sweep_stale_stubs(&home.path().join("absent"), Duration::ZERO, &mut recorder(&log, |_, _| true)), 0);
    }

    #[cfg(unix)]
    #[test]
    fn the_sweep_removes_a_planted_link_without_following_it() {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().join("old-helper-removal");
        std::fs::create_dir(&base).unwrap();
        let precious = home.path().join("precious");
        write_stub_tree(&precious);
        std::os::unix::fs::symlink(&precious, base.join("link")).unwrap();
        let log = std::cell::RefCell::new(Vec::new());
        assert_eq!(sweep_stale_stubs(&base, Duration::ZERO, &mut recorder(&log, |_, _| true)), 1);
        assert!(log.borrow().is_empty(), "a link is not unregistered as if it were ours");
        assert!(!base.join("link").exists());
        assert!(precious.join("Old Helper Removal.app/Contents/Info.plist").exists(), "what the link pointed at is untouched");
    }

    fn write_stub_tree(holder: &Path) {
        std::fs::create_dir_all(holder).unwrap();
        write_stub(&holder.join("Old Helper Removal.app"), "scratch.old").unwrap();
    }

    #[test]
    fn the_removal_runs_again_before_a_later_helper_start_but_not_twice_at_once() {
        let now = Instant::now();
        let interval = Duration::from_secs(30);
        assert!(cleanup_is_due(None, now, interval));
        assert!(!cleanup_is_due(Some(now), now, interval));
        assert!(!cleanup_is_due(Some(now), now + Duration::from_secs(29), interval));
        assert!(cleanup_is_due(Some(now), now + Duration::from_secs(30), interval));
        // A clock that reads earlier than the last run does not underflow.
        assert!(!cleanup_is_due(Some(now + Duration::from_secs(5)), now, interval));
    }

    #[test]
    fn stubs_are_never_written_to_a_temporary_directory() {
        if let Some(base) = stub_base() {
            assert!(!is_under(&base, &std::env::temp_dir()), "{}", base.display());
            assert!(!is_under(&base, Path::new("/tmp")));
        }
        assert!(is_under(&std::env::temp_dir().join("x/y"), &std::env::temp_dir()));
        assert!(!is_under(Path::new("/Users/someone/Library/Application Support/TerminalX"), Path::new("/tmp")));
    }

    #[test]
    fn no_file_can_make_the_app_report_the_old_permission_removed() {
        // An agent writes what an earlier design read as "already done", in
        // the TerminalX home and next to the stubs. It changes nothing: the
        // reset still runs, and its failure is what gets reported.
        let home = tempfile::tempdir().unwrap();
        let base = home.path().join("old-helper-removal");
        std::fs::create_dir_all(&base).unwrap();
        let ids = legacy_ids_to_reset(Some(RELEASE_APP_IDENTIFIER), None);
        for dir in [home.path(), base.as_path()] {
            std::fs::write(dir.join("computer-use-legacy-helper-reset.json"), serde_json::to_vec(&ids).unwrap()).unwrap();
        }
        let mut calls = 0;
        let done = reset_legacy_helpers(Some(&base), &ids, |_, _| {
            calls += 1;
            false
        });
        assert!(calls >= 2 * ids.len(), "the reset ran");
        assert!(!done.removed);
        // And the code has nothing that reads a record of an earlier run.
        let source = include_str!("permissions.rs");
        let code = source.split("#[cfg(test)]").next().unwrap();
        assert!(!code.contains("read_json") && !code.contains("legacy-helper-reset"));
        assert!(legacy_cleanup(None, None).is_none(), "tests never run tccutil");
        assert!(legacy_cleanup_result().is_none());
    }

    #[test]
    fn capabilities_say_when_a_permission_is_missing_and_how_to_give_it() {
        let status = |a: &str, s: &str| PermissionStatusResult {
            platform: "macos".into(),
            helper_app_path: None,
            helper_unavailable_reason: None,
            legacy_helper: None,
            permissions: vec![
                PermissionState { id: PermissionId::Accessibility, status: a.into() },
                PermissionState { id: PermissionId::Screenshots, status: s.into() },
            ],
        };
        let mut missing = serde_json::json!({"provider": "x"});
        attach_to_capabilities(&mut missing, &status("not-granted", "granted"));
        assert_eq!(missing["permissions"][0]["status"], "not-granted");
        let step = missing["nextStep"].as_str().unwrap();
        assert!(step.starts_with("Grant Accessibility to TerminalX Computer Use Helper"));
        assert!(step.contains("replaced for security"));
        assert!(step.contains("terminalx computer permissions"));
        assert!(missing.get("warning").is_none());

        // A removal that failed in this launch is said here too.
        let mut failed = status("granted", "granted");
        failed.legacy_helper = Some(LegacyHelperCleanup { removed: false, bundle_ids: vec!["scratch.old".into()] });
        let mut warned = serde_json::json!({"provider": "x"});
        attach_to_capabilities(&mut warned, &failed);
        assert!(warned["warning"].as_str().unwrap().contains("could not remove"));

        let mut granted = serde_json::json!({"provider": "x"});
        attach_to_capabilities(&mut granted, &status("granted", "granted"));
        assert_eq!(granted["permissions"][1]["status"], "granted");
        assert!(granted.get("nextStep").is_none());
    }

    #[test]
    fn the_next_step_says_why_the_person_is_asked_again() {
        let step = next_step(&not_granted_states(), None).unwrap();
        assert!(!step.contains("removed") && !step.contains("could not"), "nothing is claimed before a removal has reported");
        let removed = LegacyHelperCleanup { removed: true, bundle_ids: vec![] };
        let failed = LegacyHelperCleanup { removed: false, bundle_ids: vec![] };
        assert!(next_step(&not_granted_states(), Some(&removed)).unwrap().ends_with("The old helper's permission has been removed."));
        let said = next_step(&not_granted_states(), Some(&failed)).unwrap();
        assert!(said.ends_with("TerminalX could not remove the old helper's permission; see the warning."));
        assert!(!said.contains("has been removed"));
        assert!(step.contains("Grant Accessibility to TerminalX Computer Use Helper"));
        assert!(step.contains("If you allowed computer use in an earlier TerminalX"));
        assert!(step.contains("replaced for security"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn status_cached_passes_no_settle_and_reuses_within_ttl_until_invalidated() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("FastProbe.app");
        let executable = app
            .join("Contents/MacOS")
            .join(super::super::HELPER_EXECUTABLE_NAME);
        let argv_file = dir.path().join("argv.log");
        let count_file = dir.path().join("count.log");
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(
            &executable,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{}\"\nprintf '1\\n' >> \"{}\"\necho '{{\"accessibility\":\"granted\",\"screenshots\":\"not-granted\"}}'\n",
                argv_file.display(),
                count_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();

        let helper = super::super::ResolvedHelper {
            bundled: app.clone(),
            run: app,
            bundle_id: "com.terminalx.test.cached-probe.v2".into(),
            check: std::sync::Arc::new(|_| Ok(())),
        };

        invalidate_status_cache();
        // Match `a_status_probe_that_is_not_the_bundled_helper_is_never_believed`:
        // tests caching & `--no-settle` argv, not shell startup speed under parallel load.
        let timeout = Duration::from_secs(60);
        let first =
            status_cached_with_options(Some(&helper), Duration::from_secs(30), timeout)
                .unwrap();
        assert_eq!(first.permissions[0].status, "granted");
        assert_eq!(first.permissions[1].status, "not-granted");

        let second =
            status_cached_with_options(Some(&helper), Duration::from_secs(30), timeout)
                .unwrap();
        assert_eq!(second, first);

        let invokes_before_invalidation = std::fs::read_to_string(&count_file)
            .unwrap()
            .lines()
            .count();
        assert_eq!(invokes_before_invalidation, 1, "second call within TTL must hit cache");

        let argv_logged = std::fs::read_to_string(&argv_file).unwrap();
        assert!(
            argv_logged.contains("--permission-status --no-settle"),
            "cached probe should pass --no-settle, got: {argv_logged}"
        );

        invalidate_status_cache();
        let third =
            status_cached_with_options(Some(&helper), Duration::from_secs(30), timeout)
                .unwrap();
        assert_eq!(third.permissions[0].status, "granted");
        let invokes_after_invalidation = std::fs::read_to_string(&count_file)
            .unwrap()
            .lines()
            .count();
        assert_eq!(
            invokes_after_invalidation, 2,
            "invalidation must force a fresh probe"
        );
        invalidate_status_cache();
    }

}
