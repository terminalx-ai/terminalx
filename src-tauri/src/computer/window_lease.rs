//! POSIX `flock`-backed per-window exclusive leases for Computer Use.
//!
//! Before dispatching any mutating action (`click`, `typeText`, `pressKey`,
//! `hotkey`, `pasteText`, `drag`, `setValue`, `scroll`,
//! `performSecondaryAction`), TerminalX acquires an advisory exclusive lock
//! scoped to the target desktop window (`<temp_dir>/terminalx-cua-locks/win-<window_id>.lock`,
//! mode `0600`).
//!
//! Because `flock(2)` locks are associated with each open file description and
//! automatically released by the kernel on close or process exit, parallel
//! agents—whether inside the same process or across separate processes—never
//! interleave clicks or keystrokes on the same window. Contention fails fast
//! (or after a short bounded wait) with a retryable `window_busy` error that
//! includes the holder PID and acquisition timestamp.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{ActionMethod, ComputerError};

/// Error code returned when another agent currently owns the target window lease.
pub const WINDOW_BUSY_CODE: &str = "window_busy";
/// Subdirectory inside the OS temporary folder holding window lock files.
pub const LOCK_SUBDIR_NAME: &str = "terminalx-cua-locks";
/// Default bounded wait when attempting to acquire a contended window lease.
pub const DEFAULT_LEASE_WAIT: Duration = Duration::from_millis(150);
/// Poll cadence while waiting within the bounded wait window.
pub const DEFAULT_LEASE_POLL: Duration = Duration::from_millis(15);

/// Configuration governing where window leases live and how long to wait.
#[derive(Debug, Clone)]
pub struct LeaseConfig {
    pub lock_dir: PathBuf,
    pub wait_timeout: Duration,
    pub poll_interval: Duration,
}

impl Default for LeaseConfig {
    fn default() -> Self {
        Self {
            lock_dir: default_lock_dir(),
            wait_timeout: DEFAULT_LEASE_WAIT,
            poll_interval: DEFAULT_LEASE_POLL,
        }
    }
}

fn resolve_default_lock_dir(
    xdg_runtime_dir: Option<&Path>,
    temp_dir: &Path,
    unix_uid: Option<u32>,
) -> PathBuf {
    if let Some(runtime_dir) = xdg_runtime_dir {
        if runtime_dir.is_absolute() && !runtime_dir.as_os_str().is_empty() {
            return runtime_dir.join(LOCK_SUBDIR_NAME);
        }
    }
    match unix_uid {
        Some(uid) => temp_dir.join(format!("{LOCK_SUBDIR_NAME}-{uid}")),
        None => temp_dir.join(LOCK_SUBDIR_NAME),
    }
}

/// Default per-user, per-window lock directory:
/// - Linux: `$XDG_RUNTIME_DIR/terminalx-cua-locks` when set to an absolute path
/// - Unix fallback: `<temp_dir>/terminalx-cua-locks-<uid>` (via `libc::geteuid()`)
/// - Non-Unix: `<temp_dir>/terminalx-cua-locks`
pub fn default_lock_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    let xdg = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    #[cfg(not(target_os = "linux"))]
    let xdg: Option<PathBuf> = None;

    #[cfg(unix)]
    // SAFETY: `geteuid()` has no preconditions and always succeeds.
    let uid: Option<u32> = Some(unsafe { libc::geteuid() });
    #[cfg(not(unix))]
    let uid: Option<u32> = None;

    resolve_default_lock_dir(xdg.as_deref(), &std::env::temp_dir(), uid)
}

/// Metadata written inside a window lock file so contended callers can report
/// who holds the lease and since when.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseMetadata {
    pub pid: u32,
    pub window_id: String,
    pub acquired_at: String,
}

/// Whether `method` mutates desktop UI state and therefore requires a
/// per-window exclusive lease before dispatch.
pub fn requires_window_lease(method: ActionMethod) -> bool {
    matches!(
        method,
        ActionMethod::Click
            | ActionMethod::PerformSecondaryAction
            | ActionMethod::Scroll
            | ActionMethod::Drag
            | ActionMethod::TypeText
            | ActionMethod::PressKey
            | ActionMethod::Hotkey
            | ActionMethod::PasteText
            | ActionMethod::SetValue
    )
}

/// True when `params` carries an explicit native `windowId`.
pub fn has_explicit_window_id(params: &Value) -> bool {
    params.get("windowId").and_then(Value::as_u64).is_some()
        || params
            .get("windowId")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
}

pub(crate) fn extract_window_id_from_entry(entry: &Value) -> Option<(String, Option<u64>)> {
    for key in ["id", "windowId"] {
        if let Some(id) = entry.get(key).and_then(Value::as_u64) {
            return Some((id.to_string(), Some(id)));
        }
        if let Some(id) = entry.get(key).and_then(Value::as_i64).filter(|n| *n >= 0) {
            let as_u64 = id as u64;
            return Some((as_u64.to_string(), Some(as_u64)));
        }
        if let Some(id) = entry
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let numeric = id.parse::<u64>().ok();
            return Some((sanitize_window_id(id), numeric));
        }
    }
    None
}

/// Extract the canonical native window ID for `target_index` from a provider
/// `listWindows` response (`{"windows": [{"index": 0, "id": 555, ...}]}`).
pub fn canonical_window_id_from_list(
    windows_response: &Value,
    target_index: u64,
) -> Option<String> {
    let windows = windows_response.get("windows").and_then(Value::as_array)?;
    let matched = windows
        .iter()
        .find(|w| w.get("index").and_then(Value::as_u64) == Some(target_index))
        .or_else(|| {
            usize::try_from(target_index)
                .ok()
                .and_then(|idx| windows.get(idx))
                .filter(|w| w.get("index").is_none())
        })?;
    extract_window_id_from_entry(matched).map(|(key, _)| key)
}

/// Select the best matching window entry from a `listWindows` response using
/// `windowTitle`, explicit `windowIndex`, or focused/main/onscreen preference
/// (mirroring native macOS scoring rather than blindly assuming index 0).
fn select_window_from_list<'a>(windows_response: &'a Value, params: &Value) -> Option<&'a Value> {
    let windows = windows_response.get("windows").and_then(Value::as_array)?;
    if windows.is_empty() {
        return None;
    }

    if let Some(needle) = params
        .get("windowTitle")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let needle_lower = needle.to_ascii_lowercase();
        if let Some(exact) = windows.iter().find(|w| {
            w.get("title")
                .and_then(Value::as_str)
                .is_some_and(|t| t.trim().eq_ignore_ascii_case(needle))
        }) {
            return Some(exact);
        }
        if let Some(sub) = windows.iter().find(|w| {
            w.get("title")
                .and_then(Value::as_str)
                .is_some_and(|t| t.to_ascii_lowercase().contains(&needle_lower))
        }) {
            return Some(sub);
        }
        // Explicit `windowTitle` matched no candidate: fail closed (return None)
        // rather than falling back and pinning an unrelated window.
        return None;
    }

    if let Some(target_index) = params.get("windowIndex").and_then(Value::as_u64) {
        return windows
            .iter()
            .find(|w| w.get("index").and_then(Value::as_u64) == Some(target_index))
            .or_else(|| {
                usize::try_from(target_index)
                    .ok()
                    .and_then(|idx| windows.get(idx))
                    .filter(|w| w.get("index").is_none())
            });
    }

    // No explicit selector: prefer focused / main / frontmost / on-screen window.
    windows
        .iter()
        .find(|w| {
            w.get("isFocused").and_then(Value::as_bool) == Some(true)
                || w.get("focused").and_then(Value::as_bool) == Some(true)
                || w.get("isMain").and_then(Value::as_bool) == Some(true)
                || w.get("main").and_then(Value::as_bool) == Some(true)
                || w.get("isFrontmost").and_then(Value::as_bool) == Some(true)
        })
        .or_else(|| {
            windows.iter().find(|w| {
                w.get("isOnScreen").and_then(Value::as_bool) == Some(true)
                    || w.get("isOffscreen").and_then(Value::as_bool) == Some(false)
            })
        })
        .or_else(|| windows.first())
}

/// Resolve both the canonical lease key and optional numeric native `windowId`
/// so callers can pin `windowId` onto the outgoing action params and prevent
/// window reordering during lease/HID waits from redirecting the action.
pub fn resolve_window_target(
    params: &Value,
    resolve_windows: impl FnOnce(&str) -> Option<Value>,
) -> (String, Option<u64>) {
    if let Some(id) = params.get("windowId").and_then(Value::as_u64) {
        return (id.to_string(), Some(id));
    }
    if let Some(id) = params
        .get("windowId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return (sanitize_window_id(id), id.parse::<u64>().ok());
    }
    if let Some(app) = params
        .get("app")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(windows_response) = resolve_windows(app) {
            if let Some(matched) = select_window_from_list(&windows_response, params) {
                if let Some((canonical_id, numeric_id)) = extract_window_id_from_entry(matched) {
                    return (canonical_id, numeric_id);
                }
            }
        }
    }
    (window_key_from_params(params), None)
}

/// Resolve a canonical window lease key from `params`.
///
/// If `params` already provides `windowId`, returns it directly. Otherwise,
/// resolves `(app, windowTitle / windowIndex / focused)` through
/// `resolve_windows` to the window's canonical native `windowId` so callers
/// targeting the same physical window contend on the exact same `flock` file.
pub fn resolve_window_key(
    params: &Value,
    resolve_windows: impl FnOnce(&str) -> Option<Value>,
) -> String {
    resolve_window_target(params, resolve_windows).0
}

/// Derive a stable, filesystem-safe window lease identifier from action params.
///
/// When `windowId` is provided, uses that numeric ID verbatim so the lock path
/// is `<lock_dir>/win-<window_id>.lock`. Otherwise falls back to a sanitized
/// `app` + optional `windowIndex` key so concurrent agents targeting the same
/// app window still serialize cleanly.
pub fn window_key_from_params(params: &Value) -> String {
    if let Some(id) = params.get("windowId").and_then(Value::as_u64) {
        return id.to_string();
    }
    if let Some(id) = params
        .get("windowId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return sanitize_window_id(id);
    }
    let app = params
        .get("app")
        .and_then(Value::as_str)
        .map(sanitize_window_id)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "default".to_string());
    let index = params
        .get("windowIndex")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    format!("app-{app}-idx-{index}")
}

/// Sanitize an arbitrary window identifier into `[A-Za-z0-9._-]` (max 96 chars)
/// so lock file names can never contain path separators or traversal segments.
pub fn sanitize_window_id(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                ch
            } else {
                '-'
            }
        })
        .take(96)
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "unknown".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Full path of the lock file for `window_id` inside `lock_dir`.
pub fn lock_file_path(lock_dir: &Path, window_id: &str) -> PathBuf {
    let safe_id = sanitize_window_id(window_id);
    lock_dir.join(format!("win-{safe_id}.lock"))
}

/// Ensure the lock directory exists, is not a symlink, is owned by the current
/// effective UID on Unix, and has restrictive `0700` permissions.
fn ensure_lock_dir(lock_dir: &Path) -> Result<(), ComputerError> {
    match fs::symlink_metadata(lock_dir) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                let mut builder = fs::DirBuilder::new();
                builder.recursive(true).mode(0o700);
                if let Err(e) = builder.create(lock_dir) {
                    if e.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(ComputerError::accessibility(format!(
                            "create window lease directory: {e}"
                        )));
                    }
                }
            }
            #[cfg(not(unix))]
            {
                if let Err(e) = fs::create_dir_all(lock_dir) {
                    if e.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(ComputerError::accessibility(format!(
                            "create window lease directory: {e}"
                        )));
                    }
                }
            }
        }
        Err(err) => {
            return Err(ComputerError::accessibility(format!(
                "inspect window lease directory: {err}"
            )));
        }
        Ok(_) => {}
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = fs::symlink_metadata(lock_dir).map_err(|e| {
            ComputerError::accessibility(format!("inspect window lease directory: {e}"))
        })?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(ComputerError::accessibility(
                "window lease directory must be a real directory, not a symlink",
            ));
        }
        // SAFETY: `geteuid()` has no preconditions and always succeeds.
        let expected_uid = unsafe { libc::geteuid() };
        if meta.uid() != expected_uid {
            return Err(ComputerError::accessibility(format!(
                "window lease directory '{}' is owned by uid {}, expected uid {expected_uid}",
                lock_dir.display(),
                meta.uid()
            )));
        }
        fs::set_permissions(lock_dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            ComputerError::accessibility(format!("restrict window lease directory permissions: {e}"))
        })?;
    }
    Ok(())
}

/// Open or create the lock file with `0600` permissions on Unix without
/// following symlinks, verifying ownership and enforcing `0600` on the fd.
fn open_lock_file(path: &Path) -> Result<File, ComputerError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return Err(ComputerError::accessibility(
                    "refusing to open symlinked window lease file",
                ));
            }
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|e| {
                ComputerError::accessibility(format!("open window lease file: {e}"))
            })?;
        let meta = file.metadata().map_err(|e| {
            ComputerError::accessibility(format!("inspect window lease file: {e}"))
        })?;
        if !meta.is_file() {
            return Err(ComputerError::accessibility(
                "window lease file must be a regular file",
            ));
        }
        // SAFETY: `geteuid()` has no preconditions and always succeeds.
        let expected_uid = unsafe { libc::geteuid() };
        if meta.uid() != expected_uid {
            return Err(ComputerError::accessibility(format!(
                "window lease file '{}' is owned by uid {}, expected uid {expected_uid}",
                path.display(),
                meta.uid()
            )));
        }
        file.set_permissions(fs::Permissions::from_mode(0o600)).map_err(|e| {
            ComputerError::accessibility(format!("restrict window lease file permissions: {e}"))
        })?;
        Ok(file)
    }
    #[cfg(not(unix))]
    {
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)
            .map_err(|e| ComputerError::accessibility(format!("open window lease file: {e}")))
    }
}

fn read_holder_metadata(path: &Path) -> Option<LeaseMetadata> {
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .ok()?
    };
    #[cfg(not(unix))]
    let mut file = File::open(path).ok()?;
    let mut buf = String::new();
    file.read_to_string(&mut buf).ok()?;
    serde_json::from_str::<LeaseMetadata>(buf.trim()).ok()
}

fn write_holder_metadata(file: &mut File, meta: &LeaseMetadata) -> Result<(), ComputerError> {
    let payload = serde_json::to_vec(meta)
        .map_err(|e| ComputerError::accessibility(format!("encode window lease metadata: {e}")))?;
    file.set_len(0)
        .and_then(|_| file.seek(SeekFrom::Start(0)))
        .and_then(|_| file.write_all(&payload))
        .and_then(|_| file.flush())
        .map_err(|e| ComputerError::accessibility(format!("write window lease metadata: {e}")))
}

#[cfg(not(unix))]
mod fallback_registry {
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};

    use super::LeaseMetadata;

    fn table() -> &'static Mutex<HashMap<PathBuf, LeaseMetadata>> {
        static TABLE: OnceLock<Mutex<HashMap<PathBuf, LeaseMetadata>>> = OnceLock::new();
        TABLE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub(super) fn try_lock(path: &PathBuf, meta: LeaseMetadata) -> Result<(), Option<LeaseMetadata>> {
        let mut guard = table().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get(path) {
            return Err(Some(existing.clone()));
        }
        guard.insert(path.clone(), meta);
        Ok(())
    }

    pub(super) fn unlock(path: &PathBuf) {
        let mut guard = table().lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(path);
    }
}

/// An active exclusive lease over one desktop window.
///
/// Dropping this guard releases the underlying `flock(2)` advisory lock
/// immediately so waiting or subsequent agents can proceed.
pub struct WindowLease {
    window_id: String,
    path: PathBuf,
    /// Holds the `flock(2)` lock. Elsewhere the lease is a row in `fallback_registry`.
    #[cfg(unix)]
    file: File,
    metadata: LeaseMetadata,
    waited: bool,
}

impl WindowLease {
    /// Acquire a per-window exclusive lease using the default configuration.
    pub fn acquire(window_id: &str) -> Result<Self, ComputerError> {
        Self::acquire_with_config(window_id, &LeaseConfig::default())
    }

    /// Acquire a per-window exclusive lease using `config`.
    ///
    /// Uses non-blocking `flock(LOCK_EX | LOCK_NB)` with bounded retry up to
    /// `config.wait_timeout`. Returns `window_busy` with the active holder's
    /// PID and timestamp if the lease remains contended.
    pub fn acquire_with_config(
        window_id: &str,
        config: &LeaseConfig,
    ) -> Result<Self, ComputerError> {
        let safe_id = sanitize_window_id(window_id);
        ensure_lock_dir(&config.lock_dir)?;
        let path = lock_file_path(&config.lock_dir, &safe_id);
        let mut file = open_lock_file(&path)?;

        let started = Instant::now();
        let poll = config.poll_interval.max(Duration::from_millis(1));
        let mut waited = false;
        let desired_meta = LeaseMetadata {
            pid: std::process::id(),
            window_id: safe_id.clone(),
            acquired_at: Utc::now().to_rfc3339(),
        };

        loop {
            match try_lock_exclusive(&file, &path, &desired_meta) {
                Ok(()) => {
                    write_holder_metadata(&mut file, &desired_meta)?;
                    return Ok(Self {
                        window_id: safe_id,
                        path,
                        #[cfg(unix)]
                        file,
                        metadata: desired_meta,
                        waited,
                    });
                }
                Err(TryLockErr::Busy(holder_hint)) => {
                    if started.elapsed() >= config.wait_timeout {
                        let holder = holder_hint.or_else(|| read_holder_metadata(&path));
                        return Err(window_busy_error(&safe_id, holder.as_ref()));
                    }
                    waited = true;
                    let remaining = config.wait_timeout.saturating_sub(started.elapsed());
                    std::thread::sleep(poll.min(remaining));
                }
                #[cfg(unix)]
                Err(TryLockErr::Io(err)) => {
                    return Err(ComputerError::accessibility(format!(
                        "acquire window lease for '{safe_id}': {err}"
                    )));
                }
            }
        }
    }

    pub fn window_id(&self) -> &str {
        &self.window_id
    }

    pub fn lock_path(&self) -> &Path {
        &self.path
    }

    pub fn metadata(&self) -> &LeaseMetadata {
        &self.metadata
    }

    /// True if acquiring this lease had to wait at least one retry cycle for
    /// a contending holder to release it.
    pub fn waited(&self) -> bool {
        self.waited
    }
}

impl Drop for WindowLease {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            // SAFETY: `self.file` owns a valid open file descriptor.
            unsafe {
                libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
        #[cfg(not(unix))]
        {
            fallback_registry::unlock(&self.path);
        }
    }
}

enum TryLockErr {
    Busy(Option<LeaseMetadata>),
    #[cfg(unix)]
    Io(std::io::Error),
}

#[cfg(unix)]
fn try_lock_exclusive(
    file: &File,
    _path: &Path,
    _meta: &LeaseMetadata,
) -> Result<(), TryLockErr> {
    use std::os::fd::AsRawFd;
    // SAFETY: `file` owns a valid open file descriptor; `LOCK_EX | LOCK_NB`
    // attempts a non-blocking advisory exclusive lock.
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(code) if code == libc::EWOULDBLOCK || code == libc::EAGAIN => {
            Err(TryLockErr::Busy(None))
        }
        _ => Err(TryLockErr::Io(err)),
    }
}

#[cfg(not(unix))]
fn try_lock_exclusive(
    _file: &File,
    path: &Path,
    meta: &LeaseMetadata,
) -> Result<(), TryLockErr> {
    fallback_registry::try_lock(&path.to_path_buf(), meta.clone()).map_err(TryLockErr::Busy)
}

fn window_busy_error(window_id: &str, holder: Option<&LeaseMetadata>) -> ComputerError {
    let detail = match holder {
        Some(meta) => format!(
            "Window '{window_id}' is busy (held by pid {} since {}). Retry once the active computer-use action finishes.",
            meta.pid, meta.acquired_at
        ),
        None => format!(
            "Window '{window_id}' is currently locked by another computer-use action. Retry shortly."
        ),
    };
    ComputerError::new(WINDOW_BUSY_CODE, detail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn acquires_contends_and_releases_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = LeaseConfig {
            lock_dir: dir.path().join(LOCK_SUBDIR_NAME),
            wait_timeout: Duration::from_millis(40),
            poll_interval: Duration::from_millis(10),
        };

        let lease = WindowLease::acquire_with_config("4242", &cfg).unwrap();
        assert_eq!(lease.window_id(), "4242");
        assert_eq!(lease.metadata().pid, std::process::id());
        assert!(lease.lock_path().ends_with("win-4242.lock"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(lease.lock_path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "lock file must be 0600");
        }

        // Second concurrent acquire on the same window fails with retryable `window_busy`
        // carrying holder PID and timestamp.
        let err = WindowLease::acquire_with_config("4242", &cfg)
            .err()
            .expect("second lock on same window should contend");
        assert_eq!(err.code, WINDOW_BUSY_CODE);
        assert!(err.message.contains(&std::process::id().to_string()));
        assert!(err.message.contains(&lease.metadata().acquired_at));

        // Unrelated window acquires without contention.
        let other = WindowLease::acquire_with_config("9999", &cfg).unwrap();
        assert_eq!(other.window_id(), "9999");
        drop(other);

        // Dropping first lease releases flock immediately.
        drop(lease);
        let reacquired = WindowLease::acquire_with_config("4242", &cfg).unwrap();
        assert_eq!(reacquired.window_id(), "4242");
    }

    #[test]
    fn bounded_wait_succeeds_when_holder_releases_in_time() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = LeaseConfig {
            lock_dir: dir.path().join(LOCK_SUBDIR_NAME),
            wait_timeout: Duration::from_millis(500),
            poll_interval: Duration::from_millis(10),
        };

        let lease = WindowLease::acquire_with_config("77", &cfg).unwrap();
        let cfg_clone = cfg.clone();
        let waiter = std::thread::spawn(move || WindowLease::acquire_with_config("77", &cfg_clone));

        std::thread::sleep(Duration::from_millis(60));
        drop(lease);

        let acquired = waiter.join().unwrap().expect("waiter should acquire after release");
        assert_eq!(acquired.window_id(), "77");
    }

    #[test]
    fn window_key_derivation_handles_numeric_and_app_fallback_safely() {
        assert_eq!(window_key_from_params(&json!({"app": "Safari", "windowId": 108})), "108");
        assert_eq!(
            window_key_from_params(&json!({"app": "com.apple.Safari", "windowIndex": 2})),
            "app-com-apple-Safari-idx-2"
        );
        // Traversal characters are sanitized away.
        assert_eq!(sanitize_window_id("../../etc/passwd"), "etc-passwd");
    }

    #[test]
    fn resolve_window_key_maps_app_and_index_to_canonical_native_window_id() {
        let windows_list = json!({
            "app": { "name": "Safari" },
            "windows": [
                { "index": 0, "id": 555, "title": "Main" },
                { "index": 1, "id": 777, "title": "Docs" }
            ]
        });

        let by_id = resolve_window_key(&json!({"app": "Safari", "windowId": 555}), |_| {
            panic!("explicit windowId should not invoke listWindows");
        });
        let by_index_zero =
            resolve_window_key(&json!({"app": "Safari", "windowIndex": 0}), |app| {
                assert_eq!(app, "Safari");
                Some(windows_list.clone())
            });
        let by_default_index = resolve_window_key(&json!({"app": "Safari"}), |_| {
            Some(windows_list.clone())
        });
        let by_index_one =
            resolve_window_key(&json!({"app": "Safari", "windowIndex": 1}), |_| {
                Some(windows_list.clone())
            });

        assert_eq!(by_id, "555");
        assert_eq!(by_index_zero, "555");
        assert_eq!(by_default_index, "555");
        assert_eq!(by_index_one, "777");
    }

    #[test]
    fn default_lock_dir_uses_private_per_user_location_and_rejects_symlinks() {
        // A path without a drive is not absolute on Windows.
        let xdg = Path::new(if cfg!(windows) { r"C:\run\user\1000" } else { "/run/user/1000" });
        let tmp = Path::new("/tmp");
        assert_eq!(
            resolve_default_lock_dir(Some(xdg), tmp, Some(1000)),
            xdg.join("terminalx-cua-locks")
        );
        // Relative XDG_RUNTIME_DIR is ignored; falls back to per-uid temp subdir.
        assert_eq!(
            resolve_default_lock_dir(Some(Path::new("relative/dir")), tmp, Some(1000)),
            PathBuf::from("/tmp/terminalx-cua-locks-1000")
        );
        assert_eq!(
            resolve_default_lock_dir(None, tmp, Some(501)),
            PathBuf::from("/tmp/terminalx-cua-locks-501")
        );
        assert_eq!(
            resolve_default_lock_dir(None, tmp, None),
            PathBuf::from("/tmp/terminalx-cua-locks")
        );

        #[cfg(unix)]
        {
            // Default lock dir on Unix includes per-user scoping (either XDG_RUNTIME_DIR or -<uid>).
            let actual = default_lock_dir();
            let uid = unsafe { libc::geteuid() };
            let name = actual.file_name().unwrap().to_string_lossy();
            assert!(name == LOCK_SUBDIR_NAME || name == format!("{LOCK_SUBDIR_NAME}-{uid}"));

            // Symlinked lock directory is refused.
            let dir = tempfile::tempdir().unwrap();
            let real_target = dir.path().join("real");
            fs::create_dir(&real_target).unwrap();
            let symlink_dir = dir.path().join("link-locks");
            std::os::unix::fs::symlink(&real_target, &symlink_dir).unwrap();
            let cfg = LeaseConfig {
                lock_dir: symlink_dir,
                wait_timeout: Duration::from_millis(10),
                poll_interval: Duration::from_millis(5),
            };
            let err = WindowLease::acquire_with_config("123", &cfg)
                .err()
                .expect("symlinked lock dir must be rejected");
            assert!(err.message.contains("symlink"));
        }
    }
}
