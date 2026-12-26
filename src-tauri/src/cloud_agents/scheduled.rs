//! Scheduled runs (PRO-37, terminalx-saas contract §24.4): the runtime takes
//! the run its workspace was woken for, starts one agent turn with the
//! schedule's prompt, says what became of it, and ends the turn itself when
//! it outlasts the schedule's limit.
//!
//! The server hands a run out once: the claim moves it to `working`, so a
//! claim whose answer is lost is never answered again and the run times out
//! there. What this side adds is `scheduled-run.json`, written before the
//! agent is touched, so a runtime that restarts in the middle of a run
//! reports it as failed instead of leaving the server to wait. The record
//! holds ids only; the prompt lives in memory and in the agent's transcript.
//!
//! A scheduled run has nobody watching it. It starts in the explicit mode the
//! schedule stores, and its prompt is held to the rules of a person who may
//! drive but not configure (`slash::check`).
//!
//! A turn of a public API session (PRO-40) comes the same way. Its first
//! turn starts a tab like a schedule's run; a later one names that tab
//! (`target`) and is typed into it, held to the same rules, and only into a
//! tab that is idle and fit to run unattended.
//!
//! A run that carries a ticket (`issue` and `autopilot`, `super::ticket`)
//! starts a session with that ticket and a pipeline. The end of its first
//! turn is not the end of the run: the pipeline has the work, the run is
//! reported `handed-over`, and `ticket::Keeper` tells the server the rest.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::api::{CallError, HttpMailboxApi};
use super::launch::{valid_agent, StartError, MAX_PROMPT_BYTES};
use super::ticket::{self, Autopilot, Job, Pipelines, Refused, RepositoryName, Ticket, TicketStore};
use crate::events::TurnStatus;

const FILE: &str = "scheduled-run.json";
const SEEN_FILE: &str = "scheduled-runs-seen.json";
/// How many run ids are remembered so that none is run a second time.
const SEEN_KEPT: usize = 64;
/// The server's `404` for a run it does not know. Any other `404` is a
/// server that has no scheduled runs right now, which says nothing about
/// the run in hand.
const RUN_NOT_FOUND: &str = "cloud_workspace_scheduled_run_not_found";
const CLAIM_PATH: &str = "/v1/cloud-workspace-bootstrap/scheduled-run/claim";
const REPORT_PATH: &str = "/v1/cloud-workspace-bootstrap/scheduled-run/report";
/// The explicit launch modes a schedule or ticket run may store, including
/// bypass permissions; an absent, empty, or unknown mode is still refused.
const MODES: [&str; 5] = ["plan", "manual", "auto", "acceptEdits", "bypassPermissions"];
/// How often a report is tried again before it is left for the next pass.
const REPORT_ATTEMPTS: u32 = 5;

const TIMED_OUT: &str = "timed-out";
const CANCELED: &str = "canceled";
const RUNTIME_ERROR: &str = "runtime-error";
const AGENT_FAILED: &str = "agent-failed";
const AGENT_EXITED: &str = "agent-exited";
const AGENT_START_FAILED: &str = "agent-start-failed";
const AGENT_UNAVAILABLE: &str = "agent-unavailable";
const CREDENTIAL_REQUIRED: &str = "agent-credential-required";
const PROJECT_UNAVAILABLE: &str = "project-unavailable";
/// No GitHub CLI here that could open a ticket's pull request.
const GITHUB_CLI_MISSING: &str = "github-cli-missing";
/// The turn stopped at a permission request and nobody who could answer it
/// was attached.
const NEEDS_APPROVAL: &str = "needs-approval";

/// The first turn of a ticket's run is over and its pipeline has the work.
const HANDED_OVER: &str = "handed-over";

/// `run` of a claim response. No `Debug`: the prompt stays out of logs.
#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub run_id: String,
    #[serde(default)]
    pub name: String,
    pub agent: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    pub prompt: String,
    pub max_run_minutes: u32,
    /// The tab an earlier turn of the same public API session started, to
    /// type this prompt into instead of starting a new one (PRO-40). A
    /// server sends it only to a runtime of protocol 3 or later.
    #[serde(default)]
    pub target: Option<Target>,
    /// The ticket this run is for, and how its pipeline is set. Both or
    /// neither; a server sends them only to a runtime of protocol 4 or later.
    #[serde(default)]
    pub issue: Option<Ticket>,
    #[serde(default)]
    pub autopilot: Option<Autopilot>,
    /// Where a ticket is worked on: the repository, and the branch the server
    /// gave this run. Needed with a ticket and never guessed: the server
    /// merges from no other branch.
    #[serde(default)]
    pub repository: Option<RepositoryName>,
    #[serde(default)]
    pub work_branch: Option<String>,
}

impl Run {
    /// The ticket this run carries, or the category it is refused with.
    fn job(&self) -> Result<Option<Job<'_>>, &'static str> {
        let job = Job::read(self.issue.as_ref(), self.autopilot.as_ref(), self.work_branch.as_deref(), self.repository.as_ref()).map_err(|refused| match refused {
            Refused::Malformed => RUNTIME_ERROR,
            Refused::NoProject => PROJECT_UNAVAILABLE,
        })?;
        // A ticket starts a session of its own, never a turn in somebody's tab.
        if job.is_some() && self.target.is_some() { Err(RUNTIME_ERROR) } else { Ok(job) }
    }
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub session_id: String,
    pub tab_id: String,
}

/// Why a prompt was not typed into the tab a run names.
#[derive(Debug)]
pub enum TargetError {
    /// The session or the tab was removed.
    Gone,
    /// Its agent is in a turn or stopped at a permission request.
    Busy,
    /// The tab cannot run unattended: another agent, a CLI started by hand
    /// in its terminal, an absent, empty, or unknown permission mode, or
    /// bypass permissions (current or requested) when the run did not
    /// explicitly ask for it.
    Unfit,
    /// Its agent would start with no way to sign in (PRO-78).
    SignInRequired,
    /// The prompt could not be sent.
    NotSent(anyhow::Error),
}

impl TargetError {
    /// The category the server is told: one it already takes.
    fn category(&self) -> &'static str {
        match self {
            // As for a run whose tab is removed while it runs: someone in
            // the workspace closed it.
            Self::Gone => CANCELED,
            Self::Busy | Self::Unfit => AGENT_UNAVAILABLE,
            Self::SignInRequired => CREDENTIAL_REQUIRED,
            Self::NotSent(_) => AGENT_START_FAILED,
        }
    }
}

/// What one claim answered.
pub enum Claimed {
    Run(Box<Run>),
    /// A run was handed out but this runtime cannot read it.
    Unreadable(String),
    None,
    /// This server has no scheduled runs for this runtime: an older server
    /// or the feature turned off (`404`).
    NotOffered,
    /// The credential is not accepted right now (`401`): it is refreshed by
    /// the bootstrap, so this is asked again soon. The workspace may have
    /// been woken for a run.
    Rejected,
    /// Asked too often.
    Wait(Duration),
}

/// What the runtime reports, and keeps in `scheduled-run.json` to report again.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub run_id: String,
    /// `started`, `completed` or `failed`, and for a ticket `handed-over`.
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    /// The pipeline a ticket was handed over to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pipeline_id: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum Reported {
    Accepted,
    /// The server ended the run itself (canceled, timed out, already
    /// reported): `409`. Or it no longer knows the run: `404` with the
    /// run's own error code.
    Settled(String),
    /// Any other `404`: scheduled runs are turned off, or this is a server
    /// from before them. Nothing is known about the run; the server times
    /// it out by itself (contract §24.4).
    NotOffered,
}

pub trait ScheduledApi: Send + Sync {
    fn claim(&self) -> Result<Claimed, CallError>;
    fn report(&self, report: &Report) -> Result<Reported, CallError>;
}

impl ScheduledApi for HttpMailboxApi {
    fn claim(&self) -> Result<Claimed, CallError> {
        match self.call("POST", CLAIM_PATH, Some(json!({ "v": 1 }))) {
            Ok((200, body)) => match body.get("run") {
                None | Some(Value::Null) => Ok(Claimed::None),
                Some(run) => match serde_json::from_value::<Run>(run.clone()) {
                    Ok(run) => Ok(Claimed::Run(Box::new(run))),
                    Err(error) => match run.get("runId").and_then(Value::as_str) {
                        Some(run_id) => {
                            log::warn!("scheduled run {run_id}: unreadable: {error}");
                            Ok(Claimed::Unreadable(run_id.to_string()))
                        }
                        None => Err(CallError::Transient(anyhow!("scheduled run claim: unreadable response: {error}"))),
                    },
                },
            },
            Ok((404, _)) => Ok(Claimed::NotOffered),
            Err(CallError::Rejected) => Ok(Claimed::Rejected),
            Ok((429, _)) => Ok(Claimed::Wait(Duration::from_secs(60))),
            Ok((status, body)) => Err(CallError::Transient(anyhow!("scheduled run claim: HTTP {status} {}", error_code(&body)))),
            Err(error) => Err(error),
        }
    }

    fn report(&self, report: &Report) -> Result<Reported, CallError> {
        let mut body = serde_json::to_value(report).map_err(|error| CallError::Transient(anyhow!("scheduled run report: {error}")))?;
        body["v"] = json!(1);
        let state = |body: &Value| body.get("state").and_then(Value::as_str).unwrap_or("settled").to_string();
        match self.call("POST", REPORT_PATH, Some(body))? {
            (200, _) => Ok(Reported::Accepted),
            (409, body) => Ok(Reported::Settled(state(&body))),
            (404, body) if error_code(&body) == RUN_NOT_FOUND => Ok(Reported::Settled("not-found".into())),
            (404, _) => Ok(Reported::NotOffered),
            (status, body) => Err(CallError::Transient(anyhow!("scheduled run report: HTTP {status} {}", error_code(&body)))),
        }
    }
}

fn error_code(body: &Value) -> &str {
    body.get("error").and_then(Value::as_str).unwrap_or("")
}

/// Where the run's turn stands.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Turn {
    /// The prompt was sent; the agent has not opened its turn yet.
    Pending,
    Running,
    Ended(TurnStatus),
    /// The agent process is gone and no turn end was recorded.
    Exited,
    /// The tab or its session was removed.
    Gone,
}

/// What a ticket's start made.
#[derive(Debug, Clone, PartialEq)]
pub struct StartedTicket {
    pub session_id: String,
    pub tab_id: String,
    pub pipeline_id: String,
}

/// Why a ticket's checkout cannot be worked in.
#[derive(Debug)]
pub enum Unready {
    /// The workspace is still being set up.
    BeingSetUp,
    /// It is not there, or not on the run's branch. A workspace that has just
    /// started may not have begun to set it up.
    Missing(String),
}

/// The agent tab of a run. The real one is [`ManagerAgent`]; tests stand in.
pub trait Agent: Send + Sync {
    /// Whether `agent` is offered and installed here, and can run `model`.
    fn available(&self, agent: &str, model: &str) -> bool;
    /// Whether `agent` would start with no way to sign in (PRO-78).
    fn sign_in_required(&self, _agent: &str) -> bool {
        false
    }
    /// Create the session and tab and send the prompt. Returns
    /// `(session id, tab id)`.
    fn start(&self, run: &Run, title: &str) -> Result<(String, String), StartError>;
    /// Whether the work on a ticket could be handed in from here, or why not.
    fn github_cli(&self) -> anyhow::Result<()> {
        Ok(())
    }
    /// The folder a ticket is worked on in, on the run's branch.
    fn checkout(&self, _job: &Job<'_>) -> Result<PathBuf, Unready> {
        Err(Unready::Missing("tickets are not worked on here".into()))
    }
    /// Create the session of a ticket in `place`, start its pipeline and send
    /// the prompt.
    fn start_ticket(&self, _run: &Run, _job: &Job<'_>, _place: &Path) -> Result<StartedTicket, StartError> {
        Err(StartError::NotStarted(anyhow!("tickets are not worked on here")))
    }
    /// Type the prompt into the tab `run` names, if it is there, idle and
    /// fit to run unattended. Returns whether its agent was already running,
    /// in which case the run leaves it running.
    fn send_into(&self, run: &Run, session_id: &str, tab_id: &str) -> Result<bool, TargetError>;
    fn turn(&self, session_id: &str, tab_id: &str) -> Turn;
    /// Whether the tab's turn is stopped at a permission request.
    fn awaiting_approval(&self, _session_id: &str, _tab_id: &str) -> bool {
        false
    }
    /// Ask the agent to stop its turn.
    fn interrupt(&self, session_id: &str, tab_id: &str);
    /// End the agent process.
    fn stop(&self, session_id: &str, tab_id: &str);
}

/// `scheduled-run.json`: the run this runtime holds, if any.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "stage", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Record {
    /// Claimed; the agent may or may not have been given the prompt.
    Claimed { run_id: String },
    Started {
        run_id: String,
        session_id: String,
        tab_id: String,
        /// The pipeline of a ticket's run, which goes on after a restart.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pipeline_id: Option<String>,
    },
    /// Over; `report` is still owed to the server.
    Done { report: Report },
}

pub struct Store {
    path: PathBuf,
    seen_path: PathBuf,
}

impl Store {
    pub fn open(dir: &Path) -> Self {
        Self { path: dir.join(FILE), seen_path: dir.join(SEEN_FILE) }
    }

    /// The ids of the runs this runtime took, newest last.
    fn seen(&self) -> Vec<String> {
        std::fs::read(&self.seen_path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    /// Remember `run_id` as taken, before its agent is touched.
    fn mark_seen(&self, run_id: &str) -> anyhow::Result<()> {
        let mut seen = self.seen();
        seen.retain(|id| id != run_id);
        seen.push(run_id.to_string());
        let from = seen.len().saturating_sub(SEEN_KEPT);
        crate::cloud_bootstrap::write_durable(&self.seen_path, &serde_json::to_vec(&seen[from..])?)
    }

    fn get(&self) -> Option<Record> {
        serde_json::from_slice(&std::fs::read(&self.path).ok()?).ok()
    }

    fn put(&self, record: &Record) -> anyhow::Result<()> {
        crate::cloud_bootstrap::write_durable(&self.path, &serde_json::to_vec(record)?)
    }

    fn clear(&self) {
        if let Err(error) = std::fs::remove_file(&self.path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!("remove the scheduled run record: {error}");
            }
        }
    }
}

/// The waits of the runner; tests shorten them.
#[derive(Debug, Clone)]
pub struct Timing {
    /// Between claims while there is nothing to run.
    pub claim_every: Duration,
    /// Between claims of a server that offers no scheduled runs.
    pub not_offered_every: Duration,
    /// One of a run's `maxRunMinutes`.
    pub minute: Duration,
    /// How long an interrupted turn has to end before the agent is stopped.
    pub interrupt_grace: Duration,
    /// How long a sent prompt has to open a turn.
    pub start_grace: Duration,
    /// How often a running run asks the server whether it is still wanted.
    pub heartbeat: Duration,
    /// How long a turn may wait at a permission request with nobody
    /// attached who could answer it, before the run is ended. Long enough
    /// for someone opening the workspace to connect; short next to a run's
    /// limit, which the machine would otherwise be billed for.
    pub approval_grace: Duration,
    /// How long a ticket's checkout may be missing while nothing sets it up:
    /// a workspace that just started asks for its work and for its
    /// repositories at the same time.
    pub checkout_grace: Duration,
    /// How long a workspace may take to get a GitHub CLI a ticket can be
    /// handed in with. It is put there once the runtime is up, so that no
    /// other workspace starts later for it.
    pub github_cli_grace: Duration,
    pub tick: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            claim_every: Duration::from_secs(30),
            not_offered_every: Duration::from_secs(5 * 60),
            minute: Duration::from_secs(60),
            interrupt_grace: Duration::from_secs(30),
            start_grace: Duration::from_secs(2 * 60),
            heartbeat: Duration::from_secs(60),
            approval_grace: Duration::from_secs(3 * 60),
            checkout_grace: Duration::from_secs(2 * 60),
            github_cli_grace: Duration::from_secs(2 * 60),
            tick: Duration::from_secs(1),
        }
    }
}

pub struct Runner {
    pub api: Arc<dyn ScheduledApi>,
    pub agent: Arc<dyn Agent>,
    pub store: Store,
    /// The project folder a run's agent starts in.
    pub root: PathBuf,
    pub timing: Timing,
    /// The runtime is about to be archived: take no new run.
    pub paused: Arc<dyn Fn() -> bool + Send + Sync>,
    /// Counts as work for the idle monitor until the guard it returns
    /// drops ([`working`]); tests stand in.
    pub hold: Arc<dyn Fn() -> Box<dyn Send> + Send + Sync>,
    /// Whether someone who may answer a permission request is attached.
    pub approver: Arc<dyn Fn() -> bool + Send + Sync>,
    /// The pipelines tickets are handed over to, and the ticket in hand.
    pub pipelines: Arc<dyn Pipelines>,
    pub tickets: Arc<TicketStore>,
}

/// The real [`Runner::hold`]: reported as a running turn, like a launch.
pub fn working() -> Box<dyn Send> {
    Box::new(crate::cloud_activity::launching())
}

impl Runner {
    /// Claim and run, for as long as the runtime lives.
    pub fn run(&self) {
        let mut failures = 0u32;
        loop {
            let wait = match self.pass() {
                Ok(wait) => {
                    failures = 0;
                    wait
                }
                Err(error) => {
                    failures = failures.saturating_add(1);
                    log::warn!("scheduled run: {error}");
                    crate::remote::protocol::backoff(failures, jitter()).max(Duration::from_secs(1))
                }
            };
            // Spread, so that workspaces woken together do not ask together.
            std::thread::sleep(wait + wait.mul_f64(0.2 * jitter()));
        }
    }

    /// One pass: report what an earlier pass or process left, then claim
    /// and run. Returns how long to wait before the next one.
    pub fn pass(&self) -> Result<Duration, CallError> {
        self.settle_left_over()?;
        if (self.paused)() {
            return Ok(self.timing.claim_every);
        }
        match self.api.claim()? {
            // A run this runtime already took, handed out again: its prompt
            // is not sent a second time, whatever the answer says.
            Claimed::Run(run) if self.store.seen().contains(&run.run_id) => {
                log::warn!("scheduled run {}: handed out twice; not run again", run.run_id);
                self.finish(failed(&run.run_id, RUNTIME_ERROR, None));
                Ok(self.timing.claim_every)
            }
            Claimed::Run(run) => {
                self.execute(&run);
                // The next run of this workspace, if one is waiting.
                Ok(Duration::ZERO)
            }
            Claimed::Unreadable(run_id) => {
                self.finish(failed(&run_id, RUNTIME_ERROR, None));
                Ok(Duration::ZERO)
            }
            Claimed::None => Ok(self.timing.claim_every),
            Claimed::NotOffered => Ok(self.timing.not_offered_every),
            Claimed::Rejected => Ok(self.timing.claim_every),
            Claimed::Wait(wait) => Ok(wait),
        }
    }

    /// A record from before this pass: a run this process could not report,
    /// or one a restart cut short. That agent is gone with its process and
    /// the prompt may have reached it, so it is failed, never sent again.
    fn settle_left_over(&self) -> Result<(), CallError> {
        let report = match self.store.get() {
            None => return Ok(()),
            Some(Record::Done { report }) => report,
            Some(Record::Claimed { run_id }) => {
                // A ticket's pipeline may be there already. Its author may not have the ticket.
                self.give_up(self.pipelines.of_run(&run_id).as_deref());
                failed(&run_id, RUNTIME_ERROR, None)
            }
            Some(Record::Started { run_id, session_id, tab_id, pipeline_id }) => {
                // A ticket's first turn was cut off with its workspace. The
                // pipeline takes it up again by itself, so the work is handed
                // over now and not lost.
                let alive = match &pipeline_id {
                    // Not known is not gone: a run called failed frees its
                    // ticket for others while the pipeline works on it.
                    Some(id) => self.pipelines.get(id).map_err(CallError::Transient)?.is_some_and(|pipeline| !pipeline.stopped),
                    None => false,
                };
                match pipeline_id.filter(|_| alive) {
                    Some(id) => {
                        let report = handed_over(&run_id, session_id, tab_id, id);
                        self.begin_ticket(&report);
                        report
                    }
                    None => failed(&run_id, RUNTIME_ERROR, Some((session_id, tab_id))),
                }
            }
        };
        match self.api.report(&report) {
            // The record waits for a server that takes reports; the claim
            // below says how long.
            Ok(Reported::NotOffered) => Ok(()),
            Ok(outcome) => {
                log::info!("scheduled run {}: reported {} from its record: {outcome:?}", report.run_id, report.outcome);
                self.reported(&report, &outcome);
                Ok(())
            }
            // The credential is not accepted right now: the record waits,
            // and the claim below says how long.
            Err(CallError::Rejected) => Ok(()),
            Err(error) => Err(error),
        }
    }

    fn execute(&self, run: &Run) {
        let deadline = Instant::now() + self.timing.minute * run.max_run_minutes.max(1);
        // Counted as work until the turn is seen running: nobody is attached,
        // and a suspend between the claim and the turn would lose the run.
        let launching = (self.hold)();
        let recorded = self.store.mark_seen(&run.run_id).and_then(|()| self.store.put(&Record::Claimed { run_id: run.run_id.clone() }));
        if let Err(error) = recorded {
            // Without the durable mark a restart could not tell the server
            // what happened, so the agent is not touched.
            log::error!("record the scheduled run: {error:#}");
            return self.finish(failed(&run.run_id, RUNTIME_ERROR, None));
        }
        if let Some(category) = self.refusal(run) {
            log::warn!("scheduled run {}: not started: {category}", run.run_id);
            return self.finish(failed(&run.run_id, category, None));
        }
        // Read already by `refusal`, which lets no other answer through.
        let job = run.job().ok().flatten();
        let mut pipeline_id = None;
        let (session_id, tab_id, kept_running) = match (&run.target, &job) {
            (None, Some(job)) => match self.start_ticket(run, job, deadline) {
                Ok(started) => {
                    pipeline_id = Some(started.pipeline_id);
                    (started.session_id, started.tab_id, false)
                }
                Err(report) => return self.finish(*report),
            },
            (Some(target), _) => match self.agent.send_into(run, &target.session_id, &target.tab_id) {
                Ok(running) => (target.session_id.clone(), target.tab_id.clone(), running),
                Err(refusal) => {
                    log::warn!("scheduled run {}: not sent into its tab: {refusal:?}", run.run_id);
                    return self.finish(failed(&run.run_id, refusal.category(), None));
                }
            },
            (None, None) => match self.agent.start(run, &title_of(run)) {
                Ok((session_id, tab_id)) => (session_id, tab_id, false),
                Err(StartError::NotStarted(error)) => {
                    log::warn!("scheduled run {}: start the agent: {error:#}", run.run_id);
                    return self.finish(failed(&run.run_id, AGENT_START_FAILED, None));
                }
                Err(StartError::SendFailed { session_id, tab_id, error }) => {
                    log::warn!("scheduled run {}: send the prompt: {error:#}", run.run_id);
                    self.agent.stop(&session_id, &tab_id);
                    return self.finish(failed(&run.run_id, AGENT_START_FAILED, Some((session_id, tab_id))));
                }
            },
        };
        let ids = Some((session_id.clone(), tab_id.clone()));
        if let Err(error) = self.store.put(&Record::Started { run_id: run.run_id.clone(), session_id: session_id.clone(), tab_id: tab_id.clone(), pipeline_id: pipeline_id.clone() }) {
            log::warn!("record the scheduled run's tab: {error:#}");
        }
        let started = Report { run_id: run.run_id.clone(), outcome: "started".into(), category: None, session_id: Some(session_id.clone()), tab_id: Some(tab_id.clone()), pipeline_id: None };
        let mut launching = Some(launching);
        let sent = Instant::now();
        let sent_at = chrono::Utc::now();
        let mut next_beat = sent;
        // Since when the turn has waited at a permission request with
        // nobody attached who could answer it.
        let mut unanswered: Option<Instant> = None;
        // The same for a ticket's author, by what it asked.
        let mut asked: Option<(String, Instant)> = None;
        // Whatever ends the run, its agent process ends with it: a workspace
        // people keep up would otherwise collect one idle CLI per run. The
        // transcript and the resume state stay, so the tab can be continued.
        // An agent that was running in the tab before the run is left as it
        // was. `stopped`: it is already gone.
        // A ticket whose run ends here has nobody it could be handed to.
        let over = |stopped: bool, report: Report| {
            self.give_up(pipeline_id.as_deref());
            if !stopped && !kept_running {
                self.agent.stop(&session_id, &tab_id);
            }
            self.finish(report)
        };
        // The agent is left running: its pipeline may be asking it something already.
        let hand_over = |pipeline_id: &str| {
            let report = handed_over(&run.run_id, session_id.clone(), tab_id.clone(), pipeline_id.to_string());
            self.begin_ticket(&report);
            self.finish(report)
        };
        loop {
            let now = Instant::now();
            if now >= next_beat {
                next_beat = now + self.timing.heartbeat;
                match self.api.report(&started) {
                    // The run is over on the server (the schedule was paused
                    // or deleted, or it gave up waiting): the turn ends here.
                    Ok(Reported::Settled(state)) => {
                        log::info!("scheduled run {}: {state} on the server; ending its turn", run.run_id);
                        self.give_up(pipeline_id.as_deref());
                        if !self.end_turn(&session_id, &tab_id) && !kept_running {
                            self.agent.stop(&session_id, &tab_id);
                        }
                        return self.store.clear();
                    }
                    // Scheduled runs were turned off under a running turn:
                    // the turn goes on to its end or its limit, as the
                    // server's own timeout does.
                    Ok(Reported::Accepted | Reported::NotOffered) => {}
                    Err(error) => log::warn!("scheduled run {}: report started: {error}", run.run_id),
                }
            }
            let category = match self.agent.turn(&session_id, &tab_id) {
                Turn::Running => {
                    launching = None;
                    if let Some(id) = pipeline_id.as_deref() {
                        // What it needs waits for a person with the pipeline; the run has not failed.
                        if self.ended_unanswered(id, &tab_id, &mut asked) {
                            log::warn!("scheduled run {}: its ticket's author needs a person and nobody is attached; its turn was ended", run.run_id);
                            return hand_over(id);
                        }
                    } else if self.agent.awaiting_approval(&session_id, &tab_id) && !(self.approver)() {
                        let since = *unanswered.get_or_insert_with(Instant::now);
                        if since.elapsed() >= self.timing.approval_grace {
                            log::warn!("scheduled run {}: stopped at a permission request with nobody to answer it; ending its turn", run.run_id);
                            let stopped = self.end_turn(&session_id, &tab_id);
                            return over(stopped, failed(&run.run_id, NEEDS_APPROVAL, ids));
                        }
                    } else {
                        unanswered = None;
                    }
                    None
                }
                Turn::Pending if sent.elapsed() < self.timing.start_grace => None,
                Turn::Pending => Some((AGENT_START_FAILED, false)),
                // Finished or stopped by a person in the workspace: what comes
                // next is the pipeline's to say.
                Turn::Ended(TurnStatus::Ok | TurnStatus::Aborted) if pipeline_id.is_some() => return hand_over(pipeline_id.as_deref().unwrap_or_default()),
                // Suspended with its memory in the middle of this turn, the
                // workspace woke to an agent without a connection. That is no
                // failure of the ticket's: the pipeline takes the turn up
                // again, as it does after a restart, or says why it cannot.
                Turn::Ended(TurnStatus::Error) | Turn::Exited if pipeline_id.is_some() && self.pipelines.slept_since(sent_at) => return hand_over(pipeline_id.as_deref().unwrap_or_default()),
                Turn::Ended(TurnStatus::Ok) => {
                    return over(false, Report { outcome: "completed".into(), ..started });
                }
                Turn::Ended(TurnStatus::Error) => Some((AGENT_FAILED, false)),
                // Someone stopped the turn, or removed its tab.
                Turn::Ended(TurnStatus::Aborted) => Some((CANCELED, false)),
                Turn::Gone => Some((CANCELED, true)),
                Turn::Exited => Some((AGENT_EXITED, true)),
            };
            if let Some((category, stopped)) = category {
                return over(stopped, failed(&run.run_id, category, ids));
            }
            if Instant::now() >= deadline {
                log::warn!("scheduled run {}: over its {} minutes; ending its turn", run.run_id, run.max_run_minutes);
                let stopped = self.end_turn(&session_id, &tab_id);
                return over(stopped, failed(&run.run_id, TIMED_OUT, ids));
            }
            drop(launching.take_if(|_| sent.elapsed() >= self.timing.start_grace));
            std::thread::sleep(self.timing.tick);
        }
    }

    /// Start a ticket once its repository is there, or the report to end the run with.
    fn start_ticket(&self, run: &Run, job: &Job<'_>, deadline: Instant) -> Result<StartedTicket, Box<Report>> {
        // Not after the agent's turn, which somebody pays for. An old one is
        // waited out like none: an image may bring it, and the right one comes.
        let mut missing_since = Instant::now();
        while let Err(error) = self.agent.github_cli() {
            if missing_since.elapsed() >= self.timing.github_cli_grace || Instant::now() >= deadline {
                log::error!("scheduled run {}: its ticket could not be handed in: {error:#}", run.run_id);
                return Err(Box::new(failed(&run.run_id, GITHUB_CLI_MISSING, None)));
            }
            std::thread::sleep(self.timing.tick);
        }
        missing_since = Instant::now();
        let place = loop {
            let why = match self.agent.checkout(job) {
                Ok(place) => break place,
                Err(Unready::BeingSetUp) => {
                    missing_since = Instant::now();
                    "the workspace was still being set up".to_string()
                }
                Err(Unready::Missing(why)) => why,
            };
            if missing_since.elapsed() >= self.timing.checkout_grace || Instant::now() >= deadline {
                log::warn!("scheduled run {}: no checkout for its ticket: {why}", run.run_id);
                return Err(Box::new(failed(&run.run_id, PROJECT_UNAVAILABLE, None)));
            }
            std::thread::sleep(self.timing.tick);
        };
        self.agent.start_ticket(run, job, &place).map_err(|error| {
            self.give_up(self.pipelines.of_run(&run.run_id).as_deref());
            Box::new(match error {
                StartError::NotStarted(error) => {
                    log::warn!("scheduled run {}: start its ticket: {error:#}", run.run_id);
                    failed(&run.run_id, AGENT_START_FAILED, None)
                }
                StartError::SendFailed { session_id, tab_id, error } => {
                    log::warn!("scheduled run {}: send its ticket: {error:#}", run.run_id);
                    self.agent.stop(&session_id, &tab_id);
                    failed(&run.run_id, AGENT_START_FAILED, Some((session_id, tab_id)))
                }
            })
        })
    }

    /// End the turn of a ticket's author once it needs a person and nobody
    /// has come for as long as anybody is given. Returns whether it was ended.
    fn ended_unanswered(&self, pipeline_id: &str, tab_id: &str, waiting: &mut Option<(String, Instant)>) -> bool {
        let pipeline = if (self.approver)() { None } else { self.pipelines.get(pipeline_id).ok().flatten() };
        let asked = pipeline.map(|pipeline| self.pipelines.asked(&pipeline)).unwrap_or_default().into_iter().find(|asked| asked.tab_id == tab_id);
        let Some(asked) = asked else {
            *waiting = None;
            return false;
        };
        let since = match waiting {
            Some((request, since)) if *request == asked.request_id => *since,
            _ => waiting.insert((asked.request_id.clone(), Instant::now())).1,
        };
        if !asked.at_once && since.elapsed() < self.timing.approval_grace {
            return false;
        }
        self.pipelines.unanswered(&asked);
        true
    }

    /// The run ends without its pipeline, if it has one: once the server lets
    /// go of the ticket, somebody else may start on it.
    fn give_up(&self, pipeline_id: Option<&str>) {
        if let Some(id) = pipeline_id {
            self.pipelines.end(id, "The automation's run has ended, so nothing further happens here.");
        }
    }

    /// On record before the server is told, so that a restart in between
    /// still knows whom to report on.
    fn begin_ticket(&self, report: &Report) {
        if let Some(id) = &report.pipeline_id {
            if let Err(error) = self.tickets.begin(&report.run_id, id) {
                log::error!("record the ticket's run: {error:#}");
            }
        }
    }

    /// The server has answered a run's last report.
    fn reported(&self, report: &Report, outcome: &Reported) {
        if report.outcome == HANDED_OVER {
            match outcome {
                Reported::Accepted => {
                    if let Err(error) = self.tickets.handed_over(&report.run_id) {
                        // Told again by the next pass, which the server takes once more.
                        return log::error!("record that the ticket was handed over: {error:#}");
                    }
                }
                Reported::Settled(state) => {
                    log::info!("scheduled run {}: {state} on the server before its ticket was handed over", report.run_id);
                    self.give_up(report.pipeline_id.as_deref());
                    self.tickets.clear();
                }
                Reported::NotOffered => return,
            }
        }
        self.store.clear();
    }

    /// Why `run` is not started, as the category the server is told.
    fn refusal(&self, run: &Run) -> Option<&'static str> {
        match run.job() {
            Err(category) => return Some(category),
            // One ticket at a time: this workspace has one branch to work on.
            Ok(Some(_)) if self.tickets.get().is_some() => return Some(RUNTIME_ERROR),
            // It would stop at its first command with nobody there, or change nothing.
            Ok(Some(_)) if run.mode.as_deref().is_some_and(|mode| mode == "plan" || ticket::asks_about_everything(mode)) => return Some(RUNTIME_ERROR),
            Ok(_) => {}
        }
        if !valid_agent(&run.agent) || run.prompt.trim().is_empty() || run.prompt.len() > MAX_PROMPT_BYTES || run.prompt.contains('\0') {
            return Some(RUNTIME_ERROR);
        }
        // A tab started without a mode runs in bypass permissions, so a run
        // that names none, or one this runtime does not know, is not started.
        if !run.mode.as_deref().is_some_and(|mode| MODES.contains(&mode)) {
            return Some(RUNTIME_ERROR);
        }
        if !self.root.is_dir() {
            return Some(PROJECT_UNAVAILABLE);
        }
        if let Err(refusal) = super::slash::check(&run.prompt, &run.agent, Some(&self.root)) {
            return Some(refusal.category());
        }
        if !self.agent.available(&run.agent, run.model.as_deref().unwrap_or_default()) {
            return Some(AGENT_UNAVAILABLE);
        }
        // A prompt sent to an agent at its sign-in screen is never read.
        if self.agent.sign_in_required(&run.agent) {
            return Some(CREDENTIAL_REQUIRED);
        }
        None
    }

    /// Interrupt the turn; an agent that has not ended it after the grace
    /// is stopped. Returns whether the agent was stopped.
    fn end_turn(&self, session_id: &str, tab_id: &str) -> bool {
        self.agent.interrupt(session_id, tab_id);
        let asked = Instant::now();
        while matches!(self.agent.turn(session_id, tab_id), Turn::Running | Turn::Pending) {
            if asked.elapsed() >= self.timing.interrupt_grace {
                self.agent.stop(session_id, tab_id);
                return true;
            }
            std::thread::sleep(self.timing.tick.min(self.timing.interrupt_grace));
        }
        false
    }

    /// Record the end durably, then report it. A report that does not get
    /// through stays on record for the next pass.
    fn finish(&self, mut report: Report) {
        if let Err(error) = self.store.put(&Record::Done { report: report.clone() }) {
            log::error!("record the scheduled run's end: {error:#}");
        }
        for attempt in 1..=REPORT_ATTEMPTS {
            match self.api.report(&report) {
                // No server to tell right now: the record waits.
                Ok(Reported::NotOffered) => return log::warn!("scheduled run {}: the server takes no reports now; {} stays on record", report.run_id, report.outcome),
                // A server from before one of these categories refuses a
                // report that names it, as it refuses any malformed one. The
                // run is then reported in words it knows: as stopped, which
                // it was, or as this workspace's failure.
                Err(CallError::Rejected) if matches!(report.category.as_deref(), Some(NEEDS_APPROVAL | GITHUB_CLI_MISSING)) => {
                    report.category = Some(if report.category.as_deref() == Some(NEEDS_APPROVAL) { CANCELED } else { RUNTIME_ERROR }.into());
                    if let Err(error) = self.store.put(&Record::Done { report: report.clone() }) {
                        log::error!("record the scheduled run's end: {error:#}");
                    }
                }
                Ok(outcome) => {
                    log::info!("scheduled run {}: {} {}: {outcome:?}", report.run_id, report.outcome, report.category.as_deref().unwrap_or(""));
                    return self.reported(&report, &outcome);
                }
                Err(error) => {
                    log::warn!("scheduled run {}: report {}: {error}", report.run_id, report.outcome);
                    if attempt < REPORT_ATTEMPTS {
                        std::thread::sleep(self.timing.tick * attempt);
                    }
                }
            }
        }
    }
}

fn failed(run_id: &str, category: &str, ids: Option<(String, String)>) -> Report {
    let (session_id, tab_id) = ids.unzip();
    Report { run_id: run_id.into(), outcome: "failed".into(), category: Some(category.into()), session_id, tab_id, pipeline_id: None }
}

fn handed_over(run_id: &str, session_id: String, tab_id: String, pipeline_id: String) -> Report {
    Report { run_id: run_id.into(), outcome: HANDED_OVER.into(), category: None, session_id: Some(session_id), tab_id: Some(tab_id), pipeline_id: Some(pipeline_id) }
}

/// A number in `0..1` for spreading waits.
fn jitter() -> f64 {
    use rand_core::RngCore;
    f64::from(rand_core::OsRng.next_u32()) / f64::from(u32::MAX)
}

fn title_of(run: &Run) -> String {
    let line = run.name.lines().next().unwrap_or("").trim();
    if line.is_empty() {
        "Scheduled task".into()
    } else if line.chars().count() > 80 {
        format!("{}…", line.chars().take(79).collect::<String>())
    } else {
        line.to_string()
    }
}

/// The tab a run starts: the schedule's agent, model, effort and mode.
pub(crate) fn new_tab(run: &Run) -> crate::session_ops::NewTab {
    crate::session_ops::NewTab { transport: Default::default(),
        harness: run.agent.clone(),
        model: run.model.clone().unwrap_or_default(),
        effort: run.effort.clone(),
        permission_mode: run.mode.clone(),
    }
}

/// The tab of the run in hand, and how its turn ended once it has.
type Watched = Arc<Mutex<Option<(String, Option<TurnStatus>)>>>;

/// The agent tab, created the way `session.create` creates one.
pub struct ManagerAgent {
    manager: crate::session::SessionManager,
    sink: Arc<dyn crate::sink::EventSink>,
    root: String,
    agents: std::sync::Weak<super::CloudAgents>,
    watched: Watched,
    /// The pipelines of this workspace, which a ticket needs.
    host: Option<Arc<crate::issue_pipeline::host::LocalHost>>,
}

impl ManagerAgent {
    pub fn new(manager: crate::session::SessionManager, sink: Arc<dyn crate::sink::EventSink>, root: String, agents: std::sync::Weak<super::CloudAgents>) -> Self {
        let watched = Watched::default();
        let seen = watched.clone();
        sink.listen(
            "agent_event",
            Box::new(move |payload| {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Event {
                    tab_id: String,
                    payload: Tagged,
                }
                #[derive(Deserialize)]
                struct Tagged {
                    #[serde(rename = "type")]
                    kind: String,
                    #[serde(default)]
                    status: Option<TurnStatus>,
                }
                // Listeners run on the emitting thread, for every event of
                // every tab: nothing is parsed unless a run is waiting for
                // its turn to end and this could be that.
                if !payload.contains("turn_completed") || !matches!(*seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()), Some((_, None))) {
                    return;
                }
                let Ok(event) = serde_json::from_str::<Event>(payload) else { return };
                if event.payload.kind != "turn_completed" {
                    return;
                }
                let mut watched = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some((tab_id, ended @ None)) = watched.as_mut() {
                    if *tab_id == event.tab_id {
                        *ended = Some(event.payload.status.unwrap_or(TurnStatus::Error));
                    }
                }
            }),
        );
        Self { manager, sink, root, agents, watched, host: None }
    }

    pub fn with_pipelines(mut self, host: Arc<crate::issue_pipeline::host::LocalHost>) -> Self {
        self.host = Some(host);
        self
    }
}

impl Agent for ManagerAgent {
    fn available(&self, agent: &str, model: &str) -> bool {
        crate::harness::offered().into_iter().any(|harness| harness.id == agent && harness.available) && crate::harness::claude::models::validate(agent, model).is_ok()
    }

    fn sign_in_required(&self, agent: &str) -> bool {
        crate::cloud_grants::sign_in_required_at_launch(agent).is_some()
    }

    fn github_cli(&self) -> anyhow::Result<()> {
        crate::cloud_github::github_cli()
    }

    fn start(&self, run: &Run, title: &str) -> Result<(String, String), StartError> {
        let entry = crate::session_ops::create_session_blocking(
            &*self.sink,
            crate::session_ops::NewSession {
                parent: None,
                section_id: None,
                project_path: self.root.clone(),
                title: Some(title.to_string()),
                use_worktree: false,
                on_main: true,
                checkout_branch: None,
                checkout_pr: None,
                base_ref: None,
                worktree_name: None,
                issue: None,
                automation: None,
                cwd: None,
                tab: Some(new_tab(run)),
                orchestrate: false,
            },
        )
        .map_err(|error| StartError::NotStarted(anyhow!("{error}")))?;
        let tab = entry.tabs.first().cloned().ok_or_else(|| StartError::NotStarted(anyhow!("the new session has no tab")))?;
        *self.watched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((tab.id.clone(), None));
        if let Err(error) = self.manager.send(&entry.id, &tab.id, run.prompt.clone(), Vec::new()) {
            return Err(StartError::SendFailed { session_id: entry.id, tab_id: tab.id, error });
        }
        if let Some(agents) = self.agents.upgrade() {
            agents.changed(Some(&tab.id), true);
        }
        Ok((entry.id, tab.id))
    }

    fn checkout(&self, job: &Job<'_>) -> Result<PathBuf, Unready> {
        // One of them is the run's own hold.
        if crate::cloud_activity::launches() > 1 {
            return Err(Unready::BeingSetUp);
        }
        ticket::checkout(Path::new(&self.root), job).map_err(|error| Unready::Missing(format!("{error:#}")))
    }

    /// As a computer's automation starts a ticket (`automations::start_run`):
    /// the session has the issue, the pipeline is there before the author
    /// hears of it, and the prompt ends with how the work is handed over.
    fn start_ticket(&self, run: &Run, job: &Job<'_>, place: &Path) -> Result<StartedTicket, StartError> {
        let not_started = |error: anyhow::Error| StartError::NotStarted(error);
        let host = self.host.as_deref().ok_or_else(|| not_started(anyhow!("this runtime has no pipelines")))?;
        let prompt = job.prompt(&run.agent, &run.prompt, place);
        // The ticket's text went through this already. Nothing is sent on trust.
        if let Err(refusal) = super::slash::check(&prompt, &run.agent, Some(place)) {
            return Err(not_started(anyhow!("the prompt would do something by itself ({})", refusal.category())));
        }
        let entry = crate::session_ops::create_session_from_outside(
            &*self.sink,
            crate::session_ops::NewSession {
                parent: None,
                section_id: None,
                project_path: self.root.clone(),
                title: Some(job.title()),
                use_worktree: false,
                on_main: true,
                checkout_branch: None,
                checkout_pr: None,
                base_ref: None,
                worktree_name: None,
                issue: Some(job.ticket.reference(place)),
                automation: None,
                cwd: (place != Path::new(&self.root)).then(|| place.to_string_lossy().into_owned()),
                tab: Some(new_tab(run)),
                orchestrate: false,
            },
            &(&job.ticket.reference(place)).into(),
        )
        .map_err(|error| not_started(anyhow!("{error}")))?;
        let tab = entry.tabs.first().cloned().ok_or_else(|| not_started(anyhow!("the new session has no tab")))?;
        crate::store::environment::prepare_unattended(&entry.cwd, None).map_err(not_started)?;
        let pipeline = crate::issue_pipeline::engine::start_ticket(host, &entry.id, &tab.id, job.ticket_run(&run.run_id), job.autopilot.max_review_rounds, &job.ticket.text(place)).map_err(not_started)?;
        // The automation's own words: `prompt` has the ticket's in it.
        if let Err(error) = crate::issue_pipeline::engine::keep_task(host, &pipeline.id, &run.prompt) {
            log::warn!("keep the automation's instruction for the reviewer: {error:#}");
        }
        *self.watched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((tab.id.clone(), None));
        if let Err(error) = self.manager.send(&entry.id, &tab.id, prompt, Vec::new()) {
            return Err(StartError::SendFailed { session_id: entry.id, tab_id: tab.id, error });
        }
        if let Err(error) = crate::issue_pipeline::engine::ticket_begun(host, &pipeline.id) {
            // It then waits for a person after a restart, instead of going on by itself.
            log::warn!("record that the ticket reached its author: {error:#}");
        }
        if let Some(agents) = self.agents.upgrade() {
            agents.changed(Some(&tab.id), true);
        }
        Ok(StartedTicket { session_id: entry.id, tab_id: tab.id, pipeline_id: pipeline.id })
    }

    fn send_into(&self, run: &Run, session_id: &str, tab_id: &str) -> Result<bool, TargetError> {
        let entry = crate::store::index::get(session_id).map_err(|_| TargetError::Gone)?;
        let tab = entry.tab(tab_id).ok_or(TargetError::Gone)?;
        // A mode someone asked for in the tab counts too: it applies at the
        // agent's next start, which this prompt may be. Bypass permissions on
        // the tab is accepted only when the run itself explicitly asked for it.
        let run_mode = run.mode.as_deref();
        let mode_allowed = |mode: &str| MODES.contains(&mode) && (mode != crate::harness::settings::BYPASS_MODE || run_mode == Some(crate::harness::settings::BYPASS_MODE));
        let modes = [Some(tab.permission_mode.as_str()), tab.requested_permission_mode.as_deref()];
        if tab.harness != run.agent || tab.by_hand() || !run_mode.is_some_and(|mode| MODES.contains(&mode)) || !modes.into_iter().flatten().all(mode_allowed) {
            return Err(TargetError::Unfit);
        }
        if self.manager.turn_open(session_id, tab_id) || self.manager.switching_route(session_id, tab_id) || self.awaiting_approval(session_id, tab_id) {
            return Err(TargetError::Busy);
        }
        if self.manager.sign_in_required(session_id, tab_id, &tab.harness).is_some() {
            return Err(TargetError::SignInRequired);
        }
        let running = self.manager.is_running(session_id, tab_id);
        *self.watched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((tab_id.to_string(), None));
        if let Err(error) = self.manager.send(session_id, tab_id, run.prompt.clone(), Vec::new()) {
            *self.watched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
            if !running {
                self.stop(session_id, tab_id);
            }
            return Err(TargetError::NotSent(error));
        }
        if let Some(agents) = self.agents.upgrade() {
            agents.changed(Some(tab_id), true);
        }
        Ok(running)
    }

    fn turn(&self, session_id: &str, tab_id: &str) -> Turn {
        let ended = self.watched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_ref().filter(|(watched, _)| watched == tab_id).and_then(|(_, ended)| *ended);
        if let Some(status) = ended {
            return Turn::Ended(status);
        }
        // Asked every tick: the session index is read only once the turn
        // is no longer open (a removed tab's turn is closed with it).
        if self.manager.turn_open(session_id, tab_id) {
            return Turn::Running;
        }
        if !crate::store::index::get(session_id).is_ok_and(|entry| entry.tab(tab_id).is_some()) {
            Turn::Gone
        } else if self.manager.is_running(session_id, tab_id) {
            Turn::Pending
        } else {
            Turn::Exited
        }
    }

    fn awaiting_approval(&self, session_id: &str, tab_id: &str) -> bool {
        self.manager.pending_permissions().iter().any(|pending| pending.session_id == session_id && pending.tab_id == tab_id)
    }

    fn interrupt(&self, session_id: &str, tab_id: &str) {
        if let Err(error) = self.manager.interrupt(session_id, tab_id) {
            log::warn!("interrupt the scheduled run's turn: {error:#}");
        }
    }

    fn stop(&self, session_id: &str, tab_id: &str) {
        if let Err(error) = self.manager.stop(session_id, tab_id) {
            log::warn!("stop the scheduled run's agent: {error:#}");
        }
    }
}

#[cfg(test)]
#[path = "scheduled_tests.rs"]
mod tests;
