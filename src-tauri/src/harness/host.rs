//! Child process host: spawn an agent CLI with piped stdio, stream its lines,
//! and never let a dead or superseded child be mistaken for the live one.
//!
//! Each spawn carries an epoch (per key) and the global kill generation. After
//! the fork returns, both are re-checked; if either moved — a kill or a newer
//! spawn won the race — the fresh child is terminated and the caller gets an
//! error without a single line being delivered. Exits are reported with the
//! pid so a late exit from an old child can be told apart from the current one.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use anyhow::{bail, Context, Result};

use crate::enterprise_secrets::{current_unix_ms, ApprovedSecretHandleStore, RedactedSecret};

pub struct LiveChild {
    pub pid: u32,
    pub epoch: u64,
    stdin: Mutex<Option<ChildStdin>>,
    frame: Mutex<()>,
    terminal: Arc<Mutex<Option<TerminalReceipt>>>,
    /// Keeps `pid` from passing to another program for as long as anybody
    /// knows this child, also after it has ended. `None` in tests only.
    #[cfg(windows)]
    held: Option<crate::win::process::Held>,
}

/// Reader termination is separate from leader exit. Only Eof confirms drain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReaderEnd { Eof, ReadError, Panicked, Cancelled }

/// Observed after both reader threads have joined. This does not certify that
/// descendants/process-group members are gone, or that journal delivery succeeded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalReceipt {
    pub pid: u32,
    pub epoch: u64,
    pub leader_reaped: bool,
    pub code: Option<i32>,
    pub stdout: ReaderEnd,
    pub stderr: ReaderEnd,
    pub exit_callback_panicked: bool,
    pub drain_callback_panicked: bool,
}

impl LiveChild {
    /// None while the leader or either owned reader has not finished.
    pub fn terminal_receipt(&self) -> Option<TerminalReceipt> {
        self.terminal.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn write_line(&self, line: &str) -> Result<()> {
        // A partial frame cannot be interleaved with a control reply. Do
        // not wait here: callers may own the runtime the writer needs.
        let _frame = self.frame.try_lock().map_err(|_| anyhow::anyhow!("child input frame is still being written"))?;
        let mut bytes = line.as_bytes().to_vec();
        bytes.push(b'\n');
        let mut offset = 0;
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while offset < bytes.len() {
            anyhow::ensure!(std::time::Instant::now() < deadline, "child input pipe timed out");
            match self.try_write_stdin(&bytes[offset..]) {
                Ok(0) => bail!("child input pipe closed"),
                Ok(written) => offset += written,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(5)),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {},
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }
    pub(crate) fn input_frame(&self) -> Result<std::sync::MutexGuard<'_, ()>> {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            match self.frame.try_lock() {
                Ok(frame) => return Ok(frame),
                Err(std::sync::TryLockError::Poisoned(error)) => return Ok(error.into_inner()),
                Err(std::sync::TryLockError::WouldBlock) => {
                    anyhow::ensure!(std::time::Instant::now() < deadline, "previous child input frame did not finish");
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        }
    }
    /// Owned stdio writers never wait for pipe capacity
    /// while the caller holds final-admission/runtime authority. ChildStdin is
    /// unbuffered; the caller owns framing, partial writes and their deadline.
    #[cfg(unix)]
    pub(crate) fn try_write_stdin(&self, bytes: &[u8]) -> std::io::Result<usize> {
        use std::os::fd::AsRawFd;
        let guard = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
        let stdin = guard.as_ref().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "child stdin closed"))?;
        let fd = stdin.as_raw_fd();
        // The dedicated writer owns framing. ACP also holds input_frame,
        // preventing synchronous control writes from interleaving chunks.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags == -1 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            let written = libc::write(fd, bytes.as_ptr().cast(), bytes.len());
            if written < 0 { Err(std::io::Error::last_os_error()) } else { Ok(written as usize) }
        }
    }

    /// Windows: the pipe end is put in no-wait mode, the named-pipe form of
    /// `O_NONBLOCK`. A write then takes what fits in the pipe's buffer and
    /// returns at once; none of it fitting is `WouldBlock`, as on Unix.
    #[cfg(windows)]
    pub(crate) fn try_write_stdin(&self, bytes: &[u8]) -> std::io::Result<usize> {
        let guard = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
        let stdin = guard.as_ref().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "child stdin closed"))?;
        try_write_pipe_nowait(stdin, bytes)
    }

    #[cfg(not(any(unix, windows)))]
    pub(crate) fn try_write_stdin(&self, _bytes: &[u8]) -> std::io::Result<usize> {
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "nonblocking child input is not available here"))
    }

    pub fn close_stdin(&self) {
        let mut guard = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
        guard.take();
    }

    /// End it and what it started; one that has ended already, and what it
    /// left running, is left alone on Windows.
    pub(crate) fn end(&self) {
        #[cfg(unix)]
        terminate(self.pid);
        #[cfg(windows)]
        self.end_after(|| {});
    }

    /// [`Self::end`] with its input closed first, at which it may end by itself.
    pub(crate) fn close_and_end(&self) {
        #[cfg(unix)]
        {
            self.close_stdin();
            terminate(self.pid);
        }
        #[cfg(windows)]
        self.end_after(|| self.close_stdin());
    }

    /// [`Self::end`] for one that was asked before and is still there.
    fn end_now(&self) {
        #[cfg(unix)]
        kill_now(self.pid);
        #[cfg(windows)]
        self.end();
    }

    #[cfg(windows)]
    fn end_after(&self, close_input: impl FnOnce()) {
        let Some(held) = &self.held else { return close_input() };
        if let Err(error) = crate::win::process::end_tree(held, close_input) {
            log::warn!("end process {}: {error}", self.pid);
        }
    }
}

/// Nonblocking write to a Windows child stdin pipe using `PIPE_NOWAIT`,
/// halving chunk sizes up to `STDIN_CHUNK` and returning `WouldBlock` when full.
#[cfg(windows)]
pub(crate) fn try_write_pipe_nowait(stdin: &std::process::ChildStdin, bytes: &[u8]) -> std::io::Result<usize> {
    try_write_pipe_nowait_cancellable(stdin, bytes, || false)
}

#[cfg(windows)]
pub(crate) fn try_write_pipe_nowait_cancellable(
    stdin: &std::process::ChildStdin,
    bytes: &[u8],
    is_cancelled: impl Fn() -> bool,
) -> std::io::Result<usize> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;
    use windows_sys::Win32::System::Pipes::{SetNamedPipeHandleState, PIPE_NOWAIT};
    let handle = stdin.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
    if bytes.is_empty() {
        return Ok(0);
    }
    let mode = PIPE_NOWAIT;
    // SAFETY: a live pipe handle the caller owns; only the wait mode is changed.
    if unsafe { SetNamedPipeHandleState(handle, &mode, std::ptr::null(), std::ptr::null()) } == 0 {
        let error = std::io::Error::last_os_error();
        // A pipe in wait mode cannot change while the child has input it has not read: not now, rather than never.
        if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) {
            return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "child input pipe has unread input"));
        }
        return Err(error);
    }
    let mut size = bytes.len().min(STDIN_CHUNK);
    loop {
        if is_cancelled() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "child input pipe write cancelled",
            ));
        }
        let written = write_now(handle, &bytes[..size])?;
        if written > 0 {
            return Ok(written);
        }
        if size == 1 {
            return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "child input pipe is full"));
        }
        size /= 2;
    }
}

/// The most a no-wait pipe write offers at once (see `try_write_stdin`).
#[cfg(windows)]
const STDIN_CHUNK: usize = 64 * 1024;

/// One write to a no-wait pipe: how much of `bytes` it took, all or none.
#[cfg(windows)]
fn write_now(handle: windows_sys::Win32::Foundation::HANDLE, bytes: &[u8]) -> std::io::Result<usize> {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_IO_INCOMPLETE, ERROR_IO_PENDING};
    use windows_sys::Win32::Storage::FileSystem::WriteFile;
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
    let mut written = 0u32;
    // The runtime's end of a child's pipe may be opened for overlapped I/O;
    // an OVERLAPPED is valid either way, and in no-wait mode the write
    // completes at once.
    // SAFETY: zeroed OVERLAPPED is its documented initial state.
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    // SAFETY: `bytes` outlives the call, which completes before it returns
    // (or is waited for below); its length is at most `STDIN_CHUNK`.
    let done = unsafe { WriteFile(handle, bytes.as_ptr(), bytes.len() as u32, &mut written, &mut overlapped) };
    if done == 0 {
        // SAFETY: reads the calling thread's last error.
        if unsafe { GetLastError() } != ERROR_IO_PENDING {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: the same handle and OVERLAPPED; a no-wait pipe does not
        // leave a write pending, so this is a safeguard, cancelled if not done.
        if unsafe { GetOverlappedResult(handle, &overlapped, &mut written, 0) } == 0 {
            // SAFETY: reads the calling thread's last error.
            if unsafe { GetLastError() } != ERROR_IO_INCOMPLETE {
                // The pipe broke (the child is gone): an error, not a full pipe.
                return Err(std::io::Error::last_os_error());
            }
            // SAFETY: the same handle and OVERLAPPED; the cancelled write is
            // waited for, so neither is in use once this returns.
            unsafe {
                CancelIoEx(handle, &overlapped);
                GetOverlappedResult(handle, &overlapped, &mut written, 1);
            }
        }
    }
    Ok(written as usize)
}

/// What a spawn wants to be told about its child.
pub trait Sink: Send + Sync + 'static {
    fn stdout_line(&self, line: String);
    fn stderr_line(&self, line: String);
    fn exited(&self, pid: u32, code: Option<i32>);
    /// All owned readers have joined. Existing sinks retain their exit behavior.
    fn drained(&self, _receipt: &TerminalReceipt) {}
    fn stdout_closed(&self, _end: ReaderEnd) {}
}

type ChildMap = Arc<Mutex<HashMap<String, Arc<LiveChild>>>>;

#[derive(Default)]
pub struct Host {
    children: ChildMap,
    epochs: Mutex<HashMap<String, u64>>,
    kill_gen: AtomicU64,
    secret_handles: Mutex<Arc<ApprovedSecretHandleStore>>,
}

pub struct SpawnSpec<'a> {
    pub program: &'a Path,
    pub args: &'a [String],
    pub cwd: &'a Path,
    pub env: &'a [(String, String)],
    /// Inherited variables the child must not see, such as a credential a
    /// cloud grant replaces (`cloud_grants::LaunchGrant::env`).
    pub unset: &'a [String],
}

impl Host {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn attach_secret_handles(&self, store: Arc<ApprovedSecretHandleStore>) {
        *self.secret_handles.lock().unwrap_or_else(|e| e.into_inner()) = store;
    }

    fn secret_store(&self) -> Arc<ApprovedSecretHandleStore> {
        Arc::clone(&self.secret_handles.lock().unwrap_or_else(|e| e.into_inner()))
    }

    pub fn get(&self, key: &str) -> Option<Arc<LiveChild>> {
        self.children.lock().unwrap().get(key).cloned()
    }

    fn bump_epoch(&self, key: &str) -> u64 {
        let mut e = self.epochs.lock().unwrap();
        let v = e.entry(key.to_string()).or_insert(0);
        *v += 1;
        *v
    }

    /// Spawn a child for `key` with no secrets, evicting any previous one.
    #[cfg(test)]
    pub fn spawn(&self, key: &str, spec: SpawnSpec<'_>, sink: Arc<dyn Sink>) -> Result<Arc<LiveChild>> {
        self.spawn_inner(key, spec, None, sink)
    }

    /// Spawn a child for `key` while consuming any approved 1Password secret
    /// handles bound to `(session_id, tab_id)` directly into its isolated env
    /// and scrubbing stdout/stderr lines before delivering them to `sink`.
    pub fn spawn_with_secret_scope(
        &self,
        key: &str,
        spec: SpawnSpec<'_>,
        session_id: &str,
        tab_id: Option<&str>,
        sink: Arc<dyn Sink>,
    ) -> Result<Arc<LiveChild>> {
        self.spawn_inner(key, spec, Some((session_id, tab_id)), sink)
    }

    fn spawn_inner(
        &self,
        key: &str,
        spec: SpawnSpec<'_>,
        secret_scope: Option<(&str, Option<&str>)>,
        sink: Arc<dyn Sink>,
    ) -> Result<Arc<LiveChild>> {
        // Ending it can take a moment, in which other tabs need the list.
        let old = self.children.lock().unwrap().remove(key);
        if let Some(old) = old {
            old.end();
        }
        let epoch = self.bump_epoch(key);
        let gen = self.kill_gen.load(Ordering::SeqCst);

        let mut cmd = crate::binpath::command_for(spec.program);
        cmd.args(spec.args)
            .current_dir(spec.cwd)
            .env("PATH", crate::binpath::login_path())
            .env("TERM", "dumb")
            .env("NO_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for name in spec.unset {
            cmd.env_remove(name);
        }
        let opencode_auth = crate::harness::opencode::bind_spawn_auth(spec.program, spec.args);
        let opencode_port = opencode_auth.as_ref().map(|(port, _)| *port);
        for (k, v) in spec.env {
            cmd.env(k, v);
        }
        if let Some((_, auth_env)) = &opencode_auth {
            for (k, v) in auth_env {
                cmd.env(k, v);
            }
        }
        let secret_store = self.secret_store();
        let child_secrets: Arc<Vec<RedactedSecret>> = if let Some((session_id, tab_id)) = secret_scope {
            let (_applied, snapshot) = secret_store
                .apply_bound_handles_to_command(session_id, tab_id, &[], &mut cmd, current_unix_ms())
                .map_err(|err| anyhow::anyhow!("{err}"))?;
            Arc::new(snapshot)
        } else {
            Arc::new(Vec::new())
        };
        crate::process_safety::isolate(&mut cmd);
        let child = cmd.spawn().with_context(|| format!("spawn {}", spec.program.display()))?;
        let pid = child.id();
        #[cfg(unix)]
        crate::agents_left::started(pid);
        if let Some(port) = opencode_port {
            crate::harness::opencode::attach_spawn_pid(port, pid);
        }
        let mut start = StartingChild { child: Some(child), readers: Vec::new() };
        let terminal = Arc::new(Mutex::new(None));
        let setup = (|| -> Result<Arc<LiveChild>> {
            let child = start.child.as_mut().unwrap();
            let stdout = child.stdout.take().context("no stdout")?;
            let stderr = child.stderr.take().context("no stderr")?;
            let stdin = child.stdin.take().context("no stdin")?;
            let live = Arc::new(LiveChild {
                pid,
                epoch,
                stdin: Mutex::new(Some(stdin)),
                frame: Mutex::new(()),
                terminal: terminal.clone(),
                #[cfg(windows)]
                held: Some(crate::win::process::Held::child(child).context("hold the process")?),
            });
            let out_sink = sink.clone();
            let out_patterns = Arc::clone(&child_secrets);
            start.readers.push(start_reader(format!("stdout-{key}"), move || {
                let end = read_stdout(stdout, |mut line| {
                    // Use ONLY this child's own credentials, and parse JSON protocol
                    // lines before scrubbing string values/keys so numeric secrets
                    // never corrupt JSON-RPC syntax.
                    if !out_patterns.is_empty() {
                        crate::enterprise_secrets::redact_json_line_in_place(&mut line, &out_patterns);
                    }
                    out_sink.stdout_line(line);
                });
                out_sink.stdout_closed(end);
                end
            })?);
            let err_sink = sink.clone();
            let err_patterns = Arc::clone(&child_secrets);
            start.readers.push(start_reader(format!("stderr-{key}"), move || {
                for line in BufReader::new(stderr).lines() {
                    match line {
                        Ok(mut line) => {
                            if !err_patterns.is_empty() {
                                crate::enterprise_secrets::redact_text_in_place(&mut line, &err_patterns);
                            }
                            err_sink.stderr_line(line);
                        }
                        Err(_) => return ReaderEnd::ReadError,
                    }
                }
                ReaderEnd::Eof
            })?);

            // The wait worker receives ownership only after every fallible
            // thread start. Failed setup cannot dispatch into the caller's tab
            // mutex: readers are parked on private, one-shot start channels.
            let (tx, rx) = mpsc::channel::<StartingChild>();
            let children = self.children.clone();
            let owned_key = key.to_string();
            let waiter = std::thread::Builder::new().name(format!("wait-{key}")).spawn(move || {
                if let Ok(mut started) = rx.recv() {
                    let mut child = started.child.take().unwrap();
                    let readers = std::mem::take(&mut started.readers);
                    let handles: Vec<_> = readers.into_iter().map(|reader| reader.begin()).collect();
                    let status = child.wait();
                    let code = status.as_ref().ok().and_then(|s| s.code());
                    // On wait failure still attempt owned cleanup, without
                    // manufacturing a successful exit status.
                    let reaped = status.is_ok() || stop_and_reap(&mut child).is_ok();
                    if let Some(port) = opencode_port {
                        crate::harness::opencode::clear_port_auth(port, Some(pid));
                    }
                    let mut map = children.lock().unwrap();
                    if map.get(&owned_key).map(|c| (c.pid, c.epoch)) == Some((pid, epoch)) {
                        map.remove(&owned_key);
                    }
                    drop(map);
                    let receipt = finish_readers(pid, epoch, reaped, code, handles, sink.as_ref());
                    *terminal.lock().unwrap_or_else(|e| e.into_inner()) = Some(receipt);
                }
            })?;

            // Hold epoch and registry together through final admission. kill_all
            // increments its generation before taking the registry lock.
            let epochs = self.epochs.lock().unwrap();
            let mut map = self.children.lock().unwrap();
            if self.kill_gen.load(Ordering::SeqCst) != gen || epochs.get(key).copied() != Some(epoch) {
                drop(map);
                drop(epochs);
                drop(tx);
                let _ = waiter.join();
                bail!("start was cancelled");
            }
            map.insert(key.to_string(), live.clone());
            drop(map);
            drop(epochs);
            // Release Host gates before permitting callbacks. A concurrent kill
            // now sees the registered child; it cannot invalidate cleanup ownership.
            let owned = StartingChild { child: start.child.take(), readers: std::mem::take(&mut start.readers) };
            if let Err(err) = tx.send(owned) {
                start = err.0;
                let mut map = self.children.lock().unwrap();
                if map.get(key).map(|c| (c.pid, c.epoch)) == Some((pid, epoch)) { map.remove(key); }
                drop(map);
                let _ = waiter.join();
                bail!("child wait worker unavailable");
            }
            Ok(live)
        })();
        match setup {
            Ok(live) => Ok(live),
            Err(error) => {
                if let Some(port) = opencode_port {
                    crate::harness::opencode::clear_port_auth(port, Some(pid));
                }
                // Independent of tab callbacks and Host registry membership.
                // Attempt every cleanup step even if an earlier one fails.
                let cleanup = start.rollback();
                match cleanup {
                    Ok(()) => Err(error),
                    Err(cleanup) => Err(error.context(format!("partial start cleanup failed: {cleanup}"))),
                }
            }
        }
    }

    pub fn kill(&self, key: &str) {
        let child = self.children.lock().unwrap().remove(key);
        if let Some(child) = child {
            child.close_and_end();
        }
    }

    pub fn kill_all(&self) {
        self.kill_gen.fetch_add(1, Ordering::SeqCst);
        let all: Vec<Arc<LiveChild>> = self.children.lock().unwrap().drain().map(|(_, c)| c).collect();
        for child in all {
            child.close_and_end();
        }
    }

    pub fn is_live(&self, key: &str) -> bool {
        self.children.lock().unwrap().contains_key(key)
    }

    /// A process that is about to exit cannot leave escalation on a detached
    /// timer thread. Wait here, forcing stubborn children before returning.
    pub(crate) fn kill_all_and_wait(&self, timeout: Duration) {
        // Kept until they are gone, and their numbers with them.
        let children: Vec<Arc<LiveChild>> = self.children.lock().unwrap().values().cloned().collect();
        self.kill_all();
        let started = std::time::Instant::now();
        while children.iter().any(|child| group_or_process_alive(child.pid)) && started.elapsed() < timeout {
            if started.elapsed() >= Duration::from_millis(400) {
                for child in children.iter().filter(|child| group_or_process_alive(child.pid)) { child.end_now(); }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Whether the child `pid` of this app has ended, also while nobody has taken
/// note of it yet: until then it still counts as alive.
pub(crate) fn has_ended(pid: u32) -> bool {
    #[cfg(unix)]
    loop {
        // SAFETY: zero is valid siginfo storage, and WNOWAIT leaves the child
        // to its own waiter.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        // id_t is signed on some Unix targets and unsigned on others.
        #[allow(clippy::unnecessary_cast)]
        let seen = unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
        // SAFETY: waitid initialized the siginfo union's child fields.
        if seen == 0 { return unsafe { info.si_pid() } != 0; }
        // Its waiter has it already, or it was never a child.
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted { return !is_alive(pid); }
    }
    #[cfg(not(unix))]
    !is_alive(pid)
}

/// A child can exit before a descendant that ignored TERM. Its process group
/// still belongs to this launch until its last member exits.
pub(crate) fn group_or_process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal zero observes the owned process group without mutation.
        let group = unsafe { libc::kill(-(pid as i32), 0) } == 0
            || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH);
        group || is_alive(pid)
    }
    #[cfg(not(unix))]
    is_alive(pid)
}

/// A process whose end somebody waits for. On Windows it is held meanwhile: a
/// program that is given its number later is not waited for in its place.
#[derive(Clone)]
pub(crate) struct Awaited {
    pid: u32,
    /// `None` for one that runs but may not be held: only its number is known.
    #[cfg(windows)]
    held: Option<Arc<crate::win::process::Held>>,
}

impl Awaited {
    /// The process that has this number now; on Windows `None` if none has.
    pub(crate) fn of(pid: u32) -> Option<Self> {
        #[cfg(windows)]
        {
            let held = crate::win::process::Held::open(pid).ok().map(Arc::new);
            (held.is_some() || is_alive(pid)).then_some(Self { pid, held })
        }
        #[cfg(not(windows))]
        Some(Self { pid })
    }

    #[cfg(windows)]
    pub(crate) fn held(held: crate::win::process::Held) -> Self {
        Self { pid: held.pid(), held: Some(Arc::new(held)) }
    }

    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    /// [`is_alive`], of this process.
    pub(crate) fn alive(&self) -> bool {
        #[cfg(windows)]
        if let Some(held) = &self.held {
            return held.running().unwrap_or(true);
        }
        is_alive(self.pid)
    }

    /// [`group_or_process_alive`], of this process.
    pub(crate) fn group_alive(&self) -> bool {
        #[cfg(windows)]
        {
            self.alive()
        }
        #[cfg(not(windows))]
        group_or_process_alive(self.pid)
    }

    /// Each process once.
    pub(crate) fn distinct(mut processes: Vec<Self>) -> Vec<Self> {
        processes.sort_by_key(Self::pid);
        processes.dedup_by_key(|process| process.pid);
        processes
    }
}

// A parked reader owns its pipe but cannot read or call a sink before admission.
struct StartingReader {
    permit: mpsc::Sender<()>,
    handle: JoinHandle<ReaderEnd>,
}

impl StartingReader {
    fn begin(self) -> JoinHandle<ReaderEnd> {
        let _ = self.permit.send(());
        self.handle
    }
    fn cancel(self) -> ReaderEnd {
        drop(self.permit);
        join_reader(self.handle)
    }
}

fn start_reader(name: String, read: impl FnOnce() -> ReaderEnd + Send + 'static) -> std::io::Result<StartingReader> {
    let (permit, ready) = mpsc::channel();
    let handle = std::thread::Builder::new().name(name).spawn(move || {
        if ready.recv().is_err() { return ReaderEnd::Cancelled; }
        read()
    })?;
    Ok(StartingReader { permit, handle })
}

fn join_reader(handle: JoinHandle<ReaderEnd>) -> ReaderEnd {
    #[cfg(test)]
    lifecycle_tests::before_join();
    match handle.join() {
        Ok(end) => end,
        Err(payload) => {
            // Like the ordered journal's panic boundary, deliberately leak this
            // exceptional payload: arbitrary Drop code can panic a second time,
            // detaching the remaining readers before receipt publication.
            std::mem::forget(payload);
            ReaderEnd::Panicked
        }
    }
}

fn finish_readers(pid: u32, epoch: u64, leader_reaped: bool, code: Option<i32>, handles: Vec<JoinHandle<ReaderEnd>>, sink: &dyn Sink) -> TerminalReceipt {
    let exit_callback_panicked = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink.exited(pid, code))) {
        Ok(()) => false,
        Err(payload) => {
            // Do not run an untrusted panic payload destructor before joins or
            // publication. This exceptional leak is intentional, as above.
            std::mem::forget(payload);
            true
        }
    };
    let mut ends = handles.into_iter().map(join_reader);
    let mut receipt = TerminalReceipt {
        pid, epoch, leader_reaped, code,
        stdout: ends.next().unwrap(), stderr: ends.next().unwrap(),
        exit_callback_panicked,
        drain_callback_panicked: false,
    };
    // This callback cannot prevent the physical terminal receipt being retained.
    if let Err(payload) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink.drained(&receipt))) {
        std::mem::forget(payload);
        receipt.drain_callback_panicked = true;
    }
    receipt
}

fn read_stdout(reader: impl std::io::Read, mut emit: impl FnMut(String)) -> ReaderEnd {
    for line in BufReader::with_capacity(1 << 16, reader).split(b'\n') {
        let Ok(line) = line else { return ReaderEnd::ReadError; };
        let line = String::from_utf8_lossy(&line).trim_end_matches('\r').to_string();
        if !line.is_empty() { emit(line); }
    }
    ReaderEnd::Eof
}

struct StartingChild {
    child: Option<Child>,
    readers: Vec<StartingReader>,
}

impl StartingChild {
    fn rollback(&mut self) -> std::io::Result<()> {
        // No reader has received a permit. Cancel/join each independently of
        // process teardown (and therefore independently of inherited pipe EOF).
        let mut reader_failed = false;
        for reader in self.readers.drain(..) {
            reader_failed |= reader.cancel() != ReaderEnd::Cancelled;
        }
        let process = self.child.take().map(|mut child| stop_and_reap(&mut child)).unwrap_or(Ok(()));
        process?;
        if reader_failed { return Err(std::io::Error::other("startup reader failed while cancelling")); }
        Ok(())
    }
}

impl Drop for StartingChild {
    fn drop(&mut self) {
        if let Err(error) = self.rollback() { log::error!("partial child start cleanup: {error}"); }
    }
}

fn stop_and_reap(child: &mut Child) -> std::io::Result<()> {
    // No delayed PID-based escalation for a failed launch. Keep the Child until
    // wait has attempted reaping. kill errors alone do not prove it is alive:
    // it may already have exited. Successful wait is the teardown evidence.
    #[cfg(unix)]
    kill_now(child.id());
    #[cfg(windows)]
    if let Err(error) = crate::win::process::Held::child(child).and_then(|held| crate::win::process::end_tree(&held, || {})) {
        log::warn!("end process {}: {error}", child.id());
    }
    let _ = child.kill();
    child.wait().map(|_| ())
}

/// SIGTERM the group and the pid, then SIGKILL whatever is left after 2s. The
/// group goes first: looking it up through a dead leader would lose
/// descendants that ignored the first signal.
/// Whether a process is still there. Signal 0 only asks; the pane's own wait
/// thread reaps the child, so a pid that has exited is gone rather than a
/// zombie answering for it.
pub fn is_alive(pid: u32) -> bool {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as i32, 0) == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
    #[cfg(windows)]
    unsafe {
        use std::ffi::c_void;
        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
            fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
            fn CloseHandle(handle: *mut c_void) -> i32;
            fn GetLastError() -> u32;
        }
        // SYNCHRONIZE lets us observe exit without requesting control of the
        // process. Access denied or an unexpected error remains unknown/alive.
        let handle = OpenProcess(0x0010_0000, 0, pid);
        if handle.is_null() {
            return GetLastError() != 87; // ERROR_INVALID_PARAMETER: PID is gone
        }
        let running = WaitForSingleObject(handle, 0) != 0; // WAIT_OBJECT_0: exited
        CloseHandle(handle);
        running
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        true
    }
}

/// Straight to SIGKILL, for a process that has been asked nicely and declined.
/// The files process `pid` has open, as far as this user may see them. How
/// a CLI the app did not launch is matched to the conversation it is writing
/// (#437); empty when the process is gone or cannot be asked.
pub fn open_files(pid: u32) -> Vec<std::path::PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_dir(format!("/proc/{pid}/fd")).into_iter().flatten().flatten().filter_map(|fd| std::fs::read_link(fd.path()).ok()).filter(|path| path.is_absolute()).collect()
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        // `-F n` prints one field per line; a file's name is the line that
        // starts with `n`. `-n -P` leave addresses and ports as numbers: an
        // agent has sockets open, and without them `lsof` looks each peer's
        // name up, which took thirty seconds for one Codex (measured,
        // 2026-10-12) and none of which is a file.
        let listed = std::process::Command::new("lsof").env("LC_ALL", "C").args(["-n", "-P", "-a", "-p", &pid.to_string(), "-F", "n"]).stderr(std::process::Stdio::null()).output();
        match listed {
            Ok(output) => parse_lsof_names(&String::from_utf8_lossy(&output.stdout)),
            Err(_) => Vec::new(),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        Vec::new()
    }
}

#[cfg(any(test, all(unix, not(target_os = "linux"))))]
fn parse_lsof_names(output: &str) -> Vec<std::path::PathBuf> {
    output.lines().filter_map(|line| line.strip_prefix('n')).filter(|name| name.starts_with('/')).map(std::path::PathBuf::from).collect()
}

/// By the number alone, so only where a number does not pass to another
/// program as fast as it does on Windows: see [`LiveChild::end`].
#[cfg(unix)]
pub fn kill_now(pid: u32) {
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
        libc::kill(pid as i32, libc::SIGKILL);
    }
}

/// End a process of which only the number is known. Windows gives a number
/// to another program soon after its process has ended, and whoever has it by
/// now may have unsaved work: nothing is ended there, and the caller, which
/// waits for the process to go, says that its exit could not be confirmed.
pub fn terminate(pid: u32) {
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGTERM);
            libc::kill(pid as i32, libc::SIGTERM);
        }
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
                libc::kill(pid as i32, libc::SIGKILL);
            }
        });
    }
    #[cfg(not(unix))]
    log::warn!("process {pid} is not ended: only its number is known");
}

impl Drop for Host {
    fn drop(&mut self) {
        self.kill_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsof_names_are_the_absolute_paths_among_its_fields() {
        let listed = "p4100\nfcwd\nn/Users/me/work\nf0\nn/dev/ttys004\nf12\nn/Users/me/.codex/thread-writer-locks/01a0814c-460b-75d1-b691-d8c3ba980644.lock\nf13\nn->0x1f2e (a socket)\nf14\nnlocalhost:52311\n";
        let names: Vec<String> = parse_lsof_names(listed).into_iter().map(|path| path.to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["/Users/me/work", "/dev/ttys004", "/Users/me/.codex/thread-writer-locks/01a0814c-460b-75d1-b691-d8c3ba980644.lock"]);
    }

    /// Against the system itself: a file this process holds open is among
    /// its open files, and a process that does not exist has none.
    #[cfg(unix)]
    #[test]
    fn a_file_a_process_holds_open_is_listed_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = crate::paths::canonicalize(dir.path()).unwrap().join("held.lock");
        let held = std::fs::File::create(&path).unwrap();
        assert!(open_files(std::process::id()).contains(&path), "{path:?} is not among this process's open files");
        drop(held);
        assert!(open_files(2_000_000_003).is_empty());
    }
    use std::sync::mpsc;

    struct S(Mutex<mpsc::Sender<String>>);
    impl Sink for S {
        fn stdout_line(&self, line: String) {
            let _ = self.0.lock().unwrap().send(format!("out:{line}"));
        }
        fn stderr_line(&self, line: String) {
            let _ = self.0.lock().unwrap().send(format!("err:{line}"));
        }
        fn exited(&self, _pid: u32, code: Option<i32>) {
            let _ = self.0.lock().unwrap().send(format!("exit:{code:?}"));
        }
    }

    #[test]
    fn process_probe_distinguishes_running_from_confirmed_exit() {
        assert!(is_alive(std::process::id()));
        #[cfg(windows)]
        let mut child = std::process::Command::new("cmd").args(["/C", "exit", "0"]).spawn().unwrap();
        #[cfg(not(windows))]
        let mut child = std::process::Command::new("/bin/sh").args(["-c", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!is_alive(pid));
    }

    #[test]
    fn a_process_waited_for_is_over_when_it_has_ended() {
        #[cfg(windows)]
        let mut child = std::process::Command::new("ping").args(["-n", "60", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
        #[cfg(not(windows))]
        let mut child = std::process::Command::new("/bin/sh").args(["-c", "sleep 60"]).spawn().unwrap();
        let process = Awaited::of(child.id()).unwrap();
        assert!(process.alive() && process.group_alive());
        let twice = Awaited::distinct(vec![process.clone(), Awaited::of(std::process::id()).unwrap(), process.clone()]);
        assert_eq!(twice.len(), 2);
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(!process.alive());
        // Held, its number is still its own on Windows.
        #[cfg(windows)]
        assert!(Awaited::of(process.pid()).is_some_and(|same| !same.alive()));
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_child_reads_a_line_and_a_full_pipe_never_blocks_the_writer() {
        let host = Host::new();
        let (tx, rx) = mpsc::channel();
        let sink = Arc::new(S(Mutex::new(tx)));
        let args = vec!["/d".to_string(), "/v:on".to_string(), "/c".to_string(), "set /p l=& echo got:!l!& echo oops 1>&2& exit 3".to_string()];
        let cwd = std::env::temp_dir();
        let child = host.spawn("k", SpawnSpec { program: Path::new("cmd.exe"), args: &args, cwd: &cwd, env: &[], unset: &[] }, sink).unwrap();
        child.write_line("hello").unwrap();
        let mut got = Vec::new();
        for _ in 0..3 {
            got.push(rx.recv_timeout(Duration::from_secs(10)).unwrap());
        }
        assert!(got.iter().any(|line| line.trim_end() == "out:got:hello"), "{got:?}");
        assert!(got.iter().any(|line| line.trim_end() == "err:oops"), "{got:?}");
        assert!(got.contains(&"exit:Some(3)".to_string()), "{got:?}");

        // A child that never reads: writes fill the pipe, then say so at once.
        let (tx, _rx) = mpsc::channel();
        let args = vec!["-NoProfile".to_string(), "-Command".to_string(), "Start-Sleep -Seconds 30".to_string()];
        let idle = host.spawn("idle", SpawnSpec { program: Path::new("powershell.exe"), args: &args, cwd: &cwd, env: &[], unset: &[] }, Arc::new(S(Mutex::new(tx)))).unwrap();
        let chunk = vec![b'x'; 64 * 1024];
        let started = std::time::Instant::now();
        let mut total = 0usize;
        let full = loop {
            match idle.try_write_stdin(&chunk) {
                Ok(written) => total += written,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break true,
                Err(error) => panic!("{error}"),
            }
            if total > 64 * 1024 * 1024 { break false; }
        };
        assert!(full, "64 MiB went into a pipe nobody reads");
        assert!(total > 0, "nothing went into an empty pipe");
        // One frame far larger than the pipe still goes in, a piece at a time.
        let (tx, _rx) = mpsc::channel();
        let fresh = host.spawn("idle2", SpawnSpec { program: Path::new("powershell.exe"), args: &args, cwd: &cwd, env: &[], unset: &[] }, Arc::new(S(Mutex::new(tx)))).unwrap();
        let first = fresh.try_write_stdin(&vec![b'y'; 4 * 1024 * 1024]).unwrap();
        assert!(first > 0 && first <= STDIN_CHUNK, "{first}");
        host.kill("idle2");
        // A writer that blocked would never get here; the bound only catches a stall.
        assert!(started.elapsed() < Duration::from_secs(60));
        host.kill("idle");
    }

    /// What an agent has started goes with it, whether the agent is ended or
    /// ends by itself as its input closes, and nothing is left when the app closes.
    #[cfg(windows)]
    #[test]
    fn a_windows_child_is_ended_with_what_it_started() {
        let cwd = std::env::temp_dir();
        for (command, closing) in [("ping -n 60 127.0.0.1", false), ("start /b ping -n 60 127.0.0.1 & set /p line=", false), ("ping -n 60 127.0.0.1", true)] {
            let host = Host::new();
            let (tx, _rx) = mpsc::channel();
            let args = ["/d", "/c", command].map(String::from);
            let child = host.spawn("k", SpawnSpec { program: Path::new("cmd.exe"), args: &args, cwd: &cwd, env: &[], unset: &[] }, Arc::new(S(Mutex::new(tx)))).unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            let helper = loop {
                let below = crate::win::process::descendants(child.pid).unwrap();
                if let Some((entry, _)) = below.iter().find(|(entry, _)| entry.name.eq_ignore_ascii_case("ping.exe")) { break entry.pid; }
                assert!(std::time::Instant::now() < deadline, "{command}: the helper never ran");
                std::thread::sleep(Duration::from_millis(20));
            };
            if closing { host.kill_all_and_wait(Duration::from_secs(10)); } else { host.kill("k"); }
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while is_alive(child.pid) || is_alive(helper) {
                assert!(std::time::Instant::now() < deadline, "{command}: still running");
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    /// Closing a child's input after a partial write: it reads what was
    /// written, then end of input, as a Unix child would.
    #[cfg(windows)]
    #[test]
    fn a_windows_child_reads_what_was_written_then_the_end_of_its_input() {
        let host = Host::new();
        let (tx, rx) = mpsc::channel();
        let args = vec!["-NoProfile".to_string(), "-Command".to_string(),
            "Start-Sleep -Milliseconds 300; $n = 0; $in = [Console]::OpenStandardInput(); $b = New-Object byte[] 4096; while (($r = $in.Read($b, 0, 4096)) -gt 0) { $n += $r }; [Console]::Out.WriteLine(\"eof:$n\")".to_string()];
        let cwd = std::env::temp_dir();
        let child = host.spawn("eof", SpawnSpec { program: Path::new("powershell.exe"), args: &args, cwd: &cwd, env: &[], unset: &[] }, Arc::new(S(Mutex::new(tx)))).unwrap();
        let chunk = vec![b'x'; 256 * 1024];
        let mut total = 0usize;
        loop {
            match child.try_write_stdin(&chunk) {
                Ok(written) => total += written,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(error) => panic!("{error}"),
            }
        }
        child.close_stdin();
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let line = rx.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())).expect("the child never saw the end of its input");
            if let Some(count) = line.trim_end().strip_prefix("out:eof:") {
                assert_eq!(count.parse::<usize>().unwrap(), total);
                break;
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn echo_round_trip_and_exit() {
        let host = Host::new();
        let (tx, rx) = mpsc::channel();
        let sink = Arc::new(S(Mutex::new(tx)));
        let args = vec!["-c".to_string(), "read l; echo got:$l; echo oops 1>&2; exit 3".to_string()];
        let child = host
            .spawn("k", SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: Path::new("/"), env: &[], unset: &[] }, sink)
            .unwrap();
        child.write_line("hello").unwrap();
        let mut got = Vec::new();
        for _ in 0..3 {
            got.push(rx.recv_timeout(Duration::from_secs(5)).unwrap());
        }
        assert!(got.contains(&"out:got:hello".to_string()));
        assert!(got.contains(&"err:oops".to_string()));
        assert!(got.contains(&"exit:Some(3)".to_string()));
        std::thread::sleep(Duration::from_millis(50));
        assert!(!host.is_live("k"));
    }

    #[cfg(unix)]
    #[test]
    fn respawn_evicts_previous() {
        let host = Host::new();
        let (tx, rx) = mpsc::channel();
        let sink = Arc::new(S(Mutex::new(tx)));
        let args = vec!["-c".to_string(), "sleep 30".to_string()];
        let a = host
            .spawn("k", SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: Path::new("/"), env: &[], unset: &[] }, sink.clone())
            .unwrap();
        let b = host
            .spawn("k", SpawnSpec { program: Path::new("/bin/sh"), args: &args, cwd: Path::new("/"), env: &[], unset: &[] }, sink)
            .unwrap();
        assert_ne!(a.pid, b.pid);
        assert_eq!(host.get("k").unwrap().pid, b.pid);
        // The first child's exit must not evict the second.
        let msg = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(msg.starts_with("exit:"), "{msg}");
        assert_eq!(host.get("k").map(|c| c.pid), Some(b.pid));
        host.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn spawn_with_secret_scope_redacts_json_strings_only_for_own_credentials() {
        use crate::enterprise_secrets::{
            current_unix_ms, ApprovedSecretHandleStore, ChildEnvInjection, RedactedSecret,
        };

        let store = Arc::new(ApprovedSecretHandleStore::new());
        let now_ms = current_unix_ms();

        // Child A gets numeric secret "98765432".
        let mut inj_a = ChildEnvInjection::new();
        inj_a
            .insert("CHILD_A_TOKEN", RedactedSecret::new("98765432"))
            .unwrap();
        let meta_a = store.store_injection(
            "req-host-a",
            "op://Eng/HostA/tok",
            "CHILD_A_TOKEN",
            "1password-cli",
            inj_a,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(&meta_a.handle_id, "req-host-a", "sess-host", Some("tab-a"), now_ms)
            .unwrap();

        // Unrelated Child B has another secret "11223344" in the shared store.
        let mut inj_b = ChildEnvInjection::new();
        inj_b
            .insert("CHILD_B_TOKEN", RedactedSecret::new("11223344"))
            .unwrap();
        let meta_b = store.store_injection(
            "req-host-b",
            "op://Eng/HostB/tok",
            "CHILD_B_TOKEN",
            "1password-cli",
            inj_b,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(&meta_b.handle_id, "req-host-b", "sess-host", Some("tab-b"), now_ms)
            .unwrap();

        let host = Host::new();
        host.attach_secret_handles(Arc::clone(&store));
        let (tx, rx) = mpsc::channel();
        let sink = Arc::new(S(Mutex::new(tx)));
        let args = vec![
            "-c".to_string(),
            r#"printf '{"id":98765432,"msg":"tok=%s","k_98765432":"ok","other":"11223344"}\n' "$CHILD_A_TOKEN""#.to_string(),
        ];
        let _child = host
            .spawn_with_secret_scope(
                "sess-host:tab-a",
                SpawnSpec {
                    program: Path::new("/bin/sh"),
                    args: &args,
                    cwd: Path::new("/"),
                    env: &[],
                    unset: &[],
                },
                "sess-host",
                Some("tab-a"),
                sink,
            )
            .unwrap();

        let mut stdout_line = None;
        for _ in 0..3 {
            let msg = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            if let Some(line) = msg.strip_prefix("out:") {
                stdout_line = Some(line.to_string());
                break;
            }
        }
        let line = stdout_line.expect("expected stdout JSON line from host child");
        let parsed: serde_json::Value =
            serde_json::from_str(&line).expect("host stdout JSON must remain valid JSON");
        assert_eq!(parsed["id"], serde_json::json!(98765432));
        assert_eq!(parsed["msg"], serde_json::json!("tok=[REDACTED]"));
        assert_eq!(parsed["k_[REDACTED]"], serde_json::json!("ok"));
        assert_eq!(
            parsed["other"],
            serde_json::json!("11223344"),
            "unrelated child secret in store must not mutate this child's JSON"
        );
        host.kill_all();
    }
}

#[cfg(test)]
#[path = "host_lifecycle_tests.rs"]
mod lifecycle_tests;
