//! Local, explicitly configured setup hooks. Only the project store is trusted.
//! A bounded worker queue runs at most two scripts per runtime. Session creation
//! records an attempt, then proceeds independently of its launch or result.

use std::{collections::HashMap, path::Path, sync::{Arc, OnceLock, atomic::{AtomicBool, Ordering}, mpsc}, time::Duration};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use crate::{archive_script::{self, Runner, ScriptRun}, session::SessionManager, store};
use crate::store::index::SessionEntry;

/// Emitted only for a newly created workspace, never for an adopted checkout.
pub(crate) const CREATED_EVENT: &str = "workspace_created";

const EVENT: &str = "workspace_setup_changed";
/// What follows the session in a setup attempt's pane id.
const SETUP_PANE: &str = "workspace-setup-";
const TIMEOUT: Duration = Duration::from_secs(30 * 60);
const MAX_CONCURRENT: usize = 2;
static RUN_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
static ACTIVE_INDEX_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    #[serde(default)]
    privacy: Option<crate::data_privacy::Ticket>,
    pub session_id: String,
    pub pane_id: String,
    pub command: String,
    pub status: Status,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
    #[serde(default, skip_serializing)]
    log: String,
    #[serde(default)]
    pub has_pane: bool,
    // Old PRO-240 snapshots could contain an untrusted repository-file command.
    // Never resume one of those, even if its status was pending.
    #[serde(default)]
    local_script: bool,
    /// What waits in a workspace on another repository's code until a person
    /// starts its setup ([`crate::outside_code`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits: Option<Waits>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Waits {
    /// Whose code it is: `owner/name`.
    pub from: String,
    /// The project's ignored files which are copied then, the first of them.
    pub files: Vec<String>,
    pub more_files: usize,
    /// The names of the "Run after setup" actions which start then.
    pub actions: Vec<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Status { Pending, Running, Stopping, Stopped, Succeeded, Failed }
impl Status {
    fn active(self) -> bool { matches!(self, Self::Pending | Self::Running | Self::Stopping) }
}

struct Job { privacy: crate::data_privacy::Ticket, manager: SessionManager, session: String, pane: String, cancel: Arc<AtomicBool>, timeout: Duration }
#[derive(Clone)]
struct Control { pane: String, cancel: Arc<AtomicBool> }
fn controls() -> &'static parking_lot::Mutex<HashMap<String, Control>> {
    static CONTROLS: OnceLock<parking_lot::Mutex<HashMap<String, Control>>> = OnceLock::new();
    CONTROLS.get_or_init(Default::default)
}
fn workers() -> &'static mpsc::Sender<Job> {
    static QUEUE: OnceLock<mpsc::Sender<Job>> = OnceLock::new();
    QUEUE.get_or_init(|| {
        let (send, receive) = mpsc::channel::<Job>();
        let receive = Arc::new(parking_lot::Mutex::new(receive));
        for _ in 0..MAX_CONCURRENT {
            let receive = receive.clone();
            std::thread::spawn(move || loop {
                let job = { receive.lock().recv() };
                let Ok(job) = job else { break };
                execute(job);
            });
        }
        send
    })
}

fn path(session: &str) -> Result<std::path::PathBuf> {
    Ok(store::sessions_dir()?.join(session).join("workspace-setup.json"))
}
fn active_index_path() -> Result<std::path::PathBuf> {
    Ok(store::root()?.join("run").join("active-workspace-setups.json"))
}
fn read(session: &str) -> Result<Option<Setup>> { store::read_json(&path(session)?) }

/// Keep `run/active-workspace-setups.json` in sync once it has been seeded by
/// a boot recovery scan, so cold boot checks only active setups instead of
/// probing every session directory. Leaving the index absent until the first
/// recovery ensures upgrades from older builds still perform one full scan.
fn track_active_index(session_id: &str, active: bool) {
    let _guard = ACTIVE_INDEX_LOCK.lock();
    let Ok(index_path) = active_index_path() else { return };
    if !index_path.exists() {
        return;
    }
    let Ok(Some(mut ids)) = store::read_json::<std::collections::BTreeSet<String>>(&index_path) else {
        let _ = std::fs::remove_file(&index_path);
        return;
    };
    let changed = if active {
        ids.insert(session_id.to_owned())
    } else {
        ids.remove(session_id)
    };
    if changed {
        if let Err(error) = store::write_json(&index_path, &ids) {
            log::warn!("Update active workspace setups index: {error:#}");
        }
    }
}

#[cfg(test)]
thread_local! {
    /// Lets a test stand in for a status file that cannot be written once the
    /// session's index entry exists (its folder is named by the new id).
    pub(crate) static SAVE_FAILS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn save(setup: &Setup) -> Result<()> {
    #[cfg(test)]
    if SAVE_FAILS.with(|fails| fails.get()) { anyhow::bail!("setup status could not be written"); }
    let mut value = serde_json::to_value(setup)?;
    value["log"] = json!(setup.log);
    store::session_dir(&setup.session_id)?;
    store::write_json(&path(&setup.session_id)?, &value)?;
    track_active_index(&setup.session_id, setup.status.active());
    Ok(())
}
fn publish(manager: &SessionManager, setup: &Setup) -> Result<()> {
    save(setup)?;
    manager.sink().emit(EVENT, setup);
    Ok(())
}
fn script(entry: &SessionEntry) -> Result<Option<String>> {
    let command = store::configuration::setup_script(Path::new(&entry.project_path))?;
    Ok((!command.trim().is_empty()).then_some(command))
}
fn attempt(entry: &SessionEntry, command: String) -> Setup {
    Setup { privacy: Some(crate::github_process::ticket()), session_id: entry.id.clone(), pane_id: format!("{}:{SETUP_PANE}{}", entry.id, uuid::Uuid::now_v7()),
        command, status: Status::Pending, exit_code: None, error: None, log: String::new(), has_pane: false, local_script: true, waits: None }
}

/// Most files named in [`Waits`].
const WAITING_FILES: usize = 20;

/// The setup of a workspace on another repository's code, before a person has
/// started it. Stopped, for a window or a phone that knows nothing of it: it
/// shows the sentence, and its Rerun starts the setup.
fn waiting(entry: &SessionEntry) -> Setup {
    let from = crate::outside_code::from(entry).unwrap_or(crate::outside_code::SOMEBODY_ELSE);
    let project = Path::new(&entry.project_path);
    let files: Vec<String> = crate::worktree_files::preview(project, None, None).map(|preview| {
        preview.patterns.into_iter().flat_map(|pattern| {
            let more = pattern.omitted;
            pattern.matches.into_iter().chain((more > 0).then(|| format!("{more} more for {}", pattern.pattern)))
        }).collect::<std::collections::BTreeSet<_>>().into_iter().collect()
    }).unwrap_or_default();
    let mut setup = attempt(entry, script(entry).ok().flatten().unwrap_or_default());
    setup.status = Status::Stopped;
    setup.error = Some(format!("This is code from {from}. Setup has not run, Git hooks and the project's Claude and Codex settings are off here, and no private files were copied. Run setup when you have looked at the code."));
    setup.waits = Some(Waits {
        from: from.into(), more_files: files.len().saturating_sub(WAITING_FILES), files: files.into_iter().take(WAITING_FILES).collect(),
        actions: crate::action_runner::names_after_setup(&entry.project_path),
    });
    setup
}

/// Called only after a new worktree (including its configured file copies) and
/// index entry exist. The caller logs persistence failure without failing creation.
pub fn prepare(entry: &SessionEntry) -> Result<()> {
    if entry.worktree_name.is_none() { return Ok(()) }
    if crate::outside_code::held(entry) { return save(&waiting(entry)) }
    match script(entry) {
        Ok(Some(command)) => save(&attempt(entry, command))?,
        Ok(None) => {}
        // Refused (an untrusted repository file) or unreadable: record a pending
        // attempt anyway, so the start that follows creation reads the script
        // again and publishes the refusal as a failed setup the person sees.
        Err(error) => {
            log::warn!("Workspace setup for {} cannot run: {error:#}", entry.id);
            save(&attempt(entry, String::new()))?;
        }
    }
    Ok(())
}

pub fn start(manager: &SessionManager, session: &str, rerun: bool) -> Result<Option<Setup>> {
    schedule(manager, session, rerun, TIMEOUT)
}
fn schedule(manager: &SessionManager, session: &str, rerun: bool, timeout: Duration) -> Result<Option<Setup>> {
    let _admission = crate::issue_pipeline::admission::lock();
    manager.accepting_work()?;
    crate::issue_pipeline::admission::open(session, None)?;
    let entry = store::index::get(session)?;
    let _run = RUN_LOCK.lock();
    let previous = read(session)?;
    if controls().lock().contains_key(session) { bail!("Setup is already queued or running"); }
    // Another repository's code: only a person starts it.
    let held = crate::outside_code::held(&entry);
    if held && !rerun { return Ok(previous) }
    if !rerun && !previous.as_ref().is_some_and(|setup| setup.local_script && setup.status == Status::Pending) {
        return Ok(previous);
    }
    if entry.worktree_removed || entry.worktree_name.is_none() || entry.cwd == entry.project_path {
        bail!("The setup workspace is no longer available");
    }
    // Read local settings again. Neither an old snapshot nor a git pull can
    // choose code to run, including after an owner restart or on explicit Rerun.
    let command = match script(&entry)? {
        Some(command) => command,
        // Its hooks, files and actions wait all the same.
        None if held => String::new(),
        None => bail!("Save a setup script in this repository's Scripts settings first"),
    };
    if let Some(previous) = &previous {
        if manager.terminals().is_running(&previous.pane_id) { bail!("Stop the previous setup before rerunning it"); }
        if !previous.pane_id.is_empty() { manager.terminals().kill(&previous.pane_id); }
    }
    let privacy = if rerun { crate::github_process::ticket() }
        else { previous.as_ref().and_then(|setup| setup.privacy.clone()).unwrap_or_else(crate::data_privacy::Ticket::denied) };
    let mut setup = attempt(&entry, command);
    setup.privacy = Some(privacy.clone());
    publish(manager, &setup)?;
    let cancel = Arc::new(AtomicBool::new(false));
    controls().lock().insert(session.into(), Control { pane: setup.pane_id.clone(), cancel: cancel.clone() });
    if workers().send(Job { privacy, manager: manager.clone(), session: session.into(), pane: setup.pane_id.clone(), cancel, timeout }).is_err() {
        controls().lock().remove(session);
        setup.status = Status::Failed;
        setup.error = Some("The setup worker is unavailable".into());
        publish(manager, &setup)?;
        bail!("The setup worker is unavailable");
    }
    Ok(Some(setup))
}

fn execute(job: Job) {
    let privacy = job.privacy.clone();
    crate::github_process::with_ticket(privacy, || execute_admitted(job));
}

fn execute_admitted(job: Job) {
    let result = (|| -> Result<Option<archive_script::ScriptResult>> {
        let runner = Runner { terminals: job.manager.terminals(), sink: job.manager.sink(), unattended: false };
        // Before the locks below: copying the project's files can take a while.
        let entry = store::index::get(&job.session)?;
        if crate::outside_code::held(&entry) && !job.cancel.load(Ordering::Acquire) {
            crate::outside_code::release(&job.manager, &entry)?;
        }
        let run = {
            // Serialize stop/removal with launch, then release admission for
            // the entire script duration so agents can work alongside setup.
            let _admission = crate::issue_pipeline::admission::lock();
            let _run = RUN_LOCK.lock();
            job.manager.accepting_work()?;
            crate::issue_pipeline::admission::open(&job.session, None)?;
            let entry = store::index::get(&job.session)?;
            let Some(mut setup) = read(&job.session)? else { return Ok(None) };
            if setup.pane_id != job.pane || setup.status != Status::Pending || job.cancel.load(Ordering::Acquire) { return Ok(None) }
            if entry.worktree_removed || entry.worktree_name.is_none() { bail!("The setup workspace is no longer available"); }
            // A queued run is invalidated when the person changes/clears its script.
            let saved = script(&entry)?;
            if saved.is_none() && setup.command.is_empty() {
                return Ok(Some(archive_script::ScriptResult { code: Some(0), timed_out: false, stopped: false, log: String::new() }));
            }
            if saved.as_deref() != Some(setup.command.as_str()) { bail!("The saved setup script changed while queued. Rerun to use the current script."); }
            let env = archive_script::environment(Path::new(&entry.project_path), Path::new(&entry.cwd), Some(&entry));
            // Record the claim before executing; failure/restart never repeats it.
            setup.status = Status::Running;
            publish(&job.manager, &setup)?;
            let run = ScriptRun::spawn(runner, &job.pane, Path::new(&entry.cwd), &setup.command, &env, &|| {})?;
            setup.has_pane = true;
            publish(&job.manager, &setup)?;
            run
        };
        run.wait(job.timeout, &job.cancel).map(Some)
    })();
    let succeeded = settle(&job, result);
    // Outside RUN_LOCK: a run takes the admission lock, which `schedule`
    // takes before RUN_LOCK.
    if succeeded { crate::action_runner::after_setup(&job.manager, &job.session); }
}

/// Record the attempt's result. True only when this attempt's script exited 0.
fn settle(job: &Job, result: Result<Option<archive_script::ScriptResult>>) -> bool {
    let _run = RUN_LOCK.lock();
    {
        let mut active = controls().lock();
        if active.get(&job.session).is_some_and(|control| control.pane == job.pane) { active.remove(&job.session); }
    }
    if store::index::get(&job.session).is_err() { return false }
    let mut succeeded = false;
    let settled = (|| -> Result<()> {
        let Some(mut setup) = read(&job.session)? else { return Ok(()) };
        if setup.pane_id != job.pane || !setup.status.active() { return Ok(()) }
        setup.has_pane = job.manager.terminals().shell(&job.pane).is_some();
        setup.log = archive_script::output_tail(job.manager.terminals(), &job.pane);
        match result {
            Ok(Some(result)) => {
                setup.exit_code = result.code;
                setup.log = result.log;
                setup.status = if result.stopped { Status::Stopped } else if result.code == Some(0) { Status::Succeeded } else { Status::Failed };
                if result.timed_out { setup.error = Some("Setup timed out after 30 minutes. Rerun to try again.".into()); }
            }
            Ok(None) => { setup.status = Status::Stopped; }
            Err(error) => { setup.status = Status::Failed; setup.error = Some(format!("{error:#}")); }
        }
        publish(&job.manager, &setup)?;
        succeeded = setup.status == Status::Succeeded;
        Ok(())
    })();
    if let Err(error) = settled { log::warn!("Save workspace setup result: {error:#}"); }
    succeeded
}

pub fn stop(manager: &SessionManager, session: &str, pane: &str) -> Result<Option<Setup>> {
    let _run = RUN_LOCK.lock();
    store::index::get(session)?;
    let Some(mut setup) = read(session)? else { return Ok(None) };
    if setup.pane_id != pane { bail!("Setup has been rerun. Stop the current attempt instead."); }
    if !setup.status.active() { return Ok(Some(setup)) }
    let control = controls().lock().get(session).cloned().context("Setup was interrupted. Reopen the workspace to see its result.")?;
    if control.pane != pane { bail!("Setup has been rerun. Stop the current attempt instead."); }
    control.cancel.store(true, Ordering::Release);
    setup.status = if setup.status == Status::Pending { Status::Stopped } else { Status::Stopping };
    if setup.status == Status::Stopped { controls().lock().remove(session); }
    publish(manager, &setup)?;
    Ok(Some(setup))
}

pub fn list(manager: &SessionManager) -> Result<Vec<Setup>> {
    let _run = RUN_LOCK.lock();
    let mut setups = Vec::new();
    for entry in store::index::stored()?.iter() {
        if let Some(mut setup) = read(&entry.id)? {
            setup.has_pane = manager.terminals().shell(&setup.pane_id).is_some();
            setups.push(setup);
        }
    }
    Ok(setups)
}

/// One session's setup attempt, as [`list`] reports each: none when the
/// workspace never had one (a project's own folder, or no script saved).
pub fn current(manager: &SessionManager, session: &str) -> Result<Option<Setup>> {
    let _run = RUN_LOCK.lock();
    store::index::get(session)?;
    let Some(mut setup) = read(session)? else { return Ok(None) };
    setup.has_pane = manager.terminals().shell(&setup.pane_id).is_some();
    Ok(Some(setup))
}

/// The session a setup attempt's pane belongs to: its id is
/// `<session>:workspace-setup-<attempt>` ([`attempt`]).
pub fn pane_session(pane: &str) -> Option<&str> {
    let (session, rest) = pane.split_once(':')?;
    (!session.is_empty() && rest.strip_prefix(SETUP_PANE).is_some_and(|attempt| !attempt.is_empty())).then_some(session)
}

/// The project's setup script as this runtime would run it now; none when
/// none is saved (or it cannot be read).
pub fn saved_script(project_path: &str) -> Option<String> {
    store::configuration::setup_script(Path::new(project_path)).ok().filter(|command| !command.trim().is_empty())
}

pub fn log(manager: &SessionManager, session: &str, pane: &str) -> Result<String> {
    let _run = RUN_LOCK.lock();
    store::index::get(session)?;
    let setup = read(session)?.context("This workspace has no setup run")?;
    if setup.pane_id != pane { bail!("Setup has been rerun. Open the current log and try again."); }
    let output = if manager.terminals().shell(pane).is_some() { archive_script::output_tail(manager.terminals(), pane) } else { setup.log };
    Ok(format!("$ {}\n{}{}", setup.command, output, setup.error.map(|error| format!("\n{error}")).unwrap_or_default()))
}

pub fn follow_creations(manager: &SessionManager) {
    let owner = manager.clone();
    manager.sink().listen(CREATED_EVENT, Box::new(move |payload| {
        let Ok(entry) = serde_json::from_str::<SessionEntry>(payload) else { return };
        if entry.worktree_name.is_none() { return }
        let owner = owner.clone();
        // The event may be emitted under a caller's admission lock. This short
        // dispatch only queues work; the two workers own all script execution.
        std::thread::spawn(crate::github_process::queued(move || {
            start_pending(&owner, &entry.id);
            // No setup script, so no attempt was recorded: the workspace is
            // ready now, and its Run after setup actions start (PRO-363).
            if matches!(read(&entry.id), Ok(None)) { crate::action_runner::after_setup(&owner, &entry.id); }
        }));
    }));
}

/// Called after terminals are restored/adopted, before serving new requests.
/// An interrupted run is stopped, never relaunched from its saved command.
pub fn recover(manager: &SessionManager) {
    let result = (|| -> Result<()> {
        let sessions = store::index::stored()?;
        let index_path = active_index_path()?;
        let tracked = {
            let _guard = ACTIVE_INDEX_LOCK.lock();
            if index_path.exists() {
                store::read_json::<std::collections::BTreeSet<String>>(&index_path).ok().flatten()
            } else {
                None
            }
        };
        let mut remaining_active = std::collections::BTreeSet::new();
        let mut recover_entry = |entry: &SessionEntry| -> Result<()> {
            let Some(mut setup) = read(&entry.id)? else { return Ok(()) };
            // Asked for, and the app went before anything was let go: it waits again.
            if setup.status == Status::Pending && crate::outside_code::held(entry) {
                publish(manager, &waiting(entry))?;
                return Ok(());
            }
            if setup.status == Status::Pending && setup.local_script {
                start_pending(manager, &entry.id);
                if read(&entry.id)?.is_some_and(|current| current.status.active()) {
                    remaining_active.insert(entry.id.clone());
                }
                return Ok(());
            }
            if setup.status.active() {
                manager.terminals().stop_keep_output(&setup.pane_id, Duration::from_secs(5));
                setup.log = archive_script::output_tail(manager.terminals(), &setup.pane_id);
                setup.status = Status::Failed;
                setup.error = Some("Setup was interrupted. Rerun to use the current local Scripts setting.".into());
                setup.has_pane = manager.terminals().shell(&setup.pane_id).is_some();
                publish(manager, &setup)?;
            }
            Ok(())
        };
        let had_tracked = tracked.is_some();
        let had_non_empty = tracked.as_ref().is_some_and(|ids| !ids.is_empty());
        match tracked {
            Some(ids) => {
                for id in ids {
                    if let Some(entry) = sessions.by_id(&id) {
                        recover_entry(entry)?;
                    }
                }
            }
            None => {
                for entry in sessions.iter() {
                    recover_entry(entry)?;
                }
            }
        }
        // Only write the active-setups index when initializing it on first boot
        // or after draining tracked active entries; clean boots perform 0 writes.
        if !had_tracked || had_non_empty {
            let _guard = ACTIVE_INDEX_LOCK.lock();
            if let Some(parent) = index_path.parent() {
                let _ = store::ensure_dir(parent.to_path_buf());
            }
            let mut merged = remaining_active;
            if had_tracked {
                if let Ok(Some(existing)) = store::read_json::<std::collections::BTreeSet<String>>(&index_path) {
                    for id in existing {
                        if read(&id).ok().flatten().is_some_and(|current| current.status.active()) {
                            merged.insert(id);
                        }
                    }
                }
            }
            let _ = store::write_json(&index_path, &merged);
        }
        Ok(())
    })();
    if let Err(error) = result { log::warn!("Recover workspace setup: {error:#}"); }
}

fn start_pending(manager: &SessionManager, session: &str) {
    if let Err(error) = start(manager, session, false) {
        log::warn!("Start workspace setup: {error:#}");
        let _run = RUN_LOCK.lock();
        if store::index::get(session).is_err() { return }
        if let Ok(Some(mut setup)) = read(session) {
            if setup.status == Status::Pending && !controls().lock().contains_key(session) {
                setup.status = Status::Failed;
                setup.error = Some(format!("{error:#}"));
                if let Err(error) = publish(manager, &setup) { log::warn!("Save setup launch failure: {error:#}"); }
            }
        }
    }
}

#[cfg(test)]
#[path = "workspace_setup_tests.rs"]
mod tests;
