use super::*;
use crate::store::index::TabEntry;
use std::collections::BTreeMap;

fn sh(cwd: &Path, args: &[&str]) {
    git::run(cwd, args).unwrap_or_else(|e| panic!("git {args:?}: {e:#}"));
}

fn commit(cwd: &Path, file: &str) {
    std::fs::write(cwd.join(file), file).unwrap();
    sh(cwd, &["add", "."]);
    sh(cwd, &["commit", "-q", "-m", file]);
}

#[derive(Default)]
struct Events(Mutex<Vec<(String, String)>>);

impl EventSink for Events {
    fn emit_raw(&self, event: &str, payload: Box<serde_json::value::RawValue>) {
        self.0.lock().unwrap().push((event.to_string(), payload.get().to_string()));
    }
    fn listen(&self, _: &str, _: crate::sink::Handler) -> crate::sink::ListenerId {
        crate::sink::ListenerId::Event(0)
    }
    fn unlisten(&self, _: crate::sink::ListenerId) {}
}

impl Events {
    fn named(&self, event: &str) -> Vec<String> {
        self.0.lock().unwrap().iter().filter(|(name, _)| name == event).map(|(_, payload)| payload.clone()).collect()
    }
}

struct Fixture {
    _home: crate::store::TempHome,
    _dir: tempfile::TempDir,
    base: PathBuf,
    projects: Vec<Project>,
    live: Mutex<Live>,
    events: Arc<Events>,
    /// The sessions whose agents a removal stopped, in order.
    stopped: Mutex<Vec<String>>,
    /// Set: stopping an agent fails with it.
    refuse_stop: Mutex<Option<String>>,
}

impl Fixture {
    fn new() -> Self {
        let home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let base = crate::paths::canonicalize(dir.path()).unwrap();
        let mut fixture = Self { _home: home, _dir: dir, base, projects: Vec::new(), live: Mutex::new(Live::default()), events: Arc::new(Events::default()), stopped: Mutex::new(Vec::new()), refuse_stop: Mutex::new(None) };
        fixture.project("alpha");
        fixture
    }

    /// A project with a bare remote its `main` is pushed to.
    fn project(&mut self, name: &str) -> PathBuf {
        let remote = self.base.join(format!("{name}.git"));
        std::fs::create_dir_all(&remote).unwrap();
        sh(&remote, &["init", "-q", "--bare", "-b", "main"]);
        let path = self.base.join(name);
        std::fs::create_dir_all(&path).unwrap();
        sh(&path, &["init", "-q", "-b", "main"]);
        sh(&path, &["config", "user.email", "t@example.com"]);
        sh(&path, &["config", "user.name", "T"]);
        std::fs::write(path.join(".gitignore"), "node_modules/\n.env\nlocal.db\n").unwrap();
        commit(&path, "a.txt");
        sh(&path, &["remote", "add", "origin", remote.to_str().unwrap()]);
        sh(&path, &["push", "-q", "-u", "origin", "main"]);
        self.open(&path, name);
        path
    }

    fn open(&mut self, path: &Path, name: &str) {
        self.projects.push(serde_json::from_value(serde_json::json!({ "path": path, "name": name })).unwrap());
    }

    fn alpha(&self) -> PathBuf {
        self.base.join("alpha")
    }

    fn worktree(&self, project: &Path, name: &str) -> PathBuf {
        PathBuf::from(git::create_worktree(project, name, Some("main")).unwrap().path)
    }

    /// A worktree with a commit of its own, pushed to its branch on the remote.
    fn pushed(&self, project: &Path, name: &str) -> PathBuf {
        let path = self.worktree(project, name);
        commit(&path, &format!("{name}.txt"));
        sh(&path, &["push", "-q", "origin", "HEAD"]);
        path
    }

    fn session(&self, project: &Path, cwd: &Path, status: TabStatus) -> SessionEntry {
        let tab = TabEntry { marked_unread: false, transport: Default::default(),
            id: uuid::Uuid::now_v7().to_string(),
            harness: "claude".into(),
            title: None,
            model: String::new(),
            effort: None, requested_model: None, requested_effort: None, requested_permission_mode: None, request_privacy: Default::default(),
            permission_mode: "default".into(),
            provider_session_id: None,
            status,
            created: index::now(),
            modified: index::now(),
            context_used: None,
            context_max: None,
            fork_from: None, continuation: None, parked: false, usage: None,
            follow: Default::default(),
            unknown: BTreeMap::new(),
        };
        let session = SessionEntry {
            auto_pr: Default::default(),
            id: uuid::Uuid::now_v7().to_string(),
            kind: crate::store::index::SessionKind::Project,
            link: None,
            parent: None,
            project_path: project.to_string_lossy().into_owned(),
            cwd: cwd.to_string_lossy().into_owned(),
            worktree_name: (cwd != project).then(|| cwd.file_name().unwrap().to_string_lossy().into_owned()),
            branch: None,
            base_ref: None,
            worktree_base: None,
            worktree_removed: false,
            removed_workspace: None,
            issue: None,
            issue_work: Default::default(),
            automation: None,
            title: format!("in {}", cwd.file_name().unwrap().to_string_lossy()),
            created: index::now(),
            modified: index::now(),
            archived: false,
            archive: Default::default(),
            pinned: false,
            manual_status: Default::default(), set_aside: None,
            active_tab: None,
            tabs: vec![tab],
            unknown: BTreeMap::new(),
        };
        index::update(|sessions| {
            sessions.push(session.clone());
            Ok(())
        })
        .unwrap();
        std::fs::create_dir_all(crate::store::sessions_dir().unwrap().join(&session.id)).unwrap();
        session
    }

    fn with_host<R>(&self, protected: &[PathBuf], confine: Option<&Path>, f: impl FnOnce(&Host<'_>) -> R) -> R {
        let live = |_: &[SessionEntry]| self.live.lock().unwrap().clone();
        let stop_agents = |session: &SessionEntry| match self.refuse_stop.lock().unwrap().clone() {
            Some(error) => Err(error),
            None => {
                self.stopped.lock().unwrap().push(session.id.clone());
                Ok(())
            }
        };
        f(&Host { projects: &self.projects, protected, confine, live: &live, fetch: Fetch::Fresh, stop_agents: Some(&stop_agents), archive: None })
    }

    fn scan(&self) -> Vec<ProjectScan> {
        self.with_host(&[], None, |host| scan(host, None).unwrap())
    }

    fn find(&self, path: &Path) -> Candidate {
        let path = canonical(path);
        self.scan().into_iter().flat_map(|project| project.candidates).find(|candidate| Path::new(&candidate.path) == path).unwrap_or_else(|| panic!("{} is not listed", path.display()))
    }

    fn item(&self, candidate: &Candidate) -> RemoveItem {
        RemoveItem { project_path: candidate.project_path.clone(), path: candidate.path.clone(), token: candidate.token.clone(), delete_sessions: false, accept_ignored: false, estimated_bytes: None, archive_failure: None }
    }

    fn remove(&self, items: &[RemoveItem]) -> Vec<ItemResult> {
        self.with_host(&[], None, |host| remove(host, &*self.events, items, Watch::default()))
    }

    /// Remove `items`, with everything the removal reported on the way.
    fn remove_watched(&self, items: &[RemoveItem], stop: Option<&AtomicBool>, on: &dyn Fn(&Progress)) -> (Vec<ItemResult>, Vec<Progress>) {
        let seen = Mutex::new(Vec::new());
        let report = |progress: &Progress| {
            seen.lock().unwrap().push(progress.clone());
            on(progress);
        };
        let done = self.with_host(&[], None, |host| remove(host, &*self.events, items, Watch { report: Some(&report), stop }));
        (done, seen.into_inner().unwrap())
    }

    fn remove_one(&self, item: RemoveItem) -> ItemResult {
        self.remove(&[item]).pop().unwrap()
    }
}

#[test]
fn a_clean_pushed_worktree_is_eligible_and_its_branch_and_conversations_stay() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let wt = f.pushed(&alpha, "quiet-amber-fox");
    std::fs::create_dir_all(wt.join("node_modules/pkg")).unwrap();
    std::fs::write(wt.join("node_modules/pkg/index.js"), "x".repeat(8192)).unwrap();
    let main_session = f.session(&alpha, &alpha, TabStatus::Idle);
    let session = f.session(&alpha, &wt, TabStatus::Idle);

    let candidate = f.find(&wt);
    assert_eq!((candidate.verdict, candidate.reason.clone()), (Verdict::Eligible, None));
    assert_eq!(candidate.disposable, vec!["node_modules/"]);
    assert_eq!(candidate.sessions.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec![session.id.as_str()]);
    assert!(candidate.managed && candidate.last_activity.is_some());
    // Scanning removes nothing.
    assert!(wt.exists());

    let done = f.remove_one(f.item(&candidate));
    assert_eq!((done.outcome, done.reason.clone()), (Outcome::Removed, None));
    assert!(!wt.exists() && done.freed_bytes >= 8192);
    assert_eq!(done.sessions_kept, vec![session.id.clone()]);
    assert!(done.sessions_deleted.is_empty());
    // The branch outlives its checkout.
    let branch = candidate.branch.unwrap();
    assert_eq!(done.kept_branch.as_deref(), Some(branch.as_str()));
    sh(&alpha, &["rev-parse", "--verify", &format!("refs/heads/{branch}")]);
    // The conversation is kept, filed under the project as from a removed workspace.
    let kept = index::get(&session.id).unwrap();
    assert!(kept.worktree_removed && kept.removed_workspace.is_some());
    assert_eq!(kept.removed_workspace.as_ref().unwrap().commit, candidate.head);
    assert_eq!(kept.removed_workspace.as_ref().unwrap().branch.as_deref(), Some(branch.as_str()));
    assert_eq!(canonical(Path::new(&kept.cwd)), alpha);
    assert!(crate::store::sessions_dir().unwrap().join(&session.id).exists());
    // The project's own session is exactly as it was.
    assert_eq!(index::get(&main_session.id).unwrap(), main_session);
    assert!(alpha.join("a.txt").exists());
    // Navigation hears about it; git no longer lists it.
    assert_eq!(f.events.named("workspaces_changed").len(), 1);
    assert!(!git::list_worktrees(&alpha).unwrap().iter().any(|(path, _)| Path::new(path) == wt));
}

#[test]
fn the_main_directory_is_protected_whatever_it_is_called_or_asked() {
    let mut f = Fixture::new();
    let alpha = f.alpha();
    // Not on `main`, clean, no sessions: still the project's own checkout.
    sh(&alpha, &["checkout", "-q", "-b", "feature/x"]);
    let main = f.find(&alpha);
    assert_eq!(main.verdict, Verdict::Protected);

    // A linked worktree that is open as a project of its own.
    let opened = f.pushed(&alpha, "opened-as-project");
    f.open(&opened, "opened");
    assert_eq!(f.find(&opened).verdict, Verdict::Protected);

    // A worktree that holds another open project inside it.
    let outer = f.pushed(&alpha, "outer");
    let nested = outer.join("node_modules/nested");
    std::fs::create_dir_all(&nested).unwrap();
    f.open(&nested, "nested");
    let found = f.find(&outer);
    assert_eq!(found.verdict, Verdict::Protected);
    assert!(found.reason.as_deref().unwrap().contains("contains"), "{:?}", found.reason);

    // The backend refuses each, with the token it handed out itself, by a
    // made-up token, and through a symlink to the main directory.
    let alias = f.base.join("alias");
    link_folder(&alpha, &alias);
    let session = f.session(&alpha, &alpha, TabStatus::Idle);
    for (path, token) in [(alpha.clone(), main.token.clone()), (alpha.clone(), "forged".into()), (alias, main.token), (opened.clone(), f.find(&opened).token), (outer.clone(), found.token)] {
        for project_path in [alpha.clone(), opened.clone()] {
            let item = RemoveItem { project_path: project_path.to_string_lossy().into_owned(), path: path.to_string_lossy().into_owned(), token: token.clone(), delete_sessions: true, accept_ignored: true, estimated_bytes: None, archive_failure: None };
            let done = f.remove_one(item);
            assert_eq!(done.outcome, Outcome::Skipped, "{}: {:?}", path.display(), done.reason);
        }
    }
    assert!(alpha.join("a.txt").exists() && opened.exists() && nested.exists());
    assert_eq!(index::get(&session.id).unwrap(), session);
    assert!(f.events.named("session_deleted").is_empty() && f.events.named("session_updated").is_empty());
}

#[test]
fn a_main_directory_reached_by_another_spelling_is_still_protected() {
    let mut f = Fixture::new();
    let alpha = f.alpha();
    let wt = f.pushed(&alpha, "aliased");
    // The same worktree is open as a project through a symlink.
    let link = f.base.join("link-to-worktree");
    link_folder(&wt, &link);
    f.open(&link, "linked");
    assert_eq!(f.find(&wt).verdict, Verdict::Protected);
}

#[test]
fn unsaved_work_keeps_a_worktree_out_of_the_clean_up() {
    let f = Fixture::new();
    let alpha = f.alpha();

    let modified = f.pushed(&alpha, "modified");
    std::fs::write(modified.join("a.txt"), "changed").unwrap();
    let staged = f.pushed(&alpha, "staged");
    std::fs::write(staged.join("new.txt"), "new").unwrap();
    sh(&staged, &["add", "new.txt"]);
    let untracked = f.pushed(&alpha, "untracked");
    std::fs::write(untracked.join("notes.md"), "mine").unwrap();
    for (path, word) in [(&modified, "modified"), (&staged, "staged"), (&untracked, "untracked")] {
        let found = f.find(path);
        assert_eq!(found.verdict, Verdict::Dirty, "{word}");
        assert!(found.reason.as_deref().unwrap().contains(word), "{:?}", found.reason);
    }

    // Clean, but its commit is nowhere else.
    let unpushed = f.worktree(&alpha, "unpushed");
    commit(&unpushed, "only-here.txt");
    let found = f.find(&unpushed);
    assert_eq!(found.verdict, Verdict::Unpushed);
    assert!(found.reason.as_deref().unwrap().contains("1 commit is only on this machine"), "{:?}", found.reason);

    // A merge that stopped on a conflict.
    let conflicted = f.pushed(&alpha, "conflicted");
    let other = f.worktree(&alpha, "other");
    std::fs::write(other.join("conflicted.txt"), "theirs").unwrap();
    sh(&other, &["add", "."]);
    sh(&other, &["commit", "-q", "-m", "theirs"]);
    assert!(git::run(&conflicted, &["merge", "-q", &git::current_branch(&other).unwrap()]).is_err());
    assert!(matches!(f.find(&conflicted).verdict, Verdict::InProgress | Verdict::Dirty));

    // A rebase stopped halfway, with a clean tree.
    let rebasing = f.pushed(&alpha, "rebasing");
    std::fs::create_dir_all(PathBuf::from(git::run(&rebasing, &["rev-parse", "--absolute-git-dir"]).unwrap().trim()).join("rebase-merge")).unwrap();
    assert_eq!(f.find(&rebasing).verdict, Verdict::InProgress);

    // None of them is removed, even when asked for with its own token.
    for path in [&modified, &staged, &untracked, &unpushed, &conflicted, &rebasing] {
        let done = f.remove_one(f.item(&f.find(path)));
        assert_eq!(done.outcome, Outcome::Skipped, "{}", path.display());
        assert!(path.exists());
    }
}

#[test]
fn work_merged_by_squash_counts_as_recoverable() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let wt = f.worktree(&alpha, "squashed");
    commit(&wt, "feature.txt");
    // The remote's main gets the same change as one commit; the branch itself was never pushed.
    let clone = f.base.join("clone");
    sh(&f.base, &["clone", "-q", f.base.join("alpha.git").to_str().unwrap(), clone.to_str().unwrap()]);
    sh(&clone, &["config", "user.email", "t@example.com"]);
    sh(&clone, &["config", "user.name", "T"]);
    commit(&clone, "feature.txt");
    sh(&clone, &["push", "-q", "origin", "main"]);
    assert_eq!(f.find(&wt).verdict, Verdict::Eligible);
}

#[test]
fn ignored_files_are_told_apart_and_local_data_needs_its_own_yes() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let wt = f.pushed(&alpha, "with-env");
    std::fs::create_dir_all(wt.join("node_modules")).unwrap();
    std::fs::write(wt.join("node_modules/x.js"), "x").unwrap();
    std::fs::write(wt.join(".env"), "SECRET=1").unwrap();
    std::fs::write(wt.join("local.db"), "rows").unwrap();

    let found = f.find(&wt);
    assert_eq!(found.verdict, Verdict::IgnoredData);
    assert_eq!(found.disposable, vec!["node_modules/"]);
    assert_eq!(found.ignored_data, vec![".env", "local.db"]);
    assert!(found.reason.as_deref().unwrap().contains(".env"));

    // Not removed by default.
    let done = f.remove_one(f.item(&found));
    assert_eq!(done.outcome, Outcome::Skipped);
    assert!(wt.join(".env").exists());

    // The yes was for the files that were shown: another one voids it.
    std::fs::write(wt.join(".env"), "SECRET=2").unwrap();
    std::fs::remove_file(wt.join("local.db")).unwrap();
    let done = f.remove_one(RemoveItem { accept_ignored: true, ..f.item(&found) });
    assert_eq!(done.outcome, Outcome::Skipped);
    assert!(done.reason.as_deref().unwrap().contains("changed since it was reviewed"), "{:?}", done.reason);

    let done = f.remove_one(RemoveItem { accept_ignored: true, ..f.item(&f.find(&wt)) });
    assert_eq!(done.outcome, Outcome::Removed, "{:?}", done.reason);
    assert!(!wt.exists());
}

/// Commit `text` as `file` (folders made as needed) on `main` and push it.
fn commit_text(cwd: &Path, file: &str, text: &str) {
    let path = cwd.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
    sh(cwd, &["add", "."]);
    sh(cwd, &["commit", "-q", "-m", file]);
    sh(cwd, &["push", "-q", "origin", "HEAD"]);
}

/// What a built worktree of a Tauri app with a Swift helper holds: all of it
/// ignored, all of it made again by a build.
fn build_outputs(wt: &Path) {
    for (file, text) in [
        ("node_modules/pkg/index.js", "x"),
        ("src-tauri/target/debug/app", "bin"),
        ("native/helper/.build/debug/helper", "bin"),
        ("src-tauri/gen/schemas/desktop-schema.json", "{}"),
        ("src-tauri/binaries/agent-browser-aarch64-apple-darwin", "bin"),
    ] {
        let path = wt.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

#[test]
fn declared_patterns_cover_what_is_below_them_and_nothing_else() {
    let declared = parse_declared("# made by the build\nsrc-tauri/gen/\n/src-tauri/binaries/agent-browser-*  # sidecar\n**/.swiftpm/\nsdk/v?/cache\n\n*\n**/*\n../outside/\n.git/\n");
    assert_eq!(declared.len(), 4, "{declared:?}");
    let covered = |entry: &str| declared.iter().any(|declared| declared.covers(entry));
    for entry in ["src-tauri/gen/", "src-tauri/gen/schemas/", "src-tauri/gen/schemas/x.json", "src-tauri/binaries/agent-browser-aarch64-apple-darwin", "native/a/b/.swiftpm/", ".swiftpm/", "sdk/v1/cache", "sdk/v2/cache/more/"] {
        assert!(covered(entry), "{entry} is declared");
    }
    for entry in [".env", "src-tauri/", "src-tauri/generated/", "src-tauri/gen", "other/src-tauri/gen/", "src-tauri/binaries/secret.key", "sdk/v10/cache", ".swiftpm"] {
        assert!(!covered(entry), "{entry} is not declared");
    }
}

/// This repository's own declaration covers every file its build leaves in
/// `src-tauri/binaries` (#696): with the launcher left out, ten of eleven
/// merged workspaces were kept for "ignored local files", agents and all.
#[test]
fn this_repository_declares_what_its_own_build_leaves_in_binaries() {
    let declared = parse_declared(include_str!("../../.terminalx/cleanup"));
    let covered = |entry: &str| declared.iter().any(|declared| declared.covers(entry));
    for entry in [
        "src-tauri/gen/schemas/",
        "src-tauri/binaries/agent-browser-aarch64-apple-darwin",
        "src-tauri/binaries/terminalx-aarch64-apple-darwin",
        "src-tauri/binaries/terminalx-x86_64-apple-darwin.tmp-4242",
        "src-tauri/binaries/.terminalx-launcher",
        "src-tauri/binaries/rustcYxk2Pq/",
    ] {
        assert!(covered(entry), "{entry} is declared");
    }
    for entry in ["src-tauri/binaries/", "src-tauri/binaries/README", "src-tauri/binaries/rustc-notes", ".env"] {
        assert!(!covered(entry), "{entry} is not declared");
    }
}

#[test]
fn build_outputs_the_repository_declares_on_its_default_branch_do_not_keep_a_worktree() {
    let f = Fixture::new();
    let alpha = f.alpha();
    commit_text(&alpha, ".gitignore", "node_modules/\n.env\nlocal.db\ntarget/\n.build/\nsrc-tauri/gen/\n/src-tauri/binaries/agent-browser-*\n");
    commit_text(&alpha, "src-tauri/binaries/README", "sidecars are downloaded here");
    let wt = f.pushed(&alpha, "built");
    build_outputs(&wt);

    // `.build` is known output everywhere; the generated folder and the
    // sidecar are this repository's own, and nothing has declared them yet.
    let found = f.find(&wt);
    assert_eq!(found.verdict, Verdict::IgnoredData);
    assert_eq!(found.ignored_data, vec!["src-tauri/binaries/agent-browser-aarch64-apple-darwin", "src-tauri/gen/"]);
    assert!(found.disposable.contains(&"native/helper/.build/".to_string()) && found.disposable.contains(&"src-tauri/target/".to_string()), "{:?}", found.disposable);
    assert!(found.reason.as_deref().unwrap().contains(DECLARED_FILE), "{:?}", found.reason);

    // A branch cannot declare its own files disposable: only the default branch counts.
    commit_text(&wt, DECLARED_FILE, "src-tauri/gen/\nsrc-tauri/binaries/\n");
    assert_eq!(f.find(&wt).verdict, Verdict::IgnoredData);

    // Declared on main, as the remote has it.
    commit_text(&alpha, DECLARED_FILE, "# Regenerated by `tauri build` and scripts/ensure-agent-browser.mjs\nsrc-tauri/gen/\nsrc-tauri/binaries/agent-browser-*\n");
    let found = f.find(&wt);
    assert_eq!(found.verdict, Verdict::Eligible, "{:?}", found.reason);
    assert!(found.ignored_data.is_empty());

    // Real work still keeps it: an ignored file nobody declared,
    std::fs::write(wt.join(".env"), "SECRET=1").unwrap();
    let found = f.find(&wt);
    assert_eq!((found.verdict, found.ignored_data.clone()), (Verdict::IgnoredData, vec![".env".to_string()]));
    assert_eq!(f.remove_one(f.item(&found)).outcome, Outcome::Skipped);
    assert!(wt.join(".env").exists());
    std::fs::remove_file(wt.join(".env")).unwrap();
    // also one inside an untracked folder that otherwise holds only build output,
    std::fs::write(wt.join("native/helper/.env"), "SECRET=1").unwrap();
    let found = f.find(&wt);
    assert_eq!((found.verdict, found.ignored_data.clone()), (Verdict::IgnoredData, vec!["native/helper/.env".to_string()]));
    std::fs::remove_file(wt.join("native/helper/.env")).unwrap();
    // an untracked file that is not ignored, even inside a declared folder's parent,
    std::fs::write(wt.join("src-tauri/binaries/notes.md"), "mine").unwrap();
    assert_eq!(f.find(&wt).verdict, Verdict::Dirty);
    std::fs::remove_file(wt.join("src-tauri/binaries/notes.md")).unwrap();
    // and a commit no remote has.
    commit(&wt, "local-only.txt");
    assert_eq!(f.find(&wt).verdict, Verdict::Unpushed);
    sh(&wt, &["push", "-q", "origin", "HEAD"]);

    // With nothing but build output left, it is removed without a yes for ignored files.
    let found = f.find(&wt);
    assert_eq!(found.verdict, Verdict::Eligible, "{:?}", found.reason);
    let done = f.remove_one(f.item(&found));
    assert_eq!(done.outcome, Outcome::Removed, "{:?}", done.reason);
    assert!(!wt.exists());
}

#[test]
fn the_declared_list_is_never_read_from_a_branch_that_is_not_known_to_be_the_default() {
    let f = Fixture::new();
    let alpha = f.alpha();
    commit_text(&alpha, ".gitignore", "node_modules/\n.env\nlocal.db\nsrc-tauri/gen/\n");
    commit_text(&alpha, "src-tauri/README", "the app");
    let wt = f.pushed(&alpha, "built");
    std::fs::create_dir_all(wt.join("src-tauri/gen/schemas")).unwrap();
    std::fs::write(wt.join("src-tauri/gen/schemas/desktop-schema.json"), "{}").unwrap();
    assert_eq!(f.find(&wt).ignored_data, vec!["src-tauri/gen/"]);

    // No origin/HEAD and no local main or master: the main directory has an
    // unreviewed branch checked out that declares the folder disposable.
    sh(&alpha, &["branch", "-m", "main", "trunk"]);
    // Git 2.49+ may auto-set origin/HEAD during fetch; clear it so this branch
    // tests an unknown default branch.
    let _ = git::run(&alpha, &["remote", "set-head", "origin", "--delete"]);
    sh(&alpha, &["checkout", "-q", "-b", "feature"]);
    let declared = alpha.join(DECLARED_FILE);
    std::fs::create_dir_all(declared.parent().unwrap()).unwrap();
    std::fs::write(&declared, "src-tauri/gen/\n").unwrap();
    sh(&alpha, &["add", "."]);
    sh(&alpha, &["commit", "-q", "-m", "declare"]);
    assert!(git::run(&alpha, &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).is_err());
    let found = f.find(&wt);
    assert_eq!((found.verdict, found.ignored_data.clone()), (Verdict::IgnoredData, vec!["src-tauri/gen/".to_string()]));

    // The same list, on the branch origin/HEAD names, counts.
    sh(&alpha, &["push", "-q", "origin", "feature:main"]);
    sh(&alpha, &["remote", "set-head", "origin", "main"]);
    assert_eq!(f.find(&wt).verdict, Verdict::Eligible);
}

#[test]
fn live_work_is_never_stopped_or_removed() {
    let f = Fixture::new();
    let alpha = f.alpha();

    let waiting = f.pushed(&alpha, "waiting");
    f.session(&alpha, &waiting, TabStatus::Waiting);
    let running = f.pushed(&alpha, "running");
    f.session(&alpha, &running, TabStatus::InProgress);
    let background = f.pushed(&alpha, "background");
    let quiet = f.session(&alpha, &background, TabStatus::Idle);
    let terminal = f.pushed(&alpha, "terminal");
    let shell_only = f.pushed(&alpha, "shell-only");
    let owned = f.pushed(&alpha, "owned-terminal");
    let owner = f.session(&alpha, &owned, TabStatus::Idle);
    {
        let mut live = f.live.lock().unwrap();
        live.tabs.insert((quiet.id.clone(), quiet.tabs[0].id.clone()));
        live.panes.push(("free-terminal".into(), terminal.join("src")));
        // A session's own shell, opened somewhere else entirely.
        live.panes.push((format!("{}:1", owner.id), f.base.clone()));
    }
    // A process that changed into the worktree, started by nothing the app knows.
    #[cfg(unix)]
    let mut child = std::process::Command::new("sleep").arg("30").current_dir(&shell_only).spawn().unwrap();
    // Windows has no `sleep`: `ping` waits as long, with no console to need.
    #[cfg(windows)]
    let mut child = std::process::Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).current_dir(&shell_only).spawn().unwrap();
    f.live.lock().unwrap().process_dirs = process_dirs();

    let expect = [(&waiting, "waiting for an answer"), (&running, "an agent is running"), (&background, "an agent is running"), (&terminal, "terminal is open"), (&owned, "a terminal is open"), (&shell_only, "process is running")];
    for (path, why) in expect {
        let found = f.find(path);
        assert_eq!(found.verdict, Verdict::Active, "{}", path.display());
        assert!(found.reason.as_deref().unwrap().contains(why), "{:?}", found.reason);
        assert_eq!(f.remove_one(f.item(&found)).outcome, Outcome::Skipped);
        assert!(path.exists());
    }
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(f.events.0.lock().unwrap().is_empty());
}

#[test]
fn what_changed_after_the_preview_is_skipped() {
    let f = Fixture::new();
    let alpha = f.alpha();

    // A file appears.
    let edited = f.pushed(&alpha, "edited");
    let before = f.find(&edited);
    std::fs::write(edited.join("late.txt"), "late").unwrap();
    let done = f.remove_one(f.item(&before));
    assert_eq!(done.outcome, Outcome::Skipped);
    assert!(done.reason.as_deref().unwrap().contains("changed since it was reviewed"), "{:?}", done.reason);

    // A commit is made.
    let committed = f.pushed(&alpha, "committed");
    let before = f.find(&committed);
    commit(&committed, "more.txt");
    sh(&committed, &["push", "-q", "origin", "HEAD"]);
    assert_eq!(f.remove_one(f.item(&before)).outcome, Outcome::Skipped);

    // A session starts in it: it was not among the ones reviewed.
    let joined = f.pushed(&alpha, "joined");
    let before = f.find(&joined);
    let late = f.session(&alpha, &joined, TabStatus::Idle);
    let done = f.remove_one(RemoveItem { delete_sessions: true, ..f.item(&before) });
    assert_eq!(done.outcome, Outcome::Skipped);
    assert_eq!(index::get(&late.id).unwrap(), late);

    // An agent starts working.
    let woke = f.pushed(&alpha, "woke");
    let session = f.session(&alpha, &woke, TabStatus::Idle);
    let before = f.find(&woke);
    f.live.lock().unwrap().tabs.insert((session.id.clone(), session.tabs[0].id.clone()));
    assert_eq!(f.remove_one(f.item(&before)).outcome, Outcome::Skipped);

    for path in [&edited, &committed, &joined, &woke] {
        assert!(path.exists(), "{}", path.display());
    }
}

#[test]
fn deleting_conversations_is_a_separate_choice_and_touches_only_that_worktree() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let gone = f.pushed(&alpha, "gone");
    let kept = f.pushed(&alpha, "kept");
    let doomed = f.session(&alpha, &gone, TabStatus::Idle);
    let neighbour = f.session(&alpha, &kept, TabStatus::Idle);
    let main = f.session(&alpha, &alpha, TabStatus::Idle);

    let done = f.remove_one(RemoveItem { delete_sessions: true, ..f.item(&f.find(&gone)) });
    assert_eq!(done.outcome, Outcome::Removed, "{:?}", done.reason);
    assert_eq!(done.sessions_deleted, vec![doomed.id.clone()]);
    assert!(index::get(&doomed.id).is_err());
    assert!(!crate::store::sessions_dir().unwrap().join(&doomed.id).exists());
    assert_eq!(index::get(&neighbour.id).unwrap(), neighbour);
    assert_eq!(index::get(&main.id).unwrap(), main);
    assert!(crate::store::sessions_dir().unwrap().join(&main.id).exists());
    assert_eq!(f.events.named("session_deleted"), vec![format!("\"{}\"", doomed.id)]);
}

#[test]
fn several_projects_are_cleaned_together_and_one_failure_does_not_stop_the_rest() {
    let mut f = Fixture::new();
    let alpha = f.alpha();
    let beta = f.project("beta");
    f.open(&f.base.join("not-there"), "missing");
    let plain = f.base.join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    f.open(&plain, "plain");

    let a = f.pushed(&alpha, "shared-name");
    let b = f.pushed(&beta, "shared-name");
    let dirty = f.pushed(&beta, "dirty");
    let scanned = f.scan();
    assert_eq!(scanned.iter().map(|project| project.name.as_str()).collect::<Vec<_>>(), vec!["alpha", "beta", "missing", "plain"]);
    assert!(scanned[2].note.is_some() && scanned[3].note.is_some());
    // Each project has its main directory listed as protected, never selectable.
    for project in &scanned[..2] {
        assert_eq!(project.candidates.iter().filter(|candidate| candidate.verdict == Verdict::Protected).count(), 1, "{}", project.name);
    }

    // Narrowed to one project, the others are not read.
    let only = f.with_host(&[], None, |host| scan(host, Some(&[beta.to_string_lossy().into_owned()])).unwrap());
    assert_eq!(only.iter().map(|project| project.name.as_str()).collect::<Vec<_>>(), vec!["beta"]);

    let items = [f.item(&f.find(&a)), f.item(&f.find(&dirty)), f.item(&f.find(&b))];
    std::fs::write(dirty.join("late.txt"), "late").unwrap();
    // A worktree named under the wrong project is not that project's to remove.
    let misfiled = RemoveItem { project_path: alpha.to_string_lossy().into_owned(), ..f.item(&f.find(&b)) };
    assert_eq!(f.remove_one(misfiled).outcome, Outcome::Skipped);
    assert!(b.exists());

    let done = f.remove(&items);
    assert_eq!(done.iter().map(|item| item.outcome).collect::<Vec<_>>(), vec![Outcome::Removed, Outcome::Skipped, Outcome::Removed]);
    assert!(!a.exists() && !b.exists() && dirty.exists());
    assert!(alpha.join("a.txt").exists() && beta.join("a.txt").exists());
}

#[test]
fn a_cloud_host_removes_only_inside_its_workspace_and_never_its_root() {
    let mut f = Fixture::new();
    // The runtime's view: one workspace root holding a repository.
    let root = f.base.join("workspace");
    std::fs::create_dir_all(&root).unwrap();
    f.projects.clear();
    let repo = root.join("repo");
    sh(&f.base, &["clone", "-q", f.base.join("alpha.git").to_str().unwrap(), repo.to_str().unwrap()]);
    sh(&repo, &["config", "user.email", "t@example.com"]);
    sh(&repo, &["config", "user.name", "T"]);
    f.open(&repo, "repo");
    let inside = f.pushed(&repo, "inside");
    let outside = f.base.join("outside");
    sh(&repo, &["worktree", "add", "-q", "-b", "elsewhere", outside.to_str().unwrap(), "origin/main"]);

    let protected = [root.clone()];
    let scanned = f.with_host(&protected, Some(&root), |host| scan(host, None).unwrap());
    let of = |path: &Path| scanned[0].candidates.iter().find(|candidate| Path::new(&candidate.path) == path).unwrap().clone();
    assert_eq!(of(&repo).verdict, Verdict::Protected);
    assert_eq!(of(&inside).verdict, Verdict::Eligible);
    assert_eq!(of(&outside).verdict, Verdict::Unverifiable);

    // A path that belongs to another host (the desktop's project) is not interpreted here.
    let local = f.alpha();
    let foreign = RemoveItem { project_path: local.to_string_lossy().into_owned(), path: local.join(".raccoon/worktrees/x").to_string_lossy().into_owned(), token: "t".into(), delete_sessions: false, accept_ignored: false, estimated_bytes: None, archive_failure: None };
    let items = [f.item(&of(&inside)), f.item(&of(&outside)), f.item(&of(&repo)), foreign, RemoveItem { path: root.to_string_lossy().into_owned(), ..f.item(&of(&inside)) }];
    let done = f.with_host(&protected, Some(&root), |host| remove(host, &*f.events, &items, Watch::default()));
    assert_eq!(done.iter().map(|item| item.outcome).collect::<Vec<_>>(), vec![Outcome::Removed, Outcome::Skipped, Outcome::Skipped, Outcome::Skipped, Outcome::Skipped]);
    assert!(!inside.exists() && outside.exists() && repo.join("a.txt").exists() && local.join("a.txt").exists());
}

#[test]
fn a_retry_after_a_partial_removal_reconciles_without_removing_more() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let wt = f.pushed(&alpha, "half-done");
    let mut session = f.session(&alpha, &wt, TabStatus::Idle);
    session.set_checkout_root(wt.to_str());
    index::update_session(&session.id, |entry| { *entry = session.clone(); Ok(()) }).unwrap();
    let mut companion = f.session(&alpha, &wt, TabStatus::Idle);
    companion.worktree_name = None;
    companion.set_checkout_root(wt.to_str());
    index::update_session(&companion.id, |entry| { *entry = companion.clone(); Ok(()) }).unwrap();
    let main = f.session(&alpha, &alpha, TabStatus::Idle);
    let item = f.item(&f.find(&wt));
    // The first attempt removed the worktree and died before its sessions were filed.
    sh(&alpha, &["worktree", "remove", wt.to_str().unwrap()]);

    let done = f.remove_one(RemoveItem { delete_sessions: true, ..item.clone() });
    assert_eq!(done.outcome, Outcome::AlreadyRemoved, "{:?}", done.reason);
    assert_eq!(done.freed_bytes, 0);
    // Its conversation is kept even though deletion was asked for: nothing was reviewed this time.
    assert_eq!(done.sessions_kept, vec![session.id.clone(), companion.id.clone()]);
    assert!(index::get(&companion.id).unwrap().worktree_removed);
    assert!(index::get(&session.id).unwrap().worktree_removed);
    assert_eq!(index::get(&main.id).unwrap(), main);

    // And once more: there is nothing left to do, and that is not called a removal.
    let again = f.remove_one(item);
    assert_eq!(again.outcome, Outcome::Skipped);
    assert!(again.sessions_kept.is_empty());
    assert_eq!(index::get(&main.id).unwrap(), main);
    assert!(alpha.join("a.txt").exists());
}

/// Finishing a removal that was cut short stops the agents of the sessions
/// it files under the project first (#696): one left running would work on
/// from the project's own checkout. One that cannot be stopped keeps its
/// session where it was.
#[test]
fn a_reconciled_removal_stops_its_sessions_agents_before_filing_them() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let wt = f.pushed(&alpha, "cut-short");
    let mut session = f.session(&alpha, &wt, TabStatus::Idle);
    session.set_checkout_root(wt.to_str());
    index::update_session(&session.id, |entry| { *entry = session.clone(); Ok(()) }).unwrap();
    let main = f.session(&alpha, &alpha, TabStatus::Idle);
    let item = f.item(&f.find(&wt));
    sh(&alpha, &["worktree", "remove", wt.to_str().unwrap()]);

    *f.refuse_stop.lock().unwrap() = Some("Agent exit could not be confirmed.".into());
    let refused = f.remove_one(item.clone());
    assert_eq!(refused.outcome, Outcome::Failed, "{:?}", refused.reason);
    assert!(refused.reason.as_deref().unwrap().contains("Agent exit could not be confirmed."), "{:?}", refused.reason);
    assert_eq!(index::get(&session.id).unwrap(), session, "left as it was");

    *f.refuse_stop.lock().unwrap() = None;
    let done = f.remove_one(item);
    assert_eq!(done.outcome, Outcome::AlreadyRemoved, "{:?}", done.reason);
    assert_eq!(*f.stopped.lock().unwrap(), std::slice::from_ref(&session.id), "only the sessions filed, and only once filed");
    assert!(index::get(&session.id).unwrap().worktree_removed);
    assert_eq!(index::get(&main.id).unwrap(), main);
}

#[test]
fn a_folder_that_went_missing_is_not_taken_for_a_removed_worktree() {
    let f = Fixture::new();
    let alpha = f.alpha();
    // Moved aside (or on a volume that is not mounted): git still lists it.
    let wt = f.pushed(&alpha, "moved-aside");
    let session = f.session(&alpha, &wt, TabStatus::Idle);
    let item = f.item(&f.find(&wt));
    std::fs::rename(&wt, f.base.join("aside")).unwrap();
    let done = f.remove_one(item);
    assert_eq!(done.outcome, Outcome::Skipped, "{:?}", done.reason);
    assert_eq!(index::get(&session.id).unwrap(), session);
    assert!(git::run(&alpha, &["worktree", "list", "--porcelain"]).unwrap().contains("moved-aside"), "git's record of it is left alone");

    // A made-up path is not reported as removed, and a session in a deleted
    // subfolder of the main directory is not refiled by naming that folder.
    let gone = alpha.join("deleted-subfolder");
    let inside = f.session(&alpha, &alpha, TabStatus::Idle);
    index::update_session(&inside.id, |entry| {
        entry.cwd = gone.to_string_lossy().into_owned();
        Ok(())
    })
    .unwrap();
    let inside = index::get(&inside.id).unwrap();
    for path in [gone.clone(), f.base.join("never-existed")] {
        let forged = RemoveItem { project_path: alpha.to_string_lossy().into_owned(), path: path.to_string_lossy().into_owned(), token: "forged".into(), delete_sessions: true, accept_ignored: true, estimated_bytes: None, archive_failure: None };
        assert_eq!(f.remove_one(forged).outcome, Outcome::Skipped);
    }
    assert_eq!(index::get(&inside.id).unwrap(), inside);
    assert!(f.events.0.lock().unwrap().is_empty());
}

#[test]
fn a_worktree_that_holds_another_checkout_is_never_removed() {
    let f = Fixture::new();
    let alpha = f.alpha();
    std::fs::write(alpha.join(".gitignore"), "node_modules/\n.env\nlocal.db\ntarget/\n.claude/\n").unwrap();
    sh(&alpha, &["commit", "-qam", "ignore more"]);
    sh(&alpha, &["push", "-q", "origin", "main"]);

    // Another worktree of the same repository, under an ignored folder, with unsaved work.
    let outer = f.pushed(&alpha, "outer");
    let inner = outer.join("target/inner");
    sh(&alpha, &["worktree", "add", "-q", "-b", "inner", inner.to_str().unwrap(), "main"]);
    std::fs::write(inner.join("unsaved.txt"), "unsaved").unwrap();
    assert_eq!(git::run(&outer, &["status", "--porcelain"]).unwrap().trim(), "", "git sees nothing wrong with the outer one");
    let found = f.find(&outer);
    assert_eq!(found.verdict, Verdict::Protected);
    assert!(found.reason.as_deref().unwrap().contains("contains another worktree"), "{:?}", found.reason);
    assert_eq!(f.remove_one(RemoveItem { accept_ignored: true, ..f.item(&found) }).outcome, Outcome::Skipped);
    assert!(inner.join("unsaved.txt").exists());

    // A separate clone inside an ignored folder that would otherwise be disposable.
    let holder = f.pushed(&alpha, "holder");
    let clone = holder.join("node_modules/vendored/clone");
    std::fs::create_dir_all(&clone).unwrap();
    sh(&clone, &["init", "-q"]);
    std::fs::write(clone.join("work.txt"), "work").unwrap();
    let found = f.find(&holder);
    assert_eq!(found.verdict, Verdict::Unverifiable);
    assert!(found.reason.as_deref().unwrap().contains("holds another Git checkout"), "{:?}", found.reason);
    assert_eq!(f.remove_one(RemoveItem { accept_ignored: true, ..f.item(&found) }).outcome, Outcome::Skipped);
    assert!(clone.join("work.txt").exists());
}

#[test]
fn a_size_estimate_can_be_stopped_and_measures_only_worktrees() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let wt = f.pushed(&alpha, "sized");
    std::fs::write(wt.join("big.bin"), vec![0u8; 64 * 1024]).unwrap();
    let jobs = Jobs::default();
    let project = alpha.to_string_lossy().into_owned();
    f.with_host(&[], None, |host| {
        let size = estimate_size(host, &jobs, "a", &project, wt.to_str().unwrap()).unwrap();
        assert!(size.unwrap() >= 64 * 1024);
        assert!(estimate_size(host, &jobs, "a", &project, f.base.to_str().unwrap()).is_err());
        assert!(estimate_size(host, &jobs, "a", f.base.to_str().unwrap(), wt.to_str().unwrap()).is_err());
    });
    let stop = jobs.start("peer:1");
    jobs.cancel("peer:");
    assert_eq!(walk_size(&wt, &stop), None);
    assert!(wt.join("big.bin").exists());
}

/// What a removal reported, one word per event: `started 0`, `checking 0`, `removed 0`.
fn told(progress: &[Progress]) -> Vec<String> {
    progress
        .iter()
        .map(|progress| match progress {
            Progress::Started { index, .. } => format!("started {index}"),
            Progress::Step { index, step, .. } => format!("{} {index}", serde_json::to_value(step).unwrap().as_str().unwrap()),
            Progress::Finished { index, result, .. } => format!("{} {index}", serde_json::to_value(result.outcome).unwrap().as_str().unwrap()),
        })
        .collect()
}

#[test]
fn a_removal_reports_each_worktree_in_order_as_it_goes() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let first = f.pushed(&alpha, "first");
    let changed = f.pushed(&alpha, "changed");
    let last = f.pushed(&alpha, "last");
    f.session(&alpha, &last, TabStatus::Idle);
    // The second one changes after the review; the third was measured by it.
    let items = [f.item(&f.find(&first)), f.item(&f.find(&changed)), RemoveItem { estimated_bytes: Some(4_096), ..f.item(&f.find(&last)) }];
    std::fs::write(changed.join("late.txt"), "late").unwrap();

    // Each worktree is finished, and said to be, before the next is touched.
    let on = |progress: &Progress| {
        if let Progress::Finished { index: 0, result, .. } = progress {
            assert_eq!(result.outcome, Outcome::Removed);
            assert!(!first.exists() && last.exists(), "the first is gone and the last not yet started");
        }
    };
    let (done, progress) = f.remove_watched(&items, None, &on);
    assert_eq!(
        told(&progress),
        ["started 0", "measuring 0", "checking 0", "removing 0", "sessions 0", "removed 0", "started 1", "measuring 1", "checking 1", "skipped 1", "started 2", "checking 2", "removing 2", "sessions 2", "removed 2"]
    );
    // What was reported for each is what the call returns for it.
    let finished: Vec<&ItemResult> = progress.iter().filter_map(|progress| if let Progress::Finished { result, .. } = progress { Some(result) } else { None }).collect();
    assert_eq!(finished, done.iter().collect::<Vec<_>>());
    assert!(progress.iter().all(|progress| matches!(progress, Progress::Started { total: 3, .. } | Progress::Step { total: 3, .. } | Progress::Finished { total: 3, .. })));
    assert_eq!(serde_json::to_value(&progress[0]).unwrap(), serde_json::json!({ "kind": "started", "index": 0, "total": 3, "projectPath": items[0].project_path, "path": items[0].path }));
    assert_eq!(serde_json::to_value(&progress[1]).unwrap(), serde_json::json!({ "kind": "step", "index": 0, "total": 3, "path": items[0].path, "step": "measuring" }));
    assert_eq!(serde_json::to_value(&progress[5]).unwrap()["result"]["outcome"], "removed");

    // A walk of the tree is exact; the review's figure is passed on as the estimate it is.
    assert!(done[0].freed_bytes > 0 && !done[0].freed_estimated);
    assert_eq!((done[2].freed_bytes, done[2].freed_estimated), (4_096, true));
    assert_eq!((done[1].freed_bytes, done[1].freed_estimated), (0, false));
    assert!(!first.exists() && changed.exists() && !last.exists());
}

#[test]
fn a_removal_told_to_stop_finishes_the_worktree_it_is_on_and_leaves_the_rest() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let paths = [f.pushed(&alpha, "one"), f.pushed(&alpha, "two"), f.pushed(&alpha, "three")];
    let items: Vec<RemoveItem> = paths.iter().map(|path| f.item(&f.find(path))).collect();
    let stop = AtomicBool::new(false);
    // Told to stop while git is removing the first: that one is not interrupted.
    let on = |progress: &Progress| {
        if matches!(progress, Progress::Step { index: 0, step: Step::Removing, .. }) {
            stop.store(true, Ordering::SeqCst);
        }
    };
    let (done, progress) = f.remove_watched(&items, Some(&stop), &on);
    assert_eq!(done.iter().map(|item| item.outcome).collect::<Vec<_>>(), [Outcome::Removed, Outcome::Skipped, Outcome::Skipped]);
    assert_eq!(done[1].reason.as_deref(), Some(STOPPED));
    assert_eq!(told(&progress), ["started 0", "measuring 0", "checking 0", "removing 0", "sessions 0", "removed 0", "skipped 1", "skipped 2"]);
    assert!(!paths[0].exists() && paths[1].join("two.txt").exists() && paths[2].join("three.txt").exists());
    // Nothing of the first is left half done, and the others are as they were reviewed.
    assert!(!git::list_worktrees(&alpha).unwrap().iter().any(|(path, _)| Path::new(path) == paths[0]));
    assert_eq!(f.find(&paths[1]).token, items[1].token);

    // Stopping is per removal: the next one runs as usual.
    let (again, _) = f.remove_watched(&items[1..], None, &|_| {});
    assert_eq!(again.iter().map(|item| item.outcome).collect::<Vec<_>>(), [Outcome::Removed, Outcome::Removed]);
}

#[test]
fn bulk_archive_runs_every_hook_and_keeps_failures_for_separate_confirmation() {
    let f = Fixture::new();
    let project = crate::store::projects::add(f.alpha().to_str().unwrap()).unwrap();
    crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
        scripts: Some(crate::store::projects::RepositoryScripts { setup: String::new(), archive: "case $TERMINALX_BRANCH in *fails*) exit 23;; esac\nexit 0".into(), archive_timeout_minutes: None }), ..Default::default()
    }).unwrap();
    let fails = f.worktree(&f.alpha(), "fails");
    let succeeds = f.worktree(&f.alpha(), "succeeds");
    let items = [f.item(&f.find(&fails)), f.item(&f.find(&succeeds))];
    let terminals = Arc::new(crate::pty::Terminals::new());
    let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
    let remove_with_archive = |items: &[RemoveItem]| f.with_host(&[], None, |host| {
        let host = Host { archive: Some(crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false }), ..*host };
        remove(&host, &*sink, items, Watch::default())
    });
    let results = remove_with_archive(&items);
    assert_eq!(results[0].outcome, Outcome::Failed);
    let failure = results[0].archive_failure.as_ref().unwrap();
    assert_eq!(failure.code, Some(23));
    assert!(fails.exists());
    assert_eq!(results[1].outcome, Outcome::Removed, "{:?}", results[1]);
    assert!(!succeeds.exists());
    let retry = RemoveItem { archive_failure: Some(failure.token.clone()), ..f.item(&f.find(&fails)) };
    assert_eq!(remove_with_archive(&[retry])[0].outcome, Outcome::Removed);
    assert!(!fails.exists());
    terminals.kill_all();
}

#[test]
fn archive_changes_are_checked_again_before_bulk_removal() {
    let f = Fixture::new();
    let project = crate::store::projects::add(f.alpha().to_str().unwrap()).unwrap();
    crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
        scripts: Some(crate::store::projects::RepositoryScripts { setup: String::new(), archive: "echo keep > new-file".into(), archive_timeout_minutes: None }), ..Default::default()
    }).unwrap();
    let tree = f.worktree(&f.alpha(), "changes");
    let item = f.item(&f.find(&tree));
    let terminals = Arc::new(crate::pty::Terminals::new());
    let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
    let results = f.with_host(&[], None, |host| {
        let host = Host { archive: Some(crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false }), ..*host };
        remove(&host, &*sink, &[item], Watch::default())
    });
    assert_eq!(results[0].outcome, Outcome::Skipped);
    assert!(tree.join("new-file").exists());
    terminals.kill_all();
}

#[cfg(unix)]
#[test]
fn a_pull_request_created_during_the_archive_hook_keeps_the_worktree_and_its_conversations() {
    let f = Fixture::new();
    let tree = f.worktree(&f.alpha(), "pending");
    let session = f.session(&f.alpha(), &tree, TabStatus::Idle);
    let item = f.item(&f.find(&tree));
    // GitHub accepted a create from this worktree while its archive hook ran,
    // and the read-back failed: only the pending record says a PR is open.
    let pending = serde_json::json!([{
        "session": session.id,
        "checkout": { "path": canonical(&tree), "git_dir": tree.join(".git"), "directory": [0, 0], "admin": [0, 0] },
        "branch": "feature/pr", "base": "main", "head": "0000000", "url": "https://github.test/octo/repo/pull/7",
    }]);
    let staged = f.base.join("pending.json");
    std::fs::write(&staged, serde_json::to_vec(&pending).unwrap()).unwrap();
    let record = crate::store::root().unwrap().join("pending-machine-pr-creations.json");
    let marker = f.base.join("hook-ran");
    let project = crate::store::projects::add(f.alpha().to_str().unwrap()).unwrap();
    crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
        scripts: Some(crate::store::projects::RepositoryScripts {
            setup: String::new(),
            archive: format!("cp '{}' '{}' && touch '{}'", staged.display(), record.display(), marker.display()),
            archive_timeout_minutes: None,
        }), ..Default::default()
    }).unwrap();
    let terminals = Arc::new(crate::pty::Terminals::new());
    let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
    let results = f.with_host(&[], None, |host| {
        let host = Host { archive: Some(crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false }), ..*host };
        remove(&host, &*sink, &[RemoveItem { delete_sessions: true, ..item }], Watch::default())
    });
    terminals.kill_all();
    assert!(marker.exists(), "the archive hook ran");
    assert_eq!(results[0].outcome, Outcome::Skipped, "{:?}", results[0]);
    assert_eq!(results[0].reason.as_deref(), Some("Verify the pull request at https://github.test/octo/repo/pull/7 before removing this workspace."));
    assert!(tree.is_dir());
    assert!(index::get(&session.id).is_ok());
    let candidate = f.find(&tree);
    assert_eq!(candidate.verdict, Verdict::Unverifiable);
    assert!(candidate.reason.unwrap().contains("pull/7"));
}

#[test]
fn removal_wire_format_preserves_archive_consent_and_omits_absent_receipts() {
    let old = serde_json::json!({ "projectPath": "/p", "path": "/p/tree", "token": "review" });
    let mut item: RemoveItem = serde_json::from_value(old).unwrap();
    assert!(serde_json::to_value(&item).unwrap().get("archiveFailure").is_none());
    item.archive_failure = Some("failed-run".into());
    let wire = serde_json::to_value(&item).unwrap();
    assert_eq!(wire["archiveFailure"], "failed-run");
    assert_eq!(serde_json::from_value::<RemoveItem>(wire).unwrap().archive_failure.as_deref(), Some("failed-run"));
}

#[test]
fn archive_may_remove_reviewed_ignored_data_but_cannot_add_new_ignored_data() {
    let f = Fixture::new();
    let project = crate::store::projects::add(f.alpha().to_str().unwrap()).unwrap();
    let save = |script: &str| crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
        scripts: Some(crate::store::projects::RepositoryScripts { setup: String::new(), archive: script.into(), archive_timeout_minutes: None }), ..Default::default()
    }).unwrap();
    let shrinks = f.worktree(&f.alpha(), "shrinks");
    std::fs::write(shrinks.join(".env"), "local-data").unwrap();
    std::fs::create_dir(shrinks.join("node_modules")).unwrap();
    std::fs::write(shrinks.join("node_modules/package"), "build-output").unwrap();
    let mut item = f.item(&f.find(&shrinks));
    item.accept_ignored = true;
    let terminals = Arc::new(crate::pty::Terminals::new());
    let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
    let run = |item: RemoveItem| f.with_host(&[], None, |host| {
        let host = Host { archive: Some(crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false }), ..*host };
        remove(&host, &*sink, &[item], Watch::default())
    });
    save("rm -f .env; rm -rf node_modules");
    assert_eq!(run(item)[0].outcome, Outcome::Removed);
    assert!(!shrinks.exists());
    let grows = f.worktree(&f.alpha(), "grows");
    save("echo new-local-data > .env");
    assert_eq!(run(f.item(&f.find(&grows)))[0].outcome, Outcome::Skipped);
    assert!(grows.join(".env").exists());
    terminals.kill_all();
}

#[test]
fn cleanup_refuses_a_parent_with_an_unidentified_pruned_legacy_checkout() {
    let fixture = Fixture::new();
    let project = fixture.alpha();
    let parent = fixture.worktree(&project, "parent-legacy");
    let nested = parent.join("nested");
    sh(&project, &["worktree", "add", "-q", "-b", "nested-legacy", nested.to_str().unwrap()]);
    let sub = nested.join("src");
    std::fs::create_dir(&sub).unwrap();
    let legacy = fixture.session(&project, &sub, TabStatus::Idle);
    let companion = fixture.session(&project, &nested, TabStatus::Idle);
    std::fs::remove_dir_all(&nested).unwrap();
    sh(&project, &["worktree", "prune"]);
    // Recreated ordinary directories resolve through Git to the parent.
    std::fs::create_dir_all(&sub).unwrap();
    assert_eq!(crate::paths::canonicalize(git::run(&sub, &["rev-parse", "--show-toplevel"]).unwrap().trim()).unwrap(), crate::paths::canonicalize(&parent).unwrap());
    let candidate = fixture.find(&parent);
    assert_eq!(candidate.verdict, Verdict::Unverifiable);
    assert!(candidate.reason.as_deref().unwrap().contains("Cannot establish the checkout"));
    let result = fixture.remove(&[fixture.item(&candidate)]);
    assert_eq!(result[0].outcome, Outcome::Skipped);
    assert!(parent.exists());
    assert!(index::get(&legacy.id).is_ok());
    assert!(index::get(&companion.id).is_ok());
}

#[test]
fn cleanup_does_not_reconcile_an_unidentified_pruned_shared_checkout() {
    let fixture = Fixture::new();
    let project = fixture.alpha();
    let root = fixture.worktree(&project, "shared-legacy");
    let sub = root.join("src");
    std::fs::create_dir(&sub).unwrap();
    let fork = fixture.session(&project, &sub, TabStatus::Idle);
    let companion = fixture.session(&project, &root, TabStatus::Idle);
    let item = fixture.item(&fixture.find(&root));
    std::fs::remove_dir_all(&root).unwrap();
    sh(&project, &["worktree", "prune"]);
    let result = fixture.remove(&[item]);
    assert_eq!(result[0].outcome, Outcome::Skipped);
    assert!(result[0].reason.as_deref().unwrap().contains("Cannot establish the checkout"));
    assert!(index::get(&fork.id).is_ok());
    assert!(index::get(&companion.id).is_ok());
    assert!(fixture.stopped.lock().unwrap().is_empty());
}

#[test]
fn swarm_worktrees_are_surfaced_sized_and_removable_in_bulk_cleanup() {
    let f = Fixture::new();
    let alpha = f.alpha();
    let swarms_root = crate::store::root().unwrap().join("swarms");
    let mgr = crate::swarm_board::SwarmManager::with_root(swarms_root).unwrap();
    let swarm = mgr.create_swarm("Auth refactor", "Split auth", alpha.to_string_lossy()).unwrap();

    // Clean idle worker worktree + working worker worktree.
    let idle_worker = mgr
        .add_worker(&swarm.swarm_id, "worker-idle", "Worker", "m", crate::swarm_board::SwarmWorkspaceMode::Branch, "Idle slice", None)
        .unwrap();
    mgr.update_member_state(&swarm.swarm_id, "worker-idle", crate::swarm_board::SwarmMemberState::Waiting)
        .unwrap();
    let working_worker = mgr
        .add_worker(&swarm.swarm_id, "worker-busy", "Worker", "m", crate::swarm_board::SwarmWorkspaceMode::Branch, "Busy slice", None)
        .unwrap();
    mgr.update_member_state(&swarm.swarm_id, "worker-busy", crate::swarm_board::SwarmMemberState::Working)
        .unwrap();

    let idle_wt = canonical(Path::new(idle_worker.worktree_path.as_deref().unwrap()));
    let busy_wt = canonical(Path::new(working_worker.worktree_path.as_deref().unwrap()));
    std::fs::create_dir_all(idle_wt.join("node_modules/pkg")).unwrap();
    std::fs::write(idle_wt.join("node_modules/pkg/index.js"), "x".repeat(4096)).unwrap();

    let idle_cand = f.find(&idle_wt);
    assert_eq!(idle_cand.verdict, Verdict::Eligible);
    assert_eq!(idle_cand.swarm_id.as_deref(), Some(swarm.swarm_id.as_str()));
    assert_eq!(idle_cand.swarm_title.as_deref(), Some("Auth refactor"));

    let busy_cand = f.find(&busy_wt);
    assert_eq!(busy_cand.verdict, Verdict::Active);
    assert_eq!(busy_cand.swarm_id.as_deref(), Some(swarm.swarm_id.as_str()));

    let size = f.with_host(&[], None, |host| {
        estimate_size(host, Jobs::sizes(), "swarm-size", &idle_cand.project_path, &idle_cand.path).unwrap()
    });
    assert!(size.unwrap_or(0) >= 4096);

    let done = f.remove_one(f.item(&idle_cand));
    assert_eq!(done.outcome, Outcome::Removed);
    assert!(!idle_wt.exists());
    // Ephemeral swarm branch is cleaned up too.
    let swarm_branch = crate::swarm_board::swarm_branch_name(&swarm.swarm_id, "worker-idle");
    assert!(git::run(&alpha, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{swarm_branch}")]).is_err());
    // Busy worker worktree stays untouched.
    assert!(busy_wt.exists());
}

#[test]
fn swarm_worktrees_from_closed_projects_are_still_surfaced_and_removable() {
    let mut f = Fixture::new();
    let closed_repo = f.project("closed-repo");
    // Remove closed-repo from open projects to simulate an archived/closed project.
    f.projects.retain(|p| canonical(Path::new(&p.path)) != canonical(&closed_repo));

    let swarms_root = crate::store::root().unwrap().join("swarms");
    let mgr = crate::swarm_board::SwarmManager::with_root(swarms_root).unwrap();
    let swarm = mgr.create_swarm("Old migration", "Migrate", closed_repo.to_string_lossy()).unwrap();
    let worker = mgr
        .add_worker(&swarm.swarm_id, "worker-old", "Worker", "m", crate::swarm_board::SwarmWorkspaceMode::Branch, "Slice", None)
        .unwrap();
    mgr.update_member_state(&swarm.swarm_id, "worker-old", crate::swarm_board::SwarmMemberState::Waiting)
        .unwrap();
    let wt = canonical(Path::new(worker.worktree_path.as_deref().unwrap()));

    let cand = f.find(&wt);
    assert_eq!(cand.verdict, Verdict::Eligible);
    assert_eq!(cand.swarm_id.as_deref(), Some(swarm.swarm_id.as_str()));
    assert_eq!(cand.swarm_title.as_deref(), Some("Old migration"));

    let sized = f.with_host(&[], None, |host| {
        estimate_size(host, Jobs::sizes(), "closed-swarm", &cand.project_path, &cand.path).unwrap()
    });
    assert!(sized.is_some());

    let done = f.remove_one(f.item(&cand));
    assert_eq!(done.outcome, Outcome::Removed);
    assert!(!wt.exists());
}

/// Another way to reach a folder: a symlink, or on Windows a junction, which needs no privilege.
fn link_folder(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    crate::win::fs::junction(link, target).unwrap();
}
