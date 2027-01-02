use super::*;
use std::sync::Arc;
use serde_json::json;
use crate::store::index::SessionEntry;
use crate::store::projects::{self, ProjectPatch};

pub(crate) struct Rig {
    pub manager: SessionManager,
    pub root: std::path::PathBuf,
    _dir: tempfile::TempDir,
    _home: store::TempHome,
}

impl Rig {
    pub fn new() -> Self {
        let home = store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(dir.path()).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&root).status().unwrap().success());
        projects::add(root.to_str().unwrap()).unwrap();
        let manager = SessionManager::new(
            Arc::new(crate::sink::BroadcastSink::new(128)), Arc::new(crate::sink::NoObserver),
            Arc::new(crate::harness::host::Host::new()), Arc::new(crate::pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
        );
        // As the desktop does: exit codes come from the panes' pty_exit events.
        observe(manager.sink().clone());
        Self { manager, root, _dir: dir, _home: home }
    }

    pub fn actions(&self, actions: Vec<RepositoryActionEntry>) {
        projects::update(self.root.to_str().unwrap(), ProjectPatch { actions: Some(actions), ..Default::default() }).unwrap();
    }

    pub fn entry(&self, id: &str) -> SessionEntry {
        let cwd = self.root.join(format!("work tree '{id}' $literal"));
        std::fs::create_dir(&cwd).unwrap();
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": id, "projectPath": self.root, "cwd": cwd, "title": id,
            "worktreeName": id, "branch": "main", "created": "", "modified": "", "tabs": [],
        })).unwrap();
        store::index::update(|entries| { entries.push(entry.clone()); Ok(()) }).unwrap();
        entry
    }

    pub fn states(&self, session: &str) -> Vec<ActionRun> { states(&self.manager, session).unwrap() }

    /// Wait until `pane`'s run of `session` is in `state` (and, once exited, its code is heard).
    pub fn wait_for(&self, session: &str, pane: &str, state: State) -> ActionRun {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let listed = self.states(session);
            if let Some(run) = listed.iter().find(|r| r.pane_id == pane && r.state == state && (state == State::Running || r.ended.is_some())) { return run.clone() }
            assert!(Instant::now() < deadline, "expected {pane} {state:?}, got {listed:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn output(&self, pane: &str) -> String {
        String::from_utf8_lossy(&self.manager.terminals().read_output(pane).unwrap_or_default()).into_owned()
    }

    fn action_panes(&self) -> Vec<String> {
        let mut panes: Vec<_> = self.manager.terminals().panes().into_iter().map(|p| p.id).filter(|id| parse_pane(id).is_some()).collect();
        panes.sort();
        panes
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.manager.closing();
        self.manager.terminals().kill_all();
    }
}

/// Kills a run's process group outright, however the test ends.
#[cfg(unix)]
struct KillGroupOnDrop(u32);

#[cfg(unix)]
impl Drop for KillGroupOnDrop {
    fn drop(&mut self) {
        // SAFETY: signals the process group this test's own PTY started.
        unsafe { libc::kill(-(self.0 as i32), libc::SIGKILL); }
    }
}

pub(crate) fn action(id: &str, command: &str) -> RepositoryActionEntry {
    RepositoryActionEntry { id: id.into(), name: format!("Action {id}"), command: command.into(), ..Default::default() }
}

fn wait_until(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn pane_ids_name_their_session_and_any_action_id() {
    for id in ["dev", "a-b:c d", "ünï'code\"$x", &"x".repeat(MAX_ACTION_ID)] {
        let pane = pane_id("session-1", id).unwrap();
        assert!(pane.len() <= 256);
        assert_eq!(crate::pty::shell_session(&pane), Some("session-1"), "a shell tab of the session");
        assert_eq!(parse_pane(&pane), Some(("session-1", id.to_string())));
    }
    let long = pane_id("s", &"x".repeat(MAX_ACTION_ID + 1)).unwrap_err().to_string();
    assert!(long.contains("longer than 64 characters"), "{long}");
    // The pane id stays within the runtime's 256-byte limit, or the run is refused with a reason.
    let session = "s".repeat(120);
    let refused = pane_id(&session, &"x".repeat(MAX_ACTION_ID)).unwrap_err().to_string();
    assert!(refused.contains("too long for this session's tabs"), "{refused}");
    assert!(pane_id("s", "").is_err());
    // Ordinary shell tabs and setup panes are not action runs.
    for other in ["s:0190aaaa-bbbb", "s:workspace-setup-1", "tab:abc", "s:action-", "s:action-run-zz", "s:action-run-6"] {
        assert_eq!(parse_pane(other), None, "{other}");
    }
}

#[test]
fn an_action_runs_in_a_terminal_tab_with_the_workspace_environment_and_reports_its_real_exit_code() {
    let rig = Rig::new();
    let entry = rig.entry("env");
    // Hidden only keeps an action out of menus; asked for by id it still runs.
    // Quotes and `&&` prove the command runs whole, as the reader's shell reads it.
    rig.actions(vec![RepositoryActionEntry { hidden: true, ..action("dev",
        // Git for Windows' `$PWD` is its own /c/... form; `pwd -W` is the Windows path.
        "printf 'cwd=%s\\nport=%s\\nports=%s\\nworkspace=%s\\naction=%s\\n' \"$(pwd -W 2>/dev/null || printf %s \"$PWD\")\" \"$TERMINALX_PORT\" \"$TERMINALX_PORTS\" \"$TERMINALX_WORKSPACE_PATH\" \"$TERMINALX_ACTION_ID\" && sleep 0.3 && exit 7") }]);
    let heard = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
    for name in [EVENT, "pty_opened", "pty_exit"] {
        let heard = heard.clone();
        rig.manager.sink().listen(name, Box::new(move |raw| heard.lock().unwrap().push((name.to_string(), raw.to_string()))));
    }
    let outcome = run(&rig.manager, &entry.id, "dev", RunOptions::default()).unwrap();
    assert!(outcome.started);
    assert_eq!(outcome.run.state, State::Running);
    assert_eq!(outcome.run.exit_code, None);
    assert_eq!(outcome.run.action_id, "dev");
    let pane = outcome.run.pane_id.clone();
    // A shell tab of this session, named after the action, in the workspace.
    let shell = rig.manager.terminals().shell(&pane).expect("the action is a terminal tab of its session");
    assert_eq!(shell.session_id, entry.id);
    assert_eq!(shell.title.as_deref(), Some("Action dev"));
    assert_eq!(shell.cwd, entry.cwd);
    assert_eq!(outcome.run.name, "Action dev");

    let exited = rig.wait_for(&entry.id, &pane, State::Exited);
    assert_eq!(exited.exit_code, Some(7), "the PTY child's own exit code");
    // The code is the one in the tab's own pty_exit event, announced after the last of its output.
    wait_until("the tab's exit to be announced", || heard.lock().unwrap().iter().any(|(name, raw)| name == "pty_exit" && serde_json::from_str::<PtyExit>(raw).is_ok_and(|exit| exit.id == pane)));
    let heard_now = heard.lock().unwrap().clone();
    let exit: PtyExit = heard_now.iter().filter(|(name, _)| name == "pty_exit").map(|(_, raw)| serde_json::from_str::<PtyExit>(raw).unwrap())
        .find(|exit| exit.id == pane).expect("the tab's exit is announced");
    assert_eq!(exit.code, Some(7));

    let ports: HashMap<String, String> = store::index::workspace_ports::environment(&entry.cwd).unwrap().into_iter().collect();
    assert!(!ports["TERMINALX_PORT"].is_empty());
    let text = rig.output(&pane);
    let cwd = crate::paths::canonicalize(&entry.cwd).unwrap();
    let shown = if cfg!(windows) { cwd.display().to_string().replace('\\', "/") } else { cwd.display().to_string() };
    assert!(text.contains(&format!("cwd={shown}\r\n")), "{text}");
    assert!(text.contains(&format!("port={}\r\n", ports["TERMINALX_PORT"])), "{text}");
    assert!(text.contains(&format!("ports={}\r\n", ports["TERMINALX_PORTS"])), "{text}");
    assert!(text.contains(&format!("workspace={}\r\n", entry.cwd)), "{text}");
    assert!(text.contains("action=dev\r\n"), "{text}");

    // The tab opened in every window, and its exit was told as an action change.
    wait_until("the action change event", || heard.lock().unwrap().iter().any(|(name, raw)| name == EVENT && raw.contains(&pane)));
    let heard_now = heard.lock().unwrap().clone();
    assert!(heard_now.iter().any(|(name, raw)| name == "pty_opened" && raw.contains(&pane)));
    let change: serde_json::Value = serde_json::from_str(&heard_now.iter().find(|(name, _)| name == EVENT).unwrap().1).unwrap();
    assert_eq!(change, json!({"sessionId": entry.id, "paneId": pane}));

    // A program that succeeds reports 0; the exited tab stays listed beside it until closed.
    rig.actions(vec![action("dev", "true")]);
    let second = run(&rig.manager, &entry.id, "dev", RunOptions::default()).unwrap();
    assert!(second.started, "an exited run does not hold back a new one");
    assert_eq!(rig.wait_for(&entry.id, &second.run.pane_id, State::Exited).exit_code, Some(0));
    assert_eq!(rig.states(&entry.id).iter().map(|r| r.pane_id.clone()).collect::<Vec<_>>(), vec![pane.clone(), second.run.pane_id.clone()]);
    rig.manager.terminals().kill(&pane);
    assert_eq!(rig.states(&entry.id).len(), 1, "a closed tab is no longer a run");
    assert!(rig.states("another-session").is_empty());
    assert!(run(&rig.manager, &entry.id, "missing", RunOptions::default()).is_err());
}

#[test]
fn a_running_non_concurrent_action_is_returned_and_restart_replaces_it() {
    let rig = Rig::new();
    let entry = rig.entry("single");
    let count = Path::new(&entry.cwd).join("count");
    let watched = Path::new(&entry.cwd).join("watched");
    rig.actions(vec![
        // Slow to stop, as a server letting go of its port: the restart waits for it.
        action("server", "printf x >> count; trap 'sleep 0.3; printf - >> count; exit 0' TERM HUP; sleep 60 & wait"),
        RepositoryActionEntry { concurrent: true, ..action("watch", "printf w >> watched; exec sleep 60") },
    ]);
    let first = run(&rig.manager, &entry.id, "server", RunOptions::default()).unwrap();
    assert!(first.started);
    wait_until("the first run to start", || std::fs::read_to_string(&count).is_ok_and(|c| c == "x"));

    let again = run(&rig.manager, &entry.id, "server", RunOptions::default()).unwrap();
    assert!(!again.started, "nothing new starts");
    assert_eq!(again.run, first.run, "the running tab comes back for the UI to focus");
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(std::fs::read_to_string(&count).unwrap(), "x");
    assert_eq!(rig.action_panes(), vec![first.run.pane_id.clone()]);

    let restarted = run(&rig.manager, &entry.id, "server", RunOptions { restart: true }).unwrap();
    assert!(restarted.started);
    assert_ne!(restarted.run.pane_id, first.run.pane_id);
    assert!(!rig.manager.terminals().is_live(&first.run.pane_id), "the old tab is closed");
    // Windows has no polite signal for the old run's trap to answer: it is ended outright.
    let expected = if cfg!(windows) { "xx" } else { "x-x" };
    wait_until("the restarted run to start", || std::fs::read_to_string(&count).is_ok_and(|c| c.len() == expected.len()));
    assert_eq!(std::fs::read_to_string(&count).unwrap(), expected, "the new run started once the old one had exited");
    assert_eq!(rig.action_panes(), vec![restarted.run.pane_id.clone()]);
    let listed = rig.states(&entry.id);
    assert_eq!(listed.iter().map(|r| (r.pane_id.clone(), r.state)).collect::<Vec<_>>(), vec![(restarted.run.pane_id.clone(), State::Running)]);

    // "Allow several at once" starts a new tab every time.
    let a = run(&rig.manager, &entry.id, "watch", RunOptions::default()).unwrap();
    let b = run(&rig.manager, &entry.id, "watch", RunOptions::default()).unwrap();
    assert!(a.started && b.started);
    assert_ne!(a.run.pane_id, b.run.pane_id);
    wait_until("both concurrent runs", || std::fs::read_to_string(&watched).is_ok_and(|c| c == "ww"));

    // A run ended from outside reports the process's own end: a signal, not success.
    rig.manager.terminals().stop_keep_output(&a.run.pane_id, Duration::from_secs(5));
    let ended = rig.wait_for(&entry.id, &a.run.pane_id, State::Exited);
    assert_ne!(ended.exit_code, Some(0));
    assert_eq!(rig.states(&entry.id).iter().filter(|r| r.state == State::Running).count(), 2);
}

/// The desktop hears runtime events as the bridge hands them on: `emit_raw`
/// on the app's handle. A run the runtime started (Run after setup) gets its
/// code there too.
#[cfg(feature = "desktop")]
#[test]
fn the_desktop_records_an_exit_relayed_from_the_runtime() {
    let app = tauri::test::mock_app();
    let sink: Arc<dyn EventSink> = Arc::new(app.handle().clone());
    let listener = observe(sink.clone());
    let pane = pane_id("relayed", "dev").unwrap();
    sink.emit_raw("pty_exit", serde_json::value::to_raw_value(&PtyExit { id: pane.clone(), code: Some(4) }).unwrap());
    // Not an action tab: not recorded.
    sink.emit_raw("pty_exit", serde_json::value::to_raw_value(&PtyExit { id: "relayed:plain".into(), code: Some(1) }).unwrap());
    wait_until("the relayed exit", || exits().lock().contains_key(&pane));
    assert_eq!(exits().lock()[&pane].code, Some(4));
    assert!(!exits().lock().contains_key("relayed:plain"));
    sink.unlisten(listener);
}

// A run can only refuse a polite signal on Unix: Windows ends its job outright.
#[cfg(unix)]
#[test]
fn a_restart_whose_old_run_will_not_stop_starts_nothing_and_holds_up_no_other_action() {
    let rig = Rig::new();
    let entry = rig.entry("stuck");
    let cwd = Path::new(&entry.cwd).to_path_buf();
    rig.actions(vec![
        // Ignores the polite signals: only the forced kill 2 s later ends it.
        action("stuck", "trap '' TERM HUP INT; printf s >> stuck; while :; do sleep 0.05; done"),
        action("other", "printf o >> other; exec sleep 60"),
    ]);
    let first = run(&rig.manager, &entry.id, "stuck", RunOptions::default()).unwrap();
    wait_until("the stuck run to start", || cwd.join("stuck").exists());
    // The runner's forced kill comes on a timer this test outlives, and the
    // fixture ignores everything else: left alone it runs forever (#1594).
    let _stuck = KillGroupOnDrop(rig.manager.terminals().pid(&first.run.pane_id).expect("the stuck run's shell"));
    let restarting = {
        let (session, manager) = (entry.id.clone(), rig.manager.clone());
        std::thread::spawn(move || run(&manager, &session, "stuck", RunOptions { restart: true }))
    };
    std::thread::sleep(Duration::from_millis(200));
    // Another action is not held up by the restart's wait.
    let started = Instant::now();
    assert!(run(&rig.manager, &entry.id, "other", RunOptions::default()).unwrap().started);
    assert!(started.elapsed() < Duration::from_millis(800), "the other action waited {:?}", started.elapsed());
    let error = restarting.join().unwrap().unwrap_err().to_string();
    assert_eq!(error, "Action stuck is still stopping. Try again in a moment.");
    assert_eq!(std::fs::read_to_string(cwd.join("stuck")).unwrap(), "s", "no second run started");
    assert!(!rig.action_panes().iter().any(|pane| pane != &first.run.pane_id && parse_pane(pane).is_some_and(|(_, id)| id == "stuck")));
}

#[test]
fn the_desktop_runs_through_the_runtime_so_one_place_decides_a_single_instance_action() {
    let rig = Rig::new();
    let entry = rig.entry("routed");
    rig.actions(vec![RepositoryActionEntry { run_after_setup: true, ..action("dev", "exec sleep 60") }]);
    // Run after setup, in the runtime.
    after_setup(&rig.manager, &entry.id);
    wait_until("the after-setup run", || rig.states(&entry.id).iter().any(|r| r.state == State::Running));
    // ⌘R from the desktop arrives as runtime.pty.actionRun and finds it running.
    let sink = rig.manager.sink().clone();
    let outcome: RunOutcome = serde_json::from_value(crate::local_runtime::calls::execute(&rig.manager, &sink, "runtime.pty.actionRun",
        json!({"sessionId": entry.id, "actionId": "dev"})).unwrap()).unwrap();
    assert!(!outcome.started, "the runtime hands back the running tab");
    assert_eq!(rig.states(&entry.id).len(), 1);
    let restarted: RunOutcome = serde_json::from_value(crate::local_runtime::calls::execute(&rig.manager, &sink, "runtime.pty.actionRun",
        json!({"sessionId": entry.id, "actionId": "dev", "restart": true})).unwrap()).unwrap();
    assert!(restarted.started);
    assert_ne!(restarted.run.pane_id, outcome.run.pane_id);
}

#[test]
fn run_after_setup_starts_once_per_workspace() {
    let rig = Rig::new();
    let entry = rig.entry("once");
    let cwd = Path::new(&entry.cwd).to_path_buf();
    rig.actions(vec![RepositoryActionEntry { run_after_setup: true, concurrent: true, ..action("watch", "printf w >> runs; exec sleep 60") }]);
    after_setup(&rig.manager, &entry.id);
    after_setup(&rig.manager, &entry.id);
    // The shell makes the file first and writes into it a moment later.
    wait_until("the first start", || std::fs::read(cwd.join("runs")).is_ok_and(|runs| !runs.is_empty()));
    std::thread::sleep(Duration::from_millis(120));
    assert_eq!(std::fs::read_to_string(cwd.join("runs")).unwrap(), "w", "a second call starts nothing, even for an action that may run several at once");
    assert_eq!(rig.states(&entry.id).len(), 1);
}

#[test]
fn windows_sh_command_line_preserves_env_quotes_and_exit_code() {
    #[cfg(unix)]
    let sh = std::path::PathBuf::from("/bin/sh");
    #[cfg(windows)]
    let sh = crate::binpath::posix_sh().expect("Git for Windows sh");
    let env = vec![
        ("TERMINALX_WORKSPACE_PATH".into(), r"C:\Users\ada\work tree 'env' $literal".into()),
        ("TERMINALX_ACTION_ID".into(), "dev".into()),
        ("TERMINALX_EMPTY".into(), String::new()),
    ];
    let cmd = "printf 'ws=%s|id=%s|empty=%s|argc=%s' \"$TERMINALX_WORKSPACE_PATH\" \"$TERMINALX_ACTION_ID\" \"$TERMINALX_EMPTY\" \"$#\" && exit 7";
    let line = windows_sh_command_line(&sh, cmd, &env);
    #[cfg(windows)]
    {
        let argv = crate::pty::direct_program(&line).expect("windows_sh_command_line must launch via direct_program");
        assert_eq!(argv[0], sh.to_string_lossy());
        let output = std::process::Command::new(&argv[0]).args(&argv[1..]).output().unwrap();
        assert_eq!(output.status.code(), Some(7));
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            r"ws=C:\Users\ada\work tree 'env' $literal|id=dev|empty=|argc=0"
        );
    }
    #[cfg(unix)]
    {
        let output = std::process::Command::new(sh).args(["-c", &line]).output().unwrap();
        assert_eq!(output.status.code(), Some(7));
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            r"ws=C:\Users\ada\work tree 'env' $literal|id=dev|empty=|argc=0"
        );
    }
}

/// With no POSIX shell and cmd as the shell, the report runs Windows
/// PowerShell from the path it is given (System32), never a bare
/// `powershell.exe` found on `PATH`; without one, cmd reports it itself.
#[test]
fn a_missing_shell_is_reported_by_powershell_from_its_full_path_or_by_cmd() {
    let powershell = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
    let line = cmd_missing_sh_line("Write-Error 'x'", Some(powershell));
    assert!(line.starts_with(r#""C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -EncodedCommand "#), "{line}");
    let missing = cmd_missing_sh_line("Write-Error 'x'", None);
    assert!(missing.starts_with("echo ") && missing.ends_with("exit /b 127"), "{missing}");
    assert!(!missing.contains("powershell.exe"), "{missing}");
    assert!(!missing.contains('%'), "cmd would expand it: {missing}");
}
