use super::*;
use crate::store::projects::Project;
use serde_json::json;
use std::sync::Arc;

fn session(patch: serde_json::Value) -> SessionEntry {
    let mut value = json!({
        "id": "s", "projectPath": "/repo", "cwd": "/repo/.raccoon/worktrees/fix", "branch": "raccoon/fix", "title": "Fix",
        "created": "2026-12-25T00:00:00Z", "modified": "2026-12-25T00:00:00Z", "tabs": [],
    });
    value.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
    serde_json::from_value(value).unwrap()
}

/// A project with a GitHub remote on disk, as the forge is read from there.
fn project(settings: serde_json::Value) -> (tempfile::TempDir, Project) {
    let dir = tempfile::tempdir().unwrap();
    for args in [vec!["init", "-q"], vec!["remote", "add", "origin", "https://github.com/acme/app.git"]] {
        assert!(std::process::Command::new("git").args(args).current_dir(dir.path()).status().unwrap().success());
    }
    let project = serde_json::from_value(json!({ "path": dir.path(), "name": "App", "kind": "git", "issuePipeline": settings })).unwrap();
    (dir, project)
}

fn settings(patch: serde_json::Value) -> IssuePipelineSettings { serde_json::from_value(patch).unwrap() }

#[test]
fn a_session_nobody_set_up_has_all_of_it_and_a_project_or_a_person_can_say_otherwise() {
    let start = |choice, of: serde_json::Value| { let l = launch_with(choice, &settings(of), true); (l.on, l.resolve_conflicts, l.auto_merge, l.trial) };
    let none = Choice::default();
    assert_eq!(start(none, json!({})), (true, true, true, false));
    assert_eq!(start(none, json!({ "autoMerge": false, "resolveConflicts": false })), (false, false, false, false));
    // The person's word here goes before the project's, but not before "a person merges" or Trial.
    let mine = Choice { on: Some(true), auto_merge: Some(true), resolve_conflicts: None };
    assert_eq!(start(mine, json!({ "autoMerge": false, "resolveConflicts": false })), (true, false, true, false));
    assert_eq!(start(mine, json!({ "requirePerson": true })), (true, true, false, false));
    assert_eq!(start(mine, json!({ "trial": true, "autoMerge": false })), (true, true, false, true));
    assert_eq!(start(Choice { on: Some(false), ..none }, json!({})), (false, true, true, false));
    // In the project's own folder, which other work shares, only a person turns it on.
    let shared = |choice| { let l = launch(&session(json!({ "cwd": "/repo", "autoPr": serde_json::to_value::<Choice>(choice).unwrap() })), &settings(json!({}))); (l.on, l.auto_merge) };
    assert_eq!((shared(none), shared(Choice { on: Some(true), ..none })), ((false, true), (true, true)));
}

#[test]
fn work_that_goes_to_someone_else_has_no_run() {
    let rig = rig(json!({}));
    let why = || view("s").unwrap().unavailable;
    assert_eq!(why(), None);
    // A session a bot started, which is not its chat.
    let mut entry = index::get("s").unwrap();
    entry.unknown.insert(crate::bots::chat::STARTED_KEY.into(), json!({ "id": "b1" }));
    index::save(&[entry.clone()]).unwrap();
    assert!(why().unwrap().contains("bot"));
    assert_eq!(prompt(&rig.manager, "s", "t", "Fix the date".into()), "Fix the date");
    entry.unknown.remove(crate::bots::chat::STARTED_KEY);
    index::save(&[entry]).unwrap();
    // A worker its lead waits for a report from. The window asks the runtime, which says the same.
    crate::worker_report::expect("s", "t").unwrap();
    assert!(why().unwrap().contains("reports to the one that started it"));
    let started = rig.manager.pipeline("standBy", json!({ "sessionId": "s", "tabId": "t" }));
    assert!(started.unwrap_err().to_string().contains("reports to the one"));
    assert!(run_of("s").is_none());
}

#[test]
fn a_run_that_could_not_start_says_why_and_is_tried_again_after_a_change() {
    let rig = rig(json!({}));
    let folder = index::get("s").unwrap().cwd;
    let git = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(&folder).output().unwrap().status.success());
    // The branch is the base branch, under a name nobody can tell it by.
    git(&["update-ref", "refs/remotes/origin/raccoon/fix", "HEAD"]);
    git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/raccoon/fix"]);
    assert_eq!(prompt(&rig.manager, "s", "t", "Fix the date".into()), "Fix the date");
    let note = view("s").unwrap().note.unwrap();
    assert!(note.starts_with("It could not start: ") && note.contains("no branch to open a pull request from"), "{note}");
    git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    assert_eq!(prompt(&rig.manager, "s", "t", "Fix the date".into()), "Fix the date", "not with every message");
    // Changed in the window, which writes the session and does not come by here.
    let patch = crate::session_ops::SessionPatch { auto_pr: Some(Choice { auto_merge: Some(false), ..Default::default() }), ..Default::default() };
    crate::session_ops::update_session_meta("s", &patch).unwrap();
    assert_eq!(view("s").unwrap().note, None);
    assert!(prompt(&rig.manager, "s", "t", "Fix the date".into()).contains("TerminalX carries"));
}

#[test]
fn a_change_keeps_what_it_does_not_name_and_an_untouched_session_is_stored_as_before() {
    let choice = Choice::default().with(Choice { auto_merge: Some(false), ..Default::default() }).with(Choice { on: Some(true), ..Default::default() });
    assert_eq!(choice, Choice { on: Some(true), auto_merge: Some(false), resolve_conflicts: None });
    let untouched = serde_json::to_value(session(json!({}))).unwrap();
    assert!(untouched.get("autoPr").is_none());
    let chosen = session(json!({ "autoPr": { "on": false } }));
    assert_eq!(serde_json::to_value(&chosen).unwrap()["autoPr"], json!({ "on": false }));
}

#[test]
fn it_says_where_it_cannot_be_used_and_why() {
    let (_dir, app) = project(json!({}));
    let why = |patch| refuses(&session(patch), Some(&app), &settings(json!({})));
    assert_eq!(why(json!({})), None);
    for (patch, says) in [
        (json!({ "kind": "quick" }), "no Git branch"),
        (json!({ "worktreeRemoved": true }), "was removed"),
        (json!({ "issue": { "provider": "jira", "id": "1", "identifier": "A-1", "title": "t", "url": "https://x" } }), "Jira"),
        (json!({ "cwd": "/repo", "branch": "main" }), "working on main itself"),
    ] {
        assert!(why(patch.clone()).is_some_and(|reason| reason.contains(says)), "{patch}");
    }
    assert!(refuses(&session(json!({})), Some(&app), &settings(json!({ "enabled": false }))).unwrap().contains("off for this project"));
    assert!(refuses(&session(json!({})), None, &settings(json!({}))).unwrap().contains("no Git branch"));
    let bare = tempfile::tempdir().unwrap();
    let local: Project = serde_json::from_value(json!({ "path": bare.path(), "name": "Local", "kind": "git" })).unwrap();
    assert!(refuses(&session(json!({})), Some(&local), &settings(json!({}))).unwrap().contains("no GitHub remote"));
}

#[test]
fn a_phone_sees_the_run_where_there_is_one_and_what_would_start_where_there_is_none() {
    let (_dir, app) = project(json!({ "requirePerson": true }));
    let shown = view_of(&session(json!({})), Some(&app), None);
    assert_eq!((shown.on, shown.auto_merge, shown.running), (true, false, false));
    assert_eq!(shown.merge_locked, Some("This project has a person merge"));
    assert_eq!(view_for_new(&app, true).unavailable, None);
    assert!(view_for_new(&app, false).unavailable.unwrap().contains("new worktree"));
}

/// A manager over a home of its own, with one session on a branch of a project that has a GitHub remote.
struct Rig { manager: SessionManager, _repo: tempfile::TempDir, _home: crate::store::TempHome }

impl Drop for Rig {
    fn drop(&mut self) { self.manager.closing(); }
}

fn rig(settings: serde_json::Value) -> Rig {
    let home = crate::store::temp_home();
    // Kept for the process, by session: every test here has the same one.
    try_again("s");
    let repo = tempfile::tempdir().unwrap();
    let root = crate::paths::canonicalize(repo.path()).unwrap();
    let git = |args: &[&str]| assert!(std::process::Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@example.invalid"]).args(args).current_dir(&root).output().unwrap().status.success(), "{args:?}");
    git(&["init", "-q", "-b", "main"]);
    git(&["commit", "-q", "--allow-empty", "-m", "First"]);
    git(&["remote", "add", "origin", "https://github.com/acme/app.git"]);
    git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    let own = root.join(".raccoon/worktrees/fix");
    git(&["worktree", "add", "-q", "-b", "raccoon/fix", own.to_str().unwrap()]);
    let path = root.to_str().unwrap();
    std::fs::write(crate::store::root().unwrap().join("projects.json"), json!({ "version": 1, "projects": [{ "path": path, "name": "App", "kind": "git", "issuePipeline": settings }] }).to_string()).unwrap();
    let entry = session(json!({ "projectPath": path, "cwd": own, "activeTab": "t",
        "tabs": [{ "id": "t", "harness": "claude", "model": "opus", "created": "2026-12-25T00:00:00Z", "status": "idle" }] }));
    index::save(&[entry]).unwrap();
    let manager = SessionManager::new(
        Arc::new(crate::sink::BroadcastSink::new(1024)),
        Arc::new(crate::sink::NoObserver),
        Arc::new(crate::harness::host::Host::new()),
        Arc::new(crate::pty::Terminals::new()),
        Arc::new(Default::default()),
        Arc::new(Default::default()),
        crate::hooks::prepare_control().unwrap(),
    );
    Rig { manager, _repo: repo, _home: home }
}

#[test]
fn a_phones_message_starts_the_run_and_only_the_agent_is_told() {
    let rig = rig(json!({}));
    let sent = prompt(&rig.manager, "s", "t", "Fix the date".into());
    assert!(sent.starts_with("Fix the date\n\n---\n\nTerminalX carries this work on from here."), "{sent}");
    let run = run_of("s").expect("a run");
    assert!(run.standby && run.auto_merge && run.resolve_conflicts);
    assert!(!crate::issue_pipeline::engine::waits_on_pull_request(&run));
    assert!(sent.contains("may only be asking something"));
    // The next message finds it there.
    assert_eq!(prompt(&rig.manager, "s", "t", "And the time".into()), "And the time");
    // A reply without the block the instructions ask for: they did not arrive, and go with the next message.
    let mut due = run_of("s").unwrap();
    due.told.clear();
    store::commit(&mut due).unwrap();
    assert!(prompt(&rig.manager, "s", "t", "And the zone".into()).starts_with("And the zone\n\n---\n\nTerminalX carries"));
    assert_eq!(prompt(&rig.manager, "s", "t", "And the year".into()), "And the year");
    let shown = view("s").unwrap();
    assert_eq!((shown.running, shown.on, shown.unavailable), (true, true, None));
}

#[test]
fn a_session_an_automation_made_starts_no_run_by_itself_and_a_person_can_start_one_there() {
    for of in [json!({}), json!({ "requirePerson": true }), json!({ "trial": true })] {
        let on = |choice: serde_json::Value| launch(&session(json!({ "automation": { "id": "a", "name": "Nightly", "runId": "r", "runNumber": 1 }, "autoPr": choice })), &settings(of.clone())).on;
        assert_eq!((on(json!({})), on(json!({ "on": true }))), (false, true), "{of}");
    }
    let rig = rig(json!({}));
    index::update(|sessions| {
        sessions[0].automation = Some(index::AutomationRef { id: "a".into(), name: "Nightly".into(), run_id: "r".into(), run_number: 1 });
        Ok(())
    }).unwrap();
    let shown = view("s").unwrap();
    assert_eq!((shown.on, shown.running, shown.unavailable, shown.note.as_deref()), (false, false, None, Some(AUTOMATION_SAYS)));
    assert_eq!(prompt(&rig.manager, "s", "t", "Why did you change this?".into()), "Why did you change this?");
    // One of its switches says how, not whether.
    choose(&rig.manager, "s", Choice { auto_merge: Some(false), ..Default::default() }).unwrap();
    assert_eq!(prompt(&rig.manager, "s", "t", "And this?".into()), "And this?");
    assert!(run_of("s").is_none());
    // A copy is the automation's work too, on purpose: it goes on from there, on the same branch.
    let (copy, _) = crate::session_fork::fork_session_contents("s", "t", None).unwrap();
    assert!(copy.automation.is_some() && !view(&copy.id).unwrap().on);
    let chosen = choose(&rig.manager, "s", Choice { on: Some(true), ..Default::default() }).unwrap();
    assert_eq!((chosen.on, chosen.note), (true, None));
    assert!(prompt(&rig.manager, "s", "t", "Finish it".into()).contains("TerminalX carries"));
    assert!(run_of("s").is_some_and(|run| !run.auto_merge));
}

#[test]
fn one_switch_is_the_macs_and_the_phones() {
    let rig = rig(json!({}));
    let off = choose(&rig.manager, "s", Choice { on: Some(false), ..Default::default() }).unwrap();
    assert!(!off.on && !off.running);
    assert_eq!(index::get("s").unwrap().auto_pr, Choice { on: Some(false), ..Default::default() }, "kept with the session, where the window reads it");
    assert_eq!(prompt(&rig.manager, "s", "t", "Fix the date".into()), "Fix the date");
    assert!(run_of("s").is_none());
    choose(&rig.manager, "s", Choice { on: Some(true), auto_merge: Some(false), ..Default::default() }).unwrap();
    assert_eq!(prompt(&rig.manager, "s", "t", "/compact".into()), "/compact");
    assert!(prompt(&rig.manager, "s", "t", "Fix the date".into()).contains("TerminalX carries"));
    assert!(!run_of("s").unwrap().auto_merge);
    // On the run now: the same switches change it.
    let merging = choose(&rig.manager, "s", Choice { auto_merge: Some(true), ..Default::default() }).unwrap();
    assert!(merging.running && merging.auto_merge && run_of("s").unwrap().auto_merge);
    assert!(!choose(&rig.manager, "s", Choice { on: Some(false), ..Default::default() }).unwrap().on);
    assert!(run_of("s").unwrap().stopped);
}

#[test]
fn what_a_run_nobody_asked_for_starts_with_is_what_the_session_has_kept() {
    let rig = rig(json!({}));
    let stand_by = || rig.manager.pipeline("standBy", json!({ "sessionId": "s", "tabId": "t", "autoMerge": true })).unwrap();
    let patch = |choice| crate::session_ops::update_session_meta("s", &crate::session_ops::SessionPatch { auto_pr: Some(choice), ..Default::default() }).unwrap();
    patch(Choice { auto_merge: Some(false), ..Default::default() });
    let first = stand_by();
    // Whoever asks has no say in it.
    assert_eq!((&first["pipeline"]["autoMerge"], &first["pipeline"]["standby"]), (&json!(false), &json!(true)));
    assert!(first["authorBrief"].as_str().unwrap().contains("TerminalX carries"));
    assert!(stand_by()["authorBrief"].is_null(), "the tab has it");
}

#[test]
fn a_switch_turned_on_a_run_is_the_sessions_choice_wherever_it_was_turned() {
    let rig = rig(json!({}));
    prompt(&rig.manager, "s", "t", "Fix the date".into());
    let id = run_of("s").unwrap().id;
    let kept = || index::get("s").unwrap().auto_pr;
    rig.manager.pipeline("autoMerge", json!({ "id": id, "value": false })).unwrap();
    rig.manager.pipeline("act", json!({ "id": id, "action": "stop" })).unwrap();
    assert_eq!(kept(), Choice { on: Some(false), auto_merge: Some(false), resolve_conflicts: None });
    rig.manager.pipeline("act", json!({ "id": id, "action": "resume" })).unwrap();
    rig.manager.pipeline("resolveConflicts", json!({ "id": id, "value": false })).unwrap();
    assert_eq!(kept(), Choice { on: Some(true), auto_merge: Some(false), resolve_conflicts: Some(false) });
}

#[test]
fn only_changes_made_since_the_run_started_are_new_work() {
    use crate::issue_pipeline::{engine::Host as _, host::LocalHost};
    let rig = rig(json!({}));
    let folder = std::path::PathBuf::from(index::get("s").unwrap().cwd);
    let host = LocalHost::new(rig.manager.sink().clone(), rig.manager.clone());
    // Commits from before are dated so; what is written again later is dated later.
    let later = "2026-12-25T10:00:00Z";
    let git_at = |when: &str, args: &[&str]| {
        let out = std::process::Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@example.invalid"]).args(args).env("GIT_COMMITTER_DATE", when).env("GIT_AUTHOR_DATE", if args[0] == "rebase" { later } else { when }).current_dir(&folder).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    let before = "2026-12-25T08:00:00Z";
    let commit = |when: &str, file: &str| { std::fs::write(folder.join(file), file).unwrap(); git_at(when, &["add", file]); git_at(when, &["commit", "-q", "-m", file]); };
    commit(before, "half-done");
    let from = git_at(before, &["rev-parse", "HEAD"]);
    let new = || host.new_work(&folder, &from, &host.workspace(&folder).unwrap(), "2026-12-25T09:00:00Z").unwrap();
    // The base moves on, and the branch is rebased on it: the same change, written again.
    git_at(before, &["checkout", "-q", "--detach", "origin/main"]);
    commit(later, "theirs");
    git_at(later, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git_at(later, &["checkout", "-q", "raccoon/fix"]);
    git_at(later, &["rebase", "-q", "origin/main"]);
    assert_ne!(git_at(later, &["rev-parse", "HEAD"]), from);
    assert!(!new(), "a rebase");
    // A colleague's commit from before, pulled in only now.
    commit(before, "pulled");
    assert!(!new(), "a pull");
    git_at(later, &["merge", "-q", "--no-ff", "-m", "Merge", "origin/main"]);
    assert!(!new(), "a merge of the base");
    // A rebase that a person or an agent had to help along keeps when the work was first made.
    git_at(later, &["commit", "-q", "--amend", "--allow-empty", "-m", "Pulled, reworded"]);
    // A colleague's, made since, and brought in by a pull.
    git_at(later, &["-c", "user.email=colleague@example.invalid", "commit", "-q", "--allow-empty", "-m", "Theirs"]);
    git_at(later, &["update-ref", "refs/remotes/origin/raccoon/fix", "HEAD"]);
    git_at(later, &["config", "user.email", "t@example.invalid"]);
    assert!(!new(), "a colleague's commit");
    commit(later, "finished");
    assert!(new(), "a commit of its own");
    // Pushed, though the agent is told not to: still its own.
    git_at(later, &["update-ref", "refs/remotes/origin/raccoon/fix", "HEAD"]);
    assert!(new(), "a commit of its own, pushed");
}

#[test]
fn a_copy_of_a_session_keeps_what_is_off_on_its_run() {
    let rig = rig(json!({}));
    let source = || index::get("s").unwrap();
    assert_eq!(choice_of(&source()), Choice::default());
    // Started by name without merging, as the Issues page and an automation can: only the run knows.
    rig.manager.pipeline("start", json!({ "sessionId": "s", "tabId": "t", "autoMerge": false, "resolveConflicts": true })).unwrap();
    assert_eq!(source().auto_pr, Choice::default());
    assert_eq!(choice_of(&source()), Choice { auto_merge: Some(false), ..Default::default() });
}

#[test]
fn a_company_s_own_github_is_not_refused_for_its_name() {
    let (dir, app) = project(json!({}));
    let remote = |url: &str| { assert!(std::process::Command::new("git").args(["remote", "set-url", "origin", url]).current_dir(dir.path()).status().unwrap().success()); project_refuses(Some(&app), &settings(json!({}))) };
    assert_eq!(remote("https://git.example.com/acme/app.git"), None);
    assert_eq!(remote("git@work-gh:acme/app.git"), None);
    assert!(remote("https://gitlab.com/acme/app.git").is_some() && remote("https://bitbucket.org/acme/app.git").is_some());
}

#[test]
fn a_reviewers_session_never_gets_a_run_of_its_own() {
    let rig = rig(json!({}));
    let mut author = index::get("s").unwrap();
    author.id = "author".into();
    index::save(&[index::get("s").unwrap(), author]).unwrap();
    rig.manager.pipeline("start", json!({ "sessionId": "author", "tabId": "t", "autoMerge": true })).unwrap();
    let mut run = run_of("author").unwrap();
    run.reviewer = Some(crate::issue_pipeline::SessionRef { session_id: "s".into(), tab_id: "t".into() });
    store::commit(&mut run).unwrap();
    // A window that has not heard of the run yet asks all the same.
    let asked = rig.manager.pipeline("standBy", json!({ "sessionId": "s", "tabId": "t" })).unwrap();
    assert!(asked["pipeline"]["id"] == json!(run.id) && asked["authorBrief"].is_null());
    assert_eq!(prompt(&rig.manager, "s", "t", "Why is this wrong?".into()), "Why is this wrong?");
    // Its run off the record, it is a reviewer still.
    run.reviewer = None;
    store::commit(&mut run).unwrap();
    assert!(view("s").unwrap().unavailable.unwrap().contains("reviews another one's work"));
    assert_eq!(store::list().unwrap().len(), 1);
}

#[test]
fn on_another_repositorys_code_only_a_persons_own_switch_starts_a_run() {
    let rig = rig(json!({}));
    let mut entry = index::get("s").unwrap();
    crate::outside_code::mark(&mut entry, "sam/app", true);
    index::save(&[entry]).unwrap();
    let before = view("s").unwrap();
    assert_eq!((before.on, before.note.as_deref()), (false, Some(crate::outside_code::AUTOPILOT_WAITS)));
    assert_eq!(prompt(&rig.manager, "s", "t", "Fix the date".into()), "Fix the date");
    // Not by default, not with a launch's switches, not by an agent.
    for (method, more) in [("standBy", json!({})), ("start", json!({ "autoMerge": true })), ("continue", json!({ "options": { "autoMerge": true, "resolveConflicts": true } })), ("startAgent", json!({ "caller": { "session": "s", "tab": "t" } }))] {
        let mut params = json!({ "sessionId": "s", "tabId": "t" });
        params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let refused = rig.manager.pipeline(method, params).unwrap_err().to_string();
        assert!(refused.contains("off for this session") || refused == crate::outside_code::AUTOPILOT_WAITS, "{method}: {refused}");
        assert!(run_of("s").is_none(), "{method}");
    }
    // Switched off by hand it stays off, too.
    choose(&rig.manager, "s", Choice { on: Some(false), ..Default::default() }).unwrap();
    assert!(rig.manager.pipeline("start", json!({ "sessionId": "s", "tabId": "t" })).is_err());

    choose(&rig.manager, "s", Choice { on: Some(true), ..Default::default() }).unwrap();
    assert!(prompt(&rig.manager, "s", "t", "Fix the date".into()).len() > "Fix the date".len());
    assert!(run_of("s").is_some());
}

#[test]
fn a_session_from_before_the_mark_waits_by_what_its_branch_says() {
    let rig = rig(json!({}));
    let session = index::get("s").unwrap();
    assert!(crate::outside_code::from(&session).is_none());
    for (key, value) in [("remote", "https://github.com/sam/app.git"), ("merge", "refs/heads/fix")] {
        crate::git::run(std::path::Path::new(&session.cwd), &["config", &format!("branch.{}.{key}", session.branch.as_deref().unwrap()), value]).unwrap();
    }
    let refused = rig.manager.pipeline("standBy", json!({ "sessionId": "s", "tabId": "t" })).unwrap_err().to_string();
    assert_eq!(refused, crate::outside_code::AUTOPILOT_WAITS);
    assert!(run_of("s").is_none());
    let marked = index::get("s").unwrap();
    assert_eq!((crate::outside_code::from(&marked), crate::outside_code::held(&marked)), (Some("sam/app"), false));
    choose(&rig.manager, "s", Choice { on: Some(true), ..Default::default() }).unwrap();
    assert!(rig.manager.pipeline("standBy", json!({ "sessionId": "s", "tabId": "t" })).is_ok());
}

/// The folder of session `s` goes to another repository's branch.
fn goes_to_another_repositorys_branch() {
    let cwd = std::path::PathBuf::from(index::get("s").unwrap().cwd);
    let git = |args: &[&str]| crate::git::run(&cwd, args).unwrap();
    git(&["checkout", "-q", "-b", "theirs"]);
    git(&["-c", "user.name=Sam", "-c", "user.email=sam@example.com", "commit", "-q", "--allow-empty", "-m", "Theirs"]);
    git(&["config", "branch.theirs.remote", "https://github.com/sam/app.git"]);
    git(&["config", "branch.theirs.merge", "refs/heads/fix"]);
}

#[test]
fn a_persons_switch_counts_for_the_code_it_was_given_on() {
    // A run that a message began, one a person started, and one they had switched on for their own code.
    for (begin, switched_on) in [("standBy", false), ("start", false), ("start", true)] {
        let rig = rig(json!({}));
        if switched_on { choose(&rig.manager, "s", Choice { on: Some(true), ..Default::default() }).unwrap(); }
        rig.manager.pipeline(begin, json!({ "sessionId": "s", "tabId": "t" })).unwrap();
        let run = run_of("s").unwrap();
        let waits = || crate::outside_code::a_run_waits(&index::get("s").unwrap()).unwrap().is_some();
        assert!(!run.stopped && !waits());
        goes_to_another_repositorys_branch();
        assert!(waits(), "{begin} {switched_on}");
        // As the engine stops it (`engine_tests` has that, on a host that pushes nowhere).
        store::set_switches(&run.id, |run| run.stopped = true).unwrap();

        // Not by an agent, whatever it asks for.
        let _ = rig.manager.pipeline("startAgent", json!({ "sessionId": "s", "tabId": "t", "caller": { "session": "s", "tab": "t" } }));
        let _ = rig.manager.pipeline("standBy", json!({ "sessionId": "s", "tabId": "t" }));
        assert!(run_of("s").unwrap().stopped && waits(), "{begin} {switched_on}");

        // Resuming it is the person's switch, for this code and not for a third one's.
        rig.manager.pipeline("act", json!({ "id": run.id, "action": "resume" })).unwrap();
        assert!(!run_of("s").unwrap().stopped && index::get("s").unwrap().auto_pr.on == Some(true) && !waits(), "{begin} {switched_on}");
        let cwd = std::path::PathBuf::from(index::get("s").unwrap().cwd);
        assert!(crate::outside_code::unseen(&cwd).unwrap().is_some(), "that says nothing about their settings and hooks");
        // The same code under another name, and work begun from it.
        crate::git::run(&cwd, &["branch", "-m", "theirs", "their-fix"]).unwrap();
        assert!(!waits(), "{begin} {switched_on}");
        crate::git::run(&cwd, &["checkout", "-q", "-b", "on-top-of-it"]).unwrap();
        assert!(!waits(), "{begin} {switched_on}");
        crate::git::run(&cwd, &["checkout", "-q", "raccoon/fix"]).unwrap();
        assert!(!waits(), "{begin} {switched_on}: back on its own branch");
        crate::git::run(&cwd, &["checkout", "-q", "their-fix"]).unwrap();
        crate::git::run(std::path::Path::new(&index::get("s").unwrap().cwd), &["config", "branch.their-fix.remote", "https://github.com/kim/app.git"]).unwrap();
        assert!(waits(), "{begin} {switched_on}");
    }
}

/// The person reads one sentence, wherever they look: why, and what to press.
#[test]
fn a_run_that_stopped_or_does_not_start_there_says_why_and_what_to_press() {
    assert_eq!(crate::outside_code::why_a_run_stopped("sam/app"), "Autopilot stopped because this folder is on code from sam/app; press Resume, or turn on Auto PR, to let it work on that code.");
    let rig = rig(json!({}));
    let refused = || rig.manager.pipeline("start", json!({ "sessionId": "s", "tabId": "t" })).unwrap_err().to_string();
    choose(&rig.manager, "s", Choice { on: Some(true), ..Default::default() }).unwrap();
    goes_to_another_repositorys_branch();
    assert!(refused().contains("Turn it off and on again"), "it is on, so it cannot say to turn it on");
    choose(&rig.manager, "s", Choice { on: Some(false), ..Default::default() }).unwrap();
    choose(&rig.manager, "s", Choice { on: Some(true), ..Default::default() }).unwrap();
    rig.manager.pipeline("start", json!({ "sessionId": "s", "tabId": "t" })).unwrap();
}
