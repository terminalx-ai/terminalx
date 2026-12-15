//! Open file descriptor limit management and headroom telemetry on Unix.
//!
//! macOS LaunchServices starts GUI apps — and detached `terminalx-serve`
//! runtimes they spawn — with a soft limit of 256 file descriptors. Because
//! each open terminal/agent PTY, pipe, socket, and watcher holds several
//! descriptors, a busy session quickly exhausts 256 FDs (`EMFILE`), wedging
//! the local runtime and breaking desktop communication.
//!
//! In addition to raising `RLIMIT_NOFILE` at startup, this module provides
//! zero-FD-allocation usage snapshots (using `proc_pidinfo` on macOS so it
//! still succeeds even at 100% FD exhaustion) and a hysteretic warning guard
//! for `runtime.liveness` telemetry and proactive logging.

use std::time::{Duration, Instant};

/// Target soft limit for open file descriptors. Large enough for thousands of
/// terminals and agent tabs without allocating oversized kernel tables.
#[cfg(unix)]
pub const TARGET_NOFILE: u64 = 65_536;

/// Warn once open FDs reach this percentage of the process's soft limit.
pub const WARN_THRESHOLD_PCT: u64 = 75;
/// Escalate to error once open FDs reach this percentage of the soft limit.
pub const CRITICAL_THRESHOLD_PCT: u64 = 90;
/// Clear an active warning once open FDs drop below this percentage, preventing
/// oscillation spam around the warning boundary.
pub const CLEAR_THRESHOLD_PCT: u64 = 60;
/// Minimum interval between repeated warnings while FD usage stays elevated.
pub const REPEAT_WARN_INTERVAL: Duration = Duration::from_secs(60);
/// Minimum interval between background loop FD samples (`Lifetime::turned`).
pub const SAMPLE_INTERVAL: Duration = Duration::from_secs(15);

/// Point-in-time open file descriptor usage vs. process limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FdUsage {
    /// Currently open file descriptors in this process.
    pub open: u64,
    /// Current `RLIMIT_NOFILE` soft limit (`rlim_cur`).
    pub soft_limit: u64,
    /// Current `RLIMIT_NOFILE` hard limit (`rlim_max`), or `None` when unlimited.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hard_limit: Option<u64>,
    /// Floor percentage `open * 100 / soft_limit`, clamped to `0..=100`.
    pub usage_pct: u64,
}

impl FdUsage {
    pub fn new(open: u64, soft_limit: u64, hard_limit: Option<u64>) -> Self {
        let usage_pct = if soft_limit == 0 {
            100
        } else {
            open.saturating_mul(100).checked_div(soft_limit).unwrap_or(100).min(100)
        };
        Self { open, soft_limit, hard_limit, usage_pct }
    }
}

/// State transition emitted by [`FdHeadroomGuard`] when FD pressure crosses
/// warning/critical thresholds or recovers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FdPressureEvent {
    Warning(FdUsage),
    Critical(FdUsage),
    Recovered(FdUsage),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum PressureLevel {
    #[default]
    Normal,
    Warning,
    Critical,
}

/// Hysteretic, rate-limited monitor for open file descriptor pressure.
#[derive(Debug, Default)]
pub struct FdHeadroomGuard {
    level: PressureLevel,
    last_reported: Option<Instant>,
    last_sampled: Option<Instant>,
}

impl FdHeadroomGuard {
    /// Whether enough time has passed since the last background sample.
    pub fn should_sample(&mut self, now: Instant) -> bool {
        if self.last_sampled.is_some_and(|at| now.saturating_duration_since(at) < SAMPLE_INTERVAL) {
            return false;
        }
        self.last_sampled = Some(now);
        true
    }

    /// Evaluate `usage` at `now` and return an event when a log line is warranted.
    pub fn observe(&mut self, usage: FdUsage, now: Instant) -> Option<FdPressureEvent> {
        let pct = usage.usage_pct;
        if pct >= CRITICAL_THRESHOLD_PCT {
            let escalated = self.level != PressureLevel::Critical;
            let due = self.last_reported.is_none_or(|at| now.saturating_duration_since(at) >= REPEAT_WARN_INTERVAL);
            if escalated || due {
                self.level = PressureLevel::Critical;
                self.last_reported = Some(now);
                return Some(FdPressureEvent::Critical(usage));
            }
            return None;
        }
        if pct >= WARN_THRESHOLD_PCT {
            let entered = self.level == PressureLevel::Normal;
            let due = self.last_reported.is_none_or(|at| now.saturating_duration_since(at) >= REPEAT_WARN_INTERVAL);
            if entered || due {
                self.level = PressureLevel::Warning;
                self.last_reported = Some(now);
                return Some(FdPressureEvent::Warning(usage));
            }
            return None;
        }
        if pct < CLEAR_THRESHOLD_PCT && self.level != PressureLevel::Normal {
            self.level = PressureLevel::Normal;
            self.last_reported = None;
            return Some(FdPressureEvent::Recovered(usage));
        }
        None
    }
}

/// Log an [`FdPressureEvent`] at the appropriate severity.
pub fn log_pressure(who: &str, event: FdPressureEvent) {
    match event {
        FdPressureEvent::Critical(u) => log::error!(
            "{who} open file descriptors critical: {}/{} ({}%)",
            u.open, u.soft_limit, u.usage_pct
        ),
        FdPressureEvent::Warning(u) => log::warn!(
            "{who} open file descriptors elevated: {}/{} ({}%)",
            u.open, u.soft_limit, u.usage_pct
        ),
        FdPressureEvent::Recovered(u) => log::info!(
            "{who} open file descriptors recovered: {}/{} ({}%)",
            u.open, u.soft_limit, u.usage_pct
        ),
    }
}

/// Convert platform `libc::rlim_t` (which is `u64` on 64-bit Unix and `u32` on
/// some 32-bit Unix targets) to `u64` without triggering `unnecessary_cast`.
#[cfg(unix)]
#[allow(clippy::unnecessary_cast)]
fn rlim_to_u64(value: libc::rlim_t) -> u64 {
    value as u64
}

/// Snapshot current process open file descriptor usage and limits.
/// Returns `None` on platforms without Unix FD limits.
pub fn snapshot() -> Option<FdUsage> {
    #[cfg(unix)]
    {
        let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        // SAFETY: `getrlimit` writes into the valid `rlimit` struct.
        if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
            return None;
        }
        let soft = rlim_to_u64(limit.rlim_cur);
        let hard = (limit.rlim_max != libc::RLIM_INFINITY).then_some(rlim_to_u64(limit.rlim_max));
        let open = count_open_fds(soft)?;
        Some(FdUsage::new(open, soft, hard))
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// Count currently open file descriptors in this process.
/// On macOS uses `proc_pidinfo(PROC_PIDLISTFDS)` which allocates zero FDs and
/// therefore works reliably even when the process is at `RLIMIT_NOFILE`.
/// Note: passing a null buffer to `PROC_PIDLISTFDS` returns the FD table's
/// high-water capacity (`fd_nfiles`), not the live open count; we therefore
/// pass a real buffer on the second call so XNU counts only active descriptors.
#[cfg(target_os = "macos")]
fn count_open_fds(_soft_limit: u64) -> Option<u64> {
    let entry_size = std::mem::size_of::<libc::proc_fdinfo>();
    if entry_size == 0 {
        return None;
    }
    // SAFETY: `getpid()` has no preconditions.
    let pid = unsafe { libc::getpid() };
    // SAFETY: null buffer + size 0 queries the upper-bound byte size needed.
    let estimated = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0)
    };
    if estimated <= 0 {
        return None;
    }
    let count = (estimated as usize / entry_size).saturating_add(32);
    let mut buf: Vec<libc::proc_fdinfo> = vec![
        libc::proc_fdinfo { proc_fd: 0, proc_fdtype: 0 };
        count
    ];
    let buf_bytes = i32::try_from(buf.len().saturating_mul(entry_size)).ok()?;
    // SAFETY: `buf` is a valid writable allocation of `buf_bytes` bytes.
    let actual = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, buf.as_mut_ptr().cast(), buf_bytes)
    };
    if actual <= 0 {
        return None;
    }
    Some((actual as usize / entry_size) as u64)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn count_open_fds(soft_limit: u64) -> Option<u64> {
    match std::fs::read_dir("/proc/self/fd") {
        Ok(entries) => {
            // Subtract 1 for the directory FD held open by `read_dir` itself.
            let total = entries.count() as u64;
            Some(total.saturating_sub(1))
        }
        Err(error) if error.raw_os_error() == Some(libc::EMFILE) => Some(soft_limit),
        Err(_) => None,
    }
}

/// Raise `RLIMIT_NOFILE` soft limit up to [`TARGET_NOFILE`] (bounded by the
/// hard limit and OS per-process ceiling), preserving the hard limit.
///
/// Logs when the limit is raised or if raising fails below a safe threshold.
pub fn raise_nofile_limit() {
    #[cfg(unix)]
    {
        match raise_nofile_limit_to(TARGET_NOFILE) {
            Ok((before, after)) if after > before => {
                log::info!("raised open file descriptor limit from {before} to {after}");
            }
            Ok(_) => {}
            Err((before, error)) => {
                log::warn!("could not raise open file descriptor limit above {before}: {error}");
            }
        }
    }
}

#[cfg(unix)]
fn raise_nofile_limit_to(target: u64) -> Result<(u64, u64), (u64, std::io::Error)> {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: `getrlimit` writes into the valid `rlimit` struct.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return Err((0, std::io::Error::last_os_error()));
    }
    let before = rlim_to_u64(limit.rlim_cur);
    if before >= target {
        return Ok((before, before));
    }
    let mut ceiling = target;
    if limit.rlim_max != libc::RLIM_INFINITY {
        ceiling = ceiling.min(rlim_to_u64(limit.rlim_max));
    }
    #[cfg(target_os = "macos")]
    if let Some(os_max) = macos_maxfilesperproc() {
        ceiling = ceiling.min(os_max);
    }
    if ceiling <= before {
        return Ok((before, before));
    }
    // Descending fallback candidates handle kernels or sandboxes that reject
    // higher limits with `EINVAL` while still getting well past macOS's 256.
    let mut candidates = [ceiling, 10_240, 4_096, 1_024];
    candidates.sort_unstable_by(|a, b| b.cmp(a));
    let mut last_error = None;
    let mut tried = None;
    for candidate in candidates {
        if candidate <= before || candidate > ceiling || tried == Some(candidate) {
            continue;
        }
        tried = Some(candidate);
        let next = libc::rlimit {
            rlim_cur: candidate as libc::rlim_t,
            rlim_max: limit.rlim_max,
        };
        // SAFETY: `next` is a valid `rlimit` with `rlim_max` preserved.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &next) } == 0 {
            return Ok((before, candidate));
        }
        let error = std::io::Error::last_os_error();
        let raw = error.raw_os_error();
        last_error = Some(error);
        if !matches!(raw, Some(libc::EINVAL | libc::EPERM)) {
            break;
        }
    }
    Err((before, last_error.unwrap_or_else(|| std::io::Error::other("no higher open file limit accepted"))))
}

#[cfg(target_os = "macos")]
fn macos_maxfilesperproc() -> Option<u64> {
    let mut value: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    // SAFETY: NUL-terminated sysctl name and valid out-buffer of matching size.
    let rc = unsafe {
        libc::sysctlbyname(
            c"kern.maxfilesperproc".as_ptr(),
            (&mut value as *mut libc::c_int).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    (rc == 0 && value > 0).then_some(value as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fd_usage_calculates_percentage_safely() {
        assert_eq!(FdUsage::new(0, 1000, None).usage_pct, 0);
        assert_eq!(FdUsage::new(750, 1000, Some(4096)).usage_pct, 75);
        assert_eq!(FdUsage::new(900, 1000, None).usage_pct, 90);
        assert_eq!(FdUsage::new(1200, 1000, None).usage_pct, 100);
        assert_eq!(FdUsage::new(10, 0, None).usage_pct, 100);
    }

    #[test]
    fn headroom_guard_warns_escalates_throttles_and_recovers_with_hysteresis() {
        let t0 = Instant::now();
        let mut guard = FdHeadroomGuard::default();

        // Below 75%: silent.
        assert_eq!(guard.observe(FdUsage::new(74, 100, None), t0), None);

        // Crossing 75%: emits Warning once.
        let warn_usage = FdUsage::new(75, 100, None);
        assert_eq!(guard.observe(warn_usage, t0 + Duration::from_secs(1)), Some(FdPressureEvent::Warning(warn_usage)));
        // Immediately repeated at 78%: throttled within REPEAT_WARN_INTERVAL.
        assert_eq!(guard.observe(FdUsage::new(78, 100, None), t0 + Duration::from_secs(10)), None);
        // After REPEAT_WARN_INTERVAL: reminds once.
        let still_warn = FdUsage::new(80, 100, None);
        assert_eq!(guard.observe(still_warn, t0 + Duration::from_secs(62)), Some(FdPressureEvent::Warning(still_warn)));

        // Escalating to >= 90%: emits Critical IMMEDIATELY (does not wait for repeat interval).
        let crit = FdUsage::new(90, 100, None);
        assert_eq!(guard.observe(crit, t0 + Duration::from_secs(65)), Some(FdPressureEvent::Critical(crit)));
        // Stays critical within repeat interval: throttled.
        assert_eq!(guard.observe(FdUsage::new(95, 100, None), t0 + Duration::from_secs(70)), None);

        // Dropping into hysteresis band (60%..75%): neither warns nor clears yet.
        assert_eq!(guard.observe(FdUsage::new(65, 100, None), t0 + Duration::from_secs(75)), None);
        // Bouncing back to 76% inside repeat interval does not double-spam because level wasn't cleared.
        assert_eq!(guard.observe(FdUsage::new(76, 100, None), t0 + Duration::from_secs(80)), None);

        // Dropping below CLEAR_THRESHOLD_PCT (60%): emits Recovered and re-arms.
        let ok = FdUsage::new(59, 100, None);
        assert_eq!(guard.observe(ok, t0 + Duration::from_secs(85)), Some(FdPressureEvent::Recovered(ok)));
        assert_eq!(guard.observe(FdUsage::new(50, 100, None), t0 + Duration::from_secs(86)), None);

        // Crossing 75% again after recovery fires immediately.
        assert_eq!(guard.observe(warn_usage, t0 + Duration::from_secs(87)), Some(FdPressureEvent::Warning(warn_usage)));
    }

    #[test]
    fn headroom_guard_throttles_background_sampling() {
        let t0 = Instant::now();
        let mut guard = FdHeadroomGuard::default();
        assert!(guard.should_sample(t0));
        assert!(!guard.should_sample(t0 + Duration::from_secs(5)));
        assert!(!guard.should_sample(t0 + SAMPLE_INTERVAL - Duration::from_millis(1)));
        assert!(guard.should_sample(t0 + SAMPLE_INTERVAL));
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_tracks_opened_and_closed_file_descriptors() {
        let before = snapshot().expect("unix snapshot available");
        assert!(before.open > 0 && before.soft_limit >= before.open, "{before:?}");

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("probe");
        std::fs::write(&path, b"x").unwrap();
        let opened: Vec<std::fs::File> = (0..64).map(|_| std::fs::File::open(&path).unwrap()).collect();

        let during = snapshot().expect("snapshot with extra files");
        assert!(
            during.open >= before.open.saturating_add(48),
            "expected open FD count to rise materially: before={} during={}",
            before.open,
            during.open
        );

        drop(opened);
        let after = snapshot().expect("snapshot after closing files");
        assert!(
            after.open <= during.open.saturating_sub(32),
            "expected open FD count to drop after closing files: during={} after={}",
            during.open,
            after.open
        );
    }

    #[cfg(unix)]
    const CHILD_ENV: &str = "TERMINALX_TEST_RAISE_NOFILE_CHILD";

    #[cfg(unix)]
    fn current_soft_limit() -> u64 {
        let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        // SAFETY: valid `rlimit` out-parameter.
        assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) }, 0);
        rlim_to_u64(limit.rlim_cur)
    }

    #[cfg(unix)]
    #[test]
    fn raise_nofile_child_helper() {
        if std::env::var_os(CHILD_ENV).is_none() {
            return;
        }
        let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        // SAFETY: valid `rlimit` out-parameter.
        assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) }, 0);
        let low = 256u64.min(rlim_to_u64(limit.rlim_cur));
        let lowered = libc::rlimit { rlim_cur: low as libc::rlim_t, rlim_max: limit.rlim_max };
        // SAFETY: lowering `rlim_cur` while keeping `rlim_max` is always valid.
        assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &lowered) }, 0);
        assert_eq!(current_soft_limit(), low);

        // Even at 256 limit, snapshot() must succeed without leaking/needing FDs.
        let low_snap = snapshot().expect("snapshot at low limit");
        assert_eq!(low_snap.soft_limit, low);

        let (before, after) = raise_nofile_limit_to(TARGET_NOFILE).expect("raising from 256 should succeed");
        assert_eq!(before, low);
        assert!(after >= 1_024, "expected soft limit raised well above 256, got {after}");
        assert_eq!(current_soft_limit(), after);

        // Calling again once raised is an idempotent no-op.
        let (before2, after2) = raise_nofile_limit_to(after).expect("idempotent raise");
        assert_eq!((before2, after2), (after, after));
    }

    #[cfg(unix)]
    #[test]
    fn raises_macos_default_256_fd_limit_without_lowering_parent() {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "local_runtime::fd_limit::tests::raise_nofile_child_helper", "--nocapture"])
            .env(CHILD_ENV, "1")
            .status()
            .expect("spawn child test");
        assert!(status.success(), "child test failed with {status}");
    }
}
