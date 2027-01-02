//! Terminals. A PTY per pane, the reader's login shell inside it, and output
//! coalesced before it crosses to the webview: every emit is a JS eval, and a
//! flood of tiny reads (a build log, `yes`) is thousands per second, which
//! freezes input. Chunks are gathered for up to 8ms or 32KB and sent once;
//! the first output after a quiet spell (a key's echo) goes at once.
//!
//! A view that shows a pane takes its output over a tap and says how much it
//! has drawn. A pane that is too far ahead of its view stops being read, so
//! the program blocks on its own output instead of the window drowning in it.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
#[cfg(test)]
use base64::Engine as _;
use portable_pty::{CommandBuilder, MasterPty, PtySize};
use serde::Serialize;

use crate::sink::EventSink;
use crate::terminal_host::emulator::{
    AlacrittyEmulator, EmulatorSnapshot, TerminalGridEmulator, VisibleProjectionSnapshot,
};
use crate::terminal_host::snapshots::{
    LoadedTerminalSnapshot, SavedSnapshotReceipt, TerminalSnapshotStore,
};

#[path = "pty_handover.rs"]
mod handover;
#[cfg(unix)]
pub(crate) use handover::{Frozen, FrozenPane};
use handover::{Hold, Parts, Waiter};
#[path = "pty_output.rs"]
mod output;
#[path = "pty_urls.rs"]
mod urls;
/// Linux PTY ownership: one private supervisor process per launch (#467).
#[cfg(target_os = "linux")]
pub(crate) mod supervisor;
use output::{OutputQueue, READ_BYTES};
const COALESCE: Duration = Duration::from_millis(8);
pub(crate) const MAX_CHUNK: usize = 32 * 1024;
/// Frame piece size for terminal stream chunking and legacy test fixtures.
pub(crate) const SCROLLBACK_BYTES: usize = 512 * 1024;
/// Configurable per-pane scrollback bounds in bytes (PRO-192: 1–64 MB, default 10 MB).
#[cfg(test)]
pub(crate) const MIN_SCROLLBACK_BYTES: usize = crate::store::settings::MIN_TERMINAL_SCROLLBACK_MB as usize * 1024 * 1024;
pub(crate) const MAX_SCROLLBACK_BYTES: usize = crate::store::settings::MAX_TERMINAL_SCROLLBACK_MB as usize * 1024 * 1024;
/// Total-across-panes scrollback memory guard (256 MiB across live and retained panes).
pub(crate) const MAX_TOTAL_SCROLLBACK_BYTES: usize = 256 * 1024 * 1024;

type ScrollbackBuffer = Arc<Mutex<VecDeque<u8>>>;

/// Shared scrollback policy and across-panes memory guard (PRO-192).
pub(crate) struct ScrollbackTracker {
    /// Explicit per-pane byte cap, or 0 to follow `store::settings::load().terminal.scrollback_mb`.
    per_pane_override: AtomicUsize,
    /// Combined scrollback cap across all live and retained panes.
    total_budget: AtomicUsize,
    /// Cached per-pane scrollback limit from settings so PTY flushes never hit
    /// settings::load() / OS Keychain IPC on the hot path.
    cached_per_pane: AtomicUsize,
    /// Settings write counter corresponding to `cached_per_pane` (`u64::MAX` = uninitialized).
    cached_settings_writes: AtomicU64,
    /// Tracked bytes across registered live panes.
    live_bytes: AtomicUsize,
    /// Allocated raw-buffer bytes, including spare deque capacity.
    live_capacity: AtomicUsize,
    /// Tracked bytes across retained (exited) panes.
    retained_bytes: AtomicUsize,
    /// Live pane scrollback buffers, keyed by pane id, for trimming when the total budget is exceeded.
    live_buffers: Mutex<HashMap<String, ScrollbackBuffer>>,
    /// Only one emitter reclaims the shared budget at a time.
    reclaiming: Mutex<()>,
}

impl Default for ScrollbackTracker {
    fn default() -> Self {
        Self {
            per_pane_override: AtomicUsize::new(0),
            total_budget: AtomicUsize::new(MAX_TOTAL_SCROLLBACK_BYTES),
            cached_per_pane: AtomicUsize::new(0),
            cached_settings_writes: AtomicU64::new(u64::MAX),
            live_bytes: AtomicUsize::new(0),
            live_capacity: AtomicUsize::new(0),
            retained_bytes: AtomicUsize::new(0),
            live_buffers: Mutex::new(HashMap::new()),
            reclaiming: Mutex::new(()),
        }
    }
}

impl ScrollbackTracker {
    fn total_budget_bytes(&self) -> usize {
        self.total_budget.load(Ordering::Relaxed).max(1)
    }

    fn per_pane_bytes(&self) -> usize {
        let override_bytes = self.per_pane_override.load(Ordering::Relaxed);
        let configured = if override_bytes > 0 {
            override_bytes
        } else {
            let writes = crate::store::settings::file::WRITES.load(Ordering::Acquire);
            if self.cached_settings_writes.load(Ordering::Acquire) == writes {
                self.cached_per_pane.load(Ordering::Relaxed)
            } else {
                let bytes = crate::store::settings::load_arc().terminal.scrollback_bytes();
                self.cached_per_pane.store(bytes, Ordering::Relaxed);
                self.cached_settings_writes.store(writes, Ordering::Release);
                bytes
            }
        };
        configured.min(self.total_budget_bytes()).max(1)
    }

    fn register_live(&self, id: &str, buffer: Arc<Mutex<VecDeque<u8>>>) {
        let _reclaiming = self.reclaiming.lock().unwrap();
        let (len, capacity) = { let sb = buffer.lock().unwrap(); (sb.len(), sb.capacity()) };
        if let Some(prev) = self.live_buffers.lock().unwrap().insert(id.to_string(), buffer) {
            let prev = prev.lock().unwrap();
            self.adjust_live(prev.len(), len);
            Self::adjust(&self.live_capacity, prev.capacity(), capacity);
        } else {
            self.live_bytes.fetch_add(len, Ordering::Relaxed);
            self.live_capacity.fetch_add(capacity, Ordering::Relaxed);
        }
    }

    fn unregister_live(&self, id: &str) {
        let _reclaiming = self.reclaiming.lock().unwrap();
        if let Some(prev) = self.live_buffers.lock().unwrap().remove(id) {
            let prev = prev.lock().unwrap();
            self.adjust_live(prev.len(), 0);
            Self::adjust(&self.live_capacity, prev.capacity(), 0);
        }
    }

    fn set_retained_bytes(&self, bytes: usize) {
        self.retained_bytes.store(bytes, Ordering::Relaxed);
    }

    fn adjust_live(&self, before: usize, after: usize) {
        Self::adjust(&self.live_bytes, before, after);
    }

    fn adjust(counter: &AtomicUsize, before: usize, after: usize) {
        if after >= before {
            counter.fetch_add(after - before, Ordering::Relaxed);
        } else {
            let delta = before - after;
            let mut cur = counter.load(Ordering::Relaxed);
            while let Err(next) = counter.compare_exchange_weak(
                cur,
                cur.saturating_sub(delta),
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                cur = next;
            }
        }
    }

    /// Called with the buffer locked, so append and reclamation account for
    /// the same allocation before another emitter can inspect it.
    fn append_live(&self, sb: &mut VecDeque<u8>, bytes: &[u8]) {
        let capacity = sb.capacity();
        let (before, after) = push_scrollback_limited(sb, bytes, self.per_pane_bytes());
        self.adjust_live(before, after);
        Self::adjust(&self.live_capacity, capacity, sb.capacity());
    }

    fn over_capacity_budget(&self) -> bool {
        self.live_capacity.load(Ordering::Relaxed)
            .saturating_add(self.retained_bytes.load(Ordering::Relaxed)) > self.total_budget_bytes()
    }

    #[cfg(test)]
    fn total_tracked(&self) -> usize {
        self.live_bytes
            .load(Ordering::Relaxed)
            .saturating_add(self.retained_bytes.load(Ordering::Relaxed))
    }

    /// Enforce the across-panes memory guard by trimming oldest bytes from the
    /// largest other live panes first, then `preferred_id` only if still over budget.
    fn enforce_live_budget(&self, preferred_id: Option<&str>) {
        let _reclaiming = self.reclaiming.lock().unwrap();
        let budget = self.total_budget_bytes();
        let retained = self.retained_bytes.load(Ordering::Relaxed);
        let live_budget = budget.saturating_sub(retained);
        if self.live_capacity.load(Ordering::Relaxed) <= live_budget {
            return;
        }
        let entries: Vec<(String, ScrollbackBuffer)> = self
            .live_buffers
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut measured: Vec<(String, ScrollbackBuffer, usize)> = entries
            .into_iter()
            .map(|(k, buf)| {
                let len = buf.lock().unwrap().len();
                (k, buf, len)
            })
            .collect();
        // Reclaim in coarse steps. Leaving an eighth of the budget free
        // prevents the next ordinary output batch from shrinking again.
        let target = live_budget.saturating_sub(live_budget / 8);
        // Trim largest other panes first so the active pane keeps as much recent history as possible.
        measured.sort_by(|a, b| {
            let a_pref = preferred_id == Some(a.0.as_str());
            let b_pref = preferred_id == Some(b.0.as_str());
            a_pref.cmp(&b_pref).then_with(|| b.2.cmp(&a.2))
        });
        for (_, buf, _) in measured {
            if self.live_capacity.load(Ordering::Relaxed) <= target {
                break;
            }
            let mut sb = buf.lock().unwrap();
            let before = sb.len();
            let capacity = sb.capacity();
            let excess = self.live_bytes.load(Ordering::Relaxed).saturating_sub(target);
            let take = sb.len().min(excess);
            if take > 0 {
                sb.drain(..take);
            }
            sb.shrink_to_fit();
            self.adjust_live(before, sb.len());
            Self::adjust(&self.live_capacity, capacity, sb.capacity());
        }
    }

    fn trim_all_to_per_pane(&self) {
        let reclaiming = self.reclaiming.lock().unwrap();
        let limit = self.per_pane_bytes();
        let entries: Vec<Arc<Mutex<VecDeque<u8>>>> = self.live_buffers.lock().unwrap().values().cloned().collect();
        for buf in entries {
            let mut sb = buf.lock().unwrap();
            let before = sb.len();
            let capacity = sb.capacity();
            if sb.len() > limit {
                let drop_bytes = sb.len() - limit;
                sb.drain(..drop_bytes);
            }
            // A previously trimmed deque may already fit logically while
            // still retaining the allocation from the old setting.
            if capacity > limit { sb.shrink_to(limit); }
            self.adjust_live(before, sb.len());
            Self::adjust(&self.live_capacity, capacity, sb.capacity());
        }
        drop(reclaiming);
        self.enforce_live_budget(None);
    }
}
/// How long a pane gets to exit on its own before it is killed outright.
const TERM_GRACE: Duration = Duration::from_millis(400);
/// How long a closed pane's processes have after TERM before they are
/// killed ([`OwnedGroup::terminate`]).
const TERMINATE_GRACE: Duration = Duration::from_secs(2);
/// How long a write waits for the program in a pane to take any of its input.
/// A program that has stopped reading fills the terminal's input queue after
/// about 1 KB, and a write past that would otherwise wait for ever, holding
/// every lock its caller holds (#661). Matches how long a prompt's paste is
/// given to be read.
pub(crate) const INPUT_STALL: Duration = Duration::from_secs(10);
/// The longest one write may wait for room in all, however little at a time
/// the program reads. Some writes are made under a lock other work shares (a
/// tab's, or a shared prompt's sharing lock), and this is what bounds them.
pub(crate) const INPUT_DEADLINE: Duration = Duration::from_secs(30);

/// The program in a pane took none of a write's input for [`INPUT_STALL`], or
/// so little that the write ran past [`INPUT_DEADLINE`]. What it had taken by
/// then stays delivered; the rest was not written.
#[derive(Debug)]
pub struct InputStalled {
    pub written: usize,
    pub total: usize,
}

impl std::fmt::Display for InputStalled {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(out, "The program in this terminal is not reading its input; {} of {} bytes were delivered.", self.written, self.total)
    }
}

impl std::error::Error for InputStalled {}

/// One pane's input. The master is non-blocking, so a write never waits in
/// the kernel: it waits here, for room, and only as long as [`INPUT_STALL`].
struct Input {
    writer: Box<dyn Write + Send>,
    /// Polled for room. A descriptor of its own (a duplicate of the master),
    /// so a pane closed during a write cannot hand its number to another file.
    #[cfg(unix)]
    room: std::os::fd::OwnedFd,
    /// The last write gave up on a program that had stopped reading. Until it
    /// takes input again, a write that finds no room fails at once instead of
    /// each one waiting out the stall behind the last.
    stalled: bool,
}

impl Input {
    /// The input mutex serializes the complete frame. Admission belongs only
    /// to `attempt`, which must perform exactly one nonblocking write/flush.
    /// In particular neither POLLOUT nor a flush retry owns policy admission.
    fn write_admitted(&mut self, data: &[u8], mut attempt: impl FnMut(&mut dyn Write, Option<&[u8]>) -> Result<usize>) -> Result<()> {
        let mut written = 0;
        let started = Instant::now();
        let mut progress = started;
        loop {
            let flushing = written == data.len();
            match attempt(self.writer.as_mut(), (!flushing).then(|| &data[written..])) {
                Ok(_) if flushing => return Ok(()),
                Ok(0) => return Err(std::io::Error::from(std::io::ErrorKind::WriteZero).into()),
                Ok(count) => {
                    written += count;
                    progress = Instant::now();
                    self.stalled = false;
                }
                Err(error) => {
                    let kind = error.downcast_ref::<std::io::Error>().map(std::io::Error::kind);
                    if kind == Some(std::io::ErrorKind::Interrupted) { continue; }
                    if kind != Some(std::io::ErrorKind::WouldBlock) { return Err(error); }
                    let left = if self.stalled { Duration::ZERO } else {
                        INPUT_STALL.saturating_sub(progress.elapsed()).min(INPUT_DEADLINE.saturating_sub(started.elapsed()))
                    };
                    if left.is_zero() {
                        self.stalled = true;
                        return Err(InputStalled { written, total: data.len() }.into());
                    }
                    #[cfg(test)]
                    tests::remote_capacity_wait();
                    // Periodic retries also observe cancellation when the old
                    // launch never becomes writable again.
                    #[cfg(unix)]
                    ready(&self.room, libc::POLLOUT, Some(left.min(Duration::from_millis(10))))?;
                    #[cfg(not(unix))]
                    std::thread::sleep(left.min(Duration::from_millis(10)));
                }
            }
        }
    }

    // The stall bookkeeping is for Unix's non-blocking master; a Windows
    // pseudo-console's input blocks instead.
    #[cfg_attr(not(unix), allow(unused_variables, unused_assignments, unused_mut))]
    fn write(&mut self, data: &[u8]) -> Result<()> {
        let mut written = 0;
        let started = Instant::now();
        let mut progress = started;
        let mut wait_expired = false;
        while written < data.len() {
            match self.writer.write(&data[written..]) {
                Ok(0) => return Err(std::io::Error::from(std::io::ErrorKind::WriteZero).into()),
                Ok(count) => {
                    written += count;
                    progress = Instant::now();
                    self.stalled = false;
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                #[cfg(unix)]
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    let left = if self.stalled || wait_expired { Duration::ZERO } else {
                        INPUT_STALL.saturating_sub(progress.elapsed()).min(INPUT_DEADLINE.saturating_sub(started.elapsed()))
                    };
                    if left.is_zero() || !ready(&self.room, libc::POLLOUT, Some(left))? {
                        self.stalled = true;
                        return Err(InputStalled { written, total: data.len() }.into());
                    }
                    // Linux can report writable only when poll's timeout
                    // expires. Take any room it found without blocking, but
                    // do not let that late progress renew either wait budget.
                    wait_expired = progress.elapsed() >= INPUT_STALL || started.elapsed() >= INPUT_DEADLINE;
                }
                Err(error) => return Err(error.into()),
            }
        }
        self.writer.flush()?;
        Ok(())
    }
}

/// Wait until `fd` is ready for `events`, for at most `timeout` (`None`: for
/// as long as it takes). `false` when the time ran out. A hang-up or error
/// counts as ready: the read or write that follows reports it.
#[cfg(unix)]
fn ready(fd: &std::os::fd::OwnedFd, events: libc::c_short, timeout: Option<Duration>) -> std::io::Result<bool> {
    use std::os::fd::AsRawFd;
    let deadline = timeout.map(|timeout| Instant::now() + timeout);
    loop {
        let wait = deadline.map_or(-1, |deadline| {
            let left = deadline.saturating_duration_since(Instant::now());
            // Rounded up, so a sub-millisecond remainder is not a busy loop.
            i32::try_from(left.as_millis() + u128::from(left.subsec_nanos() % 1_000_000 != 0)).unwrap_or(i32::MAX)
        });
        let mut poll = libc::pollfd { fd: fd.as_raw_fd(), events, revents: 0 };
        // SAFETY: one pollfd that lives across the call, for a descriptor this owns.
        match unsafe { libc::poll(&mut poll, 1, wait) } {
            0 => return Ok(false),
            count if count > 0 => {
                if poll.revents & libc::POLLNVAL != 0 {
                    return Err(std::io::Error::from_raw_os_error(libc::EBADF));
                }
                return Ok(true);
            }
            _ => {
                let error = std::io::Error::last_os_error();
                if error.kind() != std::io::ErrorKind::Interrupted { return Err(error); }
            }
        }
    }
}

/// The master's own descriptor, duplicated, after making the master
/// non-blocking. Reads and writes share the master's open file, so this one
/// switch applies to the reader too, which waits with [`ready`] instead.
#[cfg(unix)]
fn non_blocking(master: &dyn MasterPty) -> Result<std::os::fd::OwnedFd> {
    use std::os::fd::BorrowedFd;
    let fd = master.as_raw_fd().context("pty master has no descriptor")?;
    // SAFETY: fcntl reads and sets the status flags of a descriptor the master keeps open.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(std::io::Error::last_os_error()).context("make the pty master non-blocking");
        }
    }
    // SAFETY: the master keeps fd open for the duration of this borrow.
    Ok(unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()?)
}

struct Pane {
    master: Box<dyn MasterPty + Send>,
    /// Locked on its own, so a write the program is slow to read blocks
    /// only this pane, not every other pane's resize or kill.
    input: Arc<Mutex<Input>>,
    pid: Option<u32>,
    /// A shell tab launched directly into a command has no interactive shell
    /// beneath it; its original foreground group is work too.
    explicit_command: bool,
    /// True when 1Password secret handles were injected into this pane; prevents
    /// runtime handover from adopting the pane without its redaction snapshot.
    #[cfg(unix)]
    has_secrets: bool,
    environment: crate::store::environment::Stamp,
    alive: Arc<Mutex<bool>>,
    group: Arc<OwnedGroup>,
    /// When this pane last wrote something. A caller that has to type into a
    /// program rather than talk to it uses the gap since the last byte as its
    /// only sign that the program has finished drawing and is listening.
    last_output: Arc<Mutex<Option<Instant>>>,
    scrollback: Arc<Mutex<VecDeque<u8>>>,
    /// Monotonic identifier for this pane incarnation so caches invalidate across respawns.
    instance_id: u64,
    /// How much of the scrollback this pane's own program printed. The rest
    /// came before it: what the pane's last program left (`respawn`).
    printed: Arc<AtomicU64>,
    /// The screen the pane's program has drawn, kept as it draws. Its raw
    /// output is no use for this: a TUI redraws only the cells that changed,
    /// so what one row shows now can have been drawn long before the
    /// scrollback's window (#722). Agent panes (`tab:*`) keep it updated
    /// eagerly; plain shell panes defer VT100 parsing until a caller inspects
    /// [`Terminals::screen`] (e.g., an agent started by hand in a shell, #437).
    screen: Arc<Mutex<vt100::Parser>>,
    screen_active: Arc<AtomicBool>,
    /// Headless `alacritty_terminal` grid emulator tracking live shell output,
    /// OSC 7 CWD, title, and ANSI scrollback for encrypted snapshots (PRO-613).
    emulator: Option<Arc<Mutex<AlacrittyEmulator>>>,
    output_size: Arc<Mutex<OutputSize>>,
    output: Arc<OutputQueue>,
    #[cfg(unix)]
    reader: Arc<Mutex<Box<dyn Read + Send>>>,
    /// Duplicate of the master fd so `resize` and `fronts` can run kernel
    /// ioctls after dropping the global `panes` lock.
    #[cfg(unix)]
    master_fd: Arc<std::os::fd::OwnedFd>,
    #[cfg(unix)]
    tty: Option<std::path::PathBuf>,
    cwd: String,
    /// When the pane was opened: where its tab stands among the session's.
    created: String,
    /// What the pane's reader and waiter hold off on while it is handed to
    /// the runtime that replaces this one (#765).
    #[cfg_attr(not(unix), allow(dead_code))]
    hold: Arc<Hold>,
}


/// A detached process group, never a pane name that may now identify a successor.
#[derive(Clone)]
pub(crate) struct StoppingPane {
    id: String,
    group: Arc<OwnedGroup>,
}

impl StoppingPane {
    pub(crate) fn same_launch(&self, other: &Self) -> bool { Arc::ptr_eq(&self.group, &other.group) }

    pub(crate) fn pid(&self) -> Option<u32> { self.group.pid() }

    /// Its processes are not known to be gone.
    pub(crate) fn pending(&self) -> bool { self.group.pid().is_some() }

    pub(crate) fn wait_all(panes: &[Self], timeout: Duration) -> bool {
        for pane in panes { pane.group.signal(false); }
        let start = Instant::now();
        let mut forced = false;
        loop {
            if panes.iter().all(|pane| pane.pid().is_none()) { return true; }
            if start.elapsed() >= timeout { return false; }
            if !forced && start.elapsed() >= TERM_GRACE {
                for pane in panes { pane.group.signal(true); }
                forced = true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    pub(crate) fn wait(&self, timeout: Duration) -> bool {
        let start = Instant::now();
        let mut forced = false;
        while start.elapsed() < timeout {
            if self.group.pid().is_none() { return true; }
            if !forced && start.elapsed() >= TERM_GRACE {
                self.group.signal(true);
                forced = true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        if self.group.pid().is_none() { return true; }
        log::warn!("pane {} did not exit within {timeout:?}", self.id);
        false
    }
}


/// The PTY child creates its own OS session (portable-pty calls setsid before
/// exec). Job-control shells create additional process groups in that session.
/// Retain that ownership after leader exit, and retire it permanently only once
/// the entire session is observed empty. Session IDs remain reserved while any
/// member exists; a process from another session cannot join this one.
///
/// On Linux a pane opened here is owned by its launch's supervisor instead
/// (`pty/supervisor.rs`): the census below is only for panes a runtime from
/// before the supervisor handed over (#765). The supervisor alone says a
/// launch is over, and only from an all-child wait that found none left.
struct OwnedGroup(Mutex<Option<u32>>, #[cfg(test)] Arc<AtomicBool>, #[cfg(target_os = "linux")] Option<Arc<supervisor::Owner>>);
impl OwnedGroup {
    fn new(pid: Option<u32>) -> Self { Self(Mutex::new(pid), #[cfg(test)] Arc::new(AtomicBool::new(false)), #[cfg(target_os = "linux")] None) }

    /// The launch `owner` started, whose shell is `shell`.
    #[cfg(target_os = "linux")]
    fn supervised(owner: Arc<supervisor::Owner>, shell: u32) -> Self {
        Self(Mutex::new(Some(shell)), #[cfg(test)] Arc::new(AtomicBool::new(false)), Some(owner))
    }

    #[cfg(target_os = "linux")]
    fn owner(&self) -> Option<&Arc<supervisor::Owner>> {
        #[cfg(test)]
        { self.2.as_ref() }
        #[cfg(not(test))]
        { self.1.as_ref() }
    }

    fn pid(&self) -> Option<u32> {
        #[cfg(test)]
        if self.1.load(Ordering::SeqCst) { return *self.0.lock().unwrap(); }
        // Its shell, or the supervisor while its shell is not known: owned
        // until the supervisor proves the launch has no process left.
        #[cfg(target_os = "linux")]
        if let Some(owner) = self.owner() { return owner.pid(); }
        // macOS keeps main's answer, the leader's process group: the session
        // census below is strict, and on a busy Mac it could leave a stop
        // unconfirmed (Darwin census work is on its own hold, #467).
        #[cfg(target_os = "macos")]
        {
            let mut owned = self.0.lock().unwrap();
            if owned.is_some_and(|pid| !group_alive(pid)) { *owned = None; }
            *owned
        }
        #[cfg(not(target_os = "macos"))]
        self.pid_with(settled_session_jobs)
    }

    #[cfg_attr(target_os = "macos", allow(dead_code))]
    fn pid_with(&self, census: impl FnOnce(u32) -> Result<Vec<(u32, u32)>>) -> Option<u32> {
        let mut owned = self.0.lock().unwrap();
        if let Some(pid) = *owned {
            if !group_alive(pid) && census(pid).is_ok_and(|jobs| jobs.is_empty()) { *owned = None; }
        }
        *owned
    }
    fn signal(&self, force: bool) {
        #[cfg(test)]
        if self.1.load(Ordering::SeqCst) { return; }
        // The supervisor sends TERM, and KILL when the caller forces it, as
        // the signals below do: Stop forces after TERM_GRACE, a closed pane
        // after TERMINATE_GRACE. Not forced, it kills after TERMINATE_GRACE
        // by itself, and keeps going until none is left.
        #[cfg(target_os = "linux")]
        if let Some(owner) = self.owner() { owner.stop_within(if force { Duration::ZERO } else { TERMINATE_GRACE }); return; }
        #[cfg_attr(windows, allow(unused_mut))]
        let mut owned = self.0.lock().unwrap();
        // macOS: main's signal, to the leader's process group only.
        #[cfg(target_os = "macos")]
        if let Some(pid) = *owned {
            if !group_alive(pid) { *owned = None; return; }
            // A reaped leader's PID is not authority to signal an unrelated
            // process. Only the PTY's original process group is owned here.
            unsafe { libc::kill(-(pid as i32), if force { libc::SIGKILL } else { libc::SIGTERM }); }
        }
        #[cfg(not(target_os = "macos"))]
        if let Some(pid) = *owned {
            #[cfg(unix)]
            match settled_session_jobs(pid) {
                Ok(jobs) => {
                    if jobs.is_empty() { *owned = None; return; }
                    for (member, pgid) in jobs {
                        // Revalidate the observed member immediately before
                        // signalling its group. Never infer ownership from a
                        // foreground PGID or a recycled leader PID alone.
                        unsafe {
                            if libc::getsid(member as i32) == pid as i32 && libc::getpgid(member as i32) == pgid as i32 {
                                libc::kill(-(pgid as i32), if force { libc::SIGKILL } else { libc::SIGTERM });
                            }
                        }
                    }
                }
                Err(error) => log::warn!("cannot inspect owned PTY session {pid}: {error:#}"),
            }
            // Windows has no gentler request than ending the pane's job: it
            // and everything it started, orphans too, end together.
            #[cfg(windows)]
            {
                let _ = force;
                pane_jobs::terminate(pid);
            }
        }
    }
    fn terminate(self: &Arc<Self>) {
        self.signal(false);
        let group = self.clone();
        std::thread::spawn(move || {
            let start = Instant::now();
            while group.pid().is_some() && start.elapsed() < TERMINATE_GRACE {
                std::thread::sleep(Duration::from_millis(20));
            }
            group.signal(true);
        });
    }
}
/// Shared lazy reaper for orphaned process groups that outlive their PTY
/// leader. Avoids keeping a dedicated 50 Hz `pty-wait` thread alive per
/// exited pane: parks on a condvar (0 Hz) whenever no orphaned groups exist,
/// and retires pending groups with bounded backoff (50 ms -> 1 s).
fn reap_group_async(group: Arc<OwnedGroup>) {
    use std::sync::{Condvar, OnceLock};
    static REAPER: OnceLock<(Mutex<Vec<Arc<OwnedGroup>>>, Condvar)> = OnceLock::new();
    let state = REAPER.get_or_init(|| (Mutex::new(Vec::<Arc<OwnedGroup>>::new()), Condvar::new()));
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let _ = std::thread::Builder::new().name("pty-group-reaper".into()).spawn(move || {
            let (lock, wake) = REAPER.get().expect("reaper initialized");
            let mut backoff = Duration::from_millis(50);
            loop {
                let (pending, snap_len) = {
                    let mut groups = lock.lock().unwrap_or_else(|e| e.into_inner());
                    while groups.is_empty() {
                        backoff = Duration::from_millis(50);
                        groups = wake.wait(groups).unwrap_or_else(|e| e.into_inner());
                    }
                    (groups.clone(), groups.len())
                };
                let dead: Vec<Arc<OwnedGroup>> = pending.into_iter().filter(|group| group.pid().is_none()).collect();
                let mut groups = lock.lock().unwrap_or_else(|e| e.into_inner());
                let had_new = groups.len() > snap_len;
                if !dead.is_empty() {
                    groups.retain(|g| !dead.iter().any(|d| Arc::ptr_eq(g, d)));
                }
                if groups.is_empty() {
                    backoff = Duration::from_millis(50);
                    continue;
                }
                if had_new {
                    backoff = Duration::from_millis(50);
                }
                let wait = backoff;
                backoff = (backoff * 2).min(Duration::from_secs(1));
                let _ = wake.wait_timeout(groups, wait).unwrap_or_else(|e| e.into_inner());
            }
        });
    });
    let mut groups = state.0.lock().unwrap_or_else(|e| e.into_inner());
    if !groups.iter().any(|existing| Arc::ptr_eq(existing, &group)) {
        groups.push(group);
        state.1.notify_all();
    }
}

fn group_alive(pid: u32) -> bool {
    #[cfg(unix)]
    // SAFETY: signal zero observes a known PTY process group.
    { (unsafe { libc::kill(-(pid as i32), 0) }) == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) }
    #[cfg(windows)]
    { pane_jobs::alive(pid).unwrap_or_else(|| crate::harness::host::is_alive(pid)) }
}

/// A pseudo-console made to keep the cursor (portable-pty asks for that)
/// starts by asking its terminal where the cursor is (`ESC[6n`) and holds
/// back all output until it is told. A pane is often read with no view to
/// answer (a setup script, an agent before its tab is shown), so on Windows
/// the reader answers that one request itself, from the top-left corner,
/// and takes it out of the output: a view never sees it, so never answers a
/// second time into the program's input.
#[cfg(windows)]
mod cursor_report {
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    const REQUEST: &[u8] = b"\x1b[6n";
    const ANSWER: &[u8] = b"\x1b[1;1R";

    thread_local! {
        static LOOKED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    /// Answer and remove the console's opening cursor request in `buf[..n]`;
    /// returns the length left. Each pane's reader is a thread of its own,
    /// so whether its first output has been looked at is tracked per thread.
    pub(super) fn answer(buf: &mut [u8], n: usize, input: &Arc<Mutex<super::Input>>) -> usize {
        let mut looked = LOOKED.with(|looked| looked.get());
        let (left, found) = take_opening(buf, n, &mut looked);
        LOOKED.with(|cell| cell.set(looked));
        if found {
            if let Ok(mut input) = input.lock() {
                let _ = input.writer.write_all(ANSWER);
                let _ = input.writer.flush();
            }
        }
        left
    }

    /// Take the cursor request out of `buf[..n]` if this is the pane's first
    /// output: `(length left, whether it was there)`. The console asks before
    /// it writes anything else, so only that first output is looked at; a
    /// request a program makes later (an editor, a fuzzy finder, the shell's
    /// line editor) is passed on for the view to answer.
    fn take_opening(buf: &mut [u8], n: usize, looked: &mut bool) -> (usize, bool) {
        if *looked || n == 0 {
            return (n, false);
        }
        *looked = true;
        let Some(at) = buf[..n].windows(REQUEST.len()).position(|window| window == REQUEST) else { return (n, false) };
        buf.copy_within(at + REQUEST.len()..n, at);
        (n - REQUEST.len(), true)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_the_opening_request_is_taken() {
            let mut looked = false;
            let mut buf = *b"\x1b[6nhello";
            assert_eq!(take_opening(&mut buf, 9, &mut looked), (5, true));
            assert_eq!(&buf[..5], b"hello");
            // A later request is the program's own, for the view to answer.
            let mut later = *b"\x1b[6n";
            assert_eq!(take_opening(&mut later, 4, &mut looked), (4, false));
        }

        #[test]
        fn output_without_a_request_ends_the_looking() {
            let mut looked = false;
            let mut first = *b"prompt> ";
            assert_eq!(take_opening(&mut first, 8, &mut looked), (8, false));
            let mut later = *b"\x1b[6n";
            assert_eq!(take_opening(&mut later, 4, &mut looked), (4, false));
            assert_eq!(&later, b"\x1b[6n");
        }
    }
}

/// Each pane's processes on Windows, in a Job Object of their own: what the
/// pane's session and process groups are on Unix. The job is made as the
/// pane starts and kills what is in it when its last handle closes, so a
/// pane's programs (and what they started, though their parent has exited)
/// end with it, or with the runtime if that ends first, as a closed PTY
/// hangs up its session on Unix.
#[cfg(windows)]
pub(crate) mod pane_jobs {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock, PoisonError};

    use crate::win::process::{end_tree, Held, Job};

    /// A pane's processes.
    struct Pane {
        /// Its first process, by whose pid the pane goes. It is held for as
        /// long as anything of the pane runs: a pane opened later must not get
        /// the same pid and take this one's place here, which would end what
        /// still runs in it. `None` where Windows would not let it be held.
        first: Option<Arc<Held>>,
        /// `None` for one that could not be put in a job.
        job: Option<Job>,
    }

    fn jobs() -> &'static Mutex<HashMap<u32, Pane>> {
        static JOBS: OnceLock<Mutex<HashMap<u32, Pane>>> = OnceLock::new();
        JOBS.get_or_init(Default::default)
    }

    /// Put the pane whose first process is `pid` in a job of its own.
    pub(super) fn adopt(pid: u32) {
        // Held first, so that the job gets the same process.
        let first = Held::open(pid).map(Arc::new).inspect_err(|error| log::warn!("pane process {pid} is not held: {error}")).ok();
        let job = Job::new().and_then(|job| job.assign_pid(pid).map(|()| job))
            .inspect_err(|error| log::warn!("pane process {pid} runs outside a job ({error}); stopping it ends only what still has a parent"))
            .ok();
        if first.is_none() && job.is_none() { return; }
        jobs().lock().unwrap_or_else(PoisonError::into_inner).insert(pid, Pane { first, job });
    }

    /// Whether anything of the pane is still running; `None` for a pane that
    /// is not known here. One where nothing runs is let go.
    pub(super) fn alive(pid: u32) -> Option<bool> {
        let mut jobs = jobs().lock().unwrap_or_else(PoisonError::into_inner);
        let running = match jobs.get(&pid)? {
            Pane { job: Some(job), .. } => job.active().map(|count| count > 0),
            Pane { first: Some(first), .. } => first.running(),
            Pane { .. } => Ok(false),
        }
        .unwrap_or(true);
        if !running {
            jobs.remove(&pid);
        }
        Some(running)
    }

    /// Whether process `pid` is in a pane's job, whatever has become of its parent and its console.
    pub(crate) fn hold(pid: u32) -> std::io::Result<bool> {
        let panes = jobs().lock().unwrap_or_else(PoisonError::into_inner);
        Job::any_holds(panes.values().filter_map(|pane| pane.job.as_ref()), pid)
    }

    /// What is in the job of the pane whose first process is `pid`.
    pub(crate) fn members(pid: u32) -> Option<std::io::Result<Vec<u32>>> {
        jobs().lock().unwrap_or_else(PoisonError::into_inner).get(&pid).and_then(|pane| pane.job.as_ref()).map(Job::process_ids)
    }

    /// Put process `pid` in the job of the pane whose first process is `shell`.
    #[cfg(test)]
    pub(crate) fn join(shell: u32, pid: u32) {
        let panes = jobs().lock().unwrap_or_else(PoisonError::into_inner);
        panes.get(&shell).and_then(|pane| pane.job.as_ref()).expect("the pane has a job").assign_pid(pid).unwrap();
    }

    /// End everything in the pane's job, or the first process of one without
    /// a job and what it started.
    pub(super) fn terminate(pid: u32) {
        let panes = jobs().lock().unwrap_or_else(PoisonError::into_inner);
        let ended = match panes.get(&pid) {
            Some(Pane { job: Some(job), .. }) => job.terminate(1),
            Some(Pane { first: Some(first), .. }) => {
                let first = first.clone();
                // It waits a moment for what it ends, and other panes need not.
                drop(panes);
                end_tree(&first, || {}).map(|_| ())
            }
            _ => Err(std::io::Error::other("it is not known here")),
        };
        if let Err(error) = ended {
            log::warn!("end pane {pid}: {error}");
        }
    }
}

/// The census, taken again while one is indeterminate. Any process on the
/// machine that ends between being listed and being asked makes a census
/// indeterminate (it might have forked into this session), so a busy machine
/// rarely gives a clean one at the first try. Each try is a whole new
/// census: an indeterminate one still never counts as empty.
#[cfg(unix)]
// Unused on macOS, which keeps main's leader-group stop (#467 follow-up).
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn settled_session_jobs(session: u32) -> Result<Vec<(u32, u32)>> {
    const TRIES: usize = 64;
    let mut last = None;
    for _ in 0..TRIES {
        match session_jobs(session) {
            Ok(jobs) => return Ok(jobs),
            Err(error) => last = Some(error),
        }
    }
    Err(last.expect("tried at least once").context(format!("process census stayed indeterminate after {TRIES} tries")))
}
#[cfg(not(unix))]
fn settled_session_jobs(session: u32) -> Result<Vec<(u32, u32)>> { session_jobs(session) }

/// Enumerate before signalling: once the shell exits its jobs may be reparented,
/// but they retain this session. An inspection failure is not evidence of exit.
#[cfg(unix)]
// Unused on macOS, which keeps main's leader-group stop (#467 follow-up).
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn session_jobs(session: u32) -> Result<Vec<(u32, u32)>> {
    session_jobs_from_pids(session, process_ids()?)
}

#[cfg(unix)]
// Unused on macOS, which keeps main's leader-group stop (#467 follow-up).
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn session_jobs_from_pids(session: u32, pids: Vec<i32>) -> Result<Vec<(u32, u32)>> {
    let mut jobs = Vec::new();
    let started = Instant::now();
    for member in pids {
        anyhow::ensure!(started.elapsed() < Duration::from_millis(100), "process census metadata deadline exceeded");
        if member <= 0 { continue; }
        // A vanished sample is indeterminate: it could have forked an owned
        // successor after enumeration. Never turn ESRCH into proof of emptiness.
        let sid = unsafe { libc::getsid(member) };
        if sid < 0 { return Err(std::io::Error::last_os_error().into()); }
        if sid != session as i32 { continue; }
        let group = unsafe { libc::getpgid(member) };
        if group < 0 { return Err(std::io::Error::last_os_error().into()); }
        if group > 0 { jobs.push((member as u32, group as u32)); }
    }
    Ok(jobs)
}

// Do not use ps here: it can silently omit a sampled PID that vanishes while
// formatting the table, hiding precisely the churn that must refuse retirement.
#[cfg(target_os = "macos")]
// Unused on macOS, which keeps main's leader-group stop (#467 follow-up).
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn process_ids() -> Result<Vec<i32>> {
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    anyhow::ensure!(count > 0, "cannot size process census");
    let capacity = (count as usize).checked_add(256).context("process census overflow")?;
    anyhow::ensure!(capacity <= 1_048_576, "process census exceeds bound");
    let mut pids = vec![0i32; capacity];
    let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), (capacity * std::mem::size_of::<i32>()) as i32) };
    anyhow::ensure!(count > 0 && (count as usize) < capacity, "process census failed or was truncated");
    pids.truncate(count as usize);
    Ok(pids)
}
#[cfg(target_os = "linux")]
fn process_ids() -> Result<Vec<i32>> {
    let mut pids = Vec::new();
    let started = Instant::now();
    for entry in std::fs::read_dir("/proc")? {
        anyhow::ensure!(pids.len() < 1_048_576 && started.elapsed() < Duration::from_millis(100), "process census bound exceeded");
        let entry = entry?;
        if let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<i32>().ok()) { pids.push(pid); }
    }
    anyhow::ensure!(!pids.is_empty(), "empty process census");
    Ok(pids)
}
#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn process_ids() -> Result<Vec<i32>> {
    anyhow::bail!("PTY session census is unavailable on this platform")
}
#[cfg(not(unix))]
fn session_jobs(pid: u32) -> Result<Vec<(u32, u32)>> {
    Ok(if group_alive(pid) { vec![(pid, pid)] } else { Vec::new() })
}

/// This system lacks what a supervisor needs (the named facility): a
/// launch is made as before the supervisor (#467 review).
#[cfg(target_os = "linux")]
#[derive(Debug)]
struct Unsupervised(String);

#[cfg(target_os = "linux")]
impl std::fmt::Display for Unsupervised {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(out, "terminal supervision is unavailable (missing: {})", self.0) }
}

#[cfg(target_os = "linux")]
impl std::error::Error for Unsupervised {}

/// A launch being started under a supervisor, until it is listed.
#[cfg(target_os = "linux")]
struct Opening<'a>(&'a std::sync::atomic::AtomicUsize);

#[cfg(target_os = "linux")]
impl<'a> Opening<'a> {
    fn new(count: &'a std::sync::atomic::AtomicUsize) -> Self { count.fetch_add(1, Ordering::SeqCst); Self(count) }
}

#[cfg(target_os = "linux")]
impl Drop for Opening<'_> {
    fn drop(&mut self) { self.0.fetch_sub(1, Ordering::SeqCst); }
}

/// A supervised launch a handover cannot carry as it stands.
#[cfg(target_os = "linux")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SupervisedWork {
    /// Its pane id.
    pub id: String,
    /// Its terminal's title, or the pane id.
    pub title: String,
    /// Its supervisor is gone and nothing settles it but the reader.
    pub lost: bool,
}

/// Terminals whose supervised launches a handover record cannot carry: a
/// supervisor's channel and its witness are this process's memory (#467).
#[cfg(target_os = "linux")]
#[derive(Debug)]
pub(crate) struct SupervisedTerminals(pub usize);

#[cfg(target_os = "linux")]
impl std::fmt::Display for SupervisedTerminals {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(out, "{} terminal(s) cannot be carried through the update on Linux; it is handed over once they have ended.", self.0)
    }
}

#[cfg(target_os = "linux")]
impl std::error::Error for SupervisedTerminals {}

/// The input side of a supervised pane. portable-pty's writer types an end
/// of file (`\n` and VEOF) when it is dropped, to end a shell politely; but
/// a supervised launch is ended by its supervisor, whose Stop reaches the
/// program a moment after the pane is let go of, and that program would
/// read those bytes as input meanwhile (#467).
#[cfg(target_os = "linux")]
fn supervised_writer(master: &(dyn MasterPty + Send)) -> Result<Box<dyn Write + Send>> {
    use std::os::fd::{AsFd, BorrowedFd};
    let fd = master.as_raw_fd().context("a Linux terminal has no descriptor")?;
    // SAFETY: the master stays open for this call; the duplicate is ours.
    let own = unsafe { BorrowedFd::borrow_raw(fd) }.as_fd().try_clone_to_owned().context("pty writer")?;
    Ok(Box::new(std::fs::File::from(own)))
}

/// What `cmd` runs, as the supervisor execs it: portable-pty's own spawn,
/// with the arguments and environment kept as bytes.
#[cfg(target_os = "linux")]
fn supervised_launch(cmd: &CommandBuilder) -> std::io::Result<supervisor::Launch> {
    let argv = cmd.get_argv();
    let program = argv.first().ok_or_else(|| std::io::Error::other("no program to run"))?;
    // Every name the program can receive: inherited, set, or a default
    // portable-pty adds. `get_env` answers what each holds, as bytes, and
    // nothing for one removed.
    let mut names: std::collections::BTreeSet<std::ffi::OsString> = std::env::vars_os().map(|(name, _)| name).collect();
    names.extend(cmd.iter_full_env_as_str().map(|(name, _)| std::ffi::OsString::from(name)));
    names.insert("SHELL".into());
    let env = names.into_iter().filter_map(|name| cmd.get_env(&name).map(|value| (name.clone(), value.to_os_string()))).collect();
    supervisor::launch_parts(program, &argv[1..], env, cmd.get_cwd().map(std::path::Path::new)).map(|(launch, _)| launch)
}

/// A direct line for one pane's raw output, beside the `pty_data` event: a
/// desktop window attaches one per terminal it shows, so its bytes cross as
/// bytes, to that terminal only. Returns `false` once nobody is receiving.
pub type Tap = Box<dyn Fn(&[u8]) -> bool + Send>;
pub type SizedTap = Box<dyn Fn(&[u8], Option<OutputSize>) -> bool + Send>;
/// Owned sized-output tap that receives a pre-framed `[cols_le, rows_le, payload...]`
/// wire buffer directly, avoiding a second allocation and memcpy on large scrollback replays.
pub type FramedTap = Box<dyn Fn(Vec<u8>) -> bool + Send>;

enum TapKind {
    Sized(SizedTap),
    Framed(FramedTap),
}

/// Serializes replay delivery ahead of live output and ensures a failed tap
/// is never invoked a second time by a racing emitter delivery.
struct GuardedTap {
    kind: TapKind,
    alive: bool,
}

impl GuardedTap {
    fn new_sized(tap: SizedTap) -> Self {
        Self { kind: TapKind::Sized(tap), alive: true }
    }

    fn new_framed(tap: FramedTap) -> Self {
        Self { kind: TapKind::Framed(tap), alive: true }
    }

    fn send_bytes(&mut self, bytes: &[u8], size: Option<OutputSize>) -> bool {
        if !self.alive {
            return false;
        }
        let ok = match &self.kind {
            TapKind::Sized(tap) => tap(bytes, size),
            TapKind::Framed(tap) => {
                let size = size.unwrap_or(OutputSize { cols: 0, rows: 0 });
                let mut frame = Vec::with_capacity(bytes.len() + 4);
                frame.extend_from_slice(&size.cols.to_le_bytes());
                frame.extend_from_slice(&size.rows.to_le_bytes());
                frame.extend_from_slice(bytes);
                tap(frame)
            }
        };
        if !ok {
            self.alive = false;
        }
        ok
    }

    fn send_owned_frame(&mut self, frame: Vec<u8>) -> bool {
        if !self.alive {
            return false;
        }
        let ok = match &self.kind {
            TapKind::Framed(tap) => tap(frame),
            TapKind::Sized(tap) => {
                let payload = if frame.len() >= 4 { &frame[4..] } else { &[] };
                tap(payload, None)
            }
        };
        if !ok {
            self.alive = false;
        }
        ok
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputSize {
    pub cols: u16,
    pub rows: u16,
}

#[cfg(unix)]
fn unread_output(fd: std::os::fd::RawFd) -> std::io::Result<usize> {
    let mut count: libc::c_int = 0;
    // Darwin's PTY master forwards tty queue queries to the slave: bytes
    // waiting for the master reader are in its output queue. FIONREAD reports
    // the slave's input queue instead, and can return zero for readable output.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let request = libc::TIOCOUTQ;
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let request = libc::FIONREAD;
    // SAFETY: the caller holds the pane/read lock, keeping the master open;
    // the queue query writes one c_int and does not consume output.
    if unsafe { libc::ioctl(fd, request, &mut count) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(count.max(0) as usize)
}

#[cfg(unix)]
struct ResizeHandles {
    hold: Arc<Hold>,
    master_fd: Arc<std::os::fd::OwnedFd>,
    output: Arc<OutputQueue>,
    output_size: Arc<Mutex<OutputSize>>,
    screen: Arc<Mutex<vt100::Parser>>,
    emulator: Option<Arc<Mutex<AlacrittyEmulator>>>,
    reader: Arc<Mutex<Box<dyn Read + Send>>>,
}

#[cfg(unix)]
impl ResizeHandles {
    fn from_pane(pane: &Pane) -> Self {
        Self {
            hold: pane.hold.clone(),
            master_fd: pane.master_fd.clone(),
            output: pane.output.clone(),
            output_size: pane.output_size.clone(),
            screen: pane.screen.clone(),
            emulator: pane.emulator.clone(),
            reader: pane.reader.clone(),
        }
    }
}

#[cfg(unix)]
fn resize_fd(fd: std::os::fd::RawFd, next: OutputSize) -> Result<()> {
    let ws = libc::winsize { ws_row: next.rows, ws_col: next.cols, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: `fd` is kept open by `Arc<OwnedFd>` and `ws` is a valid winsize.
    if unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &ws) } < 0 {
        return Err(anyhow!("resize: {}", std::io::Error::last_os_error()));
    }
    Ok(())
}

/// The caller owns the read lock, so nobody can read bytes at the old size
/// and enqueue them after the resize completion. Drain the kernel snapshot
/// before ioctl; a continuous producer cannot keep a resize waiting forever.
#[cfg(unix)]
fn resize_with_reader(handles: &ResizeHandles, reader: &mut dyn Read, next: OutputSize) -> Result<()> {
    use std::os::fd::AsRawFd;
    let mut held = handles.hold.try_running().context("The terminal is being handed over. Retry resizing.")?;
    let fd = handles.master_fd.as_raw_fd();
    let remaining = unread_output(fd).context("inspect unread terminal output")?;
    if !handles.output.can_resize(remaining) {
        bail!("Terminal output is catching up. Retry resizing.");
    }
    let mut size = handles.output_size.lock().unwrap();
    let mut buf = vec![0u8; remaining];
    let mut read = 0;
    let mut failure = None;
    while read < remaining {
        match reader.read(&mut buf[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {},
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(error) => { failure = Some(error); break; }
        }
    }
    // Short kernel reads must not use more batches than the capacity reserved
    // above. Publish consumed bytes even if a later read failed.
    for chunk in buf[..read].chunks(READ_BYTES) {
        if !handles.output.send((chunk.to_vec(), *size)) { bail!("Terminal output closed."); }
        held.read += 1;
    }
    if let Some(error) = failure { return Err(error).context("drain terminal output before resizing"); }
    resize_fd(fd, next)?;
    *size = next;
    set_screen_size(&mut handles.screen.lock().unwrap_or_else(|e| e.into_inner()), next);
    if let Some(ref emulator) = handles.emulator {
        emulator.lock().unwrap_or_else(|e| e.into_inner()).resize(next.cols, next.rows);
    }
    // A zero-byte batch is an ordered completion, even for `sleep`/`tail -f`.
    if !handles.output.send((Vec::new(), next)) { bail!("Terminal output closed."); }
    held.read += 1;
    Ok(())
}

/// One window's view of a pane. A pane has at most one per window: the main
/// window and the floating one can show the same terminal at once, and each
/// is sent, counted and held back for on its own.
struct Tapped {
    tap: Arc<Mutex<GuardedTap>>,
    /// The window this view is in. A later view from the same window replaces it.
    window: String,
    /// Which attachment this is. A view names its own when it reports or
    /// detaches, so the word of a view that has since been replaced (its
    /// detach arriving late, a report still on its way) cannot touch the one
    /// that took its place.
    token: String,
    /// Bytes sent to the tap since it attached.
    sent: u64,
    /// How many of them its view says it has drawn. The view reports a
    /// running total, not a step, so a report that is lost is made good by
    /// the next one.
    drawn: u64,
    /// Bytes the view went silent on and is no longer asked for. Without
    /// this, bytes that never reach the view (a failed delivery) would count
    /// as outstanding for good and hold the pane back for ever.
    forgiven: u64,
    /// The view went silent while the pane was held for it, so the pane is no
    /// longer held; the view's next word puts it back under control.
    stalled: bool,
}

impl Tapped {
    /// Bytes sent to the tap that its view has yet to draw.
    fn unacked(&self) -> usize {
        self.sent.saturating_sub(self.drawn).saturating_sub(self.forgiven) as usize
    }
}

/// Every window's view of one pane.
#[derive(Default)]
struct Views(Vec<Tapped>);

impl Views {
    /// A view that is being waited for is too far behind to be sent more.
    fn held(&self) -> bool {
        self.0.iter().any(|view| !view.stalled && view.unacked() > FLOW_HIGH)
    }

    /// Add a view, in place of the one its window had.
    fn put(&mut self, view: Tapped) {
        self.0.retain(|other| other.window != view.window);
        self.0.push(view);
    }
}
type TapSlot = Arc<(Mutex<Views>, std::sync::Condvar)>;

/// A pane this far ahead of its view is not read until the view catches up.
/// xterm.js throws output away past 50 MB of backlog; this keeps it near none,
/// and it is what makes Ctrl+C take effect at once during a flood.
pub(crate) const FLOW_HIGH: usize = 1024 * 1024;
/// A view that says nothing for this long while its pane is held (a frozen
/// window, a page that was reloaded) stops being waited for: a program must
/// never hang on a window that is not drawing.
const FLOW_STALL: Duration = Duration::from_secs(2);
/// How long a pane's exit waits for the last of its output to be sent.
const EXIT_AFTER_OUTPUT: Duration = Duration::from_millis(500);

struct LocalUrlsEntry {
    instance_id: u64,
    scanner: Option<urls::IncrementalScanner>,
    retained_len: u64,
    urls: Vec<String>,
}

type LocalUrlsCache = HashMap<String, Arc<Mutex<LocalUrlsEntry>>>;

/// Copy `[start..end)` from a ring-buffered `VecDeque<u8>` via contiguous slice copies.
fn copy_deque_range(sb: &VecDeque<u8>, start: usize, end: usize, out: &mut Vec<u8>) {
    let end = end.min(sb.len());
    if start >= end {
        return;
    }
    let (front, back) = sb.as_slices();
    let front_len = front.len();
    if start < front_len {
        let front_end = end.min(front_len);
        out.extend_from_slice(&front[start..front_end]);
    }
    if end > front_len {
        let back_start = start.saturating_sub(front_len);
        let back_end = end - front_len;
        out.extend_from_slice(&back[back_start..back_end]);
    }
}

/// Find the byte offset to start replay from when a scrollback `VecDeque<u8>`
/// reached `limit` (skipping past the first newline within 4096 bytes so replay
/// does not begin mid-character or mid-escape sequence) without allocating.
pub(crate) fn scrollback_replay_start(sb: &VecDeque<u8>, limit: usize) -> usize {
    if sb.len() < limit {
        return 0;
    }
    let (front, back) = sb.as_slices();
    let front_scan = front.len().min(4096);
    if let Some(pos) = front[..front_scan].iter().position(|&b| b == b'\n') {
        return pos + 1;
    }
    let remaining = 4096 - front_scan;
    if remaining > 0 {
        let back_scan = back.len().min(remaining);
        if let Some(pos) = back[..back_scan].iter().position(|&b| b == b'\n') {
            return front.len() + pos + 1;
        }
    }
    0
}

fn slice_replay_start(bytes: &[u8], limit: usize) -> usize {
    if bytes.len() < limit {
        return 0;
    }
    bytes.iter().take(4096).position(|&b| b == b'\n').map_or(0, |at| at + 1)
}

/// Build a single-allocation sized-PTY wire frame (`[cols_le, rows_le, payload...]`)
/// directly from a ring-buffered `VecDeque<u8>` starting at `start` via contiguous
/// `as_slices()` copies.
pub(crate) fn frame_scrollback_from_deque(
    sb: &VecDeque<u8>,
    start: usize,
    size: Option<OutputSize>,
) -> Vec<u8> {
    let size = size.unwrap_or(OutputSize { cols: 0, rows: 0 });
    let start = start.min(sb.len());
    let payload_len = sb.len() - start;
    let mut frame = Vec::with_capacity(payload_len + 4);
    frame.extend_from_slice(&size.cols.to_le_bytes());
    frame.extend_from_slice(&size.rows.to_le_bytes());
    copy_deque_range(sb, start, sb.len(), &mut frame);
    frame
}

struct PendingSnapshotJob {
    store: TerminalSnapshotStore,
    session_id: String,
    pane_id: String,
    fallback_cwd: String,
    fallback_title: Option<String>,
    emulator: Arc<Mutex<AlacrittyEmulator>>,
}

#[derive(Default)]
struct SnapshotWorkerState {
    order: VecDeque<String>,
    pending: HashMap<String, PendingSnapshotJob>,
    in_flight: Option<String>,
    writes_executed: u64,
    closed: bool,
    #[cfg(test)]
    paused: bool,
}

struct SnapshotWorkerShared {
    state: Mutex<SnapshotWorkerState>,
    condvar: std::sync::Condvar,
}

/// Coalescing background worker for shell snapshot persistence triggered on
/// view detach/eviction so `detach` / `detach_window` never blocks callers on
/// emulator serialization, encryption, or `fsync`.
struct ShellSnapshotWorker {
    shared: Arc<SnapshotWorkerShared>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Default for ShellSnapshotWorker {
    fn default() -> Self {
        Self {
            shared: Arc::new(SnapshotWorkerShared {
                state: Mutex::new(SnapshotWorkerState::default()),
                condvar: std::sync::Condvar::new(),
            }),
            thread: Mutex::new(None),
        }
    }
}

impl ShellSnapshotWorker {
    fn ensure_started(&self) -> bool {
        let mut handle_guard = self.thread.lock().unwrap_or_else(|e| e.into_inner());
        if handle_guard.is_some() {
            return true;
        }
        let shared = Arc::clone(&self.shared);
        match std::thread::Builder::new()
            .name("pty-shell-snapshot".into())
            .spawn(move || {
                loop {
                    let job = {
                        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                        loop {
                            #[cfg(test)]
                            if state.paused && !state.closed {
                                state = shared.condvar.wait(state).unwrap_or_else(|e| e.into_inner());
                                continue;
                            }
                            if let Some(pane_id) = state.order.pop_front() {
                                if let Some(job) = state.pending.remove(&pane_id) {
                                    state.in_flight = Some(pane_id);
                                    break Some(job);
                                }
                                continue;
                            }
                            if state.closed {
                                break None;
                            }
                            state = shared.condvar.wait(state).unwrap_or_else(|e| e.into_inner());
                        }
                    };
                    let Some(job) = job else { break };
                    if save_shell_snapshot_payload(
                        &job.store,
                        &job.session_id,
                        &job.pane_id,
                        &job.fallback_cwd,
                        job.fallback_title.clone(),
                        &job.emulator,
                    )
                    .is_err()
                    {
                        log::warn!("failed to persist terminal snapshot");
                    }
                    let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    state.in_flight = None;
                    state.writes_executed = state.writes_executed.saturating_add(1);
                    shared.condvar.notify_all();
                }
            }) {
            Ok(handle) => {
                *handle_guard = Some(handle);
                true
            }
            Err(err) => {
                log::warn!("failed to start terminal snapshot worker thread: {err}");
                false
            }
        }
    }

    fn enqueue(&self, job: PendingSnapshotJob) {
        if !self.ensure_started() {
            if save_shell_snapshot_payload(
                &job.store,
                &job.session_id,
                &job.pane_id,
                &job.fallback_cwd,
                job.fallback_title,
                &job.emulator,
            )
            .is_err()
            {
                log::warn!("failed to persist terminal snapshot");
            }
            return;
        }
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            drop(state);
            let _ = save_shell_snapshot_payload(
                &job.store,
                &job.session_id,
                &job.pane_id,
                &job.fallback_cwd,
                job.fallback_title,
                &job.emulator,
            );
            return;
        }
        let pane_id = job.pane_id.clone();
        let was_absent = state.pending.insert(pane_id.clone(), job).is_none();
        if was_absent {
            state.order.push_back(pane_id);
        }
        self.shared.condvar.notify_all();
    }

    fn wait_for_pane(&self, pane_id: &str) {
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        while state.pending.contains_key(pane_id) || state.in_flight.as_deref() == Some(pane_id) {
            state = self.shared.condvar.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn cancel_and_wait_pane(&self, pane_id: &str) {
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pending.remove(pane_id);
        while state.in_flight.as_deref() == Some(pane_id) {
            state = self.shared.condvar.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        self.shared.condvar.notify_all();
    }

    fn flush(&self) {
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        while !state.pending.is_empty() || state.in_flight.is_some() {
            state = self.shared.condvar.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }

    #[cfg(test)]
    fn pause_for_test(&self) {
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        state.paused = true;
    }

    #[cfg(test)]
    fn resume_for_test(&self) {
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        state.paused = false;
        self.shared.condvar.notify_all();
    }

    #[cfg(test)]
    fn writes_executed(&self) -> u64 {
        self.shared.state.lock().unwrap_or_else(|e| e.into_inner()).writes_executed
    }
}

impl Drop for ShellSnapshotWorker {
    fn drop(&mut self) {
        {
            let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            state.closed = true;
            #[cfg(test)]
            {
                state.paused = false;
            }
            self.shared.condvar.notify_all();
        }
        if let Some(handle) = self.thread.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = handle.join();
        }
    }
}

fn save_shell_snapshot_payload(
    store: &TerminalSnapshotStore,
    session_id: &str,
    pane_id: &str,
    fallback_cwd: &str,
    fallback_title: Option<String>,
    emulator: &Arc<Mutex<AlacrittyEmulator>>,
) -> Result<SavedSnapshotReceipt> {
    let saved_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut payload = {
        let emu = emulator.lock().unwrap_or_else(|e| e.into_inner());
        emu.to_snapshot_payload(
            session_id,
            pane_id,
            0,
            Some(SHELL_SNAPSHOT_SCROLLBACK_LINES),
            saved_at_ms,
        )
    };
    if payload.cwd.is_none() && !fallback_cwd.is_empty() {
        payload.cwd = Some(fallback_cwd.to_string());
    }
    if payload.title.is_none() {
        payload.title = fallback_title;
    }
    store
        .save(payload)
        .map_err(|e| anyhow!("save terminal snapshot for {pane_id}: {e}"))
}

pub struct Terminals {
    startup: Mutex<Option<Arc<crate::startup::Monitor>>>,
    panes: Mutex<HashMap<String, Pane>>,
    groups: Mutex<Vec<(String, Arc<OwnedGroup>)>>,
    retained: Mutex<HashMap<String, crate::local_runtime::scrollback::History>>,
    sink: Mutex<Option<Arc<dyn EventSink>>>,
    /// Keyed by pane id and kept across the pane's own life: a view may
    /// attach before its pane is spawned, and stays attached when the process
    /// in its pane is replaced.
    taps: Mutex<HashMap<String, TapSlot>>,
    /// Output sent to the webview since launch, for `terminalx status`.
    emitted: Arc<Emitted>,
    /// Monotonic generator for `Pane::instance_id` to key per-pane caches across respawns.
    pane_instance_seq: AtomicU64,
    /// Per-pane incremental URL scanner and cached localhost URLs.
    local_urls_cache: Mutex<LocalUrlsCache>,
    /// Configurable per-pane scrollback limit and across-panes memory guard (PRO-192).
    scrollback_tracker: Arc<ScrollbackTracker>,
    /// Double-buffered AES-256-GCM encrypted snapshot store for shell terminals (PRO-613).
    snapshot_store: Mutex<Option<TerminalSnapshotStore>>,
    /// Coalescing background snapshot writer for non-blocking detach persistence.
    snapshot_worker: ShellSnapshotWorker,
    /// What the reader calls each shell tab ("Terminal 2", or a name they
    /// gave it). Kept here so every window lists the same shells under the
    /// same names; a window's own memory would be known to that window only.
    titles: Mutex<HashMap<String, String>>,
    /// The shell tabs whose name the reader chose, as against the "Terminal
    /// N" each is opened with. A chosen name is kept whatever the tab goes
    /// on to run (#437).
    renamed: Mutex<std::collections::HashSet<String>>,
    /// Explicit placement overrides the legacy dock marker in a pane id.
    docked: Mutex<HashMap<String, bool>>,
    /// Every pane is being handed to the runtime that replaces this one
    /// (#765): none is opened meanwhile.
    frozen: Mutex<bool>,
    /// Shared 1Password secret handle store for isolated PTY env injection and
    /// automatic output redaction.
    secret_handles: Mutex<Arc<crate::enterprise_secrets::ApprovedSecretHandleStore>>,
    /// Supervised launches being started, not yet listed (#467).
    #[cfg(target_os = "linux")]
    bootstrapping: std::sync::atomic::AtomicUsize,
    /// What this system lacks for a supervisor, once preflight has said.
    #[cfg(target_os = "linux")]
    unsupervised: Mutex<Option<String>>,
    /// Notices given, for tests to read.
    #[cfg(all(test, target_os = "linux"))]
    notices: Mutex<Vec<String>>,
}

/// Why a pane is not opened while the runtime is being replaced.
pub(crate) const HANDING_OVER: &str = "TerminalX is handing its terminals to its updated runtime; try again in a moment.";

/// A shell tab of a session: a pane the reader opened, as every window lists it.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShellPane {
    pub id: String,
    pub session_id: String,
    pub title: Option<String>,
    /// The reader named this tab; `title` is otherwise the one it was opened with.
    pub renamed: bool,
    #[serde(default)]
    pub docked: Option<bool>,
    pub cwd: String,
    pub exited: bool,
    /// When it was opened, so every window lists it in the same place.
    pub created: String,
}

/// What a pane's terminal says is in front of it (#437).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaneFront {
    pub id: String,
    /// The process the pane was opened with: a shell, or an agent's CLI.
    pub pid: u32,
    /// The process group the terminal gives its input to: the pane's own
    /// process until something is started from it, and that job from then
    /// until it ends or is suspended.
    pub foreground: u32,
    /// The terminal is read a key at a time and echoes nothing: a full-screen
    /// program has it, not a command that prints and exits.
    pub raw: bool,
    /// The terminal's device, which is how its processes are listed.
    pub tty: Option<std::path::PathBuf>,
}

/// Shell snapshot scrollback depth; matches the 500-line cap persisted by `save_shell_snapshot_with`.
const SHELL_SNAPSHOT_SCROLLBACK_LINES: usize = 500;

/// Compute the maximum trailing raw PTY bytes needed to faithfully reconstruct
/// `max_lines` of terminal output without parsing megabytes of discarded history.
fn scrollback_dump_byte_budget(max_lines: usize) -> usize {
    max_lines.max(400).saturating_mul(1024).clamp(512 * 1024, 2 * 1024 * 1024)
}

/// Slice `raw` to its trailing `budget` bytes, advancing past the first newline
/// when truncated so VT100 replay never starts mid-escape or mid-UTF-8 sequence.
fn tail_bytes_aligned(raw: &[u8], budget: usize) -> &[u8] {
    if raw.len() <= budget {
        return raw;
    }
    let start = raw.len() - budget;
    let slice = &raw[start..];
    match slice.iter().position(|&b| b == b'\n') {
        Some(pos) if pos + 1 < slice.len() => &slice[pos + 1..],
        _ => slice,
    }
}

/// Render raw PTY bytes through a vt100 parser and return up to the last
/// `max_lines` non-empty-trimmed lines (PRO-213).
pub fn render_scrollback_lines(raw: &[u8], rows: u16, cols: u16, max_lines: usize) -> String {
    if raw.is_empty() || max_lines == 0 {
        return String::new();
    }
    let rows = rows.max(4);
    let cols = cols.max(20);
    let scrollback_cap = max_lines.max(400);
    let mut parser = vt100::Parser::new(screen_size(rows), screen_size(cols), scrollback_cap);
    parser.process(tail_bytes_aligned(raw, scrollback_dump_byte_budget(max_lines)));

    parser.screen_mut().set_scrollback(usize::MAX);
    let total_scrollback = parser.screen().scrollback();

    let mut lines: Vec<String> = Vec::with_capacity(total_scrollback + usize::from(rows));
    for offset in (1..=total_scrollback).rev() {
        parser.screen_mut().set_scrollback(offset);
        if let Some(line) = parser.screen().rows(0, cols).next() {
            lines.push(line.trim_end().to_string());
        }
    }
    parser.screen_mut().set_scrollback(0);
    for line in parser.screen().rows(0, cols) {
        lines.push(line.trim_end().to_string());
    }

    while lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    let first_non_empty = lines.iter().position(|line| !line.is_empty()).unwrap_or(lines.len());
    let slice = &lines[first_non_empty..];
    let keep_from = slice.len().saturating_sub(max_lines);
    slice[keep_from..].join("\n")
}

/// The session a shell pane belongs to: shells are named `<session>:<n>`. An
/// agent tab's own pane (`tab:<id>`) is not a shell tab, and neither is an
/// agent setup terminal (`setup:<agent>:<run>`, PRO-152), which has no session.
pub fn is_shell_id(id: &str) -> bool {
    shell_session(id).is_some()
}

pub fn shell_session(id: &str) -> Option<&str> {
    let (session, _) = id.split_once(':')?;
    (session != "tab" && session != "archive" && session != crate::harness::setup::PANE_NAMESPACE && !session.is_empty()).then_some(session)
}

#[derive(Default)]
struct Emitted {
    events: AtomicU64,
    bytes: AtomicU64,
}

impl Default for Terminals {
    fn default() -> Self {
        Self { startup: Mutex::default(), panes: Mutex::new(HashMap::new()), groups: Mutex::default(), retained: Mutex::default(), sink: Mutex::new(None), taps: Mutex::new(HashMap::new()), emitted: Arc::default(), pane_instance_seq: AtomicU64::new(1), local_urls_cache: Mutex::new(HashMap::new()), scrollback_tracker: Arc::default(), snapshot_store: Mutex::default(), snapshot_worker: ShellSnapshotWorker::default(), titles: Mutex::new(HashMap::new()), renamed: Mutex::default(), docked: Mutex::default(), frozen: Mutex::new(false), secret_handles: Mutex::new(Arc::new(crate::enterprise_secrets::ApprovedSecretHandleStore::new())), #[cfg(target_os = "linux")] bootstrapping: Default::default(), #[cfg(target_os = "linux")] unsupervised: Mutex::default(), #[cfg(all(test, target_os = "linux"))] notices: Mutex::default() }
    }
}

/// What the terminals hold and have sent, for `terminalx status` (issue #232).
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalStats {
    pub panes: usize,
    pub running: usize,
    pub scrollback_bytes: usize,
    /// Views attached to a pane's output, and what they have yet to draw.
    pub views: usize,
    pub unacked_bytes: usize,
    /// Output batches and their raw bytes since launch, including unattached panes.
    pub data_events: u64,
    pub data_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct PaneInfo {
    pub id: String,
    pub pid: Option<u32>,
    pub running: bool,
    pub cwd: String,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyData {
    pub id: String,
    /// base64 of the raw bytes; the terminal decodes them itself.
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<OutputSize>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyExit {
    pub id: String,
    pub code: Option<i32>,
}

#[derive(Clone, Copy)]
struct PaneProgram<'a> {
    executable: &'a std::ffi::OsStr,
    args: &'a [&'a std::ffi::OsStr],
    started: &'a dyn Fn(),
}

/// What a session's processes must not inherit from the app. Raccoon itself
/// may have been started from inside an agent's session (a `tauri dev` an
/// agent ran): those stamps would tell a CLI spawned here that it is a nested
/// child, and a nested child stops writing the transcript the chat view is
/// projected from. And a new pane must never inherit another workspace's
/// port; workspace assignments come after.
pub(crate) const UNINHERITED_ENV: [&str; 6] = [
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_BRIDGE_SESSION_ID",
    "TERMINALX_PORT",
    "TERMINALX_PORTS",
];

/// What a session pane's process gets on top of the app's environment: the
/// environment overrides, then the login-shell `PATH` (which wins over an
/// override), less [`UNINHERITED_ENV`]. Panes and an automation's first
/// check (PRO-484) both start from this.
pub(crate) fn session_environment(overrides: &std::collections::BTreeMap<String, String>) -> (Vec<(String, String)>, &'static [&'static str]) {
    let mut set: Vec<(String, String)> = overrides
        .iter()
        .filter(|(name, _)| name.as_str() != "PATH" && !UNINHERITED_ENV.contains(&name.as_str()))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    set.extend(fallback_locale(|name| std::env::var(name).ok(), overrides));
    if !overrides.contains_key("GH_TOKEN") {
        if let Some(token) = crate::github_pat::current_token() {
            set.push(("GH_TOKEN".into(), token.to_string()));
        }
    }
    set.push(("PATH".into(), crate::binpath::login_path()));
    (set, &UNINHERITED_ENV)
}

/// The locale a pane gets when nothing names one. A Mac app opened from
/// Finder inherits no `LANG` or `LC_*`, so its shells ran in the C locale,
/// where non-ASCII text is mangled on screen and in what is typed. A locale
/// the app inherited or the workspace's environment sets, even `C`, is left
/// as it is. Windows has no such variables.
fn fallback_locale(inherited: impl Fn(&str) -> Option<String>, overrides: &std::collections::BTreeMap<String, String>) -> Option<(String, String)> {
    if cfg!(windows) {
        return None;
    }
    let named = |name: &str| overrides.get(name).cloned().or_else(|| inherited(name)).is_some_and(|value| !value.trim().is_empty());
    if ["LC_ALL", "LC_CTYPE", "LANG"].into_iter().any(named) {
        return None;
    }
    Some(("LANG".into(), if cfg!(target_os = "macos") { "en_US.UTF-8" } else { "C.UTF-8" }.into()))
}

/// A value in [`PaneSpec::env`] that removes the variable instead of setting
/// it. A NUL can't be in a real environment value.
#[cfg(windows)]
pub(crate) const REMOVE_FROM_ENV: &str = "\0remove";

/// What a pane runs and where.
pub struct PaneSpec<'a> {
    pub cwd: &'a str,
    pub cols: u16,
    pub rows: u16,
    /// Replaces the interactive shell; the pane exits with it.
    pub command: Option<&'a str>,
    /// Set inside the PTY before the command runs.
    pub env: &'a [(String, String)],
}

#[cfg(windows)]
pub(crate) fn shell() -> String {
    // A `SHELL` inherited from Git Bash or MSYS (`/usr/bin/bash`) names no
    // Windows executable; only a real path to one is honoured.
    if let Some(shell) = std::env::var_os("SHELL").map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file() && path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))) {
        return shell.to_string_lossy().into_owned();
    }
    shell_from(
        crate::binpath::resolve("pwsh.exe"),
        crate::binpath::system_tool("powershell"),
        crate::binpath::system_tool("cmd"),
        &crate::binpath::system32_dir(),
    )
}

/// The default shell: PowerShell 7 where the person installed it, else Windows
/// PowerShell, else cmd, both from System32 by full path. With none found, the
/// full path Windows PowerShell has in `system32`, never a bare name a folder
/// on `PATH` or the current folder could answer to.
#[cfg(any(windows, test))]
fn shell_from(
    pwsh: Option<std::path::PathBuf>,
    powershell: Option<std::path::PathBuf>,
    cmd: Option<std::path::PathBuf>,
    system32: &std::path::Path,
) -> String {
    pwsh.or(powershell)
        .or(cmd)
        .unwrap_or_else(|| system32.join("WindowsPowerShell").join("v1.0").join("powershell.exe"))
        .to_string_lossy()
        .into_owned()
}

/// `command`'s words when it is a launch line the app built: a program named
/// by absolute path, then its arguments, all in POSIX shell quoting (`'...'`
/// with `'\''` for a quote). None for anything else, which is the reader's
/// own command line for their shell. A batch file is run by cmd, which reads
/// `&|<>^%!"` in its arguments again, so one with any of those is refused.
#[cfg(windows)]
pub(crate) fn direct_program(command: &str) -> Option<Vec<String>> {
    let words = posix_words(command)?;
    let program = std::path::Path::new(words.first()?);
    if !program.is_absolute() || !program.is_file() {
        return None;
    }
    // The tests' stand-in CLIs are POSIX scripts, which Windows can't start itself.
    #[cfg(test)]
    {
        // The script itself, or the one beside its `.cmd` (`binpath::runnable_for_tests`).
        let script = program.with_extension("");
        if std::fs::read(&script).is_ok_and(|bytes| bytes.starts_with(b"#!")) {
            let mut argv = vec![crate::binpath::posix_sh()?.to_string_lossy().into_owned(), script.to_string_lossy().into_owned()];
            argv.extend_from_slice(&words[1..]);
            return Some(argv);
        }
    }
    if crate::binpath::is_batch(program) {
        // An npm launcher starts a native `.exe` or `node` on a script: doing
        // that directly keeps cmd (and any fallback shell) from reading the
        // arguments at all.
        if let Some(mut argv) = crate::binpath::npm_launcher_target(program) {
            argv.extend_from_slice(&words[1..]);
            return Some(argv);
        }
        if words[1..].iter().any(|word| word.contains(['&', '|', '<', '>', '^', '%', '!', '"', '\n', '\r'])) {
            return None;
        }
    }
    Some(words)
}

/// Single-quote a word for POSIX shells (`sh`, `bash`, `zsh`, `dash`, `ksh`).
/// Do NOT pass POSIX-quoted strings directly to `fish -c` (in `fish`, `\`
/// escapes `'` inside single quotes); use [`fish_quote`] or pass direct argv.
pub(crate) fn posix_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// Single-quote a word for `fish`, escaping both `\` and `'` inside `'...'`
/// so `\'` sequences can never break out of single quotes.
pub(crate) fn fish_quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('\'');
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            _ => out.push(ch),
        }
    }
    out.push('\'');
    out
}

/// True when `shell` refers to the `fish` shell (by executable file name).
pub(crate) fn is_fish_shell(shell: &str) -> bool {
    std::path::Path::new(shell)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name == "fish" || name.eq_ignore_ascii_case("fish.exe"))
}

/// Build the argv passed to a Unix shell `sh` when launching an optional
/// POSIX-quoted `command` in `cwd`.
///
/// - For structured commands (`posix_words` succeeds):
///   - Applies untrusted Claude Code launch hardening (`--setting-sources user`).
///   - For `fish`: re-quotes every argument with [`fish_quote`] so `\'` can never
///     break out of single quotes.
///   - For POSIX shells (`sh`, `bash`, `zsh`, `dash`, `ksh`): passes the exact
///     argv via `-l -c 'exec "$@"' _ <argv...>` so the shell never re-parses
///     untrusted argument text.
/// - For complex shell scripts (`posix_words` returns `None`):
///   - For `fish`: runs `exec /bin/sh -c <fish_quote(c)>` so POSIX script syntax
///     and quotes are never misinterpreted by `fish`.
///   - For POSIX shells: runs `-l -c "exec {c}"`.
#[cfg(unix)]
fn unix_shell_args(sh: &str, command: Option<&str>, cwd: &str) -> Vec<String> {
    let known_shell = sh.ends_with("zsh") || sh.ends_with("bash") || sh.ends_with("fish") || (sh.ends_with("sh") && !sh.ends_with("pwsh"));
    match command {
        Some(c) if known_shell => {
            if let Some(mut argv) = posix_words(c).filter(|w| !w.is_empty()) {
                crate::harness::claude::pty::harden_untrusted_launch_argv(&mut argv, cwd);
                if is_fish_shell(sh) {
                    let quoted: Vec<String> = argv.iter().map(|w| fish_quote(w)).collect();
                    vec!["-l".into(), "-c".into(), format!("exec {}", quoted.join(" "))]
                } else {
                    let mut args = Vec::with_capacity(argv.len() + 4);
                    args.push("-l".into());
                    args.push("-c".into());
                    args.push("exec \"$@\"".into());
                    args.push("_".into());
                    args.extend(argv);
                    args
                }
            } else if is_fish_shell(sh) {
                vec!["-l".into(), "-c".into(), format!("exec /bin/sh -c {}", fish_quote(c))]
            } else {
                vec!["-l".into(), "-c".into(), format!("exec {c}")]
            }
        }
        Some(c) => vec!["-c".into(), c.into()],
        None if known_shell => vec!["-l".into()],
        None => Vec::new(),
    }
}

/// Split `command` into words as a POSIX shell would, for quoting only:
/// `'...'`, `"..."` with `\` escapes, and `\` outside quotes. None when it
/// uses anything a shell would expand or run (`$`, `` ` ``, `;`, `|`, `&`,
/// `<`, `>`, `(`, `)`, `*`, `?`, `~` at a word's start) outside single quotes,
/// or a quote is left open.
pub(crate) fn posix_words(command: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut started = false;
    let mut chars = command.chars();
    while let Some(c) = chars.next() {
        match c {
            ' ' | '\t' => {
                if started {
                    words.push(std::mem::take(&mut word));
                    started = false;
                }
            }
            '\'' => {
                started = true;
                loop {
                    match chars.next()? {
                        '\'' => break,
                        c => word.push(c),
                    }
                }
            }
            '"' => {
                started = true;
                loop {
                    match chars.next()? {
                        '"' => break,
                        '\\' => match chars.next()? {
                            c @ ('"' | '\\' | '$' | '`') => word.push(c),
                            c => {
                                word.push('\\');
                                word.push(c);
                            }
                        },
                        '$' | '`' => return None,
                        c => word.push(c),
                    }
                }
            }
            '\\' => {
                started = true;
                word.push(chars.next()?);
            }
            '$' | '`' | ';' | '|' | '&' | '<' | '>' | '(' | ')' | '*' | '?' | '\n' | '\r' => return None,
            '~' if !started => return None,
            c => {
                started = true;
                word.push(c);
            }
        }
    }
    if started {
        words.push(word);
    }
    Some(words)
}

#[cfg(all(test, windows))]
mod direct_program_tests {
    use super::{direct_program, posix_words};

    #[test]
    fn a_launch_line_splits_into_the_words_a_posix_shell_would_pass() {
        let line = r#"'C:\Program Files\cli.exe' --settings '{"a":"it'\''s"}' -m "x y" plain\ word"#;
        assert_eq!(posix_words(line).unwrap(), [r"C:\Program Files\cli.exe", "--settings", r#"{"a":"it's"}"#, "-m", "x y", "plain word"]);
        assert_eq!(posix_words("'' a").unwrap(), ["", "a"]);
    }

    #[test]
    fn anything_a_shell_would_expand_or_run_is_left_to_the_shell() {
        for line in ["echo $HOME", "a; b", "a | b", "a && b", "a > out", "ls *.rs", "~/bin/x", "'open", "\"$(id)\"", "a `id`"] {
            assert!(posix_words(line).is_none(), "{line}");
        }
    }

    #[test]
    fn only_an_existing_program_by_absolute_path_is_started_itself() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("cli.exe");
        std::fs::write(&exe, b"").unwrap();
        let line = format!("'{}' --flag 'a b'", exe.display());
        assert_eq!(direct_program(&line).unwrap(), [exe.to_string_lossy().as_ref(), "--flag", "a b"]);
        assert!(direct_program("cli.exe --flag").is_none());
        assert!(direct_program(&format!("'{}' --flag", dir.path().join("missing.exe").display())).is_none());
        let batch = dir.path().join("cli.cmd");
        std::fs::write(&batch, b"").unwrap();
        assert!(direct_program(&format!("'{}' -m model", batch.display())).is_some());
        assert!(direct_program(&format!("'{}' '{{\"a\":1}}'", batch.display())).is_none());
    }

    #[test]
    fn an_npm_launcher_starts_its_script_so_cmd_never_reads_the_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("node_modules").join("cli").join("bin.js");
        std::fs::create_dir_all(script.parent().unwrap()).unwrap();
        std::fs::write(&script, b"").unwrap();
        let node = dir.path().join("node.exe");
        std::fs::write(&node, b"").unwrap();
        let launcher = dir.path().join("cli.cmd");
        std::fs::write(&launcher, "@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\cli\\bin.js\" %*\r\n").unwrap();
        let argv = direct_program(&format!("'{}' -c 'a=\"b & 100%\"'", launcher.display())).unwrap();
        assert_eq!(argv, [node.to_string_lossy().as_ref(), script.to_string_lossy().as_ref(), "-c", "a=\"b & 100%\""]);
        // A batch file that names something else is not taken for one.
        std::fs::write(&launcher, "@\"%dp0%\\node_modules\\cli\\bin.js\" other %*\r\n").unwrap();
        assert!(direct_program(&format!("'{}' '\"x\"'", launcher.display())).is_none());
    }

    #[test]
    fn an_npm_launcher_starts_its_native_exe_directly_with_multiline_prompts() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("node_modules").join("@anthropic-ai").join("claude-code").join("bin").join("claude.exe");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"").unwrap();
        let launcher = dir.path().join("claude.cmd");
        std::fs::write(
            &launcher,
            "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\"   %*\r\n",
        )
        .unwrap();
        let prompt = (1..=120)
            .map(|n| format!("Line {n}: owner's \"quoted\" rule & <role> | `C:\\Users\\bot\\ROLE.md` %PATH%!"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(prompt.len() > 8192, "exercise prompts past MSYS2 bash's 8 KB arg limit");
        let line = format!("{} --append-system-prompt {}", super::posix_quote(&launcher.to_string_lossy()), super::posix_quote(&prompt));
        let argv = direct_program(&line).expect("native .exe npm shim must bypass cmd and bash");
        assert_eq!(argv, [exe.to_string_lossy().as_ref(), "--append-system-prompt", prompt.as_str()]);
    }
}

/// The arguments that make Windows shell `shell` run `command` and exit.
#[cfg(windows)]
pub(crate) fn windows_command_args(shell: &str, command: &str) -> Vec<String> {
    let name = std::path::Path::new(shell).file_stem().map(|stem| stem.to_string_lossy().to_lowercase()).unwrap_or_default();
    match name.as_str() {
        "cmd" => vec!["/D".into(), "/C".into(), command.into()],
        "bash" | "sh" | "zsh" => vec!["-l".into(), "-c".into(), command.into()],
        _ => vec!["-NoLogo".into(), "-Command".into(), command.into()],
    }
}

/// User-facing guidance when the OS refuses a new PTY device (for example
/// macOS `kern.tty.ptmx_max` / `ENXIO` or `EMFILE`/`ENFILE`).
const PTY_EXHAUSTED_HINT: &str = "Your system cannot allocate any more terminal (PTY) devices. Close unused terminals or agent tabs in TerminalX or another app, then try again.";

/// User-facing guidance when spawning a shell hits the OS process or FD ceiling.
const PROCESS_EXHAUSTED_HINT: &str = "Your system cannot start another terminal process (process or open-file limit reached). Close unused terminals or processes, then try again.";

#[cfg(unix)]
fn contains_os_error_code(text: &str, code: i32) -> bool {
    let needle = format!("os error {code}");
    let bytes = text.as_bytes();
    let mut start = 0;
    while let Some(offset) = text[start..].find(&needle) {
        let end = start + offset + needle.len();
        let next_is_digit = bytes.get(end).is_some_and(u8::is_ascii_digit);
        if !next_is_digit {
            return true;
        }
        start += offset + needle.len();
    }
    false
}

fn matches_resource_exhaustion(
    error: &anyhow::Error,
    #[cfg_attr(not(unix), allow(unused_variables))] unix_errnos: &[i32],
    phrases: &[&str],
) -> bool {
    #[cfg(unix)]
    if error.chain().filter_map(|cause| cause.downcast_ref::<std::io::Error>()).any(|io| {
        io.raw_os_error().is_some_and(|code| unix_errnos.contains(&code))
    }) {
        return true;
    }
    let text = format!("{error:#}").to_ascii_lowercase();
    let by_phrase = phrases.iter().any(|phrase| text.contains(phrase));
    #[cfg(unix)]
    let by_code = unix_errnos.iter().any(|&code| contains_os_error_code(&text, code));
    #[cfg(not(unix))]
    let by_code = false;
    by_phrase || by_code
}

fn is_pty_resource_exhaustion(error: &anyhow::Error) -> bool {
    #[cfg(unix)]
    const UNIX_ERRNOS: &[i32] = &[
        libc::ENXIO,
        libc::EMFILE,
        libc::ENFILE,
        libc::ENOMEM,
        libc::EAGAIN,
        libc::EBUSY,
        libc::ENOSPC,
    ];
    #[cfg(not(unix))]
    const UNIX_ERRNOS: &[i32] = &[];
    matches_resource_exhaustion(
        error,
        UNIX_ERRNOS,
        &[
            "device not configured",
            "no such device or address",
            "too many open files",
            "cannot allocate memory",
            "no space left on device",
            "out of pty",
        ],
    )
}

fn is_process_resource_exhaustion(error: &anyhow::Error) -> bool {
    #[cfg(unix)]
    const UNIX_ERRNOS: &[i32] = &[libc::EAGAIN, libc::EMFILE, libc::ENFILE, libc::ENOMEM];
    #[cfg(not(unix))]
    const UNIX_ERRNOS: &[i32] = &[];
    matches_resource_exhaustion(
        error,
        UNIX_ERRNOS,
        &[
            "resource temporarily unavailable",
            "too many open files",
            "cannot allocate memory",
            "no more processes",
        ],
    )
}

fn describe_pty_io_error(label: &str, error: anyhow::Error) -> anyhow::Error {
    if is_pty_resource_exhaustion(&error) {
        anyhow!("{PTY_EXHAUSTED_HINT} ({label}: {error})")
    } else {
        anyhow!("{label}: {error}")
    }
}

fn describe_openpty_error(error: anyhow::Error) -> anyhow::Error {
    describe_pty_io_error("openpty", error)
}

fn describe_spawn_error(error: anyhow::Error) -> anyhow::Error {
    if is_process_resource_exhaustion(&error) {
        anyhow!("{PROCESS_EXHAUSTED_HINT} (spawn shell: {error})")
    } else {
        anyhow!("spawn shell: {error}")
    }
}

#[cfg(unix)]
pub(crate) fn shell() -> String {
    std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| {
        if cfg!(target_os = "macos") {
            "/bin/zsh".into()
        } else if cfg!(windows) {
            "powershell.exe".into()
        } else {
            "/bin/bash".into()
        }
    })
}

/// Hold the pane's output back while its view is more than `FLOW_HIGH` behind.
fn wait_for_view(slot: &TapSlot, exited: &AtomicBool) {
    let (views, acked) = &**slot;
    let mut views = views.lock().unwrap();
    let deadline = Instant::now() + FLOW_STALL;
    // A program that has exited cannot be slowed any more: its last output
    // goes out at once, so its exit is not reported ahead of it.
    while views.held() && !exited.load(Ordering::Relaxed) {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            // Only the views that are behind: one window that stopped drawing
            // (hidden, frozen) must not cost the other its flow control.
            for view in views.0.iter_mut().filter(|view| !view.stalled && view.unacked() > FLOW_HIGH) {
                view.stalled = true;
                view.forgiven = view.sent.saturating_sub(view.drawn);
            }
            break;
        }
        views = acked.wait_timeout(views, left).unwrap().0;
    }
}

/// A pane's rows or columns as the screen model takes them: never none.
fn screen_size(n: u16) -> std::num::NonZeroU16 {
    std::num::NonZeroU16::new(n).unwrap_or(std::num::NonZeroU16::MIN)
}

#[cfg(test)]
thread_local! {
    static SCREEN_SET_SIZE_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Only invoke `vt100::Parser::set_size` when the grid dimensions actually changed.
fn set_screen_size(parser: &mut vt100::Parser, size: OutputSize) -> bool {
    let target = (screen_size(size.rows), screen_size(size.cols));
    if parser.screen().size() == target {
        return false;
    }
    #[cfg(test)]
    SCREEN_SET_SIZE_CALLS.with(|count| count.set(count.get() + 1));
    parser.set_size(target.0, target.1);
    true
}

/// Agent panes (`tab:*`) inspect the VT100 screen continuously; plain shell
/// panes skip eager VT100 parsing unless a caller inspects [`Terminals::screen`].
fn eager_screen_tracking(id: &str) -> bool {
    id.starts_with("tab:")
}

#[cfg(test)]
fn append_scrollback(scrollback: &Mutex<VecDeque<u8>>, bytes: &[u8]) {
    push_scrollback_limited(&mut scrollback.lock().unwrap(), bytes, SCROLLBACK_BYTES);
}

pub(crate) fn push_scrollback_limited(scrollback: &mut VecDeque<u8>, bytes: &[u8], limit: usize) -> (usize, usize) {
    let before = scrollback.len();
    let limit = limit.max(1);
    if bytes.len() >= limit {
        scrollback.clear();
        if scrollback.capacity() < limit { scrollback.reserve_exact(limit); }
        scrollback.extend(&bytes[bytes.len() - limit..]);
        return (before, scrollback.len());
    }
    let overflow = scrollback.len().saturating_add(bytes.len()).saturating_sub(limit);
    if overflow > 0 {
        scrollback.drain(..overflow);
    }
    let needed = scrollback.len() + bytes.len();
    if needed > scrollback.capacity() {
        // Keep geometric growth for bursts, but do not round a 10 MiB
        // history up to a permanent 16 MiB allocation.
        let capacity = needed.max(scrollback.capacity().saturating_mul(2)).min(limit);
        scrollback.reserve_exact(capacity - scrollback.len());
    }
    scrollback.extend(bytes);
    (before, scrollback.len())
}

impl Terminals {
    pub(crate) fn attach_secret_handles(&self, store: Arc<crate::enterprise_secrets::ApprovedSecretHandleStore>) {
        *self.secret_handles.lock().unwrap_or_else(|e| e.into_inner()) = store;
    }

    pub(crate) fn secret_handles(&self) -> Arc<crate::enterprise_secrets::ApprovedSecretHandleStore> {
        Arc::clone(&self.secret_handles.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Live panes that received injected 1Password secrets and therefore cannot be
    /// handed over to a replacement runtime without losing their redaction snapshot.
    #[cfg(unix)]
    pub(crate) fn secret_bearing_work(&self) -> Vec<(String, String)> {
        let titles = self.titles.lock().unwrap().clone();
        self.panes
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, pane)| pane.has_secrets && *pane.alive.lock().unwrap())
            .map(|(id, _)| {
                let title = titles.get(id).cloned().unwrap_or_else(|| id.clone());
                (id.clone(), title)
            })
            .collect()
    }

    pub(crate) fn set_startup_monitor(&self, monitor: Arc<crate::startup::Monitor>) {
        *self.startup.lock().unwrap() = Some(monitor);
    }

    fn startup_ticket(&self, id: &str, created: &str, pid: Option<u32>) -> Option<crate::startup::Ticket> {
        self.startup.lock().unwrap().as_ref().and_then(|monitor| match monitor.begin(id, created, pid) {
            Ok(ticket) => Some(ticket),
            Err(error) => { log::warn!("track child startup: {error:#}"); None }
        })
    }
    pub fn new() -> Self {
        Self::default()
    }

    /// Current per-pane scrollback limit in bytes (PRO-192).
    pub fn scrollback_limit_bytes(&self) -> usize {
        self.scrollback_tracker.per_pane_bytes()
    }

    /// Current across-panes scrollback memory cap in bytes (PRO-192).
    pub fn scrollback_total_budget_bytes(&self) -> usize {
        self.scrollback_tracker.total_budget_bytes()
    }

    /// Apply a new per-pane scrollback limit in MB (clamped 1–64 MB) and trim
    /// any live or retained panes exceeding the new cap.
    pub fn set_scrollback_mb(&self, mb: u32) {
        let bytes = (mb.clamp(
            crate::store::settings::MIN_TERMINAL_SCROLLBACK_MB,
            crate::store::settings::MAX_TERMINAL_SCROLLBACK_MB,
        ) as usize)
            * 1024
            * 1024;
        self.scrollback_tracker.per_pane_override.store(bytes, Ordering::Relaxed);
        self.trim_scrollback_to_limits();
    }

    /// Explicitly configure per-pane and total-across-panes byte limits (used by tests).
    #[cfg(test)]
    pub(crate) fn set_scrollback_limits(&self, per_pane_bytes: usize, total_budget_bytes: usize) {
        self.scrollback_tracker
            .total_budget
            .store(total_budget_bytes.max(1), Ordering::Relaxed);
        self.scrollback_tracker
            .per_pane_override
            .store(per_pane_bytes.max(1), Ordering::Relaxed);
        self.trim_scrollback_to_limits();
    }

    fn trim_scrollback_to_limits(&self) {
        let per_pane = self.scrollback_limit_bytes();
        let total_budget = self.scrollback_total_budget_bytes();
        let mut retained = self.retained.lock().unwrap();
        for pane in retained.values_mut() {
            if pane.data.len() > per_pane {
                let drop_bytes = pane.data.len() - per_pane;
                pane.data.drain(..drop_bytes);
            }
        }
        let mut retained_total: usize = retained.values().map(|pane| pane.data.len()).sum();
        if retained_total > total_budget {
            let mut excess = retained_total - total_budget;
            let mut keys: Vec<(String, usize)> = retained.iter().map(|(k, v)| (k.clone(), v.data.len())).collect();
            keys.sort_by_key(|a| std::cmp::Reverse(a.1));
            for (key, _) in keys {
                if excess == 0 {
                    break;
                }
                if let Some(pane) = retained.get_mut(&key) {
                    let take = pane.data.len().min(excess);
                    pane.data.drain(..take);
                    excess -= take;
                    retained_total -= take;
                }
            }
        }
        // Retained histories never append. Reclaim their spare allocations
        // after both per-pane and aggregate trimming, including empty ones.
        for pane in retained.values_mut() { pane.data.shrink_to_fit(); }
        self.scrollback_tracker.set_retained_bytes(retained_total);
        drop(retained);
        self.scrollback_tracker.trim_all_to_per_pane();
    }

    pub fn environment_changed(&self, id: &str) -> Result<Option<crate::store::environment::Status>> {
        let stamp = self.panes.lock().unwrap().get(id).filter(|p| *p.alive.lock().unwrap()).map(|p| p.environment.clone());
        stamp.map(|stamp| stamp.status()).transpose()
    }

    /// `command`, when given, replaces the interactive shell: the login shell
    /// execs it so PATH and rc files still apply, and the pane exits with it.
    /// That exit is the signal a terminal-view tab relies on, so there is no
    /// fallback shell kept alive behind the command.
    ///
    /// `env` is set inside the PTY before the command runs. An agent tab uses
    /// it to tell the CLI — and every hook the CLI spawns, since a hook is a
    /// grandchild of this shell — which tab it belongs to.
    /// App-owned interactive network setup retains its original authority until
    /// this exact process group exits. Ordinary user shells and agents do not.
    pub(crate) fn spawn_network(&self, sink: Arc<dyn EventSink>, id: &str, spec: PaneSpec<'_>) -> Result<()> {
        let ticket = crate::github_process::ticket();
        let lease = ticket.enter()?;
        let (send, receive) = std::sync::mpsc::sync_channel::<StoppingPane>(1);
        std::thread::Builder::new().name("network-setup-admission".into()).spawn(move || {
            let _lease = lease;
            let Ok(owned) = receive.recv() else { return };
            while ticket.valid() && owned.pid().is_some() {
                std::thread::sleep(Duration::from_millis(50));
            }
            if owned.pid().is_some() {
                owned.group.signal(false);
                // Never acknowledge activation while our process is still live.
                while !owned.wait(Duration::from_secs(5)) {}
            }
        })?;
        self.spawn(sink, id, spec)?;
        let group = self.panes.lock().unwrap().get(id).map(|pane| pane.group.clone());
        if let Some(group) = group {
            send.send(StoppingPane { id: id.into(), group }).map_err(|_| anyhow!("Network setup monitor stopped"))?;
        }
        Ok(())
    }

    pub fn spawn(&self, sink: Arc<dyn EventSink>, id: &str, spec: PaneSpec<'_>) -> Result<()> {
        let inferred_session = is_shell_id(id).then(|| shell_session(id)).flatten();
        self.spawn_with_secret_scope(sink, id, spec, inferred_session, None, None)
    }

    /// Spawn a PTY pane while consuming any explicitly requested `secret_handle_id`
    /// plus any unconsumed approved handles bound to `(session_id, tab_id)`.
    /// Secrets are applied directly onto the child `CommandBuilder` environment
    /// (never logged or passed through shell arguments) and automatically scrubbed
    /// from PTY output before scrollback, emulator, or UI emission.
    pub fn spawn_with_secret_scope(
        &self,
        sink: Arc<dyn EventSink>,
        id: &str,
        spec: PaneSpec<'_>,
        session_id: Option<&str>,
        tab_id: Option<&str>,
        secret_handle_id: Option<&str>,
    ) -> Result<()> {
        let mut printed = self.retained.lock().unwrap().get(id).map(|history| history.data.clone()).unwrap_or_default();
        let mut restored_cwd: Option<String> = None;
        if printed.is_empty() && is_shell_id(id) {
            if let Ok(Some(loaded)) = self.load_shell_snapshot(id) {
                printed = loaded.payload.restore_bytes();
                if spec.command.is_none() {
                    if let Some(saved_cwd) = loaded.payload.cwd {
                        if std::path::Path::new(&saved_cwd).is_dir() {
                            restored_cwd = Some(saved_cwd);
                        }
                    }
                }
            }
        }
        let effective_spec = PaneSpec {
            cwd: restored_cwd.as_deref().unwrap_or(spec.cwd),
            cols: spec.cols,
            rows: spec.rows,
            command: spec.command,
            env: spec.env,
        };
        let secret_scope = session_id.map(|s| (s, tab_id, secret_handle_id));
        let result = self.spawn_after(sink, id, effective_spec, printed, None, secret_scope);
        if result.is_ok() { self.retained.lock().unwrap().remove(id); }
        result
    }

    /// Open a pane in the place of one whose program has exited, keeping what
    /// that program printed: a tab whose agent exits goes on as a shell in
    /// the same terminal (#437), and a window that shows it only afterwards
    /// still finds the agent's last words above the prompt.
    pub fn respawn(&self, sink: Arc<dyn EventSink>, id: &str, spec: PaneSpec<'_>) -> Result<()> {
        let printed = self.read_output(id).unwrap_or_default();
        let removed = self.panes.lock().unwrap().remove(id);
        self.scrollback_tracker.unregister_live(id);
        self.local_urls_cache.lock().unwrap().remove(id);
        if let Some(pane) = removed {
            pane.group.terminate();
        }
        let inferred_session = is_shell_id(id).then(|| shell_session(id)).flatten();
        let result = self.spawn_after(sink, id, spec, printed, None, inferred_session.map(|s| (s, None, None)));
        if result.is_ok() && self.retained.lock().unwrap().remove(id).is_some() {
            let remaining: usize = self.retained.lock().unwrap().values().map(|pane| pane.data.len()).sum();
            self.scrollback_tracker.set_retained_bytes(remaining);
        }
        result
    }

    /// A program with literal argv, independent of the user's shell syntax.
    pub(crate) fn spawn_program(&self, sink: Arc<dyn EventSink>, id: &str, spec: PaneSpec<'_>, program: &std::ffi::OsStr, args: &[&std::ffi::OsStr], started: &dyn Fn()) -> Result<()> {
        self.spawn_after(sink, id, spec, Vec::new(), Some(PaneProgram { executable: program, args, started }), None)
    }

    fn spawn_after(
        &self,
        sink: Arc<dyn EventSink>,
        id: &str,
        spec: PaneSpec<'_>,
        printed: Vec<u8>,
        executable: Option<PaneProgram<'_>>,
        secret_scope: Option<(&str, Option<&str>, Option<&str>)>,
    ) -> Result<()> {
        if self.panes.lock().unwrap().contains_key(id) {
            return Ok(());
        }
        // A pane opened now would be left out of the handover under way, and
        // its program would lose its terminal with the runtime (#765).
        if *self.frozen.lock().unwrap() {
            bail!("{}", HANDING_OVER);
        }
        let PaneSpec { cwd, cols, rows, command, env } = spec;
        // A bare shell is still an interactive shell (also used by disposable
        // PTY fixtures). Shell scripts/arguments are work until the pane exits.
        let explicit_command = executable.is_some() || command.is_some_and(|command| {
            let command = command.trim();
            command.chars().any(char::is_whitespace)
                || !matches!(std::path::Path::new(command).file_name().and_then(|name| name.to_str()), Some("sh" | "bash" | "zsh" | "fish" | "dash" | "ksh" | "tcsh" | "csh"))
        });
        let environment = crate::store::environment::launch(cwd)?;
        // Lifecycle hooks must not perform cleanup with missing credentials
        // or endpoints. Check the exact snapshot that this process receives.
        if executable.is_some() {
            environment.require_available().context("Lifecycle script was not started")?;
        }
        let pty = portable_pty::native_pty_system();
        let pair = pty.openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(describe_openpty_error)?;
        let sh = shell();
        let mut cmd = CommandBuilder::new(executable.map_or(std::ffi::OsStr::new(&sh), |program| program.executable));
        if let Some(program) = executable {
            for arg in program.args { cmd.arg(arg); }
            // A lifecycle hook is not a provider/CLI call on behalf of an agent.
            for (name, _) in std::env::vars_os() {
                if name.to_string_lossy().starts_with("RACCOON_") { cmd.env_remove(name); }
            }
            cmd.env_remove("TERMINALX_SESSION_ID");
        } else {
            #[cfg(unix)]
            for arg in unix_shell_args(&sh, command, cwd) {
                cmd.arg(arg);
            }
            #[cfg(windows)]
            {
                let known_shell = sh.ends_with("zsh") || sh.ends_with("bash") || sh.ends_with("fish") || (sh.ends_with("sh") && !sh.ends_with("pwsh"));
                match command {
                    Some(c) if known_shell => {
                        if let Some(mut argv) = posix_words(c).filter(|w| !w.is_empty()) {
                            crate::harness::claude::pty::harden_untrusted_launch_argv(&mut argv, cwd);
                            if is_fish_shell(&sh) {
                                let quoted: Vec<String> = argv.iter().map(|w| fish_quote(w)).collect();
                                cmd.arg("-l");
                                cmd.arg("-c");
                                cmd.arg(format!("exec {}", quoted.join(" ")));
                            } else {
                                cmd.arg("-l");
                                cmd.arg("-c");
                                cmd.arg("exec \"$@\"");
                                cmd.arg("_");
                                for arg in argv { cmd.arg(arg); }
                            }
                        } else if is_fish_shell(&sh) {
                            cmd.arg("-l");
                            cmd.arg("-c");
                            cmd.arg(format!("exec /bin/sh -c {}", fish_quote(c)));
                        } else {
                            cmd.arg("-l");
                            cmd.arg("-c");
                            cmd.arg(format!("exec {c}"));
                        }
                    }
                    Some(c) => match direct_program(c) {
                        Some(mut argv) => {
                            crate::harness::claude::pty::harden_untrusted_launch_argv(&mut argv, cwd);
                            cmd = CommandBuilder::from_argv(argv.into_iter().map(std::ffi::OsString::from).collect());
                        }
                        None => for arg in windows_command_args(&sh, c) { cmd.arg(arg); },
                    },
                    None if known_shell => {
                        cmd.arg("-l");
                    }
                    None => {}
                }
            }
        }
        cmd.cwd(cwd);
        let (session_env, uninherited) = session_environment(&environment.values);
        for (name, value) in &session_env {
            cmd.env(name, value);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "Raccoon");
        cmd.env("RACCOON", "1");
        for name in uninherited {
            cmd.env_remove(name);
        }
        for (k, v) in env {
            #[cfg(windows)]
            if v == REMOVE_FROM_ENV {
                cmd.env_remove(k);
                continue;
            }
            cmd.env(k, v);
        }
        // A launcher cmd reads itself finds its programs as `binpath::command_for` says.
        #[cfg(windows)]
        if command.and_then(posix_words).and_then(|words| words.into_iter().next()).is_some_and(|program| crate::binpath::is_batch(std::path::Path::new(&program))) {
            cmd.env(crate::binpath::PROGRAMS_FROM_PATH_ONLY, "1");
        }
        let secret_store = self.secret_handles();
        let pane_secrets: Arc<Vec<crate::enterprise_secrets::RedactedSecret>> =
            if let Some((session_id, tab_id, explicit_handle_id)) = secret_scope {
                let now_ms = crate::enterprise_secrets::current_unix_ms();
                let explicit: Vec<String> = explicit_handle_id.into_iter().map(String::from).collect();
                let (_applied, mut snapshot) = secret_store
                    .apply_bound_handles_with(
                        session_id,
                        tab_id,
                        &explicit,
                        |k, v| cmd.env(k, v),
                        now_ms,
                    )
                    .map_err(|err| anyhow!("{err}"))?;
                snapshot.extend(secret_store.redaction_snapshot_for_tab(session_id, tab_id, now_ms));
                Arc::new(snapshot)
            } else {
                Arc::new(Vec::new())
            };
        let created = crate::store::index::now();
        let startup = self.startup_ticket(id, &created, None);
        // On a system that lacks what a supervisor needs, a launch is made
        // as before the supervisor, and the reader is told once (#467).
        #[cfg(target_os = "linux")]
        let (waiter, pid, owned, _opening) = match self.supervise(id, pair.master.as_ref(), &cmd) {
            Ok((waiter, pid, owned, opening)) => (waiter, pid, Some(owned), Some(opening)),
            Err(error) if error.is::<Unsupervised>() => {
                let child = pair.slave.spawn_command(cmd).map_err(|e| {
                    if let Some(startup) = &startup { startup.exited(None); }
                    describe_spawn_error(e)
                })?;
                let pid = child.process_id();
                (Waiter::Spawned(child), pid, None, None)
            }
            Err(error) => {
                if let Some(startup) = &startup { startup.exited(None); }
                return Err(error);
            }
        };
        #[cfg(not(target_os = "linux"))]
        let child = pair.slave.spawn_command(cmd).map_err(|e| {
            if let Some(startup) = &startup { startup.exited(None); }
            describe_spawn_error(e)
        })?;
        // Report actual execution even if setting up the reader or writer
        // subsequently fails. Lifecycle callers must not repeat its effects.
        if let Some(program) = executable { (program.started)(); }
        drop(pair.slave);
        #[cfg(not(target_os = "linux"))]
        let pid = child.process_id();
        if let Some(startup) = &startup { startup.spawned(pid); }
        let mut screen = vt100::Parser::new(screen_size(rows), screen_size(cols), 0);
        if eager_screen_tracking(id) {
            screen.process(&printed);
        }
        let limit = self.scrollback_limit_bytes();
        let mut scrollback = VecDeque::with_capacity(printed.len().min(limit).min(64 * 1024));
        push_scrollback_limited(&mut scrollback, &printed, limit);
        self.start_with_secrets(sink, id, Parts {
            reader: pair.master.try_clone_reader().map_err(|e| describe_pty_io_error("pty reader", e))?,
            #[cfg(not(target_os = "linux"))]
            writer: pair.master.take_writer().map_err(|e| describe_pty_io_error("pty writer", e))?,
            #[cfg(target_os = "linux")]
            writer: if owned.is_some() { supervised_writer(pair.master.as_ref())? } else { pair.master.take_writer().map_err(|e| describe_pty_io_error("pty writer", e))? },
            master: pair.master,
            #[cfg(not(target_os = "linux"))]
            waiter: Waiter::Spawned(child),
            #[cfg(target_os = "linux")]
            waiter,
            pid,
            group: pid,
            #[cfg(target_os = "linux")]
            owned,
            explicit_command,
            environment: environment.stamp,
            cwd: cwd.to_string(),
            created,
            scrollback,
            printed: 0,
            screen,
            last_output: None,
        }, pane_secrets)
    }

    /// Start `cmd` in the terminal `master` leads, under a supervisor of its
    /// own, and return once its exec is observed. Ownership the supervisor
    /// could not settle on failure stays listed under `id`, for Stop to end.
    #[cfg(target_os = "linux")]
    fn supervise(&self, id: &str, master: &(dyn MasterPty + Send), cmd: &CommandBuilder) -> Result<(Waiter, Option<u32>, Arc<OwnedGroup>, Opening<'_>)> {
        let fd = master.as_raw_fd().context("a Linux terminal has no descriptor")?;
        // Counted until the caller has listed it: no handover begins
        // meanwhile (#765). Counted first, then checked, as freeze does in
        // the other order, so one of them always sees the other.
        let opening = Opening::new(&self.bootstrapping);
        if *self.frozen.lock().unwrap() { bail!("{}", HANDING_OVER); }
        if let Some(missing) = self.unsupervised.lock().unwrap().clone() { return Err(Unsupervised(missing).into()); }
        let launch = supervised_launch(cmd).context("spawn shell")?;
        let owner = supervisor::Owner::reserve();
        match owner.bootstrap(fd, launch) {
            Ok(shell) => Ok((Waiter::Supervised(owner.clone()), Some(shell), Arc::new(OwnedGroup::supervised(owner, shell)), opening)),
            // Preflight said what this system lacks, before any launch:
            // nothing was started, and none of its launches will be.
            Err(error) => {
                if let Some(missing) = owner.unsupported() {
                    log::warn!("terminals open without a supervisor on this system: {error}");
                    let first = self.unsupervised.lock().unwrap().replace(missing.clone()).is_none();
                    if first { self.notice(format!("Terminals on this system stop when TerminalX quits (missing: {missing}).")); }
                    return Err(Unsupervised(missing).into());
                }
                if owner.pending() {
                    let shell = owner.pid().unwrap_or_default();
                    self.groups.lock().unwrap().push((id.to_string(), Arc::new(OwnedGroup::supervised(owner, shell))));
                }
                Err(describe_spawn_error(error.into()))
            }
        }
    }

    /// Run a pane's reader, emitter and waiter, and list it: one opened here
    /// or one handed over by the runtime this one replaced (#765).
    #[cfg(unix)]
    fn start(&self, sink: Arc<dyn EventSink>, id: &str, parts: Parts) -> Result<()> {
        self.start_with_secrets(sink, id, parts, Arc::new(Vec::new()))
    }

    fn start_with_secrets(
        &self,
        sink: Arc<dyn EventSink>,
        id: &str,
        parts: Parts,
        pane_secrets: Arc<Vec<crate::enterprise_secrets::RedactedSecret>>,
    ) -> Result<()> {
        let Parts { master, reader, writer, mut waiter, pid, group, #[cfg(target_os = "linux")] owned, explicit_command, environment, cwd, created, scrollback, printed, screen, last_output } = parts;
        let startup = self.startup_ticket(id, &created, pid);
        if last_output.is_some() { if let Some(startup) = &startup { startup.ready(); } }
        #[cfg(unix)]
        let reader = Arc::new(Mutex::new(reader));
        #[cfg(not(unix))]
        let mut reader = reader;
        #[cfg(unix)]
        let (readable, room, master_fd, tty) = {
            let room = non_blocking(master.as_ref())?;
            let readable = room.try_clone()?;
            let master_fd = Arc::new(room.try_clone()?);
            let tty = master.tty_name();
            (readable, room, master_fd, tty)
        };
        *self.sink.lock().unwrap() = Some(sink.clone());
        let alive = Arc::new(Mutex::new(true));
        #[cfg(target_os = "linux")]
        let group = owned.unwrap_or_else(|| Arc::new(OwnedGroup::new(group)));
        #[cfg(windows)]
        if let Some(pid) = group { pane_jobs::adopt(pid); }
        #[cfg(not(target_os = "linux"))]
        let group = Arc::new(OwnedGroup::new(group));
        {
            let mut groups = self.groups.lock().unwrap();
            groups.retain(|(_, group)| group.pid().is_some());
            groups.push((id.to_string(), group.clone()));
        }
        let last_output = Arc::new(Mutex::new(last_output));
        let scrollback = Arc::new(Mutex::new(scrollback));
        self.scrollback_tracker.register_live(id, scrollback.clone());
        let scrollback_tracker = self.scrollback_tracker.clone();
        let own = Arc::new(AtomicU64::new(printed));
        let (rows, cols) = screen.screen().size();
        let output_size = Arc::new(Mutex::new(OutputSize { cols: cols.get(), rows: rows.get() }));
        let emulator = if is_shell_id(id) {
            let mut emu = AlacrittyEmulator::with_scrollback(
                cols.get(),
                rows.get(),
                Some(cwd.clone()),
                SHELL_SNAPSHOT_SCROLLBACK_LINES,
            );
            // Replay only the trailing window needed to hydrate the 500-line snapshot grid.
            const INITIAL_EMULATOR_REPLAY_BYTES: usize = 512 * 1024;
            let initial_bytes: Vec<u8> = {
                let sb = scrollback.lock().unwrap();
                let skip = sb.len().saturating_sub(INITIAL_EMULATOR_REPLAY_BYTES);
                let mut buf = Vec::with_capacity(sb.len() - skip);
                copy_deque_range(&sb, skip, sb.len(), &mut buf);
                buf
            };
            if !initial_bytes.is_empty() {
                emu.feed(tail_bytes_aligned(&initial_bytes, INITIAL_EMULATOR_REPLAY_BYTES));
            }
            Some(Arc::new(Mutex::new(emu)))
        } else {
            None
        };
        let screen = Arc::new(Mutex::new(screen));
        let screen_active = Arc::new(AtomicBool::new(eager_screen_tracking(id)));
        let hold = Arc::new(Hold::default());
        let output = Arc::new(OutputQueue::default());
        let tap = self.tap_slot(id);
        let exited = Arc::new(AtomicBool::new(false));
        // Dropped by the emitter when it has sent the last of the output.
        let (emitting, emitted_all) = std::sync::mpsc::channel::<()>();
        let input = Arc::new(Mutex::new(Input {
            writer,
            #[cfg(unix)]
            room,
            stalled: false,
        }));

        {
            let sink = sink.clone();
            let id = id.to_string();
            let alive = alive.clone();
            let last_output = last_output.clone();
            let scrollback = scrollback.clone();
            let own = own.clone();
            let screen = screen.clone();
            let screen_active = screen_active.clone();
            let emulator = emulator.clone();
            let emitted = self.emitted.clone();
            let scrollback_tracker = scrollback_tracker.clone();
            let tap = tap.clone();
            let exited = exited.clone();
            #[cfg(unix)]
            let reading = hold.clone();
            let drawing = hold.clone();
            let sizes = output_size.clone();
            let latest_size = output_size.clone();
            let chunks = output.clone();
            let gathered = output.clone();
            #[cfg(unix)]
            let reader = reader.clone();
            #[cfg(windows)]
            let answering = input.clone();
            // Reading blocks until the program writes again, so it gets a
            // thread of its own: the emitter below must be able to send what
            // it gathered when the window closes even if the program has
            // gone quiet (a prompt waiting for input), not on its next write.
            let read_end = chunks.close_on_drop();
            std::thread::Builder::new().name(format!("pty-read-{id}")).spawn(move || {
                let _read_end = read_end;
                let mut buf = vec![0u8; READ_BYTES];
                loop {
                    if !chunks.wait_read_room() { break; }
                    // Read only while the pane is not being handed over, and
                    // count what is read under the same lock: a handover then
                    // finds every byte either on its way to the scrollback or
                    // still in the terminal for the next owner (#765). The
                    // master is non-blocking, so this never waits in the read.
                    #[cfg(unix)]
                    let (read, size) = {
                        let mut reader = reader.lock().unwrap();
                        let Some(mut held) = reading.try_running() else {
                            drop(reader);
                            drop(reading.thawed());
                            continue;
                        };
                        if !chunks.has_read_room() { continue; }
                        let size = sizes.lock().unwrap();
                        let read = reader.read(&mut buf);
                        if let Ok(n) = read {
                            if n > 0 {
                                if !chunks.send((buf[..n].to_vec(), *size)) { break; }
                                held.read += 1;
                            }
                        }
                        (read, *size)
                    };
                    #[cfg(not(unix))]
                    let (read, size) = (reader.read(&mut buf), *sizes.lock().unwrap());
                    match read {
                        Ok(0) => break,
                        Ok(n) => {
                            #[cfg(windows)]
                            let n = cursor_report::answer(&mut buf, n, &answering);
                            #[cfg(not(unix))]
                            if n > 0 && !chunks.send((buf[..n].to_vec(), size)) {
                                break;
                            }
                            #[cfg(unix)]
                            let _ = (n, size);
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                        // The master is non-blocking for its writers' sake.
                        #[cfg(unix)]
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            if ready(&readable, libc::POLLIN, None).is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                chunks.close();
            })?;
            let emit_end = gathered.close_on_drop();
            let emit_secret_store = self.secret_handles();
            let emit_pane_secrets = Arc::clone(&pane_secrets);
            let initial_size = *output_size.lock().unwrap();
            std::thread::Builder::new().name(format!("pty-emit-{id}")).spawn(move || {
                let _emit_end = emit_end;
                let mut stream_scrubber =
                    crate::enterprise_secrets::StreamingSecretScrubber::from_slice(&emit_pane_secrets);
                let flush_raw = |acc: &mut Vec<u8>, size: OutputSize| {
                    type TapDelivery = (String, Arc<Mutex<GuardedTap>>);
                    let (track_screen, deliveries): (bool, Vec<TapDelivery>) = {
                        // Held across scrollback update and view snapshotting, so a view
                        // attaching now gets these bytes exactly once: in the scrollback
                        // it is handed, or from its tap. Dropped before VT100 processing
                        // and before invoking synchronous tap callbacks so ack/attach/detach
                        // are never blocked on rendering or IPC delivery.
                        let mut views = tap.0.lock().unwrap();
                        let track_screen = {
                            let mut sb = scrollback.lock().unwrap();
                            scrollback_tracker.append_live(&mut sb, acc);
                            own.fetch_add(acc.len() as u64, Ordering::Relaxed);
                            screen_active.load(Ordering::Acquire)
                        };
                        let deliveries = views
                            .0
                            .iter_mut()
                            .map(|view| {
                                view.sent += acc.len() as u64;
                                (view.token.clone(), view.tap.clone())
                            })
                            .collect();
                        (track_screen, deliveries)
                    };
                    if scrollback_tracker.over_capacity_budget() {
                        scrollback_tracker.enforce_live_budget(Some(&id));
                    }
                    if track_screen {
                        let latest = *latest_size.lock().unwrap();
                        let mut screen = screen.lock().unwrap_or_else(|e| e.into_inner());
                        set_screen_size(&mut screen, size);
                        if !acc.is_empty() {
                            screen.process(acc);
                        }
                        set_screen_size(&mut screen, latest);
                    }
                    if let Some(ref emulator) = emulator {
                        let latest = *latest_size.lock().unwrap();
                        let mut emu = emulator.lock().unwrap_or_else(|e| e.into_inner());
                        if emu.cols() != size.cols || emu.rows() != size.rows {
                            emu.resize(size.cols, size.rows);
                        }
                        if !acc.is_empty() {
                            emu.feed(acc);
                        }
                        if emu.cols() != latest.cols || emu.rows() != latest.rows {
                            emu.resize(latest.cols, latest.rows);
                        }
                    }
                    let mut dead = Vec::new();
                    for (token, view_tap) in deliveries {
                        let received = view_tap.lock().unwrap().send_bytes(acc, Some(size));
                        if !received {
                            dead.push(token);
                        }
                    }
                    if !dead.is_empty() {
                        let mut views = tap.0.lock().unwrap();
                        views.0.retain(|view| !dead.contains(&view.token));
                        tap.1.notify_all();
                    }
                    if !acc.is_empty() {
                        emitted.events.fetch_add(1, Ordering::Relaxed);
                        emitted.bytes.fetch_add(acc.len() as u64, Ordering::Relaxed);
                        *last_output.lock().unwrap() = Some(Instant::now());
                    }
                    sink.emit_pty_sized(&id, acc, Some(size));
                    acc.clear();
                };
                let mut acc: Vec<u8> = Vec::with_capacity(MAX_CHUNK);
                let mut open = true;
                let mut flushed: Option<Instant> = None;
                let mut pending = None;
                let mut last_size = initial_size;
                while open {
                    let Some((first, size)) = pending.take().or_else(|| gathered.recv().ok()) else { break };
                    last_size = size;
                    acc.extend_from_slice(&first);
                    let mut got = 1;
                    // Gather a little more if it is arriving fast, so one emit
                    // carries a burst rather than each read costing an eval.
                    // After a quiet spell there is no burst yet to gather: a
                    // key's echo is sent as it is, not 8ms later.
                    let start = Instant::now();
                    let quiet = acc.is_empty() || flushed.is_none_or(|at| at.elapsed() >= COALESCE);
                    while !quiet && acc.len() < MAX_CHUNK {
                        let left = COALESCE.saturating_sub(start.elapsed());
                        if left.is_zero() {
                            break;
                        }
                        match gathered.recv_timeout(left) {
                            Ok((more, next_size)) if next_size == size && !more.is_empty() => {
                                acc.extend_from_slice(&more);
                                got += 1;
                            }
                            Ok(more) => { pending = Some(more); break; }
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
                            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                                open = false;
                                break;
                            }
                        }
                    }
                    if emit_secret_store.has_scrub_targets() {
                        let active = emit_secret_store
                            .snapshot_active_secrets(crate::enterprise_secrets::current_unix_ms());
                        let refs: Vec<&crate::enterprise_secrets::RedactedSecret> =
                            active.iter().collect();
                        stream_scrubber.merge_secrets(&refs);
                    }
                    // An empty batch says a resize completed, and is passed on; one
                    // the scrubber holds back whole is not.
                    let resized = acc.is_empty();
                    if stream_scrubber.is_active() {
                        let safe = stream_scrubber.push_bytes(&acc);
                        zeroize::Zeroize::zeroize(&mut acc);
                        acc = safe;
                    }
                    if resized || !acc.is_empty() {
                        flush_raw(&mut acc, size);
                    }
                    drawing.drew(got);
                    flushed = Some(Instant::now());
                    wait_for_view(&tap, &exited);
                }
                if stream_scrubber.is_active() {
                    let mut tail = stream_scrubber.finish_bytes();
                    if !tail.is_empty() {
                        flush_raw(&mut tail, last_size);
                    }
                }
                *alive.lock().unwrap() = false;
                sink.emit(crate::status::resources::CHANGED_EVENT, &());
                drop(emitting);
            })?;
        }
        {
            let sink = sink.clone();
            let id = id.to_string();
            let tap = tap.clone();
            let group = group.clone();
            let hold = hold.clone();
            #[cfg(windows)]
            let alive = alive.clone();
            std::thread::Builder::new().name(format!("pty-wait-{id}")).spawn(move || {
                let code = waiter.wait(pid, &hold);
                if let Some(startup) = &startup { startup.exited(code.and_then(|code| code.try_into().ok())); }
                let _ = group.pid();
                // Let the emitter go if it is holding the pane for its view, then
                // give it a moment to send the tail, so the exit is not announced
                // ahead of the output. Bounded: a background job the program left
                // behind can keep the terminal open, and the output never ends.
                // Set under the slot's lock: the emitter checks it under that lock
                // before it waits, so it cannot miss this and sleep out the stall.
                {
                    let _held = tap.0.lock().unwrap();
                    exited.store(true, Ordering::Relaxed);
                    tap.1.notify_all();
                }
                let _ = emitted_all.recv_timeout(EXIT_AFTER_OUTPUT);
                // A pseudoconsole keeps its output open until it is closed, so
                // on Windows the end of output never says the program ended.
                #[cfg(windows)]
                {
                    *alive.lock().unwrap() = false;
                    sink.emit(crate::status::resources::CHANGED_EVENT, &());
                }
                sink.emit("pty_exit", &PtyExit { id, code });
                if group.pid().is_some() {
                    reap_group_async(group);
                }
            })?;
        }
        #[cfg(unix)]
        let has_secrets = !pane_secrets.is_empty();
        let instance_id = self.pane_instance_seq.fetch_add(1, Ordering::Relaxed);
        self.local_urls_cache.lock().unwrap().remove(id);
        self.panes.lock().unwrap().insert(id.to_string(), Pane { master, input, pid, explicit_command, #[cfg(unix)] has_secrets, environment, alive, group, last_output, scrollback, instance_id, printed: own, screen, screen_active, emulator, output_size, output, cwd, created, hold,
            #[cfg(unix)] reader, #[cfg(unix)] master_fd, #[cfg(unix)] tty });
        self.keep_slot(id, &tap);
        self.changed();
        Ok(())
    }

    /// The slot a pane's emitter sends through and a view attaches to. There
    /// is one per pane id for as long as the pane exists or a view is
    /// attached, and it is the same one for both: a view that attaches to a
    /// slot the emitter does not hold would be handed the scrollback and then
    /// nothing.
    fn tap_slot(&self, id: &str) -> TapSlot {
        self.taps.lock().unwrap().entry(id.to_string()).or_default().clone()
    }

    /// Make `slot`, which the pane's emitter holds, the one views attach to.
    /// It normally is already. If a view detached and attached again between
    /// the emitter taking the slot and the pane being listed, the map holds
    /// another one: its views move over to the emitter's.
    fn keep_slot(&self, id: &str, slot: &TapSlot) {
        let mut taps = self.taps.lock().unwrap();
        if let Some(other) = taps.get(id).filter(|other| !Arc::ptr_eq(other, slot)).cloned() {
            let moved = std::mem::take(&mut *other.0.lock().unwrap());
            let mut views = slot.0.lock().unwrap();
            for view in moved.0 {
                views.put(view);
            }
        }
        taps.insert(id.to_string(), slot.clone());
    }

    /// Forget the pane's slot once nothing needs it: no pane, and no view.
    fn drop_slot_if_unused(&self, id: &str) {
        let mut taps = self.taps.lock().unwrap();
        let unused = taps.get(id).is_some_and(|slot| slot.0.lock().unwrap().0.is_empty()) && !self.panes.lock().unwrap().contains_key(id);
        if unused {
            taps.remove(id);
        }
    }

    /// Send pane `id`'s output to `tap` from here on, starting with what the
    /// pane has printed so far (its bounded scrollback), with nothing lost or
    /// repeated in between. It replaces an earlier tap `window` had for the
    /// same pane; another window's view of it is left as it is.
    pub fn attach(&self, window: &str, id: &str, token: &str, tap: Tap) {
        self.attach_sized(window, id, token, Box::new(move |bytes, _| bytes.is_empty() || tap(bytes)));
    }

    pub fn attach_sized(&self, window: &str, id: &str, token: &str, tap: SizedTap) {
        self.attach_inner(window, id, token, GuardedTap::new_sized(tap), false);
    }

    /// Like [`Self::attach_sized`], but builds the replay wire frame
    /// (`[cols_le, rows_le, payload...]`) directly from the ring-buffered
    /// scrollback via `as_slices()` into a single pre-sized `Vec<u8>` and moves
    /// it to `tap` without a second copy.
    pub fn attach_sized_framed(&self, window: &str, id: &str, token: &str, tap: FramedTap) {
        self.attach_inner(window, id, token, GuardedTap::new_framed(tap), true);
    }

    fn read_replay_payload(&self, id: &str, framed: bool) -> Option<(Vec<u8>, usize)> {
        let limit = self.scrollback_limit_bytes();
        let scrollback = self.panes.lock().unwrap().get(id).map(|pane| pane.scrollback.clone());
        match scrollback {
            Some(scrollback) => {
                let sb = scrollback.lock().unwrap();
                if sb.is_empty() {
                    return None;
                }
                let start = scrollback_replay_start(&sb, limit);
                let payload_len = sb.len() - start;
                if framed {
                    Some((frame_scrollback_from_deque(&sb, start, None), payload_len))
                } else {
                    let mut out = Vec::with_capacity(payload_len);
                    copy_deque_range(&sb, start, sb.len(), &mut out);
                    Some((out, payload_len))
                }
            }
            None => {
                let retained = self.retained.lock().unwrap();
                let history = retained.get(id)?;
                if history.data.is_empty() {
                    return None;
                }
                let start = slice_replay_start(&history.data, limit);
                let payload = &history.data[start..];
                if framed {
                    let mut frame = Vec::with_capacity(payload.len() + 4);
                    frame.extend_from_slice(&0u16.to_le_bytes());
                    frame.extend_from_slice(&0u16.to_le_bytes());
                    frame.extend_from_slice(payload);
                    Some((frame, payload.len()))
                } else {
                    Some((payload.to_vec(), payload.len()))
                }
            }
        }
    }

    fn attach_inner(&self, window: &str, id: &str, token: &str, guarded: GuardedTap, framed: bool) {
        let guarded = Arc::new(Mutex::new(guarded));
        // Hold the per-view tap lock across slot registration and initial replay
        // delivery so `slot.0` is released before invoking the tap callback, while
        // any concurrent live output waits behind the initial replay in strict FIFO order.
        let mut tap_guard = guarded.lock().unwrap();
        let slot = self.tap_slot(id);
        let replay = {
            let mut views = slot.0.lock().unwrap();
            let replay = self.read_replay_payload(id, framed);
            let sent = replay.as_ref().map_or(0, |(_, payload_len)| *payload_len);
            views.put(Tapped {
                tap: Arc::clone(&guarded),
                window: window.to_string(),
                token: token.to_string(),
                sent: sent as u64,
                drawn: 0,
                forgiven: 0,
                stalled: false,
            });
            slot.1.notify_all();
            replay
        };
        // The pane was closed, or closed and opened again, while this was
        // attaching: the view belongs in the slot that is listed now.
        let mut taps = self.taps.lock().unwrap();
        match taps.get(id).cloned() {
            Some(listed) if Arc::ptr_eq(&listed, &slot) => {}
            Some(listed) => {
                let moved = std::mem::take(&mut *slot.0.lock().unwrap());
                let mut views = listed.0.lock().unwrap();
                for view in moved.0 {
                    views.put(view);
                }
            }
            None => {
                taps.insert(id.to_string(), slot.clone());
            }
        }
        drop(taps);

        if let Some((bytes, _)) = replay {
            let ok = if framed {
                tap_guard.send_owned_frame(bytes)
            } else {
                tap_guard.send_bytes(&bytes, None)
            };
            if !ok {
                drop(tap_guard);
                let current_slot = self.taps.lock().unwrap().get(id).cloned();
                for target in [Some(slot), current_slot].into_iter().flatten() {
                    let mut views = target.0.lock().unwrap();
                    views.0.retain(|view| view.token != token);
                    target.1.notify_all();
                }
                self.drop_slot_if_unused(id);
                return;
            }
        }
        drop(tap_guard);
        // Queue the current size after pending output for a returning,
        // possibly silent view. A direct snapshot could overtake those bytes.
        let _ = self.publish_size(id);
    }

    /// Publish an ordered size snapshot for an attachment, behind any
    /// buffered output. This also works when the program stays silent.
    pub fn publish_size(&self, id: &str) -> Result<()> {
        let panes = self.panes.lock().unwrap();
        let pane = panes.get(id).context("no such terminal")?;
        #[cfg(unix)]
        let _reader = pane.reader.lock().unwrap();
        #[cfg(unix)]
        let mut held = pane.hold.try_running().context("the terminal is being handed over")?;
        if !pane.output.can_resize(0) || !pane.output.send((Vec::new(), *pane.output_size.lock().unwrap())) {
            bail!("Terminal output is catching up. Retry attaching.");
        }
        #[cfg(unix)]
        { held.read += 1; }
        Ok(())
    }

    /// The view attached as `token` has drawn `drawn` bytes of what its tap
    /// was sent since it attached: a running total.
    pub fn ack(&self, id: &str, token: &str, drawn: u64) {
        let Some(slot) = self.taps.lock().unwrap().get(id).cloned() else { return };
        let mut views = slot.0.lock().unwrap();
        let Some(tapped) = views.0.iter_mut().find(|view| view.token == token) else { return };
        tapped.drawn = tapped.drawn.max(drawn.min(tapped.sent));
        // What was written off is owed again only as far as it is still missing.
        tapped.forgiven = tapped.forgiven.min(tapped.sent - tapped.drawn);
        tapped.stalled = false;
        slot.1.notify_all();
    }

    /// Every view `window` had is gone at once: it was loaded afresh, and its
    /// old page's views will never draw or answer again. The panes keep their
    /// slots, so the new page's views attach to the ones being sent through,
    /// and another window's views go on as they were.
    pub fn detach_window(&self, window: &str) {
        let ids: Vec<String> = self.taps.lock().unwrap().keys().cloned().collect();
        for id in ids {
            self.drop_views(&id, |view| view.window == window);
        }
    }

    /// The view attached as `token` is gone: stop sending to it. The pane,
    /// if there is one, keeps its slot for the next view. A view that has
    /// already been replaced detaches nothing.
    pub fn detach(&self, id: &str, token: &str) {
        self.drop_views(id, |view| view.token == token);
    }

    fn drop_views(&self, id: &str, gone: impl Fn(&Tapped) -> bool) {
        let Some(slot) = self.taps.lock().unwrap().get(id).cloned() else { return };
        let empty = {
            let mut views = slot.0.lock().unwrap();
            let before = views.0.len();
            views.0.retain(|view| !gone(view));
            if views.0.len() == before {
                return;
            }
            slot.1.notify_all();
            views.0.is_empty()
        };
        if empty && is_shell_id(id) {
            self.enqueue_shell_snapshot_best_effort(id);
        }
        self.drop_slot_if_unused(id);
    }

    /// Type `data` into the pane. Fails with [`InputStalled`] once the program
    /// has taken none of it for [`INPUT_STALL`], or the write has waited
    /// [`INPUT_DEADLINE`] in all, so no caller waits on a program that has
    /// stopped reading, or barely reads, for longer than that.
    pub fn write(&self, id: &str, data: &[u8]) -> Result<()> {
        let input = self.panes.lock().unwrap().get(id).context("no such terminal")?.input.clone();
        let mut input = input.lock().unwrap();
        input.write(data)
    }

    /// A remote queue may wait behind local input. Acquire its original
    /// authority only after that wait. V2 physical retries retain the original
    /// permit and launch, releasing policy admission during capacity waits.
    pub(crate) fn write_remote(&self, id: &str, data: &[u8], ticket: &crate::data_privacy::Ticket,
        policy: Option<&crate::remote::collab::v2::Permit>, pid: Option<u32>) -> Result<bool> {
        let (input_handle, group) = {
            let panes = self.panes.lock().unwrap();
            let pane = panes.get(id).context("no such terminal")?;
            anyhow::ensure!(pid.is_some() && pane.pid == pid && *pane.alive.lock().unwrap(), "terminal process changed before input");
            (pane.input.clone(), pane.group.clone())
        };
        let mut input = input_handle.lock().unwrap();
        // Decide the legacy/v2 path under admission too: a first v2 install
        // must not race a legacy classification into a long admitted wait.
        let initial_policy = policy.map(|permit| permit.collaboration.enter_admission());
        let Ok(_privacy) = ticket.enter() else { return Ok(false) };
        if policy.is_some_and(|permit| permit.collaboration.runtime_policy.is_v2()) {
            drop(initial_policy);
            let mut delivered = 0;
            let result = input.write_admitted(data, |writer, bytes| {
                let _policy = policy.map(|permit| permit.collaboration.enter_admission());
                if let Some(permit) = policy { permit.check(None)?; }
                // Retain exact launch identity through each physical syscall.
                let panes = self.panes.lock().unwrap();
                let pane = panes.get(id).context("no such terminal")?;
                anyhow::ensure!(pane.pid == pid && Arc::ptr_eq(&pane.input, &input_handle)
                    && Arc::ptr_eq(&pane.group, &group) && *pane.alive.lock().unwrap(),
                    "terminal process changed while input waited");
                match bytes {
                    Some(bytes) => { let count = writer.write(bytes)?; delivered += count; Ok(count) }
                    None => { writer.flush()?; Ok(0) }
                }
            });
            if result.is_err() && delivered > 0 {
                // Never replay an uncertain prefix or redirect its suffix.
                // Remove only this original launch; a replacement is unrelated.
                let mut panes = self.panes.lock().unwrap();
                if panes.get(id).is_some_and(|pane| Arc::ptr_eq(&pane.input, &input_handle) && Arc::ptr_eq(&pane.group, &group)) {
                    panes.remove(id);
                }
                drop(panes);
                group.signal(false);
            }
            return result.map(|()| true);
        }
        // Legacy physical writer and independent privacy barrier are unchanged.
        let _policy = initial_policy;
        if let Some(policy) = policy {
            policy.check(None)?;
            if policy.collaboration.runtime_policy.is_v2() {
                let panes = self.panes.lock().unwrap();
                let pane = panes.get(id).context("no such terminal")?;
                anyhow::ensure!(pane.pid == pid && Arc::ptr_eq(&pane.input, &input_handle) && *pane.alive.lock().unwrap(),
                    "terminal process changed while input waited");
            }
        }
        input.write(data).map(|()| true)
    }

    #[cfg(test)]
    pub(crate) fn with_input_lock_for_test(&self, id: &str, f: impl FnOnce()) {
        let input = self.panes.lock().unwrap().get(id).unwrap().input.clone();
        let _input = input.lock().unwrap();
        f();
    }

    #[cfg(test)]
    pub(crate) fn wrap_input_for_test(&self, id: &str, wrap: impl FnOnce(Box<dyn Write + Send>) -> Box<dyn Write + Send>) {
        let input = self.panes.lock().unwrap().get(id).unwrap().input.clone();
        let mut input = input.lock().unwrap();
        let writer = std::mem::replace(&mut input.writer, Box::new(std::io::sink()));
        input.writer = wrap(writer);
    }

    /// Capture the writer only if it is still the process the caller admitted.
    /// Keeping that writer Arc cannot redirect bytes to a replacement pane.
    pub(crate) fn write_for_process(&self, id: &str, pid: u32, data: &[u8]) -> Result<()> {
        let input = {
            let panes = self.panes.lock().unwrap();
            let pane = panes.get(id).context("no such terminal")?;
            if pane.pid != Some(pid) || !*pane.alive.lock().unwrap() {
                anyhow::bail!("the terminal process changed before input delivery");
            }
            pane.input.clone()
        };
        let mut input = input.lock().unwrap();
        input.write(data)
    }

    /// One nonblocking physical attempt. A caller can hold its tab/mode
    /// guard here without holding it while the PTY waits for input capacity.
    #[cfg(all(test, unix))]
    pub(crate) fn try_write_for_process(&self, id: &str, pid: u32, data: &[u8]) -> Result<usize> {
        self.try_write_for_process_fenced(id, pid, data, || Ok(()))
    }

    /// One nonblocking physical attempt that acquires pane identity, liveness,
    /// and input locks nonblockingly (returning `WouldBlock` on contention so
    /// callers retry outside any delivery fence), then invokes `enter_fence`
    /// immediately before the physical write syscall so leaf write fences
    /// (`WRITE_FENCE_MUTEX`) are never held while waiting on PTY locks.
    pub(crate) fn try_write_for_process_fenced<G>(
        &self,
        id: &str,
        pid: u32,
        data: &[u8],
        enter_fence: impl FnOnce() -> Result<G>,
    ) -> Result<usize> {
        // Keep pane identity stable through this nonblocking syscall without
        // blocking any caller's write fence on contended PTY locks.
        let panes = match self.panes.try_lock() {
            Ok(panes) => panes,
            Err(std::sync::TryLockError::WouldBlock) => {
                return Err(std::io::Error::from(std::io::ErrorKind::WouldBlock).into());
            }
            Err(std::sync::TryLockError::Poisoned(_)) => anyhow::bail!("terminal panes lock poisoned"),
        };
        let pane = panes.get(id).context("no such terminal")?;
        let alive = match pane.alive.try_lock() {
            Ok(alive) => *alive,
            Err(std::sync::TryLockError::WouldBlock) => {
                return Err(std::io::Error::from(std::io::ErrorKind::WouldBlock).into());
            }
            Err(std::sync::TryLockError::Poisoned(_)) => anyhow::bail!("terminal liveness lock poisoned"),
        };
        anyhow::ensure!(pane.pid == Some(pid) && alive, "terminal process changed before input");
        let mut input = match pane.input.try_lock() {
            Ok(input) => input,
            Err(std::sync::TryLockError::WouldBlock) => {
                return Err(std::io::Error::from(std::io::ErrorKind::WouldBlock).into());
            }
            Err(std::sync::TryLockError::Poisoned(_)) => anyhow::bail!("terminal input lock poisoned"),
        };
        let _fence = enter_fence()?;
        if data.is_empty() { input.writer.flush()?; return Ok(0); }
        let count = input.writer.write(data)?;
        if count > 0 { input.stalled = false; }
        Ok(count)
    }

    /// How many bytes written into the pane its program has yet to read.
    /// `None` where that cannot be asked: no such pane, a pane whose program
    /// has gone, or a platform whose PTY keeps no such count.
    ///
    /// Bytes written into a pane sit in the terminal's input queue until the
    /// program reads them, so zero means the program has taken everything —
    /// which a caller typing at a TUI needs to know before its next keystroke.
    pub fn unread_input(&self, id: &str) -> Option<usize> {
        #[cfg(unix)]
        {
            use std::os::unix::{fs::OpenOptionsExt, io::AsRawFd};
            let tty = self.panes.lock().unwrap().get(id)?.master.tty_name()?;
            // The count is the program's side's. Opened without becoming this
            // process's terminal, and never read from.
            let side = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK).open(tty).ok()?;
            let mut unread: libc::c_int = 0;
            // SAFETY: FIONREAD writes one int through the pointer, which outlives the call.
            let asked = unsafe { libc::ioctl(side.as_raw_fd(), libc::FIONREAD, &mut unread) };
            (asked == 0).then_some(unread.max(0) as usize)
        }
        #[cfg(not(unix))]
        {
            let _ = id;
            None
        }
    }

    /// Desktop input may wait, up to [`INPUT_STALL`], for room in a full PTY.
    /// Resolve the writer before dispatching so queued work cannot write to a
    /// replacement process.
    pub async fn write_async(&self, id: &str, data: Vec<u8>) -> Result<()> {
        let input = self.panes.lock().unwrap().get(id).context("no such terminal")?.input.clone();
        tokio::task::spawn_blocking(move || input.lock().unwrap().write(&data)).await?
    }

    /// Observe this launch's entire owned group after its pane/leader retires.
    #[cfg(unix)]
    pub(crate) fn group_handle(&self, id: &str) -> Option<StoppingPane> {
        let group = self.panes.lock().unwrap().get(id)?.group.clone();
        Some(StoppingPane { id: id.into(), group })
    }

    pub fn pid(&self, id: &str) -> Option<u32> {
        self.panes.lock().unwrap().get(id)?.pid
    }

    /// Return whether a live or retained pane exists for `id` without copying its scrollback.
    pub fn has_output(&self, id: &str) -> bool {
        self.panes.lock().unwrap().contains_key(id) || self.retained.lock().unwrap().contains_key(id)
    }

    pub fn read_output(&self, id: &str) -> Option<Vec<u8>> {
        let scrollback = self.panes.lock().unwrap().get(id).map(|pane| pane.scrollback.clone());
        match scrollback {
            Some(scrollback) => {
                let sb = scrollback.lock().unwrap();
                let mut out = Vec::with_capacity(sb.len());
                copy_deque_range(&sb, 0, sb.len(), &mut out);
                Some(out)
            }
            None => self.retained.lock().unwrap().get(id).map(|history| history.data.clone()),
        }
    }

    /// Render the pane's vt100 scrollback and live screen as plain text lines
    /// (up to `max_lines`, newest at the end) for attaching terminal output
    /// from the `@` menu (PRO-213).
    pub fn dump_scrollback(&self, id: &str, max_lines: usize) -> Result<String> {
        let budget = scrollback_dump_byte_budget(max_lines);
        let raw = {
            let scrollback = self.panes.lock().unwrap().get(id).map(|pane| pane.scrollback.clone());
            match scrollback {
                Some(scrollback) => {
                    let sb = scrollback.lock().unwrap();
                    let skip = sb.len().saturating_sub(budget);
                    let mut buf = Vec::with_capacity(sb.len() - skip);
                    copy_deque_range(&sb, skip, sb.len(), &mut buf);
                    if skip > 0 {
                        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                            if pos + 1 < buf.len() {
                                buf.drain(..=pos);
                            }
                        }
                    }
                    Some(buf)
                }
                None => self.retained.lock().unwrap().get(id).map(|history| {
                    tail_bytes_aligned(&history.data, budget).to_vec()
                }),
            }
        }
        .ok_or_else(|| anyhow!("no such terminal"))?;
        if raw.is_empty() {
            return Ok(String::new());
        }
        let (cols, rows) = self.size(id).unwrap_or((120, 40));
        Ok(render_scrollback_lines(&raw, rows, cols, max_lines))
    }

    /// What the pane's own program printed, as far as the scrollback still
    /// holds it: not what an earlier program in the same pane left there.
    /// Still there once the program has exited, until the pane is replaced.
    pub fn program_output(&self, id: &str) -> Option<Vec<u8>> {
        let (scrollback, printed) = self.panes.lock().unwrap().get(id).map(|pane| (pane.scrollback.clone(), pane.printed.clone()))?;
        let scrollback = scrollback.lock().unwrap();
        // Counted under this lock (`append_own_output`), so the two agree.
        let own = usize::try_from(printed.load(Ordering::Relaxed)).unwrap_or(usize::MAX).min(scrollback.len());
        let mut out = Vec::with_capacity(own);
        copy_deque_range(&scrollback, scrollback.len() - own, scrollback.len(), &mut out);
        Some(out)
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        #[cfg(unix)]
        {
            let handles = {
                let panes = self.panes.lock().unwrap();
                let pane = panes.get(id).context("no such terminal")?;
                ResizeHandles::from_pane(pane)
            };
            let mut reader = handles.reader.lock().unwrap();
            resize_with_reader(&handles, reader.as_mut(), OutputSize { cols, rows })
        }
        #[cfg(not(unix))]
        {
            let panes = self.panes.lock().unwrap();
            let pane = panes.get(id).context("no such terminal")?;
            if !pane.output.can_resize(0) { bail!("Terminal output is catching up. Retry resizing."); }
            let mut size = pane.output_size.lock().unwrap();
            let next = OutputSize { cols, rows };
            pane.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(|e| anyhow!("resize: {e}"))?;
            *size = next;
            set_screen_size(&mut pane.screen.lock().unwrap_or_else(|e| e.into_inner()), next);
            if let Some(ref emulator) = pane.emulator {
                emulator.lock().unwrap_or_else(|e| e.into_inner()).resize(next.cols, next.rows);
            }
            pane.output.send((Vec::new(), *size));
            Ok(())
        }
    }

    /// Read the screen pane `id`'s program has drawn, as it stands now.
    /// `None` when there is no such pane.
    pub fn screen<R>(&self, id: &str, read: impl FnOnce(&vt100::Screen) -> R) -> Option<R> {
        let (screen, screen_active, scrollback, output_size) = {
            let panes = self.panes.lock().unwrap();
            let pane = panes.get(id)?;
            (pane.screen.clone(), pane.screen_active.clone(), pane.scrollback.clone(), pane.output_size.clone())
        };
        let mut parser = screen.lock().unwrap_or_else(|e| e.into_inner());
        if !screen_active.load(Ordering::Acquire) {
            /// Cap initial VT100 replay to the trailing 256 KiB of scrollback:
            /// visible terminal prompts/viewports never need megabytes of ancient output.
            const MAX_VT100_REPLAY_BYTES: usize = 256 * 1024;
            let current = *output_size.lock().unwrap();
            let mut fresh = vt100::Parser::new(screen_size(current.rows), screen_size(current.cols), 0);
            let bytes: Vec<u8> = {
                let sb = scrollback.lock().unwrap();
                screen_active.store(true, Ordering::Release);
                let skip = sb.len().saturating_sub(MAX_VT100_REPLAY_BYTES);
                let mut buf = Vec::with_capacity(sb.len() - skip);
                copy_deque_range(&sb, skip, sb.len(), &mut buf);
                buf
            };
            fresh.process(&bytes);
            *parser = fresh;
        }
        Some(read(parser.screen()))
    }

    /// Configure an explicit AES-256-GCM double-buffered snapshot store for shell
    /// terminal persistence & restoration (used in tests and custom host runtimes).
    pub fn set_snapshot_store(&self, store: TerminalSnapshotStore) {
        *self.snapshot_store.lock().unwrap() = Some(store);
    }

    fn resolve_snapshot_store(&self) -> Option<TerminalSnapshotStore> {
        let mut guard = self.snapshot_store.lock().unwrap();
        if let Some(store) = guard.as_ref() {
            return Some(store.clone());
        }
        #[cfg(not(test))]
        {
            match TerminalSnapshotStore::open_default() {
                Ok(store) => {
                    *guard = Some(store.clone());
                    Some(store)
                }
                Err(err) => {
                    log::warn!("terminal snapshot store unavailable: {err}");
                    None
                }
            }
        }
        #[cfg(test)]
        {
            let _ = &mut *guard;
            None
        }
    }

    /// Feed raw PTY bytes directly into a shell pane's `AlacrittyEmulator`.
    /// Returns `true` when the pane exists and maintains an emulator.
    pub fn feed_emulator(&self, id: &str, bytes: &[u8]) -> bool {
        let emulator = self
            .panes
            .lock()
            .unwrap()
            .get(id)
            .and_then(|pane| pane.emulator.clone());
        let Some(emulator) = emulator else {
            return false;
        };
        if !bytes.is_empty() {
            emulator.lock().unwrap_or_else(|e| e.into_inner()).feed(bytes);
        }
        true
    }

    /// Capture an ANSI-serialized snapshot from a shell pane's `AlacrittyEmulator`.
    pub fn emulator_snapshot(
        &self,
        id: &str,
        scrollback_rows: Option<usize>,
    ) -> Option<EmulatorSnapshot> {
        let (emulator, seq) = {
            let panes = self.panes.lock().unwrap();
            let pane = panes.get(id)?;
            (pane.emulator.clone()?, pane.printed.load(Ordering::Relaxed))
        };
        let emu = emulator.lock().unwrap_or_else(|e| e.into_inner());
        Some(emu.snapshot(seq, scrollback_rows))
    }

    /// Capture a plain-text visible viewport projection from a shell pane's `AlacrittyEmulator`.
    pub fn emulator_visible_projection(&self, id: &str) -> Option<VisibleProjectionSnapshot> {
        let (emulator, seq) = {
            let panes = self.panes.lock().unwrap();
            let pane = panes.get(id)?;
            (pane.emulator.clone()?, pane.printed.load(Ordering::Relaxed))
        };
        let emu = emulator.lock().unwrap_or_else(|e| e.into_inner());
        Some(emu.visible_projection(seq))
    }

    /// Save an encrypted double-buffered snapshot of a live shell pane's emulator
    /// state (`scrollback`, `screen_lines`, `snapshot_ansi`, and latest OSC 7 `cwd`).
    pub fn save_shell_snapshot(&self, id: &str) -> Result<Option<SavedSnapshotReceipt>> {
        let Some(session_id) = shell_session(id) else {
            return Ok(None);
        };
        let Some(store) = self.resolve_snapshot_store() else {
            return Ok(None);
        };
        self.snapshot_worker.cancel_and_wait_pane(id);
        let (emulator, fallback_cwd) = {
            let panes = self.panes.lock().unwrap();
            let Some(pane) = panes.get(id) else {
                return Ok(None);
            };
            let Some(emulator) = pane.emulator.clone() else {
                return Ok(None);
            };
            (emulator, pane.cwd.clone())
        };
        self.save_shell_snapshot_with(&store, session_id, id, &fallback_cwd, &emulator)
    }

    /// Wait until all background shell snapshots enqueued by `detach` / `detach_window`
    /// have finished encrypting and fsyncing to disk.
    pub fn flush_pending_snapshots(&self) {
        self.snapshot_worker.flush();
    }

    /// Load the latest authenticated encrypted snapshot for a shell pane (`<session>:<n>`).
    pub fn load_shell_snapshot(&self, id: &str) -> Result<Option<LoadedTerminalSnapshot>> {
        let Some(session_id) = shell_session(id) else {
            return Ok(None);
        };
        let Some(store) = self.resolve_snapshot_store() else {
            return Ok(None);
        };
        self.snapshot_worker.wait_for_pane(id);
        store
            .load(session_id, id)
            .map_err(|e| anyhow!("load terminal snapshot for {id}: {e}"))
    }

    /// Delete any persisted encrypted snapshots for a shell pane (`<session>:<n>`).
    pub fn delete_shell_snapshot(&self, id: &str) -> Result<bool> {
        let Some(session_id) = shell_session(id) else {
            return Ok(false);
        };
        let Some(store) = self.resolve_snapshot_store() else {
            return Ok(false);
        };
        self.snapshot_worker.cancel_and_wait_pane(id);
        store
            .delete(session_id, id)
            .map_err(|e| anyhow!("delete terminal snapshot for {id}: {e}"))
    }

    fn save_shell_snapshot_with(
        &self,
        store: &TerminalSnapshotStore,
        session_id: &str,
        pane_id: &str,
        fallback_cwd: &str,
        emulator: &Arc<Mutex<AlacrittyEmulator>>,
    ) -> Result<Option<SavedSnapshotReceipt>> {
        let fallback_title = self.titles.lock().unwrap().get(pane_id).cloned();
        let receipt = save_shell_snapshot_payload(
            store,
            session_id,
            pane_id,
            fallback_cwd,
            fallback_title,
            emulator,
        )?;
        Ok(Some(receipt))
    }

    fn enqueue_shell_snapshot_best_effort(&self, id: &str) {
        let Some(session_id) = shell_session(id) else {
            return;
        };
        let Some(store) = self.resolve_snapshot_store() else {
            return;
        };
        let (emulator, fallback_cwd) = {
            let panes = self.panes.lock().unwrap();
            let Some(pane) = panes.get(id) else {
                return;
            };
            let Some(emulator) = pane.emulator.clone() else {
                return;
            };
            (emulator, pane.cwd.clone())
        };
        let fallback_title = self.titles.lock().unwrap().get(id).cloned();
        self.snapshot_worker.enqueue(PendingSnapshotJob {
            store,
            session_id: session_id.to_string(),
            pane_id: id.to_string(),
            fallback_cwd,
            fallback_title,
            emulator,
        });
    }

    fn persist_shell_snapshot_from_pane(&self, id: &str, pane: &Pane) {
        let Some(session_id) = shell_session(id) else {
            return;
        };
        let Some(ref emulator) = pane.emulator else {
            return;
        };
        let Some(store) = self.resolve_snapshot_store() else {
            return;
        };
        self.snapshot_worker.cancel_and_wait_pane(id);
        if self
            .save_shell_snapshot_with(&store, session_id, id, &pane.cwd, emulator)
            .is_err()
        {
            log::warn!("failed to persist terminal snapshot on close");
        }
    }

    pub(crate) fn size(&self, id: &str) -> Result<(u16, u16)> {
        let panes = self.panes.lock().unwrap();
        let pane = panes.get(id).ok_or_else(|| anyhow!("pane not found"))?;
        let size = pane.master.get_size().map_err(|e| anyhow!("terminal size: {e}"))?;
        Ok((size.cols, size.rows))
    }

    /// Tell the reader, in every window, as the runtime's other notices do.
    #[cfg(target_os = "linux")]
    fn notice(&self, message: String) {
        log::warn!("{message}");
        #[cfg(test)]
        self.notices.lock().unwrap().push(message.clone());
        crate::store::activity::report_error(message);
    }

    /// Each launch a supervisor owns that a handover cannot carry as it
    /// stands (starting, mid-release or lost), by the title or name of its
    /// terminal: what a handover waits for on Linux (#467). Ownership whose
    /// pane was closed is listed too, until its supervisor settles it.
    /// Each comes with its pane id, and whether it is lost for good: its
    /// supervisor gone with nothing left to learn, which only the reader
    /// can release ([`Self::release_lost`]).
    #[cfg(target_os = "linux")]
    pub(crate) fn supervised_work(&self) -> Vec<SupervisedWork> {
        let launches: Vec<(String, bool)> = self.groups.lock().unwrap().iter()
            .filter_map(|(id, group)| group.owner().filter(|owner| owner.pending() && !owner.carriable()).map(|owner| (id.clone(), owner.lost_for_good())))
            .collect();
        let titles = self.titles.lock().unwrap();
        launches.into_iter().map(|(id, lost)| SupervisedWork { title: titles.get(&id).cloned().unwrap_or_else(|| id.clone()), id, lost }).collect()
    }

    /// Release the lost launches under pane `id`, at the reader's explicit
    /// request (#467): what such a launch started may run on, unowned, and
    /// the log says so. Returns how many were released; one still being
    /// cleaned up by its supervisor is not, and settles by itself.
    #[cfg(target_os = "linux")]
    pub(crate) fn release_lost(&self, id: &str) -> usize {
        let owners: Vec<_> = self.groups.lock().unwrap().iter().filter(|(pane, _)| pane == id).filter_map(|(_, group)| group.owner().cloned()).collect();
        let released = owners.iter().filter(|owner| owner.release_lost()).count();
        if released > 0 {
            log::warn!("released {released} lost supervised launch(es) of terminal {id} as the reader asked; processes they started may still be running, unowned");
            self.groups.lock().unwrap().retain(|(_, group)| group.pid().is_some());
        }
        released
    }

    #[cfg(test)]
    pub(crate) fn inspection_failure_for_test(&self, id: &str) -> Arc<AtomicBool> {
        self.panes.lock().unwrap()[id].group.1.clone()
    }

    pub fn kill(&self, id: &str) {
        let removed_retained = self.retained.lock().unwrap().remove(id).map(|pane| pane.data.len()).unwrap_or(0);
        if removed_retained > 0 {
            let remaining: usize = self.retained.lock().unwrap().values().map(|pane| pane.data.len()).sum();
            self.scrollback_tracker.set_retained_bytes(remaining);
        }
        self.scrollback_tracker.unregister_live(id);
        self.local_urls_cache.lock().unwrap().remove(id);
        let removed = self.panes.lock().unwrap().remove(id);
        if let Some(pane) = removed {
            if is_shell_id(id) {
                self.persist_shell_snapshot_from_pane(id, &pane);
            }
            pane.group.terminate();
            drop(pane);
        }
        self.drop_slot_if_unused(id);
        self.changed();
    }

    /// Parse the bounded output tail, including a retained pane after runtime
    /// replacement. Maintains a per-pane incremental streaming scanner so active
    /// output polls copy and scan only the newly arrived delta (plus a tiny front
    /// resync prefix on scrollback rollover) while matching `urls::detect` on the
    /// full scrollback buffer.
    pub fn local_urls(&self, id: &str) -> Vec<String> {
        let live_meta = self
            .panes
            .lock()
            .unwrap()
            .get(id)
            .map(|pane| (pane.instance_id, pane.printed.clone(), pane.scrollback.clone()));
        if let Some((instance_id, printed, scrollback)) = live_meta {
            let entry_arc = {
                let mut cache = self.local_urls_cache.lock().unwrap();
                cache
                    .entry(id.to_string())
                    .or_insert_with(|| {
                        Arc::new(Mutex::new(LocalUrlsEntry {
                            instance_id: 0,
                            scanner: None,
                            retained_len: u64::MAX,
                            urls: Vec::new(),
                        }))
                    })
                    .clone()
            };
            let mut entry = entry_arc.lock().unwrap();

            enum Fetch {
                Unchanged,
                PureAppend(Vec<u8>),
                EvictAndAppend {
                    cur_start: i128,
                    front_prefix: Vec<u8>,
                    delta: Vec<u8>,
                },
                Full {
                    cur_start: i128,
                    bytes: Vec<u8>,
                },
            }

            let fetch = {
                let sb = scrollback.lock().unwrap();
                // Read `printed` while holding `sb` so `(cur_start, cur_end)` matches the
                // exact scrollback slice written by the emitter thread.
                let cur_end = printed.load(Ordering::Relaxed) as i128;
                let cur_len = sb.len();
                let cur_start = cur_end - cur_len as i128;

                if entry.instance_id == instance_id {
                    if let Some(ref scanner) = entry.scanner {
                        let old_start = scanner.window_start();
                        let old_end = scanner.stream_end();
                        if cur_start == old_start && cur_end == old_end && !scanner.is_overflowed() {
                            Fetch::Unchanged
                        } else if cur_start == old_start
                            && cur_end > old_end
                            && !scanner.is_overflowed()
                        {
                            let delta_len = (cur_end - old_end) as usize;
                            let mut delta = Vec::with_capacity(delta_len);
                            copy_deque_range(&sb, cur_len - delta_len, cur_len, &mut delta);
                            Fetch::PureAppend(delta)
                        } else if cur_start > old_start
                            && cur_start < old_end
                            && cur_end >= old_end
                            && cur_len > urls::FRONT_RESYNC_BYTES
                            && !scanner.is_overflowed()
                        {
                            let delta_len = (cur_end - old_end) as usize;
                            let mut delta = Vec::with_capacity(delta_len);
                            copy_deque_range(&sb, cur_len - delta_len, cur_len, &mut delta);
                            let prefix_len = cur_len.min(urls::FRONT_RESYNC_BYTES);
                            let mut front_prefix = Vec::with_capacity(prefix_len);
                            copy_deque_range(&sb, 0, prefix_len, &mut front_prefix);
                            Fetch::EvictAndAppend {
                                cur_start,
                                front_prefix,
                                delta,
                            }
                        } else {
                            let mut bytes = Vec::with_capacity(cur_len);
                            copy_deque_range(&sb, 0, cur_len, &mut bytes);
                            Fetch::Full { cur_start, bytes }
                        }
                    } else {
                        let mut bytes = Vec::with_capacity(cur_len);
                        copy_deque_range(&sb, 0, cur_len, &mut bytes);
                        Fetch::Full { cur_start, bytes }
                    }
                } else {
                    let mut bytes = Vec::with_capacity(cur_len);
                    copy_deque_range(&sb, 0, cur_len, &mut bytes);
                    Fetch::Full { cur_start, bytes }
                }
            };

            match fetch {
                Fetch::Unchanged => return entry.urls.clone(),
                Fetch::PureAppend(delta) => {
                    let updated = {
                        let scanner = entry.scanner.as_mut().unwrap();
                        scanner.append(&delta);
                        (!scanner.is_overflowed()).then(|| scanner.urls())
                    };
                    if let Some(urls) = updated {
                        entry.urls = urls;
                        return entry.urls.clone();
                    }
                }
                Fetch::EvictAndAppend {
                    cur_start,
                    front_prefix,
                    delta,
                } => {
                    let updated = {
                        let scanner = entry.scanner.as_mut().unwrap();
                        if !delta.is_empty() {
                            scanner.append(&delta);
                        }
                        (!scanner.is_overflowed()
                            && scanner.evict_and_resync(cur_start, &front_prefix)
                                == urls::EvictResult::Synced)
                            .then(|| scanner.urls())
                    };
                    if let Some(urls) = updated {
                        entry.urls = urls;
                        return entry.urls.clone();
                    }
                }
                Fetch::Full { cur_start, bytes } => {
                    let urls = {
                        let scanner = entry
                            .scanner
                            .get_or_insert_with(|| urls::IncrementalScanner::new(cur_start));
                        scanner.reset_and_feed(cur_start, &bytes);
                        if scanner.is_overflowed() {
                            urls::detect(&bytes)
                        } else {
                            scanner.urls()
                        }
                    };
                    entry.instance_id = instance_id;
                    entry.urls = urls;
                    return entry.urls.clone();
                }
            }

            // Rare fallback when front resync did not converge within `FRONT_RESYNC_BYTES`
            // (for example, an unterminated OSC sequence was evicted) or a giant unbroken
            // segment containing a URL candidate exceeded its buffer limit.
            let (cur_start, bytes) = {
                let sb = scrollback.lock().unwrap();
                let cur_end = printed.load(Ordering::Relaxed) as i128;
                let cur_len = sb.len();
                let cur_start = cur_end - cur_len as i128;
                let mut bytes = Vec::with_capacity(cur_len);
                copy_deque_range(&sb, 0, cur_len, &mut bytes);
                (cur_start, bytes)
            };
            let urls = {
                let scanner = entry
                    .scanner
                    .get_or_insert_with(|| urls::IncrementalScanner::new(cur_start));
                scanner.reset_and_feed(cur_start, &bytes);
                if scanner.is_overflowed() {
                    urls::detect(&bytes)
                } else {
                    scanner.urls()
                }
            };
            entry.instance_id = instance_id;
            entry.urls = urls;
            return entry.urls.clone();
        }

        let retained_len = self
            .retained
            .lock()
            .unwrap()
            .get(id)
            .map(|history| history.data.len() as u64);
        let Some(len) = retained_len else {
            self.local_urls_cache.lock().unwrap().remove(id);
            return Vec::new();
        };
        let entry_arc = {
            let mut cache = self.local_urls_cache.lock().unwrap();
            cache
                .entry(id.to_string())
                .or_insert_with(|| {
                    Arc::new(Mutex::new(LocalUrlsEntry {
                        instance_id: 0,
                        scanner: None,
                        retained_len: u64::MAX,
                        urls: Vec::new(),
                    }))
                })
                .clone()
        };
        let mut entry = entry_arc.lock().unwrap();
        if entry.instance_id == 0 && entry.retained_len == len {
            return entry.urls.clone();
        }
        let bytes = self.retained.lock().unwrap().get(id).map(|h| h.data.clone());
        let urls = bytes.map(|b| urls::detect(&b)).unwrap_or_default();
        entry.instance_id = 0;
        entry.scanner = None;
        entry.retained_len = len;
        entry.urls = urls.clone();
        urls
    }

    /// Stop a lifecycle script's entire process group, retaining its terminal log.
    pub(crate) fn stop_keep_output(&self, id: &str, timeout: Duration) -> bool {
        let group = self.panes.lock().unwrap().get(id).map(|pane| pane.group.clone());
        let Some(group) = group else { return true };
        group.signal(false);
        StoppingPane { id: id.to_string(), group }.wait(timeout)
    }

    /// Kill the pane and wait for its process to really be gone.
    ///
    /// An agent CLI holds its conversation for as long as it runs, and refuses
    /// to open one another process still has, so a replacement started before
    /// the old one has let go dies on the spot. Claude Code's TUI also ignores
    /// SIGTERM outright, so asking politely and moving on is not enough.
    pub fn kill_and_wait(&self, id: &str, timeout: Duration) {
        if let Err(error) = self.kill_and_wait_confirmed(id, timeout) { log::warn!("{error:#}"); }
    }

    pub(crate) fn kill_and_wait_confirmed(&self, id: &str, timeout: Duration) -> Result<()> {
        self.kill_all_and_wait_confirmed(&[id.to_string()], timeout)
    }

    /// Snapshot unresolved ownership without detaching a pane or waiting for OS exit.
    /// Callers retain these handles, never a reusable pane name, across retries.
    pub(crate) fn pending_stops(&self, id: &str) -> Vec<StoppingPane> {
        self.groups.lock().unwrap().iter()
            .filter(|(pane, group)| pane == id && group.pid().is_some())
            .map(|(pane, group)| StoppingPane { id: pane.clone(), group: group.clone() }).collect()
    }

    /// [`Self::pending_stops`], but for launches no live pane holds: what a
    /// stop detached and could not confirm, never the pane open under `id`.
    pub(crate) fn detached_stops(&self, id: &str) -> Vec<StoppingPane> {
        let live = self.panes.lock().unwrap().get(id).map(|pane| pane.group.clone());
        self.pending_stops(id).into_iter().filter(|stop| live.as_ref().is_none_or(|live| !Arc::ptr_eq(live, &stop.group))).collect()
    }

    /// Capture every retained launch of these pane IDs before waiting. A new
    /// pane with a reused ID is not part of this operation's snapshot.
    pub(crate) fn begin_stop_all(&self, ids: &[String]) -> Vec<StoppingPane> {
        let remaining_retained = {
            let mut retained = self.retained.lock().unwrap();
            let before = retained.len();
            retained.retain(|id, _| !ids.contains(id));
            (retained.len() != before).then(|| retained.values().map(|pane| pane.data.len()).sum())
        };
        if let Some(remaining) = remaining_retained {
            self.scrollback_tracker.set_retained_bytes(remaining);
        }
        {
            let mut cache = self.local_urls_cache.lock().unwrap();
            for id in ids {
                self.scrollback_tracker.unregister_live(id);
                cache.remove(id);
            }
        }
        let (groups, removed_panes) = {
            let mut panes = self.panes.lock().unwrap();
            let groups = self.groups.lock().unwrap().iter()
                .filter(|(id, _)| ids.contains(id))
                .map(|(id, group)| StoppingPane { id: id.clone(), group: group.clone() }).collect();
            let mut removed = Vec::new();
            for id in ids {
                if let Some(pane) = panes.remove(id) {
                    removed.push((id.clone(), pane));
                }
            }
            (groups, removed)
        };
        for (id, pane) in removed_panes {
            if is_shell_id(&id) {
                self.persist_shell_snapshot_from_pane(&id, &pane);
            }
            drop(pane);
        }
        for id in ids { self.drop_slot_if_unused(id); }
        self.changed();
        groups
    }

    /// Detach and signal while the caller still owns its launch lock. Waiting
    /// happens later, against this exact group rather than a reused pane id.
    pub(crate) fn begin_stop(&self, id: &str) -> Option<StoppingPane> {
        let removed_retained = self.retained.lock().unwrap().remove(id).is_some();
        if removed_retained {
            let remaining: usize = self.retained.lock().unwrap().values().map(|pane| pane.data.len()).sum();
            self.scrollback_tracker.set_retained_bytes(remaining);
        }
        self.scrollback_tracker.unregister_live(id);
        self.local_urls_cache.lock().unwrap().remove(id);
        let pane = self.panes.lock().unwrap().remove(id)?;
        if is_shell_id(id) {
            self.persist_shell_snapshot_from_pane(id, &pane);
        }
        let group = pane.group.clone();
        group.signal(false);
        drop(pane);
        self.drop_slot_if_unused(id);
        self.changed();
        Some(StoppingPane { id: id.to_string(), group })
    }

    /// Kill the shells opened for a session, whose pane ids are
    /// `<session id>:<suffix>`. An agent tab's pane (`tab:<tab id>`) is its
    /// tab's to stop.
    /// Kill several panes at once and wait for all of their processes to be
    /// gone, so a directory they ran in can be removed. Signalling them all
    /// before waiting keeps the wait to one grace period rather than one each.
    pub fn kill_all_and_wait(&self, ids: &[String], timeout: Duration) {
        if let Err(error) = self.kill_all_and_wait_confirmed(ids, timeout) { log::warn!("{error:#}"); }
    }

    pub(crate) fn kill_all_and_wait_confirmed(&self, ids: &[String], timeout: Duration) -> Result<()> {
        let panes = self.begin_stop_all(ids);
        if !StoppingPane::wait_all(&panes, timeout) {
            anyhow::bail!("PTY process exit could not be confirmed. Retained ownership must be stopped before retrying the operation.");
        }
        Ok(())
    }

    /// Name a shell tab, for every window that lists it.
    pub fn set_title(&self, id: &str, title: &str) {
        if self.panes.lock().unwrap().contains_key(id) || self.retained.lock().unwrap().contains_key(id) {
            self.titles.lock().unwrap().insert(id.to_string(), title.to_string());
        }
    }

    /// The reader gave a shell tab a name of their own.
    pub fn rename(&self, id: &str, title: &str) {
        if self.panes.lock().unwrap().contains_key(id) || self.retained.lock().unwrap().contains_key(id) {
            self.titles.lock().unwrap().insert(id.to_string(), title.to_string());
            self.renamed.lock().unwrap().insert(id.to_string());
        }
    }

    /// Reposition a shell without changing its PTY, identity or output.
    pub fn set_docked(&self, id: &str, docked: bool) -> Result<ShellPane> {
        let mut shell = self.shell(id).context("shell terminal no longer exists")?;
        self.docked.lock().unwrap().insert(id.to_string(), docked);
        shell.docked = Some(docked);
        Ok(shell)
    }

    /// What each running pane's terminal has in front, as the terminal itself
    /// reports it: two calls on the PTY per pane, and no process is looked at.
    /// Empty where a PTY cannot be asked.
    pub fn fronts(&self) -> Vec<PaneFront> {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let snapshot: Vec<_> = {
                let panes = self.panes.lock().unwrap();
                panes
                    .iter()
                    .filter(|(_, pane)| *pane.alive.lock().unwrap())
                    .filter_map(|(id, pane)| Some((id.clone(), pane.pid?, pane.master_fd.clone(), pane.tty.clone())))
                    .collect()
            };
            snapshot
                .into_iter()
                .filter_map(|(id, pid, master_fd, tty)| {
                    let fd = master_fd.as_raw_fd();
                    // SAFETY: `master_fd` keeps the descriptor open across these tty queries.
                    let pgid = unsafe { libc::tcgetpgrp(fd) };
                    let foreground = u32::try_from(pgid).ok()?;
                    let raw = unsafe {
                        let mut mode: libc::termios = std::mem::zeroed();
                        libc::tcgetattr(fd, &mut mode) == 0 && mode.c_lflag & (libc::ICANON | libc::ECHO) == 0
                    };
                    Some(PaneFront { id, pid, foreground, raw, tty })
                })
                .collect()
        }
        // What a pseudo-console cannot say is read from the pane's processes
        // (`foreground::windows`): a command its shell runs is in front, and
        // is looked at as a full-screen program would be.
        #[cfg(windows)]
        self.fronts_by(crate::foreground::windows::foregrounds)
    }

    /// [`Terminals::fronts`], with `look` telling what each of the shells has in front. It reads every process of the
    /// computer, several times a second, so no pane is held meanwhile: a key typed into one would wait for it.
    #[cfg(windows)]
    fn fronts_by(&self, look: impl FnOnce(&[u32]) -> Vec<u32>) -> Vec<PaneFront> {
        let (ids, shells): (Vec<String>, Vec<u32>) = {
            let panes = self.panes.lock().unwrap();
            panes.iter().filter(|(_, pane)| *pane.alive.lock().unwrap()).filter_map(|(id, pane)| Some((id.clone(), pane.pid?))).unzip()
        };
        if shells.is_empty() {
            return Vec::new();
        }
        let fronts = look(&shells);
        ids.into_iter()
            .zip(shells)
            .zip(fronts)
            .map(|((id, pid), foreground)| PaneFront { id, pid, foreground, raw: foreground != pid, tty: None })
            .collect()
    }

    /// Where the pane was opened and when, if it is still listed.
    pub fn opened(&self, id: &str) -> Option<(String, String)> {
        let panes = self.panes.lock().unwrap();
        let pane = panes.get(id)?;
        Some((pane.cwd.clone(), pane.created.clone()))
    }

    /// What the reader calls a pane, and whether the name is theirs.
    pub fn title(&self, id: &str) -> Option<(String, bool)> {
        let title = self.titles.lock().unwrap().get(id).cloned()?;
        Some((title, self.renamed.lock().unwrap().contains(id)))
    }

    /// One shell tab, if `id` is one that exists.
    pub fn shell(&self, id: &str) -> Option<ShellPane> {
        let session_id = shell_session(id)?.to_string();
        let (cwd, exited, created) = {
            let panes = self.panes.lock().unwrap();
            if let Some(pane) = panes.get(id) {
                let alive = *pane.alive.lock().unwrap();
                (pane.cwd.clone(), !alive, pane.created.clone())
            } else {
                let retained = self.retained.lock().unwrap();
                let history = retained.get(id)?;
                (history.cwd.clone(), true, history.created.clone())
            }
        };
        let title = self.titles.lock().unwrap().get(id).cloned();
        let renamed = self.renamed.lock().unwrap().contains(id);
        Some(ShellPane { id: id.to_string(), session_id, title, renamed, docked: self.docked.lock().unwrap().get(id).copied(), cwd, exited, created })
    }

    /// Whether the shell in `id` is running something: the terminal's
    /// foreground process group is no longer the shell's own (on Windows, the
    /// shell has a process of its own running), or the shell tab was launched
    /// directly into a command rather than a prompt. `false` for a pane that
    /// has exited, and wherever that cannot be told.
    pub fn is_busy(&self, id: &str) -> bool {
        let panes = self.panes.lock().unwrap();
        let Some(pane) = panes.get(id) else { return false };
        if !*pane.alive.lock().unwrap() {
            return false;
        }
        if is_shell_id(id) && pane.explicit_command { return true; }
        #[cfg(unix)]
        {
            matches!((pane.master.process_group_leader(), pane.pid), (Some(leader), Some(shell)) if leader > 0 && leader as u32 != shell)
        }
        #[cfg(windows)]
        {
            let shell = pane.pid;
            drop(panes);
            shell.is_some_and(crate::foreground::windows::runs_command)
        }
        #[cfg(not(any(unix, windows)))]
        {
            false
        }
    }

    /// Every session's shell tabs, oldest first: what a window that was not
    /// there when they were opened needs in order to list them.
    pub fn shells(&self) -> Vec<ShellPane> {
        let mut ids: Vec<String> = self.panes.lock().unwrap().keys().filter(|id| shell_session(id).is_some()).cloned().collect();
        ids.extend(self.retained.lock().unwrap().keys().filter(|id| shell_session(id).is_some()).cloned());
        ids.sort();
        ids.dedup();
        ids.iter().filter_map(|id| self.shell(id)).collect()
    }

    /// The panes a session owns: each tab's CLI and the shells opened for it.
    pub fn session_pane_ids(&self, session_id: &str, tab_ids: &[String]) -> Vec<String> {
        let prefix = format!("{session_id}:");
        let tabs: Vec<String> = tab_ids.iter().map(|tab| format!("tab:{tab}")).collect();
        let mut ids: Vec<_> = self.panes().into_iter().map(|pane| pane.id).collect();
        ids.extend(self.groups.lock().unwrap().iter().map(|(id, _)| id.clone()));
        ids.retain(|id| id.starts_with(&prefix) || tabs.contains(id));
        ids.sort();
        ids.dedup();
        ids
    }

    pub fn kill_session_shells(&self, session_id: &str) {
        let prefix = format!("{session_id}:");
        let ids: Vec<String> = self.panes.lock().unwrap().keys().filter(|id| id.starts_with(&prefix)).cloned().collect();
        for id in ids {
            self.kill(&id);
        }
    }

    pub fn kill_all(&self) {
        let ids: Vec<String> = self.panes.lock().unwrap().keys().cloned().collect();
        for id in ids {
            self.kill(&id);
        }
        self.flush_pending_snapshots();
    }

    pub fn is_live(&self, id: &str) -> bool {
        self.panes.lock().unwrap().contains_key(id)
    }

    /// How long the pane has been quiet, once it has said anything at all.
    /// `None` means it has not drawn yet, or there is no such pane.
    pub fn quiet_for(&self, id: &str) -> Option<Duration> {
        Some(self.last_output(id)?.elapsed())
    }

    /// When the pane last drew anything. `None` means it has not drawn yet,
    /// or there is no such pane.
    pub fn last_output(&self, id: &str) -> Option<Instant> {
        let panes = self.panes.lock().unwrap();
        let at = *panes.get(id)?.last_output.lock().unwrap();
        at
    }

    /// Whether the pane's own process is still there. `is_live` only says the
    /// pane was opened and not closed; a command that exited on its own leaves
    /// the pane in place so its last output stays on screen.
    pub fn is_running(&self, id: &str) -> bool {
        let panes = self.panes.lock().unwrap();
        let Some(pane) = panes.get(id) else { return false };
        let alive = *pane.alive.lock().unwrap();
        // A program that has just ended is not running, though its exit is
        // still being announced after the last of its output.
        #[cfg(windows)]
        let alive = alive && pane.pid.is_none_or(crate::win::process::is_running);
        alive
    }

    /// [`Self::owned_groups`] whose only proof is a pid: not supervised
    /// launches, which [`Self::owned_groups`] itself rechecks by their
    /// supervisor, and whose shell's pid may be reused once reaped (#467).
    pub(crate) fn census_groups(&self) -> Vec<u32> {
        let mut groups = self.groups.lock().unwrap();
        groups.retain(|(_, group)| group.pid().is_some());
        #[cfg(target_os = "linux")]
        return groups.iter().filter(|(_, group)| group.owner().is_none()).filter_map(|(_, group)| group.pid()).collect();
        #[cfg(not(target_os = "linux"))]
        groups.iter().filter_map(|(_, group)| group.pid()).collect()
    }

    pub(crate) fn owned_groups(&self) -> Vec<u32> {
        let mut groups = self.groups.lock().unwrap();
        groups.retain(|(_, group)| group.pid().is_some());
        groups.iter().filter_map(|(_, group)|group.pid()).collect()
    }

    /// Include groups whose pane was closed/replaced before stop-all began.
    pub(crate) fn stop_owned_groups(&self, timeout: Duration) {
        let groups: Vec<_> = self.groups.lock().unwrap().iter().map(|(_, group)| group.clone()).collect();
        for group in &groups { group.signal(false); }
        let start = Instant::now();
        while groups.iter().any(|group|group.pid().is_some()) && start.elapsed() < timeout {
            if start.elapsed() >= TERM_GRACE { for group in &groups { group.signal(true); } }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    pub fn panes(&self) -> Vec<PaneInfo> {
        let mut panes: HashMap<_, _> = self.retained.lock().unwrap().iter().map(|(id, pane)|
            (id.clone(), PaneInfo { id: id.clone(), pid: None, running: false, cwd: pane.cwd.clone() })).collect();
        panes.extend(self.panes.lock().unwrap().iter().map(|(id, pane)| (id.clone(), PaneInfo {
            id: id.clone(), pid: pane.pid, running: *pane.alive.lock().unwrap(), cwd: pane.cwd.clone(),
        })));
        panes.into_values().collect()
    }

    pub(crate) fn history(&self, budget: usize) -> Vec<crate::local_runtime::scrollback::History> {
        use crate::local_runtime::scrollback::History;
        let mut history = self.retained.lock().unwrap().clone();
        let panes = self.panes.lock().unwrap();
        let effective_budget = budget.min(self.scrollback_total_budget_bytes());
        let each = (effective_budget / (history.len() + panes.len()).max(1)).min(self.scrollback_limit_bytes());
        let titles = self.titles.lock().unwrap();
        let renamed = self.renamed.lock().unwrap();
        for (id, pane) in panes.iter() {
            let printed = pane.scrollback.lock().unwrap();
            let start = printed.len().saturating_sub(each);
            let mut data = Vec::with_capacity(printed.len() - start);
            copy_deque_range(&printed, start, printed.len(), &mut data);
            history.insert(id.clone(), History { id: id.clone(), cwd: pane.cwd.clone(), created: pane.created.clone(),
                title: titles.get(id).cloned(), renamed: renamed.contains(id), docked: self.docked.lock().unwrap().get(id).copied(),
                data });
        }
        for pane in history.values_mut() {
            pane.title = titles.get(&pane.id).cloned();
            pane.renamed = renamed.contains(&pane.id);
            pane.docked = self.docked.lock().unwrap().get(&pane.id).copied();
            if pane.data.len() > each {
                pane.data.drain(..pane.data.len() - each);
            }
            if pane.data.len() == each {
                if let Some(newline) = pane.data.iter().take(4096).position(|byte| *byte == b'\n') {
                    pane.data.drain(..=newline);
                }
            }
        }
        history.into_values().collect()
    }

    pub(crate) fn restore_history(&self, history: Vec<crate::local_runtime::scrollback::History>) {
        let mut titles = self.titles.lock().unwrap();
        let mut renamed = self.renamed.lock().unwrap();
        for pane in &history {
            if let Some(title) = &pane.title { titles.insert(pane.id.clone(), title.clone()); }
            if pane.renamed { renamed.insert(pane.id.clone()); }
            if let Some(docked) = pane.docked { self.docked.lock().unwrap().insert(pane.id.clone(), docked); }
        }
        drop(renamed);
        drop(titles);
        *self.retained.lock().unwrap() = history.into_iter().map(|pane| (pane.id.clone(), pane)).collect();
        self.local_urls_cache.lock().unwrap().clear();
        self.trim_scrollback_to_limits();
    }

    pub fn stats(&self) -> TerminalStats {
        let taps: Vec<TapSlot> = self.taps.lock().unwrap().values().cloned().collect();
        let (views, unacked_bytes) = taps.iter().fold((0, 0), |(views, bytes), slot| {
            let tapped = slot.0.lock().unwrap();
            (views + tapped.0.len(), bytes + tapped.0.iter().map(Tapped::unacked).sum::<usize>())
        });
        let panes = self.panes.lock().unwrap();
        let retained = self.retained.lock().unwrap();
        let retained = retained.iter().filter(|(id, _)| !panes.contains_key(*id)).map(|(_, pane)| pane).collect::<Vec<_>>();
        TerminalStats {
            views,
            unacked_bytes,
            panes: panes.len() + retained.len(),
            running: panes.values().filter(|pane| *pane.alive.lock().unwrap()).count(),
            scrollback_bytes: panes.values().map(|pane| pane.scrollback.lock().unwrap().len()).sum::<usize>() + retained.iter().map(|pane| pane.data.len()).sum::<usize>(),
            data_events: self.emitted.events.load(Ordering::Relaxed),
            data_bytes: self.emitted.bytes.load(Ordering::Relaxed),
        }
    }

    fn changed(&self) {
        // A name outlives its pane no longer than this.
        {
            let panes = self.panes.lock().unwrap();
            let retained = self.retained.lock().unwrap();
            self.titles.lock().unwrap().retain(|id, _| panes.contains_key(id) || retained.contains_key(id));
            self.renamed.lock().unwrap().retain(|id| panes.contains_key(id) || retained.contains_key(id));
            self.docked.lock().unwrap().retain(|id, _| panes.contains_key(id) || retained.contains_key(id));
        }
        if let Some(sink) = self.sink.lock().unwrap().as_ref() {
            sink.emit(crate::status::resources::CHANGED_EVENT, &());
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod supervised_tests {
    use super::*;

    fn gone(pid: i32) -> bool { !std::path::Path::new(&format!("/proc/{pid}")).exists() }

    fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn escaped(dir: &tempfile::TempDir) -> i32 {
        let file = dir.path().join("escaped");
        wait_for("the escaped job's pid", || std::fs::read_to_string(&file).is_ok_and(|text| text.ends_with('\n')));
        std::fs::read_to_string(file).unwrap().trim().parse().unwrap()
    }

    /// #467: a job that left the shell's session (`setsid`) is beyond the
    /// session census, but not beyond its launch's supervisor, which is its
    /// subreaper. Stop confirms only once it is gone too.
    #[test]
    fn stop_ends_a_job_that_left_the_shells_session() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let command = r#"sh -c 'setsid sh -c "echo \$\$ > escaped; exec sleep 300" & exec sleep 300'"#;
        terminals.spawn(sink, "escape:shell", PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some(command), env: &[] }).unwrap();
        let shell = terminals.pid("escape:shell").unwrap();
        let job = escaped(&dir);
        assert!(!gone(job), "the job is running");
        assert_ne!(unsafe { libc::getsid(job) }, unsafe { libc::getsid(shell as i32) }, "the job runs in a session of its own");
        let owner = terminals.panes.lock().unwrap()["escape:shell"].group.owner().cloned().expect("a supervised launch");
        terminals.kill_and_wait_confirmed("escape:shell", Duration::from_secs(10)).unwrap();
        assert!(!owner.pending(), "the supervisor proved the launch empty");
        assert!(gone(job) && gone(shell as i32), "the escaped job and the shell are gone");
        assert!(terminals.owned_groups().is_empty());
    }

    /// #467: the shell exiting is not the launch ending. What it left
    /// running stays owned, for Stop All to end.
    #[test]
    fn a_shell_that_exits_leaves_its_jobs_owned_until_they_are_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        // Off the terminal too, so the pane ends with its shell and only the
        // launch's ownership outlives it.
        let command = r#"sh -c 'setsid sh -c "echo \$\$ > escaped; exec sleep 300" </dev/null >/dev/null 2>&1 & sleep 1; exit 3'"#;
        terminals.spawn(sink, "exits:shell", PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some(command), env: &[] }).unwrap();
        let job = escaped(&dir);
        wait_for("the shell's exit", || !terminals.is_running("exits:shell"));
        std::thread::sleep(Duration::from_millis(300));
        assert!(!gone(job), "the job runs on after its shell");
        assert!(!terminals.owned_groups().is_empty(), "the launch is still owned");
        let helper = terminals.groups.lock().unwrap().iter().find_map(|(id, group)| (id == "exits:shell").then(|| group.owner().unwrap().supervisor_for_test().unwrap())).unwrap();
        assert_eq!(terminals.owned_groups(), [helper], "a reaped shell's pid is not reported: it may be reused");
        assert!(terminals.census_groups().is_empty(), "Stop All has no pid to recheck for a supervised launch");
        terminals.stop_owned_groups(Duration::from_secs(10));
        assert!(gone(job), "Stop All ended it");
        assert!(terminals.owned_groups().is_empty());
    }

    /// A supervised launch is signalled as main signals one: a closed pane
    /// gets one TERM and [`TERMINATE_GRACE`] before KILL, and Stop forces
    /// KILL after [`TERM_GRACE`]. A TERM sent on every supervisor tick ran a
    /// shell's trap again and again, and a KILL at 400 ms whatever the
    /// caller cut a closed pane's shutdown short (#943's action restart).
    #[test]
    fn a_closed_terminal_gets_one_term_and_the_whole_grace_and_stop_still_forces() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terms = dir.path().join("terms");
        // Its shutdown takes longer than Stop's grace, and well within a closed pane's.
        let command = r#"sh -c 'trap "printf t >> terms; sleep 0.8; printf d >> terms; exit 0" TERM; : > ready; while :; do sleep 0.05; done'"#;
        terminals.spawn(sink.clone(), "grace:shell", PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some(command), env: &[] }).unwrap();
        let owner = terminals.panes.lock().unwrap()["grace:shell"].group.owner().cloned().expect("a supervised launch");
        wait_for("the trap to be set", || dir.path().join("ready").exists());
        terminals.kill("grace:shell");
        wait_for("the launch to end", || !owner.pending());
        assert_eq!(std::fs::read_to_string(&terms).unwrap(), "td", "one TERM, and time for the trap to finish");

        // Stop forces: a program that ignores TERM is killed after TERM_GRACE, not TERMINATE_GRACE.
        let command = r#"sh -c 'trap "" TERM; : > stubborn; while :; do sleep 0.05; done'"#;
        terminals.spawn(sink, "force:shell", PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some(command), env: &[] }).unwrap();
        wait_for("the stubborn program", || dir.path().join("stubborn").exists());
        let started = Instant::now();
        assert!(terminals.stop_keep_output("force:shell", Duration::from_secs(10)), "Stop confirmed");
        assert!(started.elapsed() < TERMINATE_GRACE, "Stop forced its KILL after {:?}", started.elapsed());
    }

    fn sleeping(terminals: &Terminals, dir: &tempfile::TempDir, id: &str) -> Arc<supervisor::Owner> {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        terminals.spawn(sink, id, PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 300"), env: &[] }).unwrap();
        terminals.set_title(id, "Long job");
        assert!(terminals.supervised_work().is_empty(), "a running launch can be carried");
        let owner = terminals.panes.lock().unwrap()[id].group.owner().cloned().unwrap();
        owner
    }

    /// #467: losing the channel is not losing the launch for good. The live
    /// helper stops everything and exits with the status only its own
    /// all-child wait finding nothing gives; reaped, that settles it.
    #[test]
    fn a_lost_launch_is_settled_by_its_supervisors_own_proof() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let owner = sleeping(&terminals, &dir, "settles:shell");
        let shell = owner.pid().unwrap() as i32;
        owner.lose_for_test();
        wait_for("the supervisor's proof", || !owner.pending());
        assert!(gone(shell), "the supervisor ended the launch before proving it empty");
        assert!(terminals.supervised_work().is_empty());
        terminals.freeze(Duration::from_secs(2)).map(|_| ()).expect("nothing holds the handover");
        terminals.thaw();
    }

    /// #467 review: on a system without what a supervisor needs (here a
    /// preflight that reports pidfd_open missing), a terminal still opens,
    /// as before the supervisor, and later ones do not try again.
    #[test]
    fn a_terminal_opens_without_a_supervisor_where_the_system_lacks_one() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let spec = || PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 300"), env: &[] };
        supervisor::with_test_fault("preflight-unsupported", || terminals.spawn(sink.clone(), "plain:shell", spec())).unwrap();
        assert!(terminals.is_running("plain:shell"), "the terminal opened");
        assert!(terminals.panes.lock().unwrap()["plain:shell"].group.owner().is_none(), "without a supervisor");
        assert_eq!(terminals.unsupervised.lock().unwrap().as_deref(), Some("pidfd_open"), "the reason is kept for the notice");
        terminals.spawn(sink, "next:shell", spec()).unwrap();
        assert!(terminals.panes.lock().unwrap()["next:shell"].group.owner().is_none(), "later terminals do not try again");
        terminals.kill_all_and_wait_confirmed(&["plain:shell".into(), "next:shell".into()], Duration::from_secs(10)).unwrap();
    }

    /// #467 review: a lost launch whose helper never exits (here stopped)
    /// becomes the reader's to release after the grace, and releasing it
    /// leaves no helper behind.
    #[test]
    fn a_lost_launch_whose_supervisor_never_exits_can_be_released_after_a_while() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let owner = sleeping(&terminals, &dir, "stuck:shell");
        let shell = owner.pid().unwrap() as i32;
        struct Kill(i32);
        impl Drop for Kill { fn drop(&mut self) { unsafe { libc::kill(self.0, libc::SIGKILL); } } }
        let _orphan = Kill(shell);
        let helper = owner.supervisor_for_test().unwrap() as i32;
        unsafe { libc::kill(helper, libc::SIGSTOP); }
        owner.lose_for_test();
        assert_eq!(terminals.release_lost("stuck:shell"), 0, "not at once: it might still settle");
        wait_for("the grace", || owner.lost_for_good());
        assert!(terminals.supervised_work().iter().any(|work| work.id == "stuck:shell" && work.lost));
        assert_eq!(terminals.release_lost("stuck:shell"), 1);
        wait_for("the stopped helper to be killed and reaped", || gone(helper));
        assert!(terminals.supervised_work().is_empty());
    }

    /// #467/#765: a launch whose supervisor died cannot be settled by anything
    /// the runtime observes. It holds the handover, is named, by its pane,
    /// for the reader, is never let go of by itself, and only the reader's
    /// explicit release (Update now / Restart now naming it) clears it.
    #[test]
    fn a_launch_lost_for_good_holds_the_handover_until_the_reader_releases_it() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let owner = sleeping(&terminals, &dir, "lost:shell");
        let _running = sleeping(&terminals, &dir, "running:shell");
        let shell = owner.pid().unwrap() as i32;
        struct Kill(i32);
        impl Drop for Kill { fn drop(&mut self) { unsafe { libc::kill(self.0, libc::SIGKILL); } } }
        let _orphan = Kill(shell);
        // Killed outright, the supervisor ends nothing: its shell runs on.
        unsafe { libc::kill(owner.supervisor_for_test().unwrap() as i32, libc::SIGKILL); }
        wait_for("the dead supervisor to be reaped", || owner.lost_for_good());
        std::thread::sleep(Duration::from_millis(200));
        assert!(owner.pending(), "nothing the runtime observes settles it");
        assert!(!gone(shell), "its shell runs on, unowned");
        assert_eq!(terminals.supervised_work(), [SupervisedWork { id: "lost:shell".into(), title: "Long job".into(), lost: true }]);
        let error = terminals.freeze(Duration::from_secs(2)).map(|_| ()).unwrap_err();
        assert!(error.is::<SupervisedTerminals>(), "{error:#}");
        assert!(!*terminals.frozen.lock().unwrap(), "a refused freeze lets terminals open again");
        assert_eq!(terminals.release_lost("running:shell"), 0, "a running launch is never released");
        assert_eq!(terminals.release_lost("lost:shell"), 1);
        assert!(!owner.pending() && terminals.supervised_work().is_empty());
        terminals.freeze(Duration::from_secs(2)).map(|_| ()).expect("released, it holds nothing up");
        terminals.thaw();
        terminals.stop_owned_groups(Duration::from_secs(10));
    }
}

#[cfg(test)]
mod tests {
    thread_local! {
        static REMOTE_CAPACITY_WAIT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    }
    pub(super) fn remote_capacity_wait() {
        let hook = REMOTE_CAPACITY_WAIT.with(|hook| hook.borrow_mut().take());
        if let Some(hook) = hook { hook(); }
    }

    #[test]
    fn scoped_stop_retains_removed_shell_ownership_without_vetoing_other_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let sink = Arc::new(crate::sink::BroadcastSink::new(32));
        let spec = || PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 60"), env: &[] };
        terminals.spawn(sink.clone(), "failed:shell", spec()).unwrap();
        terminals.spawn(sink, "other:shell", spec()).unwrap();
        let failure = terminals.inspection_failure_for_test("failed:shell");
        failure.store(true, Ordering::SeqCst);
        assert!(terminals.kill_and_wait_confirmed("failed:shell", Duration::ZERO).is_err());
        assert!(!terminals.is_live("failed:shell"));
        assert_eq!(terminals.session_pane_ids("failed", &[]), ["failed:shell"]);
        assert!(terminals.kill_all_and_wait_confirmed(&terminals.session_pane_ids("failed", &[]), Duration::ZERO).is_err());
        terminals.kill_and_wait_confirmed("other:shell", Duration::from_secs(5)).unwrap();
        assert!(!terminals.owned_groups().is_empty(), "unrelated stop must not drop failed ownership");
        failure.store(false, Ordering::SeqCst);
        terminals.kill_all_and_wait_confirmed(&terminals.session_pane_ids("failed", &[]), Duration::from_secs(5)).unwrap();
    }

    // The strict census is not applied on macOS, which keeps main's leader-group stop.
    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn disappearing_census_member_cannot_retire_a_session_with_a_forked_successor() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("churn.py");
        std::fs::write(&script, r#"import os,signal,time,json
os.setsid()
sid=os.getsid(0)
if os.fork(): os._exit(0)
os.setpgid(0,0)
signal.signal(signal.SIGHUP,signal.SIG_IGN)
signal.signal(signal.SIGTERM,signal.SIG_IGN)
open('sample.json','w').write(json.dumps([sid,os.getpid()]))
while not os.path.exists('fork-now'): time.sleep(.005)
if os.fork(): os._exit(0)
open('successor','w').write(str(os.getpid()))
time.sleep(60)
"#).unwrap();
        let mut leader = std::process::Command::new("python3").arg(&script).current_dir(dir.path())
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().unwrap();
        let until = Instant::now() + Duration::from_secs(10);
        let sample: Vec<u32> = loop {
            if let Some(value) = std::fs::read(dir.path().join("sample.json")).ok().and_then(|bytes|serde_json::from_slice(&bytes).ok()) { break value; }
            assert!(Instant::now() < until,"fixture did not publish sample");
            std::thread::sleep(Duration::from_millis(5));
        };
        assert!(leader.wait().unwrap().success());
        let (sid, member) = (sample[0], sample[1]);
        struct Cleanup(u32);
        impl Drop for Cleanup { fn drop(&mut self) { unsafe { libc::kill(-(self.0 as i32),libc::SIGKILL); } } }
        let _cleanup = Cleanup(member);
        assert!(!group_alive(sid), "original group must already be gone");
        let owned = Arc::new(OwnedGroup::new(Some(sid)));
        // Stable/current sample remains owned before triggering the barrier.
        assert_eq!(owned.pid_with(|sid|session_jobs_from_pids(sid,vec![member as i32])),Some(sid));
        let observed = owned.pid_with(|sid| {
            // Census has captured A. Allow A to fork B, exit and be reaped
            // before the metadata phase. No timing guess chooses the race.
            std::fs::write(dir.path().join("fork-now"),b"go").unwrap();
            loop {
                if std::fs::read_to_string(dir.path().join("successor")).ok().and_then(|s|s.parse::<i32>().ok()).is_some() && unsafe { libc::getsid(member as i32) } < 0 { break; }
                assert!(Instant::now() < until,"sampled member did not exit after forking");
                std::thread::sleep(Duration::from_millis(5));
            }
            session_jobs_from_pids(sid,vec![member as i32])
        });
        assert_eq!(observed,Some(sid),"a churning sample retired ownership of the live successor");
        let successor: i32 = std::fs::read_to_string(dir.path().join("successor")).unwrap().parse().unwrap();
        assert_eq!(unsafe { libc::getsid(successor) },sid as i32);
        assert_eq!(owned.pid_with(|_|anyhow::bail!("injected census failure")),Some(sid));
        let stopping = StoppingPane { id: "churning-census".into(), group: owned.clone() };
        assert!(!stopping.wait(Duration::ZERO), "bounded stop confirmed a live successor");
        owned.signal(true);
        let until = Instant::now() + Duration::from_secs(10);
        while owned.pid().is_some() {
            owned.signal(true);
            assert!(Instant::now() < until,"owned successor did not terminate");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(stopping.wait(Duration::ZERO));
        // Stable-empty retires permanently; later samples cannot reacquire it.
        assert_eq!(owned.pid_with(|_|panic!("retired identity was inspected again")),None);
    }

    use super::*;

    #[cfg(unix)]
    #[test]
    fn phase2_collaboration_v2_raw_configure_releases_admission_after_partial_write_and_flush() {
        use crate::remote::collab::v2::{Snapshot, Permit, Action};
        use std::sync::mpsc;
        struct PartialWriter {
            bytes: Arc<Mutex<Vec<u8>>>,
            step: usize,
            flush_wait: bool,
        }
        impl Write for PartialWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.step += 1;
                if self.step == 2 { return Err(std::io::ErrorKind::WouldBlock.into()); }
                let count = if self.step == 1 { bytes.len().min(3) } else { bytes.len() };
                self.bytes.lock().unwrap().extend_from_slice(&bytes[..count]);
                Ok(count)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                if self.flush_wait { self.flush_wait = false; return Err(std::io::ErrorKind::WouldBlock.into()); }
                Ok(())
            }
        }
        for change in ["revision", "source", "generation", "attachment", "launch", "valid", "flush-revision", "flush-valid", "v1"] {
            let dir = tempfile::tempdir().unwrap();
            let terminals = Arc::new(Terminals::new());
            let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
            pane(&terminals, &sink, &dir, "raw", "sleep 600");
            let pid = terminals.pid("raw");
            let rpc = crate::remote::server::WorkspaceRpc::new(dir.path(), 1, sink.clone(), terminals.clone(), None).unwrap();
            let policy = rpc.collab.clone();
            let policy_dir = tempfile::tempdir().unwrap(); policy.runtime_policy.bind(policy_dir.path(), 1).unwrap();
            let snapshot = |revision: &str, source: &str| -> Snapshot { serde_json::from_value(serde_json::json!({"v":2,"revision":revision,"members":[{"userId":"guest","role":"manager","canApprove":true,"approvalSource":"explicit", "writeSource":source}]})).unwrap() };
            if change != "v1" { policy.install_v2(snapshot("1", "explicit")).unwrap(); }
            let (peer, _notifications) = crate::remote::server::Peer::for_user("raw-attachment".into(), crate::remote::protocol::Authority::Manage, Some("guest".into()));
            let permit = Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp_for_peer("guest", &peer), Action::Configure).for_peer(&peer);
            let bytes = Arc::new(Mutex::new(Vec::new()));
            let captured = bytes.clone();
            let flush_wait = change.starts_with("flush-");
            terminals.wrap_input_for_test("raw", move |_| Box::new(PartialWriter { bytes: captured, step: if flush_wait { 2 } else { 0 }, flush_wait }));
            let reached = Arc::new(AtomicBool::new(false)); let observed = reached.clone();
            let replacement = Arc::new(Mutex::new(None)); let saved = replacement.clone();
            let attached_peer = peer.clone();
            let (writing, cwd) = (terminals.clone(), dir.path().to_path_buf());
            if change != "v1" {
                REMOTE_CAPACITY_WAIT.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
                    observed.store(true, Ordering::SeqCst);
                    let (done, completed) = mpsc::channel();
                    let update = std::thread::spawn(move || {
                        match change {
                            "revision" | "flush-revision" => { policy.install_v2(snapshot("2", "explicit")).unwrap(); }
                            "source" => { policy.install_v2(snapshot("2", "implicit")).unwrap(); }
                            "generation" => { let _guard = policy.enter_admission(); policy.runtime_policy.set_generation(2); }
                            "attachment" => rpc.disconnect(&attached_peer),
                            "launch" => {
                                writing.begin_stop("raw").unwrap();
                                writing.spawn(sink, "raw", PaneSpec { cwd: cwd.to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 600"), env: &[] }).unwrap();
                                *saved.lock().unwrap() = writing.pid("raw");
                            }
                            "valid" | "flush-valid" => { let _guard = policy.enter_admission(); }
                            _ => unreachable!(),
                        }
                        done.send(()).unwrap();
                    });
                    completed.recv_timeout(Duration::from_secs(3)).expect("raw policy admission held over capacity/flush wait");
                    update.join().unwrap();
                })));
            }
            let result = terminals.write_remote("raw", b"one complete frame", &crate::data_privacy::Ticket::default(), Some(&permit), pid);
            let delivered = bytes.lock().unwrap().clone();
            if matches!(change, "valid" | "flush-valid" | "v1") {
                assert!(result.unwrap());
                assert_eq!(delivered, b"one complete frame", "{change}: duplicated retry");
                assert_eq!(terminals.pid("raw"), pid);
            } else {
                assert!(result.is_err(), "{change}");
                assert_eq!(delivered, if flush_wait { b"one complete frame".to_vec() } else { b"one".to_vec() }, "{change}: bytes after revocation");
                if change == "launch" {
                    assert_eq!(terminals.pid("raw"), *replacement.lock().unwrap(), "old failure retired replacement");
                    assert!(terminals.pid("raw").is_some());
                } else { assert!(terminals.pid("raw").is_none(), "uncertain original launch was reusable"); }
            }
            assert_eq!(reached.load(Ordering::SeqCst), change != "v1");
            terminals.kill_all();
        }
    }

    #[cfg(unix)]
    #[test]
    fn phase2_collaboration_v2_raw_real_full_pipe_rechecks_explicit_permit_and_valid_retry() {
        use crate::remote::collab::{Collaboration, v2::{Snapshot, Permit, Action}};
        for revoke in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let terminals = Arc::new(Terminals::new());
            let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
            let (tap, output) = collector(); terminals.attach("main", "full", "test", tap);
            pane(&terminals, &sink, &dir, "full", "sh -c 'stty raw -echo; printf full-ready; while [ ! -f release ]; do sleep 0.01; done; cat > received'");
            read_until(&output, "full-ready");
            let pid = terminals.pid("full");
            let policy = Arc::new(Collaboration::new());
            let policy_dir = tempfile::tempdir().unwrap(); policy.runtime_policy.bind(policy_dir.path(), 1).unwrap();
            let snapshot = |revision: &str| -> Snapshot { serde_json::from_value(serde_json::json!({"v":2,"revision":revision,"members":[{"userId":"guest","role":"manager","canApprove":true,"approvalSource":"explicit", "writeSource":"explicit"}]})).unwrap() };
            policy.install_v2(snapshot("1")).unwrap();
            let permit = Permit::new(policy.clone(), "guest", policy.runtime_policy.stamp("guest"), Action::Configure);
            struct CountWriter { inner: Box<dyn Write + Send>, written: Arc<AtomicU64> }
            impl Write for CountWriter {
                fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                    let count = self.inner.write(bytes)?; self.written.fetch_add(count as u64, Ordering::SeqCst); Ok(count)
                }
                fn flush(&mut self) -> std::io::Result<()> { self.inner.flush() }
            }
            let written = Arc::new(AtomicU64::new(0)); let counted = written.clone();
            terminals.wrap_input_for_test("full", move |inner| Box::new(CountWriter { inner, written: counted }));
            let at_wait = Arc::new(AtomicU64::new(0)); let paused = at_wait.clone();
            let observed = written.clone(); let cwd = dir.path().to_path_buf();
            REMOTE_CAPACITY_WAIT.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
                paused.store(observed.load(Ordering::SeqCst), Ordering::SeqCst);
                assert!(paused.load(Ordering::SeqCst) > 0, "expected physical partial progress before WouldBlock");
                let (done, completed) = std::sync::mpsc::channel();
                let update = std::thread::spawn(move || {
                    if revoke { policy.install_v2(snapshot("2")).unwrap(); }
                    else { let _guard = policy.enter_admission(); }
                    done.send(()).unwrap();
                });
                completed.recv_timeout(Duration::from_secs(3)).expect("policy cannot change with real pipe full"); update.join().unwrap();
                if !revoke { std::fs::write(cwd.join("release"), "").unwrap(); }
            })));
            let data = vec![b'x'; 2 * 1024 * 1024];
            let result = terminals.write_remote("full", &data, &crate::data_privacy::Ticket::default(), Some(&permit), pid);
            assert!(at_wait.load(Ordering::SeqCst) > 0 && at_wait.load(Ordering::SeqCst) < data.len() as u64);
            if revoke {
                assert!(result.is_err());
                assert_eq!(written.load(Ordering::SeqCst), at_wait.load(Ordering::SeqCst), "remainder reached revoked real launch");
                assert!(terminals.pid("full").is_none());
            } else {
                assert!(result.unwrap()); assert_eq!(written.load(Ordering::SeqCst), data.len() as u64);
                let until = Instant::now() + Duration::from_secs(3);
                while std::fs::read(dir.path().join("received")).unwrap_or_default().len() != data.len() {
                    assert!(Instant::now() < until, "real raw child never received the full retry"); std::thread::sleep(Duration::from_millis(5));
                }
                assert_eq!(std::fs::read(dir.path().join("received")).unwrap(), data);
            }
            terminals.kill_all();
        }
    }

    #[test]
    fn mobile_input_permit_cannot_target_a_replacement_terminal_process() {
        let sink = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let home = tempfile::tempdir().unwrap();
        let path = home.path().to_str().unwrap();
        let env = vec![("HOME".to_string(),path.to_string()),("ZDOTDIR".to_string(),path.to_string())];
        // `spawn` puts its own `exec` before the command. With one written
        // here too the shell was given `exec exec /bin/cat`, which zsh runs
        // and bash and sh refuse (exit 127): under those the pane's program
        // was gone within milliseconds, and a write that came after it was
        // refused, whichever process it named (PRO-513).
        let spec = || PaneSpec { cwd:path,cols:80,rows:24,command:Some("/bin/cat"),env:&env };
        terminals.spawn(sink.clone(),"mobile-process",spec()).unwrap();
        let original = terminals.panes().into_iter().find(|pane|pane.id == "mobile-process").unwrap().pid.unwrap();
        let first = terminals.write_for_process("mobile-process",original,b"first\n");
        assert!(first.is_ok(), "{first:?}");
        terminals.kill_all();
        terminals.spawn(sink,"mobile-process",spec()).unwrap();
        let replacement = terminals.panes().into_iter().find(|pane|pane.id == "mobile-process").unwrap().pid.unwrap();
        assert_ne!(original,replacement);
        assert!(terminals.write_for_process("mobile-process",original,b"stale\n").is_err());
        let current = terminals.write_for_process("mobile-process",replacement,b"current\n");
        assert!(current.is_ok(), "{current:?}; the pane: {:?}", terminals.panes().into_iter().find(|pane|pane.id == "mobile-process").map(|pane|(pane.pid,pane.running)));
        terminals.kill_all();
    }

    #[test]
    fn output_is_sent_when_the_program_goes_quiet_not_on_its_next_write() {
        let sink = Arc::new(crate::sink::BroadcastSink::new(64));
        let (sent, received) = std::sync::mpsc::channel::<Vec<u8>>();
        let sent = Mutex::new(sent);
        sink.listen(
            "pty_data",
            Box::new(move |payload| {
                if let Ok(data) = serde_json::from_str::<PtyData>(payload) {
                    let _ = sent.lock().unwrap().send(base64::engine::general_purpose::STANDARD.decode(data.data).unwrap());
                }
            }),
        );
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        // The pauses end each earlier batch, so the last piece opens a batch
        // of its own, and then the program writes nothing more for minutes.
        let command = "sh -c 'printf a; sleep 1; printf b; sleep 1; printf quiet-end; exec sleep 600'";
        let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some(command), env: &[] };
        terminals.spawn(sink, "quiet", spec).unwrap();
        let mut output = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(60);
        while !String::from_utf8_lossy(&output).contains("quiet-end") {
            let chunk = received
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|_| panic!("output held back while the program is quiet: {:?}", String::from_utf8_lossy(&output)));
            output.extend(chunk);
        }
        let stats = terminals.stats();
        assert_eq!((stats.panes, stats.running), (1, 1));
        assert_eq!(stats.data_bytes as usize, output.len());
        assert_eq!(stats.scrollback_bytes, output.len());
        assert!(stats.data_events >= 3, "{stats:?}");
        terminals.kill_all();
        assert_eq!(terminals.stats().panes, 0);
    }

    /// Collects what a tap is sent.
    fn collector() -> (Tap, std::sync::mpsc::Receiver<Vec<u8>>) {
        let (sent, received) = std::sync::mpsc::channel::<Vec<u8>>();
        let sent = Mutex::new(sent);
        (Box::new(move |bytes| sent.lock().unwrap().send(bytes.to_vec()).is_ok()), received)
    }

    fn read_until(received: &std::sync::mpsc::Receiver<Vec<u8>>, wanted: &str) -> String {
        let mut output = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(60);
        while !String::from_utf8_lossy(&output).contains(wanted) {
            let chunk = received
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|_| panic!("no {wanted:?} in {:?}", String::from_utf8_lossy(&output)));
            output.extend(chunk);
        }
        String::from_utf8_lossy(&output).into_owned()
    }

    #[cfg(unix)]
    #[test]
    fn a_group_proof_handle_survives_pane_retirement_until_owned_processes_exit() {
        let terminals=Terminals::new();
        let sink:Arc<dyn EventSink>=Arc::new(crate::sink::BroadcastSink::new(16));
        let dir=tempfile::tempdir().unwrap();
        // `spawn` puts its own `exec` before the command. Written here too it made `exec exec /bin/sleep 30`,
        // which bash and sh refuse: under those the group's process was gone before the stop below, and the
        // test passed with nothing left to stop (0.17 s under bash against 0.6 s under zsh).
        pane(&terminals,&sink,&dir,"proof-group","/bin/sleep 30");
        let proof=terminals.group_handle("proof-group").unwrap();
        assert!(proof.pid().is_some());
        let stopping=terminals.begin_stop("proof-group").unwrap();
        assert!(terminals.pid("proof-group").is_none());
        assert!(stopping.wait(Duration::from_secs(3)));
        assert!(proof.pid().is_none());
    }

    fn pane(terminals: &Terminals, sink: &Arc<dyn EventSink>, dir: &tempfile::TempDir, id: &str, command: &str) {
        let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some(command), env: &[] };
        terminals.spawn(sink.clone(), id, spec).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_tap_gets_what_was_printed_before_it_attached_and_everything_after_exactly_once() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        // Attached before the pane exists: a view can mount before its spawn lands.
        let (early, early_output) = collector();
        terminals.attach("main", "pane", "view", early);
        pane(&terminals, &sink, &dir, "pane", "sh -c 'printf one-; sleep 2; printf two-; sleep 2; printf three; exec sleep 600'");
        assert!(read_until(&early_output, "one-").ends_with("one-"));

        // A second view takes over: it starts with the scrollback, then follows.
        let (late, late_output) = collector();
        terminals.attach("main", "pane", "view", late);
        let seen = read_until(&late_output, "three");
        assert!(seen.contains("one-two-three"), "{seen:?}");
        assert_eq!(seen.matches("one-").count(), 1, "{seen:?}");
        // The first one was replaced, not doubled.
        assert!(early_output.try_recv().is_err());

        // The view goes; the pane keeps its slot. Both go: nothing is kept.
        terminals.detach("pane", "view");
        assert_eq!(terminals.taps.lock().unwrap().len(), 1);
        terminals.kill_all();
        assert!(terminals.taps.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn output_batches_keep_their_read_size_across_later_resizes() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let send = Mutex::new(send);
        terminals.attach_sized("main", "sized", "view", Box::new(move |bytes, size| send.lock().unwrap().send((bytes.to_vec(), size)).is_ok()));
        pane(&terminals, &sink, &dir, "sized", "sh -c 'stty -echo; printf READY; read one; printf OLD30; read two; printf NEW18; exec sleep 600'");
        let until = |wanted: &str| {
            let mut data = String::new();
            let mut sizes = Vec::new();
            while !data.contains(wanted) {
                let (bytes, size) = receive.recv_timeout(Duration::from_secs(60)).unwrap();
                data.push_str(&String::from_utf8_lossy(&bytes));
                sizes.push(size.unwrap());
            }
            sizes
        };
        assert!(until("READY").iter().all(|size| size.cols == 80));
        terminals.resize("sized", 30, 12).unwrap();
        terminals.write("sized", b"one\n").unwrap();
        let in_transit = until("OLD30");
        terminals.resize("sized", 18, 8).unwrap();
        terminals.write("sized", b"two\n").unwrap();
        assert!(until("NEW18").iter().all(|size| *size == OutputSize { cols: 18, rows: 8 }));
        assert!(in_transit.iter().all(|size| *size == OutputSize { cols: 30, rows: 12 }));
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn resizing_drains_an_unread_redraw_then_completes_without_more_program_output() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let send = Mutex::new(send);
        terminals.attach_sized("main", "unread", "view", Box::new(move |bytes, size| send.lock().unwrap().send((bytes.to_vec(), size.unwrap())).is_ok()));
        pane(&terminals, &sink, &dir, "unread", r#"sh -c 'stty -echo; printf READY; read key; printf "\r\r\033[JPROMPTMARK@clean-macos-vm terminalx-project echo pending"; exec sleep 600'"#);
        loop {
            if receive.recv_timeout(Duration::from_secs(60)).unwrap().0.windows(5).any(|part| part == b"READY") { break; }
        }
        terminals.resize("unread", 30, 12).unwrap();
        loop {
            let (bytes, size) = receive.recv_timeout(Duration::from_secs(60)).unwrap();
            if bytes.is_empty() && size == (OutputSize { cols: 30, rows: 12 }) { break; }
        }
        let reader = terminals.panes.lock().unwrap()["unread"].reader.clone();
        let mut gate = reader.lock().unwrap();
        terminals.write("unread", b"go\n").unwrap();
        let old = b"\r\r\x1b[JPROMPTMARK@clean-macos-vm terminalx-project echo pending";
        let fd = terminals.panes.lock().unwrap()["unread"].master.as_raw_fd().unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        while unread_output(fd).unwrap() < old.len() {
            assert!(Instant::now() < deadline, "the previous redraw was not queued in the PTY");
            std::thread::sleep(Duration::from_millis(1));
        }
        {
            let handles = ResizeHandles::from_pane(&terminals.panes.lock().unwrap()["unread"]);
            resize_with_reader(&handles, gate.as_mut(), OutputSize { cols: 18, rows: 8 }).unwrap();
        }
        drop(gate);
        let mut drained = Vec::new();
        loop {
            let (bytes, size) = receive.recv_timeout(Duration::from_secs(60)).unwrap();
            if size == (OutputSize { cols: 18, rows: 8 }) {
                assert!(bytes.is_empty(), "the silent program should only receive a size completion");
                break;
            }
            assert_eq!(size, OutputSize { cols: 30, rows: 12 });
            drained.extend(bytes);
        }
        assert_eq!(drained, old);
        assert!(receive.recv_timeout(Duration::from_millis(50)).is_err());
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn resizing_does_not_wait_for_a_blocked_emitter_or_a_full_read_queue() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Arc::new(Terminals::new());
        let dir = tempfile::tempdir().unwrap();
        let (started, entered) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        let released = Mutex::new(released);
        let started = Mutex::new(Some(started));
        terminals.attach_sized("main", "blocked", "view", Box::new(move |bytes, _| {
            if bytes.windows(5).any(|part| part == b"READY") {
                if let Some(started) = started.lock().unwrap().take() {
                    started.send(()).unwrap();
                    released.lock().unwrap().recv().unwrap();
                }
            }
            true
        }));
        pane(&terminals, &sink, &dir, "blocked", "sh -c 'stty -echo; printf READY; read key; head -c 2097152 /dev/zero; exec sleep 600'");
        entered.recv_timeout(Duration::from_secs(60)).unwrap();
        terminals.write("blocked", b"go\n").unwrap();
        let output = terminals.panes.lock().unwrap()["blocked"].output.clone();
        let deadline = Instant::now() + Duration::from_secs(60);
        while output.has_read_room() {
            assert!(Instant::now() < deadline, "the read queue did not fill");
            std::thread::sleep(Duration::from_millis(1));
        }
        let (done, result) = std::sync::mpsc::channel();
        let resizing = terminals.clone();
        std::thread::spawn(move || { done.send(resizing.resize("blocked", 30, 8)).unwrap(); });
        let resized = result.recv_timeout(Duration::from_secs(5));
        release.send(()).unwrap(); // Release even when the assertion fails.
        assert!(resized.expect("resize waited on the blocked emitter").is_ok());
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn two_windows_each_get_a_panes_output_and_one_leaving_does_not_cut_the_other_off() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        pane(&terminals, &sink, &dir, "pane", "sh -c 'printf one-; sleep 2; printf two-; sleep 2; printf three; exec sleep 600'");
        let (main, main_output) = collector();
        terminals.attach("main", "pane", "main-view", main);
        // The floating window shows the same terminal: a second view, not a replacement.
        let (floating, floating_output) = collector();
        terminals.attach("floating", "pane", "floating-view", floating);
        assert_eq!(terminals.stats().views, 2);
        for output in [&main_output, &floating_output] {
            let seen = read_until(output, "two-");
            assert_eq!(seen.matches("one-").count(), 1, "{seen:?}");
        }

        // One window's report or detach is its own: the other's token names nothing of it.
        terminals.ack("pane", "floating-view", 4);
        assert_eq!(terminals.tap_slot("pane").0.lock().unwrap().0.iter().find(|view| view.window == "main").unwrap().drawn, 0);

        // The floating window is loaded afresh: only its views go.
        terminals.detach_window("floating");
        assert_eq!(terminals.stats().views, 1);
        let seen = read_until(&main_output, "three");
        assert_eq!(seen.matches("three").count(), 1, "{seen:?}");
        assert!(floating_output.try_recv().is_err(), "a detached window was still sent output");

        terminals.detach("pane", "main-view");
        assert_eq!(terminals.stats().views, 0);
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn a_view_that_detaches_and_attaches_again_still_gets_the_panes_later_output() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let (first, first_output) = collector();
        terminals.attach("main", "pane", "view", first);
        pane(&terminals, &sink, &dir, "pane", "sh -c 'printf one-; sleep 2; printf two-; sleep 2; printf three-; sleep 2; printf four; exec sleep 600'");
        read_until(&first_output, "one-");

        // The instance is disposed and made again (a tab's terminal dropped and shown again).
        terminals.detach("pane", "view");
        let (second, second_output) = collector();
        terminals.attach("main", "pane", "view", second);
        assert!(read_until(&second_output, "two-").contains("one-two-"));

        // The page is reloaded: every view goes at once, and the new page's attach.
        terminals.detach_window("main");
        let (third, third_output) = collector();
        terminals.attach("main", "pane", "view", third);
        let seen = read_until(&third_output, "four");
        assert!(seen.contains("one-two-three-four"), "{seen:?}");
        assert!(second_output.try_recv().is_err());
        terminals.kill_all();
    }

    #[test]
    fn a_view_stays_attached_when_the_process_in_its_pane_is_replaced() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let (view, output) = collector();
        terminals.attach("main", "pane", "view", view);
        pane(&terminals, &sink, &dir, "pane", "sh -c 'printf first; exec sleep 600'");
        read_until(&output, "first");
        terminals.kill_and_wait("pane", Duration::from_secs(5));
        pane(&terminals, &sink, &dir, "pane", "sh -c 'printf second; exec sleep 600'");
        read_until(&output, "second");
        terminals.kill_all();
        // The view is still there, so its slot is.
        assert_eq!(terminals.taps.lock().unwrap().len(), 1);
        terminals.detach("pane", "view");
        assert!(terminals.taps.lock().unwrap().is_empty());
    }

    #[test]
    fn a_tap_whose_receiver_is_gone_is_dropped() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let (tap, output) = collector();
        drop(output);
        terminals.attach("main", "pane", "view", tap);
        pane(&terminals, &sink, &dir, "pane", "sh -c 'printf hello; exec sleep 600'");
        let deadline = Instant::now() + Duration::from_secs(60);
        while !terminals.tap_slot("pane").0.lock().unwrap().0.is_empty() {
            assert!(Instant::now() < deadline, "a dead tap is still attached");
            std::thread::sleep(Duration::from_millis(20));
        }
        terminals.kill_all();
    }

    /// A view that counts what it is sent, on a pane that prints 64 MB as fast as the PTY carries it.
    #[cfg(unix)]
    fn flood(terminals: &Terminals, dir: &tempfile::TempDir) -> impl Fn() -> u64 {
        flood_of(terminals, dir, "head -c 67108864 /dev/zero | tr \"\\0\" x")
    }

    /// The same, of a program that never stops printing.
    #[cfg(unix)]
    fn endless_flood(terminals: &Terminals, dir: &tempfile::TempDir) -> impl Fn() -> u64 {
        flood_of(terminals, dir, "tr \"\\0\" x < /dev/zero")
    }

    // A POSIX `sh` and `/dev/zero`: the flood tests run where both are.
    #[cfg(unix)]
    fn flood_of(terminals: &Terminals, dir: &tempfile::TempDir, program: &str) -> impl Fn() -> u64 {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let received = Arc::new(AtomicU64::new(0));
        let count = received.clone();
        terminals.attach("main", "pane", "view", Box::new(move |bytes| {
            count.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            true
        }));
        pane(terminals, &sink, dir, "pane", &format!("sh -c '{program}; exec sleep 600'"));
        move || received.load(Ordering::Relaxed)
    }

    /// Wait until the pane is being held for its view: nothing more is sent for a while.
    #[cfg(unix)]
    fn until_held(sent: &impl Fn() -> u64) -> u64 {
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut last = sent();
        let mut still = Instant::now();
        // However slow the shell is to start, the flood itself never pauses this long.
        while last == 0 || still.elapsed() < Duration::from_millis(300) {
            assert!(Instant::now() < deadline, "the pane never settled; {last} bytes sent");
            std::thread::sleep(Duration::from_millis(20));
            let now = sent();
            if now != last {
                last = now;
                still = Instant::now();
            }
        }
        last
    }

    #[cfg(unix)]
    const TOTAL: u64 = 64 * 1024 * 1024;
    #[cfg(unix)]
    const WINDOW: u64 = (FLOW_HIGH + 16 * MAX_CHUNK) as u64;

    #[cfg(unix)]
    #[test]
    fn a_pane_far_ahead_of_its_view_is_not_read_until_the_view_catches_up() {
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let sent = flood(&terminals, &dir);

        // The view draws nothing: the pane is held about a megabyte in.
        let held = until_held(&sent);
        assert!(held > FLOW_HIGH as u64 && held < WINDOW, "sent {held} bytes to a view that drew none");
        assert!(terminals.stats().unacked_bytes > FLOW_HIGH);

        // The view catches up: the pane moves on, and is held again that much further.
        terminals.ack("pane", "view", held);
        let ahead = until_held(&sent) - held;
        assert!(ahead > FLOW_HIGH as u64 && ahead < WINDOW, "{ahead} bytes ahead of a view that drew {held}");

        // The same total said twice, or an older one arriving late, changes nothing.
        terminals.ack("pane", "view", held);
        terminals.ack("pane", "view", held / 2);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(sent() - held, ahead);
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn a_view_that_goes_silent_never_hangs_the_program_and_is_under_control_again_when_it_speaks() {
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        // It never stops printing, so whatever this test waits for cannot be missed by the program finishing first.
        let sent = endless_flood(&terminals, &dir);
        let held = until_held(&sent);

        // The view says nothing more (a frozen window): after the stall the program runs free.
        let deadline = Instant::now() + Duration::from_secs(60);
        while sent() < held + 16 * WINDOW {
            assert!(Instant::now() < deadline, "stuck at {} bytes", sent());
            std::thread::sleep(Duration::from_millis(20));
        }
        // It speaks again, having drawn all of that: the pane is held for it once more.
        let drawn = sent();
        terminals.ack("pane", "view", drawn);
        let ahead = until_held(&sent) - drawn;
        assert!(ahead < WINDOW, "{ahead} bytes ahead of a view that had caught up");
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn a_view_that_was_replaced_cannot_detach_or_answer_for_the_one_that_took_its_place() {
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let sent = endless_flood(&terminals, &dir);
        let held = until_held(&sent);
        // A flood that never started would settle too, and prove nothing below.
        assert!(held > FLOW_HIGH as u64, "the flood never started: {held} bytes sent");

        // A second view of the same pane takes over (the first was disposed, its detach is still on its way).
        let second = Arc::new(AtomicU64::new(0));
        let count = second.clone();
        terminals.attach("main", "pane", "second", Box::new(move |bytes| {
            count.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            true
        }));
        let got = || second.load(Ordering::Relaxed);
        let before = until_held(&got);

        // The first view's late report must not let the pane run ahead of the second...
        terminals.ack("pane", "view", held + 64 * WINDOW);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(got(), before, "a replaced view's report moved the pane on");
        // ...and its late detach must not cut the second one off.
        terminals.detach("pane", "view");
        terminals.ack("pane", "second", before);
        let deadline = Instant::now() + Duration::from_secs(60);
        while got() == before {
            assert!(Instant::now() < deadline, "the second view was detached by the first one's detach");
            std::thread::sleep(Duration::from_millis(20));
        }
        // Its own detach does. A piece that was on its way by then still arrives; with room for more, no other follows.
        terminals.detach("pane", "second");
        let stopped = until_held(&got);
        terminals.ack("pane", "second", stopped);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(got(), stopped, "a detached view is still sent to");
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn bytes_a_view_never_draws_do_not_hold_its_pane_back_for_good() {
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let sent = flood(&terminals, &dir);
        let held = until_held(&sent);

        // A megabyte went missing on the way (the view will never count it), and
        // the view stalls. From then on it reports everything it does get.
        std::thread::sleep(FLOW_STALL + Duration::from_millis(300));
        let lost = held;
        let deadline = Instant::now() + Duration::from_secs(120);
        while sent() < TOTAL {
            assert!(Instant::now() < deadline, "stuck at {} bytes", sent());
            terminals.ack("pane", "view", sent() - lost);
            std::thread::sleep(Duration::from_millis(1));
        }
        // All of it arrived although the totals never matched, and what is still
        // counted as outstanding is at most the missing megabyte.
        terminals.ack("pane", "view", sent() - lost);
        assert!(terminals.stats().unacked_bytes as u64 <= lost);
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn a_panes_exit_is_announced_after_its_last_output_even_when_it_was_being_held() {
        // Enough to be held for a view that draws nothing (more than FLOW_HIGH),
        // and so little more that the rest fits in the reader's queue of 64
        // reads, each perhaps a kilobyte: the program can then finish and exit
        // while the pane is still being held. With more than that left it
        // could not: it would be blocked writing, and there would be no exit
        // to announce early.
        const OUTPUT: u64 = FLOW_HIGH as u64 + 48 * 1024;
        let sink = Arc::new(crate::sink::BroadcastSink::new(64));
        let events = Arc::new(Mutex::new(Vec::<(&'static str, Instant)>::new()));
        let seen = events.clone();
        sink.listen("pty_exit", Box::new(move |_| seen.lock().unwrap().push(("exit", Instant::now()))));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let received = Arc::new(AtomicU64::new(0));
        let (count, seen) = (received.clone(), events.clone());
        terminals.attach("main", "pane", "view", Box::new(move |bytes| {
            let before = count.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            if before == 0 {
                seen.lock().unwrap().push(("first output", Instant::now()));
            }
            if before < OUTPUT && before + bytes.len() as u64 >= OUTPUT {
                seen.lock().unwrap().push(("last output", Instant::now()));
            }
            true
        }));
        let sink: Arc<dyn EventSink> = sink;
        pane(&terminals, &sink, &dir, "pane", &format!("sh -c 'head -c {OUTPUT} /dev/zero | tr \"\\0\" x'"));
        let deadline = Instant::now() + Duration::from_secs(60);
        while !events.lock().unwrap().iter().any(|(what, _)| *what == "exit") {
            assert!(Instant::now() < deadline, "no exit; {} bytes sent", received.load(Ordering::Relaxed));
            std::thread::sleep(Duration::from_millis(20));
        }
        let events = events.lock().unwrap();
        assert_eq!(events.iter().map(|(what, _)| *what).collect::<Vec<_>>(), ["first output", "last output", "exit"]);
        assert!(received.load(Ordering::Relaxed) >= OUTPUT);
        // The pane was held (the view drew nothing), and was let go by the
        // exit, not by the stall: the tail did not wait out those two seconds.
        let took = events[2].1.duration_since(events[0].1);
        assert!(took < FLOW_STALL - Duration::from_millis(500), "the tail waited {took:?}, as long as a stall");
        drop(events);
        terminals.kill_all();
    }

    #[test]
    fn deleting_a_session_kills_its_shells_and_no_one_elses() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        for id in ["s1:a", "s1:b", "s10:a", "tab:s1"] {
            let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 600"), env: &[] };
            terminals.spawn(sink.clone(), id, spec).unwrap();
        }
        terminals.kill_session_shells("s1");
        let mut left: Vec<String> = terminals.panes().into_iter().map(|pane| pane.id).collect();
        left.sort();
        assert_eq!(left, ["s10:a", "tab:s1"]);
        terminals.kill_all();
    }

    /// A shell tab keeps the screen it draws, as an agent's pane does: the
    /// reader can start an agent's CLI in it by hand (#437), and the app reads
    /// that CLI's input box before typing into it (#722).
    #[cfg(unix)]
    #[test]
    fn a_shell_tab_keeps_the_screen_it_draws() {
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let dir = tempfile::tempdir().unwrap();
        let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: None, env: &[] };
        terminals.spawn(sink, "session-a:1", spec).unwrap();
        terminals.write("session-a:1", b"printf 'SCREEN-%s\\n' DRAWN\r").unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        while !terminals.screen("session-a:1", |screen| screen.contents()).unwrap().contains("SCREEN-DRAWN") {
            assert!(Instant::now() < deadline, "the shell's screen never showed what it printed");
            std::thread::sleep(Duration::from_millis(25));
        }
        terminals.resize("session-a:1", 100, 30).unwrap();
        assert_eq!(terminals.screen("session-a:1", |screen| screen.size()).map(|(rows, cols)| (rows.get(), cols.get())), Some((30, 100)));
        assert!(terminals.screen("session-z:9", |_| ()).is_none(), "no pane, no screen");
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn a_shell_is_busy_while_it_runs_a_command_and_not_at_its_prompt() {
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let dir = tempfile::tempdir().unwrap();
        let until = |wanted: bool| {
            let deadline = Instant::now() + Duration::from_secs(10);
            while terminals.is_busy("session-a:1") != wanted && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(25));
            }
            terminals.is_busy("session-a:1")
        };
        pane(&terminals, &sink, &dir, "session-a:1", "sh");
        assert!(!terminals.is_busy("session-z:9"), "a pane that does not exist runs nothing");
        assert!(!until(false), "a shell at its prompt is not busy");
        terminals.write("session-a:1", b"sleep 600\n").unwrap();
        assert!(until(true), "a shell running a command is busy");
        // Ctrl+C ends the command; the shell is at its prompt again.
        terminals.write("session-a:1", &[3]).unwrap();
        assert!(!until(false), "the shell is not busy once the command has ended");
        terminals.kill_all();
        assert!(!terminals.is_busy("session-a:1"));
    }

    /// The pane's first process has ended, and what it started runs on: until that has ended too, no other process
    /// gets the pid the pane goes by.
    #[cfg(windows)]
    #[test]
    fn a_pane_keeps_its_first_processs_pid_while_anything_of_it_runs() {
        use crate::win::process::started;
        // The first ping leaves time to put the shell in the job. The second has a console of its own, and the shell exits.
        let mut shell = std::process::Command::new("cmd").args(["/c", "ping -n 3 127.0.0.1 >nul & start /min ping -n 60 127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        let pid = shell.id();
        pane_jobs::adopt(pid);
        let when = started(pid).unwrap();
        shell.wait().unwrap();
        // The test's own hold on it goes as well.
        drop(shell);
        let members = pane_jobs::members(pid).unwrap().unwrap();
        assert!(!members.is_empty() && !members.contains(&pid), "only what the shell started runs: {members:?}");
        assert_eq!(pane_jobs::alive(pid), Some(true));
        assert_eq!(started(pid), Some(when), "the pid is still the shell's");

        pane_jobs::terminate(pid);
        let deadline = Instant::now() + Duration::from_secs(10);
        while pane_jobs::alive(pid) == Some(true) {
            assert!(Instant::now() < deadline, "the pane never ended");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(pane_jobs::alive(pid), None, "it is let go with the last of its processes");
    }

    /// Closing a terminal asks first only when this says so, and on Windows it never did.
    #[cfg(windows)]
    #[test]
    fn a_windows_shell_is_busy_while_it_runs_a_command_and_not_at_its_prompt() {
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let dir = tempfile::tempdir().unwrap();
        let until = |wanted: bool| {
            let deadline = Instant::now() + Duration::from_secs(20);
            while terminals.is_busy("session-a:1") != wanted && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            terminals.is_busy("session-a:1")
        };
        // No command: the reader's own shell, as a terminal tab opens.
        let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: None, env: &[] };
        terminals.spawn(sink, "session-a:1", spec).unwrap();
        std::thread::sleep(Duration::from_secs(3));
        assert!(!until(false), "a shell at its prompt is not busy");
        // It ends by itself after a few seconds: a test runner may start its tests with Ctrl+C off, and what they start has it off too.
        terminals.write("session-a:1", b"ping -n 6 127.0.0.1\r").unwrap();
        assert!(until(true), "a shell running a command is busy");
        assert!(!until(false), "the shell is not busy once the command has ended");
        terminals.kill_all();
        assert!(!terminals.is_busy("session-a:1"));
    }

    #[test]
    fn shell_tabs_are_listed_with_their_names_for_any_window_and_agent_panes_are_not() {
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(8));
        let dir = tempfile::tempdir().unwrap();
        for id in ["session-a:1", "session-a:2", "session-b:1", "tab:agent"] {
            pane(&terminals, &sink, &dir, id, "cat");
        }
        terminals.set_title("session-a:2", "dev server");
        terminals.set_title("tab:agent", "ignored");
        terminals.set_title("session-z:9", "no such pane");

        let shells = terminals.shells();
        assert_eq!(shells.iter().map(|shell| (shell.id.as_str(), shell.session_id.as_str(), shell.title.as_deref())).collect::<Vec<_>>(), vec![
            ("session-a:1", "session-a", None),
            ("session-a:2", "session-a", Some("dev server")),
            ("session-b:1", "session-b", None),
        ]);
        assert!(shells.iter().all(|shell| !shell.exited && shell.cwd == dir.path().to_str().unwrap()));
        assert!(terminals.shell("tab:agent").is_none());

        // A closed shell is no longer listed, and its name goes with it.
        terminals.kill("session-a:2");
        assert!(terminals.shell("session-a:2").is_none());
        assert_eq!(terminals.shells().len(), 2);
        assert!(!terminals.titles.lock().unwrap().contains_key("session-a:2"));
        terminals.kill_all();
    }

    #[cfg(unix)]
    /// A tab whose agent exits goes on as a shell in the same pane (#437).
    #[test]
    fn a_pane_opened_again_keeps_what_the_program_before_it_printed() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        // A view that was there throughout sees one stream, with nothing repeated.
        let (watching, watched) = collector();
        terminals.attach("main", "pane", "watching", watching);
        pane(&terminals, &sink, &dir, "pane", "sh -c 'printf last-words'");
        read_until(&watched, "last-words");
        let deadline = Instant::now() + Duration::from_secs(60);
        while terminals.is_running("pane") {
            assert!(Instant::now() < deadline, "the program never exited");
            std::thread::sleep(Duration::from_millis(20));
        }
        let created = terminals.opened("pane").unwrap().1;
        let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sh -c 'printf shell-prompt; exec sleep 600'"), env: &[] };
        terminals.respawn(sink.clone(), "pane", spec).unwrap();
        assert!(read_until(&watched, "shell-prompt").matches("last-words").count() == 0, "what a view already drew is not sent to it again");
        // A view that comes later is handed both, in order.
        let (late, seen) = collector();
        terminals.attach("floating", "pane", "late", late);
        let all = read_until(&seen, "shell-prompt");
        assert!(all.find("last-words").unwrap() < all.find("shell-prompt").unwrap(), "{all:?}");
        assert!(terminals.is_running("pane"));
        assert!(terminals.opened("pane").unwrap().1 >= created);
        terminals.kill_all();
    }

    #[cfg(unix)]
    /// Why an agent's CLI exited is in what it printed, not in what the pane
    /// held before it (#663).
    #[test]
    fn what_a_program_printed_is_told_apart_from_what_it_was_handed() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        let (watching, watched) = collector();
        terminals.attach("main", "pane", "watching", watching);
        pane(&terminals, &sink, &dir, "pane", "sh -c 'printf earlier-program'");
        read_until(&watched, "earlier-program");
        let gone = |terminals: &Terminals| {
            let deadline = Instant::now() + Duration::from_secs(60);
            while terminals.is_running("pane") {
                assert!(Instant::now() < deadline, "the program never exited");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        gone(&terminals);
        // The login shell the pane runs it from may say something first.
        let said = |terminals: &Terminals| String::from_utf8(terminals.program_output("pane").unwrap()).unwrap();
        assert!(said(&terminals).ends_with("earlier-program"), "{:?}", said(&terminals));

        let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sh -c 'printf its-own-words; exit 1'"), env: &[] };
        terminals.respawn(sink.clone(), "pane", spec).unwrap();
        read_until(&watched, "its-own-words");
        gone(&terminals);
        // The scrollback has both; the program said only its own, and it is
        // still there to be read once the program has gone.
        let all = String::from_utf8(terminals.read_output("pane").unwrap()).unwrap();
        assert!(all.contains("earlier-program") && all.contains("its-own-words"), "{all:?}");
        let own = said(&terminals);
        assert!(own.ends_with("its-own-words") && !own.contains("earlier-program"), "{own:?}");
        assert!(terminals.program_output("no-such-pane").is_none());
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn a_terminal_says_what_it_has_in_front_and_whether_it_is_read_a_key_at_a_time() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        // The pane's own program, taking the terminal raw itself as a full-screen program does.
        pane(&terminals, &sink, &dir, "s:1", "sh -c 'stty raw -echo; printf ready; exec sleep 600'");
        let (view, output) = collector();
        terminals.attach("main", "s:1", "view", view);
        read_until(&output, "ready");
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let fronts = terminals.fronts();
            assert_eq!(fronts.len(), 1);
            let front = &fronts[0];
            // Nothing was started from it, so its own process has the terminal.
            assert_eq!((front.id.as_str(), front.foreground), ("s:1", front.pid));
            assert!(front.tty.is_some());
            if front.raw {
                break;
            }
            assert!(Instant::now() < deadline, "the terminal never went raw");
            std::thread::sleep(Duration::from_millis(20));
        }
        // A pane whose program has gone has nothing in front.
        terminals.kill_all();
        assert!(terminals.fronts().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn a_key_goes_through_while_the_programs_in_front_are_looked_at() {
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Terminals::new();
        let dir = tempfile::tempdir().unwrap();
        assert!(terminals.fronts_by(|_| panic!("nothing is open")).is_empty());
        for id in ["s:1", "s:2"] {
            let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("cmd.exe"), env: &[] };
            terminals.spawn(sink.clone(), id, spec).unwrap();
        }
        // One look for all of them.
        let mut looks = 0;
        let fronts = terminals.fronts_by(|shells| {
            looks += 1;
            assert_eq!(shells.len(), 2);
            assert!(terminals.panes.try_lock().is_ok(), "the panes are held while the computer's processes are read");
            shells.iter().map(|pid| pid + 1).collect()
        });
        assert_eq!((looks, fronts.len()), (1, 2));
        assert!(fronts.iter().all(|front| front.foreground == front.pid + 1 && front.raw));
        // The real look: each shell is at its prompt, or has the program it starts in front.
        assert_eq!(terminals.fronts().len(), 2);
        terminals.kill_all();
    }

    #[test]
    fn moving_a_shell_keeps_its_process_output_and_input() {
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(8));
        let dir = tempfile::tempdir().unwrap();
        let id = "session-a:dock-move";
        pane(&terminals, &sink, &dir, id, "cat");
        let (view, output) = collector();
        terminals.attach("main", id, "moving", view);
        terminals.write(id, b"before-move\n").unwrap();
        read_until(&output, "before-move");
        let pid = terminals.pid(id);
        assert!(pid.is_some());
        let before = terminals.read_output(id).unwrap();
        for docked in [false, true] {
            assert_eq!(terminals.set_docked(id, docked).unwrap().docked, Some(docked));
            assert_eq!(terminals.pid(id), pid);
            assert!(terminals.is_running(id));
            assert!(terminals.read_output(id).unwrap().starts_with(&before));
        }
        terminals.write(id, b"after-move\n").unwrap();
        read_until(&output, "after-move");
        terminals.kill_all();
        assert!(terminals.docked.lock().unwrap().is_empty());
        assert!(terminals.set_docked(id, true).is_err());
    }

    #[test]
    fn a_name_the_reader_gave_a_shell_is_told_apart_from_the_one_it_was_opened_with() {
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(8));
        let dir = tempfile::tempdir().unwrap();
        for id in ["session-a:1", "session-a:2"] {
            pane(&terminals, &sink, &dir, id, "cat");
            terminals.set_title(id, "Terminal");
        }
        terminals.rename("session-a:2", "dev server");
        assert_eq!(terminals.title("session-a:1"), Some(("Terminal".into(), false)));
        assert_eq!(terminals.title("session-a:2"), Some(("dev server".into(), true)));
        let shells = terminals.shells();
        assert_eq!(shells.iter().map(|shell| shell.renamed).collect::<Vec<_>>(), [false, true]);
        assert!(shells.iter().all(|shell| chrono::DateTime::parse_from_rfc3339(&shell.created).is_ok()));
        // The name goes with the shell.
        terminals.kill("session-a:2");
        assert_eq!(terminals.title("session-a:2"), None);
        assert!(!terminals.renamed.lock().unwrap().contains("session-a:2"));
        terminals.kill_all();
    }

    #[test]
    fn bulk_close_releases_unused_transport_slots() {
        let terminals = Terminals::new();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(8));
        let dir = tempfile::tempdir().unwrap();
        for id in ["unseen", "viewed", "other"] {
            pane(&terminals, &sink, &dir, id, "cat");
        }
        let (tap, _output) = collector();
        terminals.attach("main", "viewed", "view", tap);
        terminals.kill_all_and_wait(&["unseen".into(), "viewed".into()], Duration::from_secs(3));
        let slots = terminals.taps.lock().unwrap();
        assert!(!slots.contains_key("unseen"));
        assert!(slots.contains_key("viewed"), "an attached view owns its slot until it detaches");
        assert!(slots.contains_key("other"));
        drop(slots);
        terminals.detach("viewed", "view");
        assert_eq!(terminals.taps.lock().unwrap().len(), 1);
        terminals.kill_all();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_blocked_input_write_leaves_the_runtime_and_other_panes_responsive() {
        struct BlockedWriter {
            entered: Option<tokio::sync::oneshot::Sender<std::thread::ThreadId>>,
            release: std::sync::mpsc::Receiver<()>,
        }
        impl Write for BlockedWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                if let Some(entered) = self.entered.take() {
                    let _ = entered.send(std::thread::current().id());
                    // A regression must fail rather than hang the test runner.
                    let _ = self.release.recv_timeout(Duration::from_secs(5));
                }
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
        }
        let terminals = Arc::new(Terminals::new());
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(8));
        let dir = tempfile::tempdir().unwrap();
        pane(&terminals, &sink, &dir, "busy", "cat");
        pane(&terminals, &sink, &dir, "other", "cat");
        let (entered, started) = tokio::sync::oneshot::channel();
        let (release, resume) = std::sync::mpsc::channel();
        terminals.panes.lock().unwrap().get("busy").unwrap().input.lock().unwrap().writer = Box::new(BlockedWriter { entered: Some(entered), release: resume });
        let writing = terminals.clone();
        let runtime_thread = std::thread::current().id();
        let busy = tokio::spawn(async move { writing.write_async("busy", vec![b'x'; 1024]).await });
        let writer_thread = started.await.unwrap();
        // This runs on a single-thread runtime while the first writer is
        // still blocked. Both timers and input to another pane must run.
        let other = tokio::time::timeout(Duration::from_secs(2), terminals.write_async("other", b"hello\n".to_vec())).await;
        let _ = release.send(());
        busy.await.unwrap().unwrap();
        terminals.kill_all();
        assert_ne!(writer_thread, runtime_thread, "PTY input blocked the runtime thread");
        other.expect("another pane waited for the blocked writer").unwrap();
    }

    /// The incident in #661: a program stopped reading its input, the next
    /// write waited in the kernel for good, and every lock its caller held
    /// went with it. Input now gives up, says how much got through, and a
    /// pane that has stalled fails the next write at once.
    #[cfg(unix)]
    #[test]
    fn input_to_a_program_that_stopped_reading_gives_up_instead_of_waiting_for_ever() {
        let terminals = Arc::new(Terminals::new());
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let dir = tempfile::tempdir().unwrap();
        // Start measuring only once both programs are ready. Shell startup
        // can otherwise change the PTY's queues while the stall is timed.
        let (deaf_tap, deaf_output) = collector();
        terminals.attach("main", "deaf", "view", deaf_tap);
        // Never reads: whole lines fill its input queue after about 1 KB.
        pane(&terminals, &sink, &dir, "deaf", "sh -c 'printf deaf-ready; exec sleep 600'");
        read_until(&deaf_output, "deaf-ready");
        pane(&terminals, &sink, &dir, "other", "sh -c 'printf other-ready; exec cat'");
        let (tap, output) = collector();
        terminals.attach("main", "other", "view", tap);
        read_until(&output, "other-ready");
        let lines = "a line the program never reads\n".repeat(512);

        let started = Instant::now();
        let writing = terminals.clone();
        let deaf = std::thread::spawn(move || writing.write("deaf", lines.as_bytes()));
        // Meanwhile another pane's input and output go on as before.
        std::thread::sleep(Duration::from_millis(500));
        terminals.write("other", b"still-answering\n").unwrap();
        read_until(&output, "still-answering");
        let error = deaf.join().unwrap().expect_err("a full input queue must not be waited on for ever");
        let elapsed = started.elapsed();
        let stalled = error.downcast_ref::<InputStalled>().expect("a stall, not another error");
        assert!(stalled.written > 0 && stalled.written < stalled.total, "{stalled}");
        assert!(elapsed >= INPUT_STALL && elapsed < INPUT_STALL + Duration::from_secs(5), "gave up after {elapsed:?}");

        // Known not to be reading: the next write fails at once.
        let again = Instant::now();
        let error = terminals.write("deaf", b"x\n").unwrap_err();
        assert!(again.elapsed() < Duration::from_secs(1), "a stalled pane waited again: {:?}", again.elapsed());
        assert_eq!(error.downcast_ref::<InputStalled>().map(|stalled| stalled.written), Some(0));
        terminals.kill_all();
    }

    #[test]
    fn scrollback_retains_only_the_newest_bounded_bytes() {
        let scrollback = Mutex::new(VecDeque::new());
        append_scrollback(&scrollback, &[1, 2, 3]);
        append_scrollback(&scrollback, &vec![4; SCROLLBACK_BYTES]);
        let bytes: Vec<_> = scrollback.lock().unwrap().iter().copied().collect();
        assert_eq!(bytes.len(), SCROLLBACK_BYTES);
        assert!(bytes.iter().all(|byte| *byte == 4));
    }

    #[test]
    fn configurable_scrollback_keeps_twenty_mb_and_enforces_across_panes_memory_guard() {
        let twenty_mb = 20 * 1024 * 1024;
        let terminals = Terminals::new();
        terminals.set_scrollback_mb(20);
        assert_eq!(terminals.scrollback_limit_bytes(), twenty_mb);

        // A 20 MB setting keeps 20 MB of output on one pane across tab switches (attach/read_output).
        let buf = Arc::new(Mutex::new(VecDeque::new()));
        terminals.scrollback_tracker.register_live("pane:big", buf.clone());
        terminals.scrollback_tracker.append_live(&mut buf.lock().unwrap(), &vec![b'z'; twenty_mb + 1024]);
        assert_eq!(buf.lock().unwrap().len(), twenty_mb);
        terminals.scrollback_tracker.unregister_live("pane:big");

        // Total-across-panes memory guard trims oldest bytes from other panes when combined usage exceeds budget.
        let guarded = Terminals::new();
        let per_pane = 4 * 1024 * 1024;
        let total_cap = 6 * 1024 * 1024;
        guarded.set_scrollback_limits(per_pane, total_cap);
        let p1 = Arc::new(Mutex::new(VecDeque::new()));
        let p2 = Arc::new(Mutex::new(VecDeque::new()));
        guarded.scrollback_tracker.register_live("pane:1", p1.clone());
        guarded.scrollback_tracker.register_live("pane:2", p2.clone());

        guarded.scrollback_tracker.append_live(&mut p1.lock().unwrap(), &vec![b'1'; per_pane]);
        guarded.scrollback_tracker.append_live(&mut p2.lock().unwrap(), &vec![b'2'; per_pane]);
        guarded.scrollback_tracker.enforce_live_budget(Some("pane:2"));

        let total = p1.lock().unwrap().len() + p2.lock().unwrap().len();
        assert!(total <= total_cap, "expected combined scrollback <= {total_cap}, got {total}");
        assert_eq!(p2.lock().unwrap().len(), per_pane, "active pane keeps its recent scrollback while other pane trims first");

        // Clamping lower limit trims existing buffers immediately.
        guarded.set_scrollback_mb(1);
        assert_eq!(guarded.scrollback_limit_bytes(), MIN_SCROLLBACK_BYTES);
        assert!(p1.lock().unwrap().len() <= MIN_SCROLLBACK_BYTES);
        assert!(p2.lock().unwrap().len() <= MIN_SCROLLBACK_BYTES);
        assert!(p1.lock().unwrap().capacity() <= MIN_SCROLLBACK_BYTES);
        assert!(p2.lock().unwrap().capacity() <= MIN_SCROLLBACK_BYTES);
    }

    #[test]
    fn scrollback_capacity_budget_reclaims_successive_panes_with_headroom() {
        let terminals = Terminals::new();
        let each = 10 * MAX_CHUNK;
        let budget = 8 * each;
        terminals.set_scrollback_limits(each, budget);
        let tracker = &terminals.scrollback_tracker;
        let mut buffers = Vec::new();
        let mut reclaimed = 0;
        for pane in 0..30 {
            let id = format!("capacity:{pane}");
            let buffer = Arc::new(Mutex::new(VecDeque::new()));
            tracker.register_live(&id, buffer.clone());
            for byte in 0..20u8 {
                tracker.append_live(&mut buffer.lock().unwrap(), &vec![byte; MAX_CHUNK]);
                if tracker.over_capacity_budget() {
                    reclaimed += 1;
                    tracker.enforce_live_budget(Some(&id));
                }
                assert!(tracker.live_capacity.load(Ordering::Relaxed) <= budget);
            }
            assert_eq!(buffer.lock().unwrap().back(), Some(&19));
            buffers.push(buffer);
        }
        let capacity: usize = buffers.iter().map(|buf| buf.lock().unwrap().capacity()).sum();
        let bytes: usize = buffers.iter().map(|buf| buf.lock().unwrap().len()).sum();
        assert_eq!(tracker.live_capacity.load(Ordering::Relaxed), capacity);
        assert_eq!(tracker.total_tracked(), bytes);
        assert!(capacity <= budget);
        assert!(reclaimed > 0 && reclaimed < 30, "reclaimed {reclaimed} times for 600 batches");
        // Every surviving buffer retains a suffix, never older output in
        // place of newer bytes when it wraps or is compacted.
        for buffer in buffers {
            let sb = buffer.lock().unwrap();
            let skip = 2 * each - sb.len();
            assert!(sb.iter().enumerate().all(|(i, byte)| usize::from(*byte) == (skip + i) / MAX_CHUNK));
        }
    }

    #[test]
    fn scrollback_reclaims_spare_capacity_even_when_logical_bytes_fit() {
        let terminals = Terminals::new();
        terminals.set_scrollback_limits(4 * MAX_CHUNK, 6 * MAX_CHUNK);
        let tracker = &terminals.scrollback_tracker;
        let mut buffers = Vec::new();
        for pane in 0..2 {
            let mut sb = VecDeque::with_capacity(4 * MAX_CHUNK);
            sb.extend(std::iter::repeat_n(b'x', MAX_CHUNK));
            let buffer = Arc::new(Mutex::new(sb));
            tracker.register_live(&format!("spare:{pane}"), buffer.clone());
            buffers.push(buffer);
        }
        assert_eq!(tracker.total_tracked(), 2 * MAX_CHUNK);
        assert!(tracker.over_capacity_budget());
        tracker.enforce_live_budget(None);
        assert!(!tracker.over_capacity_budget());
        assert_eq!(tracker.total_tracked(), 2 * MAX_CHUNK, "compacting spare capacity must preserve data");
        assert!(buffers.iter().all(|buf| buf.lock().unwrap().iter().all(|byte| *byte == b'x')));
    }

    #[test]
    fn scrollback_limit_reduction_reclaims_live_and_retained_allocations() {
        use crate::local_runtime::scrollback::History;
        let terminals = Terminals::new();
        let mb = 1024 * 1024;
        terminals.set_scrollback_limits(4 * mb, 12 * mb);
        let live = Arc::new(Mutex::new(VecDeque::new()));
        terminals.scrollback_tracker.register_live("live", live.clone());
        terminals.scrollback_tracker.append_live(&mut live.lock().unwrap(), &vec![b'o'; 3 * mb]);
        terminals.scrollback_tracker.append_live(&mut live.lock().unwrap(), &vec![b'n'; mb]);
        let mut spare = VecDeque::with_capacity(4 * mb);
        spare.extend(std::iter::repeat_n(b's', MAX_CHUNK));
        let spare = Arc::new(Mutex::new(spare));
        terminals.scrollback_tracker.register_live("spare", spare.clone());
        let mut data = Vec::with_capacity(8 * mb);
        data.extend(std::iter::repeat_n(b'o', 3 * mb));
        data.extend(std::iter::repeat_n(b'n', mb));
        terminals.restore_history(vec![History { id: "retained".into(), cwd: String::new(), created: String::new(),
            title: None, renamed: false, docked: None, data }]);
        // Retained histories do not grow: restore also compacts spare capacity.
        assert_eq!(terminals.retained.lock().unwrap()["retained"].data.capacity(), 4 * mb);
        terminals.set_scrollback_mb(1);
        let live = live.lock().unwrap();
        let retained = terminals.retained.lock().unwrap();
        let data = &retained["retained"].data;
        assert_eq!(live.len(), mb);
        assert_eq!(data.len(), mb);
        assert_eq!(live.capacity() + data.capacity(), 2 * mb);
        assert!(live.iter().chain(data.iter()).all(|byte| *byte == b'n'));
        let spare = spare.lock().unwrap();
        assert!(spare.capacity() <= mb, "reclaim even when length already fits the new setting");
        assert_eq!(spare.len(), MAX_CHUNK);
        assert!(spare.iter().all(|byte| *byte == b's'));
        assert_eq!(terminals.scrollback_tracker.live_capacity.load(Ordering::Relaxed), live.capacity() + spare.capacity());
    }

    #[test]
    fn scrollback_retained_budget_reclaims_empty_and_partial_histories() {
        use crate::local_runtime::scrollback::History;
        let terminals = Terminals::new();
        let each = 4 * MAX_CHUNK;
        let budget = 6 * MAX_CHUNK;
        terminals.set_scrollback_limits(each, budget);
        let history = (0..3).map(|pane| {
            let mut data = Vec::with_capacity(each * 2);
            for byte in 0..4u8 { data.extend(std::iter::repeat_n(byte, MAX_CHUNK)); }
            History { id: format!("retained:{pane}"), cwd: String::new(), created: String::new(),
                title: None, renamed: false, docked: None, data }
        }).collect();
        terminals.restore_history(history);
        let retained = terminals.retained.lock().unwrap();
        let capacity: usize = retained.values().map(|pane| pane.data.capacity()).sum();
        let bytes: usize = retained.values().map(|pane| pane.data.len()).sum();
        assert_eq!(bytes, budget);
        assert_eq!(capacity, bytes);
        assert!(retained.values().any(|pane| pane.data.is_empty()));
        for pane in retained.values() {
            let skip = each - pane.data.len();
            assert!(pane.data.iter().enumerate().all(|(i, byte)| usize::from(*byte) == (skip + i) / MAX_CHUNK));
        }
    }

    #[test]
    fn scrollback_bursts_grow_geometrically_without_shrinking_on_each_append() {
        let terminals = Terminals::new();
        let limit = 10 * 1024 * 1024;
        terminals.set_scrollback_limits(limit, 32 * 1024 * 1024);
        let tracker = &terminals.scrollback_tracker;
        let buffer = Arc::new(Mutex::new(VecDeque::new()));
        tracker.register_live("burst", buffer.clone());
        let mut capacity_changes = 0;
        let mut previous = 0;
        for _ in 0..640 {
            tracker.append_live(&mut buffer.lock().unwrap(), &[b'x'; MAX_CHUNK]);
            tracker.enforce_live_budget(Some("burst"));
            let capacity = buffer.lock().unwrap().capacity();
            assert!(capacity >= previous && capacity <= limit);
            capacity_changes += usize::from(capacity != previous);
            previous = capacity;
        }
        assert!(capacity_changes <= 10, "{capacity_changes} allocations for 640 batches");
        assert_eq!(buffer.lock().unwrap().len(), limit);
        assert_eq!(previous, limit);
    }

    #[test]
    fn gives_a_pane_a_utf8_locale_when_nothing_names_one() {
        let got = fallback_locale(|_| None, &std::collections::BTreeMap::new());
        if cfg!(windows) {
            assert_eq!(got, None, "Windows has no locale variables");
            return;
        }
        let (name, value) = got.expect("a pane with no locale gets one");
        assert_eq!(name, "LANG");
        assert!(value.ends_with(".UTF-8"), "{value}");
        // A blank one names nothing.
        assert!(fallback_locale(|name| (name == "LANG").then(|| " ".to_string()), &std::collections::BTreeMap::new()).is_some());
    }

    #[test]
    fn leaves_an_inherited_or_overridden_locale_alone() {
        let none = std::collections::BTreeMap::new();
        assert_eq!(fallback_locale(|name| (name == "LC_CTYPE").then(|| "de_DE.UTF-8".to_string()), &none), None);
        assert_eq!(fallback_locale(|name| (name == "LANG").then(|| "C".to_string()), &none), None, "even C, when chosen");
        let overrides = std::collections::BTreeMap::from([("LC_ALL".to_string(), "fr_FR.UTF-8".to_string())]);
        assert_eq!(fallback_locale(|_| None, &overrides), None);
    }

    #[test]
    fn set_screen_size_skips_unchanged_dimensions() {
        let mut parser = vt100::Parser::new(screen_size(24), screen_size(80), 0);
        SCREEN_SET_SIZE_CALLS.with(|count| count.set(0));
        assert!(!set_screen_size(&mut parser, OutputSize { cols: 80, rows: 24 }));
        assert_eq!(SCREEN_SET_SIZE_CALLS.with(|count| count.get()), 0);
        assert!(set_screen_size(&mut parser, OutputSize { cols: 100, rows: 30 }));
        assert_eq!(SCREEN_SET_SIZE_CALLS.with(|count| count.get()), 1);
        assert!(!set_screen_size(&mut parser, OutputSize { cols: 100, rows: 30 }));
        assert_eq!(SCREEN_SET_SIZE_CALLS.with(|count| count.get()), 1);
    }

    #[cfg(unix)]
    #[test]
    fn plain_shell_skips_eager_vt100_and_tap_callback_does_not_hold_tap_lock() {
        let terminals = Arc::new(Terminals::new());
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let dir = tempfile::tempdir().unwrap();
        let acked = Arc::new(AtomicBool::new(false));
        let acked_cb = acked.clone();
        let terminals_cb = terminals.clone();
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        terminals.attach(
            "main",
            "sess:1",
            "tok-1",
            Box::new(move |bytes| {
                // Calling `ack` inside the synchronous tap callback would deadlock
                // if `pty-emit` still held `tap.0`.
                terminals_cb.ack("sess:1", "tok-1", bytes.len() as u64);
                acked_cb.store(true, Ordering::SeqCst);
                let _ = tx.send(bytes.to_vec());
                true
            }),
        );
        let spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sh -c 'printf SHELL-READY; exec sleep 60'"), env: &[] };
        terminals.spawn(sink.clone(), "sess:1", spec).unwrap();
        read_until(&rx, "SHELL-READY");
        assert!(acked.load(Ordering::SeqCst), "ack inside tap callback completed without deadlocking");
        // Plain shell pane has not activated VT100 until `screen()` is requested.
        let active_before = terminals.panes.lock().unwrap()["sess:1"].screen_active.load(Ordering::Acquire);
        assert!(!active_before, "plain shell pane must skip eager VT100 parsing");
        // Calling `screen()` lazily replays scrollback and activates VT100.
        assert!(terminals.screen("sess:1", |s| s.contents()).unwrap().contains("SHELL-READY"));
        let active_after = terminals.panes.lock().unwrap()["sess:1"].screen_active.load(Ordering::Acquire);
        assert!(active_after);
        // Agent pane (`tab:*`) tracks VT100 eagerly from spawn.
        let agent_spec = PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 60"), env: &[] };
        terminals.spawn(sink, "tab:agent-1", agent_spec).unwrap();
        assert!(terminals.panes.lock().unwrap()["tab:agent-1"].screen_active.load(Ordering::Acquire));
        terminals.kill_all();
    }

    // ---- S-06 security regression tests ----

    /// Minimal faithful parser for fish single-quoted strings (`\` escapes `\` and `'`).
    fn parse_fish_single_quoted(s: &str) -> Result<String, String> {
        let mut chars = s.chars();
        if chars.next() != Some('\'') {
            return Err("missing opening quote".into());
        }
        let mut out = String::new();
        while let Some(c) = chars.next() {
            match c {
                '\\' => match chars.next() {
                    Some(esc @ ('\\' | '\'')) => out.push(esc),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => return Err("dangling backslash".into()),
                },
                '\'' => {
                    if chars.next().is_some() {
                        return Err(format!("broke out of fish single quotes in: {s}"));
                    }
                    return Ok(out);
                }
                other => out.push(other),
            }
        }
        Err("unterminated single quote".into())
    }

    #[test]
    fn fish_quote_neutralizes_backslash_quote_breakout_payloads() {
        let payloads = [
            r"foo\' ; touch /tmp/pwned ; echo '",
            r"branch\'$(id)`id`",
            r"a\\\'b'\''c",
            r"/tmp/repo\'/worktree",
            "title with 'single' and \\' and \\\\ and $HOME and (cmd)",
        ];
        for payload in payloads {
            // Confirm why POSIX quoting breaks fish:
            let posix = posix_quote(payload);
            if payload.contains(r"\'") {
                assert!(
                    parse_fish_single_quoted(&posix).is_err(),
                    "POSIX quote must fail fish parser on \\' payload: {posix}"
                );
            }
            // Confirm fish_quote round-trips cleanly with zero breakout:
            let fished = fish_quote(payload);
            assert_eq!(
                parse_fish_single_quoted(&fished).unwrap(),
                payload,
                "fish_quote failed round-trip for {payload:?}: {fished}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_shell_args_prevents_fish_injection_and_passes_direct_argv_on_posix() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        let evil_title = r"PR #1 \' ; touch /tmp/pwned ; echo '";
        let posix_cmd = format!(
            "{} --session-id {} --name {} --settings {}",
            posix_quote("/opt/claude"),
            posix_quote("sid-1"),
            posix_quote(evil_title),
            posix_quote("{}")
        );

        // On POSIX shells (zsh/bash/sh), structured commands pass direct argv via `exec "$@"`.
        let zsh_args = unix_shell_args("/bin/zsh", Some(&posix_cmd), cwd);
        assert_eq!(zsh_args[0], "-l");
        assert_eq!(zsh_args[1], "-c");
        assert_eq!(zsh_args[2], "exec \"$@\"");
        assert_eq!(zsh_args[3], "_");
        assert_eq!(zsh_args[4], "/opt/claude");
        assert!(zsh_args.contains(&evil_title.to_string()), "exact literal title passed as argv: {zsh_args:?}");
        // Untrusted cwd also automatically receives `--setting-sources user` (S-04).
        assert!(
            zsh_args.windows(2).any(|w| w == ["--setting-sources", "user"]),
            "untrusted claude launch must enforce --setting-sources user: {zsh_args:?}"
        );

        // On fish, structured commands are re-quoted with fish_quote (escaping both `\` and `'`).
        let fish_args = unix_shell_args("/opt/homebrew/bin/fish", Some(&posix_cmd), cwd);
        assert_eq!(fish_args[0], "-l");
        assert_eq!(fish_args[1], "-c");
        let exec_line = &fish_args[2];
        assert!(exec_line.starts_with("exec "), "{exec_line}");
        assert!(exec_line.contains(&fish_quote(evil_title)), "title must be fish-quoted: {exec_line}");
        assert!(!exec_line.contains(&posix_quote(evil_title)), "must not leave raw POSIX quote in fish command: {exec_line}");

        // Complex POSIX scripts on fish are wrapped in `/bin/sh -c <fish_quote>` instead of raw fish parsing.
        let complex = r"echo 'a\' && exit 0";
        let fish_complex = unix_shell_args("/usr/bin/fish", Some(complex), cwd);
        assert_eq!(fish_complex[2], format!("exec /bin/sh -c {}", fish_quote(complex)));
    }

    #[test]
    fn render_scrollback_lines_strips_ansi_and_caps_line_count() {
        let mut raw = Vec::new();
        for i in 1..=30 {
            raw.extend_from_slice(format!("\x1b[32mline {i:02}\x1b[0m\r\n").as_bytes());
        }
        let rendered = render_scrollback_lines(&raw, 10, 80, 12);
        let lines: Vec<_> = rendered.lines().collect();
        assert_eq!(lines.len(), 12, "{lines:?}");
        assert_eq!(lines.first().copied(), Some("line 19"));
        assert_eq!(lines.last().copied(), Some("line 30"));
        assert!(!rendered.contains("\x1b["), "ANSI escapes must be stripped");
        assert_eq!(render_scrollback_lines(b"", 10, 80, 400), "");
    }

    /// The default shell is always a full path: with no shell found, Windows
    /// PowerShell's place in System32, never a bare `powershell.exe`.
    #[test]
    fn the_default_shell_is_never_a_bare_name() {
        let system32 = std::path::Path::new(r"C:\Windows\System32");
        let found = |path: &str| Some(std::path::PathBuf::from(path));
        assert_eq!(
            shell_from(None, None, None, system32),
            system32.join("WindowsPowerShell").join("v1.0").join("powershell.exe").to_string_lossy()
        );
        assert_eq!(shell_from(None, None, found(r"C:\Windows\System32\cmd.exe"), system32), r"C:\Windows\System32\cmd.exe");
        assert_eq!(
            shell_from(found(r"C:\Program Files\PowerShell\7\pwsh.exe"), found(r"C:\ps.exe"), None, system32),
            r"C:\Program Files\PowerShell\7\pwsh.exe"
        );
    }

    #[cfg(unix)]
    #[test]
    fn openpty_and_spawn_resource_exhaustion_errors_give_actionable_guidance() {
        for errno in [libc::ENXIO, libc::EMFILE, libc::ENFILE, libc::ENOMEM, libc::EAGAIN] {
            let io_err = std::io::Error::from_raw_os_error(errno);
            let msg = describe_openpty_error(anyhow::Error::new(io_err)).to_string();
            assert!(msg.starts_with(PTY_EXHAUSTED_HINT), "errno {errno}: {msg}");
            assert!(msg.contains("(openpty:"), "preserves underlying detail: {msg}");
        }
        // String-wrapped portable-pty error without an io::Error source.
        let wrapped = describe_openpty_error(anyhow!("openpty failed: Device not configured (os error 6)")).to_string();
        assert!(wrapped.starts_with(PTY_EXHAUSTED_HINT), "{wrapped}");

        // Unrelated error (including multi-digit errnos sharing a prefix like
        // os error 60 ETIMEDOUT or os error 111 ECONNREFUSED) keeps its concise message.
        let other = describe_openpty_error(anyhow!("permission denied")).to_string();
        assert_eq!(other, "openpty: permission denied");
        let timed_out = describe_openpty_error(anyhow!("operation timed out (os error 60)")).to_string();
        assert_eq!(timed_out, "openpty: operation timed out (os error 60)");

        for errno in [libc::EAGAIN, libc::EMFILE, libc::ENFILE, libc::ENOMEM] {
            let io_err = std::io::Error::from_raw_os_error(errno);
            let msg = describe_spawn_error(anyhow::Error::new(io_err)).to_string();
            assert!(msg.starts_with(PROCESS_EXHAUSTED_HINT), "errno {errno}: {msg}");
            assert!(msg.contains("(spawn shell:"), "preserves underlying detail: {msg}");
        }
        let missing = describe_spawn_error(anyhow!("No such file or directory")).to_string();
        assert_eq!(missing, "spawn shell: No such file or directory");
        let refused = describe_spawn_error(anyhow!("connection refused (os error 111)")).to_string();
        assert_eq!(refused, "spawn shell: connection refused (os error 111)");
    }

    #[cfg(unix)]
    #[test]
    fn pty_spawn_consumes_bound_secret_handle_and_scrubs_output_and_scrollback() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine as _;
        use crate::enterprise_secrets::{
            current_unix_ms, ApprovedSecretHandleStore, ChildEnvInjection, RedactedSecret,
        };

        let sentinel = "sk_live_PTY_SECRET_INJECTION_332211";
        let b64 = STANDARD.encode(sentinel.as_bytes());
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(ApprovedSecretHandleStore::new());
        let mut inj = ChildEnvInjection::new();
        inj.insert("PTY_SECRET_TOKEN", RedactedSecret::new(sentinel))
            .unwrap();
        let now_ms = current_unix_ms();
        let meta = store.store_injection(
            "req-pty-sec-1",
            "op://Engineering/Pty/token",
            "PTY_SECRET_TOKEN",
            "1password-cli",
            inj,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(&meta.handle_id, "req-pty-sec-1", "sess-pty-sec", None, now_ms)
            .unwrap();
        assert!(!store.metadata_for_handle(&meta.handle_id, now_ms).unwrap().injected_into_child_env);

        let terminals = Terminals::new();
        terminals.attach_secret_handles(Arc::clone(&store));
        let sink = Arc::new(crate::sink::BroadcastSink::new(128));
        let mut rx = sink.subscribe();

        let pane_id = "sess-pty-sec:1";
        let cmd = format!("printf 'pty_secret=%s b64={b64}\\n' \"$PTY_SECRET_TOKEN\"");
        // Ordinary shell spawn without explicit handle_id must NOT consume handles opportunistically.
        terminals
            .spawn_with_secret_scope(
                sink,
                pane_id,
                PaneSpec {
                    cwd: dir.path().to_str().unwrap(),
                    cols: 80,
                    rows: 24,
                    command: Some(&cmd),
                    env: &[],
                },
                Some("sess-pty-sec"),
                None,
                Some(&meta.handle_id),
            )
            .unwrap();

        assert!(
            store
                .metadata_for_handle(&meta.handle_id, current_unix_ms())
                .unwrap()
                .injected_into_child_env
        );

        // Wait for the command output to appear in scrollback and emitted events.
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut scrollback_text = String::new();
        while Instant::now() < deadline {
            if let Some(bytes) = terminals.read_output(pane_id) {
                scrollback_text = String::from_utf8_lossy(&bytes).into_owned();
                if scrollback_text.contains("pty_secret=[REDACTED]") {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }

        assert!(
            scrollback_text.contains("pty_secret=[REDACTED]"),
            "expected injected secret to be scrubbed in PTY scrollback, got: {scrollback_text:?}"
        );
        assert!(!scrollback_text.contains(sentinel));
        assert!(!scrollback_text.contains(&b64));

        // Drain emitted sink frames and prove raw/base64 secret never reached PTY events.
        while let Ok(frame) = rx.try_recv() {
            let text = format!("{frame:?}");
            assert!(!text.contains(sentinel), "raw secret leaked in PTY sink frame");
            assert!(!text.contains(&b64), "base64 secret leaked in PTY sink frame");
        }

        terminals.kill(pane_id);
        assert_eq!(store.revoke_for_session("sess-pty-sec"), 1);
    }

    /// A resize completion is an empty batch. Between the two halves of a
    /// secret it is passed on, and the secret is still removed.
    #[cfg(unix)]
    #[test]
    fn a_secret_split_across_a_resize_is_still_removed_and_the_resize_is_still_told() {
        use crate::enterprise_secrets::{current_unix_ms, ApprovedSecretHandleStore, ChildEnvInjection, RedactedSecret};

        let sentinel = "sk_live_PTY_RESIZE_SPLIT_774411";
        let (first, second) = sentinel.split_at(14);
        let store = Arc::new(ApprovedSecretHandleStore::new());
        let mut injection = ChildEnvInjection::new();
        injection.insert("RESIZE_SECRET", RedactedSecret::new(sentinel)).unwrap();
        let now = current_unix_ms();
        let meta = store.store_injection("req-resize", "op://Eng/Resize/key", "RESIZE_SECRET", "1password-cli", injection, now, 600_000);
        store.bind_handle_to_scope(&meta.handle_id, "req-resize", "sess-resize", None, now).unwrap();

        let terminals = Terminals::new();
        terminals.attach_secret_handles(Arc::clone(&store));
        let pane = "sess-resize:1";
        let (send, receive) = std::sync::mpsc::channel();
        let send = Mutex::new(send);
        terminals.attach_sized("main", pane, "view", Box::new(move |bytes, size| send.lock().unwrap().send((bytes.to_vec(), size.unwrap())).is_ok()));
        let dir = tempfile::tempdir().unwrap();
        let command = format!("sh -c 'stty -echo; printf split={first}; read go; printf {second}:done; exec sleep 600'");
        terminals
            .spawn_with_secret_scope(
                Arc::new(crate::sink::BroadcastSink::new(128)),
                pane,
                PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some(&command), env: &[] },
                Some("sess-resize"),
                None,
                Some(&meta.handle_id),
            )
            .unwrap();
        let mut seen = String::new();
        while !seen.contains("split=") {
            seen.push_str(&String::from_utf8_lossy(&receive.recv_timeout(Duration::from_secs(60)).unwrap().0));
        }
        assert!(!seen.contains(first), "the first half is held back: {seen:?}");
        terminals.resize(pane, 30, 12).unwrap();
        loop {
            let (bytes, size) = receive.recv_timeout(Duration::from_secs(60)).unwrap();
            seen.push_str(&String::from_utf8_lossy(&bytes));
            if bytes.is_empty() && size == (OutputSize { cols: 30, rows: 12 }) { break; }
        }
        terminals.write(pane, b"go\n").unwrap();
        while !seen.contains(":done") {
            seen.push_str(&String::from_utf8_lossy(&receive.recv_timeout(Duration::from_secs(60)).unwrap().0));
        }
        assert!(seen.contains("split=[REDACTED]:done"), "{seen:?}");
        assert!(!seen.contains(first) && !seen.contains(second), "{seen:?}");
        terminals.kill_all();
    }

    #[cfg(unix)]
    #[test]
    fn pty_ordinary_shell_cannot_consume_tab_secret_and_streaming_chunks_and_handover_refusal() {
        use crate::enterprise_secrets::{
            current_unix_ms, ApprovedSecretHandleStore, ChildEnvInjection, RedactedSecret,
        };

        let sentinel = "sk_live_PTY_CHUNK_HANDOVER_991122";
        let (part1, part2) = sentinel.split_at(14);
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(ApprovedSecretHandleStore::new());

        // 1. Bind a secret to Tab A; an ordinary shell in the same session MUST NOT consume it.
        let mut tab_inj = ChildEnvInjection::new();
        tab_inj
            .insert("TAB_ONLY_SECRET", RedactedSecret::new("sk_tab_only_secret_123"))
            .unwrap();
        let now_ms = current_unix_ms();
        let tab_meta = store.store_injection(
            "req-tab-only",
            "op://Eng/TabOnly/key",
            "TAB_ONLY_SECRET",
            "1password-cli",
            tab_inj,
            now_ms,
            60_000,
        );
        store
            .bind_handle_to_scope(&tab_meta.handle_id, "req-tab-only", "sess-pty-iso", Some("tab-a"), now_ms)
            .unwrap();

        let terminals = Terminals::new();
        terminals.attach_secret_handles(Arc::clone(&store));
        let sink = Arc::new(crate::sink::BroadcastSink::new(128));

        let ordinary_pane = "sess-pty-iso:ordinary";
        terminals
            .spawn_with_secret_scope(
                sink.clone(),
                ordinary_pane,
                PaneSpec {
                    cwd: dir.path().to_str().unwrap(),
                    cols: 80,
                    rows: 24,
                    command: Some("printf 'ordinary_val=%s\\n' \"${TAB_ONLY_SECRET:-unset}\""),
                    env: &[],
                },
                Some("sess-pty-iso"),
                None,
                None,
            )
            .unwrap();
        assert!(
            !store
                .metadata_for_handle(&tab_meta.handle_id, current_unix_ms())
                .unwrap()
                .injected_into_child_env,
            "ordinary shell must NOT consume Tab A's approved secret"
        );
        terminals.kill(ordinary_pane);

        // 2. Secret-bearing PTY pane emitting secret split across flush chunks MUST redact across chunks
        //    AND MUST be reported as non-handoverable (refused by secret_bearing_work & freeze).
        let mut chunk_inj = ChildEnvInjection::new();
        chunk_inj
            .insert("CHUNK_SECRET", RedactedSecret::new(sentinel))
            .unwrap();
        let chunk_meta = store.store_injection(
            "req-chunk-1",
            "op://Eng/Chunk/key",
            "CHUNK_SECRET",
            "1password-cli",
            chunk_inj,
            current_unix_ms(),
            60_000,
        );
        store
            .bind_handle_to_scope(&chunk_meta.handle_id, "req-chunk-1", "sess-pty-iso", None, current_unix_ms())
            .unwrap();

        let secret_pane = "sess-pty-iso:secret";
        // Wrap in `sh -c` so `unix_shell_args`'s leading `exec` runs the full compound
        // command: print first half, sleep past the PTY flush interval, print second half,
        // and stay alive briefly so we can also assert handover refusal on the live pane.
        let split_cmd = format!(
            "sh -c \"printf 'split={part1}'; sleep 0.15; printf '{part2}:done\\n'; sleep 3\""
        );
        terminals
            .spawn_with_secret_scope(
                sink,
                secret_pane,
                PaneSpec {
                    cwd: dir.path().to_str().unwrap(),
                    cols: 80,
                    rows: 24,
                    command: Some(&split_cmd),
                    env: &[],
                },
                Some("sess-pty-iso"),
                None,
                Some(&chunk_meta.handle_id),
            )
            .unwrap();

        // While alive, the secret-bearing pane MUST be flagged non-handoverable and refused by freeze().
        let non_handover = terminals.secret_bearing_work();
        assert_eq!(non_handover.len(), 1);
        assert_eq!(non_handover[0].0, secret_pane);
        let freeze_err = match terminals.freeze(Duration::from_millis(500)) {
            Ok(_) => panic!("freeze must refuse secret-bearing panes"),
            Err(err) => err,
        };
        assert!(
            freeze_err.to_string().contains("secret"),
            "freeze must refuse secret-bearing panes, got: {freeze_err}"
        );

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut scrollback_text = String::new();
        while Instant::now() < deadline {
            if let Some(bytes) = terminals.read_output(secret_pane) {
                scrollback_text = String::from_utf8_lossy(&bytes).into_owned();
                if scrollback_text.contains("split=[REDACTED]:done") {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }

        assert!(
            scrollback_text.contains("split=[REDACTED]:done"),
            "expected split secret to be redacted across PTY flush chunks, got: {scrollback_text:?}"
        );
        assert!(!scrollback_text.contains(sentinel));
        assert!(!scrollback_text.contains(part1) || !scrollback_text.contains(part2));

        terminals.kill(secret_pane);
    }

    #[test]
    fn begin_stop_and_begin_stop_all_release_scrollback_tracker_entries() {
        let terminals = Terminals::new();
        let sb_a = Arc::new(Mutex::new(VecDeque::from(vec![b'a'; 1024])));
        let sb_b = Arc::new(Mutex::new(VecDeque::from(vec![b'b'; 2048])));
        terminals.scrollback_tracker.register_live("leak:a", sb_a);
        terminals.scrollback_tracker.register_live("leak:b", sb_b);
        terminals.restore_history(vec![crate::local_runtime::scrollback::History {
            id: "leak:r".into(),
            cwd: "/tmp".into(),
            created: "2026-12-30T00:00:00Z".into(),
            title: None,
            renamed: false,
            docked: None,
            data: vec![b'r'; 4096],
        }]);
        assert_eq!(terminals.scrollback_tracker.live_buffers.lock().unwrap().len(), 2);
        assert!(terminals.has_output("leak:r"));

        let _ = terminals.begin_stop("leak:a");
        assert_eq!(terminals.scrollback_tracker.live_buffers.lock().unwrap().len(), 1);

        let _ = terminals.begin_stop_all(&["leak:b".into(), "leak:r".into()]);
        assert_eq!(terminals.scrollback_tracker.live_buffers.lock().unwrap().len(), 0);
        assert_eq!(terminals.scrollback_tracker.total_tracked(), 0);
        assert!(!terminals.has_output("leak:r"));
    }

    #[test]
    fn local_urls_caches_unchanged_scrollback_and_dump_scrollback_bounds_replay() {
        let terminals = Terminals::new();
        let mut buf = Vec::with_capacity(2 * 1024 * 1024);
        buf.extend_from_slice(b"Listening on http://localhost:4173/demo\r\n");
        for i in 0..40_000 {
            buf.extend_from_slice(format!("build line {i:06} ok\r\n").as_bytes());
        }
        terminals.restore_history(vec![crate::local_runtime::scrollback::History {
            id: "s1:0".into(),
            cwd: "/tmp".into(),
            created: "2026-12-30T00:00:00Z".into(),
            title: None,
            renamed: false,
            docked: None,
            data: buf,
        }]);
        assert!(terminals.has_output("s1:0"));
        assert!(!terminals.has_output("s1:missing"));

        let first = terminals.local_urls("s1:0");
        let second = terminals.local_urls("s1:0");
        assert_eq!(first, vec!["http://localhost:4173/demo".to_string()]);
        assert_eq!(second, first);

        let dumped = terminals.dump_scrollback("s1:0", 10).unwrap();
        let lines: Vec<&str> = dumped.lines().collect();
        assert_eq!(lines.len(), 10);
        assert!(lines.last().unwrap().contains("039999"));
    }

    #[cfg(unix)]
    #[test]
    fn local_urls_tracks_live_incremental_writes_rollover_budget_trim_and_respawn() {
        let terminals = Terminals::new();
        let cap = 20 * 1024;
        terminals.set_scrollback_limits(cap, 64 * 1024);
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(8));
        let dir = tempfile::tempdir().unwrap();
        pane(&terminals, &sink, &dir, "live:0", "sleep 60");

        let append = |bytes: &[u8]| {
            let (sb, printed) = {
                let panes = terminals.panes.lock().unwrap();
                let p = panes.get("live:0").unwrap();
                (p.scrollback.clone(), p.printed.clone())
            };
            let mut guard = sb.lock().unwrap();
            terminals.scrollback_tracker.append_live(&mut guard, bytes);
            printed.fetch_add(bytes.len() as u64, Ordering::Relaxed);
        };
        let expected_from_scrollback = || {
            let sb = terminals.panes.lock().unwrap().get("live:0").unwrap().scrollback.clone();
            let bytes: Vec<u8> = sb.lock().unwrap().iter().copied().collect();
            urls::detect(&bytes)
        };

        // Incremental split ANSI + split URL across multiple polls.
        append(b"Booting \x1b[32mhttp://loc");
        assert!(terminals.local_urls("live:0").is_empty());
        append(b"alhost:5173/ap");
        assert_eq!(terminals.local_urls("live:0"), vec!["http://localhost:5173/ap"]);
        // Idle poll hits cache with exact result.
        assert_eq!(terminals.local_urls("live:0"), vec!["http://localhost:5173/ap"]);
        append(b"p\x1b[0m\r\n");
        assert_eq!(terminals.local_urls("live:0"), vec!["http://localhost:5173/app"]);

        // Append 8 more URLs so the 9th sits behind the 8-URL cap, plus enough filler
        // to trigger ring rollover and evict the first URL (5173).
        for port in 6001..=6008 {
            append(format!("service http://localhost:{port}/ok\r\n").as_bytes());
        }
        assert_eq!(terminals.local_urls("live:0"), expected_from_scrollback());
        assert_eq!(terminals.local_urls("live:0").len(), 8);
        assert_eq!(terminals.local_urls("live:0")[0], "http://localhost:5173/app");

        // Push filler until only the 5173 line rolls off the front of the 20 KiB ring, revealing 6008.
        let current_len = terminals.panes.lock().unwrap().get("live:0").unwrap().scrollback.lock().unwrap().len();
        let line = b"build step [12:34:56] compiling target/mod.rs:42:10 ok\r\n";
        let needed = (cap + 64).saturating_sub(current_len);
        let mut filler = line.repeat((needed / line.len()) + 1);
        filler.truncate(needed);
        append(&filler);
        let after_rollover = terminals.local_urls("live:0");
        assert_eq!(after_rollover, expected_from_scrollback());
        assert!(!after_rollover.iter().any(|u| u.contains("5173")));
        assert!(after_rollover.iter().any(|u| u.contains("6008")));

        // Shrink per-pane limit without advancing `printed`, exercising front trim invalidation.
        terminals.set_scrollback_limits(4096, 64 * 1024);
        assert_eq!(terminals.local_urls("live:0"), expected_from_scrollback());

        // Respawn creates a new pane instance and keeps prior output; cache must stay consistent.
        terminals
            .respawn(
                sink.clone(),
                "live:0",
                PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 60"), env: &[] },
            )
            .unwrap();
        assert_eq!(terminals.local_urls("live:0"), expected_from_scrollback());
        append(b"\r\nAfter respawn: http://127.0.0.1:8123/ready\r\n");
        let after_respawn = terminals.local_urls("live:0");
        assert_eq!(after_respawn, expected_from_scrollback());
        assert!(after_respawn.contains(&"http://127.0.0.1:8123/ready".to_string()));

        terminals.kill("live:0");
        assert!(terminals.local_urls("live:0").is_empty());
    }

    #[test]
    fn detach_window_returns_without_blocking_on_snapshot_io_and_persists_exact_payload() {
        let snap_dir = tempfile::tempdir().unwrap();
        let cwd_dir = tempfile::tempdir().unwrap();
        let store = TerminalSnapshotStore::new(
            snap_dir.path(),
            crate::terminal_host::snapshots::SnapshotKey::generate(),
        )
        .unwrap();

        let terminals = Terminals::new();
        terminals.set_snapshot_store(store.clone());
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(16));

        let pane_ids = ["sess-async:1", "sess-async:2", "sess-async:3"];
        for (idx, pane_id) in pane_ids.iter().enumerate() {
            pane(&terminals, &sink, &cwd_dir, pane_id, "sleep 30");
            let marker = format!("async-detach-marker-{idx}\r\n");
            assert!(terminals.feed_emulator(pane_id, marker.as_bytes()));
            terminals.attach("main", pane_id, &format!("tok-{idx}"), Box::new(|_| true));
        }

        // Pause the background worker before detaching so any synchronous disk I/O
        // would show up immediately on disk or block.
        terminals.snapshot_worker.pause_for_test();
        terminals.detach_window("main");

        assert_eq!(terminals.snapshot_worker.writes_executed(), 0);
        for pane_id in pane_ids {
            assert!(
                store.load("sess-async", pane_id).unwrap().is_none(),
                "detach_window must not perform synchronous snapshot disk writes for {pane_id}"
            );
        }

        // Resume the worker and flush; every pane's encrypted snapshot must decode identically.
        terminals.snapshot_worker.resume_for_test();
        terminals.flush_pending_snapshots();
        assert_eq!(terminals.snapshot_worker.writes_executed(), pane_ids.len() as u64);

        for (idx, pane_id) in pane_ids.iter().enumerate() {
            let loaded = store
                .load("sess-async", pane_id)
                .unwrap()
                .expect("persisted snapshot");
            assert_eq!(loaded.payload.generation, 1);
            let expected_marker = format!("async-detach-marker-{idx}");
            assert!(
                loaded
                    .payload
                    .screen_lines
                    .iter()
                    .any(|line| line.contains(&expected_marker)),
                "snapshot for {pane_id} missing {expected_marker}: {:?}",
                loaded.payload.screen_lines
            );
        }

        terminals.kill_all();
    }

    #[test]
    fn rapid_repeated_detaches_coalesce_into_single_snapshot_write() {
        let snap_dir = tempfile::tempdir().unwrap();
        let cwd_dir = tempfile::tempdir().unwrap();
        let store = TerminalSnapshotStore::new(
            snap_dir.path(),
            crate::terminal_host::snapshots::SnapshotKey::generate(),
        )
        .unwrap();

        let terminals = Terminals::new();
        terminals.set_snapshot_store(store.clone());
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(16));
        let pane_id = "sess-coalesce:1";
        pane(&terminals, &sink, &cwd_dir, pane_id, "sleep 30");

        terminals.snapshot_worker.pause_for_test();
        for round in 0..15 {
            let token = format!("tok-{round}");
            terminals.attach("main", pane_id, &token, Box::new(|_| true));
            let line = format!("coalesce-round-{round}\r\n");
            assert!(terminals.feed_emulator(pane_id, line.as_bytes()));
            terminals.detach(pane_id, &token);
        }
        assert_eq!(terminals.snapshot_worker.writes_executed(), 0);

        terminals.snapshot_worker.resume_for_test();
        terminals.flush_pending_snapshots();

        assert_eq!(
            terminals.snapshot_worker.writes_executed(),
            1,
            "rapid repeated detaches of the same pane must coalesce into one write"
        );
        let loaded = store
            .load("sess-coalesce", pane_id)
            .unwrap()
            .expect("coalesced snapshot");
        assert_eq!(loaded.payload.generation, 1);
        assert!(
            loaded
                .payload
                .screen_lines
                .iter()
                .any(|line| line.contains("coalesce-round-14")),
            "coalesced snapshot must include the latest emulator state: {:?}",
            loaded.payload.screen_lines
        );

        terminals.kill_all();
    }

    #[test]
    fn single_buffer_scrollback_framing_matches_reference_across_contiguous_and_wrapped_deques() {
        fn reference_frame(sb: &VecDeque<u8>, limit: usize, size: Option<OutputSize>) -> Vec<u8> {
            let printed: Vec<u8> = sb.iter().copied().collect();
            let cut = printed.len() >= limit;
            let start = cut
                .then(|| {
                    printed
                        .iter()
                        .take(4096)
                        .position(|&b| b == b'\n')
                        .map(|at| at + 1)
                })
                .flatten()
                .unwrap_or(0);
            let dims = size.unwrap_or(OutputSize { cols: 0, rows: 0 });
            let mut frame = Vec::with_capacity(printed.len() - start + 4);
            frame.extend_from_slice(&dims.cols.to_le_bytes());
            frame.extend_from_slice(&dims.rows.to_le_bytes());
            frame.extend_from_slice(&printed[start..]);
            frame
        }

        // 1. Contiguous deque below limit.
        let mut contiguous: VecDeque<u8> = VecDeque::with_capacity(4096);
        contiguous.extend(b"first line\nsecond line\nthird line");
        assert!(contiguous.as_slices().1.is_empty());
        let start = scrollback_replay_start(&contiguous, 4096);
        assert_eq!(
            frame_scrollback_from_deque(&contiguous, start, None),
            reference_frame(&contiguous, 4096, None)
        );
        assert_eq!(
            frame_scrollback_from_deque(&contiguous, start, Some(OutputSize { cols: 120, rows: 40 })),
            reference_frame(&contiguous, 4096, Some(OutputSize { cols: 120, rows: 40 }))
        );

        // 2. Wrapped deque at limit where the first newline sits in the second slice.
        let limit = 8192;
        let mut wrapped: VecDeque<u8> = VecDeque::with_capacity(limit);
        // Push initial bytes and drain most of them so head sits near the end of capacity.
        let pad = vec![b'a'; limit - 128];
        wrapped.extend(&pad);
        wrapped.drain(..(limit - 256));
        // Now front slice has 128 bytes without '\n'; push more bytes so buffer wraps and hits `limit`.
        let mut rest = vec![b'b'; 200];
        rest.push(b'\n');
        rest.extend(std::iter::repeat_n(b'c', limit - 128 - rest.len()));
        push_scrollback_limited(&mut wrapped, &rest, limit);
        assert_eq!(wrapped.len(), limit);
        let (front, back) = wrapped.as_slices();
        assert!(!front.is_empty() && !back.is_empty(), "expected wrapped VecDeque");
        assert!(!front.contains(&b'\n'), "newline should fall in back slice");
        let wrapped_start = scrollback_replay_start(&wrapped, limit);
        assert_eq!(wrapped_start, 128 + 201);
        assert_eq!(
            frame_scrollback_from_deque(&wrapped, wrapped_start, None),
            reference_frame(&wrapped, limit, None)
        );

        // 3. Wrapped deque at limit where the first newline sits in the front slice.
        let mut wrapped_front: VecDeque<u8> = VecDeque::with_capacity(limit);
        wrapped_front.extend(vec![b'z'; limit - 64]);
        wrapped_front.drain(..(limit - 128));
        wrapped_front[10] = b'\n';
        let fill = vec![b'q'; limit - wrapped_front.len()];
        push_scrollback_limited(&mut wrapped_front, &fill, limit);
        assert!(!wrapped_front.as_slices().0.is_empty() && !wrapped_front.as_slices().1.is_empty());
        let front_start = scrollback_replay_start(&wrapped_front, limit);
        assert_eq!(front_start, 11);
        assert_eq!(
            frame_scrollback_from_deque(&wrapped_front, front_start, None),
            reference_frame(&wrapped_front, limit, None)
        );

        // 4. End-to-end attach_sized_framed on a live pane with wrapped scrollback.
        let terminals = Terminals::new();
        terminals.set_scrollback_limits(1024, 16 * 1024);
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(8));
        let dir = tempfile::tempdir().unwrap();
        pane(&terminals, &sink, &dir, "framed:1", "sleep 30");
        {
            let sb = terminals.panes.lock().unwrap()["framed:1"].scrollback.clone();
            let mut guard = sb.lock().unwrap();
            push_scrollback_limited(&mut guard, &vec![b'x'; 700], 1024);
            let mut tail = b"cut-prefix\nhello-framed-world\n".to_vec();
            tail.extend(std::iter::repeat_n(b'y', 600));
            push_scrollback_limited(&mut guard, &tail, 1024);
            assert!(
                !guard.as_slices().0.is_empty() && !guard.as_slices().1.is_empty(),
                "expected wrapped live scrollback"
            );
        }
        let expected_replay = {
            let sb = terminals.panes.lock().unwrap()["framed:1"].scrollback.clone();
            let guard = sb.lock().unwrap();
            reference_frame(&guard, 1024, None)
        };
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        let tx = Mutex::new(tx);
        terminals.attach_sized_framed(
            "main",
            "framed:1",
            "tok-framed",
            Box::new(move |frame| tx.lock().unwrap().send(frame).is_ok()),
        );
        let first_frame = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(first_frame, expected_replay);
        assert_eq!(&first_frame[..4], &[0, 0, 0, 0]);
        terminals.kill_all();
    }
}
