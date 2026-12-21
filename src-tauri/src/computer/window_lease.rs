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

/// Default per-window lock directory (`<temp_dir>/terminalx-cua-locks`).
pub fn default_lock_dir() -> PathBuf {
    std::env::temp_dir().join(LOCK_SUBDIR_NAME)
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

/// Ensure the lock directory exists with restrictive `0700` permissions on Unix.
fn ensure_lock_dir(lock_dir: &Path) -> Result<(), ComputerError> {
    if !lock_dir.exists() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(lock_dir).map_err(|e| {
                ComputerError::accessibility(format!("create window lease directory: {e}"))
            })?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir_all(lock_dir).map_err(|e| {
                ComputerError::accessibility(format!("create window lease directory: {e}"))
            })?;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::symlink_metadata(lock_dir).map_err(|e| {
            ComputerError::accessibility(format!("inspect window lease directory: {e}"))
        })?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(ComputerError::accessibility(
                "window lease directory must be a real directory, not a symlink",
            ));
        }
        let _ = fs::set_permissions(lock_dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Open or create the lock file with `0600` permissions on Unix without
/// following symlinks.
fn open_lock_file(path: &Path) -> Result<File, ComputerError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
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
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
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
    file: File,
    metadata: LeaseMetadata,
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
                        file,
                        metadata: desired_meta,
                    });
                }
                Err(TryLockErr::Busy(holder_hint)) => {
                    if started.elapsed() >= config.wait_timeout {
                        let holder = holder_hint.or_else(|| read_holder_metadata(&path));
                        return Err(window_busy_error(&safe_id, holder.as_ref()));
                    }
                    let remaining = config.wait_timeout.saturating_sub(started.elapsed());
                    std::thread::sleep(poll.min(remaining));
                }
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
}
