//! Ownership and client lifetime of a local `terminalx-serve` process.
//!
//! The hook publication lock elects a discovery endpoint, not a store owner.
//! This lock is acquired before stores are opened and held until shutdown.
//! Client leases are independent of agent lifetime: losing a window is never
//! a stop request. Commands and idle shutdown serialize through one gate.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

use crate::control::ControlError;

pub mod stream;
pub mod fd_limit;
pub(crate) mod window;
pub mod calls;
pub(crate) mod history;
pub mod mobile;
pub mod mobile_output;
#[cfg(all(target_os = "macos", feature = "local-ui"))]
pub(crate) mod platform;

fn native_tray() -> bool {
    #[cfg(all(target_os = "macos", feature = "local-ui"))]
    { platform::running() }
    #[cfg(not(all(target_os = "macos", feature = "local-ui")))]
    { false }
}
pub(crate) mod workspaces;
pub(crate) mod permissions;
pub(crate) mod scrollback;
pub(crate) mod idle;
pub mod client;
pub mod sessions;
pub mod launch;
#[cfg(unix)]
pub mod handover;
pub mod log_file;
pub mod bridge;
pub mod desktop;
pub mod terminals;
pub mod typing;
#[cfg(feature = "desktop")]
pub(crate) mod supervisor;
#[cfg(feature = "desktop")]
pub mod ui;
#[cfg(feature = "desktop")]
pub(crate) mod replace;
#[cfg(feature = "desktop")]
pub(crate) mod update_plan;
#[cfg(all(unix, feature = "desktop"))]
pub(crate) mod window_consent;

pub const PROTOCOL: u64 = 1;

/// What the menu-bar owner's notification says about an agent event while
/// no window is open, when it says anything: its title, and the line under
/// the session's name. A permission request says who asked in the card's
/// own words: in bypass mode, Claude Code's safety check (#775).
pub fn background_notice(payload: &crate::events::Payload) -> Option<(&'static str, Option<String>)> {
    use crate::events::Payload;
    match payload {
        Payload::TurnCompleted { .. } => Some(("Agent finished", None)),
        Payload::PermissionRequested { reason, .. } => Some(("Agent needs you", reason.clone())),
        Payload::QuestionsAsked { .. } => Some(("Agent needs you", None)),
        _ => None,
    }
}

/// The handover record this runtime writes (#765), which a desktop needs to
/// hand it over rather than stop it; `None` where it cannot be handed over.
fn handover_format() -> Option<u32> {
    #[cfg(unix)]
    { Some(handover::FORMAT) }
    #[cfg(not(unix))]
    { None }
}
/// The handover record formats this build's runtime reads: none where a
/// runtime cannot be handed over.
pub(crate) fn handover_formats() -> &'static [u32] {
    #[cfg(unix)]
    { handover::FORMATS }
    #[cfg(not(unix))]
    { &[] }
}

/// What the event socket understands within [`PROTOCOL`], so a desktop and a
/// runtime of different builds still attach. 2 (#716): a hello names the one
/// stream its connection carries, and the runtime says when a terminal view
/// fell behind or events were missed instead of closing the connection.
pub const STREAM_VERSION: u64 = 2;
pub const IDLE_GRACE: Duration = Duration::from_secs(60);
const LEASE_TIME: Duration = Duration::from_secs(20);
const MAX_CLIENTS: usize = 64;

pub struct Owner {
    _file: std::fs::File,
}

/// Another runtime serves the data directory now.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct InUse(&'static str);

/// How often a service looks whether the data directory is free.
const FREE_EVERY: Duration = Duration::from_secs(2);

impl Owner {
    /// [`Self::acquire`] for the installed service: a data directory another
    /// runtime serves is waited for, not failed over. It takes over when that
    /// one ends, so a server has one that comes back by itself. Says whether
    /// it had to wait: the program it was started from may be another by then.
    pub fn acquire_when_free(root: &Path) -> Result<(Self, bool)> {
        let mut said = false;
        // Whoever serves it now may make way for one that waits.
        let mut announced = None;
        let mut failed = false;
        loop {
            match Self::acquire(root) {
                Err(error) if error.is::<InUse>() => {
                    if !said {
                        log::info!("another TerminalX runtime serves {}; this service waits and takes over when it ends", root.display());
                        said = true;
                    }
                    if announced.is_none() {
                        match crate::data_version::announce_waiting(root, &semver::Version::parse(env!("CARGO_PKG_VERSION"))?) {
                            Ok(waiting) => announced = Some(waiting),
                            // Tried again at each look; said once, or it would fill the log.
                            Err(error) if !failed => {
                                log::warn!("the runtime that serves {} is not told that this service waits, so it does not make way; tried again: {error:#}", root.display());
                                failed = true;
                            }
                            Err(_) => {}
                        }
                    }
                    std::thread::sleep(FREE_EVERY);
                }
                outcome => return outcome.map(|owner| (owner, said)),
            }
        }
    }

    #[cfg(unix)]
    pub fn acquire(root: &Path) -> Result<Self> {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};

        let run = root.join("run");
        match std::fs::DirBuilder::new().mode(0o700).create(&run) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error).context("create local runtime directory"),
        }
        let metadata = std::fs::symlink_metadata(&run)?;
        // SAFETY: geteuid has no preconditions.
        let uid = unsafe { libc::geteuid() };
        if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
            bail!("local runtime directory must be an owner-only directory, not a symlink");
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(run.join("local-runtime.lock"))
            .context("open local runtime ownership lock")?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 || metadata.nlink() != 1 {
            bail!("local runtime lock must be a private regular file with one link");
        }
        // SAFETY: the descriptor belongs to `file`, which stays open in Owner.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::WouldBlock {
                return Err(InUse("another local runtime owns this data directory").into());
            }
            return Err(error).context("lock the local runtime ownership file");
        }
        // An older desktop does not hold our new lock. Never reset its stores
        // or rotate its credentials while it is serving this home.
        if std::os::unix::net::UnixStream::connect(run.join("hooks.sock")).is_ok() {
            return Err(InUse("another TerminalX process is serving this data directory; attach to it or close it first").into());
        }
        Ok(Self { _file: file })
    }

    /// The ownership the runtime this process was held, handed over with
    /// its descriptor (#765). The lock is the open file's, so it was never let go.
    #[cfg(unix)]
    pub fn adopt(lock: std::os::fd::OwnedFd) -> Result<Self> {
        use std::os::fd::AsRawFd;
        let file = std::fs::File::from(lock);
        // Taking a lock this open file already holds succeeds at once; one
        // it does not hold is someone else's, and refused.
        // SAFETY: the descriptor belongs to `file`, which stays open in Owner.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(std::io::Error::last_os_error()).context("the handed-over ownership lock is not held");
        }
        Ok(Self { _file: file })
    }

    /// The descriptor that holds the lock, which a handover keeps open.
    #[cfg(unix)]
    pub(crate) fn descriptor(&self) -> std::os::fd::RawFd {
        use std::os::fd::AsRawFd;
        self._file.as_raw_fd()
    }

    /// The Windows ownership lock: `run/` owner-only, the lock a private
    /// regular file with one name, held exclusively while this owner lives.
    #[cfg(windows)]
    pub fn acquire(root: &Path) -> Result<Self> {
        let run = root.join("run");
        crate::private_fs::create_dir(&run, "local runtime directory")?;
        let path = run.join("local-runtime.lock");
        let file = crate::private_fs::create_file(&path, false).context("open local runtime ownership lock")?;
        drop(crate::private_fs::open_file(&path, "local runtime lock")?);
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Err(InUse("another local runtime owns this data directory").into()),
            Err(std::fs::TryLockError::Error(error)) => return Err(error).context("lock the local runtime ownership file"),
        }
        // An older desktop does not hold our new lock. Never reset its stores
        // or rotate its credentials while it is serving this home.
        if crate::ipc::connect(&crate::ipc::published(root)).is_ok() {
            bail!("another TerminalX process is serving this data directory; attach to it or close it first");
        }
        Ok(Self { _file: file })
    }
}

/// [`stop_all`] from the menu this runtime shows itself while no window is open: a person chose it there.
#[cfg_attr(not(all(target_os = "macos", feature = "local-ui")), allow(dead_code))]
pub(crate) fn stop_all_for_person(manager: &crate::session::SessionManager, lifetime: &Lifetime) -> Result<Value, ControlError> {
    stop_all(manager, lifetime, json!({"epoch": lifetime.status()["epoch"], "byPerson": true}))
}

/// Both the control socket and unattached native tray use this stop coordinator.
/// Refuse unresolved guest work before committing a stop of the host owner.
pub(crate) fn stop_all(manager: &crate::session::SessionManager, lifetime: &Lifetime, params: Value) -> Result<Value, ControlError> {
    #[cfg(unix)]
    let _vm_stop = crate::local_vm::supervisor::prepare_stop().map_err(|error| ControlError::new("local_vm_unresolved", format!("{error:#}"), None::<String>))?;
    let by_person = params["byPerson"] == true;
    let result = lifetime.command("runtime.stopAll", params)?;
    // First of all: it must hold also when an agent does not end, and the person quits all the same.
    if by_person {
        // None goes on by itself now, so one that was set aside until it needs the person does need them.
        for session in manager.auto_resume().all_stopped_by_a_person() { manager.bring_back(&session); }
    }
    if let Err(error) = manager.stop_all_confirmed() {
        lifetime.stop_failed();
        return Err(ControlError::new("internal", format!("{error:#}"), None::<String>));
    }
    Ok(result)
}

struct State {
    starting: bool,
    leases: HashMap<String, Arc<Attachment>>,
    requests: usize,
    idle: idle::IdleRestTracker,
    stop_requested: bool,
    stop_failed: bool,
    exiting: bool,
}

/// A live UI attachment can delegate scoped sharing operations. Its grant
/// is checked again at the writer without acquiring the lifetime mutex.
/// Disconnect revokes this same object; renewal cannot resurrect a removed
/// attachment or a permit from another owner generation.
pub(crate) struct Attachment(Mutex<Option<Instant>>);

impl Attachment {
    pub(crate) fn valid(&self) -> bool { self.valid_at(Instant::now()) }

    fn valid_at(&self, now: Instant) -> bool {
        self.0.lock().unwrap().is_some_and(|deadline| deadline > now)
    }

    /// Linearize a write against detach/stop. The writer acquires this only
    /// after its sharing checks, and retains it through the actual write.
    pub(crate) fn enter(&self) -> Result<std::sync::MutexGuard<'_, Option<Instant>>> {
        let deadline = self.0.lock().unwrap();
        if deadline.is_none_or(|deadline| deadline <= Instant::now()) {
            bail!("The sharing attachment expired or disconnected before delivery.");
        }
        Ok(deadline)
    }

    fn revoke(&self) { *self.0.lock().unwrap() = None; }
}

pub struct Lifetime {
    pub(crate) window: window::Registry,
    epoch: String,
    stream_socket: std::sync::OnceLock<std::path::PathBuf>,
    state: Mutex<State>,
    /// When the owner's loop last finished a pass, once it is running. A
    /// window's watchdog reads its age from `status`: a loop that stopped
    /// turning is an owner wedged behind a lock, even while `status` itself
    /// still answers (#661).
    turned: Mutex<Option<Instant>>,
    /// Proactive FD headroom monitor for logging pressure warnings before
    /// the process hits `RLIMIT_NOFILE`.
    fd_guard: Mutex<fd_limit::FdHeadroomGuard>,
    /// Event connections to this runtime's socket open now (`stream::desktop_attached`).
    pub(crate) event_connections: std::sync::atomic::AtomicUsize,
}

pub struct RequestGuard(Arc<Lifetime>);

impl Drop for RequestGuard {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().requests -= 1;
    }
}

/// How a runtime already looking for the moment to hand over begins its
/// refusal of a second request (`handover_busy`): the desktop reads it as
/// the first still going, not as one more refusal to wait longer after.
pub(crate) const ALREADY_HANDING_OVER: &str = "This runtime is already being handed over";

fn unavailable() -> ControlError {
    ControlError::new("runtime_stopping", "The local runtime is stopping; no new work was accepted.", None::<String>)
}

impl Lifetime {
    pub fn new(grace: Duration) -> Arc<Self> {
        let mut idle = idle::IdleRestTracker::new(grace);
        idle.arm(Instant::now());
        Arc::new(Self {
            window: window::Registry::default(),
            epoch: uuid::Uuid::new_v4().to_string(),
            stream_socket: std::sync::OnceLock::new(),
            turned: Mutex::new(None),
            fd_guard: Mutex::new(fd_limit::FdHeadroomGuard::default()),
            event_connections: std::sync::atomic::AtomicUsize::new(0),
            state: Mutex::new(State {
                starting: false,
                leases: HashMap::new(), requests: 0, idle,
                stop_requested: false, stop_failed: false, exiting: false,
            }),
        })
    }

    pub(crate) fn starting(grace: Duration) -> Arc<Self> {
        let lifetime = Self::new(grace);
        lifetime.state.lock().unwrap().starting = true;
        lifetime
    }

    pub(crate) fn ready(&self) {
        let mut state = self.state.lock().unwrap();
        state.starting = false;
        state.idle.arm(Instant::now());
        self.turned();
    }

    /// The owner's loop finished a pass.
    pub(crate) fn turned(&self) {
        let now = Instant::now();
        *self.turned.lock().unwrap() = Some(now);
        let sample = self.fd_guard.lock().unwrap().should_sample(now);
        if sample {
            if let Some(usage) = fd_limit::snapshot() {
                self.observe_fd_usage(usage, now);
            }
        }
    }

    fn observe_fd_usage(&self, usage: fd_limit::FdUsage, now: Instant) {
        if let Some(event) = self.fd_guard.lock().unwrap().observe(usage, now) {
            fd_limit::log_pressure("local runtime", event);
        }
    }

    pub fn enter(self: &Arc<Self>) -> Result<RequestGuard, ControlError> {
        self.enter_command(false)
    }

    pub(crate) fn enter_command(self: &Arc<Self>, stop_retry: bool) -> Result<RequestGuard, ControlError> {
        let mut state = self.state.lock().unwrap();
        if state.starting {
            return Err(ControlError::new("runtime_starting", "The local runtime is restoring its stores.", None::<String>));
        }
        if state.exiting || (state.stop_requested && !(stop_retry && state.stop_failed)) {
            return Err(unavailable());
        }
        state.requests += 1;
        Ok(RequestGuard(self.clone()))
    }

    pub(crate) fn epoch(&self) -> &str { &self.epoch }

    pub fn status(&self) -> Value {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        state.leases.retain(|_, attachment| attachment.valid_at(now));
        let loop_age = self.turned.lock().unwrap().map(|turned| now.saturating_duration_since(turned).as_millis() as u64);
        let fd_usage = fd_limit::snapshot();
        if let Some(usage) = fd_usage {
            self.observe_fd_usage(usage, now);
        }
        // `version` and `mobileFeatures` (#730): a desktop compares the first
        // with its own to bring this runtime along with an update, and offers
        // a phone only the features named in the second.
        json!({ "protocol": PROTOCOL, "epoch": self.epoch, "attachedClients": state.leases.len(),
            "stopping": state.stop_requested || state.exiting, "idleGraceSeconds": state.idle.rest_after().as_secs(),
            "eventSocket": self.stream_socket.get(), "streamVersion": STREAM_VERSION, "nativeTray": native_tray(), "loopAgeMs": loop_age,
            "fdUsage": fd_usage,
            "version": env!("CARGO_PKG_VERSION"), "mobileFeatures": mobile::features(), "handover": handover_format() })
    }

    pub(crate) fn attachment(&self, epoch: &str, lease: &str) -> anyhow::Result<Arc<Attachment>> {
        let state = self.state.lock().unwrap();
        if epoch != self.epoch || state.starting || state.exiting || state.stop_requested {
            bail!("The runtime attachment is no longer current.");
        }
        state.leases.get(lease).filter(|attachment| attachment.valid()).cloned()
            .ok_or_else(|| anyhow::anyhow!("The runtime attachment expired or disconnected."))
    }

    /// An attachment the runtime holds for the phones it serves itself
    /// (PRO-359), as a window holds one for the phones it serves: their
    /// grants belong to it. It needs no heartbeat. It ends with
    /// [`Self::release`], Stop all or shutdown, and while it is held the
    /// runtime is not idle. Answers its lease.
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(crate) fn hold(&self) -> anyhow::Result<String> {
        /// Far enough that it never lapses, near enough not to overflow.
        const HELD: Duration = Duration::from_secs(10 * 365 * 24 * 60 * 60);
        let mut state = self.state.lock().unwrap();
        if state.starting || state.exiting || state.stop_requested {
            bail!("The local runtime is not accepting attachments now.");
        }
        if state.leases.len() >= MAX_CLIENTS {
            bail!("Too many attached local clients.");
        }
        let lease = uuid::Uuid::new_v4().to_string();
        state.leases.insert(lease.clone(), Arc::new(Attachment(Mutex::new(Some(Instant::now() + HELD)))));
        state.idle.reset();
        Ok(lease)
    }

    /// Let a lease from [`Self::hold`] go: every grant under it ends.
    #[cfg(unix)]
    pub(crate) fn release(&self, lease: &str) {
        let mut state = self.state.lock().unwrap();
        if let Some(attachment) = state.leases.remove(lease) {
            attachment.revoke();
        }
        if state.leases.is_empty() {
            state.idle.arm_if_unset(Instant::now());
        }
    }

    /// Signal/logout closes owner admission before any blocking child cleanup.
    pub(crate) fn begin_shutdown(&self) {
        let mut state=self.state.lock().unwrap();
        state.exiting=true;
        for attachment in state.leases.values() { attachment.revoke(); }
    }

    pub fn is_stopping(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.stop_requested || state.exiting
    }

    pub fn set_stream_socket(&self, path: std::path::PathBuf) {
        let _ = self.stream_socket.set(path);
    }

    pub fn command(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap();
        state.leases.retain(|_, attachment| attachment.valid_at(now));
        if state.starting {
            return Err(ControlError::new("runtime_starting", "The local runtime is restoring its stores.", None::<String>));
        }
        if state.exiting || (state.stop_requested && !(command == "runtime.stopAll" && state.stop_failed)) {
            return Err(unavailable());
        }
        match command {
            "runtime.attach" => {
                if params["protocol"].as_u64() != Some(PROTOCOL) {
                    return Err(ControlError::new("runtime_incompatible", "No compatible local runtime protocol was requested.", None::<String>));
                }
                if state.leases.len() >= MAX_CLIENTS {
                    return Err(ControlError::new("busy", "Too many attached local clients.", None::<String>));
                }
                let lease = uuid::Uuid::new_v4().to_string();
                state.leases.insert(lease.clone(), Arc::new(Attachment(Mutex::new(Some(now + LEASE_TIME)))));
                state.idle.reset();
                Ok(json!({ "protocol": PROTOCOL, "epoch": self.epoch, "lease": lease,
                    "leaseSeconds": LEASE_TIME.as_secs(), "heartbeatSeconds": 5 }))
            }
            "runtime.heartbeat" | "runtime.detach" => {
                if params["epoch"].as_str() != Some(&self.epoch) {
                    return Err(ControlError::new("runtime_restarted", "This attachment belongs to another runtime.", None::<String>));
                }
                let lease = params["lease"].as_str().ok_or_else(|| ControlError::invalid("lease is required"))?;
                let attachment = state.leases.get(lease).ok_or_else(|| ControlError::new("attachment_expired", "Attach again before using this lease.", None::<String>))?;
                if command == "runtime.heartbeat" {
                    *attachment.0.lock().unwrap() = Some(now + LEASE_TIME);
                } else {
                    attachment.revoke();
                    state.leases.remove(lease);
                    if state.leases.is_empty() {
                        state.idle.arm(now);
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "runtime.stopAll" => {
                // Bind a destructive request to the owner the client saw, so a
                // delayed request cannot stop a replacement runtime.
                if params["epoch"].as_str() != Some(&self.epoch) {
                    return Err(ControlError::new("runtime_restarted", "Refresh runtime status before stopping all work.", None::<String>));
                }
                state.stop_requested = true;
                state.stop_failed = false;
                for attachment in state.leases.values() { attachment.revoke(); }
                Ok(json!({ "stopping": true }))
            }
            _ => Err(ControlError::new("unsupported", "Unknown local runtime lifecycle command.", None::<String>)),
        }
    }

    /// `runtime.stopAllIfIdle` (#730): what `runtime.stopAll` does, committed
    /// only while this request is the only one being handled and `idle` finds
    /// nothing it would cut short, under the lock that admits commands. The
    /// caller holds the admission lock, so no turn starts meanwhile either.
    pub(crate) fn stop_all_if(&self, params: &Value, idle: impl FnOnce() -> Result<(), ControlError>) -> Result<Value, ControlError> {
        let mut state = self.state.lock().unwrap();
        if state.starting {
            return Err(ControlError::new("runtime_starting", "The local runtime is restoring its stores.", None::<String>));
        }
        if state.exiting || state.stop_requested { return Err(unavailable()); }
        if params["epoch"].as_str() != Some(&self.epoch) {
            return Err(ControlError::new("runtime_restarted", "Refresh runtime status before stopping all work.", None::<String>));
        }
        if state.requests > 1 {
            return Err(ControlError::new("runtime_busy", "The local runtime is handling another request.", None::<String>));
        }
        idle()?;
        state.stop_requested = true;
        state.stop_failed = false;
        for attachment in state.leases.values() { attachment.revoke(); }
        Ok(json!({ "stopping": true }))
    }

    pub(crate) fn stop_failed(&self) {
        self.state.lock().unwrap().stop_failed = true;
    }

    /// Commit shutdown under the same lock that admits commands. Callers
    /// must include unknown/live terminal work rather than guessing from silence.
    pub fn should_exit(&self, busy: impl FnOnce() -> bool) -> bool {
        self.should_exit_at(Instant::now(), busy)
    }

    pub(crate) fn should_exit_checked(&self, busy: impl FnOnce() -> bool, confirm: impl FnOnce() -> bool) -> bool {
        self.should_exit_confirmed(Instant::now(), busy, confirm)
    }

    fn should_exit_at(&self, now: Instant, busy: impl FnOnce() -> bool) -> bool {
        self.should_exit_confirmed(now, busy, || true)
    }

    fn should_exit_confirmed(&self, now: Instant, busy: impl FnOnce() -> bool, confirm: impl FnOnce() -> bool) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.starting { return false; }
        if state.requests != 0 { return false; }
        if state.stop_requested {
            if state.stop_failed { return false; }
            state.exiting = true;
            return true;
        }
        let had_clients = !state.leases.is_empty();
        state.leases.retain(|_, attachment| attachment.valid_at(now));
        if !state.leases.is_empty() || self.window.available() || busy() {
            state.idle.reset();
            return false;
        }
        if had_clients {
            state.idle.arm(now);
        }
        if matches!(
            state.idle.evaluate(now, &idle::IdleRestSnapshot::default(), confirm),
            idle::IdleRestDecision::ExitNow
        ) {
            state.exiting = true;
        }
        state.exiting
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signal_shutdown_revokes_attachments_and_closes_admission_before_cleanup() {
        let life=Lifetime::new(Duration::ZERO);
        let lease=life.command("runtime.attach",json!({"protocol":1})).unwrap();
        life.begin_shutdown();
        assert!(life.is_stopping());
        assert!(life.enter().is_err());
        assert!(life.command("runtime.heartbeat",lease).is_err());
        assert!(life.command("runtime.attach",json!({"protocol":1})).is_err());
    }

    #[test]
    fn a_background_notice_says_who_asked_for_permission() {
        use crate::events::Payload;
        let asked = |reason: Option<&str>| Payload::PermissionRequested {
            request_id: "r".into(), tool_use_id: String::new(), tool_name: "Bash".into(), input: json!({"command": "ls"}),
            cwd: None, title: None, description: Some("List files".into()), reason: reason.map(String::from), agent_id: None, agent_type: None, options: vec![],
        };
        let reason = crate::harness::claude::mapper::safety_check_reason("Bash");
        assert_eq!(background_notice(&asked(Some(reason))), Some(("Agent needs you", Some(reason.to_string()))));
        assert_eq!(background_notice(&asked(None)), Some(("Agent needs you", None)), "the agent's own description is not who asked");
        assert_eq!(background_notice(&Payload::ModelRequestStarted), None);
    }

    #[test]
    fn failed_stop_stays_available_only_for_an_explicit_retry() {
        let life = Lifetime::new(Duration::ZERO);
        let request = life.enter().unwrap();
        life.command("runtime.stopAll", json!({"epoch":life.epoch})).unwrap();
        life.stop_failed();
        drop(request);
        assert!(!life.should_exit(|| false));
        assert!(life.enter().is_err());
        assert!(life.command("runtime.attach", json!({"protocol":PROTOCOL})).is_err());
        let retry = life.enter_command(true).unwrap();
        assert!(life.command("runtime.stopAll", json!({"epoch":"old-owner"})).is_err());
        assert!(!life.should_exit(|| false));
        life.command("runtime.stopAll", json!({"epoch":life.epoch})).unwrap();
        assert!(!life.should_exit(|| false), "the stop acknowledgement is still being prepared");
        drop(retry);
        assert!(life.should_exit(|| false));
    }

    #[test]
    fn detach_serializes_with_an_admitted_write_and_refuses_the_next_one() {
        let life = Lifetime::new(IDLE_GRACE);
        let attached = life.command("runtime.attach", json!({"protocol": PROTOCOL})).unwrap();
        let grant = life.attachment(&life.epoch, attached["lease"].as_str().unwrap()).unwrap();
        let write = grant.enter().unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let detached = life.clone();
        let worker = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            detached.command("runtime.detach", attached).unwrap();
            done_tx.send(()).unwrap();
        });
        started_rx.recv().unwrap();
        assert!(done_rx.recv_timeout(Duration::from_millis(50)).is_err());
        drop(write);
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        worker.join().unwrap();
        assert!(grant.enter().is_err());
    }

    #[test]
    fn scoped_attachment_is_revoked_on_disconnect_and_cannot_follow_a_new_lease() {
        let life = Lifetime::new(IDLE_GRACE);
        let attached = life.command("runtime.attach", json!({"protocol": PROTOCOL})).unwrap();
        let grant = life.attachment(&life.epoch, attached["lease"].as_str().unwrap()).unwrap();
        assert!(grant.valid());
        assert!(!grant.valid_at(Instant::now() + LEASE_TIME));
        assert!(life.attachment("wrong-owner", attached["lease"].as_str().unwrap()).is_err());
        life.command("runtime.detach", attached.clone()).unwrap();
        assert!(!grant.valid());
        assert!(life.command("runtime.heartbeat", attached).is_err());
        let next = life.command("runtime.attach", json!({"protocol": PROTOCOL})).unwrap();
        let next_grant = life.attachment(&life.epoch, next["lease"].as_str().unwrap()).unwrap();
        assert!(next_grant.valid());
        assert!(!grant.valid());
        life.command("runtime.stopAll", json!({"epoch":life.epoch})).unwrap();
        assert!(!next_grant.valid());
    }

    #[test]
    fn startup_recovery_precedes_admission_and_idle_exit() {
        let life = Lifetime::starting(Duration::ZERO);
        assert!(life.enter().is_err());
        assert!(life.command("runtime.attach", json!({"protocol": PROTOCOL})).is_err());
        assert!(!life.should_exit_at(Instant::now() + Duration::from_secs(100), || false));
        life.ready();
        assert!(life.enter().is_ok());
        assert!(life.command("runtime.attach", json!({"protocol": PROTOCOL})).is_ok());
        assert_eq!(life.status()["attachedClients"], 1);
    }

    #[test]
    fn status_says_how_long_ago_the_owners_loop_finished_a_pass() {
        let life = Lifetime::starting(Duration::ZERO);
        assert!(life.status()["loopAgeMs"].is_null(), "no pass is owed before the loop starts");
        life.ready();
        assert!(life.status()["loopAgeMs"].as_u64().unwrap() < 1_000);
        // A loop held up behind a lock stops turning; its age grows.
        *life.turned.lock().unwrap() = Instant::now().checked_sub(Duration::from_secs(90));
        assert!(life.status()["loopAgeMs"].as_u64().unwrap() >= 90_000);
        life.turned();
        assert!(life.status()["loopAgeMs"].as_u64().unwrap() < 1_000);
    }

    /// #730: a desktop learns from the runtime's own answer which build it
    /// attached to and what it may offer a phone through it.
    #[test]
    fn status_names_the_runtimes_version_and_the_phone_features_it_serves() {
        let status = Lifetime::new(IDLE_GRACE).status();
        assert_eq!(status["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(status["mobileFeatures"], mobile::features());
    }

    #[test]
    fn detach_and_expiry_never_end_busy_work() {
        let life = Lifetime::new(Duration::from_secs(1));
        let attached = life.command("runtime.attach", json!({"protocol": PROTOCOL})).unwrap();
        assert!(!life.should_exit_at(Instant::now() + Duration::from_secs(100), || true));
        assert!(life.command("runtime.heartbeat", attached).is_err());
        let now = Instant::now() + Duration::from_secs(101);
        assert!(!life.should_exit_at(now, || false));
        assert!(life.should_exit_at(now + Duration::from_secs(1), || false));
        assert!(life.enter().is_err());
    }

    /// #730: a desktop replacing this runtime by itself stops it only while
    /// nothing is under way, decided under the lock that admits requests.
    #[test]
    fn a_stop_if_idle_commits_only_while_nothing_else_is_under_way() {
        let life = Lifetime::new(IDLE_GRACE);
        let epoch = json!({"epoch": life.epoch});
        let busy = || Err(ControlError::new("runtime_busy", "an agent is in the middle of a turn", None::<String>));
        let this = life.enter().unwrap();
        assert_eq!(life.stop_all_if(&epoch, busy).unwrap_err().code, "runtime_busy");
        assert!(life.enter().is_ok(), "refused: nothing was stopped, and work is still admitted");
        let other = life.enter().unwrap();
        assert_eq!(life.stop_all_if(&epoch, || panic!("not asked while another request runs")).unwrap_err().code, "runtime_busy");
        drop(other);
        assert_eq!(life.stop_all_if(&json!({"epoch": "replaced"}), || Ok(())).unwrap_err().code, "runtime_restarted");
        assert_eq!(life.stop_all_if(&epoch, || Ok(())).unwrap(), json!({"stopping": true}));
        assert!(life.enter().is_err(), "stopping: no new work");
        assert!(!life.should_exit(|| false), "its own request is still being answered");
        drop(this);
        assert!(life.should_exit(|| false));
    }

    #[test]
    fn stop_waits_for_accepted_requests_and_refuses_new_work() {
        let life = Lifetime::new(IDLE_GRACE);
        let request = life.enter().unwrap();
        assert!(life.command("runtime.stopAll", json!({"epoch":"stale"})).is_err());
        life.command("runtime.stopAll", json!({"epoch":life.epoch})).unwrap();
        assert!(life.enter().is_err());
        assert!(!life.should_exit(|| true));
        drop(request);
        assert!(life.should_exit(|| true));
    }

    #[test]
    fn compatibility_failure_does_not_attach_or_stop() {
        let life = Lifetime::new(IDLE_GRACE);
        assert!(life.command("runtime.attach", json!({"protocol": PROTOCOL + 1})).is_err());
        assert_eq!(life.status()["attachedClients"], 0);
        assert!(life.enter().is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn ownership_is_exclusive_and_survives_lock_path_reuse() {
        // A concurrent test can fork while this process holds the flock. Even
        // with CLOEXEC, that child retains the shared open file until exec or
        // exit, so dropping our descriptor need not immediately release it.
        // Run the same exclusivity/reacquisition oracle without unrelated forks.
        const CHILD: &str = "TERMINALX_TEST_RUNTIME_OWNER_CHILD";
        if std::env::var_os(CHILD) != Some("1".into()) {
            let dir = tempfile::tempdir().unwrap();
            let log = std::fs::File::create(dir.path().join("child.log")).unwrap();
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "local_runtime::tests::ownership_is_exclusive_and_survives_lock_path_reuse", "--nocapture", "--test-threads=1"])
                .env(CHILD, "1")
                .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log)
                .spawn().unwrap();
            let until = Instant::now() + Duration::from_secs(20);
            let status = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break status,
                    Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
                    result => {
                        let _ = child.kill();
                        child.wait().expect("reap ownership test child");
                        panic!("ownership test child did not complete: {result:?}");
                    }
                }
            };
            assert!(status.success(), "{}", std::fs::read_to_string(dir.path().join("child.log")).unwrap());
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let owner = Owner::acquire(home.path()).unwrap();
        assert!(Owner::acquire(home.path()).is_err());
        drop(owner);
        let _next_owner = Owner::acquire(home.path()).expect("reacquire the released ownership lock");
    }

    #[cfg(unix)]
    #[test]
    fn refuse_symlink_and_legacy_live_owner() {
        let home = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), home.path().join("run")).unwrap();
        assert!(Owner::acquire(home.path()).is_err());
        std::fs::remove_file(home.path().join("run")).unwrap();
        drop(Owner::acquire(home.path()).unwrap());
        let _listener = std::os::unix::net::UnixListener::bind(home.path().join("run/hooks.sock")).unwrap();
        assert!(Owner::acquire(home.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_status_reports_fd_usage_telemetry() {
        let life = Lifetime::new(IDLE_GRACE);
        life.turned();
        let status = life.status();
        let fd_usage: fd_limit::FdUsage = serde_json::from_value(status["fdUsage"].clone())
            .expect("status.fdUsage must deserialize into FdUsage");
        assert!(fd_usage.open > 0, "{fd_usage:?}");
        assert!(fd_usage.soft_limit >= fd_usage.open, "{fd_usage:?}");
        assert!(fd_usage.usage_pct <= 100, "{fd_usage:?}");
    }
}
