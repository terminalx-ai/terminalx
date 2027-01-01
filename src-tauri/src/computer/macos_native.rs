//! The macOS provider: a signed helper app reached over a unix socket.
//!
//! Lifecycle of one connection:
//! 1. make a private 0700 directory holding `provider.sock`;
//! 2. spawn `terminalx-computer-use-macos --agent <sock> --token-fd 3`
//!    from inside the helper bundle (spawning the bundle's executable directly
//!    keeps TCC looking at the helper's identity, not the app that launched it).
//!    The per-launch token is handed over on an inherited pipe, never a file,
//!    so no other process of this user can read it;
//!    The helper is started suspended and runs only once the system has
//!    confirmed that the code in that process is the helper shipped with this
//!    app (its cdhash; see [`super::code_identity`]). The bundle it runs from
//!    is resolved again before every start, a restart included;
//! 3. connect with retries until the helper binds, then check the socket's
//!    peer the same way, by its audit token: it must be the child just
//!    started and still run the expected code. The helper in turn serves only
//!    the process that started it (and, in a release, only if that process is
//!    the signed TerminalX app): see `PeerTrust` in the Swift package;
//! 4. `handshake` must answer protocol version 1 and the capability matrix;
//! 5. every later request carries the token, is answered on one line, and
//!    times out after 60 s, which tears the connection down;
//! 6. `terminate` on shutdown, the socket directory is removed, and the helper
//!    also exits by itself when the owning socket hangs up.
//!
//! The framing and handshake logic lives in [`LineTransport`] and
//! [`Handshake`] so it can be exercised in tests against a fake helper
//! listening on a unix socket, without any Swift code.

#[cfg(unix)]
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use serde_json::{json, Value};

use super::code_identity::Peer;
use super::{ActionMethod, ComputerError, ComputerProvider, REQUIRED_PROTOCOL_VERSION};

/// Decides whether a helper process runs the expected code; `Err` says why
/// not. See [`super::code_identity::check`].
pub type CodeCheck = std::sync::Arc<dyn Fn(Peer) -> Result<(), String> + Send + Sync>;

/// What to start: the helper's executable and how to recognise it.
#[derive(Clone)]
pub struct HelperLaunch {
    pub executable: PathBuf,
    pub check: CodeCheck,
}

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Exponential backoff schedule while waiting for a freshly spawned helper to
/// bind its Unix domain socket (replaces coarse fixed 100ms polling).
#[cfg(unix)]
const CONNECT_RETRY_BACKOFF_MS: [u64; 5] = [2, 5, 10, 25, 50];
#[cfg(unix)]
const TERMINATE_GRACE: Duration = Duration::from_millis(1500);

#[cfg(unix)]
fn connect_retry_delay(attempt: usize) -> Duration {
    let idx = attempt.min(CONNECT_RETRY_BACKOFF_MS.len() - 1);
    Duration::from_millis(CONNECT_RETRY_BACKOFF_MS[idx])
}

/// macOS 14 (Darwin 23) is the helper's floor: ScreenCaptureKit screenshots
/// and the accessibility APIs it relies on.
pub fn is_macos_14_or_newer() -> bool {
    #[cfg(target_os = "macos")]
    {
        darwin_release_major().is_some_and(|major| major >= 23)
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// True when `path` exists, is a regular file, and has execute permission on Unix.
pub fn is_executable_file(path: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

/// Resolve and verify the native macOS computer-use helper bundle through the
/// exact same code-identity verification gate (`code_identity::expected_for` +
/// `helper_install::helper_to_run`) used by [`MacosNativeProvider`].
///
/// Returns `None` on non-macOS platforms, on macOS < 14, when no bundled helper
/// exists, or when static code-signature verification fails.
pub fn resolve_verified_helper_launch(
    resource_dir: Option<&std::path::Path>,
    app_identifier: Option<&str>,
) -> Option<HelperLaunch> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (resource_dir, app_identifier);
        None
    }
    #[cfg(target_os = "macos")]
    {
        if !is_macos_14_or_newer() {
            return None;
        }
        let bundled = super::helper_app_path(resource_dir)?;
        let helper = super::resolve_helper(bundled, app_identifier).ok()?;
        let executable = helper
            .executable()
            .filter(|path| is_executable_file(path))?;
        Some(HelperLaunch {
            executable,
            check: helper.check,
        })
    }
}

/// Resolve the verified native macOS computer-use helper binary when running
/// on macOS 14+ and the bundled helper passes code-identity verification.
///
/// Returns `None` on non-macOS platforms, on macOS < 14, when no helper bundle
/// exists, or when signature validation fails.
pub fn resolve_helper_executable(resource_dir: Option<&std::path::Path>) -> Option<PathBuf> {
    resolve_verified_helper_launch(resource_dir, None).map(|launch| launch.executable)
}

#[cfg(target_os = "macos")]
fn darwin_release_major() -> Option<u32> {
    let mut info: libc::utsname = unsafe { std::mem::zeroed() };
    if unsafe { libc::uname(&mut info) } != 0 {
        return None;
    }
    let release = unsafe { std::ffi::CStr::from_ptr(info.release.as_ptr()) };
    release
        .to_str()
        .ok()?
        .split('.')
        .next()?
        .parse()
        .ok()
}

/// A JSON-lines request/response channel over an already connected socket.
#[cfg(unix)]
pub struct LineTransport {
    writer: std::os::unix::net::UnixStream,
    reader: BufReader<std::os::unix::net::UnixStream>,
    token: String,
    next_id: u64,
}

#[cfg(unix)]
impl LineTransport {
    pub fn new(stream: std::os::unix::net::UnixStream, token: String, timeout: Duration) -> Result<Self, ComputerError> {
        stream
            .set_read_timeout(Some(timeout))
            .map_err(|e| ComputerError::accessibility(format!("configure helper socket: {e}")))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(|e| ComputerError::accessibility(format!("configure helper socket: {e}")))?;
        let reader = BufReader::new(
            stream
                .try_clone()
                .map_err(|e| ComputerError::accessibility(format!("clone helper socket: {e}")))?,
        );
        Ok(Self {
            writer: stream,
            reader,
            token,
            next_id: 1,
        })
    }

    /// Send one request and wait for the line that answers it. Lines that are
    /// blank, unparseable, or answer a different id are skipped: a late reply
    /// from a timed-out request must not be mistaken for this one.
    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, RequestFailure> {
        let id = self.next_id;
        self.next_id += 1;
        let request = json!({"id": id, "method": method, "params": params, "token": self.token});
        let mut bytes = serde_json::to_vec(&request)
            .map_err(|e| RequestFailure::transport(ComputerError::accessibility(format!("encode helper request: {e}"))))?;
        bytes.push(b'\n');
        self.writer
            .write_all(&bytes)
            .and_then(|_| self.writer.flush())
            .map_err(|e| RequestFailure::transport(ComputerError::accessibility(format!("write to helper: {e}"))))?;
        loop {
            let mut line = String::new();
            let read = self.reader.read_line(&mut line).map_err(|e| {
                RequestFailure::transport(if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) {
                    ComputerError::new("action_timeout", format!("native macOS provider {method} timed out"))
                } else {
                    ComputerError::accessibility(format!("read from helper: {e}"))
                })
            })?;
            if read == 0 {
                return Err(RequestFailure::transport(ComputerError::accessibility(
                    "native macOS helper app connection closed",
                )));
            }
            if line.trim().is_empty() {
                continue;
            }
            let Ok(response) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if response.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            return decode_response(response).map_err(RequestFailure::answered);
        }
    }

    /// Fire-and-forget: used for `terminate`, whose answer nobody waits for.
    pub fn notify(&mut self, method: &str) {
        let id = self.next_id;
        self.next_id += 1;
        let request = json!({"id": id, "method": method, "params": {}, "token": self.token});
        if let Ok(mut bytes) = serde_json::to_vec(&request) {
            bytes.push(b'\n');
            let _ = self.writer.write_all(&bytes);
            let _ = self.writer.flush();
        }
        let _ = self.writer.shutdown(std::net::Shutdown::Both);
    }
}

/// Why a request failed: the socket itself broke (the helper must be
/// restarted) or the helper answered with an error (it is still healthy).
#[derive(Debug)]
pub struct RequestFailure {
    pub error: ComputerError,
    pub transport_failure: bool,
}

#[cfg(unix)]
impl RequestFailure {
    fn transport(error: ComputerError) -> Self {
        Self { error, transport_failure: true }
    }

    fn answered(error: ComputerError) -> Self {
        Self { error, transport_failure: false }
    }
}

/// Turn a `{id, ok, result | error}` line into the provider result.
pub fn decode_response(response: Value) -> Result<Value, ComputerError> {
    if response.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(response.get("result").cloned().unwrap_or(Value::Null));
    }
    let error = response.get("error");
    let code = error
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("accessibility_error");
    let message = error
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("the helper returned an error without a message");
    Err(ComputerError::new(code, message))
}

/// What the handshake decided.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Handshake {
    Compatible(Value),
    Incompatible { protocol_version: u64 },
}

pub fn evaluate_handshake(capabilities: Value) -> Handshake {
    let version = capabilities
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if version == REQUIRED_PROTOCOL_VERSION {
        Handshake::Compatible(capabilities)
    } else {
        Handshake::Incompatible {
            protocol_version: version,
        }
    }
}

pub fn supports(capabilities: &Value, group: &str, key: &str) -> bool {
    capabilities
        .get("supports")
        .and_then(|s| s.get(group))
        .and_then(|g| g.get(key))
        .and_then(Value::as_bool)
        == Some(true)
}

/// The spawned helper. On macOS it is started through `posix_spawn` with a
/// responsibility disclaim so TCC evaluates the helper's own signed identity
/// instead of attributing it to TerminalX (or to whatever launched a dev
/// binary); a plain `Command` child would inherit the parent's grants and
/// denials. Elsewhere it is an ordinary child process.
#[cfg(unix)]
pub struct HelperProcess {
    pid: libc::pid_t,
    status: Option<i32>,
}

#[cfg(unix)]
impl HelperProcess {
    pub fn id(&self) -> u32 {
        self.pid as u32
    }

    /// `Some(code)` once the helper has exited (a signal reports as -1).
    pub fn try_wait(&mut self) -> std::io::Result<Option<i32>> {
        if let Some(status) = self.status {
            return Ok(Some(status));
        }
        let mut raw = 0;
        let waited = unsafe { libc::waitpid(self.pid, &mut raw, libc::WNOHANG) };
        if waited == self.pid {
            let code = if libc::WIFEXITED(raw) { libc::WEXITSTATUS(raw) } else { -1 };
            self.status = Some(code);
            Ok(Some(code))
        } else if waited == 0 {
            Ok(None)
        } else {
            Err(std::io::Error::last_os_error())
        }
    }

    pub fn kill(&mut self) {
        if self.status.is_none() {
            unsafe { libc::kill(self.pid, libc::SIGTERM) };
        }
    }

    pub fn force_kill(&mut self) {
        if self.status.is_none() {
            unsafe { libc::kill(self.pid, libc::SIGKILL) };
        }
    }

    pub fn wait(&mut self) {
        if self.status.is_some() {
            return;
        }
        let mut raw = 0;
        if unsafe { libc::waitpid(self.pid, &mut raw, 0) } == self.pid {
            self.status = Some(if libc::WIFEXITED(raw) { libc::WEXITSTATUS(raw) } else { -1 });
        }
    }
}

/// Only the descriptors named in the file actions survive into the helper
/// (`<spawn.h>`; the libc crate does not export this Apple-only flag).
#[cfg(target_os = "macos")]
const POSIX_SPAWN_CLOEXEC_DEFAULT: libc::c_short = 0x4000;

#[cfg(target_os = "macos")]
extern "C" {
    /// Private but long-stable (Chromium and Electron rely on it): makes the
    /// spawned process responsible for itself in TCC's eyes.
    fn responsibility_spawnattrs_setdisclaim(attrs: *mut libc::posix_spawnattr_t, disclaim: libc::c_int) -> libc::c_int;
}

/// The descriptor the helper finds the per-launch token on.
#[cfg(unix)]
const TOKEN_FD: libc::c_int = 3;

/// A pipe that already holds the token, with its write end closed: the helper
/// reads to end-of-file. Both ends are close-on-exec, so the only process that
/// ever sees the read end is the helper, which gets it as [`TOKEN_FD`].
#[cfg(unix)]
fn token_pipe(token: &str) -> std::io::Result<std::os::fd::OwnedFd> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let (mut read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    for fd in [&read, &write] {
        if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    // dup2 onto the same number would leave close-on-exec set and the helper
    // without its token, so the read end must not already sit on TOKEN_FD.
    if read.as_raw_fd() == TOKEN_FD {
        let moved = unsafe { libc::fcntl(read.as_raw_fd(), libc::F_DUPFD_CLOEXEC, TOKEN_FD + 1) };
        if moved < 0 {
            return Err(std::io::Error::last_os_error());
        }
        read = unsafe { OwnedFd::from_raw_fd(moved) };
    }
    std::fs::File::from(write).write_all(token.as_bytes())?;
    Ok(read)
}

/// Spawn `executable --agent <socket> --token-fd 3` with stdio on /dev/null,
/// the token pipe as the only other inherited descriptor, and (on macOS) its
/// own TCC identity. It runs only if `check` accepts it.
#[cfg(unix)]
fn spawn_helper(executable: &Path, socket: &Path, token: &str, check: &CodeCheck) -> std::io::Result<HelperProcess> {
    use std::os::fd::AsRawFd;
    let token_read = token_pipe(token)?;
    let args = [
        std::ffi::OsString::from("--agent"),
        socket.as_os_str().to_owned(),
        "--token-fd".into(),
        TOKEN_FD.to_string().into(),
    ];
    spawn_checked(executable, &args, None, Some(token_read.as_raw_fd()), check)
}

/// `POSIX_SPAWN_START_SUSPENDED` (`<sys/spawn.h>`).
#[cfg(target_os = "macos")]
const POSIX_SPAWN_START_SUSPENDED: libc::c_short = 0x0080;

/// Spawn a helper process with its own TCC identity (the responsibility
/// disclaim), stdin and stderr on /dev/null, stdout on `stdout` or
/// /dev/null, and `token_fd` (if any) as descriptor 3; nothing else is
/// inherited. On macOS it starts suspended and is resumed only once `check`
/// has accepted the code running in it; otherwise it is killed before it ran
/// at all, so code that is not the helper never sees the token or the
/// environment.
#[cfg(unix)]
pub fn spawn_checked(
    executable: &Path,
    args: &[std::ffi::OsString],
    stdout: Option<libc::c_int>,
    token_fd: Option<libc::c_int>,
    check: &CodeCheck,
) -> std::io::Result<HelperProcess> {
    spawn_checked_with_stdio(executable, args, None, stdout, token_fd, check)
}

/// Variant of [`spawn_checked`] that also connects descriptor 0 (`stdin`) to an
/// inherited pipe end when `stdin` is `Some`, while preserving suspended start,
/// TCC responsibility disclaim, and `check(Peer::Pid(pid))` verification.
#[cfg(unix)]
pub fn spawn_checked_with_stdio(
    executable: &Path,
    args: &[std::ffi::OsString],
    stdin: Option<libc::c_int>,
    stdout: Option<libc::c_int>,
    token_fd: Option<libc::c_int>,
    check: &CodeCheck,
) -> std::io::Result<HelperProcess> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let program = CString::new(executable.as_os_str().as_bytes())?;
    let mut args_c = vec![program.clone()];
    for arg in args {
        args_c.push(CString::new(arg.as_bytes())?);
    }
    let args = args_c;
    let mut argv: Vec<*mut libc::c_char> = args.iter().map(|a| a.as_ptr() as *mut _).collect();
    argv.push(std::ptr::null_mut());
    let dev_null = CString::new("/dev/null")?;
    // An owned copy of the environment: the live `environ` pointer can be
    // reallocated under us by any thread calling `set_var`, and posix_spawn
    // would then read freed memory (EFAULT).
    let env: Vec<CString> = std::env::vars_os()
        .filter_map(|(key, value)| {
            let mut pair = key.as_bytes().to_vec();
            pair.push(b'=');
            pair.extend_from_slice(value.as_bytes());
            CString::new(pair).ok()
        })
        .collect();
    let mut envp: Vec<*mut libc::c_char> = env.iter().map(|e| e.as_ptr() as *mut _).collect();
    envp.push(std::ptr::null_mut());

    unsafe {
        let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
        let mut actions: libc::posix_spawn_file_actions_t = std::mem::zeroed();
        if libc::posix_spawnattr_init(&mut attr) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        if libc::posix_spawn_file_actions_init(&mut actions) != 0 {
            libc::posix_spawnattr_destroy(&mut attr);
            return Err(std::io::Error::last_os_error());
        }
        #[cfg(target_os = "macos")]
        {
            libc::posix_spawnattr_setflags(&mut attr, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_START_SUSPENDED);
            responsibility_spawnattrs_setdisclaim(&mut attr, 1);
        }
        match stdin {
            Some(fd) => libc::posix_spawn_file_actions_adddup2(&mut actions, fd, 0),
            None => libc::posix_spawn_file_actions_addopen(&mut actions, 0, dev_null.as_ptr(), libc::O_RDONLY, 0),
        };
        match stdout {
            Some(fd) => libc::posix_spawn_file_actions_adddup2(&mut actions, fd, 1),
            None => libc::posix_spawn_file_actions_addopen(&mut actions, 1, dev_null.as_ptr(), libc::O_WRONLY, 0),
        };
        libc::posix_spawn_file_actions_addopen(&mut actions, 2, dev_null.as_ptr(), libc::O_WRONLY, 0);
        if let Some(fd) = token_fd {
            libc::posix_spawn_file_actions_adddup2(&mut actions, fd, TOKEN_FD);
        }
        let mut pid: libc::pid_t = 0;
        let result = libc::posix_spawn(&mut pid, program.as_ptr(), &actions, &attr, argv.as_ptr(), envp.as_ptr());
        libc::posix_spawn_file_actions_destroy(&mut actions);
        libc::posix_spawnattr_destroy(&mut attr);
        if result != 0 {
            return Err(std::io::Error::from_raw_os_error(result));
        }
        let mut child = HelperProcess { pid, status: None };
        if let Err(reason) = check(Peer::Pid(pid)) {
            libc::kill(pid, libc::SIGKILL);
            child.wait();
            return Err(std::io::Error::other(format!("{} was refused: {reason}", executable.display())));
        }
        #[cfg(target_os = "macos")]
        libc::kill(pid, libc::SIGCONT);
        Ok(child)
    }
}

#[cfg(unix)]
struct Session {
    transport: LineTransport,
    child: HelperProcess,
    socket_dir: PathBuf,
    capabilities: Value,
    allow_own_app: bool,
}

#[cfg(unix)]
impl Session {
    fn close(mut self) {
        self.transport.notify("terminate");
        let deadline = Instant::now() + TERMINATE_GRACE;
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
                _ => {
                    self.child.kill();
                    self.child.wait();
                    break;
                }
            }
        }
        let _ = std::fs::remove_dir_all(&self.socket_dir);
    }
}

pub struct MacosNativeProvider {
    /// Where the helper is and what it must be, asked again before every
    /// start: the copy it runs from may have changed since the last one.
    #[cfg_attr(not(unix), allow(dead_code))]
    resolve: Box<dyn Fn() -> Result<HelperLaunch, ComputerError> + Send>,
    /// Run before every helper start, the first and each restart.
    #[cfg_attr(not(unix), allow(dead_code))]
    before_start: Option<Box<dyn Fn() + Send>>,
    #[cfg(unix)]
    session: Option<Session>,
    /// Tracks whether the active helper session supports the in-band
    /// `permissionStatus` RPC (falls back to subprocess probe if unsupported).
    #[cfg(unix)]
    in_band_permission_status_supported: bool,
    /// Tracks whether the active helper session supports in-process
    /// `showIndicator` / `hideIndicator` RPCs (falls back to overlay subprocess
    /// if unsupported).
    #[cfg(unix)]
    in_band_indicator_supported: bool,
    /// Tracks whether the active helper session supports the visual-only
    /// `captureFrame` RPC (falls back to `getAppState` snapshot if unsupported).
    #[cfg(unix)]
    in_band_capture_frame_supported: bool,
    /// Tracks whether the active helper session supports single-IPC
    /// `executeBatch` RPCs (falls back to sequential single actions if unsupported).
    #[cfg(unix)]
    in_band_execute_batch_supported: bool,
}

impl MacosNativeProvider {
    pub fn new(resolve: impl Fn() -> Result<HelperLaunch, ComputerError> + Send + 'static) -> Self {
        Self {
            resolve: Box::new(resolve),
            before_start: None,
            #[cfg(unix)]
            session: None,
            #[cfg(unix)]
            in_band_permission_status_supported: true,
            #[cfg(unix)]
            in_band_indicator_supported: true,
            #[cfg(unix)]
            in_band_capture_frame_supported: true,
            #[cfg(unix)]
            in_band_execute_batch_supported: true,
        }
    }

    /// Something to do before each helper process is started. The app uses
    /// it to take older helpers' permissions away again (PRO-90).
    pub fn before_each_start(mut self, hook: impl Fn() + Send + 'static) -> Self {
        self.before_start = Some(Box::new(hook));
        self
    }

    #[cfg(unix)]
    fn session(&mut self) -> Result<&mut Session, ComputerError> {
        let desired_allow_own_app = super::own_app_setting_allowed();
        if self.session.as_ref().is_some_and(|s| s.allow_own_app != desired_allow_own_app) {
            if let Some(old) = self.session.take() {
                old.close();
            }
        }
        if self.session.is_none() {
            self.in_band_permission_status_supported = true;
            self.in_band_indicator_supported = true;
            self.in_band_capture_frame_supported = true;
            self.in_band_execute_batch_supported = true;
            self.session = Some(self.start(desired_allow_own_app)?);
        }
        Ok(self.session.as_mut().expect("session was just started"))
    }

    #[cfg(unix)]
    fn start(&self, allow_own_app: bool) -> Result<Session, ComputerError> {
        if let Some(hook) = &self.before_start {
            hook();
        }
        let launch = (self.resolve)()?;
        let mut started = start_session(&launch.executable, &launch.check)?;
        match evaluate_handshake(started.handshake_with_own_app(allow_own_app)?) {
            Handshake::Compatible(capabilities) => Ok(Session {
                transport: started.transport,
                child: started.child,
                socket_dir: started.socket_dir,
                capabilities,
                allow_own_app,
            }),
            Handshake::Incompatible { protocol_version } => {
                started.close();
                Err(ComputerError::new(
                    "provider_incompatible",
                    format!(
                        "native macOS provider protocol {protocol_version} is incompatible with required protocol {REQUIRED_PROTOCOL_VERSION}"
                    ),
                ))
            }
        }
    }

    #[cfg(unix)]
    fn call(&mut self, method: &str, params: Value) -> Result<Value, ComputerError> {
        let session = self.session()?;
        match session.transport.request(method, params) {
            Ok(result) => Ok(result),
            Err(error) => {
                // A transport failure (timeout, hang-up, write error) makes
                // the socket unreliable, so the next call starts a fresh
                // helper. Errors the helper itself answered leave it running.
                if error.transport_failure {
                    if let Some(session) = self.session.take() {
                        session.close();
                    }
                }
                Err(error.error)
            }
        }
    }

    #[cfg(unix)]
    fn ensure_capability(&mut self, group: &str, key: &str) -> Result<(), ComputerError> {
        let session = self.session()?;
        if supports(&session.capabilities, group, key) {
            Ok(())
        } else {
            Err(ComputerError::new(
                "unsupported_capability",
                format!("native macOS provider does not support {group}.{key}"),
            ))
        }
    }
}

#[cfg(unix)]
impl ComputerProvider for MacosNativeProvider {
    fn capabilities(&mut self) -> Result<Value, ComputerError> {
        Ok(self.session()?.capabilities.clone())
    }

    fn list_apps(&mut self) -> Result<Value, ComputerError> {
        self.call("listApps", json!({}))
    }

    fn list_windows(&mut self, params: Value) -> Result<Value, ComputerError> {
        self.ensure_capability("windows", "list")?;
        self.call("listWindows", params)
    }

    fn snapshot(&mut self, params: Value) -> Result<Value, ComputerError> {
        self.call("getAppState", params)
    }

    fn action(&mut self, method: ActionMethod, params: Value) -> Result<Value, ComputerError> {
        self.ensure_capability("actions", method.capability_key())?;
        self.call(method.wire(), params)
    }

    fn try_capture_frame(&mut self, params: Value) -> Result<Option<Value>, ComputerError> {
        if !self.in_band_capture_frame_supported {
            return Ok(None);
        }
        let session = self.session()?;
        if explicitly_unsupported(&session.capabilities, "observation", "captureFrame") {
            self.in_band_capture_frame_supported = false;
            return Ok(None);
        }
        match session.transport.request("captureFrame", params) {
            Ok(result) => Ok(Some(result)),
            Err(failure) => {
                if failure.transport_failure {
                    if let Some(session) = self.session.take() {
                        session.close();
                    }
                    return Err(failure.error);
                }
                if is_unsupported_rpc_method(&failure.error) {
                    self.in_band_capture_frame_supported = false;
                    return Ok(None);
                }
                Err(failure.error)
            }
        }
    }

    fn try_execute_batch(&mut self, params: Value) -> Result<Option<Value>, ComputerError> {
        if !self.in_band_execute_batch_supported {
            return Ok(None);
        }
        let session = self.session()?;
        if explicitly_unsupported(&session.capabilities, "actions", "executeBatch") {
            self.in_band_execute_batch_supported = false;
            return Ok(None);
        }
        match session.transport.request("executeBatch", params) {
            Ok(result) => Ok(Some(result)),
            Err(failure) => {
                if failure.transport_failure {
                    if let Some(session) = self.session.take() {
                        session.close();
                    }
                    return Err(failure.error);
                }
                if is_unsupported_rpc_method(&failure.error) {
                    self.in_band_execute_batch_supported = false;
                    return Ok(None);
                }
                Err(failure.error)
            }
        }
    }

    fn try_permission_status_in_band(&mut self) -> Option<std::collections::HashMap<String, String>> {
        if !self.in_band_permission_status_supported {
            return None;
        }
        let session = self.session.as_mut()?;
        match session.transport.request("permissionStatus", json!({})) {
            Ok(result) => parse_permission_status_value(&result),
            Err(failure) => {
                if failure.transport_failure {
                    if let Some(session) = self.session.take() {
                        session.close();
                    }
                } else if is_unknown_method_error(&failure.error) {
                    self.in_band_permission_status_supported = false;
                }
                None
            }
        }
    }

    fn try_show_indicator(&mut self, params: Value) -> Result<bool, ComputerError> {
        if !self.in_band_indicator_supported {
            return Ok(false);
        }
        let Some(session) = self.session.as_mut() else {
            return Ok(false);
        };
        match session.transport.request("showIndicator", params) {
            Ok(_) => Ok(true),
            Err(failure) => {
                if failure.transport_failure {
                    if let Some(session) = self.session.take() {
                        session.close();
                    }
                } else if is_unknown_method_error(&failure.error) {
                    self.in_band_indicator_supported = false;
                }
                Ok(false)
            }
        }
    }

    fn try_hide_indicator(&mut self, window_key: &str) -> Result<bool, ComputerError> {
        if !self.in_band_indicator_supported {
            return Ok(false);
        }
        let Some(session) = self.session.as_mut() else {
            return Ok(false);
        };
        match session
            .transport
            .request("hideIndicator", json!({ "windowKey": window_key }))
        {
            Ok(_) => Ok(true),
            Err(failure) => {
                if failure.transport_failure {
                    if let Some(session) = self.session.take() {
                        session.close();
                    }
                } else if is_unknown_method_error(&failure.error) {
                    self.in_band_indicator_supported = false;
                }
                Ok(false)
            }
        }
    }

    fn shutdown(&mut self) {
        if let Some(session) = self.session.take() {
            session.close();
        }
    }
}

#[cfg(unix)]
fn is_unknown_method_error(error: &ComputerError) -> bool {
    matches!(
        error.code.as_str(),
        "invalid_argument" | "unsupported_capability" | "method_not_found"
    )
}

#[cfg(unix)]
fn is_unsupported_rpc_method(error: &ComputerError) -> bool {
    matches!(
        error.code.as_str(),
        "unsupported_capability" | "method_not_found"
    ) || (error.code == "invalid_argument"
        && error
            .message
            .to_ascii_lowercase()
            .contains("unknown method"))
}

#[cfg(unix)]
fn explicitly_unsupported(capabilities: &Value, group: &str, key: &str) -> bool {
    capabilities
        .get("supports")
        .and_then(|s| s.get(group))
        .and_then(|g| g.get(key))
        .and_then(Value::as_bool)
        == Some(false)
}

#[cfg(unix)]
fn parse_permission_status_value(
    value: &Value,
) -> Option<std::collections::HashMap<String, String>> {
    let mut map = std::collections::HashMap::new();
    if let Some(obj) = value.as_object() {
        for key in ["accessibility", "screenshots"] {
            if let Some(status) = obj.get(key).and_then(Value::as_str) {
                map.insert(key.to_string(), status.to_string());
            }
        }
        if map.is_empty() {
            if let Some(list) = obj.get("permissions").and_then(Value::as_array) {
                for entry in list {
                    if let (Some(id), Some(status)) = (
                        entry.get("id").and_then(Value::as_str),
                        entry.get("status").and_then(Value::as_str),
                    ) {
                        map.insert(id.to_string(), status.to_string());
                    }
                }
            }
        }
    }
    (!map.is_empty()).then_some(map)
}

#[cfg(not(unix))]
impl ComputerProvider for MacosNativeProvider {
    fn capabilities(&mut self) -> Result<Value, ComputerError> {
        Err(ComputerError::new("unsupported_capability", super::provider_unavailable_message()))
    }
    fn list_apps(&mut self) -> Result<Value, ComputerError> {
        self.capabilities()
    }
    fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
        self.capabilities()
    }
    fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
        self.capabilities()
    }
    fn action(&mut self, _method: ActionMethod, _params: Value) -> Result<Value, ComputerError> {
        self.capabilities()
    }
    fn shutdown(&mut self) {}
}

impl Drop for MacosNativeProvider {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// A helper that has been spawned and connected but not yet handshaken.
#[cfg(unix)]
pub struct StartedSession {
    transport: LineTransport,
    child: HelperProcess,
    socket_dir: PathBuf,
}

#[cfg(unix)]
impl StartedSession {
    pub fn handshake(&mut self) -> Result<Value, ComputerError> {
        self.handshake_with_own_app(super::own_app_setting_allowed())
    }

    pub fn handshake_with_own_app(&mut self, allow_own_app: bool) -> Result<Value, ComputerError> {
        self.transport
            .request(
                "handshake",
                handshake_params_with_own_app(super::own_windows_allowed_for_tests(), allow_own_app),
            )
            .map_err(|f| f.error)
    }

    pub fn close(self) {
        Session {
            transport: self.transport,
            child: self.child,
            socket_dir: self.socket_dir,
            capabilities: Value::Null,
            allow_own_app: false,
        }
        .close();
    }
}

/// What the app tells the helper about itself. The test escape hatch travels
/// only here: the handshake is sent by the app, never forwarded from a
/// command-line caller, so no request an agent can make carries it.
pub fn handshake_params(allow_own_windows_for_tests: bool) -> Value {
    handshake_params_with_own_app(allow_own_windows_for_tests, false)
}

pub fn handshake_params_with_own_app(allow_own_windows_for_tests: bool, allow_own_app: bool) -> Value {
    let mut map = serde_json::Map::new();
    if allow_own_windows_for_tests {
        map.insert("allowOwnWindowsForTests".into(), json!(true));
    }
    if allow_own_app {
        map.insert("allowOwnApp".into(), json!(true));
    }
    Value::Object(map)
}

/// `sun_path` holds 104 bytes on macOS; a socket deeper than that cannot be
/// bound at all, so the directory name stays short and `/tmp` is the fallback
/// for an unusually long `TMPDIR`.
#[cfg(unix)]
const MAX_SOCKET_PATH_BYTES: usize = 100;

/// Remove socket directories left by an app that died without running its
/// shutdown (a crash or SIGTERM). A directory is stale when nothing answers
/// on its socket any more; a live helper, ours or another TerminalX's,
/// accepts the connection and is left alone.
#[cfg(unix)]
pub fn sweep_stale_socket_dirs() -> usize {
    sweep_stale_socket_dirs_in(&socket_base_dir(std::env::temp_dir()))
}

#[cfg(unix)]
pub fn sweep_stale_socket_dirs_in(base: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(base) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let is_ours = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("terminalx-computer-use-"));
        if !is_ours || !path.is_dir() {
            continue;
        }
        let socket = path.join("provider.sock");
        let alive = socket.exists() && std::os::unix::net::UnixStream::connect(&socket).is_ok();
        if alive {
            continue;
        }
        // A directory without a socket may belong to a helper still
        // starting; only sweep it once it is clearly abandoned.
        let abandoned = socket.exists()
            || entry
                .metadata()
                .and_then(|m| m.modified())
                .map(|modified| modified.elapsed().unwrap_or_default() > Duration::from_secs(120))
                .unwrap_or(false);
        if abandoned && std::fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Spawn the helper and connect to its socket.
#[cfg(unix)]
pub fn start_session(executable: &Path, check: &CodeCheck) -> Result<StartedSession, ComputerError> {
    start_session_in(executable, &socket_base_dir(std::env::temp_dir()), check)
}

#[cfg(unix)]
fn socket_base_dir(preferred: PathBuf) -> PathBuf {
    let longest = preferred.join("terminalx-computer-use-xxxxxxxx/provider.sock");
    if longest.as_os_str().len() > MAX_SOCKET_PATH_BYTES {
        PathBuf::from("/tmp")
    } else {
        preferred
    }
}

/// Spawn the helper with its socket directory under `base`. Public so tests
/// can drive a fake helper and assert that nothing is left behind.
#[cfg(unix)]
pub fn start_session_in(executable: &Path, base: &Path, check: &CodeCheck) -> Result<StartedSession, ComputerError> {
    use std::os::unix::fs::DirBuilderExt;

    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let socket_dir = base.join(format!("terminalx-computer-use-{}", &suffix[..8]));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&socket_dir)
        .map_err(|e| ComputerError::accessibility(format!("create helper socket directory: {e}")))?;
    let socket_path = socket_dir.join("provider.sock");
    let token = uuid::Uuid::new_v4().to_string();

    let mut child = match spawn_helper(executable, &socket_path, &token, check) {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_dir_all(&socket_dir);
            return Err(ComputerError::accessibility(format!(
                "native macOS helper app failed to start: {error}"
            )));
        }
    };

    match connect_with_retry(&socket_path, &mut child, CONNECT_TIMEOUT).and_then(|stream| {
        check_socket_peer(&stream, child.id(), check)?;
        Ok(stream)
    }) {
        Ok(stream) => {
            match LineTransport::new(stream, token, REQUEST_TIMEOUT) {
                Ok(transport) => Ok(StartedSession {
                    transport,
                    child,
                    socket_dir,
                }),
                Err(error) => {
                    child.kill();
                    child.wait();
                    let _ = std::fs::remove_dir_all(&socket_dir);
                    Err(error)
                }
            }
        }
        Err(error) => {
            child.kill();
            child.wait();
            let _ = std::fs::remove_dir_all(&socket_dir);
            Err(error)
        }
    }
}

/// The process listening on the helper's socket must be the child just
/// started, still running the expected code: nothing else could have bound
/// the socket in the app's private directory, but this does not rely on it.
#[cfg(unix)]
fn check_socket_peer(stream: &std::os::unix::net::UnixStream, child: u32, check: &CodeCheck) -> Result<(), ComputerError> {
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        let refused = |reason: String| {
            ComputerError::new("provider_incompatible", format!("the computer-use helper was refused: {reason}"))
        };
        let token = super::code_identity::peer_audit_token(stream.as_raw_fd())
            .map_err(|e| refused(format!("its socket peer could not be identified: {e}")))?;
        let peer = super::code_identity::audit_token_pid(&token);
        if u32::try_from(peer).ok() != Some(child) {
            return Err(refused(format!("the socket is held by pid {peer}, not by the helper just started (pid {child})")));
        }
        check(Peer::AuditToken(token)).map_err(refused)?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (stream, child, check);
    Ok(())
}

#[cfg(unix)]
fn connect_with_retry(
    socket_path: &Path,
    child: &mut HelperProcess,
    timeout: Duration,
) -> Result<std::os::unix::net::UnixStream, ComputerError> {
    let deadline = Instant::now() + timeout;
    let mut attempt: usize = 0;
    loop {
        let last_error = match std::os::unix::net::UnixStream::connect(socket_path) {
            Ok(stream) => return Ok(stream),
            Err(error) => error,
        };
        if let Ok(Some(code)) = child.try_wait() {
            let detail = if code < 0 { "a signal".to_string() } else { format!("code {code}") };
            return Err(ComputerError::accessibility(format!(
                "native macOS helper app exited before connecting: {detail}"
            )));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(ComputerError::new(
                "action_timeout",
                format!(
                    "native macOS helper app did not open its socket: {}",
                    last_error
                ),
            ));
        }
        let delay = connect_retry_delay(attempt);
        attempt = attempt.saturating_add(1);
        std::thread::sleep(delay.min(remaining));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::net::UnixStream;

    fn pair() -> (UnixStream, UnixStream) {
        UnixStream::pair().unwrap()
    }

    fn line(stream: &mut BufReader<UnixStream>) -> Value {
        let mut text = String::new();
        stream.read_line(&mut text).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn requests_carry_the_token_and_match_answers_by_id() {
        let (client, server) = pair();
        let mut transport = LineTransport::new(client, "tok".into(), Duration::from_secs(2)).unwrap();
        let helper = std::thread::spawn(move || {
            let mut reader = BufReader::new(server.try_clone().unwrap());
            let mut server = server;
            let request = line(&mut reader);
            assert_eq!(request["token"], "tok");
            assert_eq!(request["method"], "listApps");
            assert_eq!(request["id"], 1);
            // A stray reply for another id, a blank line, and garbage precede
            // the real answer; none of them may satisfy the request.
            server
                .write_all(b"{\"id\":99,\"ok\":true,\"result\":\"stale\"}\n\nnot json\n")
                .unwrap();
            server
                .write_all(b"{\"id\":1,\"ok\":true,\"result\":{\"apps\":[]}}\n")
                .unwrap();
        });
        let result = transport.request("listApps", json!({})).unwrap();
        assert_eq!(result, json!({"apps": []}));
        helper.join().unwrap();
    }

    #[test]
    fn helper_errors_keep_their_code_and_message() {
        let (client, server) = pair();
        let mut transport = LineTransport::new(client, "tok".into(), Duration::from_secs(2)).unwrap();
        let helper = std::thread::spawn(move || {
            let mut reader = BufReader::new(server.try_clone().unwrap());
            let mut server = server;
            let request = line(&mut reader);
            let id = request["id"].as_u64().unwrap();
            let reply = json!({"id": id, "ok": false, "error": {"code": "app_blocked", "message": "1Password"}});
            server
                .write_all(format!("{reply}\n").as_bytes())
                .unwrap();
        });
        let failure = transport.request("getAppState", json!({"app": "1Password"})).unwrap_err();
        assert!(!failure.transport_failure, "an answered error must not restart the helper");
        assert_eq!(failure.error.code, "app_blocked");
        assert_eq!(failure.error.message, "1Password");
        helper.join().unwrap();
    }

    #[test]
    fn a_silent_helper_times_out_with_the_guide_code() {
        let (client, _server) = pair();
        let mut transport =
            LineTransport::new(client, "tok".into(), Duration::from_millis(200)).unwrap();
        let failure = transport.request("click", json!({})).unwrap_err();
        assert!(failure.transport_failure);
        assert_eq!(failure.error.code, "action_timeout");
        assert!(failure.error.message.contains("click"));
    }

    #[test]
    fn a_closed_helper_is_reported_as_a_lost_connection() {
        let (client, server) = pair();
        let mut transport = LineTransport::new(client, "tok".into(), Duration::from_secs(1)).unwrap();
        drop(server);
        let failure = transport.request("listApps", json!({})).unwrap_err();
        assert!(failure.transport_failure);
        assert_eq!(failure.error.code, "accessibility_error");
        assert!(failure.error.message.contains("connection closed") || failure.error.message.contains("write to helper"));
    }

    #[test]
    fn handshake_requires_protocol_version_one() {
        let compatible = evaluate_handshake(json!({"protocolVersion": 1, "supports": {"windows": {"list": true}}}));
        let Handshake::Compatible(capabilities) = compatible else {
            panic!("expected compatible")
        };
        assert!(supports(&capabilities, "windows", "list"));
        assert!(!supports(&capabilities, "windows", "moveResize"));
        assert_eq!(
            evaluate_handshake(json!({"protocolVersion": 2})),
            Handshake::Incompatible { protocol_version: 2 }
        );
        assert_eq!(
            evaluate_handshake(json!({})),
            Handshake::Incompatible { protocol_version: 0 }
        );
    }

    #[test]
    fn decode_defaults_a_bare_failure_to_accessibility_error() {
        let error = decode_response(json!({"id": 1, "ok": false})).unwrap_err();
        assert_eq!(error.code, "accessibility_error");
        assert_eq!(decode_response(json!({"id": 1, "ok": true})).unwrap(), Value::Null);
    }

    #[test]
    fn starting_a_missing_helper_cleans_up_its_socket_directory() {
        let base = tempfile::tempdir().unwrap();
        let error = start_session_in(Path::new("/definitely/not/a/helper"), base.path(), &accept_all()).err().unwrap();
        assert_eq!(error.code, "accessibility_error");
        assert!(error.message.contains("failed to start"));
        assert_eq!(std::fs::read_dir(base.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_helper_that_exits_without_listening_is_reported_and_reaped() {
        let base = tempfile::tempdir().unwrap();
        let error = start_session_in(Path::new("/usr/bin/true"), base.path(), &accept_all()).err().unwrap();
        assert_eq!(error.code, "accessibility_error");
        assert!(error.message.contains("exited before connecting"), "{}", error.message);
        assert_eq!(std::fs::read_dir(base.path()).unwrap().count(), 0);
    }

    /// Drives the real signed helper: `cargo test real_helper -- --ignored --nocapture`.
    /// Needs a built helper (`pnpm build:computer-macos --dev`) and macOS 14+.
    #[test]
    #[ignore]
    #[cfg(target_os = "macos")]
    fn real_helper_round_trip() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::Settings::default();
        settings.experimental.computer_use_own_app = false;
        crate::store::settings::save(&settings).unwrap();
        let app = super::super::helper_app_path(None).expect("build the helper first");
        let executable = super::super::helper_executable_in(&app).unwrap();
        let expected = super::super::code_identity::expected_for(&app, None).expect("a signed helper");
        let check: CodeCheck = std::sync::Arc::new(move |peer| super::super::code_identity::check(peer, &expected));
        let mut provider = MacosNativeProvider::new(move || Ok(HelperLaunch { executable: executable.clone(), check: check.clone() }));
        let capabilities = provider.capabilities().unwrap();
        println!("capabilities: {capabilities}");
        assert_eq!(capabilities["protocolVersion"], 1);
        assert!(supports(&capabilities, "actions", "click"));
        let apps = provider.list_apps().unwrap();
        let count = apps["apps"].as_array().map(Vec::len).unwrap_or(0);
        println!("{count} apps listed");
        assert!(count > 0);
        match provider.list_windows(json!({"app": "com.apple.finder"})) {
            Ok(windows) => println!("finder windows: {}", windows["windows"].as_array().map(Vec::len).unwrap_or(0)),
            Err(error) => println!("finder windows: {error}"),
        }
        match provider.snapshot(json!({"app": "com.apple.finder", "noScreenshot": true})) {
            Ok(state) => println!("finder tree lines: {}", state["snapshot"]["treeText"].as_str().unwrap_or("").lines().count()),
            Err(error) => println!("finder snapshot: {error}"),
        }
        assert_eq!(capabilities["supports"]["safety"]["ownAppProtection"], true);
        assert_eq!(capabilities["supports"]["safety"]["ownAppAllowedBySetting"], false);
        assert_eq!(capabilities["supports"]["safety"]["ownWindowsAllowedForTests"], false);
        // With computerUseOwnApp disabled, the released TerminalX app is refused before anything touches it.
        let own = provider
            .action(ActionMethod::Click, json!({"app": "com.terminalx.next", "x": 1, "y": 1}))
            .err()
            .unwrap();
        assert!(matches!(own.code.as_str(), "own_app_protected" | "app_not_found"), "{own}");
        // Turning computerUseOwnApp back on restarts the helper handshake and lifts ownAppProtection.
        settings.experimental.computer_use_own_app = true;
        crate::store::settings::save(&settings).unwrap();
        let caps_allowed = provider.capabilities().unwrap();
        assert_eq!(caps_allowed["supports"]["safety"]["ownAppProtection"], false);
        assert_eq!(caps_allowed["supports"]["safety"]["ownAppAllowedBySetting"], true);
        let blocked = provider.snapshot(json!({"app": "com.1password.1password"})).err().unwrap();
        assert!(matches!(blocked.code.as_str(), "app_blocked" | "app_not_found"), "{blocked}");
        let missing = provider.snapshot(json!({"app": "definitely-not-an-app-xyz"})).err().unwrap();
        assert_eq!(missing.code, "app_not_found");
        let pid = provider.session.as_ref().unwrap().child.id();
        let socket_dir = provider.session.as_ref().unwrap().socket_dir.clone();
        provider.shutdown();
        assert!(!process_alive(pid), "helper must exit on terminate");
        assert!(!socket_dir.exists());
    }

    fn socket_fixture_dir() -> tempfile::TempDir {
        // CI's standard TMPDIR can exceed sun_path once the fixture is nested.
        // Isolated runs must supply their owned short root; never fall back from it.
        let root = std::env::var_os("TERMINALX_TEST_SOCKET_ROOT")
            .map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/tmp"));
        assert!(root.is_absolute(), "socket fixture root must be absolute");
        let dir = tempfile::tempdir_in(root).unwrap();
        let socket = dir.path().join("terminalx-computer-use-xxxxxxxx/provider.sock");
        assert!(socket.as_os_str().len() <= MAX_SOCKET_PATH_BYTES,
            "socket fixture root is too long: {}", socket.display());
        dir
    }

    #[test]
    fn the_sweep_removes_dead_socket_dirs_and_keeps_live_and_fresh_ones() {
        let base = socket_fixture_dir();
        let dead = base.path().join("terminalx-computer-use-dead0001");
        std::fs::create_dir(&dead).unwrap();
        std::fs::write(dead.join("provider.sock"), b"").unwrap();
        let fresh = base.path().join("terminalx-computer-use-fresh001");
        std::fs::create_dir(&fresh).unwrap();
        let live = base.path().join("terminalx-computer-use-live0001");
        std::fs::create_dir(&live).unwrap();
        let listener = std::os::unix::net::UnixListener::bind(live.join("provider.sock")).unwrap();
        let unrelated = base.path().join("something-else");
        std::fs::create_dir(&unrelated).unwrap();

        assert_eq!(sweep_stale_socket_dirs_in(base.path()), 1);
        assert!(!dead.exists());
        assert!(fresh.exists(), "a directory still starting up is left alone");
        assert!(live.exists(), "a helper that answers is left alone");
        assert!(unrelated.exists());
        drop(listener);
    }

    #[test]
    fn socket_paths_stay_within_the_sun_path_limit() {
        let typical = PathBuf::from("/var/folders/nb/q9zcrfm96k764pqtrycshxn40000gn/T/");
        assert_eq!(socket_base_dir(typical.clone()), typical);
        let long = PathBuf::from("/private/var/folders/nb/q9zcrfm96k764pqtrycshxn40000gn/T/deeper/still");
        assert_eq!(socket_base_dir(long), PathBuf::from("/tmp"));
    }

    #[test]
    fn a_fake_helper_completes_the_handshake_and_is_terminated_on_close() {
        // The fake helper: a shell script that binds the socket with a tiny
        // python server, answers handshake with protocol 1, and exits on
        // terminate exactly like the Swift helper.
        let dir = tempfile::tempdir().unwrap();
        let script = fake_helper(dir.path());

        let mut provider = unchecked(script);
        let capabilities = provider.capabilities().unwrap();
        assert_eq!(capabilities["provider"], "fake");
        let windows = provider.list_windows(json!({"app": "Finder"})).unwrap();
        assert_eq!(windows["echo"], "listWindows");
        assert_eq!(windows["params"]["app"], "Finder");
        let unsupported = provider.action(ActionMethod::Drag, json!({})).unwrap_err();
        assert_eq!(unsupported.code, "unsupported_capability");
        let clicked = provider.action(ActionMethod::Click, json!({"app": "Finder", "elementIndex": 1})).unwrap();
        assert_eq!(clicked["echo"], "click");

        let socket_dir = provider.session.as_ref().unwrap().socket_dir.clone();
        assert!(socket_dir.exists());
        let left: Vec<_> = std::fs::read_dir(&socket_dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, ["provider.sock"], "the token is handed over a pipe and never written to disk");
        let pid = provider.session.as_ref().unwrap().child.id();
        provider.shutdown();
        assert!(!socket_dir.exists(), "socket directory must be removed on shutdown");
        assert!(!process_alive(pid), "helper must exit on terminate");
    }

    #[test]
    fn the_hook_runs_before_every_helper_start_including_a_restart() {
        let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = count.clone();
        // A helper that exits at once: every call is a fresh start attempt.
        let mut provider = unchecked(PathBuf::from("/usr/bin/true")).before_each_start(move || {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        assert!(provider.capabilities().is_err());
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(provider.list_apps().is_err());
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn the_test_escape_hatch_travels_only_in_the_handshake_and_only_when_asked() {
        assert_eq!(handshake_params(false), json!({}));
        assert_eq!(handshake_params(true), json!({"allowOwnWindowsForTests": true}));
    }

    #[test]
    fn the_token_pipe_holds_the_whole_token_and_then_ends() {
        use std::io::Read;
        let read = token_pipe("per-launch-secret").unwrap();
        use std::os::fd::AsRawFd;
        assert_ne!(read.as_raw_fd(), TOKEN_FD);
        let flags = unsafe { libc::fcntl(read.as_raw_fd(), libc::F_GETFD) };
        assert_ne!(flags & libc::FD_CLOEXEC, 0, "no other child may inherit the token");
        let mut text = String::new();
        std::fs::File::from(read).read_to_string(&mut text).unwrap();
        assert_eq!(text, "per-launch-secret");
    }

    fn process_alive(pid: u32) -> bool {
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    fn fake_helper(dir: &Path) -> PathBuf {
        let script = dir.join("fake-helper.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
echo ran >> "@RAN@"
exec /usr/bin/python3 - "$2" "$4" <<'PY'
import json, os, socket, sys
sock_path, token_fd = sys.argv[1], int(sys.argv[2])
token = b""
while True:
    chunk = os.read(token_fd, 4096)
    if not chunk:
        break
    token += chunk
os.close(token_fd)
token = token.decode().strip()
assert token, "the token must arrive on the inherited pipe"
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock_path)
server.listen(1)
conn, _ = server.accept()
buf = b""
while True:
    chunk = conn.recv(65536)
    if not chunk:
        break
    buf += chunk
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        req = json.loads(line)
        if req["token"] != token:
            reply = {"id": req["id"], "ok": False, "error": {"code": "permission_denied", "message": "bad token"}}
        elif req["method"] == "handshake":
            reply = {"id": req["id"], "ok": True, "result": {"protocolVersion": 1, "provider": "fake", "supports": {"windows": {"list": True}, "actions": {"click": True}}}}
        elif req["method"] == "terminate":
            conn.sendall((json.dumps({"id": req["id"], "ok": True, "result": {"ok": True}}) + "\n").encode())
            sys.exit(0)
        else:
            reply = {"id": req["id"], "ok": True, "result": {"echo": req["method"], "params": req["params"]}}
        conn.sendall((json.dumps(reply) + "\n").encode())
PY
"#
            .replace("@RAN@", &dir.join("ran").to_string_lossy()),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        script
    }

    fn accept_all() -> CodeCheck {
        std::sync::Arc::new(|_| Ok(()))
    }

    /// A provider that always starts `executable` and accepts any code.
    fn unchecked(executable: PathBuf) -> MacosNativeProvider {
        MacosNativeProvider::new(move || Ok(HelperLaunch { executable: executable.clone(), check: accept_all() }))
    }

    // A suspended start and a socket audit token exist only on macOS.
    #[test]
    #[cfg(target_os = "macos")]
    fn a_helper_whose_code_is_refused_never_runs_and_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let script = fake_helper(dir.path());
        let ran = dir.path().join("ran");
        let base = socket_fixture_dir();
        let checked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = checked.clone();
        let marker = ran.clone();
        let refuse: CodeCheck = std::sync::Arc::new(move |peer| {
            seen.lock().unwrap().push(peer);
            // Give an unsuspended process every chance to run its first line
            // (a new script can wait on a malware scan) before deciding.
            let deadline = Instant::now() + Duration::from_secs(3);
            while !marker.exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err("not the bundled helper".into())
        });
        let error = start_session_in(&script, base.path(), &refuse).err().unwrap();
        assert!(error.message.contains("was refused: not the bundled helper"), "{}", error.message);
        assert!(matches!(checked.lock().unwrap().as_slice(), [Peer::Pid(_)]), "checked once, by pid, before it ran");
        assert!(!ran.exists(), "a refused helper must not run a single line");
        assert_eq!(std::fs::read_dir(base.path()).unwrap().count(), 0);
    }

    // A suspended start and a socket audit token exist only on macOS.
    #[test]
    #[cfg(target_os = "macos")]
    fn an_accepted_helper_is_checked_by_pid_and_again_on_its_socket() {
        let dir = tempfile::tempdir().unwrap();
        let script = fake_helper(dir.path());
        let base = socket_fixture_dir();
        let checked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = checked.clone();
        let check: CodeCheck = std::sync::Arc::new(move |peer| {
            seen.lock().unwrap().push(peer);
            Ok(())
        });
        let started = start_session_in(&script, base.path(), &check).unwrap();
        let pid = started.child.id() as i32;
        let checked = checked.lock().unwrap().clone();
        assert_eq!(checked.len(), 2);
        assert_eq!(checked[0], Peer::Pid(pid));
        let Peer::AuditToken(token) = checked[1] else { panic!("the socket peer is checked by audit token") };
        assert_eq!(super::super::code_identity::audit_token_pid(&token), pid);
        started.close();
    }

    // A suspended start and a socket audit token exist only on macOS.
    #[test]
    #[cfg(target_os = "macos")]
    fn a_socket_held_by_another_process_than_the_helper_is_refused() {
        // Bind in this test process while the helper is still suspended. The
        // socket has a real, different peer PID before connection is attempted;
        // Python startup and a five-second helper lifetime cannot race it.
        let base = socket_fixture_dir();
        let root = base.path().to_path_buf();
        let listener = std::sync::Arc::new(std::sync::Mutex::new(None));
        let held = listener.clone();
        let check: CodeCheck = std::sync::Arc::new(move |peer| {
            assert!(matches!(peer, Peer::Pid(_)), "a mismatched socket must be refused before its code check");
            let mut entries = std::fs::read_dir(&root).unwrap();
            let socket = entries.next().unwrap().unwrap().path().join("provider.sock");
            assert!(entries.next().is_none());
            *held.lock().unwrap() = Some(std::os::unix::net::UnixListener::bind(socket).unwrap());
            Ok(())
        });
        let error = start_session_in(Path::new("/usr/bin/true"), base.path(), &check).err().unwrap();
        assert!(listener.lock().unwrap().is_some());
        assert_eq!(error.code, "provider_incompatible", "{}", error.message);
        assert!(error.message.contains("not by the helper just started"), "{}", error.message);
        assert_eq!(std::fs::read_dir(base.path()).unwrap().count(), 0);
    }

    #[test]
    fn every_start_resolves_the_helper_again_so_a_restart_is_checked_too() {
        let dir = tempfile::tempdir().unwrap();
        let script = fake_helper(dir.path());
        let starts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = starts.clone();
        // The first start finds the real helper; by the restart the copy has
        // been swapped and the check refuses it.
        let mut provider = MacosNativeProvider::new(move || {
            let n = counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let check: CodeCheck = if n == 0 { accept_all() } else { std::sync::Arc::new(|_| Err("swapped".into())) };
            Ok(HelperLaunch { executable: script.clone(), check })
        });
        assert_eq!(provider.capabilities().unwrap()["provider"], "fake");
        // The helper dies (killed by whoever swapped its bundle).
        let pid = provider.session.as_ref().unwrap().child.id();
        unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
        std::thread::sleep(Duration::from_millis(200));
        assert!(provider.list_apps().is_err(), "the dead helper's socket fails");
        let error = provider.list_apps().unwrap_err();
        assert!(error.message.contains("swapped"), "{}", error.message);
        assert_eq!(starts.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn is_executable_file_requires_regular_executable_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        assert!(!is_executable_file(dir.path()));
        assert!(!is_executable_file(&dir.path().join("missing")));

        let file = dir.path().join("helper");
        std::fs::write(&file, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(!is_executable_file(&file));

        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_executable_file(&file));
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn resolve_verified_helper_launch_rejects_unsigned_and_accepts_signed_bundle() {
        use std::os::unix::fs::PermissionsExt;

        let resources = tempfile::tempdir().unwrap();
        let app_dir = resources.path().join(super::super::HELPER_APP_NAME);
        let exec = app_dir
            .join("Contents/MacOS")
            .join(super::super::HELPER_EXECUTABLE_NAME);
        std::fs::create_dir_all(exec.parent().unwrap()).unwrap();
        std::fs::write(&exec, b"#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&exec, std::fs::Permissions::from_mode(0o755)).unwrap();

        // Unsigned shell script MUST be rejected by code-identity verification.
        assert!(resolve_verified_helper_launch(Some(resources.path()), None).is_none());
        assert_eq!(resolve_helper_executable(Some(resources.path())), None);

        // Replace with a properly ad-hoc signed Mach-O bundle (like code_identity tests).
        std::fs::write(
            app_dir.join("Contents/Info.plist"),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>CFBundleIdentifier</key><string>com.terminalx.test.helper.verified</string>\n<key>CFBundleExecutable</key><string>{}</string>\n<key>CFBundlePackageType</key><string>APPL</string>\n</dict></plist>\n",
                super::super::HELPER_EXECUTABLE_NAME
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
                "com.terminalx.test.helper.verified",
            ])
            .arg(&app_dir)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());

        if is_macos_14_or_newer() {
            let launch = resolve_verified_helper_launch(Some(resources.path()), None)
                .expect("signed helper bundle should resolve cleanly");
            assert_eq!(launch.executable, exec);
            assert_eq!(resolve_helper_executable(Some(resources.path())), Some(exec));
            // Release app identifier must still reject non-release helper identifier.
            assert!(
                resolve_verified_helper_launch(
                    Some(resources.path()),
                    Some(super::super::permissions::RELEASE_APP_IDENTIFIER),
                )
                .is_none()
            );
        } else {
            assert!(resolve_verified_helper_launch(Some(resources.path()), None).is_none());
        }
    }

    #[test]
    fn connect_retry_backoff_ramps_from_2ms_to_50ms_and_connects_fast() {
        assert_eq!(connect_retry_delay(0), Duration::from_millis(2));
        assert_eq!(connect_retry_delay(1), Duration::from_millis(5));
        assert_eq!(connect_retry_delay(2), Duration::from_millis(10));
        assert_eq!(connect_retry_delay(3), Duration::from_millis(25));
        assert_eq!(connect_retry_delay(4), Duration::from_millis(50));
        assert_eq!(connect_retry_delay(99), Duration::from_millis(50));

        let base = socket_fixture_dir();
        let sock_path = base.path().join("fast-connect.sock");
        let bind_path = sock_path.clone();
        let binder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            let listener = std::os::unix::net::UnixListener::bind(&bind_path).unwrap();
            let _ = listener.accept();
        });
        let mut child = spawn_checked(
            Path::new("/bin/sleep"),
            &["5".into()],
            None,
            None,
            &accept_all(),
        )
        .unwrap();
        let started = Instant::now();
        let stream = connect_with_retry(&sock_path, &mut child, Duration::from_secs(2)).unwrap();
        let elapsed = started.elapsed();
        drop(stream);
        child.force_kill();
        child.wait();
        binder.join().unwrap();
        assert!(
            elapsed < Duration::from_millis(80),
            "exponential backoff should connect well before legacy 100ms fixed retry (took {elapsed:?})"
        );
    }

    #[test]
    fn in_band_permission_status_and_indicator_rpc_with_graceful_fallback() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        // Helper supporting permissionStatus, showIndicator, hideIndicator.
        let modern = dir.path().join("modern-helper.sh");
        std::fs::write(
            &modern,
            r#"#!/bin/sh
exec /usr/bin/python3 - "$2" "$4" <<'PY'
import json, os, socket, sys
sock_path, token_fd = sys.argv[1], int(sys.argv[2])
token = b""
while True:
    chunk = os.read(token_fd, 4096)
    if not chunk:
        break
    token += chunk
os.close(token_fd)
token = token.decode().strip()
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock_path)
server.listen(1)
conn, _ = server.accept()
buf = b""
while True:
    chunk = conn.recv(65536)
    if not chunk:
        break
    buf += chunk
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        req = json.loads(line)
        m = req["method"]
        if m == "handshake":
            reply = {"id": req["id"], "ok": True, "result": {"protocolVersion": 1, "provider": "modern", "supports": {"windows": {"list": True}, "actions": {"click": True}}}}
        elif m == "permissionStatus":
            reply = {"id": req["id"], "ok": True, "result": {"accessibility": "granted", "screenshots": "not-granted"}}
        elif m in ("showIndicator", "hideIndicator"):
            reply = {"id": req["id"], "ok": True, "result": {"ok": True}}
        elif m == "terminate":
            conn.sendall((json.dumps({"id": req["id"], "ok": True, "result": {"ok": True}}) + "\n").encode())
            sys.exit(0)
        else:
            reply = {"id": req["id"], "ok": False, "error": {"code": "invalid_argument", "message": f"unknown method '{m}'"}}
        conn.sendall((json.dumps(reply) + "\n").encode())
PY
"#,
        )
        .unwrap();
        std::fs::set_permissions(&modern, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut provider = unchecked(modern);
        // Before session starts, in-band calls return None / false without spawning.
        assert!(provider.try_permission_status_in_band().is_none());
        assert!(!provider.try_show_indicator(json!({})).unwrap());

        // Start session via capabilities.
        assert_eq!(provider.capabilities().unwrap()["provider"], "modern");
        let perms = provider.try_permission_status_in_band().unwrap();
        assert_eq!(perms.get("accessibility").map(String::as_str), Some("granted"));
        assert_eq!(perms.get("screenshots").map(String::as_str), Some("not-granted"));
        assert!(provider.try_show_indicator(json!({"windowKey": "42", "x": 0, "y": 0, "width": 100, "height": 100})).unwrap());
        assert!(provider.try_hide_indicator("42").unwrap());
        provider.shutdown();

        // Legacy helper returning invalid_argument for unknown methods degrades cleanly without dropping session.
        let legacy = dir.path().join("legacy-helper.sh");
        std::fs::write(
            &legacy,
            r#"#!/bin/sh
exec /usr/bin/python3 - "$2" "$4" <<'PY'
import json, os, socket, sys
sock_path, token_fd = sys.argv[1], int(sys.argv[2])
token = b""
while True:
    chunk = os.read(token_fd, 4096)
    if not chunk:
        break
    token += chunk
os.close(token_fd)
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock_path)
server.listen(1)
conn, _ = server.accept()
buf = b""
while True:
    chunk = conn.recv(65536)
    if not chunk:
        break
    buf += chunk
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        req = json.loads(line)
        m = req["method"]
        if m == "handshake":
            reply = {"id": req["id"], "ok": True, "result": {"protocolVersion": 1, "provider": "legacy", "supports": {"windows": {"list": True}, "actions": {"click": True}}}}
        elif m == "listApps":
            reply = {"id": req["id"], "ok": True, "result": {"apps": []}}
        elif m == "terminate":
            conn.sendall((json.dumps({"id": req["id"], "ok": True, "result": {"ok": True}}) + "\n").encode())
            sys.exit(0)
        else:
            reply = {"id": req["id"], "ok": False, "error": {"code": "invalid_argument", "message": f"unknown method '{m}'"}}
        conn.sendall((json.dumps(reply) + "\n").encode())
PY
"#,
        )
        .unwrap();
        std::fs::set_permissions(&legacy, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut legacy_provider = unchecked(legacy);
        assert_eq!(legacy_provider.capabilities().unwrap()["provider"], "legacy");
        assert!(legacy_provider.try_permission_status_in_band().is_none());
        assert!(!legacy_provider.in_band_permission_status_supported);
        assert!(!legacy_provider.try_show_indicator(json!({"windowKey": "1"})).unwrap());
        assert!(!legacy_provider.in_band_indicator_supported);
        // Session stays alive and healthy after unknown-method fallbacks.
        assert_eq!(legacy_provider.list_apps().unwrap(), json!({"apps": []}));
        legacy_provider.shutdown();
    }

    #[test]
    fn capture_frame_and_execute_batch_forward_over_socket_and_fallback_cleanly_on_legacy_helper() {
        use std::os::unix::fs::PermissionsExt;

        let dir = socket_fixture_dir();
        let script = dir.path().join("fastpath-helper.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
exec /usr/bin/python3 - "$2" "$4" <<'PY'
import json, os, socket, sys
sock_path, token_fd = sys.argv[1], int(sys.argv[2])
token = b""
while True:
    chunk = os.read(token_fd, 4096)
    if not chunk:
        break
    token += chunk
os.close(token_fd)
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock_path)
server.listen(1)
conn, _ = server.accept()
buf = b""
while True:
    chunk = conn.recv(65536)
    if not chunk:
        break
    buf += chunk
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        req = json.loads(line)
        m = req["method"]
        p = req.get("params", {})
        if m == "handshake":
            reply = {"id": req["id"], "ok": True, "result": {
                "protocolVersion": 1,
                "provider": "fastpath-fake",
                "supports": {
                    "observation": {"screenshot": True, "captureFrame": True},
                    "actions": {"click": True, "executeBatch": True, "fastPath": True},
                },
            }}
        elif m == "captureFrame":
            if p.get("maxEdge") == 1:
                reply = {"id": req["id"], "ok": False, "error": {"code": "invalid_argument", "message": "maxEdge out of range"}}
            elif p.get("ifNoneMatch") == "deadbeef00000001":
                reply = {"id": req["id"], "ok": True, "result": {
                    "unchanged": True, "frameHash": "deadbeef00000001", "format": "jpeg",
                    "data": None, "width": 1280, "height": 800, "scale": 1.0, "bytes": 0,
                    "captureMs": 4.2, "encodeMs": 0.0, "engine": "screenCaptureKit"
                }}
            else:
                reply = {"id": req["id"], "ok": True, "result": {
                    "unchanged": False, "frameHash": "deadbeef00000001", "format": p.get("format", "jpeg"),
                    "data": "/9j/4AAQ", "width": 1280, "height": 800, "scale": 1.0, "bytes": 6,
                    "captureMs": 14.5, "encodeMs": 1.8, "engine": "screenCaptureKit"
                }}
        elif m == "executeBatch":
            actions = p.get("actions", [])
            reply = {"id": req["id"], "ok": True, "result": {
                "ok": True,
                "completedCount": len(actions),
                "totalCount": len(actions),
                "fastPath": bool(p.get("fastPath", False)),
                "totalMs": 22.4,
                "targetWindowId": p.get("windowId", 77),
                "results": [{"index": i, "type": a.get("type", ""), "ok": True, "path": "synthetic", "durationMs": 10.0} for i, a in enumerate(actions)],
                "frame": None,
            }}
        elif m == "terminate":
            conn.sendall((json.dumps({"id": req["id"], "ok": True, "result": {"ok": True}}) + "\n").encode())
            sys.exit(0)
        else:
            reply = {"id": req["id"], "ok": False, "error": {"code": "invalid_argument", "message": f"unknown method '{m}'"}}
        conn.sendall((json.dumps(reply) + "\n").encode())
PY
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut provider = unchecked(script);
        let frame = provider
            .try_capture_frame(json!({"app": "Chrome", "format": "jpeg"}))
            .unwrap()
            .expect("fastpath helper supports captureFrame");
        assert_eq!(frame["unchanged"], false);
        assert_eq!(frame["frameHash"], "deadbeef00000001");

        let unchanged = provider
            .try_capture_frame(json!({"app": "Chrome", "ifNoneMatch": "deadbeef00000001"}))
            .unwrap()
            .expect("unchanged fast-path returned");
        assert_eq!(unchanged["unchanged"], true);
        assert_eq!(unchanged["bytes"], 0);

        // Real validation errors propagate instead of triggering fallback.
        let bad = provider
            .try_capture_frame(json!({"app": "Chrome", "maxEdge": 1}))
            .unwrap_err();
        assert_eq!(bad.code, "invalid_argument");
        assert!(provider.in_band_capture_frame_supported);

        let batch = provider
            .try_execute_batch(json!({
                "app": "Chrome",
                "windowId": 77,
                "fastPath": true,
                "actions": [
                    {"type": "click", "x": 100, "y": 200},
                    {"type": "typeText", "text": "skycua"}
                ]
            }))
            .unwrap()
            .expect("fastpath helper supports executeBatch");
        assert_eq!(batch["completedCount"], 2);
        assert_eq!(batch["fastPath"], true);
        provider.shutdown();

        // Legacy helper returning "unknown method" degrades cleanly to Ok(None) while staying healthy.
        let legacy = dir.path().join("legacy-batch-helper.sh");
        std::fs::write(
            &legacy,
            r#"#!/bin/sh
exec /usr/bin/python3 - "$2" "$4" <<'PY'
import json, os, socket, sys
sock_path, token_fd = sys.argv[1], int(sys.argv[2])
token = b""
while True:
    chunk = os.read(token_fd, 4096)
    if not chunk:
        break
    token += chunk
os.close(token_fd)
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock_path)
server.listen(1)
conn, _ = server.accept()
buf = b""
while True:
    chunk = conn.recv(65536)
    if not chunk:
        break
    buf += chunk
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        req = json.loads(line)
        m = req["method"]
        if m == "handshake":
            reply = {"id": req["id"], "ok": True, "result": {"protocolVersion": 1, "provider": "legacy", "supports": {"actions": {"click": True}}}}
        elif m == "listApps":
            reply = {"id": req["id"], "ok": True, "result": {"apps": []}}
        elif m == "terminate":
            conn.sendall((json.dumps({"id": req["id"], "ok": True, "result": {"ok": True}}) + "\n").encode())
            sys.exit(0)
        else:
            reply = {"id": req["id"], "ok": False, "error": {"code": "invalid_argument", "message": f"unknown method '{m}'"}}
        conn.sendall((json.dumps(reply) + "\n").encode())
PY
"#,
        )
        .unwrap();
        std::fs::set_permissions(&legacy, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut legacy_provider = unchecked(legacy);
        assert!(legacy_provider.try_capture_frame(json!({"app": "Chrome"})).unwrap().is_none());
        assert!(!legacy_provider.in_band_capture_frame_supported);
        assert!(legacy_provider.try_execute_batch(json!({"app": "Chrome", "actions": []})).unwrap().is_none());
        assert!(!legacy_provider.in_band_execute_batch_supported);
        assert_eq!(legacy_provider.list_apps().unwrap(), json!({"apps": []}));
        legacy_provider.shutdown();
    }

    #[test]
    #[ignore]
    fn bench_connect_with_retry_timing() {
        let base = socket_fixture_dir();
        let mut total = Duration::ZERO;
        let trials = 10usize;
        for i in 0..trials {
            let sock_path = base.path().join(format!("bench-{i}.sock"));
            let bind_path = sock_path.clone();
            let binder = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(10));
                let listener = std::os::unix::net::UnixListener::bind(&bind_path).unwrap();
                let _ = listener.accept();
            });
            // Spawn a harmless long-lived process so child.try_wait() reports Ok(None).
            let mut child = spawn_checked(
                Path::new("/bin/sleep"),
                &["5".into()],
                None,
                None,
                &accept_all(),
            )
            .unwrap();
            let t0 = Instant::now();
            let stream = connect_with_retry(&sock_path, &mut child, Duration::from_secs(2)).unwrap();
            let elapsed = t0.elapsed();
            total += elapsed;
            drop(stream);
            child.force_kill();
            child.wait();
            binder.join().unwrap();
            let _ = std::fs::remove_file(&sock_path);
        }
        let avg_ms = total.as_secs_f64() * 1000.0 / (trials as f64);
        println!("BENCH connect_with_retry (10ms bind delay, {trials} trials): avg={avg_ms:.2}ms");
    }

}
