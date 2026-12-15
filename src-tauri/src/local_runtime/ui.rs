//! Window connection state and preferences. Unavailable transport is a separate
//! state, never an empty list of agents or an instruction to recover their turns.

use std::sync::Mutex;
use std::time::Duration;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::client::{dropped, unanswered};
pub use super::supervisor::ConnectionState;
use crate::{AppState, store::settings::{self, QuitBehavior}};

/// How often the watchdog asks the runtime whether it is answering.
const PROBE_EVERY: Duration = Duration::from_secs(5);
/// Failed probes in a row before a window says the runtime is not responding:
/// one slow answer is a busy runtime, not a wedged one.
const FAILED_PROBES: u32 = 2;
/// Consecutive unanswered control-socket probe failures before the watchdog
/// disconnects a stale attachment so the supervisor can reconnect and
/// automatically recover the wedged runtime.
const DISCONNECT_PROBES: u32 = 3;

/// What the watchdog has found about the attached runtime, for every window.
#[derive(Default)]
pub struct Health(Mutex<Watch>);

#[derive(Default)]
struct Watch {
    /// The runtime the failures were counted against.
    epoch: Option<String>,
    failures: u32,
    /// Consecutive `ConnectionDropped` attach failures: one can happen during
    /// a clean shutdown mid-request, whereas two in a row mean a live owner is
    /// stuck dropping connections.
    dropped_attaches: u32,
    unresponsive: Option<String>,
}

impl Health {
    pub(crate) fn unresponsive(&self) -> Option<String> {
        self.0.lock().unwrap().unresponsive.clone()
    }

    /// Count one probe of runtime `epoch`. Returns `(changed, disconnect_stale)`
    /// where `changed` is true when whether it is answering flipped, and
    /// `disconnect_stale` is true once consecutive unanswered control probes
    /// reach [`DISCONNECT_PROBES`].
    fn probed(&self, epoch: &str, outcome: anyhow::Result<()>) -> (bool, bool) {
        let mut watch = self.0.lock().unwrap();
        // Before any reset: windows showing the last runtime's finding are told
        // when its replacement is judged differently.
        let was = watch.unresponsive.is_some();
        if watch.epoch.as_deref() != Some(epoch) {
            *watch = Watch { epoch: Some(epoch.into()), ..Watch::default() };
        }
        let mut disconnect = false;
        match outcome {
            Ok(()) => {
                watch.failures = 0;
                watch.dropped_attaches = 0;
                watch.unresponsive = None;
            }
            Err(error) => {
                watch.failures += 1;
                if watch.failures >= FAILED_PROBES {
                    watch.unresponsive = Some(format!("{error:#}"));
                }
                if watch.failures >= DISCONNECT_PROBES && unanswered(&error) {
                    disconnect = true;
                }
            }
        }
        (was != watch.unresponsive.is_some(), disconnect)
    }

    /// Attaching failed. A runtime that took the connection and never
    /// answered, or turned it away as too busy, is not responding: only a
    /// restart reaches it, however often the supervisor tries again.
    ///
    /// A runtime that accepts a connection and drops it unanswered (e.g. out
    /// of file descriptors) is also not responding once it happens twice in a
    /// row or while already marked unresponsive (so flipping from a timeout to
    /// `Broken pipe`/`EOF` never clears the unresponsive state). Any other
    /// failure is not this watch's to say.
    pub(crate) fn attach_failed(&self, error: &anyhow::Error) {
        let mut watch = self.0.lock().unwrap();
        if dropped(error) {
            watch.dropped_attaches = watch.dropped_attaches.saturating_add(1);
            if watch.unresponsive.is_some() || watch.dropped_attaches >= FAILED_PROBES {
                watch.unresponsive = Some(format!("{error:#}"));
            }
            watch.epoch = None;
            watch.failures = 0;
        } else if unanswered(error) {
            *watch = Watch { unresponsive: Some(format!("{error:#}")), ..Watch::default() };
        } else {
            *watch = Watch::default();
        }
    }

    /// A new attachment, or a restart: nothing is known about it yet.
    pub(crate) fn clear(&self) {
        *self.0.lock().unwrap() = Watch::default();
    }
}

/// Ask the attached runtime, every few seconds, whether it still answers and
/// its loop still turns, and tell every window when that changes. A runtime
/// wedged behind one lock otherwise looks attached and healthy for good (#661).
/// A closed attachment is the supervisor's: its attempts to attach again say
/// whether the runtime answers ([`Health::attach_failed`]).
pub(crate) fn watch(app: &AppHandle) {
    let app = app.clone();
    let spawned = std::thread::Builder::new().name("local-runtime-watchdog".into()).spawn(move || loop {
        std::thread::sleep(PROBE_EVERY);
        let state = app.state::<AppState>();
        let Some(runtime) = state.runtime().filter(|runtime| runtime.attachment().is_ok()) else { continue };
        let outcome = runtime.probe();
        if let Err(error) = &outcome { log::warn!("local runtime probe: {error:#}"); }
        let (changed, disconnect) = state.runtime_health.probed(runtime.epoch(), outcome);
        if changed {
            let _ = app.emit("local_runtime_state", ());
        }
        if disconnect {
            log::warn!("local runtime control socket failed {DISCONNECT_PROBES} probes in a row; disconnecting stale attachment so supervisor can recover");
            runtime.disconnect();
        }
    });
    if let Err(error) = spawned { log::error!("start the local runtime watchdog: {error}"); }
}

/// Whether a window that found runtime `seen` not responding (none when it
/// found none attached) may restart now. `attached` is the runtime attached
/// now, if any, and `unresponsive` whether it is still found not responding.
/// A window that asks after another has already restarted it, or after the
/// runtime came back, stops nothing: not the replacement, not the recovered one.
fn restart_reaches(seen: Option<&str>, attached: Option<&str>, unresponsive: bool) -> bool {
    unresponsive && attached.is_none_or(|attached| seen == Some(attached))
}

/// One restart at a time, for every window, and for replacing an older
/// runtime (`replace.rs`).
pub(super) static RESTART: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Presentation-only observer installed once per window process. Scheduling and
/// activity accounting remain in the owner; reopening does not replay usage.
pub(crate) fn observe(app: &AppHandle) {
    use crate::sink::EventSink;
    let observed = app.clone();
    EventSink::listen(app,"agent_event",Box::new(move |payload| {
        if let Ok(event) = serde_json::from_str::<crate::events::AgentEvent>(payload) {
            observed.state::<AppState>().star_nag.observe(&observed,&event);
        }
    }));
    let observed = app.clone();
    EventSink::listen(app,"agent_work_started",Box::new(move |payload| {
        if let Ok(total) = serde_json::from_str::<u64>(payload) {
            observed.state::<AppState>().star_nag.work_started(&observed,total);
        }
    }));
    let observed = app.clone();
    EventSink::listen(app,"tab_status",Box::new(move |payload| {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(payload) else { return };
        let (Some(session),Some(tab)) = (value["sessionId"].as_str(),value["tabId"].as_str()) else { return };
        if let Ok(status) = serde_json::from_value(value["status"].clone()) {
            observed.state::<AppState>().star_nag.status(&observed,format!("{session}/{tab}"),status);
        }
    }));
}

fn status(app: &AppHandle, window: &str) -> ConnectionState {
    let state = app.state::<AppState>();
    let runtime = state.runtime();
    let unattached = state.runtime_error.lock().unwrap().clone();
    let status = state.runtime_supervisor.status(window, runtime.as_deref(), &unattached);
    let keeps = runtime.as_ref().is_some_and(|runtime| super::replace::keeps(runtime.build()));
    let status = judged(status, state.runtime_health.unresponsive(), runtime.as_ref().map(|runtime| runtime.epoch()), keeps);
    let status = super::replace::shown(&state.runtime_replacement, status);
    // Asked only of a window that would say it: the first time, one whose
    // runtime pinned another key asks that runtime what a restart would stop
    // (PRO-508), which a runtime found not responding is not asked.
    let why = matches!(status, ConnectionState::Connected { .. })
        .then(|| runtime.as_deref().and_then(|runtime| runtime.unproven_shown(crate::bots::containment_active()))).flatten();
    unproven(status, why)
}

/// A connected window that the runtime did not take for its window says so
/// while Bots is on, with what kept it from proving itself (PRO-489).
fn unproven(status: ConnectionState, why: Option<super::supervisor::UnprovenWindow>) -> ConnectionState {
    match status {
        ConnectionState::Connected { epoch, generation, view, outdated, unproven: None } => ConnectionState::Connected { epoch, generation, view, outdated, unproven: why },
        status => status,
    }
}

/// What a window is told: the supervisor's status, unless the runtime
/// `epoch` (none when it never attached) is found not responding.
/// Reconnecting, by itself or on "Try again", reaches the same wedged
/// process; only a restart recovers (#661). A runtime that retrying cannot
/// reach for another reason, or one stopped for quit, is said as such.
/// `keeps`: a restart hands it over first, keeping what it runs (#765).
fn judged(status: ConnectionState, unresponsive: Option<String>, epoch: Option<&str>, keeps: bool) -> ConnectionState {
    match (unresponsive, status) {
        (Some(message), ConnectionState::Connected { .. } | ConnectionState::Connecting { .. }) =>
            ConnectionState::Unresponsive { message, epoch: epoch.map(str::to_owned), keeps: keeps && epoch.is_some() },
        (_, status) => status,
    }
}

/// How a window asks for an unresponsive runtime to be restarted (#765).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Restart {
    /// Hand it over to a fresh runtime, stopping nothing; failing that, say
    /// why and stop nothing.
    #[default]
    Keeping,
    /// Hand it over, stopping only what the handover cannot carry, which the
    /// window named and the reader agreed to.
    StoppingUnkept,
    /// Stop it without asking, with everything it runs.
    StoppingAll,
}

/// Why a restart that would have kept what the runtime runs did not happen,
/// for the window to ask how to go on (#765).
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RestartRefused {
    pub message: String,
    /// What the handover cannot carry, by name.
    pub unkept: Vec<String>,
    /// The same, as the runtime names it: what [`Restart::StoppingUnkept`]
    /// is sent back, so that it stops only what the reader was shown.
    pub stop: Vec<crate::session::retire::Work>,
}

/// How long an unresponsive runtime has to say it is handing over.
const RESTART_HANDOVER: Duration = Duration::from_secs(30);

/// The end of the runtime's log, for "Copy logs" when it failed to start
/// (PRO-287): as the runtime wrote it, file paths and branch names included,
/// which the window says before it is copied.
#[tauri::command]
pub async fn local_runtime_log(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let log = super::supervisor::runtime_log(&app).ok_or("TerminalX has no log directory.")?;
        super::log_file::tail(&log, COPIED_LOG).map_err(|error| format!("Could not read {}: {error}", log.display()))
    }).await.map_err(|error| error.to_string())?
}

/// How much of the runtime's log "Copy logs" copies: the latest lines, enough
/// for a failed start and what led to it, without pasting megabytes.
const COPIED_LOG: u64 = 256 * 1024;

/// Off the main thread: reading an attachment can wait on a socket write.
#[tauri::command]
pub async fn local_runtime_status(app: AppHandle, window: tauri::WebviewWindow) -> Result<ConnectionState, String> {
    tauri::async_runtime::spawn_blocking(move || status(&app, window.label())).await.map_err(|error| error.to_string())
}

/// "Try again" on a window the runtime did not take for its window
/// (PRO-489): register again with the window's proof, reading its key in
/// Keychain now, once it is unlocked and TerminalX allowed. No request is
/// replayed; what was refused is asked again by the person.
#[tauri::command]
pub async fn local_runtime_prove_window(app: AppHandle, window: tauri::WebviewWindow) -> Result<ConnectionState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if let Some(runtime) = state.runtime() {
            runtime.prove_again().map_err(|error| format!("{error:#}"))?;
        }
        let _ = app.emit("local_runtime_state", ());
        Ok(status(&app, window.label()))
    }).await.map_err(|error| error.to_string())?
}

/// "Try again": attempt now whatever the supervisor is re-establishing. It
/// never reloads a window and never replays a request.
#[tauri::command]
pub async fn local_runtime_reconnect(app: AppHandle, window: tauri::WebviewWindow) -> Result<ConnectionState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>().runtime_supervisor.retry_now();
        status(&app, window.label())
    }).await.map_err(|error| error.to_string())
}

/// Restart the runtime that stopped answering (#661), and have the supervisor
/// attach the fresh one in its place; windows re-attach in place as after any
/// reconnect. `epoch` is the runtime the window found not responding (none
/// when it never attached): a window that asks after another has already
/// restarted it stops nothing.
///
/// A runtime that can be handed over (#765) is, unless `how` says to stop it:
/// a fresh runtime takes its process over, and what it runs goes on. When that
/// cannot happen, nothing is stopped: the window is told why, and what the
/// handover could not carry, and asks again with `how`, sending back in
/// `stop` what it was shown would stop. Any other runtime is
/// stopped without asking, and its agents and terminals with it; each agent
/// resumes its conversation from the provider's transcript when its tab next
/// starts.
#[tauri::command]
pub async fn local_runtime_restart(app: AppHandle, window: tauri::WebviewWindow, epoch: Option<String>, how: Option<Restart>,
    stop: Option<Vec<crate::session::retire::Work>>) -> Result<ConnectionState, RestartRefused> {
    let _restart = RESTART.lock().await;
    let refused = |message: String| RestartRefused { message, unkept: Vec::new(), stop: Vec::new() };
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let attached = state.runtime();
        if !restart_reaches(epoch.as_deref(), attached.as_ref().map(|runtime| runtime.epoch()), state.runtime_health.unresponsive().is_some()) {
            return Ok(status(&app, window.label()));
        }
        let how = how.unwrap_or_default();
        let handed = attached.as_ref().filter(|runtime| how != Restart::StoppingAll && super::replace::keeps(runtime.build()));
        if let Some(runtime) = handed {
            // Only what the reader was shown and agreed to stop.
            let stopping = if how == Restart::StoppingUnkept { stop.unwrap_or_default() } else { Vec::new() };
            match super::replace::hand_over_within(&app, runtime, &stopping, Some(RESTART_HANDOVER)) {
                Ok(()) => log::info!("handed the unresponsive local runtime over to a fresh one; attaching it"),
                Err(error) if super::launch::refused(&error, "handover_unadoptable") => {
                    let (stop, unkept) = super::replace::kept_back(&app, runtime, false).unwrap_or_default();
                    return Err(RestartRefused { message: "Restarting it keeps everything it runs but what is named here, which would have to stop.".into(), unkept, stop });
                }
                Err(error) => {
                    log::warn!("hand the unresponsive local runtime over: {error:#}");
                    return Err(refused(format!("Could not restart it keeping what it runs: {error:#}. Nothing was stopped.")));
                }
            }
        } else {
            let home = crate::store::root().map_err(|error| refused(format!("{error:#}")))?;
            super::launch::kill_owner(&home).map_err(|error| refused(format!("Could not stop the TerminalX runtime: {error:#}")))?;
            log::info!("stopped the unresponsive local runtime; attaching a fresh one");
        }
        *state.runtime_error.lock().unwrap() = "The TerminalX runtime is restarting.".into();
        state.runtime_health.clear();
        // Nothing more is sent to the process that was stopped or handed
        // over. Dropping its attachment reports the loss, and the
        // supervisor's next attempt, made now, attaches the fresh runtime.
        if let Some(previous) = attached { previous.disconnect(); }
        state.runtime_supervisor.retry_now();
        Ok(status(&app, window.label()))
    }).await.map_err(|error| refused(error.to_string()))?
}

/// "Restart now" for a runtime older than this app (#730): replace runtime
/// `epoch` with the one bundled with the app now. One that can be handed
/// over keeps what it runs but what of `stop` its handover cannot carry:
/// `stop` is what the window named, and anything else it cannot carry
/// refuses the handover, with nothing stopped, to be named in turn (#765).
/// One that cannot is stopped without waiting for its agents' turns, which
/// stop with it. Each agent stopped picks up its conversation again when its
/// tab next starts. A runtime another window already replaced, or one that
/// is not older, is left alone.
#[tauri::command]
pub async fn local_runtime_replace(app: AppHandle, window: tauri::WebviewWindow, epoch: String, stop: Option<Vec<crate::session::retire::Work>>) -> Result<ConnectionState, String> {
    let _restart = RESTART.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        let stop = stop.unwrap_or_default();
        super::replace::switch(&app.state::<AppState>().runtime_replacement, &super::replace::AppHost(&app), &epoch, true, &stop)?;
        Ok(status(&app, window.label()))
    }).await.map_err(|error| error.to_string())?
}

/// What replacing the attached runtime now would cut short (#766).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeWork {
    /// The runtime it was read from, which a plan for the update names.
    epoch: String,
    /// What would stop with it, by name; empty when nothing would.
    work: Vec<String>,
    /// When it can be handed over (#765): the same, as the runtime names
    /// it, for Update now to stop only that.
    unkept: Vec<crate::session::retire::Work>,
    /// When it was read, in milliseconds since the Unix epoch.
    read_at: u64,
}

/// Asked before an update installs, so that the choice about the runtime
/// comes first, once (#766). Not attached, or not able to tell: an error.
#[tauri::command]
pub async fn local_runtime_work(app: AppHandle) -> Result<RuntimeWork, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = app.state::<AppState>().runtime().filter(|runtime| runtime.attachment().is_ok())
            .ok_or_else(|| "The TerminalX runtime is not attached.".to_string())?;
        let (work, unkept) = super::replace::cut_short(&app, &runtime).map_err(|error| format!("Could not tell what the TerminalX runtime is running: {error:#}"))?;
        // Read after the answer: the quiet it reports is no longer than it was.
        let read_at = super::update_plan::millis(std::time::SystemTime::now());
        Ok(RuntimeWork { epoch: runtime.epoch().to_owned(), work, unkept, read_at })
    }).await.map_err(|error| error.to_string())?
}

/// Leave the decision about runtime `epoch` for the app an update relaunches
/// into (#766), just before the relaunch. `forced` is Update now. Otherwise
/// `quiet_since` is when a reading before the update found nothing under
/// way: it carries over only if nothing is under way now either. With Update
/// now, `stop` is what the update card listed that the runtime's handover
/// cannot carry (#765): only that stops.
#[tauri::command]
pub async fn local_runtime_plan_update(app: AppHandle, epoch: String, forced: bool, quiet_since: Option<u64>,
    stop: Option<Vec<crate::session::retire::Work>>) -> Result<super::update_plan::Plan, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let quiet_since = quiet_since.filter(|_| !forced).filter(|_| {
            let runtime = app.state::<AppState>().runtime().filter(|runtime| runtime.epoch() == epoch && runtime.attachment().is_ok());
            let work = runtime.map(|runtime| super::replace::cut_short(&app, &runtime));
            if let Some(Err(error)) = &work { log::warn!("read what the local runtime is running before the update: {error:#}"); }
            matches!(work, Some(Ok((work, _))) if work.is_empty())
        });
        let clock = std::time::SystemTime::now();
        let stop = if forced { stop.unwrap_or_default() } else { Vec::new() };
        let plan = super::update_plan::Plan { epoch, forced, quiet_since, made_at: super::update_plan::millis(clock), made_by: std::process::id(), stop };
        let home = crate::store::root().map_err(|error| format!("{error:#}"))?;
        super::update_plan::save(&home, &plan).map_err(|error| format!("{error:#}"))?;
        log::info!("the local runtime {} is replaced after the update {}", plan.epoch,
            if plan.forced { "at once, as chosen" } else if plan.quiet_since.is_some() { "as the app attaches, if nothing has started" } else { "once nothing it runs would be cut short" });
        Ok(plan)
    }).await.map_err(|error| error.to_string())?
}

/// An update was just installed over this app: hand runtime `epoch` over to
/// the runtime it brought now, before the relaunch, so the relaunched app
/// finds its own runtime running and updates nothing. Never fails the
/// update: whatever is not done here the relaunched app does, as before.
/// True when the updated runtime answers.
#[tauri::command]
pub async fn local_runtime_hand_over_installed(app: AppHandle, epoch: String, stop: Option<Vec<crate::session::retire::Work>>) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let Some(runtime) = state.runtime().filter(|runtime| runtime.epoch() == epoch && runtime.attachment().is_ok()) else { return false };
        // Not while a restart or a replacement of it is under way.
        let Ok(_one) = RESTART.try_lock() else { return false };
        match super::replace::hand_over_installed(&app, &runtime, &stop.unwrap_or_default()) {
            Ok(true) => { log::info!("handed the local runtime over to the installed update's before relaunching into it"); true }
            Ok(false) => false,
            Err(error) => { log::info!("the local runtime was not handed over to the installed update's before the relaunch; the relaunched app sees to it: {error:#}"); false }
        }
    }).await.unwrap_or(false)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSettings { quit_behavior: Option<QuitBehavior> }

#[tauri::command]
pub fn local_runtime_settings() -> RuntimeSettings {
    RuntimeSettings { quit_behavior: settings::load().quit_behavior }
}

#[tauri::command]
pub fn set_local_runtime_quit_behavior(quit_behavior: QuitBehavior) -> Result<RuntimeSettings, String> {
    let mut settings = settings::load();
    settings.quit_behavior = Some(quit_behavior);
    settings::save(&settings).map_err(|error| format!("{error:#}"))?;
    Ok(RuntimeSettings { quit_behavior: settings.quit_behavior })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_runtime::client::{ConnectionDropped, Refused, Unresponsive};

    /// PRO-489 M2: a connected window the runtime did not take for its window
    /// is told why; any other state is left as it is.
    #[test]
    fn a_connected_window_says_it_is_unproven() {
        let connected = ConnectionState::Connected { epoch: "e".into(), generation: 1, view: 0, outdated: None, unproven: None };
        let locked = || Some(super::super::supervisor::UnprovenWindow { why: "locked".into(), pinned: true, restart: None });
        let shown = unproven(connected, locked());
        assert!(matches!(&shown, ConnectionState::Connected { unproven: Some(why), .. } if why.why == "locked"), "{shown:?}");
        let value = serde_json::to_value(&shown).unwrap();
        assert_eq!(value["unproven"], serde_json::json!({"why": "locked", "pinned": true}));
        let unavailable = ConnectionState::Unavailable { message: "m".into(), start_failed: None };
        assert_eq!(unproven(unavailable, locked()), ConnectionState::Unavailable { message: "m".into(), start_failed: None });
        let plain = unproven(ConnectionState::Connected { epoch: "e".into(), generation: 1, view: 0, outdated: None, unproven: None }, None);
        assert!(serde_json::to_value(&plain).unwrap().get("unproven").is_none(), "said only when it holds");
    }

    fn timed_out() -> anyhow::Error {
        Unresponsive { command: "runtime.liveness".into(), waited: Duration::from_secs(15) }.into()
    }

    fn refused(code: &str) -> anyhow::Error {
        Refused { code: code.into(), message: "refused".into() }.into()
    }

    fn dropped_err() -> anyhow::Error {
        ConnectionDropped { command: "runtime.liveness".into(), detail: "Broken pipe (os error 32)".into() }.into()
    }

    #[test]
    fn a_runtime_is_flagged_after_failed_probes_in_a_row_and_each_runtime_is_judged_alone() {
        let health = Health::default();
        assert_eq!(health.probed("first", Err(timed_out())), (false, false), "one slow answer is a busy runtime");
        assert!(health.unresponsive().is_none());
        assert_eq!(health.probed("first", Ok(())), (false, false));
        assert_eq!(health.probed("first", Err(timed_out())), (false, false), "an answer in between starts the count again");
        assert_eq!(health.probed("first", Err(refused("busy"))), (true, false), "the second failure in a row is news");
        assert!(health.unresponsive().is_some_and(|message| message.contains("busy")));
        assert_eq!(health.probed("first", Err(timed_out())), (false, true), "third unanswered probe triggers stale disconnect");
        // Its replacement starts clean, and windows still showing the old
        // finding hear that it no longer holds.
        assert_eq!(health.probed("second", Err(timed_out())), (true, false));
        assert!(health.unresponsive().is_none());
        assert_eq!(health.probed("second", Ok(())), (false, false));
        assert_eq!(health.probed("second", Err(timed_out())), (false, false));
        assert_eq!(health.probed("second", Err(timed_out())), (true, false));
        assert_eq!(health.probed("second", Ok(())), (true, false), "answering again is news");
        assert!(health.unresponsive().is_none());
    }

    #[test]
    fn an_attach_the_runtime_never_answered_or_turned_away_offers_a_restart() {
        let health = Health::default();
        health.attach_failed(&timed_out());
        assert!(health.unresponsive().is_some());
        // Flipping from timeout to dropped connection (e.g. EMFILE Broken pipe / EOF)
        // must keep the runtime flagged unresponsive instead of clearing it.
        health.attach_failed(&dropped_err());
        assert!(health.unresponsive().is_some_and(|m| m.contains("Broken pipe")));
        // Every request place held by stuck work: reconnecting meets the same refusal.
        health.attach_failed(&refused("busy").context("attach to the local runtime"));
        assert!(health.unresponsive().is_some());
        health.attach_failed(&refused("runtime_incompatible"));
        assert!(health.unresponsive().is_none(), "an answer that refuses for a reason is not a wedge");
        // A single dropped attach stays quiet (clean shutdown mid-request), while
        // repeated drops against a live socket flag it unresponsive.
        health.attach_failed(&dropped_err());
        assert!(health.unresponsive().is_none(), "single transient drop should not flash unresponsive");
        health.attach_failed(&dropped_err());
        assert!(health.unresponsive().is_some(), "consecutive drops flag unresponsive");
        health.attach_failed(&anyhow::anyhow!("local runtime exited before attachment"));
        assert!(health.unresponsive().is_none());
    }

    #[test]
    fn a_runtime_found_not_responding_is_said_so_in_place_of_connected_or_reconnecting() {
        let connected = || ConnectionState::Connected { epoch: "wedged".into(), generation: 1, view: 0, outdated: None, unproven: None };
        let connecting = || ConnectionState::Connecting { terminal: false, attempt: 3, retry_in_ms: 500, down_ms: 20_000,
            message: "Could not reconnect to the background runtime".into() };
        let finding = || Some("The TerminalX runtime did not answer runtime.liveness within 15 seconds.".to_string());
        assert_eq!(judged(connected(), None, Some("wedged"), true), connected());
        assert_eq!(judged(connected(), finding(), Some("wedged"), false),
            ConnectionState::Unresponsive { message: finding().unwrap(), epoch: Some("wedged".into()), keeps: false });
        // Its attachment closed, and attaching again goes unanswered.
        assert_eq!(judged(connecting(), finding(), Some("wedged"), false),
            ConnectionState::Unresponsive { message: finding().unwrap(), epoch: Some("wedged".into()), keeps: false });
        assert!(matches!(judged(connecting(), finding(), None, true), ConnectionState::Unresponsive { epoch: None, keeps: false, .. }),
            "a runtime that never let this desktop attach cannot be handed over");
        // #765: one that can be handed over is restarted keeping what it runs.
        assert_eq!(judged(connected(), finding(), Some("wedged"), true),
            ConnectionState::Unresponsive { message: finding().unwrap(), epoch: Some("wedged".into()), keeps: true });
        // Quitting, or another desktop holding the runtime: no restart is offered.
        let stopping = || ConnectionState::Unavailable { message: "TerminalX is stopping its background runtime.".into(), start_failed: None };
        assert_eq!(judged(stopping(), finding(), Some("wedged"), true), stopping());
    }

    /// #765: a window asks for a restart that keeps what the runtime runs
    /// unless it says otherwise, and is told what could not be kept.
    #[test]
    fn a_restart_keeps_what_the_runtime_runs_unless_asked_to_stop_it() {
        assert_eq!(Restart::default(), Restart::Keeping);
        let asked: Restart = serde_json::from_value(serde_json::json!("stoppingUnkept")).unwrap();
        assert_eq!(asked, Restart::StoppingUnkept);
        let all: Restart = serde_json::from_value(serde_json::json!("stoppingAll")).unwrap();
        assert_eq!(all, Restart::StoppingAll);
        let gemini = crate::session::retire::Work { kind: crate::session::retire::WorkKind::Turn, session_id: Some("s1".into()), tab_id: Some("t1".into()),
            harness: Some("gemini".into()), title: None, pane: None };
        let refused = RestartRefused { message: "kept but these".into(), unkept: vec!["Gemini in \u{201c}Web\u{201d}".into()], stop: vec![gemini] };
        assert_eq!(serde_json::to_value(&refused).unwrap(), serde_json::json!({ "message": "kept but these", "unkept": ["Gemini in \u{201c}Web\u{201d}"],
            "stop": [{ "kind": "turn", "sessionId": "s1", "tabId": "t1", "harness": "gemini" }] }), "what is sent back to stop only it");
    }

    #[test]
    fn a_restart_reaches_only_the_runtime_its_window_found_not_responding() {
        assert!(restart_reaches(Some("wedged"), Some("wedged"), true));
        assert!(restart_reaches(None, None, true), "a runtime that never let this desktop attach");
        assert!(!restart_reaches(Some("wedged"), Some("replacement"), true), "a late click must not stop the replacement");
        assert!(!restart_reaches(None, Some("replacement"), true), "a window that found none attached cannot name this one");
        // A second window's click after the first restarted it, while the
        // fresh runtime is still being attached in place of the old one.
        assert!(!restart_reaches(Some("wedged"), Some("wedged"), false), "a restart already under way, or a runtime that recovered");
    }
}
