use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use super::super::ticket::tests::{self as tickets, FakePipelines};
use super::*;

const PROMPT: &str = "Summarise what changed since yesterday";

fn run(id: &str) -> Run {
    Run {
        run_id: id.into(),
        name: "Daily summary".into(),
        agent: "claude".into(),
        model: Some("claude-opus".into()),
        effort: Some("high".into()),
        mode: Some("acceptEdits".into()),
        prompt: PROMPT.into(),
        max_run_minutes: 1,
        target: None,
        issue: None,
        autopilot: None,
        repository: None,
        work_branch: None,
    }
}

/// The server's side of §24.4: a run is handed out once, and a run that is
/// over answers a report as settled.
#[derive(Default)]
struct FakeApi {
    waiting: Mutex<VecDeque<Run>>,
    claims: AtomicUsize,
    /// The next claim takes the run on the server and loses the answer.
    lose_claim: AtomicBool,
    not_offered: AtomicBool,
    /// The credential is not accepted: `401` on a claim.
    rejected: AtomicBool,
    /// Reports are answered with a `404` that names no run, from the report after this many.
    reports_not_offered_after: Mutex<Option<usize>>,
    /// A server from before this failure category: a report naming it is refused like a malformed one.
    unknown_category: Mutex<Option<String>>,
    reports: Mutex<Vec<Report>>,
    fail_reports: AtomicUsize,
    reject_reports: AtomicBool,
    /// The run is over on the server from the report after this many.
    settled_after: Mutex<Option<usize>>,
}

impl FakeApi {
    fn with(runs: Vec<Run>) -> Arc<Self> {
        Arc::new(Self { waiting: Mutex::new(runs.into()), ..Self::default() })
    }

    fn reports(&self) -> Vec<(String, Option<String>)> {
        self.reports.lock().unwrap().iter().map(|report| (report.outcome.clone(), report.category.clone())).collect()
    }

    /// The reports that end a run.
    fn ends(&self) -> Vec<(String, Option<String>)> {
        self.reports().into_iter().filter(|(outcome, _)| outcome != "started").collect()
    }
}

impl ScheduledApi for FakeApi {
    fn claim(&self) -> Result<Claimed, CallError> {
        self.claims.fetch_add(1, Ordering::SeqCst);
        if self.rejected.load(Ordering::SeqCst) {
            return Ok(Claimed::Rejected);
        }
        if self.not_offered.load(Ordering::SeqCst) {
            return Ok(Claimed::NotOffered);
        }
        let run = self.waiting.lock().unwrap().pop_front();
        if self.lose_claim.swap(false, Ordering::SeqCst) {
            return Err(CallError::Transient(anyhow!("lost response")));
        }
        Ok(run.map_or(Claimed::None, |run| Claimed::Run(Box::new(run))))
    }

    fn report(&self, report: &Report) -> Result<Reported, CallError> {
        if self.reject_reports.load(Ordering::SeqCst) {
            return Err(CallError::Rejected);
        }
        if self.fail_reports.load(Ordering::SeqCst) > 0 {
            self.fail_reports.fetch_sub(1, Ordering::SeqCst);
            return Err(CallError::Transient(anyhow!("lost response")));
        }
        if report.category.is_some() && report.category == *self.unknown_category.lock().unwrap() {
            return Err(CallError::Rejected);
        }
        let mut reports = self.reports.lock().unwrap();
        if self.reports_not_offered_after.lock().unwrap().is_some_and(|after| reports.len() >= after) {
            return Ok(Reported::NotOffered);
        }
        if self.settled_after.lock().unwrap().is_some_and(|after| reports.len() >= after) {
            return Ok(Reported::Settled("canceled".into()));
        }
        reports.push(report.clone());
        Ok(Reported::Accepted)
    }
}

/// An agent whose turn goes through `script`, the last state for good.
struct FakeAgent {
    available: bool,
    sign_in_required: bool,
    start_fails: bool,
    script: Mutex<VecDeque<Turn>>,
    /// Whether an interrupt ends the turn; an agent that ignores it has to
    /// be stopped.
    obeys_interrupt: bool,
    started: Mutex<Vec<crate::session_ops::NewTab>>,
    interrupts: AtomicUsize,
    stops: AtomicUsize,
    ended: AtomicBool,
    /// The record on disk when the agent was started, and the runs held as
    /// work at each look at the turn.
    record: Mutex<Option<String>>,
    record_path: Mutex<Option<PathBuf>>,
    held: Arc<AtomicUsize>,
    held_seen: Mutex<Vec<(Turn, usize)>>,
    /// The turn is stopped at a permission request.
    awaiting_approval: AtomicBool,
    /// Someone who may answer it is attached.
    approver: Arc<AtomicBool>,
    /// A request is answered once it has waited this long, and the next is
    /// asked at the following look; after this many answers the turn ends
    /// well. Timed by the looks themselves, so a slow machine cannot
    /// stretch one wait.
    answered: Option<(Duration, usize)>,
    asked: Mutex<Option<Instant>>,
    answers: AtomicUsize,
    /// What `send_into` answers instead of typing: `gone`, `busy`, `unfit`,
    /// `sign-in` or `not-sent`.
    refuse_target: Option<&'static str>,
    /// The tab's agent was running before the prompt was typed into it.
    target_running: bool,
    /// Each prompt typed into a named tab: `(session, tab, prompt)`.
    sent_into: Mutex<Vec<(String, String, String)>>,
    /// The pipelines tickets are handed over to.
    pipelines: Arc<FakePipelines>,
    /// What the ticket's checkout is said to be, in order; then it is there.
    unready: Mutex<VecDeque<Unready>>,
    ticket_fails: bool,
    /// Looks at the GitHub CLI until there is one a ticket can be handed in with.
    github_cli_comes_after: AtomicUsize,
}

impl FakeAgent {
    fn new(script: &[Turn]) -> Self {
        Self {
            available: true,
            sign_in_required: false,
            start_fails: false,
            script: Mutex::new(script.iter().copied().collect()),
            obeys_interrupt: true,
            started: Mutex::default(),
            interrupts: AtomicUsize::new(0),
            stops: AtomicUsize::new(0),
            ended: AtomicBool::new(false),
            record: Mutex::default(),
            record_path: Mutex::default(),
            held: Arc::default(),
            held_seen: Mutex::default(),
            awaiting_approval: AtomicBool::new(false),
            approver: Arc::default(),
            answered: None,
            asked: Mutex::default(),
            answers: AtomicUsize::new(0),
            refuse_target: None,
            target_running: false,
            sent_into: Mutex::default(),
            pipelines: Arc::default(),
            unready: Mutex::default(),
            ticket_fails: false,
            github_cli_comes_after: AtomicUsize::new(0),
        }
    }
}

impl Agent for FakeAgent {
    fn available(&self, _agent: &str, _model: &str) -> bool {
        self.available
    }

    fn sign_in_required(&self, _agent: &str) -> bool {
        self.sign_in_required
    }

    fn github_cli(&self) -> anyhow::Result<()> {
        let left = self.github_cli_comes_after.load(Ordering::SeqCst);
        if left == 0 { return Ok(()); }
        self.github_cli_comes_after.store(left - 1, Ordering::SeqCst);
        Err(anyhow!("the GitHub CLI is not installed"))
    }

    fn start(&self, run: &Run, _title: &str) -> Result<(String, String), StartError> {
        if self.start_fails {
            return Err(StartError::NotStarted(anyhow!("no session")));
        }
        self.started.lock().unwrap().push(new_tab(run));
        *self.record.lock().unwrap() = self.record_path.lock().unwrap().as_ref().and_then(|path| std::fs::read_to_string(path).ok());
        Ok(("session-1".into(), "tab-1".into()))
    }

    fn checkout(&self, _job: &Job<'_>) -> Result<PathBuf, Unready> {
        self.unready.lock().unwrap().pop_front().map_or_else(|| Ok("/workspace/widgets".into()), Err)
    }

    fn start_ticket(&self, run: &Run, job: &Job<'_>, _place: &Path) -> Result<StartedTicket, StartError> {
        self.pipelines.insert(job.ticket_run(&run.run_id));
        if self.ticket_fails {
            return Err(StartError::SendFailed { session_id: "session-1".into(), tab_id: "tab-1".into(), error: anyhow!("the pane is closed") });
        }
        self.started.lock().unwrap().push(new_tab(run));
        Ok(StartedTicket { session_id: "session-1".into(), tab_id: "tab-1".into(), pipeline_id: tickets::PIPELINE.into() })
    }

    fn send_into(&self, run: &Run, session_id: &str, tab_id: &str) -> Result<bool, TargetError> {
        match self.refuse_target {
            Some("gone") => return Err(TargetError::Gone),
            Some("busy") => return Err(TargetError::Busy),
            Some("unfit") => return Err(TargetError::Unfit),
            Some("sign-in") => return Err(TargetError::SignInRequired),
            Some(_) => return Err(TargetError::NotSent(anyhow!("the pane is closed"))),
            None => {}
        }
        self.sent_into.lock().unwrap().push((session_id.into(), tab_id.into(), run.prompt.clone()));
        Ok(self.target_running)
    }

    fn turn(&self, _session_id: &str, _tab_id: &str) -> Turn {
        let turn = if self.ended.load(Ordering::SeqCst) {
            Turn::Ended(TurnStatus::Aborted)
        } else {
            let mut script = self.script.lock().unwrap();
            if script.len() > 1 { script.pop_front().unwrap() } else { script.front().copied().unwrap_or(Turn::Running) }
        };
        self.held_seen.lock().unwrap().push((turn, self.held.load(Ordering::SeqCst)));
        turn
    }

    fn awaiting_approval(&self, _session_id: &str, _tab_id: &str) -> bool {
        if !self.awaiting_approval.load(Ordering::SeqCst) || self.ended.load(Ordering::SeqCst) {
            return false;
        }
        let Some((after, times)) = self.answered else { return true };
        let mut asked = self.asked.lock().unwrap();
        if asked.is_some_and(|since| since.elapsed() >= after) {
            *asked = None;
            if self.answers.fetch_add(1, Ordering::SeqCst) + 1 == times {
                *self.script.lock().unwrap() = [Turn::Ended(TurnStatus::Ok)].into();
            }
            return false;
        }
        asked.get_or_insert_with(Instant::now);
        true
    }

    fn interrupt(&self, _session_id: &str, _tab_id: &str) {
        self.interrupts.fetch_add(1, Ordering::SeqCst);
        if self.obeys_interrupt {
            self.ended.store(true, Ordering::SeqCst);
        }
    }

    fn stop(&self, _session_id: &str, _tab_id: &str) {
        self.stops.fetch_add(1, Ordering::SeqCst);
        self.ended.store(true, Ordering::SeqCst);
    }
}

struct Held(Arc<AtomicUsize>);

impl Drop for Held {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct Rig {
    dir: tempfile::TempDir,
    api: Arc<FakeApi>,
    agent: Arc<FakeAgent>,
    runner: Runner,
}

fn fast() -> Timing {
    let ms = Duration::from_millis;
    Timing { claim_every: ms(30_000), not_offered_every: ms(300_000), minute: ms(60_000), interrupt_grace: ms(40), start_grace: ms(60_000), heartbeat: ms(60_000), approval_grace: ms(60_000), checkout_grace: ms(40), github_cli_grace: ms(40), tick: ms(2) }
}

fn rig_in(dir: tempfile::TempDir, api: Arc<FakeApi>, agent: FakeAgent, timing: Timing) -> Rig {
    let root = dir.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let state = dir.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    *agent.record_path.lock().unwrap() = Some(state.join(FILE));
    let agent = Arc::new(agent);
    let held = agent.held.clone();
    let approver = agent.approver.clone();
    let runner = Runner {
        api: api.clone(),
        agent: agent.clone(),
        store: Store::open(&state),
        root,
        timing,
        paused: Arc::new(|| false),
        hold: Arc::new(move || {
            held.fetch_add(1, Ordering::SeqCst);
            Box::new(Held(held.clone()))
        }),
        approver: Arc::new(move || approver.load(Ordering::SeqCst)),
        pipelines: agent.pipelines.clone(),
        tickets: Arc::new(TicketStore::open(&state)),
    };
    Rig { dir, api, agent, runner }
}

fn rig(runs: Vec<Run>, agent: FakeAgent) -> Rig {
    rig_in(tempfile::tempdir().unwrap(), FakeApi::with(runs), agent, fast())
}

fn end(outcome: &str, category: Option<&str>) -> (String, Option<String>) {
    (outcome.into(), category.map(String::from))
}

fn a_run_is_started_reported_and_completed() {
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Pending, Turn::Running, Turn::Running, Turn::Ended(TurnStatus::Ok)]));
    assert_eq!(rig.runner.pass().unwrap(), Duration::ZERO, "the next run is asked for at once");
    let reports = rig.api.reports.lock().unwrap().clone();
    assert_eq!(rig.api.reports(), [end("started", None), end("completed", None)]);
    for report in &reports {
        assert_eq!((report.run_id.as_str(), report.session_id.as_deref(), report.tab_id.as_deref()), ("run_1", Some("session-1"), Some("tab-1")));
    }
    // Nothing to interrupt; the agent process is ended with the run, so a
    // workspace people keep up does not collect one idle CLI per run.
    assert_eq!((rig.agent.interrupts.load(Ordering::SeqCst), rig.agent.stops.load(Ordering::SeqCst)), (0, 1));
    assert!(rig.runner.store.get().is_none(), "nothing is owed once the end is reported");
    // Nothing more to run: wait for the next claim.
    assert_eq!(rig.runner.pass().unwrap(), fast().claim_every);
    assert_eq!(rig.agent.started.lock().unwrap().len(), 1);
}

fn the_tab_gets_the_schedules_agent_model_effort_and_mode() {
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
    rig.runner.pass().unwrap();
    let started = rig.agent.started.lock().unwrap();
    let tab = &started[0];
    assert_eq!((tab.harness.as_str(), tab.model.as_str(), tab.effort.as_deref(), tab.permission_mode.as_deref()), ("claude", "claude-opus", Some("high"), Some("acceptEdits")));
}

fn a_run_without_an_explicit_known_mode_never_starts_an_agent() {
    // A tab made with no mode runs in bypass permissions, so absent, empty, or
    // unknown modes are refused while every explicit mode in `MODES` starts.
    assert_eq!(crate::store::index::permission_mode_or_default(None), "bypassPermissions");
    assert!(MODES.contains(&"bypassPermissions"));
    for mode in [None, Some(""), Some("yolo")] {
        let rig = rig(vec![Run { mode: mode.map(String::from), ..run("run_1") }], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
        rig.runner.pass().unwrap();
        assert!(rig.agent.started.lock().unwrap().is_empty(), "{mode:?}");
        assert_eq!(rig.api.reports(), [end("failed", Some("runtime-error"))], "{mode:?}");
    }
    for mode in MODES {
        let rig = rig(vec![Run { mode: Some(mode.into()), ..run("run_1") }], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
        rig.runner.pass().unwrap();
        assert_eq!(rig.agent.started.lock().unwrap()[0].permission_mode.as_deref(), Some(mode));
    }
}

fn a_prompt_the_cli_would_run_as_a_command_is_not_sent() {
    for (prompt, category) in [("/model opus", "slash-command-forbidden"), ("/permissions", "slash-command-forbidden"), ("!rm -rf .", "shell-command-forbidden"), ("read @/etc/passwd", "file-mention-forbidden")] {
        let rig = rig(vec![Run { prompt: prompt.into(), ..run("run_1") }], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
        rig.runner.pass().unwrap();
        assert!(rig.agent.started.lock().unwrap().is_empty(), "{prompt}");
        assert_eq!(rig.api.reports(), [end("failed", Some(category))], "{prompt}");
    }
}

fn a_run_that_cannot_start_says_why_and_holds_nothing() {
    type Change = fn(&mut FakeAgent, &mut Run);
    let cases: [(&str, Change); 5] = [
        ("agent-unavailable", |agent, _| agent.available = false),
        ("agent-credential-required", |agent, _| agent.sign_in_required = true),
        ("agent-start-failed", |agent, _| agent.start_fails = true),
        ("runtime-error", |_, run| run.agent = "../bin/sh".into()),
        ("runtime-error", |_, run| run.prompt = "  ".into()),
    ];
    for (category, change) in cases {
        let mut agent = FakeAgent::new(&[Turn::Running]);
        let mut run = run("run_1");
        change(&mut agent, &mut run);
        let rig = rig(vec![run], agent);
        rig.runner.pass().unwrap();
        assert_eq!(rig.api.reports(), [end("failed", Some(category))]);
        assert_eq!(rig.agent.held.load(Ordering::SeqCst), 0, "{category}: not counted as work once it failed");
        assert!(rig.runner.store.get().is_none(), "{category}");
    }
}

fn a_missing_project_folder_fails_the_run() {
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Running]));
    std::fs::remove_dir_all(&rig.runner.root).unwrap();
    rig.runner.pass().unwrap();
    assert!(rig.agent.started.lock().unwrap().is_empty());
    assert_eq!(rig.api.reports(), [end("failed", Some("project-unavailable"))]);
}

#[test]
fn scheduled_run_start_and_validation() {
    a_run_is_started_reported_and_completed();
    the_tab_gets_the_schedules_agent_model_effort_and_mode();
    a_run_without_an_explicit_known_mode_never_starts_an_agent();
    a_prompt_the_cli_would_run_as_a_command_is_not_sent();
    a_run_that_cannot_start_says_why_and_holds_nothing();
    a_missing_project_folder_fails_the_run();
}

fn how_a_turn_ends_is_what_is_reported() {
    let cases = [
        (Turn::Ended(TurnStatus::Error), "agent-failed"),
        (Turn::Ended(TurnStatus::Aborted), "canceled"),
        (Turn::Gone, "canceled"),
        (Turn::Exited, "agent-exited"),
    ];
    for (turn, category) in cases {
        let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Running, turn]));
        rig.runner.pass().unwrap();
        assert_eq!(rig.api.ends(), [end("failed", Some(category))], "{turn:?}");
        assert_eq!(rig.api.reports.lock().unwrap().last().unwrap().tab_id.as_deref(), Some("tab-1"));
    }
}

fn a_turn_past_the_limit_is_interrupted_and_reported_timed_out() {
    let timing = Timing { minute: Duration::from_millis(30), ..fast() };
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![run("run_1")]), FakeAgent::new(&[Turn::Running]), timing);
    let began = Instant::now();
    rig.runner.pass().unwrap();
    assert!(began.elapsed() >= Duration::from_millis(30), "not before the limit");
    assert_eq!(rig.api.ends(), [end("failed", Some("timed-out"))]);
    // The agent ended its turn when asked; its process is ended once, with the run.
    assert_eq!((rig.agent.interrupts.load(Ordering::SeqCst), rig.agent.stops.load(Ordering::SeqCst)), (1, 1));
    assert_eq!(rig.agent.held.load(Ordering::SeqCst), 0);
    assert!(rig.runner.store.get().is_none());
}

fn an_agent_that_ignores_the_interrupt_is_stopped() {
    let timing = Timing { minute: Duration::from_millis(30), ..fast() };
    let agent = FakeAgent { obeys_interrupt: false, ..FakeAgent::new(&[Turn::Running]) };
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![run("run_1")]), agent, timing.clone());
    let began = Instant::now();
    rig.runner.pass().unwrap();
    assert!(began.elapsed() >= timing.minute + timing.interrupt_grace, "the interrupt is given its grace first");
    assert_eq!((rig.agent.interrupts.load(Ordering::SeqCst), rig.agent.stops.load(Ordering::SeqCst)), (1, 1));
    assert_eq!(rig.api.ends(), [end("failed", Some("timed-out"))]);
}

fn the_limit_counts_the_schedules_minutes() {
    let timing = Timing { minute: Duration::from_millis(40), ..fast() };
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![Run { max_run_minutes: 3, ..run("run_1") }]), FakeAgent::new(&[Turn::Running]), timing);
    let began = Instant::now();
    rig.runner.pass().unwrap();
    assert!(began.elapsed() >= Duration::from_millis(120));
    assert_eq!(rig.api.ends(), [end("failed", Some("timed-out"))]);
}

fn a_prompt_that_never_opens_a_turn_fails_the_run_and_stops_the_agent() {
    let timing = Timing { start_grace: Duration::from_millis(20), ..fast() };
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![run("run_1")]), FakeAgent::new(&[Turn::Pending]), timing);
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.ends(), [end("failed", Some("agent-start-failed"))]);
    assert_eq!(rig.agent.stops.load(Ordering::SeqCst), 1);
}

fn a_run_the_server_ended_has_its_turn_ended_and_nothing_more_reported() {
    // The first report (`started`) is taken; the next one is answered `409`.
    let timing = Timing { heartbeat: Duration::from_millis(10), ..fast() };
    let api = FakeApi::with(vec![run("run_1")]);
    *api.settled_after.lock().unwrap() = Some(1);
    let rig = rig_in(tempfile::tempdir().unwrap(), api, FakeAgent::new(&[Turn::Running]), timing);
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("started", None)]);
    assert_eq!((rig.agent.interrupts.load(Ordering::SeqCst), rig.agent.stops.load(Ordering::SeqCst)), (1, 1));
    assert_eq!(rig.agent.held.load(Ordering::SeqCst), 0);
    assert!(rig.runner.store.get().is_none());
}

fn a_run_counts_as_work_until_its_turn_runs_and_not_after() {
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Pending, Turn::Pending, Turn::Running, Turn::Running, Turn::Ended(TurnStatus::Ok)]));
    rig.runner.pass().unwrap();
    let seen = rig.agent.held_seen.lock().unwrap().clone();
    // Held while the prompt waits for its turn, so the idle monitor does not
    // stop the machine in between; the running turn is then counted by the
    // session manager like any other, and the hold is given up.
    assert_eq!(seen[..3], [(Turn::Pending, 1), (Turn::Pending, 1), (Turn::Running, 1)]);
    assert_eq!(seen[3..], [(Turn::Running, 0), (Turn::Ended(TurnStatus::Ok), 0)]);
    assert_eq!(rig.agent.held.load(Ordering::SeqCst), 0, "nothing keeps the machine up once the run is over");
}

#[test]
fn scheduled_run_turn_outcomes_and_limits() {
    how_a_turn_ends_is_what_is_reported();
    a_turn_past_the_limit_is_interrupted_and_reported_timed_out();
    an_agent_that_ignores_the_interrupt_is_stopped();
    the_limit_counts_the_schedules_minutes();
    a_prompt_that_never_opens_a_turn_fails_the_run_and_stops_the_agent();
    a_run_the_server_ended_has_its_turn_ended_and_nothing_more_reported();
    a_run_counts_as_work_until_its_turn_runs_and_not_after();
}

fn the_record_on_disk_names_the_run_and_never_holds_the_prompt() {
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
    rig.runner.pass().unwrap();
    let record = rig.agent.record.lock().unwrap().clone().expect("written before the agent is touched");
    assert_eq!(serde_json::from_str::<Value>(&record).unwrap(), json!({ "stage": "claimed", "runId": "run_1" }));
    assert!(!record.contains(PROMPT));
}

fn a_claim_whose_answer_is_lost_starts_nothing() {
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Running]));
    rig.api.lose_claim.store(true, Ordering::SeqCst);
    assert!(rig.runner.pass().is_err());
    // The server handed the run out; asking again gets nothing.
    assert_eq!(rig.runner.pass().unwrap(), fast().claim_every);
    assert!(rig.agent.started.lock().unwrap().is_empty());
    assert!(rig.api.reports().is_empty());
}

/// A runtime that died with `record` on disk, started again.
fn restarted(record: Record, runs: Vec<Run>) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("state")).unwrap();
    Store::open(&dir.path().join("state")).put(&record).unwrap();
    rig_in(dir, FakeApi::with(runs), FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]), fast())
}

fn a_restart_in_the_middle_of_a_run_fails_it_and_never_sends_the_prompt_again() {
    let rig = restarted(Record::Claimed { run_id: "run_1".into() }, Vec::new());
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("failed", Some("runtime-error"))]);
    assert!(rig.agent.started.lock().unwrap().is_empty());
    assert!(rig.runner.store.get().is_none());

    let rig = restarted(Record::Started { run_id: "run_1".into(), session_id: "session-9".into(), tab_id: "tab-9".into(), pipeline_id: None }, Vec::new());
    rig.runner.pass().unwrap();
    let reports = rig.api.reports.lock().unwrap().clone();
    assert_eq!(reports, [failed("run_1", "runtime-error", Some(("session-9".into(), "tab-9".into())))]);
    assert!(rig.agent.started.lock().unwrap().is_empty());
}

fn a_restart_reports_the_old_run_before_it_takes_the_next() {
    let rig = restarted(Record::Claimed { run_id: "run_1".into() }, vec![run("run_2")]);
    rig.runner.pass().unwrap();
    let reports = rig.api.reports.lock().unwrap().clone();
    let said: Vec<_> = reports.iter().map(|report| (report.run_id.as_str(), report.outcome.as_str())).collect();
    assert_eq!(said, [("run_1", "failed"), ("run_2", "started"), ("run_2", "completed")]);
    assert_eq!(rig.agent.started.lock().unwrap().len(), 1);
}

fn an_end_that_could_not_be_reported_is_reported_by_a_later_pass() {
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
    // `started` and every try of `completed` are lost.
    rig.api.fail_reports.store(1 + REPORT_ATTEMPTS as usize, Ordering::SeqCst);
    rig.runner.pass().unwrap();
    assert!(rig.api.reports().is_empty());
    assert!(matches!(rig.runner.store.get(), Some(Record::Done { .. })));
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("completed", None)]);
    assert!(rig.runner.store.get().is_none());
    assert_eq!(rig.agent.started.lock().unwrap().len(), 1, "the prompt was sent once");
}

fn a_server_without_scheduled_runs_is_asked_rarely_and_nothing_happens() {
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Running]));
    rig.api.not_offered.store(true, Ordering::SeqCst);
    assert_eq!(rig.runner.pass().unwrap(), fast().not_offered_every);
    assert!(rig.agent.started.lock().unwrap().is_empty());

    // A record owed to a server that does not accept the credential waits.
    let rig = restarted(Record::Claimed { run_id: "run_1".into() }, Vec::new());
    rig.api.not_offered.store(true, Ordering::SeqCst);
    rig.api.reject_reports.store(true, Ordering::SeqCst);
    assert_eq!(rig.runner.pass().unwrap(), fast().not_offered_every);
    assert!(rig.runner.store.get().is_some());
}

#[test]
fn scheduled_run_persistence_recovery_and_backoff() {
    the_record_on_disk_names_the_run_and_never_holds_the_prompt();
    a_claim_whose_answer_is_lost_starts_nothing();
    a_restart_in_the_middle_of_a_run_fails_it_and_never_sends_the_prompt_again();
    a_restart_reports_the_old_run_before_it_takes_the_next();
    an_end_that_could_not_be_reported_is_reported_by_a_later_pass();
    a_server_without_scheduled_runs_is_asked_rarely_and_nothing_happens();
    a_run_handed_out_twice_is_run_once();
    a_credential_that_is_not_accepted_right_now_is_asked_about_again_soon();
    a_runtime_about_to_be_archived_takes_no_run();
}

fn a_turn_waiting_for_an_approval_nobody_can_give_is_ended_and_says_so() {
    // A limit of a minute; the wait for someone to turn up is far shorter.
    let timing = Timing { approval_grace: Duration::from_millis(40), ..fast() };
    let agent = FakeAgent::new(&[Turn::Running]);
    agent.awaiting_approval.store(true, Ordering::SeqCst);
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![run("run_1")]), agent, timing.clone());
    let began = Instant::now();
    rig.runner.pass().unwrap();
    assert!(began.elapsed() >= timing.approval_grace, "someone opening the workspace is given time to connect");
    assert!(began.elapsed() < timing.minute, "not held until the limit");
    assert_eq!(rig.api.ends(), [end("failed", Some("needs-approval"))]);
    assert_eq!(rig.api.reports.lock().unwrap().last().unwrap().tab_id.as_deref(), Some("tab-1"));
    assert_eq!((rig.agent.interrupts.load(Ordering::SeqCst), rig.agent.stops.load(Ordering::SeqCst)), (1, 1));
    assert_eq!(rig.agent.held.load(Ordering::SeqCst), 0);
    assert!(rig.runner.store.get().is_none());
}

fn a_turn_waiting_for_an_approval_is_left_alone_while_someone_who_can_give_it_is_attached() {
    let timing = Timing { approval_grace: Duration::from_millis(10), minute: Duration::from_millis(80), ..fast() };
    let agent = FakeAgent::new(&[Turn::Running]);
    agent.awaiting_approval.store(true, Ordering::SeqCst);
    agent.approver.store(true, Ordering::SeqCst);
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![run("run_1")]), agent, timing);
    rig.runner.pass().unwrap();
    // It ran to its limit: the wait was a person's to end.
    assert_eq!(rig.api.ends(), [end("failed", Some("timed-out"))]);
}

fn an_approval_that_is_answered_starts_the_wait_afresh() {
    // Asked and answered 15 times, each after 10 ms: no wait comes near
    // the grace, though together they pass it. Nothing here is timed
    // against another thread or against the run's limit.
    let timing = Timing { approval_grace: Duration::from_millis(120), ..fast() };
    let mut agent = FakeAgent::new(&[Turn::Running]);
    agent.awaiting_approval.store(true, Ordering::SeqCst);
    agent.answered = Some((Duration::from_millis(10), 15));
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![run("run_1")]), agent, timing.clone());
    let began = Instant::now();
    rig.runner.pass().unwrap();
    assert!(began.elapsed() > timing.approval_grace);
    assert_eq!(rig.api.ends(), [end("completed", None)]);
    assert_eq!(rig.agent.answers.load(Ordering::SeqCst), 15);
}

fn a_server_from_before_needs_approval_is_told_the_turn_was_stopped() {
    let timing = Timing { approval_grace: Duration::from_millis(10), ..fast() };
    let agent = FakeAgent::new(&[Turn::Running]);
    agent.awaiting_approval.store(true, Ordering::SeqCst);
    let api = FakeApi::with(vec![run("run_1")]);
    *api.unknown_category.lock().unwrap() = Some("needs-approval".into());
    let rig = rig_in(tempfile::tempdir().unwrap(), api, agent, timing);
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.ends(), [end("failed", Some("canceled"))]);
    assert!(rig.runner.store.get().is_none());
}

fn scheduled_runs_turned_off_under_a_running_turn_do_not_end_it() {
    // `started` is taken; from then on every report is a `404` that names no run.
    let timing = Timing { heartbeat: Duration::from_millis(5), ..fast() };
    let api = FakeApi::with(vec![run("run_1")]);
    *api.reports_not_offered_after.lock().unwrap() = Some(1);
    let script: Vec<Turn> = std::iter::repeat_n(Turn::Running, 40).chain([Turn::Ended(TurnStatus::Ok)]).collect();
    let rig = rig_in(tempfile::tempdir().unwrap(), api, FakeAgent::new(&script), timing);
    rig.runner.pass().unwrap();
    // The turn ran to its own end, uninterrupted.
    assert_eq!(rig.agent.interrupts.load(Ordering::SeqCst), 0);
    assert!(rig.agent.held_seen.lock().unwrap().iter().any(|(turn, _)| *turn == Turn::Ended(TurnStatus::Ok)));
    // Its end waits on record for a server that takes reports again.
    assert!(matches!(rig.runner.store.get(), Some(Record::Done { report }) if report.outcome == "completed"));
    *rig.api.reports_not_offered_after.lock().unwrap() = None;
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("started", None), end("completed", None)]);
    assert!(rig.runner.store.get().is_none());
    assert_eq!(rig.agent.started.lock().unwrap().len(), 1);
}

#[test]
fn scheduled_run_approvals_and_feature_toggle() {
    a_turn_waiting_for_an_approval_nobody_can_give_is_ended_and_says_so();
    a_turn_waiting_for_an_approval_is_left_alone_while_someone_who_can_give_it_is_attached();
    an_approval_that_is_answered_starts_the_wait_afresh();
    a_server_from_before_needs_approval_is_told_the_turn_was_stopped();
    scheduled_runs_turned_off_under_a_running_turn_do_not_end_it();
}

fn a_run_handed_out_twice_is_run_once() {
    let rig = rig(vec![run("run_1"), run("run_1")], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
    rig.runner.pass().unwrap();
    rig.runner.pass().unwrap();
    assert_eq!(rig.agent.started.lock().unwrap().len(), 1, "the prompt was sent once");
    assert_eq!(rig.api.ends(), [end("completed", None), end("failed", Some("runtime-error"))]);
    // Also after a restart: the ids are on disk.
    let rig = rig_in(rig.dir, FakeApi::with(vec![run("run_1"), run("run_2")]), FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]), fast());
    rig.runner.pass().unwrap();
    assert!(rig.agent.started.lock().unwrap().is_empty());
    rig.runner.pass().unwrap();
    assert_eq!(rig.agent.started.lock().unwrap().len(), 1, "another run is taken as before");
    assert_eq!(rig.api.ends(), [end("failed", Some("runtime-error")), end("completed", None)]);
}

fn a_credential_that_is_not_accepted_right_now_is_asked_about_again_soon() {
    // The workspace may have been woken for a run: not the five minutes of
    // a server without scheduled runs.
    let rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Running]));
    rig.api.rejected.store(true, Ordering::SeqCst);
    assert_eq!(rig.runner.pass().unwrap(), fast().claim_every);
    assert!(fast().claim_every < fast().not_offered_every);
    assert!(rig.agent.started.lock().unwrap().is_empty());
}

fn a_runtime_about_to_be_archived_takes_no_run() {
    let mut rig = rig(vec![run("run_1")], FakeAgent::new(&[Turn::Running]));
    rig.runner.paused = Arc::new(|| true);
    assert_eq!(rig.runner.pass().unwrap(), fast().claim_every);
    assert_eq!(rig.api.claims.load(Ordering::SeqCst), 0);
    assert!(rig.dir.path().join("project").is_dir());
}

fn a_claim_is_read_as_the_server_sends_it() {
    let sent = json!({
        "runId": "csr_1", "scheduleId": "csc_1", "name": "Nightly", "scheduledFor": 1_792_713_600_000u64,
        "agent": "codex", "mode": "manual", "prompt": "run the checks", "maxRunMinutes": 45,
    });
    let run: Run = serde_json::from_value(sent).unwrap();
    assert_eq!((run.run_id.as_str(), run.agent.as_str(), run.mode.as_deref(), run.max_run_minutes), ("csr_1", "codex", Some("manual"), 45));
    assert_eq!((run.model, run.effort), (None, None));
    // No mode is read as none, not as a default.
    let run: Run = serde_json::from_value(json!({ "runId": "csr_1", "agent": "claude", "prompt": "p", "maxRunMinutes": 5 })).unwrap();
    assert_eq!(run.mode, None);
}

fn a_report_carries_only_what_the_server_accepts() {
    let keys = |report: &Report| {
        let mut keys: Vec<String> = serde_json::to_value(report).unwrap().as_object().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    };
    assert_eq!(keys(&failed("run_1", "timed-out", None)), ["category", "outcome", "runId"]);
    let started = Report { run_id: "run_1".into(), outcome: "started".into(), category: None, session_id: Some("s".into()), tab_id: Some("t".into()), pipeline_id: None };
    assert_eq!(keys(&started), ["outcome", "runId", "sessionId", "tabId"]);
    // The categories this runtime reports are ones the server lists (§24.4).
    let listed = [
        "agent-failed", "agent-exited", "agent-start-failed", "agent-credential-required", "agent-unavailable", "project-unavailable",
        "shell-command-forbidden", "slash-command-forbidden", "file-mention-forbidden", "timed-out", "canceled", "runtime-error",
    ];
    for category in [TIMED_OUT, CANCELED, RUNTIME_ERROR, AGENT_FAILED, AGENT_EXITED, AGENT_START_FAILED, AGENT_UNAVAILABLE, CREDENTIAL_REQUIRED, PROJECT_UNAVAILABLE] {
        assert!(listed.contains(&category), "{category}");
    }
    for category in [super::super::slash::SLASH_CATEGORY, super::super::slash::SHELL_CATEGORY, super::super::slash::MENTION_CATEGORY] {
        assert!(listed.contains(&category), "{category}");
    }
}

fn a_long_schedule_name_is_a_short_title() {
    assert_eq!(title_of(&Run { name: "  Nightly checks\nsecond line".into(), ..run("r") }), "Nightly checks");
    assert_eq!(title_of(&Run { name: String::new(), ..run("r") }), "Scheduled task");
    assert_eq!(title_of(&Run { name: "x".repeat(200), ..run("r") }).chars().count(), 80);
}

/// A later turn of a public API session (PRO-40): its prompt goes into the
/// tab an earlier turn started.
fn message(id: &str) -> Run {
    Run { target: Some(Target { session_id: "session-7".into(), tab_id: "tab-7".into() }), ..run(id) }
}

fn a_message_is_typed_into_the_tab_it_names_and_no_tab_is_started() {
    let rig = rig(vec![message("turn_1")], FakeAgent::new(&[Turn::Pending, Turn::Running, Turn::Ended(TurnStatus::Ok)]));
    rig.runner.pass().unwrap();
    assert!(rig.agent.started.lock().unwrap().is_empty(), "no new session or tab");
    assert_eq!(*rig.agent.sent_into.lock().unwrap(), [("session-7".to_string(), "tab-7".to_string(), PROMPT.to_string())]);
    assert_eq!(rig.api.reports(), [end("started", None), end("completed", None)]);
    for report in rig.api.reports.lock().unwrap().iter() {
        assert_eq!((report.session_id.as_deref(), report.tab_id.as_deref()), (Some("session-7"), Some("tab-7")));
    }
    // The agent it started for the turn ends with it, as a run's does.
    assert_eq!(rig.agent.stops.load(Ordering::SeqCst), 1);
    assert!(rig.runner.store.get().is_none());
}

fn an_agent_already_running_in_the_tab_is_left_running() {
    let agent = FakeAgent { target_running: true, ..FakeAgent::new(&[Turn::Running, Turn::Ended(TurnStatus::Ok)]) };
    let rig = rig(vec![message("turn_1")], agent);
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.ends(), [end("completed", None)]);
    assert_eq!(rig.agent.stops.load(Ordering::SeqCst), 0);
}

fn a_message_for_a_tab_that_is_gone_or_busy_is_refused_and_nothing_is_typed() {
    for (refusal, category) in [
        ("gone", "canceled"),
        ("busy", "agent-unavailable"),
        ("unfit", "agent-unavailable"),
        ("sign-in", "agent-credential-required"),
        ("not-sent", "agent-start-failed"),
    ] {
        let agent = FakeAgent { refuse_target: Some(refusal), ..FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]) };
        let rig = rig(vec![message("turn_1")], agent);
        assert_eq!(rig.runner.pass().unwrap(), Duration::ZERO, "{refusal}: the next turn is asked for at once");
        assert!(rig.agent.started.lock().unwrap().is_empty(), "{refusal}: never a new tab instead");
        assert!(rig.agent.sent_into.lock().unwrap().is_empty(), "{refusal}");
        assert_eq!(rig.api.reports(), [end("failed", Some(category))], "{refusal}: no `started` first");
        assert_eq!((rig.agent.interrupts.load(Ordering::SeqCst), rig.agent.stops.load(Ordering::SeqCst)), (0, 0), "{refusal}: the tab is not touched");
        assert_eq!(rig.agent.held.load(Ordering::SeqCst), 0, "{refusal}");
        assert!(rig.runner.store.get().is_none(), "{refusal}");
    }
}

fn a_message_is_held_to_the_rules_of_an_unattended_run_before_it_is_typed() {
    for mode in [None, Some(""), Some("yolo")] {
        let rig = rig(vec![Run { mode: mode.map(String::from), ..message("turn_1") }], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
        rig.runner.pass().unwrap();
        assert!(rig.agent.sent_into.lock().unwrap().is_empty(), "{mode:?}");
        assert_eq!(rig.api.reports(), [end("failed", Some("runtime-error"))], "{mode:?}");
    }
    let rig = rig(vec![Run { mode: Some("bypassPermissions".into()), ..message("turn_1") }], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
    rig.runner.pass().unwrap();
    assert_eq!(*rig.agent.sent_into.lock().unwrap(), [("session-7".to_string(), "tab-7".to_string(), PROMPT.to_string())]);
    assert_eq!(rig.api.reports(), [end("started", None), end("completed", None)]);
    let rig = self::rig(vec![Run { prompt: "!rm -rf .".into(), ..message("turn_1") }], FakeAgent::new(&[Turn::Ended(TurnStatus::Ok)]));
    rig.runner.pass().unwrap();
    assert!(rig.agent.sent_into.lock().unwrap().is_empty());
    assert_eq!(rig.api.reports(), [end("failed", Some("shell-command-forbidden"))]);
}

fn a_message_waiting_for_an_approval_nobody_can_give_is_ended_and_says_so() {
    let timing = Timing { approval_grace: Duration::from_millis(40), ..fast() };
    let agent = FakeAgent::new(&[Turn::Running]);
    agent.awaiting_approval.store(true, Ordering::SeqCst);
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![message("turn_1")]), agent, timing.clone());
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.ends(), [end("failed", Some("needs-approval"))]);
    assert_eq!(rig.api.reports.lock().unwrap().last().unwrap().tab_id.as_deref(), Some("tab-7"));
    assert_eq!(rig.agent.interrupts.load(Ordering::SeqCst), 1);
}

fn a_message_past_its_limit_is_interrupted_and_reported_timed_out() {
    let timing = Timing { minute: Duration::from_millis(30), ..fast() };
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![message("turn_1")]), FakeAgent::new(&[Turn::Running]), timing);
    rig.runner.pass().unwrap();
    assert_eq!(rig.agent.interrupts.load(Ordering::SeqCst), 1);
    assert_eq!(rig.api.ends(), [end("failed", Some("timed-out"))]);
}

fn a_claim_names_the_tab_of_a_message_and_a_run_without_one_starts_a_tab() {
    let sent = json!({
        "runId": "turn_1", "name": "Deploy", "scheduledFor": 1_792_713_600_000u64, "agent": "claude", "mode": "acceptEdits",
        "prompt": "and now the tests", "maxRunMinutes": 30, "target": { "sessionId": "s-1", "tabId": "t-1" },
    });
    let run: Run = serde_json::from_value(sent).unwrap();
    let target = run.target.unwrap();
    assert_eq!((target.session_id.as_str(), target.tab_id.as_str()), ("s-1", "t-1"));
    let run: Run = serde_json::from_value(json!({ "runId": "run_1", "agent": "claude", "prompt": "p", "maxRunMinutes": 5 })).unwrap();
    assert!(run.target.is_none());
}

#[test]
fn scheduled_run_wire_format_and_targeted_messages() {
    a_claim_is_read_as_the_server_sends_it();
    a_report_carries_only_what_the_server_accepts();
    a_long_schedule_name_is_a_short_title();
    a_message_is_typed_into_the_tab_it_names_and_no_tab_is_started();
    an_agent_already_running_in_the_tab_is_left_running();
    a_message_for_a_tab_that_is_gone_or_busy_is_refused_and_nothing_is_typed();
    a_message_is_held_to_the_rules_of_an_unattended_run_before_it_is_typed();
    a_message_waiting_for_an_approval_nobody_can_give_is_ended_and_says_so();
    a_message_past_its_limit_is_interrupted_and_reported_timed_out();
    a_claim_names_the_tab_of_a_message_and_a_run_without_one_starts_a_tab();
}

#[test]
fn manager_agent_send_into_enforces_tab_permission_modes() {
    use crate::store::index;

    const SESSION: &str = "session-7";
    const TAB: &str = "tab-7";
    let _home = crate::store::temp_home();
    let home = crate::store::root().unwrap();
    let checkout = home.join("checkout");
    std::fs::create_dir_all(&checkout).unwrap();
    // Point Claude at a nonexistent path so accepted runs fail immediately
    // at spawn (`TargetError::NotSent`) instead of launching a real CLI.
    let _claude = crate::harness::claude::pty::claude_program_for_tests(home.join("no-such-claude"));

    let sink: Arc<dyn crate::sink::EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
    let manager = crate::session::SessionManager::new(
        sink.clone(),
        Arc::new(crate::sink::NoObserver),
        Arc::new(crate::harness::host::Host::new()),
        Arc::new(crate::pty::Terminals::new()),
        Arc::new(Default::default()),
        Arc::new(Default::default()),
        crate::hooks::prepare_control().unwrap(),
    );
    let agent = ManagerAgent::new(manager, sink, checkout.to_string_lossy().into_owned(), std::sync::Weak::new());

    let save_tab = |tab: Value| {
        let entry = json!({
            "id": SESSION,
            "projectPath": checkout,
            "cwd": checkout,
            "title": "Public API session",
            "created": index::now(),
            "modified": index::now(),
            "tabs": [tab],
        });
        index::save(&[serde_json::from_value(entry).unwrap()]).unwrap();
    };
    let tab_with = |mode: Option<&str>, requested: Option<&str>| {
        let mut tab = json!({ "id": TAB, "harness": "claude", "transport": "structuredStdio", "created": index::now() });
        let map = tab.as_object_mut().unwrap();
        if let Some(mode) = mode {
            map.insert("permissionMode".into(), json!(mode));
        }
        if let Some(requested) = requested {
            map.insert("requestedPermissionMode".into(), json!(requested));
        }
        tab
    };
    let send = |mode: Option<&str>| {
        let run = Run { mode: mode.map(String::from), ..message("turn_1") };
        agent.send_into(&run, SESSION, TAB)
    };

    // A non-bypass run must never be typed into a tab that is in or queued for
    // bypassPermissions (including tabs whose stored permissionMode is absent or
    // empty and therefore deserializes to bypassPermissions).
    for (label, tab) in [
        ("current bypassPermissions", tab_with(Some("bypassPermissions"), None)),
        ("requested bypassPermissions", tab_with(Some("acceptEdits"), Some("bypassPermissions"))),
        ("absent permissionMode", tab_with(None, None)),
        ("empty permissionMode", tab_with(Some(""), None)),
    ] {
        save_tab(tab);
        for run_mode in ["plan", "manual", "auto", "acceptEdits"] {
            let result = send(Some(run_mode));
            assert!(
                matches!(result, Err(TargetError::Unfit)),
                "{label}: run mode {run_mode} must be refused as Unfit, got {result:?}",
            );
        }
        // An explicit bypassPermissions run passes the fitness check and reaches send.
        let result = send(Some("bypassPermissions"));
        assert!(
            matches!(result, Err(TargetError::NotSent(_))),
            "{label}: explicit bypassPermissions run must pass Unfit check, got {result:?}",
        );
    }

    // Unknown or empty tab/run modes remain refused even when bypassPermissions is present.
    for (label, tab, run_mode) in [
        ("unknown tab mode", tab_with(Some("yolo"), None), Some("bypassPermissions")),
        ("unknown requested tab mode", tab_with(Some("acceptEdits"), Some("yolo")), Some("bypassPermissions")),
        ("missing run mode", tab_with(Some("acceptEdits"), None), None),
        ("empty run mode", tab_with(Some("acceptEdits"), None), Some("")),
        ("unknown run mode", tab_with(Some("acceptEdits"), None), Some("yolo")),
    ] {
        save_tab(tab);
        let result = send(run_mode);
        assert!(
            matches!(result, Err(TargetError::Unfit)),
            "{label}: must be refused as Unfit, got {result:?}",
        );
    }

    // A non-bypass run into a matching non-bypass tab passes the fitness check.
    save_tab(tab_with(Some("acceptEdits"), None));
    let result = send(Some("acceptEdits"));
    assert!(matches!(result, Err(TargetError::NotSent(_))), "got {result:?}");
}
// ---- a run that carries a ticket -------------------------------------------------

fn ticket(id: &str) -> Run {
    Run { issue: Some(tickets::issue()), autopilot: Some(tickets::autopilot()), repository: Some(tickets::repository()), work_branch: Some("terminalx/ticket-12".into()), ..run(id) }
}

fn finished() -> FakeAgent {
    FakeAgent::new(&[Turn::Pending, Turn::Running, Turn::Ended(TurnStatus::Ok)])
}

#[test]
fn a_ticket_is_handed_over_to_its_pipeline_when_its_first_turn_ends() {
    let rig = rig(vec![ticket("run_1")], finished());
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("started", None), end("handed-over", None)]);
    let report = rig.api.reports.lock().unwrap().last().unwrap().clone();
    assert_eq!(serde_json::to_value(&report).unwrap(), json!({ "runId": "run_1", "outcome": "handed-over", "sessionId": "session-1", "tabId": "tab-1", "pipelineId": tickets::PIPELINE }));
    // Its pipeline may be asking the agent something by now: it is neither interrupted nor stopped.
    assert_eq!((rig.agent.interrupts.load(Ordering::SeqCst), rig.agent.stops.load(Ordering::SeqCst)), (0, 0));
    assert!(rig.agent.pipelines.ended().is_empty() && rig.runner.store.get().is_none());
    let open = rig.runner.tickets.get().unwrap();
    assert_eq!((open.run_id.as_str(), open.pipeline_id.as_str(), open.handed_over, open.seq), ("run_1", tickets::PIPELINE, true, 0));
    // Somebody in the workspace stopped the turn: the pipeline says so, and has the work.
    let stopped = self::rig(vec![ticket("run_1")], FakeAgent::new(&[Turn::Running, Turn::Ended(TurnStatus::Aborted)]));
    stopped.runner.pass().unwrap();
    assert_eq!(stopped.api.ends(), [end("handed-over", None)]);
}

#[test]
fn a_ticket_that_does_not_add_up_is_refused_before_anything_is_started() {
    type Change = fn(&mut Run);
    let cases: [(&str, &str, Change); 11] = [
        ("no settings", RUNTIME_ERROR, |run| run.autopilot = None),
        ("no ticket", RUNTIME_ERROR, |run| run.issue = None),
        ("no branch", PROJECT_UNAVAILABLE, |run| run.work_branch = None),
        ("no repository", PROJECT_UNAVAILABLE, |run| run.repository = None),
        ("a branch that is none", RUNTIME_ERROR, |run| run.work_branch = Some("--upload-pack=x".into())),
        ("somebody's tab", RUNTIME_ERROR, |run| run.target = message("x").target),
        ("an unknown merge", RUNTIME_ERROR, |run| run.autopilot.as_mut().unwrap().merge = "always".into()),
        ("a mode that asks about everything", RUNTIME_ERROR, |run| run.mode = Some("manual".into())),
        ("a mode that changes nothing", RUNTIME_ERROR, |run| run.mode = Some("plan".into())),
        ("an unknown mode", RUNTIME_ERROR, |run| run.mode = Some("yolo".into())),
        ("a command as its instruction", "shell-command-forbidden", |run| run.prompt = "!rm -rf .".into()),
    ];
    for (what, category, change) in cases {
        let mut run = ticket("run_1");
        change(&mut run);
        let rig = rig(vec![run], finished());
        rig.runner.pass().unwrap();
        assert_eq!(rig.api.reports(), [end("failed", Some(category))], "{what}");
        assert!(rig.agent.started.lock().unwrap().is_empty() && rig.runner.tickets.get().is_none(), "{what}");
    }
    // An explicit bypassPermissions ticket run is accepted and handed over to its pipeline.
    let bypass = rig(vec![Run { mode: Some("bypassPermissions".into()), ..ticket("run_1") }], finished());
    bypass.runner.pass().unwrap();
    assert_eq!(bypass.api.reports(), [end("started", None), end("handed-over", None)]);
    assert_eq!(bypass.agent.started.lock().unwrap()[0].permission_mode.as_deref(), Some("bypassPermissions"));
    // A branch or a repository without a ticket says nothing: an ordinary run.
    let plain = rig(vec![Run { work_branch: Some("x".into()), ..run("run_1") }], finished());
    plain.runner.pass().unwrap();
    assert_eq!(plain.api.ends(), [end("completed", None)]);
}

#[test]
fn a_ticket_that_could_not_be_handed_in_is_refused_before_its_agent_starts() {
    let without = || FakeAgent { github_cli_comes_after: AtomicUsize::new(usize::MAX), ..finished() };
    let rig = rig(vec![ticket("run_1")], without());
    let began = Instant::now();
    rig.runner.pass().unwrap();
    assert!(began.elapsed() >= fast().github_cli_grace, "it may still be on its way");
    assert_eq!(rig.api.reports(), [end("failed", Some("github-cli-missing"))]);
    assert!(rig.agent.started.lock().unwrap().is_empty() && rig.runner.tickets.get().is_none() && rig.runner.store.get().is_none());
    // A server from before that category hears one it knows, once.
    let api = FakeApi::with(vec![ticket("run_1")]);
    *api.unknown_category.lock().unwrap() = Some("github-cli-missing".into());
    let old = rig_in(tempfile::tempdir().unwrap(), api, without(), fast());
    old.runner.pass().unwrap();
    assert_eq!(old.api.reports(), [end("failed", Some("runtime-error"))]);
    assert!(old.runner.store.get().is_none());
    // One that comes while the ticket waits for it is in time.
    let late = self::rig(vec![ticket("run_1")], FakeAgent { github_cli_comes_after: AtomicUsize::new(3), ..finished() });
    late.runner.pass().unwrap();
    assert_eq!(late.api.ends(), [end("handed-over", None)]);
    // A run without a ticket needs none.
    let plain = self::rig(vec![run("run_1")], without());
    plain.runner.pass().unwrap();
    assert_eq!(plain.api.ends(), [end("completed", None)]);
}

#[test]
fn a_second_ticket_is_not_taken_while_one_is_open() {
    let rig = rig(vec![ticket("run_1"), ticket("run_2")], finished());
    rig.runner.pass().unwrap();
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.ends(), [end("handed-over", None), end("failed", Some("runtime-error"))]);
    assert_eq!((rig.agent.started.lock().unwrap().len(), rig.runner.tickets.get().unwrap().run_id.as_str()), (1, "run_1"));
}

#[test]
fn a_ticket_waits_for_its_checkout_and_gives_up_when_none_comes() {
    let agent = finished();
    *agent.unready.lock().unwrap() = [Unready::Missing("not cloned".into()), Unready::BeingSetUp, Unready::BeingSetUp].into();
    let rig = rig(vec![ticket("run_1")], agent);
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.ends(), [end("handed-over", None)]);

    let agent = finished();
    *agent.unready.lock().unwrap() = (0..10_000).map(|_| Unready::Missing("not cloned".into())).collect();
    let rig = self::rig(vec![ticket("run_1")], agent);
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("failed", Some("project-unavailable"))]);
    assert!(rig.agent.started.lock().unwrap().is_empty());
    assert_eq!(rig.agent.held.load(Ordering::SeqCst), 0);
}

#[test]
fn a_ticket_whose_run_fails_leaves_no_pipeline_at_work() {
    // The server lets go of the ticket, so nothing may go on with it here.
    for (turn, category) in [(Turn::Ended(TurnStatus::Error), "agent-failed"), (Turn::Exited, "agent-exited"), (Turn::Gone, "canceled")] {
        let rig = rig(vec![ticket("run_1")], FakeAgent::new(&[Turn::Running, turn]));
        rig.runner.pass().unwrap();
        assert_eq!(rig.api.ends(), [end("failed", Some(category))]);
        assert_eq!((rig.agent.pipelines.ended(), rig.runner.tickets.get()), (vec![tickets::PIPELINE.to_string()], None), "{category}");
    }
    let timing = Timing { minute: Duration::from_millis(30), ..fast() };
    let late = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![ticket("run_1")]), FakeAgent::new(&[Turn::Running]), timing);
    late.runner.pass().unwrap();
    assert_eq!((late.api.ends(), late.agent.pipelines.ended().len()), (vec![end("failed", Some("timed-out"))], 1));
    let unsent = rig(vec![ticket("run_1")], FakeAgent { ticket_fails: true, ..finished() });
    unsent.runner.pass().unwrap();
    assert_eq!((unsent.api.reports(), unsent.agent.pipelines.ended().len()), (vec![end("failed", Some("agent-start-failed"))], 1));
}

#[test]
fn a_ticket_whose_first_turn_breaks_because_the_workspace_slept_is_handed_over() {
    for turn in [Turn::Ended(TurnStatus::Error), Turn::Exited] {
        let agent = FakeAgent::new(&[Turn::Running, turn]);
        agent.pipelines.slept.store(true, Ordering::SeqCst);
        let rig = rig(vec![ticket("run_1")], agent);
        rig.runner.pass().unwrap();
        assert_eq!(rig.api.ends(), [end("handed-over", None)]);
        // The pipeline is at it again: nothing here stops it or its agent.
        assert_eq!((rig.agent.pipelines.ended().len(), rig.agent.stops.load(Ordering::SeqCst)), (0, 0));
        assert!(rig.runner.tickets.get().unwrap().handed_over);
    }
    // A run without a ticket has nothing that would go on with it, and a tab somebody removed is gone.
    for (run, turn, category) in [(run("run_1"), Turn::Ended(TurnStatus::Error), "agent-failed"), (ticket("run_1"), Turn::Gone, "canceled")] {
        let agent = FakeAgent::new(&[Turn::Running, turn]);
        agent.pipelines.slept.store(true, Ordering::SeqCst);
        let rig = rig(vec![run], agent);
        rig.runner.pass().unwrap();
        assert_eq!(rig.api.ends(), [end("failed", Some(category))]);
    }
}

#[test]
fn a_ticket_the_server_ended_stops_its_pipeline_whenever_that_is_heard() {
    // At a heartbeat of its first turn.
    let timing = Timing { heartbeat: Duration::from_millis(5), ..fast() };
    let api = FakeApi::with(vec![ticket("run_1")]);
    *api.settled_after.lock().unwrap() = Some(1);
    let rig = rig_in(tempfile::tempdir().unwrap(), api, FakeAgent::new(&[Turn::Running]), timing);
    rig.runner.pass().unwrap();
    assert_eq!((rig.agent.pipelines.ended().len(), rig.runner.tickets.get()), (1, None));
    // As the answer to the handover.
    let api = FakeApi::with(vec![ticket("run_1")]);
    *api.settled_after.lock().unwrap() = Some(1);
    let rig = rig_in(tempfile::tempdir().unwrap(), api, finished(), fast());
    rig.runner.pass().unwrap();
    assert_eq!((rig.agent.pipelines.ended().len(), rig.runner.tickets.get()), (1, None));
    assert!(rig.runner.store.get().is_none());
}

#[test]
fn a_question_nobody_answers_in_the_first_turn_hands_the_ticket_over_with_it() {
    let timing = Timing { approval_grace: Duration::from_millis(40), ..fast() };
    let agent = FakeAgent::new(&[Turn::Running]);
    agent.pipelines.ask("session-1", "tab-1", "Which database?");
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![ticket("run_1")]), agent, timing.clone());
    let began = Instant::now();
    rig.runner.pass().unwrap();
    assert!(began.elapsed() >= timing.approval_grace);
    // Neither a failure of the run nor one of the automation.
    assert_eq!(rig.api.ends(), [end("handed-over", None)]);
    assert_eq!(rig.agent.pipelines.unanswered.lock().unwrap().iter().map(|asked| asked.why.as_str()).collect::<Vec<_>>(), ["Which database?"]);
    assert!(rig.agent.pipelines.ended().is_empty());

    // An agent that fell back to asking about everything is not waited for.
    let agent = FakeAgent::new(&[Turn::Running]);
    agent.pipelines.fall_back("session-1", "tab-1");
    let rig = self::rig(vec![ticket("run_1")], agent);
    let began = Instant::now();
    rig.runner.pass().unwrap();
    assert!(began.elapsed() < fast().approval_grace);
    assert_eq!(rig.api.ends(), [end("handed-over", None)]);

    // Somebody who may answer is there: it is theirs, up to the run's limit.
    let timing = Timing { approval_grace: Duration::from_millis(10), minute: Duration::from_millis(60), ..fast() };
    let agent = FakeAgent::new(&[Turn::Running]);
    agent.pipelines.ask("session-1", "tab-1", "Which database?");
    agent.approver.store(true, Ordering::SeqCst);
    let rig = rig_in(tempfile::tempdir().unwrap(), FakeApi::with(vec![ticket("run_1")]), agent, timing);
    rig.runner.pass().unwrap();
    assert!(rig.agent.pipelines.unanswered.lock().unwrap().is_empty());
}

#[test]
fn a_handover_the_server_did_not_hear_is_said_again_and_reported_on_only_then() {
    let rig = rig(vec![ticket("run_1")], finished());
    // `started` and every try of the handover are lost.
    rig.api.fail_reports.store(1 + REPORT_ATTEMPTS as usize, Ordering::SeqCst);
    rig.runner.pass().unwrap();
    assert!(!rig.runner.tickets.get().unwrap().handed_over);
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("handed-over", None)]);
    assert!(rig.runner.tickets.get().unwrap().handed_over && rig.runner.store.get().is_none());
}

#[test]
fn a_restart_in_a_tickets_first_turn_hands_it_over_and_one_before_it_ends_it() {
    let started = || Record::Started { run_id: "run_1".into(), session_id: "session-1".into(), tab_id: "tab-1".into(), pipeline_id: Some(tickets::PIPELINE.into()) };
    let rig = restarted(started(), Vec::new());
    rig.agent.pipelines.insert(crate::issue_pipeline::ticket::TicketRun { run_id: "run_1".into(), ..Default::default() });
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("handed-over", None)]);
    assert!(rig.runner.tickets.get().unwrap().handed_over && rig.agent.started.lock().unwrap().is_empty());
    // Nobody can say how its pipeline stands: the run is not called failed for that.
    let rig = restarted(started(), Vec::new());
    rig.agent.pipelines.unreadable.store(true, Ordering::SeqCst);
    assert!(rig.runner.pass().is_err() && rig.api.reports().is_empty() && rig.runner.store.get().is_some());
    // Its pipeline is not there any more.
    let rig = restarted(started(), Vec::new());
    rig.runner.pass().unwrap();
    assert_eq!(rig.api.reports(), [end("failed", Some("runtime-error"))]);
    // Claimed, and nobody knows whether the author got the ticket.
    let rig = restarted(Record::Claimed { run_id: "run_1".into() }, Vec::new());
    rig.agent.pipelines.insert(crate::issue_pipeline::ticket::TicketRun { run_id: "run_1".into(), ..Default::default() });
    rig.runner.pass().unwrap();
    assert_eq!((rig.api.reports(), rig.agent.pipelines.ended().len()), (vec![end("failed", Some("runtime-error"))], 1));
}

#[test]
fn a_record_from_before_tickets_still_reads() {
    let record: Record = serde_json::from_value(json!({ "stage": "started", "runId": "run_1", "sessionId": "s", "tabId": "t" })).unwrap();
    assert_eq!(record, Record::Started { run_id: "run_1".into(), session_id: "s".into(), tab_id: "t".into(), pipeline_id: None });
    let plain = Record::Started { run_id: "run_1".into(), session_id: "s".into(), tab_id: "t".into(), pipeline_id: None };
    assert!(!serde_json::to_string(&plain).unwrap().contains("pipelineId"));
}
