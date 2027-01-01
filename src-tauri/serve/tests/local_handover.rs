//! #765: replacing the local runtime hands everything it runs to the newer
//! runtime, in the same process, and stops nothing: the real runtime execs an
//! installed copy of itself, with the fake Claude Code under the real harness.
#![cfg(unix)]

mod common;

use std::path::{Path, PathBuf};

use base64::Engine as _;
use common::agent::{count, texts, wait_until, AgentWorld, Serve};
use serde_json::{json, Value};

/// The runtime installed in the world's home as the app installs one, which
/// is the only kind a runtime hands over to.
fn installed(world: &AgentWorld) -> PathBuf {
    raccoon_lib::local_runtime::launch::install(Path::new(env!("CARGO_BIN_EXE_terminalx-serve")), &world.data).unwrap()
}

/// Every `tick-N` in a terminal's output, in order.
fn ticks(output: &[u8]) -> Vec<u64> {
    String::from_utf8_lossy(output).split("tick-").skip(1)
        .filter_map(|rest| rest.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()).collect()
}

fn output(serve: &Serve, pane: &str) -> (Vec<u8>, Value) {
    let output = serve.control("runtime.pty.output", json!({ "id": pane }));
    let bytes = base64::engine::general_purpose::STANDARD.decode(output["data"].as_str().unwrap_or_default()).unwrap();
    (bytes, output["pid"].clone())
}

/// Hand the runtime over to `binary` and wait for the runtime that takes
/// over to answer: the same process, a new runtime in it.
fn hand_over(serve: &Serve, binary: &Path) -> Value {
    let before = serve.control("status", json!({}));
    let epoch = before["localRuntime"]["epoch"].clone();
    assert_eq!(before["localRuntime"]["handover"], 1, "the runtime says which handover it writes");
    let plan = serve.control("runtime.handover.plan", json!({ "epoch": epoch, "binary": binary }));
    assert_eq!(plan["unadoptable"], json!([]), "nothing needs stopping");
    let reply = serve.control("runtime.handover", json!({ "epoch": epoch, "binary": binary }));
    assert_eq!(reply["handingOver"], true, "{reply}");
    let after = wait_until("the runtime that took over", || {
        let status = serve.try_control("status", json!({}));
        (status["ok"] == true && status["result"]["localRuntime"]["epoch"] != epoch).then(|| status["result"].clone())
    });
    assert_eq!(after["pid"], before["pid"], "the same process");
    after
}

fn closed(events: &[Value]) -> bool {
    events.iter().any(|event| event.to_string().contains("Session closed"))
}

fn install_fake_codex(world: &AgentWorld) {
    use std::os::unix::fs::PermissionsExt;
    let codex = world.bin.join("codex");
    std::fs::write(&codex, r#"#!/usr/bin/env python3
import json, os, sys, time
if '--version' in sys.argv:
    print('codex-cli 0.166.0')
    sys.exit(0)
def emit(frame):
    print(json.dumps(frame), flush=True)
for line in sys.stdin:
    frame = json.loads(line)
    with open(os.path.join(os.path.dirname(os.path.realpath(__file__)), 'frames.jsonl'), 'a') as f:
        f.write(json.dumps(frame) + '\n')
    method, ident = frame.get('method'), frame.get('id')
    if method == 'initialize':
        emit({'id': ident, 'result': {}})
    elif method == 'model/list':
        emit({'id': ident, 'result': {'data': [{'id': 'gpt-6-astra', 'model': 'gpt-6-astra', 'displayName': 'GPT-6 Astra', 'isDefault': True}], 'nextCursor': None}})
    elif method in ('thread/start', 'thread/resume'):
        emit({'id': ident, 'result': {'thread': {'id': 'native-thread'}}})
    elif method == 'turn/start':
        with open('native.pid', 'w') as f:
            f.write(str(os.getpid()))
        emit({'id': ident, 'result': {'turn': {'id': 'turn'}}})
        emit({'method': 'turn/started', 'params': {'threadId': 'native-thread', 'turn': {'id': 'turn'}}})
        deadline = time.monotonic() + 45
        while os.path.exists('hold-turn') and time.monotonic() < deadline:
            time.sleep(0.02)
        emit({'method': 'turn/completed', 'params': {'threadId': 'native-thread', 'turn': {'id': 'turn', 'status': 'completed'}}})
"#).unwrap();
    std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
    // Discovery checks the home's known install directories before PATH.
    // Pin both stand-ins there even on a developer machine with real CLIs.
    let local_bin = world.home.join(".local/bin");
    std::fs::create_dir_all(&local_bin).unwrap();
    for name in ["codex", "claude"] {
        std::os::unix::fs::symlink(world.bin.join(name), local_bin.join(name)).unwrap();
    }
}

/// The numbers of two Codex agents at work, one from each way a chat starts one over pipes, and the list their runtime
/// kept of them. The runtime was killed in the middle of their turns, which both outlive.
fn outlived_their_runtime(world: &AgentWorld) -> (PathBuf, [u32; 2]) {
    install_fake_codex(world);
    std::fs::write(world.project.join("hold-turn"), b"").unwrap();
    let mut serve = Serve::start(shell_command(world), &world.data);
    let at_work = || {
        let said = world.project.join("native.pid");
        let pid = wait_until("Codex working", || std::fs::read_to_string(&said).ok()?.parse::<u32>().ok());
        std::fs::remove_file(said).unwrap();
        pid
    };
    serve.control("sessions.create", json!({
        "project": world.project, "agent": "codex", "prompt": "a long turn", "useWorktree": false,
        "onMain": true, "mode": "auto", "experimentalCodexStdio": true,
    }));
    let native = at_work();
    serve.control("runtime.attach", json!({"protocol": 1}));
    let session = serve.control("runtime.session.create", json!({"req": {
        "projectPath": world.project, "useWorktree": false, "onMain": true,
        "tab": {"harness":"codex", "transport":"structuredStdio", "permissionMode":"bypassPermissions", "model":"gpt-6-astra"}
    }}));
    serve.control("send", json!({"target": session["tabs"][0]["id"], "text": "another long turn"}));
    let agents = [native, at_work()];
    let list = world.data.join("agents-running").join(format!("{}.json", serve.child.id()));
    serve.kill();
    assert!(agents.into_iter().all(runs), "nobody is left, so this shows nothing");
    (list, agents)
}

fn shell_command(world: &AgentWorld) -> std::process::Command {
    let mut command = world.command();
    command.env("SHELL", "/bin/sh");
    command
}

/// Whether process `pid` runs. One that ended and that nobody took note of yet does not.
fn runs(pid: u32) -> bool {
    let state = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().unwrap();
    let state = String::from_utf8_lossy(&state.stdout);
    !state.trim().is_empty() && !state.trim_start().starts_with('Z')
}

/// A handover keeps what runs. A runtime that was killed handed nothing over, and its agents work on with nobody
/// listening: the next one would start a second agent in the same conversation beside them.
#[test]
fn the_agents_a_killed_runtime_left_are_gone_before_the_next_one_answers() {
    let world = AgentWorld::new();
    let began = std::time::Instant::now();
    let (list, agents) = outlived_their_runtime(&world);
    let _next = Serve::start(shell_command(&world), &world.data);
    assert_eq!(agents.map(runs), [false, false]);
    assert!(began.elapsed() < std::time::Duration::from_secs(40), "the stand-ins end by themselves after 45 seconds, so this shows nothing");
    assert!(!list.exists(), "the list is done with");
    // So that what goes on with the turns ends with the test.
    std::fs::remove_file(world.project.join("hold-turn")).unwrap();
}

/// The same, but the first of the two stands for a runtime that still runs, and the second for its agent.
#[test]
fn the_agents_of_a_runtime_that_still_runs_are_left_alone() {
    let world = AgentWorld::new();
    let (path, [runtime, agent]) = outlived_their_runtime(&world);
    let list: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let listed = |pid: u32| list["agents"].as_array().unwrap().iter().find(|agent| agent["pid"] == pid).expect("the runtime listed it").clone();
    std::fs::write(&path, json!({"runtime": listed(runtime), "agents": [listed(agent)]}).to_string()).unwrap();
    let _next = Serve::start(shell_command(&world), &world.data);
    assert_eq!([runtime, agent].map(runs), [true, true]);
    assert!(path.exists(), "its list is its own");
    std::fs::remove_file(world.project.join("hold-turn")).unwrap();
}

/// A structured chat has no PTY or tab child PID. Its provider connection
/// must stay with the old runtime until the current turn finishes.
#[test]
fn structured_codex_finishes_across_relaunch_before_runtime_handover() {
    let world = AgentWorld::new();
    install_fake_codex(&world);
    let binary = installed(&world);
    let mut command = world.command();
    command.env("SHELL", "/bin/sh");
    let serve = Serve::start(command, &world.data);
    let attached = serve.control("runtime.attach", json!({"protocol": 1}));
    let session = serve.control("runtime.session.create", json!({"req": {
        "projectPath": world.project, "useWorktree": false, "onMain": true,
        "tab": {"harness":"codex", "transport":"structuredStdio", "permissionMode":"bypassPermissions", "model":"gpt-6-astra"}
    }}));
    let tab = session["tabs"][0]["id"].as_str().unwrap();
    let hold = world.project.join("hold-turn");
    std::fs::write(&hold, b"").unwrap();
    serve.control("send", json!({"target": tab, "text":"finish after relaunch"}));
    wait_until("structured Codex working", || world.project.join("native.pid").exists().then_some(()));

    // A runtime predating the live check probes without the capability flag.
    let legacy_probe = || {
        let output = std::process::Command::new(&binary).arg("handover-formats").output().unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["formats"].clone()
    };
    assert_eq!(legacy_probe(), json!([]));
    let params = json!({"epoch": attached["epoch"], "binary": binary});
    let plan = serve.control("runtime.handover.plan", params.clone());
    // Even a stale plan made before this turn began must not cut it short.
    let reply = serve.try_control("runtime.handover", params);
    assert_eq!(reply["error"]["code"], "handover_unadoptable", "{plan} {reply}");
    assert_eq!(plan["unadoptable"], json!([{
        "kind":"turn", "sessionId":session["id"], "tabId":tab, "harness":"codex"
    }]));
    serve.control("runtime.detach", attached.clone());
    let reattached = serve.control("runtime.attach", json!({"protocol": 1}));
    assert_eq!(reattached["epoch"], attached["epoch"]);
    // A follow-up the reader holds back until they say so.
    let session_id = session["id"].as_str().unwrap();
    let held = |change: Value| serve.control("runtime.session.heldQueue", json!({"sessionId": session_id, "tabId": tab, "change": change}));
    held(json!({"type": "pause", "paused": true}));
    held(json!({"type": "enqueue", "text": "the held follow-up"}));
    std::fs::remove_file(hold).unwrap();
    serve.wait_events(tab, "the original turn finishing", |events| count(events, "turn_completed") == 1);
    let kept = |serve: &Serve| {
        let tab = serve.control("sessions.show", json!({"session": session_id}))["tabs"][0].clone();
        ["id", "harness", "transport", "model", "effort", "permissionMode", "account", "providerSessionId"].map(|field| tab[field].clone())
    };
    let before = kept(&serve);
    assert_eq!(before[7], "native-thread");
    let codex_pid: i32 = std::fs::read_to_string(world.project.join("native.pid")).unwrap().parse().unwrap();

    assert_eq!(legacy_probe(), json!([1]));
    hand_over(&serve, &binary);
    let events = serve.events(tab);
    assert_eq!(count(&events, "user_message"), 1);
    assert_eq!(count(&events, "turn_completed"), 1);
    assert_eq!(count(&events, "recovery"), 0);

    // Idle, its process was left behind and ended. The next message resumes
    // the same conversation, on the same model and access, and the follow-up
    // still waits for the reader.
    extern "C" { fn kill(pid: i32, signal: i32) -> i32; }
    let zombie = || {
        let state = std::process::Command::new("ps").args(["-o", "stat=", "-p", &codex_pid.to_string()]).output().unwrap();
        String::from_utf8_lossy(&state.stdout).trim_start().starts_with('Z')
    };
    assert!(unsafe { kill(codex_pid, 0) } != 0 || zombie(), "the idle Codex process outlived the handover");
    assert_eq!(kept(&serve), before);
    serve.control("send", json!({"target": tab, "text": "go on"}));
    serve.wait_events(tab, "the resumed turn", |events| count(events, "turn_completed") == 2);
    let frames: Vec<Value> = std::fs::read_to_string(world.bin.join("frames.jsonl")).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    let opened: Vec<&Value> = frames.iter().filter(|frame| ["thread/start", "thread/resume"].iter().any(|method| frame["method"] == *method)).collect();
    assert_eq!(opened.iter().map(|frame| frame["method"].as_str().unwrap()).collect::<Vec<_>>(), ["thread/start", "thread/resume"]);
    assert_eq!(opened[1]["params"]["threadId"], "native-thread");
    for setting in ["cwd", "model", "approvalPolicy", "sandbox"] {
        assert_eq!(opened[1]["params"][setting], opened[0]["params"][setting], "{setting}");
    }
    assert_eq!(texts(&serve.events(tab), "user_message"), ["finish after relaunch", "go on"], "the held follow-up still waits");
    serve.control("runtime.session.heldQueue", json!({"sessionId": session_id, "tabId": tab, "change": {"type": "pause", "paused": false}}));
    let events = serve.wait_events(tab, "the held follow-up", |events| count(events, "turn_completed") == 3);
    assert_eq!(texts(&events, "user_message"), ["finish after relaunch", "go on", "the held follow-up"]);
    assert_eq!(count(&events, "recovery"), 0);
}

/// #818: a native connection cannot transfer, even between turns. Refusing
/// first must leave it running; approving its stop must then allow the real
/// runtime exec, without disturbing an ordinary PTY agent beside it.
#[test]
fn approved_native_codex_stop_allows_handover_after_a_refusal() {
    extern "C" { fn kill(pid: i32, signal: i32) -> i32; }
    let alive = |pid: u32| unsafe { kill(pid as i32, 0) == 0 };
    let world = AgentWorld::new();
    install_fake_codex(&world);
    let binary = installed(&world);
    let mut command = world.command();
    command.env("SHELL", "/bin/sh");
    let serve = Serve::start(command, &world.data);
    let native = serve.control("sessions.create", json!({
        "project": world.project, "agent": "codex", "prompt": "finish a turn", "useWorktree": false,
        "onMain": true, "mode": "auto", "experimentalCodexStdio": true,
    }));
    let tab = native["tabId"].as_str().unwrap();
    serve.wait_events(tab, "the native turn to finish", |events| count(events, "turn_completed") == 1);
    let native_pid: u32 = std::fs::read_to_string(world.project.join("native.pid")).unwrap().parse().unwrap();
    let pty = serve.control("sessions.create", json!({
        "project": world.project, "agent": "claude", "prompt": "echo:before", "useWorktree": false,
        "onMain": true, "mode": "manual",
    }));
    let pty_tab = pty["tabId"].as_str().unwrap();
    serve.wait_events(pty_tab, "the PTY turn to finish", |events| count(events, "turn_completed") == 1);
    let pane = format!("tab:{pty_tab}");
    let pty_pid = output(&serve, &pane).1;
    let before = serve.control("status", json!({}));
    let epoch = &before["localRuntime"]["epoch"];
    let plan = serve.control("runtime.handover.plan", json!({ "epoch": epoch, "binary": binary }));
    let stop = plan["unadoptable"].as_array().unwrap();
    assert_eq!(stop.len(), 1);
    assert_eq!(stop[0]["tabId"], tab);
    let refused = serve.try_control("runtime.handover", json!({ "epoch": epoch, "binary": binary }));
    assert_eq!(refused["error"]["code"], "handover_unadoptable", "{refused}");
    assert!(alive(native_pid), "refusal does not stop native Codex");
    let reply = serve.control("runtime.handover", json!({ "epoch": epoch, "binary": binary, "stop": stop }));
    assert_eq!(reply["handingOver"], true);
    let after = wait_until("the approved handover", || {
        let status = serve.try_control("status", json!({}));
        (status["ok"] == true && status["result"]["localRuntime"]["epoch"] != *epoch).then(|| status["result"].clone())
    });
    assert_eq!(after["pid"], before["pid"]);
    assert_eq!(after["localRuntime"]["version"], raccoon_lib::local_runtime::handover::formats()["version"]);
    assert_eq!(after["appVersion"], after["localRuntime"]["version"]);
    assert!(!alive(native_pid), "only the approved native process stopped");
    assert_eq!(output(&serve, &pane).1, pty_pid);
    serve.control("send", json!({ "target": pty_tab, "text": "echo:after" }));
    let events = serve.wait_events(pty_tab, "the PTY turn after handover", |events| count(events, "turn_completed") == 2);
    assert!(texts(&events, "assistant_text").iter().any(|text| text == "after"));
    hand_over(&serve, &binary);
    assert_eq!(output(&serve, &pane).1, pty_pid, "retry remains safe after native cleanup");
}

/// #765: an agent mid-turn with a follow-up queued, an agent waiting on a
/// permission, and a terminal running a long command all go on through the
/// replacement, with the same processes: the turn finishes, the follow-up is
/// answered, the permission granted afterwards is the one asked before, the
/// command's later output reaches the terminal, and no tab is closed.
#[test]
fn replacing_the_runtime_keeps_its_agents_and_terminals_running() {
    if std::process::Command::new("python3").arg("--version").output().is_err() {
        eprintln!("skipped: python3 is not installed");
        return;
    }
    let world = AgentWorld::new();
    let binary = installed(&world);
    let serve = Serve::start(world.command(), &world.data);
    let create = |prompt: &str| {
        let created = serve.control("sessions.create", json!({
            "project": world.project, "agent": "claude", "prompt": prompt, "useWorktree": false, "onMain": true, "mode": "manual",
        }));
        (created["sessionId"].as_str().unwrap().to_string(), created["tabId"].as_str().unwrap().to_string())
    };

    // A session whose agent has had its say, to host a terminal below. Its
    // turn is over before the long one starts, which it outlasts otherwise
    // on a machine slow to deliver prompts.
    let (session, hosting) = create("echo:terminal host");
    serve.wait_events(&hosting, "the terminal host's turn to end", |events| count(events, "turn_completed") >= 1);
    // An agent in the middle of a long turn, with a follow-up sent during it.
    let (_, working) = create("slow:24:400");
    serve.wait_events(&working, "the long turn to start", |events| texts(events, "assistant_text").iter().any(|text| text == "chunk 2 of 24"));
    assert_eq!(serve.control("send", json!({ "target": working, "text": "and then the tests" }))["outcome"]["queued"], true);
    // An agent waiting on a permission.
    let (_, asking) = create("ask:touch kept.txt");
    assert_eq!(serve.control("wait", json!({ "target": asking, "timeoutSeconds": 30 }))["reason"], "permission");
    let asked = serve.control("permissions.list", json!({}))["permissions"].as_array().cloned().unwrap();
    assert_eq!(asked.len(), 1, "{asked:?}");
    // A terminal running a long command.
    let terminal = format!("{session}:1");
    serve.control("runtime.pty.spawn", json!({ "id": terminal, "cwd": world.project, "cols": 80, "rows": 24,
        "command": "sh -c 'i=0; while [ ! -f stop ]; do i=$((i+1)); echo tick-$i; sleep 0.05; done'" }));
    wait_until("the terminal's first ticks", || (ticks(&output(&serve, &terminal).0).len() >= 5).then_some(()));
    let agent_pane = format!("tab:{working}");
    let (_, agent_pid) = output(&serve, &agent_pane);
    let (_, asking_pid) = output(&serve, &format!("tab:{asking}"));
    let (before, terminal_pid) = output(&serve, &terminal);
    assert!(agent_pid.is_u64() && asking_pid.is_u64() && terminal_pid.is_u64());

    let version = serve.control("status", json!({}))["localRuntime"]["version"].clone();
    // Every turn has started, and the long one is still under way.
    let counted = || serve.control("runtime.session.activity", json!({}));
    let before_activity = counted();
    assert_eq!(count(&serve.events(&working), "turn_completed"), 0, "the long turn is still under way at the handover");
    let after = hand_over(&serve, &binary);
    assert_eq!(after["localRuntime"]["version"], version, "the installed copy is the same build");

    // The same processes, in the same terminals.
    assert_eq!(output(&serve, &agent_pane).1, agent_pid, "the working agent was not restarted");
    assert_eq!(output(&serve, &format!("tab:{asking}")).1, asking_pid, "the asking agent was not restarted");
    assert_eq!(output(&serve, &terminal).1, terminal_pid, "the terminal's command was not restarted");

    // The turn under way finishes in the chat, and the follow-up sent during
    // it is answered, once.
    let events = serve.wait_events(&working, "the long turn to end", |events| count(events, "turn_completed") >= 1);
    let said = texts(&events, "assistant_text");
    for chunk in 1..=24 {
        assert_eq!(said.iter().filter(|text| **text == format!("chunk {chunk} of 24")).count(), 1, "chunk {chunk}: {said:?}");
    }
    assert_eq!(said.iter().filter(|text| *text == "steered: and then the tests").count(), 1, "{said:?}");
    assert_eq!(texts(&events, "user_message").iter().filter(|text| *text == "and then the tests").count(), 1);
    // Stats count the turn once, for the whole of it, though it began in the
    // runtime that handed over: 24 chunks, 400 ms apart, at least 9.2 s.
    let activity = counted();
    assert_eq!(activity["agentsSpawned"], before_activity["agentsSpawned"], "the turn under way is no new start: {activity}");
    let time = |summary: &Value| summary["agentTimeMs"].as_u64().unwrap();
    assert!(time(&activity) - time(&before_activity) >= 23 * 400, "the turn's time before the handover counts: {before_activity} then {activity}");

    // The card asked for before is the one answered after, and the tool runs.
    let pending = serve.control("permissions.list", json!({}))["permissions"].as_array().cloned().unwrap();
    assert_eq!(pending.iter().map(|ask| &ask["requestId"]).collect::<Vec<_>>(), asked.iter().map(|ask| &ask["requestId"]).collect::<Vec<_>>());
    serve.control("permissions.allow", json!({ "request": pending[0]["requestId"] }));
    let events = serve.wait_events(&asking, "the allowed tool", |events| texts(events, "assistant_text").iter().any(|text| text == "allowed: touch kept.txt"));
    assert_eq!(count(&events, "permission_requested"), 1, "asked once");
    serve.wait_events(&asking, "its turn to end", |events| count(events, "turn_completed") >= 1);

    // A permission asked by an agent the old runtime started reaches the new
    // one, and so does the end of its turn.
    serve.control("send", json!({ "target": working, "text": "ask:echo after the update" }));
    assert_eq!(serve.control("wait", json!({ "target": working, "timeoutSeconds": 30 }))["reason"], "permission");
    let pending = serve.control("permissions.list", json!({}))["permissions"].as_array().cloned().unwrap();
    serve.control("permissions.allow", json!({ "request": pending[0]["requestId"] }));
    let events = serve.wait_events(&working, "the turn after the update to end", |events| count(events, "turn_completed") >= 2);
    assert!(texts(&events, "assistant_text").iter().any(|text| text == "allowed: echo after the update"));
    assert_eq!(serve.control("wait", json!({ "target": working, "timeoutSeconds": 30 }))["reason"], "stop");

    // The command's output went on reaching its terminal, none of it lost.
    let last = *ticks(&before).last().unwrap();
    wait_until("the terminal's ticks after the update", || ticks(&output(&serve, &terminal).0).last().is_some_and(|tick| *tick > last + 15).then_some(()));
    let all = ticks(&output(&serve, &terminal).0);
    assert!(all.windows(2).all(|pair| pair[1] == pair[0] + 1), "a tick was lost or repeated: {all:?}");

    for tab in [&working, &asking] {
        assert!(!closed(&serve.events(tab)), "no tab says its session closed");
    }
    std::fs::write(world.project.join("stop"), b"").unwrap();
}

/// #765: the runtime that took over can be handed over again; a binary that
/// is not one of this home's installed runtimes, or one that cannot read the
/// record this runtime writes, is refused with nothing stopped.
#[test]
fn a_runtime_is_handed_over_only_to_an_installed_runtime_and_again_after() {
    if std::process::Command::new("python3").arg("--version").output().is_err() {
        eprintln!("skipped: python3 is not installed");
        return;
    }
    let world = AgentWorld::new();
    let binary = installed(&world);
    let serve = Serve::start(world.command(), &world.data);
    let created = serve.control("sessions.create", json!({
        "project": world.project, "agent": "claude", "prompt": "echo:before", "useWorktree": false, "onMain": true, "mode": "manual",
    }));
    let tab = created["tabId"].as_str().unwrap().to_string();
    serve.wait_events(&tab, "the first turn", |events| count(events, "turn_completed") >= 1);
    let (_, pid) = output(&serve, &format!("tab:{tab}"));

    let epoch = serve.control("status", json!({}))["localRuntime"]["epoch"].clone();
    let stranger = serve.try_control("runtime.handover", json!({ "epoch": epoch, "binary": env!("CARGO_BIN_EXE_terminalx-serve") }));
    assert_eq!(stranger["error"]["code"], "handover_unsupported", "{stranger}");
    assert_eq!(serve.control("status", json!({}))["localRuntime"]["epoch"], epoch, "nothing was replaced");
    let stale = serve.try_control("runtime.handover", json!({ "epoch": "another", "binary": binary }));
    assert_eq!(stale["error"]["code"], "runtime_restarted");
    // A runtime that reads none of the handover records this one writes
    // (a newer format only, say) is never handed over to: it is refused
    // before anything is held, and nothing is stopped.
    let dir = tempfile::tempdir().unwrap();
    let foreign = dir.path().join("terminalx-serve");
    std::fs::write(&foreign, "#!/bin/sh\n[ \"$1\" = handover-formats ] && echo '{\"version\":\"99.0.0\",\"formats\":[999]}' && exit 0\nexit 1\n").unwrap();
    let foreign = raccoon_lib::local_runtime::launch::install(&foreign, &world.data).unwrap();
    let unreadable = serve.try_control("runtime.handover", json!({ "epoch": epoch, "binary": foreign }));
    assert_eq!(unreadable["error"]["code"], "handover_unsupported", "{unreadable}");
    let planned = serve.try_control("runtime.handover.plan", json!({ "epoch": epoch, "binary": foreign }));
    assert_eq!(planned["error"]["code"], "handover_unsupported", "{planned}");
    assert_eq!(serve.control("status", json!({}))["localRuntime"]["epoch"], epoch, "nothing was replaced");
    assert_eq!(output(&serve, &format!("tab:{tab}")).1, pid, "nothing was stopped");

    hand_over(&serve, &binary);
    hand_over(&serve, &binary);
    assert_eq!(output(&serve, &format!("tab:{tab}")).1, pid, "the same agent through two replacements");
    serve.control("send", json!({ "target": tab, "text": "echo:after twice" }));
    let events = serve.wait_events(&tab, "a turn after two replacements", |events| count(events, "turn_completed") >= 2);
    assert!(texts(&events, "assistant_text").iter().any(|text| text == "after twice"));
    assert!(!closed(&events));
}

/// The incident this was written for: a runtime with a command under way at
/// every moment someone else picked refused its handover 181 times running,
/// and each refusal had held its hooks still for ten seconds. Given time, it
/// picks its own moment: a slow command is let finish, the commands arriving
/// behind it are held back and answered by the runtime that takes over, and
/// the handover goes through the first time it is asked.
#[test]
fn a_runtime_busy_at_every_moment_is_handed_over_the_first_time_it_is_asked() {
    if std::process::Command::new("python3").arg("--version").output().is_err() {
        eprintln!("skipped: python3 is not installed");
        return;
    }
    let world = AgentWorld::new();
    // A `gh` that takes its time: what makes a command slow, as GitHub does.
    // In the first place the runtime looks for a program, before the real one.
    let gh = world.home.join(".local/bin/gh");
    std::fs::create_dir_all(gh.parent().unwrap()).unwrap();
    std::fs::write(&gh, "#!/bin/sh\nsleep 12\necho '[]'\n").unwrap();
    std::fs::set_permissions(&gh, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    assert!(std::process::Command::new("git").args(["remote", "add", "origin", "https://github.com/example/project.git"]).current_dir(&world.project).status().unwrap().success());
    let binary = installed(&world);
    let serve = Serve::start(world.command(), &world.data);
    let created = serve.control("sessions.create", json!({
        "project": world.project, "agent": "claude", "prompt": "echo:hello", "useWorktree": false, "onMain": true, "mode": "manual",
    }));
    let tab = created["tabId"].as_str().unwrap().to_string();
    serve.wait_events(&tab, "the first turn to end", |events| count(events, "turn_completed") >= 1);
    let before = serve.control("status", json!({}));
    let epoch = before["localRuntime"]["epoch"].clone();

    let stop = std::sync::atomic::AtomicBool::new(false);
    // The callers end with the test, however it ends.
    struct Stop<'a>(&'a std::sync::atomic::AtomicBool);
    impl Drop for Stop<'_> {
        fn drop(&mut self) { self.0.store(true, std::sync::atomic::Ordering::Relaxed); }
    }
    std::thread::scope(|scope| {
        let _stop = Stop(&stop);
        // The slow command, under way for longer than a handover ever waited.
        let slow_command = scope.spawn(|| {
            let began = std::time::Instant::now();
            let response = serve.try_control("issues.list", json!({ "project": world.project, "provider": "github" }));
            (response, began.elapsed())
        });
        // Commands back to back from three callers, as agents send them.
        let callers: Vec<_> = (0..3).map(|_| scope.spawn(|| {
            let mut answered = 0;
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                let response = serve.try_control("sessions.list", json!({}));
                assert_eq!(response["ok"], true, "a command sent during the handover is answered, not refused: {response}");
                answered += 1;
            }
            answered
        })).collect();
        std::thread::sleep(std::time::Duration::from_secs(1));

        let asked = std::time::Instant::now();
        let reply = serve.try_control("runtime.handover", json!({ "epoch": epoch, "binary": binary, "patienceMs": 120_000 }));
        assert_eq!(reply["result"]["handingOver"], true, "handed over the first time it is asked: {reply}");
        let after = wait_until("the runtime that took over", || {
            let status = serve.try_control("status", json!({}));
            (status["ok"] == true && status["result"]["localRuntime"]["epoch"] != epoch).then(|| status["result"].clone())
        });
        assert_eq!(after["pid"], before["pid"], "the same process");
        let (sent, took) = slow_command.join().unwrap();
        eprintln!("the slow command took {took:?}; the handover was answered after {:?}", asked.elapsed());
        assert_eq!(sent["ok"], true, "the slow command was let finish, and answered: {sent}");
        assert!(asked.elapsed() >= std::time::Duration::from_secs(8), "the handover waited for it rather than cutting it short");
        assert!(took >= std::time::Duration::from_secs(10), "it was slow, or this shows nothing: {took:?}");
        drop(_stop);
        let answered: usize = callers.into_iter().map(|caller| caller.join().unwrap()).sum();
        assert!(answered > 0);
    });
    // The agent is still there, and takes a prompt as before.
    serve.control("send", json!({ "target": tab, "text": "and then the tests" }));
    serve.wait_events(&tab, "the follow-up's turn to end", |events| count(events, "turn_completed") >= 2);
}
