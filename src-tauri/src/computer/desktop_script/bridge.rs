//! Persistent NDJSON worker bridge with one-shot CLI fallback.
use std::fs::File;
#[cfg(unix)]
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;

use super::super::ComputerError;

const TIMEOUT: Duration = Duration::from_secs(30);
const KILL_GRACE: Duration = Duration::from_secs(1);
const SHUTDOWN_EOF_GRACE: Duration = Duration::from_millis(200);
const MAX_OUTPUT: u64 = 20 * 1024 * 1024;
const MAX_STDERR_CAPTURE: usize = 1024 * 1024;
pub const PATH_ENV: &str = "TERMINALX_COMPUTER_DESKTOP_SCRIPT_PROVIDER_PATH";

#[derive(Clone, Copy)]
pub enum Platform {
    Linux,
    Windows,
}

impl Platform {
    pub fn current() -> Option<Self> {
        match std::env::consts::OS {
            "linux" => Some(Self::Linux),
            "windows" => Some(Self::Windows),
            _ => None,
        }
    }

    fn resource(self) -> &'static str {
        match self {
            Self::Linux => "computer-use-linux/runtime.py",
            Self::Windows => "computer-use-windows/runtime.ps1",
        }
    }

    fn command(self) -> Command {
        match self {
            Self::Linux => {
                let mut command = Command::new("python3");
                command.arg("-c").arg(include_str!(
                    "../../../../native/computer-use-linux/launcher.py"
                ));
                command
            }
            Self::Windows => {
                // Windows PowerShell ships with Windows 10/11, in System32; a pwsh-only install
                // is accepted from the folders programs are trusted from. Always by full path,
                // never whichever program of that name comes first on `PATH`. Without either,
                // [`call`] refuses before this runs.
                #[cfg(windows)]
                let program = windows_powershell()
                    .unwrap_or_else(|| crate::binpath::system32_dir().join(r"WindowsPowerShell\v1.0\powershell.exe"));
                #[cfg(not(windows))]
                let program = PathBuf::from("pwsh");
                let mut command = Command::new(program);
                command.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                ]);
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
                }
                command
            }
        }
    }

    fn worker_command(self, script: &Path) -> Command {
        let mut command = self.command();
        match self {
            Self::Linux => {
                command.arg("--worker").arg(script);
            }
            Self::Windows => {
                command.arg(script).arg("-Worker");
            }
        }
        command
    }
}

pub fn script_candidates(platform: Platform, resources: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(path) = std::env::var_os(PATH_ENV) {
        paths.push(PathBuf::from(path));
    }
    if let Some(resources) = resources {
        paths.push(resources.join(platform.resource()));
    }
    if cfg!(debug_assertions) {
        paths.push(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../native")
                .join(platform.resource()),
        );
    }
    paths
}

pub fn script_path(platform: Platform, resources: Option<&Path>) -> Option<PathBuf> {
    script_candidates(platform, resources)
        .into_iter()
        .find(|path| path.is_file())
}

#[allow(dead_code)]
pub fn call(platform: Platform, script: &Path, request: &Value) -> Result<Value, ComputerError> {
    ensure_platform_runtime(platform)?;
    execute(platform.command(), script, request, TIMEOUT, None)
}

fn ensure_platform_runtime(platform: Platform) -> Result<(), ComputerError> {
    #[cfg(windows)]
    if matches!(platform, Platform::Windows) && windows_powershell().is_none() {
        return Err(ComputerError::new(
            "unsupported_capability",
            "Windows Computer Use runs in Windows PowerShell, and powershell.exe is missing from System32 (and no PowerShell 7 pwsh.exe was found). Restore Windows PowerShell, or install PowerShell 7, then retry.",
        ));
    }
    #[cfg(not(windows))]
    let _ = platform;
    Ok(())
}

enum LineRead {
    Line(Vec<u8>),
    Eof,
    ExceededLimit,
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> std::io::Result<LineRead> {
    let mut line = Vec::new();
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(if line.is_empty() {
                LineRead::Eof
            } else {
                LineRead::Line(line)
            });
        }
        if let Some(pos) = chunk.iter().position(|&b| b == b'\n') {
            if line.len().saturating_add(pos) > max_bytes {
                reader.consume(pos + 1);
                return Ok(LineRead::ExceededLimit);
            }
            line.extend_from_slice(&chunk[..pos]);
            reader.consume(pos + 1);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(LineRead::Line(line));
        }
        let len = chunk.len();
        if line.len().saturating_add(len) > max_bytes {
            reader.consume(len);
            return Ok(LineRead::ExceededLimit);
        }
        line.extend_from_slice(chunk);
        reader.consume(len);
    }
}

struct ActiveWorker {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: mpsc::Receiver<std::io::Result<LineRead>>,
    stderr_buf: Arc<Mutex<Vec<u8>>>,
    stderr_done: Arc<(Mutex<bool>, Condvar)>,
    reaped: bool,
}

impl ActiveWorker {
    fn spawn(mut command: Command) -> Result<Self, ComputerError> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| map_error(&error.to_string()))?;
        let stdin = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| ComputerError::accessibility("desktop provider stdout pipe missing"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| ComputerError::accessibility("desktop provider stderr pipe missing"))?;

        let (tx, rx) = mpsc::sync_channel::<std::io::Result<LineRead>>(4);
        std::thread::Builder::new()
            .name("tx-cu-worker-stdout".into())
            .spawn(move || {
                let mut reader = BufReader::with_capacity(64 * 1024, stdout);
                loop {
                    let result = read_bounded_line(&mut reader, MAX_OUTPUT as usize);
                    let stop = matches!(
                        result,
                        Ok(LineRead::Eof) | Ok(LineRead::ExceededLimit) | Err(_)
                    );
                    if tx.send(result).is_err() || stop {
                        break;
                    }
                }
            })
            .map_err(io_error)?;

        let stderr_buf = Arc::new(Mutex::new(Vec::new()));
        let stderr_done = Arc::new((Mutex::new(false), Condvar::new()));
        let stderr_buf_clone = Arc::clone(&stderr_buf);
        let stderr_done_clone = Arc::clone(&stderr_done);
        std::thread::Builder::new()
            .name("tx-cu-worker-stderr".into())
            .spawn(move || {
                let mut reader = stderr;
                let mut chunk = [0u8; 8192];
                loop {
                    match reader.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut guard = stderr_buf_clone
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            let remaining = MAX_STDERR_CAPTURE.saturating_sub(guard.len());
                            if remaining > 0 {
                                guard.extend_from_slice(&chunk[..n.min(remaining)]);
                            }
                        }
                    }
                }
                let (lock, cvar) = &*stderr_done_clone;
                let mut done = lock
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *done = true;
                cvar.notify_all();
            })
            .map_err(io_error)?;

        Ok(Self {
            child,
            stdin,
            rx,
            stderr_buf,
            stderr_done,
            reaped: false,
        })
    }

    fn is_dead(&mut self) -> bool {
        if self.reaped {
            return true;
        }
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            self.reaped = true;
            return true;
        }
        false
    }

    fn write_request(&mut self, payload: &[u8]) -> std::io::Result<()> {
        let stdin = self.stdin.as_mut().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::BrokenPipe, "worker stdin closed")
        })?;
        stdin.write_all(payload)?;
        stdin.flush()
    }

    fn current_stderr(&self) -> String {
        let guard = self
            .stderr_buf
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        String::from_utf8_lossy(&guard).into_owned()
    }

    fn clear_stderr(&self) {
        let mut guard = self
            .stderr_buf
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.clear();
    }

    fn reap_and_collect_stderr(mut self) -> String {
        self.stdin.take();
        if !self.reaped {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                self.reaped = true;
            } else {
                // Give a crashing process a brief window to finish exiting on its own
                // before forcing SIGTERM/SIGKILL so its exit status and stderr flush.
                let deadline = Instant::now() + SHUTDOWN_EOF_GRACE;
                while Instant::now() < deadline {
                    if matches!(self.child.try_wait(), Ok(Some(_))) {
                        self.reaped = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }
                if !self.reaped {
                    terminate(&mut self.child);
                    self.reaped = true;
                }
            }
        }
        let (lock, cvar) = &*self.stderr_done;
        let done = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !*done {
            let _ = cvar.wait_timeout(done, Duration::from_millis(100));
        }
        self.current_stderr()
    }

    fn shutdown_gracefully(mut self) {
        self.stdin.take();
        if !self.reaped {
            let deadline = Instant::now() + SHUTDOWN_EOF_GRACE;
            while Instant::now() < deadline {
                if matches!(self.child.try_wait(), Ok(Some(_))) {
                    self.reaped = true;
                    return;
                }
                std::thread::sleep(Duration::from_millis(2));
            }
            terminate(&mut self.child);
            self.reaped = true;
        }
    }

    fn kill_and_reap(mut self) {
        self.stdin.take();
        if !self.reaped {
            terminate(&mut self.child);
            self.reaped = true;
        }
    }
}

impl Drop for ActiveWorker {
    fn drop(&mut self) {
        self.stdin.take();
        if !self.reaped {
            terminate(&mut self.child);
            self.reaped = true;
        }
    }
}

/// Long-lived NDJSON desktop provider worker with lazy spawn, 30s per-request
/// timeout, 20 MiB response cap, automatic respawn after crash/timeout/EOF,
/// and synchronous kill/reap on `shutdown()` and `Drop`.
pub struct PersistentWorker {
    platform: Platform,
    script: PathBuf,
    timeout: Duration,
    active: Option<ActiveWorker>,
}

impl PersistentWorker {
    pub fn new(platform: Platform, script: PathBuf) -> Self {
        Self {
            platform,
            script,
            timeout: TIMEOUT,
            active: None,
        }
    }

    #[cfg(test)]
    pub fn with_timeout(platform: Platform, script: PathBuf, timeout: Duration) -> Self {
        Self {
            platform,
            script,
            timeout,
            active: None,
        }
    }

    #[cfg(test)]
    pub fn worker_pid(&self) -> Option<u32> {
        self.active.as_ref().map(|w| w.child.id())
    }

    pub fn shutdown(&mut self) {
        if let Some(worker) = self.active.take() {
            worker.shutdown_gracefully();
        }
    }

    pub fn call(&mut self, request: &Value) -> Result<Value, ComputerError> {
        ensure_platform_runtime(self.platform)?;
        let mut payload =
            serde_json::to_vec(request).map_err(|e| ComputerError::accessibility(e.to_string()))?;
        payload.push(b'\n');

        // Discard a worker that already exited while idle before attempting I/O.
        if let Some(worker) = self.active.as_mut() {
            if worker.is_dead() {
                self.active.take();
            }
        }

        let mut reused = self.active.is_some();
        if self.active.is_none() {
            self.active = Some(ActiveWorker::spawn(
                self.platform.worker_command(&self.script),
            )?);
        }

        let write_result = self.active.as_mut().unwrap().write_request(&payload);
        if write_result.is_err() && reused {
            // Idle worker died right before write: reap and respawn once.
            if let Some(dead) = self.active.take() {
                dead.kill_and_reap();
            }
            reused = false;
            self.active = Some(ActiveWorker::spawn(
                self.platform.worker_command(&self.script),
            )?);
            if let Err(err) = self.active.as_mut().unwrap().write_request(&payload) {
                let stderr = self
                    .active
                    .take()
                    .map(ActiveWorker::reap_and_collect_stderr)
                    .unwrap_or_default();
                return Err(if stderr.trim().is_empty() {
                    io_error(err)
                } else {
                    map_error(&stderr)
                });
            }
        } else if let Err(err) = write_result {
            let stderr = self
                .active
                .take()
                .map(ActiveWorker::reap_and_collect_stderr)
                .unwrap_or_default();
            return Err(if stderr.trim().is_empty() {
                io_error(err)
            } else {
                map_error(&stderr)
            });
        }
        let _ = reused;

        let recv = self
            .active
            .as_ref()
            .unwrap()
            .rx
            .recv_timeout(self.timeout);
        match recv {
            Ok(Ok(LineRead::Line(bytes))) => {
                let text = String::from_utf8_lossy(&bytes);
                let trimmed = text.trim_start_matches('\u{feff}');
                let response: Value = match serde_json::from_str(trimmed) {
                    Ok(val) => val,
                    Err(e) => {
                        if let Some(worker) = self.active.take() {
                            worker.kill_and_reap();
                        }
                        return Err(ComputerError::accessibility(format!(
                            "desktop provider returned invalid JSON: {e}"
                        )));
                    }
                };
                let stderr = self
                    .active
                    .as_ref()
                    .map(ActiveWorker::current_stderr)
                    .unwrap_or_default();
                if let Some(worker) = self.active.as_ref() {
                    worker.clear_stderr();
                }
                if response["ok"] != true {
                    return Err(map_error(response["error"].as_str().unwrap_or(&stderr)));
                }
                Ok(response)
            }
            Ok(Ok(LineRead::ExceededLimit)) => {
                if let Some(worker) = self.active.take() {
                    worker.kill_and_reap();
                }
                Err(ComputerError::accessibility(
                    "desktop provider output exceeded 20 MiB",
                ))
            }
            Ok(Ok(LineRead::Eof)) | Err(RecvTimeoutError::Disconnected) => {
                let stderr = self
                    .active
                    .take()
                    .map(ActiveWorker::reap_and_collect_stderr)
                    .unwrap_or_default();
                Err(map_error(&stderr))
            }
            Ok(Err(err)) => {
                if let Some(worker) = self.active.take() {
                    worker.kill_and_reap();
                }
                Err(io_error(err))
            }
            Err(RecvTimeoutError::Timeout) => {
                if let Some(worker) = self.active.take() {
                    worker.kill_and_reap();
                }
                Err(ComputerError::new(
                    "action_timeout",
                    format!(
                        "desktop provider timed out after {}ms",
                        self.timeout.as_millis()
                    ),
                ))
            }
        }
    }
}

impl Drop for PersistentWorker {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Windows PowerShell from System32, else PowerShell 7 from the folders programs are trusted from.
#[cfg(windows)]
fn windows_powershell() -> Option<PathBuf> {
    crate::binpath::system_tool("powershell").or_else(|| crate::binpath::find("pwsh"))
}

fn io_error(error: std::io::Error) -> ComputerError {
    ComputerError::accessibility(format!("desktop provider I/O failed: {error}"))
}

#[allow(dead_code)]
fn private_file(path: &Path) -> std::io::Result<File> {
    #[cfg(windows)]
    if path.exists() {
        return Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "the operation file exists"));
    }
    #[cfg(windows)]
    return crate::win::fs::create_private(path, true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true).mode(0o600);
        options.open(path)
    }
}

/// Drop kills/reaps before the operation directory is removed, including on I/O errors.
#[allow(dead_code)]
struct RunningChild(Child);
impl Drop for RunningChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn terminate(child: &mut Child) {
    #[cfg(unix)]
    {
        // try_wait is deliberately not called between timeout and SIGTERM: an
        // unreaped child retains its pid, so this cannot signal a reused pid.
        unsafe {
            libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + KILL_GRACE;
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    #[cfg(not(unix))]
    let _ = KILL_GRACE;
    let _ = child.kill();
    let _ = child.wait();
}

#[allow(dead_code)]
fn execute(
    command: Command,
    script: &Path,
    request: &Value,
    timeout: Duration,
    temp_root: Option<&Path>,
) -> Result<Value, ComputerError> {
    execute_observed(command, script, request, timeout, temp_root, |_| {})
}

#[allow(dead_code)]
fn execute_observed(
    mut command: Command,
    script: &Path,
    request: &Value,
    timeout: Duration,
    temp_root: Option<&Path>,
    spawned: impl FnOnce(&mut Child),
) -> Result<Value, ComputerError> {
    let mut builder = tempfile::Builder::new();
    builder.prefix("tx-cu-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    // Explicit permissions create owner-only directories on Unix. On Windows
    // each operation's directory is made in an owner-only folder of the temp
    // directory, whose access it inherits.
    let directory = match temp_root {
        Some(root) => builder.tempdir_in(root),
        #[cfg(windows)]
        None => crate::win::fs::private_temp("terminalx-computer-use").and_then(|base| builder.tempdir_in(base)),
        #[cfg(not(windows))]
        None => builder.tempdir(),
    }
    .map_err(io_error)?;
    let operation = directory.path().join("op.json");
    let out = directory.path().join("out");
    let err = directory.path().join("err");
    private_file(&operation)
        .map_err(io_error)?
        .write_all(
            &serde_json::to_vec(request)
                .map_err(|e| ComputerError::accessibility(e.to_string()))?,
        )
        .map_err(io_error)?;
    // File-backed output cannot deadlock a full pipe or leave reader threads
    // hung on inherited descriptors. Bound its size while the child runs.
    let stdout = private_file(&out).map_err(io_error)?;
    let stderr = private_file(&err).map_err(io_error)?;
    let mut child = RunningChild(
        command
            .arg(script)
            .arg(&operation)
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr)
            .spawn()
            .map_err(|error| map_error(&error.to_string()))?,
    );
    let deadline = Instant::now() + timeout;
    // The observer lets process-lifecycle tests establish child readiness.
    // The production caller does nothing here; startup counts toward timeout.
    spawned(&mut child.0);
    let status = loop {
        if std::fs::metadata(&out).map_err(io_error)?.len() > MAX_OUTPUT
            || std::fs::metadata(&err).map_err(io_error)?.len() > MAX_OUTPUT
        {
            terminate(&mut child.0);
            return Err(ComputerError::accessibility(
                "desktop provider output exceeded 20 MiB",
            ));
        }
        if let Some(status) = child.0.try_wait().map_err(io_error)? {
            break status;
        }
        if Instant::now() >= deadline {
            terminate(&mut child.0);
            return Err(ComputerError::new(
                "action_timeout",
                format!("desktop provider timed out after {}ms", timeout.as_millis()),
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let read = |path: &Path| -> Result<String, ComputerError> {
        let mut bytes = Vec::new();
        File::open(path)
            .map_err(io_error)?
            .take(MAX_OUTPUT + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        if bytes.len() as u64 > MAX_OUTPUT {
            return Err(ComputerError::accessibility(
                "desktop provider output exceeded 20 MiB",
            ));
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    };
    let stdout = read(&out)?;
    let stderr = read(&err)?;
    if !status.success() {
        return Err(map_error(if stderr.trim().is_empty() {
            &stdout
        } else {
            &stderr
        }));
    }
    let response: Value =
        serde_json::from_str(stdout.trim_start_matches('\u{feff}')).map_err(|e| {
            ComputerError::accessibility(format!("desktop provider returned invalid JSON: {e}"))
        })?;
    if response["ok"] != true {
        return Err(map_error(response["error"].as_str().unwrap_or(&stderr)));
    }
    Ok(response)
}

// Ordered exactly like Legacy: broad AT-SPI/session matching comes after
// specific argument, missing dependency, stale window, and screenshot errors.
static ERRORS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"own_app_protected|ownAppProtected", "own_app_protected"),
        (r"appNotFound|app not found", "app_not_found"),
        (r"appBlocked|app blocked", "app_blocked"),
        (r"unsupported capability|hotkey.*require|paste_text requires|modified clicks require xdotool|GDK is required for non-character key synthesis", "unsupported_capability"),
        (r"invalid_argument|out of window bounds|within target window bounds|must be non-negative|unsupported mouse button|unsupported scroll direction|unsupported (?:key|modifier)|windowId is not supported|must be a positive|must be a finite number|\b(?:x|y|from_x|from_y|to_x|to_y|pages|click_count|text|key|direction) is required\b", "invalid_argument"),
        (r"ModuleNotFoundError: No module named 'gi'|PyGObject|python3-gi", "missing_gi"),
        (r"not a valid secondary action|action.*not supported", "action_not_supported"),
        (r"value is not settable|not settable", "value_not_settable"),
        (r"stale element|fresh element index", "element_not_found"),
        (r"windowStale|window stale", "window_stale"),
        (r"window_not_focused|occluded by another window|no visible window owns screen coordinate|keyboard input requires.*window.*focused|target window.*focused", "window_not_focused"),
        (r"screenshot_failed|screenshot.*failed|screen recording|payload cap", "screenshot_failed"),
        (r"window_not_found|No top-level(?: AT-SPI| UI Automation)? window|has no (?:on-screen |accessibility )?window|could not match accessibility window|unknown window(?:_index| id)?", "window_not_found"),
        (r"permission|desktop session|DBUS|XDG_RUNTIME_DIR|AT-SPI", "permission_denied"),
        (r"element_not_found|stale element|fresh element index|unknown element_index|element \d+ is stale|element indexes require|element \d+ changed since|element \d+ is not in the current cached snapshot", "element_not_found"),
    ].into_iter().map(|(pattern, code)| (Regex::new(&format!("(?i){pattern}")).unwrap(), code)).collect()
});

pub fn map_error(message: &str) -> ComputerError {
    let message = match message.trim() {
        "" => "desktop provider failed",
        text => text,
    };
    for (pattern, code) in ERRORS.iter() {
        if pattern.is_match(message) {
            if *code == "missing_gi" {
                return ComputerError::new("unsupported_capability", "Linux Computer Use requires python3-gi and AT-SPI packages. Install python3-gi gir1.2-atspi-2.0 at-spi2-core, then retry.");
            }
            return ComputerError::new(code, message);
        }
    }
    ComputerError::accessibility(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_legacy_errors_in_priority_order() {
        for (text, code) in [
            ("own_app_protected: cannot operate TerminalX", "own_app_protected"),
            ("ownAppProtected", "own_app_protected"),
            ("appNotFound: editor", "app_not_found"),
            ("app blocked: Bitwarden", "app_blocked"),
            ("hotkey requires xdotool", "unsupported_capability"),
            ("unsupported mouse button", "invalid_argument"),
            ("invalid_argument: x and y are out of window bounds", "invalid_argument"),
            ("not a valid secondary action", "action_not_supported"),
            ("value is not settable", "value_not_settable"),
            ("stale element AT-SPI", "element_not_found"),
            ("windowStale", "window_stale"),
            (
                "keyboard input requires the window to be focused",
                "window_not_focused",
            ),
            (
                "screen coordinate (10, 20) is occluded by another window (pid 99)",
                "window_not_focused",
            ),
            ("screenshot failed: permission", "screenshot_failed"),
            ("No top-level AT-SPI window", "window_not_found"),
            (
                "XDG_RUNTIME_DIR required for desktop session",
                "permission_denied",
            ),
            ("element 9 changed since snapshot", "element_not_found"),
            ("unexpected failure", "accessibility_error"),
        ] {
            assert_eq!(map_error(text).code, code, "{text}");
        }
        let missing = map_error("ModuleNotFoundError: No module named 'gi'");
        assert_eq!(missing.code, "unsupported_capability");
        assert!(missing
            .message
            .contains("python3-gi gir1.2-atspi-2.0 at-spi2-core"));
    }

    fn fake(script: &str, timeout: Duration) -> (Result<Value, ComputerError>, tempfile::TempDir) {
        fake_observed(script, timeout, |_, _| {})
    }

    fn fake_observed(
        script: &str,
        timeout: Duration,
        spawned: impl FnOnce(&mut Child, &Path),
    ) -> (Result<Value, ComputerError>, tempfile::TempDir) {
        let root = tempfile::tempdir().unwrap();
        let script_path = root.path().join("fake.py");
        std::fs::write(&script_path, script).unwrap();
        let operations = root.path().join("operations");
        std::fs::create_dir(&operations).unwrap();
        let result = execute_observed(
            Command::new(if cfg!(windows) { "python" } else { "python3" }),
            &script_path,
            &json!({"tool": "test", "text": "private payload\n✓"}),
            timeout,
            Some(&operations),
            |child| spawned(child, root.path()),
        );
        assert_eq!(
            std::fs::read_dir(&operations).unwrap().count(),
            0,
            "operation directories must be removed"
        );
        (result, root)
    }

    #[test]
    fn operation_files_are_private_payloads_never_enter_argv_and_success_cleans_up() {
        let (result, _) = fake(
            r#"
import json, os, pathlib, stat, sys
p = pathlib.Path(sys.argv[1])
if os.name != 'nt':
    assert stat.S_IMODE(p.stat().st_mode) == 0o600
    assert stat.S_IMODE(p.parent.stat().st_mode) == 0o700
assert len(sys.argv) == 2
op = json.loads(p.read_text(encoding='utf-8'))
print(json.dumps({'ok': True, 'text': op['text']}))
"#,
            Duration::from_secs(5),
        );
        assert_eq!(result.unwrap()["text"], "private payload\n✓");
    }

    #[test]
    fn failures_and_bad_json_clean_up() {
        for (script, code) in [
            ("print('not JSON')", "accessibility_error"),
            (
                "print('{\"ok\":false,\"error\":\"appBlocked\"}')",
                "app_blocked",
            ),
            (
                "import sys; print('app not found', file=sys.stderr); sys.exit(1)",
                "app_not_found",
            ),
        ] {
            assert_eq!(
                fake(script, Duration::from_secs(5)).0.unwrap_err().code,
                code
            );
        }
        let root = tempfile::tempdir().unwrap();
        let failure = execute(
            Command::new(root.path().join("missing-interpreter")),
            Path::new("ignored"),
            &json!({}),
            Duration::from_secs(1),
            Some(root.path()),
        );
        assert!(failure.is_err());
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn timeout_kills_even_a_child_ignoring_sigterm_and_reaps_before_cleanup() {
        let mut pid = None;
        let (result, _) = fake_observed(
            r#"
import os, pathlib, signal, sys, time
if os.name != 'nt': signal.signal(signal.SIGTERM, signal.SIG_IGN)
pathlib.Path(__file__).with_suffix('.ready').write_text('ready')
time.sleep(60)
"#,
            Duration::from_secs(1),
            |child, root| {
                pid = Some(child.id());
                let deadline = Instant::now() + Duration::from_secs(10);
                while !root.join("fake.ready").exists() {
                    assert!(
                        child.try_wait().unwrap().is_none(),
                        "child exited before installing its signal handler"
                    );
                    assert!(
                        Instant::now() < deadline,
                        "child never installed its signal handler"
                    );
                    std::thread::sleep(Duration::from_millis(10));
                }
            },
        );
        assert_eq!(result.unwrap_err().code, "action_timeout");
        assert_reaped(pid.unwrap());
    }

    #[test]
    fn timeout_reaps_a_child_that_has_not_finished_starting() {
        let mut pid = None;
        let (result, root) = fake_observed(
            "import time, pathlib\ntime.sleep(60)\npathlib.Path(__file__).with_suffix('.ready').touch()\n",
            Duration::from_millis(100),
            |child, _| pid = Some(child.id()),
        );
        assert_eq!(result.unwrap_err().code, "action_timeout");
        assert!(!root.path().join("fake.ready").exists());
        assert_reaped(pid.unwrap());
    }

    fn assert_reaped(pid: u32) {
        #[cfg(unix)]
        {
            assert_eq!(
                unsafe { libc::kill(pid as libc::pid_t, 0) },
                -1,
                "timed-out child is still alive"
            );
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
        }
        #[cfg(not(unix))]
        let _ = pid;
    }

    #[test]
    fn resources_resolve_by_platform() {
        let root = tempfile::tempdir().unwrap();
        let linux = root.path().join("computer-use-linux/runtime.py");
        assert!(script_candidates(Platform::Linux, Some(root.path())).contains(&linux));
        assert!(script_candidates(Platform::Windows, Some(root.path()))
            .contains(&root.path().join("computer-use-windows/runtime.ps1")));
    }

    /// Windows PowerShell is run from System32 by its full path, never
    /// whichever `powershell.exe` comes first on `PATH`.
    #[cfg(windows)]
    #[test]
    fn windows_provider_runs_powershell_by_its_full_system_path() {
        let command = Platform::Windows.command();
        let program = Path::new(command.get_program());
        assert!(program.is_absolute(), "{program:?}");
        assert_eq!(Some(program.to_path_buf()), crate::binpath::system_tool("powershell"));
    }

    #[test]
    fn read_bounded_line_enforces_limit_and_handles_crlf_and_eof() {
        let mut cursor = std::io::Cursor::new(b"{\"ok\":true}\r\nsecond\n".as_slice());
        match read_bounded_line(&mut cursor, 64).unwrap() {
            LineRead::Line(bytes) => assert_eq!(bytes, b"{\"ok\":true}"),
            _ => panic!("expected first line"),
        }
        match read_bounded_line(&mut cursor, 64).unwrap() {
            LineRead::Line(bytes) => assert_eq!(bytes, b"second"),
            _ => panic!("expected second line"),
        }
        assert!(matches!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            LineRead::Eof
        ));

        let mut oversized = std::io::Cursor::new(b"0123456789abcdef\n".as_slice());
        assert!(matches!(
            read_bounded_line(&mut oversized, 8).unwrap(),
            LineRead::ExceededLimit
        ));
    }

    #[cfg(unix)]
    #[test]
    fn persistent_worker_reuses_process_across_requests_and_reaps_on_shutdown() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("worker_runtime.py");
        std::fs::write(
            &script,
            r#"
import os
LOADS = 1
COUNT = 0

def run_operation(op):
    global COUNT
    COUNT += 1
    if op.get("tool") == "soft_err":
        raise RuntimeError('appNotFound("missing")')
    return {"ok": True, "pid": os.getpid(), "loads": LOADS, "count": COUNT, "n": op.get("n")}
"#,
        )
        .unwrap();
        let mut worker = PersistentWorker::with_timeout(
            Platform::Linux,
            script,
            Duration::from_secs(5),
        );
        let first = worker.call(&json!({"tool": "ping", "n": 1})).unwrap();
        let pid = worker.worker_pid().unwrap();
        assert_eq!(first["loads"], 1);
        assert_eq!(first["count"], 1);

        // Application-level errors keep the worker alive.
        let err = worker.call(&json!({"tool": "soft_err"})).unwrap_err();
        assert_eq!(err.code, "app_not_found");
        assert_eq!(worker.worker_pid(), Some(pid));

        for n in 2..=15 {
            let reply = worker.call(&json!({"tool": "ping", "n": n})).unwrap();
            assert_eq!(reply["pid"], first["pid"]);
            assert_eq!(reply["loads"], 1);
            assert_eq!(reply["n"], n);
            assert_eq!(worker.worker_pid(), Some(pid));
        }

        worker.shutdown();
        assert_eq!(worker.worker_pid(), None);
        assert_reaped(pid);
    }

    #[cfg(unix)]
    #[test]
    fn persistent_worker_recovers_after_crash_timeout_and_idle_death() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("chaos_runtime.py");
        std::fs::write(
            &script,
            r#"
import os, signal, sys, time

def run_operation(op):
    mode = op.get("mode")
    if mode == "crash":
        sys.stderr.write("app not found: crashed\n")
        sys.stderr.flush()
        os._exit(1)
    if mode == "hang_ignore_sigterm":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        time.sleep(60)
    return {"ok": True, "pid": os.getpid()}
"#,
        )
        .unwrap();
        let mut worker = PersistentWorker::with_timeout(
            Platform::Linux,
            script,
            Duration::from_millis(400),
        );

        let r1 = worker.call(&json!({"mode": "ok"})).unwrap();
        let pid1 = worker.worker_pid().unwrap();
        assert_eq!(r1["pid"].as_u64(), Some(pid1 as u64));

        // 1. Mid-request crash -> returns mapped stderr error, reaps pid1, respawns on next call.
        let crash_err = worker.call(&json!({"mode": "crash"})).unwrap_err();
        assert_eq!(crash_err.code, "app_not_found");
        assert_reaped(pid1);

        let r2 = worker.call(&json!({"mode": "ok"})).unwrap();
        let pid2 = worker.worker_pid().unwrap();
        assert_ne!(pid2, pid1);
        assert_eq!(r2["pid"].as_u64(), Some(pid2 as u64));

        // 2. Timeout while ignoring SIGTERM -> SIGKILL + synchronous reap, respawns on next call.
        let timeout_err = worker
            .call(&json!({"mode": "hang_ignore_sigterm"}))
            .unwrap_err();
        assert_eq!(timeout_err.code, "action_timeout");
        assert_reaped(pid2);

        let r3 = worker.call(&json!({"mode": "ok"})).unwrap();
        let pid3 = worker.worker_pid().unwrap();
        assert_ne!(pid3, pid2);
        assert_eq!(r3["pid"].as_u64(), Some(pid3 as u64));

        // 3. Idle worker killed externally -> next call transparently respawns and succeeds.
        unsafe {
            libc::kill(pid3 as libc::pid_t, libc::SIGKILL);
        }
        // Wait briefly so the OS transitions pid3 to zombie before the next request.
        std::thread::sleep(Duration::from_millis(50));
        let r4 = worker.call(&json!({"mode": "ok"})).unwrap();
        let pid4 = worker.worker_pid().unwrap();
        assert_ne!(pid4, pid3);
        assert_eq!(r4["pid"].as_u64(), Some(pid4 as u64));
        assert_reaped(pid3);

        // 4. Drop reaps automatically without calling shutdown().
        drop(worker);
        assert_reaped(pid4);
    }

    #[cfg(unix)]
    #[test]
    fn persistent_worker_enforces_20_mib_response_cap_and_respawns() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("huge_runtime.py");
        std::fs::write(
            &script,
            r#"
import os

def run_operation(op):
    if op.get("huge"):
        return {"ok": True, "blob": "A" * (21 * 1024 * 1024)}
    return {"ok": True, "pid": os.getpid()}
"#,
        )
        .unwrap();
        let mut worker = PersistentWorker::with_timeout(
            Platform::Linux,
            script,
            Duration::from_secs(10),
        );
        let first = worker.call(&json!({"huge": false})).unwrap();
        let pid1 = worker.worker_pid().unwrap();
        assert_eq!(first["pid"].as_u64(), Some(pid1 as u64));

        let err = worker.call(&json!({"huge": true})).unwrap_err();
        assert!(err.message.contains("exceeded 20 MiB"), "{}", err.message);
        assert_reaped(pid1);

        let recovered = worker.call(&json!({"huge": false})).unwrap();
        let pid2 = worker.worker_pid().unwrap();
        assert_ne!(pid2, pid1);
        assert_eq!(recovered["pid"].as_u64(), Some(pid2 as u64));
        worker.shutdown();
        assert_reaped(pid2);
    }

    #[cfg(unix)]
    #[test]
    #[ignore]
    fn bench_persistent_worker_vs_oneshot() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("bench_runtime.py");
        std::fs::write(
            &script,
            r#"
import json, pathlib, sys

LARGE_PAYLOAD = {
    "snapshotId": "snap-1",
    "app": {"name": "Browser", "pid": 1234},
    "windowTitle": "Benchmark Window",
    "windowIndex": 0,
    "windowBounds": {"x": 0, "y": 0, "width": 1280, "height": 800},
    "screenshotPngBase64": "A" * 520000,
    "treeLines": [f"{i} button Item {i}" for i in range(1200)],
    "elements": [
        {
            "index": i,
            "runtimeId": [0, i],
            "automationId": f"id-{i}",
            "name": f"Item {i}",
            "controlType": "button",
            "localizedControlType": "button",
            "className": "Chromium",
            "value": "",
            "isSelected": False,
            "nativeWindowHandle": 0,
            "frame": {"x": 10.0, "y": float(i), "width": 80.0, "height": 20.0},
            "actions": ["click"],
        }
        for i in range(1200)
    ],
}

def run_operation(op):
    if op.get("tool") == "get_app_state":
        return {"ok": True, "snapshot": LARGE_PAYLOAD}
    return {"ok": True, "capabilities": {"protocolVersion": 1, "provider": "bench"}}

if __name__ == "__main__":
    op = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
    print(json.dumps(run_operation(op), separators=(",", ":")))
"#,
        )
        .unwrap();

        let small_req = json!({"tool": "handshake"});
        let large_req = json!({"tool": "get_app_state", "app": "Browser"});

        // Verify payload size (~764 KB)
        let sample = call(Platform::Linux, &script, &large_req).unwrap();
        let payload_bytes = serde_json::to_vec(&sample).unwrap().len();

        // 1. Small RPC: 20 iterations
        let small_iters = 20u32;
        let t0 = Instant::now();
        for _ in 0..small_iters {
            let r = call(Platform::Linux, &script, &small_req).unwrap();
            assert_eq!(r["ok"], true);
        }
        let oneshot_small_us = t0.elapsed().as_micros() as f64 / small_iters as f64;

        let mut worker = PersistentWorker::new(Platform::Linux, script.clone());
        // Warm up persistent worker (first call pays one-time spawn)
        let _ = worker.call(&small_req).unwrap();
        let t1 = Instant::now();
        for _ in 0..small_iters {
            let r = worker.call(&small_req).unwrap();
            assert_eq!(r["ok"], true);
        }
        let worker_small_us = t1.elapsed().as_micros() as f64 / small_iters as f64;

        // 2. Large (~764 KB) snapshot RPC: 10 iterations
        let large_iters = 10u32;
        let t2 = Instant::now();
        for _ in 0..large_iters {
            let r = call(Platform::Linux, &script, &large_req).unwrap();
            assert_eq!(r["ok"], true);
        }
        let oneshot_large_us = t2.elapsed().as_micros() as f64 / large_iters as f64;

        let t3 = Instant::now();
        for _ in 0..large_iters {
            let r = worker.call(&large_req).unwrap();
            assert_eq!(r["ok"], true);
        }
        let worker_large_us = t3.elapsed().as_micros() as f64 / large_iters as f64;

        worker.shutdown();

        println!(
            "BENCH_BRIDGE payload_bytes={} small_oneshot_ms={:.3} small_worker_ms={:.3} small_speedup={:.1}x large_oneshot_ms={:.3} large_worker_ms={:.3} large_speedup={:.1}x",
            payload_bytes,
            oneshot_small_us / 1000.0,
            worker_small_us / 1000.0,
            oneshot_small_us / worker_small_us.max(1.0),
            oneshot_large_us / 1000.0,
            worker_large_us / 1000.0,
            oneshot_large_us / worker_large_us.max(1.0),
        );
    }
}
