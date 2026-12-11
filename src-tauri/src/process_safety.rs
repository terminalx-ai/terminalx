//! OAuth-safe child process isolation and graceful retirement (PRO-610).
//!
//! Adapted from MonoCode's MIT-licensed `crates/monocode-core/src/process.rs`:
//! Copyright (c) MonoCode contributors, licensed under the MIT License.
//!
//! Two invariants protect agent CLIs (especially Claude Code's rotating OAuth
//! refresh tokens) and prevent Tokio signal-mask deadlocks:
//!
//! 1. [`isolate`] resets the inherited signal mask via `sigprocmask` before
//!    `exec` (so a GUI executor thread that blocked `SIGCHLD` never hangs
//!    Tokio-based provider children) and calls `setsid` on Unix to put the
//!    child in its own session and process group (`pgid == pid`).
//! 2. [`retire_pid`] / [`retire_child_with_grace`] close stdin first, wait for
//!    clean exit (`EXIT_GRACE = 1.5s`), send leader-only `SIGTERM` (never to
//!    the whole group while the leader may be writing a rotated OAuth refresh
//!    token through a macOS Keychain `security -i` child), wait `term_grace`
//!    (`TERM_GRACE = 2s` by default, or `60s` for Claude probes), and only
//!    `SIGKILL` the process group `-pgid` once the leader has finished or timed
//!    out.

use std::process::{Child, Command};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

/// How long a child whose stdin was closed may take to exit on its own.
pub const EXIT_GRACE: Duration = Duration::from_millis(1500);

/// Default grace window for the group leader to shut down after leader-only `SIGTERM`.
pub const TERM_GRACE: Duration = Duration::from_secs(2);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// Reset inherited signal masks before `exec` on Unix, and suppress console
/// windows for background children on Windows.
pub fn configure_child(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: post-fork `pre_exec` uses only async-signal-safe libc calls
        // (`sigemptyset`, `sigprocmask`) with zero allocation or locking.
        unsafe {
            command.pre_exec(|| {
                let mut signals = std::mem::zeroed();
                libc::sigemptyset(&mut signals);
                if libc::sigprocmask(libc::SIG_SETMASK, &signals, std::ptr::null_mut()) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = command;
}

/// Isolate an agent CLI child in its own session and process group (`setsid` on
/// Unix, `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP` on Windows) with a clean
/// signal mask (`sigprocmask` reset).
///
/// Calling `setsid()` in `pre_exec` detaches from any controlling terminal and
/// sets both `sid = pid` and `pgid = pid`, allowing group-wide cleanup via
/// `kill(-pid, ...)` without conflicting with `process_group(0)`.
pub fn isolate(command: &mut Command) {
    command.env("TERMINALX_HARNESS_PARENT", std::process::id().to_string());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: post-fork `pre_exec` runs only async-signal-safe syscalls
        // (`sigemptyset`, `sigprocmask`, `setsid`). A freshly forked child is
        // not a process-group leader, so `setsid()` creates a new session and
        // process group whose ID equals the child's PID.
        unsafe {
            command.pre_exec(|| {
                let mut signals = std::mem::zeroed();
                libc::sigemptyset(&mut signals);
                if libc::sigprocmask(libc::SIG_SETMASK, &signals, std::ptr::null_mut()) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
}

/// Immediately force-kill an isolated child and its process group, reaping the
/// immediate child. Prefer [`retire`] or [`retire_child_with_grace`] whenever
/// the child may be holding or rotating OAuth credentials.
pub fn terminate(child: &mut Child) {
    #[cfg(unix)]
    if let Ok(pgid) = i32::try_from(child.id()) {
        // SAFETY: child was isolated into its own process group (`pgid == pid`).
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    {
        crate::win::process::kill_tree(child.id());
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Gracefully retire an isolated child on a background thread:
/// closes stdin, waits [`EXIT_GRACE`] (`1.5s`), sends leader-only `SIGTERM`
/// and waits [`TERM_GRACE`] (`2s`), then `SIGKILL`s the process group `-pgid`.
pub fn retire(mut child: Child) {
    drop(child.stdin.take());
    #[cfg(unix)]
    {
        let pid = child.id();
        // `std::process::Child::drop` never reaps; `retire_pid` reaps via `waitpid`.
        drop(child);
        std::thread::spawn(move || retire_pid(pid, || {}));
    }
    #[cfg(not(unix))]
    std::thread::spawn(move || terminate(&mut child));
}

/// Blocking graceful retirement for an owned `Child` with caller-chosen grace
/// windows (e.g., `60s` for Claude Code initialize probes that may rotate OAuth
/// refresh tokens). Closes `child.stdin` first if still present.
pub fn retire_child_with_grace(child: &mut Child, exit_grace: Duration, term_grace: Duration) {
    drop(child.stdin.take());
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        let exited = |child: &mut Child, within: Duration| {
            let deadline = Instant::now() + within;
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => return true,
                    Ok(None) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Ok(None) => return false,
                    Err(_) => return true,
                }
            }
        };
        if !exited(child, exit_grace) {
            // Leader-only SIGTERM: lets Claude Code finish its Keychain
            // `security -i` write before any group-wide SIGKILL.
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
            if !exited(child, term_grace) {
                unsafe {
                    libc::kill(-pid, libc::SIGKILL);
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        // The leader has exited (so credential writes are complete). Clear any
        // stray helpers or MCP servers left in its process group.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (exit_grace, term_grace);
        terminate(child);
    }
}

/// Blocking form of [`retire`] for a child PID whose `Child` handle has been
/// released. Waits [`EXIT_GRACE`] (`1.5s`) on stdin EOF, sends leader-only
/// `SIGTERM` and waits [`TERM_GRACE`] (`2s`), then `SIGKILL`s `-pgid` and reaps
/// with `waitpid`. Runs `after` once the process group is retired.
#[cfg(unix)]
pub fn retire_pid(pid: u32, after: impl FnOnce()) {
    retire_pid_with_grace(pid, EXIT_GRACE, TERM_GRACE, after);
}

/// Configurable-grace variant of [`retire_pid`].
#[cfg(unix)]
pub fn retire_pid_with_grace(pid: u32, exit_grace: Duration, term_grace: Duration, after: impl FnOnce()) {
    let pid = pid as libc::pid_t;
    let exited = |within: Duration| {
        let deadline = Instant::now() + within;
        loop {
            let mut status = 0;
            // SAFETY: non-blocking wait on our own isolated child PID.
            match unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) } {
                0 if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                0 => return false,
                // Reaped now, or already reaped / not our child.
                _ => return true,
            }
        }
    };
    if !exited(exit_grace) {
        // SAFETY: leader-only SIGTERM so child credential helpers can finish.
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
        if !exited(term_grace) {
            // SAFETY: child was isolated into its own process group (`pgid == pid`).
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
            let mut status = 0;
            unsafe {
                libc::waitpid(pid, &mut status, 0);
            }
        }
    }
    // The leader has finished its own writes. Clear any helpers it left behind.
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
    after();
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Stdio;

    fn spawn(script: &str) -> Child {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]).stdin(Stdio::piped());
        isolate(&mut command);
        command.spawn().unwrap()
    }

    #[test]
    #[allow(clippy::zombie_processes)]
    fn retire_pid_lets_child_finish_on_stdin_eof_before_any_signal() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("saved");
        let mut child = spawn(&format!(
            "trap '' TERM; cat >/dev/null; sleep 0.2; echo saved > '{}'",
            marker.display()
        ));
        let pid = child.id();
        drop(child.stdin.take());
        let started = Instant::now();
        let mut ran_after = false;
        retire_pid(pid, || ran_after = true);
        assert!(ran_after);
        assert!(started.elapsed() < EXIT_GRACE);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().trim(), "saved");
    }

    #[test]
    #[allow(clippy::zombie_processes)]
    fn retire_pid_sends_leader_sigterm_before_group_sigkill() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("term-saved");
        // Ignores stdin EOF (sleeps), catches TERM to write marker and exit cleanly.
        let mut child = spawn(&format!(
            "trap 'echo term-ok > \"{}\"; exit 0' TERM; sleep 30 & wait",
            marker.display()
        ));
        let pid = child.id();
        drop(child.stdin.take());
        let started = Instant::now();
        retire_pid(pid, || {});
        assert!(started.elapsed() >= EXIT_GRACE - Duration::from_millis(100));
        assert!(started.elapsed() < EXIT_GRACE + TERM_GRACE);
        assert_eq!(std::fs::read_to_string(&marker).unwrap().trim(), "term-ok");
    }

    #[test]
    #[allow(clippy::zombie_processes)]
    fn retire_pid_escalates_to_group_sigkill_when_child_ignores_eof_and_sigterm() {
        let mut child = spawn("trap '' TERM; while :; do sleep 0.05; done");
        let pid = child.id();
        drop(child.stdin.take());
        let started = Instant::now();
        retire_pid(pid, || {});
        assert!(started.elapsed() >= EXIT_GRACE + TERM_GRACE - Duration::from_millis(100));
        let deadline = Instant::now() + Duration::from_secs(2);
        while unsafe { libc::kill(-(pid as i32), 0) } == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(unsafe { libc::kill(-(pid as i32), 0) }, -1);
    }

    #[test]
    fn isolate_creates_new_session_and_resets_blocked_sigchld() {
        // Keep the isolated child alive briefly so we can inspect its pgid/sid
        // portably via libc (`getpgid` / `getsid`) on both macOS and Linux.
        let mut child = spawn("cat >/dev/null");
        let pid = child.id() as libc::pid_t;
        let pgid = unsafe { libc::getpgid(pid) };
        let sid = unsafe { libc::getsid(pid) };
        drop(child.stdin.take());
        assert!(child.wait().unwrap().success());
        assert_eq!(pgid, pid, "pgid must equal pid after setsid");
        assert_eq!(sid, pid, "sid must equal pid after setsid");
    }

    #[test]
    fn isolate_clears_inherited_blocked_signal_mask() {
        const CHILD: &str = "TERMINALX_SIGNAL_REGRESSION_CHILD";
        unsafe {
            let mut mask = std::mem::zeroed();
            libc::pthread_sigmask(libc::SIG_SETMASK, std::ptr::null(), &mut mask);
            if std::env::var_os(CHILD).is_some() {
                assert_eq!(libc::sigismember(&mask, libc::SIGCHLD), 0);
                return;
            }
            let mut blocked = std::mem::zeroed();
            libc::sigemptyset(&mut blocked);
            libc::sigaddset(&mut blocked, libc::SIGCHLD);
            assert_eq!(libc::pthread_sigmask(libc::SIG_BLOCK, &blocked, std::ptr::null_mut()), 0);
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args(["--exact", "process_safety::tests::isolate_clears_inherited_blocked_signal_mask", "--nocapture"])
                .env(CHILD, "1");
            isolate(&mut command);
            let result = command.output();
            libc::pthread_sigmask(libc::SIG_SETMASK, &mask, std::ptr::null_mut());
            let output = result.unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
        }
    }
}
