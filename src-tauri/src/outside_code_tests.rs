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

/// The project's own folder goes to the stranger's branch, as `gh pr checkout` leaves it.
fn checked_out_by_hand(f: &Fixture) {
    let project = f.project();
    git::run(&project, &["config", "branch.theirs.remote", "https://github.com/sam/app.git"]).unwrap();
    git::run(&project, &["config", "branch.theirs.merge", "refs/heads/fix"]).unwrap();
    git::run(&project, &["-c", "core.hooksPath=/dev/null", "checkout", "-q", "theirs"]).unwrap();
    f.reset();
}

fn head(cwd: &Path) -> String { git::run(cwd, &["rev-parse", "HEAD"]).unwrap().trim().to_owned() }

#[test]
fn a_folder_on_such_a_branch_waits_until_a_person_says_yes_to_that_commit() {
    use crate::store::configuration::{approve_agent_trust, is_agent_trusted};
    let f = Fixture::new();
    let project = f.project();
    approve_agent_trust(&project).unwrap();
    assert_eq!((unseen(&project).unwrap(), is_agent_trusted(&project)), (None, true));
    checked_out_by_hand(&f);
    assert_eq!((unseen(&project).unwrap().as_deref(), is_agent_trusted(&project), is_agent_trusted(&project.join("hooks"))), (Some("sam/app"), false, false));

    let shown = head(&project);
    seen(&project, &shown).unwrap();
    assert_eq!((unseen(&project).unwrap(), is_agent_trusted(&project)), (None, true));
    // What is committed here goes on top of the yes, amended and renamed too.
    git::run(&project, &["commit", "-q", "--allow-empty", "-m", "mended"]).unwrap();
    git::run(&project, &["commit", "-q", "--amend", "--allow-empty", "-m", "mended: again"]).unwrap();
    git::run(&project, &["branch", "-m", "theirs", "pr-12"]).unwrap();
    assert_eq!((unseen(&project).unwrap(), is_agent_trusted(&project)), (None, true));
    git::run(&project, &["branch", "-m", "pr-12", "theirs"]).unwrap();
    // A pull brings another commit of theirs, and another question, also under
    // work done here since. A yes to the one shown before is not taken for it.
    git::run(&project, &["branch", "-q", "upstream", &shown]).unwrap();
    git::run(&project, &["checkout", "-q", "upstream"]).unwrap();
    git::run(&project, &["commit", "-q", "--allow-empty", "-m", "more of theirs"]).unwrap();
    git::run(&project, &["checkout", "-q", "theirs"]).unwrap();
    git::run(&project, &["merge", "-q", "--no-edit", "upstream"]).unwrap();
    git::run(&project, &["branch", "-q", "-D", "upstream"]).unwrap();
    assert!(unseen(&project).unwrap().is_some() && !is_agent_trusted(&project));
    git::run(&project, &["commit", "-q", "--allow-empty", "-m", "mended once more"]).unwrap();
    assert!(unseen(&project).unwrap().is_some());
    assert!(seen(&project, &shown).is_err() && unseen(&project).unwrap().is_some());

    git::run(&project, &["checkout", "-q", "main"]).unwrap();
    assert_eq!((unseen(&project).unwrap(), is_agent_trusted(&project)), (None, true), "back on the person's own branch nothing is left of it");
    // No branch at all, at a commit of theirs.
    git::run(&project, &["checkout", "-q", "--detach", "theirs"]).unwrap();
    assert_eq!(unseen(&project).unwrap().as_deref(), Some("sam/app"));
    assert!(seen(&project, &head(&project)).is_err(), "there is no branch to keep the yes with");
}

fn base_branch(project: &Path, name: &str) {
    let settings = crate::store::projects::RepositorySettings { default_base_branch: Some(name.into()).filter(|name: &String| !name.is_empty()), ..Default::default() };
    crate::store::projects::update(project.to_str().unwrap(), crate::store::projects::ProjectPatch { repository_settings: Some(settings), ..Default::default() }).unwrap();
}

/// Claude Code adds its own settings behind this one, and refuses a form it
/// cannot follow: name and value in one pair of quotes.
#[test]
fn hooks_are_turned_off_in_the_form_every_git_and_claude_code_read() {
    let (name, value) = without_hooks();
    assert_eq!(name, "GIT_CONFIG_PARAMETERS");
    assert!(value == "'core.hookspath=/dev/null'" || value.ends_with(" 'core.hookspath=/dev/null'"), "{value}");
}

#[test]
fn work_begun_from_such_a_branch_waits_too() {
    let f = Fixture::new();
    let project = f.project();
    checked_out_by_hand(&f);
    // As an agent does it: nothing is written on the new branch, and it goes on from there.
    git::run(&project, &["checkout", "-q", "-b", "mine"]).unwrap();
    f.commit(project.to_str().unwrap());
    assert_eq!(f.ran(), "", "nor does a hook run for the app there");
    let from = |name: &str| of_branch(&project, name).unwrap();
    assert_eq!((unseen(&project).unwrap().as_deref(), from("mine").as_deref()), (Some("sam/app"), Some("sam/app")));
    assert_eq!(from(&head(&project)).as_deref(), Some("sam/app"), "a commit is asked about like a branch");
    // What was begun elsewhere is the project's own, also where they began from it.
    git::run(&project, &["branch", "-q", "other", "main"]).unwrap();
    assert_eq!((from("other"), from("main")), (None, None));
    // Once asked about, it says so itself.
    git::run(&project, &["branch", "-q", "-D", "theirs"]).unwrap();
    assert_eq!(unseen(&project).unwrap().as_deref(), Some("sam/app"));
}

#[test]
fn such_work_is_known_after_a_rebase_and_after_their_branch_moved_on() {
    let f = Fixture::new();
    let project = f.project();
    checked_out_by_hand(&f);
    let git = |args: &[&str]| git::run(&project, &[&["-c", "core.hooksPath=/dev/null"], args].concat()).unwrap();
    git(&["branch", "-q", "mine"]);
    git(&["branch", "-q", "again", "main"]);
    git(&["commit", "-q", "--amend", "--allow-empty", "-m", "theirs, written anew"]);
    assert_eq!(of_branch(&project, "mine").unwrap().as_deref(), Some("sam/app"));
    git(&["checkout", "-q", "main"]);
    git(&["commit", "-q", "--allow-empty", "-m", "ours goes on"]);
    // Nobody asked about it before.
    git(&["rebase", "-q", "main", "mine"]);
    assert_ne!(git(&["merge-base", "mine", "theirs"]).trim(), git(&["rev-parse", "theirs@{1}"]).trim(), "it holds none of their commits by number");
    assert_eq!(of_branch(&project, "mine").unwrap().as_deref(), Some("sam/app"));
    assert_eq!(of_branch(&project, "again").unwrap(), None);
}

/// What `name` is on the remote `remote`, as after a fetch.
fn on_remote(project: &Path, remote: &str, name: &str, commit: &str) {
    git::run(project, &["update-ref", &format!("refs/remotes/{remote}/{name}"), commit]).unwrap();
}

#[test]
fn what_the_project_has_taken_in_is_its_own() {
    let f = Fixture::new();
    let project = f.project();
    crate::store::projects::add(project.to_str().unwrap()).unwrap();
    checked_out_by_hand(&f);
    let git = |args: &[&str]| git::run(&project, &[&["-c", "core.hooksPath=/dev/null"], args].concat()).unwrap();
    let ours = git(&["rev-parse", "main"]).trim().to_owned();
    git(&["checkout", "-q", "-b", "work", "main"]);
    git(&["merge", "-q", "--no-ff", "--no-edit", "theirs"]);
    let merged = head(&project);
    let own = || (of_branch(&project, "work").unwrap(), unseen(&project).unwrap()) == (None, None);
    assert!(!own());
    assert!(in_folder(&started(&f, json!({ "useWorktree": false, "onMain": true }))).unwrap().unwrap().taken_in);

    // Another repository, added to look at it, has their code as a matter of course.
    git(&["remote", "add", "kim", "https://github.com/kim/app.git"]);
    for name in ["main", "develop"] { on_remote(&project, "kim", name, &merged); }
    assert!(!own());
    // In the project's own remotes it is taken in: its default branch, one that takes work in by custom, but not any other.
    for remote in ["origin", "upstream"] {
        for name in ["main", "develop", "release/2", "mine"] {
            on_remote(&project, remote, "main", &ours);
            on_remote(&project, remote, name, &merged);
            assert_eq!(own(), name != "mine", "{remote}/{name}");
            git(&["update-ref", "-d", &format!("refs/remotes/{remote}/{name}")]);
        }
    }
    // The local default branch does not count where a remote has it: an agent may have merged there.
    on_remote(&project, "origin", "main", &ours);
    git(&["branch", "-q", "-f", "main", &merged]);
    assert!(!own());
    // The remote which the default branch follows is the project, whatever its name.
    on_remote(&project, "company", "main", &merged);
    git(&["config", "branch.main.remote", "company"]);
    assert!(!own(), "a name that is no remote is an address");
    git(&["config", "remote.company.url", "https://github.com/acme/app.git"]);
    assert!(own());
    git(&["config", "--unset", "branch.main.remote"]);
    assert!(!own());

    // The base branch a person chose, here where no remote has it.
    git(&["branch", "-q", "joint", &merged]);
    assert!(!own());
    base_branch(&project, "joint");
    assert!(own());
    // One that says itself whose it is does not become the project's by that.
    base_branch(&project, "theirs");
    assert!(!own());
    assert_eq!(of_branch(&project, "theirs").unwrap().as_deref(), Some("sam/app"));
}

/// Whoever looks after a project keeps many branches of others.
#[test]
fn a_hundred_branches_of_others_are_asked_about_at_once() {
    let f = Fixture::new();
    let project = f.project();
    checked_out_by_hand(&f);
    for number in 0..100 {
        git::run(&project, &["branch", "-q", &format!("pr-{number}"), "main"]).unwrap();
        git::run(&project, &["config", &format!("branch.pr-{number}.merge"), &format!("refs/pull/{number}/head")]).unwrap();
    }
    git::run(&project, &["checkout", "-q", "-b", "mine"]).unwrap();
    let config = git::run(&project, &["config", "--null", "--list"]).unwrap();
    assert_eq!(sections(&config).values().filter_map(|section| said_by(&config, section)).count(), 101);
    let stands = stands_on(&project, "mine").unwrap();
    assert_eq!(stands.iter().map(|stand| (stand.on.as_deref(), stand.begun)).collect::<Vec<_>>(), [(Some("theirs"), true)]);
}

#[test]
fn a_yes_goes_along_to_a_branch_begun_after_it() {
    let f = Fixture::new();
    let project = f.project();
    checked_out_by_hand(&f);
    git::run(&project, &["checkout", "-q", "-b", "before"]).unwrap();
    git::run(&project, &["checkout", "-q", "theirs"]).unwrap();
    seen(&project, &head(&project)).unwrap();
    f.commit(project.to_str().unwrap());
    git::run(&project, &["checkout", "-q", "-b", "after"]).unwrap();
    f.commit(project.to_str().unwrap());
    assert_eq!(unseen(&project).unwrap(), None, "though a branch from before the yes holds the same");
    // A third one's code beside it is not covered by that yes.
    git::run(&project, &["checkout", "-q", "-b", "kims", "main"]).unwrap();
    f.commit(project.to_str().unwrap());
    git::run(&project, &["config", "branch.kims.remote", "https://github.com/kim/app.git"]).unwrap();
    git::run(&project, &["checkout", "-q", "-b", "both", "after"]).unwrap();
    assert_eq!(unseen(&project).unwrap(), None);
    git::run(&project, &["merge", "-q", "--no-edit", "-s", "ours", "kims"]).unwrap();
    assert!(unseen(&project).unwrap().is_some());
    git::run(&project, &["checkout", "-q", "after"]).unwrap();
    // Made in the app, it says itself whose code it holds, and the yes with it.
    git::checkout_branch(&project, "by-the-app", true).unwrap();
    f.commit(project.to_str().unwrap());
    git::run(&project, &["branch", "-q", "-D", "theirs"]).unwrap();
    assert_eq!((unseen(&project).unwrap(), of_branch(&project, "by-the-app").unwrap().as_deref()), (None, Some("sam/app")));
}

#[test]
fn a_branch_the_app_makes_there_says_whose_code_it_holds() {
    let f = Fixture::new();
    let project = f.project();
    checked_out_by_hand(&f);
    git::checkout_branch(&project, "mine", true).unwrap();
    assert_eq!(f.ran(), "");
    git::run(&project, &["branch", "-q", "-D", "theirs"]).unwrap();
    assert_eq!(unseen(&project).unwrap().as_deref(), Some("sam/app"));
}

#[test]
fn a_workspace_from_a_branch_begun_in_a_held_one_is_held() {
    let f = Fixture::new();
    crate::store::projects::add(f.project().to_str().unwrap()).unwrap();
    let made = f.pull_request("pr-12", Some("sam/app"));
    git::run(Path::new(&made.path), &["checkout", "-q", "-b", "mine"]).unwrap();
    f.commit(&made.path);
    let next = started(&f, json!({ "useWorktree": true, "baseRef": "mine" }));
    assert_eq!((from(&next), held(&next), git::setup_waits(Path::new(&next.cwd))), (Some("sam/app"), true, true));
    assert_eq!(f.ran(), "");
}

/// A project may keep its hooks among its files: there, showing the folder
/// must not start what a branch brings.
#[test]
fn the_app_runs_no_hook_by_looking() {
    let f = Fixture::new();
    let project = f.project();
    for name in ["post-index-change", "reference-transaction"] {
        hook(&project, &format!("hooks/{name}"), &format!("#!/bin/sh\necho {name} >> '{}'\n", f.dir.path().join("ran").display()));
    }
    let touched = |when: u64| {
        let file = std::fs::File::options().write(true).open(project.join(".gitignore")).unwrap();
        file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(when)).unwrap();
    };
    touched(1_000_000_000);
    as_agent(&project, &[], &["status", "--short"]);
    assert_eq!(f.ran(), "post-index-change\n", "Git itself runs it");
    f.reset();
    touched(1_100_000_000);
    git::run(&project, &["status", "--short"]).unwrap();
    // Those that only read are left as they are, since they run none by themselves.
    touched(1_200_000_000);
    for args in [&["cat-file", "blob", "HEAD:.gitignore"][..], &["ls-tree", "-r", "HEAD"], &["ls-remote", "."], &["rev-list", "HEAD"], &["merge-base", "HEAD", "theirs"], &["for-each-ref"], &["show-ref"]] {
        as_agent(&project, &[], args);
        assert_eq!(f.ran(), "", "{args:?}");
    }
    git::run(&project, &["add", "hooks"]).unwrap();
    git::run(&project, &["branch", "-q", "another"]).unwrap();
    git::run(&project, &["update-ref", "refs/heads/another", "theirs"]).unwrap();
    assert_eq!(f.ran(), "");
    // Removing a worktree looks at its state first.
    let there = f.dir.path().join("there");
    git::run(&project, &["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "--detach", there.to_str().unwrap(), "main"]).unwrap();
    std::fs::File::options().write(true).open(there.join(".gitignore")).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000)).unwrap();
    git::run(&project, &["worktree", "remove", there.to_str().unwrap()]).unwrap();
    assert_eq!(f.ran(), "");
    // Where they are is still answered as it is.
    assert_eq!(git::run(&project, &["config", "--get", "core.hooksPath"]).unwrap().trim(), "hooks");
}

#[test]
fn run_setup_is_the_yes_for_its_worktree_and_its_branch_alone() {
    let f = Fixture::new();
    let made = f.pull_request("pr-12", Some("sam/app"));
    let there = Path::new(&made.path);
    assert!(waits_in(there));
    git::hooks_on(there).unwrap();
    assert!(!waits_in(there));
    f.commit(&made.path);
    assert!(!waits_in(there), "the agent's own commits ask nothing again");
    // The app names the branch after the first message.
    git::run(there, &["branch", "-m", "--", &made.branch, "fix-the-parser"]).unwrap();
    assert!(!waits_in(there), "the yes goes along with the name");
    git::run(there, &["checkout", "-q", "-b", "mine"]).unwrap();
    f.commit(&made.path);
    assert!(!waits_in(there), "and to what is begun there");
    git::run(there, &["checkout", "-q", "fix-the-parser"]).unwrap();
    // The same worktree on another stranger's branch.
    git::run(&f.project(), &["branch", "-q", "others", "theirs"]).unwrap();
    git::run(&f.project(), &["config", "branch.others.remote", "https://github.com/kim/app.git"]).unwrap();
    git::run(there, &["checkout", "-q", "others"]).unwrap();
    assert_eq!(unseen(there).unwrap().as_deref(), Some("kim/app"));
    git::run(there, &["checkout", "-q", "fix-the-parser"]).unwrap();
    assert!(!waits_in(there));
    // The yes was given in that worktree, not in the project's own folder.
    git::run(there, &["checkout", "-q", "--detach"]).unwrap();
    git::run(&f.project(), &["-c", "core.hooksPath=/dev/null", "checkout", "-q", "fix-the-parser"]).unwrap();
    assert!(waits_in(&f.project()));
}

fn environment(cwd: &Path) -> Option<(String, String)> { waits_in(cwd).then(without_hooks) }

/// A Git command as an agent runs it: with the variables it was started with.
fn as_agent(cwd: &Path, given: &[(String, String)], args: &[&str]) {
    let done = std::process::Command::new("git").args(args).current_dir(cwd).envs(given.iter().cloned()).output().unwrap();
    assert!(done.status.success(), "{args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

#[test]
fn no_hook_runs_for_the_agent_on_such_a_branch_nor_on_what_it_begins_there() {
    let f = Fixture::new();
    let project = f.project();
    let commit = |given: &[(String, String)]| { f.reset(); as_agent(&project, given, &["commit", "-q", "--allow-empty", "-m", "x"]); f.ran() };
    assert!(environment(&project).is_none());
    checked_out_by_hand(&f);
    let given = vec![environment(&project).unwrap()];
    assert_eq!(commit(&given), "");
    // With the variables the app's own Git calls use, both at once.
    let both = [given.clone(), vec![("GIT_CONFIG_COUNT".into(), "1".into()), ("GIT_CONFIG_KEY_0".into(), "user.name".into()), ("GIT_CONFIG_VALUE_0".into(), "Agent".into())]].concat();
    assert_eq!(commit(&both), "");
    assert_eq!(git::run(&project, &["log", "-1", "--format=%an"]).unwrap().trim(), "Agent");
    // A hook in the repository's own folder calls on the branch's files just as well.
    git::run(&project, &["config", "--unset", "core.hooksPath"]).unwrap();
    std::fs::copy(project.join("hooks/pre-commit"), project.join(".git/hooks/pre-commit")).unwrap();
    assert_eq!(commit(&given), "");
    // What the app does there itself; and the person, in a terminal of their own.
    f.reset();
    git::run(&project, &["commit", "-q", "--allow-empty", "-m", "by the app"]).unwrap();
    assert_eq!(f.ran(), "");
    assert_eq!(commit(&[]), "theirs pre-commit\n");
    git::run(&project, &["config", "core.hooksPath", "hooks"]).unwrap();
    std::fs::remove_file(project.join(".git/hooks/pre-commit")).unwrap();
    // What the agent does next with it.
    as_agent(&project, &given, &["checkout", "-q", "-b", "mine"]);
    assert_eq!(commit(&given), "");
    as_agent(&project, &given, &["checkout", "-q", "--detach"]);
    assert_eq!(commit(&given), "");
    // Started anew on the person's branch, it has every hook again.
    as_agent(&project, &given, &["checkout", "-q", "main"]);
    assert!(environment(&project).is_none());
    assert_eq!(commit(&[]), "ours pre-commit\n");
    // The app does not run their hook on its way there either.
    f.reset();
    git::checkout_branch(&project, "theirs", false).unwrap();
    assert_eq!(f.ran(), "");
    seen(&project, &head(&project)).unwrap();
    assert!(environment(&project).is_none());
}

#[test]
fn a_branch_with_a_quote_in_its_name_is_asked_about_like_any_other() {
    let f = Fixture::new();
    let project = f.project();
    git::run(&project, &["branch", "-m", "theirs", "it's=!odd.v2"]).unwrap();
    git::run(&project, &["config", "branch.it's=!odd.v2.remote", "https://github.com/sam/app.git"]).unwrap();
    git::run(&project, &["-c", "core.hooksPath=/dev/null", "checkout", "-q", "it's=!odd.v2"]).unwrap();
    f.reset();
    as_agent(&project, &[environment(&project).unwrap()], &["commit", "-q", "--allow-empty", "-m", "x"]);
    assert_eq!(f.ran(), "");
    seen(&project, &head(&project)).unwrap();
    assert_eq!(unseen(&project).unwrap(), None);
}

#[test]
fn a_new_workspace_from_a_folder_on_such_a_branch_is_held_and_a_session_in_it_asks_first() {
    let f = Fixture::new();
    crate::store::projects::add(f.project().to_str().unwrap()).unwrap();
    checked_out_by_hand(&f);
    // Nobody names a base, and there is no remote to take one from.
    let made = git::create_worktree_from(&f.project(), "from-here", None, None).unwrap();
    if made.base == "HEAD" { assert_eq!((made.outside.as_deref(), git::setup_waits(Path::new(&made.path))), (Some("sam/app"), true)); }
    let named = git::create_worktree_from(&f.project(), "named", Some("HEAD"), None).unwrap();
    assert_eq!((named.outside.as_deref(), git::setup_waits(Path::new(&named.path))), (Some("sam/app"), true));

    let here = started(&f, json!({ "useWorktree": false, "onMain": true }));
    assert_eq!((from(&here), held(&here), here.tabs[0].permission_mode.as_str()), (None, false, "manual"), "said of the folder, not kept with the session");
    assert!(found_on_its_branch(&here) && from(&index::get(&here.id).unwrap()).is_none(), "nor once Autopilot asks");
    let shown = in_folder(&here).unwrap().unwrap();
    assert_eq!((shown.from.as_str(), shown.branch.as_str(), shown.commit, shown.taken_in), ("sam/app", "theirs", head(&f.project()), false));
    git::run(&f.project(), &["checkout", "-q", "-b", "mine"]).unwrap();
    let shown = in_folder(&here).unwrap().unwrap();
    assert_eq!((shown.from.as_str(), shown.branch.as_str(), shown.taken_in), ("sam/app", "mine", false));
    git::run(&f.project(), &["checkout", "-q", "main"]).unwrap();
    assert!(in_folder(&here).unwrap().is_none());
    assert_eq!(started(&f, json!({ "useWorktree": false, "onMain": true })).tabs[0].permission_mode, "bypassPermissions");
}

#[test]
fn an_agent_started_before_the_folder_changed_is_known() {
    let f = Fixture::new();
    let project = f.project();
    assert!(starting("s", "changed", &project).is_none() && !answers_otherwise("s", "changed", &project));
    checked_out_by_hand(&f);
    assert!(answers_otherwise("s", "changed", &project));
    // One that another runtime started is taken as started without a care.
    assert!(answers_otherwise("s", "never-seen", &project));
    assert!(starting("s", "changed", &project).is_some() && !answers_otherwise("s", "changed", &project));
    // A branch begun there holds the same code: the agent goes on as it was started.
    git::run(&project, &["checkout", "-q", "-b", "mine"]).unwrap();
    assert!(!answers_otherwise("s", "changed", &project));
    git::run(&project, &["checkout", "-q", "main"]).unwrap();
    assert!(answers_otherwise("s", "changed", &project) && !answers_otherwise("s", "never-seen", &project));
}
