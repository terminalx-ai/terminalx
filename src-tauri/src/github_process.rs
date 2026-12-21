//! Admission for GitHub processes owned by the app, never agent subprocesses.
//!
//! Capture before queuing a logical request and retain it across its pages,
//! fallbacks and writes. A scope carries authority without holding activation
//! open; only a live subprocess owns a lease, until it and its I/O are drained.

use std::cell::RefCell;
use std::io::{Read, Write};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Result};
use crate::data_privacy::Ticket;

pub(crate) const TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug)]
pub(crate) struct TimedOut(pub(crate) Duration);
impl std::fmt::Display for TimedOut {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "GitHub did not answer within {} seconds.", self.0.as_secs())
    }
}
impl std::error::Error for TimedOut {}

#[derive(Debug)]
pub(crate) struct Stalled {
    pub(crate) after: Duration,
    pub(crate) detail: Option<String>,
}
impl std::fmt::Display for Stalled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.detail {
            Some(detail) => write!(f, "Git transfer stalled with no progress for {} seconds (running: {detail}).", self.after.as_secs()),
            None => write!(f, "Git transfer stalled with no progress for {} seconds.", self.after.as_secs()),
        }
    }
}
impl std::error::Error for Stalled {}

#[derive(Debug)]
pub(crate) struct Stopped;
impl std::fmt::Display for Stopped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("Git transfer was cancelled") }
}
impl std::error::Error for Stopped {}

thread_local! {
    static CURRENT: RefCell<Option<Ticket>> = const { RefCell::new(None) };
}

pub(crate) fn ticket() -> Ticket {
    CURRENT.with(|current| current.borrow().clone())
        .or_else(crate::data_privacy::remote_ticket).unwrap_or_default()
}

pub(crate) struct Scope {
    previous: Option<Ticket>,
    _thread: std::marker::PhantomData<std::rc::Rc<()>>,
}

impl Drop for Scope {
    fn drop(&mut self) { CURRENT.with(|current| current.replace(self.previous.take())); }
}

pub(crate) fn scope() -> Scope { enter_scope(ticket()) }

pub(crate) fn with_ticket<R>(ticket: Ticket, work: impl FnOnce() -> R) -> R {
    let _scope = enter_scope(ticket);
    work()
}

fn enter_scope(ticket: Ticket) -> Scope {
    Scope { previous: CURRENT.with(|current| current.replace(Some(ticket))), _thread: Default::default() }
}

/// Capture now, not when the blocking worker eventually starts. Carrying an
/// expired ticket still permits local metadata, but cannot spawn network work.
pub(crate) fn queued<F, R>(work: F) -> impl FnOnce() -> R + Send
where F: FnOnce() -> R + Send {
    let ticket = ticket();
    move || {
        let _scope = enter_scope(ticket);
        work()
    }
}

struct CapturedBytes { bytes: Vec<u8>, truncated: bool }

/// The bounded log path uses the same admission and owned-process lifecycle as
/// other GitHub work. Its readers retain only tails while draining every byte.
pub(crate) struct CapturedOutput {
    pub output: Output,
    pub truncated: [bool; 2],
}

fn touch_activity(started: Instant, last_activity: &AtomicU64) {
    last_activity.store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
}

fn read_all(pipe: impl Read + Send + 'static, limit: Option<usize>, started: Instant, last_activity: Arc<AtomicU64>) -> std::thread::JoinHandle<std::io::Result<CapturedBytes>> {
    std::thread::spawn(move || {
        let mut pipe = pipe;
        let Some(limit) = limit else {
            let mut bytes = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                let n = match pipe.read(&mut chunk) {
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    result => result?,
                };
                if n == 0 { break; }
                touch_activity(started, &last_activity);
                bytes.extend_from_slice(&chunk[..n]);
            }
            return Ok(CapturedBytes { bytes, truncated: false });
        };
        let mut tail = std::collections::VecDeque::with_capacity(limit);
        let mut truncated = false;
        let mut chunk = [0; 8192];
        loop {
            let n = match pipe.read(&mut chunk) {
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                result => result?,
            };
            if n == 0 { break; }
            touch_activity(started, &last_activity);
            let excess = (tail.len() + n).saturating_sub(limit);
            truncated |= excess > 0;
            tail.drain(..excess.min(tail.len()));
            tail.extend(&chunk[n.saturating_sub(limit)..n]);
        }
        Ok(CapturedBytes { bytes: tail.into(), truncated })
    })
}

pub(crate) fn output_bounded(command: Command, timeout: Duration, stdout_limit: usize, stderr_limit: usize) -> Result<CapturedOutput> {
    output_process(command, timeout, None, ticket(), Execution {
        git: false, git_ssh: false, stop: &|| false, progress: None, tail_limits: Some([stdout_limit, stderr_limit]), stall_timeout: None,
    })
}

pub(crate) fn output(command: Command, timeout: Duration, input: Option<Vec<u8>>) -> Result<Output> {
    output_admitted(command, timeout, input, ticket())
}

pub(crate) fn output_admitted(command: Command, timeout: Duration, input: Option<Vec<u8>>, ticket: Ticket) -> Result<Output> {
    output_process(command, timeout, input, ticket, Execution { git: false, git_ssh: false, stop: &|| false, progress: None, tail_limits: None, stall_timeout: None }).map(|captured| captured.output)
}

/// Only explicitly requested Git transfers may acquire promised objects. The
/// inspection builder's override is removed inside this admitted execution
/// path, never by handing an unrestricted Command back to a caller. Preserve
/// an intentional inherited Git preference, if the person supplied one.
pub(crate) fn git_output_admitted(command: Command, timeout: Duration, ticket: Ticket) -> Result<Output> {
    git_output_reporting(command, timeout, ticket, &|| false, None)
}

/// Verification fetches use Git's graceful lock cleanup without permitting
/// implicit object acquisition by any inspection performed along the way.
pub(crate) fn git_verification_output(command: Command, timeout: Duration) -> Result<Output> {
    output_process(command, timeout, None, ticket(), Execution { git: true, git_ssh: true, stop: &|| false, progress: None, tail_limits: None, stall_timeout: None }).map(|captured| captured.output)
}

/// gh checkout delegates transfers to Git. Give those children the same
/// repository-aware SSH adapter, and retain Git's graceful cancellation window.
#[cfg_attr(not(unix), allow(unused_mut))]
pub(crate) fn git_host_output(mut command: Command, cwd: &std::path::Path, timeout: Duration) -> Result<Output> {
    #[cfg(unix)]
    let _transport = {
        let mut git = crate::git::git();
        git.current_dir(cwd).arg("fetch");
        let transport = crate::git::ssh::prepare(&mut git)?;
        for (key, value) in git.get_envs().filter(|(key, _)| *key == "GIT_SSH_COMMAND" || *key == "GIT_SSH_VARIANT") {
            if let Some(value) = value { command.env(key, value); }
        }
        transport
    };
    #[cfg(not(unix))]
    let _ = cwd;
    output_process(command, timeout, None, ticket(), Execution { git: true, git_ssh: false, stop: &|| false, progress: None, tail_limits: None, stall_timeout: None }).map(|captured| captured.output)
}

type Progress = Box<dyn Fn(&str) + Send>;

pub(crate) fn git_output_reporting(command: Command, timeout: Duration, ticket: Ticket, stop: &dyn Fn() -> bool, progress: Option<Progress>) -> Result<Output> {
    git_output_reporting_stalled(command, timeout, None, ticket, stop, progress)
}

pub(crate) fn git_output_reporting_stalled(
    mut command: Command,
    timeout: Duration,
    stall_timeout: Option<Duration>,
    ticket: Ticket,
    stop: &dyn Fn() -> bool,
    progress: Option<Progress>,
) -> Result<Output> {
    if let Some(value) = std::env::var_os("GIT_NO_LAZY_FETCH") { command.env("GIT_NO_LAZY_FETCH", value); }
    else { command.env_remove("GIT_NO_LAZY_FETCH"); }
    output_process(command, timeout, None, ticket, Execution { git: true, git_ssh: true, stop, progress, tail_limits: None, stall_timeout }).map(|captured| captured.output)
}

fn read_progress(pipe: impl Read + Send + 'static, progress: Progress, started: Instant, last_activity: Arc<AtomicU64>) -> std::thread::JoinHandle<std::io::Result<CapturedBytes>> {
    std::thread::spawn(move || {
        let mut pipe = pipe;
        let mut result = Vec::new();
        let mut pending = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut emit = |pending: &mut Vec<u8>, redrawn: bool| {
            let text = String::from_utf8_lossy(pending);
            let line = text.trim();
            if !line.is_empty() {
                progress(line);
                if !redrawn { result.extend_from_slice(line.as_bytes()); result.push(b'\n'); }
            }
            pending.clear();
        };
        loop {
            let count = match pipe.read(&mut chunk) {
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                result => result?,
            };
            if count == 0 { break; }
            touch_activity(started, &last_activity);
            for &byte in &chunk[..count] {
                if byte == b'\r' || byte == b'\n' { emit(&mut pending, byte == b'\r'); }
                else { pending.push(byte); }
            }
        }
        emit(&mut pending, false);
        Ok(CapturedBytes { bytes: result, truncated: false })
    })
}

struct Execution<'a> { git: bool, git_ssh: bool, stop: &'a dyn Fn() -> bool, progress: Option<Progress>, tail_limits: Option<[usize; 2]>, stall_timeout: Option<Duration> }

#[cfg(unix)]
#[path = "github_process_group.rs"]
mod group;

fn output_process(mut command: Command, timeout: Duration, input: Option<Vec<u8>>, ticket: Ticket, execution: Execution<'_>) -> Result<CapturedOutput> {
    let Execution { git, git_ssh, stop, progress, tail_limits, stall_timeout } = execution;
    let _privacy = ticket.enter()?;
    if stop() { return Err(Stopped.into()); }
    #[cfg(unix)]
    let _transport = if git_ssh { Some(crate::git::ssh::prepare(&mut command)?) } else { None };
    #[cfg(not(unix))]
    let _ = (git, git_ssh);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let started = Instant::now();
    let last_activity = Arc::new(AtomicU64::new(0));
    let mut child = command.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let stdout = read_all(child.stdout.take().expect("piped stdout"), tail_limits.map(|limits| limits[0]), started, last_activity.clone());
    let pipe = child.stderr.take().expect("piped stderr");
    let stderr = match progress {
        Some(progress) => read_progress(pipe, progress, started, last_activity.clone()),
        None => read_all(pipe, tail_limits.map(|limits| limits[1]), started, last_activity.clone()),
    };
    // A provider that stops reading its request body must not prevent privacy
    // activation. Poll cancellation independently of every pipe operation.
    let stdin = input.map(|bytes| {
        let mut pipe = child.stdin.take().expect("piped stdin");
        std::thread::spawn(move || pipe.write_all(&bytes))
    });
    #[cfg(unix)]
    let child = group::Child::new(child);
    let deadline = started + timeout;
    let status = loop {
        if !ticket.valid() { break Err(anyhow::anyhow!(crate::data_privacy::MESSAGE)); }
        if stop() { break Err(Stopped.into()); }
        let now = Instant::now();
        if now >= deadline { break Err(TimedOut(timeout).into()); }
        if let Some(stall) = stall_timeout {
            let elapsed_ms = now.saturating_duration_since(started).as_millis() as u64;
            let last_ms = last_activity.load(Ordering::Relaxed);
            if elapsed_ms.saturating_sub(last_ms) >= stall.as_millis() as u64 {
                #[cfg(unix)]
                let detail = crate::git::describe_process_group(child.pid());
                #[cfg(not(unix))]
                let detail = None;
                break Err(Stalled { after: stall, detail }.into());
            }
        }
        #[cfg(unix)]
        let exited = child.exited();
        #[cfg(not(unix))]
        let exited = child.try_wait().map(|status| status.is_some());
        match exited {
            // Logs are complete only after EOF, not just leader exit. Retain
            // the unreaped ownership anchor while descendants hold the pipes,
            // with the same cancellation/deadline and bounded reader memory.
            Ok(true) if tail_limits.is_none() || (stdout.is_finished() && stderr.is_finished()) => break Ok(()),
            Ok(_) => std::thread::sleep(Duration::from_millis(25)),
            Err(error) => break Err(error.into()),
        }
    };
    // On Unix the unreaped leader anchors the group through every signal and
    // descendant check. Reaping is the final group operation, even on success.
    #[cfg(unix)]
    let reaped = child.finish(git && status.is_err());
    #[cfg(not(unix))]
    let reaped = { let _ = child.kill(); child.wait() };
    let written = stdin.map(|writer| writer.join());
    let stdout = stdout.join();
    let stderr = stderr.join();
    anyhow::ensure!(ticket.valid(), crate::data_privacy::MESSAGE);
    status?;
    let status = reaped?;
    if let Some(written) = written {
        written.map_err(|_| anyhow::anyhow!("GitHub input writer failed"))??;
    }
    let output = match (stdout, stderr) {
        (Ok(stdout), Ok(stderr)) => {
            let stdout = stdout?;
            let stderr = stderr?;
            Ok(CapturedOutput {
                truncated: [stdout.truncated, stderr.truncated],
                output: Output { status, stdout: stdout.bytes, stderr: stderr.bytes },
            })
        },
        _ => bail!("GitHub output reader failed"),
    };
    // A completed process no longer holds activation open between the reads of
    // a logical operation. Its caller must keep the original request ticket.
    drop(_privacy);
    #[cfg(test)]
    {
        let hook = AFTER_OUTPUT.lock().unwrap().take();
        if let Some(hook) = hook { hook(); }
    }
    output
}

#[cfg(all(test, unix))]
pub(crate) fn output_stalled_for_test(command: Command, timeout: Duration, stall_timeout: Duration) -> Result<Output> {
    output_process(
        command,
        timeout,
        None,
        ticket(),
        Execution { git: false, git_ssh: false, stop: &|| false, progress: Some(Box::new(|_| {})), tail_limits: None, stall_timeout: Some(stall_timeout) },
    )
    .map(|captured| captured.output)
}

// Deterministically pause between physical calls, after all I/O and admission
// are released, without mocking the real process/operation under test.
#[cfg(test)]
pub(crate) static AFTER_OUTPUT: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>> = std::sync::Mutex::new(None);

#[cfg(all(test, unix))]
#[path = "github_process_privacy_tests.rs"]
mod tests;
