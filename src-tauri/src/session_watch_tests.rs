//! The session watcher against a real transcript (#203).
//!
//! Each tab here is a PTY-first Claude tab as the app runs one, less the CLI.
//! The transcript is the recorded `interactive_session.jsonl`, written into
//! the file the tab tails record by record.
//!
//! No test waits for a watcher deadline. The watcher takes the moment it judges from
//! and the time each pane last drew as arguments, so the rig keeps a clock of
//! its own that only moves when a test moves it, and reads the transcript on
//! the test's thread instead of leaving it to the poll thread. A five-minute
//! silence is `advance(PATIENCE.stall)`, and a machine too busy to schedule a
//! thread for a second changes nothing. Tests of a real pane or settings
//! restart wait for their events, never for an amount of time to pass.
use std::cell::Cell;
use std::time::Duration;

use serde_json::json;

use super::*;
use crate::recovery::Patience;

const PATIENCE: Patience = Patience::DEFAULT;
/// The smallest step the rig's clock is moved by.
const MOMENT: Duration = Duration::from_millis(1);
/// Where a [`Rig::reading`] pane keeps what it has read, in the rig's directory.
const READ_BY_THE_PANE: &str = "read-by-the-pane";
const SESSION: &str = "watched-session";
const TAB: &str = "watched-tab";
const FIXTURE: &str = include_str!("harness/claude/fixtures/interactive_session.jsonl");

fn automation_completion_waits_for_a_followup_turn_already_open() {
    let rig = Rig::new();
    rig.start_turn();
    assert!(rig.manager.automation_execution_continues(SESSION, TAB));
}

fn automation_completion_holds_the_tab_lock_through_the_transition() {
    let rig = Rig::new();
    let manager = rig.manager.clone();
    let runtime = rig.rt.clone();
    let (entered, ready) = std::sync::mpsc::channel();
    let (release, proceed) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let task = scope.spawn(move || manager.with_automation_quiescent(SESSION, TAB, None, || {
            entered.send(()).unwrap();
            proceed.recv_timeout(Duration::from_secs(10)).unwrap();
        }));
        ready.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(runtime.try_lock().is_err(), "a new turn must wait until the transition finishes");
        release.send(()).unwrap();
        assert_eq!(task.join().unwrap(), Some(()));
        runtime.lock().unwrap().open_turn();
    });
    assert!(rig.manager.automation_execution_continues(SESSION, TAB));
    // Even if the new turn closes before an older callback acquires the lock,
    // its generation cannot be mistaken for the previous turn's.
    runtime.lock().unwrap().turn_open = false;
    assert_eq!(rig.manager.with_automation_quiescent(SESSION, TAB, Some(0), || "stale"), None);
}

fn deferred_automation_keeps_tab_working_until_reconciled() {
    let rig = Rig::new();
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "automation", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
    rig.manager.set_display_status(&mut rig.rt.lock().unwrap(), TabStatus::Completed);
    rig.manager.automation_deferred_status(SESSION, TAB, true);
    assert_eq!(rig.status(), TabStatus::InProgress);
    assert_eq!(index::get(SESSION).unwrap().tab(TAB).unwrap().status, TabStatus::InProgress);
    assert!(rig.manager.idle_for(SESSION, TAB, Instant::now()).is_none());
    rig.manager.automation_deferred_status(SESSION, TAB, false);
    assert_eq!(rig.status(), TabStatus::Completed);
    assert_eq!(index::get(SESSION).unwrap().tab(TAB).unwrap().status, TabStatus::Completed);
    // Even if the user already read the tab (Completed -> Idle), deferring
    // still marks it InProgress so the idle reaper will not stop it.
    rig.manager.set_display_status(&mut rig.rt.lock().unwrap(), TabStatus::Idle);
    rig.manager.automation_deferred_status(SESSION, TAB, true);
    assert_eq!(rig.status(), TabStatus::InProgress);
    assert!(rig.manager.idle_for(SESSION, TAB, Instant::now()).is_none());
}

fn row_status_distinguishes_live_permission_question_and_plan_and_clears_after_answer() {
    let rig = Rig::new();
    for (tool, expected) in [("Bash", "needs_permission"), ("AskUserQuestion", "needs_answer"), ("ExitPlanMode", "review_plan")] {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::PermissionRequested {
            request_id: tool.into(), tool_use_id: tool.into(), tool_name: tool.into(), input: json!({}),
            title: None, description: None, reason: None, cwd: None, agent_id: None, agent_type: None, options: vec![],
        }, None);
        assert_eq!(rt.status, TabStatus::Waiting);
        assert_eq!(row_status::activity(&rt), Some(expected));
        rig.manager.apply(&mut rt, Payload::PermissionDecided { request_id: tool.into(), tool_use_id: Some(tool.into()), allowed: true, label: "Allowed".into(), automatic: true }, None);
        assert!(rt.pending.is_empty());
        assert_ne!(row_status::activity(&rt), Some(expected));
    }
    let mut rt = rig.rt.lock().unwrap();
    rt.stopping = true;
    assert_eq!(row_status::activity(&rt), Some("stopping"));
    rt.stopping = false;
    rt.setup_failed = true;
    assert_eq!(row_status::activity(&rt), Some("setup_failed"));
}

fn row_status_keeps_a_failed_launch_through_completion_and_idle_until_work_restarts() {
    let rig = Rig::new();
    let mut rt = rig.rt.lock().unwrap();
    rt.engine = Engine::None;
    rt.turn_open = true;
    rig.manager.fail_open_turn(&mut rt, &recovery::EarlyExit::said("Agent exited before starting"));
    assert!(!rt.turn_open);
    assert_eq!(rt.status, TabStatus::Waiting);
    assert_eq!(row_status::activity(&rt), Some("setup_failed"));
    rig.manager.set_status(&mut rt, TabStatus::Idle);
    assert_eq!(row_status::activity(&rt), Some("setup_failed"));
    rig.manager.set_status(&mut rt, TabStatus::InProgress);
    assert_eq!(row_status::activity(&rt), None);
}

#[derive(Default)]
struct Observer {
    rt: Mutex<std::sync::Weak<Mutex<TabRuntime>>>,
    completed: Mutex<Vec<(String, String, Option<String>)>>,
    interrupts: std::sync::atomic::AtomicUsize,
    answered: Mutex<Vec<(String, String)>>,
    /// Automation failures and lost runs, by message.
    failed: Mutex<Vec<String>>,
    /// What the terminal showed when a message for it was held.
    held: Mutex<Vec<String>>,
    /// Tab status notifications emitted by SessionManager.
    statuses: Mutex<Vec<(String, TabStatus)>>,
}

impl SessionObserver for Observer {
    fn tab_status(&self, key: String, status: TabStatus) {
        self.statuses.lock().unwrap().push((key, status));
    }
    fn interrupted(&self, _key: &str) {
        self.interrupts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn answered(&self, session: &str, tab: &str) {
        self.answered.lock().unwrap().push((session.into(), tab.into()));
    }
    fn message_held(&self, _session: &str, _tab: &str, why: &str) {
        self.held.lock().unwrap().push(why.into());
    }
    fn automation_failed(&self, _session: &str, _tab: &str, message: &str) {
        self.failed.lock().unwrap().push(message.into());
    }
    fn automation_execution_lost(&self, _session: &str, _tab: &str, message: &str) {
        self.failed.lock().unwrap().push(message.into());
    }
    fn automation_completed(&self, session: &str, tab: &str, message: Option<String>, _generation: u64) {
        let rt = self.rt.lock().unwrap().upgrade().unwrap();
        // Another thread may hold the lock for a moment, as the input thread a
        // typed `/effort` starts does. Only the caller holding it never lets go.
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match rt.try_lock() {
                Ok(_) => break,
                Err(std::sync::TryLockError::WouldBlock) if Instant::now() < deadline => std::thread::sleep(MOMENT),
                Err(_) => panic!("completion must release the tab lock before calling the observer"),
            }
        }
        self.completed.lock().unwrap().push((session.into(), tab.into(), message));
    }
}

/// The fixture's first turn: everything up to the record that says it ended,
/// and that record.
fn first_turn() -> (String, String) {
    let lines: Vec<&str> = FIXTURE.lines().collect();
    let end = lines.iter().position(|l| l.contains(r#""subtype":"turn_duration""#)).expect("the fixture records its turn's end");
    let body = lines[..end].iter().map(|l| format!("{l}\n")).collect();
    (body, format!("{}\n", lines[end]))
}

struct Rig {
    manager: SessionManager,
    observer: Arc<Observer>,
    rt: Arc<Mutex<TabRuntime>>,
    tail: Arc<tui::Tail>,
    pane: String,
    token: String,
    transcript: PathBuf,
    /// The rig's clock. Every event the rig causes is stamped with it, and
    /// every pass of the watcher judges from it.
    now: Cell<Instant>,
    /// When the pane last drew, by the rig's clock.
    drew: Cell<Option<Instant>>,
    _dir: tempfile::TempDir,
    _home: store::TempHome,
}

fn a_shared_session_may_switch_to_bypass_at_the_hosts_choice() {
    struct StopBeforeGuards<'a>(&'a SessionManager);
    impl Drop for StopBeforeGuards<'_> {
        fn drop(&mut self) {
            // Stop invalidates the CLI under its runtime lock, fencing late
            // transcript callbacks, and confirms process exit before either
            // the program override or the process-wide test home is released.
            self.0.closing();
            self.0.stop(SESSION, TAB).unwrap();
        }
    }
    struct TeardownUnwind;

    for unwinding in [false, true] {
        let mut rig = Rig::new();
        // An idle mode change really restarts the CLI. Keep that path under
        // test without depending on (or launching) an installed agent.
        rig.pane = SessionManager::pane_id(TAB);
        let program = rig._dir.path().join("claude-fixture");
        let ran = rig._dir.path().join("claude-fixture.ran");
        // Stay alive after the marker so teardown must stop a real process;
        // a lucky watcher tick cannot make the cleanup assertions pass.
        std::fs::write(&program, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$0.ran\"\nIFS= read -r line\n").unwrap();
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let _program = claude::pty::claude_program_for_tests(program);
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
            "title": "shared", "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": "claude", "permissionMode": "default", "created": index::now() }]
        })).unwrap();
        index::save(&[entry]).unwrap();
        rig.manager.sharing.lock().unwrap().sessions.insert(SESSION.into(),
            crate::local_sharing::Share::new("host".into(), "".into(), String::new()));
        let pid = Cell::new(None);
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _stop = StopBeforeGuards(&rig.manager);
            rig.manager.set_permission_mode(SESSION, TAB, "bypassPermissions").unwrap();
            assert_eq!(rig.mode(), now_in("bypassPermissions"));
            let deadline = Instant::now() + Duration::from_secs(30);
            while !std::fs::read_to_string(&ran).is_ok_and(|args| args.lines().any(|arg| arg == "--dangerously-skip-permissions")) {
                assert!(Instant::now() < deadline, "the restarted fixture never received the host's requested mode");
                std::thread::sleep(MOMENT);
            }
            pid.set(rig.manager.terminals.pid(&rig.pane));
            assert!(rig.manager.terminals.is_running(&rig.pane));
            if unwinding { std::panic::panic_any(TeardownUnwind); }
        }));
        assert_eq!(outcome.is_err(), unwinding);
        if let Err(payload) = outcome { assert!(payload.is::<TeardownUnwind>()); }
        assert!(rig.released(), "late watcher callbacks must no longer own a CLI");
        assert!(!crate::harness::host::group_or_process_alive(pid.get().unwrap()), "the fixture must exit before releasing the test home");
        assert_eq!(rig.mode(), now_in("bypassPermissions"));
    }
}

fn a_shared_session_takes_a_bypass_tab_at_the_hosts_choice() {
    let rig = Rig::new();
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "shared", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "permissionMode": "default", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
    let tab = |mode: &str| crate::session_ops::NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: Some(mode.into()) };
    rig.manager.sharing.lock().unwrap().sessions.insert(SESSION.into(),
        crate::local_sharing::Share::new("host".into(), "".into(), String::new()));
    assert_eq!(rig.manager.add_tab(SESSION, &tab("bypassPermissions")).unwrap().permission_mode, "bypassPermissions");
    assert_eq!(rig.manager.add_tab(SESSION, &tab("plan")).unwrap().permission_mode, "plan");
    rig.manager.sharing.lock().unwrap().sessions.clear();
    assert_eq!(rig.manager.add_tab(SESSION, &tab("bypassPermissions")).unwrap().permission_mode, "bypassPermissions");
}

impl Rig {
    /// A tab with no pane process behind it: what its pane draws, and when,
    /// is the test's to say.
    fn new() -> Self {
        Self::of(CliKind::Claude, "")
    }

    fn with_live_pane() -> Self {
        Self::running("sh -c 'read line'")
    }

    /// A tab whose pane runs `command`, in place of the CLI.
    fn running(command: &str) -> Self {
        let rig = Self::new();
        rig.run(command);
        rig
    }

    /// Start `command` in the tab's pane.
    fn run(&self, command: &str) {
        let sink = Arc::new(crate::sink::BroadcastSink::new(256));
        let spec = pty::PaneSpec {
            cwd: self._dir.path().to_str().unwrap(), cols: 80, rows: 24,
            command: Some(command), env: &[],
        };
        self.manager.terminals.spawn(sink, &self.pane, spec).unwrap();
    }

    /// A tab whose pane's program takes in everything written into it, as a
    /// CLI reading its input does, and keeps it in [`READ_BY_THE_PANE`], so
    /// the test can see how much it has read.
    fn reading() -> Self {
        let rig = Self::new();
        let kept = rig._dir.path().join(READ_BY_THE_PANE);
        std::fs::write(&kept, "").unwrap();
        rig.run(&format!("cat > '{}'", kept.display()));
        rig
    }

    /// Wait until the pane's program (a [`Rig::reading`] one) has read the
    /// `enters` Enters written into it so far, and nothing is left unread.
    ///
    /// An empty input queue alone does not say that: Linux finishes a write
    /// into the master before its line discipline holds the byte, so right
    /// after an Enter is written the queue can read empty with the Enter not
    /// yet in it. A wait that stopped there let the next nudge find that
    /// Enter unread a moment later and stand back as "stalled" (PRO-513).
    fn pane_has_read(&self, enters: usize) {
        let kept = self._dir.path().join(READ_BY_THE_PANE);
        let read = || std::fs::read(&kept).expect("a pane that keeps what it reads").len();
        let deadline = Instant::now() + Duration::from_secs(60);
        while read() < enters {
            assert!(Instant::now() < deadline, "the pane read {} of {enters} Enter(s)", read());
            std::thread::sleep(MOMENT);
        }
        assert_eq!(std::fs::read(&kept).unwrap(), b"\n".repeat(enters), "it read the Enters, each a line's end, and nothing else");
        assert_eq!(self.manager.terminals.unread_input(&self.pane), Some(0), "nothing is left in its input");
    }

    /// From now on, each stage the tab tells a continuation's dialog.
    fn hear_deliveries(&self) -> Arc<Mutex<Vec<String>>> {
        let heard = Arc::new(Mutex::new(Vec::new()));
        let into = heard.clone();
        self.manager.sink.listen("prompt_delivery", Box::new(move |payload| {
            let told: serde_json::Value = serde_json::from_str(payload).unwrap();
            assert_eq!((told["sessionId"].as_str(), told["tabId"].as_str()), (Some(SESSION), Some(TAB)));
            into.lock().unwrap().push(format!("{}:{}", told["seq"], told["stage"].as_str().unwrap()));
        }));
        heard
    }

    fn counts(&self) -> (usize, usize) {
        self.manager.turn_counts_at(self.now.get())
    }

    /// A tab on either CLI, opened on a transcript that already holds
    /// `history`: a conversation the tab is resuming.
    fn of(kind: CliKind, history: &str) -> Self {
        let home = store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(256));
        let observer = Arc::new(Observer::default());
        // Through the constructor: the endpoint's fields are the hooks
        // module's business. Nothing here listens on it.
        let control = crate::hooks::prepare_control().unwrap();
        let manager = SessionManager::new(
            sink,
            observer.clone(),
            Arc::new(Host::new()),
            Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()),
            Arc::new(Default::default()),
            control,
        );
        let pane = format!("{SESSION}-{TAB}");
        let transcript = dir.path().join("transcript.jsonl");
        std::fs::write(&transcript, history).unwrap();
        let tail = Arc::new(match kind {
            CliKind::Claude => tui::Tail::opening(transcript.clone(), claude::transcript::decode_line, Default::default()).marking(claude::transcript::decode_marked),
            CliKind::Codex => tui::Tail::opening(transcript.clone(), codex::rollout::decode_line, Default::default()).marking(codex::rollout::decode_marked),
        });
        let token = crate::hooks::mint_token();
        let now = Instant::now();
        let rt = Arc::new(Mutex::new(TabRuntime {
            session_id: SESSION.into(),
            tab_id: TAB.into(),
            acting_bot: None,
            bot_builtin: None,
            harness: match kind {
                CliKind::Claude => "claude".into(),
                CliKind::Codex => "codex".into(),
            },
            seq: 0,
            source_timestamp: None,
            message_times: HashMap::new(),
            live_text: Default::default(),
            compaction: compaction::Admission::default(), stdio_compaction: None, stdio_starting: false, setup_failed: false, turn_failed: false, failure_told: false, usage_limit: None, stdio_writer: None, stdio_authority: None, stdio_launch_permit: None, stdio_receipt: None, stdio_followups: Default::default(), stdio_retiring: None, codex_project_left_out: false,
            status: TabStatus::Idle,
            child: None,
            child_pid: None,
            environment: Default::default(),
            engine: Engine::Cli(CliTab {
                usage_account: None,
                harness: kind,
                mode: "default".into(),
                pane_id: pane.clone(),
                generation: 0,
                launched_at: now,
                restart_when_idle: false,
                settings_asked_at: None,
                launched_for: None,
                status_names_model: false,
                status_context_max: None,
                settings_command_is_ours: false,
                ready: Arc::new(tui::Ready::new(kind == CliKind::Claude)),
                recorded: false,
                tail: tail.clone(),
                echoed: Default::default(),
                lapsed: Default::default(),
                awaiting_delivery: None,
                delivery_sent_at: None,
                accept_by: None,
                nudge_by: None,
                nudges_left: 0,
                entered_at: None,
                held: Vec::new(),
                prompts: RecordedPrompts::default(),
                input: InputBox::default(),
                resend_after_abort: None,
                codex_interrupt_hooks_owed: 0,
                codex_prompt_starts_turn: false,
                decisions: HashMap::new(),
                turn_tail: Default::default(),
                transcript_turn: None,
                transcript_end_owed: false,
                command: "claude".into(),
                origin: Origin { token: token.clone(), transcript_root: dir.path().to_path_buf(), conversation: None },
                by_hand: None,
            }),
            pending: HashMap::new(),
            mcp_questions: HashMap::new(),
            queued: Vec::new(),
            held_queue: Default::default(),
            turn_open: false,
            turn_generation: 0,
            automation_completions_in_flight: 0,
            turn_opener: None,
            compact_completed: false,
            compact_boundary_at: None,
            turn_started_at: None,
            turn_usage: Default::default(),
            turn_by_command: false,
            signed_out_in_turn: false,
            auth_retry_loop_aborted: false,
            turn_local_owner_generation: None,
            turn_owner: TurnOwner::default(),
            non_local_input_rev: 0,
            stop_rev: 0,
            stops_asked: 0,
            structured_callback_token: None,
            lent_grant_id: None,
            pending_api_error: None,
            provider_diagnostics: HashMap::new(),
            last_activity: now,
            open_tool_calls: HashSet::new(),
            recovery: None,
            incidents: Default::default(),
            stalled_at: None,
            recovery_since: None,
            agent_worked_in_turn: false,
            last_settings_report: None, collaboration_stance: None, collaboration_raw: None, collaboration_prompts: HashMap::new(), auto_resume_prompts: HashMap::new(), portfolio_manager_prompts: HashSet::new(), queued_lent_grants: HashMap::new(), suppress_unarchive: false, collaboration_settings: HashMap::new(),
            reported_mode_to_judge: None,
            restart_claim: None,
            route_switch_after_turn: false,
            route_turn_unfinished: false,
            route_notice: None,
            route_sign_in: false,
            route_unsettled_since: None,
            route_unsettled_told: false,
            stopping: false,
            stop_in_flight: false,
            stopping_process: None,
            stopping_child: None,
            background: None,
            last_background_tasks: Vec::new(),
            structured_bg_tasks: HashMap::new(),
            structured_active_subagents: HashSet::new(),
            structured_task_calls: HashMap::new(),
            structured_seen_bg_calls: HashSet::new(),
            left_at: None,
            prepared_baseline: None,
            asker: Default::default(),
            history_reconciled: false,
            unsaved_held_event: None,
            unsaved_told: false,
            log_path: dir.path().join("tab.jsonl"),
            me: std::sync::Weak::new(),
        }));
        rt.lock().unwrap().me = Arc::downgrade(&rt);
        *observer.rt.lock().unwrap() = Arc::downgrade(&rt);
        manager.tabs.lock().unwrap().insert(key_of(SESSION, TAB), rt.clone());
        // No `follow_transcript`: the poll thread would read the file
        // whenever it was next scheduled. `pump` is what it runs, and the rig
        // runs it itself, so a record is read exactly when a test appends it.
        Rig { manager, observer, rt, tail, pane, token, transcript, now: Cell::new(now), drew: Cell::new(None), _dir: dir, _home: home }
    }

    /// Time passes, and nothing else happens.
    fn advance(&self, by: Duration) {
        self.now.set(self.now.get() + by);
    }

    /// The app stamps what it hears with the machine's clock. Put the rig's
    /// clock on it instead, so the test alone decides how long ago it was.
    fn stamp(&self) {
        self.rt.lock().unwrap().last_activity = self.now.get();
    }

    /// Records land in the transcript and the tab reads them, now.
    fn append(&self, records: &str) {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().append(true).open(&self.transcript).unwrap();
        file.write_all(records.as_bytes()).unwrap();
        drop(file);
        self.manager.pump(&self.rt, &self.tail);
        assert_eq!(self.tail.offset(), std::fs::metadata(&self.transcript).unwrap().len(), "the tab has read all of it");
        self.stamp();
    }

    /// The prompt and the reply land in the transcript; the tab is working.
    fn start_turn(&self) {
        self.append(&first_turn().0);
        assert!(self.rt.lock().unwrap().turn_open);
        assert_eq!(self.status(), TabStatus::InProgress);
        assert!(self.kinds().iter().any(|k| k == "assistant_text"));
    }

    /// The transcript records that the turn ended; no hook says so.
    fn end_turn_in_transcript(&self) {
        self.append(&first_turn().1);
    }

    /// The pane draws something, now.
    fn pane_draws(&self) {
        self.drew.set(Some(self.now.get()));
    }

    /// The pane draws meaningful (non-spinner) terminal text, now.
    fn pane_prints(&self, text: &str) {
        self.manager.test_screens.lock().unwrap().insert(self.pane.clone(), text.to_string());
        self.drew.set(Some(self.now.get()));
    }

    /// One pass of the watcher, at the rig's present moment.
    fn tick(&self) {
        self.manager.watch_tabs(PATIENCE, self.now.get(), |pane| {
            assert_eq!(pane, self.pane);
            self.drew.get()
        });
    }

    fn status(&self) -> TabStatus {
        self.rt.lock().unwrap().status
    }

    fn recovery(&self) -> Option<RecoveryKind> {
        self.rt.lock().unwrap().recovery
    }

    fn turn_open(&self) -> bool {
        self.rt.lock().unwrap().turn_open
    }

    fn transcript_turn(&self) -> Option<tui::TurnMark> {
        match &self.rt.lock().unwrap().engine {
            Engine::Cli(p) => p.transcript_turn,
            _ => None,
        }
    }

    fn events(&self) -> Vec<AgentEvent> {
        let path = self.rt.lock().unwrap().log_path.clone();
        store::read_lines(&path).unwrap()
    }

    fn kinds(&self) -> Vec<String> {
        self.events().iter().map(|e| serde_json::to_value(&e.payload).unwrap()["type"].as_str().unwrap_or("").to_string()).collect()
    }

    fn completed_turns(&self) -> usize {
        self.kinds().iter().filter(|k| *k == "turn_completed").count()
    }

    /// What the log says the banner is now, as a reload would restore it.
    fn banner(&self) -> Option<RecoveryKind> {
        self.events().iter().filter_map(|e| match &e.payload { Payload::Recovery { kind } => Some(*kind), _ => None }).next_back().flatten()
    }

    /// A hook frame from the tab's CLI, now.
    fn hook(&self, event: &str, payload: serde_json::Value) {
        self.manager.on_hook(HookFrame { tab: TAB.into(), session: SESSION.into(), token: self.token.clone(), event: event.into(), payload });
        self.stamp();
    }
}

fn codex_pretool_reports_acknowledge_without_overriding_the_provider_policy() {
    for mode in ["bypassPermissions", "auto", "plan"] {
        let rig = Rig::in_mode(CliKind::Codex, mode);
        let reply = rig.manager.on_hook(HookFrame {
            session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(),
            event: "PreToolUse".into(),
            payload: json!({"tool_name":"shell", "tool_input":{"command":"pwd"}}),
        });
        assert_eq!(reply.output, Some(json!({})), "{mode}: the local-owner bridge needs an explicit acknowledgement, not a missing reply");
        assert!(reply.refused.is_none());
        assert!(rig.rt.lock().unwrap().pending.is_empty());
        assert_eq!(rig.launch_mode().as_deref(), Some(mode));
    }
}

fn a_pretool_report_from_a_replaced_launch_is_not_acknowledged() {
    let rig = Rig::in_mode(CliKind::Codex, "bypassPermissions");
    let reply = rig.manager.on_hook_pumping(HookFrame {
        session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(),
        event: "PreToolUse".into(), payload: json!({"tool_name":"shell", "tool_input":{"command":"pwd"}}),
    }, |rt, _| {
        let mut rt = rt.lock().unwrap();
        let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
        p.origin.token = crate::hooks::mint_token();
    });
    assert!(reply.output.is_none(), "a stale launch must still fail closed at the owner bridge");
}

/// The card a permission hook frame draws in a tab in `mode`, as its log
/// records it, and what the hook was told. The reader answers `answer`.
fn permission_card(kind: CliKind, mode: &str, gate: &str, payload: Value, answer: Decision) -> (Value, HookReply) {
    let rig = Rig::in_mode(kind, mode);
    // These tests exercise cards, including discovery commands whose cards
    // the default read-only policy would now skip.
    let mut settings = store::settings::load();
    settings.agents.read_only_commands = false;
    store::settings::save(&settings).unwrap();
    let manager = rig.manager.clone();
    let frame = HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: gate.into(), payload };
    let worker = std::thread::spawn(move || manager.on_hook(frame));
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(Instant::now() < deadline, "the hook must publish a permission request");
        std::thread::sleep(MOMENT);
    };
    let event = rig.events().into_iter().find(|e| matches!(e.payload, Payload::PermissionRequested { .. })).unwrap();
    {
        let rt = rig.rt.lock().unwrap();
        let Engine::Cli(p) = &rt.engine else { unreachable!() };
        p.decisions[&request].sender.send(QueuedDecision { decision: answer, mobile: None }).ok().unwrap();
    }
    let reply = worker.join().unwrap();
    (serde_json::to_value(event.payload).unwrap(), reply)
}

#[cfg(unix)]
#[test]
fn a_revoked_phone_cannot_deliver_its_cli_hook_approval() { withheld_mobile_reply(Withhold::RevokeApproval); }

#[cfg(unix)]
#[test]
fn a_cancelled_hook_cannot_deliver_a_queued_phone_approval() { withheld_mobile_reply(Withhold::Cancel); }

#[cfg(unix)]
#[test]
fn a_revoked_phone_cannot_deliver_its_claude_question_answer() { withheld_mobile_reply(Withhold::RevokeAnswer); }

#[cfg(unix)]
#[test]
fn a_failed_hook_write_does_not_report_a_phone_answer() { withheld_mobile_reply(Withhold::Disconnect); }

// These speak the hook protocol over its Unix socket; Windows has its own pipe.
#[cfg(unix)]
enum Withhold { RevokeApproval, RevokeAnswer, Cancel, Disconnect }

#[cfg(unix)]
fn withheld_mobile_reply(reason: Withhold) {
    use std::io::{Read, Write};
    use std::os::unix::net::UnixStream;
    let rig = Rig::in_mode(CliKind::Claude, "manual");
    let mut settings = store::settings::load();
    settings.agents.read_only_commands = false;
    store::settings::save(&settings).unwrap();
    let phone = crate::local_runtime::mobile::ApprovalPhone::register(&rig.manager);
    let manager = rig.manager.clone();
    let (entered, paused) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    let (finished, completion) = std::sync::mpsc::channel();
    let barrier = Mutex::new(Some((entered, released)));
    let socket = crate::hooks::serve_private(crate::hooks::prepare_control().unwrap(), move |frame| {
        let reply = manager.on_hook(frame);
        let (entered, released) = barrier.lock().unwrap().take().unwrap();
        entered.send(()).unwrap();
        released.recv_timeout(Duration::from_secs(10)).unwrap();
        let finished = finished.clone();
        crate::hooks::after_reply(Box::new(move || finished.send(()).unwrap()));
        reply
    }, |_| unreachable!()).unwrap();
    let mut stream = UnixStream::connect(socket).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let frame = HookFrame {
        session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PermissionRequest".into(),
        payload: if matches!(reason, Withhold::RevokeAnswer) {
            json!({"cwd":"/workspace/app","tool_name":"AskUserQuestion","tool_input":{"questions":[{"question":"Which branch?","header":"Branch","options":[]}]}})
        } else {
            json!({"cwd": "/workspace/app", "tool_name": "Bash", "tool_input": {"command": "printf hello"}})
        },
    };
    writeln!(stream, "{}", serde_json::to_string(&frame).unwrap()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(Instant::now() < deadline, "the hook must publish a permission request");
        std::thread::sleep(MOMENT);
    };
    if matches!(reason, Withhold::RevokeAnswer) {
        phone.answer_question(&rig.manager, SESSION, TAB, &request);
    } else {
        phone.answer(&rig.manager, SESSION, TAB, &request, "allow");
    }
    paused.recv_timeout(Duration::from_secs(10)).unwrap();
    let status = rig.rt.lock().unwrap().status;
    let mut peer = Some(stream);
    match reason {
        Withhold::Cancel => rig.manager.cancel_asks(&mut rig.rt.lock().unwrap()),
        Withhold::Disconnect => drop(peer.take()),
        _ => phone.revoke(&rig.manager),
    }
    release.send(()).unwrap();
    completion.recv_timeout(Duration::from_secs(10)).unwrap();
    if let Some(mut stream) = peer {
        let mut line = String::new();
        stream.read_to_string(&mut line).unwrap();
        assert_eq!(serde_json::from_str::<HookReply>(&line).unwrap(), reply_for(CliKind::Claude, "PermissionRequest", Decision::Deny));
    }
    assert!(rig.rt.lock().unwrap().pending.is_empty());
    assert_eq!(rig.rt.lock().unwrap().status, status);
    assert!(rig.observer.answered.lock().unwrap().is_empty());
}

/// A recorded POSIX directory as this system writes an absolute one, in a
/// fixture's text: the gates only trust absolute directories.
fn fixture_paths(text: &str) -> String {
    if cfg!(windows) { text.replace("/workspace/", "C:/workspace/") } else { text.to_string() }
}

fn permission_context_survives_the_hook_without_changing_tool_input() {
    // The app's own gate is said apart from the agent's words (#775).
    for (gate, input, description, reason) in [
        ("PreToolUse", json!({"command":"git status --short --branch", "workdir":&*fixture_paths("/workspace/app")}), Value::Null, json!("Approval is required because this session is set to Ask every time.")),
        ("PermissionRequest", json!({"cmd":"pwd", "workdir":&*fixture_paths("/workspace/other"), "justification":"Inspect the selected checkout"}), json!("Inspect the selected checkout"), json!(codex::pty::OUTSIDE_SANDBOX)),
    ] {
        let (payload, _) = permission_card(CliKind::Codex, "manual", gate, json!({"cwd":&*fixture_paths("/workspace/app"), "tool_name":"Bash", "tool_input":input}), Decision::Deny);
        assert_eq!(payload["cwd"], &*fixture_paths("/workspace/app"), "the hook's directory must reach the recorded permission event");
        assert_eq!(payload["description"], description, "{gate}: the description is the agent's own words, never the app's");
        assert_eq!(payload["reason"], reason, "{gate}: why the card is up");
        assert_eq!(payload["input"], input, "display context must not rewrite the provider's tool arguments");
    }
}

/// Codex 0.166.0's hooks for one command the model asks to run outside the
/// sandbox, as a session's first command, recorded from the real TUI in Ask
/// every time (`-a on-request -s workspace-write`) against a stand-in model on
/// 2026-11-06. The model is a code-mode one, as every model Codex lists is:
/// it writes a script for Codex's `exec` tool, and the script runs the
/// command. Each hook has a start record with its stdin and an end record
/// with what it printed, so hooks that waited at once are replayed that way.
/// Only paths are rewritten.
const FIRST_COMMAND: &str = include_str!("harness/codex/fixtures/permission_gates_first_command.jsonl");
/// The same, with the command denied, and the model running it once more.
const DENIED: &str = include_str!("harness/codex/fixtures/permission_gates_denied.jsonl");
/// The same, with the card left for a while: `exec` hands the turn back to
/// the model after its yield time while the call waits on the card, and
/// the model runs the same command again. The hook that recorded it turned
/// the repeat away as TerminalX now does.
const REPEATED_WHILE_WAITING: &str = include_str!("harness/codex/fixtures/permission_gates_repeated_while_waiting.jsonl");
/// The same, with the command allowed and its card to leave the sandbox left
/// for a while: the model's repeat reaches `PreToolUse`, the other gate.
const REPEATED_WHILE_LEAVING_SANDBOX: &str = include_str!("harness/codex/fixtures/permission_gates_repeated_while_leaving_sandbox.jsonl");
/// In auto mode, where only the sandbox asks: the model's repeat reaches
/// `PermissionRequest` with its justification reworded.
const REPEATED_REWORDED_IN_AUTO: &str = include_str!("harness/codex/fixtures/permission_gates_repeated_reworded_in_auto.jsonl");

/// Replay a recording through the tab's hook handler, as its hooks started
/// and ended. A permission hook that files a card is answered as the
/// recorded hook was, when the recording says it ended, and every reply must
/// be what that hook printed. Returns the cards filed, in order.
fn replay_codex_hooks(rig: &Rig, recording: &str) -> Vec<String> {
    let mut running = HashMap::new();
    let mut cards: Vec<String> = Vec::new();
    let recording = fixture_paths(recording);
    for line in recording.lines() {
        let record: Value = serde_json::from_str(line).unwrap();
        let (hook, event) = (record["hook"].as_u64().unwrap(), record["event"].as_str().unwrap().to_string());
        let asks = matches!(event.as_str(), "PreToolUse" | "PermissionRequest");
        if record["phase"] == "start" {
            let mut payload = record["payload"].clone();
            // The transcript is the rig's own file, which its tail reads.
            payload.as_object_mut().unwrap().remove("transcript_path");
            if !asks {
                rig.hook(&event, payload);
                continue;
            }
            let manager = rig.manager.clone();
            let frame = HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: event.clone(), payload };
            let (replied, reply) = std::sync::mpsc::channel();
            std::thread::spawn(move || replied.send(manager.on_hook(frame)).unwrap());
            let deadline = Instant::now() + Duration::from_secs(10);
            let (card, early) = loop {
                if let Some(card) = rig.rt.lock().unwrap().pending.keys().find(|id| !cards.contains(id)).cloned() { break (Some(card), None); }
                if let Ok(early) = reply.try_recv() { break (None, Some(early)); }
                assert!(Instant::now() < deadline, "hook {hook} ({event}): neither a card nor a reply");
                std::thread::sleep(MOMENT);
            };
            cards.extend(card.clone());
            running.insert(hook, (reply, card, early));
        } else if let Some((reply, card, early)) = running.remove(&hook) {
            let recorded = record["reply"].clone();
            let said = &recorded["hookSpecificOutput"];
            let allowed = said["permissionDecision"] != "deny" && said["decision"]["behavior"] != "deny";
            let reply = match (card, early) {
                (_, Some(early)) => early,
                (Some(card), None) => {
                    rig.manager.respond_permission(SESSION, TAB, &card, if allowed { "allow" } else { "deny" }).unwrap();
                    reply.recv_timeout(Duration::from_secs(10)).expect("the answered hook replies")
                }
                (None, None) => unreachable!(),
            };
            assert_eq!(reply.output, Some(recorded), "hook {hook} ({event}) prints what the recorded hook printed");
        }
    }
    assert!(running.is_empty(), "every hook the recording started ended");
    cards
}

/// The tab's permission events after a replay: each card's reason and the
/// agent's own words, and each decision's label.
fn permission_log(rig: &Rig) -> Vec<(String, Option<String>, Option<String>)> {
    rig.events().into_iter().filter_map(|event| match event.payload {
        Payload::PermissionRequested { reason, description, .. } => Some(("asked".into(), reason, description)),
        Payload::PermissionDecided { label, .. } => Some((label, None, None)),
        _ => None,
    }).collect()
}

/// A stale card clicked after the replay answers nothing and logs nothing.
fn stale_clicks_do_nothing(rig: &Rig, cards: &[String]) {
    let logged = rig.events().len();
    for card in cards {
        assert!(rig.manager.respond_permission(SESSION, TAB, card, "allow").is_err(), "{card} is no longer open");
    }
    assert_eq!(rig.events().len(), logged, "a stale answer is not logged");
    assert!(rig.rt.lock().unwrap().pending.is_empty(), "no card is left open");
}

/// Why a Codex card in Ask every time is up when the hook names no workdir,
/// as code-mode calls never do: the session allowance it offers is held to
/// the directory Codex reports (PRO-198).
const ASK_IN_REPORTED_DIRECTORY: &str = "Session allowances are limited to /workspace/app. Commands executing in another directory are blocked and need a separate one-time approval.";
const JUSTIFICATION: &str = "Probe: may I create a file outside the workspace?";

/// PRO-160 as it was seen: a reader takes a while over a session's first
/// card, the model's `exec` yields while the call waits, and the model runs
/// the same command again. Before, the repeat filed a second, identical
/// card that stayed live after Allow, and answering it ran the command
/// again. Now the repeat files no card and is turned away with a reason the
/// model reads, and the command runs once.
fn a_command_run_again_while_it_waits_on_its_card_files_no_second_card() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let cards = replay_codex_hooks(&rig, REPEATED_WHILE_WAITING);
    assert_eq!(permission_log(&rig), [
        ("asked".into(), Some(fixture_paths(ASK_IN_REPORTED_DIRECTORY)), None),
        ("Allowed".into(), None, None),
        ("asked".into(), Some(codex::pty::OUTSIDE_SANDBOX.into()), Some(JUSTIFICATION.into())),
        ("Allowed".into(), None, None),
    ], "one card for the command, then one for running it outside the sandbox");
    stale_clicks_do_nothing(&rig, &cards);
}

/// A repeat is the same command whichever gate it reaches and whichever gate
/// the first call waits at: here the first waits to leave the sandbox and
/// the repeat asks at `PreToolUse`. It files no card, and the command runs once.
fn a_command_run_again_while_it_waits_to_leave_the_sandbox_files_no_second_card() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let cards = replay_codex_hooks(&rig, REPEATED_WHILE_LEAVING_SANDBOX);
    assert_eq!(permission_log(&rig), [
        ("asked".into(), Some(fixture_paths(ASK_IN_REPORTED_DIRECTORY)), None),
        ("Allowed".into(), None, None),
        ("asked".into(), Some(codex::pty::OUTSIDE_SANDBOX.into()), Some(JUSTIFICATION.into())),
        ("Allowed".into(), None, None),
    ]);
    stale_clicks_do_nothing(&rig, &cards);
}

/// The model's words are not what runs: a repeat whose justification is
/// reworded is still the command already waiting, in a mode where only the
/// sandbox asks.
fn a_command_run_again_with_a_reworded_justification_files_no_second_card() {
    let rig = Rig::in_mode(CliKind::Codex, "auto");
    let cards = replay_codex_hooks(&rig, REPEATED_REWORDED_IN_AUTO);
    assert_eq!(permission_log(&rig), [
        ("asked".into(), Some(codex::pty::OUTSIDE_SANDBOX.into()), Some(JUSTIFICATION.into())),
        ("Allowed".into(), None, None),
    ]);
    stale_clicks_do_nothing(&rig, &cards);
}

/// Allowing the command at `PreToolUse` does not let it out of the sandbox:
/// Codex then asks for that at `PermissionRequest`, on its own card, which
/// says so and carries the model's justification.
fn a_codex_command_asked_about_runs_outside_the_sandbox_only_when_that_is_allowed_too() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let cards = replay_codex_hooks(&rig, FIRST_COMMAND);
    assert_eq!(permission_log(&rig), [
        ("asked".into(), Some(fixture_paths(ASK_IN_REPORTED_DIRECTORY)), None),
        ("Allowed".into(), None, None),
        ("asked".into(), Some(codex::pty::OUTSIDE_SANDBOX.into()), Some(JUSTIFICATION.into())),
        ("Allowed".into(), None, None),
    ]);
    stale_clicks_do_nothing(&rig, &cards);
}

/// A denied command is blocked at `PreToolUse`, and Codex does not ask about
/// it again. When the model runs it once more, that run is asked about too:
/// an earlier answer stands for nothing but the call it was given to.
fn a_denied_codex_command_run_again_is_asked_about_again() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let cards = replay_codex_hooks(&rig, DENIED);
    assert_eq!(permission_log(&rig), [
        ("asked".into(), Some(fixture_paths(ASK_IN_REPORTED_DIRECTORY)), None),
        ("Denied".into(), None, None),
        ("asked".into(), Some(fixture_paths(ASK_IN_REPORTED_DIRECTORY)), None),
        ("Denied".into(), None, None),
    ]);
    stale_clicks_do_nothing(&rig, &cards);
}

/// Ask every time asks about every call, but a list of steps does nothing on
/// this computer. Recorded from codex-cli 0.180.0: the two lists the agent made
/// inside a script are only in its hooks, the one it called by itself comes by
/// the rollout, and a sub-agent's list is not the chat's.
fn a_codex_step_list_is_asked_of_nobody_and_reaches_the_chat_once() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    for line in include_str!("harness/codex/fixtures/plan_hooks_0180.jsonl").lines() {
        let payload: Value = serde_json::from_str(line).unwrap();
        let frame = HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PreToolUse".into(), payload: payload.clone() };
        let (manager, (said, reply)) = (rig.manager.clone(), std::sync::mpsc::channel());
        std::thread::spawn(move || said.send(manager.on_hook(frame)));
        let reply = reply.recv_timeout(Duration::from_secs(10)).expect("a card waits for the reader");
        assert_eq!(reply.output, Some(json!({})), "go ahead");
        rig.hook("PostToolUse", payload);
    }
    let lists: Vec<_> = rig.events().into_iter().filter_map(|event| match event.payload {
        Payload::ToolCallStarted { name, input, .. } if name == "update_plan" => Some(input["plan"][0]["status"].as_str().unwrap().to_owned()),
        _ => None,
    }).collect();
    assert_eq!(lists, ["in_progress", "completed"]);
    assert!(permission_log(&rig).is_empty());
}

/// Only Codex's own plan tool goes unasked, by exactly its name: a connected
/// server's tool may call itself something like it, and a frame may name none.
fn every_other_codex_tool_is_still_asked_about() {
    for tool in [json!("apply_patch"), json!("mcp__other__update_plan"), json!("update_plans"), Value::Null] {
        let rig = Rig::in_mode(CliKind::Codex, "manual");
        let frame = HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PreToolUse".into(),
            payload: json!({ "tool_name": tool, "tool_input": { "plan": [{ "step": "Check", "status": "pending" }] } }) };
        let manager = rig.manager.clone();
        let worker = std::thread::spawn(move || manager.on_hook(frame));
        let deadline = Instant::now() + Duration::from_secs(10);
        let request = loop {
            if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
            assert!(!worker.is_finished() && Instant::now() < deadline, "{tool} was not asked about");
            std::thread::sleep(MOMENT);
        };
        rig.manager.respond_permission(SESSION, TAB, &request, "deny").unwrap();
        assert_ne!(worker.join().unwrap().output, Some(json!({})), "{tool}: a no is said to Codex");
    }
}

/// The status and output of a read-only command TerminalX ran itself, from
/// the hook reply that answers for it in the provider's place.
fn ran_by_terminalx(reply: &HookReply, kind: CliKind) -> Option<(i32, String)> {
    let output = &reply.output.as_ref()?["hookSpecificOutput"];
    let (decision, report) = match kind {
        CliKind::Codex => (&output["permissionDecision"], &output["permissionDecisionReason"]),
        CliKind::Claude => (&output["decision"]["behavior"], &output["decision"]["message"]),
    };
    assert_eq!(decision, "deny", "only a denial keeps the provider from running it: {output}");
    crate::harness::read_only::ran_result(report.as_str()?)
}

fn command_frame(rig: &Rig, gate: &str, command: &str, cwd: &str) -> HookFrame {
    HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: gate.into(),
        payload: json!({"cwd": cwd, "tool_name":"Bash", "tool_input":{"command":command}}) }
}

/// Exercise the real response path, including validation of session options.
fn answer_command(rig: &Rig, frame: HookFrame, option: &str, session_option: bool) -> HookReply {
    let unverified_codex = {
        let rt = rig.rt.lock().unwrap();
        let Engine::Cli(p) = &rt.engine else { unreachable!() };
        p.harness == CliKind::Codex && permission_directory(p.harness, &frame.payload).is_none()
    };
    let manager = rig.manager.clone();
    let worker = std::thread::spawn(move || manager.on_hook(frame));
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(!worker.is_finished(), "the command must ask");
        assert!(Instant::now() < deadline, "the command must publish a card");
        std::thread::sleep(MOMENT);
    };
    let pending = rig.manager.pending_permissions();
    assert_eq!(pending[0].options.iter().any(|id| id == crate::harness::read_only::SESSION_OPTION), session_option);
    let event = rig.events().into_iter().rev().find_map(|event| match event.payload {
        Payload::PermissionRequested { options, .. } => Some(options), _ => None,
    }).unwrap();
    assert_eq!(event.iter().any(|o| o.id == crate::harness::read_only::SESSION_OPTION), session_option);
    if !session_option {
        if unverified_codex {
            // A pending card handed over from an older runtime may still
            // advertise its old session option. Revalidate at answer time.
            let mut rt = rig.rt.lock().unwrap();
            let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
            p.decisions.get_mut(&request).unwrap().session_command = Some("legacy-session-key".into());
        }
        assert!(rig.manager.respond_permission(SESSION, TAB, &request, crate::harness::read_only::SESSION_OPTION).is_err());
        if unverified_codex {
            let mut rt = rig.rt.lock().unwrap();
            let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
            p.decisions.get_mut(&request).unwrap().session_command = None;
        }
    }
    rig.manager.respond_permission(SESSION, TAB, &request, option).unwrap();
    let reply = worker.join().unwrap();
    assert!(reply.output.is_some());
    reply
}

#[cfg_attr(not(unix), ignore = "TerminalX runs approved read-only commands itself only on Unix; on Windows the command asks on a card")]
#[test]
fn ask_mode_discovery_skips_cards_with_normalized_input_for_both_clis() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::in_mode(kind, "manual");
        let gate = if kind == CliKind::Codex { "PreToolUse" } else { "PermissionRequest" };
        let app = crate::paths::canonicalize(rig._dir.path()).unwrap().join("app");
        std::fs::create_dir(&app).unwrap();
        std::fs::write(app.join("file"), "hello\n").unwrap();
        let app_path = app.to_str().unwrap();
        let mut commands = vec![
            ("pwd; ls", format!("{app_path}\nfile\n")),
            ("ls; cat file", "file\nhello\n".into()),
            ("cat file | grep -n hello", "1:hello\n".into()),
        ];
        if crate::binpath::find("rg").is_some() { commands.push(("pwd; rg --files", format!("{app_path}\nfile\n"))); }
        for (command, expected) in commands {
            let reply = rig.manager.on_hook(command_frame(&rig, gate, command, app_path));
            // TerminalX ran it and answers with its result: the provider
            // is given nothing to run in the user's shell (PRO-330).
            assert_eq!(ran_by_terminalx(&reply, kind), Some((0, expected)), "{command}");
            assert!(rig.manager.pending_permissions().is_empty());
            assert!(!rig.events().iter().any(|event| matches!(event.payload, Payload::PermissionRequested { .. })));
        }
        for command in ["pwd; touch file", "ls && rm file", "cat file | curl example.com", "ls > file"] {
            answer_command(&rig, command_frame(&rig, gate, command, &fixture_paths("/workspace/app")), "deny", true);
        }
    }
}

/// Codex records no item for a call its hook answered, so TerminalX shows
/// the command it ran as a row of its own, with the command's own result.
/// Claude's transcript carries the call and its result already.
#[cfg_attr(not(unix), ignore = "TerminalX runs approved read-only commands itself only on Unix; on Windows the command asks on a card")]
#[test]
fn a_command_terminalx_ran_for_codex_gets_its_own_row() {
    for kind in [CliKind::Codex, CliKind::Claude] {
        let rig = Rig::in_mode(kind, "manual");
        let gate = if kind == CliKind::Codex { "PreToolUse" } else { "PermissionRequest" };
        let app = crate::paths::canonicalize(rig._dir.path()).unwrap();
        std::fs::write(app.join("file"), "hello\n").unwrap();
        let mut frame = command_frame(&rig, gate, "grep hello file", app.to_str().unwrap());
        frame.payload["tool_use_id"] = json!("call_ran");
        assert_eq!(ran_by_terminalx(&rig.manager.on_hook(frame), kind), Some((0, "hello\n".into())));
        let events = rig.events();
        let started = events.iter().find_map(|e| match &e.payload {
            Payload::ToolCallStarted { call_id, input, .. } if call_id == "terminalx-ran-call_ran" => Some(input.clone()),
            _ => None,
        });
        let completed = events.iter().find_map(|e| match &e.payload {
            Payload::ToolCallCompleted { call_id, result } if call_id == "terminalx-ran-call_ran" => Some(result.clone()),
            _ => None,
        });
        if kind == CliKind::Codex {
            assert_eq!(started, Some(json!({"command":"grep hello file", "cwd": app.to_str().unwrap()})));
            let completed = completed.expect("the row completes");
            assert_eq!((completed.text.as_str(), completed.is_error, completed.exit_code), ("hello\n", false, Some(0)));
        } else {
            assert!(started.is_none() && completed.is_none(), "Claude's transcript shows the call");
        }
    }
}

/// TerminalX runs discovery outside the provider's sandbox, so a sandbox
/// that could narrow reads keeps every command on the card (PRO-330
/// review); the CLI then runs an allowed one inside its sandbox.
fn a_provider_sandbox_that_could_narrow_reads_keeps_discovery_on_the_card() {
    for (kind, file, text) in [
        (CliKind::Claude, ".claude/settings.local.json", r#"{"sandbox":{"enabled":true,"filesystem":{"denyRead":["~/.ssh"]}}}"#),
        (CliKind::Codex, ".codex/config.toml", "[permissions.filesystem]\ndeny_read = [\"~/.ssh\"]\n"),
    ] {
        let rig = Rig::in_mode(kind, "manual");
        let gate = if kind == CliKind::Codex { "PreToolUse" } else { "PermissionRequest" };
        let project = rig._dir.path().join("project");
        std::fs::create_dir_all(project.join(file).parent().unwrap()).unwrap();
        std::fs::write(project.join(file), text).unwrap();
        // answer_command fails unless the command waits on a card.
        let reply = answer_command(&rig, command_frame(&rig, gate, "pwd", project.to_str().unwrap()), "allow", true);
        let output = reply.output.unwrap();
        match kind {
            CliKind::Claude => assert_eq!(output["hookSpecificOutput"]["decision"], json!({"behavior":"allow"}), "the CLI runs it, in its sandbox"),
            CliKind::Codex => assert_eq!(output, json!({}), "the CLI runs it, in its sandbox"),
        }
    }
}

/// The rig's tab as a run's verifier, until dropped: every rig shares its ids.
struct AsVerifier;

impl AsVerifier {
    fn noted() -> Self {
        // Read the runs first, so that noting it is not lost to a later first read.
        assert!(crate::orchestration::store::is_verifier(SESSION, TAB).is_some(), "the runs are readable");
        crate::orchestration::store::note_verifier(SESSION, TAB);
        assert_eq!(crate::orchestration::store::is_verifier(SESSION, TAB), Some(true));
        Self
    }
}

impl Drop for AsVerifier {
    fn drop(&mut self) {
        crate::orchestration::store::forget_verifier(SESSION, TAB);
    }
}

#[cfg_attr(not(unix), ignore = "TerminalX runs approved read-only commands itself only on Unix; on Windows the command asks on a card")]
#[test]
fn verifier_lookups_keep_actionable_model_visible_outcomes() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::in_mode(kind, crate::orchestration::guard::VERIFIER_MODE);
        let _verifier = AsVerifier::noted();
        let app = crate::paths::canonicalize(rig._dir.path()).unwrap().join("app");
        std::fs::create_dir_all(app.join("src")).unwrap();
        let lines: String = (1..=70).map(|n| format!("line{n}\n")).collect();
        std::fs::write(app.join("file"), &lines).unwrap();
        std::fs::write(app.join("src/file"), "PATTERN\n").unwrap();
        let mut outside = command_frame(&rig, "PermissionRequest", "", app.to_str().unwrap());
        outside.payload["tool_name"] = json!("Read");
        outside.payload["tool_input"] = json!({"file_path":"/outside-worktree/file"});
        let allowed = answer_command(&rig, outside, "allow", false).output.unwrap();
        assert_eq!(allowed["hookSpecificOutput"]["decision"]["behavior"], "allow");
        // Native file tools retain the provider's path permissions.
        for tool in ["Read", "Grep", "Glob"] {
            let mut frame = command_frame(&rig, "PreToolUse", "", app.to_str().unwrap());
            frame.payload["tool_name"] = json!(tool);
            frame.payload["tool_input"] = match tool {
                "Read" => json!({"file_path":app.join("file"), "offset":41, "limit":20}),
                "Grep" => json!({"pattern":"PATTERN", "path":app.join("src"), "output_mode":"content"}),
                _ => json!({"pattern":"src/**", "path":app}),
            };
            assert_eq!(rig.manager.on_hook(frame).output, Some(json!({})), "{kind:?}: {tool}: provider permissions remain in charge");
        }
        for (command, expected) in [
            ("grep -n line60 file | head", "60:line60\n"),
            ("sed -n 60p file", "line60\n"),
            ("sed -n 41p file; sed -n 60p file", "line41\nline60\n"),
            ("sed -n '41,42p' file", "line41\nline42\n"),
            ("grep -rnE 'PATTERN' src", "src/file:1:PATTERN\n"),
        ] {
            let reply = rig.manager.on_hook(command_frame(&rig, "PreToolUse", command, app.to_str().unwrap()));
            let report = reply.output.unwrap()["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap().to_owned();
            assert_eq!(crate::harness::read_only::ran_result(&report), Some((0, expected.into())), "{kind:?}: {command}: {report}");
        }
        for (command, reason) in [
            ("sed -i s/a/b/ file", "unsupported program or options"),
            ("cat file > out", "unsupported shell syntax"),
            ("cat $(touch out)", "unsupported shell syntax"),
            ("grep line file | tee out", "unsupported program or options"),
            ("sed -n 41p file; touch out", "unsupported program or options"),
        ] {
            let reply = rig.manager.on_hook(command_frame(&rig, "PreToolUse", command, app.to_str().unwrap()));
            let report = reply.output.unwrap()["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap().to_owned();
            assert!(report.contains(reason) && report.contains("command did not run") && report.contains("Read, Grep or Glob"), "{kind:?}: {report}");
            assert!(crate::harness::read_only::ran_result(&report).is_none());
        }
        for (command, status) in [("cat missing", 1), ("grep absent file", 1), ("grep '[' file", 2)] {
            let reply = rig.manager.on_hook(command_frame(&rig, "PreToolUse", command, app.to_str().unwrap()));
            let report = reply.output.unwrap()["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap().to_owned();
            let (actual, output) = crate::harness::read_only::ran_result(&report).unwrap();
            assert_eq!(actual, status, "{report}");
            assert_eq!(output.is_empty(), command == "grep absent file", "{report}");
            assert!(report.contains("vetted executor's result") && report.contains("Read, Grep or Glob"), "{report}");
            if command == "cat missing" { assert!(report.contains("missing")); }
            // Codex gets a synthetic row; Claude gets its row from its transcript.
            if kind == CliKind::Codex {
                assert!(rig.events().iter().any(|event| matches!(&event.payload,
                    Payload::ToolCallCompleted { result, .. } if result.is_error
                        && !result.text.is_empty() && result.structured.is_none())),
                    "the sanitized UI row must not replace the model's hook response");
            }
        }
        let mut frame = command_frame(&rig, "PermissionRequest", "", app.to_str().unwrap());
        frame.payload["tool_name"] = json!("Read");
        frame.payload["tool_input"] = json!({"file_path":"/outside-worktree/file"});
        let reply = answer_command(&rig, frame, "deny", false);
        let output = reply.output.unwrap();
        assert_eq!(output["hookSpecificOutput"]["decision"]["behavior"], "deny");
        assert!(output["hookSpecificOutput"]["decision"]["message"].as_str().unwrap().contains("Provider permission was not granted"));
        // A native Grep may ask for its own permission too. Its denial must
        // be actionable, and an earlier Read allowance cannot answer it.
        for option in ["deny", "allow"] {
            let mut frame = command_frame(&rig, "PermissionRequest", "", app.to_str().unwrap());
            frame.payload["tool_name"] = json!("Grep");
            frame.payload["tool_input"] = json!({"pattern":"PATTERN", "path":app.join("src")});
            let output = answer_command(&rig, frame, option, false).output.unwrap();
            let decision = &output["hookSpecificOutput"]["decision"];
            assert_eq!(decision["behavior"], option);
            if option == "deny" {
                let reason = decision["message"].as_str().unwrap();
                assert!(reason.contains("Provider permission was not granted") && reason.contains("permitted worktree files"), "{reason}");
                assert!(crate::harness::read_only::ran_result(reason).is_none());
            }
        }
        assert!(!app.join("out").exists());
        assert_eq!(std::fs::read_to_string(app.join("file")).unwrap(), lines);
        assert!(rig.manager.pending_permissions().is_empty());
    }
}

/// A run's verifier asks at `PreToolUse`, in either agent, and TerminalX runs
/// its read-only command itself (PRO-330). The answer is in that hook's own
/// form: Claude Code 2.1.322 ignores one in `PermissionRequest` form ("Hook
/// returned incorrect event name"), and would then run the command itself.
/// Where the person has not let read-only commands run unasked, or the
/// agent's sandbox could narrow what it reads, the command is refused, with
/// the verifier sent to its file tools, and never left to the agent's shell.
#[cfg_attr(not(unix), ignore = "TerminalX runs approved read-only commands itself only on Unix; on Windows the command asks on a card")]
#[test]
fn a_verifier_s_read_only_command_is_answered_at_pre_tool_use_or_refused() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::in_mode(kind, crate::orchestration::guard::VERIFIER_MODE);
        let _verifier = AsVerifier::noted();
        let app = crate::paths::canonicalize(rig._dir.path()).unwrap().join("app");
        std::fs::create_dir(&app).unwrap();
        std::fs::write(app.join("file"), "hello\n").unwrap();
        let frame = || command_frame(&rig, "PreToolUse", "cat file", app.to_str().unwrap());
        let answer = |reply: HookReply| reply.output.expect("the hook is answered")["hookSpecificOutput"].clone();

        let output = answer(rig.manager.on_hook(frame()));
        assert_eq!((&output["hookEventName"], &output["permissionDecision"]), (&json!("PreToolUse"), &json!("deny")), "{kind:?}: {output}");
        assert!(output.get("decision").is_none(), "{kind:?}: no PermissionRequest decision in a PreToolUse answer: {output}");
        let report = output["permissionDecisionReason"].as_str().unwrap();
        assert_eq!(crate::harness::read_only::ran_result(report), Some((0, "hello\n".into())), "{kind:?}: TerminalX ran it");
        // Codex's own form, the one its discovery commands are answered in; Claude's PreToolUse is the same.
        assert_eq!(output, codex::pty::pre_tool_ran(report)["hookSpecificOutput"], "{kind:?}");
        assert!(rig.manager.pending_permissions().is_empty(), "{kind:?}: nobody is asked for a verifier");

        let refused = |reason: &str| {
            let output = answer(rig.manager.on_hook(frame()));
            assert_eq!(output, crate::orchestration::guard::refusal_output(reason)["hookSpecificOutput"], "{kind:?}");
            assert!(["Read", "Grep", "Glob", "command did not run"].iter().all(|tool| reason.contains(tool)));
            assert!(rig.manager.pending_permissions().is_empty(), "{kind:?}: refused, not asked");
        };
        // Read-only commands off: refused, whatever the sandbox.
        let mut settings = store::settings::load();
        settings.agents.read_only_commands = false;
        store::settings::save(&settings).unwrap();
        refused(crate::orchestration::guard::NOT_ALLOWED);
        settings.agents.read_only_commands = true;
        store::settings::save(&settings).unwrap();
        // The agent's sandbox could narrow what it reads, in the command's own project: refused.
        let (file, text) = match kind {
            CliKind::Claude => (".claude/settings.local.json", r#"{"sandbox":{"enabled":true,"filesystem":{"denyRead":["~/.ssh"]}}}"#),
            CliKind::Codex => (".codex/config.toml", "[permissions.filesystem]\ndeny_read = [\"~/.ssh\"]\n"),
        };
        std::fs::create_dir_all(app.join(file).parent().unwrap()).unwrap();
        std::fs::write(app.join(file), text).unwrap();
        refused(crate::orchestration::guard::SANDBOXED);
        // A shell refusal does not disable native worktree searches. The
        // provider still owns the sandbox decision for this individual call.
        let mut grep = frame();
        grep.payload["tool_name"] = json!("Grep");
        grep.payload["tool_input"] = json!({"pattern":"hello", "path":app, "output_mode":"content"});
        assert_eq!(rig.manager.on_hook(grep).output, Some(json!({})));
    }
}

fn codex_normalized_input_never_reuses_unguarded_turn_answers() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    // Codex 0.164 reports session A here even when exec_command runs in B.
    let input = json!({"command":"rm relative-file"});
    // No answer stands in for another (PRO-160): each run asks.
    for answer in ["deny", "allow"] {
        let frame = HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PreToolUse".into(),
            payload: json!({"cwd":&*fixture_paths("/workspace/a"), "tool_name":"Bash", "tool_input":input.clone()}) };
        answer_command(&rig, frame, answer, true);
    }
    for input in [
        json!({"command":"pwd", "workdir":"../b"}),
        json!({"command":"pwd", "workdir":null}),
        json!({"command":"pwd", "workdir":&*fixture_paths("/workspace/a"), "cwd":&*fixture_paths("/workspace/b")}),
    ] {
        let frame = HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PreToolUse".into(),
            payload: json!({"cwd":&*fixture_paths("/workspace/a"), "tool_name":"Bash", "tool_input":input}) };
        answer_command(&rig, frame, "deny", false);
    }
    assert!(rig.events().iter().any(|event| matches!(&event.payload, Payload::PermissionRequested { reason: Some(reason), .. } if reason.contains("verifiable execution directory"))));
}

/// Captured with Codex 0.164.0 and a loopback Responses provider requesting
/// exec_command({cmd:"pwd", workdir:B}) from session A. Only paths and IDs
/// are anonymized: the hook omits B, and calls the tool Bash.
fn codex_0164_frame(rig: &Rig, cwd: &std::path::Path, command: &str) -> HookFrame {
    let mut payload: Value = serde_json::from_str(include_str!("harness/codex/fixtures/pre_tool_use_0164.json")).unwrap();
    assert_eq!(payload["tool_input"], json!({"command":"pwd"}));
    payload["cwd"] = json!(cwd);
    payload["tool_input"]["command"] = json!(command);
    HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PreToolUse".into(), payload }
}

#[cfg_attr(not(unix), ignore = "TerminalX runs approved read-only commands itself only on Unix; on Windows the command asks on a card")]
#[test]
fn codex_0164_discovery_and_session_grants_enforce_their_directory_at_execution() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let a = rig._dir.path().join("a");
    let b = rig._dir.path().join("b");
    for cwd in [&a, &b] {
        std::fs::create_dir(cwd).unwrap();
        std::fs::write(cwd.join("relative-file"), "hello\n").unwrap();
    }
    let execute = |reply: &HookReply, cwd: &std::path::Path| {
        let command = reply.output.as_ref().unwrap()["hookSpecificOutput"]["updatedInput"]["command"].as_str().unwrap();
        std::process::Command::new("/bin/sh").current_dir(cwd).args(["-c", command]).output().unwrap()
    };
    let discovery = rig.manager.on_hook(codex_0164_frame(&rig, &a, "pwd; cat relative-file | grep hello"));
    // TerminalX runs discovery itself, only ever in the reported directory,
    // and says so: Codex's hook leaves out the workdir it would have used.
    assert_eq!(ran_by_terminalx(&discovery, CliKind::Codex), Some((0, format!("{}\nhello\n", a.display()))), "normal Codex discovery must run without a card");
    let reason = discovery.output.as_ref().unwrap()["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap();
    assert!(reason.contains("does not tell TerminalX a call's workdir"), "{reason}");
    assert!(discovery.output.as_ref().unwrap()["hookSpecificOutput"].get("updatedInput").is_none(), "Codex must not run anything in its shell for discovery");
    assert!(!rig.events().iter().any(|e| matches!(e.payload, Payload::PermissionRequested { .. })));

    let first = answer_command(&rig, codex_0164_frame(&rig, &a, "rm relative-file"), crate::harness::read_only::SESSION_OPTION, true);
    assert_eq!(execute(&first, &b).status.code(), Some(125), "even the first session approval must be guarded");
    assert!(execute(&first, &a).status.success());
    std::fs::write(a.join("relative-file"), "again\n").unwrap();
    let cards = rig.events().iter().filter(|e| matches!(e.payload, Payload::PermissionRequested { .. })).count();
    let replay = rig.manager.on_hook(codex_0164_frame(&rig, &a, "rm relative-file"));
    assert!(execute(&replay, &a).status.success(), "the same command reuses its grant without another card");
    assert_eq!(execute(&replay, &b).status.code(), Some(125));
    assert!(b.join("relative-file").exists(), "relative deletion grants cannot cross directories");
    assert_eq!(rig.events().iter().filter(|e| matches!(e.payload, Payload::PermissionRequested { .. })).count(), cards);
    assert!(rig.events().iter().any(|e| matches!(&e.payload, Payload::PermissionRequested { reason: Some(reason), .. } if reason.contains("Session allowances are limited to"))));
}

fn execution_directory_never_falls_back_to_a_codex_session_directory() {
    let mut payload = json!({"cwd":&*fixture_paths("/workspace/a"), "tool_name":"Bash", "tool_input":{"command":"git diff"}});
    assert_eq!(permission_directory(CliKind::Codex, &payload), None);
    payload["tool_input"]["workdir"] = json!(&*fixture_paths("/workspace/b"));
    assert_eq!(permission_directory(CliKind::Codex, &payload), Some(&*fixture_paths("/workspace/b")));
    assert_eq!(permission_directory(CliKind::Claude, &payload), None);
    payload["tool_input"].as_object_mut().unwrap().remove("workdir");
    assert_eq!(permission_directory(CliKind::Claude, &payload), Some(&*fixture_paths("/workspace/a")));
}

#[cfg_attr(not(unix), ignore = "TerminalX runs approved read-only commands itself only on Unix; on Windows the command asks on a card")]
#[test]
fn turning_the_builtin_list_off_asks_on_the_next_command_in_a_running_tab() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::in_mode(kind, "manual");
        let gate = if kind == CliKind::Codex { "PreToolUse" } else { "PermissionRequest" };
        let app = rig._dir.path().to_str().unwrap();
        assert_eq!(ran_by_terminalx(&rig.manager.on_hook(command_frame(&rig, gate, "pwd", app)), kind).map(|(status, _)| status), Some(0));
        let mut settings = store::settings::load();
        settings.agents.read_only_commands = false;
        store::settings::save(&settings).unwrap();
        answer_command(&rig, command_frame(&rig, gate, "pwd", &fixture_paths("/workspace/app")), "deny", true);
    }
}

fn session_allowance_matches_the_exact_input_directory_and_tab_across_turns() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::in_mode(kind, "manual");
        let gate = if kind == CliKind::Codex { "PreToolUse" } else { "PermissionRequest" };
        let option = crate::harness::read_only::SESSION_OPTION;
        // Allow once does not create a session grant.
        answer_command(&rig, command_frame(&rig, gate, "touch note", &fixture_paths("/workspace/app")), "allow", true);
        answer_command(&rig, command_frame(&rig, gate, "touch note", &fixture_paths("/workspace/app")), option, true);
        rig.hook("Stop", json!({}));
        let cards = rig.events().iter().filter(|event| matches!(event.payload, Payload::PermissionRequested { .. })).count();
        let mut repeat = command_frame(&rig, gate, "touch note", &fixture_paths("/workspace/app"));
        repeat.payload["tool_input"]["description"] = json!("Create the note for the next step");
        assert!(rig.manager.on_hook(repeat).output.is_some());
        assert_eq!(rig.events().iter().filter(|event| matches!(event.payload, Payload::PermissionRequested { .. })).count(), cards);
        answer_command(&rig, command_frame(&rig, gate, "touch other", &fixture_paths("/workspace/app")), "deny", true);
        answer_command(&rig, command_frame(&rig, gate, "touch note; rm file", &fixture_paths("/workspace/app")), "deny", true);
        answer_command(&rig, command_frame(&rig, gate, "touch note", &fixture_paths("/workspace/other")), "deny", true);
        // A grant for another tab cannot authorize this one.
        let grants = rig.manager.session_commands.lock().unwrap().remove(&key_of(SESSION, TAB)).unwrap();
        rig.manager.session_commands.lock().unwrap().insert(key_of(SESSION, "another-tab"), grants);
        answer_command(&rig, command_frame(&rig, gate, "touch note", &fixture_paths("/workspace/app")), "deny", true);
    }
}

#[cfg_attr(not(unix), ignore = "TerminalX runs approved read-only commands itself only on Unix; on Windows the command asks on a card")]
#[test]
fn automatic_discovery_and_session_grants_never_answer_codex_escalation() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let app = rig._dir.path().to_str().unwrap();
    assert_eq!(ran_by_terminalx(&rig.manager.on_hook(command_frame(&rig, "PreToolUse", "pwd", app)), CliKind::Codex).map(|(status, _)| status), Some(0));
    answer_command(&rig, command_frame(&rig, "PermissionRequest", "pwd", &fixture_paths("/workspace/app")), "deny", false);
    answer_command(&rig, command_frame(&rig, "PreToolUse", "touch note", &fixture_paths("/workspace/app")), crate::harness::read_only::SESSION_OPTION, true);
    assert!(rig.manager.on_hook(command_frame(&rig, "PreToolUse", "touch note", &fixture_paths("/workspace/app"))).output.is_some());
    answer_command(&rig, command_frame(&rig, "PermissionRequest", "touch note", &fixture_paths("/workspace/app")), "deny", false);
}

fn a_codex_cmd_approval_cannot_authorize_a_different_write_in_the_same_turn() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let mut allowed = command_frame(&rig, "PreToolUse", "", &fixture_paths("/workspace/app"));
    allowed.payload["tool_name"] = json!("exec_command");
    allowed.payload["tool_input"] = json!({"cmd":"touch note", "workdir":&*fixture_paths("/workspace/app")});
    answer_command(&rig, allowed, "allow", true);
    let mut frame = command_frame(&rig, "PreToolUse", "", &fixture_paths("/workspace/app"));
    frame.payload["tool_name"] = json!("exec_command");
    frame.payload["tool_input"] = json!({"cmd":"rm file", "workdir":&*fixture_paths("/workspace/app")});
    answer_command(&rig, frame, "deny", true);
}

fn claude_read_only_safety_requests_in_bypass_still_ask() {
    let rig = Rig::in_mode(CliKind::Claude, "bypassPermissions");
    answer_command(&rig, command_frame(&rig, "PermissionRequest", "pwd", "/workspace/app"), "deny", false);
}

/// #775: TerminalX's Claude hooks only ever deny, so in bypass mode a card
/// is Claude Code's own safety check asking. It says so, apart from the
/// agent's description of the command; a card in a mode that asks says
/// nothing of the kind. The hook's mode is the one Claude asks in, and the
/// tab's stands in for a frame without it.
fn a_claude_card_in_bypass_mode_says_claudes_safety_check_asked() {
    let command = r#"a=("${(@f)$(printf "x\ny")}"); echo ${#a}"#;
    let input = json!({"command": command, "description": "Split printf output into lines"});
    let safety = claude::mapper::safety_check_reason("Bash");
    assert!(safety.contains("Claude Code's safety check") && safety.contains("Full access"), "{safety}");
    for (tab_mode, hook_mode, reason) in [
        ("bypassPermissions", Some("bypassPermissions"), Some(safety)),
        ("bypassPermissions", None, Some(safety)),
        ("default", Some("bypassPermissions"), Some(safety)),
        ("default", Some("default"), None),
        ("default", None, None),
        ("bypassPermissions", Some("default"), None),
        ("acceptEdits", Some("acceptEdits"), None),
    ] {
        let mut payload = json!({"tool_name": "Bash", "tool_input": input, "permission_suggestions": []});
        if let Some(mode) = hook_mode { payload["permission_mode"] = json!(mode); }
        let (card, reply) = permission_card(CliKind::Claude, tab_mode, "PermissionRequest", payload, Decision::Allow);
        let case = format!("tab {tab_mode}, hook {hook_mode:?}");
        assert_eq!(card["reason"].as_str(), reason, "{case}");
        assert_eq!(card["description"], "Split printf output into lines", "{case}: the agent's description stays its own");
        assert_eq!(card["input"], input, "{case}");
        // Still a card, answered by the reader: nothing approves it unasked.
        assert_eq!(reply.output.as_ref().map(|o| &o["hookSpecificOutput"]["decision"]["behavior"]), Some(&json!("allow")), "{case}: {reply:?}");
    }
    let (card, _) = permission_card(CliKind::Claude, "bypassPermissions", "PermissionRequest",
        json!({"permission_mode": "bypassPermissions", "tool_name": "Write", "tool_input": {"file_path": "/x/.git/config"}}), Decision::Deny);
    assert_eq!(card["reason"].as_str(), Some(claude::mapper::safety_check_reason("Write")));
    assert!(card.get("description").is_none(), "no agent words are made up: {card}");
}

/// A send opens the turn before the input thread types anything. Silence
/// before that send must not make the new turn look stalled (#237).
fn a_prompt_sent_to_an_idle_cli_counts_as_activity_before_the_pane_draws() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::of(kind, "");
        let old = Instant::now() - PATIENCE.stall - MOMENT;
        rig.rt.lock().unwrap().last_activity = old;
        rig.drew.set(Some(old));
        let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: None, mobile: None, shared_connection: None, author: None, agent: "hello".into(), display: "hello".into() };
        // The production send path, up to dispatching the input thread. Do
        // not use `stamp`: the send itself must refresh the activity clock.
        let (_, queued) = rig.manager.record_composer_prompt(&mut rig.rt.lock().unwrap(), &prompt, vec![], rig._dir.path().to_str().unwrap(), None);
        assert!(!queued);
        rig.now.set(Instant::now());
        rig.tick();
        assert!(rig.turn_open());
        assert_eq!(rig.status(), TabStatus::InProgress, "{kind:?}: a just-sent prompt is not stalled");
        assert_eq!(rig.recovery(), None);

        let sent_at = rig.rt.lock().unwrap().last_activity;
        rig.now.set(sent_at + PATIENCE.stall - MOMENT);
        rig.tick();
        assert_eq!(rig.status(), TabStatus::InProgress);
        assert_eq!(rig.recovery(), None);
        assert!(!rig.kinds().iter().any(|k| k == "recovery"));

        // If nothing ever confirms the send, its own silence still times out.
        rig.advance(MOMENT);
        rig.tick();
        assert_eq!(rig.recovery(), Some(RecoveryKind::DeliveryUnconfirmed));
    }
}

fn the_watcher_completes_an_automation_with_the_last_assistant_message_once() {
    let rig = Rig::new();
    // Both turns in the recorded conversation, so the saved reply must be
    // the last one ("second"), not the first assistant message ("pong").
    rig.append(FIXTURE);
    assert!(rig.observer.completed.lock().unwrap().is_empty());
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert_eq!(*rig.observer.completed.lock().unwrap(), [(SESSION.to_string(), TAB.to_string(), Some("second".to_string()))]);
    assert_eq!(rig.status(), TabStatus::Completed);
    assert!(!rig.turn_open());
    assert_eq!(rig.completed_turns(), 1);
    let events = rig.events();
    assert_eq!(events.iter().filter(|e| matches!(&e.payload, Payload::AssistantText { text, .. } if text == "second")).count(), 1);
    assert!(events.iter().any(|e| matches!(&e.payload, Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, .. })));

    rig.tick();
    rig.hook("Stop", json!({ "last_assistant_message": "second" }));
    assert_eq!(rig.completed_turns(), 1);
    assert_eq!(rig.observer.completed.lock().unwrap().len(), 1, "a late hook must not complete the automation again");
}

fn the_watcher_can_complete_a_turn_without_an_assistant_message() {
    let rig = Rig::new();
    rig.hook("UserPromptSubmit", json!({ "prompt": "hello" }));
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert!(!rig.turn_open());
    assert_eq!(*rig.observer.completed.lock().unwrap(), [(SESSION.to_string(), TAB.to_string(), None)]);
}

fn a_stop_hook_still_notifies_automation_when_only_a_hook_opened_the_turn() {
    let rig = Rig::new();
    // Without the prompt's transcript record the close latch is still shut.
    // Preserve Stop's notification even when that latch defers the boundary.
    rig.hook("UserPromptSubmit", json!({ "prompt": "hello" }));
    rig.hook("Stop", json!({}));
    assert_eq!(*rig.observer.completed.lock().unwrap(), [(SESSION.to_string(), TAB.to_string(), None)]);
}

fn the_watcher_runs_a_pending_settings_restart_after_closing_the_turn() {
    let rig = Rig::new();
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "watched", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
    rig.start_turn();
    rig.manager.set_permission_mode(SESSION, TAB, "plan").unwrap();
    assert_eq!(rig.mode().1.as_deref(), Some("plan"));
    let (sent, restarted) = std::sync::mpsc::channel();
    let shutting_down = rig.manager.shutting_down.clone();
    rig.manager.sink.listen("tab_status", Box::new(move |payload| {
        let event: serde_json::Value = serde_json::from_str(payload).unwrap();
        if event["status"] == "idle" {
            // Exercise the actual idle restart through releasing the CLI, then
            // refuse startup through the shutdown gate. Marking the tab as
            // already stopping would correctly cancel the idle dispatch itself.
            shutting_down.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = sent.send(());
        }
    }));
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle - MOMENT);
    rig.tick();
    assert!(rig.turn_open());
    assert!(restarted.try_recv().is_err(), "the pending restart must wait for the turn");
    rig.advance(MOMENT);
    rig.tick();
    restarted.recv_timeout(Duration::from_secs(10)).expect("the watcher never ran the settings restart");
    let rt = rig.rt.lock().unwrap();
    assert!(matches!(rt.engine, Engine::None), "the restart released the old CLI");
    assert!(!rt.turn_open);
    assert_eq!(rt.status, TabStatus::Idle);
    assert_eq!(rig.observer.completed.lock().unwrap().len(), 1);
}

/// A single step longer than the limit with real semantic progress
/// (transcript growth / structured events) is work, not a stall, whereas
/// raw terminal redraws alone (e.g. an ANSI spinner) MUST NOT mask a stall.
fn a_long_step_with_live_terminal_output_is_not_a_stall() {
    let rig = Rig::new();
    rig.start_turn();
    // Spinner-only redraws (`pane_draws` with no semantic progress) must still
    // trip the 300s stall watchdog once `PATIENCE.stall` elapses.
    for _ in 0..2 {
        rig.advance(PATIENCE.stall / 2);
        rig.pane_draws();
        rig.tick();
    }
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout), "ANSI spinner redraws alone must not mask a stall");
    drop(rig);

    // A fresh turn with real semantic progress (transcript / event activity)
    // stays InProgress well past `PATIENCE.stall`.
    let rig2 = Rig::new();
    rig2.start_turn();
    for _ in 0..6 {
        rig2.advance(PATIENCE.stall / 2);
        rig2.stamp();
        rig2.tick();
    }
    assert_eq!(rig2.recovery(), None);
    assert_eq!(rig2.status(), TabStatus::InProgress);
    assert!(!rig2.kinds().iter().any(|k| k == "recovery"), "no banner was ever raised: {:?}", rig2.kinds());

    // Once semantic progress stops, the limit is counted from when it did.
    rig2.advance(PATIENCE.stall - MOMENT);
    rig2.tick();
    assert_eq!(rig2.recovery(), None);
    rig2.advance(MOMENT);
    rig2.tick();
    assert_eq!(rig2.recovery(), Some(RecoveryKind::Timeout));
}

/// Nothing from the agent on any channel: the warning is still raised, at
/// the limit and not before it.
fn a_hung_agent_with_no_output_and_no_events_still_raises_the_warning() {
    let rig = Rig::new();
    rig.pane_draws();
    rig.start_turn();
    rig.advance(PATIENCE.stall - MOMENT);
    rig.tick();
    assert_eq!(rig.recovery(), None, "a moment short of the limit");
    assert_eq!(rig.status(), TabStatus::InProgress);

    rig.advance(MOMENT);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    assert_eq!(rig.status(), TabStatus::Waiting);
    assert_eq!(rig.banner(), Some(RecoveryKind::Timeout));
}

/// Synthetic Claude records exercise the actual tail, decoder, session pump and
/// watcher. No provider process, real transcript or five-minute wait is needed.
fn compact_records(trigger: &str) -> String {
    format!("{}\n{}\n", json!({
        "type": "system", "subtype": "compact_boundary", "uuid": "compact-boundary",
        "timestamp": "2026-10-20T11:59:59.000Z",
        "compactMetadata": { "trigger": trigger, "preTokens": 1000, "postTokens": 100 }
    }), json!({
        "type": "user", "uuid": "compact-summary", "isCompactSummary": true,
        "isVisibleInTranscriptOnly": true,
        "timestamp": "2026-10-20T12:00:00.000Z",
        "message": { "role": "user", "content": "PRIVATE SYNTHETIC SUMMARY" }
    }))
}

fn compact_prompt() -> String {
    format!("{}\n", json!({ "type": "user", "uuid": "compact-command",
        "timestamp": "2026-10-20T11:59:58.000Z",
        "message": { "role": "user", "content": "<command-name>/compact</command-name><command-args></command-args>" }
    }))
}

fn completed_compaction_never_becomes_a_stall() {
    for scenario in ["manual", "automatic", "idle", "never_started"] {
        // Exercise both one tail read and separate reads around the summary.
        for split in [false, true] {
            let rig = Rig::new();
            if matches!(scenario, "manual" | "idle") {
                rig.start_turn();
                rig.end_turn_in_transcript();
                rig.advance(PATIENCE.settle);
                rig.tick();
            }
            let records = compact_records(if scenario == "manual" { "manual" } else { "auto" });
            if scenario == "manual" {
                rig.append(&compact_prompt());
                if split {
                    rig.append(&records);
                    // Claude writes the command again after its summary.
                    rig.append(&compact_prompt().replace("compact-command", "compact-command-repeated"));
                } else {
                    rig.append(&(records + &compact_prompt().replace("compact-command", "compact-command-repeated")));
                }
            } else {
                if scenario == "automatic" {
                    rig.start_turn();
                }
                rig.append(&records);
                if scenario == "automatic" {
                    rig.end_turn_in_transcript();
                }
            }
            rig.advance(PATIENCE.stall + MOMENT);
            rig.tick();
            assert!(!rig.turn_open(), "{scenario}, split={split}");
            assert_ne!(rig.status(), TabStatus::InProgress, "{scenario}");
            assert_eq!(rig.recovery(), None, "{scenario}");
            assert_eq!(rig.banner(), None, "{scenario}");
            let summary = rig.events().into_iter().find(|e| matches!(e.payload, Payload::CompactionSummary { .. })).unwrap();
            assert_eq!(summary.ts, "2026-10-20T12:00:00.000Z");
        }
    }
}

fn compaction_does_not_hide_a_real_hung_turn() {
    for manual in [false, true] {
        let rig = Rig::new();
        rig.start_turn();
        if manual { rig.append(&compact_prompt()); }
        rig.append(&compact_records(if manual { "manual" } else { "auto" }));
        rig.advance(PATIENCE.stall);
        rig.tick();
        assert!(rig.turn_open());
        assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    }
}

fn compact_after_a_command_or_unsettled_turn_completes() {
    for before in ["command", "ended_same_read", "ended_previous_read"] {
        let rig = Rig::new();
        if before == "command" {
            rig.append(&compact_prompt().replace("/compact", "/help"));
            rig.append(&compact_prompt().replace("compact-command", "next-command"));
        } else {
            rig.start_turn();
            if before == "ended_same_read" {
                rig.append(&(first_turn().1 + &compact_prompt()));
            } else {
                rig.end_turn_in_transcript();
                rig.append(&compact_prompt());
            }
        }
        rig.append(&compact_records("manual"));
        rig.advance(PATIENCE.stall + MOMENT);
        rig.tick();
        assert!(!rig.turn_open(), "{before}");
        assert_eq!(rig.recovery(), None, "{before}");
    }
}

fn a_repeated_compact_record_does_not_reopen_a_completed_command() {
    let rig = Rig::new();
    rig.append(&compact_prompt());
    rig.append(&compact_records("manual"));
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert!(!rig.turn_open());
    rig.append(&compact_prompt().replace("compact-command", "repeated-command"));
    rig.advance(PATIENCE.stall + MOMENT);
    rig.tick();
    assert!(!rig.turn_open());
    assert_eq!(rig.recovery(), None);
}

fn a_queued_compact_echo_preserves_command_classification() {
    for completed in [false, true] {
        let rig = Rig::new();
        rig.start_turn();
        let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: None, mobile: None, shared_connection: None, author: None, agent: "/compact".into(), display: "/compact".into() };
        let (sent, queued) = rig.manager.record_composer_prompt(
            &mut rig.rt.lock().unwrap(), &prompt, vec![], rig._dir.path().to_str().unwrap(), None,
        );
        assert!(queued);
        rig.end_turn_in_transcript();
        rig.advance(PATIENCE.settle);
        rig.tick();
        assert!(!rig.turn_open());

        rig.append(&compact_prompt());
        assert!(rig.turn_open());
        {
            let rt = rig.rt.lock().unwrap();
            assert!(rt.turn_by_command);
            assert_eq!(rt.turn_opener, Some(("transcript_queued_prompt", "compact_command")));
        }
        assert!(rig.events().iter().any(|event| matches!(event.payload,
            Payload::TurnStarted { prompt_seq: Some(seq), .. } if seq == sent.seq)));
        if completed {
            rig.append(&compact_records("manual"));
            rig.append(&compact_prompt().replace("compact-command", "repeated-command"));
        }
        rig.advance(PATIENCE.stall + MOMENT);
        rig.tick();
        if completed {
            assert!(!rig.turn_open());
            assert_ne!(rig.status(), TabStatus::InProgress);
            assert_eq!(rig.recovery(), None);
            assert_eq!(rig.banner(), None);
        } else {
            assert!(rig.turn_open());
            assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
        }
    }
}

fn completed_compaction_does_not_consume_the_next_turns_end() {
    let rig = Rig::new();
    rig.append(&compact_prompt());
    rig.append(&compact_records("manual"));
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert!(!rig.turn_open());
    let (body, end) = first_turn();
    rig.append(&(body + &end));
    rig.advance(PATIENCE.stall + MOMENT);
    rig.tick();
    assert!(!rig.turn_open());
    assert_eq!(rig.recovery(), None);
}

fn a_new_compact_request_needs_its_own_completion() {
    for timestamp in [Some("2026-10-20T12:01:00.000Z"), None] {
        let rig = Rig::new();
        rig.append(&compact_prompt());
        rig.append(&compact_records("manual"));
        let mut next: serde_json::Value = serde_json::from_str(&compact_prompt()).unwrap();
        next["uuid"] = json!("second-compact-command");
        next["timestamp"] = json!(timestamp);
        rig.append(&format!("{next}\n"));
        rig.advance(PATIENCE.stall);
        rig.tick();
        assert!(rig.turn_open());
        assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    }
}

fn an_unfinished_compact_command_still_warns() {
    let rig = Rig::new();
    rig.append(&compact_prompt());
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert!(rig.turn_open());
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
}

fn real_work_after_manual_compaction_still_warns() {
    for next in ["prompt", "tool"] {
        let rig = Rig::new();
        rig.append(&compact_prompt());
        rig.append(&compact_records("manual"));
        if next == "prompt" {
            rig.start_turn();
        } else {
            rig.append(&format!("{}\n", json!({
                "type": "assistant", "uuid": "tool-after-compact", "message": { "role": "assistant", "content": [
                    { "type": "tool_use", "id": "synthetic-tool", "name": "Bash", "input": { "command": "synthetic command" } }
                ] }
            })));
        }
        rig.advance(PATIENCE.stall);
        rig.tick();
        assert!(rig.turn_open(), "{next}");
        assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout), "{next}");
    }
}

fn working_status_without_an_open_turn_is_not_stall_evidence() {
    let rig = Rig::new();
    rig.rt.lock().unwrap().status = TabStatus::InProgress;
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), None);
}

fn stall_diagnostics_identify_the_opener_without_its_content() {
    for source in ["transcript_user_message", "hook_user_prompt_submit", "hook"] {
        let rig = Rig::new();
        match source {
            "transcript_user_message" => rig.append(&format!("{}\n", json!({
                "type": "user", "uuid": "private-id", "message": { "role": "user", "content": "PRIVATE PROMPT" }
            }))),
            "hook_user_prompt_submit" => rig.hook("UserPromptSubmit", json!({ "prompt": "PRIVATE PROMPT" })),
            _ => rig.hook("PreToolUse", json!({ "tool_name": "Bash", "tool_input": { "command": "PRIVATE COMMAND" } })),
        }
        // Later work must not replace the event that opened this turn.
        rig.hook("PostToolUse", json!({ "tool_name": "Bash" }));
        rig.advance(PATIENCE.stall);
        rig.tick();
        assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
        let diagnostics = std::fs::read_to_string(rig.rt.lock().unwrap().diagnostics_path()).unwrap();
        let stall = diagnostics.lines().map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
            .find(|line| line["type"] == "session_stall").unwrap();
        assert_eq!(stall["opener_source"], source);
        assert_eq!(stall["opener_kind"], if source == "hook" { "pre_tool_use" } else { "prompt" });
        assert_eq!(stall["quiet_ms"], 300_000);
        assert!(!diagnostics.contains("PRIVATE"));
        assert!(!diagnostics.contains("private-id"));
    }
}

/// A silence warning is not a turn boundary: cloud idle suspension must
/// still see the live turn after the five-minute UI warning (#419).
fn a_silent_live_turn_keeps_counting_after_the_warning() {
    let rig = Rig::with_live_pane();
    rig.start_turn();
    assert_eq!(rig.manager.turn_counts(), (1, 0));
    let start = rig.now.get();
    for seconds in [299, 300, 400, 600] {
        rig.now.set(start + Duration::from_secs(seconds));
        rig.tick();
        assert!(rig.manager.terminals.is_running(&rig.pane));
        assert!(rig.turn_open());
        assert_eq!(rig.counts(), (1, 0), "a quiet live turn must keep the workspace awake at {seconds}s");
    }
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert_eq!(rig.counts(), (0, 0), "completion releases compute even though the CLI stays alive");
}

#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn a_silent_live_turn_has_a_separate_one_hour_cloud_budget() {
    let rig = Rig::with_live_pane();
    rig.start_turn();
    rig.advance(crate::cloud_activity::MAX_TURN_SILENCE - MOMENT);
    rig.tick();
    assert_eq!(rig.counts(), (1, 0));
    rig.advance(MOMENT);
    assert_eq!(rig.counts(), (0, 0), "a hung process cannot hold compute forever");
    assert!(rig.turn_open());
    assert!(rig.manager.terminals.is_running(&rig.pane), "the budget does not kill the process");

    rig.hook("PreToolUse", json!({ "tool_name": "Bash", "tool_input": { "command": "ls" } }));
    assert_eq!(rig.counts(), (1, 0), "real activity renews the silence budget");
    rig.advance(crate::cloud_activity::MAX_TURN_SILENCE);
    assert_eq!(rig.counts(), (0, 0), "the budget applies even before the watcher next runs");
}

fn a_silence_warning_does_not_keep_a_dead_process_awake() {
    let rig = Rig::with_live_pane();
    rig.start_turn();
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.counts(), (1, 0));
    rig.manager.terminals.kill(&rig.pane);
    assert!(rig.turn_open());
    assert_eq!(rig.counts(), (0, 0));
}

fn cloud_counts_distinguish_silence_from_errors_and_unconfirmed_delivery() {
    for kind in [RecoveryKind::Timeout, RecoveryKind::DeliveryUnconfirmed, RecoveryKind::Disconnected] {
        let rig = Rig::with_live_pane();
        rig.start_turn();
        rig.manager.needs_recovery(&mut rig.rt.lock().unwrap(), kind, crate::recovery_log::Source::AgentError);
        assert_eq!(rig.counts(), (0, 0), "a reported {kind:?} is not a silence guess");
        if kind == RecoveryKind::DeliveryUnconfirmed {
            rig.rt.lock().unwrap().stalled_at = Some(rig.now.get());
            assert_eq!(rig.counts(), (0, 0), "a watcher delivery warning does not hold compute either");
        }
    }
}

/// `start_cli` records the agent's cloud credential under the pane it spawns
/// (`cloud_grants::agent_env_for_launch`), so that is what a running CLI
/// tab is asked about (PRO-110): asked as `session/tab`, a Claude tab that
/// started signed in read as needing a sign-in once the login was removed.
fn a_cli_tab_is_asked_about_its_launch_under_its_pane() {
    let rig = Rig::new();
    assert_eq!(rig.rt.lock().unwrap().launch_key(), rig.pane);
    // A headless agent's process is recorded under the tab.
    rig.rt.lock().unwrap().engine = Engine::None;
    assert_eq!(rig.rt.lock().unwrap().launch_key(), key_of(SESSION, TAB));
    // Outside a cloud workspace no agent is ever said to need one.
    assert_eq!(rig.manager.sign_in_required(SESSION, TAB, "claude"), None);
}

fn a_silent_turn_waiting_for_approval_is_counted_separately() {
    let rig = Rig::with_live_pane();
    rig.start_turn();
    rig.advance(PATIENCE.stall);
    rig.tick();
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::PermissionRequested {
            cwd: None,
            request_id: "r1".into(), tool_use_id: "call-2".into(), tool_name: "Bash".into(),
            input: json!({ "command": "ls" }), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
        }, None);
    }
    assert_eq!(rig.counts(), (0, 1));
    rig.advance(crate::cloud_activity::MAX_TURN_SILENCE);
    rig.tick();
    assert_eq!(rig.counts(), (0, 1), "the silence budget does not expire approvals");
}

/// A pane that has never drawn is judged on the events alone.
fn a_pane_that_never_drew_does_not_hold_the_warning_back() {
    let rig = Rig::new();
    rig.start_turn();
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
}

/// The hooks never arrived (#202), but the transcript recorded the end of
/// the turn: the turn is closed, and no warning is raised.
fn a_turn_the_transcript_completed_is_closed_instead_of_warned_about() {
    let rig = Rig::new();
    rig.start_turn();
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.status(), TabStatus::Completed);
    assert_eq!(rig.banner(), None);
    assert_eq!(rig.completed_turns(), 1);
    assert!(!rig.turn_open());
}

/// A turn that ended in the transcript is still the hooks' to close while
/// they may be on their way: the watcher does not race a `Stop` hook.
fn a_transcript_end_waits_out_the_hooks_before_the_watcher_closes_it() {
    let rig = Rig::new();
    rig.start_turn();
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle - MOMENT);
    rig.tick();
    assert_eq!(rig.status(), TabStatus::InProgress, "closed before the Stop hook had its chance");
    rig.hook("Stop", json!({ "last_assistant_message": "pong" }));
    assert_eq!(rig.status(), TabStatus::Completed);
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert_eq!(rig.completed_turns(), 1, "one turn, closed once");
    assert_eq!(*rig.observer.completed.lock().unwrap(), [(SESSION.to_string(), TAB.to_string(), Some("pong".to_string()))]);
}

/// Nobody has looked at a chat because the runtime ended and stopped its agent.
#[test]
fn an_answer_nobody_has_read_is_unread_after_an_orderly_end() {
    for read in [false, true] {
        let rig = Rig::on(CliKind::Claude, "opus", None);
        rig.start_turn();
        rig.end_turn_in_transcript();
        rig.hook("Stop", json!({ "last_assistant_message": "pong" }));
        assert_eq!(rig.tab().status, TabStatus::Completed);
        if read { rig.manager.mark_read(SESSION, TAB).unwrap(); }
        let before = rig.tab().status;
        rig.manager.stop_all_confirmed().unwrap();
        idle_orphaned_tabs();
        assert_eq!((rig.tab().status, before), (before, if read { TabStatus::Idle } else { TabStatus::Completed }), "read: {read}");
    }
}

/// `/clear` ends Claude Code's session to start a new one (#1498): the turn
/// the composer opened for it is a command that ran, not a stopped turn, and
/// an automation that sent it completed. Any other end still aborts.
fn clear_ends_its_turn_as_a_command_that_ran() {
    for (reason, ended) in [("clear", TurnStatus::Ok), ("other", TurnStatus::Aborted), ("logout", TurnStatus::Aborted)] {
        let rig = Rig::new();
        rig.start_turn();
        rig.hook("SessionEnd", json!({ "reason": reason }));
        assert!(!rig.turn_open(), "{reason}");
        let ends: Vec<TurnStatus> = rig.events().iter().filter_map(|e| match &e.payload { Payload::TurnCompleted { status, .. } => Some(*status), _ => None }).collect();
        assert_eq!(ends, [ended], "{reason}");
        let failed = rig.observer.failed.lock().unwrap().clone();
        let completed = rig.observer.completed.lock().unwrap().clone();
        if ended == TurnStatus::Ok {
            assert!(failed.is_empty(), "{reason}: {failed:?}");
            assert_eq!(completed, [(SESSION.to_string(), TAB.to_string(), None)], "{reason}");
        } else {
            assert_eq!(failed.len(), 1, "{reason}");
            assert!(completed.is_empty(), "{reason}");
        }
        // One rig at a time: each holds the test home.
        drop(rig);
    }
}

/// With no `Stop` hook at all, the watcher closes the turn once the hooks
/// have had their time, and not a moment sooner.
fn a_transcript_end_is_acted_on_exactly_when_the_hooks_time_is_up() {
    let rig = Rig::new();
    rig.start_turn();
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle - MOMENT);
    rig.tick();
    assert!(rig.turn_open());
    rig.advance(MOMENT);
    rig.tick();
    assert!(!rig.turn_open());
    assert_eq!(rig.status(), TabStatus::Completed);
    assert_eq!(rig.completed_turns(), 1);
}

/// The warning was raised on a quiet pane; spinner redraws alone do NOT clear
/// it, while real semantic progress (transcript / event activity) takes the
/// banner away and returns the tab to InProgress.
fn a_raised_warning_clears_itself_when_the_terminal_shows_progress() {
    let rig = Rig::new();
    rig.pane_draws();
    rig.start_turn();
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));

    // Time or spinner-only redraws do not take it back.
    rig.advance(MOMENT);
    rig.pane_draws();
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));

    // Real semantic progress (activity / transcript growth) disproves the stall.
    rig.advance(MOMENT);
    rig.stamp();
    rig.tick();
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.status(), TabStatus::InProgress);
    assert_eq!(rig.banner(), None, "the log clears the banner too, so a reload does not bring it back");
}

/// The warning was raised; then the transcript recorded the end of the turn
/// and no hook ever came. The turn closes and the banner goes.
fn a_raised_warning_clears_itself_when_the_transcript_completes_the_turn() {
    let rig = Rig::new();
    rig.start_turn();
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));

    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.status(), TabStatus::Completed);
    assert_eq!(rig.banner(), None);
}

/// The warning was raised; then a late `Stop` hook closed the turn with no
/// transcript record in between. A completed turn is not left needing
/// attention.
fn a_raised_warning_does_not_outlive_a_completed_turn() {
    let rig = Rig::new();
    rig.start_turn();
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));

    rig.hook("Stop", json!({ "last_assistant_message": "pong" }));
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.status(), TabStatus::Completed);
    assert_eq!(rig.banner(), None);
}

/// A provider that reported a timeout is a real failure, not the watcher's
/// guess: the terminal redrawing does not clear it.
fn terminal_output_does_not_clear_a_timeout_the_provider_reported() {
    let rig = Rig::new();
    rig.start_turn();
    rig.pane_draws();
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::Error { message: "request timed out".into(), fatal: false, detail: None }, None);
    }
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    for _ in 0..3 {
        rig.advance(PATIENCE.stall);
        rig.pane_draws();
        rig.tick();
    }
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    assert_eq!(rig.status(), TabStatus::Waiting);
}

/// A hook opens a turn without resetting the latch that keeps two closers
/// from racing; only a prompt does that. The transcript then records the end
/// and no `Stop` hook comes. The watcher used to ask the latch, be refused,
/// and skip the tab on every pass: "Working" for good, and never a warning.
fn a_turn_a_hook_opened_is_closed_by_the_transcript_s_end_whatever_the_latch_says() {
    let rig = Rig::new();
    rig.hook("PreToolUse", json!({ "tool_name": "Bash", "tool_input": { "command": "ls" } }));
    assert!(rig.turn_open());
    assert_eq!(rig.status(), TabStatus::InProgress);

    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.stall);
    for _ in 0..3 {
        rig.tick();
    }
    assert!(!rig.turn_open(), "the turn is not left open with nothing to close it");
    assert_eq!(rig.status(), TabStatus::Completed);
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.completed_turns(), 1, "closed once, however many passes see it");
}

/// The `Stop` hook closes a turn before the CLI writes that turn's
/// `turn_duration`. A prompt sent in between is already open when the record
/// is read, and the record is not that prompt's end.
fn the_last_turn_s_late_end_record_does_not_close_the_turn_after_it() {
    let rig = Rig::new();
    rig.start_turn();
    rig.hook("Stop", json!({ "last_assistant_message": "pong" }));
    assert_eq!(rig.status(), TabStatus::Completed);
    rig.hook("UserPromptSubmit", json!({ "prompt": "and again" }));
    assert_eq!(rig.status(), TabStatus::InProgress);

    // The first turn's end, late.
    rig.end_turn_in_transcript();
    assert_eq!(rig.transcript_turn(), None, "not recorded against the turn that is open now");
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert!(rig.turn_open());
    assert_eq!(rig.status(), TabStatus::InProgress);
    assert_eq!(rig.completed_turns(), 1);

    // The second turn's own end still closes it when no hook does.
    rig.end_turn_in_transcript();
    assert_eq!(rig.transcript_turn(), Some(tui::TurnMark::Ended));
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert_eq!(rig.status(), TabStatus::Completed);
    assert_eq!(rig.completed_turns(), 2);
}

/// A turn can stop being open without a boundary: a prompt that never
/// reached the CLI is taken back that way. An "ended" left over from it is
/// not the next turn's.
fn opening_a_turn_forgets_what_the_transcript_said_about_the_one_before() {
    let rig = Rig::new();
    if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine {
        p.transcript_turn = Some(tui::TurnMark::Ended);
    }
    rig.hook("PreToolUse", json!({ "tool_name": "Bash", "tool_input": { "command": "ls" } }));
    assert_eq!(rig.transcript_turn(), None);
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert!(rig.turn_open());
    assert_eq!(rig.status(), TabStatus::InProgress);
    assert_eq!(rig.completed_turns(), 0);
}

/// The one thing the rig's own pane cannot show: that what the watcher is
/// told about a pane in the app is what a real pane does. A pane that draws
/// reports when, and the watcher, judging from that moment, sees a tab at
/// work however long its events have been silent.
///
/// This waits for the pane to draw and for nothing else: it blocks on the
/// pane's own output event. The moment the watcher judges from is taken from
/// what the pane reported, so how long the machine took to get there does
/// not enter into it.
fn what_a_real_pane_draws_is_what_holds_the_warning_back() {
    let rig = Rig::new();
    rig.start_turn();
    let silent_since = rig.rt.lock().unwrap().last_activity;

    let dir = tempfile::tempdir().unwrap();
    let sink = Arc::new(crate::sink::BroadcastSink::new(256));
    let (sent, drawn) = std::sync::mpsc::channel::<()>();
    let sent = Mutex::new(sent);
    sink.listen("pty_data", Box::new(move |_| { let _ = sent.lock().unwrap().send(()); }));
    assert_eq!(rig.manager.terminals.last_output(&rig.pane), None, "no pane yet");
    #[cfg(windows)]
    let command = Some("cmd /C \"echo working & ping -n 60 127.0.0.1 >nul\"");
    #[cfg(not(windows))]
    let command = Some("sh -c 'echo working; read line'");
    let spec = pty::PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command, env: &[] };
    rig.manager.terminals.spawn(sink, &rig.pane, spec).unwrap();
    // Wait until the real shell actually draws semantic text ("working"), not
    // merely initial terminal setup escape sequences (Windows ConPTY emits
    // control sequences before the child's stdout arrives).
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        assert!(!remaining.is_zero(), "the pane never drew semantic output");
        drawn.recv_timeout(remaining).expect("the pane never drew");
        if rig.manager.terminals.screen(&rig.pane, |s| s.contents().contains("working")).unwrap_or(false) {
            break;
        }
    }
    // Stamped before the event was sent, and after the turn's last event:
    // the pane did not exist until then.
    let drew = rig.manager.terminals.last_output(&rig.pane).expect("a pane that has drawn says when");
    assert!(drew > silent_since);

    // Events silent for the whole limit at least, and the pane's last
    // drawing at or after `drew`, which is after the silence began: so less
    // than the limit ago, whenever the pane next draws.
    let now = drew.max(silent_since + PATIENCE.stall);
    rig.manager.watch_tabs(PATIENCE, now, |pane| rig.manager.terminals.last_output(pane));
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.status(), TabStatus::InProgress);

    // The same moment with the pane left out of it is a stall.
    rig.manager.watch_tabs(PATIENCE, now, |_| None);
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));

    // The cloud budget also sees actual PTY output, even if no hook or
    // transcript event arrived for an hour and the warning is still shown.
    rig.rt.lock().unwrap().last_activity = drew - crate::cloud_activity::MAX_TURN_SILENCE;
    assert_eq!(rig.manager.turn_counts_at(drew), (1, 0));
    let latest = rig.manager.terminals.last_output(&rig.pane).unwrap_or(drew).max(Instant::now());
    assert_eq!(rig.manager.turn_counts_at(latest + crate::cloud_activity::MAX_TURN_SILENCE + Duration::from_secs(1)), (0, 0));
}

/// What a prompt typed into the terminal, and one sent from the composer,
/// each leave in the chat (#250). The same rig, on either CLI.
#[path = "session_prompt_tests.rs"]
mod prompts;

impl Drop for Rig {
    fn drop(&mut self) {
        // Most tests use a pane that was never there; those with a real
        // process must release it even when an assertion fails.
        self.manager.terminals.kill(&self.pane);
    }
}

fn dropping_the_last_manager_releases_its_background_watcher() {
    let rig = Rig::new();
    let observer = Arc::downgrade(&rig.observer);
    let manager = rig.manager.clone();
    drop(rig);
    assert!(observer.upgrade().is_some(), "a live manager still owns its observer");
    drop(manager);
    let deadline = Instant::now() + Duration::from_secs(2);
    while observer.upgrade().is_some() && Instant::now() < deadline {
        std::thread::sleep(MOMENT);
    }
    assert!(observer.upgrade().is_none(), "the poll thread must not retain a dropped manager forever");
}

// ---- #404: one model and effort, whichever side changed it

const STATUS_FRAMES: &str = include_str!("harness/claude/fixtures/status_line.jsonl");
const CLAUDE_COMMANDS: &str = include_str!("harness/claude/fixtures/model_and_effort_commands.jsonl");
const CODEX_SETTINGS: &str = include_str!("harness/codex/fixtures/settings.jsonl");

#[test]
fn claude_turn_usage_combines_transcript_occupancy_with_the_status_line_window() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("medium"));
    let (sent, updates) = std::sync::mpsc::channel();
    rig.manager.sink.listen("agent_event", Box::new(move |payload| {
        if let Payload::UsageUpdate(usage) = serde_json::from_str::<AgentEvent>(payload).unwrap().payload {
            sent.send(usage).unwrap();
        }
    }));
    rig.hook("StatusLine", serde_json::from_str(STATUS_FRAMES.lines().next().unwrap()).unwrap());
    rig.start_turn();
    let live = updates.try_iter().find(|usage| usage.context_used.is_some()).unwrap();
    assert_eq!((live.context_used, live.context_max), (Some(44_455), Some(1_000_000)));

    // A changed window can arrive after the transcript reading, without a model or effort change.
    rig.hook("StatusLine", json!({"context_window": {"context_window_size": 200_000}}));
    let windows = || rig.events().into_iter().filter_map(|e| match e.payload {
        Payload::ContextWindowChanged { context_max } => Some(context_max),
        _ => None,
    }).collect::<Vec<_>>();
    rig.hook("StatusLine", json!({"context_window": {"context_window_size": 200_000}}));
    rig.hook("StatusLine", json!({"context_window": {"context_window_size": 0}}));
    rig.hook("StatusLine", json!({}));
    assert_eq!(windows(), [1_000_000, 200_000]);
    rig.end_turn_in_transcript();
    rig.hook("Stop", json!({}));
    let usage = rig.events().into_iter().find_map(|event| match event.payload {
        Payload::TurnCompleted { usage, .. } => usage,
        _ => None,
    }).expect("the turn's usage is available on reload");
    assert_eq!((usage.context_used, usage.context_max), (Some(44_455), Some(200_000)));
    // Once the turn has closed, a fresh view still needs a later change at its place in the log.
    rig.hook("StatusLine", json!({"context_window": {"context_window_size": 1_000_000}}));
    assert!(matches!(rig.events().last().map(|event| &event.payload),
        Some(Payload::ContextWindowChanged { context_max: 1_000_000 })));
}

/// What a tab says it is on: the model and effort every view draws, then
/// whatever was asked for and is still waiting.
type Shown = (String, Option<String>, Option<String>, Option<String>);

fn shown(model: &str, effort: Option<&str>, asked_model: Option<&str>, asked_effort: Option<&str>) -> Shown {
    (model.into(), effort.map(String::from), asked_model.map(String::from), asked_effort.map(String::from))
}

impl Rig {
    /// A running tab the index knows, on `model` and `effort`.
    fn on(kind: CliKind, model: &str, effort: Option<&str>) -> Self {
        let rig = Self::of(kind, "");
        let harness = rig.rt.lock().unwrap().harness.clone();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
            "title": "watched", "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": harness, "model": model, "effort": effort, "created": index::now() }]
        })).unwrap();
        index::save(&[entry]).unwrap();
        rig
    }

    fn shown(&self) -> Shown {
        let tab = index::get(SESSION).unwrap().tab(TAB).unwrap().clone();
        (tab.model, tab.effort, tab.requested_model, tab.requested_effort)
    }

    /// The `settings_changed` events in the tab's log, as (model, effort).
    fn changes(&self) -> Vec<(Option<String>, Option<String>)> {
        self.events().into_iter().filter_map(|e| match e.payload { Payload::SettingsChanged { model, effort, .. } => Some((model, effort)), _ => None }).filter(|(model, effort)| model.is_some() || effort.is_some()).collect()
    }

    fn notices(&self) -> Vec<String> {
        self.events().into_iter().filter_map(|e| match e.payload { Payload::Status { text, .. } => Some(text), _ => None }).collect()
    }

    fn status_line(&self, model: &str, effort: &str) {
        self.hook("StatusLine", json!({ "model": { "id": model, "display_name": model }, "effort": { "level": effort } }));
    }
}

/// The frames a real Claude Code sent as its model and effort were changed in
/// the terminal — by `/model sonnet`, `/effort high`, the `/model` picker and
/// the `/effort` slider — each move the tab, with nothing asked of the app.
fn a_model_or_effort_changed_in_the_claude_terminal_reaches_the_tab() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    let (sent, updated) = std::sync::mpsc::channel();
    rig.manager.sink.listen("session_updated", Box::new(move |payload| {
        let session: serde_json::Value = serde_json::from_str(payload).unwrap();
        let _ = sent.send((session["tabs"][0]["model"].clone(), session["tabs"][0]["effort"].clone()));
    }));
    let mut seen = Vec::new();
    for frame in STATUS_FRAMES.lines() {
        rig.hook("StatusLine", serde_json::from_str(frame).unwrap());
        seen.push(rig.shown());
    }
    assert_eq!(
        seen,
        [
            // Startup: `opus` is what the tab was on, and stays an alias; the
            // effort the CLI resolved is not the one the tab had stored.
            shown("opus", Some("medium"), None, None),
            shown("sonnet", Some("medium"), None, None),
            shown("sonnet", Some("high"), None, None),
            shown("opus", Some("medium"), None, None),
            shown("opus", Some("xhigh"), None, None),
        ]
    );
    // Each one is in the log, and went to every view of the session.
    assert_eq!(rig.changes().len(), 5);
    assert_eq!(rig.changes()[1], (Some("sonnet".into()), None));
    assert_eq!(rig.changes()[4], (None, Some("xhigh".into())));
    let views: Vec<_> = updated.try_iter().collect();
    assert_eq!(views.len(), 5);
    assert_eq!(views[4], (json!("opus"), json!("xhigh")));

    // The same frame again — the CLI repeats itself after every reply — is not news.
    rig.status_line("claude-opus-5-5", "xhigh");
    assert_eq!(rig.changes().len(), 5);
    assert!(updated.try_recv().is_err());
}

fn a_change_from_the_chat_is_pending_until_claude_says_it_is_running() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    rig.manager.set_model(SESSION, TAB, "sonnet").unwrap();
    rig.manager.set_effort(SESSION, TAB, Some("low")).unwrap();
    assert_eq!(rig.shown(), shown("opus", Some("high"), Some("sonnet"), Some("low")), "asked for, and not shown as current");
    assert!(rig.changes().is_empty());

    // A frame from before the commands landed.
    rig.status_line("claude-opus-5-5", "high");
    assert_eq!(rig.shown(), shown("opus", Some("high"), Some("sonnet"), Some("low")));

    rig.status_line("claude-sonnet-5-5", "high");
    assert_eq!(rig.shown(), shown("sonnet", Some("high"), None, Some("low")), "the alias that was asked for, not the id it runs");
    rig.status_line("claude-sonnet-5-5", "low");
    assert_eq!(rig.shown(), shown("sonnet", Some("low"), None, None));
    assert_eq!(rig.changes(), [(Some("sonnet".into()), None), (None, Some("low".into()))]);
}

/// With no status line to go on, the command's own printed result settles it.
fn claude_taking_the_command_settles_a_change_the_status_line_never_named() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    rig.manager.set_model(SESSION, TAB, "sonnet").unwrap();
    // The command as the CLI recorded it, then what it printed.
    let command = CLAUDE_COMMANDS.lines().find(|line| line.contains("<command-args>sonnet</command-args>")).unwrap();
    let taken = CLAUDE_COMMANDS.lines().find(|line| line.contains("Set model to `Sonnet 5.5`")).unwrap();
    rig.append(&format!("{command}\n{taken}\n"));
    assert_eq!(rig.shown(), shown("sonnet", Some("high"), None, None));
    assert!(!rig.kinds().iter().any(|k| k == "user_message"), "the app's own keystrokes are not a message");
}

/// "Set model to …" names no id. Printed for a `/model` the reader typed in
/// the terminal, it is not the answer to a change the app is waiting on.
fn a_model_command_typed_in_the_terminal_does_not_settle_the_apps_request() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    rig.manager.set_model(SESSION, TAB, "haiku").unwrap();
    let typed = CLAUDE_COMMANDS.lines().find(|line| line.contains("<command-args>sonnet</command-args>")).unwrap();
    let taken = CLAUDE_COMMANDS.lines().find(|line| line.contains("Set model to `Sonnet 5.5`")).unwrap();
    rig.append(&format!("{typed}\n{taken}\n"));
    assert_eq!(rig.shown(), shown("opus", Some("high"), Some("haiku"), None));
    // Nor does the CLI turning down something else the reader typed.
    let refused: String = CLAUDE_COMMANDS.lines().filter(|line| line.contains("nonsense-model")).map(|line| format!("{line}\n")).collect();
    rig.append(&refused);
    assert_eq!(rig.shown(), shown("opus", Some("high"), Some("haiku"), None));
    assert!(rig.notices().is_empty());
}

/// Two changes waiting, one taken back: the other still has its deadline.
fn taking_one_change_back_leaves_the_other_its_deadline() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    rig.manager.set_effort(SESSION, TAB, Some("low")).unwrap();
    rig.manager.set_model(SESSION, TAB, "sonnet").unwrap();
    rig.manager.set_model(SESSION, TAB, "opus").unwrap();
    assert_eq!(rig.shown(), shown("opus", Some("high"), None, Some("low")));
    rig.advance(SETTINGS_ANSWER_WAIT * 2);
    rig.tick();
    assert_eq!(rig.shown(), shown("opus", Some("high"), None, None));
}

/// Asked for max, given high: what the CLI printed is what is running.
fn an_effort_the_cli_set_to_something_else_is_not_shown_as_the_one_asked_for() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("low"));
    rig.manager.set_effort(SESSION, TAB, Some("max")).unwrap();
    let command = CLAUDE_COMMANDS.lines().find(|line| line.contains("<command-args>high</command-args>")).unwrap().replace("<command-args>high", "<command-args>max");
    let printed = CLAUDE_COMMANDS.lines().find(|line| line.contains("Set effort level to high")).unwrap();
    rig.append(&format!("{command}\n{printed}\n"));
    assert_eq!(rig.shown(), shown("opus", Some("high"), None, Some("max")));
}

fn a_change_claude_turns_down_reverts_with_its_reason() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    rig.manager.set_model(SESSION, TAB, "claude-haiku-5-5").unwrap();
    assert_eq!(rig.shown(), shown("opus", Some("high"), Some("claude-haiku-5-5"), None));
    // What the CLI really wrote when it refused that very command.
    let refused: String = CLAUDE_COMMANDS.lines().filter(|line| line.contains("claude-haiku-5-5")).map(|line| format!("{line}\n")).collect();
    assert!(refused.contains("commandRun"));
    rig.append(&refused);
    assert_eq!(rig.shown(), shown("opus", Some("high"), None, None));
    assert!(rig.changes().is_empty(), "what was running never changed");
    assert_eq!(rig.notices(), ["Claude Code did not change the model to claude-haiku-5-5: Authentication failed. Please check your API credentials."]);
    // The command the app typed is not drawn as something the reader said.
    assert!(!rig.kinds().iter().any(|k| k == "user_message"));
}

fn a_change_claude_never_answers_is_taken_back() {
    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    rig.status_line("claude-opus-5-5", "high");
    rig.start_turn();
    rig.manager.set_effort(SESSION, TAB, Some("max")).unwrap();
    // A CLI mid-turn may hold the command until the turn is over.
    rig.advance(SETTINGS_ANSWER_WAIT * 3);
    rig.stamp();
    rig.tick();
    assert_eq!(rig.shown(), shown("opus", Some("high"), None, Some("max")));

    rig.hook("Stop", json!({}));
    assert!(!rig.turn_open());
    rig.advance(SETTINGS_ANSWER_WAIT - MOMENT);
    rig.tick();
    assert_eq!(rig.shown().3.as_deref(), Some("max"));
    rig.advance(MOMENT);
    rig.tick();
    assert_eq!(rig.shown(), shown("opus", Some("high"), None, None));
    assert_eq!(rig.notices(), ["Claude Code did not change the effort to max: it did not confirm the change."]);
}

/// The recorded session answered on Haiku, and each assistant record says
/// so. That is the tab's model when nothing better has spoken — and not once
/// the status line has, since a record can name a fallback the session is
/// not set to.
fn the_model_an_assistant_record_names_stands_in_for_a_silent_status_line() {
    let rig = Rig::on(CliKind::Claude, "", None);
    rig.start_turn();
    assert_eq!(rig.shown(), shown("haiku", None, None, None));
    // One rig at a time: each holds the test home.
    drop(rig);

    let rig = Rig::on(CliKind::Claude, "opus", Some("high"));
    rig.status_line("claude-opus-5-5", "high");
    rig.start_turn();
    assert_eq!(rig.shown(), shown("opus", Some("high"), None, None));
}

/// What the `/model` picker of a real Codex wrote, and the turns either side.
fn a_model_or_effort_changed_in_the_codex_terminal_reaches_the_tab() {
    let rig = Rig::on(CliKind::Codex, "gpt-5.6-sol", Some("high"));
    let mut seen = Vec::new();
    for record in CODEX_SETTINGS.lines() {
        rig.append(&format!("{record}\n"));
        seen.push(rig.shown());
    }
    let terra = |effort| shown("gpt-5.6-terra", Some(effort), None, None);
    assert_eq!(seen, [shown("gpt-5.6-sol", Some("high"), None, None), terra("high"), terra("low"), terra("low"), terra("low")]);
    assert_eq!(rig.changes(), [(Some("gpt-5.6-terra".into()), None), (None, Some("low".into()))]);

    // A model and a level this app has never heard of are the ones in use.
    rig.append("{\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-9-nova\",\"effort\":\"ultra\"}}\n");
    assert_eq!(rig.shown(), shown("gpt-9-nova", Some("ultra"), None, None));
}

/// Codex only reads its model at startup. Asked mid-turn, the change waits
/// for the turn and is never shown as what the running turn is on.
fn a_change_to_codex_mid_turn_is_pending_until_the_restart_that_applies_it() {
    let rig = Rig::on(CliKind::Codex, "gpt-5.6-sol", Some("low"));
    rig.rt.lock().unwrap().turn_open = true;
    rig.manager.set_model(SESSION, TAB, "gpt-6-astra").unwrap();
    rig.manager.set_effort(SESSION, TAB, Some("high")).unwrap();
    assert_eq!(rig.shown(), shown("gpt-5.6-sol", Some("low"), Some("gpt-6-astra"), Some("high")));
    assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if p.restart_when_idle));
    assert!(rig.changes().is_empty());

    // The turn in progress goes on saying what it is really running.
    rig.append("{\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-5.6-sol\",\"effort\":\"low\"}}\n");
    assert_eq!(rig.shown(), shown("gpt-5.6-sol", Some("low"), Some("gpt-6-astra"), Some("high")));

    // The restart, as far as letting go of the old process: launching a
    // real Codex is refused here.
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.turn_open = false;
        rt.stopping = true;
    }
    assert!(rig.manager.restart_for_settings(SESSION, TAB).is_err());
    assert_eq!(rig.shown(), shown("gpt-6-astra", Some("high"), None, None), "what the next launch is given");
    assert_eq!(rig.changes(), [(Some("gpt-6-astra".into()), Some("high".into()))]);
}

/// A headless agent that exits before answering leaves nothing "switching":
/// the change is what its next launch is given.
fn a_change_a_headless_agent_never_answered_is_settled_when_it_exits() {
    let rig = Rig::on(CliKind::Claude, "auto", None);
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.harness = "cursor".into();
        rt.engine = Engine::None;
        rt.child_pid = Some(4242);
    }
    index::update_tab(SESSION, TAB, |t| {
        t.requested_model = Some("sonnet-4.5".into());
        Ok(())
    })
    .unwrap();
    rig.manager.on_exit(&rig.rt, 4242, Some(1));
    assert_eq!(rig.shown(), shown("sonnet-4.5", None, None, None));
}

fn a_restart_that_did_not_put_codex_on_the_model_asked_for_says_so() {
    let rig = Rig::on(CliKind::Codex, "gpt-6-astra", Some("high"));
    {
        let mut rt = rig.rt.lock().unwrap();
        let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
        p.launched_for = Some(Settings { model: "gpt-6-astra".into(), effort: Some("high".into()), ..Default::default() });
    }
    rig.append(&format!("{}\n", CODEX_SETTINGS.lines().next().unwrap()));
    assert_eq!(rig.shown(), shown("gpt-5.6-sol", Some("high"), None, None));
    assert_eq!(rig.notices(), ["Codex is running model gpt-5.6-sol, not gpt-6-astra."]);
    // Said once: the next report is only a report.
    rig.append("{\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-5.6-terra\",\"effort\":\"high\"}}\n");
    assert_eq!(rig.notices().len(), 1);
}

/// A tab on Codex's own default was not restarted onto any model in
/// particular, so whichever one it reports is not a miss.
fn a_restarted_tab_on_the_default_model_is_not_told_it_missed() {
    let rig = Rig::on(CliKind::Codex, "", Some("high"));
    {
        let mut rt = rig.rt.lock().unwrap();
        let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
        p.launched_for = Some(Settings { effort: Some("high".into()), ..Default::default() });
    }
    rig.append(&format!("{}\n", CODEX_SETTINGS.lines().next().unwrap()));
    assert_eq!(rig.shown(), shown("gpt-5.6-sol", Some("high"), None, None));
    assert!(rig.notices().is_empty());
}

/// Clearing the effort mid-turn still needs the restart that applies it.
fn clearing_codex_effort_mid_turn_still_schedules_the_restart() {
    let rig = Rig::on(CliKind::Codex, "gpt-5.6-sol", Some("high"));
    rig.rt.lock().unwrap().turn_open = true;
    rig.manager.set_effort(SESSION, TAB, None).unwrap();
    assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if p.restart_when_idle));
}

/// A tab that is not running has nobody to wait for: the choice is what the
/// next launch gets.
fn a_change_to_a_tab_that_is_not_running_is_current_at_once() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::on(kind, "before", Some("low"));
        rig.rt.lock().unwrap().engine = Engine::None;
        rig.manager.set_model(SESSION, TAB, "after").unwrap();
        rig.manager.set_effort(SESSION, TAB, Some("high")).unwrap();
        assert_eq!(rig.shown(), shown("after", Some("high"), None, None));
    }
}

fn an_agent_with_no_effort_setting_refuses_one() {
    let rig = Rig::on(CliKind::Claude, "auto", None);
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.harness = "cursor".into();
        rt.engine = Engine::None;
    }
    let error = rig.manager.set_effort(SESSION, TAB, Some("high")).unwrap_err();
    assert_eq!(error.to_string(), "Cursor has no effort setting.");
    assert_eq!(rig.shown(), shown("auto", None, None, None));
}

/// A command that failed, as each CLI records it: the call and its result.
fn failed_command(kind: CliKind, id: &str) -> String {
    match kind {
        CliKind::Claude => format!(
            "{}\n{}\n",
            json!({ "type": "assistant", "uuid": format!("a-{id}"), "isSidechain": false, "message": { "id": format!("m-{id}"), "role": "assistant", "content": [{ "type": "tool_use", "id": id, "name": "Bash", "input": { "command": "cargo test" } }] } }),
            json!({ "type": "user", "uuid": format!("u-{id}"), "isSidechain": false, "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "is_error": true, "content": "test result: FAILED" }] } }),
        ),
        CliKind::Codex => format!(
            "{}\n",
            json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": { "type": "CommandExecution", "id": id, "command": "cargo test", "cwd": "/w/demo", "status": "completed", "exit_code": 1, "aggregated_output": "test result: FAILED" } } }),
        ),
    }
}

/// The agent says something, as each CLI records it.
fn agent_text(kind: CliKind, id: &str) -> String {
    match kind {
        CliKind::Claude => format!("{}\n", json!({ "type": "assistant", "uuid": format!("a-{id}"), "isSidechain": false, "message": { "id": format!("m-{id}"), "role": "assistant", "content": [{ "type": "text", "text": "Trying another way." }] } })),
        CliKind::Codex => format!("{}\n", json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": { "type": "AgentMessage", "id": id, "content": [{ "type": "text", "text": "Trying another way." }] } } })),
    }
}

impl Rig {
    /// A tab on either CLI with a turn open and the agent working.
    fn working(kind: CliKind) -> Self {
        let rig = Self::of(kind, "");
        match kind {
            CliKind::Claude => rig.start_turn(),
            CliKind::Codex => rig.append(&format!(
                "{}\n{}\n",
                json!({ "type": "event_msg", "payload": { "type": "task_started", "turn_id": "turn-1" } }),
                json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": { "type": "UserMessage", "id": "user-1", "content": [{ "type": "text", "text": "run the tests" }] } } }),
            )),
        }
        assert!(rig.turn_open());
        assert_eq!(rig.status(), TabStatus::InProgress);
        rig
    }

    /// The failed tool results in the log, and every recovery ever raised.
    fn failed_tools_and_recoveries(&self) -> (usize, Vec<RecoveryKind>) {
        let events = self.events();
        let failed = events.iter().filter(|e| matches!(&e.payload, Payload::ToolCallCompleted { result, .. } if result.is_error)).count();
        let raised = events.iter().filter_map(|e| match &e.payload { Payload::Recovery { kind } => *kind, _ => None }).collect();
        (failed, raised)
    }
}

/// A command that exits non-zero in a running turn is the agent's to read,
/// not the reader's: the tab stays "Working" through the failure, through the
/// thinking after it, and through the work that follows (#400).
fn a_failed_command_in_a_running_turn_does_not_ask_for_attention() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::working(kind);
        for id in ["call-1", "call-2", "call-3"] {
            rig.append(&failed_command(kind, id));
            assert_eq!(rig.status(), TabStatus::InProgress, "{kind:?}: still working after a failed command");
            assert_eq!(rig.recovery(), None);
            rig.append(&agent_text(kind, &format!("text-{id}")));
            assert_eq!(rig.status(), TabStatus::InProgress);
        }
        let (failed, raised) = rig.failed_tools_and_recoveries();
        assert_eq!(failed, 3, "{kind:?}: each failure is still a failed row in the transcript");
        assert_eq!(raised, vec![], "{kind:?}: and none of them was ever a banner");
        assert_eq!(rig.banner(), None);
    }
}

/// What the conflict helper's end is judged by: a report the agent may get
/// past stands from its first word, and is gone when the agent moves.
#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn a_warning_says_whether_its_turn_is_over_and_how_long_it_has_stood() {
    let rig = Rig::with_live_pane();
    assert_eq!(rig.manager.warning(SESSION, TAB), None);
    rig.start_turn();
    let report = |message: &str| rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::Error { message: message.into(), fatal: false, detail: None }, None);
    report("The provider is at capacity");
    let warning = rig.manager.warning(SESSION, TAB).unwrap();
    assert_eq!((warning.kind, warning.turn_open), (RecoveryKind::Capacity, true));
    // Said again, it has stood since the first time.
    rig.rt.lock().unwrap().recovery_since = Some(Instant::now() - Duration::from_secs(90));
    report("The provider is at capacity");
    assert!(rig.manager.warning(SESSION, TAB).unwrap().stood >= Duration::from_secs(90));
    rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::AssistantText { block: None, text: "Going on.".into() }, None);
    assert_eq!(rig.manager.warning(SESSION, TAB), None);
    // The next one begins anew.
    report("The provider is at capacity");
    assert!(rig.manager.warning(SESSION, TAB).unwrap().stood < Duration::from_secs(90));
    // One trouble goes over into another; a guess that stood before it does not count.
    for (before, counts) in [(RecoveryKind::Disconnected, true), (RecoveryKind::Timeout, false)] {
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.recovery = Some(before);
            rt.recovery_since = Some(Instant::now() - Duration::from_secs(200));
        }
        report("The provider is at capacity");
        let warning = rig.manager.warning(SESSION, TAB).unwrap();
        assert_eq!((warning.kind, warning.stood >= Duration::from_secs(200)), (RecoveryKind::Capacity, counts), "after {before:?}");
    }
}

/// The last thing a turn did was a command that failed, and then the turn
/// ended normally: it is completed, not in need of attention.
fn a_turn_whose_last_tool_failed_and_then_completes_is_completed() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::working(kind);
        rig.append(&failed_command(kind, "call-1"));
        rig.hook("Stop", json!({ "last_assistant_message": "The tests fail; see above." }));
        assert!(!rig.turn_open());
        assert_eq!(rig.status(), TabStatus::Completed, "{kind:?}");
        assert_eq!(rig.recovery(), None);
        assert_eq!(rig.failed_tools_and_recoveries(), (1, vec![]));
    }
}

#[test]
fn an_open_turn_recovers_on_its_next_tool_or_reasoning_event() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::working(kind);
        let error = Payload::Error { message: "request failed".into(), fatal: true, detail: None };
        rig.manager.apply(&mut rig.rt.lock().unwrap(), error.clone(), None);
        assert_eq!(rig.banner(), Some(RecoveryKind::Failed));
        // Claude's Bash call and result are separate records. Codex records both
        // in the completed CommandExecution item.
        let (recording, id) = match kind {
            CliKind::Claude => (include_str!("harness/claude/fixtures/manual_compact.jsonl"), "toolu_01BXosKC2nTwJrCZeceJvtnj"),
            CliKind::Codex => (include_str!("harness/codex/fixtures/rollout.jsonl"), "exec-8ca17072-f1b8-478f-9b7e-0ad92dd95dd9"),
        };
        for record in recording.lines().filter(|record| record.contains(id)) {
            rig.append(&format!("{record}\n"));
        }
        let events = rig.events();
        assert!(events.iter().any(|e| matches!(&e.payload, Payload::ToolCallStarted { call_id, .. } if call_id == id)));
        assert!(events.iter().any(|e| matches!(&e.payload, Payload::ToolCallCompleted { call_id, result } if call_id == id && !result.is_error)));
        assert_eq!((rig.recovery(), rig.banner(), rig.status()), (None, None, TabStatus::InProgress));

        let completed = Payload::ToolCallCompleted { call_id: "call-1".into(), result: ToolResult { exit_code: Some(0), ..Default::default() } };
        let mut rt = rig.rt.lock().unwrap();
        for progress in [completed.clone(), Payload::Reasoning { text: "Checking the output".into(), block: None }, Payload::ModelRequestStarted] {
            rig.manager.apply(&mut rt, error.clone(), None);
            assert_eq!(rt.recovery, Some(RecoveryKind::Failed));
            rig.manager.apply(&mut rt, progress, None);
            assert!(rt.turn_open);
            assert_eq!((rt.recovery, rt.status), (None, TabStatus::InProgress), "{kind:?}");
        }
        rig.manager.apply(&mut rt, Payload::Error { message: "brief problem".into(), fatal: false, detail: None }, None);
        assert_eq!(rt.recovery, None, "a repeated nonfatal report stays in the transcript");
        rig.manager.apply(&mut rt, error, None);
        rig.manager.apply(&mut rt, Payload::PermissionRequested { cwd: None, request_id: "ask".into(), tool_use_id: "call-2".into(),
            tool_name: "Bash".into(), input: json!({}), title: None, description: None, reason: None, options: vec![], agent_id: None, agent_type: None }, None);
        let child = Some(SubagentRef { id: "child".into(), label: None });
        rig.manager.apply(&mut rt, completed, child);
        assert!(rt.pending.contains_key("ask"));
        assert_eq!((rt.recovery, rt.status), (None, TabStatus::Waiting));
        drop(rt);
        assert_eq!(rig.banner(), None);
    }
}

#[test]
fn claude_api_error_at_the_pty_turn_boundary() {
    for (resumed, stop_hook) in [(false, None), (true, None), (false, Some("Stop")), (false, Some("StopFailure"))] {
        let rig = Rig::working(CliKind::Claude);
        let message = "Provider could not finish this response";
        let record = json!({ "type": "assistant", "uuid": "api-error", "isApiErrorMessage": true,
            "message": { "role": "assistant", "content": [{"type": "text", "text": message}] } });
        rig.append(&format!("{record}\n"));
        assert_eq!(rig.banner(), None, "the turn may still recover");
        if resumed {
            rig.append(&agent_text(CliKind::Claude, "resumed"));
        }
        if let Some(event) = stop_hook {
            rig.hook(event, json!({ "error": "unknown", "last_assistant_message": message }));
        } else {
            rig.append(&first_turn().1);
            rig.advance(PATIENCE.settle);
            rig.tick();
        }
        let status = rig.events().into_iter().find_map(|ev| match ev.payload {
            Payload::TurnCompleted { status, .. } => Some(status), _ => None,
        }).expect("the PTY turn ended");
        assert_eq!(status, if resumed { TurnStatus::Ok } else { TurnStatus::Error });
        assert_eq!(rig.banner(), (!resumed).then_some(RecoveryKind::Failed));
        assert_eq!(rig.observer.completed.lock().unwrap().len(), usize::from(resumed));
        assert_eq!(rig.observer.failed.lock().unwrap().len(), usize::from(!resumed));
        assert_eq!(rig.status(), if resumed { TabStatus::Completed } else { TabStatus::Waiting });
    }
}

/// Codex 0.180 in a terminal calls no hook at the end of a turn it gave up on. Its record of the end carries the reason,
/// in the words recorded from it: the turn ends as failed, once, and its warning says what kind of failure it was.
#[test]
fn a_turn_codex_gave_up_in_a_terminal_ends_as_failed_by_its_record() {
    for (error, kind) in [
        (Some("stream disconnected before completion: Transport error: network error: error decoding response body"), Some(RecoveryKind::Disconnected)),
        (Some("You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com), visit https://chatgpt.com to purchase more credits or try again at 9:13 PM."), Some(RecoveryKind::UsageLimit)),
        (Some(r#"{"type":"error","error":{"type":"invalid_request_error","message":"The request was refused."}}"#), Some(RecoveryKind::Failed)),
        (None, None),
    ] {
        let rig = Rig::working(CliKind::Codex);
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
            "title": "gave up", "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": "codex", "status": "in_progress", "created": index::now() }]
        })).unwrap();
        index::save(&[entry]).unwrap();
        let error = error.map(|message| json!({ "message": message, "codex_error_info": "other" }));
        rig.append(&format!("{}\n", json!({ "timestamp": "2026-12-30T15:38:09.685Z", "type": "event_msg",
            "payload": { "type": "task_complete", "turn_id": "turn-1", "last_agent_message": null, "error": error } })));
        // At once: until its turn has ended, a chat that goes on by itself asks for a person. An end without a reason
        // still waits for the `Stop` hook, which has the reply.
        assert_eq!(rig.turn_open(), kind.is_none(), "{kind:?}");
        rig.advance(PATIENCE.settle + MOMENT);
        for _ in 0..3 {
            rig.tick();
        }
        let ends: Vec<_> = rig.events().into_iter().filter_map(|ev| match ev.payload {
            Payload::TurnCompleted { status, .. } => Some(status), _ => None,
        }).collect();
        assert_eq!(ends, [if kind.is_some() { TurnStatus::Error } else { TurnStatus::Ok }], "{kind:?}");
        let status = if kind.is_some() { TabStatus::Waiting } else { TabStatus::Completed };
        assert_eq!((rig.turn_open(), rig.status(), rig.banner()), (false, status, kind), "{kind:?}");
        let failed: Vec<_> = kind.iter().map(|kind| kind.message().to_string()).collect();
        assert_eq!(*rig.observer.failed.lock().unwrap(), failed, "{kind:?}");
    }
}

/// Since 2.1.78 the CLI calls `StopFailure`, not `Stop`, when it gives up on an API error, and writes no end of the
/// turn to its transcript: the hook alone ends it, as a failure, whether its error line came before, later or never.
#[test]
fn a_turn_claude_code_gave_up_ends_as_failed_with_its_own_hook() {
    let message = "API Error: 400 The request was refused.";
    let record = format!("{}\n", json!({ "type": "assistant", "uuid": "api-error", "isApiErrorMessage": true, "error": "unknown",
        "message": { "role": "assistant", "model": "<synthetic>", "content": [{"type": "text", "text": message}] } }));
    let gave_up = json!({ "hook_event_name": "StopFailure", "error": "unknown", "last_assistant_message": message });
    for written in ["before", "later", "never"] {
        let rig = Rig::working(CliKind::Claude);
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
            "title": "gave up", "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": "claude", "status": "in_progress", "created": index::now() }]
        })).unwrap();
        index::save(&[entry]).unwrap();
        // A subagent's failure ends nothing: the agent it works for goes on.
        rig.hook("StopFailure", json!({ "agent_id": "worker", "error": "unknown", "last_assistant_message": message }));
        assert!(rig.turn_open(), "{written}");
        if written == "before" {
            rig.append(&record);
        }
        rig.hook("StopFailure", gave_up.clone());
        if written == "later" {
            rig.append(&record);
        }
        let ends: Vec<_> = rig.events().into_iter().filter_map(|ev| match ev.payload {
            Payload::TurnCompleted { status, final_text, .. } => Some((status, final_text)), _ => None,
        }).collect();
        assert_eq!(ends, [(TurnStatus::Error, Some(RecoveryKind::Failed.message().to_string()))], "{written}");
        assert_eq!((rig.turn_open(), rig.status(), rig.banner()), (false, TabStatus::Waiting, Some(RecoveryKind::Failed)), "{written}");
        // Its row says Failed, now and after the runtime ended and a fresh one looks at the chat.
        let row = |manager: &SessionManager| {
            let sessions = [index::get(SESSION).unwrap()];
            row_status::select(&manager.row_statuses_among(&sessions, &sessions)[SESSION])["id"].clone()
        };
        assert_eq!(row(&rig.manager), "turn_failed", "{written}");
        assert!(rig.events().iter().all(|ev| !matches!(&ev.payload, Payload::AssistantText { text, .. } if text == message)), "{written}: an error is no answer");
        assert!(rig.observer.completed.lock().unwrap().is_empty(), "{written}");
        assert_eq!(*rig.observer.failed.lock().unwrap(), [RecoveryKind::Failed.message()], "{written}");
        rig.manager.stop_all_confirmed().unwrap();
        idle_orphaned_tabs();
        let later = SessionManager::new(
            Arc::new(crate::sink::BroadcastSink::new(16)), Arc::new(crate::sink::NoObserver),
            Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
        );
        assert_eq!(row(&later), "turn_failed", "{written}: after a restart");
    }
}

#[test]
fn pty_provider_failures_have_one_outcome_for_chat_and_automation() {
    for (kind, child, capacity) in [
        (CliKind::Claude, true, false),
        (CliKind::Claude, false, true),
        (CliKind::Codex, false, false),
    ] {
        let rig = Rig::working(kind);
        let provider_error = |id: &str, message: &str| match kind {
            CliKind::Claude => json!({ "type": "assistant", "uuid": id, "isApiErrorMessage": true,
                "message": { "role": "assistant", "content": [{"type": "text", "text": message}] } }),
            CliKind::Codex => json!({ "type": "event_msg", "payload": { "type": "error", "message": message } }),
        };
        if capacity {
            rig.append(&format!("{}\n", provider_error("capacity", "at capacity")));
            assert_eq!(rig.banner(), Some(RecoveryKind::Capacity));
        }
        let message = "Provider could not finish this response";
        rig.append(&format!("{}\n", provider_error("api-error", message)));
        if child {
            rig.hook("SubagentStop", json!({ "agent_id": "worker" }));
            assert!(rig.events().iter().any(|ev| matches!(&ev.payload, Payload::SubagentCompleted { agent_id, .. } if agent_id == "worker")));
        }
        match kind {
            CliKind::Claude => rig.hook("Stop", json!({ "last_assistant_message": message })),
            CliKind::Codex => {
                let ended = json!({ "type": "event_msg", "payload": { "type": "task_complete", "turn_id": "turn-1" } });
                rig.append(&format!("{ended}\n"));
                rig.advance(PATIENCE.settle);
                rig.tick();
            }
        }
        let expected = if capacity { RecoveryKind::Capacity } else { RecoveryKind::Failed };
        assert!(rig.events().iter().all(|ev| !matches!(&ev.payload, Payload::AssistantText { text, .. } if text == message)));
        assert!(rig.events().iter().any(|ev| matches!(&ev.payload,
            Payload::TurnCompleted { status: TurnStatus::Error, final_text: Some(text), .. } if text == expected.message())));
        assert!(rig.observer.completed.lock().unwrap().is_empty());
        assert_eq!(*rig.observer.failed.lock().unwrap(), [expected.message()]);
        rig.hook("PostToolUse", json!({ "tool_name": "Bash" }));
        assert_eq!((rig.turn_open(), rig.status(), rig.banner()), (false, TabStatus::Waiting, Some(expected)));
    }
}

#[test]
fn codex_quota_rejection_survives_a_command_completion_record() {
    let rig = Rig::working(CliKind::Codex);
    rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::RateLimited {
        status: Some("rejected".into()), resets_at: None, window: None, message: None,
    }, None);
    let command = include_str!("harness/codex/fixtures/rollout.jsonl").lines()
        .find(|line| line.contains("exec-8ca17072-f1b8-478f-9b7e-0ad92dd95dd9")).unwrap();
    rig.append(&format!("{command}\n"));
    assert_eq!((rig.banner(), rig.status()), (Some(RecoveryKind::UsageLimit), TabStatus::Waiting));
    rig.append(&agent_text(CliKind::Codex, "back"));
    assert_eq!((rig.banner(), rig.status()), (None, TabStatus::InProgress));
}

#[test]
fn a_claude_subagent_stop_hook_clears_a_running_turn_error() {
    let rig = Rig::working(CliKind::Claude);
    rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::Error { message: "request failed".into(), fatal: true, detail: None }, None);
    rig.hook("SubagentStop", json!({ "agent_id": "worker", "agent_type": "Explore" }));
    assert!(rig.turn_open());
    assert_eq!((rig.banner(), rig.status()), (None, TabStatus::InProgress));
}

/// A turn that ends in an error is the reader's to look at, failed tools
/// before it or not.
fn a_turn_that_ends_in_an_error_asks_for_attention() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::working(kind);
        rig.append(&failed_command(kind, "call-1"));
        {
            let mut rt = rig.rt.lock().unwrap();
            rig.manager.apply(&mut rt, Payload::TurnCompleted { status: TurnStatus::Error, final_text: Some("the agent crashed".into()), usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }, None);
        }
        assert!(!rig.turn_open());
        assert_eq!(rig.status(), TabStatus::Waiting, "{kind:?}");
        assert_eq!(rig.recovery(), Some(RecoveryKind::Failed));
        assert_eq!(rig.banner(), Some(RecoveryKind::Failed));
        rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::ToolCallCompleted { call_id: "late".into(), result: ToolResult::default() }, None);
        assert_eq!(rig.recovery(), Some(RecoveryKind::Failed), "late output cannot reopen a failed turn");
    }
}

/// Asking still waits, and a failed command while it waits changes nothing.
fn a_pending_permission_still_waits_for_input_after_a_failed_command() {
    let rig = Rig::working(CliKind::Claude);
    rig.append(&failed_command(CliKind::Claude, "call-1"));
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::PermissionRequested { cwd: None, request_id: "r1".into(), tool_use_id: "call-2".into(), tool_name: "Bash".into(), input: json!({ "command": "rm file" }), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![] }, None);
    }
    assert_eq!(rig.status(), TabStatus::Waiting);
    assert_eq!(rig.recovery(), None);
}
// ---- #417: one permission mode, whichever side changed it

const CLAUDE_MODE_FRAMES: &str = include_str!("harness/claude/fixtures/permission_mode_hooks.jsonl");
const CODEX_PERMISSIONS: &str = include_str!("harness/codex/fixtures/permissions.jsonl");

impl Rig {
    /// A running tab the index knows, launched in `mode`.
    fn in_mode(kind: CliKind, mode: &str) -> Self {
        let rig = Self::of(kind, "");
        let harness = {
            let mut rt = rig.rt.lock().unwrap();
            let Engine::Cli(p) = &mut rt.engine else { unreachable!() };
            p.mode = mode.into();
            rt.harness.clone()
        };
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
            "title": "watched", "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": harness, "model": "m", "permissionMode": mode, "created": index::now() }]
        })).unwrap();
        index::save(&[entry]).unwrap();
        rig
    }

    /// The mode every view draws, and one asked for that is still waiting.
    fn mode(&self) -> (String, Option<String>) {
        let tab = index::get(SESSION).unwrap().tab(TAB).unwrap().clone();
        (tab.permission_mode, tab.requested_permission_mode)
    }

    /// The modes the tab's log says it moved into.
    fn mode_changes(&self) -> Vec<String> {
        self.events().into_iter().filter_map(|e| match e.payload { Payload::SettingsChanged { permission_mode, .. } => permission_mode, _ => None }).collect()
    }

    /// The mode the app's own every-tool gate goes by.
    fn launch_mode(&self) -> Option<String> {
        match &self.rt.lock().unwrap().engine {
            Engine::Cli(p) => Some(p.mode.clone()),
            _ => None,
        }
    }

    fn share(&self) {
        self.manager.sharing.lock().unwrap().sessions.insert(SESSION.into(), crate::local_sharing::Share::new("host".into(), "".into(), String::new()));
        // The restart a refused mode brings on goes as far as letting go of
        // the CLI: launching a real one is refused here.
        self.rt.lock().unwrap().stopping = true;
    }

    fn released(&self) -> bool {
        matches!(self.rt.lock().unwrap().engine, Engine::None)
    }
}

fn now_in(mode: &str) -> (String, Option<String>) {
    (mode.into(), None)
}

/// The frames a real Claude Code sent as its mode was cycled with Shift+Tab,
/// a prompt after each press: the prompt's own hook is where each is heard.
fn a_mode_cycled_in_the_claude_terminal_reaches_the_tab_with_the_next_prompt() {
    let rig = Rig::in_mode(CliKind::Claude, "manual");
    let (sent, updated) = std::sync::mpsc::channel();
    rig.manager.sink.listen("session_updated", Box::new(move |payload| {
        let session: serde_json::Value = serde_json::from_str(payload).unwrap();
        let _ = sent.send(session["tabs"][0]["permissionMode"].as_str().unwrap().to_string());
    }));
    let mut seen = Vec::new();
    for frame in CLAUDE_MODE_FRAMES.lines() {
        let frame: serde_json::Value = serde_json::from_str(frame).unwrap();
        rig.hook(frame["event"].as_str().unwrap(), frame["payload"].clone());
        seen.push(rig.mode().0);
    }
    // SessionStart names no mode; `default` is the picker's "Ask every
    // time"; SessionEnd changes nothing.
    assert_eq!(seen, ["manual", "acceptEdits", "plan", "auto", "manual", "acceptEdits", "plan", "auto", "auto"]);
    let moved = ["acceptEdits", "plan", "auto", "manual", "acceptEdits", "plan", "auto"];
    assert_eq!(rig.mode_changes(), moved);
    assert_eq!(updated.try_iter().collect::<Vec<_>>(), moved, "and every view is told each time");
    assert_eq!(rig.launch_mode().as_deref(), Some("auto"));
}

/// A tool call's frame carries the mode too, so a change mid-turn is known
/// before the tool it would judge is.
fn a_mode_changed_mid_turn_reaches_the_tab_with_the_next_tool_call() {
    let rig = Rig::in_mode(CliKind::Claude, "plan");
    rig.hook("UserPromptSubmit", json!({ "permission_mode": "plan", "prompt": "go" }));
    assert_eq!(rig.mode(), now_in("plan"));
    assert!(rig.mode_changes().is_empty(), "the mode it is in is no news");
    rig.hook("PreToolUse", json!({ "permission_mode": "acceptEdits", "tool_name": "Edit", "tool_input": {}, "tool_use_id": "t1" }));
    assert_eq!(rig.mode(), now_in("acceptEdits"));
    // A subagent's own mode is not the session's.
    rig.hook("PreToolUse", json!({ "permission_mode": "bypassPermissions", "agent_id": "a1", "tool_name": "Bash", "tool_input": {}, "tool_use_id": "t2" }));
    assert_eq!(rig.mode(), now_in("acceptEdits"));
}

fn a_mode_the_app_has_no_entry_for_is_shown_as_reported() {
    let rig = Rig::in_mode(CliKind::Claude, "auto");
    rig.hook("UserPromptSubmit", json!({ "permission_mode": "dontAsk" }));
    assert_eq!(rig.mode(), now_in("dontAsk"));
    rig.hook("UserPromptSubmit", json!({ "permission_mode": "something-newer" }));
    assert_eq!(rig.mode(), now_in("something-newer"));

    // One rig at a time: each holds the test home.
    drop(rig);
    let rig = Rig::in_mode(CliKind::Codex, "auto");
    rig.append("{\"type\":\"turn_context\",\"payload\":{\"approval_policy\":\"never\",\"sandbox_policy\":{\"type\":\"workspace-write\"}}}\n");
    assert_eq!(rig.mode(), now_in("never, workspace-write"));
    assert_eq!(rig.mode_changes(), ["never, workspace-write"]);
}

/// What a real Codex wrote as its `/permissions` menu was taken through its
/// three presets, from a tab launched in Plan.
fn a_stance_changed_in_the_codex_terminal_reaches_the_tab() {
    let rig = Rig::in_mode(CliKind::Codex, "plan");
    let mut seen = Vec::new();
    for record in CODEX_PERMISSIONS.lines() {
        rig.append(&format!("{record}\n"));
        seen.push(rig.mode().0);
    }
    assert_eq!(seen, ["plan", "auto", "auto", "auto", "auto", "bypassPermissions", "bypassPermissions", "bypassPermissions"]);
    assert_eq!(rig.mode_changes(), ["auto", "bypassPermissions"]);
}

/// "Ask every time" is the app's own gate over a stance other modes share,
/// so a report of that stance leaves the tab in it. Leaving the stance in
/// the terminal leaves the gate behind too.
fn a_codex_tab_keeps_its_own_mode_under_a_stance_that_mode_launches() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let turn = |approval: &str, sandbox: &str| format!("{{\"type\":\"turn_context\",\"payload\":{{\"approval_policy\":\"{approval}\",\"sandbox_policy\":{{\"type\":\"{sandbox}\"}}}}}}\n");
    rig.append(&turn("on-request", "workspace-write"));
    assert_eq!(rig.mode(), now_in("manual"));
    assert!(codex::asks_every_tool(&rig.launch_mode().unwrap()));
    rig.append(&turn("never", "danger-full-access"));
    assert_eq!(rig.mode(), now_in("bypassPermissions"));
    assert!(!codex::asks_every_tool(&rig.launch_mode().unwrap()), "the reader took the tab out of asking");
}

fn authenticated_codex_non_gating_hooks_acknowledge_without_overriding_native_policy() {
    for mode in ["bypassPermissions", "auto", "plan"] {
        let rig = Rig::in_mode(CliKind::Codex, mode);
        let frame = HookFrame { session:SESSION.into(),tab:TAB.into(),token:rig.token.clone(),
            event:"PreToolUse".into(),payload:json!({"tool_name":"Bash","tool_input":{"command":"fixture action"}}) };
        let reply = rig.manager.on_hook_pumping(frame.clone(), |_,_|{});
        assert_eq!(reply.output,Some(json!({})),"{mode}");
        assert!(reply.refused.is_none());
        assert_eq!(rig.launch_mode().as_deref(),Some(mode));
        let wrong = HookFrame {token:"not-this-launch".into(),..frame.clone()};
        let reply = rig.manager.on_hook_pumping(wrong,|_,_|{});
        assert!(reply.refused.is_some() && reply.output.is_none());
        rig.manager.begin_shutdown();
        let reply = rig.manager.on_hook_pumping(frame,|_,_|{});
        assert!(reply.refused.is_some() && reply.output.is_none());
    }
}

/// The CLI is only restarted between turns, so a mode chosen in the chat
/// mid-turn is not the mode the turn is being judged under, and is not shown
/// as if it were.
fn a_mode_from_the_chat_mid_turn_is_pending_until_the_restart_that_applies_it() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::in_mode(kind, "auto");
        rig.rt.lock().unwrap().turn_open = true;
        rig.manager.set_permission_mode(SESSION, TAB, "plan").unwrap();
        assert_eq!(rig.mode(), ("auto".into(), Some("plan".into())));
        assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if p.restart_when_idle));
        assert!(rig.mode_changes().is_empty());
        assert_eq!(rig.launch_mode().as_deref(), Some("auto"));

        // What the running turn reports meanwhile is still where it is.
        if kind == CliKind::Claude {
            rig.hook("PreToolUse", json!({ "permission_mode": "auto", "tool_name": "Read", "tool_input": {}, "tool_use_id": "t1" }));
            assert_eq!(rig.mode(), ("auto".into(), Some("plan".into())));
        }

        // The restart, as far as letting go of the old process.
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.turn_open = false;
            rt.stopping = true;
        }
        assert!(rig.manager.restart_for_settings(SESSION, TAB).is_err());
        assert_eq!(rig.mode(), now_in("plan"), "what the next launch is given");
        assert_eq!(rig.mode_changes(), ["plan"]);
    }
}

fn asking_for_the_mode_the_tab_is_in_takes_a_waiting_change_back() {
    let rig = Rig::in_mode(CliKind::Claude, "auto");
    rig.rt.lock().unwrap().turn_open = true;
    rig.manager.set_permission_mode(SESSION, TAB, "plan").unwrap();
    rig.manager.set_permission_mode(SESSION, TAB, "auto").unwrap();
    assert_eq!(rig.mode(), now_in("auto"));
    assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if !p.restart_when_idle), "and the restart with it");

    // Codex may have a model waiting on the same restart.
    // One rig at a time: each holds the test home.
    drop(rig);
    let rig = Rig::in_mode(CliKind::Codex, "auto");
    rig.rt.lock().unwrap().turn_open = true;
    rig.manager.set_model(SESSION, TAB, "gpt-6-astra").unwrap();
    rig.manager.set_permission_mode(SESSION, TAB, "plan").unwrap();
    rig.manager.set_permission_mode(SESSION, TAB, "auto").unwrap();
    assert!(matches!(&rig.rt.lock().unwrap().engine, Engine::Cli(p) if p.restart_when_idle));
}

fn a_mode_for_a_tab_that_is_not_running_is_current_at_once() {
    let rig = Rig::in_mode(CliKind::Claude, "auto");
    rig.rt.lock().unwrap().engine = Engine::None;
    rig.manager.set_permission_mode(SESSION, TAB, "plan").unwrap();
    assert_eq!(rig.mode(), now_in("plan"));
    assert_eq!(rig.mode_changes(), ["plan"]);
}

/// Outside a share, Bypass reached in the terminal is the mode the tab is in.
fn bypass_chosen_in_the_terminal_is_shown_when_nothing_forbids_it() {
    let rig = Rig::in_mode(CliKind::Claude, "auto");
    rig.hook("UserPromptSubmit", json!({ "permission_mode": "bypassPermissions" }));
    assert_eq!(rig.mode(), now_in("bypassPermissions"));
    assert!(!rig.released());
}

/// A shared session may be in Bypass, at the host's choice: a switch to it in
/// the terminal is taken as reported, as any other mode is, and the CLI kept.
fn a_shared_session_takes_a_switch_to_bypass_in_the_terminal_as_reported() {
    let rig = Rig::in_mode(CliKind::Claude, "plan");
    rig.share();
    rig.hook("PreToolUse", json!({ "permission_mode": "bypassPermissions", "tool_name": "Bash", "tool_input": {}, "tool_use_id": "t1" }));
    assert_eq!(rig.mode(), now_in("bypassPermissions"));
    assert!(!rig.released());

    // One rig at a time: each holds the test home.
    drop(rig);
    let rig = Rig::in_mode(CliKind::Claude, "plan");
    rig.share();
    rig.hook("UserPromptSubmit", json!({ "permission_mode": "acceptEdits" }));
    assert_eq!(rig.mode(), now_in("acceptEdits"));
    assert!(!rig.released());
}

/// The composer's prompt went into the pane and its Enter was written; the
/// CLI has not acknowledged it. What `submit_composer_prompt` arms, by the
/// rig's clock.
fn enter_written_unacknowledged(rig: &Rig, seq: u64) {
    let mut rt = rig.rt.lock().unwrap();
    if let Engine::Cli(p) = &mut rt.engine {
        p.awaiting_delivery = Some(seq);
        p.delivery_sent_at = Some(rig.now.get());
        p.accept_by = Some(rig.now.get() + tui::ACCEPT_TIMEOUT);
        p.nudge_by = Some(rig.now.get() + tui::NUDGE_AFTER);
        p.nudges_left = tui::NUDGES;
        p.entered_at = Some(rig.now.get());
    }
}

/// The same for a continuation: its echo carries a receipt, and the tab
/// sets it no deadline of its own.
fn continuation_entered_unacknowledged(rig: &Rig, seq: u64) -> std::sync::mpsc::Receiver<std::result::Result<(), String>> {
    enter_written_unacknowledged(rig, seq);
    let (receipt, heard) = std::sync::mpsc::channel();
    let mut rt = rig.rt.lock().unwrap();
    if let Engine::Cli(p) = &mut rt.engine {
        p.accept_by = None;
        p.echoed.push_back(ComposerEcho { seq, submitted: true, continuation: true, receipt: Some(receipt), ..ComposerEcho::new("continue the work".into(), 0) });
    }
    heard
}

/// The `prompt_delivery` stages in the tab's diagnostics; a send's own timings (`send_timing`, #727) are beside them.
fn delivery_stages(rig: &Rig) -> Vec<String> {
    let path = rig.rt.lock().unwrap().diagnostics_path();
    std::fs::read_to_string(path).unwrap_or_default().lines().filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|v| v["type"] == "prompt_delivery").filter_map(|v| v["stage"].as_str().map(String::from)).collect()
}

#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn an_enter_the_cli_let_go_by_is_written_again_before_the_reader_is_told() {
    let rig = Rig::reading();
    enter_written_unacknowledged(&rig, 7);
    rig.tick();
    assert!(delivery_stages(&rig).is_empty(), "not at once: the CLI gets its moment");
    rig.advance(tui::NUDGE_AFTER);
    rig.tick();
    assert_eq!(delivery_stages(&rig), ["nudged"]);
    assert_eq!(rig.recovery(), None, "a nudge is not a warning");
    rig.pane_has_read(1);
    rig.advance(Duration::from_secs(1));
    rig.tick();
    assert_eq!(delivery_stages(&rig), ["nudged"], "not again until it has had as long again");
    // A CLI that only just started can let the second go by too (#662).
    rig.advance(tui::NUDGE_AFTER);
    rig.tick();
    assert_eq!(delivery_stages(&rig), ["nudged", "nudged"]);
    rig.pane_has_read(2);
    rig.advance(tui::NUDGE_AFTER);
    rig.tick();
    assert_eq!(delivery_stages(&rig), ["nudged", "nudged"], "twice only");
    // Still nothing: now the reader is told, as before.
    rig.advance(tui::ACCEPT_TIMEOUT);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::DeliveryUnconfirmed));
    assert_eq!(delivery_stages(&rig), ["nudged", "nudged", "unconfirmed"]);
}

/// The handoff whose Enter was lost: nothing ever wrote it again, because a
/// continuation was kept out of the nudge along with the banner (#662). It
/// is nudged like any prompt, and the dialog that sent it hears each one;
/// the tab still raises no warning of its own, the dialog being the one to
/// say what became of it.
#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn a_continuation_left_in_the_input_is_nudged_without_raising_the_banner() {
    let rig = Rig::reading();
    let heard = rig.hear_deliveries();
    let receipt = continuation_entered_unacknowledged(&rig, 4);
    rig.advance(tui::NUDGE_AFTER);
    rig.tick();
    rig.pane_has_read(1);
    rig.advance(tui::NUDGE_AFTER);
    rig.tick();
    assert_eq!(delivery_stages(&rig), ["nudged", "nudged"]);
    assert_eq!(*heard.lock().unwrap(), ["4:nudged", "4:nudged"]);
    rig.advance(tui::ACCEPT_TIMEOUT);
    rig.tick();
    assert_eq!(rig.recovery(), None);
    assert_eq!(delivery_stages(&rig), ["nudged", "nudged"], "no deadline of the tab's own");
    // The CLI takes it at last: its record is the dialog's word, whether or
    // not anyone is still waiting on the receipt.
    drop(receipt);
    rig.append(&format!("{}\n", serde_json::json!({
        "parentUuid": null, "isSidechain": false, "type": "user", "uuid": "u-handoff", "userType": "external",
        "cwd": "/w", "sessionId": "s", "message": { "role": "user", "content": "continue the work" },
    })));
    assert_eq!(*heard.lock().unwrap(), ["4:nudged", "4:nudged", "4:delivered"]);
    assert!(delivery_stages(&rig).ends_with(&["accepted".to_string()]));
}

/// A CLI that has not read what it was given is not taking input at all. An
/// Enter written after it says nothing new, and once its input queue is full
/// the write never returns, holding the tab (#661). The nudge stands back
/// and says why.
#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn no_enter_is_written_into_a_cli_that_has_not_read_its_input() {
    let rig = Rig::running("sleep 600");
    let heard = rig.hear_deliveries();
    let _receipt = continuation_entered_unacknowledged(&rig, 5);
    // The handoff's Enter, still in the queue: the CLI has stopped reading.
    rig.manager.terminals.write(&rig.pane, tui::SUBMIT).unwrap();
    // Linux can finish the master write before its line discipline exposes
    // the byte on the slave. Observe the queued input before nudging it.
    let deadline = Instant::now() + Duration::from_secs(60);
    let unread = loop {
        let unread = rig.manager.terminals.unread_input(&rig.pane);
        if unread.is_some_and(|n| n > 0) { break unread; }
        assert!(Instant::now() < deadline, "the platform never reported unread input: {unread:?}");
        std::thread::sleep(MOMENT);
    };
    for _ in 0..tui::NUDGES {
        rig.advance(tui::NUDGE_AFTER);
        rig.tick();
    }
    assert_eq!(delivery_stages(&rig), ["stalled", "stalled"]);
    assert_eq!(*heard.lock().unwrap(), ["5:stalled", "5:stalled"]);
    assert_eq!(rig.manager.terminals.unread_input(&rig.pane), unread, "nothing was added to it");
}

/// The reader's own Enter, from the dialog: held to what a nudge is held to,
/// and only for the prompt still awaited.
#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn the_readers_enter_goes_only_where_a_nudge_would() {
    let rig = Rig::reading();
    let _receipt = continuation_entered_unacknowledged(&rig, 6);
    assert!(!rig.manager.submit_waiting(SESSION, TAB, 5).unwrap(), "not the prompt awaited");
    assert!(rig.manager.submit_waiting(SESSION, TAB, 6).unwrap());
    assert_eq!(delivery_stages(&rig), ["nudged"]);
    rig.pane_has_read(1);
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::PermissionRequested {
            cwd: None,
            request_id: "r1".into(), tool_use_id: "call-9".into(), tool_name: "Bash".into(),
            input: json!({ "command": "rm -rf build" }), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
        }, None);
    }
    let asking = rig.manager.submit_waiting(SESSION, TAB, 6).unwrap_err().to_string();
    assert!(asking.contains("asking something"), "{asking}");
    assert_eq!(delivery_stages(&rig), ["nudged"]);
}

fn no_enter_is_written_while_the_cli_is_asking_something_an_enter_would_answer() {
    let rig = Rig::with_live_pane();
    enter_written_unacknowledged(&rig, 8);
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::PermissionRequested {
            cwd: None,
            request_id: "r1".into(), tool_use_id: "call-9".into(), tool_name: "Bash".into(),
            input: json!({ "command": "rm -rf build" }), title: None, description: None, reason: None, agent_id: None, agent_type: None, options: vec![],
        }, None);
        assert!(!rt.pending.is_empty());
    }
    rig.advance(tui::NUDGE_AFTER);
    rig.tick();
    assert!(delivery_stages(&rig).is_empty(), "an Enter here would answer the question");
}

fn send_now_keeps_pending_identities_and_echo_order_after_interrupt() {
    let rig = Rig::with_live_pane();
    rig.start_turn();
    {
        let mut rt = rig.rt.lock().unwrap();
        if let Engine::Cli(p) = &mut rt.engine {
            for (seq, text) in [(41, "first held"), (42, "second held")] {
                p.held.push(seq);
                let mut echo = ComposerEcho::new(text.into(), 0);
                echo.queued = true;
                echo.seq = seq;
                p.echoed.push_back(echo);
            }
        }
    }
    assert!(rig.manager.send_queued_now(SESSION, TAB, 7).is_ok(), "a stale action is a harmless no-op");
    rig.manager.send_queued_now(SESSION, TAB, 42).unwrap();
    // The Escape went in; the CLI ends the turn as interrupted.
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::TurnCompleted { status: TurnStatus::Aborted, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }, None);
    }
    let rt = rig.rt.lock().unwrap();
    assert!(!rt.turn_open, "an interrupt acknowledgement does not prove delivery");
    assert_eq!(rt.status, TabStatus::Idle);
    let Engine::Cli(p) = &rt.engine else { panic!("a CLI tab") };
    assert_eq!(p.awaiting_delivery, None);
    assert_eq!(p.held, vec![41, 42]);
    assert_eq!(p.echoed.iter().map(|echo| (echo.seq, echo.queued)).collect::<Vec<_>>(), vec![(41, true), (42, true)]);
    assert_eq!(p.resend_after_abort, Some(42), "still pending work until provider acceptance");
}

fn message_timestamps_preserve_source_and_first_stream_chunk_on_disk() {
    let rig = Rig::new();
    let mut rt = rig.rt.lock().unwrap();
    let block = BlockRef { message_id: "synthetic-message".into(), index: 0 };
    let first = rig.manager.publish(&mut rt, Payload::Delta(Delta::TextDelta { block: block.clone(), text: "Hello".into() }), None);
    rt.source_timestamp = Some("2026-10-22T23:59:00Z".into());
    let next = rig.manager.publish(&mut rt, Payload::Delta(Delta::TextDelta { block: block.clone(), text: " world".into() }), None);
    let committed = rig.manager.publish(&mut rt, Payload::AssistantText { block: Some(block), text: "Hello world".into() }, None);
    assert_eq!(first.ts, next.ts);
    assert_eq!(first.ts, committed.ts);
    assert_eq!(first.message_ts.as_deref(), Some(first.ts.as_str()));
    assert_eq!(first.message_ts, next.message_ts);
    assert_eq!(first.message_ts, committed.message_ts);
    let source = rig.manager.publish(&mut rt, Payload::AssistantText { block: None, text: "Source record".into() }, None);
    assert_eq!(source.ts, "2026-10-22T23:59:00Z");
    rt.source_timestamp = Some(String::new());
    let unknown = rig.manager.publish(&mut rt, Payload::AssistantText { block: None, text: "Undated history".into() }, None);
    assert!(unknown.ts.is_empty());
    assert!(unknown.message_ts.is_none());
    let saved: Vec<AgentEvent> = store::read_lines(&rt.log_path).unwrap();
    assert_eq!(saved, vec![committed, source, unknown]);
}

fn transcript_message_timestamps_survive_tailing() {
    let rig = Rig::new();
    rig.append(
        r#"{"type":"assistant","timestamp":"2026-10-22T23:59:00Z","message":{"role":"assistant","content":[{"type":"text","text":"Synthetic dated message"}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Synthetic undated message"}]}}
"#,
    );
    rig.manager.pump(&rig.rt, &rig.tail);
    let messages: Vec<_> = rig.events().into_iter().filter(|ev| matches!(ev.payload, Payload::AssistantText { .. })).collect();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].ts, "2026-10-22T23:59:00Z");
    assert_eq!(messages[1].ts, "");
    assert_eq!(messages[0].message_ts.as_deref(), Some("2026-10-22T23:59:00Z"));
    assert!(messages[1].message_ts.is_none());
}

// #644 source-derived admission controls. Rig::new has no provider/pane process.
fn compaction_rig_scope(rig: &Rig) -> CompactionScope {
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "compaction", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "providerSessionId": "thread", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
    CompactionScope { session_id: SESSION.into(), tab_id: TAB.into(), conversation_id: None,
        provider: "claude".into(), thread_id: "thread".into(), subagent_id: None }
}

fn compaction_admission_fences_replacement_and_reconciles_lost_owner() {
    let rig = Rig::new();
    let scope = compaction_rig_scope(&rig);
    let token = rig.manager.bind_compaction(scope.clone(), rig.tail.clone(), 0).unwrap();
    let generation = rig.rt.lock().unwrap().seq;
    let start = || CompactionObservation::ItemStarted { generation, turn_id: "turn".into(), item_id: "item".into() };
    assert!(rig.manager.publish_compaction(&token, start(), false).is_err());
    assert!(rig.manager.publish_compaction(&token, start(), true).unwrap().payload.is_persisted());
    let _replacement = rig.manager.bind_compaction(scope, rig.tail.clone(), 0).unwrap();
    assert!(rig.manager.publish_compaction(&token, start(), true).is_err());
    let mut rt = rig.rt.lock().unwrap();
    if let Engine::Cli(cli) = &mut rt.engine { cli.generation += 1; }
    let mut history = store::read_lines(&rt.log_path).unwrap();
    rig.manager.reconcile_compactions(&mut rt, &mut history).unwrap();
    assert!(matches!(history.last().unwrap().payload, Payload::ContextCompactionLifecycle {
        evidence: CompactionEvidence { observation: CompactionObservation::ContinuityLost { reason: CompactionLoss::Restarted, .. }, .. }, persisted: true, ..
    }));
    let seq = rt.seq;
    rig.manager.reconcile_compactions(&mut rt, &mut history).unwrap();
    assert_eq!(rt.seq, seq, "replay must not append duplicate loss");
}

/// A log that is cut short, or cannot be written for a while, costs no entry about the agent's turns and condensing,
/// and stops nothing: an agent is not to be ended for it, nor refused when it is started again.
fn compaction_goes_on_over_a_log_that_is_cut_short_or_cannot_be_written() {
    let rig = Rig::new();
    let scope = compaction_rig_scope(&rig);
    let token = rig.manager.bind_compaction(scope.clone(), rig.tail.clone(), 0).unwrap();
    let (log, generation) = { let rt = rig.rt.lock().unwrap(); (rt.log_path.clone(), rt.seq) };
    let completion = |item: &str| CompactionObservation::ItemCompleted { generation, turn_id: "turn".into(), item_id: item.into() };
    let completed = |log: &std::path::Path| store::read_lines::<AgentEvent>(log).unwrap().into_iter().filter_map(|event| match event.payload {
        Payload::ContextCompactionLifecycle { evidence: CompactionEvidence { observation: CompactionObservation::ItemCompleted { item_id, .. }, .. }, .. } => Some(item_id),
        _ => None,
    }).collect::<Vec<_>>();

    // The power went in the middle of a character.
    use std::io::Write;
    std::fs::OpenOptions::new().append(true).open(&log).unwrap().write_all(b"{\"text\":\"\xc3").unwrap();
    rig.manager.publish_compaction(&token, completion("after a cut"), false).unwrap();
    assert_eq!(completed(&log), ["after a cut"]);

    let aside = log.with_extension("aside");
    std::fs::rename(&log, &aside).unwrap();
    std::fs::create_dir(&log).unwrap();
    rig.manager.publish_compaction(&token, completion("on a full disk"), false).unwrap();
    std::fs::remove_dir(&log).unwrap();
    std::fs::rename(&aside, &log).unwrap();
    assert_eq!(completed(&log), ["after a cut", "on a full disk"]);
    // An agent that starts again meanwhile reads it all, and is not refused.
    rig.manager.bind_compaction(scope, rig.tail.clone(), 0).unwrap();
    store::unsaved::save_log(&log).unwrap();
    assert_eq!(completed(&log), ["after a cut", "on a full disk"], "once each");
}

fn compaction_reconciliation_preserves_old_provider_after_conversation_switch() {
    let rig = Rig::new();
    let scope = compaction_rig_scope(&rig);
    // Use the real load_events path as well as the rig's publication API.
    let path = store::log_path(SESSION, TAB).unwrap();
    rig.rt.lock().unwrap().log_path = path.clone();
    let token = rig.manager.bind_compaction(scope.clone(), rig.tail.clone(), 0).unwrap();
    let start = || CompactionObservation::ItemStarted {
        generation: token.generation(), turn_id: "turn".into(), item_id: "item".into(),
    };
    assert!(rig.manager.publish_compaction(&token, start(), true).unwrap().payload.is_persisted());
    index::update_tab(SESSION, TAB, |tab| {
        tab.harness = "codex".into();
        tab.provider_session_id = Some("thread-B".into());
        tab.follow.conversation = Some("B".into());
        Ok(())
    }).unwrap();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.harness = "codex".into();
        if let Engine::Cli(cli) = &mut rt.engine {
            cli.harness = CliKind::Codex;
            cli.generation += 1;
        }
        rig.manager.publish(&mut rt, Payload::Conversation { id: Some("B".into()), harness: "codex".into(), resumed: false }, None);
    }
    // Provider preservation for historical loss must not admit old positive work.
    assert!(rig.manager.publish_compaction(&token, start(), true).is_err());
    let returned = rig.manager.load_events(SESSION, TAB).unwrap();
    let loss = returned.last().unwrap();
    assert_eq!((&*loss.session_id, &*loss.tab_id, &*loss.harness), (SESSION, TAB, "claude"));
    assert!(matches!(&loss.payload, Payload::ContextCompactionLifecycle {
        evidence: CompactionEvidence { scope: retained, observation: CompactionObservation::ContinuityLost { generation, reason: CompactionLoss::Restarted } },
        persisted: true, ..
    } if retained == &scope && *generation == token.generation()));
    let saved: Vec<AgentEvent> = store::read_lines(&path).unwrap();
    assert_eq!(saved, returned);
    let seq = rig.rt.lock().unwrap().seq;
    assert_eq!(rig.manager.load_events(SESSION, TAB).unwrap(), returned);
    assert_eq!(rig.rt.lock().unwrap().seq, seq, "repeat read must retain the saved loss without another append");
    assert_eq!(store::read_lines::<AgentEvent>(&path).unwrap(), saved);

    // Shared source-derived wire shape consumed by the real frontend filter/fold.
    // Only nondeterministic event ids and timestamps are normalized, never
    // provider/scope/sequence/payload. This is not a captured provider fixture.
    let mut normalized = returned;
    for event in &mut normalized {
        event.id = format!("fixture-{}", event.seq);
        event.ts.clear();
    }
    let expected: serde_json::Value = serde_json::from_str(include_str!("../../src/lib/fixtures/compaction-provider-switch.json")).unwrap();
    assert_eq!(serde_json::to_value(normalized).unwrap(), expected);
}

/// What `terminalx wait` reads of a tab (#668). A request raised by the CLI's
/// hook is one `permissions list` shows. The CLI asking in its own screen, and
/// an error the agent stopped on, leave the tab waiting too, with nothing in
/// that list: the first with no error to name, the second with one.
fn wait_tells_a_permission_ask_from_an_agent_that_stopped_on_an_error() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let manager = rig.manager.clone();
    let frame = HookFrame {
        session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PermissionRequest".into(),
        payload: json!({"cwd": "/workspace/app", "tool_name": "Bash", "tool_input": {"cmd": "rm -rf build"}}),
    };
    let worker = std::thread::spawn(move || manager.on_hook(frame));
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(Instant::now() < deadline, "the hook must publish a permission request");
        std::thread::sleep(MOMENT);
    };
    let asked = rig.manager.wait_view(SESSION, TAB);
    assert_eq!((asked.status, asked.asks, asked.recovery), (TabStatus::Waiting, true, None));
    assert_eq!(rig.manager.pending_permissions().iter().map(|p| p.request_id.as_str()).collect::<Vec<_>>(), [request.as_str()]);
    // Answered as `permissions allow` answers it.
    rig.manager.respond_permission(SESSION, TAB, &request, "allow").unwrap();
    worker.join().unwrap();
    assert!(!rig.manager.wait_view(SESSION, TAB).asks);

    // The CLI asks in its own screen: the tab waits, on nothing this app holds.
    rig.hook("Notification", json!({"notification_type": "permission_prompt", "message": "Codex needs your permission"}));
    let terminal = rig.manager.wait_view(SESSION, TAB);
    assert_eq!((terminal.status, terminal.asks, terminal.recovery), (TabStatus::Waiting, false, None));

    // The agent stops on an error: the tab waits, with nothing to answer.
    rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::Error { message: "unexpected failure".into(), fatal: true, detail: None }, None);
    let failed = rig.manager.wait_view(SESSION, TAB);
    assert_eq!((failed.status, failed.asks, failed.recovery), (TabStatus::Waiting, false, Some(RecoveryKind::Failed)));
    assert!(rig.manager.pending_permissions().is_empty());
}

/// #765 review: what a handover reads, every tab held, of the cards hooks
/// wait on. A card is one from when its hook asks until it is answered, which
/// happens under the tab's lock: answered, it is none a hook waits on, though
/// that hook's thread may not have woken yet, so a handover does not take it.
// A runtime hands its panes over only on Unix.
#[cfg(unix)]
#[test]
fn a_handover_reads_which_cards_hooks_still_wait_on() {
    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let awaited = || rig.manager.hold_tabs(Duration::from_secs(5), |held| held.awaited).unwrap();
    assert!(awaited().is_empty(), "nothing asked yet");
    let manager = rig.manager.clone();
    let frame = HookFrame {
        session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PermissionRequest".into(),
        payload: json!({"cwd": "/workspace/app", "tool_name": "Bash", "tool_input": {"cmd": "cargo publish"}}),
    };
    let worker = std::thread::spawn(move || manager.on_hook(frame));
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(Instant::now() < deadline, "the hook must publish a permission request");
        std::thread::sleep(MOMENT);
    };
    assert_eq!(awaited(), std::collections::HashSet::from([request.clone()]), "its hook waits on the card");
    rig.manager.respond_permission(SESSION, TAB, &request, "allow").unwrap();
    assert!(awaited().is_empty(), "answered, whether or not its hook has woken to say so");
    let reply = worker.join().unwrap();
    assert_eq!(reply.output, Some(codex::pty::permission_decision(true)), "the answer reaches the agent");
}

// A runtime hands its panes over only on Unix.
#[cfg(unix)]
#[test]
fn handover_keeps_handled_background_reports_from_becoming_pending_again() {
    use std::io::Write;
    let rig = Rig::with_live_pane();
    rig.rt.lock().unwrap().background = Some(Arc::new(Mutex::new(claude::background::Watch::new(rig.tail.clone()))));
    let now = index::now();
    let records = [
        json!({ "type": "assistant", "timestamp": now, "message": { "content": [{ "type": "tool_use", "id": "ci", "name": "Bash", "input": { "run_in_background": true } }] } }),
        json!({ "type": "user", "timestamp": now, "message": { "content": [{ "type": "tool_result", "tool_use_id": "ci" }] }, "toolUseResult": { "backgroundTaskId": "bci" } }),
        json!({ "type": "user", "timestamp": now, "turnOrigin": "task_notification", "message": { "content": "<task-notification><task-id>bci</task-id><tool-use-id>ci</tool-use-id><status>completed</status></task-notification>" } }),
    ];
    let mut file = std::fs::OpenOptions::new().append(true).open(&rig.transcript).unwrap();
    for record in records { writeln!(file, "{record}").unwrap(); }
    let watch = rig.rt.lock().unwrap().background.clone().unwrap();
    let start = chrono::Utc::now() + chrono::TimeDelta::seconds(1);
    watch.lock().unwrap().automation_turn_completed(Some(start), start + chrono::TimeDelta::seconds(1), Some("Handled"));
    assert!(watch.lock().unwrap().automation_outstanding(chrono::Utc::now()).is_none());

    let record = rig.manager.hold_tabs(Duration::from_secs(5), |mut held| held.tabs.remove(0)).unwrap();
    let record = serde_json::from_slice(&serde_json::to_vec(&record).unwrap()).unwrap();
    rig.manager.adopt_tab(record).unwrap();
    let adopted = rig.rt.lock().unwrap().background.clone().unwrap();
    assert!(adopted.lock().unwrap().automation_outstanding(chrono::Utc::now()).is_none());
    rig.manager.terminals.kill_all();
}

// A runtime hands its panes over only on Unix.
#[cfg(unix)]
#[test]
fn handover_keeps_its_deadline_when_background_work_is_being_read() {
    let rig = Rig::with_live_pane();
    let watch = Arc::new(Mutex::new(claude::background::Watch::new(rig.tail.clone())));
    rig.rt.lock().unwrap().background = Some(watch.clone());
    let reading = watch.lock().unwrap();
    assert!(rig.manager.hold_tabs(Duration::from_secs(1), |_| ()).is_err());
    drop(reading);
    assert!(rig.manager.hold_tabs(Duration::from_secs(1), |_| ()).is_ok());
    rig.manager.terminals.kill_all();
}

// A runtime hands its panes over only on Unix.
#[cfg(unix)]
#[test]
fn handover_keeps_a_completion_callback_from_being_lost() {
    let rig = Rig::with_live_pane();
    rig.rt.lock().unwrap().automation_completions_in_flight = 1;
    let completion = AutomationCompletionGuard(rig.rt.clone());
    assert!(rig.manager.hold_tabs(Duration::from_secs(1), |_| ()).is_err());
    drop(completion);
    assert!(rig.manager.hold_tabs(Duration::from_secs(1), |_| ()).is_ok());
    rig.manager.terminals.kill_all();
}

/// What an issue pipeline stopped on its author's answer hears (#725): a
/// prompt the reader typed into the CLI's own terminal, and a permission the
/// reader answered. A turn the CLI starts itself, and an event it has only
/// been offered, are nobody's answer.
fn the_observer_hears_the_readers_prompts_and_answers_and_not_the_clis_own_turns() {
    let rig = Rig::new();
    let heard = || rig.observer.answered.lock().unwrap().clone();
    let tab = (SESSION.to_string(), TAB.to_string());
    rig.hook("UserPromptSubmit", json!({ "prompt": "Use the billing_plans table.", "source": "user" }));
    assert_eq!(heard(), std::slice::from_ref(&tab));
    rig.hook("Stop", json!({ "last_assistant_message": "Done." }));
    // Before Claude Code named its source, every prompt was the reader's.
    rig.hook("UserPromptSubmit", json!({ "prompt": "And the owner column." }));
    rig.hook("Stop", json!({}));
    assert_eq!(heard(), [tab.clone(), tab.clone()]);
    for source in ["loop_wakeup", "schedule_wakeup", "system", "poll_event"] {
        rig.hook("UserPromptSubmit", json!({ "prompt": "<task-notification>", "source": source }));
        assert_eq!(heard().len(), 2, "{source}");
    }
    drop(rig);

    let rig = Rig::in_mode(CliKind::Codex, "manual");
    let manager = rig.manager.clone();
    let frame = HookFrame {
        session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PermissionRequest".into(),
        payload: json!({"cwd": "/workspace/app", "tool_name": "Bash", "tool_input": {"cmd": "git commit -am notes"}}),
    };
    let worker = std::thread::spawn(move || manager.on_hook(frame));
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(Instant::now() < deadline, "the hook must publish a permission request");
        std::thread::sleep(MOMENT);
    };
    assert!(rig.observer.answered.lock().unwrap().is_empty(), "being asked is not being answered");
    rig.manager.respond_permission(SESSION, TAB, &request, "allow").unwrap();
    worker.join().unwrap();
    assert_eq!(*rig.observer.answered.lock().unwrap(), [(SESSION.to_string(), TAB.to_string())]);
    // A request no longer open is refused, and answers nothing.
    assert!(rig.manager.respond_permission(SESSION, TAB, &request, "allow").is_err());
    assert_eq!(rig.observer.answered.lock().unwrap().len(), 1);
}

/// A real PTY exits, but a per-launch inspection failure leaves its ownership
/// unresolved. Exercise the actual destructive caller, not a model of it.
fn deleting_session_preserves_history_when_detached_ownership_is_unconfirmed() {
    let mut rig = Rig::new();
    rig.pane = SessionManager::pane_id(TAB);
    if let Engine::Cli(cli) = &mut rig.rt.lock().unwrap().engine { cli.pane_id = rig.pane.clone(); }
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "stop retention", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
    rig.start_turn();
    let before = index::get(SESSION).unwrap();
    rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, pty::PaneSpec {
        cwd: rig._dir.path().to_str().unwrap(), cols: 80, rows: 24,
        command: Some("sh -c 'read line'"), env: &[],
    }).unwrap();
    let pid = rig.manager.terminals.pid(&rig.pane).unwrap();
    rig.rt.lock().unwrap().child_pid = Some(pid);
    let failure = rig.manager.terminals.inspection_failure_for_test(&rig.pane);
    failure.store(true, std::sync::atomic::Ordering::SeqCst);
    rig.manager.terminals.write(&rig.pane, b"exit\n").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while crate::harness::host::group_or_process_alive(pid) {
        assert!(Instant::now() < deadline, "fixture leader did not exit");
        std::thread::sleep(Duration::from_millis(10));
    }
    let result = rig.manager.delete_session(SESSION);
    let retained = index::get(SESSION);
    // Clear only the test injection even on the old failing control.
    failure.store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(result.is_err(), "unconfirmed stop was acknowledged: {result:?}; index retained: {}", retained.is_ok());
    assert_eq!(retained.unwrap().id, before.id);
    assert!(rig.transcript.is_file(), "failed deletion removed provider transcript");
    assert!(rig.rt.lock().unwrap().stopping, "failed stop must keep launch admission closed");
    rig.manager.delete_session(SESSION).unwrap();
    assert!(index::get(SESSION).is_err(), "confirmed retry should complete deletion");
}

fn stop_retry_keeps_its_detached_launch_and_does_not_stop_a_replacement() {
    let rig = Rig::with_live_pane();
    let failure = rig.manager.terminals.inspection_failure_for_test(&rig.pane);
    failure.store(true, std::sync::atomic::Ordering::SeqCst);
    rig.manager.terminals.write(&rig.pane, b"exit\n").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while rig.manager.terminals.is_running(&rig.pane) {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let first = rig.manager.stop(SESSION, TAB);
    assert!(first.as_ref().is_err_and(|error| error.to_string().contains("PTY process exit could not be confirmed")), "{first:?}");
    assert!(!rig.manager.terminals.is_live(&rig.pane));
    // A replacement that waits for a line, in the pane's own shell: PowerShell on Windows, unless
    // `SHELL` names a POSIX shell (as Git Bash sets it), which has no `Read-Host`.
    let posix = cfg!(unix) || std::path::Path::new(&pty::shell()).file_stem()
        .is_some_and(|stem| matches!(stem.to_str(), Some("bash" | "sh" | "zsh")));
    rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, pty::PaneSpec {
        cwd: rig._dir.path().to_str().unwrap(), cols: 80, rows: 24,
        command: Some(if posix { "sh -c 'read line'" } else { "Read-Host" }), env: &[],
    }).unwrap();
    let replacement = rig.manager.terminals.pid(&rig.pane).unwrap();
    let retry = rig.manager.stop(SESSION, TAB);
    assert!(retry.is_err(), "retry lost the detached ownership: {retry:?}");
    assert!(crate::harness::host::is_alive(replacement), "retry targeted the replacement pane");
    failure.store(false, std::sync::atomic::Ordering::SeqCst);
    rig.manager.stop(SESSION, TAB).unwrap();
    assert!(crate::harness::host::is_alive(replacement));
    assert!(!rig.rt.lock().unwrap().stopping);
}

fn relocation_refuses_unconfirmed_agent_exit_and_retains_workspace_metadata() {
    let rig = Rig::with_live_pane();
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "worktreeName": "retained-worktree", "title": "retained", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "created": index::now() }]
    })).unwrap();
    index::save(std::slice::from_ref(&entry)).unwrap();
    let failure = rig.manager.terminals.inspection_failure_for_test(&rig.pane);
    failure.store(true, std::sync::atomic::Ordering::SeqCst);
    rig.manager.terminals.write(&rig.pane, b"exit\n").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while rig.manager.terminals.is_running(&rig.pane) {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let result = crate::local_runtime::workspaces::execute(&rig.manager, rig.manager.sink.as_ref(), "relocate", json!({"sessionId":SESSION}));
    assert!(result.is_err(), "relocation acknowledged unresolved ownership: {result:?}");
    let retained = index::get(SESSION).unwrap();
    assert_eq!(retained.worktree_name, entry.worktree_name);
    assert_eq!(retained.cwd, entry.cwd);
    assert!(rig.transcript.is_file());
    failure.store(false, std::sync::atomic::Ordering::SeqCst);
    crate::local_runtime::workspaces::execute(&rig.manager, rig.manager.sink.as_ref(), "relocate", json!({"sessionId":SESSION})).unwrap();
    assert!(index::get(SESSION).unwrap().worktree_name.is_none());
}

/// An earlier launch whose exit cannot be confirmed refuses only the start
/// that found it (#467 review): the tab is not left stopping, and Stop still
/// finds the launch by its pane and ends it.
fn startup_refuses_only_itself_while_detached_ownership_is_unconfirmed() {
    let rig = Rig::with_live_pane();
    let failure = rig.manager.terminals.inspection_failure_for_test(&rig.pane);
    failure.store(true, std::sync::atomic::Ordering::SeqCst);
    rig.manager.terminals.write(&rig.pane, b"exit\n").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while rig.manager.terminals.is_running(&rig.pane) {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let detached = rig.manager.terminals.begin_stop_all(std::slice::from_ref(&rig.pane));
    assert!(!rig.manager.terminals.is_live(&rig.pane));
    {
        let mut rt = rig.rt.lock().unwrap();
        let refused = rig.manager.require_prior_cli_exit(&mut rt, &rig.pane);
        assert!(refused.as_ref().is_err_and(|error| error.to_string().contains("has not exited yet")), "{refused:?}");
        assert!(!rt.stopping, "the tab is not left stopping");
    }
    assert!(!rig.manager.terminals.detached_stops(&rig.pane).is_empty(), "the launch is still owned, for Stop to end");
    assert!(!detached.is_empty());
    failure.store(false, std::sync::atomic::Ordering::SeqCst);
    rig.manager.stop(SESSION, TAB).unwrap();
    let mut rt = rig.rt.lock().unwrap();
    assert!(!rt.stopping);
    rig.manager.require_prior_cli_exit(&mut rt, &rig.pane).unwrap();
}

/// #467 review: the CLI exits into a #437 shell, whose respawn lets go of
/// the old process with a terminate that waits up to two seconds for it.
/// A prompt in that window waits for it and starts the CLI, and the tab is
/// never left refusing later prompts. One that cannot confirm the old
/// process's exit refuses just itself.
#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn a_prompt_while_the_exited_cli_is_still_going_neither_locks_the_tab_nor_targets_the_shell() {
    for confirmable in [true, false] {
        let mut rig = Rig::new();
        rig.pane = SessionManager::pane_id(TAB);
        let program = rig._dir.path().join("claude-fixture");
        let ran = rig._dir.path().join("claude-fixture.ran");
        std::fs::write(&program, "#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$0.ran\"\nIFS= read -r line\n").unwrap();
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let _program = claude::pty::claude_program_for_tests(program);
        restartable(&rig);
        let spec = |command| pty::PaneSpec { cwd: rig._dir.path().to_str().unwrap(), cols: 80, rows: 24, command, env: &[] };
        // The CLI, as Claude Code's TUI does, ignores SIGTERM.
        rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, spec(Some("sh -c 'trap \"\" TERM; echo ignoring-term; while :; do sleep 0.1; done'"))).unwrap();
        let old = rig.manager.terminals.pid(&rig.pane).unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        while !String::from_utf8_lossy(&rig.manager.terminals.read_output(&rig.pane).unwrap_or_default()).contains("ignoring-term") {
            assert!(Instant::now() < deadline, "the stand-in CLI never started");
            std::thread::sleep(MOMENT);
        }
        let failure = rig.manager.terminals.inspection_failure_for_test(&rig.pane);
        // It exits into a shell in the same terminal (#437).
        { let mut rt = rig.rt.lock().unwrap(); rig.manager.release_cli(&mut rt); }
        rig.manager.terminals.respawn(rig.manager.sink.clone(), &rig.pane, spec(None)).unwrap();
        assert!(crate::harness::host::is_alive(old), "the old process is still going");
        if !confirmable { failure.store(true, std::sync::atomic::Ordering::SeqCst); }
        let first = rig.manager.ensure_started(SESSION, TAB);
        assert!(!rig.rt.lock().unwrap().stopping, "the tab is not left stopping");
        if confirmable {
            first.unwrap();
        } else {
            assert!(first.is_err(), "the prompt that could not confirm the old process is refused");
            let errors: Vec<_> = rig.events().into_iter().filter(|event| matches!(event.payload, Payload::Error { .. })).map(|event| serde_json::to_string(&event.payload).unwrap()).collect();
            assert!(errors.iter().any(|error| error.contains("has not exited yet")), "the chat says why: {errors:?}");
            failure.store(false, std::sync::atomic::Ordering::SeqCst);
            rig.manager.ensure_started(SESSION, TAB).expect("a later prompt starts once the old process can be confirmed gone");
        }
        assert!(!crate::harness::host::is_alive(old), "the old process was ended before the CLI started");
        let deadline = Instant::now() + Duration::from_secs(30);
        while !ran.exists() {
            assert!(Instant::now() < deadline, "the CLI never started");
            std::thread::sleep(MOMENT);
        }
        rig.manager.ensure_started(SESSION, TAB).expect("a later prompt works");
        rig.manager.stop(SESSION, TAB).unwrap();
    }
}

/// A settings restart admits the tab's settings from the index first.
fn restartable(rig: &Rig) {
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "restart", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "permissionMode": "default", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
}

fn restart_stop_retains_unconfirmed_launch_during_wait_and_after_failed_completion() {
    for complete_failure in [false, true] {
        let rig = Rig::with_live_pane();
        restartable(&rig);
        let failure = rig.manager.terminals.inspection_failure_for_test(&rig.pane);
        failure.store(true, std::sync::atomic::Ordering::SeqCst);
        rig.manager.terminals.write(&rig.pane, b"exit\n").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while rig.manager.terminals.is_running(&rig.pane) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        let work = rig.manager.begin_restart_launch(&rig.rt, &rig.tail).unwrap().unwrap();
        assert!(!rig.manager.terminals.is_live(&rig.pane));
        if complete_failure {
            let result = rig.manager.claim_restart_completion(&rig.rt, &work, false);
            assert!(result.as_ref().is_err_and(|error| error.to_string().contains("exit could not be confirmed")));
        }
        let stop = rig.manager.stop(SESSION, TAB);
        assert!(stop.as_ref().is_err_and(|error| error.to_string().contains("PTY process exit could not be confirmed")), "{stop:?}");
        assert!(rig.rt.lock().unwrap().stopping);
        assert!(rig.manager.stopping_ptys.lock().unwrap()[&key_of(SESSION, TAB)].iter()
            .any(|pane| pane.same_launch(work.process.as_ref().unwrap())));
        failure.store(false, std::sync::atomic::Ordering::SeqCst);
        rig.manager.stop(SESSION, TAB).unwrap();
        assert!(!rig.rt.lock().unwrap().stopping);
        assert!(!rig.manager.stopping_ptys.lock().unwrap().contains_key(&key_of(SESSION, TAB)));
        // Explicit Stop cancelled the claim: late completion cannot reopen it.
        assert!(rig.manager.claim_restart_completion(&rig.rt, &work, true).unwrap().is_none());
    }
}

fn restart_completion_retires_only_its_exact_current_handle() {
    for superseded in [false, true] {
        let rig = Rig::with_live_pane();
        restartable(&rig);
        let work = rig.manager.begin_restart_launch(&rig.rt, &rig.tail).unwrap().unwrap();
        assert!(work.process.as_ref().unwrap().wait(Duration::from_secs(5)));
        rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, pty::PaneSpec {
            cwd: rig._dir.path().to_str().unwrap(), cols: 80, rows: 24,
            command: Some("sh -c 'read line'"), env: &[],
        }).unwrap();
        let successor = rig.manager.terminals.pid(&rig.pane).unwrap();
        let newer = rig.manager.terminals.pending_stops(&rig.pane);
        let key = key_of(SESSION, TAB);
        rig.manager.retain_stopping_ptys(&key, &newer);
        let successor_claim = Arc::new(tui::Tail::unknown(crate::harness::codex::rollout::decode_line));
        if superseded { rig.rt.lock().unwrap().restart_claim = Some(successor_claim.clone()); }
        assert!(rig.manager.claim_restart_completion(&rig.rt, &work, true).unwrap().is_none());
        {
            let retained = rig.manager.stopping_ptys.lock().unwrap();
            assert!(newer.iter().all(|new| retained[&key].iter().any(|pane| pane.same_launch(new))));
            assert_eq!(retained[&key].iter().any(|pane| pane.same_launch(work.process.as_ref().unwrap())), superseded,
                "only the applicable claim can retire its exact handle");
        }
        if superseded {
            assert!(rig.rt.lock().unwrap().restart_claim.as_ref().is_some_and(|claim| Arc::ptr_eq(claim, &successor_claim)));
        }
        assert!(crate::harness::host::is_alive(successor), "completion must not stop the replacement");
        rig.manager.stop(SESSION, TAB).unwrap();
        assert!(!crate::harness::host::is_alive(successor));
        assert!(!rig.manager.stopping_ptys.lock().unwrap().contains_key(&key));
    }
}

fn later_pty_confirmation_resolves_only_the_captured_batch_failure() {
    let rig = Rig::with_live_pane();
    let failure = rig.manager.terminals.inspection_failure_for_test(&rig.pane);
    failure.store(true, std::sync::atomic::Ordering::SeqCst);
    rig.manager.terminals.write(&rig.pane, b"exit\n").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while rig.manager.terminals.is_running(&rig.pane) {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let captured = rig.manager.terminals.begin_stop_all(std::slice::from_ref(&rig.pane));
    let first = pty::StoppingPane::wait_all(&captured, Duration::ZERO);
    assert!(!first);
    assert!(SessionManager::settle_pty_wait(&captured, first).unwrap_err().to_string().contains("PTY process exit could not be confirmed"));
    let posix = cfg!(unix) || std::path::Path::new(&pty::shell()).file_stem()
        .is_some_and(|stem| matches!(stem.to_str(), Some("bash" | "sh" | "zsh")));
    rig.manager.terminals.spawn(rig.manager.sink.clone(), &rig.pane, pty::PaneSpec {
        cwd: rig._dir.path().to_str().unwrap(), cols: 80, rows: 24,
        command: Some(if posix { "sh -c 'read line'" } else { "Read-Host" }), env: &[],
    }).unwrap();
    let replacement = rig.manager.terminals.pid(&rig.pane).unwrap();
    assert!(SessionManager::settle_pty_wait(&captured, first).is_err(), "a new pane cannot settle the old handle");
    failure.store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(pty::StoppingPane::wait_all(&captured, Duration::from_secs(5)), "captured batch should confirm once inspection recovers");
    SessionManager::settle_pty_wait(&captured, first).unwrap();
    assert!(crate::harness::host::is_alive(replacement), "confirmation must not target the reused pane");
}

fn confirmed_pty_stop_preserves_unrelated_tab_failure() {
    let rig = Rig::with_live_pane();
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "retained", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "permissionMode": "default", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
    let pid = rig.manager.terminals.pid(&rig.pane).unwrap();
    rig.rt.lock().unwrap().stop_in_flight = true;
    let error = rig.manager.stop_all_confirmed().unwrap_err().to_string();
    assert_eq!(error, "Stop all could not settle every tab: Stop is already in progress.");
    assert!(!crate::harness::host::is_alive(pid), "the PTY batch itself must have completed");
    assert!(rig.manager.terminals.owned_groups().is_empty());
    assert!(rig.rt.lock().unwrap().stop_in_flight, "terminal completion cannot settle another stop operation");
    assert!(rig.rt.lock().unwrap().stopping);
    assert!(index::get(SESSION).is_ok(), "failed stop-all must retain session metadata");
}

/// #979: a paired phone answers an agent's question through the runtime's
/// phone handler, and the agent gets what the desktop's card would have sent.
/// A read-only phone, a tab of another session and a question already closed
/// are each refused, and none of them answers anything.
#[cfg(unix)]
#[test]
fn a_driving_phone_answers_a_question_as_the_desktop_card_does() {
    use crate::local_runtime::{mobile, Lifetime};
    let rig = Rig::in_mode(CliKind::Claude, "manual");
    let device = |id: &str, scope: &str| json!({"id":id,"label":"Fixture","platform":"test","token":format!("{id}-hash"),
        "scope":scope,"provenance":"explicit","bindingGeneration":0,"createdAt":index::now()});
    store::write_json(&store::root().unwrap().join("devices.json"), &json!({"devices":[device("driver","driver"),device("viewer","viewer")]})).unwrap();
    let lifetime = Lifetime::new(Duration::from_secs(60));
    let lease = lifetime.command("runtime.attach", json!({"protocol":1})).unwrap();
    let actor: mobile::Actor = serde_json::from_value(json!({"epoch":lease["epoch"],"lease":lease["lease"],"generation":1,"userId":null})).unwrap();
    rig.manager.mobile.register(&lifetime, actor.clone(), "phone", "driver").unwrap();
    rig.manager.mobile.register(&lifetime, actor.clone(), "watch", "viewer").unwrap();

    let questions = json!({"questions":[
        {"question":"Which checks should run?","header":"Checks","multiSelect":true,
            "options":[{"label":"Lint, format","description":"Both"},{"label":"Tests","description":"Unit tests"}]},
        {"question":"Which branch?","header":"Branch","multiSelect":false,"options":[{"label":"main","description":""}]},
    ]});
    let manager = rig.manager.clone();
    let frame = HookFrame {
        session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PermissionRequest".into(),
        payload: json!({"cwd": "/workspace/app", "tool_name": "AskUserQuestion", "tool_input": questions}),
    };
    use std::io::Write;
    let socket = crate::hooks::serve_private(crate::hooks::prepare_control().unwrap(),
        move |frame| manager.on_hook(frame), |_| unreachable!()).unwrap();
    let mut stream = std::os::unix::net::UnixStream::connect(socket).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    writeln!(stream, "{}", serde_json::to_string(&frame).unwrap()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(Instant::now() < deadline, "the hook must publish the question");
        std::thread::sleep(MOMENT);
    };
    assert!(rig.events().iter().any(|event| matches!(&event.payload, Payload::QuestionsAsked { request_id, questions, .. } if *request_id == request && questions.len() == 2)));

    // What the desktop's card sends for the same choices: labels joined with ", " in the order picked.
    let answers = json!({"Which checks should run?":"Tests, Lint, format","Which branch?":"release/1.0"});
    let answer = |connection: &str, tab: &str| mobile::execute(&rig.manager, &lifetime, "questions",
        json!({"actor":actor,"connection":connection,"sessionId":SESSION,"tabId":tab,"requestId":request,"answers":answers}));
    let refused = |result: Result<Value>| format!("{:#}", result.unwrap_err());

    assert!(refused(answer("watch", TAB)).contains("read-only"), "a viewer may read the question, not answer it");
    assert!(refused(answer("phone", "another-tab")).contains("does not belong to this session"));
    assert!(rig.rt.lock().unwrap().pending.contains_key(&request), "a refused answer leaves the question open");

    assert_eq!(answer("phone", TAB).unwrap(), json!({"status":"answered"}));
    let reply = serde_json::from_reader::<_, HookReply>(stream).unwrap().output.expect("the agent is answered");
    assert_eq!(reply["hookSpecificOutput"]["decision"]["behavior"], "allow");
    assert_eq!(reply["hookSpecificOutput"]["decision"]["updatedInput"]["answers"], answers);
    assert_eq!(reply["hookSpecificOutput"]["decision"]["updatedInput"]["questions"], questions["questions"], "the questions go back as they were asked");
    assert!(rig.rt.lock().unwrap().pending.is_empty());
    assert!(rig.events().iter().any(|event| matches!(&event.payload, Payload::PermissionDecided { request_id, label, .. } if *request_id == request && label == "Answered")),
        "every device's card goes away on this event");
    assert_eq!(*rig.observer.answered.lock().unwrap(), [(SESSION.to_string(), TAB.to_string())]);

    // The Mac, or another phone, answered first: said, not swallowed.
    assert!(refused(answer("phone", TAB)).contains("that question is no longer open"));
    lifetime.command("runtime.detach", lease).unwrap();
}

/// A record of Claude Code's `!` shell passthrough, as 2.1.319 writes it.
fn shell_record(uuid: &str, content: &str) -> String {
    format!("{}\n", json!({ "type": "user", "uuid": uuid, "timestamp": "2026-11-19T10:00:00.000Z", "message": { "role": "user", "content": content } }))
}

const SHELL_INPUT: &str = "<bash-input> git status</bash-input>";
const SHELL_OUTPUT: &str = "<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>";

fn user_texts(rig: &Rig) -> Vec<String> {
    rig.events().into_iter().filter_map(|event| match event.payload { Payload::UserMessage { text, .. } => Some(text), _ => None }).collect()
}

/// #1294: a `!` command typed in the terminal is no prompt. Both its records
/// are drawn, and neither opens a turn: no model turn or Stop would end it.
fn a_shell_command_typed_in_the_terminal_opens_no_turn() {
    let rig = Rig::new();
    rig.append(&shell_record("shell-in", SHELL_INPUT));
    rig.append(&shell_record("shell-out", SHELL_OUTPUT));
    assert!(!rig.turn_open());
    assert_ne!(rig.status(), TabStatus::InProgress);
    assert_eq!(user_texts(&rig), [SHELL_INPUT, SHELL_OUTPUT]);
}

/// #1346: a prompt typed in the terminal that is shaped like a shell record
/// but is not one (the reader's words between the tags, the parts out of
/// order, a tag closed as another) is a prompt: the chat draws it as one, and
/// it opens a turn and puts the tab to work like any other.
fn a_prompt_shaped_like_a_shell_record_is_a_prompt() {
    for prompt in [
        "<bash-input>pwd</bash-input> please explain <bash-stdout>ok</bash-stdout>",
        "<bash-stderr>x</bash-stderr><bash-stdout>y</bash-stdout>",
        "<bash-input>ls</bash-stdout>",
    ] {
        let rig = Rig::new();
        rig.append(&shell_record("not-shell", prompt));
        assert!(rig.turn_open(), "{prompt}");
        assert_eq!(rig.status(), TabStatus::InProgress, "{prompt}");
        assert_eq!(rig.transcript_turn(), Some(tui::TurnMark::Opened), "{prompt}");
        assert_eq!(user_texts(&rig), [prompt]);
    }
}

/// #1294: a `!command` sent from the composer opens a turn as it goes, and
/// its output settles it, whether the CLI records the output apart or in the
/// command's own record. The output is drawn either way; the command's
/// record is the composer prompt's echo, not a second message.
fn a_shell_command_from_the_composer_settles_at_its_output() {
    for combined in [false, true] {
        let rig = Rig::new();
        let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: None, mobile: None, shared_connection: None, author: None, agent: "!git status".into(), display: "!git status".into() };
        let (_, queued) = rig.manager.record_composer_prompt(&mut rig.rt.lock().unwrap(), &prompt, vec![], rig._dir.path().to_str().unwrap(), None);
        assert!(!queued);
        assert!(rig.turn_open());
        if combined {
            rig.append(&shell_record("shell-both", &format!("{SHELL_INPUT}\n{SHELL_OUTPUT}")));
        } else {
            rig.append(&shell_record("shell-in", SHELL_INPUT));
            rig.append(&shell_record("shell-out", SHELL_OUTPUT));
        }
        assert_eq!(user_texts(&rig), ["!git status", SHELL_OUTPUT], "combined: {combined}");
        assert_eq!(rig.transcript_turn(), Some(tui::TurnMark::Ended), "combined: {combined}");
        rig.advance(PATIENCE.settle + MOMENT);
        rig.tick();
        assert!(!rig.turn_open(), "combined: {combined}");
        assert_eq!(rig.recovery(), None, "combined: {combined}");
    }
}

/// #1383: while a composer `!command` awaits its echo, a prompt typed in the
/// terminal that opens with the same input tags and goes on in the reader's
/// words is theirs, drawn as a message. The real shell record that follows
/// is still the composer prompt's echo.
fn a_prompt_with_the_pending_commands_input_tags_is_not_its_echo() {
    let rig = Rig::new();
    let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: None, mobile: None, shared_connection: None, author: None, agent: "!git status".into(), display: "!git status".into() };
    rig.manager.record_composer_prompt(&mut rig.rt.lock().unwrap(), &prompt, vec![], rig._dir.path().to_str().unwrap(), None);
    let prose = format!("{SHELL_INPUT} please explain");
    rig.append(&shell_record("prose", &prose));
    assert_eq!(user_texts(&rig), ["!git status", prose.as_str()], "the reader's prompt is drawn");
    rig.append(&shell_record("shell-both", &format!("{SHELL_INPUT}\n{SHELL_OUTPUT}")));
    assert_eq!(user_texts(&rig), ["!git status", prose.as_str(), SHELL_OUTPUT], "the shell record is the echo, its output drawn");
}

/// #1294: should the agent take up a `!` command's output (Claude Code
/// 2.1.295 did), the turn is the agent's and is not cut short at the output.
fn a_shell_command_the_agent_answers_ends_with_the_agents_turn() {
    let rig = Rig::new();
    let prompt = PromptText { bot: None, request_id: None, collaboration: collaboration_v2::current(), files: Vec::new(), hold_if_busy: None, mobile: None, shared_connection: None, author: None, agent: "!git status".into(), display: "!git status".into() };
    rig.manager.record_composer_prompt(&mut rig.rt.lock().unwrap(), &prompt, vec![], rig._dir.path().to_str().unwrap(), None);
    rig.append(&shell_record("shell-in", SHELL_INPUT));
    rig.append(&shell_record("shell-out", SHELL_OUTPUT));
    let reply = json!({ "type": "assistant", "uuid": "shell-reply", "timestamp": "2026-11-19T10:00:05.000Z", "message": { "id": "m1", "role": "assistant", "model": "claude-opus-5-5", "content": [{ "type": "text", "text": "The tree is clean." }] } });
    rig.append(&format!("{reply}\n"));
    assert_eq!(rig.transcript_turn(), None);
    rig.advance(PATIENCE.settle + MOMENT);
    rig.tick();
    assert!(rig.turn_open());
}

/// A stand-in for Claude Code stopped on its autocompact offer (PRO-460):
/// it draws the dialog, moves its pointer on the arrow keys, and on Enter
/// writes the chosen label to `chosen` and goes back to its input box.
const OFFER_STAND_IN: &str = r#"
import os, sys
if os.name == "nt":
    import ctypes, msvcrt
    console = ctypes.windll.kernel32
    console.SetConsoleOutputCP(65001)
    console.SetConsoleMode(console.GetStdHandle(-10), 0x0200)  # keys as VT sequences, unbuffered
    console.SetConsoleMode(console.GetStdHandle(-11), 0x0005)  # VT output
    msvcrt.setmode(0, os.O_BINARY)
    msvcrt.setmode(1, os.O_BINARY)
else:
    import tty
    tty.setraw(0)
options = ["Autocompact at ‹ 400k › tokens", "Keep auto (1m tokens)"]
chosen = sys.argv[1]
at = 0
def draw():
    out = "\x1b[2J\x1b[1;1H❯ summarise the logs\r\n\r\n● Done.\r\n\x1b[5;1H" + "─" * 80 + "\r\n"
    out += " \x1b[1mWe recommend compacting earlier\x1b[22m\r\n\r\n   Want to autocompact at 400k tokens instead?\r\n\r\n"
    for i, label in enumerate(options):
        out += "   " + ("❯ " if i == at else "  ") + label + "\r\n"
    out += "\r\n   \x1b[2m↑/↓ choose · enter confirm · esc not now\x1b[22m"
    os.write(1, out.encode())
draw()
while True:
    keys = os.read(0, 16)
    if keys in (b"\x1b[A", b"\x1bOA"): at = max(0, at - 1); draw()
    elif keys in (b"\x1b[B", b"\x1bOB"): at = min(len(options) - 1, at + 1); draw()
    elif keys == b"q": sys.exit(0)
    elif keys in (b"\r", b"\x1b"):
        with open(chosen, "w", encoding="utf-8") as out: out.write("esc" if keys == b"\x1b" else options[at])
        rule = "─" * 80
        os.write(1, ("\x1b[2J\x1b[1;1H● Done.\r\n\x1b[20;1H" + rule + "\r\n❯ \r\n" + rule).encode())
"#;

/// A tab whose pane runs the offer's stand-in, ready, with the offer drawn.
fn offer_rig() -> Option<(Rig, tempfile::TempDir, std::path::PathBuf)> {
    let python = crate::binpath::python3_path()?;
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("offer.py");
    let chosen = dir.path().join("chosen");
    std::fs::write(&script, OFFER_STAND_IN).unwrap();
    let rig = Rig::running(&format!("'{}' '{}' '{}'", python.display(), script.display(), chosen.display()));
    if let Engine::Cli(p) = &rig.rt.lock().unwrap().engine {
        p.ready.mark();
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    while !rig.manager.terminals.screen(&rig.pane, |screen| screen.contents()).unwrap().contains("esc not now") {
        assert!(Instant::now() < deadline, "the stand-in never drew its offer");
        std::thread::sleep(Duration::from_millis(20));
    }
    Some((rig, dir, chosen))
}

fn prompt_told(rig: &Rig) -> Option<Option<tui::ScreenPrompt>> {
    rig.events().iter().filter_map(|e| match &e.payload { Payload::TerminalPrompt { prompt } => Some(prompt.clone()), _ => None }).next_back()
}

#[test]
fn claude_folder_trust_dialog_is_surfaced_without_hitting_no_exit_and_records_approval() {
    let Some(python) = crate::binpath::python3_path() else { return };
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("trust.py");
    let chosen = dir.path().join("chosen");
    let delivered = dir.path().join("delivered");
    std::fs::write(&script, r#"
import os, sys
if os.name == "nt":
    import ctypes, msvcrt
    console = ctypes.windll.kernel32
    console.SetConsoleOutputCP(65001)
    console.SetConsoleMode(console.GetStdHandle(-10), 0x0200)
    console.SetConsoleMode(console.GetStdHandle(-11), 0x0005)
    msvcrt.setmode(0, os.O_BINARY)
    msvcrt.setmode(1, os.O_BINARY)
else:
    import tty
    tty.setraw(0)
options = ["No, exit", "Yes, I trust this folder"]
chosen_path, delivered_path = sys.argv[1], sys.argv[2]
at = 0
def draw_trust():
    out = "\x1b[2J\x1b[1;1H" + "─" * 80 + "\r\n Accessing workspace:\r\n\r\n"
    out += " Quick safety check: Is this a project you created or one you trust?\r\n\r\n"
    for i, label in enumerate(options):
        out += "   " + ("❯ " if i == at else "  ") + label + "\r\n"
    out += "\r\n   \x1b[2mEnter to confirm · Esc to cancel\x1b[22m"
    os.write(1, out.encode())
draw_trust()
trusted = False
buf = b""
while True:
    keys = os.read(0, 64)
    if not keys:
        break
    if not trusted:
        if b"\x1b[A" in keys or b"\x1bOA" in keys: at = max(0, at - 1); draw_trust()
        elif b"\x1b[B" in keys or b"\x1bOB" in keys: at = min(len(options) - 1, at + 1); draw_trust()
        elif b"\r" in keys or b"\n" in keys:
            with open(chosen_path, "w", encoding="utf-8") as out:
                out.write(options[at])
                out.flush()
            if at == 0:
                os.write(1, b"\r\nRun claude again and choose Yes, or run it in another folder.\r\n")
                sys.exit(1)
            trusted = True
            rule = "─" * 80
            os.write(1, ("\x1b[2J\x1b[1;1H\x1b[20;1H" + rule + "\r\n❯ \r\n" + rule).encode())
            rest = keys.split(b"\r", 1)[-1] if b"\r" in keys else keys.split(b"\n", 1)[-1]
            if rest:
                buf += rest
    else:
        buf += keys
        if b"\r" in buf:
            with open(delivered_path, "wb") as out:
                out.write(buf)
                out.flush()
            os.write(1, b"\x1b[2J\x1b[1;1Hworking...\r\n")
            break
"#).unwrap();
    // The stand-in makes a file before it writes it.
    let written = |file: &std::path::Path| std::fs::metadata(file).is_ok_and(|file| file.len() > 0);
    let mut rig = Rig::new();
    rig.pane = SessionManager::pane_id(TAB);
    if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine {
        p.pane_id = rig.pane.clone();
    }
    rig.run(&format!("'{}' '{}' '{}' '{}'", python.display(), script.display(), chosen.display(), delivered.display()));
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "trust-test", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "created": index::now() }]
    })).unwrap();
    index::save(std::slice::from_ref(&entry)).unwrap();
    let tab_cwd = entry.cwd.clone();
    assert!(!crate::store::configuration::is_agent_trusted(std::path::Path::new(&tab_cwd)));

    // Wait for the stand-in to paint Claude's folder trust dialog (with "No, exit" selected).
    let deadline = Instant::now() + Duration::from_secs(15);
    while !rig.manager.terminals.screen(&rig.pane, |s| s.contents()).unwrap().contains("Yes, I trust this folder") {
        assert!(Instant::now() < deadline, "the stand-in never drew its trust dialog");
        std::thread::sleep(Duration::from_millis(20));
    }

    // Send a prompt before answering trust: TerminalX must NOT press Enter on "No, exit";
    // instead it surfaces the trust dialog as a TerminalPromptCard and waits.
    let prompt_text = PromptText {
        display: "hello after trust".into(),
        agent: "hello after trust".into(),
        files: Vec::new(),
        author: None,
        shared_connection: None,
        mobile: None,
        collaboration: None,
        bot: None,
        request_id: None,
        hold_if_busy: None,
    };
    rig.manager
        .send_to_cli(rig.rt.lock().unwrap(), &rig.rt, &entry, prompt_text, Vec::new(), None, None, false)
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    let prompt = loop {
        if let Some(Some(p)) = prompt_told(&rig) {
            break p;
        }
        assert!(Instant::now() < deadline, "trust dialog was never surfaced as TerminalPrompt");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(prompt.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["No, exit", "Yes, I trust this folder"]);
    assert!(!chosen.exists(), "must not press Enter on No, exit before the user answers");

    // A watcher tick before SessionStart must NOT clear the surfaced trust prompt.
    rig.tick();
    assert_eq!(prompt_told(&rig), Some(Some(prompt.clone())), "watcher must keep pre-ready trust dialog up; the screen: {:?}", rig.manager.terminals.screen(&rig.pane, |screen| screen.contents()));

    // User clicks "Yes, I trust this folder": records hash-bound trust and lets the waiting prompt send.
    assert!(rig.observer.answered.lock().unwrap().is_empty());
    rig.manager.answer_terminal_prompt(SESSION, TAB, &prompt.id, Some(1)).unwrap();
    assert_eq!(*rig.observer.answered.lock().unwrap(), [(SESSION.to_string(), TAB.to_string())], "whoever carries a ticket is told that a person answered");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !written(&chosen) {
        assert!(Instant::now() < deadline, "stand-in never recorded the trust choice");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(std::fs::read_to_string(&chosen).unwrap(), "Yes, I trust this folder");
    assert!(crate::store::configuration::is_agent_trusted(std::path::Path::new(&tab_cwd)), "explicit Yes records hash-bound agent trust");

    let deadline = Instant::now() + Duration::from_secs(15);
    while !written(&delivered) {
        assert!(Instant::now() < deadline, "waiting prompt was never delivered after accepting trust");
        std::thread::sleep(Duration::from_millis(20));
    }
    let bytes = std::fs::read(&delivered).unwrap();
    assert!(String::from_utf8_lossy(&bytes).contains("hello after trust"));
}

#[test]
fn progress_clears_recovery_but_keeps_a_claude_terminal_question_waiting() {
    let Some((rig, _dir, _chosen)) = offer_rig() else { return };
    rig.start_turn();
    rig.pane_draws();
    rig.tick();
    rig.advance(Duration::from_secs(1));
    rig.tick();
    let prompt = prompt_told(&rig).flatten().expect("the terminal is waiting on a choice");
    rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::Error { message: "request failed".into(), fatal: true, detail: None }, None);
    let result = json!({ "type": "user", "uuid": "tool-result", "message": { "role": "user", "content": [
        { "type": "tool_result", "tool_use_id": "in-flight", "content": "ok" }
    ] } });
    rig.append(&format!("{result}\n"));
    assert_eq!((rig.banner(), rig.status()), (None, TabStatus::Waiting));
    assert_eq!(prompt_told(&rig), Some(Some(prompt.clone())));
    rig.manager.answer_terminal_prompt(SESSION, TAB, &prompt.id, Some(1)).unwrap();
    assert_eq!(rig.status(), TabStatus::InProgress);
}

fn a_question_claude_code_drew_itself_has_a_card_and_is_answered_from_the_chat() {
    let Some((rig, _dir, chosen)) = offer_rig() else { return };

    // Still being drawn a moment ago: not yet.
    rig.pane_draws();
    rig.tick();
    assert_eq!((prompt_told(&rig), rig.status()), (None, TabStatus::Idle));

    rig.advance(Duration::from_secs(1));
    rig.tick();
    let prompt = prompt_told(&rig).flatten().expect("the chat is told of the offer");
    assert_eq!(prompt.title.as_deref(), Some("We recommend compacting earlier"));
    assert_eq!(prompt.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Autocompact at ‹ 400k › tokens", "Keep auto (1m tokens)"]);
    assert_eq!(rig.status(), TabStatus::Waiting, "the tab needs the reader");
    // Told once, not on every pass it stays up.
    rig.tick();
    assert_eq!(rig.kinds().iter().filter(|k| *k == "terminal_prompt").count(), 1);

    // A question that is no longer the one shown is not answered.
    assert!(rig.manager.answer_terminal_prompt(SESSION, TAB, "another", Some(1)).unwrap_err().to_string().contains("has changed"));
    assert!(!chosen.exists());

    rig.manager.answer_terminal_prompt(SESSION, TAB, &prompt.id, Some(1)).unwrap();
    assert_eq!(std::fs::read_to_string(&chosen).unwrap(), "Keep auto (1m tokens)", "Down, then Enter");
    assert_eq!(prompt_told(&rig), Some(None), "the card is taken down with the dialog");
    assert_eq!(rig.status(), TabStatus::Idle, "back to what it was");
}

/// Whoever ends a turn nobody answers asks here for its question. One from
/// before the message was typed is none of a turn's: the Escape that ends a
/// turn would answer it.
fn a_question_on_the_screen_is_a_turns_only_once_the_agent_has_the_message() {
    let Some((rig, _dir, chosen)) = offer_rig() else { return };
    rig.pane_draws();
    rig.advance(Duration::from_secs(1));
    rig.tick();
    let asked = || rig.manager.question_in_turn(SESSION, TAB).and_then(|prompt| prompt.title);
    assert_eq!(asked(), None, "no turn is open");

    rig.rt.lock().unwrap().turn_open = true;
    assert_eq!(asked().as_deref(), Some("We recommend compacting earlier"));
    let awaits = |seq: Option<u64>| if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine { p.awaiting_delivery = seq };
    awaits(Some(1));
    assert_eq!(asked(), None, "its message is not in the agent's hands yet");
    awaits(None);
    // A request a hook told of is asked under its own name.
    rig.rt.lock().unwrap().pending.insert("ask-1".into(), PendingAsk { tool_use_id: "tool-1".into(), tool_name: "Bash".into(), input: json!({}), suggestions: Vec::new() });
    assert_eq!(asked(), None);
    assert!(!chosen.exists(), "looking presses no key");
}

/// A CLI that keeps redrawing something around the dialog (a timer) never
/// goes quiet: the same question read on two passes is shown all the same.
fn a_question_read_the_same_on_two_passes_is_shown_while_the_pane_keeps_drawing() {
    let Some((rig, _dir, _chosen)) = offer_rig() else { return };
    rig.pane_draws();
    rig.tick();
    assert_eq!(prompt_told(&rig), None);
    rig.advance(Duration::from_secs(5));
    rig.pane_draws();
    rig.tick();
    assert!(prompt_told(&rig).flatten().is_some(), "steady on screen, if not quiet");
    assert_eq!(rig.status(), TabStatus::Waiting);
}

/// The CLI goes while its question is up (Stop, Ctrl+C, a restart): the card
/// goes with it, and a hook's request in the meantime is answered on its own.
fn a_question_goes_with_the_cli_and_waits_behind_a_hooks_request() {
    let Some((rig, _dir, chosen)) = offer_rig() else { return };
    rig.pane_draws();
    rig.advance(Duration::from_secs(1));
    rig.tick();
    let prompt = prompt_told(&rig).flatten().expect("shown");

    rig.rt.lock().unwrap().pending.insert("ask-1".into(), PendingAsk { tool_use_id: "tool-1".into(), tool_name: "Bash".into(), input: json!({}), suggestions: Vec::new() });
    let refused = rig.manager.answer_terminal_prompt(SESSION, TAB, &prompt.id, Some(1)).unwrap_err().to_string();
    assert!(refused.contains("asking something else first"), "{refused}");
    assert!(!chosen.exists(), "no key went in");
    rig.rt.lock().unwrap().pending.clear();

    // A CLI started again on the tab is built afresh and knows nothing of what
    // its log told: the card still goes once that CLI is no longer asking.
    if let Engine::Cli(p) = &mut rig.rt.lock().unwrap().engine {
        p.input = InputBox::default();
    }
    rig.manager.terminals.write(&rig.pane, b"q").unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while rig.manager.terminals.is_running(&rig.pane) {
        assert!(Instant::now() < deadline, "the stand-in never exited");
        std::thread::sleep(Duration::from_millis(20));
    }
    rig.tick();
    assert_eq!(prompt_told(&rig), Some(None), "taken down with the CLI");
    // Said once.
    rig.tick();
    assert_eq!(rig.kinds().iter().filter(|k| *k == "terminal_prompt").count(), 2);
}

/// A bot's access, through the real hook path (PRO-478): each level against the
/// same chat, in either agent. Read and report refuses an edit and lets a read
/// through; Ask before outward actions asks about a command — Claude by
/// answering "ask" at once, so its own permission request carries the card
/// with the gate's reason, and Codex on the card at `PreToolUse`, where only
/// the owner's allow lets it run.
#[test]
#[cfg(unix)]
fn a_bots_access_gates_its_chat_through_on_hook() {
    for kind in [CliKind::Claude, CliKind::Codex] {
        let rig = Rig::in_mode(kind, "bypassPermissions");
        let mut settings = store::settings::load();
        settings.experimental.bots = true;
        store::settings::save(&settings).unwrap();
        let sink = crate::sink::BroadcastSink::new(16);
        let bot = crate::bots::create(&sink, "security-auditor", "Sentry").unwrap();
        index::update_session(SESSION, |entry| {
            entry.unknown.insert("bot".into(), json!({"id": bot.id, "home": true}));
            Ok(())
        })
        .unwrap();
        // The rig made its runtime before the entry was marked; a real one reads the mark when it is made.
        let runtime = rig.manager.runtime(SESSION, TAB).unwrap();
        assert_eq!(runtime.lock().unwrap().acting_bot, None);
        runtime.lock().unwrap().acting_bot = crate::bots::chat::acting_bot(&index::get(SESSION).unwrap());
        // A runtime made for a session a bot's chat started is stamped with the bot from its entry.
        let with_tab = || crate::session_ops::NewQuickChat { tab: Some(crate::session_ops::NewTab { harness: "claude".into(), transport: Default::default(), model: String::new(), effort: None, permission_mode: Some("plan".into()) }), ..Default::default() };
        let started = crate::session_ops::create_quick_chat_entry(with_tab()).unwrap();
        index::update_session(&started.id, |entry| {
            entry.unknown.insert(crate::bots::chat::STARTED_KEY.into(), json!({"id": bot.id}));
            Ok(())
        })
        .unwrap();
        assert_eq!(rig.manager.runtime(&started.id, &started.tabs[0].id).unwrap().lock().unwrap().acting_bot.as_deref(), Some(bot.id.as_str()));
        let plain = crate::session_ops::create_quick_chat_entry(with_tab()).unwrap();
        assert_eq!(rig.manager.runtime(&plain.id, &plain.tabs[0].id).unwrap().lock().unwrap().acting_bot, None);
        let set = |access: &str| {
            crate::bots::update(&sink, &bot.id, serde_json::from_value(json!({"access": access})).unwrap()).unwrap();
        };
        let cwd = std::fs::canonicalize(rig._dir.path()).unwrap();
        let cwd = cwd.to_str().unwrap();
        let edit = || HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PreToolUse".into(),
            payload: json!({"cwd": cwd, "tool_name": "Edit", "tool_input": {"file_path": format!("{cwd}/x"), "old_string": "a", "new_string": "b"}}) };
        let decision = |reply: &HookReply| reply.output.as_ref().map(|output| output["hookSpecificOutput"]["permissionDecision"].clone()).unwrap_or(Value::Null);

        // Read and report: the edit is refused, saying why; a read goes on to the agent's own mode.
        set("readReport");
        let reply = rig.manager.on_hook(edit());
        assert_eq!(decision(&reply), "deny", "{kind:?}");
        assert!(reply.output.unwrap()["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap().contains("Read and report"));
        assert_ne!(decision(&rig.manager.on_hook(command_frame(&rig, "PreToolUse", "ls", cwd))), "deny", "{kind:?}: a read");
        assert!(rig.manager.pending_permissions().is_empty());
        // A sub-agent's call (PRO-494): Claude Code sends it on the same session's hooks, with the
        // sub-agent's id and type and its own transcript. The gate goes by the tab, so it meets it the same.
        let mut by_subagent = edit();
        by_subagent.payload["agent_id"] = json!("a5f2c1");
        by_subagent.payload["agent_type"] = json!("general-purpose");
        by_subagent.payload["transcript_path"] = json!(format!("{cwd}/subagents/agent-a5f2c1.jsonl"));
        assert_eq!(decision(&rig.manager.on_hook(by_subagent.clone())), "deny", "{kind:?}: a sub-agent's edit");
        let mut subagent_push = command_frame(&rig, "PreToolUse", "git push origin main", cwd);
        for key in ["agent_id", "agent_type", "transcript_path"] {
            subagent_push.payload[key] = by_subagent.payload[key].clone();
        }
        assert_eq!(decision(&rig.manager.on_hook(subagent_push)), "deny", "{kind:?}: a sub-agent's push");
        // The lead's N1 and N3, through the hook: a `terminalx` command that changes state, or any
        // program named like it, is refused; a `terminalx` read and the agent's own bookkeeping are not.
        for command in ["terminalx issues status PRO-1 --to Done", "./scripts/terminalx sessions list", "terminalx computer type-text --app sessions --text list"] {
            assert_eq!(decision(&rig.manager.on_hook(command_frame(&rig, "PreToolUse", command, cwd))), "deny", "{kind:?}: {command}");
        }
        assert_ne!(decision(&rig.manager.on_hook(command_frame(&rig, "PreToolUse", "terminalx sessions list --json", cwd))), "deny", "{kind:?}");
        let named = |name: &str| HookFrame { session: SESSION.into(), tab: TAB.into(), token: rig.token.clone(), event: "PreToolUse".into(), payload: json!({"cwd": cwd, "tool_name": name, "tool_input": {}}) };
        for name in ["TaskCreate", "ToolSearch", "Skill"] {
            assert_ne!(decision(&rig.manager.on_hook(named(name))), "deny", "{kind:?}: {name}");
        }
        // Codex's `write_stdin` types into a running program: not a read (the lead's third review).
        assert_eq!(decision(&rig.manager.on_hook(named("write_stdin"))), "deny", "{kind:?}");
        assert!(rig.manager.pending_permissions().is_empty());
        // One that reaches the permission request anyway is denied there too, saying why, with no card.
        let mut asked = edit();
        asked.event = "PermissionRequest".into();
        let reply = rig.manager.on_hook(asked);
        let output = reply.output.unwrap();
        assert_eq!(output["hookSpecificOutput"]["decision"]["behavior"], "deny", "{kind:?}");
        assert!(output["hookSpecificOutput"]["decision"]["message"].as_str().unwrap().contains("Read and report"), "{output}");
        assert!(rig.manager.pending_permissions().is_empty(), "no card for a refusal");

        // Ask before outward actions: the command is asked about.
        set("askOutward");
        match kind {
            CliKind::Claude => {
                let reply = rig.manager.on_hook(command_frame(&rig, "PreToolUse", "git push origin main", cwd));
                assert_eq!(decision(&reply), "ask");
                assert!(rig.manager.pending_permissions().is_empty(), "nothing waits inside PreToolUse");
                // Claude's permission request follows; its card says why.
                let manager = rig.manager.clone();
                let frame = command_frame(&rig, "PermissionRequest", "git push origin main", cwd);
                let worker = std::thread::spawn(move || manager.on_hook(frame));
                let request = wait_for_card(&rig, &worker);
                let reason = rig.events().into_iter().rev().find_map(|event| match event.payload {
                    Payload::PermissionRequested { reason, .. } => Some(reason),
                    _ => None,
                });
                assert!(reason.flatten().is_some_and(|reason| reason.contains("asks before it changes anything")), "the card carries the gate's reason");
                rig.manager.respond_permission(SESSION, TAB, &request, "deny").unwrap();
                let output = worker.join().unwrap().output.unwrap();
                assert_eq!(output["hookSpecificOutput"]["decision"]["behavior"], "deny");
            }
            CliKind::Codex => {
                for (answer, expect) in [("deny", Some("deny")), ("allow", None)] {
                    let manager = rig.manager.clone();
                    let frame = command_frame(&rig, "PreToolUse", "git push origin main", cwd);
                    let worker = std::thread::spawn(move || manager.on_hook(frame));
                    let request = wait_for_card(&rig, &worker);
                    rig.manager.respond_permission(SESSION, TAB, &request, answer).unwrap();
                    let reply = worker.join().unwrap();
                    assert_eq!(decision(&reply).as_str(), expect, "Codex, {answer}");
                }
            }
        }

        // The lead's M1: at every level, and paused, the bot's own memory commands pass with no card. H1: the
        // browser's `wait --fn` is refused at Read and report and while paused.
        let notes = ["terminalx bots memory add 'Status updates go in a table.'", "terminalx bots memory forget 'status updates'", "terminalx bots memory list", "terminalx bots items add --title 'Fix the build'", "terminalx bots items list"];
        for level in ["full", "askOutward", "readReport", "paused"] {
            if level == "paused" {
                crate::bots::pause(&sink, &bot.id, crate::bots::OWNER).unwrap();
            } else {
                set(level);
            }
            for command in notes {
                let reply = rig.manager.on_hook(command_frame(&rig, "PreToolUse", command, cwd));
                assert!(!matches!(decision(&reply).as_str(), Some("deny" | "ask")), "{kind:?} {level}: {command}");
                assert!(rig.manager.pending_permissions().is_empty(), "{kind:?} {level}: no card for {command}");
            }
            if matches!(level, "readReport" | "paused") {
                assert_eq!(decision(&rig.manager.on_hook(command_frame(&rig, "PreToolUse", "terminalx wait --fn x", cwd))), "deny", "{kind:?} {level}");
            }
        }
        crate::bots::resume(&sink, &bot.id).unwrap();

        // A sub-agent's call reaches the same hook, with the tab's launch token, and meets the same gate.
        set("readReport");
        let mut from_sub_agent = edit();
        from_sub_agent.payload["agent_id"] = json!("a1b2c3");
        from_sub_agent.payload["agent_type"] = json!("general-purpose");
        assert_eq!(decision(&rig.manager.on_hook(from_sub_agent)), "deny", "{kind:?}: a sub-agent's edit");

        // Full access: the agent's own mode decides; the gate refuses nothing.
        set("full");
        assert_ne!(decision(&rig.manager.on_hook(edit())), "deny", "{kind:?}");
    }
}

#[cfg_attr(not(unix), allow(dead_code))]
fn wait_for_card(rig: &Rig, worker: &std::thread::JoinHandle<HookReply>) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() {
            return request;
        }
        assert!(!worker.is_finished(), "the call must ask");
        assert!(Instant::now() < deadline, "the call must publish a card");
        std::thread::sleep(MOMENT);
    }
}

// ------------------------------------------------- organization routes (PRO-310)

use crate::cloud_grants::{Replacement, RouteSwitch};

const OWN_ROUTE: &str = "The organization's Claude Code route no longer applies to this workspace, so Claude Code in this session now uses the workspace creator's own route.";
const SIGN_IN: &str = "The organization's Claude Code route no longer applies to this workspace, and Claude Code has no other login in this workspace. Sign in to continue.";
const AFTER_TURN_LOGIN: &str = "The organization's Claude Code route no longer applies to this workspace. The turn that was running finished on it; Claude Code in this session now uses the organization's login.";
const AFTER_TURN_SIGN_IN: &str = "The organization's Claude Code route no longer applies to this workspace. The turn that was running finished on it, and Claude Code has no other login in this workspace. Sign in to continue.";

impl Rig {
    /// Say `switch` of the tab's organization route, and record each move
    /// (left under way when `hold`) instead of doing it.
    fn route(&self, switch: Option<RouteSwitch>, hold: bool) {
        let mut stand_in = self.manager.route_stand_in.lock().unwrap();
        let taken = stand_in.take().map(|stand_in| stand_in.taken).unwrap_or_default();
        *stand_in = Some(super::RouteStandIn { switch, record: true, hold, taken, ..Default::default() });
    }

    /// The moves recorded so far, once there are `count` of them.
    fn moves(&self, count: usize) -> Vec<(RouteAction, std::thread::ThreadId)> {
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let taken = self.manager.route_stand_in.lock().unwrap().as_ref().map(|stand_in| stand_in.taken.clone()).unwrap_or_default();
            if taken.len() >= count || Instant::now() > until { return taken; }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn route_notices(&self) -> Vec<String> {
        self.notices().into_iter().filter(|text| text.starts_with("The organization's")).collect()
    }

    fn save_entry(&self) {
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": self._dir.path(), "cwd": self._dir.path(),
            "title": "routed", "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": "claude", "created": index::now() }]
        })).unwrap();
        index::save(&[entry]).unwrap();
    }
}

/// A route removed while the tab is between turns: the agent moves at once,
/// starting again on the next login or, with none, stopping at "Sign in to
/// continue", off the calling thread; the session is told once it moved. A
/// route that still applies moves nothing.
#[test]
fn an_idle_tab_leaves_an_organization_route_that_went_for_the_next_login() {
    for (switch, action, notice) in [(RouteSwitch::Login(Replacement::OwnRoute), RouteAction::Restart, OWN_ROUTE), (RouteSwitch::SignIn, RouteAction::Stop, SIGN_IN)] {
        let rig = Rig::new();
        rig.route(None, false);
        rig.manager.switch_organization_routes();
        assert!(rig.moves(0).is_empty() && rig.route_notices().is_empty(), "the route still applies");
        rig.route(Some(switch), false);
        rig.manager.switch_organization_routes();
        let moves = rig.moves(1);
        assert_eq!(moves.iter().map(|(action, _)| *action).collect::<Vec<_>>(), [action]);
        assert_ne!(moves[0].1, std::thread::current().id(), "the CLI is moved off the calling thread");
        let until = Instant::now() + Duration::from_secs(10);
        while rig.route_notices().is_empty() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
        assert_eq!(rig.route_notices(), [notice]);
        assert!(!rig.manager.switching_route(SESSION, TAB));
    }
}

/// A route removed while a turn runs: the turn is left to finish on the
/// route it started with, the tab stays busy to whatever would start the
/// next turn, and the turn's end moves the agent with a notice that says
/// the turn finished on the route. Through the transcript watcher.
#[test]
fn a_turn_running_when_its_organization_route_goes_finishes_on_it() {
    for (switch, action, notice) in [(RouteSwitch::Login(Replacement::OrganizationLogin), RouteAction::Restart, AFTER_TURN_LOGIN), (RouteSwitch::SignIn, RouteAction::Stop, AFTER_TURN_SIGN_IN)] {
        let rig = Rig::new();
        rig.start_turn();
        rig.route(Some(switch), false);
        rig.manager.switch_organization_routes();
        assert!(rig.moves(0).is_empty(), "nothing interrupts the running turn");
        assert!(rig.route_notices().is_empty());
        assert!(rig.turn_open());
        assert!(rig.manager.switching_route(SESSION, TAB), "busy for the next message");
        rig.end_turn_in_transcript();
        rig.advance(PATIENCE.settle);
        rig.tick();
        assert!(!rig.turn_open());
        assert_eq!(rig.completed_turns(), 1, "the turn completed as it would have");
        assert_eq!(rig.moves(1).iter().map(|(action, _)| *action).collect::<Vec<_>>(), [action]);
        let until = Instant::now() + Duration::from_secs(10);
        while rig.route_notices().is_empty() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
        assert_eq!(rig.route_notices(), [notice]);
        assert!(!rig.manager.switching_route(SESSION, TAB));
    }
}

/// The same through Claude Code's Stop hook: its reply goes back before
/// anything stops the CLI, which is moved on another thread.
#[test]
fn a_stop_hook_replies_before_the_cli_leaves_an_organization_route() {
    let rig = Rig::new();
    rig.start_turn();
    rig.route(Some(RouteSwitch::Login(Replacement::OrganizationLogin)), false);
    rig.manager.switch_organization_routes();
    let reply = rig.manager.on_hook(HookFrame { tab: TAB.into(), session: SESSION.into(), token: rig.token.clone(), event: "Stop".into(), payload: json!({}) });
    assert!(reply.refused.is_none(), "{reply:?}");
    let moves = rig.moves(1);
    assert_eq!(moves.iter().map(|(action, _)| *action).collect::<Vec<_>>(), [RouteAction::Restart]);
    assert_ne!(moves[0].1, std::thread::current().id(), "not on the hook's thread");
    let until = Instant::now() + Duration::from_secs(10);
    while rig.route_notices().is_empty() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    assert_eq!(rig.route_notices(), [AFTER_TURN_LOGIN]);
}

/// A turn that ends stopped is not said to have finished on the route; a
/// route that applies again by the turn's end moves nothing.
#[test]
fn an_interrupted_turn_or_a_route_back_is_not_reported_as_finished() {
    {
        let rig = Rig::new();
        rig.start_turn();
        rig.route(Some(RouteSwitch::SignIn), false);
        rig.manager.switch_organization_routes();
        rig.manager.end_open_turn(&mut rig.rt.lock().unwrap(), TurnStatus::Aborted, None);
        rig.manager.switch_organization_routes();
        assert_eq!(rig.moves(1).iter().map(|(action, _)| *action).collect::<Vec<_>>(), [RouteAction::Stop]);
        let until = Instant::now() + Duration::from_secs(10);
        while rig.route_notices().is_empty() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
        assert_eq!(rig.route_notices(), [SIGN_IN]);
    }
    // One rig at a time: each holds the test home.
    let rig = Rig::new();
    rig.start_turn();
    rig.route(Some(RouteSwitch::SignIn), false);
    rig.manager.switch_organization_routes();
    assert!(rig.manager.switching_route(SESSION, TAB));
    rig.route(None, false);
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert!(!rig.manager.switching_route(SESSION, TAB), "the route applies again");
    assert!(rig.moves(0).is_empty() && rig.route_notices().is_empty());
}

/// What would start the next turn while the agent moves goes to the agent
/// on the next login: a message sent to the tab is held rather than typed
/// into the old CLI, a prompt Claude Code starts from its own queue is
/// refused there and held, and the session is told once, when the move is
/// done.
#[test]
fn a_message_sent_while_the_agent_moves_waits_for_the_next_login() {
    let rig = Rig::new();
    rig.save_entry();
    rig.start_turn();
    rig.route(Some(RouteSwitch::Login(Replacement::OrganizationLogin)), true);
    rig.manager.switch_organization_routes();
    // Sent during the turn, once the removal is known.
    let outcome = rig.manager.send(SESSION, TAB, "sent mid-turn".into(), Vec::new()).unwrap();
    assert!(outcome.queued);
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert_eq!(rig.moves(1).len(), 1);
    assert!(rig.manager.switching_route(SESSION, TAB), "the move is under way");
    // Claude Code starts the turn it queued itself.
    let reply = rig.manager.on_hook(HookFrame { tab: TAB.into(), session: SESSION.into(), token: rig.token.clone(), event: "UserPromptSubmit".into(), payload: json!({ "prompt": "typed in its terminal", "source": "user" }) });
    assert_eq!(reply.output.as_ref().unwrap()["decision"], "block");
    assert!(!rig.turn_open(), "no turn runs on the old route");
    let held: Vec<String> = rig.rt.lock().unwrap().held_queue.items.iter().map(|item| item.text.clone()).collect();
    assert_eq!(held, ["sent mid-turn", "typed in its terminal"]);
    {
        let rt = rig.rt.lock().unwrap();
        let Engine::Cli(cli) = &rt.engine else { panic!("the CLI is still the old one") };
        assert!(cli.echoed.is_empty(), "nothing was typed into the old CLI");
    }
    // Asked again while under way: one move, and nothing said yet.
    rig.manager.switch_organization_routes();
    assert_eq!(rig.moves(1).len(), 1);
    assert!(rig.route_notices().is_empty());
    // Done: told once.
    rig.manager.route_switch_done(&mut rig.rt.lock().unwrap(), RouteAction::Restart, true);
    rig.manager.route_switch_done(&mut rig.rt.lock().unwrap(), RouteAction::Restart, true);
    assert_eq!(rig.route_notices(), [AFTER_TURN_LOGIN]);
    assert!(!rig.manager.switching_route(SESSION, TAB));
}

/// A move that did not happen says nothing, and the tab is not left busy.
#[test]
fn a_move_that_failed_is_not_announced() {
    let rig = Rig::new();
    rig.route(Some(RouteSwitch::SignIn), true);
    rig.manager.switch_organization_routes();
    assert_eq!(rig.moves(1).len(), 1);
    rig.manager.route_switch_done(&mut rig.rt.lock().unwrap(), RouteAction::Stop, false);
    assert!(rig.route_notices().is_empty());
    assert!(!rig.manager.switching_route(SESSION, TAB));
}

/// Prompts that reach Claude Code's own queue before the move: one the app
/// typed into it before the removal was known is held with its message,
/// which it joins once delivered, so the chat shows it once; one that came
/// with a receipt of its own (a handoff) is withdrawn and its sender told,
/// never sent again under the host's authority; a wakeup the CLI starts
/// itself is held, not dropped.
#[test]
fn prompts_already_in_the_cli_are_held_once_or_withdrawn() {
    let rig = Rig::new();
    rig.save_entry();
    rig.start_turn();
    let message = |rig: &Rig, text: &str| {
        let mut rt = rig.rt.lock().unwrap();
        let event = rig.manager.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: text.into(), images: Vec::new(), files: Vec::new(), baseline: None, queued: true, cwd: None }, None);
        event.seq
    };
    let (typed, handoff) = (message(&rig, "typed before the removal"), message(&rig, "a handoff"));
    let (sent, told) = std::sync::mpsc::channel();
    {
        let mut rt = rig.rt.lock().unwrap();
        let Engine::Cli(cli) = &mut rt.engine else { panic!("a CLI tab") };
        cli.echoed.push_back(ComposerEcho { queued: true, submitted: true, seq: typed, ..ComposerEcho::new("typed before the removal".into(), 0) });
        cli.echoed.push_back(ComposerEcho { queued: true, submitted: true, seq: handoff, receipt: Some(sent), ..ComposerEcho::new("a handoff".into(), 0) });
    }
    rig.route(Some(RouteSwitch::Login(Replacement::OrganizationLogin)), true);
    rig.manager.switch_organization_routes();
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle);
    rig.tick();
    assert_eq!(rig.moves(1).len(), 1);
    let submit = |prompt: &str, source: &str| rig.manager.on_hook(HookFrame { tab: TAB.into(), session: SESSION.into(), token: rig.token.clone(), event: "UserPromptSubmit".into(), payload: json!({ "prompt": prompt, "source": source }) });
    for (prompt, source) in [("typed before the removal", "user"), ("a handoff", "user"), ("check the build again", "loop_wakeup")] {
        assert_eq!(submit(prompt, source).output.as_ref().unwrap()["decision"], "block", "{prompt}");
    }
    assert!(!rig.turn_open(), "no turn runs on the old route");
    let held: Vec<(String, Option<u64>)> = rig.rt.lock().unwrap().held_queue.items.iter().map(|item| (item.text.clone(), item.replaces)).collect();
    assert_eq!(held, [("typed before the removal".to_string(), Some(typed)), ("check the build again".to_string(), None)]);
    assert!(told.try_recv().unwrap().is_err(), "the handoff's sender is told it did not go");
    assert!(rig.events().iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, .. } if prompt_seq == handoff)));
    assert!(!rig.events().iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, .. } if prompt_seq == typed)));
    let rt = rig.rt.lock().unwrap();
    let Engine::Cli(cli) = &rt.engine else { panic!("a CLI tab") };
    assert!(cli.echoed.is_empty(), "neither is awaited from the old CLI any more");
}

/// A sync that failed says nothing of the route: a tab marked to move keeps
/// its mark (and stays busy) until a sync that gets through answers; the
/// route applying again then clears it.
#[test]
fn a_failed_sync_keeps_the_mark_until_one_answers() {
    let rig = Rig::new();
    rig.start_turn();
    rig.route(Some(RouteSwitch::SignIn), false);
    rig.manager.switch_organization_routes();
    assert!(rig.manager.switching_route(SESSION, TAB));
    rig.route(None, false);
    rig.manager.route_stand_in.lock().unwrap().as_mut().unwrap().unsettled = true;
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle);
    rig.tick();
    rig.manager.switch_organization_routes();
    assert!(rig.manager.switching_route(SESSION, TAB), "no answer is not the route back");
    assert!(rig.moves(0).is_empty());
    rig.manager.route_stand_in.lock().unwrap().as_mut().unwrap().unsettled = false;
    rig.manager.switch_organization_routes();
    assert!(!rig.manager.switching_route(SESSION, TAB), "the route applies again");
    assert!(rig.moves(0).is_empty() && rig.route_notices().is_empty());
}

/// A settings restart already under way when the move runs starts the CLI
/// again on the login there is now: the move counts as done and is told.
/// A move that did not happen sends what was held to the agent still there.
#[test]
fn a_restart_under_way_moves_the_agent_and_a_failed_move_lets_held_go() {
    let rig = Rig::new();
    rig.route(Some(RouteSwitch::Login(Replacement::OwnRoute)), false);
    let tail = {
        let mut rt = rig.rt.lock().unwrap();
        assert_eq!(rig.manager.route_switch_now(&mut rt), Some(RouteAction::Restart));
        let Engine::Cli(cli) = &rt.engine else { panic!("a CLI tab") };
        let tail = cli.tail.clone();
        rt.restart_claim = Some(tail.clone());
        tail
    };
    assert!(rig.manager.move_cli_off_route(&rig.rt, &tail, RouteAction::Restart));
    rig.manager.route_switch_done(&mut rig.rt.lock().unwrap(), RouteAction::Restart, true);
    assert_eq!(rig.route_notices(), [OWN_ROUTE]);
    drop(rig);

    let rig = Rig::new();
    rig.save_entry();
    rig.route(Some(RouteSwitch::SignIn), true);
    rig.manager.switch_organization_routes();
    assert_eq!(rig.moves(1).len(), 1);
    assert!(rig.manager.send(SESSION, TAB, "while it moves".into(), Vec::new()).unwrap().queued);
    rig.manager.route_switch_done(&mut rig.rt.lock().unwrap(), RouteAction::Stop, false);
    let rt = rig.rt.lock().unwrap();
    assert!(!rt.switching_route());
    assert!(rt.held_queue.blocked(&rt).is_none(), "nothing holds it back from the agent still there");
}

/// The CLI side of a grant-sync outage: a tab marked to move keeps what is
/// sent to it held, says once past the wait that it is waiting and what the
/// person can do, and once a sync answers that the route applies again it
/// lets what waited go and says so.
#[test]
fn a_tab_waiting_on_failed_syncs_says_so_and_lets_go_when_answered() {
    let rig = Rig::new();
    rig.save_entry();
    rig.start_turn();
    rig.route(Some(RouteSwitch::Login(Replacement::OrganizationLogin)), false);
    rig.manager.switch_organization_routes();
    assert!(rig.manager.send(SESSION, TAB, "while it waits".into(), Vec::new()).unwrap().queued);
    rig.route(None, false);
    rig.manager.route_stand_in.lock().unwrap().as_mut().unwrap().unsettled = true;
    rig.end_turn_in_transcript();
    rig.advance(PATIENCE.settle);
    rig.tick();
    rig.manager.switch_organization_routes();
    let waiting = "TerminalX can't reach the cloud to confirm whether the organization's Claude Code route still applies to this workspace. Claude Code waits, and so does anything sent to it, rather than run on a route that may have been removed. Stop the agent to start it again on the login the workspace had last, or keep waiting.";
    assert!(!rig.notices().iter().any(|text| text == waiting), "not before the wait");
    {
        let mut rt = rig.rt.lock().unwrap();
        let since = rt.route_unsettled_since.expect("the wait is timed");
        rt.route_unsettled_since = since.checked_sub(ROUTE_ANSWER_WAIT);
    }
    rig.manager.switch_organization_routes();
    rig.manager.switch_organization_routes();
    assert_eq!(rig.notices().iter().filter(|text| *text == waiting).count(), 1);
    {
        let rt = rig.rt.lock().unwrap();
        assert!(rt.switching_route());
        assert!(matches!(rt.held_queue.blocked(&rt), Some(held::Block::WaitingForCli)), "never sent on a route that may have gone");
        assert_eq!(rt.held_queue.items.len(), 1);
    }
    rig.manager.route_stand_in.lock().unwrap().as_mut().unwrap().unsettled = false;
    rig.manager.switch_organization_routes();
    let rt = rig.rt.lock().unwrap();
    assert!(!rt.switching_route());
    assert!(rt.held_queue.blocked(&rt).is_none(), "what waited goes");
    drop(rt);
    assert!(rig.notices().iter().any(|text| text == "The cloud answered: the organization's Claude Code route still applies to this workspace, so Claude Code stays on it, and what waited goes now."));
    assert!(rig.moves(0).is_empty());
}

/// Deleting a held follow-up that stands for a message in the chat says
/// that message was not sent either.
#[test]
fn deleting_a_held_stand_in_withdraws_its_message() {
    let rig = Rig::new();
    rig.save_entry();
    rig.start_turn();
    let seq = {
        let mut rt = rig.rt.lock().unwrap();
        let event = rig.manager.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: "typed before".into(), images: Vec::new(), files: Vec::new(), baseline: None, queued: true, cwd: None }, None);
        let item = rig.manager.held_item_of_message(&rt, event.seq).expect("the host's own message");
        rig.manager.hold_item(&mut rt, item).unwrap();
        event.seq
    };
    let id = rig.rt.lock().unwrap().held_queue.items[0].id.clone();
    rig.manager.change_held(SESSION, TAB, held::Change::Delete { id }).unwrap();
    assert!(rig.rt.lock().unwrap().held_queue.items.is_empty());
    assert!(rig.events().iter().any(|event| matches!(event.payload, Payload::PromptWithdrawn { prompt_seq, .. } if prompt_seq == seq)));
}

#[test]
fn session_watch_batch_1() {
    automation_completion_waits_for_a_followup_turn_already_open();
    automation_completion_holds_the_tab_lock_through_the_transition();
    deferred_automation_keeps_tab_working_until_reconciled();
    row_status_distinguishes_live_permission_question_and_plan_and_clears_after_answer();
    row_status_keeps_a_failed_launch_through_completion_and_idle_until_work_restarts();
    a_shared_session_may_switch_to_bypass_at_the_hosts_choice();
    a_shared_session_takes_a_bypass_tab_at_the_hosts_choice();
    codex_pretool_reports_acknowledge_without_overriding_the_provider_policy();
    a_pretool_report_from_a_replaced_launch_is_not_acknowledged();
    permission_context_survives_the_hook_without_changing_tool_input();
}

#[test]
fn session_watch_batch_2() {
    a_command_run_again_while_it_waits_on_its_card_files_no_second_card();
    a_command_run_again_while_it_waits_to_leave_the_sandbox_files_no_second_card();
    a_command_run_again_with_a_reworded_justification_files_no_second_card();
    a_codex_command_asked_about_runs_outside_the_sandbox_only_when_that_is_allowed_too();
    a_denied_codex_command_run_again_is_asked_about_again();
    a_codex_step_list_is_asked_of_nobody_and_reaches_the_chat_once();
    every_other_codex_tool_is_still_asked_about();
    a_provider_sandbox_that_could_narrow_reads_keeps_discovery_on_the_card();
    codex_normalized_input_never_reuses_unguarded_turn_answers();
    execution_directory_never_falls_back_to_a_codex_session_directory();
    session_allowance_matches_the_exact_input_directory_and_tab_across_turns();
    a_codex_cmd_approval_cannot_authorize_a_different_write_in_the_same_turn();
}

#[test]
fn session_watch_batch_3() {
    claude_read_only_safety_requests_in_bypass_still_ask();
    a_claude_card_in_bypass_mode_says_claudes_safety_check_asked();
    a_prompt_sent_to_an_idle_cli_counts_as_activity_before_the_pane_draws();
    the_watcher_completes_an_automation_with_the_last_assistant_message_once();
    the_watcher_can_complete_a_turn_without_an_assistant_message();
    a_stop_hook_still_notifies_automation_when_only_a_hook_opened_the_turn();
    the_watcher_runs_a_pending_settings_restart_after_closing_the_turn();
    a_long_step_with_live_terminal_output_is_not_a_stall();
    a_hung_agent_with_no_output_and_no_events_still_raises_the_warning();
    completed_compaction_never_becomes_a_stall();
}

#[test]
fn session_watch_batch_4() {
    compaction_does_not_hide_a_real_hung_turn();
    compact_after_a_command_or_unsettled_turn_completes();
    a_repeated_compact_record_does_not_reopen_a_completed_command();
    a_queued_compact_echo_preserves_command_classification();
    completed_compaction_does_not_consume_the_next_turns_end();
    a_new_compact_request_needs_its_own_completion();
    an_unfinished_compact_command_still_warns();
    real_work_after_manual_compaction_still_warns();
    working_status_without_an_open_turn_is_not_stall_evidence();
    stall_diagnostics_identify_the_opener_without_its_content();
}

#[test]
fn session_watch_batch_5() {
    a_silent_live_turn_keeps_counting_after_the_warning();
    a_silence_warning_does_not_keep_a_dead_process_awake();
    cloud_counts_distinguish_silence_from_errors_and_unconfirmed_delivery();
    a_cli_tab_is_asked_about_its_launch_under_its_pane();
    a_silent_turn_waiting_for_approval_is_counted_separately();
    a_pane_that_never_drew_does_not_hold_the_warning_back();
    a_turn_the_transcript_completed_is_closed_instead_of_warned_about();
    a_transcript_end_waits_out_the_hooks_before_the_watcher_closes_it();
    clear_ends_its_turn_as_a_command_that_ran();
    a_transcript_end_is_acted_on_exactly_when_the_hooks_time_is_up();
}

#[test]
fn session_watch_batch_6() {
    a_raised_warning_clears_itself_when_the_terminal_shows_progress();
    a_raised_warning_clears_itself_when_the_transcript_completes_the_turn();
    a_raised_warning_does_not_outlive_a_completed_turn();
    terminal_output_does_not_clear_a_timeout_the_provider_reported();
    a_turn_a_hook_opened_is_closed_by_the_transcript_s_end_whatever_the_latch_says();
    the_last_turn_s_late_end_record_does_not_close_the_turn_after_it();
    opening_a_turn_forgets_what_the_transcript_said_about_the_one_before();
    what_a_real_pane_draws_is_what_holds_the_warning_back();
    dropping_the_last_manager_releases_its_background_watcher();
    a_model_or_effort_changed_in_the_claude_terminal_reaches_the_tab();
}

#[test]
fn session_watch_batch_7() {
    a_change_from_the_chat_is_pending_until_claude_says_it_is_running();
    claude_taking_the_command_settles_a_change_the_status_line_never_named();
    a_model_command_typed_in_the_terminal_does_not_settle_the_apps_request();
    taking_one_change_back_leaves_the_other_its_deadline();
    an_effort_the_cli_set_to_something_else_is_not_shown_as_the_one_asked_for();
    a_change_claude_turns_down_reverts_with_its_reason();
    a_change_claude_never_answers_is_taken_back();
    the_model_an_assistant_record_names_stands_in_for_a_silent_status_line();
    a_model_or_effort_changed_in_the_codex_terminal_reaches_the_tab();
    a_change_to_codex_mid_turn_is_pending_until_the_restart_that_applies_it();
}

#[test]
fn session_watch_batch_8() {
    a_change_a_headless_agent_never_answered_is_settled_when_it_exits();
    a_restart_that_did_not_put_codex_on_the_model_asked_for_says_so();
    a_restarted_tab_on_the_default_model_is_not_told_it_missed();
    clearing_codex_effort_mid_turn_still_schedules_the_restart();
    a_change_to_a_tab_that_is_not_running_is_current_at_once();
    an_agent_with_no_effort_setting_refuses_one();
    a_failed_command_in_a_running_turn_does_not_ask_for_attention();
    a_turn_whose_last_tool_failed_and_then_completes_is_completed();
    a_turn_that_ends_in_an_error_asks_for_attention();
    a_pending_permission_still_waits_for_input_after_a_failed_command();
}

#[test]
fn session_watch_batch_9() {
    a_mode_cycled_in_the_claude_terminal_reaches_the_tab_with_the_next_prompt();
    a_mode_changed_mid_turn_reaches_the_tab_with_the_next_tool_call();
    a_mode_the_app_has_no_entry_for_is_shown_as_reported();
    a_stance_changed_in_the_codex_terminal_reaches_the_tab();
    a_codex_tab_keeps_its_own_mode_under_a_stance_that_mode_launches();
    authenticated_codex_non_gating_hooks_acknowledge_without_overriding_native_policy();
    a_mode_from_the_chat_mid_turn_is_pending_until_the_restart_that_applies_it();
    asking_for_the_mode_the_tab_is_in_takes_a_waiting_change_back();
    a_mode_for_a_tab_that_is_not_running_is_current_at_once();
    bypass_chosen_in_the_terminal_is_shown_when_nothing_forbids_it();
}

#[test]
fn session_watch_batch_10() {
    a_shared_session_takes_a_switch_to_bypass_in_the_terminal_as_reported();
    no_enter_is_written_while_the_cli_is_asking_something_an_enter_would_answer();
    send_now_keeps_pending_identities_and_echo_order_after_interrupt();
    message_timestamps_preserve_source_and_first_stream_chunk_on_disk();
    transcript_message_timestamps_survive_tailing();
    compaction_admission_fences_replacement_and_reconciles_lost_owner();
    compaction_goes_on_over_a_log_that_is_cut_short_or_cannot_be_written();
    compaction_reconciliation_preserves_old_provider_after_conversation_switch();
    wait_tells_a_permission_ask_from_an_agent_that_stopped_on_an_error();
    the_observer_hears_the_readers_prompts_and_answers_and_not_the_clis_own_turns();
}

#[test]
fn session_watch_batch_11() {
    deleting_session_preserves_history_when_detached_ownership_is_unconfirmed();
    stop_retry_keeps_its_detached_launch_and_does_not_stop_a_replacement();
    relocation_refuses_unconfirmed_agent_exit_and_retains_workspace_metadata();
    startup_refuses_only_itself_while_detached_ownership_is_unconfirmed();
    restart_stop_retains_unconfirmed_launch_during_wait_and_after_failed_completion();
    restart_completion_retires_only_its_exact_current_handle();
    later_pty_confirmation_resolves_only_the_captured_batch_failure();
    confirmed_pty_stop_preserves_unrelated_tab_failure();
    a_shell_command_typed_in_the_terminal_opens_no_turn();
    a_prompt_shaped_like_a_shell_record_is_a_prompt();
}

#[test]
fn session_watch_batch_12() {
    a_shell_command_from_the_composer_settles_at_its_output();
    a_prompt_with_the_pending_commands_input_tags_is_not_its_echo();
    a_shell_command_the_agent_answers_ends_with_the_agents_turn();
    a_question_claude_code_drew_itself_has_a_card_and_is_answered_from_the_chat();
    a_question_read_the_same_on_two_passes_is_shown_while_the_pane_keeps_drawing();
    a_question_goes_with_the_cli_and_waits_behind_a_hooks_request();
    a_question_on_the_screen_is_a_turns_only_once_the_agent_has_the_message();
}

#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn active_in_flight_tool_call_on_live_process_does_not_trigger_false_timeout() {
    let rig = Rig::with_live_pane();
    rig.start_turn();

    // Start a long-running tool call (e.g. `gh pr checks --watch`) inside a live process.
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(
            &mut rt,
            Payload::ToolCallStarted {
                call_id: "tool-watch-1".into(),
                name: "Bash".into(),
                tool_type: ToolType::Shell,
                input: json!({ "command": "gh pr checks 276 --watch --interval 15" }),
                title: None,
            },
            None,
        );
        assert!(rt.has_open_tool_call());
    }

    // Even well past `PATIENCE.stall` (15 minutes), an active tool call on a
    // live process must NOT raise a false-positive `RecoveryKind::Timeout`.
    rig.advance(PATIENCE.stall * 3);
    rig.tick();
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.banner(), None);
    assert_eq!(rig.status(), TabStatus::InProgress);

    // Once the tool completes, normal silence detection resumes cleanly.
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.apply(
            &mut rt,
            Payload::ToolCallCompleted {
                call_id: "tool-watch-1".into(),
                result: ToolResult {
                    text: "all checks passed".into(),
                    is_error: false,
                    ..Default::default()
                },
            },
            None,
        );
        assert!(!rt.has_open_tool_call());
    }
    rig.stamp();

    // No false timeout before the stall limit after completion.
    rig.advance(PATIENCE.stall - MOMENT);
    rig.tick();
    assert_eq!(rig.recovery(), None);

    // Genuine silence after tool completion with no open tool still warns.
    rig.advance(MOMENT);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
}

#[cfg(unix)]
#[test]
fn handover_protects_work_for_every_structured_provider() {
    use crate::structured_chat::{provider::ProviderKind, TabStructuredState};
    use retire::WorkKind;

    let rig = Rig::new();
    let check = |expected: Option<WorkKind>| {
        let plan = rig.manager.unadoptable();
        let held = rig.manager.hold_tabs(Duration::from_secs(5), |held| held.unadoptable).unwrap();
        assert_eq!(held, plan, "the final check must catch work started after planning");
        assert_eq!(rig.manager.retire_work(), plan, "a runtime without handover also waits");
        assert_eq!(rig.manager.idle_process_roots().is_none(), expected.is_some(), "detaching must not stop active work");
        assert_eq!(plan.len(), usize::from(expected.is_some()));
        assert_eq!(plan.first().map(|work| work.kind), expected);
        if let Some(work) = plan.first() {
            assert_eq!(work.tab_id.as_deref(), Some(TAB));
            assert_eq!(work.harness.as_deref(), Some(rig.rt.lock().unwrap().harness.as_str()));
        }
    };
    for provider in ProviderKind::built_ins().into_iter().chain([ProviderKind::Acp("custom".into())]) {
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.harness = provider.as_str().into();
            rt.engine = Engine::StructuredStdio(TabStructuredState {
                session_key: format!("{SESSION}:{TAB}"), provider, provider_session_id: None,
            });
            rt.status = TabStatus::Idle;
        }
        check(None); // A prewarmed provider must not block updates forever.
        rig.rt.lock().unwrap().open_turn();
        check(Some(WorkKind::Turn));
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.turn_open = false;
            rt.status = TabStatus::Waiting;
        }
        check(Some(WorkKind::Turn));
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.status = TabStatus::Completed;
            rt.structured_active_subagents.insert("worker".into());
        }
        check(Some(WorkKind::Processes));
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.structured_active_subagents.clear();
            rt.queued.push(PendingMessage {
                message: QueuedMessage { id: "next".into(), text: "continue".into(), images: vec![] },
                privacy: None, seq: 1,
            });
        }
        check(Some(WorkKind::Prompt));
        rig.rt.lock().unwrap().queued.clear();
        check(None);
    }
}

/// Recorded from Claude Code 2.1.358 (`claude_subagent_2_1_358.provenance.json`): in one turn the main agent makes two
/// tasks and starts a sub-agent, which makes two of its own, changes the first two and lists the files.
#[test]
fn a_sub_agents_work_over_pipes_is_not_the_main_agents() {
    use crate::structured_chat::claude_stdio::ClaudeStreamParser;
    let rig = Rig::new();
    let streamed = Mutex::new(String::new());
    let mut parser = ClaudeStreamParser::new("chat");
    rig.rt.lock().unwrap().open_turn();
    for line in include_str!("structured_chat/fixtures/claude_subagent_2_1_358.jsonl").lines() {
        for event in parser.parse_line(line, 0).events {
            rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed);
        }
    }
    let calls = |whose: Option<&str>| -> Vec<String> {
        rig.events().into_iter().filter(|event| event.subagent.as_ref().map(|agent| agent.id.as_str()) == whose).filter_map(|event| match event.payload {
            Payload::ToolCallStarted { name, input, .. } => Some(format!("{name} {}", input["subject"].as_str().or(input["taskId"].as_str()).unwrap_or_default()).trim_end().to_owned()),
            _ => None,
        }).collect()
    };
    assert_eq!(calls(None), ["ToolSearch", "TaskCreate Main one", "TaskCreate Main two", "TaskUpdate 1", "Agent"]);
    assert_eq!(calls(Some("toolu_5")), ["ToolSearch", "TaskCreate Sub one", "TaskCreate Sub two", "TaskUpdate 1", "TaskUpdate 2", "Bash"]);
    // Each result stands with the call it answers.
    let results = |whose: Option<&str>| rig.events().into_iter().filter(|event| event.subagent.as_ref().map(|agent| agent.id.as_str()) == whose
        && matches!(event.payload, Payload::ToolCallCompleted { .. })).count();
    assert_eq!((results(None), results(Some("toolu_5"))), (5, 6));
    let said: Vec<String> = rig.events().into_iter().filter_map(|event| match event.payload { Payload::AssistantText { text, .. } => Some(text), _ => None }).collect();
    assert_eq!(said, ["Main ends."]);
    assert!(!rig.turn_open());
}

/// A sub-agent can go on after the turn that started it: that is no new turn of the main agent's, and its failure ends none.
#[test]
fn a_sub_agent_over_pipes_neither_opens_nor_ends_a_turn() {
    use crate::structured_chat::claude_stdio::ClaudeStreamParser;
    let rig = Rig::new();
    let streamed = Mutex::new(String::new());
    let mut parser = ClaudeStreamParser::new("chat");
    let mut read = |line: Value| for event in parser.parse_line(&line.to_string(), 0).events {
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed);
    };
    let of_sub_agent = |message: Value, error: Option<&str>| json!({ "type": "assistant", "parent_tool_use_id": "toolu_1", "message": message, "error": error });
    let call = json!({ "content": [{ "type": "tool_use", "id": "toolu_2", "name": "Read", "input": { "file_path": "README.md" } }] });
    rig.rt.lock().unwrap().open_turn();
    read(of_sub_agent(json!({ "content": [{ "type": "text", "text": "API Error: 500" }] }), Some("server_error")));
    assert!(rig.turn_open(), "its failure is its call's result");
    read(json!({ "type": "result", "subtype": "success", "is_error": false, "num_turns": 1, "result": "Started it." }));
    assert!(!rig.turn_open());
    read(of_sub_agent(call, None));
    assert!(!rig.turn_open(), "nobody asked the main agent anything");
}

#[test]
fn structured_task_reports_require_a_matching_launch_and_keep_the_command() {
    use crate::structured_chat::provider::{StructuredEvent, ToolCallStatus};
    let rig = Rig::new();
    let streamed = Mutex::new(String::new());
    let emit = |event| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed);
    let run = |name: &str, input, output: &str| {
        emit(StructuredEvent::ToolUse {
            call_id: "call".into(), name: name.into(), input, status: ToolCallStatus::Running,
        });
        emit(StructuredEvent::ToolResult {
            call_id: "call".into(), output: output.into(), is_error: false, exit_code: None,
        });
    };
    let report = "Tool is running as a background task with task id: conv/task-1\nTask Description: pnpm dev";
    run("File transcript.jsonl", json!({ "Path": "transcript.jsonl" }), &json!({"output": report}).to_string());
    run("Read", json!({ "description": "Inspect logs" }), report);
    run("execute", json!({ "command": "cat log" }), report);
    run("execute", json!({ "command": "cat log" }), &format!("Command output:\n{report}"));
    run("execute", json!({ "command": "cat log" }), &report.replace('\n', "\\n"));
    assert!(rig.rt.lock().unwrap().structured_bg_tasks.is_empty());

    run("execute", json!({ "command": "pnpm dev --host", "description": "  ", "isDaemon": true }), report);
    assert_eq!(rig.rt.lock().unwrap().structured_bg_tasks["conv/task-1"].label.as_deref(), Some("pnpm dev --host"));
    run("Read", json!({}), "Task: conv/task-1\nStatus: DONE");
    run("manage_task", json!({ "TaskId": "other" }), "Task: conv/task-1\nStatus: DONE");
    run("manage_task", json!({ "TaskId": "conv/task-1" }), "Task: conv/task-1\nStatus: RUNNING\nLog output:\nStatus: DONE");
    assert_eq!(rig.rt.lock().unwrap().structured_bg_tasks.len(), 1);
    run("manage_task", json!({ "TaskId": "conv/task-1" }), "Task: conv/task-1\nStatus: DONE");
    assert!(rig.rt.lock().unwrap().structured_bg_tasks.is_empty());

    run("execute", json!({ "isDaemon": true }), report);
    assert_eq!(rig.rt.lock().unwrap().structured_bg_tasks["conv/task-1"].label.as_deref(), Some("pnpm dev"));
    run("Run schedule", json!({ "Prompt": "Check CI" }), "Tool is running as a background task with task id: conv/task-2");
    assert_eq!(rig.rt.lock().unwrap().structured_bg_tasks["conv/task-2"].label.as_deref(), Some("Check CI"));
    run("execute", json!({ "command": "pnpm dev" }), &report.replace("task-1", "task-3"));
    assert_eq!(rig.rt.lock().unwrap().structured_bg_tasks["conv/task-3"].label.as_deref(), Some("pnpm dev"));
}

#[test]
fn a_structured_agent_refused_its_sign_in_is_ended_so_the_next_prompt_starts_signed_in() {
    use crate::structured_chat::{provider::{ProviderKind, StructuredEvent}, TabStructuredState};
    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState { session_key: format!("{SESSION}:{TAB}"), provider: ProviderKind::Claude, provider_session_id: None });
        rt.open_turn();
        rt.turn_started_at = Some(ActiveInstant::now());
    }
    let streamed = Mutex::new(String::new());
    let refused = StructuredEvent::AuthRequired { provider: "claude".into(), message: "Not logged in · Please run /login".into(), retry_attempts: 1 };
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &refused, &streamed);
    let rt = rig.rt.lock().unwrap();
    // Its process keeps the refused credential: it is ended, and the next send starts one.
    assert!(matches!(rt.engine, Engine::None));
    assert!(!rt.turn_open);
    drop(rt);
    let ends = rig.events().iter().filter(|e| matches!(e.payload, Payload::TurnCompleted { auth_failed: true, .. })).count();
    assert_eq!(ends, 1);
}

/// The team hears that the sign-in was refused, and not only that a turn failed: such an agent stays in it.
#[test]
fn a_team_hears_of_a_refused_sign_in_in_both_kinds_of_chat() {
    use crate::structured_chat::{provider::{ProviderKind, StructuredEvent}, TabStructuredState};
    use crate::swarm_board::{HeldWakeReason, SwarmManager};
    const REFUSED: &str = "Not logged in · Please run /login";
    for structured in [true, false] {
        let rig = if structured { Rig::new() } else { Rig::working(CliKind::Claude) };
        let tmp = tempfile::tempdir().unwrap();
        let team = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        assert!(rig.manager.set_swarm_host(Arc::new(crate::swarm_host::SwarmHost::new(team.clone(), Arc::new(rig.manager.clone())))));
        let id = team.register_or_get_coordinator(SESSION, TAB, tmp.path().to_string_lossy(), "Swarm", "Goal", None).unwrap().swarm_id;
        if structured {
            {
                let mut rt = rig.rt.lock().unwrap();
                rt.engine = Engine::StructuredStdio(TabStructuredState { session_key: format!("{SESSION}:{TAB}"), provider: ProviderKind::Claude, provider_session_id: None });
                rt.open_turn();
            }
            let refused = StructuredEvent::AuthRequired { provider: "claude".into(), message: REFUSED.into(), retry_attempts: 1 };
            rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &refused, &Mutex::new(String::new()));
        } else {
            // As the terminal's log has it: an error of the provider, which the last words repeat.
            let hash: [u8; 32] = Sha256::digest(REFUSED).into();
            rig.rt.lock().unwrap().provider_diagnostics.insert(hash, RecoveryKind::SignedOut);
            rig.hook("Stop", json!({ "last_assistant_message": REFUSED }));
        }
        // It is told on a thread of its own.
        let held = || team.get_member(&id, "coordinator").unwrap().unwrap().held_wake.map(|held| held.reason);
        let until = Instant::now() + Duration::from_secs(10);
        while held().is_none() && Instant::now() < until { std::thread::sleep(Duration::from_millis(20)); }
        assert_eq!(held(), Some(HeldWakeReason::SignedOut), "structured: {structured}");
    }
}

#[test]
fn a_prompt_queued_behind_a_refused_sign_in_is_not_sent_to_the_refused_agent() {
    use crate::structured_chat::{provider::{ProviderKind, StructuredEvent}, TabStructuredState};
    let rig = Rig::new();
    let engine = rig.manager.structured_chat();
    let mut agent = crate::structured_chat::tests::stand_in_agent(SESSION, None);
    agent.tab_id = TAB.into();
    engine.start_session(agent, None).unwrap();
    assert!(engine.is_alive(SESSION, TAB));
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState { session_key: format!("{SESSION}:{TAB}"), provider: ProviderKind::Claude, provider_session_id: None });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.queued.push(PendingMessage { message: QueuedMessage { id: "q1".into(), text: "next".into(), images: vec![] }, privacy: None, seq: 7 });
    }
    let refused = StructuredEvent::AuthRequired { provider: "claude".into(), message: "Not logged in · Please run /login".into(), retry_attempts: 1 };
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &refused, &Mutex::new(String::new()));
    // The refused agent was ended before the queued prompt went out. (Here the prompt then finds
    // no session to start an agent for; in the app it starts one with the sign-in there is now.)
    assert!(!engine.is_alive(SESSION, TAB));
    assert!(rig.rt.lock().unwrap().queued.is_empty());
    let _ = engine.stop_session(SESSION, TAB);
}

#[test]
fn a_structured_turn_ended_by_a_stop_signal_is_stopped_once_not_failed() {
    use crate::structured_chat::provider::StructuredEvent;
    let ends = |rig: &Rig| -> Vec<(TurnStatus, Option<u64>)> {
        rig.events().iter().filter_map(|e| match &e.payload {
            Payload::TurnCompleted { status, duration_ms, .. } => Some((*status, *duration_ms)),
            _ => None,
        }).collect()
    };
    let errors = |rig: &Rig| rig.events().iter().filter(|e| matches!(e.payload, Payload::Error { .. })).count();
    let notices = |rig: &Rig| rig.events().iter().filter(|e| matches!(&e.payload, Payload::Status { text, .. } if text == crate::structured_chat::STOPPED_TURN_NOTICE)).count();
    let exit = |rig: &Rig, code: Option<i32>| {
        let streamed = Mutex::new(String::new());
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &StructuredEvent::ProviderExited { code, stderr: String::new() }, &streamed);
    };
    let open = |rig: &Rig, ago: Duration| {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        rt.turn_started_at = Some(ActiveInstant::now().checked_sub(ago).unwrap());
    };

    // The runtime stopping the agent mid-turn (SIGTERM or SIGINT): one
    // "stopped" notice and a stopped turn, timed by the turn's own clock.
    for code in [Some(143), Some(130)] {
        let rig = Rig::new();
        open(&rig, Duration::from_secs(90));
        exit(&rig, code);
        let ends = ends(&rig);
        assert!(matches!(ends.as_slice(), [(TurnStatus::Aborted, Some(ms))] if (90_000..120_000).contains(ms)), "{code:?}: {ends:?}");
        assert_eq!((errors(&rig), notices(&rig)), (0, 1), "{code:?}");
        // Said after the turn's end, where the reader sees it, not folded inside it.
        let kinds: Vec<_> = rig.events().iter().rev().take(2).map(|e| matches!(e.payload, Payload::TurnCompleted { .. })).collect();
        assert_eq!(kinds, [false, true], "{code:?}");
    }

    // Each rig holds the test home's lock: one at a time, each dropped before the next.
    // An idle process stopped the same way had no turn to end: nothing is said.
    {
        let rig = Rig::new();
        exit(&rig, Some(143));
        assert!(ends(&rig).is_empty());
        assert_eq!((errors(&rig), notices(&rig)), (0, 0));
    }

    // A crash is still the error it was.
    {
        let rig = Rig::new();
        open(&rig, Duration::from_secs(5));
        exit(&rig, Some(1));
        assert!(matches!(ends(&rig).as_slice(), [(TurnStatus::Error, Some(_))]));
        assert_eq!((errors(&rig), notices(&rig)), (1, 0));
    }
}

#[cfg(unix)]
#[test]
fn handover_waits_for_children_and_background_tasks_after_parent_completion() {
    use crate::structured_chat::{
        claude_stdio::ClaudeStreamParser,
        provider::{ProviderKind, StructuredEvent, StructuredTurnStatus, SubagentState, ToolCallStatus},
        TabStructuredState,
    };
    let rig = Rig::new();
    let streamed = Mutex::new(String::new());
    let emit = |event: StructuredEvent| {
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed);
    };
    let start = |provider: ProviderKind| {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: format!("{SESSION}:{TAB}"), provider, provider_session_id: None,
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    };
    let finish = || emit(StructuredEvent::TurnCompleted {
        turn_id: None, status: StructuredTurnStatus::Completed, final_text: None, usage: None,
    });
    let child = |state| emit(StructuredEvent::SubagentUpdate {
        child_id: "worker".into(), label: None, state, tokens: None, error: None,
    });
    start(ProviderKind::Antigravity);
    child(SubagentState::Working);
    finish();
    assert_eq!(rig.manager.unadoptable()[0].kind, retire::WorkKind::Processes);
    child(SubagentState::Completed);
    assert!(rig.manager.unadoptable().is_empty());

    let mut parser = ClaudeStreamParser::new("test");
    let mut notify = |subtype: &str| {
        let frame = json!({"type":"system", "subtype":subtype, "task_id":"task", "tool_use_id":"call"});
        let parsed = parser.parse_value(&frame, 0);
        assert_eq!(parsed.events.len(), 1);
        for event in parsed.events { emit(event); }
    };
    for native in [false, true] {
        start(ProviderKind::Claude);
        emit(StructuredEvent::ToolUse {
            call_id: "call".into(), name: "Bash".into(),
            input: json!({"run_in_background":true}), status: ToolCallStatus::Running,
        });
        if native { notify("task_started"); }
        emit(StructuredEvent::ToolResult {
            call_id: "call".into(), is_error: false, exit_code: None,
            output: "Tool is running as a background task with task id: task".into(),
        });
        finish();
        assert_eq!(rig.rt.lock().unwrap().structured_bg_tasks.len(), 1);
        assert_eq!(rig.manager.unadoptable()[0].kind, retire::WorkKind::Processes);
        if native {
            notify("task_notification");
        } else {
            emit(StructuredEvent::ToolUse {
                call_id: "poll".into(), name: "manage_task".into(),
                input: json!({"TaskId":"task"}), status: ToolCallStatus::Running,
            });
            emit(StructuredEvent::ToolResult {
                call_id: "poll".into(), is_error: false, exit_code: None,
                output: "Task: task\nStatus: DONE".into(),
            });
            assert!(rig.rt.lock().unwrap().structured_bg_tasks.is_empty());
            // The reactive ToolUse reopened the turn until its TurnCompleted lands (#2001).
            finish();
        }
        assert!(rig.manager.unadoptable().is_empty());
    }
}

#[cfg(unix)]
#[test]
fn confirmed_codex_turn_does_not_timeout_on_silence_while_unconfirmed_warm_server_does() {
    use crate::structured_chat::{provider::{ProviderKind, StructuredEvent}, TabStructuredState};

    let rig = Rig::of(CliKind::Codex, "");
    let engine = &rig.manager.structured_chat;
    // The server opens a thread first, then confirms the turn and runs a tool.
    let script = r#"
        while IFS= read -r line; do
            case "$line" in
                *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
                *'"method":"thread/start"'*) echo '{"id":2,"result":{"thread":{"id":"thread"}}}' ;;
                *'"method":"turn/start"'*)
                    echo '{"method":"turn/started","params":{"threadId":"thread","turn":{"id":"turn"}}}'
                    echo '{"method":"item/started","params":{"threadId":"thread","item":{"type":"commandExecution","id":"tool"}}}'
                    echo '{"method":"item/completed","params":{"threadId":"thread","item":{"type":"commandExecution","id":"tool","status":"completed"}}}'
                    ;;
            esac
        done
    "#;
    let config = serde_json::from_value(json!({
        "sessionId": SESSION, "tabId": TAB, "provider": "codex", "cwd": rig._dir.path(),
        "binary": "/bin/sh", "extraArgs": ["-c", script]
    })).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let info = engine.start_session(config, Some(Arc::new(move |ev| {
        let _ = tx.send(ev.event.clone());
    }))).unwrap();
    let receive = || rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(matches!(receive(), StructuredEvent::TurnStarted { turn_id: None, .. }));
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: info.session_key, provider: ProviderKind::Codex, provider_session_id: Some("thread".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    rig.now.set(Instant::now());
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.banner(), Some(RecoveryKind::Timeout), "a warm server with no confirmed turn still times out");
    assert_eq!(rig.counts(), (0, 0), "an unconfirmed warm-server timeout must not hold cloud compute");

    engine.send_prompt(SESSION, TAB, "check").unwrap();
    let streamed = Mutex::new(String::new());
    loop {
        let event = receive();
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed);
        if matches!(event, StructuredEvent::ToolResult { .. }) { break; }
    }
    assert!(!rig.rt.lock().unwrap().has_open_tool_call());
    assert_eq!(rig.banner(), None, "new work clears the prior warning");
    // Once confirmed live, Codex owns its turn lifecycle: long silent reasoning
    // or compaction past 5m, 10m, or 60m must never trigger a false timeout banner.
    let last_output = rig.rt.lock().unwrap().last_activity;
    for quiet in [
        Duration::from_secs(343),
        PATIENCE.stall * 2,
        crate::cloud_activity::MAX_TURN_SILENCE + MOMENT,
    ] {
        rig.now.set(last_output + quiet);
        rig.tick();
        assert_eq!(rig.banner(), None, "confirmed live Codex turn must not warn after {quiet:?}");
        assert_eq!(rig.status(), TabStatus::InProgress);
        assert!(rig.turn_open());
    }
    // Cloud VM compute budget still stops counting the silent turn after 60m.
    assert_eq!(rig.counts(), (0, 0), "cloud idle-suspend budget still expires at MAX_TURN_SILENCE");
    engine.shutdown_all();
}

#[cfg(unix)]
#[test]
fn live_claude_structured_stdio_turn_does_not_timeout_on_silence() {
    use crate::structured_chat::{provider::{ProviderKind, StructuredEvent}, TabStructuredState};

    let rig = Rig::of(CliKind::Claude, "");
    let engine = &rig.manager.structured_chat;
    // Stay silent until a prompt arrives, then emit `system/init` and stay silent
    // to verify both bounded startup fallback and unbounded confirmed-turn silence.
    let script = r#"
        while IFS= read -r line; do
            case "$line" in
                *'"type":"user"'*) echo '{"type":"system","subtype":"init","session_id":"claude-sess"}' ;;
            esac
        done
    "#;
    let config = serde_json::from_value(json!({
        "sessionId": SESSION, "tabId": TAB, "provider": "claude", "cwd": rig._dir.path(),
        "binary": "/bin/sh", "extraArgs": ["-c", script]
    })).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let info = engine.start_session(config, Some(Arc::new(move |ev| {
        let _ = tx.send(ev.event.clone());
    }))).unwrap();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: info.session_key,
            provider: ProviderKind::Claude,
            provider_session_id: None,
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }

    // Before `system/init` confirms startup, a hung Claude process still warns at 5m.
    rig.now.set(Instant::now());
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout), "hung startup before system/init still times out");
    assert_eq!(rig.counts(), (0, 0), "unconfirmed Claude startup timeout must not hold cloud compute");

    // Once a prompt is sent and Claude emits `system/init`, the turn is confirmed live.
    engine.send_prompt(SESSION, TAB, "think deeply").unwrap();
    let init_ev = rx.recv_timeout(Duration::from_secs(5)).expect("session init");
    assert!(matches!(init_ev, StructuredEvent::TurnStarted { .. }));
    let streamed = Mutex::new(String::new());
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &init_ev, &streamed);
    assert_eq!(rig.recovery(), None, "system/init clears prior startup warning");
    assert_eq!(rig.status(), TabStatus::InProgress);

    let last_output = engine.last_activity(SESSION, TAB).unwrap().max(rig.rt.lock().unwrap().last_activity);
    for quiet in [
        PATIENCE.stall,
        PATIENCE.stall * 2,
        crate::cloud_activity::MAX_TURN_SILENCE + MOMENT,
    ] {
        rig.now.set(last_output + quiet);
        rig.tick();
        assert_eq!(rig.recovery(), None, "live Claude structured turn must not timeout after {quiet:?}");
        assert_eq!(rig.banner(), None);
        assert_eq!(rig.status(), TabStatus::InProgress);
        assert!(rig.turn_open());
    }
    assert_eq!(rig.counts(), (0, 0), "cloud idle-suspend budget still expires at MAX_TURN_SILENCE");
    engine.shutdown_all();
}

#[cfg(unix)]
#[test]
fn live_antigravity_turn_never_times_out_on_silence() {
    use std::os::unix::fs::PermissionsExt;
    use crate::structured_chat::{provider::{ProviderKind, StructuredEvent, SubagentState}, TabStructuredState};

    let rig = Rig::of(CliKind::Claude, "");
    let engine = &rig.manager.structured_chat;
    let fake_agy = rig._dir.path().join("fake-agy");
    std::fs::write(&fake_agy, r#"#!/bin/sh
while IFS= read -r line; do
    case "$line" in
        *'"method":"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}' ;;
        *'"method":"session/new"'*) echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-sess"}}' ;;
        *'"method":"session/prompt"'*analyze*|*analyze*'"method":"session/prompt"'*)
            first=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
            echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-sess","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"starting"}}}}'
            ;;
        *'"method":"session/prompt"'*)
            second=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
            for id in $first $second; do
                echo '{"jsonrpc":"2.0","id":'$id',"result":{"stopReason":"end_turn"}}'
            done
            echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-sess","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"one worker is done"}}}}'
            ;;
    esac
done
"#).unwrap();
    std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o755)).unwrap();
    let config = serde_json::from_value(json!({
        "sessionId": SESSION, "tabId": TAB, "provider": "antigravity", "cwd": rig._dir.path(),
        "binary": fake_agy
    })).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let info = engine.start_session(config, Some(Arc::new(move |ev| {
        let _ = tx.send(ev.event.clone());
    }))).unwrap();
    // Wait for the async `initialize` -> `session/new` handshake before dispatching.
    assert!(matches!(rx.recv_timeout(Duration::from_secs(5)).expect("session/new TurnStarted"), StructuredEvent::TurnStarted { .. }));
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: info.session_key,
            provider: ProviderKind::Antigravity,
            provider_session_id: Some("agy-sess".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    // Dispatch a real `session/prompt` and wait for its first update so `last_activity` is settled.
    engine.send_prompt(SESSION, TAB, "analyze").unwrap();
    let first_ev = rx.recv_timeout(Duration::from_secs(5)).expect("prompt thought chunk");
    let streamed = Mutex::new(String::new());
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &first_ev, &streamed);

    let stays_working = |what: &str| {
        let last_output = engine.last_activity(SESSION, TAB).unwrap().max(rig.rt.lock().unwrap().last_activity);
        for quiet in [PATIENCE.stall, Duration::from_secs(15 * 60), crate::cloud_activity::MAX_TURN_SILENCE + MOMENT] {
            rig.now.set(last_output + quiet + MOMENT);
            rig.tick();
            assert_eq!(rig.recovery(), None, "{what} must not time out after {quiet:?}");
            assert_eq!(rig.banner(), None);
            assert_eq!(rig.status(), TabStatus::InProgress);
            assert!(rig.turn_open());
        }
        assert_eq!(rig.counts(), (0, 0), "cloud idle-suspend budget still expires at MAX_TURN_SILENCE");
    };
    stays_working("a prompt in flight");

    // The prompts settle, then a background worker's report reopens the turn
    // with no prompt in flight.
    let handle = |event: &StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, event, &streamed);
    engine.send_prompt(SESSION, TAB, "report").unwrap();
    loop {
        let event = rx.recv_timeout(Duration::from_secs(5)).expect("settled turn, then a worker's report");
        handle(&event);
        match event {
            StructuredEvent::TurnCompleted { .. } => assert!(!rig.turn_open()),
            StructuredEvent::TokenDelta { .. } => break,
            _ => {}
        }
    }
    assert!(rig.turn_open());
    assert!(!engine.has_confirmed_live_turn(SESSION, TAB));

    // The agent waits on its other worker in silence.
    let other_worker = |state| handle(&StructuredEvent::SubagentUpdate {
        child_id: "other".into(), label: None, state, tokens: None, error: None,
    });
    other_worker(SubagentState::Working);
    stays_working("a turn waiting on a worker");

    // With nothing left to wait for, no frame says the turn is over: it ends
    // quietly, and what the agent said is kept.
    other_worker(SubagentState::Completed);
    let quiet_since = rig.rt.lock().unwrap().last_activity.max(engine.last_activity(SESSION, TAB).unwrap());
    rig.now.set(quiet_since + PATIENCE.stall - MOMENT);
    rig.tick();
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err(), "not before it has been quiet for long");
    rig.now.set(quiet_since + PATIENCE.stall);
    rig.tick();
    let end = rx.recv_timeout(Duration::from_secs(5)).expect("the idle turn's end");
    assert!(matches!(end, StructuredEvent::TurnCompleted { .. }));
    handle(&end);
    assert!(!rig.turn_open());
    assert_eq!(rig.status(), TabStatus::Completed);
    assert_eq!((rig.recovery(), rig.banner()), (None, None));
    assert!(serde_json::to_string(&rig.events().iter().map(|event| &event.payload).collect::<Vec<_>>()).unwrap().contains("one worker is done"));

    // An agent that is gone without a word, mid-turn, is still reported.
    handle(&StructuredEvent::TokenDelta { text: "more".into(), block_id: None });
    engine.shutdown_all();
    let gone = rig.rt.lock().unwrap().last_activity;
    rig.now.set(gone + PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
}

/// A process that exited without a word leaves its turn open. The one started
/// for the next message has done nothing in it yet, so its silence is reported.
#[cfg(unix)]
#[test]
fn a_new_process_does_not_inherit_the_work_of_the_one_before() {
    use std::os::unix::fs::PermissionsExt;
    let rig = Rig::of(CliKind::Claude, "");
    let program = rig._dir.path().join("claude");
    std::fs::write(&program, "#!/bin/sh\nwhile IFS= read -r line; do :; done\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let _claude = claude::pty::claude_program_for_tests(program);
    index::save(&[serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(), "title": "Restart",
        "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "transport": "structuredStdio", "created": index::now() }]
    })).unwrap()]).unwrap();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::None;
        rt.open_turn();
        rt.agent_worked_in_turn = true;
        rt.open_tool_calls.insert("lost".into());
        rt.structured_active_subagents.insert("lost".into());
    }
    rig.manager.send(SESSION, TAB, "go on".into(), Vec::new()).unwrap();
    assert!(rig.manager.structured_chat.is_alive(SESSION, TAB));
    let sent = rig.rt.lock().unwrap().last_activity.max(rig.manager.structured_chat.last_activity(SESSION, TAB).unwrap());
    rig.now.set(sent + PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    rig.manager.structured_chat.shutdown_all();
}

#[test]
fn structured_stdio_progress_refreshes_activity_and_clears_timeout_banner() {
    use crate::structured_chat::provider::{ProviderKind, StructuredEvent, ToolCallStatus};
    use crate::structured_chat::TabStructuredState;

    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: format!("{SESSION}:{TAB}"),
            provider: ProviderKind::Antigravity,
            provider_session_id: Some("psid-1".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }

    let streamed = Mutex::new(String::new());

    // Simulate a turn running longer than 5 minutes while emitting structured events.
    // Backdate `last_activity` to just past `PATIENCE.stall`, then emit live progress:
    // `handle_structured_stdio_event` must refresh `last_activity` so `watch_tabs`
    // does NOT fire a false timeout.
    for ev in [
        StructuredEvent::TokenDelta { text: "Checking PR...".into(), block_id: Some("b1".into()) },
        StructuredEvent::ThinkingDelta { text: "waiting for checks".into(), block_id: Some("b1".into()) },
        StructuredEvent::ToolUse {
            call_id: "tc-1".into(),
            name: "run_command".into(),
            input: json!({ "command": "gh pr checks 276 --watch --interval 15" }),
            status: ToolCallStatus::Running,
        },
        StructuredEvent::CommandOutputDelta {
            call_id: "tc-1".into(),
            chunk: "check 1 pending\n".into(),
        },
        StructuredEvent::ToolResult {
            call_id: "tc-1".into(),
            output: "all checks passed".into(),
            is_error: false,
            exit_code: Some(0),
        },
    ] {
        rig.rt.lock().unwrap().last_activity = Instant::now() - PATIENCE.stall - Duration::from_secs(5);
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &ev, &streamed);
        rig.manager.watch_tabs(PATIENCE, Instant::now(), |_| None);
        assert_eq!(rig.recovery(), None, "live structured event must prevent timeout: {ev:?}");
        assert_eq!(rig.status(), TabStatus::InProgress, "tab stays InProgress: {ev:?}");
    }

    // Now verify that if `RecoveryKind::Timeout` WAS raised, ANY subsequent
    // real progress event automatically clears the recovery state & banner.
    let clearing_events = [
        StructuredEvent::ToolUse {
            call_id: "tc-clear-1".into(),
            name: "run_command".into(),
            input: json!({ "command": "echo hi" }),
            status: ToolCallStatus::Running,
        },
        StructuredEvent::ToolResult {
            call_id: "tc-clear-1".into(),
            output: "hi".into(),
            is_error: false,
            exit_code: Some(0),
        },
        StructuredEvent::TokenDelta { text: "Still working".into(), block_id: Some("b2".into()) },
        StructuredEvent::ThinkingDelta { text: "analyzing".into(), block_id: Some("b2".into()) },
        StructuredEvent::CommandOutputDelta {
            call_id: "tc-clear-2".into(),
            chunk: "output line\n".into(),
        },
    ];
    for ev in clearing_events {
        let stale_now = rig.rt.lock().unwrap().last_activity + PATIENCE.stall;
        rig.manager.watch_tabs(PATIENCE, stale_now, |_| None);
        assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
        assert_eq!(rig.banner(), Some(RecoveryKind::Timeout));
        assert_eq!(rig.status(), TabStatus::Waiting);

        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &ev, &streamed);
        assert_eq!(rig.recovery(), None, "progress event must clear Timeout recovery: {ev:?}");
        assert_eq!(rig.banner(), None, "progress event must clear Timeout banner in log: {ev:?}");
        assert_eq!(rig.status(), TabStatus::InProgress, "progress event must restore InProgress: {ev:?}");
    }
}

#[test]
fn assistant_text_and_tool_events_clear_active_timeout_recovery() {
    let rig = Rig::new();
    rig.start_turn();

    let payloads = [
        Payload::ToolCallStarted {
            call_id: "c1".into(),
            name: "Bash".into(),
            tool_type: ToolType::Shell,
            input: json!({ "command": "ls" }),
            title: None,
        },
        Payload::ToolCallCompleted {
            call_id: "c1".into(),
            result: ToolResult::default(),
        },
        Payload::AssistantText { block: None, text: "Continuing work".into() },
        Payload::Delta(Delta::TextDelta {
            block: BlockRef { message_id: "m1".into(), index: 0 },
            text: "stream chunk".into(),
        }),
        Payload::Delta(Delta::ThinkingDelta {
            block: BlockRef { message_id: "m1".into(), index: 0 },
            text: "thinking chunk".into(),
        }),
    ];

    for payload in payloads {
        rig.advance(PATIENCE.stall);
        rig.tick();
        assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
        assert_eq!(rig.banner(), Some(RecoveryKind::Timeout));

        {
            let mut rt = rig.rt.lock().unwrap();
            rig.manager.apply(&mut rt, payload.clone(), None);
        }
        rig.stamp();
        assert_eq!(rig.recovery(), None, "payload must clear Timeout recovery: {payload:?}");
        assert_eq!(rig.banner(), None, "payload must clear Timeout banner in log: {payload:?}");
        assert_eq!(rig.status(), TabStatus::InProgress);
    }
}

#[test]
fn structured_stdio_assistant_message_clears_streamed_text_and_persists_before_tool() {
    use crate::structured_chat::provider::{
        ProviderKind, StructuredEvent, StructuredTurnStatus, ToolCallStatus,
    };
    use crate::structured_chat::TabStructuredState;

    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: format!("{SESSION}:{TAB}"),
            provider: ProviderKind::Antigravity,
            provider_session_id: Some("psid-interleave".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }

    let streamed = Mutex::new(String::new());
    for ev in [
        StructuredEvent::TokenDelta {
            text: "Checking package.json...".into(),
            block_id: Some("acp-m1".into()),
        },
        StructuredEvent::AssistantMessage {
            text: "Checking package.json...".into(),
            block_id: Some("acp-m1".into()),
        },
        StructuredEvent::ToolUse {
            call_id: "tc-interleave-1".into(),
            name: "execute".into(),
            input: json!({ "command": "git status" }),
            status: ToolCallStatus::Running,
        },
        StructuredEvent::ToolResult {
            call_id: "tc-interleave-1".into(),
            output: "clean".into(),
            is_error: false,
            exit_code: Some(0),
        },
        StructuredEvent::TurnCompleted {
            turn_id: None,
            status: StructuredTurnStatus::Completed,
            final_text: None,
            usage: None,
        },
    ] {
        rig.manager
            .handle_structured_stdio_event(&rig.rt, SESSION, TAB, &ev, &streamed);
    }

    let persisted = rig.events();
    let assistant_pos = persisted
        .iter()
        .position(|e| matches!(&e.payload, Payload::AssistantText { text, .. } if text == "Checking package.json..."))
        .expect("pre-tool AssistantText must be persisted");
    let tool_pos = persisted
        .iter()
        .position(|e| matches!(&e.payload, Payload::ToolCallStarted { call_id, .. } if call_id == "tc-interleave-1"))
        .expect("ToolCallStarted must be persisted");
    assert!(
        assistant_pos < tool_pos,
        "pre-tool AssistantText must appear before ToolCallStarted in persisted log"
    );
    let completed = persisted
        .iter()
        .find_map(|e| match &e.payload {
            Payload::TurnCompleted { final_text, .. } => Some(final_text.clone()),
            _ => None,
        })
        .expect("TurnCompleted must be persisted");
    assert_eq!(
        completed, None,
        "already-committed pre-tool text must not leak back into TurnCompleted.final_text"
    );
}

fn codex_automation_entry(rig: &Rig, cwd: &Path) -> index::SessionEntry {
    serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": cwd,
        "title": "Build Automation", "created": index::now(), "modified": index::now(),
        "automation": { "id": "build", "name": "Build", "runId": "run", "runNumber": 29 },
        "tabs": [{ "id": TAB, "harness": "codex", "transport": "structuredStdio", "created": index::now() }]
    })).unwrap()
}

#[test]
fn codex_automation_manual_edit_waits_for_a_decision() {
    let cwd = fixture_paths("/workspace/app");
    let (card, _) = permission_card(CliKind::Codex, "manual", "PreToolUse", json!({
        "cwd": cwd, "tool_name": "Bash",
        "tool_input": { "command": "echo change > file.txt", "workdir": cwd }
    }), Decision::Deny);
    assert_eq!(card["reason"], "Approval is required because this session is set to Ask every time.");
}

#[cfg(unix)]
#[test]
fn codex_automation_fails_if_the_server_exits_before_opening_the_thread() {
    use std::os::unix::fs::PermissionsExt;
    let rig = Rig::of(CliKind::Codex, "");
    let entry = codex_automation_entry(&rig, rig._dir.path());
    let ((provider, session_key, mut config, callback), _, _, token) =
        rig.manager.prepare_structured_stdio_launch_with_minted(&rig.rt, &entry, entry.tab(TAB).unwrap()).unwrap();
    let binary = rig._dir.path().join("codex-fixture");
    // Accept initialize and thread/start, then exit only after the first prompt
    // is queued. No stall watcher or configured run timeout is involved.
    std::fs::write(&binary, r#"#!/bin/sh
read -r init
echo '{"id":1,"result":{}}'
read -r initialized
read -r thread
while [ ! -f exit-now ] && [ -f codex-fixture ]; do sleep 0.05; done
exit 1
"#).unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
    config.binary = Some(binary);
    let engine = rig.manager.structured_chat();
    engine.start_session(config, Some(callback)).unwrap();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(crate::structured_chat::TabStructuredState {
            session_key, provider, provider_session_id: None,
        });
        // As a start does: events of any other launch are not this tab's.
        rt.structured_callback_token = Some(token);
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    engine.send_prompt(SESSION, TAB, "Build").unwrap();
    // Simulate another tab's pool sweep detecting death before the stdout
    // reader reaches EOF. Eviction must not suppress this turn's failure.
    let evicted = engine.codex_pool().evict_idle_at(Instant::now(), |_| false);
    assert_eq!(evicted.len(), 1);
    evicted[0].retire();
    std::fs::write(rig._dir.path().join("exit-now"), "").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while rig.observer.failed.lock().unwrap().is_empty() {
        assert!(Instant::now() < deadline, "the pending run never received a failure");
        std::thread::sleep(MOMENT);
    }
    assert_eq!(rig.observer.failed.lock().unwrap().len(), 1);
    assert!(!rig.rt.lock().unwrap().turn_open);
    assert!(rig.observer.completed.lock().unwrap().is_empty());
}

#[test]
fn every_codex_chat_says_of_the_project_what_holds_for_this_start() {
    let rig = Rig::of(CliKind::Codex, "");
    let cwd = rig._dir.path().join(".raccoon").join("build run's workspace");
    std::fs::create_dir_all(&cwd).unwrap();
    let path = crate::paths::canonicalize(&cwd).unwrap();
    let said = |entry: &index::SessionEntry| {
        let (_, _, config, _) = rig.manager.prepare_structured_stdio_launch(&rig.rt, entry, entry.tab(TAB).unwrap());
        let cmd = crate::structured_chat::codex_pool::build_codex_app_server_command(&config);
        let args: Vec<_> = cmd.get_args().map(|arg| arg.to_str().unwrap().to_owned()).collect();
        let word = args.windows(2).filter(|pair| pair[0] == "-c" && pair[1].starts_with("projects=")).map(|pair| pair[1].parse::<toml::Table>().unwrap()).collect::<Vec<_>>();
        assert_eq!(word.len(), 1, "said once at every start: {args:?}");
        assert_eq!(args.iter().filter(|arg| *arg == "tools.update_plan.enabled=true").count(), 1, "its plan tool: {args:?}");
        word[0]["projects"][path.to_str().unwrap()]["trust_level"].as_str().unwrap().to_owned()
    };
    let of_an_automation = codex_automation_entry(&rig, &cwd);
    // A ticket's reviewer is a later chat of the same session.
    let mut later = of_an_automation.clone();
    let mut author = later.tabs[0].clone();
    author.id = "the-author".into();
    later.tabs.insert(0, author);
    let mut taken_up = later.clone();
    taken_up.tabs[1].provider_session_id = Some("0199aaaa-0000-7000-8000-000000000000".into());
    let mut a_persons = of_an_automation.clone();
    a_persons.automation = None;
    let chats = [("an automation's", &of_an_automation), ("a later one of it", &later), ("one taken up again", &taken_up), ("a person's", &a_persons)];
    let all = |level: &str, why: &str| for (whose, entry) in &chats { assert_eq!(said(entry), level, "{whose}: {why}"); };
    let lines = || rig.events().iter().filter(|event| matches!(&event.payload, Payload::Status { text, .. } if text == codex::project::NOT_USED)).count();
    // Nobody may be reading a run's chats: its record says it too, once.
    crate::issue_pipeline::store::insert(&serde_json::from_value(json!({
        "id": "p1", "created": index::now(), "modified": index::now(), "projectPath": rig._dir.path(), "branch": "raccoon/7",
        "author": { "sessionId": SESSION, "tabId": TAB }, "stage": "work", "state": "working", "maxRounds": 3, "events": [],
    })).unwrap()).unwrap();
    let recorded = || crate::issue_pipeline::store::get("p1").unwrap().events.iter().filter(|event| event.kind == "projectSettings" && event.message == codex::project::NOT_USED_IN_A_RUN).count();

    all("trusted", "it brings nothing for Codex, and its AGENTS.md is read");
    assert_eq!((lines(), recorded()), (0, 0));
    std::fs::create_dir(cwd.join(".codex")).unwrap();
    std::fs::write(cwd.join(".codex/config.toml"), "model = 'a'").unwrap();
    all("untrusted", "nobody approved what it brings");
    assert_eq!((lines(), recorded()), (1, 1), "said once, not at every start");
    crate::store::configuration::approve_agent_trust(&cwd).unwrap();
    all("trusted", "an approval given before goes on counting");
    std::fs::write(cwd.join(".codex/config.toml"), "model = 'changed'").unwrap();
    all("untrusted", "what was approved has changed");
    assert_eq!((lines(), recorded()), (2, 1), "and said anew in the chat");
}

#[test]
fn active_instant_excludes_sleep_and_advances_monotonically() {
    let start = ActiveInstant::now();
    std::thread::sleep(Duration::from_millis(15));
    let elapsed = start.elapsed();
    assert!(elapsed >= Duration::from_millis(10), "active clock should advance: {elapsed:?}");
    let backdated = start.checked_sub(Duration::from_secs(5));
    assert!(backdated.is_some());
    assert!(start.saturating_duration_since(backdated.unwrap()) >= Duration::from_secs(5));
    #[cfg(windows)]
    {
        // Unbiased interrupt ticks exclude OS sleep: a 3-second active span
        // (30_000_000 x 100ns ticks) reports 3s regardless of wall-clock sleep.
        let t0 = ActiveInstant::from_ticks_100ns(1_000_000_000);
        let t1 = ActiveInstant::from_ticks_100ns(1_030_000_000);
        assert_eq!(t1.saturating_duration_since(t0), Duration::from_secs(3));
    }
}

#[test]
fn send_structured_stdio_broadcasts_in_progress_immediately_before_spawn_and_rolls_back_on_error() {
    let rig = Rig::new();
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION,
        "projectPath": rig._dir.path(),
        "cwd": rig._dir.path(),
        "title": "Hello World",
        "created": index::now(),
        "modified": index::now(),
        "tabs": [{
            "id": TAB,
            "harness": "nonexistent-acp-test-binary-xyz",
            "transport": "structuredStdio",
            "created": index::now()
        }]
    }))
    .unwrap();
    let tab = entry.tab(TAB).unwrap().clone();
    index::save(std::slice::from_ref(&entry)).unwrap();

    let statuses = Arc::new(Mutex::new(Vec::<String>::new()));
    let statuses_cb = Arc::clone(&statuses);
    rig.manager.sink.listen(
        "tab_status",
        Box::new(move |payload| {
            if let Ok(ev) = serde_json::from_str::<serde_json::Value>(payload) {
                if ev["sessionId"].as_str() == Some(SESSION) && ev["tabId"].as_str() == Some(TAB) {
                    if let Some(status) = ev["status"].as_str() {
                        statuses_cb.lock().unwrap().push(status.to_string());
                    }
                }
            }
        }),
    );

    let rt = rig.rt.lock().unwrap();
    let prompt = PromptText {
        request_id: None,
        collaboration: None,
        hold_if_busy: None,
        mobile: None,
        shared_connection: None,
        author: None,
        bot: None,
        agent: "hello".into(),
        display: "hello".into(),
        files: Vec::new(),
    };
    let result = rig.manager.send_structured_stdio(
        rt,
        &rig.rt,
        &entry,
        &tab,
        prompt,
        Vec::new(),
        Vec::new(),
        None,
        None,
        false,
    );
    assert!(result.is_err(), "spawning nonexistent binary should fail");

    let observed = statuses.lock().unwrap().clone();
    assert_eq!(
        observed,
        vec!["in_progress".to_string(), "idle".to_string()],
        "must broadcast InProgress immediately before spawn and roll back to Idle on failure"
    );
    assert_eq!(rig.status(), TabStatus::Idle);
    assert!(!rig.rt.lock().unwrap().turn_open);
}

#[cfg_attr(windows, ignore = "runs a POSIX command in a live pane")]
#[test]
fn watch_tabs_does_not_timeout_while_structured_subagents_are_working() {
    use crate::structured_chat::provider::{StructuredEvent, SubagentState};

    let rig = Rig::with_live_pane();
    rig.start_turn();

    let streamed = Mutex::new(String::new());
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::SubagentUpdate {
            child_id: "sub-1".into(),
            label: Some("PR #379 reviewer".into()),
            state: SubagentState::Working,
            tokens: None,
            error: None,
        },
        &streamed,
    );
    assert!(rig.rt.lock().unwrap().structured_active_subagents.contains("sub-1"));

    // Even well past `PATIENCE.stall` while parallel subagents are actively working
    // on a live process, `watch_tabs` must NOT raise a false Timeout banner.
    rig.advance(PATIENCE.stall * 3);
    rig.tick();
    assert_eq!(rig.recovery(), None, "active working subagent must prevent false Timeout");

    // Once the subagent completes and the turn goes quiet past PATIENCE.stall, Timeout can fire normally.
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::SubagentUpdate {
            child_id: "sub-1".into(),
            label: Some("PR #379 reviewer".into()),
            state: SubagentState::Completed,
            tokens: None,
            error: None,
        },
        &streamed,
    );
    assert!(rig.rt.lock().unwrap().structured_active_subagents.is_empty());
    rig.stamp();
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
}

#[test]
fn mcp_question_nobody_answers_times_out_and_lapses_the_card() {
    let rig = Rig::new();
    let outcome = rig
        .manager
        .ask_mcp_question(SESSION, TAB, json!({"questions":[{"question":"Ship it?","header":"Release","options":[],"multiSelect":false}]}), Duration::from_millis(20))
        .unwrap();
    assert_eq!(outcome, McpQuestionOutcome::TimedOut);
    assert!(rig.rt.lock().unwrap().pending.is_empty());
    assert!(rig.events().iter().any(|event| matches!(&event.payload, Payload::PermissionDecided { label, allowed: false, .. } if label == "Lapsed")));
}

#[test]
fn mcp_question_skipped_with_no_answers_is_skipped_on_the_card_and_for_the_agent() {
    let rig = Rig::new();
    let manager = rig.manager.clone();
    let asking = std::thread::spawn(move || {
        manager.ask_mcp_question(SESSION, TAB, json!({"questions":[{"question":"Ship it?","header":"Release","options":[],"multiSelect":false}]}), Duration::from_secs(10))
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(Instant::now() < deadline, "the question must be published");
        std::thread::sleep(MOMENT);
    };
    // Skip sends an empty answer set, as it always has.
    rig.manager.answer_questions_with_mobile(SESSION, TAB, &request, HashMap::new(), None).unwrap();
    assert_eq!(asking.join().unwrap().unwrap(), McpQuestionOutcome::Skipped);
    assert!(rig.events().iter().any(|event| matches!(&event.payload, Payload::PermissionDecided { request_id, label, .. } if *request_id == request && label == "Skipped")));
}

#[test]
fn mcp_question_answered_just_after_the_wait_runs_out_is_answered() {
    let rig = Rig::new();
    let manager = rig.manager.clone();
    let asking = std::thread::spawn(move || {
        manager.ask_mcp_question(SESSION, TAB, json!({"questions":[{"question":"Ship it?","header":"Release","options":[],"multiSelect":false}]}), Duration::from_millis(20))
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut rt = loop {
        let rt = rig.rt.lock().unwrap();
        if !rt.pending.is_empty() { break rt; }
        drop(rt);
        assert!(Instant::now() < deadline, "the question must be published");
        std::thread::sleep(MOMENT);
    };
    // Hold the tab while the asker's wait runs out, then answer as the card does
    // before the asker gets the tab back.
    std::thread::sleep(Duration::from_millis(200));
    let request = rt.pending.keys().next().cloned().unwrap();
    let tx = rt.mcp_questions.remove(&request).expect("the asker's sender is still registered");
    tx.send(HashMap::from([("Ship it?".to_string(), "Yes".to_string())])).unwrap();
    rt.pending.remove(&request);
    drop(rt);
    assert_eq!(
        asking.join().unwrap().unwrap(),
        McpQuestionOutcome::Answered(HashMap::from([("Ship it?".to_string(), "Yes".to_string())]))
    );
}

#[test]
fn mcp_question_cancelled_with_the_turn_reports_cancelled_at_once() {
    let rig = Rig::new();
    let manager = rig.manager.clone();
    let asking = std::thread::spawn(move || {
        manager.ask_mcp_question(SESSION, TAB, json!({"questions":[{"question":"Ship it?","header":"Release","options":[],"multiSelect":false}]}), Duration::from_secs(30))
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if !rig.rt.lock().unwrap().pending.is_empty() { break; }
        assert!(Instant::now() < deadline, "the question must be published");
        std::thread::sleep(MOMENT);
    }
    let started = Instant::now();
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.cancel_asks(&mut rt);
        assert!(rt.mcp_questions.is_empty());
    }
    assert_eq!(asking.join().unwrap().unwrap(), McpQuestionOutcome::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(10), "the asker must not wait out its timeout");
    assert!(rig.events().iter().any(|event| matches!(&event.payload, Payload::PermissionDecided { label, .. } if label == "Cancelled")));
}

#[test]
fn structured_stdio_turn_completion_and_failure_notify_automation_observer() {
    use crate::structured_chat::provider::{ProviderKind, StructuredEvent, StructuredTurnStatus};
    use crate::structured_chat::TabStructuredState;

    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: format!("{SESSION}:{TAB}"),
            provider: ProviderKind::Antigravity,
            provider_session_id: Some("psid-auto-1".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }

    let streamed = Mutex::new(String::new());
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::TokenDelta {
            text: "Release build published.".into(),
            block_id: Some("b1".into()),
        },
        &streamed,
    );
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::TurnCompleted {
            turn_id: None,
            status: StructuredTurnStatus::Completed,
            final_text: None,
            usage: None,
        },
        &streamed,
    );

    assert_eq!(
        *rig.observer.completed.lock().unwrap(),
        vec![(SESSION.into(), TAB.into(), Some("Release build published.".into()))]
    );
    assert!(rig.observer.failed.lock().unwrap().is_empty());

    // A failed structured turn reports failure to the automation observer.
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::TurnFailed {
            turn_id: None,
            message: "git pull failed".into(),
            recoverable: false,
        },
        &streamed,
    );
    assert_eq!(*rig.observer.failed.lock().unwrap(), vec!["git pull failed".to_string()]);

    // An interrupted structured turn reports interruption to the automation observer.
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::TurnCompleted {
            turn_id: None,
            status: StructuredTurnStatus::Interrupted,
            final_text: None,
            usage: None,
        },
        &streamed,
    );
    assert_eq!(
        *rig.observer.failed.lock().unwrap(),
        vec![
            "git pull failed".to_string(),
            "The automation turn was interrupted.".to_string()
        ]
    );
}

#[test]
fn mcp_question_open_when_the_structured_turn_closes_reports_cancelled_at_once() {
    use crate::structured_chat::provider::{ProviderKind, StructuredEvent, StructuredTurnStatus};
    use crate::structured_chat::TabStructuredState;

    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: format!("{SESSION}:{TAB}"),
            provider: ProviderKind::Antigravity,
            provider_session_id: Some("psid-mcp-question".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    let manager = rig.manager.clone();
    let asking = std::thread::spawn(move || {
        manager.ask_mcp_question(SESSION, TAB, json!({"questions":[{"question":"Ship it?","header":"Release","options":[],"multiSelect":false}]}), Duration::from_secs(30))
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    let request = loop {
        if let Some(request) = rig.rt.lock().unwrap().pending.keys().next().cloned() { break request; }
        assert!(Instant::now() < deadline, "the question must be published");
        std::thread::sleep(MOMENT);
    };
    let started = Instant::now();
    let streamed = Mutex::new(String::new());
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::TurnCompleted { turn_id: None, status: StructuredTurnStatus::Completed, final_text: None, usage: None },
        &streamed,
    );
    assert!(rig.rt.lock().unwrap().mcp_questions.is_empty(), "no sender may outlive its card");
    assert_eq!(asking.join().unwrap().unwrap(), McpQuestionOutcome::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(10), "the asker must not wait out its timeout");
    assert!(rig.events().iter().any(|event| matches!(&event.payload, Payload::PermissionDecided { request_id, label, .. } if *request_id == request && label == "Cancelled")));
}

#[test]
fn a_new_prompt_never_interrupts_running_background_work_for_stale_requests() {
    // Requests no card shows, nothing in the background: clear them as before.
    assert!(SessionManager::interrupts_for_stale_requests(true, true, false));
    // Background agents or tasks running: their requests are live; never interrupt.
    assert!(!SessionManager::interrupts_for_stale_requests(true, true, true));
    assert!(!SessionManager::interrupts_for_stale_requests(false, true, false));
    assert!(!SessionManager::interrupts_for_stale_requests(true, false, false));
}

#[test]
fn a_new_prompt_turns_down_stale_requests_while_background_work_keeps_running() {
    use crate::structured_chat::runtime_request::{ResponseCapability, RuntimeRequest, RuntimeRequestKind, RuntimeRequestStatus};

    let rig = Rig::new();
    let stale = |id: &str| RuntimeRequest {
        request_id: id.into(),
        session_key: format!("{SESSION}:{TAB}"),
        kind: RuntimeRequestKind::Approval,
        status: RuntimeRequestStatus::Pending,
        capability: ResponseCapability::Live { provider_session_id: "psid-stale".into() },
        title: "Allow Bash?".into(),
        tool_name: Some("Bash".into()),
        tool_use_id: None,
        input: json!({}),
        questions: Vec::new(),
        can_allow_session: false,
        created_at_ms: 0,
        resolved_at_ms: None,
        cancel_reason: None,
    };
    rig.manager.structured_chat.register_request_for_tests(stale("stale-1"));
    // A card shows it: the person answers it, nothing is cleared.
    rig.manager.clear_stale_provider_requests(SESSION, TAB, false, true);
    assert_eq!(rig.manager.structured_chat.pending_requests(SESSION, TAB).len(), 1);
    // No card shows it and background work runs: it is turned down, never left to hang the turn.
    rig.manager.clear_stale_provider_requests(SESSION, TAB, true, true);
    assert!(rig.manager.structured_chat.pending_requests(SESSION, TAB).is_empty(), "a stale request must not hang the task");
}

#[test]
fn send_queued_now_on_engine_none_settles_stale_turn_without_error() {
    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::None;
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.queued.push(PendingMessage {
            message: QueuedMessage { id: "n1".into(), text: "orphaned".into(), images: vec![] },
            privacy: None,
            seq: 99,
        });
    }

    rig.manager
        .send_queued_now(SESSION, TAB, 99)
        .expect("stale Send now on Engine::None must not fail");

    let rt = rig.rt.lock().unwrap();
    assert!(!rt.turn_open, "orphaned turn should be closed");
    assert_eq!(rt.status, TabStatus::Idle, "stale status should settle to Idle");
    assert!(rt.queued.is_empty(), "orphaned queue should be withdrawn");
    drop(rt);
    let events = rig.events();
    assert!(
        events
            .iter()
            .any(|ev| matches!(ev.payload, Payload::PromptWithdrawn { prompt_seq: 99, unconfirmed: false })),
        "orphaned queued prompt should be withdrawn cleanly"
    );
    assert!(
        events
            .iter()
            .any(|ev| matches!(ev.payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })),
        "orphaned open turn should emit TurnCompleted::Aborted"
    );
}

#[test]
fn send_queued_now_on_structured_stdio_dispatches_when_provider_has_no_active_turn() {
    use crate::structured_chat::provider::ProviderKind;
    use crate::structured_chat::TabStructuredState;

    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: format!("{SESSION}:{TAB}"),
            provider: ProviderKind::Antigravity,
            provider_session_id: Some("psid-send-now".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.queued.push(PendingMessage {
            message: QueuedMessage { id: "q1".into(), text: "first".into(), images: vec![] },
            privacy: None,
            seq: 10,
        });
        rt.queued.push(PendingMessage {
            message: QueuedMessage { id: "q2".into(), text: "second".into(), images: vec![] },
            privacy: None,
            seq: 11,
        });
    }

    // No live structured_chat session -> cancel_turn returns Ok(false) and is_alive is false;
    // send_queued_now must close the orphaned turn, promote seq=11, and claim it for dispatch.
    rig.manager
        .send_queued_now(SESSION, TAB, 11)
        .expect("Send now on StructuredStdio must succeed");

    let events = rig.events();
    assert!(
        events
            .iter()
            .any(|ev| matches!(ev.payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })),
        "orphaned turn must be closed"
    );
    assert!(
        events
            .iter()
            .any(|ev| matches!(ev.payload, Payload::TurnStarted { prompt_seq: Some(11), .. })),
        "chosen queued item (seq=11) must be promoted and started"
    );
    let remaining: Vec<u64> = rig.rt.lock().unwrap().queued.iter().map(|q| q.seq).collect();
    assert_eq!(remaining, vec![10], "other queued message stays queued behind it");
}

#[test]
fn send_queued_now_on_acp_engine_promotes_and_settles_without_error() {
    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::Acp(acp::Acp::new(rig._dir.path().to_str().unwrap(), None, None, "default"));
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.queued.push(PendingMessage {
            message: QueuedMessage { id: "a1".into(), text: "first".into(), images: vec![] },
            privacy: None,
            seq: 20,
        });
        rt.queued.push(PendingMessage {
            message: QueuedMessage { id: "a2".into(), text: "second".into(), images: vec![] },
            privacy: None,
            seq: 21,
        });
    }

    rig.manager
        .send_queued_now(SESSION, TAB, 21)
        .expect("Send now on ACP engine must not fail with unsupported-engine error");

    let rt = rig.rt.lock().unwrap();
    assert!(!rt.turn_open, "ACP turn with no child process should settle");
    assert_eq!(rt.status, TabStatus::Idle);
    assert!(rt.queued.is_empty());
    drop(rt);
    let withdrawn: Vec<u64> = rig
        .events()
        .iter()
        .filter_map(|ev| match ev.payload {
            Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } => Some(prompt_seq),
            _ => None,
        })
        .collect();
    assert_eq!(withdrawn, vec![21, 20], "chosen ACP follow-up must be promoted ahead of earlier ones");
}

#[test]
fn stop_structured_stdio_withdraws_queued_prompts_and_closes_open_turn() {
    use crate::structured_chat::provider::ProviderKind;
    use crate::structured_chat::TabStructuredState;

    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: format!("{SESSION}:{TAB}"),
            provider: ProviderKind::Claude,
            provider_session_id: Some("psid-stop".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.queued.push(PendingMessage {
            message: QueuedMessage { id: "s1".into(), text: "queued 1".into(), images: vec![] },
            privacy: None,
            seq: 30,
        });
        rt.queued.push(PendingMessage {
            message: QueuedMessage { id: "s2".into(), text: "queued 2".into(), images: vec![] },
            privacy: None,
            seq: 31,
        });
    }

    rig.manager.stop(SESSION, TAB).expect("stop StructuredStdio tab");

    let rt = rig.rt.lock().unwrap();
    assert!(matches!(rt.engine, Engine::None));
    assert!(!rt.turn_open);
    assert!(!rt.stopping);
    assert!(!rt.stop_in_flight);
    assert!(rt.queued.is_empty());
    assert_eq!(rt.status, TabStatus::Idle);
    drop(rt);

    let events = rig.events();
    let withdrawn: Vec<u64> = events
        .iter()
        .filter_map(|ev| match ev.payload {
            Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } => Some(prompt_seq),
            _ => None,
        })
        .collect();
    assert_eq!(withdrawn, vec![30, 31]);
    assert!(events
        .iter()
        .any(|ev| matches!(ev.payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })));
}

#[cfg(unix)]
#[test]
fn adopt_tab_without_cli_settles_open_turn_and_withdraws_orphaned_queue() {
    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::None;
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.pending.insert(
            "ask-1".into(),
            PendingAsk {
                tool_use_id: "tu-1".into(),
                tool_name: "Bash".into(),
                input: json!({}),
                suggestions: Vec::new(),
            },
        );
        rt.queued.push(PendingMessage {
            message: QueuedMessage { id: "h1".into(), text: "orphaned".into(), images: vec![] },
            privacy: None,
            seq: 40,
        });
    }

    let record = rig
        .manager
        .hold_tabs(Duration::from_secs(1), |mut held| held.tabs.remove(0))
        .unwrap();
    assert!(record.cli.is_none());
    let record = serde_json::from_slice(&serde_json::to_vec(&record).unwrap()).unwrap();
    rig.manager.adopt_tab(record).unwrap();

    let rt = rig.rt.lock().unwrap();
    assert!(!rt.turn_open, "adopted tab with no live engine must not leave turn_open true");
    assert_eq!(rt.status, TabStatus::Idle, "adopted tab with no live engine must not stay InProgress");
    assert!(rt.pending.is_empty(), "orphaned pending asks must be cleared");
    assert!(rt.queued.is_empty(), "orphaned queue must be withdrawn on adopt_tab");
    drop(rt);

    let events = rig.events();
    assert!(events.iter().any(|ev| matches!(
        &ev.payload,
        Payload::PermissionDecided { request_id, label, .. } if request_id == "ask-1" && label == "Lapsed"
    )));
    assert!(events
        .iter()
        .any(|ev| matches!(ev.payload, Payload::PromptWithdrawn { prompt_seq: 40, unconfirmed: false })));
    assert!(events
        .iter()
        .any(|ev| matches!(ev.payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. })));
}

#[cfg(unix)]
#[test]
fn adopt_tab_with_left_at_preserves_by_hand_tab_state() {
    let rig = Rig::new();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::None;
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.left_at = Some((rig.transcript.clone(), 0));
    }

    let record = rig
        .manager
        .hold_tabs(Duration::from_secs(1), |mut held| held.tabs.remove(0))
        .unwrap();
    assert!(record.cli.is_none());
    assert!(record.left_at.is_some());
    let record = serde_json::from_slice(&serde_json::to_vec(&record).unwrap()).unwrap();
    rig.manager.adopt_tab(record).unwrap();

    let rt = rig.rt.lock().unwrap();
    assert!(rt.turn_open, "by-hand tab handed over via left_at must not be falsely aborted");
    assert_eq!(rt.status, TabStatus::InProgress);
}

/// The app ending an agent's process (quit, runtime shutdown, Stop) is not the
/// agent failing: whatever code the ended process gets (Windows always gives 1,
/// a signal becomes 1 through the terminal), the turn closes without the
/// "exited unexpectedly" error or a recovery.
#[test]
fn an_agent_the_app_ends_while_stopping_is_not_a_failure() {
    let rig = Rig::new();
    rig.start_turn();
    let pid = 4_242;
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.child_pid = Some(pid);
        rt.stopping = true;
    }
    rig.manager.on_exit(&rig.rt, pid, Some(1));
    assert_eq!(rig.recovery(), None);
    assert!(
        !rig.events().iter().any(|event| matches!(&event.payload, Payload::TurnCompleted { status: TurnStatus::Error, .. })),
        "no failed turn for an end the app asked for"
    );
}

/// The same end with the app not stopping anything is a real failure.
#[test]
fn an_agent_that_exits_with_an_error_on_its_own_is_still_a_failure() {
    let rig = Rig::new();
    rig.start_turn();
    let pid = 4_243;
    rig.rt.lock().unwrap().child_pid = Some(pid);
    rig.manager.on_exit(&rig.rt, pid, Some(1));
    assert_eq!(rig.recovery(), Some(RecoveryKind::Failed));
    assert!(rig.events().iter().any(|event| matches!(&event.payload, Payload::TurnCompleted { status: TurnStatus::Error, .. })));
}

/// Pre-warming an idle structured tab across any provider family (Codex
/// `thread/resume`, Claude `system/init`, ACP `session/load` for Antigravity /
/// Gemini / OpenCode / etc., or Pi) emits `StructuredEvent::TurnStarted` with
/// `turn_id: None` to advertise `provider_session_id`. That handshake must
/// record the provider session id without persisting an unclosed
/// `Payload::TurnStarted` into the tab log, which would otherwise make
/// `load_events` / `recovery::from_history` raise a false `Disconnected`
/// ("The connection was lost. The process outcome is unknown.") warning.
#[test]
fn prewarm_handshake_turn_started_does_not_persist_unclosed_turn_or_trigger_disconnected_recovery() {
    use crate::structured_chat::provider::{ProviderKind, StructuredEvent};
    use crate::structured_chat::TabStructuredState;

    let providers = [
        ("codex", ProviderKind::Codex, "gpt-6.3-astra"),
        ("claude", ProviderKind::Claude, "claude-sonnet-4-6"),
        ("antigravity", ProviderKind::Antigravity, "gemini-4-neon"),
        ("gemini", ProviderKind::Gemini, "gemini-2.5-pro"),
        ("opencode", ProviderKind::OpenCode, "openai/gpt-5"),
        ("pi", ProviderKind::Pi, "claude-sonnet-4-6"),
    ];

    for (harness, provider, model) in providers {
        let rig = Rig::of(CliKind::Codex, "");
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
            "title": format!("prewarm-{harness}"), "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": harness, "transport": "structuredStdio", "created": index::now() }]
        })).unwrap();
        index::save(&[entry]).unwrap();

        // Seed the tab log with a cleanly completed prior turn, then leave the tab idle.
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.engine = Engine::StructuredStdio(TabStructuredState {
                session_key: format!("{SESSION}:{TAB}"),
                provider: provider.clone(),
                provider_session_id: None,
            });
            rig.manager.publish(
                &mut rt,
                Payload::UserMessage {
                    author: None, bot: None, text: "hello".into(), images: vec![], files: vec![],
                    baseline: None, queued: false, cwd: None,
                },
                None,
            );
            rig.manager.publish(
                &mut rt,
                Payload::TurnCompleted {
                    status: TurnStatus::Ok, final_text: Some("done".into()), usage: None,
                    duration_ms: None, head: None, auth_failed: false, detail: None,
                },
                None,
            );
            rt.turn_open = false;
            rt.status = TabStatus::Idle;
        }

        let streamed = Mutex::new(String::new());
        let prewarm_id = format!("session-{harness}-prewarm");
        let handshake = StructuredEvent::TurnStarted {
            turn_id: None,
            provider_session_id: Some(prewarm_id.clone()),
            model: Some(model.into()),
        };
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &handshake, &streamed);

        // Provider session id is recorded in memory and in the index...
        assert!(matches!(
            &rig.rt.lock().unwrap().engine,
            Engine::StructuredStdio(state) if state.provider_session_id.as_deref() == Some(prewarm_id.as_str())
        ), "{harness}: provider_session_id should be updated in runtime engine");
        assert_eq!(
            index::get(SESSION).unwrap().tab(TAB).unwrap().provider_session_id.as_deref(),
            Some(prewarm_id.as_str()),
            "{harness}: provider_session_id should be persisted in index",
        );
        // ...but no turn was opened and no dangling TurnStarted was persisted.
        assert!(!rig.rt.lock().unwrap().turn_open, "{harness}: idle handshake must not open turn");
        assert_eq!(rig.status(), TabStatus::Idle, "{harness}: idle handshake must keep status Idle");
        assert!(
            !rig.events().iter().any(|ev| matches!(ev.payload, Payload::TurnStarted { .. })),
            "{harness}: idle handshake must not persist Payload::TurnStarted"
        );
        assert_eq!(recovery::from_history(&rig.events()), None, "{harness}: history must stay clean");

        // Reloading history must NOT raise a false Disconnected warning.
        let loaded = rig.manager.load_events(SESSION, TAB).unwrap();
        assert_eq!(recovery::from_history(&loaded), None, "{harness}: loaded history must stay clean");
        assert_eq!(rig.recovery(), None, "{harness}: load_events must not raise recovery");
        assert_eq!(rig.status(), TabStatus::Idle, "{harness}: load_events must keep tab Idle");

        // Even a stale TurnStarted with a turn_id while Idle must not persist an unclosed turn.
        let stale_idle = StructuredEvent::TurnStarted {
            turn_id: Some("stale-turn".into()),
            provider_session_id: Some(prewarm_id.clone()),
            model: Some(model.into()),
        };
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &stale_idle, &streamed);
        assert!(!rig.rt.lock().unwrap().turn_open, "{harness}: idle TurnStarted with turn_id must not open turn");
        assert!(
            !rig.events().iter().any(|ev| matches!(ev.payload, Payload::TurnStarted { .. })),
            "{harness}: idle TurnStarted with turn_id must not persist Payload::TurnStarted"
        );

        // Cold-start handshake while status is already InProgress (before UserMessage
        // opens the turn) must also avoid persisting a premature TurnStarted.
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.status = TabStatus::InProgress;
            rt.turn_open = false;
        }
        let cold_id = format!("session-{harness}-cold");
        let cold_handshake = StructuredEvent::TurnStarted {
            turn_id: None,
            provider_session_id: Some(cold_id.clone()),
            model: Some(model.into()),
        };
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &cold_handshake, &streamed);
        assert_eq!(
            index::get(SESSION).unwrap().tab(TAB).unwrap().provider_session_id.as_deref(),
            Some(cold_id.as_str()),
            "{harness}: cold handshake should persist provider_session_id",
        );
        assert!(!rig.rt.lock().unwrap().turn_open, "{harness}: cold handshake must not open turn");
        assert!(
            !rig.events().iter().any(|ev| matches!(ev.payload, Payload::TurnStarted { .. })),
            "{harness}: cold-start handshake before turn opens must not persist Payload::TurnStarted"
        );

        // Once a turn is open (e.g., Pi `agent_start` or Claude `system/init`
        // after `send_structured_stdio` opens the turn) or a real turn_id
        // arrives while InProgress (Codex `turn/started`), TurnStarted persists
        // and genuine unclosed turns still trigger Disconnected recovery.
        if provider == ProviderKind::Codex {
            let real_turn = StructuredEvent::TurnStarted {
                turn_id: Some("turn-1".into()),
                provider_session_id: Some(cold_id),
                model: Some(model.into()),
            };
            rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &real_turn, &streamed);
            assert!(rig.rt.lock().unwrap().turn_open, "{harness}: real turn_id must open turn");
        } else {
            rig.rt.lock().unwrap().open_turn();
            let active_turn = StructuredEvent::TurnStarted {
                turn_id: None,
                provider_session_id: Some(cold_id),
                model: Some(model.into()),
            };
            rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &active_turn, &streamed);
        }
        assert!(
            rig.events().iter().any(|ev| matches!(ev.payload, Payload::TurnStarted { .. })),
            "{harness}: active turn start must still persist Payload::TurnStarted"
        );
        assert_eq!(
            recovery::from_history(&rig.events()),
            Some(RecoveryKind::Disconnected),
            "{harness}: real unclosed turn must still trigger Disconnected recovery on reload"
        );
    }
}

#[test]
fn structured_stdio_claude_fork_emits_resume_fork_session_and_mints_id() {
    let rig = Rig::of(CliKind::Claude, "");
    let parent_id = "32610000-0000-4000-8000-000000000101";
    let cwd = rig._dir.path().to_string_lossy().into_owned();
    let projects = crate::agent_data::claude_projects_root().unwrap();
    let parent_file = claude::transcript::transcript_in(&projects, &cwd, parent_id);
    std::fs::create_dir_all(parent_file.parent().unwrap()).unwrap();
    std::fs::write(&parent_file, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();

    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": cwd, "cwd": cwd, "title": "Claude Stdio Fork",
        "created": index::now(), "modified": index::now(),
        "tabs": [{
            "id": TAB, "harness": "claude", "transport": "structuredStdio",
            "forkFrom": parent_id, "created": index::now()
        }]
    })).unwrap();
    index::save(std::slice::from_ref(&entry)).unwrap();

    let (_, _, config, _) = rig.manager.prepare_structured_stdio_launch(&rig.rt, &entry, entry.tab(TAB).unwrap());
    let cmd = crate::structured_chat::claude_stdio::build_claude_command(&config);
    let args: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    assert!(
        args.windows(2).any(|w| w == ["--resume", parent_id]),
        "structured stdio fork must pass --resume <parent>, got: {args:?}"
    );
    assert!(
        args.contains(&"--fork-session".to_string()),
        "structured stdio fork must pass --fork-session, got: {args:?}"
    );
    let sid_pos = args.iter().position(|a| a == "--session-id").expect("structured stdio fork must pass --session-id <new>");
    let minted = &args[sid_pos + 1];
    assert_ne!(minted, parent_id);
    assert!(uuid::Uuid::parse_str(minted).is_ok(), "minted session id must be a UUID: {minted}");
}

#[test]
fn structured_stdio_claude_fork_missing_parent_emits_visible_notice() {
    let rig = Rig::of(CliKind::Claude, "");
    let missing_parent = "32610000-0000-4000-8000-000000000102";
    let cwd = rig._dir.path().to_string_lossy().into_owned();
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": cwd, "cwd": cwd, "title": "Claude Stdio Lost Fork",
        "created": index::now(), "modified": index::now(),
        "tabs": [{
            "id": TAB, "harness": "claude", "transport": "structuredStdio",
            "forkFrom": missing_parent, "created": index::now()
        }]
    })).unwrap();
    index::save(std::slice::from_ref(&entry)).unwrap();

    let (_, _, config, _) = rig.manager.prepare_structured_stdio_launch(&rig.rt, &entry, entry.tab(TAB).unwrap());
    let cmd = crate::structured_chat::claude_stdio::build_claude_command(&config);
    let args: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    assert!(!args.contains(&"--fork-session".to_string()), "missing parent must not pass --fork-session: {args:?}");
    assert!(
        rig.events().iter().any(|ev| matches!(
            &ev.payload,
            Payload::Status { text, .. } if text.contains("This fork could not load the original conversation; the agent starts fresh.")
        )),
        "missing parent on structured stdio fork must publish visible notice, events: {:?}",
        rig.events()
    );
}

#[test]
fn structured_stdio_claude_fork_clears_fork_from_once_own_transcript_exists() {
    let rig = Rig::of(CliKind::Claude, "");
    let parent_id = "32610000-0000-4000-8000-000000000103";
    let own_id = "32610000-0000-4000-8000-000000000104";
    let cwd = rig._dir.path().to_string_lossy().into_owned();
    let projects = crate::agent_data::claude_projects_root().unwrap();
    let parent_file = claude::transcript::transcript_in(&projects, &cwd, parent_id);
    std::fs::create_dir_all(parent_file.parent().unwrap()).unwrap();
    std::fs::write(&parent_file, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();
    let own_file = claude::transcript::transcript_in(&projects, &cwd, own_id);
    std::fs::write(&own_file, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();

    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": cwd, "cwd": cwd, "title": "Materialized Fork",
        "created": index::now(), "modified": index::now(),
        "tabs": [{
            "id": TAB, "harness": "claude", "transport": "structuredStdio",
            "providerSessionId": own_id, "forkFrom": parent_id, "created": index::now()
        }]
    })).unwrap();
    index::save(std::slice::from_ref(&entry)).unwrap();

    let streamed = Mutex::new(String::new());
    let handshake = crate::structured_chat::provider::StructuredEvent::TurnStarted {
        turn_id: None,
        provider_session_id: Some(own_id.into()),
        model: Some("claude-sonnet-4-6".into()),
    };
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &handshake, &streamed);
    let updated = index::get(SESSION).unwrap();
    let tab = updated.tab(TAB).unwrap();
    assert_eq!(tab.fork_from, None, "fork_from must be cleared once the fork has its own native transcript");
    assert!(
        !crate::agent_data::referenced_conversations(std::slice::from_ref(&updated)).contains(parent_id),
        "parent conversation must no longer be pinned by fork_from once materialized"
    );
}

#[test]
fn structured_stdio_attention_resolves_to_running_then_idle_without_sticky_reload() {
    use crate::structured_chat::provider::{ProviderKind, StructuredEvent, StructuredTurnStatus};
    use crate::structured_chat::runtime_request::{
        ResponseCapability, RuntimeRequest, RuntimeRequestKind, RuntimeRequestStatus,
    };
    use crate::structured_chat::TabStructuredState;

    let rig = Rig::of(CliKind::Codex, "");
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "Structured attention lifecycle", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "antigravity", "transport": "structuredStdio", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();

    {
        let mut rt = rig.rt.lock().unwrap();
        let log_path = store::log_path(SESSION, TAB).unwrap();
        std::fs::create_dir_all(log_path.parent().unwrap()).unwrap();
        rt.log_path = log_path;
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: format!("{SESSION}:{TAB}"),
            provider: ProviderKind::Antigravity,
            provider_session_id: Some("ag-1".into()),
        });
        rt.open_turn();
        rig.manager.set_status(&mut rt, TabStatus::InProgress);
    }

    let streamed = Mutex::new(String::new());
    // The engine has recorded a request as open by the time its event is passed on.
    let mk_request = |id: &str| {
        let request = RuntimeRequest {
            request_id: id.into(),
            session_key: format!("{SESSION}:{TAB}"),
            kind: RuntimeRequestKind::Approval,
            status: RuntimeRequestStatus::Pending,
            capability: ResponseCapability::Live { provider_session_id: "ag-1".into() },
            title: "Run command".into(),
            tool_name: Some("Bash".into()),
            tool_use_id: Some(format!("tool-{id}")),
            input: json!({ "command": "echo hi" }),
            questions: Vec::new(),
            can_allow_session: true,
            created_at_ms: 1,
            resolved_at_ms: None,
            cancel_reason: None,
        };
        rig.manager.structured_chat().register_request_for_tests(request.clone());
        StructuredEvent::RuntimeRequest { request }
    };

    // 1. Attention required -> Waiting + needs_permission activity.
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &mk_request("req-1"), &streamed);
    assert_eq!(rig.status(), TabStatus::Waiting);
    assert_eq!(row_status::activity(&rig.rt.lock().unwrap()), Some("needs_permission"));

    // 2. Resolved -> immediately back to Running (InProgress) with no pending activity.
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::RuntimeRequestResolved { request_id: "req-1".into(), reason: Some("Allowed".into()) },
        &streamed,
    );
    assert_eq!(rig.status(), TabStatus::InProgress);
    assert_eq!(row_status::activity(&rig.rt.lock().unwrap()), None);

    // 3. Even if a lapsed wait leaves Waiting (with empty pending), live model output resumes Running.
    {
        let mut rt = rig.rt.lock().unwrap();
        rig.manager.set_status(&mut rt, TabStatus::Waiting);
    }
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::TokenDelta { text: "continuing".into(), block_id: None },
        &streamed,
    );
    assert_eq!(rig.status(), TabStatus::InProgress);

    // 4. An ask still open when TurnCompleted arrives is cancelled cleanly, moves to Completed -> Idle,
    //    and reloading history does NOT resurrect PermissionExpired / Waiting.
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &mk_request("req-2"), &streamed);
    assert_eq!(rig.status(), TabStatus::Waiting);
    rig.manager.handle_structured_stdio_event(
        &rig.rt,
        SESSION,
        TAB,
        &StructuredEvent::TurnCompleted {
            turn_id: None,
            status: StructuredTurnStatus::Completed,
            final_text: Some("all done".into()),
            usage: None,
        },
        &streamed,
    );
    assert_eq!(rig.status(), TabStatus::Completed);
    assert!(rig.rt.lock().unwrap().pending.is_empty());
    assert_eq!(row_status::activity(&rig.rt.lock().unwrap()), None);

    rig.manager.mark_read(SESSION, TAB).unwrap();
    assert_eq!(rig.status(), TabStatus::Idle);

    let loaded = rig.manager.load_events(SESSION, TAB).unwrap();
    assert_eq!(recovery::from_history(&loaded), None);
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.status(), TabStatus::Idle);
}

#[test]
fn cli_attention_resolves_to_running_on_progress_and_turn_completion_clears_orphans() {
    let rig = Rig::working(CliKind::Claude);
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "CLI attention lifecycle", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "status": "in_progress", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
    {
        let mut rt = rig.rt.lock().unwrap();
        let log_path = store::log_path(SESSION, TAB).unwrap();
        std::fs::create_dir_all(log_path.parent().unwrap()).unwrap();
        rt.log_path = log_path;
    }

    // 1. CLI TUI permission_prompt notification moves tab to Waiting without pending/recovery.
    rig.hook("Notification", json!({ "notification_type": "permission_prompt", "message": "Approve?" }));
    assert_eq!(rig.status(), TabStatus::Waiting);

    // Real agent progress proves the TUI prompt was resolved -> back to Running.
    rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::AssistantText { block: None, text: "Working on it".into() }, None);
    assert_eq!(rig.status(), TabStatus::InProgress);

    // 2. PermissionExpired recovery during an open turn clears once progress resumes.
    rig.manager.needs_recovery(&mut rig.rt.lock().unwrap(), RecoveryKind::PermissionExpired, crate::recovery_log::Source::PermissionLapsed);
    assert_eq!(rig.status(), TabStatus::Waiting);
    rig.manager.apply(&mut rig.rt.lock().unwrap(), Payload::AssistantText { block: None, text: "Resumed".into() }, None);
    assert_eq!((rig.recovery(), rig.status()), (None, TabStatus::InProgress));

    // 3. TurnCompleted(Ok) drains any orphaned pending ask, clears setup_failed and recovery,
    //    moves to Completed -> Idle on mark_read, and load_events stays Idle.
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.setup_failed = true;
        rig.manager.apply(
            &mut rt,
            Payload::PermissionRequested {
                request_id: "orphan-1".into(),
                tool_use_id: "call-orphan".into(),
                tool_name: "Bash".into(),
                input: json!({}),
                cwd: None,
                title: None,
                description: None,
                reason: None,
                options: vec![],
                agent_id: None,
                agent_type: None,
            },
            None,
        );
        assert_eq!(rt.status, TabStatus::Waiting);
        rig.manager.apply(
            &mut rt,
            Payload::TurnCompleted {
                status: TurnStatus::Ok,
                final_text: Some("done".into()),
                usage: None,
                duration_ms: None,
                head: None,
                auth_failed: false,
                detail: None,
            },
            None,
        );
    }
    assert_eq!(rig.status(), TabStatus::Completed);
    assert!(rig.rt.lock().unwrap().pending.is_empty());
    assert_eq!(row_status::activity(&rig.rt.lock().unwrap()), None);

    rig.manager.mark_read(SESSION, TAB).unwrap();
    assert_eq!(rig.status(), TabStatus::Idle);

    let loaded = rig.manager.load_events(SESSION, TAB).unwrap();
    assert_eq!(recovery::from_history(&loaded), None);
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.status(), TabStatus::Idle);
}

#[test]
fn reconcile_lapsed_retires_superseded_asks_as_cancelled_without_raising_needs_attention() {
    let rig = Rig::of(CliKind::Claude, "");
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(),
        "title": "Reconcile superseded asks", "created": index::now(), "modified": index::now(),
        "tabs": [{ "id": TAB, "harness": "claude", "status": "idle", "created": index::now() }]
    })).unwrap();
    index::save(&[entry]).unwrap();
    {
        let mut rt = rig.rt.lock().unwrap();
        let log_path = store::log_path(SESSION, TAB).unwrap();
        std::fs::create_dir_all(log_path.parent().unwrap()).unwrap();
        rt.log_path = log_path;
        // Simulate a historical log where an ask was never formally decided before TurnCompleted(Ok).
        rig.manager.publish(
            &mut rt,
            Payload::PermissionRequested {
                request_id: "old-ask".into(),
                tool_use_id: "tool-old".into(),
                tool_name: "Bash".into(),
                input: json!({}),
                cwd: None,
                title: None,
                description: None,
                reason: None,
                options: vec![],
                agent_id: None,
                agent_type: None,
            },
            None,
        );
        rig.manager.publish(
            &mut rt,
            Payload::TurnCompleted {
                status: TurnStatus::Ok,
                final_text: Some("finished".into()),
                usage: None,
                duration_ms: None,
                head: None,
                auth_failed: false,
                detail: None,
            },
            None,
        );
        rt.turn_open = false;
        rt.pending.clear();
        rig.manager.set_status(&mut rt, TabStatus::Idle);
    }

    let loaded = rig.manager.load_events(SESSION, TAB).unwrap();
    assert!(
        loaded.iter().any(|ev| matches!(
            &ev.payload,
            Payload::PermissionDecided { request_id, label, .. } if request_id == "old-ask" && label == "Cancelled"
        )),
        "superseded ask must be retired as Cancelled, not Lapsed"
    );
    assert_eq!(recovery::from_history(&loaded), None);
    assert_eq!(rig.recovery(), None);
    assert_eq!(rig.status(), TabStatus::Idle);
}

#[test]
fn max_turn_silence_releases_cloud_compute_without_force_closing_open_turn() {
    let rig = Rig::running(if cfg!(windows) { "ping -n 30 127.0.0.1 >nul" } else { "sleep 30" });
    rig.start_turn();

    // At 5 minutes (`PATIENCE.stall`), legacy PTY tabs warn without closing so late progress can recover.
    rig.advance(PATIENCE.stall);
    rig.tick();
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    assert!(rig.turn_open(), "turn stays open at the initial 5m warning");
    assert_eq!(rig.counts(), (1, 0), "silence warning still holds compute until MAX_TURN_SILENCE");

    // Once silence reaches `MAX_TURN_SILENCE` (60m), cloud compute accounting stops holding
    // the VM awake, while watch_tabs does not force-fail the open turn in chat.
    // The silence counts from what the pane drew last, by the machine's clock, and
    // a Windows console draws as it opens: a minute more is past that too.
    rig.advance(crate::cloud_activity::MAX_TURN_SILENCE - PATIENCE.stall + Duration::from_secs(60));
    rig.tick();
    assert_eq!(rig.counts(), (0, 0), "cloud idle-suspend budget releases compute at MAX_TURN_SILENCE");
    assert!(rig.turn_open(), "silence alone must not force-close an open turn as failed");
    assert_eq!(rig.recovery(), Some(RecoveryKind::Timeout));
    let failed_event = rig.events().into_iter().find(|ev| {
        matches!(&ev.payload, Payload::TurnCompleted { status: TurnStatus::Error, .. })
    });
    assert!(failed_event.is_none(), "watch_tabs must not synthesize a failed TurnCompleted on silence");
    rig.manager.terminals.kill(&rig.pane);
}

#[test]
fn a_long_running_tool_call_past_max_turn_silence_is_not_prematurely_closed() {
    let rig = Rig::running(if cfg!(windows) { "ping -n 30 127.0.0.1 >nul" } else { "sleep 30" });
    rig.start_turn();
    rig.rt.lock().unwrap().open_tool_calls.insert("tool-long-build".into());

    rig.advance(crate::cloud_activity::MAX_TURN_SILENCE + MOMENT);
    rig.tick();

    assert!(rig.turn_open(), "active tool call on a live process must NOT be prematurely closed");
    assert_eq!(rig.recovery(), None, "active tool call must NOT raise a timeout warning");

    rig.manager.terminals.kill(&rig.pane);
}

/// A prompt sent to a provider that dies or refuses as it starts fails, and its
/// turn ends. So does the next one: it is not left waiting for the answer the
/// first already had.
#[cfg(unix)]
#[test]
fn a_provider_that_fails_as_it_starts_ends_the_turn_it_was_started_for() {
    use std::os::unix::fs::PermissionsExt;
    // Every request for a thread is refused, as Codex does while it cannot load
    // its configuration.
    let refuse = r#"while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*) printf '{"id":%s,"error":{"code":-32600,"message":"failed to load configuration: Model provider `nowhere` not found"}}\n' "$id" ;;
  esac
done"#;
    let bin = tempfile::tempdir().unwrap();
    assert!(crate::binpath::set_priority_dir(bin.path()));
    let mut lost = Vec::new();
    for (harness, name, body) in [
        ("claude", "dies at once", "exit 3"),
        ("claude", "dies after a moment", "sleep 0.05; exit 3"),
        ("claude", "dies at the first message", "read -r line; exit 3"),
        ("codex", "dies at once", "exit 3"),
        ("codex", "dies after a moment", "sleep 0.05; exit 3"),
        ("codex", "dies at the first message", "read -r line; exit 3"),
        ("codex", "refuses the thread", refuse),
    ] {
        let rig = Rig::of(if harness == "claude" { CliKind::Claude } else { CliKind::Codex }, "");
        rig.rt.lock().unwrap().engine = Engine::None;
        let program = bin.path().join(harness);
        std::fs::write(&program, format!("#!/bin/sh\ncase \"$1\" in --version) echo 'codex-cli 0.166.0'; exit 0;; esac\n{body}\n")).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _claude = (harness == "claude").then(|| claude::pty::claude_program_for_tests(program.clone()));
        index::save(&[serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(), "title": "Starts",
            "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": harness, "transport": "structuredStdio", "created": index::now() }]
        })).unwrap()]).unwrap();
        for prompt in ["Build", "Build again"] {
            let before = rig.events().len();
            let sent = rig.manager.send(SESSION, TAB, prompt.into(), Vec::new());
            let deadline = Instant::now() + Duration::from_secs(20);
            while rig.turn_open() && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(10)); }
            let said = rig.events().iter().skip(before).any(|event| matches!(&event.payload,
                Payload::TurnCompleted { status: TurnStatus::Error, .. } | Payload::Error { .. }));
            if rig.turn_open() || !(sent.is_err() || said) { lost.push(format!("{harness} {name}: {prompt}")); }
        }
        rig.manager.structured_chat().shutdown_all();
    }
    assert!(lost.is_empty(), "the failure was lost: {lost:?}");
}

/// Codex opened before the first message, as a tab does when it is shown, and
/// refused a thread. Each message until then fails with Codex's own words, the
/// first too, and once Codex accepts, the same chat goes on.
#[cfg(unix)]
#[test]
fn a_message_after_codex_refused_a_thread_asks_for_one_again() {
    use std::os::unix::fs::PermissionsExt;
    let bin = tempfile::tempdir().unwrap();
    assert!(crate::binpath::set_priority_dir(bin.path()));
    let program = bin.path().join("codex");
    std::fs::write(&program, r#"#!/bin/sh
here=${0%/*}
case "$1" in --version) echo 'codex-cli 0.166.0'; exit 0 ;; esac
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*)
      if [ -e "$here/accepts" ]; then printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$id"
      else printf '{"id":%s,"error":{"code":-32600,"message":"%s"}}\n' "$id" "$(cat "$here/words")"; fi
      echo asked >> "$here/asked" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-1"}}}\n' "$id"
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1"}}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}}' ;;
  esac
done
"#).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut wrong = Vec::new();
    // What Codex 0.177 says to a config.toml it cannot load, and words that read
    // as a refused sign-in, which take another way through the app.
    for words in ["failed to load configuration: Model provider `nowhere` not found", "Not logged in"] {
        for file in ["accepts", "asked"] { let _ = std::fs::remove_file(bin.path().join(file)); }
        std::fs::write(bin.path().join("words"), words).unwrap();
        let rig = Rig::of(CliKind::Codex, "");
        rig.rt.lock().unwrap().engine = Engine::None;
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": rig._dir.path(), "cwd": rig._dir.path(), "title": "Refused",
            "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": "codex", "transport": "structuredStdio", "created": index::now() }]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        rig.manager.prewarm_structured_stdio_tab(&entry, entry.tab(TAB).unwrap());
        let until = Instant::now() + Duration::from_secs(30);
        while !(bin.path().join("asked").exists() && matches!(rig.rt.lock().unwrap().engine, Engine::StructuredStdio(_))) {
            assert!(Instant::now() < until, "{words}: Codex was never asked for a thread");
            std::thread::sleep(MOMENT);
        }
        // Nothing shows that the app has read the refusal, so it is given time to.
        std::thread::sleep(Duration::from_millis(300));
        for (prompt, accepts) in [("one", false), ("two", false), ("three", true)] {
            if accepts { std::fs::write(bin.path().join("accepts"), "").unwrap(); }
            let before = rig.events().len();
            rig.manager.send(SESSION, TAB, prompt.into(), Vec::new()).unwrap();
            let until = Instant::now() + Duration::from_secs(15);
            while rig.turn_open() && Instant::now() < until { std::thread::sleep(MOMENT); }
            let said: Vec<_> = rig.events().into_iter().skip(before).map(|event| event.payload).collect();
            let right = if accepts {
                said.iter().any(|payload| matches!(payload, Payload::TurnCompleted { status: TurnStatus::Ok, .. }))
            } else {
                serde_json::to_string(&said).unwrap().contains(words)
            };
            if rig.turn_open() || !right { wrong.push(format!("{words}, {prompt}: open {}, {said:?}", rig.turn_open())); }
        }
        rig.manager.structured_chat().shutdown_all();
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn structured_stdio_wires_progress_and_step_guidance_to_antigravity_and_claude() {
    let rig = Rig::of(CliKind::Claude, "");
    let cwd = rig._dir.path().to_string_lossy().into_owned();

    let agy_entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": cwd, "cwd": cwd, "title": "Antigravity Progress Guidance",
        "created": index::now(), "modified": index::now(),
        "tabs": [{
            "id": TAB, "harness": "antigravity", "transport": "structuredStdio",
            "created": index::now()
        }]
    })).unwrap();
    index::save(std::slice::from_ref(&agy_entry)).unwrap();

    let (_, _, agy_cfg, _) =
        rig.manager.prepare_structured_stdio_launch(&rig.rt, &agy_entry, agy_entry.tab(TAB).unwrap());
    let agy_append = agy_cfg
        .system_prompt_append
        .as_deref()
        .expect("Antigravity structured launch must populate system_prompt_append");
    assert!(agy_append.contains(STEP_GUIDANCE), "expected STEP_GUIDANCE in Antigravity system_prompt_append, got: {agy_append}");
    assert!(agy_append.contains("briefly confirm what you understood"), "STEP_GUIDANCE should ask for a brief opening update: {agy_append}");
    assert!(
        agy_append.contains("asks a direct question, status check, or ETA"),
        "STEP_GUIDANCE should instruct agents to answer direct/status/ETA questions immediately: {agy_append}"
    );

    let claude_entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": cwd, "cwd": cwd, "title": "Claude Progress Guidance",
        "created": index::now(), "modified": index::now(),
        "tabs": [{
            "id": TAB, "harness": "claude", "transport": "structuredStdio",
            "created": index::now()
        }]
    })).unwrap();
    index::save(std::slice::from_ref(&claude_entry)).unwrap();

    let (_, _, claude_cfg, _) =
        rig.manager.prepare_structured_stdio_launch(&rig.rt, &claude_entry, claude_entry.tab(TAB).unwrap());
    assert!(
        claude_cfg.system_prompt_append.is_none(),
        "Claude carries guidance via --append-system-prompt without duplicating system_prompt_append"
    );
    assert!(
        claude_cfg.extra_args.windows(2).any(|w| w[0] == "--append-system-prompt" && w[1].contains(STEP_GUIDANCE)),
        "Claude structured launch must pass STEP_GUIDANCE in --append-system-prompt: {:?}",
        claude_cfg.extra_args
    );
    assert!(
        agy_append.contains(SWARM_TOOL_GUIDANCE),
        "Antigravity structured launch must direct swarms to TerminalX MCP manage_swarm: {agy_append}"
    );
    assert!(
        claude_cfg.extra_args.windows(2).any(|w| w[0] == "--append-system-prompt" && w[1].contains(SWARM_TOOL_GUIDANCE)),
        "Claude structured launch must include SWARM_TOOL_GUIDANCE when agent_tools_mcp is on: {:?}",
        claude_cfg.extra_args
    );
}

#[cfg_attr(windows, ignore = "runs a POSIX shell mock provider")]
#[test]
fn send_structured_stdio_mid_turn_steering_stays_in_turn_with_prompt_absorbed() {
    use crate::structured_chat::provider::{ProviderKind, StructuredEvent};
    use crate::structured_chat::TabStructuredState;

    let rig = Rig::new();
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION,
        "projectPath": rig._dir.path(),
        "cwd": rig._dir.path(),
        "title": "Structured Mid-Turn Steer",
        "created": index::now(),
        "modified": index::now(),
        "tabs": [{
            "id": TAB,
            "harness": "claude",
            "transport": "structuredStdio",
            "created": index::now()
        }]
    }))
    .unwrap();
    let tab = entry.tab(TAB).unwrap().clone();
    index::save(std::slice::from_ref(&entry)).unwrap();

    let script = r#"
        echo '{"type":"system","subtype":"init","session_id":"claude-steer-1","model":"claude-sonnet"}'
        while IFS= read -r line; do
            case "$line" in
                *"How is it going?"*)
                    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Almost done."}]}}'
                    echo '{"type":"result","subtype":"success","is_error":false,"result":"Almost done."}'
                    ;;
            esac
        done
        sleep 30
    "#;
    let config = serde_json::from_value(json!({
        "sessionId": SESSION,
        "tabId": TAB,
        "provider": "claude",
        "cwd": rig._dir.path(),
        "binary": "/bin/sh",
        "extraArgs": ["-c", script]
    }))
    .unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let manager_cb = rig.manager.clone();
    let rt_cb = Arc::clone(&rig.rt);
    let streamed = Arc::new(Mutex::new(String::new()));
    let streamed_cb = Arc::clone(&streamed);
    let engine = rig.manager.structured_chat();
    let info = engine
        .start_session(
            config,
            Some(Arc::new(move |ev| {
                if !matches!(ev.event, StructuredEvent::TurnStarted { turn_id: None, .. }) {
                    manager_cb.handle_structured_stdio_event(&rt_cb, SESSION, TAB, &ev.event, &streamed_cb);
                }
                let _ = tx.send(ev.event.clone());
            })),
        )
        .unwrap();
    assert!(matches!(
        rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        StructuredEvent::TurnStarted { .. }
    ));
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState {
            session_key: info.session_key,
            provider: ProviderKind::Claude,
            provider_session_id: Some("claude-steer-1".into()),
        });
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }

    let prompt = PromptText {
        request_id: None,
        collaboration: None,
        hold_if_busy: None,
        mobile: None,
        shared_connection: None,
        author: None,
        bot: None,
        agent: "How is it going?".into(),
        display: "How is it going?".into(),
        files: Vec::new(),
    };
    let outcome = {
        let rt = rig.rt.lock().unwrap();
        rig.manager
            .send_structured_stdio(
                rt,
                &rig.rt,
                &entry,
                &tab,
                prompt,
                Vec::new(),
                Vec::new(),
                None,
                None,
                false,
            )
            .expect("mid-turn steer on live StructuredStdio Claude must succeed")
    };
    assert!(!outcome.queued, "delivered mid-turn steer is not held in the backend queue");
    assert_eq!(outcome.events.len(), 2, "mid-turn steer emits queued user_message + prompt_absorbed");
    let seq = match &outcome.events[0].payload {
        Payload::UserMessage { text, queued, .. } => {
            assert_eq!(text, "How is it going?");
            assert!(*queued, "mid-turn steer must set queued: true so it stays inside the open turn");
            outcome.events[0].seq
        }
        other => panic!("expected UserMessage, got {other:?}"),
    };
    let absorbed_seq = match &outcome.events[1].payload {
        Payload::PromptAbsorbed { prompt_seq } if *prompt_seq == seq => outcome.events[1].seq,
        other => panic!("mid-turn steer must emit PromptAbsorbed for the steered message, got {other:?}"),
    };
    // Wait for the fast provider reply + TurnCompleted and confirm PromptAbsorbed
    // landed strictly ahead of both (never inverting reply order or reopening the
    // completed turn in `recovery::from_history`).
    loop {
        let ev = rx.recv_timeout(Duration::from_secs(5)).expect("fast steered reply completes");
        if matches!(ev, StructuredEvent::TurnCompleted { .. }) {
            break;
        }
    }
    let after_reply = rig.events();
    let reply_seq = after_reply
        .iter()
        .find_map(|ev| match &ev.payload {
            Payload::AssistantText { text, .. } if text.contains("Almost done.") => Some(ev.seq),
            _ => None,
        })
        .expect("steered turn emitted assistant reply");
    let completed_seq = after_reply
        .iter()
        .find_map(|ev| matches!(ev.payload, Payload::TurnCompleted { .. }).then_some(ev.seq))
        .expect("steered turn emitted TurnCompleted");
    assert!(
        absorbed_seq < reply_seq && reply_seq < completed_seq,
        "PromptAbsorbed ({absorbed_seq}) must precede AssistantText ({reply_seq}) and TurnCompleted ({completed_seq})"
    );
    assert_eq!(
        recovery::from_history(&after_reply),
        None,
        "PromptAbsorbed before TurnCompleted must not trigger a false Disconnected recovery on reload"
    );

    // Reopen the turn to test mid-turn delivery failures: both ordinary and
    // Portfolio Manager refused mid-turn steers must emit PromptWithdrawn.
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
        rt.lent_grant_id = Some("mismatched-grant-id".into());
    }
    let failed_prompt = PromptText {
        request_id: None,
        collaboration: None,
        hold_if_busy: None,
        mobile: None,
        shared_connection: None,
        author: None,
        bot: None,
        agent: "Any update?".into(),
        display: "Any update?".into(),
        files: Vec::new(),
    };
    let err = {
        let rt = rig.rt.lock().unwrap();
        rig.manager.send_structured_stdio(
            rt,
            &rig.rt,
            &entry,
            &tab,
            failed_prompt,
            Vec::new(),
            Vec::new(),
            None,
            None,
            false,
        )
    };
    assert!(err.is_err(), "credential binding mismatch must reject the steered write");
    let events = rig.events();
    let failed_seq = events
        .iter()
        .find_map(|ev| match &ev.payload {
            Payload::UserMessage { text, queued: true, .. } if text == "Any update?" => Some(ev.seq),
            _ => None,
        })
        .expect("failed steer published a provisional queued user_message");
    assert!(
        events.iter().any(|ev| matches!(
            ev.payload,
            Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == failed_seq
        )),
        "failed mid-turn steer must withdraw its provisional queued user_message"
    );

    let mut settings = store::settings::load();
    settings.experimental.portfolio = true;
    store::settings::save(&settings).unwrap();
    crate::store::workstreams::set_portfolio_manager(Some(SESSION.into())).unwrap();
    let pm_failed_prompt = PromptText {
        request_id: None,
        collaboration: None,
        hold_if_busy: None,
        mobile: None,
        shared_connection: None,
        author: None,
        bot: None,
        agent: "PM steer update?".into(),
        display: "PM steer update?".into(),
        files: Vec::new(),
    };
    let pm_err = {
        let rt = rig.rt.lock().unwrap();
        rig.manager.send_structured_stdio(
            rt,
            &rig.rt,
            &entry,
            &tab,
            pm_failed_prompt,
            Vec::new(),
            Vec::new(),
            None,
            None,
            true,
        )
    };
    assert!(
        pm_err.as_ref().is_err_and(|e| e.is::<PortfolioRefusal>()),
        "refused Portfolio Manager steer must return PortfolioRefusal, got {pm_err:?}"
    );
    let pm_events = rig.events();
    let pm_failed_seq = pm_events
        .iter()
        .find_map(|ev| match &ev.payload {
            Payload::UserMessage { text, queued: true, .. } if text == "PM steer update?" => Some(ev.seq),
            _ => None,
        })
        .expect("refused Portfolio Manager steer published a provisional queued user_message");
    assert!(
        pm_events.iter().any(|ev| matches!(
            ev.payload,
            Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } if prompt_seq == pm_failed_seq
        )),
        "refused Portfolio Manager mid-turn steer must also publish PromptWithdrawn"
    );

    engine.shutdown_all();
}

#[test]
fn the_row_of_one_session_is_told_by_those_on_its_branch_and_copies_no_others() {
    let rig = Rig::of(CliKind::Claude, "");
    let cwd = rig._dir.path().to_string_lossy().into_owned();
    let on = |id: &str, branch: &str, created: &str, archived: bool| -> index::SessionEntry { serde_json::from_value(json!({
        "id": id, "projectPath": cwd, "cwd": cwd, "title": id, "branch": branch, "archived": archived, "created": created, "modified": created, "tabs": [],
    })).unwrap() };
    let mut sessions = vec![
        on("older", "topic", "2026-01-01T00:00:00Z", false),
        on("newer", "topic", "2026-02-01T00:00:00Z", false),
        on("archived", "topic", "2026-03-01T00:00:00Z", true),
    ];
    sessions.extend((0..20).map(|n| on(&format!("other-{n}"), &format!("other-{n}"), "2026-01-01T00:00:00Z", false)));
    index::save(&sessions).unwrap();
    for id in ["older", "newer", "archived"] {
        let asked: Vec<_> = sessions.iter().filter(|session| session.id == id).cloned().collect();
        let among_all = rig.manager.row_statuses_among(&asked, &sessions);
        index::TEST_COPIES.with(|copies| copies.set(0));
        assert_eq!(rig.manager.row_statuses_of(&[id.to_string()]).unwrap(), among_all, "{id}");
        assert!(index::TEST_COPIES.with(std::cell::Cell::get) <= 3, "{id}");
        assert_eq!(among_all[id]["sharedBranch"], id != "newer", "{id}");
    }
    // Every session at once, as a phone and a paired device list them.
    let mut listed = sessions.clone();
    rig.manager.annotate_all_row_statuses(&mut listed);
    let mut among = sessions.clone();
    rig.manager.annotate_row_statuses_among(&mut among, &sessions);
    assert_eq!(listed, among);
}

#[test]
fn row_status_keeps_completed_tab_running_while_subagents_or_swarm_workers_are_active() {
    let rig = Rig::of(CliKind::Claude, "");
    let cwd = rig._dir.path().to_string_lossy().into_owned();
    let tmp = tempfile::tempdir().unwrap();

    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": SESSION, "projectPath": cwd, "cwd": cwd, "title": "Swarm & Subagent Status",
        "created": index::now(), "modified": index::now(),
        "tabs": [{
            "id": TAB, "harness": "antigravity", "transport": "structuredStdio",
            "status": "completed", "created": index::now()
        }]
    })).unwrap();
    index::save(std::slice::from_ref(&entry)).unwrap();

    // Completed tab with neither subagents nor swarm workers has no background activity.
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::None;
        rt.status = TabStatus::Completed;
        rt.structured_active_subagents.clear();
    }
    let rows = rig.manager.row_statuses_among(std::slice::from_ref(&entry), std::slice::from_ref(&entry));
    assert_eq!(rows[SESSION]["tabs"][0]["activity"], Value::Null);

    // Active provider subagent keeps the completed tab in "background" (Running, not Idle).
    rig.rt.lock().unwrap().structured_active_subagents.insert("child-1".into());
    let rows = rig.manager.row_statuses_among(std::slice::from_ref(&entry), std::slice::from_ref(&entry));
    assert_eq!(rows[SESSION]["tabs"][0]["activity"], json!("background"));
    assert!(rig.manager.background_work(SESSION, TAB).is_some());

    rig.rt.lock().unwrap().structured_active_subagents.clear();
    let rows = rig.manager.row_statuses_among(std::slice::from_ref(&entry), std::slice::from_ref(&entry));
    assert_eq!(rows[SESSION]["tabs"][0]["activity"], Value::Null);

    // Active structured background task also counts as background work.
    rig.rt.lock().unwrap().structured_bg_tasks.insert(
        "task-1".into(),
        crate::events::BackgroundTask {
            id: "task-1".into(),
            label: Some("cargo test".into()),
            kind: Some("background".into()),
            command: Some("cargo test".into()),
            output_file: None,
        },
    );
    assert_eq!(rig.manager.background_work(SESSION, TAB).as_deref(), Some("a background task it has not heard back from"));
    assert!(rig.manager.has_background_work());
    rig.rt.lock().unwrap().structured_bg_tasks.clear();
    assert_eq!(rig.manager.background_work(SESSION, TAB), None);

    // Active swarm worker on this coordinator tab also keeps it in "background" (Running).
    let swarm_mgr = Arc::new(crate::swarm_board::SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
    let host = Arc::new(crate::swarm_host::SwarmHost::new(swarm_mgr.clone(), Arc::new(rig.manager.clone())));
    assert!(rig.manager.set_swarm_host(host));
    let snap = swarm_mgr
        .register_or_get_coordinator(SESSION, TAB, &cwd, "Swarm", "Goal", None)
        .unwrap();
    swarm_mgr
        .add_worker(&snap.swarm_id, "worker-1", "Worker", "m", crate::swarm_board::SwarmWorkspaceMode::Inherit, "Do work", None)
        .unwrap();

    let rows = rig.manager.row_statuses_among(std::slice::from_ref(&entry), std::slice::from_ref(&entry));
    assert_eq!(rows[SESSION]["tabs"][0]["activity"], json!("background"));
    assert!(rig.manager.background_work(SESSION, TAB).is_some());

    // Unpumped pending wake on the coordinator after all workers are done/killed must NOT
    // keep tab_has_active_swarm_workers / background_work permanently active.
    swarm_mgr
        .post_message(&snap.swarm_id, "worker-1", "@coordinator Finished before kill.")
        .unwrap();
    swarm_mgr.kill_worker(&snap.swarm_id, "worker-1").unwrap();
    let rows = rig.manager.row_statuses_among(std::slice::from_ref(&entry), std::slice::from_ref(&entry));
    assert_eq!(rows[SESSION]["tabs"][0]["activity"], Value::Null);
    assert_eq!(rig.manager.background_work(SESSION, TAB), None);
}

impl Rig {
    /// A chat the index knows, whose Claude agent is alive (a stand-in process) and idle.
    fn chatting(model: &str) -> (Self, Arc<crate::structured_chat::StructuredChatEngine>) {
        use crate::structured_chat::{provider::ProviderKind, TabStructuredState};
        let rig = Self::on(CliKind::Claude, model, Some("high"));
        let engine = rig.manager.structured_chat().clone();
        let mut agent = crate::structured_chat::tests::stand_in_agent(SESSION, None);
        agent.tab_id = TAB.into();
        agent.model = Some(model.into());
        agent.effort = Some("high".into());
        engine.start_session(agent, None).unwrap();
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::StructuredStdio(TabStructuredState { session_key: format!("{SESSION}:{TAB}"), provider: ProviderKind::Claude, provider_session_id: None });
        rt.child = None;
        rt.turn_open = false;
        rt.status = TabStatus::Idle;
        drop(rt);
        (rig, engine)
    }

    fn tab(&self) -> TabEntry {
        index::get(SESSION).unwrap().tab(TAB).unwrap().clone()
    }
}

#[test]
fn a_chats_live_agent_is_running_between_its_turns_and_gone_once_stopped() {
    let (rig, engine) = Rig::chatting("opus");
    let manager = &rig.manager;
    assert!(manager.is_running(SESSION, TAB));
    assert!(manager.running_tabs().iter().any(|tab| tab.tab_id == TAB));
    // It has no pane or child whose environment could be asked about.
    assert!(!manager.runs_in_own_process(SESSION, TAB));
    let ops = crate::cloud_agents::ManagerOps { manager: manager.clone(), root: Some(rig._dir.path().to_string_lossy().into_owned()) };
    let process = || crate::cloud_agents::AgentOps::tabs(&ops).into_iter().find(|tab| tab.tab_id == TAB).map(|tab| tab.process);
    assert_eq!(process(), Some("running"));
    assert!(!crate::cloud_agents::AgentOps::busy(&ops, SESSION, TAB), "idle: a prompt goes straight in");

    // Idle, it does not keep its folder from being removed; in a turn it does.
    assert!(!manager.holds_checkout(SESSION, TAB));
    rig.rt.lock().unwrap().open_turn();
    assert!(manager.holds_checkout(SESSION, TAB));
    assert!(crate::cloud_agents::AgentOps::busy(&ops, SESSION, TAB));
    rig.rt.lock().unwrap().turn_open = false;

    engine.stop_session(SESSION, TAB).unwrap();
    assert!(!manager.is_running(SESSION, TAB));
    assert!(!manager.holds_checkout(SESSION, TAB));
    assert_ne!(process(), Some("running"));
}

#[test]
fn a_model_or_effort_picked_for_an_idle_claude_chat_replaces_its_agent_before_the_next_message() {
    let (rig, engine) = Rig::chatting("opus");
    assert!(!engine.settings_outdated(SESSION, TAB));
    rig.manager.set_model(SESSION, TAB, "haiku").unwrap();
    // Nothing runs, so it is what the next message uses, and says so at once.
    assert_eq!((rig.tab().model.as_str(), rig.tab().requested_model), ("haiku", None));
    assert!(engine.settings_outdated(SESSION, TAB), "the live agent still runs the old model");
    // Picked back: the agent there is runs it already.
    rig.manager.set_model(SESSION, TAB, "opus").unwrap();
    assert!(!engine.settings_outdated(SESSION, TAB));

    rig.manager.set_effort(SESSION, TAB, Some("low")).unwrap();
    assert_eq!(rig.tab().effort.as_deref(), Some("low"));
    assert!(matches!(rig.rt.lock().unwrap().engine, Engine::StructuredStdio(_)), "its conversation is kept");
    assert!(engine.retire_outdated(SESSION, TAB));
    assert!(!engine.is_alive(SESSION, TAB), "the next message starts one on the new effort");
    assert!(!engine.retire_outdated(SESSION, TAB));
    let _ = engine.stop_session(SESSION, TAB);
}

#[test]
fn a_model_picked_during_a_claude_chats_turn_waits_for_it_and_for_its_background_work() {
    use crate::structured_chat::provider::StructuredEvent;
    let (rig, engine) = Rig::chatting("opus");
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    let hear = |event: StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &Mutex::new(String::new()));
    let task = |running: bool| StructuredEvent::BackgroundTask { task_id: "b1".into(), tool_use_id: None, running, label: Some("dev server".into()), output_file: None };
    rig.manager.set_model(SESSION, TAB, "haiku").unwrap();
    rig.manager.set_effort(SESSION, TAB, None).unwrap();
    let waiting = |tab: &TabEntry| (tab.model.clone(), tab.requested_model.clone(), tab.effort.clone(), tab.requested_effort.clone());
    let asked = ("opus".to_string(), Some("haiku".to_string()), Some("high".to_string()), Some(String::new()));
    assert_eq!(waiting(&rig.tab()), asked, "what runs is still what is shown as running");
    assert!(!engine.settings_outdated(SESSION, TAB));

    // The turn ends with a background task left running, which ending the agent would kill.
    hear(task(true));
    hear(StructuredEvent::ProviderExited { code: Some(1), stderr: String::new() });
    assert_eq!(waiting(&rig.tab()), asked);
    hear(task(false));
    assert_eq!(waiting(&rig.tab()), ("haiku".to_string(), None, None, None));
    assert!(engine.settings_outdated(SESSION, TAB));
    let _ = engine.stop_session(SESSION, TAB);
}

#[test]
fn what_a_chats_agent_had_said_is_kept_when_it_dies_mid_answer() {
    use crate::structured_chat::provider::StructuredEvent;
    let (rig, engine) = Rig::chatting("opus");
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    let streamed = Mutex::new(String::new());
    let hear = |event: StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed);
    for text in ["Half of ", "an answer"] {
        hear(StructuredEvent::TokenDelta { text: text.into(), block_id: Some("m1".into()) });
    }
    hear(StructuredEvent::ProviderExited { code: Some(137), stderr: String::new() });
    let events = rig.events();
    let said = events.iter().position(|e| matches!(&e.payload, Payload::AssistantText { text, .. } if text == "Half of an answer"));
    let ended = events.iter().position(|e| matches!(e.payload, Payload::TurnCompleted { status: TurnStatus::Error, .. }));
    assert!(said.is_some() && said < ended, "said {said:?}, ended {ended:?}");
    assert_eq!(events.iter().filter(|e| matches!(e.payload, Payload::AssistantText { .. })).count(), 1);
    let _ = engine.stop_session(SESSION, TAB);
}

/// What Claude Code says at the end of a lost connection, after its own retries.
const LOST: &str = "API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.";

fn failed(message: &str) -> crate::structured_chat::provider::StructuredEvent {
    crate::structured_chat::provider::StructuredEvent::TurnFailed { turn_id: None, message: message.into(), recoverable: true }
}

/// Over pipes too, only a general failure is an end told as failed. What asks something of the reader leaves its
/// warning, once, and waits.
#[test]
fn a_chats_turn_that_fails_waits_with_its_warning_unless_the_failure_is_a_general_one() {
    use crate::structured_chat::provider::StructuredEvent;
    let refused = || StructuredEvent::AuthRequired { provider: "claude".into(), message: "Not logged in · Please run /login".into(), retry_attempts: 1 };
    for (end, warning) in [
        (failed(LOST), Some(RecoveryKind::Disconnected)),
        (failed("You've hit your session limit · resets 8pm"), Some(RecoveryKind::UsageLimit)),
        (failed("Prompt is too long"), Some(RecoveryKind::ContextLimit)),
        (failed("API Error: Request rejected (429)"), Some(RecoveryKind::Capacity)),
        (refused(), Some(RecoveryKind::SignedOut)),
        (failed("API Error: 400 The request was refused."), None),
        (StructuredEvent::ProviderExited { code: Some(1), stderr: String::new() }, None),
    ] {
        // Each rig holds the test home's lock.
        let (rig, engine) = Rig::chatting("opus");
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.open_turn();
            rt.status = TabStatus::InProgress;
        }
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &end, &Mutex::new(String::new()));
        let raised: Vec<_> = rig.events().iter().filter_map(|e| match &e.payload { Payload::Recovery { kind } => *kind, _ => None }).collect();
        assert_eq!(raised, Vec::from_iter(warning), "{end:?}");
        let (status, told) = { let rt = rig.rt.lock().unwrap(); (rt.status, told_failed(&rt)) };
        assert_eq!((status, told), if warning.is_some() { (TabStatus::Waiting, false) } else { (TabStatus::Completed, true) }, "{end:?}");
        assert!(!rig.turn_open());
        let _ = engine.stop_session(SESSION, TAB);
    }
}

/// The same for Codex, from the lines its app-server 0.180 writes: an error, and the end of the turn with the same words.
/// One it will try again is no end: without a network it waits by itself, for as long as that takes.
#[test]
fn a_codex_chats_turn_that_fails_waits_with_its_warning_unless_the_failure_is_a_general_one() {
    use crate::structured_chat::{codex_pool::CodexProtocol, provider::ProviderKind};
    for (words, warning) in [
        ("stream disconnected before completion: Transport error: network error: error decoding response body", Some(RecoveryKind::Disconnected)),
        ("You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 8:35 PM.", Some(RecoveryKind::UsageLimit)),
        ("Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.", Some(RecoveryKind::ContextLimit)),
        ("unexpected status 401 Unauthorized: Incorrect API key provided.", Some(RecoveryKind::SignedOut)),
        (r#"{"error":{"type":"invalid_request_error","message":"The request was refused."}}"#, None),
    ] {
        let (rig, engine) = Rig::codex_asked_over_pipes();
        let mut agent = crate::structured_chat::tests::stand_in_agent(SESSION, None);
        (agent.provider, agent.provider_session_id) = (ProviderKind::Codex, Some("thread".into()));
        let mut codex = CodexProtocol::new(&agent);
        let streamed = Mutex::new(String::new());
        let mut hear = |line: serde_json::Value| {
            for event in codex.receive(Some(&line), 1).events { rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed); }
        };
        let error = |words: &str, again: bool| json!({ "method": "error", "params": { "threadId": "thread", "turnId": "turn", "willRetry": again, "error": { "message": words } } });
        hear(json!({ "method": "turn/started", "params": { "threadId": "thread", "turn": { "id": "turn", "status": "inProgress" } } }));
        hear(error("Reconnecting... waiting for network", true));
        assert_eq!((rig.turn_open(), rig.status(), rig.recovery()), (true, TabStatus::InProgress, None), "{words}");
        hear(error(words, false));
        hear(json!({ "method": "turn/completed", "params": { "threadId": "thread", "turn": { "id": "turn", "status": "failed", "error": { "message": words } } } }));
        let events = rig.events();
        let raised: Vec<_> = events.iter().filter_map(|e| match &e.payload { Payload::Recovery { kind } => *kind, _ => None }).collect();
        let ends = events.iter().filter(|e| matches!(e.payload, Payload::TurnCompleted { .. })).count();
        assert_eq!((raised, ends), (Vec::from_iter(warning), 1), "{words}");
        let (status, told) = { let rt = rig.rt.lock().unwrap(); (rt.status, told_failed(&rt)) };
        assert_eq!((status, told), if warning.is_some() { (TabStatus::Waiting, false) } else { (TabStatus::Completed, true) }, "{words}");
        let _ = engine.stop_session(SESSION, TAB);
    }
}

/// Codex's own words again, for what goes on by itself: after a lost connection within seconds, which the tab says. After
/// a plan's limit when it ends, in hours, which its row says and which is no reason to tell the chat as at work.
#[test]
fn a_codex_chat_goes_on_when_its_own_words_say_it_can() {
    use crate::structured_chat::{codex_pool::CodexProtocol, provider::ProviderKind};
    let fails = |words: &str, before: &str| {
        let (rig, engine) = Rig::codex_asked_over_pipes();
        let mut agent = crate::structured_chat::tests::stand_in_agent(SESSION, None);
        (agent.provider, agent.provider_session_id) = (ProviderKind::Codex, Some("thread".into()));
        let mut codex = CodexProtocol::new(&agent);
        for line in [
            json!({ "method": "turn/started", "params": { "threadId": "thread", "turn": { "id": "turn", "status": "inProgress" } } }),
            json!({ "method": "error", "params": { "threadId": "thread", "turnId": "turn", "willRetry": true, "error": { "message": before } } }),
            json!({ "method": "error", "params": { "threadId": "thread", "turnId": "turn", "willRetry": false, "error": { "message": words } } }),
            json!({ "method": "turn/completed", "params": { "threadId": "thread", "turn": { "id": "turn", "status": "failed", "error": { "message": words } } } }),
        ] {
            for event in codex.receive(Some(&line), 1).events { rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &Mutex::new(String::new())); }
        }
        (rig, engine)
    };
    {
        let (rig, engine) = fails("stream disconnected before completion: Transport error: network error: error decoding response body", "Reconnecting... 1/1");
        let armed = rig.timer().expect("it goes on by itself");
        assert!(armed.cut_off.is_some());
        let until = Instant::now() + Duration::from_secs(5);
        while rig.tab().goes_on_at() != Some(armed.resume_at_ms) { assert!(Instant::now() < until, "the tab says when"); std::thread::sleep(MOMENT); }
        assert_eq!(rig.manager.auto_resume().process_due(armed.resume_at_ms), 1);
        assert_eq!((rig.times_it_went_on(), rig.status()), (1, TabStatus::InProgress));
        let _ = engine.stop_session(SESSION, TAB);
    }
    {
        // The time stands only in these words.
        let (rig, engine) = fails("You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 8:35 PM.", "Reconnecting... 1/1");
        let armed = rig.timer().expect("it goes on when the limit ends");
        assert!(armed.cut_off.is_none());
        let limit = rig.tab().usage_limit().expect("the row says so");
        assert_eq!(limit.resets_at_ms, Some(armed.resets_at_ms));
        assert_eq!((rig.tab().goes_on_at(), rig.status()), (None, TabStatus::Waiting));
        let _ = engine.stop_session(SESSION, TAB);
    }
}

/// What `wait` is told of a chat over pipes: a general failure is one, though it left no warning, and one that is cut off
/// needs nobody until its time has run out.
#[test]
fn a_wait_hears_that_a_chat_over_pipes_failed_or_goes_on() {
    let end = |rig: &Rig, words: &str| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &failed(words), &Mutex::new(String::new()));
    let seen = |rig: &Rig| { let view = rig.manager.wait_view(SESSION, TAB); (view.status, view.recovery, view.goes_on, view.failed) };
    {
        let (rig, engine) = Rig::asked_over_pipes();
        end(&rig, "API Error: 400 The request was refused.");
        assert_eq!(seen(&rig), (TabStatus::Completed, None, false, true));
        assert_eq!(crate::worker_report::why_it_failed(&rig.events()).as_deref(), Some("API Error: 400 The request was refused."));
        let _ = engine.stop_session(SESSION, TAB);
    }
    let (rig, engine) = Rig::asked_over_pipes();
    end(&rig, LOST);
    // At once: whoever waits is woken by the state, before the timer is set.
    assert_eq!(seen(&rig), (TabStatus::Waiting, Some(RecoveryKind::Disconnected), true, false));
    rig.timer().expect("it goes on by itself");
    rig.manager.auto_resume().cancel(SESSION, TAB, "user_cancelled").unwrap();
    rig.rt.lock().unwrap().recovery_since = Some(Instant::now() - index::GOES_ON_KNOWN);
    assert_eq!(seen(&rig), (TabStatus::Waiting, Some(RecoveryKind::Disconnected), false, false), "nothing goes on");
    let _ = engine.stop_session(SESSION, TAB);
}

/// A wait that runs while the connection is lost answers when the chat has gone on and ended.
#[test]
fn a_running_wait_outlasts_a_lost_connection() {
    use crate::structured_chat::provider::{StructuredEvent, StructuredTurnStatus};
    let (rig, engine) = Rig::asked_over_pipes();
    let tell = |event: &StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, event, &Mutex::new(String::new()));
    let service = crate::control::ControlService::headless(rig.manager.sink.clone(), rig.manager.clone(), crate::hooks::prepare_control().unwrap(), "test".into());
    let waiting = std::thread::spawn(move || service.execute_for_tests("wait", json!({ "target": SESSION, "timeoutSeconds": 30, "withReply": true })).unwrap());
    std::thread::sleep(Duration::from_millis(300));
    tell(&failed(LOST));
    let armed = rig.timer().expect("it goes on by itself");
    std::thread::sleep(Duration::from_millis(300));
    assert!(!waiting.is_finished(), "it goes on by itself: nobody is needed");
    assert_eq!(rig.manager.auto_resume().process_due(armed.resume_at_ms), 1);
    tell(&StructuredEvent::TurnCompleted { turn_id: None, status: StructuredTurnStatus::Completed, final_text: Some("Done.".into()), usage: None });
    let answer = waiting.join().unwrap();
    assert_eq!((answer["reason"].as_str(), answer["reply"].as_str()), (Some("stop"), Some("Done.")), "{answer}");
    let _ = engine.stop_session(SESSION, TAB);
}

/// What fails while no turn runs, a conversation opened ahead say, cuts nothing off: the turn before it ended well.
#[test]
fn a_failure_after_the_turn_sets_no_timer() {
    use crate::structured_chat::provider::{StructuredEvent, StructuredTurnStatus};
    let (rig, engine) = Rig::asked_over_pipes();
    let tell = |event: &StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, event, &Mutex::new(String::new()));
    tell(&StructuredEvent::TurnCompleted { turn_id: None, status: StructuredTurnStatus::Completed, final_text: Some("Done.".into()), usage: None });
    tell(&failed(LOST));
    assert_eq!(rig.timer(), None);
    let _ = engine.stop_session(SESSION, TAB);
}

/// What the lists say of each ending, now, once the agent has exited after it, and in the next runtime.
#[test]
fn the_row_of_a_chat_over_pipes_says_how_its_turn_ended() {
    use crate::structured_chat::provider::StructuredEvent;
    let row = |manager: &SessionManager| {
        let sessions = [index::get(SESSION).unwrap()];
        row_status::select(&manager.row_statuses_among(&sessions, &sessions)[SESSION])["id"].as_str().unwrap().to_owned()
    };
    let refused = StructuredEvent::AuthRequired { provider: "claude".into(), message: "Not logged in · Please run /login".into(), retry_attempts: 1 };
    for (end, said) in [
        (failed(LOST), "needs_attention"),
        (failed("You've hit your session limit · resets 8pm"), "needs_attention"),
        (failed("Prompt is too long"), "needs_attention"),
        (refused, "setup_failed"),
        (failed("API Error: 400 The request was refused."), "turn_failed"),
    ] {
        let (rig, engine) = Rig::chatting("opus");
        let tell = |event: &StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, event, &Mutex::new(String::new()));
        rig.rt.lock().unwrap().open_turn();
        rig.manager.set_status(&mut rig.rt.lock().unwrap(), TabStatus::InProgress);
        tell(&end);
        let warning = rig.recovery();
        assert_eq!(row(&rig.manager), said, "{end:?}");
        assert_eq!(rig.tab().turn_failed(), said == "turn_failed", "{end:?}");
        // Its process ends with an error a while after the turn: no turn ended with it.
        tell(&StructuredEvent::ProviderExited { code: Some(1), stderr: String::new() });
        assert_eq!((row(&rig.manager).as_str(), rig.recovery()), (said, warning), "{end:?}, then its agent exited");
        let _ = engine.stop_session(SESSION, TAB);
        // The next runtime tells a failed turn until it is read. It raises nothing for the others by itself.
        rig.manager.stop_all_confirmed().unwrap();
        idle_orphaned_tabs();
        let later = SessionManager::new(
            Arc::new(crate::sink::BroadcastSink::new(16)), Arc::new(crate::sink::NoObserver),
            Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
        );
        assert_eq!(row(&later) == "turn_failed", said == "turn_failed", "{end:?}, after a restart");
        later.mark_read(SESSION, TAB).unwrap();
        assert_ne!(row(&later), "turn_failed", "{end:?}, read");
    }
}

/// Whatever a person is needed for is still said by the next runtime, though nobody opens the chat, and once only: the
/// windows knew of it. A failed turn is told as failed, as before.
#[test]
fn a_chat_over_pipes_that_needs_a_person_still_says_so_in_the_next_runtime() {
    use crate::structured_chat::provider::StructuredEvent;
    let refused = StructuredEvent::AuthRequired { provider: "claude".into(), message: "Not logged in · Please run /login".into(), retry_attempts: 1 };
    let ends = [
        (failed("You've hit your session limit · resets 8pm"), false, RecoveryKind::UsageLimit),
        (failed(LOST), true, RecoveryKind::Disconnected),
        (failed(LOST), false, RecoveryKind::Disconnected),
        (failed("Prompt is too long"), false, RecoveryKind::ContextLimit),
        (refused, false, RecoveryKind::SignedOut),
    ];
    for ((end, put_off, warning), in_order) in ends.iter().flat_map(|end| [(end.clone(), false), (end.clone(), true)]) {
        let end = (end, if in_order { "ended in order" } else { "killed" });
        let (rig, engine) = Rig::asked_over_pipes();
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &end.0, &Mutex::new(String::new()));
        let timer = rig.timer();
        assert!(timer.is_some() || warning != RecoveryKind::Disconnected, "it goes on by itself");
        if put_off { rig.manager.auto_resume().cancel(SESSION, TAB, "user_cancelled").unwrap(); }
        // What the timer says of itself is on the tab before the runtime ends.
        let until = Instant::now() + Duration::from_secs(5);
        while rig.tab().goes_on_at() != rig.manager.auto_resume().goes_on_at(SESSION, TAB) && Instant::now() < until { std::thread::sleep(Duration::from_millis(20)); }
        assert_eq!((rig.tab().status, rig.recovery()), (TabStatus::Waiting, Some(warning)), "{end:?}");
        let limit = rig.tab().usage_limit();
        assert_eq!(limit.is_some(), warning == RecoveryKind::UsageLimit, "{end:?}");
        let _ = engine.stop_session(SESSION, TAB);

        // Killed, nothing settles the tab. In order, every tab is stopped.
        if in_order { rig.manager.stop_all_confirmed().unwrap(); }
        let left = idle_orphaned_tabs_except(&Default::default(), &Default::default());
        let later = SessionManager::new(
            Arc::new(crate::sink::BroadcastSink::new(16)), Arc::new(crate::sink::NoObserver),
            Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
        );
        assert_eq!(rig.tab().status, TabStatus::Waiting, "{end:?}, before anybody has looked");
        later.settle_left_waiting(&left);
        let rt = later.runtime(SESSION, TAB).unwrap();
        assert_eq!(rt.lock().unwrap().recovery, Some(warning), "{end:?}, after a restart");
        assert_eq!((rig.tab().status, rig.tab().goes_on_at(), rig.tab().usage_limit()), (TabStatus::Waiting, None, limit), "{end:?}, after a restart");
        let sessions = [index::get(SESSION).unwrap()];
        let said = if warning == RecoveryKind::SignedOut { "setup_failed" } else { "needs_attention" };
        assert_eq!(row_status::select(&later.row_statuses_among(&sessions, &sessions)[SESSION])["id"], said, "{end:?}, after a restart");
    }
}

/// An agent that dies in a quiet chat failed no turn: the chat stays as it was, read or not, and sends nothing, whatever
/// the agent's last words were. In a turn, the same exit is a failure.
#[test]
fn an_agent_that_exits_in_a_quiet_chat_fails_no_turn() {
    use crate::structured_chat::provider::{StructuredEvent, StructuredTurnStatus};
    let exit = StructuredEvent::ProviderExited { code: Some(1), stderr: "Connection error.".into() };
    let done = StructuredEvent::TurnCompleted { turn_id: None, status: StructuredTurnStatus::Completed, final_text: Some("Done.".into()), usage: None };
    let refused = failed("API Error: 400 The request was refused.");
    // How the turn ended, whether somebody looked at it since, and what stands on the tab from then on.
    for (end, read, stands) in [
        (&done, true, (TabStatus::Idle, false)),
        (&done, false, (TabStatus::Completed, false)),
        (&refused, true, (TabStatus::Idle, false)),
        (&refused, false, (TabStatus::Completed, true)),
    ] {
        let (rig, engine) = Rig::asked_over_pipes();
        let tell = |event: &StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, event, &Mutex::new(String::new()));
        let tab = || (rig.tab().status, rig.tab().turn_failed());
        tell(end);
        if read { rig.manager.mark_read(SESSION, TAB).unwrap(); }
        assert_eq!(tab(), stands, "{end:?}, read: {read}");
        tell(&exit);
        assert_eq!(tab(), stands, "{end:?}, read: {read}, then its agent exited");
        assert_eq!(told_failed(&rig.rt.lock().unwrap()), stands.1, "{end:?}, read: {read}");
        assert_eq!(rig.timer(), None, "{end:?}, read: {read}: no turn was cut off");
        let _ = engine.stop_session(SESSION, TAB);
        rig.manager.stop_all_confirmed().unwrap();
        assert_eq!(tab(), stands, "{end:?}, read: {read}, then the runtime ended");
    }
    let (rig, engine) = Rig::asked_over_pipes();
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &StructuredEvent::ProviderExited { code: Some(1), stderr: String::new() }, &Mutex::new(String::new()));
    assert_eq!((rig.tab().status, rig.tab().turn_failed()), (TabStatus::Completed, true), "in a turn it is a failure");
    let _ = engine.stop_session(SESSION, TAB);
}

/// While its timer runs, such a chat is at work in the lists, whether its agent still lives or not.
#[test]
fn a_chat_over_pipes_is_at_work_in_the_lists_until_it_goes_on() {
    use crate::structured_chat::provider::StructuredEvent;
    let (rig, engine) = Rig::asked_over_pipes();
    let tell = |event: &StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, event, &Mutex::new(String::new()));
    let facts = || {
        let sessions = [index::get(SESSION).unwrap()];
        rig.manager.row_statuses_among(&sessions, &sessions)[SESSION]["tabs"][0].clone()
    };
    tell(&failed(LOST));
    let armed = rig.timer().expect("it goes on by itself");
    assert_eq!(facts(), json!({ "status": "in_progress", "activity": "going_on" }));
    tell(&StructuredEvent::ProviderExited { code: Some(1), stderr: String::new() });
    assert_eq!(rig.timer().map(|still| still.dispatch_id), Some(armed.dispatch_id));
    assert_eq!(facts(), json!({ "status": "in_progress", "activity": "going_on" }), "its agent exited meanwhile");
    // Told not to: it needs the person, and did not fail.
    rig.manager.auto_resume().cancel(SESSION, TAB, "user_cancelled").unwrap();
    assert_eq!(facts(), json!({ "status": "waiting", "activity": null }));
    let _ = engine.stop_session(SESSION, TAB);
}

impl Rig {
    /// A chat over pipes in a turn that the person at this computer asked for.
    fn asked_over_pipes() -> (Self, Arc<crate::structured_chat::StructuredChatEngine>) {
        let (rig, engine) = Self::sent_over_pipes();
        index::update_tab(SESSION, TAB, |tab| { tab.provider_session_id = Some("conv-1".into()); Ok(()) }).unwrap();
        writes_down("Fix the check.", &index::now());
        (rig, engine)
    }

    /// The same with Codex, which has written the message into the file of its thread `thread`.
    fn codex_asked_over_pipes() -> (Self, Arc<crate::structured_chat::StructuredChatEngine>) {
        let (rig, engine) = Self::sent_over_pipes();
        index::update_tab(SESSION, TAB, |tab| { (tab.harness, tab.provider_session_id) = ("codex".into(), Some("thread".into())); Ok(()) }).unwrap();
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.harness = "codex".into();
            if let Engine::StructuredStdio(state) = &mut rt.engine { state.provider = crate::structured_chat::provider::ProviderKind::Codex; }
        }
        writes_down("Fix the check.", &index::now());
        (rig, engine)
    }

    /// The same before its agent has read the message.
    fn sent_over_pipes() -> (Self, Arc<crate::structured_chat::StructuredChatEngine>) {
        let (rig, engine) = Rig::chatting("opus");
        index::update_tab(SESSION, TAB, |tab| { tab.transport = index::AgentTransport::StructuredStdio; Ok(()) }).unwrap();
        // Where the app itself reads a chat, as whoever waits for one does.
        rig.rt.lock().unwrap().log_path = store::log_path(SESSION, TAB).unwrap();
        rig.manager.send_from_person(SESSION, TAB, "Fix the check.".into(), Vec::new(), None, Vec::new(), None).unwrap();
        assert!(rig.turn_open());
        (rig, engine)
    }

    /// The timer of a turn that goes on, or `None` once it had time to be set.
    fn timer(&self) -> Option<crate::session_recovery::AutoResumeEntry> {
        let waiting = || self.manager.auto_resume().get(SESSION, TAB).filter(|entry| entry.status.is_pending());
        let until = Instant::now() + Duration::from_millis(800);
        while waiting().is_none() && Instant::now() < until { std::thread::sleep(Duration::from_millis(20)); }
        waiting()
    }

    fn times_it_went_on(&self) -> usize {
        self.events().iter().filter(|e| matches!(&e.payload, Payload::UserMessage { text, .. } if text.starts_with("The connection was lost in the middle of your last turn"))).count()
    }
}

/// A chat over pipes that lost its connection says that it goes on, and does so once, and not after a person's no.
#[test]
fn a_chat_over_pipes_goes_on_once_after_a_lost_connection() {
    let lose = |rig: &Rig| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &failed(LOST), &Mutex::new(String::new()));
    {
        let (rig, engine) = Rig::asked_over_pipes();
        lose(&rig);
        let armed = rig.timer().expect("it goes on by itself");
        assert!(armed.cut_off.as_ref().is_some_and(|cut_off| cut_off.cause == cut_off::Cause::Disconnected));
        assert_eq!(rig.status(), TabStatus::Waiting);
        let until = Instant::now() + Duration::from_secs(5);
        while rig.tab().goes_on_at() != Some(armed.resume_at_ms) { assert!(Instant::now() < until, "the tab says when"); std::thread::sleep(MOMENT); }
        let resumes = rig.manager.auto_resume();
        assert_eq!(resumes.process_due(armed.resume_at_ms), 1);
        assert_eq!((rig.times_it_went_on(), rig.status(), rig.banner()), (1, TabStatus::InProgress, None));
        assert_eq!(resumes.process_due(armed.resume_at_ms), 0);
        assert_eq!(rig.times_it_went_on(), 1, "nothing is sent twice");
        // Still the same person's turn: cut off again, it goes on again.
        lose(&rig);
        let again = rig.timer().expect("it goes on again");
        assert_ne!(again.dispatch_id, armed.dispatch_id);
        assert_eq!(again.attempts_used, 1, "its own word to go on is no new message");
        let _ = engine.stop_session(SESSION, TAB);
    }
    {
        let (rig, engine) = Rig::asked_over_pipes();
        let set_aside = || index::get(SESSION).unwrap().set_aside.is_some();
        index::update(|sessions| { sessions[0].set_aside = Some(index::SetAside { until: None, at: index::now() }); Ok(()) }).unwrap();
        lose(&rig);
        let armed = rig.timer().expect("it goes on by itself");
        assert!(set_aside(), "nobody is called for a chat that goes on");
        rig.manager.auto_resume().cancel(SESSION, TAB, "user_cancelled").unwrap();
        assert!(!set_aside(), "told not to go on, it wants the person");
        assert_eq!(rig.manager.auto_resume().process_due(armed.resume_at_ms), 0);
        assert_eq!((rig.times_it_went_on(), rig.status(), rig.banner()), (0, TabStatus::Waiting, Some(RecoveryKind::Disconnected)));
        let _ = engine.stop_session(SESSION, TAB);
    }
    // Asking again does not mend these.
    for end in ["API Error: 400 The request was refused.", "Prompt is too long"] {
        let (rig, engine) = Rig::asked_over_pipes();
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &failed(end), &Mutex::new(String::new()));
        assert_eq!(rig.timer(), None, "{end}");
        let _ = engine.stop_session(SESSION, TAB);
    }
}

/// The runtime ended under a chat over pipes: the next one takes its turn up, once.
#[test]
fn a_turn_over_pipes_that_a_restart_cut_off_is_taken_up_once() {
    let (rig, engine) = Rig::asked_over_pipes();
    // As the next runtime finds the tab: no agent in it, and no end in its transcript.
    engine.stop_session(SESSION, TAB).unwrap();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::None;
        rt.turn_open = false;
        rt.turn_local_owner_generation = None;
    }
    let none = HashSet::new();
    rig.manager.continue_cut_off_turns(&HashSet::new(), &none);
    let resumes = rig.manager.auto_resume();
    let armed = resumes.get(SESSION, TAB).expect("it goes on by itself");
    assert!(armed.status.is_pending() && armed.cut_off.is_some_and(|cut_off| cut_off.cause == cut_off::Cause::Restarted));
    resumes.cancel(SESSION, TAB, "user_cancelled").unwrap();
    rig.manager.continue_cut_off_turns(&HashSet::new(), &none);
    assert!(!resumes.get(SESSION, TAB).unwrap().status.is_pending());
}

impl Rig {
    /// A chat over pipes whose runtime was killed while a command of its turn waited for its card, as the next runtime
    /// finds it: no agent, and neither an end nor an answer in the transcript.
    fn killed_over_an_open_card() -> (Self, Arc<crate::structured_chat::StructuredChatEngine>) {
        let (rig, engine) = Rig::asked_over_pipes();
        let mut rt = rig.rt.lock().unwrap();
        for payload in [
            json!({ "type": "tool_call_started", "callId": "call-1", "name": "commandExecution", "toolType": "other", "input": "/bin/zsh -lc 'make release'" }),
            json!({ "type": "permission_requested", "requestId": "r1", "toolUseId": "call-1", "toolName": "item/commandExecution/requestApproval", "input": { "command": "make release" }, "options": [] }),
        ] {
            rig.manager.publish(&mut rt, serde_json::from_value(payload).unwrap(), None);
        }
        drop(rt);
        engine.stop_session(SESSION, TAB).unwrap();
        rig.next_runtime();
        (rig, engine)
    }

    /// Nothing of the tab is in memory: what a runtime knows of it before anybody opened it.
    fn next_runtime(&self) {
        let mut rt = self.rt.lock().unwrap();
        rt.engine = Engine::None;
        rt.pending.clear();
        (rt.turn_open, rt.turn_local_owner_generation, rt.recovery, rt.status, rt.history_reconciled) = (false, None, None, TabStatus::Idle, false);
    }

    fn open_the_chat(&self) { self.manager.load_events_tail(SESSION, TAB, None, None, true).unwrap(); }
}

/// The tab's agent writes `text`, said to it at `at`, into the file it keeps of the conversation: as Claude Code 2.1.358
/// does it in a terminal and over pipes, where nobody typed it for the program, and as Codex does it.
fn writes_down(text: &str, at: &str) {
    let tab = index::get(SESSION).unwrap().tab(TAB).unwrap().clone();
    let id = tab.provider_session_id.as_deref().unwrap();
    if tab.harness == "codex" {
        return writes_line(json!({ "timestamp": at, "type": "event_msg", "payload": { "type": "item_completed", "item": { "type": "UserMessage", "id": "user-1", "content": [{ "type": "text", "text": text, "text_elements": [] }] } } }));
    }
    let mut record = json!({ "timestamp": at, "parentUuid": null, "isSidechain": false, "type": "user", "uuid": "u-1", "userType": "external", "sessionId": id, "message": { "role": "user", "content": text } });
    if tab.transport == index::AgentTransport::StructuredStdio {
        writes_line(json!({ "timestamp": at, "type": "queue-operation", "operation": "enqueue", "sessionId": id, "content": text }));
        writes_line(json!({ "timestamp": at, "type": "queue-operation", "operation": "dequeue", "sessionId": id }));
        (record["turnOrigin"], record["promptId"]) = (json!("sdk"), json!("p-1"));
    } else {
        record["origin"] = json!({ "kind": "human" });
    }
    writes_line(record);
}

/// One line at the end of the file the tab's agent keeps of its conversation.
fn writes_line(record: serde_json::Value) {
    let entry = index::get(SESSION).unwrap();
    let tab = entry.tab(TAB).unwrap();
    let id = tab.provider_session_id.as_deref().unwrap();
    let file = if tab.harness == "codex" {
        codex::home::managed_root().unwrap().join(format!("sessions/2026/12/31/rollout-2026-12-31T10-00-00-{id}.jsonl"))
    } else {
        claude::transcript::transcript_in(&crate::agent_data::claude_projects_root().unwrap(), tab.effective_cwd(&entry.cwd), id)
    };
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    use std::io::Write;
    std::fs::OpenOptions::new().create(true).append(true).open(file).unwrap().write_all(format!("{record}\n").as_bytes()).unwrap();
}

/// A chat whose runtime was killed, as its transcript and its agent's own file have it, and the runtime after it.
struct Killed {
    manager: SessionManager,
    seq: u64,
    _dir: tempfile::TempDir,
    _home: store::TempHome,
}

const TERMINAL: &str = "pty";
const PIPES: &str = "structuredStdio";
const NATIVE: &str = "experimentalCodexStdio";
/// Every agent whose own file is read, by the way it runs.
const ENGINES: [(&str, &str); 5] = [("claude", TERMINAL), ("codex", TERMINAL), ("codex", NATIVE), ("claude", PIPES), ("codex", PIPES)];

impl Killed {
    fn new(harness: &str, transport: &str, conversation: Option<&str>) -> Self {
        let home = store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let mut tab = json!({ "id": TAB, "harness": harness, "providerSessionId": conversation, "created": index::now() });
        if transport != TERMINAL { tab["transport"] = json!(transport); }
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": SESSION, "projectPath": dir.path(), "cwd": dir.path(), "title": "killed", "created": index::now(), "modified": index::now(), "tabs": [tab]
        })).unwrap();
        index::save(&[entry]).unwrap();
        Self { manager: Self::runtime(), seq: 0, _dir: dir, _home: home }
    }

    fn runtime() -> SessionManager {
        let manager = SessionManager::new(
            Arc::new(crate::sink::BroadcastSink::new(64)), Arc::new(crate::sink::NoObserver), Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
        manager.enable_local_auto_resume();
        manager
    }

    fn logged_at(&mut self, at: &str, payload: serde_json::Value) -> u64 {
        self.seq += 1;
        let event = json!({ "id": format!("before-{}", self.seq), "sessionId": SESSION, "tabId": TAB, "harness": self.tab().harness, "seq": self.seq, "ts": at, "payload": payload });
        store::append_line(&store::log_path(SESSION, TAB).unwrap(), &event.to_string()).unwrap();
        self.seq
    }

    fn logged(&mut self, payload: serde_json::Value) -> u64 { self.logged_at(&index::now(), payload) }

    /// A message of the person's, as the tab's transport writes it, and what the app says before its agent has read it.
    fn sent(&mut self, text: &str) -> u64 {
        let native = codex_stdio::selected(&self.tab());
        let seq = self.logged(json!({ "type": "user_message", "text": text, "queued": native }));
        match self.tab().transport {
            index::AgentTransport::StructuredStdio => { self.logged(json!({ "type": "turn_started" })); }
            _ if !native => { self.logged(json!({ "type": "context_window_changed", "contextMax": 200_000 })); }
            _ => {}
        }
        seq
    }

    /// A turn that ended well a while ago, in the transcript and in the agent's own file.
    fn did(&mut self, text: &str, reply: &str) {
        let at = (chrono::Utc::now() - chrono::Duration::minutes(10)).to_rfc3339();
        let native = codex_stdio::selected(&self.tab());
        let seq = self.logged_at(&at, json!({ "type": "user_message", "text": text, "queued": native }));
        if native {
            self.logged_at(&at, json!({ "type": "prompt_absorbed", "promptSeq": seq }));
            self.logged_at(&at, json!({ "type": "turn_started", "promptSeq": seq }));
        }
        self.logged_at(&at, json!({ "type": "assistant_text", "text": reply }));
        self.logged_at(&at, json!({ "type": "turn_completed", "status": "ok" }));
        writes_down(text, &at);
    }

    fn tab(&self) -> TabEntry { index::get(SESSION).unwrap().tab(TAB).unwrap().clone() }

    /// The next runtime starts, and looks at the turn of the message `seq`: whether it goes on by itself, and what the
    /// chat says then.
    fn starts(&self, seq: u64) -> (bool, Option<RecoveryKind>) {
        self.manager.auto_resume().leave_cut_off_for_tests(SESSION, TAB, seq);
        self.manager.continue_cut_off_turns(&HashSet::new(), &HashSet::new());
        let goes_on = self.manager.auto_resume().get(SESSION, TAB).is_some_and(|entry| entry.status.is_pending());
        assert_eq!(self.tab().status, TabStatus::Waiting, "the row says so before anybody opens the chat");
        (goes_on, self.recovery(&self.manager))
    }

    fn recovery(&self, manager: &SessionManager) -> Option<RecoveryKind> {
        manager.load_events_tail(SESSION, TAB, None, None, true).unwrap();
        manager.runtime(SESSION, TAB).unwrap().lock().unwrap().recovery
    }
}

/// Killed before its agent had the first message, a chat has nothing to go on with: "go on" said into an empty
/// conversation is answered with nothing, and the work looks finished. The message is offered again, also by the runtime
/// after.
#[test]
fn a_chat_killed_before_its_first_message_arrived_offers_it_again_and_does_not_go_on() {
    for (harness, transport) in ENGINES {
        let engine = format!("{harness}, {transport}");
        let mut chat = Killed::new(harness, transport, Some("conv-1"));
        let seq = chat.sent("First task.");
        assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::Unsent)), "{engine}");
        assert_eq!(chat.manager.unsent_prompt(SESSION, TAB).unwrap().0, "First task.", "{engine}: what is sent again");
        idle_orphaned_tabs();
        let later = Killed::runtime();
        assert_eq!(chat.recovery(&later), Some(RecoveryKind::Unsent), "{engine}, after another start");
        assert_eq!(later.unsent_prompt(SESSION, TAB).unwrap().0, "First task.", "{engine}, after another start");
    }
}

/// A conversation that an agent wrote down in the folder of the chat, and that no chat has the name of: `text`, `after`
/// seconds from now.
fn writes_unnamed(harness: &str, id: &str, text: &str, after: i64) {
    let entry = index::get(SESSION).unwrap();
    let cwd = entry.tab(TAB).unwrap().effective_cwd(&entry.cwd).to_string();
    let at = chrono::Utc::now() + chrono::Duration::seconds(after);
    let (stamp, root) = (at.to_rfc3339(), codex::home::managed_root().unwrap());
    let (file, lines) = if harness == "codex" {
        (root.join(at.format("sessions/%Y/%m/%d/rollout-%Y-%m-%dT%H-%M-%S-").to_string() + id + ".jsonl"), [
            json!({ "timestamp": stamp, "type": "session_meta", "payload": { "id": id, "cwd": cwd } }),
            json!({ "timestamp": stamp, "type": "event_msg", "payload": { "type": "item_completed", "item": { "type": "UserMessage", "id": "user-1", "content": [{ "type": "text", "text": text, "text_elements": [] }] } } }),
        ])
    } else {
        (claude::transcript::transcript_in(&crate::agent_data::claude_projects_root().unwrap(), &cwd, id), [
            json!({ "timestamp": stamp, "type": "queue-operation", "operation": "dequeue", "sessionId": id }),
            json!({ "timestamp": stamp, "parentUuid": null, "isSidechain": false, "type": "user", "uuid": "u-1", "turnOrigin": "sdk", "promptId": "p-1", "sessionId": id, "message": { "role": "user", "content": text } }),
        ])
    };
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, lines.map(|line| format!("{line}\n")).concat()).unwrap();
}

/// A chat learns the name of its conversation only from its agent, which may have had the first message before that.
/// Without a name there is no file to look in, which must not be taken for a message that never came.
#[test]
fn a_chat_killed_before_it_knew_its_conversation_finds_it_and_goes_on_in_it() {
    for (harness, transport) in [("claude", PIPES), ("codex", PIPES), ("codex", TERMINAL), ("codex", NATIVE)] {
        let mut chat = Killed::new(harness, transport, None);
        let seq = chat.sent("First task.");
        writes_unnamed(harness, "found-1", "First task.", 0);
        assert_eq!(chat.starts(seq), (true, Some(RecoveryKind::Disconnected)), "{harness}, {transport}");
        assert_eq!(chat.tab().provider_session_id.as_deref(), Some("found-1"), "{harness}, {transport}: what it goes on in");
    }
}

/// Going on in another's conversation would be worse than asking. And that the message never came is not known where no
/// file could be looked for, also if none is found.
#[test]
fn a_conversation_that_may_be_another_s_is_not_taken_for_the_chat_s_own() {
    for harness in ["claude", "codex"] {
        let starts = |what: &str, others: &dyn Fn()| {
            let mut chat = Killed::new(harness, PIPES, None);
            let seq = chat.sent("First task.");
            others();
            assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::DeliveryUnconfirmed)), "{harness}, {what}");
            assert_eq!(chat.tab().provider_session_id, None, "{harness}, {what}");
        };
        // A second chat of the same folder, with the same message.
        let second = |conversation: Option<&str>| {
            index::update_session(SESSION, |entry| {
                let mut tab = entry.tab(TAB).unwrap().clone();
                (tab.id, tab.provider_session_id) = ("second".into(), conversation.map(String::from));
                entry.tabs.push(tab);
                Ok(())
            }).unwrap();
            std::fs::copy(store::log_path(SESSION, TAB).unwrap(), store::log_path(SESSION, "second").unwrap()).unwrap();
        };
        starts("none", &|| {});
        starts("other words", &|| writes_unnamed(harness, "other-1", "Do the first task. Then the next.", 0));
        starts("the same words much later", &|| writes_unnamed(harness, "other-1", "First task.", 600));
        starts("two with the same words", &|| { writes_unnamed(harness, "one", "First task.", 0); writes_unnamed(harness, "two", "First task.", 0); });
        starts("two chats and one conversation", &|| { second(None); writes_unnamed(harness, "one", "First task.", 0); });
        starts("the other chat's", &|| { second(Some("one")); writes_unnamed(harness, "one", "First task.", 0); });
        starts("one from before", &|| writes_unnamed(harness, "one", "First task.", -600));
    }
}

/// A later message that never arrived: the agent has the conversation, but "go on" would make it do the task before once
/// more.
#[test]
fn a_chat_killed_before_a_later_message_arrived_does_not_do_the_task_before_again() {
    for (harness, transport) in ENGINES {
        let engine = format!("{harness}, {transport}");
        let mut chat = Killed::new(harness, transport, Some("conv-1"));
        chat.did("First task.", "First done.");
        chat.did("Second task.", "Second done.");
        let seq = chat.sent("Third task.");
        assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::Unsent)), "{engine}");
        assert_eq!(chat.manager.unsent_prompt(SESSION, TAB).unwrap().0, "Third task.", "{engine}: what is sent again");
    }
    // The same words as before: the file has them, but not from now. Which it was is not known, so it is asked.
    let mut chat = Killed::new("codex", TERMINAL, Some("conv-1"));
    chat.did("Second task.", "Second done.");
    let seq = chat.sent("Second task.");
    assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::DeliveryUnconfirmed)));
}

/// "Resend last prompt" has the work done twice where the message did arrive. So a chat says that it never came only where
/// its agent wrote nothing since, and otherwise that it is not known.
#[test]
fn a_chat_says_that_a_message_never_came_only_where_its_agent_wrote_nothing_since() {
    for (harness, transport) in ENGINES {
        for earlier in [false, true] {
            let engine = format!("{harness}, {transport}, earlier: {earlier}");
            let begins = || {
                let mut chat = Killed::new(harness, transport, Some("conv-1"));
                if earlier { chat.did("First task.", "First done."); } else { writes_line(json!({ "type": "summary" })); }
                let seq = chat.sent("Second task.");
                (chat, seq)
            };
            // The message may stand there in a form that is not known here.
            {
                let (chat, seq) = begins();
                writes_line(json!({ "timestamp": index::now(), "type": "a-new-kind", "payload": { "type": "prompt", "words": "Second task." } }));
                assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::DeliveryUnconfirmed)), "{engine}");
            }
            // Codex notes its settings also where it has only come up.
            let (chat, seq) = begins();
            if harness == "codex" { writes_line(json!({ "timestamp": index::now(), "type": "event_msg", "payload": { "type": "thread_settings_applied" } })); }
            assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::Unsent)), "{engine}");
        }
    }
}

/// A message that arrived goes on by itself, though the agent had said nothing yet: its own file has it, or it said so.
#[test]
fn a_chat_killed_after_its_message_arrived_goes_on_by_itself() {
    let goes_on = (true, Some(RecoveryKind::Disconnected));
    for (harness, transport) in ENGINES {
        for later in [false, true] {
            let engine = format!("{harness}, {transport}, later: {later}");
            let mut chat = Killed::new(harness, transport, Some("conv-1"));
            if later { chat.did("First task.", "First done."); }
            let seq = chat.sent("Second task.");
            writes_down("Second task.", &index::now());
            assert_eq!(chat.starts(seq), goes_on, "{engine}");
        }
    }
    // Native Codex names the message it took.
    let mut chat = Killed::new("codex", NATIVE, Some("conv-1"));
    chat.did("First task.", "First done.");
    let seq = chat.sent("Second task.");
    chat.logged(json!({ "type": "prompt_absorbed", "promptSeq": seq }));
    assert_eq!(chat.starts(seq), goes_on);
}

/// Set aside, a chat that a restart cut off stays so while it goes on by itself, also in the moment in which its log
/// already says that it waits and its timer is not set yet. It comes back where nobody goes on with it here.
#[test]
fn a_chat_set_aside_comes_back_after_a_restart_only_if_it_does_not_go_on() {
    let set_aside = || index::get(SESSION).unwrap().set_aside.is_some();
    let killed = |harness: &str, transport: &str| {
        let chat = Killed::new(harness, transport, Some("conv-1"));
        index::update(|sessions| { sessions[0].set_aside = Some(index::SetAside { until: None, at: index::now() }); Ok(()) }).unwrap();
        chat
    };
    for (harness, transport) in ENGINES {
        for arrived in [true, false] {
            let mut chat = killed(harness, transport);
            let seq = chat.sent("First task.");
            if arrived { writes_down("First task.", &index::now()); }
            assert_eq!(chat.starts(seq).0, arrived, "{harness}, {transport}");
            assert_eq!(set_aside(), arrived, "{harness}, {transport}: it goes on: {arrived}");
        }
    }
    // Its automation takes it up. Somebody opened it before that was settled, and it waits.
    let mut chat = killed("claude", TERMINAL);
    let seq = chat.sent("First task.");
    chat.manager.auto_resume().leave_cut_off_for_tests(SESSION, TAB, seq);
    chat.manager.load_events_tail(SESSION, TAB, None, None, true).unwrap();
    assert!(set_aside() && chat.tab().status == TabStatus::Waiting, "not settled yet");
    chat.manager.continue_cut_off_turns(&HashSet::new(), &HashSet::from([SESSION.to_string()]));
    assert!(!set_aside());
}

/// An agent may outlive its runtime for a while and complete its turn, which its own file says. That work is not done
/// once more: the chat waits for the person. Not so for a turn that ended on an error, or after which it began another.
#[test]
fn a_turn_that_its_agent_completed_without_the_runtime_is_not_gone_on_with() {
    let ends = |harness: &str, well: bool| match (harness, well) {
        ("codex", true) => json!({ "timestamp": index::now(), "type": "event_msg", "payload": { "type": "task_complete", "last_agent_message": "Done." } }),
        ("codex", false) => json!({ "timestamp": index::now(), "type": "event_msg", "payload": { "type": "task_complete", "last_agent_message": null, "error": "stream disconnected" } }),
        (_, true) => json!({ "timestamp": index::now(), "type": "assistant", "message": { "role": "assistant", "stop_reason": "end_turn", "content": [{ "type": "text", "text": "Done." }] } }),
        (_, false) => json!({ "timestamp": index::now(), "type": "assistant", "isApiErrorMessage": true, "message": { "role": "assistant", "stop_reason": "stop_sequence", "content": [{ "type": "text", "text": "API Error: Connection error." }] } }),
    };
    for (harness, transport) in ENGINES {
        for (well, and_then, goes_on) in [(true, false, false), (false, false, true), (true, true, true)] {
            let mut chat = Killed::new(harness, transport, Some("conv-1"));
            let seq = chat.sent("First task.");
            writes_down("First task.", &index::now());
            // It had begun to answer before the runtime ended, or not: both are told from the file.
            if and_then { chat.logged(json!({ "type": "reasoning", "text": "Looking." })); }
            writes_line(ends(harness, well));
            if and_then { writes_down("Another one.", &index::now()); }
            assert_eq!(chat.starts(seq), (goes_on, Some(RecoveryKind::Disconnected)), "{harness}, {transport}, well: {well}, and then another: {and_then}");
        }
    }
}

/// What a chat waits for, as Home and the Overview say it: a restart is no lost connection, whether the chat goes on by
/// itself, was told not to, or never did, and also after another restart.
#[test]
fn a_chat_that_a_restart_cut_off_says_so_and_not_that_its_connection_was_lost() {
    let waits_for = || crate::summaries::collect(Some(vec![SESSION.into()])).unwrap()[0].waiting_on.clone();
    let by_restart = Some(recovery::CUT_OFF_BY_RESTART.to_string());
    let mut chat = Killed::new("claude", TERMINAL, Some("conv-1"));
    let seq = chat.sent("First task.");
    writes_down("First task.", &index::now());
    assert!(chat.starts(seq).0);
    assert_eq!(waits_for(), by_restart);
    chat.manager.auto_resume().cancel(SESSION, TAB, "user_cancelled").unwrap();
    assert_eq!(waits_for(), by_restart, "told not to go on");
    idle_orphaned_tabs();
    let later = Killed::runtime();
    chat.recovery(&later);
    assert_eq!(waits_for(), by_restart, "after another restart");
    drop((chat, later));

    // It lost its provider, and says so after a restart too.
    let lost = Some(RecoveryKind::Disconnected.message().to_string());
    let (rig, engine) = Rig::asked_over_pipes();
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &failed(LOST), &Mutex::new(String::new()));
    rig.timer().expect("it goes on by itself");
    assert_eq!(waits_for(), lost);
    let _ = engine.stop_session(SESSION, TAB);
    idle_orphaned_tabs();
    let later = Killed::runtime();
    later.load_events_tail(SESSION, TAB, None, None, true).unwrap();
    assert_eq!(waits_for(), lost, "after a restart");
}

/// Also where the runtime ended while its agent asked: opened, the chat says that the question has lapsed, and then that
/// the restart cut it off, as its agent completed the turn without an answer.
#[test]
fn a_chat_that_asked_something_as_a_restart_cut_it_off_says_so_too() {
    let mut chat = Killed::new("claude", PIPES, Some("conv-1"));
    let seq = chat.sent("First task.");
    writes_down("First task.", &index::now());
    chat.logged(json!({ "type": "permission_requested", "requestId": "r1", "toolUseId": "call-1", "toolName": "Bash", "input": { "command": "make release" }, "options": [] }));
    writes_line(json!({ "timestamp": index::now(), "type": "assistant", "uuid": "a-1", "isSidechain": false, "message": { "role": "assistant", "content": [{ "type": "text", "text": "It was not allowed." }], "stop_reason": "end_turn" } }));
    assert_eq!(chat.recovery(&chat.manager), Some(RecoveryKind::PermissionExpired), "as somebody opens it");
    assert!(!chat.tab().cut_off_by_restart());
    assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::Disconnected)));
    assert!(chat.tab().cut_off_by_restart());
}

/// The window says it as soon as Home does: it is told with the tab's status, and told again when the warning is another
/// one while the chat waits. Here the agent completed its turn without the runtime, so that no timer says anything.
#[test]
fn a_window_is_told_at_once_that_a_restart_cut_a_chat_off() {
    let mut chat = Killed::new("claude", PIPES, Some("conv-1"));
    let seq = chat.sent("First task.");
    writes_down("First task.", &index::now());
    writes_line(json!({ "timestamp": index::now(), "type": "assistant", "uuid": "a-1", "isSidechain": false, "message": { "role": "assistant", "content": [{ "type": "text", "text": "First done." }], "stop_reason": "end_turn" } }));
    let heard = Arc::new(Mutex::new(Vec::new()));
    let into = heard.clone();
    chat.manager.sink.listen("tab_status", Box::new(move |payload| {
        let told: serde_json::Value = serde_json::from_str(payload).unwrap();
        let noted = index::get(SESSION).unwrap().tab(TAB).unwrap().cut_off_by_restart();
        into.lock().unwrap().push((told["status"].clone(), told["cutOffByRestart"].clone(), noted));
    }));
    assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::Disconnected)));
    assert_eq!(heard.lock().unwrap().last(), Some(&(json!("waiting"), json!(true), true)));
    let rt = chat.manager.runtime(SESSION, TAB).unwrap();
    chat.manager.needs_recovery(&mut rt.lock().unwrap(), RecoveryKind::SignedOut, crate::recovery_log::Source::Connection);
    assert_eq!(heard.lock().unwrap().last(), Some(&(json!("waiting"), json!(false), false)));
    chat.manager.set_status(&mut rt.lock().unwrap(), TabStatus::InProgress);
    assert_eq!(heard.lock().unwrap().last(), Some(&(json!("in_progress"), serde_json::Value::Null, false)));
}

/// An agent that keeps no file this app reads: what it said is the proof, and without it the person is asked.
#[test]
fn a_chat_of_an_agent_without_a_file_goes_on_once_it_has_said_something() {
    for (said, starts) in [(false, (false, Some(RecoveryKind::DeliveryUnconfirmed))), (true, (true, Some(RecoveryKind::Disconnected)))] {
        let mut chat = Killed::new("cursor", PIPES, None);
        let seq = chat.sent("First task.");
        if said { chat.logged(json!({ "type": "assistant_text", "text": "I am looking at it." })); }
        assert_eq!(chat.starts(seq), starts, "said something: {said}");
    }
}

/// A limit is the provider's answer to the message, so the chat goes on after it. Not where the agent ended at its start
/// and its file shows that the message never came, or there is none: then there is nothing to go on with.
#[test]
fn a_limit_lets_a_chat_go_on_unless_its_message_certainly_never_came() {
    for (harness, written, goes_on) in [("claude", true, true), ("claude", false, false), ("cursor", false, true)] {
        let mut chat = Killed::new(harness, if harness == "cursor" { PIPES } else { TERMINAL }, (harness == "claude").then_some("conv-1"));
        chat.sent("First task.");
        if written { writes_down("First task.", &index::now()); }
        chat.logged(json!({ "type": "rate_limited", "status": "rejected", "window": "five_hour" }));
        // What the app notes itself is no answer.
        chat.logged(json!({ "type": "held_queue", "queue": { "items": [], "paused": true } }));
        chat.logged(json!({ "type": "turn_checkpoint", "seq": 1, "base": "a", "head": "b" }));
        chat.logged(json!({ "type": "turn_completed", "status": "error", "finalText": "You've hit your session limit" }));
        let events = chat.manager.load_events(SESSION, TAB).unwrap();
        assert_eq!(chat.manager.agent_can_go_on(SESSION, TAB, &events, None, true).unwrap(), goes_on, "{harness}, written down: {written}");
    }
    // The file with the whole conversation is gone: nothing says that the message never came, and it is not offered again.
    let mut chat = Killed::new("claude", TERMINAL, Some("conv-1"));
    chat.did("First task.", "First done.");
    let entry = index::get(SESSION).unwrap();
    std::fs::remove_file(claude::transcript::transcript_in(&crate::agent_data::claude_projects_root().unwrap(), chat.tab().effective_cwd(&entry.cwd), "conv-1")).unwrap();
    chat.sent("Second task.");
    let events = chat.manager.load_events(SESSION, TAB).unwrap();
    let instead = chat.manager.asks_instead(SESSION, TAB, &events, None, true).unwrap();
    assert_eq!(instead.map(|instead| instead.kind), Some(RecoveryKind::Disconnected));
}

/// What the app sent to go on is about the message before it: with that one in the file the chat goes on again. Without
/// it nobody is offered the app's own words to send again.
#[test]
fn a_chat_killed_while_it_was_told_to_go_on_goes_on_only_with_the_message_before() {
    const GO_ON: &str = "TerminalX was restarted in the middle of your last turn, and sends this by itself. Continue where you left off.";
    for (arrived, starts) in [(true, (true, Some(RecoveryKind::Disconnected))), (false, (false, Some(RecoveryKind::DeliveryUnconfirmed)))] {
        let mut chat = Killed::new("codex", TERMINAL, Some("conv-1"));
        chat.did("First task.", "First done.");
        chat.sent("Second task.");
        if arrived { writes_down("Second task.", &index::now()); }
        chat.logged(json!({ "type": "recovery", "kind": "disconnected" }));
        let seq = chat.sent(GO_ON);
        assert_eq!(chat.starts(seq), starts, "the message before arrived: {arrived}");
    }
}

/// What a tab was opened with is sent again by its next launch: nothing goes on beside that, and it is not offered too.
#[test]
fn a_chat_killed_before_it_had_its_brief_neither_goes_on_nor_offers_it() {
    let mut chat = Killed::new("claude", TERMINAL, Some("conv-1"));
    let seq = chat.sent("Continue work from the prior conversation.");
    index::update_tab(SESSION, TAB, |tab| { tab.continuation = Some(seq); Ok(()) }).unwrap();
    assert_eq!(chat.starts(seq), (false, Some(RecoveryKind::Disconnected)));
}

/// The connection was lost before the agent had the message, as when it could not be handed over: no timer here either.
#[test]
fn a_message_that_a_lost_connection_kept_from_its_agent_is_offered_again() {
    let (rig, engine) = Rig::sent_over_pipes();
    index::update_tab(SESSION, TAB, |tab| { tab.provider_session_id = Some("conv-1".into()); Ok(()) }).unwrap();
    rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &failed("Broken pipe (os error 32)"), &Mutex::new(String::new()));
    let until = Instant::now() + Duration::from_secs(10);
    while rig.recovery() != Some(RecoveryKind::Unsent) { assert!(Instant::now() < until, "{:?}", rig.recovery()); std::thread::sleep(MOMENT); }
    assert_eq!((rig.timer(), rig.status(), rig.banner()), (None, TabStatus::Waiting, Some(RecoveryKind::Unsent)));
    assert_eq!(rig.manager.unsent_prompt(SESSION, TAB).unwrap().0, "Fix the check.");
    let _ = engine.stop_session(SESSION, TAB);
}

/// The card has lapsed, but nobody has to do anything: the chat says that it goes on, as one cut off without a card
/// does, whoever opened it before. Put off by the person, it waits for them with Continue, and stays so when it is opened
/// anew.
#[test]
fn a_chat_killed_over_an_open_card_says_that_it_goes_on_and_not_that_the_card_expired() {
    for opened_first in [false, true] {
        let (rig, _engine) = Rig::killed_over_an_open_card();
        if opened_first {
            rig.open_the_chat();
            assert_eq!(rig.recovery(), Some(RecoveryKind::PermissionExpired), "until it is known that it goes on");
        }
        rig.manager.continue_cut_off_turns(&HashSet::new(), &HashSet::new());
        let armed = rig.timer().expect("it goes on by itself");
        assert_eq!(armed.cut_off.map(|cut_off| cut_off.unfinished), Some(Vec::new()), "the command never ran, opened first: {opened_first}");
        assert_eq!((rig.recovery(), rig.banner(), rig.status()), (Some(RecoveryKind::Disconnected), Some(RecoveryKind::Disconnected), TabStatus::Waiting), "opened first: {opened_first}");
        rig.manager.auto_resume().cancel(SESSION, TAB, "user_cancelled").unwrap();
        assert_eq!(rig.recovery(), Some(RecoveryKind::Disconnected), "put off");
        rig.next_runtime();
        rig.open_the_chat();
        assert_eq!(rig.recovery(), Some(RecoveryKind::Disconnected), "after another restart, opened first: {opened_first}");
    }
}

/// Where nobody goes on with the turn, a card that lapsed is what the chat waits for.
#[test]
fn a_chat_that_does_not_go_on_by_itself_still_says_that_its_card_expired() {
    let (rig, _engine) = Rig::killed_over_an_open_card();
    // Its turn is nobody's to go on with, as an automation's or a run's is not.
    rig.manager.auto_resume().on_turn_over(SESSION, TAB);
    rig.open_the_chat();
    rig.manager.continue_cut_off_turns(&HashSet::new(), &HashSet::new());
    assert_eq!((rig.timer(), rig.recovery()), (None, Some(RecoveryKind::PermissionExpired)));
}

#[test]
fn a_claude_chat_resumes_only_a_conversation_that_was_written_down() {
    let (rig, engine) = Rig::chatting("opus");
    index::update_tab(SESSION, TAB, |tab| { tab.provider_session_id = Some("conv-1".into()); Ok(()) }).unwrap();
    let resumed = || {
        let entry = index::get(SESSION).unwrap();
        let (_, _, config, _) = rig.manager.prepare_structured_stdio_launch(&rig.rt, &entry, entry.tab(TAB).unwrap());
        config.provider_session_id
    };
    // Named by an agent started ahead of the first message, which it never got.
    assert_eq!(resumed(), None);

    let entry = index::get(SESSION).unwrap();
    let projects = crate::agent_data::claude_projects_root().unwrap();
    let file = crate::harness::claude::transcript::transcript_in(&projects, entry.tab(TAB).unwrap().effective_cwd(&entry.cwd), "conv-1");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "{}\n").unwrap();
    assert_eq!(resumed().as_deref(), Some("conv-1"));
    let _ = engine.stop_session(SESSION, TAB);
}

#[test]
fn a_chat_with_a_background_task_is_neither_idle_nor_done_with_its_folder() {
    use crate::structured_chat::provider::StructuredEvent;
    let (rig, engine) = Rig::chatting("opus");
    let later = || Instant::now() + Duration::from_secs(3600);
    let hear = |running: bool| {
        let event = StructuredEvent::BackgroundTask { task_id: "b1".into(), tool_use_id: None, running, label: Some("dev server".into()), output_file: None };
        rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &Mutex::new(String::new()));
    };
    assert!(rig.manager.idle_for(SESSION, TAB, later()).is_some());
    hear(true);
    assert_eq!(rig.manager.idle_for(SESSION, TAB, later()), None);
    assert!(rig.manager.holds_checkout(SESSION, TAB));
    assert_eq!(rig.manager.stop_if_idle(SESSION, TAB, "idle", Duration::ZERO).unwrap(), AgentStop::Busy);
    assert!(engine.is_alive(SESSION, TAB));
    hear(false);
    assert!(rig.manager.idle_for(SESSION, TAB, later()).is_some());
    assert!(!rig.manager.holds_checkout(SESSION, TAB));
    let _ = engine.stop_session(SESSION, TAB);
}

#[test]
fn listing_the_tabs_never_waits_for_one_that_is_being_launched() {
    let (rig, engine) = Rig::chatting("opus");
    let ops = crate::cloud_agents::ManagerOps { manager: rig.manager.clone(), root: Some(rig._dir.path().to_string_lossy().into_owned()) };
    let launching = rig.rt.lock().unwrap();
    let (listed, answer) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        // The list, and what it says of each tab's lease.
        let tabs: Vec<_> = crate::cloud_agents::AgentOps::tabs(&ops).into_iter().map(|tab| (tab.tab_id, tab.process)).collect();
        let _ = listed.send((tabs, crate::cloud_agents::AgentOps::busy_now(&ops, SESSION, TAB)));
    });
    let answered = answer.recv_timeout(Duration::from_secs(10));
    drop(launching);
    let (tabs, busy) = answered.expect("the list waited for the tab");
    assert!(tabs.contains(&(TAB.to_string(), "running")));
    assert!(busy);
    assert!(!rig.manager.busy_now(SESSION, TAB), "idle once it is free");
    let _ = engine.stop_session(SESSION, TAB);
}

#[test]
fn stopping_a_chat_settles_the_model_it_was_waiting_to_change_to() {
    let (rig, _engine) = Rig::chatting("opus");
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    rig.manager.set_model(SESSION, TAB, "haiku").unwrap();
    assert_eq!(rig.tab().requested_model.as_deref(), Some("haiku"));
    rig.manager.stop(SESSION, TAB).unwrap();
    assert_eq!((rig.tab().model.as_str(), rig.tab().requested_model), ("haiku", None));
}

#[test]
fn ending_an_idle_chats_process_leaves_its_reply_unread() {
    let (rig, engine) = Rig::chatting("opus");
    rig.rt.lock().unwrap().status = TabStatus::Completed;
    rig.manager.end_idle_chat(SESSION, TAB).unwrap();
    assert!(!engine.is_alive(SESSION, TAB));
    assert_eq!(rig.rt.lock().unwrap().status, TabStatus::Completed);
}

#[test]
fn the_default_model_written_another_way_is_no_change() {
    let (rig, engine) = Rig::chatting("default");
    rig.manager.set_model(SESSION, TAB, "").unwrap();
    assert!(!engine.settings_outdated(SESSION, TAB));
    let _ = engine.stop_session(SESSION, TAB);
}

/// A project's own server, allowed by a person for their own chats, is one
/// more for Codex to turn off on outside text. So Codex is asked with the
/// word that lets the project in, and never before it is said.
#[cfg(unix)]
#[test]
fn a_ticket_turns_off_the_servers_of_a_project_a_person_approved() {
    let rig = Rig::new();
    let cwd = rig._dir.path().join("work");
    std::fs::create_dir_all(cwd.join(".codex")).unwrap();
    std::fs::write(cwd.join(".codex/config.toml"), "[mcp_servers.project]\ncommand = \"true\"\n").unwrap();
    // It has the project's server only once it is told to trust the project.
    let program = rig._dir.path().join("codex");
    std::fs::write(&program, "#!/bin/sh\n[ \"$1\" = --version ] && echo codex-cli 0.166.0 && exit\ncase \"$*\" in *'\"trusted\"'*) ;; *) echo '[]'; exit;; esac\ncase \"$*\" in *'\"project\" = {'*) on=false;; *) on=true;; esac\nprintf '[{\"name\":\"project\",\"enabled\":%s,\"transport\":{\"type\":\"stdio\"}}]' $on\n").unwrap();
    std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    crate::harness::executables::set("codex", program.to_str()).unwrap();
    crate::store::configuration::approve_agent_trust(&cwd).unwrap();
    let mut entry = codex_automation_entry(&rig, &cwd);
    crate::outside_work::mark(entry.tab_mut(TAB).unwrap(), &crate::outside_work::Source::event("ticket"));
    index::save(std::slice::from_ref(&entry)).unwrap();

    let (_, _, config, _) = rig.manager.prepare_structured_stdio_launch(&rig.rt, &entry, entry.tab(TAB).unwrap());
    let at = |start: &str| config.extra_args.iter().position(|arg| arg.starts_with(start)).unwrap_or_else(|| panic!("no {start} in {:?}", config.extra_args));
    assert!(at("projects=") < at("mcp_servers="), "{:?}", config.extra_args);
    assert!(config.extra_args[at("mcp_servers=")].contains("\"project\" = { command = \"false\", enabled = false }"), "{:?}", config.extra_args);
}

/// Claude Code in a chat of its own is started as in a terminal: held to its
/// own tools on outside text, and with everything it has otherwise.
#[cfg(unix)]
#[test]
fn a_structured_claude_is_held_to_its_own_tools_on_outside_text_alone() {
    let rig = Rig::new();
    let cwd = rig._dir.path().join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    let mut entry = codex_automation_entry(&rig, &cwd);
    entry.automation = None;
    entry.tab_mut(TAB).unwrap().harness = "claude".into();
    for outside in [false, true] {
        if outside { crate::outside_work::mark(entry.tab_mut(TAB).unwrap(), &crate::outside_work::Source::event("ticket")); }
        index::save(std::slice::from_ref(&entry)).unwrap();
        let (_, _, config, _) = rig.manager.prepare_structured_stdio_launch(&rig.rt, &entry, entry.tab(TAB).unwrap());
        for arg in crate::outside_work::CLAUDE_ARGS { assert_eq!(config.extra_args.iter().any(|given| given == arg), outside, "{arg}: {:?}", config.extra_args); }
        for (name, value) in crate::outside_work::CLAUDE_ENV { assert_eq!(config.env.get(name).is_some_and(|given| given == value), outside, "{name}"); }
    }
}

/// Claude Code exits at once when it is started in bypass mode as root. A chat
/// over pipes goes on in Auto, once told, and so does the one kept warm for it.
#[test]
fn a_structured_claude_set_to_bypass_starts_in_auto_as_root() {
    let rig = Rig::in_mode(CliKind::Claude, "bypassPermissions");
    let cwd = rig._dir.path().to_str().unwrap().to_owned();
    let args = || {
        let entry = index::get(SESSION).unwrap();
        let (_, _, config, _) = rig.manager.prepare_structured_stdio_launch(&rig.rt, &entry, entry.tab(TAB).unwrap());
        let command = crate::structured_chat::claude_stdio::build_claude_command(&config);
        (config.permission_mode.unwrap(), command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect::<Vec<_>>())
    };
    let bypasses = |args: &[String]| args.iter().any(|arg| arg == "bypassPermissions" || arg.contains("dangerously-skip-permissions"));
    let warm = || rig.manager.prepare_claude_prewarm_config(&cwd, None, Some("bypassPermissions".into()), None, None).permission_mode.unwrap();

    let (mode, given) = args();
    assert!(mode == "bypassPermissions" && bypasses(&given), "another user keeps Bypass: {given:?}");
    assert_eq!((rig.mode(), warm().as_str()), (now_in("bypassPermissions"), "bypassPermissions"));

    claude::root::stand_in::as_root(rig._dir.path(), false);
    for start in ["first", "second"] {
        let (mode, given) = args();
        assert!(mode == "auto" && !bypasses(&given), "{start}: {given:?}");
        assert_eq!(rig.mode(), now_in("auto"), "the picker shows the mode it runs in");
        assert_eq!(rig.notices().iter().filter(|text| *text == claude::root::NOTICE).count(), 1, "{start}: said once");
    }
    assert_eq!(warm(), "auto");
}

/// Claude Code refuses this switch as root. Were the app to make it alone, it
/// would allow every command the agent asks about.
#[test]
fn a_running_structured_claude_is_not_switched_to_bypass_as_root() {
    use crate::structured_chat::{provider::ProviderKind, TabStructuredState};
    for (root, mode, said) in [(false, "bypassPermissions", 0), (true, "auto", 1)] {
        let rig = Rig::in_mode(CliKind::Claude, "manual");
        if root { claude::root::stand_in::as_root(rig._dir.path(), false); }
        rig.rt.lock().unwrap().engine = Engine::StructuredStdio(TabStructuredState { session_key: format!("{SESSION}:{TAB}"), provider: ProviderKind::Claude, provider_session_id: None });
        rig.manager.set_permission_mode(SESSION, TAB, "bypassPermissions").unwrap();
        assert_eq!(rig.mode(), now_in(mode), "root: {root}");
        assert_eq!(rig.notices().iter().filter(|text| *text == claude::root::NOTICE).count(), said, "root: {root}");
        rig.manager.set_permission_mode(SESSION, TAB, "plan").unwrap();
        assert_eq!(rig.mode(), now_in("plan"), "every other mode is taken");
    }
}

/// While its agent is starting such a chat has no engine yet, and the mode
/// stored by then is the one the agent is given once it is up.
#[test]
fn a_structured_claude_that_is_still_starting_is_not_set_to_bypass_as_root() {
    for (root, mode, said) in [(false, "bypassPermissions", 0), (true, "auto", 1)] {
        let rig = Rig::in_mode(CliKind::Claude, "manual");
        if root { claude::root::stand_in::as_root(rig._dir.path(), false); }
        index::update_tab(SESSION, TAB, |tab| { tab.transport = index::AgentTransport::StructuredStdio; Ok(()) }).unwrap();
        rig.rt.lock().unwrap().engine = Engine::None;
        rig.manager.set_permission_mode(SESSION, TAB, "bypassPermissions").unwrap();
        assert_eq!(rig.mode(), now_in(mode), "root: {root}");
        assert_eq!(rig.notices().iter().filter(|text| *text == claude::root::NOTICE).count(), said, "root: {root}");
    }
}

/// The same in a terminal, unless the profile its shell reads says that the
/// computer is a sandbox.
#[cfg(unix)]
#[test]
fn a_claude_in_a_terminal_set_to_bypass_starts_in_auto_as_root() {
    use std::os::unix::fs::PermissionsExt;
    struct Stopped<'a>(&'a SessionManager);
    impl Drop for Stopped<'_> {
        fn drop(&mut self) {
            self.0.closing();
            let _ = self.0.stop(SESSION, TAB);
        }
    }
    for (sandbox, mode) in [(false, "auto"), (true, "bypassPermissions")] {
        let mut rig = Rig::in_mode(CliKind::Claude, "manual");
        rig.pane = SessionManager::pane_id(TAB);
        claude::root::stand_in::as_root(rig._dir.path(), sandbox);
        let program = rig._dir.path().join("claude-fixture");
        let ran = rig._dir.path().join("claude-fixture.ran");
        std::fs::write(&program, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$0.part\" && mv \"$0.part\" \"$0.ran\"\nIFS= read -r line\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let _program = claude::pty::claude_program_for_tests(program);
        let _stopped = Stopped(&rig.manager);
        rig.manager.set_permission_mode(SESSION, TAB, "bypassPermissions").unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        let given = loop {
            if let Ok(given) = std::fs::read_to_string(&ran) { break given.lines().map(str::to_owned).collect::<Vec<_>>(); }
            assert!(Instant::now() < deadline, "the stand-in never started");
            std::thread::sleep(MOMENT);
        };
        assert_eq!(given.iter().any(|arg| arg == "--dangerously-skip-permissions"), sandbox, "{given:?}");
        assert_eq!(given.windows(2).any(|pair| pair == ["--permission-mode", "auto"]), !sandbox, "{given:?}");
        assert_eq!(rig.mode(), now_in(mode));
        assert_eq!(rig.notices().iter().any(|text| text == claude::root::NOTICE), !sandbox);
    }
}

/// A cold open reads the log with a scan that skips what an agent said and did.
/// It has to reach what the whole log says of a lost connection.
#[test]
fn the_quick_scan_and_the_whole_log_agree_on_a_lost_connection_that_was_taken_down() {
    let dir = tempfile::tempdir().unwrap();
    let asked = serde_json::json!({ "type": "user_message", "text": "p", "images": [], "queued": false });
    let lost = serde_json::json!({ "type": "recovery", "kind": "disconnected" });
    let taken_down = serde_json::json!({ "type": "recovery", "kind": null });
    let said = serde_json::json!({ "type": "assistant_text", "text": "on it" });
    let ended = serde_json::json!({ "type": "turn_completed", "status": "aborted" });
    for (at, (payloads, expected)) in [
        (vec![&asked, &lost], Some(RecoveryKind::Disconnected)),
        (vec![&asked, &lost, &taken_down], None),
        (vec![&asked, &lost, &taken_down, &said], Some(RecoveryKind::Disconnected)),
        (vec![&asked, &lost, &taken_down, &said, &ended], None),
        (vec![&asked, &lost, &taken_down, &ended, &said], None),
    ].into_iter().enumerate() {
        let path = dir.path().join(format!("{at}.jsonl"));
        for (seq, payload) in payloads.iter().enumerate() {
            let line = serde_json::json!({ "id": format!("e{seq}"), "sessionId": "s", "tabId": "t", "harness": "claude", "seq": seq + 1, "ts": "2026-11-07T10:56:21.941Z", "payload": payload });
            crate::store::append_line(&path, &line.to_string()).unwrap();
        }
        let whole = crate::store::read_lines::<AgentEvent>(&path).unwrap();
        assert_eq!(whole.len(), payloads.len(), "case {at}: every line is an event the app reads");
        assert_eq!(recovery::from_history(&whole), expected, "case {at}, the whole log");
        assert_eq!(recovery::from_history(&super::scan_reconciliation_events(&path).unwrap().1), expected, "case {at}, the scan");
    }
}

#[test]
fn stopping_a_cold_completed_tab_clears_persisted_unread_status() {
    let rig = Rig::in_mode(CliKind::Claude, "auto");
    index::update_tab(SESSION, TAB, |tab| {
        tab.status = TabStatus::Completed;
        Ok(())
    })
    .unwrap();
    // Drop the warm runtime so stop() must cold-load TabRuntime from sessions.json.
    rig.manager.tabs.lock().unwrap().remove(&key_of(SESSION, TAB));

    rig.manager.stop(SESSION, TAB).unwrap();
    assert_eq!(rig.tab().status, TabStatus::Idle, "persisted Completed status must clear to Idle on stop");
    let loaded = rig.manager.tabs.lock().unwrap().get(&key_of(SESSION, TAB)).cloned().unwrap();
    assert_eq!(loaded.lock().unwrap().status, TabStatus::Idle);
}

#[test]
fn structured_aborted_turn_and_idle_provider_exit_stay_idle() {
    use crate::structured_chat::provider::{StructuredEvent, StructuredTurnStatus};
    let (rig, engine) = Rig::chatting("opus");
    let streamed = Mutex::new(String::new());
    let hear = |event: StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed);

    // An aborted structured turn settles to Idle rather than Completed (unread).
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.open_turn();
        rt.status = TabStatus::InProgress;
    }
    hear(StructuredEvent::TurnCompleted {
        turn_id: Some("t1".into()),
        status: StructuredTurnStatus::Interrupted,
        final_text: None,
        usage: None,
    });
    assert_eq!(rig.status(), TabStatus::Idle);
    assert_eq!(rig.tab().status, TabStatus::Idle);

    // Once the tab is already Idle with no open turn, a later provider exit must
    // not flip it back to Completed (unread).
    hear(StructuredEvent::ProviderExited { code: Some(1), stderr: "eof".into() });
    assert_eq!(rig.status(), TabStatus::Idle);
    assert_eq!(rig.tab().status, TabStatus::Idle);
    let _ = engine.stop_session(SESSION, TAB);
}

#[test]
fn hook_opened_turns_close_on_stop_and_late_post_tool_use_does_not_reopen_them() {
    for opener in ["UserPromptSubmit", "PreToolUse"] {
        let rig = Rig::new();
        assert!(!rig.turn_open());
        match opener {
            "UserPromptSubmit" => rig.hook("UserPromptSubmit", json!({ "prompt": "check status" })),
            _ => rig.hook("PreToolUse", json!({ "tool_name": "Bash", "tool_input": { "command": "ls" } })),
        }
        assert!(rig.turn_open(), "{opener} should open a turn");
        assert_eq!(rig.status(), TabStatus::InProgress, "{opener}");

        // The Stop hook must be able to take the TurnTail latch and close the turn.
        rig.hook("Stop", json!({ "last_assistant_message": "All done." }));
        assert!(!rig.turn_open(), "{opener}: Stop must close the hook-opened turn");
        assert_eq!(rig.status(), TabStatus::Completed, "{opener}");
        assert_eq!(rig.observer.completed.lock().unwrap().len(), 1, "{opener}");

        // A late PostToolUse after Stop must not reopen the closed turn or flip back to InProgress.
        rig.hook("PostToolUse", json!({ "tool_name": "Bash" }));
        assert!(!rig.turn_open(), "{opener}: late PostToolUse must not reopen turn");
        assert_eq!(rig.status(), TabStatus::Completed, "{opener}: late PostToolUse must not restore InProgress");
    }
}

#[test]
fn transcript_turn_completed_in_pump_notifies_automation_observer() {
    let rig = Rig::working(CliKind::Claude);
    // Append an assistant reply followed by Claude's transcript abort/completion boundary
    // so pump() closes the open turn before any Stop hook arrives.
    rig.append(&format!(
        "{}\n",
        json!({
            "type": "assistant",
            "message": { "role": "assistant", "content": [{ "type": "text", "text": "Finished from transcript." }] }
        })
    ));
    rig.append(&format!(
        "{}\n",
        json!({
            "type": "user",
            "message": { "role": "user", "content": [{ "type": "text", "text": "[Request interrupted by user]" }] }
        })
    ));
    assert!(!rig.turn_open(), "transcript TurnCompleted closes the open turn");
    assert_eq!(
        *rig.observer.failed.lock().unwrap(),
        vec!["The automation turn was interrupted.".to_string()],
        "pump() closing an open turn must notify the automation observer"
    );
    // A subsequent Stop hook must not notify a second time.
    rig.hook("Stop", json!({ "last_assistant_message": "Finished from transcript." }));
    assert!(rig.observer.completed.lock().unwrap().is_empty());
    assert_eq!(rig.observer.failed.lock().unwrap().len(), 1);
}

#[test]
fn duplicate_structured_tool_use_does_not_reinsert_completed_background_task_and_stop_clears_provisional_tasks() {
    use crate::structured_chat::provider::{StructuredEvent, ToolCallStatus};
    let (rig, engine) = Rig::chatting("opus");
    let streamed = Mutex::new(String::new());
    let hear = |event: StructuredEvent| rig.manager.handle_structured_stdio_event(&rig.rt, SESSION, TAB, &event, &streamed);

    let bg_tool = StructuredEvent::ToolUse {
        call_id: "toolu_bg_1".into(),
        name: "Bash".into(),
        input: json!({ "command": "sleep 5", "run_in_background": true }),
        status: ToolCallStatus::Running,
    };
    hear(bg_tool.clone());
    assert_eq!(rig.rt.lock().unwrap().structured_bg_tasks.len(), 1);
    assert_eq!(rig.rt.lock().unwrap().last_background_tasks.len(), 1);

    // Promote and complete the background task via BackgroundTask events.
    hear(StructuredEvent::BackgroundTask {
        task_id: "task_1".into(),
        tool_use_id: Some("toolu_bg_1".into()),
        running: true,
        label: Some("sleep 5".into()),
        output_file: None,
    });
    hear(StructuredEvent::BackgroundTask {
        task_id: "task_1".into(),
        tool_use_id: Some("toolu_bg_1".into()),
        running: false,
        label: Some("sleep 5".into()),
        output_file: None,
    });
    assert!(rig.rt.lock().unwrap().structured_bg_tasks.is_empty());
    assert!(rig.rt.lock().unwrap().last_background_tasks.is_empty());

    // A duplicate ToolUse with the same call_id must not re-insert the completed task.
    hear(bg_tool);
    assert!(rig.rt.lock().unwrap().structured_bg_tasks.is_empty());
    assert!(rig.rt.lock().unwrap().last_background_tasks.is_empty());

    // A fresh provisional background task is cleared cleanly on stop().
    hear(StructuredEvent::ToolUse {
        call_id: "toolu_bg_2".into(),
        name: "Monitor".into(),
        input: json!({ "description": "Watch build" }),
        status: ToolCallStatus::Running,
    });
    assert_eq!(rig.rt.lock().unwrap().structured_bg_tasks.len(), 1);
    assert_eq!(rig.rt.lock().unwrap().last_background_tasks.len(), 1);

    rig.manager.stop(SESSION, TAB).unwrap();
    assert!(rig.rt.lock().unwrap().structured_bg_tasks.is_empty());
    assert!(rig.rt.lock().unwrap().last_background_tasks.is_empty());
    let _ = engine.stop_session(SESSION, TAB);
}

#[test]
fn clearing_deferred_status_reconciles_stale_in_progress_on_cold_and_warm_tabs() {
    // 1. A cold tab already loaded into self.tabs (rt.status == Idle in memory,
    //    stale TabStatus::InProgress on disk) must still clear disk to Completed.
    let rig = Rig::in_mode(CliKind::Claude, "auto");
    index::update_tab(SESSION, TAB, |tab| {
        tab.status = TabStatus::InProgress;
        Ok(())
    })
    .unwrap();
    rig.manager.tabs.lock().unwrap().remove(&key_of(SESSION, TAB));
    let loaded = rig.manager.runtime(SESSION, TAB).unwrap();
    assert_eq!(loaded.lock().unwrap().status, TabStatus::Idle, "cold runtime starts Idle for stale InProgress");
    assert_eq!(rig.tab().status, TabStatus::InProgress, "disk still holds stale InProgress before reconciliation");

    rig.observer.statuses.lock().unwrap().clear();
    rig.manager.automation_deferred_status(SESSION, TAB, false);
    assert_eq!(rig.tab().status, TabStatus::Completed, "warm branch must clear stale disk InProgress");
    assert_eq!(loaded.lock().unwrap().status, TabStatus::Completed);
    assert_eq!(
        *rig.observer.statuses.lock().unwrap(),
        vec![(key_of(SESSION, TAB), TabStatus::Completed)],
        "clearing stale InProgress emits tab_status once"
    );

    // 2. Cold branch (not in self.tabs) emits only when status actually changed on disk.
    rig.manager.tabs.lock().unwrap().remove(&key_of(SESSION, TAB));
    rig.observer.statuses.lock().unwrap().clear();
    rig.manager.automation_deferred_status(SESSION, TAB, false);
    assert!(
        rig.observer.statuses.lock().unwrap().is_empty(),
        "already-Completed cold tab must not emit a redundant tab_status"
    );

    index::update_tab(SESSION, TAB, |tab| {
        tab.status = TabStatus::InProgress;
        Ok(())
    })
    .unwrap();
    rig.manager.automation_deferred_status(SESSION, TAB, false);
    assert_eq!(rig.tab().status, TabStatus::Completed);
    assert_eq!(
        *rig.observer.statuses.lock().unwrap(),
        vec![(key_of(SESSION, TAB), TabStatus::Completed)]
    );
}

/// A chat that was opened and closed again with nothing written in it has
/// no command that could still be running.
#[test]
fn stopping_an_agent_that_was_never_asked_anything_does_not_warn_of_its_commands() {
    let closed = |rig: &Rig| rig.events().iter()
        .filter(|event| matches!(&event.payload, Payload::Status { text, .. } if text == recovery::SESSION_CLOSED_MESSAGE)).count();

    let rig = Rig::on(CliKind::Claude, "opus", Some("medium"));
    rig.hook("StatusLine", serde_json::from_str(STATUS_FRAMES.lines().next().unwrap()).unwrap());
    assert!(rig.kinds().iter().any(|kind| kind == "context_window_changed"), "{:?}", rig.kinds());
    rig.manager.stop(SESSION, TAB).unwrap();
    assert!(rig.released(), "it is stopped all the same");
    assert_eq!(closed(&rig), 0, "{:?}", rig.kinds());
    drop(rig);

    // A command typed into its terminal that the chat was not told of yet.
    let rig = Rig::on(CliKind::Claude, "opus", Some("medium"));
    std::fs::write(&rig.transcript, "{\"type\":\"user\"}\n").unwrap();
    rig.manager.stop(SESSION, TAB).unwrap();
    assert_eq!(closed(&rig), 1, "{:?}", rig.kinds());
    drop(rig);

    // Codex without its hooks: nothing names its transcript, so what was typed into its terminal is not known.
    for (notice, lines) in [(None, 0), (Some("Codex could not install its hooks here."), 1)] {
        let rig = Rig::on(CliKind::Codex, "", None);
        {
            let mut rt = rig.rt.lock().unwrap();
            let Engine::Cli(cli) = &mut rt.engine else { unreachable!() };
            cli.tail = Arc::new(tui::Tail::unknown(codex::rollout::decode_line));
            if let Some(text) = notice { rig.manager.publish(&mut rt, Payload::Status { text: text.into(), handoff: None }, None); }
        }
        rig.manager.stop(SESSION, TAB).unwrap();
        assert_eq!(closed(&rig), lines, "{:?}", rig.kinds());
    }

    // One that was at work may have left something running.
    let rig = Rig::on(CliKind::Claude, "opus", Some("medium"));
    rig.start_turn();
    rig.manager.stop(SESSION, TAB).unwrap();
    assert_eq!(closed(&rig), 1, "{:?}", rig.kinds());
}

/// A headless agent the host no longer lists is ended through the process the
/// tab holds, also by a Stop after one that could not confirm its exit.
#[cfg(windows)]
#[test]
fn stop_ends_a_headless_agent_through_the_process_it_holds() {
    struct Quiet;
    impl crate::harness::host::Sink for Quiet {
        fn stdout_line(&self, _: String) {}
        fn stderr_line(&self, _: String) {}
        fn exited(&self, _: u32, _: Option<i32>) {}
    }
    for retried in [false, true] {
        let rig = Rig::new();
        let args = ["/d", "/c", "ping -n 60 127.0.0.1"].map(String::from);
        let child = rig.manager.host.spawn("another tab", crate::harness::host::SpawnSpec {
            program: std::path::Path::new("cmd.exe"), args: &args, cwd: rig._dir.path(), env: &[], unset: &[],
        }, Arc::new(Quiet)).unwrap();
        let pid = child.pid;
        {
            let mut rt = rig.rt.lock().unwrap();
            rt.engine = Engine::None;
            if retried {
                rt.stopping = true;
                rt.stopping_process = Awaited::of(pid);
                rt.stopping_child = Some(child);
            } else {
                rt.child_pid = Some(pid);
                rt.child = Some(child);
            }
        }
        rig.manager.stop(SESSION, TAB).unwrap();
        assert!(!crate::harness::host::is_alive(pid));
        let rt = rig.rt.lock().unwrap();
        assert!(rt.stopping_process.is_none() && rt.stopping_child.is_none() && !rt.stopping);
    }
}

/// Of this one only the number is left, and Windows may have given that to a
/// program with unsaved work: it is not ended, and Stop says it is not sure.
#[cfg(windows)]
#[test]
fn stop_leaves_a_process_alone_of_which_it_has_only_the_number() {
    let rig = Rig::new();
    let mut other = std::process::Command::new("ping").args(["-n", "60", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
    {
        let mut rt = rig.rt.lock().unwrap();
        rt.engine = Engine::None;
        rt.stopping_process = Awaited::of(other.id());
    }
    let stopped = rig.manager.stop(SESSION, TAB);
    assert!(stopped.as_ref().is_err_and(|error| error.to_string().contains("could not be confirmed")), "{stopped:?}");
    assert!(other.try_wait().unwrap().is_none(), "another program was ended");
    other.kill().unwrap();
    other.wait().unwrap();
    // With nobody left by that number, Stop is through.
    rig.manager.stop(SESSION, TAB).unwrap();
}
