//! Replacing the runtime without stopping what it runs (#765).
//!
//! Every agent and terminal belongs to the runtime process: it holds each
//! terminal's master, each agent is its child, and each agent's hooks dial a
//! socket named for its pid. So the runtime is replaced in place. Asked to
//! hand over (`runtime.handover`), it holds everything still, writes down
//! what it knows in a handover record, keeps open the descriptors the record
//! names, and execs the newer runtime's binary. The pid does not change: the
//! agents stay its children, their hooks reach the same socket with the same
//! tokens, and every terminal stays open. The new runtime reads the record
//! (`--adopt`) and takes it all over before it serves anything; the app and
//! the phone reconnect as after any lost connection.
//!
//! Nothing is stopped by a handover. What the record's format cannot carry
//! (an agent driven over its standard input and output) is named first
//! (`runtime.handover.plan`); it goes only if the reader agrees to stop it,
//! as Stop does, and then only it. The record is versioned: a runtime reads
//! every format it names in `handover-formats`, and is handed over to only
//! when it reads this one.
//!
//! Only a runtime installed in this home, immutably and with this one's
//! signature, at this version or a newer one, is ever exec'd: whoever can
//! ask for a handover must not be able to put a program of their own in the
//! runtime's place.

use std::collections::HashMap;
use std::ffi::OsString;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::control::ControlError;
use crate::session::handover::{TabRecord, Unsettled};
use crate::session::retire::{Work, WorkKind};

/// The record format this build writes.
pub const FORMAT: u32 = 1;
/// The record formats this build reads.
pub const FORMATS: &[u32] = &[1];
/// The subcommand that says which formats a runtime's binary reads.
pub const FORMATS_COMMAND: &str = "handover-formats";

/// How long each part of the runtime is given to come to rest.
const SETTLE_WITHIN: Duration = Duration::from_secs(10);
/// The longest a handover goes on looking for its moment, whatever is asked.
const PATIENCE_MAX: Duration = Duration::from_secs(600);

/// How a handover given time finds its moment ([`converge`]).
#[derive(Clone, Copy)]
struct Pacing {
    /// How long each part is given to come to rest in an attempt begun at a
    /// moment found quiet: little, as every hook is held meanwhile.
    settle: Duration,
    /// How long a quiet moment is waited for with nothing held back, before
    /// control commands are ([`crate::hooks::Bridge::drain`]).
    drain_after: Duration,
    /// How long commands are held back at a stretch. Whoever sent one waits
    /// that long at most for it to begin: well within the 30 seconds the
    /// command line gives a command, or it would give up on one that is
    /// then carried out all the same.
    drain_for: Duration,
    /// How long they are answered again before being held back once more.
    drain_rest: Duration,
    /// The pause after an attempt that found something unsettled after all,
    /// at first and at most: each such attempt held every hook for a moment.
    gap: (Duration, Duration),
}

const PACING: Pacing = Pacing {
    settle: Duration::from_secs(3),
    drain_after: Duration::from_secs(10),
    drain_for: Duration::from_secs(12),
    drain_rest: Duration::from_secs(10),
    gap: (Duration::from_millis(500), Duration::from_secs(8)),
};

/// What a handover watches to find its moment.
trait Moments {
    /// Wait, holding nothing still, until nothing is under way, or until
    /// `until`: then what still is.
    fn quiet_by(&self, until: std::time::Instant) -> std::result::Result<(), String>;
    fn drain(&self);
    fn undrain(&self);
    /// The time [`converge`] paces itself by, `quiet_by` waits against, and
    /// a deadline is set on. The clock, but for a script whose time passes
    /// only as it says: on a busy machine a thread can be held off the CPU
    /// for longer than a pacing step, which no real handover is affected
    /// by but a test of its pacing would be.
    fn now(&self) -> std::time::Instant { std::time::Instant::now() }
    /// A pause between attempts, on the same clock.
    fn pause(&self, time: Duration) { std::thread::sleep(time) }
}

/// Try `attempt` at moments found quiet until it goes through or `deadline`
/// passes, and then say what was last in the way.
///
/// A runtime with many agents is never at rest at a moment someone else
/// picks: asked to come to rest within ten seconds of an arbitrary instant,
/// it refused for as long as any command happened to be under way then, and
/// every refused attempt had held all its hooks still for those ten seconds.
/// So it picks the moment itself. It watches, holding nothing, for an
/// instant with nothing under way, and only then holds everything still,
/// which then takes no time. If no such instant comes by itself, new control
/// commands are held back for a while, so that those under way end and none
/// takes their place. Only `attempt` not being [`Unsettled`] ends it early.
fn converge(deadline: std::time::Instant, pacing: Pacing, moments: &impl Moments, mut attempt: impl FnMut(Duration) -> Result<()>) -> Result<()> {
    use std::time::Instant;
    let mut last: Option<anyhow::Error> = None;
    let mut gap = pacing.gap.0;
    let mut drain_at = moments.now() + pacing.drain_after;
    let mut draining: Option<Instant> = None;
    let outcome = loop {
        let now = moments.now();
        if now >= deadline {
            break Err(last.unwrap_or_else(|| Unsettled("Nothing came to rest in time".into()).into()));
        }
        match draining {
            None if now >= drain_at => {
                log::info!("no quiet moment for the handover yet; control commands are held back for up to {} s", pacing.drain_for.as_secs());
                moments.drain();
                draining = Some(now + pacing.drain_for);
            }
            Some(until) if now >= until => {
                moments.undrain();
                draining = None;
                drain_at = now + pacing.drain_rest;
            }
            _ => {}
        }
        // Looked at again when the holding back begins or ends.
        let until = deadline.min(draining.unwrap_or(drain_at));
        if let Err(waiting) = moments.quiet_by(until) {
            last = Some(Unsettled(waiting).into());
            continue;
        }
        match attempt(pacing.settle) {
            Ok(()) => break Ok(()),
            Err(error) if error.is::<Unsettled>() => {
                log::info!("the handover found something unsettled at a quiet moment, and looks for another: {error:#}");
                last = Some(error);
                moments.pause(gap.min(deadline.saturating_duration_since(moments.now())));
                gap = (gap * 2).min(pacing.gap.1);
            }
            Err(error) => break Err(error),
        }
    };
    moments.undrain();
    outcome
}

/// The runtime's own state, as a handover watches it.
struct Watched<'a>(&'a Runtime);

impl Moments for Watched<'_> {
    fn quiet_by(&self, until: std::time::Instant) -> std::result::Result<(), String> {
        const LOOK_EVERY: Duration = Duration::from_millis(50);
        loop {
            // The frames first, woken as each ends; the rest is looked at.
            if !self.0.bridge.quiet_by(until) {
                return Err(match self.0.bridge.busy_named() {
                    Some(open) => format!("A hook or control request is still under way: {open}"),
                    None => "A hook or control request was under way".into(),
                });
            }
            let waiting = if crate::issue_pipeline::engine::steps_running() != 0 {
                Some("An Autopilot step is under way".to_string())
            } else if !crate::issue_pipeline::admission::free() {
                Some("A prompt or an agent's start is being admitted".to_string())
            } else {
                self.0.manager.unsettled_now()
            };
            let Some(waiting) = waiting else { return Ok(()) };
            if std::time::Instant::now() + LOOK_EVERY >= until { return Err(waiting); }
            std::thread::sleep(LOOK_EVERY);
        }
    }

    fn drain(&self) { self.0.bridge.drain(); }
    fn undrain(&self) { self.0.bridge.undrain(); }
}
/// How long the binary taking over is given to say what it reads.
const ASK_WITHIN: Duration = Duration::from_secs(30);
/// How long the reply to the handover may take to be written before exec.
const REPLY_WITHIN: Duration = Duration::from_secs(5);

mod bytes {
    use super::*;
    pub fn serialize<S: serde::Serializer>(value: &[u8], serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(value))
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Vec<u8>, D::Error> {
        base64::engine::general_purpose::STANDARD.decode(String::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

/// Everything a runtime hands to the one that replaces it.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub format: u32,
    /// The version of the runtime that wrote it.
    pub from: String,
    pub pid: u32,
    /// The data directory's ownership lock, held.
    pub owner: RawFd,
    pub control: ControlRecord,
    #[serde(default)]
    pub frames: Vec<FrameRecord>,
    #[serde(default)]
    pub decisions: Vec<ParkedRecord>,
    #[serde(default)]
    pub panes: Vec<PaneRecord>,
    #[serde(default)]
    pub(crate) retained: Vec<crate::local_runtime::scrollback::History>,
    #[serde(default)]
    pub groups: Vec<u32>,
    /// Supervised Linux launches no live pane holds: an exited shell's jobs,
    /// or a stop still unconfirmed (#467).
    #[cfg(target_os = "linux")]
    #[serde(default)]
    pub(crate) supervised: Vec<SupervisedRecord>,
    #[serde(default)]
    pub(crate) tabs: Vec<TabRecord>,
    /// Each tab's last state as activity history counted it, so work under
    /// way is counted once, for its whole time.
    #[serde(default)]
    pub activity: Vec<crate::store::activity::CarriedTab>,
    /// Live pooled `codex app-server` children carried across Unix `exec()`.
    #[serde(default)]
    pub structured_codex_servers:
        Vec<crate::structured_chat::handover::StructuredCodexServerEnvelope>,
    /// Live structured stdio agent sessions carried across Unix `exec()`.
    #[serde(default)]
    pub structured_agents: Vec<crate::structured_chat::handover::StructuredAgentEnvelope>,
    /// The window's process (pid, start time) this runtime knew (PRO-468):
    /// its frames held across the exec are answered as the window's.
    #[serde(default)]
    pub window: Option<(i32, u64)>,
}

/// The launch's hook and control sockets.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlRecord {
    pub socket: PathBuf,
    pub token: String,
    /// The listener on `socket`.
    pub own: RawFd,
    /// The home's published socket's listener and its lock, when held.
    pub published: Option<(RawFd, RawFd)>,
}

/// A hook or control frame read and not answered.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameRecord {
    pub fd: RawFd,
    pub line: String,
    /// Read while the bridge was frozen, from what would otherwise have
    /// waited in the socket's queue (PRO-589). Absent from older records.
    #[serde(default)]
    pub queued: bool,
}

/// A hook waiting on a decision.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParkedRecord {
    pub fd: RawFd,
    pub request_id: String,
}

/// A terminal.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneRecord {
    pub id: String,
    pub fd: RawFd,
    pub pid: Option<u32>,
    pub group: Option<u32>,
    pub explicit_command: bool,
    #[serde(default)]
    pub environment: Option<crate::store::environment::Stamp>,
    pub cwd: String,
    pub created: String,
    pub tty: Option<PathBuf>,
    pub cols: u16,
    pub rows: u16,
    #[serde(with = "bytes")]
    pub scrollback: Vec<u8>,
    pub printed: u64,
    #[serde(with = "bytes")]
    pub screen: Vec<u8>,
    pub quiet_ms: Option<u64>,
    pub title: Option<String>,
    #[serde(default)]
    pub renamed: bool,
    #[serde(default)]
    pub docked: Option<bool>,
    /// The launch's supervisor, on Linux (#467).
    #[cfg(target_os = "linux")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) supervisor: Option<SupervisorRecord>,
}

/// A launch's supervisor: what it stood at, and its control channel.
#[cfg(target_os = "linux")]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SupervisorRecord {
    pub(crate) state: crate::pty::supervisor::Carried,
    pub(crate) fd: RawFd,
}

/// A supervised launch no live pane holds, under the pane id it had.
#[cfg(target_os = "linux")]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SupervisedRecord {
    pub(crate) id: String,
    pub(crate) supervisor: SupervisorRecord,
}

/// What `handover-formats` prints: which records this binary reads.
pub fn formats() -> Value {
    json!({ "version": env!("CARGO_PKG_VERSION"), "formats": FORMATS })
}

// Older senders do not check structured chats under the tab locks. Decline
// their probe while a published turn is active so the desktop reattaches
// to the old runtime. New senders check live state again just before exec.
const CHECKS_WORK: &str = "--checks-structured-work";

pub(crate) fn probe_formats(args: &[String]) -> Value {
    if args.get(1).map(String::as_str) == Some(CHECKS_WORK) { return formats(); }
    // Installed as <home>/runtime/<digest>/terminalx-serve.
    let installed = std::env::current_exe().ok().and_then(|binary| {
        let dir = binary.ancestors().nth(2)?;
        if !dir.ends_with("runtime") { return None; }
        dir.parent().map(Path::to_owned)
    });
    if installed.is_some_and(|home| crate::store::index::active_structured_turn(&home).unwrap_or(true)) {
        return json!({ "version": env!("CARGO_PKG_VERSION"), "formats": [] });
    }
    formats()
}

// --------------------------------------------------------------- the old side

/// What a runtime hands over, once it is serving.
pub(crate) struct Runtime {
    pub manager: crate::session::SessionManager,
    pub terminals: Arc<crate::pty::Terminals>,
    pub bridge: Arc<crate::hooks::Bridge>,
    pub control: crate::hooks::ControlEndpoint,
    pub home: PathBuf,
    /// The descriptor holding the data directory's ownership lock.
    pub owner: RawFd,
}

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

/// The runtime can be handed over from now on.
pub(crate) fn install(runtime: Runtime) {
    let _ = RUNTIME.set(runtime);
}

fn refused(code: &str, message: impl Into<String>) -> ControlError {
    ControlError::new(code, message, None::<String>)
}

/// Agents the handover cannot carry that nobody agreed to have stopped: the
/// reader is asked about them first (`runtime.handover.plan`).
#[derive(Debug)]
struct Unkept(usize);

impl std::fmt::Display for Unkept {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(out, "{} agent(s) cannot be kept running through the update; ask before stopping them.", self.0)
    }
}

impl std::error::Error for Unkept {}

fn failed(error: anyhow::Error) -> ControlError {
    if let Some(unkept) = error.downcast_ref::<Unkept>() {
        return refused("handover_unadoptable", unkept.to_string());
    }
    // Not carried, and never stopped by a handover: it waits for them (#467).
    #[cfg(target_os = "linux")]
    if let Some(supervised) = error.downcast_ref::<crate::pty::SupervisedTerminals>() {
        return refused("handover_unadoptable", supervised.to_string());
    }
    if let Some(unsettled) = error.downcast_ref::<Unsettled>() {
        return ControlError::new("handover_busy", format!("{unsettled}; it is handed over once that has settled."), Some("Try again in a moment.".into()));
    }
    ControlError::new("handover_failed", format!("{error:#}"), None::<String>)
}

/// The Local VM work a handover has waited on for
/// [`crate::local_vm::supervisor::HANDOVER_PATIENCE`] and would cut short,
/// for the reader to be asked about rather than the update retrying.
fn local_vm_asks() -> Vec<Work> {
    #[cfg(unix)]
    let asks = crate::local_vm::supervisor::handover_asks(std::time::SystemTime::now(), std::time::Instant::now());
    #[cfg(not(unix))]
    let asks: Vec<String> = Vec::new();
    asks.into_iter().map(|title| Work { kind: WorkKind::LocalVm, session_id: None, tab_id: None, harness: None, title: Some(title), pane: None }).collect()
}

/// The Local VM work named in a handover's `stop`: what the reader agreed to cut.
fn agreed_local_vm(stop: &Value) -> Vec<String> {
    stop.as_array().into_iter().flatten()
        .filter(|work| work["kind"] == "localVm")
        .filter_map(|work| work["title"].as_str().map(str::to_owned)).collect()
}

/// `runtime.handover.plan`: whether this runtime can be handed over to
/// `binary` (when named), and what would have to be stopped first.
pub(crate) fn plan(lifetime: &super::Lifetime, params: &Value) -> Result<Value, ControlError> {
    let runtime = RUNTIME.get().ok_or_else(|| refused("unsupported", "This runtime cannot be handed over."))?;
    pinned(lifetime, params)?;
    if let Some(binary) = params["binary"].as_str() {
        verify(&runtime.home, Path::new(binary)).map_err(|error| refused("handover_unsupported", format!("{error:#}")))?;
    }
    let mut unadoptable = runtime.manager.unadoptable();
    unadoptable.extend(local_vm_asks());
    // Looked at once more, right before the change: nobody asked for it.
    if params["unasked"].as_bool() == Some(true) {
        unadoptable.extend(going_on(runtime));
    }
    Ok(json!({ "format": FORMAT, "unadoptable": unadoptable }))
}

/// What `runtime.handover.plan` names now, without a binary to check:
/// `machine/3`'s blockers (PRO-354). Empty in a process that cannot be
/// handed over.
pub(crate) fn unadoptable() -> Vec<Value> {
    let Some(runtime) = RUNTIME.get() else { return Vec::new() };
    let mut unadoptable = runtime.manager.unadoptable();
    unadoptable.extend(local_vm_asks());
    unadoptable.iter().filter_map(|work| serde_json::to_value(work).ok()).collect()
}

/// What goes on here that an update nobody asked for waits for, although a
/// handover would carry it: agents' turns and questions, and tickets.
pub(crate) fn at_work() -> Vec<Value> {
    let Some(runtime) = RUNTIME.get() else { return Vec::new() };
    going_on(runtime).iter().filter_map(|work| serde_json::to_value(work).ok()).collect()
}

fn going_on(runtime: &Runtime) -> Vec<Work> {
    let mut work = runtime.manager.at_work();
    if crate::issue_pipeline::engine::holding() != 0 {
        work.push(Work { kind: crate::session::retire::WorkKind::Pipeline, session_id: None, tab_id: None, harness: None, title: Some("A ticket or pull request Autopilot works on".into()), pane: None });
    }
    work
}

fn pinned(lifetime: &super::Lifetime, params: &Value) -> Result<(), ControlError> {
    if params["epoch"].as_str() != Some(lifetime.epoch.as_str()) {
        return Err(refused("runtime_restarted", "Refresh runtime status before handing the runtime over."));
    }
    Ok(())
}

/// `runtime.handover`: replace this runtime with `binary`, in place, keeping
/// every agent and terminal running. `stop` names what the reader agreed to
/// have stopped because the record cannot carry it; anything else of the
/// kind refuses the handover with nothing stopped. The reply is written just
/// before the process becomes the new runtime.
pub(crate) fn begin(lifetime: &super::Lifetime, params: Value) -> Result<Value, ControlError> {
    let runtime = RUNTIME.get().ok_or_else(|| refused("unsupported", "This runtime cannot be handed over."))?;
    pinned(lifetime, &params)?;
    let binary = PathBuf::from(params["binary"].as_str().ok_or_else(|| ControlError::invalid("binary is required"))?);
    let verified = verify(&runtime.home, &binary).map_err(|error| refused("handover_unsupported", format!("{error:#}")))?;
    let stop: Vec<(String, String)> = params["stop"].as_array().map(|stop| stop.iter().filter_map(|work| {
        Some((work["sessionId"].as_str()?.to_string(), work["tabId"].as_str()?.to_string()))
    }).collect()).unwrap_or_default();
    let named = |work: &Work| work.session_id.as_ref().zip(work.tab_id.as_ref()).is_some_and(|(session, tab)| stop.iter().any(|(s, t)| s == session && t == tab));
    // A Linux terminal whose supervisor is gone for good is the reader's
    // to let go of: shown it, they chose to update anyway. Only those are
    // released; one still starting or cleaning up goes on holding (#467).
    #[cfg(target_os = "linux")]
    for pane in params["stop"].as_array().into_iter().flatten().filter_map(|work| work["pane"].as_str()) {
        runtime.terminals.release_lost(pane);
    }
    let unadoptable = runtime.manager.unadoptable();
    let unnamed = unadoptable.iter().filter(|work| !named(work)).count();
    if unnamed > 0 {
        return Err(failed(Unkept(unnamed).into()));
    }
    // Local VM work the handover has waited on long enough to ask about:
    // cut only what the reader was shown and agreed to (review 3).
    let agreed = agreed_local_vm(&params["stop"]);
    let asked: Vec<Work> = local_vm_asks().into_iter().filter(|work| !work.title.as_ref().is_some_and(|title| agreed.contains(title))).collect();
    if !asked.is_empty() {
        let named: Vec<&str> = asked.iter().filter_map(|work| work.title.as_deref()).collect();
        return Err(refused("handover_unadoptable", format!("{} would be cut short by the update; ask before updating.", named.join("; "))));
    }
    // What the reader agreed to have stopped, as Stop stops it, and nothing else.
    for work in unadoptable.iter().filter(|work| named(work)) {
        let (Some(session), Some(tab)) = (&work.session_id, &work.tab_id) else { continue };
        log::info!("stopping {session}/{tab} before the handover, as asked");
        runtime.manager.stop(session, tab).map_err(|error| failed(error.context("stop an agent the handover cannot carry")))?;
    }
    // How long the desktop waits for this runtime to find its moment. One
    // that names no time is answered at once, as before it could say.
    let patience = Duration::from_millis(params["patienceMs"].as_u64().unwrap_or(0)).min(PATIENCE_MAX);
    // One handover looks for its moment at a time: a second would only hold
    // everything still under the first.
    static UNDER_WAY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    struct UnderWay;
    impl Drop for UnderWay {
        fn drop(&mut self) { UNDER_WAY.store(false, std::sync::atomic::Ordering::SeqCst); }
    }
    if UNDER_WAY.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Err(ControlError::new("handover_busy", format!("{}, and is waiting for a quiet moment; it is handed over once that has come.", super::ALREADY_HANDING_OVER), Some("Try again in a moment.".into())));
    }
    let under_way = UnderWay;
    let (ready, readied) = std::sync::mpsc::channel::<Result<(), ControlError>>();
    let (go, gone) = std::sync::mpsc::channel::<()>();
    // This request is the handover itself: nothing waits for it.
    let _aside = crate::hooks::step_aside();
    std::thread::Builder::new().name("runtime-handover".into()).spawn(move || {
        let _under_way = under_way;
        let outcome = if patience.is_zero() {
            hand_over(runtime, &verified, &ready, &gone, &agreed, SETTLE_WITHIN)
        } else {
            converge(std::time::Instant::now() + patience, PACING, &Watched(runtime), |settle| hand_over(runtime, &verified, &ready, &gone, &agreed, settle))
        };
        if let Err(error) = outcome {
            log::warn!("the runtime was not handed over: {error:#}");
            let _ = ready.send(Err(failed(error)));
        }
    }).map_err(ControlError::internal)?;
    match readied.recv() {
        Ok(Ok(())) => {
            log::info!("handing the runtime over to {}", binary.display());
            crate::hooks::after_reply(Box::new(move || { let _ = go.send(()); }));
            Ok(json!({ "handingOver": true, "pid": std::process::id(), "format": FORMAT }))
        }
        Ok(Err(error)) => Err(error),
        Err(_) => Err(ControlError::internal("The handover ended without saying how.")),
    }
}

/// Hold the shared account session lock while handing over, when a runtime
/// session copy exists, so `exec()` cannot interrupt an in-flight token
/// rotation before its rotated refresh token is saved. `session.lock` is
/// opened with `O_CLOEXEC`, so `exec()` releases it atomically on success and
/// `Drop` releases it if the handover aborts.
fn hold_account_lock(home: &Path, settle: Duration) -> Result<Option<std::fs::File>> {
    if !crate::machine_account::session_path(home).exists() {
        return Ok(None);
    }
    crate::machine_account::acquire_lock(home, settle)
        .map(Some)
        .map_err(|error| Unsettled(format!("An account refresh is under way: {error:#}")).into())
}

/// How long an idle agent the record leaves out has to exit before the exec.
const LEFT_BEHIND_WITHIN: Duration = Duration::from_millis(600);

/// Hold everything still, write the record, and exec `binary`. Returns only
/// when the handover is off, with everything going on as before.
fn hand_over(runtime: &Runtime, binary: &Verified, ready: &std::sync::mpsc::Sender<Result<(), ControlError>>, go: &std::sync::mpsc::Receiver<()>, agreed: &[String], settle: Duration) -> Result<()> {
    let _account_lock = hold_account_lock(&runtime.home, settle)?;
    // No Local VM work is live but what the reader agreed to cut, and none
    // starts until the exec or until the handover is off.
    let _vm = crate::local_vm::supervisor::prepare_handover(settle, agreed).map_err(|error| Unsettled(format!("{error:#}")))?;
    struct BridgeThawGuard<'a>(&'a crate::hooks::Bridge);
    impl Drop for BridgeThawGuard<'_> {
        fn drop(&mut self) {
            self.0.thaw();
        }
    }
    struct TerminalsThawGuard<'a>(&'a crate::pty::Terminals);
    impl Drop for TerminalsThawGuard<'_> {
        fn drop(&mut self) {
            self.0.thaw();
        }
    }
    struct StructuredThawGuard<'a>(&'a crate::structured_chat::StructuredChatEngine);
    impl Drop for StructuredThawGuard<'_> {
        fn drop(&mut self) {
            self.0.thaw_after_handover();
        }
    }

    // No frame is answered from here on, once those under way are: what
    // they wait for (a pipeline step, the admission lock) is not held yet.
    runtime.bridge.freeze(settle).map_err(|error| Unsettled(format!("{error:#}")))?;
    let _bridge_thaw = BridgeThawGuard(&runtime.bridge);
    // No pipeline step starts, and none is running.
    let Some(_steps) = crate::issue_pipeline::engine::pause_steps(settle) else {
        return Err(Unsettled("An Autopilot step is under way".into()).into());
    };
    // No turn, start or send is admitted. Whatever holds admission is not
    // waited on for longer than the rest: every hook is held meanwhile.
    let Some(_admission) = crate::issue_pipeline::admission::lock_by(std::time::Instant::now() + settle) else {
        return Err(Unsettled("A prompt or an agent's start is being admitted".into()).into());
    };
    let terminals = match runtime.terminals.freeze(settle) {
        Ok(terminals) => terminals,
        Err(error) => {
            #[cfg(target_os = "linux")]
            if error.is::<crate::pty::SupervisedTerminals>() { return Err(error); }
            return Err(Unsettled(format!("{error:#}")).into());
        }
    };
    let _terminals_thaw = TerminalsThawGuard(&runtime.terminals);
    // Quiesce new structured launches and freeze/drain all live structured
    // readers BEFORE acquiring tab mutexes in `hold_tabs`: reader callbacks
    // acquire tab mutexes, so draining readers while holding tab locks would
    // deadlock. `_structured_thaw` guarantees thaw on every abort/error path.
    let left_behind = runtime.manager.left_behind(settle)?;
    let structured = match runtime.manager.structured_chat().freeze_for_handover_leaving(settle, &left_behind) {
        Ok(structured) => structured,
        Err(error) => {
            if let Some(unadoptable) = error
                .downcast_ref::<crate::structured_chat::handover::UnadoptableStructuredSessions>()
            {
                return Err(Unkept(unadoptable.0).into());
            }
            return Err(Unsettled(format!("{error:#}")).into());
        }
    };
    let _structured_thaw = StructuredThawGuard(runtime.manager.structured_chat());
    let path = runtime.home.join("run").join(format!("handover-{}.json", std::process::id()));
    let outcome = runtime.manager.hold_tabs(settle, |held| -> Result<()> {
        // Started since what had to be stopped was named: asked about first.
        if !held.unadoptable.is_empty() {
            return Err(Unkept(held.unadoptable.len()).into());
        }
        // What could not be saved is in this process alone and does not go over.
        crate::store::index::save_kept().map_err(|error| Unsettled(format!("Sessions could not be saved: {error:#}")))?;
        // Only now, with every tab held, can no waiting hook be answered; one
        // answered before is answered here.
        let hooks = runtime.bridge.take(|request_id| held.awaited.contains(request_id)).map_err(|error| Unsettled(format!("{error:#}")))?;
        // A terminal closed since the freeze goes over as stopping (#467).
        #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
        let mut terminals = terminals;
        #[cfg(target_os = "linux")]
        runtime.terminals.refresh_frozen(&mut terminals);
        // What could not be saved is in this program's memory only.
        if !crate::store::unsaved::save_now() {
            return Err(Unsettled("A chat can't be saved right now".into()).into());
        }
        let (record, kept) = Record::of(runtime, hooks, terminals, held.tabs, structured)?;
        // It holds the agents' hook tokens: none of it is left behind.
        if let Err(error) = write(&path, &record) {
            let _ = std::fs::remove_file(&path);
            return Err(error);
        }
        // Every descriptor the record names stays open in the new runtime:
        // the duplicates made for it, and the ownership lock's own, which
        // is the only one this runtime goes on using if the exec fails.
        let opened = kept.iter().map(AsRawFd::as_raw_fd).chain([runtime.owner]).try_for_each(|fd| set_cloexec(fd, false));
        if let Err(error) = opened {
            let _ = set_cloexec(runtime.owner, true);
            let _ = std::fs::remove_file(&path);
            return Err(error);
        }
        // One closed after that would be lost with this process: the
        // handover is off, and the Stop goes ahead here (#467).
        #[cfg(target_os = "linux")]
        if runtime.terminals.stopped_since_refresh() {
            for fd in kept.iter().map(AsRawFd::as_raw_fd).chain([runtime.owner]) { let _ = set_cloexec(fd, true); }
            let _ = std::fs::remove_file(&path);
            return Err(Unsettled("A terminal was closed during the handover".into()).into());
        }
        let _ = ready.send(Ok(()));
        // The reply to the handover goes out first.
        let _ = go.recv_timeout(REPLY_WITHIN);
        // Closed while the reply went out: called off all the same. The
        // desktop, told it was handing over, sees the takeover not happen.
        #[cfg(target_os = "linux")]
        if runtime.terminals.stopped_since_refresh() {
            for fd in kept.iter().map(AsRawFd::as_raw_fd).chain([runtime.owner]) { let _ = set_cloexec(fd, true); }
            let _ = std::fs::remove_file(&path);
            // Not one to look for another moment after: the desktop was
            // told this one was going ahead, and has seen it not happen.
            anyhow::bail!("A terminal was closed as the handover began; it was called off");
        }
        log::info!(
            "the runtime hands {} terminal(s), {} agent tab(s), and {} structured agent(s) to {}",
            record.panes.len(),
            record.tabs.len(),
            record.structured_agents.len(),
            binary.path.display()
        );
        runtime.manager.structured_chat().retire_left_behind(&left_behind, LEFT_BEHIND_WITHIN);
        log::logger().flush();
        let error = exec(binary, &path);
        // Still this runtime: the descriptors go back to being its own.
        for fd in kept.iter().map(AsRawFd::as_raw_fd).chain([runtime.owner]) {
            let _ = set_cloexec(fd, true);
        }
        let _ = std::fs::remove_file(&path);
        Err(error.context(format!("start {}", binary.path.display())))
    });
    outcome?
}

impl Record {
    /// The record of what was frozen, and the descriptors it names, which
    /// must stay open across the exec.
    fn of(
        runtime: &Runtime,
        hooks: crate::hooks::Frozen,
        terminals: crate::pty::Frozen,
        tabs: Vec<TabRecord>,
        structured: crate::structured_chat::handover::FrozenStructuredRuntime,
    ) -> Result<(Self, Vec<OwnedFd>)> {
        let mut kept: Vec<OwnedFd> = Vec::new();
        let mut keep = |fd: OwnedFd| -> RawFd {
            let raw = fd.as_raw_fd();
            kept.push(fd);
            raw
        };
        // The ownership lock is held by the runtime's own descriptor, which
        // goes over as it is.
        let owner = runtime.owner;
        let control = ControlRecord {
            socket: runtime.control.socket.clone(),
            token: runtime.control.token.clone(),
            own: keep(hooks.own),
            published: hooks.published.map(|(listener, lock)| (keep(listener), keep(lock))),
        };
        let frames = hooks.held.into_iter().map(|(fd, line, queued)| FrameRecord { fd: keep(fd), line, queued }).collect();
        let decisions = hooks.parked.into_iter().map(|(request_id, fd)| ParkedRecord { fd: keep(fd), request_id }).collect();
        let panes = terminals.panes.into_iter().map(|pane| PaneRecord {
            id: pane.id, fd: keep(pane.master), pid: pane.pid, group: pane.group, explicit_command: pane.explicit_command, environment: Some(pane.environment),
            cwd: pane.cwd, created: pane.created, tty: pane.tty, cols: pane.cols, rows: pane.rows, scrollback: pane.scrollback,
            printed: pane.printed, screen: pane.screen, quiet_ms: pane.quiet.map(|quiet| u64::try_from(quiet.as_millis()).unwrap_or(u64::MAX)),
            title: pane.title, renamed: pane.renamed, docked: pane.docked,
            #[cfg(target_os = "linux")]
            supervisor: pane.supervised.map(|(state, fd)| SupervisorRecord { state, fd: keep(fd) }),
        }).collect();
        #[cfg(target_os = "linux")]
        let supervised = terminals.supervised.into_iter().map(|(id, state, fd)| SupervisedRecord { id, supervisor: SupervisorRecord { state, fd: keep(fd) } }).collect();
        let (structured_codex_servers, structured_agents) = structured.into_envelopes(&mut keep)?;
        // Read with every tab held: no transition is recorded meanwhile.
        let activity = crate::store::activity::carried();
        let record = Self { format: FORMAT, from: env!("CARGO_PKG_VERSION").into(), pid: std::process::id(), owner, control, frames, decisions,
            panes, retained: terminals.retained, groups: terminals.groups, #[cfg(target_os = "linux")] supervised, tabs, activity,
            structured_codex_servers, structured_agents,
            window: crate::local_runtime::window::known_window() };
        Ok((record, kept))
    }
}

/// Write `record` where only this user can read it.
fn write(path: &Path, record: &Record) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let _ = std::fs::remove_file(path);
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(path)
        .with_context(|| format!("create {}", path.display()))?;
    serde_json::to_writer(&mut file, record).context("write the handover record")?;
    file.flush()?;
    file.sync_all()?;
    Ok(())
}

fn set_cloexec(fd: RawFd, on: bool) -> Result<()> {
    // SAFETY: F_GETFD/F_SETFD only read and set the descriptor's own flags.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags < 0 { return Err(std::io::Error::last_os_error()).context("read a descriptor's flags"); }
        let flags = if on { flags | libc::FD_CLOEXEC } else { flags & !libc::FD_CLOEXEC };
        if libc::fcntl(fd, libc::F_SETFD, flags) < 0 { return Err(std::io::Error::last_os_error()).context("set a descriptor's flags"); }
    }
    Ok(())
}

/// Become the verified runtime, run with this runtime's own arguments and
/// `--adopt record`. Returns only on failure. Everything was held still for a
/// while since it was verified, so it is checked again first: the same file,
/// with the same contents. On Linux the very descriptor checked is exec'd;
/// on macOS, which cannot exec one, its path is, a moment after the check.
fn exec(binary: &Verified, record: &Path) -> anyhow::Error {
    let (file, identity) = match opened(&binary.path, &binary.digest) {
        Ok(opened) => opened,
        Err(error) => return error.context("the runtime to hand over to changed since it was checked"),
    };
    if identity != binary.identity {
        return anyhow::anyhow!("{} was replaced since it was checked", binary.path.display());
    }
    let args = arguments(record);
    #[cfg(target_os = "linux")]
    return fexecve(&file, &binary.path, &args);
    #[cfg(not(target_os = "linux"))]
    {
        use std::os::unix::process::CommandExt;
        drop(file);
        anyhow::Error::from(std::process::Command::new(&binary.path).args(args).exec())
    }
}

/// Exec `file`, as `path`, with `args`. Returns only on failure.
#[cfg(target_os = "linux")]
fn fexecve(file: &std::fs::File, path: &Path, args: &[OsString]) -> anyhow::Error {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let text = |bytes: &[u8]| CString::new(bytes).map_err(|_| anyhow::anyhow!("an argument holds a NUL byte"));
    let built = (|| -> Result<(Vec<CString>, Vec<CString>)> {
        let mut argv = vec![text(path.as_os_str().as_bytes())?];
        for arg in args { argv.push(text(arg.as_bytes())?); }
        let mut envp = Vec::new();
        for (name, value) in std::env::vars_os() {
            let mut pair = name.as_bytes().to_vec();
            pair.push(b'=');
            pair.extend_from_slice(value.as_bytes());
            envp.push(text(&pair)?);
        }
        Ok((argv, envp))
    })();
    let (argv, envp) = match built {
        Ok(built) => built,
        Err(error) => return error,
    };
    let mut argv: Vec<*const libc::c_char> = argv.iter().map(|arg| arg.as_ptr()).collect();
    argv.push(std::ptr::null());
    let mut envp: Vec<*const libc::c_char> = envp.iter().map(|pair| pair.as_ptr()).collect();
    envp.push(std::ptr::null());
    // SAFETY: both arrays are NUL-terminated, and every string they point at
    // outlives the call, which returns only on failure.
    unsafe { libc::fexecve(file.as_raw_fd(), argv.as_ptr(), envp.as_ptr()) };
    std::io::Error::last_os_error().into()
}

/// This runtime's own arguments, with `--adopt record` in place of any it had.
fn arguments(record: &Path) -> Vec<OsString> {
    let mut args: Vec<OsString> = Vec::new();
    let mut given = std::env::args_os().skip(1);
    while let Some(arg) = given.next() {
        if arg == "--adopt" {
            given.next();
            continue;
        }
        if arg.to_string_lossy().starts_with("--adopt=") { continue; }
        args.push(arg);
    }
    args.push("--adopt".into());
    args.push(record.into());
    args
}

/// A runtime binary checked to be one this runtime may hand over to, as it
/// was when checked: checked again just before it is exec'd ([`exec`]).
pub(crate) struct Verified {
    /// Its path, every link resolved.
    path: PathBuf,
    /// The file that was checked, by device and inode.
    identity: (u64, u64),
    /// The digest of its contents, which is the name of its directory.
    digest: String,
}

/// Whether `binary` is one this runtime may hand over to: a runtime installed
/// in `home` as the app installs one (`launch::install`), in a private
/// directory of this home's named for the digest of its contents, private to
/// this user; signed as this runtime is (macOS); reading this runtime's
/// record format; and of this version or a newer one.
pub(crate) fn verify(home: &Path, binary: &Path) -> Result<Verified> {
    use std::os::unix::fs::MetadataExt;
    let runtimes = crate::paths::canonicalize(home.join("runtime")).context("find this home's installed runtimes")?;
    if binary.file_name() != Some(std::ffi::OsStr::new("terminalx-serve")) {
        bail!("{} is not a runtime installed in this home", binary.display());
    }
    let directory = binary.parent().context("the runtime has no directory")?;
    // The version's own directory, not a link to one elsewhere, and private.
    let held = std::fs::symlink_metadata(directory).with_context(|| format!("look at {}", directory.display()))?;
    // SAFETY: geteuid has no preconditions.
    if !held.is_dir() || held.uid() != unsafe { libc::geteuid() } || held.mode() & 0o077 != 0 {
        bail!("{} is not a private directory of this home's runtimes", directory.display());
    }
    let digest = directory.file_name().and_then(|name| name.to_str()).unwrap_or_default().to_string();
    let path = runtimes.join(&digest).join("terminalx-serve");
    if crate::paths::canonicalize(binary).ok().as_ref() != Some(&path) {
        bail!("{} is not a runtime installed in this home", binary.display());
    }
    #[cfg_attr(target_os = "macos", allow(unused_mut))]
    let (mut file, identity) = opened(&path, &digest)?;
    #[cfg(target_os = "macos")]
    {
        drop(file);
        signed_alike(&path)?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        if has_release_signature_files(&path) || !is_same_executable_as_self(&digest) {
            verify_release_signature(&path, &mut file)?;
        }
        drop(file);
    }
    let answer = ask(&path)?;
    let version = answer["version"].as_str().and_then(|version| semver::Version::parse(version).ok()).context("the runtime did not say its version")?;
    let own = semver::Version::parse(env!("CARGO_PKG_VERSION")).expect("the crate's own version is semantic");
    if version < own {
        bail!("{} is version {version}, older than this runtime ({own})", binary.display());
    }
    if !answer["formats"].as_array().is_some_and(|formats| formats.iter().any(|format| format.as_u64() == Some(u64::from(FORMAT)))) {
        bail!("{} cannot take over this runtime's agents: it reads none of the handover formats this one writes", binary.display());
    }
    // Asking it must not have changed it: what was signed is what is run.
    if checked(&path, &digest)? != identity {
        bail!("{} changed while it was checked", binary.display());
    }
    Ok(Verified { path, identity, digest })
}

/// Open `path` as the private executable of this user's whose contents
/// `digest` names, and say which file it is.
fn checked(path: &Path, digest: &str) -> Result<(u64, u64)> {
    let (file, identity) = opened(path, digest)?;
    drop(file);
    Ok(identity)
}

fn opened(path: &Path, digest: &str) -> Result<(std::fs::File, (u64, u64))> {
    use std::io::{Seek, SeekFrom};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let mut file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(path)
        .with_context(|| format!("open {}", path.display()))?;
    let meta = file.metadata()?;
    // SAFETY: geteuid has no preconditions.
    if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o022 != 0 || meta.mode() & 0o100 == 0 {
        bail!("{} is not a private executable of this user's", path.display());
    }
    if super::launch::digest(&mut file)? != digest {
        bail!("{} does not match the version it was installed as", path.display());
    }
    file.seek(SeekFrom::Start(0))?;
    Ok((file, (meta.dev(), meta.ino())))
}

/// Ask `binary` which records it reads, as `handover-formats` says.
fn ask(binary: &Path) -> Result<Value> {
    use std::io::Read;
    let mut child = std::process::Command::new(binary).arg(FORMATS_COMMAND).arg(CHECKS_WORK)
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null())
        .spawn().with_context(|| format!("run {}", binary.display()))?;
    let deadline = std::time::Instant::now() + ASK_WITHIN;
    let status = loop {
        if let Some(status) = child.try_wait()? { break status; }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("{} did not say which handovers it reads within {} seconds", binary.display(), ASK_WITHIN.as_secs());
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let mut out = String::new();
    child.stdout.take().context("no output")?.read_to_string(&mut out)?;
    if !status.success() {
        bail!("{} cannot take over a running runtime: it is from before handovers", binary.display());
    }
    serde_json::from_str(out.trim()).with_context(|| format!("{} answered what handovers it reads in a form this runtime cannot read", binary.display()))
}

/// The team that signed `binary`, as `codesign` reports it.
#[cfg(target_os = "macos")]
fn team(binary: &Path) -> Result<Option<String>> {
    let shown = std::process::Command::new("/usr/bin/codesign").args(["-dv", "--verbose=2"]).arg(binary).output()?;
    if !shown.status.success() { bail!("{} is not signed", binary.display()); }
    let text = String::from_utf8_lossy(&shown.stderr);
    Ok(text.lines().find_map(|line| line.strip_prefix("TeamIdentifier=")).map(str::trim).filter(|team| *team != "not set").map(str::to_owned))
}

/// `binary` passes a strict signature check, by the team that signed this
/// runtime when one did.
#[cfg(target_os = "macos")]
fn signed_alike(binary: &Path) -> Result<()> {
    let verified = std::process::Command::new("/usr/bin/codesign").args(["--verify", "--strict"]).arg(binary).output()?;
    if !verified.status.success() { bail!("{}'s code signature could not be verified", binary.display()); }
    let own = std::env::current_exe().context("locate this runtime")?;
    if let Some(expected) = team(&own)? {
        if team(binary)?.as_deref() != Some(expected.as_str()) {
            bail!("{} is not signed by the team that signed this runtime", binary.display());
        }
    }
    Ok(())
}

// Optional test-only signing public key override (`#[cfg(test)]` ONLY —
// production and debug builds always pin `crate::serve_cli::RUNTIME_SIGNING_KEY`).
#[cfg(test)]
thread_local! {
    static TEST_SIGNING_KEY: std::cell::RefCell<Option<[u8; 32]>> = const { std::cell::RefCell::new(None) };
}

/// Maximum size of a detached OpenSSH signature file next to `terminalx-serve`.
#[cfg_attr(target_os = "macos", allow(dead_code))]
const MAX_SIG_BYTES: u64 = 16 * 1024;

/// Extract the raw 32-byte Ed25519 public key from an OpenSSH `ssh-ed25519 <b64>` key string.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn parse_openssh_ed25519_pubkey(key: &str) -> Result<[u8; 32]> {
    let mut parts = key.split_whitespace();
    let kind = parts.next().context("missing SSH public key type")?;
    anyhow::ensure!(kind == "ssh-ed25519", "unsupported signing key type {kind}");
    let blob_b64 = parts.next().context("missing SSH public key data")?;
    let blob = base64::engine::general_purpose::STANDARD.decode(blob_b64).context("decode SSH public key")?;
    let mut cursor = blob.as_slice();
    let key_type = read_ssh_string(&mut cursor)?;
    anyhow::ensure!(key_type == b"ssh-ed25519", "SSH key blob is not ssh-ed25519");
    let raw = read_ssh_string(&mut cursor)?;
    anyhow::ensure!(cursor.is_empty(), "trailing bytes in SSH public key");
    let pubkey: [u8; 32] = raw.try_into().map_err(|_| anyhow::anyhow!("Ed25519 public key must be 32 bytes"))?;
    Ok(pubkey)
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn read_ssh_u32(cursor: &mut &[u8]) -> Result<u32> {
    if cursor.len() < 4 {
        bail!("truncated SSH wire integer");
    }
    let (head, tail) = cursor.split_at(4);
    *cursor = tail;
    Ok(u32::from_be_bytes([head[0], head[1], head[2], head[3]]))
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn read_ssh_string<'a>(cursor: &mut &'a [u8]) -> Result<&'a [u8]> {
    let len = read_ssh_u32(cursor)? as usize;
    if cursor.len() < len {
        bail!("truncated SSH wire string");
    }
    let (head, tail) = cursor.split_at(len);
    *cursor = tail;
    Ok(head)
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn push_ssh_string(out: &mut Vec<u8>, data: &[u8]) {
    let len = u32::try_from(data.len()).expect("SSH wire string length fits u32");
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(data);
}

/// Verify an OpenSSH `SSHSIG` armored signature over `message` against `expected_pubkey`
/// and `expected_namespace` in-process using `ring` Ed25519 (S-02).
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn verify_sshsig_bytes(sig_pem: &str, message: &[u8], expected_pubkey: &[u8; 32], expected_namespace: &str) -> Result<()> {
    use ring::signature::{UnparsedPublicKey, ED25519};
    use sha2::{Digest, Sha256, Sha512};

    let begin = "-----BEGIN SSH SIGNATURE-----";
    let end = "-----END SSH SIGNATURE-----";
    let mut lines = sig_pem.lines().map(str::trim);
    anyhow::ensure!(lines.find(|line| !line.is_empty()) == Some(begin), "missing SSH SIGNATURE header");
    let mut b64 = String::new();
    let mut saw_end = false;
    for line in lines {
        if line == end {
            saw_end = true;
            break;
        }
        b64.push_str(line);
    }
    anyhow::ensure!(saw_end && !b64.is_empty(), "missing SSH SIGNATURE footer");
    let blob = base64::engine::general_purpose::STANDARD.decode(&b64).context("decode SSH signature")?;
    anyhow::ensure!(blob.starts_with(b"SSHSIG"), "invalid SSHSIG magic");
    let mut cursor = &blob[6..];
    let version = read_ssh_u32(&mut cursor)?;
    anyhow::ensure!(version == 1, "unsupported SSHSIG version {version}");
    let pubkey_blob = read_ssh_string(&mut cursor)?;
    let namespace = read_ssh_string(&mut cursor)?;
    let reserved = read_ssh_string(&mut cursor)?;
    let hash_alg = read_ssh_string(&mut cursor)?;
    let sig_blob = read_ssh_string(&mut cursor)?;
    anyhow::ensure!(cursor.is_empty(), "trailing bytes in SSHSIG blob");
    anyhow::ensure!(namespace == expected_namespace.as_bytes(), "SSH signature namespace mismatch");

    // Verify embedded public key matches our pinned Ed25519 key.
    let mut pk_cursor = pubkey_blob;
    anyhow::ensure!(read_ssh_string(&mut pk_cursor)? == b"ssh-ed25519", "SSH signature key is not ssh-ed25519");
    let raw_pk = read_ssh_string(&mut pk_cursor)?;
    anyhow::ensure!(pk_cursor.is_empty() && raw_pk == expected_pubkey.as_slice(), "runtime binary is not signed by the pinned TerminalX release key");

    // Extract raw 64-byte Ed25519 signature.
    let mut sig_cursor = sig_blob;
    anyhow::ensure!(read_ssh_string(&mut sig_cursor)? == b"ssh-ed25519", "SSH signature algorithm is not ssh-ed25519");
    let raw_sig = read_ssh_string(&mut sig_cursor)?;
    anyhow::ensure!(sig_cursor.is_empty() && raw_sig.len() == 64, "invalid Ed25519 signature length");

    let hashed: Vec<u8> = match hash_alg {
        b"sha512" => Sha512::digest(message).to_vec(),
        b"sha256" => Sha256::digest(message).to_vec(),
        other => bail!("unsupported SSHSIG hash algorithm {}", String::from_utf8_lossy(other)),
    };
    let mut signed_data = Vec::with_capacity(64 + namespace.len() + reserved.len() + hash_alg.len() + hashed.len());
    signed_data.extend_from_slice(b"SSHSIG");
    push_ssh_string(&mut signed_data, namespace);
    push_ssh_string(&mut signed_data, reserved);
    push_ssh_string(&mut signed_data, hash_alg);
    push_ssh_string(&mut signed_data, &hashed);

    UnparsedPublicKey::new(&ED25519, expected_pubkey)
        .verify(&signed_data, raw_sig)
        .map_err(|_| anyhow::anyhow!("runtime binary signature verification failed"))?;
    Ok(())
}

/// Whether `<binary>.sig` or sibling `SHA256SUMS` + `SHA256SUMS.sig` exist next
/// to `binary_path`.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn has_release_signature_files(binary_path: &Path) -> bool {
    let mut sig_name = binary_path.as_os_str().to_os_string();
    sig_name.push(".sig");
    if PathBuf::from(sig_name).symlink_metadata().is_ok() {
        return true;
    }
    binary_path.parent().is_some_and(|dir| {
        dir.join("SHA256SUMS").symlink_metadata().is_ok()
            || dir.join("SHA256SUMS.sig").symlink_metadata().is_ok()
    })
}

/// Whether `digest` is the exact SHA-256 of the currently running executable
/// (`current_exe()`). Handing over to a byte-for-byte identical copy of self
/// executes no new code, so dev/test builds on Linux can self-handover without
/// a release signature while any different binary still requires one (S-02).
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn is_same_executable_as_self(digest: &str) -> bool {
    let Ok(own) = std::env::current_exe() else { return false };
    let Ok(mut own_file) = std::fs::File::open(own) else { return false };
    super::launch::digest(&mut own_file).is_ok_and(|own_digest| own_digest == digest)
}

/// Read a private, non-symlink regular file bounded by `MAX_SIG_BYTES`.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn read_private_sig_file(path: &Path) -> Result<Vec<u8>> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let meta = file.metadata()?;
    // SAFETY: geteuid has no preconditions.
    if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o022 != 0 || meta.len() > MAX_SIG_BYTES {
        bail!("{} is not a valid private signature file", path.display());
    }
    let mut bytes = Vec::new();
    file.take(MAX_SIG_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SIG_BYTES {
        bail!("{} exceeds maximum signature file size", path.display());
    }
    Ok(bytes)
}

/// Trusted Ed25519 release signing public keys for handover verification.
/// Uses `TEST_SIGNING_KEY` in unit tests, `TERMINALX_INSTALL_ALLOWED_SIGNERS`
/// when configured in the runtime's own environment (matching `serve_cli::update`),
/// and otherwise the compiled-in pinned `RUNTIME_SIGNING_KEY`.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn trusted_release_pubkeys() -> Result<Vec<[u8; 32]>> {
    #[cfg(test)]
    if let Some(key) = TEST_SIGNING_KEY.with(|slot| *slot.borrow()) {
        return Ok(vec![key]);
    }
    #[cfg(debug_assertions)]
    if let Ok(path) = std::env::var("TERMINALX_INSTALL_ALLOWED_SIGNERS") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            let text = std::fs::read_to_string(trimmed)
                .with_context(|| format!("read allowed signers from {trimmed}"))?;
            let mut keys = Vec::new();
            for line in text.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                if let Some(idx) = line.find("ssh-ed25519 ") {
                    if let Ok(key) = parse_openssh_ed25519_pubkey(&line[idx..]) {
                        keys.push(key);
                    }
                }
            }
            if keys.is_empty() {
                bail!("no Ed25519 signing keys found in {trimmed}");
            }
            return Ok(keys);
        }
    }
    Ok(vec![parse_openssh_ed25519_pubkey(crate::serve_cli::RUNTIME_SIGNING_KEY)?])
}

/// Verify `sig_pem` over `message` against any of `trusted_keys`.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn verify_sshsig_against_any(sig_pem: &str, message: &[u8], trusted_keys: &[[u8; 32]], expected_namespace: &str) -> Result<()> {
    let mut last_err = None;
    for key in trusted_keys {
        match verify_sshsig_bytes(sig_pem, message, key, expected_namespace) {
            Ok(()) => return Ok(()),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow::anyhow!("no trusted signing keys configured")))
}

/// Cryptographically verify a non-macOS (Linux) handover binary's OpenSSH
/// signature against the TerminalX release Ed25519 signing key BEFORE executing
/// `handover-formats` or `fexecve` (S-02). Accepts either a detached
/// `<binary>.sig` over the binary itself or the release `SHA256SUMS` +
/// `SHA256SUMS.sig` manifest saved beside it by `terminalx-serve update`.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn verify_release_signature(binary_path: &Path, binary_file: &mut std::fs::File) -> Result<()> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Seek, SeekFrom};

    binary_file.seek(SeekFrom::Start(0))?;
    let mut binary_bytes = Vec::new();
    binary_file.read_to_end(&mut binary_bytes).context("read runtime binary for signature verification")?;
    binary_file.seek(SeekFrom::Start(0))?;

    let trusted_keys = trusted_release_pubkeys()?;

    let mut sig_name = binary_path.as_os_str().to_os_string();
    sig_name.push(".sig");
    let sig_path = PathBuf::from(sig_name);
    if sig_path.symlink_metadata().is_ok() {
        let sig_bytes = read_private_sig_file(&sig_path)
            .with_context(|| format!("read runtime signature {}", sig_path.display()))?;
        let sig_text = String::from_utf8(sig_bytes).context("runtime signature is not UTF-8")?;
        return verify_sshsig_against_any(&sig_text, &binary_bytes, &trusted_keys, crate::serve_cli::SIGNATURE_NAMESPACE);
    }

    if let Some(dir) = binary_path.parent() {
        let sums_path = dir.join("SHA256SUMS");
        let sums_sig_path = dir.join("SHA256SUMS.sig");
        if sums_path.symlink_metadata().is_ok() || sums_sig_path.symlink_metadata().is_ok() {
            let sums_bytes = read_private_sig_file(&sums_path)
                .with_context(|| format!("read release checksums {}", sums_path.display()))?;
            let sig_bytes = read_private_sig_file(&sums_sig_path)
                .with_context(|| format!("read release signature {}", sums_sig_path.display()))?;
            let sig_text = String::from_utf8(sig_bytes).context("release signature is not UTF-8")?;
            verify_sshsig_against_any(&sig_text, &sums_bytes, &trusted_keys, crate::serve_cli::SIGNATURE_NAMESPACE)?;
            let sums_text = std::str::from_utf8(&sums_bytes).context("SHA256SUMS is not UTF-8")?;
            let actual_hex: String = Sha256::digest(&binary_bytes).iter().map(|b| format!("{b:02x}")).collect();
            let listed = sums_text.lines().any(|line| {
                let Some((hash, file)) = line.split_once(char::is_whitespace) else { return false };
                let file = file.trim_start().trim_start_matches('*');
                let known_asset = matches!(
                    file,
                    "terminalx-serve"
                        | "terminalx-serve-linux-x64"
                        | "terminalx-serve-linux-arm64"
                        | "terminalx-serve-macos-arm64"
                );
                known_asset && hash.eq_ignore_ascii_case(&actual_hex)
            });
            anyhow::ensure!(listed, "{} is not listed with matching SHA-256 in signed {}", binary_path.display(), sums_path.display());
            return Ok(());
        }
    }

    bail!("{} is missing its cryptographic signature ({})", binary_path.display(), sig_path.display())
}

// --------------------------------------------------------------- the new side

/// Reap, as they exit, the children the runtime this process was left behind
/// that nothing here waits for (a probe or a `git` it was running): `kept`
/// are the ones a pane took over. Read before this runtime starts any child
/// of its own, so none of those is taken for one.
pub fn reap_strays(kept: &std::collections::HashSet<u32>) {
    // SAFETY: getpid has no preconditions.
    let own = unsafe { libc::getpid() };
    let strays: Vec<libc::pid_t> = super::launch::children(own).into_iter()
        .filter(|child| u32::try_from(*child).is_ok_and(|child| !kept.contains(&child))).collect();
    if strays.is_empty() { return; }
    log::info!("reaping {} process(es) the replaced runtime started and nothing here waits for", strays.len());
    let spawned = std::thread::Builder::new().name("handover-reaper".into()).spawn(move || {
        let mut strays = strays;
        while !strays.is_empty() {
            strays.retain(|stray| {
                let mut status = 0;
                // SAFETY: WNOHANG reaps this process's own child if it has
                // exited; one that is not its child any more answers -1.
                (unsafe { libc::waitpid(*stray, &mut status, libc::WNOHANG) }) == 0
            });
            std::thread::sleep(Duration::from_secs(1));
        }
    });
    if let Err(error) = spawned { log::warn!("start the handover reaper: {error}"); }
}

/// A record read back by the runtime that takes over, with the descriptors
/// it names made this process's own again.
pub struct Adopted {
    pub record: Record,
    owner: Option<OwnedFd>,
    descriptors: HashMap<RawFd, OwnedFd>,
}

impl Adopted {
    /// The descriptor the record names as `fd`, once.
    pub fn take(&mut self, fd: RawFd) -> Result<OwnedFd> {
        self.descriptors.remove(&fd).with_context(|| format!("the handover record names descriptor {fd} twice or not at all"))
    }

    /// The data directory's ownership lock.
    pub fn owner(&mut self) -> Result<OwnedFd> {
        self.owner.take().context("the handover record's ownership lock was already taken")
    }
}

/// Read the record at `path`, written by the runtime this process was,
/// and remove it. Every descriptor it names is checked open and is closed
/// on exec again from here on, so no program this runtime starts inherits it.
pub fn read(path: &Path) -> Result<Adopted> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(path)
        .with_context(|| format!("open the handover record {}", path.display()))?;
    let meta = file.metadata()?;
    // SAFETY: geteuid has no preconditions.
    if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
        bail!("the handover record is not a private file of this user's");
    }
    let record: Record = serde_json::from_reader(std::io::BufReader::new(file)).context("read the handover record")?;
    let _ = std::fs::remove_file(path);
    if !FORMATS.contains(&record.format) {
        bail!("the handover record is in format {}, which this runtime does not read", record.format);
    }
    if record.pid != std::process::id() {
        bail!("the handover record was written by process {}, not this one", record.pid);
    }
    let mut named: Vec<RawFd> = vec![record.control.own];
    named.extend(record.control.published.iter().flat_map(|(listener, lock)| [*listener, *lock]));
    named.extend(record.frames.iter().map(|frame| frame.fd));
    named.extend(record.decisions.iter().map(|decision| decision.fd));
    named.extend(record.panes.iter().map(|pane| pane.fd));
    named.extend(record.structured_codex_servers.iter().flat_map(|srv| [srv.pipes.stdin_fd, srv.pipes.stdout_fd, srv.pipes.stderr_fd]));
    named.extend(
        record
            .structured_agents
            .iter()
            .filter_map(|agent| agent.pipes.as_ref())
            .flat_map(|pipes| [pipes.stdin_fd, pipes.stdout_fd, pipes.stderr_fd]),
    );
    #[cfg(target_os = "linux")]
    {
        named.extend(record.panes.iter().filter_map(|pane| pane.supervisor.as_ref()).map(|supervisor| supervisor.fd));
        named.extend(record.supervised.iter().map(|launch| launch.supervisor.fd));
    }
    let mut descriptors = HashMap::new();
    for fd in named.into_iter().chain([record.owner]) {
        if fd <= 2 || descriptors.contains_key(&fd) {
            bail!("the handover record names descriptor {fd} wrongly");
        }
        set_cloexec(fd, true).with_context(|| format!("take over descriptor {fd}"))?;
        // SAFETY: the record names a descriptor the runtime this process was
        // kept open for exactly this, and nothing else in this process owns it.
        descriptors.insert(fd, unsafe { OwnedFd::from_raw_fd(fd) });
    }
    let owner = descriptors.remove(&record.owner);
    Ok(Adopted { record, owner, descriptors })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A runtime whose quiet moments are scripted: quiet from `quiet_after`
    /// looks on, or only while control commands are held back. Its time
    /// passes only as the script says (see [`Moments::now`]): each look that finds something under way takes
    /// 5 ms, or what is left until `until`, however long the machine running
    /// the test takes to get through it. CI's macOS suite once held this
    /// thread off the CPU past `drain_after` before its fifth look.
    #[derive(Default)]
    struct Scripted {
        looks: std::cell::Cell<u32>,
        quiet_after: u32,
        only_drained: bool,
        draining: std::cell::Cell<bool>,
        drains: std::cell::Cell<u32>,
        epoch: std::cell::OnceCell<std::time::Instant>,
        elapsed: std::cell::Cell<Duration>,
    }

    impl Scripted {
        fn within(&self, time: Duration) -> std::time::Instant { self.now() + time }
    }

    impl Moments for Scripted {
        fn quiet_by(&self, until: std::time::Instant) -> std::result::Result<(), String> {
            self.looks.set(self.looks.get() + 1);
            let quiet = if self.only_drained { self.draining.get() } else { self.looks.get() > self.quiet_after };
            if quiet { return Ok(()); }
            self.pause(until.saturating_duration_since(self.now()).min(Duration::from_millis(5)));
            Err("A hook or control request is still under way: control browser.snapshot, open for 40 s".into())
        }
        fn drain(&self) { self.draining.set(true); self.drains.set(self.drains.get() + 1); }
        fn undrain(&self) { self.draining.set(false); }
        fn now(&self) -> std::time::Instant { *self.epoch.get_or_init(std::time::Instant::now) + self.elapsed.get() }
        fn pause(&self, time: Duration) { self.elapsed.set(self.elapsed.get() + time); }
    }

    const QUICK: Pacing = Pacing {
        settle: Duration::from_millis(10),
        drain_after: Duration::from_millis(60),
        drain_for: Duration::from_millis(80),
        drain_rest: Duration::from_millis(40),
        gap: (Duration::from_millis(1), Duration::from_millis(4)),
    };

    /// The incident behind this: a runtime with a command under way at
    /// every instant someone else picked refused 181 handovers in a row,
    /// each of which had held its hooks still for ten seconds. It holds
    /// nothing until a moment it found quiet itself.
    #[test]
    fn nothing_is_held_still_until_a_moment_is_found_quiet() {
        let runtime = Scripted { quiet_after: 4, ..Default::default() };
        let attempts = std::cell::Cell::new(0);
        converge(runtime.within(Duration::from_secs(10)), QUICK, &runtime, |settle| {
            assert_eq!(settle, QUICK.settle, "little time, as every hook is held meanwhile");
            assert_eq!(runtime.looks.get(), 5, "only once a look found it quiet");
            attempts.set(attempts.get() + 1);
            Ok(())
        }).unwrap();
        assert_eq!(attempts.get(), 1);
        assert_eq!(runtime.drains.get(), 0, "a moment came by itself: no command was held back");
    }

    /// With agents sending commands back to back no moment comes by itself:
    /// commands are held back so that those under way end, and it goes
    /// through then. They are answered again whatever comes of it.
    #[test]
    fn commands_are_held_back_when_no_quiet_moment_comes_by_itself() {
        let runtime = Scripted { only_drained: true, ..Default::default() };
        let began = runtime.now();
        converge(runtime.within(Duration::from_secs(10)), QUICK, &runtime, |_| {
            assert!(runtime.draining.get());
            Ok(())
        }).unwrap();
        assert!(runtime.now() - began >= QUICK.drain_after, "not before a quiet moment was waited for without it");
        assert_eq!(runtime.drains.get(), 1);
        assert!(!runtime.draining.get(), "answered again afterwards");
    }

    /// Commands are not held back for good: at a stretch, with a rest
    /// between, so whoever sent one waits a bounded time for it to begin.
    /// When the time is up, what was last in the way is said.
    #[test]
    fn holding_back_comes_in_stretches_and_what_was_in_the_way_is_named_when_time_is_up() {
        let runtime = Scripted { quiet_after: u32::MAX, ..Default::default() };
        let error = converge(runtime.within(Duration::from_millis(450)), QUICK, &runtime, |_| panic!("never quiet")).unwrap_err();
        assert!(runtime.drains.get() >= 2, "{} stretches", runtime.drains.get());
        assert!(!runtime.draining.get(), "answered again once it is off");
        let refusal = failed(error);
        assert_eq!(refusal.code, "handover_busy");
        assert!(refusal.message.contains("control browser.snapshot, open for 40 s"), "{}", refusal.message);
    }

    /// Something found unsettled once everything was held (a tab starting,
    /// say) lets go of everything and looks for another moment; anything
    /// else ends it at once.
    #[test]
    fn an_attempt_that_finds_something_unsettled_is_made_again_and_any_other_failure_ends_it() {
        let runtime = Scripted::default();
        let attempts = std::cell::Cell::new(0);
        converge(runtime.within(Duration::from_secs(10)), QUICK, &runtime, |_| {
            attempts.set(attempts.get() + 1);
            if attempts.get() < 4 { Err(Unsettled("An agent was starting".into()).into()) } else { Ok(()) }
        }).unwrap();
        assert_eq!(attempts.get(), 4);

        attempts.set(0);
        let error = converge(runtime.within(Duration::from_secs(10)), QUICK, &runtime, |_| {
            attempts.set(attempts.get() + 1);
            Err(Unkept(2).into())
        }).unwrap_err();
        assert_eq!(attempts.get(), 1);
        assert_eq!(failed(error).code, "handover_unadoptable");
    }

    /// #467: supervised terminals that cannot be carried refuse the handover
    /// as work it cannot carry, which the desktop reads again and waits on,
    /// never as a busy runtime whose retries run out.
    #[cfg(target_os = "linux")]
    #[test]
    fn uncarried_supervised_terminals_refuse_as_unadoptable() {
        let error = failed(crate::pty::SupervisedTerminals(2).into());
        assert_eq!(error.code, "handover_unadoptable", "{error:?}");
    }

    #[test]
    fn this_build_reads_the_format_it_writes_and_says_so() {
        assert!(FORMATS.contains(&FORMAT));
        let said = formats();
        assert_eq!(said["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(said["formats"], json!(FORMATS));
    }

    /// #765: a record in a format this build does not read is refused before
    /// any descriptor it names is touched.
    #[test]
    fn a_record_in_an_unknown_format_is_refused_untouched() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("handover.json");
        let record = json!({ "format": 999, "from": "9.9.9", "pid": std::process::id(), "owner": 900,
            "control": { "socket": "/nowhere", "token": "t", "own": 901, "published": null } });
        std::fs::write(&path, record.to_string()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let error = read(&path).err().expect("an unknown format is refused");
        assert!(format!("{error:#}").contains("format 999"), "{error:#}");
    }

    /// PRO-489: the window's process the runtime knew goes over in the
    /// record and comes back as written, for `Registry::handed_over`.
    #[test]
    fn the_window_the_runtime_knew_goes_over_in_the_record() {
        use std::os::fd::IntoRawFd;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("handover.json");
        let descriptor = || std::fs::File::open("/dev/null").unwrap().into_raw_fd();
        let (owner, own) = (descriptor(), descriptor());
        let record = |window: Value| -> Record {
            serde_json::from_value(json!({ "format": FORMAT, "from": env!("CARGO_PKG_VERSION"), "pid": std::process::id(), "owner": owner,
                "control": { "socket": "/nowhere", "token": "t", "own": own, "published": null }, "window": window })).unwrap()
        };
        write(&path, &record(json!([4242, 99]))).unwrap();
        let adopted = read(&path).unwrap();
        assert_eq!(adopted.record.window, Some((4242, 99)));
        // A record from a build before PRO-468 names no window.
        let (owner, own) = (descriptor(), descriptor());
        let mut older = serde_json::to_value(serde_json::from_value::<Record>(json!({ "format": FORMAT, "from": "0.2.30", "pid": std::process::id(), "owner": owner,
            "control": { "socket": "/nowhere", "token": "t", "own": own, "published": null } })).unwrap()).unwrap();
        older.as_object_mut().unwrap().remove("window");
        std::fs::write(&path, older.to_string()).unwrap();
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
        assert_eq!(read(&path).unwrap().record.window, None);
    }

    #[test]
    fn a_record_another_process_wrote_or_others_can_read_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("handover.json");
        let record = |pid: u32| json!({ "format": FORMAT, "from": "0.0.1", "pid": pid, "owner": 900,
            "control": { "socket": "/nowhere", "token": "t", "own": 901, "published": null } }).to_string();
        std::fs::write(&path, record(std::process::id())).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(format!("{:#}", read(&path).err().unwrap()).contains("private"));
        std::fs::write(&path, record(1)).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(format!("{:#}", read(&path).err().unwrap()).contains("process 1"));
    }

    /// #765: only a runtime installed in this home, as the app installs one,
    /// may take this one's place.
    #[test]
    fn only_a_runtime_installed_in_this_home_is_handed_over_to() {
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path().join("home");
        std::fs::create_dir(&home).unwrap();
        let elsewhere = fixture.path().join("terminalx-serve");
        std::fs::write(&elsewhere, b"#!/bin/sh\n").unwrap();
        assert!(format!("{:#}", verify(&home, &elsewhere).err().unwrap()).contains("find this home's installed runtimes"));
        let installed = crate::local_runtime::launch::install(&elsewhere, &home).unwrap();
        // Installed, but tampered with since.
        std::fs::write(&installed, b"#!/bin/sh\necho changed\n").unwrap();
        assert!(format!("{:#}", verify(&home, &installed).err().unwrap()).contains("does not match"));
        assert!(verify(&home, &home.join("runtime/x/other")).is_err());
        // #765 review: the version's directory must be the home's own, not a
        // link to one elsewhere holding a binary of someone's choosing.
        let foreign = fixture.path().join("foreign");
        std::fs::create_dir(&foreign).unwrap();
        std::fs::copy(&elsewhere, foreign.join("terminalx-serve")).unwrap();
        let linked = home.join("runtime").join("linked");
        std::os::unix::fs::symlink(&foreign, &linked).unwrap();
        assert!(format!("{:#}", verify(&home, &linked.join("terminalx-serve")).err().unwrap()).contains("not a private directory"));
    }

    /// Build a valid OpenSSH `SSHSIG` armored signature for test binaries (S-02).
    fn sign_sshsig_for_test(keypair: &ring::signature::Ed25519KeyPair, namespace: &str, message: &[u8]) -> String {
        use ring::signature::KeyPair as _;
        use sha2::{Digest, Sha512};

        let mut pubkey_blob = Vec::new();
        push_ssh_string(&mut pubkey_blob, b"ssh-ed25519");
        push_ssh_string(&mut pubkey_blob, keypair.public_key().as_ref());

        let hash_alg = b"sha512";
        let hashed = Sha512::digest(message);
        let mut signed_data = Vec::new();
        signed_data.extend_from_slice(b"SSHSIG");
        push_ssh_string(&mut signed_data, namespace.as_bytes());
        push_ssh_string(&mut signed_data, b"");
        push_ssh_string(&mut signed_data, hash_alg);
        push_ssh_string(&mut signed_data, &hashed);

        let sig = keypair.sign(&signed_data);
        let mut sig_blob = Vec::new();
        push_ssh_string(&mut sig_blob, b"ssh-ed25519");
        push_ssh_string(&mut sig_blob, sig.as_ref());

        let mut blob = Vec::new();
        blob.extend_from_slice(b"SSHSIG");
        blob.extend_from_slice(&1u32.to_be_bytes());
        push_ssh_string(&mut blob, &pubkey_blob);
        push_ssh_string(&mut blob, namespace.as_bytes());
        push_ssh_string(&mut blob, b"");
        push_ssh_string(&mut blob, hash_alg);
        push_ssh_string(&mut blob, &sig_blob);

        let encoded = base64::engine::general_purpose::STANDARD.encode(blob);
        format!("-----BEGIN SSH SIGNATURE-----\n{encoded}\n-----END SSH SIGNATURE-----\n")
    }

    /// S-02: Linux/non-macOS handover binaries require cryptographic Ed25519
    /// signature verification before `handover-formats` or `fexecve` runs.
    #[test]
    fn release_signature_verification_accepts_valid_sshsig_and_rejects_unsigned_or_forged_s02() {
        use ring::signature::{Ed25519KeyPair, KeyPair as _};
        use std::os::unix::fs::PermissionsExt;

        // Compiled-in production release key parses cleanly.
        assert_eq!(parse_openssh_ed25519_pubkey(crate::serve_cli::RUNTIME_SIGNING_KEY).unwrap().len(), 32);

        let seed = [42u8; 32];
        let keypair = Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
        let pubkey: [u8; 32] = keypair.public_key().as_ref().try_into().unwrap();
        let other_keypair = Ed25519KeyPair::from_seed_unchecked(&[99u8; 32]).unwrap();

        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("terminalx-serve");
        let sig_path = dir.path().join("terminalx-serve.sig");
        let payload = b"#!/bin/sh\necho '{\"version\":\"9.9.9\",\"formats\":[1]}'\n";
        std::fs::write(&bin, payload).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();

        TEST_SIGNING_KEY.with(|slot| *slot.borrow_mut() = Some(pubkey));

        // 1. Missing `.sig` file is rejected.
        let mut f = std::fs::File::open(&bin).unwrap();
        assert!(verify_release_signature(&bin, &mut f).is_err(), "unsigned binary must fail");

        // 2. Valid signature under the pinned key and namespace passes.
        let valid_sig = sign_sshsig_for_test(&keypair, crate::serve_cli::SIGNATURE_NAMESPACE, payload);
        std::fs::write(&sig_path, &valid_sig).unwrap();
        std::fs::set_permissions(&sig_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        verify_release_signature(&bin, &mut f).unwrap();

        // 3. Wrong namespace is rejected.
        let wrong_ns = sign_sshsig_for_test(&keypair, "other-namespace", payload);
        std::fs::write(&sig_path, &wrong_ns).unwrap();
        assert!(verify_release_signature(&bin, &mut f).is_err(), "wrong namespace must fail");

        // 4. Signature by an untrusted key is rejected.
        let wrong_key_sig = sign_sshsig_for_test(&other_keypair, crate::serve_cli::SIGNATURE_NAMESPACE, payload);
        std::fs::write(&sig_path, &wrong_key_sig).unwrap();
        assert!(verify_release_signature(&bin, &mut f).is_err(), "untrusted signer must fail");

        // 5. Tampered binary is rejected against the valid signature.
        std::fs::write(&sig_path, &valid_sig).unwrap();
        std::fs::write(&bin, b"#!/bin/sh\nid\n").unwrap();
        let mut tampered = std::fs::File::open(&bin).unwrap();
        assert!(verify_release_signature(&bin, &mut tampered).is_err(), "tampered binary must fail");

        // 6. Symlinked `.sig` file is rejected (`O_NOFOLLOW`).
        std::fs::write(&bin, payload).unwrap();
        let external_sig = dir.path().join("elsewhere.sig");
        std::fs::write(&external_sig, &valid_sig).unwrap();
        std::fs::remove_file(&sig_path).unwrap();
        std::os::unix::fs::symlink(&external_sig, &sig_path).unwrap();
        let mut f2 = std::fs::File::open(&bin).unwrap();
        assert!(verify_release_signature(&bin, &mut f2).is_err(), "symlinked sig must fail");

        // 7. Release `SHA256SUMS` + `SHA256SUMS.sig` verification succeeds for
        //    matching binary hash and rejects tampered binary or untrusted key.
        std::fs::remove_file(&sig_path).unwrap();
        use sha2::{Digest as _, Sha256};
        let hex: String = Sha256::digest(payload).iter().map(|b| format!("{b:02x}")).collect();
        let sums = format!("{hex}  terminalx-serve-linux-x64\n");
        let sums_path = dir.path().join("SHA256SUMS");
        let sums_sig_path = dir.path().join("SHA256SUMS.sig");
        std::fs::write(&sums_path, &sums).unwrap();
        std::fs::set_permissions(&sums_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let valid_sums_sig = sign_sshsig_for_test(&keypair, crate::serve_cli::SIGNATURE_NAMESPACE, sums.as_bytes());
        std::fs::write(&sums_sig_path, &valid_sums_sig).unwrap();
        std::fs::set_permissions(&sums_sig_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        verify_release_signature(&bin, &mut f2).unwrap();

        let bad_sums_sig = sign_sshsig_for_test(&other_keypair, crate::serve_cli::SIGNATURE_NAMESPACE, sums.as_bytes());
        std::fs::write(&sums_sig_path, &bad_sums_sig).unwrap();
        assert!(verify_release_signature(&bin, &mut f2).is_err(), "untrusted SHA256SUMS.sig must fail");

        std::fs::write(&sums_sig_path, &valid_sums_sig).unwrap();
        std::fs::write(&bin, b"#!/bin/sh\nid\n").unwrap();
        let mut tampered_sums = std::fs::File::open(&bin).unwrap();
        assert!(verify_release_signature(&bin, &mut tampered_sums).is_err(), "tampered binary against SHA256SUMS must fail");

        TEST_SIGNING_KEY.with(|slot| *slot.borrow_mut() = None);
    }

    #[test]
    fn handover_waits_for_in_flight_account_refresh_lock_before_exec() {
        let dir = tempfile::tempdir().unwrap();
        // No shared session file: no lock needed.
        assert!(hold_account_lock(dir.path(), Duration::from_millis(20)).unwrap().is_none());

        let session: crate::machine_account::Session =
            serde_json::from_value(crate::machine_account::tests::session_body()).unwrap();
        crate::machine_account::save(dir.path(), &session).unwrap();

        // While an account refresh holds `session.lock`, handover yields as
        // `Unsettled` (`handover_busy`) instead of exec'ing mid-refresh.
        let held = crate::machine_account::acquire_lock(dir.path(), Duration::from_secs(1)).unwrap();
        let error = hold_account_lock(dir.path(), Duration::from_millis(30)).unwrap_err();
        assert!(error.is::<Unsettled>(), "expected Unsettled, got {error:#}");
        assert_eq!(failed(error).code, "handover_busy");

        // Once the refresh finishes and drops the lock, `converge` succeeds.
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(25));
            drop(held);
        });
        let runtime = Scripted::default();
        let home = dir.path().to_path_buf();
        converge(runtime.within(Duration::from_secs(5)), QUICK, &runtime, |settle| {
            let guard = hold_account_lock(&home, settle)?;
            assert!(guard.is_some());
            Ok(())
        })
        .unwrap();
        releaser.join().unwrap();
    }

    #[test]
    fn record_roundtrips_structured_agents_and_future_version_envelopes_preserve_fds() {
        use std::os::fd::IntoRawFd;
        use crate::structured_chat::handover::{
            decode_agent_envelope, DecodedStructuredAgent, StructuredAgentEnvelope,
            StructuredPipeFds, STRUCTURED_RECORD_VERSION,
        };

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("handover-structured.json");
        let open_null = || std::fs::File::open("/dev/null").unwrap().into_raw_fd();
        let (owner, own) = (open_null(), open_null());
        let (s_in, s_out, s_err) = (open_null(), open_null(), open_null());
        let (f_in, f_out, f_err) = (open_null(), open_null(), open_null());

        let record = Record {
            format: FORMAT,
            from: env!("CARGO_PKG_VERSION").into(),
            pid: std::process::id(),
            owner,
            control: ControlRecord {
                socket: PathBuf::from("/nowhere"),
                token: "t".into(),
                own,
                published: None,
            },
            frames: Vec::new(),
            decisions: Vec::new(),
            panes: Vec::new(),
            retained: Vec::new(),
            groups: Vec::new(),
            #[cfg(target_os = "linux")]
            supervised: Vec::new(),
            tabs: Vec::new(),
            activity: Vec::new(),
            structured_codex_servers: Vec::new(),
            structured_agents: vec![
                StructuredAgentEnvelope {
                    version: STRUCTURED_RECORD_VERSION,
                    session_id: "s1".into(),
                    tab_id: "t1".into(),
                    session_key: "s1:t1".into(),
                    provider: "claude".into(),
                    pipes: Some(StructuredPipeFds {
                        pid: 12345,
                        stdin_fd: s_in,
                        stdout_fd: s_out,
                        stderr_fd: s_err,
                    }),
                    payload: json!({ "placeholder": true }),
                },
                StructuredAgentEnvelope {
                    version: 99,
                    session_id: "s2".into(),
                    tab_id: "t2".into(),
                    session_key: "s2:t2".into(),
                    provider: "future-provider".into(),
                    pipes: Some(StructuredPipeFds {
                        pid: 23456,
                        stdin_fd: f_in,
                        stdout_fd: f_out,
                        stderr_fd: f_err,
                    }),
                    payload: json!({ "futureSchema": "v99" }),
                },
            ],
            window: None,
        };

        write(&path, &record).unwrap();
        let mut adopted = read(&path).unwrap();
        assert_eq!(adopted.record.structured_agents.len(), 2);
        assert!(matches!(
            decode_agent_envelope(&adopted.record.structured_agents[1]),
            DecodedStructuredAgent::DrainOnly { .. }
        ));

        // Verify every structured pipe FD was taken over with FD_CLOEXEC restored.
        for fd in [s_in, s_out, s_err, f_in, f_out, f_err] {
            let owned = adopted.take(fd).expect("structured pipe fd tracked");
            let flags = unsafe { libc::fcntl(owned.as_raw_fd(), libc::F_GETFD) };
            assert!(flags >= 0 && (flags & libc::FD_CLOEXEC) != 0, "CLOEXEC restored on fd {fd}");
        }
    }
}
