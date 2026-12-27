//! A run that carries a ticket: what the server hands over with it, and what
//! it is told until the ticket's pipeline has ended.
//!
//! The run is claimed like any scheduled one (`scheduled`). Its first turn
//! belongs to a session with the ticket attached and a pipeline of its own
//! (`issue_pipeline::ticket`), and when that turn ends the pipeline has the
//! work. From then on [`Keeper`] tells the server how it stands, so that the
//! workspace can be suspended while it waits and woken when it may go on, and
//! ends a turn that waits for an answer nobody is there to give.
//!
//! `ticket-run.json` names the run, its pipeline and the number of the last
//! report. It holds none of the ticket's text, and is written before a report
//! is sent: a number is never used twice, whatever becomes of the report.
//!
//! The ticket's text is somebody else's. It is quoted to the agents as data
//! and chooses nothing here: agent, mode, repository, branch and settings
//! come from the automation.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::api::{CallError, HttpMailboxApi};
use super::launch::{valid_branch, Checkout, GitCheckout, Repository};
use crate::issue_pipeline::host::LocalHost;
use crate::issue_pipeline::ticket::{asks_again, MergeAnswer, MergeAsk, Needs, Status, TicketRun, FOR_SERVER};
use crate::issue_pipeline::{awake, engine, store, Pipeline};
use crate::session::SessionManager;
use crate::store::index::IssueRef;

const FILE: &str = "ticket-run.json";
const STATUS_PATH: &str = "/v1/cloud-workspace-bootstrap/ticket-run/status";
const MERGE_PATH: &str = "/v1/cloud-workspace-bootstrap/ticket-run/merge";
/// The server reads every check and every changed file before it answers.
const MERGE_TIMEOUT: Duration = Duration::from_secs(60);
/// A title as GitHub allows it, and room for a body the server cut at 16 KB.
const MAX_TITLE: usize = 1024;
const MAX_BODY_BYTES: usize = 32 * 1024;
const MAX_URL: usize = 2048;
/// The longest question of an agent's that is shown with a stop.
const MAX_QUESTION: usize = 160;

// ---- what the server hands over ----------------------------------------------

/// `issue` of a claimed run. No `Debug`: a ticket's text stays out of logs.
#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Ticket {
    pub provider: String,
    pub number: u64,
    pub identifier: String,
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub body: Option<String>,
}

/// `autopilot` of a claimed run: the automation's settings for its pipeline.
/// Settings only the server goes by (the checks it wants to see) may be among
/// them, so what is not known here is passed over.
#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Autopilot {
    pub merge: String,
    pub merge_method: String,
    pub max_review_rounds: u32,
    #[serde(default)]
    pub local_check_command: Option<String>,
    #[serde(default)]
    pub accept_local_checks: bool,
    #[serde(default)]
    pub protected_paths: Vec<String>,
}

#[derive(Clone, Deserialize, PartialEq)]
pub struct RepositoryName {
    pub owner: String,
    pub name: String,
}

/// A ticket run whose parts are all there and make sense together.
#[derive(Clone, Copy)]
pub struct Job<'a> {
    pub ticket: &'a Ticket,
    pub autopilot: &'a Autopilot,
    /// The branch the server gave this run, and merges a pull request from.
    pub work_branch: &'a str,
    pub repository: &'a RepositoryName,
}

/// Why a run is not taken as a ticket's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// The payload does not add up.
    Malformed,
    /// It does not say where the work is to be done, and that is not guessed.
    NoProject,
}

impl<'a> Job<'a> {
    /// `None` for a run without a ticket, which is an ordinary one.
    pub fn read(ticket: Option<&'a Ticket>, autopilot: Option<&'a Autopilot>, work_branch: Option<&'a str>, repository: Option<&'a RepositoryName>) -> Result<Option<Self>, Refused> {
        let (ticket, autopilot) = match (ticket, autopilot) {
            (None, None) => return Ok(None),
            (Some(ticket), Some(autopilot)) => (ticket, autopilot),
            // A ticket without its settings would be worked on by rules
            // nobody chose, and settings without a ticket have no work.
            _ => return Err(Refused::Malformed),
        };
        if !ticket.valid() || !autopilot.valid() {
            return Err(Refused::Malformed);
        }
        let (Some(work_branch), Some(repository)) = (work_branch, repository) else { return Err(Refused::NoProject) };
        if !valid_branch(work_branch) || !crate::issues::is_github_repo(&repository.full_name()) {
            return Err(Refused::Malformed);
        }
        Ok(Some(Self { ticket, autopilot, work_branch, repository }))
    }

    /// The settings as the pipeline keeps them.
    pub fn ticket_run(&self, run_id: &str) -> TicketRun {
        TicketRun {
            run_id: run_id.into(),
            verified: self.autopilot.merge == "verified",
            merge_method: self.autopilot.merge_method.clone(),
            local_check_command: self.autopilot.command().map(str::to_string),
            accept_local_checks: self.autopilot.accept_local_checks,
            protected_paths: self.autopilot.protected_paths.clone(),
            ..Default::default()
        }
    }

    pub fn title(&self) -> String {
        let title = format!("{} {}", self.ticket.identifier, self.ticket.title.split_whitespace().collect::<Vec<_>>().join(" "));
        if title.chars().count() > 80 { format!("{}…", title.chars().take(79).collect::<String>()) } else { title }
    }

    /// The first prompt: the automation's instruction with the ticket quoted
    /// in it, as a computer's automation quotes one, what the ticket may not
    /// decide, and how the work is handed over.
    pub fn prompt(&self, agent: &str, instruction: &str, project: &Path) -> String {
        use crate::automations::precheck::taint;
        let issue = self.ticket.issue(project);
        // The automation may place the parts itself. Whatever it leaves out, the text is there.
        let placed = ["{{body}}", "{{description}}"].iter().any(|token| instruction.contains(token));
        let template = if placed { instruction.to_string() } else { format!("{}\n\nThe ticket: {{{{identifier}}}} {{{{title}}}}\nLink: {{{{url}}}}\n\n{{{{body}}}}", instruction.trim_end()) };
        // Who wrote it is the server's to judge, and it did before it started
        // this run. Here the text is untrusted whoever that was.
        let policy = taint::TaintPolicy { untrusted_gate: taint::ExecutionGate::AutoExecute, ..Default::default() };
        let origin = taint::TriggerOrigin { source_kind: "github_issue", actor: None, origin: Some(&self.ticket.url), from_fork: false, external_webhook: false };
        let assessment = taint::classify_trigger_origin(&origin, &policy);
        let quoted = taint::annotate_prompt_with_taint(&crate::automations::issue_prompt(&template, &issue), &assessment);
        // The taint's note has an agent ask before it acts, which here would
        // ask nobody: the ticket's brief says what was approved already.
        use crate::issue_pipeline::prompts::{author_brief_with, for_ticket, ticket_brief};
        format!("{quoted}\n\n{}\n\n{}", ticket_brief(agent), for_ticket(&author_brief_with(false)))
    }
}

impl Ticket {
    fn valid(&self) -> bool {
        self.provider == "github"
            && self.number > 0
            && self.identifier == format!("#{}", self.number)
            && !self.title.trim().is_empty()
            && self.title.chars().count() <= MAX_TITLE
            // Only shown: the repository has a field of its own, so no host is asked for.
            && self.url.starts_with("https://")
            && self.url.len() <= MAX_URL
            && !self.url.chars().any(|ch| ch.is_whitespace() || ch.is_control())
            && self.body.as_ref().is_none_or(|body| body.len() <= MAX_BODY_BYTES)
    }

    /// The text, unable to make the agent's CLI attach a file of the machine's.
    pub fn text(&self, project: &Path) -> String {
        super::slash::without_outside_mentions(self.body.as_deref().unwrap_or_default(), Some(project))
    }

    fn safe_title(&self, project: &Path) -> String {
        let line = self.title.split_whitespace().collect::<Vec<_>>().join(" ");
        super::slash::without_outside_mentions(&line, Some(project))
    }

    pub fn reference(&self, project: &Path) -> IssueRef {
        IssueRef { provider: "github".into(), id: self.number.to_string(), identifier: self.identifier.clone(), title: self.safe_title(project), url: self.url.clone() }
    }

    fn issue(&self, project: &Path) -> crate::issues::Issue {
        crate::issues::Issue {
            provider: "github".into(),
            id: self.number.to_string(),
            node_id: None,
            identifier: self.identifier.clone(),
            number: self.number as i64,
            title: self.safe_title(project),
            url: self.url.clone(),
            state: "Open".into(),
            state_type: "open".into(),
            workflow_state_type: None,
            labels: Vec::new(),
            assignee: None,
            assignees: Vec::new(),
            updated_at: String::new(),
            body: Some(self.text(project)),
            team: None,
            priority_name: None,
            author_login: None,
        }
    }
}

impl Autopilot {
    fn command(&self) -> Option<&str> {
        self.local_check_command.as_deref().map(str::trim).filter(|command| !command.is_empty())
    }

    fn valid(&self) -> bool {
        let command = self.command();
        matches!(self.merge.as_str(), "person" | "verified")
            && matches!(self.merge_method.as_str(), "merge" | "squash" | "rebase")
            && (1..=5).contains(&self.max_review_rounds)
            && command.is_none_or(|command| command.chars().count() <= 500 && !command.chars().any(char::is_control))
            && (!self.accept_local_checks || command.is_some())
            && self.protected_paths.len() <= 20
            && self.protected_paths.iter().all(|path| path.chars().count() <= 200 && !path.chars().any(char::is_control))
    }
}

impl RepositoryName {
    pub fn full_name(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }
}

/// The checkout of the run's repository under `root`, on the run's branch.
/// Told by its origin, not by its folder: a workspace may hold several, and
/// one made from an image has them wherever the image put them.
pub fn checkout(root: &Path, job: &Job<'_>) -> anyhow::Result<PathBuf> {
    let wanted = job.repository.full_name();
    let found = super::launch::repositories_in(root).into_iter().find(|path| {
        crate::git::remote_url(path).and_then(|url| crate::issues::github_repo_from_url(&url)).is_some_and(|origin| origin.eq_ignore_ascii_case(&wanted))
    });
    let path = found.ok_or_else(|| anyhow!("no checkout of {wanted} is in this workspace"))?;
    if crate::git::default_branch(&path).as_deref() == Some(job.work_branch) {
        anyhow::bail!("{} is the repository's default branch, which nothing is worked on directly", job.work_branch);
    }
    let repository = Repository { owner: job.repository.owner.clone(), name: job.repository.name.clone(), path: path.to_string_lossy().into_owned(), base_ref: None, clone: None };
    // A claim that was cut off by a stop is prepared again in the same checkout.
    let unlocked = crate::issue_pipeline::locks::clear(&path, job.work_branch);
    if !unlocked.is_empty() { log::info!("removed what a git command left locked in {}: {}", path.display(), unlocked.join(", ")); }
    // As a launch does it: the branch is switched to if it is there, else cut from where the checkout is.
    GitCheckout::default().prepare(&repository, job.work_branch)?;
    // The workspace writes to the ticket's repository and to no other, a
    // submodule's included. A commit made in one stays here, and a branch
    // pointing at it would go out without a word: its checks could not even
    // fetch it, and no fix in this repository would help. So git refuses such
    // a push, whoever makes it, and the pipeline stops with the folder's name.
    // Git asks the submodule's remote branches only: a release tag that is on
    // none of them is refused as well, and a person sends that one.
    if let Err(error) = crate::git::run(&path, &["config", "push.recurseSubmodules", "check"]) {
        log::warn!("have pushes from {} look at its submodules: {error:#}", path.display());
    }
    name_commits(&path)?;
    Ok(path)
}

/// Whom Git names in a ticket's commits where nobody has said. The address is
/// nobody's, so no account on GitHub is shown beside them.
const COMMITTER: [(&str, &str); 2] = [("user.name", "TerminalX"), ("user.email", "noreply@terminalx.invalid")];

/// A cloud machine has no name for Git, and without one every commit an agent
/// makes there fails. One that is set stays, whether it comes with the image,
/// from the environment's install script or in the repository.
fn name_commits(checkout: &Path) -> anyhow::Result<()> {
    let set = |key: &str| crate::git::run(checkout, &["config", "--get", key]).is_ok_and(|value| !value.trim().is_empty());
    if COMMITTER.iter().all(|(key, _)| set(key)) { return Ok(()); }
    for (key, value) in COMMITTER {
        crate::git::run(checkout, &["config", key, value]).map_err(|error| anyhow!("give Git a name for the ticket's commits: {error:#}"))?;
    }
    Ok(())
}

// ---- the server ----------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum StatusAnswer {
    /// `sleep_after`: the workspace is suspended after this long, unless something happens.
    Taken { sleep_after: Option<Duration> },
    /// The run is over on the server (`409`).
    Settled(String),
    /// This server takes no such reports right now (`404`).
    NotOffered,
}

pub trait TicketApi: Send + Sync {
    fn status(&self, status: &Status) -> Result<StatusAnswer, CallError>;
    fn merge(&self, ask: &MergeAsk) -> Result<MergeAnswer, CallError>;
}

fn state_of(body: &Value) -> String {
    body.get("state").and_then(Value::as_str).unwrap_or("settled").chars().take(64).collect()
}

fn code_of(body: &Value) -> &str {
    body.get("error").and_then(Value::as_str).unwrap_or("")
}

impl TicketApi for HttpMailboxApi {
    fn status(&self, status: &Status) -> Result<StatusAnswer, CallError> {
        let body = serde_json::to_value(status).map_err(|error| CallError::Transient(anyhow!("ticket status: {error}")))?;
        match self.call("POST", STATUS_PATH, Some(body))? {
            (200, body) => Ok(StatusAnswer::Taken { sleep_after: body.get("sleepAfterSeconds").and_then(Value::as_u64).map(Duration::from_secs) }),
            (409, body) => Ok(StatusAnswer::Settled(state_of(&body))),
            (404, _) => Ok(StatusAnswer::NotOffered),
            (status, body) => Err(CallError::Transient(anyhow!("ticket status: HTTP {status} {}", code_of(&body)))),
        }
    }

    /// Only an answer that says `merged` is one. What this runtime cannot
    /// read is a wait, and what did not arrive is an error, which the
    /// pipeline settles by reading the pull request.
    fn merge(&self, ask: &MergeAsk) -> Result<MergeAnswer, CallError> {
        let body = serde_json::to_value(ask).map_err(|error| CallError::Transient(anyhow!("ticket merge: {error}")))?;
        match self.call_within("POST", MERGE_PATH, Some(body), &[], MERGE_TIMEOUT)? {
            (200, body) => {
                let text = |name: &str| body.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
                let retry_after = Duration::from_secs(body.get("retryAfterSeconds").and_then(Value::as_u64).unwrap_or(60));
                Ok(match text("outcome").as_str() {
                    "merged" => MergeAnswer::Merged,
                    "wait" => MergeAnswer::Wait { what: Some(text("for")).filter(|what| !what.is_empty() && what.len() <= 64).unwrap_or_else(|| FOR_SERVER.into()), retry_after },
                    "person" => MergeAnswer::Person { reason: text("reason"), text: text("text") },
                    other => {
                        log::warn!("ticket merge: unknown outcome {other:?}; nothing is concluded from it");
                        MergeAnswer::Wait { what: FOR_SERVER.into(), retry_after }
                    }
                })
            }
            (409, body) => Ok(MergeAnswer::Settled(state_of(&body))),
            (status, body) => Err(CallError::Transient(anyhow!("ticket merge: HTTP {status} {}", code_of(&body)))),
        }
    }
}

// ---- the run in hand -------------------------------------------------------------

/// `ticket-run.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Open {
    pub run_id: String,
    pub pipeline_id: String,
    /// The server knows that the pipeline has the work. Before that it would
    /// not know what to make of a report about it.
    #[serde(default)]
    pub handed_over: bool,
    /// The number of the last report sent.
    #[serde(default)]
    pub seq: u64,
}

/// The ticket this workspace works on, kept on disk and shared by the runner
/// that starts it and the keeper that reports on it.
pub struct TicketStore {
    path: PathBuf,
    open: Mutex<Option<Open>>,
}

impl TicketStore {
    pub fn open(dir: &Path) -> Self {
        let path = dir.join(FILE);
        let open = std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Self { path, open: Mutex::new(open) }
    }

    pub fn get(&self) -> Option<Open> {
        self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    fn put(&self, slot: &mut Option<Open>, open: Open) -> anyhow::Result<()> {
        crate::cloud_bootstrap::write_durable(&self.path, &serde_json::to_vec(&open)?)?;
        *slot = Some(open);
        Ok(())
    }

    /// The pipeline has the run's work. Said again after a restart, it keeps its numbers.
    pub fn begin(&self, run_id: &str, pipeline_id: &str) -> anyhow::Result<()> {
        let mut slot = self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.as_ref().is_some_and(|open| open.run_id == run_id) {
            return Ok(());
        }
        self.put(&mut slot, Open { run_id: run_id.into(), pipeline_id: pipeline_id.into(), handed_over: false, seq: 0 })
    }

    pub fn handed_over(&self, run_id: &str) -> anyhow::Result<()> {
        let mut slot = self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        match slot.clone().filter(|open| open.run_id == run_id) {
            Some(open) => self.put(&mut slot, Open { handed_over: true, ..open }),
            None => Ok(()),
        }
    }

    /// The number for the next report, on disk before it is used.
    fn next_seq(&self) -> anyhow::Result<u64> {
        let mut slot = self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let open = slot.clone().ok_or_else(|| anyhow!("no ticket is open here"))?;
        let seq = open.seq + 1;
        self.put(&mut slot, Open { seq, ..open })?;
        Ok(seq)
    }

    pub fn clear(&self) {
        *self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        if let Err(error) = std::fs::remove_file(&self.path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!("remove the ticket run's record: {error}");
            }
        }
    }
}

// ---- its pipeline ------------------------------------------------------------------

/// Something an agent of the pipeline's needs a person for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asked {
    pub session_id: String,
    pub tab_id: String,
    pub request_id: String,
    /// What the pipeline stops with, in full.
    pub why: String,
    /// Waiting for somebody to come changes nothing about it.
    pub at_once: bool,
}

/// The pipeline of a ticket, as far as the runner and the keeper need it.
/// The real one is [`EnginePipelines`]; tests stand in.
pub trait Pipelines: Send + Sync {
    /// `Ok(None)` only when it is certain that there is none.
    fn get(&self, id: &str) -> anyhow::Result<Option<Pipeline>>;
    fn of_run(&self, run_id: &str) -> Option<String>;
    /// Whether a step is under way (a push, a merge being asked for).
    fn in_step(&self) -> bool;
    /// Whether the workspace slept since `from`: a turn that breaks after
    /// that is taken up again, or left to a person.
    fn slept_since(&self, from: chrono::DateTime<chrono::Utc>) -> bool;
    /// What its agents wait for a person to answer.
    fn asked(&self, pipeline: &Pipeline) -> Vec<Asked>;
    /// End the turn that asked, and stop the pipeline with what it asked.
    fn unanswered(&self, asked: &Asked);
    /// Nothing further happens to the ticket: the pipeline stops, and so does a turn of its agents.
    fn end(&self, id: &str, why: &str);
}

pub struct EnginePipelines {
    pub host: Arc<LocalHost>,
    pub manager: SessionManager,
}

impl EnginePipelines {
    /// Interrupt a turn. An agent that does not end it in half a minute is stopped.
    fn end_turn(&self, session_id: &str, tab_id: &str) {
        if !self.manager.turn_open(session_id, tab_id) {
            return;
        }
        if let Err(error) = self.manager.interrupt(session_id, tab_id) {
            log::warn!("interrupt a turn of the ticket's: {error:#}");
        }
        let asked = Instant::now();
        while self.manager.turn_open(session_id, tab_id) {
            if asked.elapsed() >= Duration::from_secs(30) {
                if let Err(error) = self.manager.stop(session_id, tab_id) {
                    log::warn!("stop an agent of the ticket's: {error:#}");
                }
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

impl Pipelines for EnginePipelines {
    fn get(&self, id: &str) -> anyhow::Result<Option<Pipeline>> {
        Ok(store::list()?.into_iter().find(|pipeline| pipeline.id == id))
    }

    fn of_run(&self, run_id: &str) -> Option<String> {
        store::list().ok()?.into_iter().find(|pipeline| pipeline.ticket_run.as_ref().is_some_and(|ticket| ticket.run_id == run_id)).map(|pipeline| pipeline.id)
    }

    fn in_step(&self) -> bool {
        engine::steps_running() > 0
    }

    fn slept_since(&self, from: chrono::DateTime<chrono::Utc>) -> bool {
        awake::slept_since(from)
    }

    fn asked(&self, pipeline: &Pipeline) -> Vec<Asked> {
        let fallen_back = [Some(&pipeline.author), pipeline.reviewer.as_ref(), pipeline.resolver.as_ref()].into_iter().flatten().filter(|who| {
            let mode = crate::store::index::get(&who.session_id).ok().and_then(|session| session.tab(&who.tab_id).map(|tab| tab.permission_mode.clone()));
            mode.is_some_and(|mode| asks_about_everything(&mode)) && self.manager.turn_open(&who.session_id, &who.tab_id)
        });
        let fallen_back = fallen_back.map(|who| Asked { session_id: who.session_id.clone(), tab_id: who.tab_id.clone(), request_id: "mode".into(), why: CANNOT_WORK_ALONE.into(), at_once: true });
        let pending = self.manager.pending_permissions_now().into_iter().filter(|pending| pipeline.role_of(&pending.session_id, &pending.tab_id).is_some()).map(|pending| Asked {
            why: nobody_answered(&question(&pending.tool_name, &pending.input)),
            session_id: pending.session_id,
            tab_id: pending.tab_id,
            request_id: pending.request_id,
            at_once: false,
        });
        // What the CLI asks in its terminal by itself, which no hook tells.
        let on_screen = [Some(&pipeline.author), pipeline.reviewer.as_ref(), pipeline.resolver.as_ref()].into_iter().flatten().filter_map(|who| {
            let prompt = self.manager.question_in_turn(&who.session_id, &who.tab_id)?;
            Some(Asked { session_id: who.session_id.clone(), tab_id: who.tab_id.clone(), why: nobody_answered(&screen_question(&prompt)), request_id: prompt.id, at_once: false })
        });
        fallen_back.chain(pending).chain(on_screen).collect()
    }

    fn unanswered(&self, asked: &Asked) {
        self.end_turn(&asked.session_id, &asked.tab_id);
        engine::turn_unanswered(&*self.host, &asked.session_id, &asked.tab_id, &asked.why);
    }

    fn end(&self, id: &str, why: &str) {
        // Stopped first: the end of a turn then starts nothing.
        match engine::end_ticket(&*self.host, id, why) {
            Ok(pipeline) => {
                for who in [Some(&pipeline.author), pipeline.reviewer.as_ref(), pipeline.resolver.as_ref()].into_iter().flatten() {
                    self.end_turn(&who.session_id, &who.tab_id);
                }
            }
            Err(error) => log::error!("stop the ticket's pipeline {id}: {error:#}"),
        }
    }
}

/// What a turn is stopped with whose agent asks before every command.
const CANNOT_WORK_ALONE: &str = "This model cannot work without asking. Choose another one.";

/// Whether an agent in this mode asks before everything it does. No ticket is
/// started in one ([`super::scheduled`]): an agent found in it fell back to it
/// by itself, because the mode it was given is not there for its model or was
/// switched off, and it would ask at its first command and every one after.
///
/// Not `plan`: an agent may plan first by its own choice, in the middle of a
/// ticket. Where it then wants its plan approved, that is a question like any other.
pub fn asks_about_everything(mode: &str) -> bool {
    matches!(mode, "manual" | "default" | "ask")
}

fn nobody_answered(question: &str) -> String {
    format!("It asked something nobody was there to answer, so its turn was interrupted. The question: {question}")
}

/// What the agent's terminal asked. Its title says it, as the CLI draws it.
fn screen_question(prompt: &crate::harness::tui::ScreenPrompt) -> String {
    let said = [&prompt.title, &prompt.text].into_iter().flatten().map(|said| one_line(said)).find(|said| !said.is_empty());
    said.unwrap_or_else(|| "one in its terminal that could not be read".into())
}

/// What an agent asked, in a line a person can answer.
fn question(tool: &str, input: &Value) -> String {
    let field = |name: &str| input.get(name).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty());
    let asked = input.get("questions").and_then(Value::as_array).and_then(|questions| questions.first()).and_then(|first| first.get("question")).and_then(Value::as_str);
    let text = match asked {
        Some(asked) => asked.to_string(),
        None => match ["command", "file_path", "path", "url", "description"].iter().find_map(|name| field(name)) {
            Some(what) => format!("may it use {tool}: {what}"),
            None => format!("may it use {tool}?"),
        },
    };
    one_line(&text)
}

fn one_line(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() > MAX_QUESTION { format!("{}…", line.chars().take(MAX_QUESTION - 1).collect::<String>()) } else { line }
}

/// Everything written so far is on the disk: a commit of the agent's too,
/// which Git leaves to the system to write when it likes.
pub fn flush_disk() {
    #[cfg(unix)]
    // SAFETY: `sync` takes nothing, returns nothing and cannot fail.
    unsafe {
        libc::sync();
    }
}

// ---- telling the server ---------------------------------------------------------------

/// The waits of the keeper; tests shorten them.
#[derive(Debug, Clone)]
pub struct KeeperTiming {
    pub tick: Duration,
    /// How often a ticket at work is reported although nothing changed.
    pub heartbeat: Duration,
    /// The same for one that waits. The server stops a workspace it has not
    /// heard of for a quarter of an hour, and somebody may be at work in it.
    pub waiting_heartbeat: Duration,
    /// How long a turn may wait for an answer with nobody attached who could give it.
    pub approval_grace: Duration,
    /// How long a server that takes no reports is left alone.
    pub not_offered: Duration,
}

impl Default for KeeperTiming {
    fn default() -> Self {
        Self { tick: Duration::from_secs(1), heartbeat: Duration::from_secs(60), waiting_heartbeat: Duration::from_secs(5 * 60), approval_grace: Duration::from_secs(3 * 60), not_offered: Duration::from_secs(5 * 60) }
    }
}

/// Watches the ticket's pipeline for as long as the runtime lives.
pub struct Keeper {
    pub api: Arc<dyn TicketApi>,
    pub pipelines: Arc<dyn Pipelines>,
    pub store: Arc<TicketStore>,
    /// Whether someone who may answer an agent is attached.
    pub approver: Arc<dyn Fn() -> bool + Send + Sync>,
    pub timing: KeeperTiming,
}

/// What the keeper remembers between looks. All of it is the process's: a
/// new one reports at once, which is the first the server hears after a wake.
#[derive(Default)]
pub struct Watch {
    /// The last report the server took, without its number.
    told: Option<Status>,
    told_at: Option<Instant>,
    not_before: Option<Instant>,
    failures: u32,
    wakes: u64,
    /// Since when each question has waited with nobody there. Measured by a
    /// clock that stands still while the workspace sleeps.
    waiting: BTreeMap<(String, String, String), Instant>,
}

impl Keeper {
    pub fn run(&self) {
        let mut watch = Watch { wakes: awake::wakes(), ..Default::default() };
        loop {
            self.look(&mut watch, Instant::now(), awake::wakes());
            std::thread::sleep(self.timing.tick);
        }
    }

    /// One look: end what nobody answers, and report what the server does not know yet.
    pub fn look(&self, watch: &mut Watch, now: Instant, wakes: u64) {
        let Some(open) = self.store.get().filter(|open| open.handed_over) else {
            *watch = Watch { wakes, ..Default::default() };
            return;
        };
        let pipeline = match self.pipelines.get(&open.pipeline_id) {
            Ok(Some(pipeline)) => pipeline,
            Ok(None) => {
                // Nothing is left to report on. The server times the run out by itself.
                log::error!("the pipeline of ticket run {} is gone", open.run_id);
                return self.store.clear();
            }
            Err(error) => return log::warn!("read the ticket's pipeline: {error:#}"),
        };
        let pipeline = if self.end_unanswered(watch, &pipeline, now) {
            match self.pipelines.get(&open.pipeline_id) { Ok(Some(pipeline)) => pipeline, _ => return }
        } else {
            pipeline
        };

        let Some(status) = Status::of(&pipeline, self.pipelines.in_step()) else { return };
        if watch.wakes != wakes {
            // The server is told at once where the ticket stands, as after a restart.
            (watch.wakes, watch.told, watch.not_before) = (wakes, None, None);
        }
        // The server counts how long a workspace waits from when it was first
        // told. Told of every question in between, it would start again each
        // time and never stop the workspace. A question that hangs is told of
        // when the next word is due.
        let waits = watch.told.as_ref().is_some_and(|told| told.needs == Needs::Checks) && watch.told_at.is_some_and(|at| now.saturating_duration_since(at) < self.timing.waiting_heartbeat);
        if waits && asks_again(&pipeline) { return; }
        let every = if status.needs == Needs::Nothing { self.timing.heartbeat } else { self.timing.waiting_heartbeat };
        let beat = watch.told_at.is_none_or(|at| now.saturating_duration_since(at) >= every);
        if (!beat && watch.told.as_ref() == Some(&status)) || watch.not_before.is_some_and(|at| now < at) {
            return;
        }
        let seq = match self.store.next_seq() {
            Ok(seq) => seq,
            // Without its number on disk a later process could use it again.
            Err(error) => return log::error!("number the ticket's report: {error:#}"),
        };
        match self.api.status(&Status { seq, ..status.clone() }) {
            Ok(StatusAnswer::Taken { sleep_after }) => {
                if status.needs == Needs::Over {
                    log::info!("ticket run {}: over, and the server knows", open.run_id);
                    return self.store.clear();
                }
                if let Some(after) = sleep_after {
                    log::info!("ticket run {}: the workspace may be suspended in {} seconds", open.run_id, after.as_secs());
                    flush_disk();
                }
                (watch.told, watch.told_at, watch.not_before, watch.failures) = (Some(status), Some(now), None, 0);
            }
            Ok(StatusAnswer::Settled(state)) => {
                log::info!("ticket run {}: {state} on the server; stopping its pipeline", open.run_id);
                self.pipelines.end(&open.pipeline_id, "The automation's run is over on the server, so nothing further happens here.");
                self.store.clear();
            }
            Ok(StatusAnswer::NotOffered) => watch.not_before = Some(now + self.timing.not_offered),
            Err(error) => {
                watch.failures = watch.failures.saturating_add(1);
                log::warn!("ticket run {}: report: {error}", open.run_id);
                watch.not_before = Some(now + crate::remote::protocol::backoff(watch.failures, 0.5).max(Duration::from_secs(1)));
            }
        }
    }

    /// End a turn that has asked for something longer than anybody was given
    /// to come and answer. Returns whether one was ended.
    fn end_unanswered(&self, watch: &mut Watch, pipeline: &Pipeline, now: Instant) -> bool {
        let asked = if (self.approver)() { Vec::new() } else { self.pipelines.asked(pipeline) };
        let key = |asked: &Asked| (asked.session_id.clone(), asked.tab_id.clone(), asked.request_id.clone());
        watch.waiting.retain(|waiting, _| asked.iter().any(|asked| key(asked) == *waiting));
        let mut ended = false;
        for asked in &asked {
            let since = *watch.waiting.entry(key(asked)).or_insert(now);
            if asked.at_once || now.saturating_duration_since(since) >= self.timing.approval_grace {
                log::warn!("ticket run: a turn needs a person and nobody is attached; ending it");
                self.pipelines.unanswered(asked);
                watch.waiting.remove(&key(asked));
                ended = true;
            }
        }
        ended
    }
}

/// The server as the pipeline asks it for a merge.
pub fn merge_server(api: Arc<HttpMailboxApi>) -> crate::issue_pipeline::host::AskToMerge {
    Arc::new(move |ask| TicketApi::merge(&*api, ask).map_err(|error| anyhow!("{error}")))
}

#[cfg(test)]
#[path = "ticket_tests.rs"]
pub(super) mod tests;
