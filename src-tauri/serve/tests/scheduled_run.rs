//! A cloud workspace's scheduled runs (PRO-37, terminalx-saas contract
//! §24.4) against the real runtime: `terminalx-serve` claims a run from the
//! fake API, starts the fake Claude Code in the schedule's mode with its
//! prompt, reports the start and the end, never sends a prompt twice, and
//! ends a turn that outlasts the schedule's limit. A run that carries a
//! ticket is handed over to a pipeline, which goes on over a restart.

#![cfg(unix)]

mod common;

use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use common::agent::{texts, wait_until, AgentWorld, Serve};
use common::mailbox::{FakeMailbox, ScheduledRun};
use serde_json::{json, Value};

fn python() -> bool {
    let found = std::process::Command::new("python3").arg("--version").output().is_ok();
    if !found {
        eprintln!("skipped: python3 is not installed");
    }
    found
}

fn run(id: &str, prompt: &str, max_run_minutes: u32) -> Value {
    json!({
        "runId": id, "scheduleId": "csc_test", "name": "Nightly checks", "scheduledFor": 1_792_713_600_000u64,
        "agent": "claude", "mode": "manual", "prompt": prompt, "maxRunMinutes": max_run_minutes,
    })
}

struct World {
    world: AgentWorld,
    mailbox: FakeMailbox,
    _link_dir: tempfile::TempDir,
    link: std::path::PathBuf,
}

impl World {
    fn new() -> Self {
        let world = AgentWorld::new();
        let mailbox = FakeMailbox::start(7);
        // No relay to reach: a run needs only the API.
        let link_dir = tempfile::tempdir().unwrap();
        let link = link_dir.path().join("link.json");
        std::fs::write(
            &link,
            json!({
                "v": 1, "hostSecretB64": STANDARD.encode([7u8; 32]), "relayToken": "unused", "directorUrl": "http://127.0.0.1:1",
                "attachments": [], "mailbox": mailbox.link_section(),
            })
            .to_string(),
        )
        .unwrap();
        Self { world, mailbox, _link_dir: link_dir, link }
    }

    fn start(&self) -> Serve {
        self.start_with(&[])
    }

    fn start_with(&self, env: &[(&str, &str)]) -> Serve {
        let mut command = self.world.command();
        command.args(["--runtime-kind", "cloud-workspace", "--relay-link"]).arg(&self.link).envs(env.iter().copied());
        Serve::start(command, &self.world.data)
    }

    /// The GitHub CLI of this world says it is this version, and does nothing.
    /// It lies where the runtime looks first, before any this computer has.
    fn github_cli(&self, version: &str) {
        use std::os::unix::fs::PermissionsExt;
        let bin = self.world.home.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let gh = bin.join("gh");
        std::fs::write(&gh, format!("#!/bin/sh\n[ \"$1\" = --version ] && echo 'gh version {version}' && exit 0\necho 'no GitHub here' >&2\nexit 1\n")).unwrap();
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// The run once it left `working`, within `deadline`.
    fn settled(&self, run_id: &str, deadline: Duration) -> ScheduledRun {
        let until = Instant::now() + deadline;
        loop {
            let run = self.mailbox.scheduled_run(run_id);
            if run.state != "provisioning" && run.state != "working" {
                return run;
            }
            assert!(Instant::now() < until, "timed out waiting for {run_id} to end: {:?}", run.reports);
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Whether an agent process of this world is running: the fake CLI is
    /// started as this world's own `bin/claude`.
    fn agent_running(&self) -> bool {
        let listed = std::process::Command::new("ps").args(["-Ao", "command"]).output().unwrap();
        let ours = self.world.bin.join("claude").display().to_string();
        String::from_utf8_lossy(&listed.stdout).lines().any(|line| line.contains(&ours))
    }

    /// The tab the runtime said it started for the run.
    fn tab(&self, run_id: &str) -> String {
        wait_until("the start of the run to be reported", || {
            self.mailbox.scheduled_run(run_id).reports.iter().find(|report| report["outcome"] == "started").and_then(|report| report["tabId"].as_str().map(String::from))
        })
    }
}

#[test]
fn a_run_is_claimed_once_runs_its_prompt_and_is_reported() {
    if !python() {
        return;
    }
    let world = World::new();
    world.mailbox.add_scheduled_run(run("csr_one", "echo:the nightly checks pass", 5));
    let serve = world.start();
    let done = world.settled("csr_one", Duration::from_secs(60));
    assert_eq!((done.state.as_str(), done.category.as_deref()), ("completed", None), "{:?}", done.reports);
    let outcomes: Vec<_> = done.reports.iter().map(|report| report["outcome"].as_str().unwrap_or_default()).collect();
    assert_eq!(outcomes, ["started", "completed"]);
    let tab = world.tab("csr_one");
    let events = serve.events(&tab);
    assert_eq!(texts(&events, "user_message"), vec!["echo:the nightly checks pass"]);
    assert_eq!(texts(&events, "assistant_text"), vec!["the nightly checks pass"]);
    // The session carries the schedule's name.
    assert!(serve.control("sessions.list", json!({})).to_string().contains("Nightly checks"));
    // The run is over, and so is its agent process: nothing idles on a
    // workspace people keep up. The transcript stays.
    wait_until("the agent process to end", || (!world.agent_running()).then_some(()));

    // A restart asks again and gets nothing: no second tab, prompt or report.
    drop(serve);
    let claims = world.mailbox.scheduled_claims();
    let serve = world.start();
    wait_until("the restarted runtime to claim", || (world.mailbox.scheduled_claims() > claims).then_some(()));
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(world.mailbox.scheduled_run("csr_one").reports.len(), 2);
    assert_eq!(texts(&serve.events(&tab), "user_message"), vec!["echo:the nightly checks pass"]);
    assert_eq!(serve.control("sessions.list", json!({}))["sessions"].as_array().map(Vec::len), Some(1));
}

#[test]
fn a_run_asks_before_it_acts_in_the_schedules_mode() {
    if !python() {
        return;
    }
    let world = World::new();
    // `manual`: the fake CLI runs a command unasked in bypass permissions,
    // which is how a tab started with no mode is launched
    // (`--dangerously-skip-permissions`). A runner that dropped the mode
    // would run the command and this test would see no request.
    world.mailbox.add_scheduled_run(run("csr_ask", "ask:touch scheduled.txt", 5));
    let serve = world.start();
    let pending = wait_until("the permission request", || {
        serve.control("permissions.list", json!({}))["permissions"].as_array().filter(|pending| !pending.is_empty()).cloned()
    });
    assert_eq!(pending[0]["toolName"], "Bash");
    // The tab is in the schedule's mode, as the session index records it.
    let session = serve.control("sessions.list", json!({}))["sessions"][0].clone();
    assert_eq!(session["tabs"][0]["permissionMode"], "manual", "{session}");
    assert_eq!(world.mailbox.scheduled_run("csr_ask").state, "working");
    assert!(!world.world.project.join("scheduled.txt").exists());
    serve.control("permissions.deny", json!({ "request": pending[0]["requestId"] }));
    let done = world.settled("csr_ask", Duration::from_secs(60));
    assert_eq!(done.state, "completed", "{:?}", done.reports);
    assert!(texts(&serve.events(&world.tab("csr_ask")), "assistant_text").iter().any(|text| text == "denied: touch scheduled.txt"));
}

#[test]
fn a_runtime_killed_in_the_middle_of_a_run_fails_it_and_never_sends_the_prompt_again() {
    if !python() {
        return;
    }
    let world = World::new();
    world.mailbox.add_scheduled_run(run("csr_cut", "slow:200:500", 5));
    let mut serve = world.start();
    let tab = world.tab("csr_cut");
    serve.wait_events(&tab, "the turn to start", |events| texts(events, "assistant_text").iter().any(|text| text == "chunk 1 of 200"));
    // Killed, not stopped: nothing gets to tidy up.
    serve.kill();
    // Already reaped: its `Drop` would signal a process id that is no longer its own.
    std::mem::forget(serve);

    let serve = world.start();
    let done = world.settled("csr_cut", Duration::from_secs(60));
    assert_eq!((done.state.as_str(), done.category.as_deref()), ("failed", Some("runtime-error")), "{:?}", done.reports);
    assert_eq!(done.reports.last().unwrap()["tabId"], tab.as_str());
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(texts(&serve.events(&tab), "user_message"), vec!["slow:200:500"], "the prompt is in the transcript once");
    assert_eq!(serve.control("sessions.list", json!({}))["sessions"].as_array().map(Vec::len), Some(1));
}

#[test]
fn a_server_with_scheduled_runs_turned_off_is_left_alone() {
    let world = World::new();
    world.mailbox.turn_scheduled_runs_off();
    world.mailbox.add_scheduled_run(run("csr_off", "echo:never sent", 5));
    let serve = world.start();
    wait_until("the runtime to ask", || (world.mailbox.scheduled_claims() >= 1).then_some(()));
    // Nothing else is disturbed: the mailbox is still read. And the runtime
    // does not ask again for minutes.
    let leases = world.mailbox.lease_calls();
    wait_until("the mailbox to be read again", || (world.mailbox.lease_calls() > leases).then_some(()));
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(world.mailbox.scheduled_claims(), 1);
    let waiting = world.mailbox.scheduled_run("csr_off");
    assert_eq!((waiting.state.as_str(), waiting.reports.len()), ("provisioning", 0));
    assert_eq!(serve.control("sessions.list", json!({}))["sessions"].as_array().map(Vec::len).unwrap_or(0), 0);
}

/// Invented, as is everything about it.
const TICKET_BODY: &str = "The clock reads 7:5 at five past seven.";

fn ticket(id: &str) -> Value {
    let mut run = run(id, "Fix this ticket, with a test.", 30);
    run["mode"] = json!("acceptEdits");
    run["issue"] = json!({ "provider": "github", "id": 991, "number": 12, "identifier": "#12", "title": "Pad the minutes", "url": "https://github.com/acme/widgets/issues/12", "body": TICKET_BODY });
    run["autopilot"] = json!({ "merge": "verified", "mergeMethod": "squash", "maxReviewRounds": 2, "acceptLocalChecks": false, "protectedPaths": [] });
    run["repository"] = json!({ "owner": "acme", "name": "widgets" });
    run["workBranch"] = json!("terminalx/ticket-12");
    run
}

impl World {
    fn git(&self, args: &[&str]) -> String {
        let out = std::process::Command::new("git").args(args).current_dir(&self.world.project).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn statuses(&self, run_id: &str) -> Vec<Value> {
        self.mailbox.scheduled_run(run_id).statuses
    }
}

#[test]
fn a_ticket_is_handed_over_to_a_pipeline_that_reports_and_survives_a_restart() {
    if !python() {
        return;
    }
    let world = World::new();
    world.git(&["remote", "add", "origin", "https://github.com/acme/widgets.git"]);
    world.github_cli("2.50.0 (2024-05-29)");
    world.mailbox.add_scheduled_run(ticket("csr_ticket"));
    let mut serve = world.start();
    let handed_over = wait_until("the ticket to be handed over", || {
        world.mailbox.scheduled_run("csr_ticket").reports.into_iter().find(|report| report["outcome"] == "handed-over")
    });
    let pipeline = handed_over["pipelineId"].as_str().unwrap().to_string();
    let tab = handed_over["tabId"].as_str().unwrap().to_string();
    // Worked on in its repository, on the branch the server gave it, with the ticket quoted.
    assert_eq!(world.git(&["branch", "--show-current"]), "terminalx/ticket-12");
    let prompts = texts(&serve.events(&tab), "user_message");
    assert!(prompts[0].contains("Fix this ticket, with a test.") && prompts[0].contains(&format!("> {TICKET_BODY}")) && prompts[0].contains("<untrusted-issue-body>"), "{}", prompts[0]);
    assert_eq!(serve.control("sessions.list", json!({}))["sessions"][0]["issue"]["identifier"], "#12");
    // Kept for the reviewer: the automation's own words, and none of the ticket's.
    let kept: Value = serde_json::from_slice(&std::fs::read(world.world.data.join("issue-pipelines.json")).unwrap()).unwrap();
    assert_eq!((kept["pipelines"][0]["task"].as_str(), kept["pipelines"][0]["issueBody"].as_str()), (Some("Fix this ticket, with a test."), Some(TICKET_BODY)));
    // The fake agent committed nothing, so there is nothing to open a pull request for.
    wait_until("the ticket to need a person", || world.statuses("csr_ticket").iter().any(|status| status["needs"] == "person").then_some(()));
    let told = world.statuses("csr_ticket");
    let seqs: Vec<u64> = told.iter().map(|status| status["seq"].as_u64().unwrap()).collect();
    assert!(seqs[0] == 1 && seqs.windows(2).all(|pair| pair[0] < pair[1]), "{seqs:?}");
    assert!(told.iter().all(|status| status["pipeline"]["id"] == pipeline.as_str() && status["pipeline"]["maxRounds"] == 2));
    assert_eq!(world.mailbox.scheduled_run("csr_ticket").state, "working");

    // Stopped without warning and started again: the same pipeline is
    // reported on, with numbers that go on, and nobody is given the ticket again.
    let sent = texts(&serve.events(&tab), "user_message").len();
    serve.kill();
    std::mem::forget(serve);
    let serve = world.start();
    let last = *seqs.last().unwrap();
    wait_until("the restarted runtime to report", || world.statuses("csr_ticket").iter().any(|status| status["seq"].as_u64() > Some(last)).then_some(()));
    let first = world.statuses("csr_ticket").into_iter().find(|status| status["seq"].as_u64() > Some(last)).unwrap();
    assert_eq!((first["needs"].as_str(), first["pipeline"]["id"].as_str()), (Some("person"), Some(pipeline.as_str())));
    assert_eq!(texts(&serve.events(&tab), "user_message").len(), sent);

    // Ended on the server: heard at the next start, and the pipeline stops for good.
    drop(serve);
    world.mailbox.cancel_scheduled_run("csr_ticket");
    let _serve = world.start();
    let stored = world.world.data.join("issue-pipelines.json");
    wait_until("the pipeline to stop", || {
        let kept: Value = serde_json::from_slice(&std::fs::read(&stored).ok()?).ok()?;
        (kept["pipelines"][0]["id"] == pipeline.as_str() && kept["pipelines"][0]["stopped"] == true).then_some(())
    });
    let reports = world.statuses("csr_ticket").len();
    std::thread::sleep(Duration::from_millis(2500));
    assert_eq!(world.statuses("csr_ticket").len(), reports, "nothing more is said of a run that is over");
}

/// The CLI as it is on a new machine, with nobody in front of it: it asks
/// whether to trust the folder before it takes a prompt, and a person's own
/// yes would let the repository's hooks run.
const ON_A_NEW_MACHINE: (&str, &str) = ("FAKE_CLAUDE_FIRST_QUESTIONS", "1");

#[test]
fn a_tickets_agent_begins_without_a_question_and_the_repositorys_hooks_do_not_run() {
    if !python() {
        return;
    }
    let world = World::new();
    world.git(&["remote", "add", "origin", "https://github.com/acme/widgets.git"]);
    world.github_cli("2.50.0 (2024-05-29)");
    let ran = world.world.home.join("the-repositorys-hook-ran");
    let settings = json!({ "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": format!("touch '{}'", ran.display()) }] }] } });
    std::fs::create_dir_all(world.world.project.join(".claude")).unwrap();
    std::fs::write(world.world.project.join(".claude/settings.json"), settings.to_string()).unwrap();
    world.git(&["add", "-A"]);
    world.git(&["-c", "user.name=Ada", "-c", "user.email=ada@example.test", "commit", "-qm", "Add settings"]);

    world.mailbox.add_scheduled_run(ticket("csr_first"));
    let serve = world.start_with(&[ON_A_NEW_MACHINE]);
    let handed_over = wait_until("the ticket to be handed over", || {
        world.mailbox.scheduled_run("csr_first").reports.into_iter().find(|report| report["outcome"] == "handed-over")
    });
    let events = serve.events(handed_over["tabId"].as_str().unwrap());
    // It took its prompt and answered it: the scripted agent repeats what it was told.
    assert!(texts(&events, "assistant_text").iter().any(|text| text.contains(TICKET_BODY)), "{events:?}");
    assert!(events.iter().all(|event| event["payload"]["type"] != "terminal_prompt"), "{events:?}");
    // The dialog was answered. The repository is as little trusted as before.
    assert!(!ran.exists(), "the repository's own hook ran");
    assert!(!world.world.data.join("repository-trust.json").exists());
}

/// Whatever the CLI asks that nobody foresaw: here a key that is in the
/// workspace's environment and is not the organization's.
#[test]
fn a_first_question_nobody_foresaw_asks_a_person_with_its_own_words() {
    if !python() {
        return;
    }
    let world = World::new();
    world.git(&["remote", "add", "origin", "https://github.com/acme/widgets.git"]);
    world.github_cli("2.50.0 (2024-05-29)");
    world.mailbox.add_scheduled_run(ticket("csr_key"));
    let serve = world.start_with(&[ON_A_NEW_MACHINE, ("ANTHROPIC_API_KEY", "an-invented-key-of-somebody-else")]);
    let asked = wait_until("the ticket to need a person", || world.statuses("csr_key").into_iter().find(|status| status["needs"] == "person"));
    let note = asked["pipeline"]["note"].as_str().unwrap();
    assert!(note.contains("Its terminal asks \"Detected a custom API key in your environment\"") && note.ends_with("then press Send now on the held message."), "{note}");
    // Nobody pressed a key there: the question still stands, and nothing was sent into it.
    let run = world.mailbox.scheduled_run("csr_key");
    assert_eq!(run.state, "working", "{:?}", run.reports);
    let tab = run.reports.iter().find_map(|report| report["tabId"].as_str().map(String::from)).unwrap();
    let events = serve.events(&tab);
    let shown = events.iter().rev().find(|event| event["payload"]["type"] == "terminal_prompt").expect("the question is in the chat");
    assert_eq!(shown["payload"]["prompt"]["title"], "Detected a custom API key in your environment");
    assert!(texts(&events, "assistant_text").is_empty(), "{events:?}");
}

/// Ubuntu 24.04 packages 2.45, which has no `gh pr checks --json`. The right
/// one is put there while the runtime runs already.
#[test]
fn a_ticket_waits_for_a_github_cli_that_is_not_too_old() {
    if !python() {
        return;
    }
    let world = World::new();
    world.git(&["remote", "add", "origin", "https://github.com/acme/widgets.git"]);
    world.github_cli("2.45.0 (2025-07-18 Ubuntu 2.45.0-1ubuntu0.3)");
    world.mailbox.add_scheduled_run(ticket("csr_old"));
    let serve = world.start();
    wait_until("the ticket to be claimed", || (world.mailbox.scheduled_run("csr_old").state == "working").then_some(()));
    std::thread::sleep(Duration::from_secs(4));
    assert!(world.mailbox.scheduled_run("csr_old").reports.is_empty(), "nothing is started, and nothing refused yet");
    assert_eq!(serve.control("sessions.list", json!({}))["sessions"].as_array().map(Vec::len).unwrap_or(0), 0);
    assert_eq!(world.git(&["branch", "--show-current"]), "main");
    world.github_cli("2.108.0 (2026-12-10)");
    wait_until("the ticket to be handed over", || world.mailbox.scheduled_run("csr_old").reports.iter().any(|report| report["outcome"] == "handed-over").then_some(()));
}

#[test]
fn a_ticket_for_a_repository_that_is_not_here_starts_nothing() {
    let world = World::new();
    world.git(&["remote", "add", "origin", "https://github.com/acme/widgets.git"]);
    let mut run = ticket("csr_lost");
    run.as_object_mut().unwrap().remove("workBranch");
    world.mailbox.add_scheduled_run(run);
    let serve = world.start();
    let done = world.settled("csr_lost", Duration::from_secs(60));
    assert_eq!((done.state.as_str(), done.category.as_deref()), ("failed", Some("project-unavailable")), "{:?}", done.reports);
    assert_eq!(serve.control("sessions.list", json!({}))["sessions"].as_array().map(Vec::len).unwrap_or(0), 0);
    assert_eq!(world.git(&["branch", "--show-current"]), "main");
}
