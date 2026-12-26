use super::*;
use crate::git;
use serde_json::json;
use std::os::unix::fs::PermissionsExt;

fn write(root: &Path, name: &str, text: &str) {
    let path = root.join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn hook(root: &Path, name: &str, text: &str) {
    write(root, name, text);
    std::fs::set_permissions(root.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// A project which keeps its Git hooks in a folder of its own, and a branch
/// `theirs` on which somebody else changed them. Each hook leaves a line in
/// `ran`, beside the project.
struct Fixture { _home: crate::store::TempHome, dir: tempfile::TempDir }
impl Fixture {
    fn new() -> Self {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let f = Self { _home, dir };
        let project = f.project();
        std::fs::create_dir(&project).unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["config", "user.email", "t@example.com"], &["config", "user.name", "T"]] { git::run(&project, args).unwrap(); }
        f.hooks("ours");
        write(&project, ".gitignore", ".env\n");
        for args in [&["add", "."][..], &["commit", "-qm", "ours"], &["checkout", "-qb", "theirs"]] { git::run(&project, args).unwrap(); }
        f.hooks("theirs");
        for args in [&["commit", "-qam", "theirs"][..], &["checkout", "-q", "main"], &["config", "core.hooksPath", "hooks"]] { git::run(&project, args).unwrap(); }
        write(&project, ".env", "SECRET=1");
        f.reset();
        f
    }
    fn project(&self) -> std::path::PathBuf { crate::paths::canonicalize(self.dir.path()).unwrap().join("project") }
    fn hooks(&self, whose: &str) {
        for name in ["post-checkout", "pre-commit"] {
            hook(&self.project(), &format!("hooks/{name}"), &format!("#!/bin/sh\necho {whose} {name} >> '{}'\n", self.dir.path().join("ran").display()));
        }
    }
    fn ran(&self) -> String { std::fs::read_to_string(self.dir.path().join("ran")).unwrap_or_default() }
    fn reset(&self) { let _ = std::fs::remove_file(self.dir.path().join("ran")); }
    /// As `gh pr checkout` does it, with a plain Git in its place.
    fn pull_request(&self, name: &str, outside: Option<&str>) -> git::CreatedWorktree {
        git::checkout_pr_worktree_from(&self.project(), name, 12, outside, |cwd, _, branch| git::run(cwd, &["checkout", "-q", "-b", branch, "theirs"]).map(|_| ())).unwrap()
    }
    fn commit(&self, worktree: &str) {
        write(Path::new(worktree), "change", &uuid::Uuid::now_v7().to_string());
        for args in [&["add", "change"][..], &["commit", "-qm", "change"]] { git::run(Path::new(worktree), args).unwrap(); }
    }
}

#[test]
fn no_hook_of_another_repositorys_code_runs_until_they_are_turned_on() {
    let f = Fixture::new();
    let wt = f.pull_request("pr-12", Some("sam/app"));
    f.commit(&wt.path);
    assert_eq!(f.ran(), "", "neither at the checkout nor at a commit");
    assert!(git::setup_waits(Path::new(&wt.path)));
    assert!(wt.worktree_base.as_ref().unwrap().file_copy.is_none(), "no private files are copied");
    assert!(!Path::new(&wt.path).join(".env").exists());

    // A tool that installs hooks for the repository does not bring them back here.
    git::run(Path::new(&wt.path), &["config", "core.hooksPath", "hooks"]).unwrap();
    f.commit(&wt.path);
    assert_eq!(f.ran(), "");

    // Everywhere else in the repository they run as before.
    f.commit(f.project().to_str().unwrap());
    assert_eq!(f.ran(), "ours pre-commit\n");
    f.reset();

    git::hooks_on(Path::new(&wt.path)).unwrap();
    f.commit(&wt.path);
    assert_eq!(f.ran(), "theirs pre-commit\n");
}

#[test]
fn a_pull_request_of_the_project_itself_starts_as_before() {
    let f = Fixture::new();
    let wt = f.pull_request("pr-13", None);
    assert!(f.ran().contains("theirs post-checkout"), "{}", f.ran());
    assert!(!git::setup_waits(Path::new(&wt.path)));
    assert_eq!(of_branch(&f.project(), &wt.branch).unwrap(), None);
}

#[test]
fn work_started_later_from_such_a_branch_is_held_too() {
    let f = Fixture::new();
    let project = f.project();
    let first = f.pull_request("pr-12", Some("sam/app"));
    let from = of_branch(&project, &first.branch).unwrap();
    assert_eq!(from.as_deref(), Some("sam/app"));

    let second = git::create_worktree_from(&project, "second", Some(&first.branch), from.as_deref()).unwrap();
    let (copy, _) = git::create_fork_worktree_from(&project, "copy", Some(&second.branch), of_branch(&project, &second.branch).unwrap().as_deref()).unwrap();
    for made in [&second, &copy] {
        assert_eq!(of_branch(&project, &made.branch).unwrap().as_deref(), Some("sam/app"));
        f.commit(&made.path);
    }
    assert_eq!(f.ran(), "");

    // The branch itself, opened again after its first workspace is gone.
    git::run(&project, &["worktree", "remove", "--force", &first.path]).unwrap();
    let again = git::checkout_worktree_from(&project, "again", &first.branch, Some("sam/app")).unwrap();
    f.commit(&again.path);
    assert_eq!(f.ran(), "");
}

#[test]
fn a_branch_says_whose_code_it_is_as_gh_left_it() {
    let f = Fixture::new();
    let project = f.project();
    git::run(&project, &["remote", "add", "origin", "https://github.com/acme/app.git"]).unwrap();
    let said = |remote: &str, merge: &str| {
        git::run(&project, &["config", "branch.theirs.remote", remote]).unwrap();
        git::run(&project, &["config", "branch.theirs.merge", merge]).unwrap();
        of_branch(&project, "theirs").unwrap()
    };
    assert_eq!(said("https://github.com/sam/app.git", "refs/heads/fix").as_deref(), Some("sam/app"));
    assert_eq!(said("git@github.com:sam/app.git", "refs/heads/fix").as_deref(), Some("sam/app"));
    assert_eq!(said("origin", "refs/pull/12/head").as_deref(), Some(SOMEBODY_ELSE));
    // The project's own, by its name or its address, and a branch of this repository.
    assert_eq!(said("origin", "refs/heads/fix"), None);
    assert_eq!(said("git@github.com:Acme/app.git", "refs/heads/fix"), None);
    assert_eq!(said(".", "refs/heads/main"), None);
    assert_eq!(of_branch(&project, "main").unwrap(), None);
    assert_eq!(of_branch(&project, "no-such-branch").unwrap(), None);
    // A repository that fetches everybody's pull requests to a place of its own.
    git::run(&project, &["config", "--add", "remote.origin.fetch", "+refs/pull/*/head:refs/remotes/origin/pr/*"]).unwrap();
    assert_eq!(of_branch(&project, "origin/pr/12").unwrap().as_deref(), Some(SOMEBODY_ELSE));
    assert_eq!(of_branch(&project, "origin/fix").unwrap(), None);
}

#[test]
fn the_main_checkouts_own_settings_stay_its_own() {
    let f = Fixture::new();
    let project = f.project();
    git::run(&project, &["config", "core.worktree", project.to_str().unwrap()]).unwrap();
    let wt = f.pull_request("pr-12", Some("sam/app"));
    let root = |cwd: &Path| crate::paths::canonicalize(git::run(cwd, &["rev-parse", "--show-toplevel"]).unwrap().trim()).unwrap();
    assert_eq!(root(&project), project);
    assert_eq!(root(Path::new(&wt.path)), crate::paths::canonicalize(&wt.path).unwrap());
}

#[test]
fn an_agent_on_such_code_asks_first() {
    let tab = |mode: &str, transport: &str| {
        let mut tab: TabEntry = serde_json::from_value(json!({"id": "t", "harness": "codex", "transport": transport, "model": "", "permissionMode": mode, "created": ""})).unwrap();
        ask_first(&mut tab);
        (tab.permission_mode, tab.transport)
    };
    let stdio = serde_json::to_value(index::AgentTransport::ExperimentalCodexStdio).unwrap();
    let stdio = stdio.as_str().unwrap();
    for mode in ["bypassPermissions", "auto", "acceptEdits"] { assert_eq!(tab(mode, stdio), ("manual".into(), index::AgentTransport::Pty), "{mode}"); }
    assert_eq!(tab("plan", stdio), ("plan".into(), index::AgentTransport::ExperimentalCodexStdio));
    assert_eq!(tab("manual", "pty").0, "manual");
}

/// A session as a window or a phone that knows nothing of this asks for it: in a mode that asks nothing.
fn started(f: &Fixture, how: serde_json::Value) -> SessionEntry {
    let mut request = json!({ "projectPath": f.project(), "useWorktree": true, "tab": { "harness": "claude", "model": "", "effort": null, "permissionMode": "bypassPermissions" } });
    request.as_object_mut().unwrap().extend(how.as_object().unwrap().clone());
    crate::session_ops::create_session_entry(serde_json::from_value(request).unwrap()).unwrap()
}

#[test]
fn every_session_on_the_branch_waits_and_asks_first_and_a_copy_does_too() {
    let f = Fixture::new();
    crate::store::projects::add(f.project().to_str().unwrap()).unwrap();
    let branch = f.pull_request("pr-12", Some("sam/app")).branch;
    let setup = |entry: &SessionEntry| crate::store::read_json::<serde_json::Value>(&crate::store::sessions_dir().unwrap().join(&entry.id).join("workspace-setup.json")).unwrap();
    let waits = |entry: &SessionEntry| {
        assert_eq!((from(entry), held(entry)), (Some("sam/app"), true), "{}", entry.title);
        assert!(git::setup_waits(Path::new(&entry.cwd)));
        assert!(entry.worktree_base.as_ref().is_none_or(|base| base.file_copy.is_none()));
        assert_eq!(setup(entry).unwrap()["status"], "stopped");
    };
    let mut made = started(&f, json!({ "baseRef": branch }));
    waits(&made);
    assert_eq!(made.tabs[0].permission_mode, "manual");

    // Autopilot, turned on in that session, is not on in its copy.
    index::update_session(&made.id, |session| { session.auto_pr.on = Some(true); Ok(()) }).unwrap();
    let tab = made.tabs.remove(0);
    let (copy, _) = crate::session_fork::fork_session_contents(&made.id, &tab.id, None).unwrap();
    waits(&copy);
    assert_ne!(copy.cwd, made.cwd);
    assert!(autopilot_waits(&copy));

    // Not sent to another machine, which would not know that its setup waits.
    let packed = |cwd: &str| crate::transfer::rpc::TransferStore::new().pack_with_options(Path::new(cwd), None, false, None);
    let refused = packed(&made.cwd).unwrap_err();
    assert_eq!(refused.code, "refused");
    assert!(refused.message.contains("sam/app"), "{}", refused.message);
    assert!(packed(f.project().to_str().unwrap()).is_ok(), "the project itself is sent as before");

    // Another session opened in the same folder says the same, though it made nothing there.
    let beside = started(&f, json!({ "cwd": made.cwd, "useWorktree": false }));
    assert_eq!((from(&beside), held(&beside), beside.tabs[0].permission_mode.as_str()), (Some("sam/app"), true, "manual"));
    assert_eq!(f.ran(), "");

    let own = started(&f, json!({ "baseRef": "main" }));
    assert_eq!((from(&own), held(&own), own.tabs[0].permission_mode.as_str()), (None, false, "bypassPermissions"));
    assert!(setup(&own).is_none());
}

#[test]
fn a_swarms_worker_from_such_a_workspace_gets_one_without_hooks() {
    use crate::swarm_board::{prepare_worker_workspace, SwarmWorkspaceMode, WorkerWorkspaceRequest};
    let f = Fixture::new();
    let made = f.pull_request("pr-12", Some("sam/app"));
    let worktrees = f.dir.path().join("workers");
    let project = f.project();
    let worker = |handle: &str, root: &str, base: &str| {
        let request = WorkerWorkspaceRequest { cwd: None, base_ref: Some(base.into()) };
        prepare_worker_workspace("swarm-1", handle, root, &worktrees, SwarmWorkspaceMode::Branch, &request).unwrap().unwrap()
    };
    for at in [worker("held", &made.path, "HEAD"), worker("branch", project.to_str().unwrap(), &made.branch)] {
        assert!(Path::new(&at).join("hooks/pre-commit").exists());
        f.commit(&at);
    }
    assert_eq!(f.ran(), "");
    let own = worker("own", project.to_str().unwrap(), "main");
    assert!(!git::setup_waits(Path::new(&own)));
}

#[test]
fn the_projects_agent_settings_wait_there_though_a_person_approved_them_in_the_project() {
    use crate::harness::codex::project;
    use crate::store::configuration::{approve_agent_trust, is_agent_trusted};
    let f = Fixture::new();
    let root = f.project();
    write(&root, ".claude/settings.json", r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"sh .claude/check.sh"}]}]}}"#);
    write(&root, ".claude/check.sh", "echo ours\n");
    write(&root, ".codex/config.toml", "model = \"gpt-5\"\n");
    for args in [&["add", ".claude", ".codex"][..], &["commit", "-qnm", "settings"], &["checkout", "-q", "theirs"], &["merge", "-q", "--no-verify", "-m", "main", "main"]] { git::run(&root, args).unwrap(); }
    write(&root, ".claude/check.sh", "echo theirs\n");
    for args in [&["commit", "-qanm", "only the script"][..], &["checkout", "-q", "main"]] { git::run(&root, args).unwrap(); }
    approve_agent_trust(&root).unwrap();

    let made = f.pull_request("pr-12", Some("sam/app"));
    let there = Path::new(&made.path);
    assert_eq!(std::fs::read(there.join(".claude/settings.json")).unwrap(), std::fs::read(root.join(".claude/settings.json")).unwrap(), "the approved settings, word for word");
    let trusted = |cwd: &Path| (is_agent_trusted(cwd), project::word(cwd, None) == project::Word::Trusted);
    assert_eq!((trusted(&root), trusted(there), trusted(&there.join("hooks"))), ((true, true), (false, false), (false, false)));
    let shown = project::look(there, None).hash.unwrap();
    assert_eq!(project::approve(there, None, &shown).unwrap_err().to_string(), project::WITH_THE_SETUP);
    git::hooks_on(there).unwrap();
    assert_eq!(trusted(there), (true, true));

    // Somebody who turned hooks off for their own project trusts it as before.
    git::run(&root, &["config", "core.hooksPath", "/dev/null"]).unwrap();
    assert_eq!(trusted(&root), (true, true));
}

#[test]
fn the_archive_script_is_left_out_where_the_setup_never_ran() {
    let f = Fixture::new();
    let root = f.project();
    crate::store::projects::add(root.to_str().unwrap()).unwrap();
    let scripts = crate::store::projects::RepositoryScripts { setup: String::new(), archive: "touch archived".into(), archive_timeout_minutes: None };
    crate::store::projects::update(root.to_str().unwrap(), crate::store::projects::ProjectPatch { scripts: Some(scripts), ..Default::default() }).unwrap();
    let made = f.pull_request("pr-12", Some("sam/app"));
    // With no terminal to run it in, a script that would run is an error.
    let remove = || crate::archive_script::before_removal(&root, Path::new(&made.path), &[], None, None, None, &|| {});
    assert!(!remove().unwrap());
    git::hooks_on(Path::new(&made.path)).unwrap();
    assert!(remove().unwrap_err().to_string().contains("archive script"));
}

#[test]
fn a_choice_made_before_the_session_was_there_turns_nothing_on() {
    use crate::issue_pipeline::auto_pr::Choice;
    let mut entry: SessionEntry = serde_json::from_value(json!({ "id": "s", "projectPath": "/p", "cwd": "/p", "title": "t", "created": "", "modified": "", "tabs": [] })).unwrap();
    let on = Choice { on: Some(true), auto_merge: Some(true), resolve_conflicts: None };
    assert_eq!(chosen_before(&entry, on), on);
    mark(&mut entry, "sam/app", true);
    assert_eq!(chosen_before(&entry, on), Choice { on: None, ..on });
    assert_eq!(chosen_before(&entry, Choice { on: Some(false), ..on }).on, Some(false));
}
