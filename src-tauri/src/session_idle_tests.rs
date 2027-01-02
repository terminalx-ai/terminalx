//! Agents nobody is using are stopped, and come back when used (#696).
//!
//! Real panes, and a stand-in for Claude Code that sits at its prompt as 35
//! of the 38 agents in the issue did. Tests wait for what they expect to be
//! so (an agent quiet for its limit, a CLI started), never for a set time.
use std::time::Duration;

use serde_json::{json, Value};

use super::*;

const SESSION: &str = "idle";
const TAB: &str = "agent";
const CONVERSATION: &str = "5a0e4a52-8f7c-4e0b-9a51-3f8c6f2d9b10";
/// Up, drawing its prompt once, and then quiet until it is typed at.
const SITS: &str = "printf 'ready\\n'\nstty -icanon\nexec cat\n";
/// The same, having first left a process running that its own parent has
/// let go of, as `nohup … &` from one of its commands does.
const LEAVES_ONE: &str = "(sleep 300 & { cat /proc/$!/winpid 2>/dev/null || echo $!; } > left.pid)\nprintf 'ready\\n'\nstty -icanon\nexec cat\n";
/// Short enough to wait for here; what is under test is what happens at it.
const LIMIT: Duration = Duration::from_millis(300);

/// What automations are told of runs whose agent is gone.
#[derive(Default)]
struct Lost(Mutex<Vec<String>>);

impl SessionObserver for Lost {
    fn automation_execution_lost(&self, _session: &str, _tab: &str, message: &str) {
        self.0.lock().unwrap().push(message.into());
    }
}

struct Rig {
    manager: SessionManager,
    lost: Arc<Lost>,
    ran: PathBuf,
    checkout: PathBuf,
    _dir: tempfile::TempDir,
    _claude: claude::pty::TestProgram,
    _home: store::TempHome,
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.manager.closing();
        self.manager.terminals.kill_all();
    }
}

impl Rig {
    /// One session with one Claude tab; `session` is laid over its entry.
    fn new(session: Value) -> Self {
        Self::with(session, SITS)
    }

    fn with(session: Value, stand_in: &str) -> Self {
        let home = store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("claude");
        std::fs::write(&program, format!("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$0.ran\"\n{stand_in}")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let claude = claude::pty::claude_program_for_tests(program.clone());
        let lost = Arc::new(Lost::default());
        let manager = SessionManager::new(
            Arc::new(crate::sink::BroadcastSink::new(1024)),
            lost.clone(),
            Arc::new(Host::new()),
            Arc::new(pty::Terminals::new()),
            Arc::new(Default::default()),
            Arc::new(Default::default()),
            crate::hooks::prepare_control().unwrap(),
        );
        manager.follow_pane_exits();
        let checkout = dir.path().join("checkout");
        std::fs::create_dir(&checkout).unwrap();
        let mut entry = json!({
            "id": SESSION, "projectPath": checkout, "cwd": checkout, "title": "Review #590",
            "created": index::now(), "modified": index::now(),
            "tabs": [{ "id": TAB, "harness": "claude", "permissionMode": "default", "providerSessionId": CONVERSATION, "created": index::now() }],
        });
        entry.as_object_mut().unwrap().extend(session.as_object().unwrap().clone());
        index::save(&[serde_json::from_value(entry).unwrap()]).unwrap();
        Self { manager, lost, ran: program.with_extension("ran"), checkout, _dir: dir, _claude: claude, _home: home }
    }

    fn wait(&self, what: &str, done: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(60);
        while !done() {
            assert!(Instant::now() < deadline, "never happened: {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn rt(&self) -> Arc<Mutex<TabRuntime>> {
        self.manager.runtime(SESSION, TAB).unwrap()
    }

    fn running(&self) -> bool {
        self.manager.is_running(SESSION, TAB)
    }

    /// Started, its prompt drawn, and then quiet for the limit. Until the
    /// pane has drawn, quiet counts from the launch: a slow start would pass
    /// for the limit a moment before the prompt's draw starts it again.
    fn idle_for_the_limit(&self) {
        self.wait("the CLI to run", || self.running() && self.ran.exists());
        self.wait("the CLI to draw its prompt", || self.drawn());
        self.wait("the agent to be quiet for the limit", || self.manager.idle_for(SESSION, TAB, Instant::now()).is_some_and(|idle| idle >= LIMIT));
    }

    fn drawn(&self) -> bool {
        match &self.rt().lock().unwrap().engine {
            Engine::Cli(cli) => self.manager.terminals.last_output(&cli.pane_id).is_some(),
            _ => false,
        }
    }

    fn repository(&self) {
        crate::git::run(&self.checkout, &["init", "-q", "-b", "main"]).unwrap();
        crate::git::run(&self.checkout, &["-c", "user.name=Sam", "-c", "user.email=sam@example.com", "commit", "-q", "--allow-empty", "-m", "Begin"]).unwrap();
    }

    fn goes_to_another_repositorys_branch(&self) {
        for args in [&["checkout", "-q", "-b", "theirs"][..], &["config", "branch.theirs.remote", "https://github.com/sam/app.git"], &["config", "branch.theirs.merge", "refs/heads/fix"]] {
            crate::git::run(&self.checkout, args).unwrap();
        }
    }

    fn statuses(&self) -> Vec<String> {
        store::read_lines::<AgentEvent>(&store::log_path(SESSION, TAB).unwrap())
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                Payload::Status { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    fn sweep(&self, limit: Option<Duration>) -> Vec<crate::idle_agents::Why> {
        crate::idle_agents::sweep(&self.manager, limit, Instant::now()).into_iter().map(|(_, _, why)| why).collect()
    }
}

/// The whole round: quiet for the limit, it is stopped with a line saying
/// so, and a reply nobody read is still unread. Shown again it stays
/// stopped, by a runtime started since too; the next message starts it on
/// the same conversation.
#[test]
fn an_agent_with_nothing_to_do_is_stopped_and_its_next_message_starts_it_again() {
    let rig = Rig::new(json!({}));
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    rig.idle_for_the_limit();
    {
        let rt = rig.rt();
        let mut rt = rt.lock().unwrap();
        rig.manager.set_status(&mut rt, TabStatus::Completed);
    }

    // With no limit, an agent of a session the reader has not set aside runs on.
    assert!(rig.sweep(None).is_empty());
    assert!(rig.running());

    assert_eq!(rig.sweep(Some(LIMIT)), [crate::idle_agents::Why::Idle(LIMIT)]);
    assert!(!rig.running());
    assert!(rig.statuses().iter().any(|line| line.contains("with nothing to do. Your next message starts the agent again")), "{:?}", rig.statuses());
    assert_eq!(index::get(SESSION).unwrap().tab(TAB).unwrap().status, TabStatus::Completed, "still unread");
    let parked = || index::get(SESSION).unwrap().tab(TAB).unwrap().parked;
    assert!(parked());

    // Shown again: nothing starts.
    std::fs::remove_file(&rig.ran).unwrap();
    rig.manager.start_on_open(SESSION, TAB).unwrap();
    assert!(!rig.running() && !rig.ran.exists());
    // Nor by a runtime that started since, which knows the tab only from the index.
    let later = SessionManager::new(
        Arc::new(crate::sink::BroadcastSink::new(16)),
        Arc::new(crate::sink::NoObserver),
        Arc::new(Host::new()),
        Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()),
        Arc::new(Default::default()),
        crate::hooks::prepare_control().unwrap(),
    );
    later.start_on_open(SESSION, TAB).unwrap();
    assert!(!later.is_running(SESSION, TAB) && !rig.ran.exists());

    // Its next message does, on the same conversation.
    rig.manager.send(SESSION, TAB, "carry on".into(), Vec::new()).unwrap();
    rig.wait("the CLI to start again", || rig.running() && std::fs::read_to_string(&rig.ran).is_ok_and(|ran| ran.contains(CONVERSATION)));
    assert!(!parked());
}

/// An agent at work, or waiting on its reader, is never stopped however long
/// it has been quiet: in a turn, waiting for an answer, or with a turn open.
#[test]
fn an_agent_in_a_turn_or_waiting_on_its_reader_is_never_stopped() {
    let rig = Rig::new(json!({}));
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    rig.idle_for_the_limit();
    for status in [TabStatus::InProgress, TabStatus::Waiting] {
        {
            let rt = rig.rt();
            let mut rt = rt.lock().unwrap();
            rig.manager.set_display_status(&mut rt, status);
        }
        assert!(rig.sweep(Some(LIMIT)).is_empty(), "{status:?}");
        assert_eq!(rig.manager.stop_if_idle(SESSION, TAB, "never said", Duration::ZERO).unwrap(), AgentStop::Busy);
        assert!(rig.running(), "{status:?}");
    }
    {
        let rt = rig.rt();
        let mut rt = rt.lock().unwrap();
        rig.manager.set_display_status(&mut rt, TabStatus::Idle);
        rt.turn_open = true;
    }
    assert!(rig.sweep(Some(LIMIT)).is_empty(), "a turn is open");
    assert!(rig.running());
    assert!(!rig.statuses().iter().any(|line| line == "never said"));
}

/// The first review's case, after the second's: the reader runs `/clear`, so
/// the CLI writes a new conversation file and the tab's tail follows it
/// there; the agent then runs a CI watch in the background and ends its
/// turn. As quiet as an agent with nothing to do, it waits on that watch, and
/// is not stopped until the watch has reported in.
#[test]
fn an_agent_waiting_on_a_background_command_is_not_stopped_until_it_reports_in() {
    let rig = Rig::new(json!({}));
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    rig.idle_for_the_limit();
    let tail = match &rig.rt().lock().unwrap().engine {
        Engine::Cli(cli) => cli.tail.clone(),
        _ => panic!("the CLI is not running"),
    };
    // What the `SessionStart` hook of a `/clear` does: aim the tail at the new file.
    let cleared = claude::transcript::transcript_in(&crate::agent_data::claude_projects_root().unwrap(), rig.checkout.to_str().unwrap(), "0b6c2f3e-6f4d-4f0e-9d37-7d2f4c1b9a21");
    std::fs::create_dir_all(cleared.parent().unwrap()).unwrap();
    tail.retarget(&cleared);
    // Each call is one append, read by the tail whole.
    let write = |records: &[serde_json::Value]| {
        use std::io::Write;
        let lines: String = records.iter().map(|record| format!("{record}\n")).collect();
        std::fs::OpenOptions::new().create(true).append(true).open(&cleared).unwrap().write_all(lines.as_bytes()).unwrap();
    };
    let before = Instant::now();
    write(&[
        json!({ "type": "assistant", "uuid": "a-1", "timestamp": index::now(), "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "toolu_ci", "name": "Bash", "input": { "command": "gh run watch", "run_in_background": true } }] } }),
        json!({ "type": "user", "uuid": "u-1", "timestamp": index::now(), "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "toolu_ci", "content": "Command running in background with ID: bci" }] }, "toolUseResult": { "backgroundTaskId": "bci" } }),
    ]);
    // The tail reads them too, a poll later, and that is activity: quiet
    // counts again from then. Quiet again for the limit, it has nothing else to do.
    rig.wait("the tail to read them", || rig.rt().lock().unwrap().last_activity >= before);
    rig.idle_for_the_limit();

    assert!(rig.sweep(Some(LIMIT)).is_empty());
    assert!(rig.running());
    assert_eq!(rig.manager.background_work(SESSION, TAB).as_deref(), Some("a background command it has not heard back from"));
    assert!(rig.manager.automation_execution_continues(SESSION, TAB));

    write(&[json!({ "type": "attachment", "uuid": "n-1", "timestamp": index::now(), "attachment": { "type": "queued_command", "commandMode": "task-notification",
        "prompt": "<task-notification>\n<task-id>bci</task-id>\n<tool-use-id>toolu_ci</tool-use-id>\n<status>completed</status>\n</task-notification>" } })]);
    rig.wait("the watch to be heard back from", || rig.manager.background_work(SESSION, TAB).is_none());
    assert!(rig.manager.automation_execution_continues(SESSION, TAB), "a queued notification is not yet handled");
    rig.idle_for_the_limit();
    assert_eq!(rig.sweep(Some(LIMIT)), [crate::idle_agents::Why::Idle(LIMIT)]);
    assert!(!rig.running());
}

/// What the folder question of a ticket's run stays answered for
/// ([`claude::trust::ticket`]). A server the agent started has no end, and a
/// message in the CLI's own queue begins a turn without a prompt of the app's.
#[test]
fn work_left_running_needs_the_folder_answer_for_a_while_and_a_queued_message_until_it_is_taken() {
    let rig = Rig::new(json!({}));
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    rig.wait("the CLI to run", || rig.running() && rig.ran.exists());
    let needed = |later: Duration| rig.manager.turn_reads_folder_trust(SESSION, TAB, Instant::now() + later);
    assert!(needed(WAKES_WITHIN), "it may still show its first screens");
    let tail = match &rig.rt().lock().unwrap().engine {
        Engine::Cli(cli) => {
            cli.ready.mark();
            cli.tail.clone()
        }
        _ => panic!("the CLI is not running"),
    };
    assert!(!needed(Duration::ZERO));

    let transcript = claude::transcript::transcript_in(&crate::agent_data::claude_projects_root().unwrap(), rig.checkout.to_str().unwrap(), "0b6c2f3e-6f4d-4f0e-9d37-7d2f4c1b9a21");
    std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
    tail.retarget(&transcript);
    let server = [
        json!({ "type": "assistant", "uuid": "a-1", "timestamp": index::now(), "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "toolu_dev", "name": "Bash", "input": { "command": "npm run dev", "run_in_background": true } }] } }),
        json!({ "type": "user", "uuid": "u-1", "timestamp": index::now(), "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "toolu_dev", "content": "Command running in background with ID: bdev" }] }, "toolUseResult": { "backgroundTaskId": "bdev" } }),
    ];
    std::fs::write(&transcript, server.map(|record| format!("{record}\n")).concat()).unwrap();
    rig.wait("the server to be read of", || needed(Duration::ZERO));
    assert!(!needed(WAKES_WITHIN));

    rig.manager.send(SESSION, TAB, "First".into(), Vec::new()).unwrap();
    assert!(rig.manager.send(SESSION, TAB, "Second".into(), Vec::new()).unwrap().queued);
    let between_turns = |taken: bool| {
        let rt = rig.rt();
        let mut rt = rt.lock().unwrap();
        rt.turn_open = false;
        let Engine::Cli(cli) = &mut rt.engine else { panic!("the CLI is not running") };
        cli.awaiting_delivery = None;
        if taken {
            cli.echoed.clear();
        }
    };
    between_turns(false);
    assert!(needed(WAKES_WITHIN));
    between_turns(true);
    assert!(!needed(WAKES_WITHIN));
}

/// A process one of its commands left running is still in the agent's
/// process group, and a stop would end it: the agent waits on it.
#[test]
fn an_agent_whose_command_left_a_process_running_is_not_stopped() {
    let rig = Rig::with(json!({}), LEAVES_ONE);
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    let left = rig.checkout.join("left.pid");
    rig.wait("the process to be left", || std::fs::read_to_string(&left).is_ok_and(|pid| pid.ends_with('\n')));
    let pid: u32 = std::fs::read_to_string(&left).unwrap().trim().parse().unwrap();
    rig.idle_for_the_limit();

    assert!(rig.sweep(Some(LIMIT)).is_empty());
    assert!(rig.running());
    assert_eq!(rig.manager.background_work(SESSION, TAB).as_deref(), Some("a process it left running"));

    // Gone (and reaped by launchd), the agent has nothing left to wait on.
    #[cfg(unix)]
    crate::harness::host::kill_now(pid);
    #[cfg(windows)]
    crate::win::process::end_tree(&crate::win::process::Held::open(pid).unwrap(), || {}).unwrap();
    rig.wait("the process to be gone", || rig.manager.background_work(SESSION, TAB).is_none());
    assert_eq!(rig.sweep(Some(LIMIT)), [crate::idle_agents::Why::Idle(LIMIT)]);
}

/// An archived session, or one whose workspace was removed: opening its tab
/// shows its conversation and starts nothing; the terminal view, or a
/// message, does start it.
#[test]
fn opening_a_set_aside_sessions_tab_does_not_start_its_agent() {
    for set_aside in [json!({ "archived": true }), json!({ "worktreeRemoved": true })] {
        let rig = Rig::new(set_aside.clone());
        rig.manager.start_on_open(SESSION, TAB).unwrap();
        assert!(!rig.running() && !rig.ran.exists(), "{set_aside}");
        rig.manager.ensure_started(SESSION, TAB).unwrap();
        rig.wait("the CLI to run", || rig.running());
        // Once it runs, showing the tab again leaves it be.
        rig.manager.start_on_open(SESSION, TAB).unwrap();
        assert!(rig.running(), "{set_aside}");
    }
    // An ordinary session's tab starts its agent when shown, as it always has.
    let rig = Rig::new(json!({}));
    rig.manager.start_on_open(SESSION, TAB).unwrap();
    rig.wait("the CLI to run", || rig.running());
}

/// A rig's agent exits after its test is over, and what its manager writes
/// then (the turn it closes, the recovery it raises) lands in whatever store
/// the next test has set up, under the session id it had. The archive's tests
/// go by when a session was last written in, so each has an id of its own.
fn archive_rig(id: &str, session: Value) -> Rig {
    let mut overlay = json!({ "id": id });
    overlay.as_object_mut().unwrap().extend(session.as_object().unwrap().clone());
    let rig = Rig::new(overlay);
    rig.manager.ensure_started(id, TAB).unwrap();
    rig.wait("the CLI to run", || rig.manager.is_running(id, TAB) && rig.ran.exists());
    rig
}

/// #718: a session nobody has written in for a month is archived only once
/// none of its tabs is at work, waiting on its reader, unread or holding a
/// message, and it is not open in a window. A message sent to it, as the
/// window, the CLI and an automation send one, brings it back, and a sweep
/// straight after leaves it.
#[test]
fn a_quiet_session_is_archived_only_once_its_tab_has_nothing_going_and_a_message_brings_it_back() {
    const QUIET: &str = "quiet-for-a-month";
    let month_ago = (chrono::Utc::now() - chrono::Duration::days(30)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let rig = archive_rig(QUIET, json!({ "lastMessageAt": month_ago }));
    let rt = || rig.manager.runtime(QUIET, TAB).unwrap();
    let nobody = std::collections::HashSet::new();
    let sweep = |shown: &std::collections::HashSet<String>| {
        crate::session_archive::sweep_owned(&rig.manager, rig.manager.sink().as_ref(), shown).unwrap().into_iter().map(|session| session.id).collect::<Vec<_>>()
    };
    let archived = || index::get(QUIET).unwrap().archived;

    for status in [TabStatus::InProgress, TabStatus::Waiting, TabStatus::Completed] {
        rig.manager.set_display_status(&mut rt().lock().unwrap(), status);
        assert!(sweep(&nobody).is_empty(), "{status:?}");
    }
    {
        let rt = rt();
        let mut rt = rt.lock().unwrap();
        rig.manager.set_display_status(&mut rt, TabStatus::Idle);
        rt.turn_open = true;
    }
    assert!(sweep(&nobody).is_empty(), "a turn is open");
    {
        let rt = rt();
        let mut rt = rt.lock().unwrap();
        rt.turn_open = false;
        rt.queued.push(PendingMessage { message: QueuedMessage { id: "held".into(), text: "and then".into(), images: Vec::new() }, privacy: None, seq: 0 });
    }
    assert!(sweep(&nobody).is_empty(), "a message waits to be sent");
    rt().lock().unwrap().queued.clear();
    assert!(sweep(&[QUIET.to_string()].into()).is_empty(), "open in a window");
    assert!(!archived());

    assert_eq!(sweep(&nobody), [QUIET]);
    let entry = index::get(QUIET).unwrap();
    assert!(entry.archived && entry.archive.auto_archived);
    assert!(rig.manager.is_running(QUIET, TAB), "archiving stops nothing: that is the idle agents' to do");

    rig.manager.send(QUIET, TAB, "one more thing".into(), Vec::new()).unwrap();
    let entry = index::get(QUIET).unwrap();
    assert!(!entry.archived && !entry.archive.auto_archived, "a message brings it back");
    assert!(sweep(&nobody).is_empty(), "and it has just been written in");
}

/// #718: a paired phone's message to an archived session brings it back,
/// through the phone's own way in (`send_mobile`, with its device permit).
#[test]
fn a_message_from_a_phone_brings_an_archived_session_back() {
    const FROM_PHONE: &str = "archived-then-phoned";
    let rig = archive_rig(FROM_PHONE, json!({ "archived": true, "autoArchived": true }));
    store::write_json(&store::root().unwrap().join("devices.json"), &json!({"devices":[{
        "id":"driver","label":"Fixture","platform":"test","token":"fixture-hash",
        "scope":"driver","provenance":"explicit","bindingGeneration":0,"createdAt":index::now()
    }]})).unwrap();
    let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
    let lease = lifetime.command("runtime.attach", json!({"protocol":1})).unwrap();
    let actor: crate::local_runtime::mobile::Actor = serde_json::from_value(json!({"epoch":lease["epoch"],"lease":lease["lease"],"generation":1,"userId":null})).unwrap();
    rig.manager.mobile.register(&lifetime, actor.clone(), "connection", "driver").unwrap();
    let permit = rig.manager.mobile.permit(&actor, "connection", FROM_PHONE, TAB).unwrap();
    assert!(index::get(FROM_PHONE).unwrap().archived);

    rig.manager.send_mobile((FROM_PHONE, TAB), "from the phone".into(), "from the phone".into(), Vec::new(), permit, None).unwrap();
    let entry = index::get(FROM_PHONE).unwrap();
    assert!(!entry.archived && !entry.archive.auto_archived, "a phone's message brings it back");
    assert!(entry.archive.unarchived_at.is_some());
}

#[test]
fn manual_unread_survives_a_new_runtime_and_reading_does_not_start_the_agent() {
    let rig = Rig::new(json!({}));
    rig.manager.set_tab_unread(SESSION, TAB, true).unwrap();
    assert!(index::get(SESSION).unwrap().tab(TAB).unwrap().marked_unread);
    assert!(!rig.running());
    // A fresh runtime begins idle; the reminder is still the index's, not its status.
    let later = SessionManager::new(
        Arc::new(crate::sink::BroadcastSink::new(16)), Arc::new(crate::sink::NoObserver),
        Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
    );
    later.mark_read(SESSION, TAB).unwrap();
    assert!(!index::get(SESSION).unwrap().tab(TAB).unwrap().marked_unread);
    assert!(!later.is_running(SESSION, TAB));
}

#[test]
fn reading_a_completed_tab_does_not_change_its_dashboard_order() {
    let rig = Rig::new(json!({}));
    let rt = rig.rt();
    rig.manager.set_status(&mut rt.lock().unwrap(), TabStatus::Completed);
    let before = index::get(SESSION).unwrap();
    rig.manager.mark_read(SESSION, TAB).unwrap();
    let after = index::get(SESSION).unwrap();
    assert_eq!(after.modified, before.modified);
    assert_eq!(after.tab(TAB).unwrap().modified, before.tab(TAB).unwrap().modified);
    assert_eq!(after.tab(TAB).unwrap().status, TabStatus::Idle);
    assert_eq!(rt.lock().unwrap().status, TabStatus::Idle);
}

/// A window that hears of a turn's end asks for the chat's name at once, and is sent the whole session as the index has
/// it. Told before it was stored, the end was taken back by that: the chat said "Working" until its next turn.
#[test]
fn what_is_told_of_a_tab_is_in_the_index_by_then() {
    let rig = Rig::new(json!({}));
    let rt = rig.rt();
    let heard = Arc::new(Mutex::new(Vec::new()));
    let into = heard.clone();
    rig.manager.sink.listen("tab_status", Box::new(move |payload| {
        let told: Value = serde_json::from_str(payload).unwrap();
        let tab = index::get(SESSION).unwrap().tab(TAB).unwrap().clone();
        into.lock().unwrap().push((told["status"].clone(), json!(tab.status), told["turnFailed"] == true, tab.turn_failed()));
    }));
    rig.manager.set_status(&mut rt.lock().unwrap(), TabStatus::InProgress);
    rig.manager.apply(&mut rt.lock().unwrap(), Payload::TurnCompleted { status: TurnStatus::Error, final_text: Some("The request was refused.".into()), usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }, None);
    rig.manager.mark_read(SESSION, TAB).unwrap();
    rig.manager.set_status(&mut rt.lock().unwrap(), TabStatus::InProgress);
    rig.manager.set_status(&mut rt.lock().unwrap(), TabStatus::Completed);
    let heard = heard.lock().unwrap();
    assert!(heard.len() >= 5, "{heard:?}");
    for (told, stored, told_failed, stored_failed) in heard.iter() {
        assert_eq!((told, told_failed), (stored, stored_failed), "{heard:?}");
    }
}

/// A native or structured agent's turn that ends in an error leaves its tab `Completed`, as one that went well does.
/// The row tells them apart until the chat is read or the next turn starts, after a restart too.
#[test]
fn a_failed_turn_is_told_on_the_row_until_it_is_read_or_the_next_one_starts() {
    let rig = Rig::new(json!({}));
    let rt = rig.rt();
    let ends = |status| {
        let mut rt = rt.lock().unwrap();
        rig.manager.publish(&mut rt, Payload::UserMessage { author: None, bot: None, text: "Check the build".into(), images: Vec::new(), files: Vec::new(), baseline: None, queued: false, cwd: None }, None);
        rig.manager.set_status(&mut rt, TabStatus::InProgress);
        assert!(!index::get(SESSION).unwrap().tab(TAB).unwrap().turn_failed(), "a new turn takes it off");
        rig.manager.publish(&mut rt, Payload::TurnCompleted { status, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }, None);
        rig.manager.set_status(&mut rt, TabStatus::Completed);
    };
    let row = |manager: &SessionManager| {
        let sessions = [index::get(SESSION).unwrap()];
        row_status::select(&manager.row_statuses_among(&sessions, &sessions)[SESSION])["id"].clone()
    };
    ends(TurnStatus::Error);
    assert_eq!(row(&rig.manager), "turn_failed");
    // A runtime that has not opened the chat since: the index alone says it.
    let later = SessionManager::new(
        Arc::new(crate::sink::BroadcastSink::new(16)), Arc::new(crate::sink::NoObserver),
        Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
    );
    assert_eq!(row(&later), "turn_failed");
    // Loaded without being read, as for a phone's look at its last lines; and as a warm start takes it over.
    let loaded = later.runtime(SESSION, TAB).unwrap();
    assert_eq!(row(&later), "turn_failed");
    loaded.lock().unwrap().status = TabStatus::Completed;
    assert_eq!(row(&later), "turn_failed");
    later.mark_read(SESSION, TAB).unwrap();
    assert_ne!(row(&later), "turn_failed");
    ends(TurnStatus::Error);
    assert_eq!(row(&rig.manager), "turn_failed");
    rig.manager.mark_read(SESSION, TAB).unwrap();
    assert_ne!(row(&rig.manager), "turn_failed");
    assert!(!index::get(SESSION).unwrap().tab(TAB).unwrap().unknown.contains_key("turnFailed"), "nothing of it is left behind");
    ends(TurnStatus::Error);
    ends(TurnStatus::Ok);
    assert_ne!(row(&rig.manager), "turn_failed");
    // A person's stop is no failure.
    ends(TurnStatus::Aborted);
    assert_ne!(row(&rig.manager), "turn_failed");
}

/// The road an agent's own end takes: the warning it raises leaves the tab `Waiting`, with Retry in the chat. The row says
/// that the turn failed all the same, until it is read, and after the runtime ended too.
#[test]
fn a_turn_that_ended_in_an_error_is_told_as_failed_the_way_agents_end_it() {
    let rig = Rig::new(json!({}));
    let rt = rig.rt();
    let ends = |said: &str| {
        let mut rt = rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: None, started_by: None, initiating_prompt: None }, None);
        rt.turn_open = true;
        rig.manager.set_status(&mut rt, TabStatus::InProgress);
        assert!(!index::get(SESSION).unwrap().tab(TAB).unwrap().turn_failed(), "a new turn takes it off");
        rig.manager.apply(&mut rt, Payload::TurnCompleted { status: TurnStatus::Error, final_text: Some(said.into()), usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }, None);
    };
    let row = |manager: &SessionManager| {
        let sessions = [index::get(SESSION).unwrap()];
        row_status::select(&manager.row_statuses_among(&sessions, &sessions)[SESSION])["id"].clone()
    };
    let tab = || { let tab = index::get(SESSION).unwrap().tab(TAB).unwrap().clone(); (tab.status, tab.turn_failed()) };

    ends("The request was refused.");
    assert_eq!(tab(), (TabStatus::Waiting, true));
    assert_eq!(row(&rig.manager), "turn_failed");
    assert_eq!(rt.lock().unwrap().recovery, Some(RecoveryKind::Failed), "Retry stays in the chat");

    // Reading it takes it off the row, and the warning stays; an agent let go afterwards does not call the reader back.
    rig.manager.mark_read(SESSION, TAB).unwrap();
    assert_eq!(tab(), (TabStatus::Idle, false));
    assert_ne!(row(&rig.manager), "turn_failed");
    assert_ne!(row(&rig.manager), "needs_attention");
    {
        let mut rt = rt.lock().unwrap();
        assert_eq!(rt.recovery, Some(RecoveryKind::Failed));
        rig.manager.set_status(&mut rt, TabStatus::Waiting);
        assert_eq!((rt.status, rt.recovery), (TabStatus::Idle, Some(RecoveryKind::Failed)));
    }

    // What the reader can mend is asked of them, not told as failed.
    for said in ["Please run /login", "prompt is too long"] {
        ends(said);
        assert_eq!(tab(), (TabStatus::Waiting, false), "{said}");
        assert_ne!(row(&rig.manager), "turn_failed", "{said}");
    }

    // One that ends without a word: the next start finds the tab as it was left.
    ends("The request was refused.");
    idle_orphaned_tabs();
    assert_eq!(tab(), (TabStatus::Completed, true));

    // An orderly end of the runtime is no reading of it.
    ends("The request was refused.");
    rig.manager.shutting_down.store(true, std::sync::atomic::Ordering::SeqCst);
    rig.manager.set_stopped_status(&mut rt.lock().unwrap());
    assert_eq!(tab(), (TabStatus::Completed, true));
    idle_orphaned_tabs();
    let later = SessionManager::new(
        Arc::new(crate::sink::BroadcastSink::new(16)), Arc::new(crate::sink::NoObserver),
        Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
    );
    assert_eq!(row(&later), "turn_failed");
    later.mark_read(SESSION, TAB).unwrap();
    assert_ne!(row(&later), "turn_failed");

    // A person's Stop says that they have seen it.
    rig.manager.shutting_down.store(false, std::sync::atomic::Ordering::SeqCst);
    ends("The request was refused.");
    rig.manager.set_stopped_status(&mut rt.lock().unwrap());
    assert_eq!(tab(), (TabStatus::Idle, false));
}

/// Only the chat that is open would raise its warning again. The others would look as if nobody were needed.
#[test]
fn a_chat_that_needs_a_person_still_says_so_after_a_restart() {
    let rig = Rig::new(json!({}));
    let rt = rig.rt();
    let needs_a_person = || {
        let mut rt = rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: None, started_by: None, initiating_prompt: None }, None);
        rt.turn_open = true;
        rig.manager.set_status(&mut rt, TabStatus::InProgress);
        rig.manager.apply(&mut rt, Payload::TurnCompleted { status: TurnStatus::Error, final_text: Some("prompt is too long".into()), usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }, None);
        drop(rt);
        index::update_tab(SESSION, TAB, |tab| { tab.set_goes_on_at(Some(1)); Ok(()) }).unwrap();
    };
    let tab = || { let tab = index::get(SESSION).unwrap().tab(TAB).unwrap().clone(); (tab.status, tab.goes_on_at()) };
    let restart = || (idle_orphaned_tabs_except(&Default::default(), &Default::default()), SessionManager::new(
        Arc::new(crate::sink::BroadcastSink::new(64)), Arc::new(crate::sink::NoObserver),
        Arc::new(Host::new()), Arc::new(pty::Terminals::new()),
        Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
    ));
    let this = || vec![(SESSION.to_string(), TAB.to_string())];
    needs_a_person();
    assert_eq!(tab(), (TabStatus::Waiting, Some(1)));

    // Twice: the runtime may end again before it has looked.
    restart();
    let (left, later) = restart();
    assert_eq!((left.clone(), tab()), (this(), (TabStatus::Waiting, None)), "and nothing of the old timer is left");
    let times = || { let session = index::get(SESSION).unwrap(); (session.modified.clone(), session.tab(TAB).unwrap().modified.clone()) };
    let before = times();
    std::thread::sleep(Duration::from_millis(5));
    later.settle_left_waiting(&left);
    assert_eq!(tab(), (TabStatus::Waiting, None));
    assert_eq!(times(), before, "a restart is nothing done in the chat");
    let warned = {
        let rt = later.runtime(SESSION, TAB).unwrap();
        let rt = rt.lock().unwrap();
        (rt.status, rt.recovery)
    };
    assert_eq!(warned, (TabStatus::Waiting, Some(RecoveryKind::ContextLimit)));

    // A tab the runtime handed over is none of this.
    assert!(idle_orphaned_tabs_except(&this().into_iter().collect(), &Default::default()).is_empty());

    // Work an automation reports on is over, and an archived chat calls nobody.
    let change = |change: fn(&mut index::SessionEntry)| index::update_session(SESSION, |session| { change(session); Ok(()) }).unwrap();
    change(|session| session.automation = Some(index::AutomationRef { id: "a".into(), name: "Nightly".into(), run_id: "r".into(), run_number: 1 }));
    assert_eq!((restart().0, tab()), (Vec::new(), (TabStatus::Idle, None)));
    change(|session| { session.automation = None; session.archived = true; session.tabs[0].status = TabStatus::Waiting; });
    assert_eq!((restart().0, tab()), (Vec::new(), (TabStatus::Idle, None)));
    change(|session| session.archived = false);

    // One whose log says that nothing is owed is idle, once somebody has looked.
    {
        let mut rt = rt.lock().unwrap();
        rig.manager.apply(&mut rt, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: None, started_by: None, initiating_prompt: None }, None);
        rt.turn_open = true;
        rig.manager.apply(&mut rt, Payload::TurnCompleted { status: TurnStatus::Ok, final_text: Some("Done.".into()), usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }, None);
    }
    change(|session| session.tabs[0].status = TabStatus::Waiting);
    let (left, later) = restart();
    assert_eq!((left.clone(), tab().0), (this(), TabStatus::Waiting));
    later.settle_left_waiting(&left);
    assert_eq!(tab(), (TabStatus::Idle, None));

    // A question whose agent is gone cannot be answered: the chat is idle, and opening it says what became of it.
    rig.manager.publish(&mut rt.lock().unwrap(), Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: None, started_by: None, initiating_prompt: None }, None);
    rig.manager.publish(&mut rt.lock().unwrap(), Payload::QuestionsAsked { request_id: "q1".into(), tool_use_id: "t1".into(), questions: Vec::new() }, None);
    change(|session| session.tabs[0].status = TabStatus::Waiting);
    let (left, later) = restart();
    later.settle_left_waiting(&left);
    assert_eq!(tab(), (TabStatus::Idle, None));

    // What a person has put away stays away.
    needs_a_person();
    change(|session| session.tabs[0].status = TabStatus::Idle);
    assert!(restart().0.is_empty());
}

#[test]
fn a_usage_limit_stands_on_the_tab_until_a_turn_starts_and_reading_does_not_take_it_off() {
    let rig = Rig::new(json!({}));
    let rt = rig.rt();
    let publish = |payload| { rig.manager.publish(&mut rt.lock().unwrap(), payload, None); };
    let limit = || index::get(SESSION).unwrap().tab(TAB).unwrap().usage_limit();
    let ended = |status, text: Option<&str>| Payload::TurnCompleted { status, final_text: text.map(String::from), usage: None, duration_ms: None, head: None, auth_failed: false, detail: None };
    let asked = || Payload::UserMessage { author: None, bot: None, text: "Check the build".into(), images: Vec::new(), files: Vec::new(), baseline: None, queued: false, cwd: None };
    let resets = chrono::Utc::now().timestamp_millis() + 3_600_000;
    let reported = |status: &str| Payload::RateLimited { status: Some(status.into()), resets_at: Some(resets as u64), window: Some("five_hour".into()), message: None };
    // A warning ends nothing.
    publish(reported("allowed_warning"));
    assert_eq!(limit(), None);
    publish(reported("rejected"));
    // The turn's end names the limit again, without the time.
    publish(ended(TurnStatus::Error, Some("You've hit your usage limit")));
    rig.manager.set_status(&mut rt.lock().unwrap(), TabStatus::Completed);
    let stopped = Some(index::UsageLimit { resets_at_ms: Some(resets) });
    assert_eq!(limit(), stopped);
    rig.manager.mark_read(SESSION, TAB).unwrap();
    assert_eq!(limit(), stopped, "it is still stopped once that was read");
    publish(asked());
    assert_eq!(limit(), None);
    // One whose provider names no time.
    publish(ended(TurnStatus::Error, Some("You've hit your usage limit")));
    assert_eq!(limit(), Some(index::UsageLimit { resets_at_ms: None }));
    // Any other failure is none, and neither is a turn that works.
    publish(asked());
    publish(ended(TurnStatus::Error, Some("the agent crashed")));
    assert_eq!(limit(), None);
}

#[test]
fn unread_bulk_and_single_noops_do_not_load_cold_transcripts() {
    let rig = Rig::new(json!({}));
    index::update(|sessions| {
        let template = sessions[0].tabs[0].clone();
        sessions[0].tabs = (0..100).map(|i| {
            let mut tab = template.clone();
            tab.id = format!("cold-{i}");
            tab.marked_unread = i % 4 != 0;
            tab.status = match i % 4 {
                0 => TabStatus::Idle,
                1 => TabStatus::Completed,
                2 => TabStatus::Waiting,
                _ => TabStatus::InProgress,
            };
            tab
        }).collect();
        Ok(())
    }).unwrap();
    assert!(rig.manager.tabs.lock().unwrap().is_empty());
    let reads = LOAD_EVENTS_READ_CALLS.with(|count| count.get());
    let writes = index::TEST_WRITES.with(|count| count.get());
    let events = Arc::new(Mutex::new(Vec::new()));
    for event in ["tab_status", "session_updated"] {
        let heard = events.clone();
        rig.manager.sink.listen(event, Box::new(move |_| heard.lock().unwrap().push(event)));
    }
    // The automatic single-tab read path must also leave cold no-ops cold.
    rig.manager.mark_read(SESSION, "cold-0").unwrap();
    assert_eq!(index::TEST_WRITES.with(|count| count.get()), writes);
    assert!(events.lock().unwrap().is_empty());
    let targets: Vec<_> = (0..100).map(|i| index::UnreadTab { session_id: SESSION.into(), tab_id: format!("cold-{i}") }).collect();
    let changed = rig.manager.set_tabs_unread(&targets, false).unwrap();
    assert_eq!(changed.len(), 1);
    assert_eq!(index::TEST_WRITES.with(|count| count.get()), writes + 1);
    for (i, tab) in changed[0].tabs.iter().enumerate() {
        assert!(!tab.marked_unread);
        assert_eq!(tab.status, match i % 4 { 2 => TabStatus::Waiting, 3 => TabStatus::InProgress, _ => TabStatus::Idle });
    }
    assert_eq!(*events.lock().unwrap(), vec!["session_updated"]);
    assert!(rig.manager.set_tabs_unread(&targets, false).unwrap().is_empty());
    rig.manager.mark_read(SESSION, "cold-1").unwrap();
    assert_eq!(index::TEST_WRITES.with(|count| count.get()), writes + 1);
    assert_eq!(events.lock().unwrap().len(), 1);
    // Changed and unchanged single-item reminders use the same cold-safe path.
    rig.manager.set_tab_unread(SESSION, "cold-2", true).unwrap();
    rig.manager.set_tab_unread(SESSION, "cold-2", true).unwrap();
    assert_eq!(index::TEST_WRITES.with(|count| count.get()), writes + 2);
    assert_eq!(events.lock().unwrap().len(), 2);
    assert_eq!(LOAD_EVENTS_READ_CALLS.with(|count| count.get()), reads, "no transcript reads for cold unread changes");
    assert!(rig.manager.tabs.lock().unwrap().is_empty(), "no runtimes created for read state");
    let saved = index::get(SESSION).unwrap();
    assert!(saved.tabs[2].marked_unread);
    assert_eq!(saved.tabs[2].status, TabStatus::Waiting);
}

#[test]
fn unread_batch_notifies_after_one_save_and_preserves_live_statuses() {
    let rig = Rig::new(json!({}));
    index::update(|sessions| {
        let mut second = sessions[0].tabs[0].clone();
        second.id = "waiting".into();
        second.marked_unread = true;
        sessions[0].tabs.push(second);
        let mut unchanged = sessions[0].clone();
        unchanged.id = "unchanged".into();
        unchanged.tabs.truncate(1);
        sessions.push(unchanged);
        Ok(())
    }).unwrap();
    let completed = rig.rt();
    let waiting = rig.manager.runtime(SESSION, "waiting").unwrap();
    rig.manager.set_status(&mut completed.lock().unwrap(), TabStatus::Completed);
    rig.manager.set_status(&mut waiting.lock().unwrap(), TabStatus::Waiting);
    let before = index::get(SESSION).unwrap();
    let notifications = Arc::new(Mutex::new(Vec::new()));
    for event in ["tab_status", "session_updated"] {
        let heard = notifications.clone();
        rig.manager.sink.listen(event, Box::new(move |_| {
            let saved = index::get(SESSION).unwrap();
            assert_eq!(saved.tabs[0].status, TabStatus::Idle, "persisted before any notification");
            assert!(!saved.tabs[1].marked_unread);
            heard.lock().unwrap().push(event);
        }));
    }
    let target = |session: &str, tab: &str| index::UnreadTab { session_id: session.into(), tab_id: tab.into() };
    let targets = vec![target(SESSION, "waiting"), target(SESSION, TAB), target(SESSION, TAB), target("unchanged", TAB)];
    let writes = index::TEST_WRITES.with(|count| count.get());
    assert!(crate::local_runtime::calls::session(&rig.manager, "setUnreadMany", json!({"tabs": targets, "unread": "false"})).is_err());
    assert_eq!(index::TEST_WRITES.with(|count| count.get()), writes);
    assert!(notifications.lock().unwrap().is_empty());
    let changed: Vec<index::SessionEntry> = serde_json::from_value(crate::local_runtime::calls::session(
        &rig.manager, "setUnreadMany", json!({"tabs": targets, "unread": false}),
    ).unwrap()).unwrap();
    assert_eq!(index::TEST_WRITES.with(|count| count.get()), writes + 1);
    assert_eq!(changed.len(), 1);
    assert_eq!(changed[0].id, SESSION);
    assert_eq!(completed.lock().unwrap().status, TabStatus::Idle);
    assert_eq!(waiting.lock().unwrap().status, TabStatus::Waiting);
    assert_eq!(*notifications.lock().unwrap(), vec!["tab_status", "session_updated"]);
    assert_eq!(changed[0].modified, before.modified);
    assert_eq!(changed[0].tabs[0].modified, before.tabs[0].modified);
    assert!(rig.manager.set_tabs_unread(&targets, false).unwrap().is_empty());
    assert_eq!(index::TEST_WRITES.with(|count| count.get()), writes + 1);
    assert_eq!(notifications.lock().unwrap().len(), 2);
    assert!(rig.manager.set_tabs_unread(&[target(SESSION, TAB), target(SESSION, "missing")], true).is_err());
    assert_eq!(index::TEST_WRITES.with(|count| count.get()), writes + 1);
    assert_eq!(notifications.lock().unwrap().len(), 2);
    assert!(!index::get(SESSION).unwrap().tabs[0].marked_unread);
    assert!(!rig.running());
}

#[test]
fn orchestration_cleanup_stop_settles_a_dead_workers_stale_turn() {
    use crate::orchestration::engine::Host as _;
    let rig = Rig::new(json!({}));
    rig.manager.set_status_for_test(SESSION, TAB, TabStatus::InProgress);
    let host = crate::orchestration::host::ManagerHost::new(rig.manager.sink().clone(), rig.manager.clone());
    let worker = crate::orchestration::SessionRef { session_id: SESSION.into(), tab_id: Some(TAB.into()) };
    host.stop_worker_for_cleanup(&worker).unwrap();
    assert!(!rig.running());
    assert!(!matches!(rig.manager.status_for_test(SESSION, TAB), TabStatus::InProgress | TabStatus::Waiting));
}

#[test]
fn retirement_failure_backs_off_without_stopping_a_live_worker_and_respects_new_turns() {
    use crate::orchestration::{Run, SessionRef};
    let rig = Rig::new(json!({}));
    let git = |args: &[&str]| crate::git::run(&rig.checkout, args).unwrap();
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.com"]);
    git(&["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Initial"]);
    let worker_path = rig._dir.path().join("worker");
    git(&["worktree", "add", "-q", "-b", "worker", worker_path.to_str().unwrap()]);
    let mut session = index::get(SESSION).unwrap();
    session.cwd = worker_path.to_string_lossy().into_owned();
    index::save(&[session]).unwrap();
    let worker = SessionRef { session_id: SESSION.into(), tab_id: Some(TAB.into()) };
    let run: Run = serde_json::from_value(json!({
        "id":"retry-retirement", "lead":{"sessionId":"gone"}, "projectPath":rig.checkout,
        "goal":"cleanup", "state":"failed", "workerMode":"bypassPermissions",
        "created":index::now(), "modified":index::now(),
        "pieces":[{"id":"piece", "title":"piece", "brief":{"goal":"cleanup"}, "doneChecks":[],
            "state":"failed", "agent":"claude", "tries":[{"step":"first", "worker":worker, "outcome":"failed"}]}]
    })).unwrap();
    crate::orchestration::store::insert(&run).unwrap();
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    rig.idle_for_the_limit();
    let host = crate::orchestration::host::ManagerHost::new(rig.manager.sink().clone(), rig.manager.clone());
    host.retire_automatically(&run, false); // no remote
    assert!(rig.running(), "preservation failure must precede Stop");
    let failed = crate::orchestration::store::get(&run.id).unwrap();
    let failure = failed.pieces[0].tries[0].archive_failure.as_ref().unwrap();
    assert!(!failure.reason.is_empty());
    assert!(!crate::orchestration::retirement::retry_allowed(&failed, &worker, &failure.head));
    host.retire_automatically(&run, false);
    assert_eq!(crate::orchestration::store::get(&run.id).unwrap(), failed, "unchanged failure makes no further attempt");
    assert!(rig.running());
    crate::git::run(&worker_path, &["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "New work"]).unwrap();
    let new_head = crate::git::head_commit(&worker_path);
    assert!(crate::orchestration::retirement::retry_allowed(&failed, &worker, &new_head));
    rig.rt().lock().unwrap().turn_open = true;
    assert!(host.stop_worker_for_cleanup(&worker).is_err(), "explicit bulk cleanup must also leave a new turn running");
    host.retire_automatically(&run, false);
    assert!(rig.running());
    assert_eq!(crate::orchestration::store::get(&run.id).unwrap(), failed, "a person's turn must not even start preservation");
    rig.rt().lock().unwrap().turn_open = false;
    host.retire_automatically(&run, false);
    let retried = crate::orchestration::store::get(&run.id).unwrap();
    assert_eq!(retried.pieces[0].tries[0].archive_failure.as_ref().unwrap().head, new_head);
    assert!(rig.running());
    let remote = rig._dir.path().join("remote.git");
    git(&["init", "--bare", "-q", remote.to_str().unwrap()]);
    git(&["remote", "add", "origin", remote.to_str().unwrap()]);
    host.retire_automatically(&run, false);
    assert!(rig.running(), "fixing remote configuration alone does not lift backoff");
    use crate::orchestration::engine::Host as _;
    host.preserve_worker(&run, &worker).unwrap(); // manual retry bypasses backoff
    assert!(crate::orchestration::store::get(&run.id).unwrap().pieces[0].tries[0].archive_failure.is_none());
    host.retire_automatically(&run, false);
    assert!(!rig.running());
    assert!(index::get(SESSION).unwrap().archived);
}

#[test]
fn stopping_a_signed_out_process_keeps_the_sign_in_incident() {
    let rig = Rig::new(json!({}));
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    rig.idle_for_the_limit();
    {
        let rt = rig.rt();
        rig.manager.needs_recovery(&mut rt.lock().unwrap(), RecoveryKind::SignedOut, crate::recovery_log::Source::SignIn);
    }
    rig.manager.stop(SESSION, TAB).unwrap();
    assert!(!rig.running());
    assert!(rig.manager.pipeline_idle(SESSION, TAB));
    assert_eq!(rig.manager.wait_view(SESSION, TAB).recovery, Some(RecoveryKind::SignedOut));
    // The automatic retry calls Stop again after authentication. It must not
    // dismiss the incident before the retry can send either.
    rig.manager.stop(SESSION, TAB).unwrap();
    assert_eq!(rig.manager.wait_view(SESSION, TAB).recovery, Some(RecoveryKind::SignedOut));
    let events = rig.manager.load_events(SESSION, TAB).unwrap();
    let recovery: Vec<_> = events.iter().filter_map(|event| match event.payload { Payload::Recovery { kind } => Some(kind), _ => None }).collect();
    assert_eq!(recovery, [Some(RecoveryKind::SignedOut)]);
}

/// Its folder went to another repository's branch while it sat there: the next
/// message starts it anew. The automation's run that message is for goes on.
/// One whose turn had ended, and that waited for a command the stop ends, says
/// so instead of ending as done.
#[test]
fn an_agent_on_another_repositorys_branch_starts_anew_and_only_a_run_that_waited_for_its_work_is_lost() {
    use crate::automations::{new_run, AutomationRunStatus, AutomationTrigger, DeferredCompletion};
    for (stand_in, turn_ended, lost) in [(SITS, false, false), (LEAVES_ONE, false, false), (SITS, true, false), (LEAVES_ONE, true, true)] {
        let rig = Rig::with(json!({}), stand_in);
        rig.repository();
        let mut run = new_run("nightly", AutomationTrigger::Manual, None, AutomationRunStatus::Running);
        run.deferred_completion = turn_ended.then(|| DeferredCompletion { message: Some("Started it.".into()), turn_generation: None, quiet_since: None });
        let run = crate::store::automations::insert_run(run).unwrap();
        index::update(|sessions| {
            sessions[0].automation = Some(serde_json::from_value(json!({ "id": "nightly", "name": "Nightly", "runId": run.run_id, "runNumber": run.run_number })).unwrap());
            Ok(())
        }).unwrap();
        rig.manager.ensure_started(SESSION, TAB).unwrap();
        rig.idle_for_the_limit();
        if stand_in == LEAVES_ONE {
            rig.wait("the process to be left", || rig.manager.background_work(SESSION, TAB).is_some());
        }

        assert!(rig.manager.start_anew_on_another_answer(SESSION, TAB, false).unwrap());
        assert!(rig.running(), "nothing changed");
        rig.goes_to_another_repositorys_branch();
        assert!(rig.manager.start_anew_on_another_answer(SESSION, TAB, false).unwrap());
        assert!(!rig.running());
        assert!(rig.statuses().iter().any(|text| text == crate::outside_code::STARTS_ANEW));
        let said: Vec<String> = lost.then(|| crate::outside_code::RUN_LOST.into()).into_iter().collect();
        assert_eq!(*rig.lost.0.lock().unwrap(), said);

        // Started for the folder as it is now, it stays.
        std::fs::remove_file(&rig.ran).unwrap();
        rig.manager.ensure_started(SESSION, TAB).unwrap();
        rig.idle_for_the_limit();
        assert!(rig.manager.start_anew_on_another_answer(SESSION, TAB, false).unwrap());
        assert!(rig.running());
    }
}

/// It has something other than a turn open, as a question nobody answered: it
/// is not stopped for a message, and gets none either.
#[test]
fn a_message_for_an_agent_that_cannot_start_anew_is_held_until_a_person_sends_it_now() {
    let rig = Rig::new(json!({}));
    rig.repository();
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    rig.idle_for_the_limit();
    rig.goes_to_another_repositorys_branch();
    rig.rt().lock().unwrap().status = TabStatus::Waiting;

    let refused = rig.manager.send(SESSION, TAB, "Go on".into(), Vec::new()).unwrap_err();
    assert_eq!(refused.to_string(), crate::outside_code::STILL_AT_WORK);
    let message = held::Change::Enqueue { text: "Go on".into(), images: Vec::new(), files: Vec::new(), send_now: false };
    assert!(rig.manager.change_held(SESSION, TAB, message).unwrap().queued);
    let queue = rig.rt().lock().unwrap().held_queue.clone();
    assert_eq!((queue.items.len(), queue.paused, queue.error.as_deref()), (1, true, Some(crate::outside_code::HELD_MESSAGE)));
    // Changing the message is no reason to stop anything.
    let id = queue.items[0].id.clone();
    rig.manager.change_held(SESSION, TAB, held::Change::Edit { id: id.clone(), text: "Go on, please".into() }).unwrap();
    assert!(rig.running());
    assert!(rig.lost.0.lock().unwrap().is_empty());
    // Nor may an agent press for it.
    assert!(rig.manager.change_held_by(SESSION, TAB, held::Change::SendNow { id: id.clone() }, false).is_err());
    assert!(rig.running());

    std::fs::remove_file(&rig.ran).unwrap();
    rig.manager.change_held(SESSION, TAB, held::Change::SendNow { id }).unwrap();
    rig.wait("the agent to start anew", || rig.running() && rig.ran.exists());
    rig.wait("the message to leave the queue", || rig.rt().lock().unwrap().held_queue.items.is_empty());
    assert!(!crate::outside_code::answers_otherwise(SESSION, TAB, &rig.checkout));
}

/// Its turn is over and a helper it started still works: the tab reads as
/// done, a message is refused all the same, and goes once the agent is stopped.
#[test]
fn a_message_is_refused_though_the_turn_is_over_while_a_helper_works_and_goes_after_a_stop() {
    use crate::structured_chat::provider::{StructuredEvent, SubagentState};
    let rig = Rig::new(json!({}));
    rig.repository();
    rig.manager.ensure_started(SESSION, TAB).unwrap();
    rig.idle_for_the_limit();
    rig.goes_to_another_repositorys_branch();
    let helper = StructuredEvent::SubagentUpdate { child_id: "helper".into(), label: None, state: SubagentState::Working, tokens: None, error: None };
    rig.manager.handle_structured_stdio_event(&rig.rt(), SESSION, TAB, &helper, &Mutex::new(String::new()));
    rig.rt().lock().unwrap().status = TabStatus::Completed;

    let refused = rig.manager.send(SESSION, TAB, "Go on".into(), Vec::new()).unwrap_err();
    assert_eq!(refused.to_string(), crate::outside_code::STILL_AT_WORK);
    assert_eq!(rig.rt().lock().unwrap().status, TabStatus::Completed, "nothing tells the window that something is open");
    assert!(rig.running());

    std::fs::remove_file(&rig.ran).unwrap();
    rig.manager.stop(SESSION, TAB).unwrap();
    assert!(!rig.running());
    rig.manager.send(SESSION, TAB, "Go on".into(), Vec::new()).unwrap();
    rig.wait("the agent to start anew", || rig.running() && rig.ran.exists());
    assert!(!crate::outside_code::answers_otherwise(SESSION, TAB, &rig.checkout));
}
