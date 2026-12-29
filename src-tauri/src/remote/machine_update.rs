//! `machine/3` (PRO-354, docs/MACHINES.md "Versions and updates"): what
//! version a machine runs, what it could update to, and updating it from the
//! desktop that operates it.
//!
//! - `machine.updateStatus` and `machine.update` answer [`Status`]
//!   (`MachineUpdateStatus` in src/types/machines.ts); every change goes out
//!   as `machine.updateChanged` to `machine/3` connections (`server.rs`).
//! - A headless runtime the installer put in `~/.terminalx/versions`
//!   (`installer`) updates itself in a detached helper,
//!   `terminalx-serve update --apply <version> --status <file>`
//!   (`serve_cli::update`): the runtime execs in place during the handover,
//!   so its own threads cannot see the update through.
//! - A runtime the desktop app started (`app`) asks its window to run the
//!   app's updater: [`REQUESTED_EVENT`] on its event stream, answered by the
//!   window's reports ([`report`], the control call
//!   `runtime.machineUpdate.report`).
//! - Anything else (`unmanaged`) is updated the way it was installed.
//!
//! Both the helper and the window's reports write one record,
//! `<data>/run/machine-update.json` (owner only), which every runtime of the
//! data directory reads: the one that asked, and the one that took over.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// PID of the currently running authorized `terminalx-serve update` helper
/// spawned by this runtime (0 when idle), so `control::refuse_runtime_lifecycle`
/// permits only this exact helper to execute handover while still refusing all
/// other runtime descendants.
static ACTIVE_HELPER_PID: AtomicI32 = AtomicI32::new(0);

#[cfg(unix)]
pub(crate) fn is_active_helper(pid: i32) -> bool {
    pid > 0 && ACTIVE_HELPER_PID.load(Ordering::Acquire) == pid
}

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::machine::MachineAccess;
use super::protocol::RpcError;
use crate::sink::EventSink;

/// The record's name in the data directory's `run/`.
pub const STATUS_FILE: &str = "machine-update.json";

/// Emitted on the runtime's event stream when another computer asks the
/// window on this machine to update the app: `{ version }`.
pub const REQUESTED_EVENT: &str = "machine_update_requested";

/// The notification to `machine/3` connections: `{ status }`.
pub const CHANGED: &str = "machine.updateChanged";

/// A release check is reused this long unless `refresh` asks for one now.
pub const CHECK_EVERY: Duration = Duration::from_secs(10 * 60);

/// A helper phase written before the helper started says nothing of a
/// helper; after this long without one, the helper never ran.
const HELPER_START_GRACE_MS: i64 = 60_000;

/// An app update that has not reported anything for this long is not going
/// on: the window was closed, or the app did not come back.
const APP_PATIENCE_MS: i64 = 30 * 60_000;

/// How often a server that keeps itself up to date looks for a newer version
/// and for a moment to take it, and how long after its start first.
const LOOK_EVERY: Duration = Duration::from_secs(60 * 60);
const FIRST_LOOK: Duration = Duration::from_secs(10 * 60);

/// A version that failed for a reason that may pass (a download, a full
/// disk) is tried again after this. One that did not come up never is.
const TRY_AGAIN_MS: i64 = 24 * 60 * 60_000;

/// Whether a server updates itself (`machines.keepUpToDate`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Auto {
    On,
    Off,
    NeverAsked,
}

/// Why a newer version is not installed yet, as a reason and not as words.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Waits {
    /// Something goes on that would be cut short, or that it waits for.
    Work,
    /// The last try failed (`progress`).
    Failed,
    /// It does not update itself.
    Off,
    /// The last look for a newer version found nobody to ask.
    Unreachable,
    /// Not installed by the installer: it is updated the way it came.
    Foreign,
}

/// What one round of [`MachineUpdates::keep_up`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Kept {
    /// It is not to update itself, or there is nothing newer.
    Nothing,
    /// There is a newer version, and a reason not to take it now.
    Waits(Waits),
    Started(String),
}

/// How a machine updates (`MachineUpdateMethod`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Method {
    Installer,
    App,
    Unmanaged,
}

/// Work a handover cannot carry (`MachineUpdateBlocker`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Blocker {
    pub id: String,
    pub kind: String,
    pub title: String,
}

impl Blocker {
    /// One entry of `runtime.handover.plan`'s `unadoptable`. Its `id` names
    /// it in `machine.update`'s `stop`; the helper names the same work the
    /// same way when it hands over.
    pub fn of(work: &Value) -> Self {
        let text = |name: &str| work[name].as_str().filter(|value| !value.is_empty());
        let kind = text("kind").unwrap_or("work").to_string();
        let id = match (text("sessionId"), text("tabId"), text("pane")) {
            (Some(session), Some(tab), _) => format!("tab:{session}/{tab}"),
            (_, _, Some(pane)) => format!("pane:{pane}"),
            _ => format!("{kind}:{}", text("title").unwrap_or_default()),
        };
        let title = text("title").map(str::to_string).unwrap_or_else(|| match (text("harness"), text("tabId")) {
            (Some(harness), Some(tab)) => format!("{harness} in tab {tab}"),
            _ => kind.clone(),
        });
        Self { id, kind, title }
    }
}

/// Another paired computer connected now (`MachineUpdateOtherComputer`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OtherComputer {
    pub id: String,
    pub label: String,
}

/// `MachineUpdateProgress`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Progress {
    #[default]
    Idle,
    Downloading { version: String, since: i64 },
    Verifying { version: String, since: i64 },
    Trial { version: String, since: i64 },
    HandingOver { version: String, since: i64 },
    CleaningUp { version: String, since: i64 },
    AppUpdating { version: Option<String>, since: i64, step: Option<String> },
    Updated { from: String, to: String, at: i64 },
    Failed { version: String, at: i64, message: String, running: String, rolled_back: bool },
}

impl Progress {
    /// An update runs now: `machine.update` is `update_busy`.
    pub fn under_way(&self) -> bool {
        self.helper_phase().is_some() || matches!(self, Self::AppUpdating { .. })
    }

    /// The version and start of a phase the helper runs.
    fn helper_phase(&self) -> Option<(&str, i64)> {
        match self {
            Self::Downloading { version, since } | Self::Verifying { version, since } | Self::Trial { version, since } | Self::HandingOver { version, since } | Self::CleaningUp { version, since } => {
                Some((version.as_str(), *since))
            }
            _ => None,
        }
    }
}

/// What `<data>/run/machine-update.json` holds.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    #[serde(default)]
    pub progress: Progress,
    /// The version that ran when the update began.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// The helper running the phase in `progress`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub helper_pid: Option<u32>,
    /// The boot of the machine the update began in ([`crate::startup::boot`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot: Option<String>,
    /// What the app's own updater offers, as the window last said (`app`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_available: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_checked_at: Option<i64>,
}

/// `MachineUpdateStatus`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub method: Method,
    pub current: String,
    pub available: Option<Available>,
    pub checked_at: Option<i64>,
    pub blockers: Vec<Blocker>,
    pub other_computers: Vec<OtherComputer>,
    pub kept: Vec<String>,
    pub progress: Progress,
    pub auto: Auto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waits: Option<Waits>,
    /// What goes on that `available` waits for beside `blockers`, although
    /// an update a person asks for would carry it: named, so that one hanging
    /// question is not a server that waits for no reason.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub at_work: Vec<Blocker>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Available {
    pub version: String,
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The version this process runs.
pub fn own_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Whether `version` is not tried again by itself after what `progress`
/// says: one that did not come up, or that failed less than a day ago.
fn given_up(progress: &Progress, version: &str, now: i64) -> bool {
    matches!(progress, Progress::Failed { version: failed, at, rolled_back, .. } if failed == version && (*rolled_back || now - at < TRY_AGAIN_MS))
}

/// Keep the server this service runs up to date, for as long as it runs:
/// its own definition ([`crate::serve_cli::service::refresh_definition`]),
/// then its version ([`MachineUpdates::keep_up`]).
pub fn start_keeping_up(updates: Arc<MachineUpdates>) {
    let kept = std::thread::Builder::new().name("machine-keep-up".into()).spawn(move || {
        // At once for a server set up by an earlier version. One an update
        // just handed over to is not `current` yet, and does it in its round.
        updates.refresh_definition();
        std::thread::sleep(FIRST_LOOK);
        loop {
            updates.refresh_definition();
            match updates.keep_up() {
                Kept::Nothing => {}
                Kept::Waits(reason) => log::info!("a newer TerminalX waits: {reason:?}"),
                Kept::Started(version) => log::info!("nothing goes on here; updating to {version}"),
            }
            // Not every server asks in the same minute.
            let own = u64::from(std::process::id()) % 600;
            std::thread::sleep(LOOK_EVERY + Duration::from_secs(own));
        }
    });
    if let Err(error) = kept {
        log::warn!("this server does not keep itself up to date: {error}");
    }
}

/// `<data>/run/machine-update.json`.
pub fn status_path(data: &Path) -> PathBuf {
    data.join("run").join(STATUS_FILE)
}

/// The record at `path`; none (idle) when there is none or it cannot be read.
pub fn read_record(path: &Path) -> Record {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            log::warn!("machine update: {} is not readable ({error}); it is read as idle", path.display());
            Record::default()
        }),
        Err(_) => Record::default(),
    }
}

/// Replace the record at `path` in one rename, readable by this user only.
pub fn write_record(path: &Path, record: &Record) -> Result<()> {
    let parent = path.parent().context("the update record has no folder")?;
    std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    let mut staged = tempfile::Builder::new().prefix(".machine-update.").tempfile_in(parent).context("stage the update record")?;
    #[cfg(unix)]
    staged.as_file().set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    std::io::Write::write_all(&mut staged, &serde_json::to_vec_pretty(record)?)?;
    staged.as_file().sync_all()?;
    staged.persist(path).map_err(|error| error.error).with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

/// Whether process `pid` (a helper) exists.
pub fn helper_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
        // SAFETY: signal zero only checks that the process exists.
        let signalled = unsafe { libc::kill(pid, 0) } == 0;
        signalled || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

/// `record` as it stands for a runtime that runs `running` at `now`: a
/// helper that is gone or never started, and an app update that came back
/// or went quiet, are settled. Whether anything changed.
pub fn settle(record: &mut Record, running: &str, now: i64, helper_alive: impl Fn(u32) -> bool) -> bool {
    let settled = match &record.progress {
        Progress::Downloading { .. } | Progress::Verifying { .. } | Progress::Trial { .. } | Progress::HandingOver { .. } | Progress::CleaningUp { .. } => {
            let (version, since) = record.progress.helper_phase().expect("a helper phase");
            // After a reboot its process number may be anybody's.
            let rebooted = matches!((&record.boot, crate::startup::boot::id()), (Some(then), Some(now)) if *then != now);
            let gone = rebooted || match record.helper_pid {
                Some(pid) => !helper_alive(pid),
                None => now - since > HELPER_START_GRACE_MS,
            };
            if !gone {
                return false;
            }
            // It had taken over, or was about to, and the version before it runs
            // now: tried again by itself it would only cut everything once more.
            // When the whole machine went down, it is not the version's fault.
            let gone_back = !rebooted && matches!(record.progress, Progress::HandingOver { .. } | Progress::CleaningUp { .. })
                && matches!((semver::Version::parse(running), semver::Version::parse(version)), (Ok(running), Ok(version)) if running < version);
            if version == running {
                Progress::Updated { from: record.from.clone().unwrap_or_else(|| running.to_string()), to: running.to_string(), at: now }
            } else {
                Progress::Failed {
                    version: version.to_string(),
                    at: now,
                    message: if gone_back {
                        format!("TerminalX {version} stopped right after it had taken over; {running} was started again.")
                    } else if rebooted {
                        format!("This machine restarted during the update to {version}; TerminalX {running} is running.")
                    } else {
                        format!("The update to {version} stopped before it finished; TerminalX {running} is running.")
                    },
                    running: running.to_string(),
                    rolled_back: gone_back,
                }
            }
        }
        Progress::AppUpdating { version, since, .. } => {
            let from = record.from.as_deref();
            // The app came back on another version than it ran: it updated,
            // to whatever its updater installed.
            let came_back = match from {
                Some(from) => from != running,
                None => version.as_deref() == Some(running),
            };
            if came_back {
                Progress::Updated { from: from.unwrap_or_default().to_string(), to: running.to_string(), at: now }
            } else if now - since > APP_PATIENCE_MS {
                Progress::Failed {
                    version: version.clone().unwrap_or_else(|| running.to_string()),
                    at: now,
                    message: "The TerminalX app on this machine did not finish its update.".into(),
                    running: running.to_string(),
                    rolled_back: false,
                }
            } else {
                return false;
            }
        }
        _ => return false,
    };
    record.progress = settled;
    record.helper_pid = None;
    true
}

/// `runtime.machineUpdate.report`: the window's report of the app's own
/// updater run (`MachineAppUpdateReport`, plus `available`, the version the
/// app's updater offers once it has checked). Written to the record every
/// runtime of the data directory reads.
pub fn report(data: &Path, params: &Value) -> Result<Value> {
    let path = status_path(data);
    let mut record = read_record(&path);
    let phase = params["phase"].as_str().context("phase is required")?;
    let text = |name: &str| params[name].as_str().filter(|value| !value.is_empty()).map(str::to_string);
    let now = now_ms();
    let requested = match &record.progress {
        Progress::AppUpdating { version, since, .. } => Some((version.clone(), *since)),
        _ => None,
    };
    if let Some(available) = params.get("available") {
        record.app_available = available.as_str().filter(|value| !value.is_empty()).map(str::to_string);
        record.app_checked_at = Some(now);
    }
    match phase {
        "checking" | "downloading" | "installing" | "restarting" => {
            let (version, since) = requested.unwrap_or((record.app_available.clone(), now));
            // The version the app's updater found is the one it installs,
            // whatever the desktop that asked had in mind.
            let version = text("available").or(version);
            if record.from.is_none() || !matches!(record.progress, Progress::AppUpdating { .. }) {
                record.from = Some(own_version().to_string());
            }
            record.progress = Progress::AppUpdating { version, since, step: Some(text("step").unwrap_or_else(|| phase.to_string())) };
        }
        "upToDate" => {
            record.app_available = None;
            record.app_checked_at = Some(now);
            record.progress = Progress::Idle;
        }
        "failed" => {
            let version = requested.and_then(|(version, _)| version).or_else(|| record.app_available.clone()).unwrap_or_else(|| own_version().to_string());
            record.progress = Progress::Failed {
                version,
                at: now,
                message: text("message").unwrap_or_else(|| "The TerminalX app could not update.".into()),
                running: own_version().to_string(),
                rolled_back: false,
            };
        }
        other => anyhow::bail!("unknown app update phase {other:?}"),
    }
    record.helper_pid = None;
    write_record(&path, &record)?;
    Ok(json!({ "progress": record.progress }))
}

/// Where this runtime lives and how it finds what it reports.
pub struct Environment {
    /// The runtime's data directory (`TERMINALX_HOME`).
    pub data_dir: PathBuf,
    /// `~/.terminalx`, the installer's root, when there is a home.
    pub install_root: Option<PathBuf>,
    /// A desktop app started this runtime (`TERMINALX_LOCAL_DESKTOP`).
    pub has_window: bool,
    /// The binary that runs the helper: this runtime's own.
    pub helper: Option<PathBuf>,
    /// What a handover could not carry now.
    pub blockers: fn() -> Vec<Blocker>,
    /// What goes on now that it would carry: an update nobody asked for
    /// waits for that too.
    pub at_work: fn() -> Vec<Blocker>,
    /// `machines.keepUpToDate`.
    pub auto: fn() -> Option<bool>,
    /// Writes it.
    pub set_auto: fn(bool) -> Result<()>,
    /// The newest signed release newer than the installed one (network).
    pub check: fn(&semver::Version) -> Result<Option<semver::Version>>,
}

impl Environment {
    /// This process's runtime.
    pub fn of_this_runtime(has_window: bool) -> Result<Self> {
        Ok(Self {
            data_dir: crate::store::root().context("the runtime's data directory")?,
            install_root: crate::serve_cli::install_root().ok(),
            has_window,
            helper: std::env::current_exe().ok(),
            blockers: handover_blockers,
            at_work: going_on,
            auto: || crate::store::settings::load().machines.keep_up_to_date,
            set_auto: |on| {
                let mut settings = crate::store::settings::load();
                settings.machines.keep_up_to_date = Some(on);
                crate::store::settings::save(&settings)
            },
            check: crate::serve_cli::update::newer_release,
        })
    }

    fn status_path(&self) -> PathBuf {
        status_path(&self.data_dir)
    }

    /// The version the installer's `current` names, when this is an install.
    fn installed(&self) -> Option<semver::Version> {
        self.install_root.as_deref().and_then(|root| crate::serve_cli::update::installed_version(root).ok())
    }

    /// The installed version when it is newer than the one that runs: put
    /// beside it while work went on that a handover could not carry.
    fn beside(&self) -> Option<semver::Version> {
        #[cfg(unix)]
        {
            let running = semver::Version::parse(own_version()).ok()?;
            self.installed().filter(|installed| *installed > running)
        }
        #[cfg(not(unix))]
        {
            None
        }
    }
}

/// What `runtime.handover.plan` would name now.
fn handover_blockers() -> Vec<Blocker> {
    #[cfg(unix)]
    {
        crate::local_runtime::handover::unadoptable().iter().map(Blocker::of).collect()
    }
    #[cfg(not(unix))]
    {
        Vec::new()
    }
}

fn going_on() -> Vec<Blocker> {
    #[cfg(unix)]
    {
        crate::local_runtime::handover::at_work().iter().map(Blocker::of).collect()
    }
    #[cfg(not(unix))]
    {
        Vec::new()
    }
}

#[derive(Default)]
struct Check {
    available: Option<semver::Version>,
    checked_at: Option<i64>,
    checking: bool,
    /// The last look got no answer.
    unreachable: bool,
}

/// A machine's `machine/3`: its status, and starting an update.
pub struct MachineUpdates {
    env: Environment,
    sink: Arc<dyn EventSink>,
    check: Arc<Mutex<Check>>,
    /// One `machine.update` at a time decides and starts.
    starting: Mutex<()>,
    /// Raised when something this module changed may change the status.
    pub changed: Arc<tokio::sync::Notify>,
}

impl MachineUpdates {
    pub fn new(env: Environment, sink: Arc<dyn EventSink>) -> Self {
        Self { env, sink, check: Arc::default(), starting: Mutex::new(()), changed: Arc::new(tokio::sync::Notify::new()) }
    }

    pub fn method(&self) -> Method {
        if self.env.has_window {
            Method::App
        } else if self.env.installed().is_some() {
            Method::Installer
        } else {
            Method::Unmanaged
        }
    }

    /// The record, settled for this runtime (and written back when it was).
    fn record(&self) -> Record {
        let path = self.env.status_path();
        let mut record = read_record(&path);
        if settle(&mut record, own_version(), now_ms(), helper_alive) {
            if let Err(error) = write_record(&path, &record) {
                log::warn!("machine update: keep the settled update record: {error:#}");
            }
        }
        record
    }

    /// Versions on disk, newest first.
    fn kept(&self, method: Method) -> Vec<String> {
        match (method, self.env.install_root.as_deref()) {
            (Method::Installer, Some(root)) => crate::serve_cli::update::versions_on_disk(root).iter().map(ToString::to_string).collect(),
            _ => vec![own_version().to_string()],
        }
    }

    /// The status as `caller` (a connection's device id) sees it: the other
    /// computers are everyone connected but the caller.
    pub fn status(&self, caller: Option<&str>, access: Option<&dyn MachineAccess>) -> Status {
        self.status_of(self.record(), caller, access)
    }

    fn status_of(&self, record: Record, caller: Option<&str>, access: Option<&dyn MachineAccess>) -> Status {
        let method = self.method();
        let (available, checked_at) = match method {
            Method::Installer => {
                (self.offered().map(|version| Available { version: version.to_string() }), self.check.lock().unwrap().checked_at)
            }
            Method::App => (record.app_available.clone().map(|version| Available { version }), record.app_checked_at),
            Method::Unmanaged => (None, None),
        };
        let blockers = (self.env.blockers)();
        let auto = (self.env.auto)();
        // Asked only for one that would take it by itself: a person who
        // presses Update is not kept by what a handover carries.
        let at_work = if available.is_some() && auto == Some(true) { (self.env.at_work)() } else { Vec::new() };
        Status {
            method,
            current: own_version().to_string(),
            auto: match auto {
                Some(true) => Auto::On,
                Some(false) => Auto::Off,
                None => Auto::NeverAsked,
            },
            waits: self.waits(method, &record.progress, available.as_ref().map(|available| available.version.as_str()), !blockers.is_empty() || !at_work.is_empty()),
            at_work,
            available,
            checked_at,
            blockers,
            other_computers: access.map(|access| access.other_computers(caller)).unwrap_or_default(),
            kept: self.kept(method),
            progress: record.progress,
        }
    }

    /// The version this server can update to: the newest signed one the last
    /// look found, or the one that is installed already and does not run yet.
    fn offered(&self) -> Option<semver::Version> {
        let found = self.check.lock().unwrap().available.clone();
        found.max(self.env.beside())
    }

    /// Check for a newer signed release now (blocking: the network).
    fn check_now(&self) -> Result<(), RpcError> {
        let Some(installed) = self.env.installed() else { return Ok(()) };
        self.check.lock().unwrap().checking = true;
        let found = (self.env.check)(&installed);
        let mut check = self.check.lock().unwrap();
        check.checking = false;
        match found {
            Ok(available) => {
                check.unreachable = false;
                check.available = available;
                check.checked_at = Some(now_ms());
                Ok(())
            }
            Err(error) => {
                check.unreachable = true;
                Err(RpcError::new("unavailable", format!("could not check for a newer TerminalX runtime: {error:#}")))
            }
        }
    }

    fn refresh_definition(&self) {
        let Some(root) = self.env.install_root.as_deref() else { return };
        match crate::serve_cli::service::refresh_definition(root, &self.env.data_dir) {
            Ok(true) => log::info!("the service's definition is written anew for {}", own_version()),
            Ok(false) => {}
            Err(error) => log::warn!("write the service's definition anew: {error:#}"),
        }
    }

    /// One round of a server that keeps itself up to date: look for a newer
    /// signed version, and take it when nothing here goes on. Blocking.
    ///
    /// Other computers that are connected do not keep it: they come back by
    /// themselves, and nobody is at any of them to be asked.
    pub fn keep_up(&self) -> Kept {
        if self.method() != Method::Installer || (self.env.auto)() != Some(true) {
            return Kept::Nothing;
        }
        if let Err(error) = self.check_now() {
            log::info!("machine update: {}", error.message);
            // One that is installed already needs nobody's answer.
            if self.env.beside().is_none() {
                self.changed.notify_one();
                return Kept::Waits(Waits::Unreachable);
            }
        }
        let Some(version) = self.offered().map(|version| version.to_string()) else { return Kept::Nothing };
        let _starting = self.starting.lock().unwrap();
        let record = self.record();
        self.changed.notify_one();
        if record.progress.under_way() {
            return Kept::Nothing;
        }
        if given_up(&record.progress, &version, now_ms()) {
            return Kept::Waits(Waits::Failed);
        }
        if !(self.env.blockers)().is_empty() || !(self.env.at_work)().is_empty() {
            return Kept::Waits(Waits::Work);
        }
        match self.begin(record, &version, &[], true) {
            Ok(()) => Kept::Started(version),
            Err(error) => {
                log::warn!("machine update: {error:#}");
                Kept::Waits(Waits::Failed)
            }
        }
    }

    /// Write that the update to `version` begins, and start its helper.
    fn begin(&self, record: Record, version: &str, stop: &[String], unasked: bool) -> Result<()> {
        let path = self.env.status_path();
        let started = Record { from: Some(own_version().to_string()), helper_pid: None, boot: crate::startup::boot::id(), ..record };
        write_record(&path, &Record { progress: Progress::Downloading { version: version.into(), since: now_ms() }, ..started.clone() })?;
        self.start_helper(version, stop, unasked).inspect_err(|error| {
            let failed = Progress::Failed { version: version.into(), at: now_ms(), message: format!("The update could not start: {error:#}"), running: own_version().to_string(), rolled_back: false };
            let _ = write_record(&path, &Record { progress: failed, ..started });
            self.changed.notify_one();
        })
    }

    /// Why the newer version `available` is not here yet.
    fn waits(&self, method: Method, progress: &Progress, available: Option<&str>, work: bool) -> Option<Waits> {
        match method {
            Method::Unmanaged => return Some(Waits::Foreign),
            Method::App => return None,
            Method::Installer => {}
        }
        if progress.under_way() {
            None
        } else if available.is_some_and(|available| matches!(progress, Progress::Failed { version, .. } if version == available)) {
            Some(Waits::Failed)
        } else if available.is_some() && (self.env.auto)() != Some(true) {
            Some(Waits::Off)
        } else if available.is_some() && work {
            Some(Waits::Work)
        } else if self.check.lock().unwrap().unreachable {
            Some(Waits::Unreachable)
        } else {
            None
        }
    }

    /// A check in the background when the last one is older than
    /// [`CHECK_EVERY`]; the status goes out again when it ends.
    fn check_if_stale(self: &Arc<Self>) {
        if self.method() != Method::Installer {
            return;
        }
        {
            let mut check = self.check.lock().unwrap();
            let fresh = check.checked_at.is_some_and(|at| now_ms() - at < CHECK_EVERY.as_millis() as i64);
            if fresh || check.checking {
                return;
            }
            check.checking = true;
        }
        let updates = self.clone();
        let spawned = std::thread::Builder::new().name("machine-update-check".into()).spawn(move || {
            if let Err(error) = updates.check_now() {
                log::info!("machine update: {}", error.message);
                updates.check.lock().unwrap().checked_at = Some(now_ms());
            }
            updates.changed.notify_one();
        });
        if spawned.is_err() {
            self.check.lock().unwrap().checking = false;
        }
    }

    /// `machine.updateStatus` `{ refresh? }`. Blocking.
    pub fn update_status(self: &Arc<Self>, params: &Value, caller: &str, access: Option<&dyn MachineAccess>) -> Result<Value, RpcError> {
        if params["refresh"].as_bool() == Some(true) && self.method() == Method::Installer {
            self.check_now()?;
            self.changed.notify_one();
        } else {
            self.check_if_stale();
        }
        Ok(json!(self.status(Some(caller), access)))
    }

    /// `machine.setKeepUpToDate` `{ on }`: whether this server installs newer
    /// signed versions by itself; answers with the status. Blocking.
    pub fn set_keep_up_to_date(&self, params: &Value, caller: &str, access: Option<&dyn MachineAccess>) -> Result<Value, RpcError> {
        let on = params["on"].as_bool().ok_or_else(|| RpcError::invalid("on is true or false"))?;
        if self.method() != Method::Installer {
            return Err(RpcError::new("update_unavailable", "TerminalX on this machine is updated the way it was installed"));
        }
        (self.env.set_auto)(on).map_err(|error| RpcError::new("internal_error", format!("{error:#}")))?;
        log::info!("this server {} by itself now", if on { "installs newer signed versions" } else { "installs no newer versions" });
        self.changed.notify_one();
        Ok(json!(self.status(Some(caller), access)))
    }

    /// `machine.update` `{ version, stop?, confirmedOthers? }`. Blocking.
    /// `confirmedOthers` names the other computers the person was shown;
    /// one connected since, and not named, refuses again with `update_confirm`.
    pub fn update(&self, params: &Value, caller: &str, access: Option<&dyn MachineAccess>) -> Result<Value, RpcError> {
        let version = params["version"].as_str().map(str::trim).filter(|version| !version.is_empty()).ok_or_else(|| RpcError::invalid("version is required"))?.to_string();
        let stop: Vec<String> = match params.get("stop") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(ids)) => ids.iter().map(|id| id.as_str().map(str::to_string).ok_or_else(|| RpcError::invalid("stop lists blocker ids"))).collect::<Result<_, _>>()?,
            Some(_) => return Err(RpcError::invalid("stop lists blocker ids")),
        };
        let confirmed_others: Vec<String> = match params.get("confirmedOthers") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(ids)) => ids.iter().map(|id| id.as_str().map(str::to_string).ok_or_else(|| RpcError::invalid("confirmedOthers lists computer ids"))).collect::<Result<_, _>>()?,
            Some(_) => return Err(RpcError::invalid("confirmedOthers lists computer ids")),
        };
        let _starting = self.starting.lock().unwrap();
        let record = self.record();
        let status = self.status_of(record.clone(), Some(caller), access);
        let refused = |code: &'static str, message: String, status: &Status| RpcError::new(code, message).with_data(json!(status));
        if status.progress.under_way() {
            return Err(refused("update_busy", "An update of this machine is under way.".into(), &status));
        }
        match status.method {
            Method::Unmanaged => {
                return Err(refused(
                    "update_unavailable",
                    format!("TerminalX {} on this machine was not installed by the TerminalX installer or started by the TerminalX app; update it the way it was installed.", own_version()),
                    &status,
                ))
            }
            Method::App if !access.is_some_and(|access| access.window_available()) => {
                return Err(refused("update_unavailable", "The TerminalX app on this machine is not running, so it cannot update itself now.".into(), &status));
            }
            Method::App => {}
            Method::Installer => {
                let wanted = semver::Version::parse(&version).map_err(|_| RpcError::invalid(format!("{version} is not a version")))?;
                let looked = self.check.lock().unwrap().checked_at.is_some();
                if !looked && self.offered().as_ref() != Some(&wanted) {
                    self.check_now()?;
                }
                let offered = self.offered();
                if offered.as_ref() != Some(&wanted) {
                    let said = offered.map_or_else(|| "none is newer than the installed one".to_string(), |offered| format!("the newest is {offered}"));
                    return Err(refused("update_unavailable", format!("TerminalX {wanted} is not a signed runtime release this machine can update to ({said})."), &self.status_of(record.clone(), Some(caller), access)));
                }
            }
        }
        let unagreed: Vec<&str> = status.blockers.iter().filter(|blocker| !stop.contains(&blocker.id)).map(|blocker| blocker.title.as_str()).collect();
        if !unagreed.is_empty() {
            return Err(refused("update_confirm", format!("Updating stops work the update cannot carry over: {}.", unagreed.join("; ")), &status));
        }
        let unnamed: Vec<&str> = status.other_computers.iter().filter(|computer| !confirmed_others.contains(&computer.id)).map(|computer| computer.label.as_str()).collect();
        if !unnamed.is_empty() {
            let named = unnamed;
            return Err(refused("update_confirm", format!("Other computers are connected to this machine: {}.", named.join(", ")), &status));
        }
        let agreed: Vec<String> = status.blockers.iter().filter(|blocker| stop.contains(&blocker.id)).map(|blocker| blocker.id.clone()).collect();
        let path = self.env.status_path();
        let now = now_ms();
        match status.method {
            Method::Installer => self.begin(record, &version, &agreed, false).map_err(RpcError::internal)?,
            Method::App => {
                let started = Record { from: Some(own_version().to_string()), helper_pid: None, ..record };
                write_record(&path, &Record { progress: Progress::AppUpdating { version: Some(version.clone()), since: now, step: None }, ..started }).map_err(RpcError::internal)?;
                self.sink.emit(REQUESTED_EVENT, &json!({ "version": version }));
            }
            Method::Unmanaged => unreachable!("refused above"),
        }
        self.changed.notify_one();
        Ok(json!(self.status(Some(caller), access)))
    }

    /// `terminalx-serve update --apply <version> --status <file>`, in a
    /// session of its own so neither the handover's exec nor the service
    /// manager stopping this process ends it.
    fn start_helper(&self, version: &str, stop: &[String], unasked: bool) -> Result<()> {
        let helper = self.env.helper.as_deref().context("this runtime cannot tell where its own binary is")?;
        let log = std::fs::OpenOptions::new().create(true).append(true).open(self.env.data_dir.join("run").join("machine-update.log")).context("open the update log")?;
        let mut command = std::process::Command::new(helper);
        command
            .arg("update")
            .arg("--apply")
            .arg(version)
            .arg("--status")
            .arg(self.env.status_path())
            .arg("--data-dir")
            .arg(&self.env.data_dir)
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log);
        for id in stop {
            command.arg("--stop").arg(id);
        }
        if unasked {
            command.arg("--unasked");
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // SAFETY: setsid is async-signal-safe and touches nothing else.
            unsafe {
                command.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let mut child = command.spawn().with_context(|| format!("start {}", helper.display()))?;
        let helper_pid = child.id() as i32;
        ACTIVE_HELPER_PID.store(helper_pid, Ordering::Release);
        log::info!("machine update: updating to {version} in helper pid {}", child.id());
        // Reaped here until a handover; the runtime that takes over reaps it then.
        std::thread::Builder::new().name("machine-update-helper".into()).spawn(move || {
            let _ = child.wait();
            let _ = ACTIVE_HELPER_PID.compare_exchange(helper_pid, 0, Ordering::Release, Ordering::Relaxed);
        })?;
        Ok(())
    }

    /// What `machine.updateChanged` compares: the status as nobody in
    /// particular sees it.
    pub fn fingerprint(&self, access: Option<&dyn MachineAccess>) -> String {
        serde_json::to_string(&self.status(None, access)).unwrap_or_default()
    }

    #[cfg(test)]
    pub(crate) fn offer_for_tests(&self, available: Option<&str>) {
        let mut check = self.check.lock().unwrap();
        check.available = available.map(|version| semver::Version::parse(version).unwrap());
        check.checked_at = Some(now_ms());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_serialises_as_the_desktop_reads_it() {
        assert_eq!(json!(Progress::Idle), json!({ "phase": "idle" }));
        assert_eq!(json!(Progress::HandingOver { version: "0.2.35".into(), since: 5 }), json!({ "phase": "handingOver", "version": "0.2.35", "since": 5 }));
        assert_eq!(json!(Progress::AppUpdating { version: None, since: 1, step: Some("installing".into()) }), json!({ "phase": "appUpdating", "version": null, "since": 1, "step": "installing" }));
        assert_eq!(
            json!(Progress::Failed { version: "0.2.35".into(), at: 9, message: "m".into(), running: "0.2.33".into(), rolled_back: true }),
            json!({ "phase": "failed", "version": "0.2.35", "at": 9, "message": "m", "running": "0.2.33", "rolledBack": true })
        );
        assert_eq!(json!(Progress::Updated { from: "a".into(), to: "b".into(), at: 3 }), json!({ "phase": "updated", "from": "a", "to": "b", "at": 3 }));
        assert_eq!(json!(Method::Unmanaged), json!("unmanaged"));
    }

    #[test]
    fn blockers_are_named_as_the_helper_names_them() {
        let agent = Blocker::of(&json!({ "kind": "turn", "sessionId": "s1", "tabId": "t1", "harness": "claude" }));
        assert_eq!(agent, Blocker { id: "tab:s1/t1".into(), kind: "turn".into(), title: "claude in tab t1".into() });
        let terminal = Blocker::of(&json!({ "kind": "terminal", "pane": "s1:1", "title": "make" }));
        assert_eq!((terminal.id.as_str(), terminal.title.as_str()), ("pane:s1:1", "make"));
        let vm = Blocker::of(&json!({ "kind": "localVm", "title": "Provisioning ubuntu" }));
        assert_eq!(vm.id, "localVm:Provisioning ubuntu");
    }

    #[test]
    fn a_helper_that_is_gone_settles_as_failed_unless_its_version_runs() {
        let running = own_version();
        let mut record = Record { progress: Progress::Trial { version: "99.0.0".into(), since: 0 }, from: Some(running.into()), helper_pid: Some(7), ..Record::default() };
        assert!(!settle(&mut record, running, 10, |_| true), "a live helper is left alone");
        assert!(settle(&mut record, running, 10, |_| false));
        assert!(matches!(&record.progress, Progress::Failed { version, running: now, rolled_back: false, .. } if version == "99.0.0" && now == running), "{record:?}");
        let mut handed = Record { progress: Progress::CleaningUp { version: running.into(), since: 0 }, from: Some("0.0.1".into()), helper_pid: Some(7), ..Record::default() };
        assert!(settle(&mut handed, running, 10, |_| false));
        assert_eq!(handed.progress, Progress::Updated { from: "0.0.1".into(), to: running.into(), at: 10 });
        // The helper went with the new version, and the one before runs again.
        for progress in [Progress::HandingOver { version: "99.0.0".into(), since: 0 }, Progress::CleaningUp { version: "99.0.0".into(), since: 0 }] {
            let mut back = Record { progress, from: Some(running.into()), helper_pid: Some(7), ..Record::default() };
            assert!(settle(&mut back, running, 10, |_| false));
            assert!(matches!(&back.progress, Progress::Failed { version, rolled_back: true, .. } if version == "99.0.0"), "{back:?}");
        }
        // Written by the runtime before the helper started: given a minute.
        let mut waiting = Record { progress: Progress::Downloading { version: "99.0.0".into(), since: 0 }, ..Record::default() };
        assert!(!settle(&mut waiting, running, HELPER_START_GRACE_MS, |_| false));
        assert!(settle(&mut waiting, running, HELPER_START_GRACE_MS + 1, |_| false));
    }

    /// A machine that went down in the middle says nothing about the version:
    /// it is tried again. And the helper's number is somebody else's by now.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_machine_that_restarted_during_an_update_does_not_blame_the_version() {
        let running = own_version();
        let day = TRY_AGAIN_MS;
        let left = |boot: Option<String>| Record { progress: Progress::HandingOver { version: "99.0.0".into(), since: 0 }, from: Some(running.into()), helper_pid: Some(7), boot, ..Record::default() };

        let mut rebooted = left(Some("an earlier boot".into()));
        assert!(settle(&mut rebooted, running, 10, |_| true), "a living process of that number is not the helper");
        assert!(matches!(&rebooted.progress, Progress::Failed { rolled_back: false, message, .. } if message.contains("restarted during the update")), "{rebooted:?}");
        assert!(given_up(&rebooted.progress, "99.0.0", day), "not at once");
        assert!(!given_up(&rebooted.progress, "99.0.0", 10 + day), "but a day later");

        let mut same = left(crate::startup::boot::id());
        assert!(!settle(&mut same.clone(), running, 10, |_| true), "in the same boot a living helper is left alone");
        assert!(settle(&mut same, running, 10, |_| false));
        assert!(matches!(same.progress, Progress::Failed { rolled_back: true, .. }), "in the same boot it was the version: {same:?}");
    }

    #[test]
    fn an_app_update_ends_when_the_new_version_runs_or_goes_quiet() {
        let mut record = Record { progress: Progress::AppUpdating { version: Some("0.3.0".into()), since: 0, step: None }, from: Some("0.2.0".into()), ..Record::default() };
        assert!(!settle(&mut record.clone(), "0.2.0", 1, |_| true));
        assert!(settle(&mut record, "0.3.0", 5, |_| true));
        assert_eq!(record.progress, Progress::Updated { from: "0.2.0".into(), to: "0.3.0".into(), at: 5 });
        // The app's updater installed another version than the one asked for: still updated.
        let mut other = Record { progress: Progress::AppUpdating { version: Some("0.3.0".into()), since: 0, step: None }, from: Some("0.2.0".into()), ..Record::default() };
        assert!(settle(&mut other, "0.3.1", 5, |_| true));
        assert_eq!(other.progress, Progress::Updated { from: "0.2.0".into(), to: "0.3.1".into(), at: 5 });
        let mut quiet = Record { progress: Progress::AppUpdating { version: Some("0.3.0".into()), since: 0, step: None }, from: Some("0.2.0".into()), ..Record::default() };
        assert!(settle(&mut quiet, "0.2.0", APP_PATIENCE_MS + 1, |_| true));
        assert!(matches!(quiet.progress, Progress::Failed { rolled_back: false, .. }));
    }

    #[test]
    fn the_windows_reports_become_the_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = status_path(dir.path());
        write_record(&path, &Record { progress: Progress::AppUpdating { version: Some("0.3.0".into()), since: 4, step: None }, from: Some("0.2.0".into()), ..Record::default() }).unwrap();
        report(dir.path(), &json!({ "phase": "downloading", "step": "12 MB of 80 MB" })).unwrap();
        assert_eq!(read_record(&path).progress, Progress::AppUpdating { version: Some("0.3.0".into()), since: 4, step: Some("12 MB of 80 MB".into()) });
        // The window names what its updater found: that is the version it installs.
        report(dir.path(), &json!({ "phase": "installing", "step": "0.3.1", "available": "0.3.1" })).unwrap();
        assert_eq!(read_record(&path).progress, Progress::AppUpdating { version: Some("0.3.1".into()), since: 4, step: Some("0.3.1".into()) });
        report(dir.path(), &json!({ "phase": "failed", "message": "no disk space" })).unwrap();
        assert!(matches!(read_record(&path).progress, Progress::Failed { ref version, ref message, .. } if version == "0.3.1" && message == "no disk space"));
        report(dir.path(), &json!({ "phase": "upToDate", "available": null })).unwrap();
        let record = read_record(&path);
        assert_eq!((record.progress, record.app_available), (Progress::Idle, None));
        assert!(record.app_checked_at.is_some());
        assert!(report(dir.path(), &json!({ "phase": "flying" })).is_err());
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&path).unwrap().permissions()) & 0o777, 0o600, "owner only");
    }

    /// A server at `versions/<own>`, with a newer version signed (or not).
    #[cfg(unix)]
    fn server(auto: fn() -> Option<bool>, blockers: fn() -> Vec<Blocker>, at_work: fn() -> Vec<Blocker>, check: fn(&semver::Version) -> Result<Option<semver::Version>>) -> (tempfile::TempDir, MachineUpdates) {
        let dir = tempfile::tempdir().unwrap();
        let (root, data) = (dir.path().join("root"), dir.path().join("data"));
        std::fs::create_dir_all(root.join("versions").join(own_version())).unwrap();
        std::fs::create_dir_all(data.join("run")).unwrap();
        std::os::unix::fs::symlink(Path::new("versions").join(own_version()), root.join("current")).unwrap();
        // Stands for the helper: it says what it was asked for.
        let helper = dir.path().join("helper");
        std::fs::write(&helper, format!("#!/bin/sh\nprintf '%s ' \"$@\" > '{}'\n", dir.path().join("asked").display())).unwrap();
        std::fs::set_permissions(&helper, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let env = Environment { data_dir: data, install_root: Some(root), has_window: false, helper: Some(helper), blockers, at_work, auto, set_auto: |_| Ok(()), check };
        (dir, MachineUpdates::new(env, Arc::new(crate::sink::BroadcastSink::new(4))))
    }

    #[cfg(unix)]
    fn newer(_: &semver::Version) -> Result<Option<semver::Version>> {
        Ok(Some(semver::Version::new(9, 9, 9)))
    }

    #[cfg(unix)]
    fn a_turn() -> Vec<Blocker> {
        vec![Blocker::of(&json!({ "kind": "turn", "sessionId": "s", "tabId": "t", "harness": "claude" }))]
    }

    #[cfg(unix)]
    #[test]
    fn a_server_where_nothing_goes_on_takes_a_newer_version_by_itself() {
        let (dir, updates) = server(|| Some(true), Vec::new, Vec::new, newer);
        assert_eq!(updates.keep_up(), Kept::Started("9.9.9".into()));
        let asked = dir.path().join("asked");
        for _ in 0..500 {
            if asked.exists() && !std::fs::read_to_string(&asked).unwrap().is_empty() { break; }
            std::thread::sleep(Duration::from_millis(10));
        }
        let asked = std::fs::read_to_string(asked).unwrap();
        assert!(asked.starts_with("update --apply 9.9.9 ") && asked.contains(" --unasked "), "{asked}");
        assert!(!asked.contains("--stop"), "nothing is stopped for it");
        // Only one at a time.
        assert_eq!(updates.keep_up(), Kept::Nothing);
    }

    #[cfg(unix)]
    #[test]
    fn it_waits_for_work_a_handover_would_carry_and_for_work_it_would_cut() {
        for (blockers, at_work) in [(a_turn as fn() -> Vec<Blocker>, Vec::new as fn() -> Vec<Blocker>), (Vec::new, a_turn)] {
            let (dir, updates) = server(|| Some(true), blockers, at_work, newer);
            assert_eq!(updates.keep_up(), Kept::Waits(Waits::Work));
            assert!(!dir.path().join("asked").exists());
            let status = updates.status(None, None);
            assert_eq!(status.waits, Some(Waits::Work));
            // Whichever it is, it is named.
            assert_eq!(status.blockers.iter().chain(&status.at_work).map(|work| work.title.as_str()).collect::<Vec<_>>(), ["claude in tab t"]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_server_whose_person_was_not_asked_or_said_no_only_says_there_is_one() {
        for (auto, said) in [((|| None) as fn() -> Option<bool>, Auto::NeverAsked), (|| Some(false), Auto::Off)] {
            let (dir, updates) = server(auto, Vec::new, Vec::new, newer);
            assert_eq!(updates.keep_up(), Kept::Nothing);
            updates.offer_for_tests(Some("9.9.9"));
            let status = updates.status(None, None);
            assert_eq!((status.auto, status.waits), (said, Some(Waits::Off)));
            assert!(!dir.path().join("asked").exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_version_that_did_not_come_up_is_never_tried_again_by_itself() {
        let failed = |at: i64, version: &str, rolled_back| Progress::Failed { version: version.into(), at, message: "m".into(), running: own_version().into(), rolled_back };
        let day = TRY_AGAIN_MS;
        assert!(given_up(&failed(0, "9.9.9", true), "9.9.9", 100 * day));
        assert!(given_up(&failed(0, "9.9.9", false), "9.9.9", day - 1));
        assert!(!given_up(&failed(0, "9.9.9", false), "9.9.9", day), "a download that failed is tried again a day later");
        assert!(!given_up(&failed(0, "9.9.8", true), "9.9.9", 1), "the next version is another matter");
        let (dir, updates) = server(|| Some(true), Vec::new, Vec::new, newer);
        write_record(&updates.env.status_path(), &Record { progress: failed(now_ms(), "9.9.9", true), ..Record::default() }).unwrap();
        assert_eq!(updates.keep_up(), Kept::Waits(Waits::Failed));
        assert!(!dir.path().join("asked").exists());
        assert_eq!(updates.status(None, None).waits, Some(Waits::Failed));
        // Another version that failed says nothing of this one.
        write_record(&updates.env.status_path(), &Record { progress: failed(now_ms(), "9.9.8", true), ..Record::default() }).unwrap();
        assert_eq!(updates.status(None, None).waits, None);
    }

    /// [`server`] with `installed` put beside the version that runs.
    #[cfg(unix)]
    fn server_beside(installed: &str, auto: fn() -> Option<bool>, blockers: fn() -> Vec<Blocker>, check: fn(&semver::Version) -> Result<Option<semver::Version>>) -> (tempfile::TempDir, MachineUpdates) {
        let (dir, updates) = server(auto, blockers, Vec::new, check);
        let root = dir.path().join("root");
        std::fs::create_dir_all(root.join("versions").join(installed)).unwrap();
        std::fs::remove_file(root.join("current")).unwrap();
        std::os::unix::fs::symlink(Path::new("versions").join(installed), root.join("current")).unwrap();
        (dir, updates)
    }

    #[cfg(unix)]
    #[test]
    fn a_version_installed_beside_a_busy_server_is_taken_once_the_work_is_done() {
        let none_newer = |_: &semver::Version| Ok(None);
        // Busy: it is named, and what it waits for.
        let (dir, updates) = server_beside("9.9.8", || Some(true), a_turn, none_newer);
        assert_eq!(updates.keep_up(), Kept::Waits(Waits::Work));
        let status = updates.status(None, None);
        assert_eq!((status.current.as_str(), status.available, status.waits), (own_version(), Some(Available { version: "9.9.8".into() }), Some(Waits::Work)));
        assert!(!dir.path().join("asked").exists());
        // Quiet: taken, also when nobody can be asked for a newer one.
        for check in [none_newer as fn(&semver::Version) -> Result<Option<semver::Version>>, |_| anyhow::bail!("offline")] {
            let (_dir, updates) = server_beside("9.9.8", || Some(true), Vec::new, check);
            assert_eq!(updates.keep_up(), Kept::Started("9.9.8".into()));
        }
        // A newer one still is taken instead.
        let (_dir, updates) = server_beside("9.9.8", || Some(true), Vec::new, newer);
        assert_eq!(updates.keep_up(), Kept::Started("9.9.9".into()));
        // Nobody said it may: the page offers it.
        let (_dir, updates) = server_beside("9.9.8", || None, Vec::new, none_newer);
        assert_eq!(updates.keep_up(), Kept::Nothing);
        let status = updates.status(None, None);
        assert_eq!((status.available, status.waits), (Some(Available { version: "9.9.8".into() }), Some(Waits::Off)));
        // An older one beside it is nothing to go to.
        let (_dir, updates) = server_beside("0.0.1", || Some(true), Vec::new, none_newer);
        assert_eq!((updates.keep_up(), updates.status(None, None).available), (Kept::Nothing, None));
    }

    #[cfg(unix)]
    #[test]
    fn a_person_can_take_the_version_installed_beside_the_running_one() {
        let (_dir, updates) = server_beside("9.9.8", || None, Vec::new, |_| anyhow::bail!("offline"));
        updates.update(&json!({ "version": "9.9.8" }), "device", None).unwrap();
        assert!(matches!(updates.status(None, None).progress, Progress::Downloading { ref version, .. } if version == "9.9.8"));
    }

    #[cfg(unix)]
    #[test]
    fn it_says_when_nobody_answered_and_when_it_was_installed_another_way() {
        let (_dir, updates) = server(|| Some(true), Vec::new, Vec::new, |_| anyhow::bail!("offline"));
        assert_eq!(updates.keep_up(), Kept::Waits(Waits::Unreachable));
        assert_eq!(updates.status(None, None).waits, Some(Waits::Unreachable));
        let (dir, updates) = server(|| Some(true), Vec::new, Vec::new, newer);
        std::fs::remove_file(dir.path().join("root/current")).unwrap();
        assert_eq!(updates.keep_up(), Kept::Nothing);
        assert_eq!(updates.status(None, None).waits, Some(Waits::Foreign));
    }
}
