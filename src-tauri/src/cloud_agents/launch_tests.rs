use std::process::Command;
use std::sync::Mutex;

use super::*;

/// The server's side of §19.3, enough to drive the launcher: one intent,
/// claimed by incarnation, settled once.
struct FakeApi {
    intent: Mutex<Option<Claim>>,
    state: Mutex<String>,
    claimed_by: Mutex<Option<String>>,
    phases: Mutex<Vec<String>>,
    completions: Mutex<Vec<Outcome>>,
    fail_complete: Mutex<u32>,
    /// The user cancels just before this phase is reported.
    cancel_at: Mutex<Option<&'static str>>,
    /// The plan the server sends when there is no prompt to deliver.
    checkout: Mutex<Option<CheckoutPlan>>,
    /// Every checkout report received.
    reports: Mutex<Vec<Vec<CheckoutResult>>>,
}

impl FakeApi {
    fn new(claim: Option<Claim>) -> Arc<Self> {
        Arc::new(Self {
            intent: Mutex::new(claim),
            state: Mutex::new("pending".into()),
            claimed_by: Mutex::new(None),
            phases: Mutex::new(Vec::new()),
            completions: Mutex::new(Vec::new()),
            fail_complete: Mutex::new(0),
            cancel_at: Mutex::new(None),
            checkout: Mutex::new(None),
            reports: Mutex::new(Vec::new()),
        })
    }
}

impl LaunchApi for FakeApi {
    fn claim(&self, incarnation: &str) -> Result<Claimed, CallError> {
        let checkout = self.checkout.lock().unwrap().clone();
        let Some(mut claim) = self.intent.lock().unwrap().clone() else { return Ok(Claimed { launch: None, checkout }) };
        let mut state = self.state.lock().unwrap();
        let mut claimed_by = self.claimed_by.lock().unwrap();
        match state.as_str() {
            "pending" => {
                *state = "claimed".into();
                *claimed_by = Some(incarnation.into());
                claim.state = "deliver".into();
            }
            "claimed" if claimed_by.as_deref() == Some(incarnation) => {
                claim.state = "deliver".into();
                claim.redelivery = true;
            }
            "claimed" => {
                *state = "outcome-unknown".into();
                claim.state = "outcome-unknown".into();
                claim.prompt = None;
            }
            settled => {
                claim.state = settled.into();
                claim.prompt = None;
            }
        }
        // As the server: never next to a prompt being delivered.
        let checkout = if claim.state == "deliver" { None } else { checkout };
        Ok(Claimed { launch: Some(claim), checkout })
    }

    fn report_checkout(&self, results: &[CheckoutResult]) -> Result<(), CallError> {
        self.reports.lock().unwrap().push(results.to_vec());
        Ok(())
    }

    fn phase(&self, _launch_id: &str, phase: &str) -> Result<Option<String>, CallError> {
        self.phases.lock().unwrap().push(phase.into());
        let mut state = self.state.lock().unwrap();
        if *self.cancel_at.lock().unwrap() == Some(phase) {
            *state = "canceled".into();
        }
        Ok((*state != "claimed").then(|| state.clone()))
    }

    fn complete(&self, _launch_id: &str, outcome: &Outcome) -> Result<Completed, CallError> {
        let mut failing = self.fail_complete.lock().unwrap();
        if *failing > 0 {
            *failing -= 1;
            return Err(CallError::Transient(anyhow!("lost response")));
        }
        self.completions.lock().unwrap().push(outcome.clone());
        let mut state = self.state.lock().unwrap();
        if *state == "claimed" {
            *state = outcome.outcome.clone();
            Ok(Completed::Settled(state.clone()))
        } else if *state == outcome.outcome {
            Ok(Completed::Settled(state.clone()))
        } else {
            Ok(Completed::Conflict(state.clone()))
        }
    }
}

#[derive(Default)]
struct FakeStarter {
    starts: Mutex<Vec<(PathBuf, String, Option<String>)>>,
    unavailable: bool,
    /// Die mid-start: the prompt may or may not have been sent.
    panic: bool,
    /// The tab is created, then typing the prompt fails.
    send_fails: bool,
    signed_out: bool,
}

impl Starter for FakeStarter {
    fn available(&self, _agent: &str) -> bool {
        !self.unavailable
    }

    fn sign_in_required(&self, _agent: &str) -> bool {
        self.signed_out
    }

    fn start(&self, cwd: &Path, claim: &Claim, title: &str) -> Result<(String, String), StartError> {
        if self.panic {
            panic!("the runtime died while starting the agent");
        }
        if self.send_fails {
            return Err(StartError::SendFailed { session_id: "session-1".into(), tab_id: "tab-1".into(), error: anyhow!("pty write failed") });
        }
        self.starts.lock().unwrap().push((cwd.to_path_buf(), title.to_string(), claim.prompt.as_ref().map(|p| p.to_string())));
        Ok(("session-1".into(), "tab-1".into()))
    }
}

fn claim(repositories: Vec<Repository>) -> Claim {
    Claim {
        launch_id: "launch_1".into(),
        state: "deliver".into(),
        redelivery: false,
        work_branch: "terminalx/fix-login-3f9a2c1b7d4e".into(),
        title: Some("Fix the login".into()),
        agent: "claude".into(),
        model: Some("sonnet".into()),
        effort: None,
        mode: Some("acceptEdits".into()),
        prompt: Some("Fix the login\nand add a test".into()),
        repositories,
        native_codex: false,
    }
}

fn make(dir: &Path, api: Arc<FakeApi>, starter: Arc<FakeStarter>, incarnation: &str) -> Launcher {
    Launcher {
        api,
        starter,
        checkout: Arc::new(GitCheckout::default()),
        store: Store::open(dir),
        incarnation: incarnation.into(),
        root: dir.join("workspace"),
        cancel_poll: CANCEL_POLL,
        clone_retry: Vec::new(),
    }
}

#[test]
fn launch_refuses_an_unlisted_claude_model_before_creating_or_sending() {
    crate::harness::claude::models::with_test_models(json!({ "response": { "models": [{ "value": "sonnet", "resolvedModel": "claude-sonnet-5" }] } }), || {
        for (model, accepted) in [("claude-sonnet-9", false), ("sonnet", true), ("claude-sonnet-5", true)] {
            let dir = tempfile::tempdir().unwrap();
            let mut intent = claim(Vec::new());
            intent.model = Some(model.into());
            let api = FakeApi::new(Some(intent));
            let starter = Arc::new(FakeStarter::default());
            let launcher = make(dir.path(), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");
            launcher.pass().unwrap();
            let outcomes = api.completions.lock().unwrap();
            assert_eq!(outcomes[0].outcome, if accepted { "started" } else { "failed" });
            assert_eq!(starter.starts.lock().unwrap().len(), usize::from(accepted));
            if !accepted {
                assert_eq!(outcomes[0].category.as_deref(), Some("agent-model-unavailable"));
                assert!(!launcher.root.exists(), "no repository or session is created");
            }
        }
    });
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// A bare remote with `main` and `feature`, cloned to `path` on `main`.
fn repository(root: &Path, name: &str) -> Repository {
    let remote = root.join(format!("{name}.git"));
    let seed = root.join(format!("{name}-seed"));
    std::fs::create_dir_all(&seed).unwrap();
    git(root, &["init", "-q", "--bare", remote.to_str().unwrap()]);
    git(&seed, &["init", "-q"]);
    std::fs::write(seed.join("README.md"), format!("{name}\n")).unwrap();
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-qm", "init"]);
    git(&seed, &["switch", "-qc", "feature"]);
    std::fs::write(seed.join("FEATURE.md"), "feature\n").unwrap();
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-qm", "feature"]);
    git(&seed, &["push", "-q", remote.to_str().unwrap(), "main", "feature"]);
    let path = root.join("repos").join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    git(root, &["clone", "-q", "-b", "main", remote.to_str().unwrap(), path.to_str().unwrap()]);
    Repository { owner: "acme".into(), name: name.into(), path: path.to_string_lossy().into_owned(), base_ref: None, clone: None }
}

#[cfg(unix)]
#[test]
fn launches_once_on_the_work_branch_of_every_repository() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = repository(dir.path(), "app");
    app.base_ref = Some("feature".into());
    let lib = repository(dir.path(), "lib");
    let api = FakeApi::new(Some(claim(vec![app.clone(), lib.clone()])));
    let starter = Arc::new(FakeStarter::default());
    let launcher = make(dir.path(), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");

    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(*api.phases.lock().unwrap(), ["syncing-repository", "starting-agent"]);
    let starts = starter.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].0, PathBuf::from(&app.path), "the agent starts in the primary repository");
    assert_eq!(starts[0].1, "Fix the login");
    assert_eq!(starts[0].2.as_deref(), Some("Fix the login\nand add a test"));

    // The work branch is made from the base ref in the primary repository and
    // from the default branch in the other.
    let branch = "terminalx/fix-login-3f9a2c1b7d4e";
    assert_eq!(git(Path::new(&app.path), &["branch", "--show-current"]), branch);
    assert_eq!(git(Path::new(&app.path), &["rev-parse", branch]), git(Path::new(&app.path), &["rev-parse", "origin/feature"]));
    assert_eq!(git(Path::new(&lib.path), &["branch", "--show-current"]), branch);
    assert_eq!(git(Path::new(&lib.path), &["rev-parse", branch]), git(Path::new(&lib.path), &["rev-parse", "origin/main"]));
    let completed = api.completions.lock().unwrap().clone();
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].outcome, "started");
    assert_eq!(completed[0].tab_id.as_deref(), Some("tab-1"));
    assert_eq!(completed[0].branches.len(), 2);
    assert_eq!(completed[0].branches[0].head, git(Path::new(&app.path), &["rev-parse", "HEAD"]));

    // Settled: another pass (a restart) never starts anything again.
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(starter.starts.lock().unwrap().len(), 1);
}

#[test]
fn a_lost_completion_is_reported_again_from_the_stored_outcome() {
    let dir = tempfile::tempdir().unwrap();
    let api = FakeApi::new(Some(claim(Vec::new())));
    *api.fail_complete.lock().unwrap() = 1;
    let starter = Arc::new(FakeStarter::default());
    let launcher = make(dir.path(), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");

    assert!(launcher.pass().is_err(), "the completion was lost in transit");
    // The redelivery (same incarnation) is answered from launch.json.
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(starter.starts.lock().unwrap().len(), 1, "the prompt is sent once");
    assert_eq!(starter.starts.lock().unwrap()[0].0, dir.path().join("workspace"), "no repositories: the project root");
    // A restart after that: the settled state, nothing started.
    let restarted = super::Launcher { store: Store::open(dir.path()), ..launcher };
    assert_eq!(restarted.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(starter.starts.lock().unwrap().len(), 1);
}

#[test]
fn dying_mid_start_is_outcome_unknown_and_never_resent() {
    let dir = tempfile::tempdir().unwrap();
    let api = FakeApi::new(Some(claim(Vec::new())));
    let dying = Arc::new(FakeStarter { panic: true, ..FakeStarter::default() });
    let first = make(dir.path(), api.clone(), dying, "incarnation-aaaaaaaaaaaa");
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| first.pass())).is_err());

    let starter = Arc::new(FakeStarter::default());
    let restarted = make(dir.path(), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");
    assert_eq!(restarted.pass().unwrap(), Pass::Settled("outcome-unknown".into()));
    assert!(starter.starts.lock().unwrap().is_empty(), "never sent a second time");
    let completed = api.completions.lock().unwrap().clone();
    assert_eq!(completed[0].category.as_deref(), Some("runtime-interrupted"));
}

#[test]
fn a_new_receipt_store_never_gets_the_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let api = FakeApi::new(Some(claim(Vec::new())));
    // Claimed by a runtime whose disk is gone.
    api.claim("incarnation-old-old-old-old").unwrap();
    let starter = Arc::new(FakeStarter::default());
    let launcher = make(dir.path(), api.clone(), starter.clone(), "incarnation-new-new-new-new");
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("outcome-unknown".into()));
    assert!(starter.starts.lock().unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn failures_are_reported_with_their_category() {
    let dir = tempfile::tempdir().unwrap();
    // Not installed: the repositories are ready, the agent never starts.
    let app = repository(dir.path(), "app");
    let api = FakeApi::new(Some(claim(vec![app])));
    let starter = Arc::new(FakeStarter { unavailable: true, ..FakeStarter::default() });
    let launcher = make(&dir.path().join("a"), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");
    std::fs::create_dir_all(dir.path().join("a")).unwrap();
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("failed".into()));
    assert_eq!(api.completions.lock().unwrap()[0].category.as_deref(), Some("agent-unavailable"));

    // No login for the agent: the prompt is not sent to a sign-in screen.
    let api = FakeApi::new(Some(claim(vec![repository(dir.path(), "signed-out")])));
    let starter = Arc::new(FakeStarter { signed_out: true, ..FakeStarter::default() });
    let launcher = make(&dir.path().join("s"), api.clone(), starter.clone(), "incarnation-ssssssssssss");
    std::fs::create_dir_all(dir.path().join("s")).unwrap();
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("failed".into()));
    assert_eq!(api.completions.lock().unwrap()[0].category.as_deref(), Some("agent-sign-in-required"));
    assert!(starter.starts.lock().unwrap().is_empty());
    // Without a prompt there is nothing to lose: the tab is still made.
    let mut quiet = claim(vec![repository(dir.path(), "no-prompt")]);
    quiet.prompt = None;
    let api = FakeApi::new(Some(quiet));
    let starter = Arc::new(FakeStarter { signed_out: true, ..FakeStarter::default() });
    let launcher = make(&dir.path().join("q"), api.clone(), starter.clone(), "incarnation-qqqqqqqqqqqq");
    std::fs::create_dir_all(dir.path().join("q")).unwrap();
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(starter.starts.lock().unwrap().len(), 1);

    // A base ref the remote does not have.
    let mut missing = repository(dir.path(), "other");
    missing.base_ref = Some("does-not-exist".into());
    let api = FakeApi::new(Some(claim(vec![missing])));
    let starter = Arc::new(FakeStarter::default());
    std::fs::create_dir_all(dir.path().join("b")).unwrap();
    let launcher = make(&dir.path().join("b"), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("failed".into()));
    assert_eq!(api.completions.lock().unwrap()[0].category.as_deref(), Some("repository-sync-failed"));
    assert!(starter.starts.lock().unwrap().is_empty());

    // A branch name git would misread is refused before git sees it.
    let mut bad = claim(Vec::new());
    bad.work_branch = "--upload-pack=touch".into();
    let api = FakeApi::new(Some(bad));
    std::fs::create_dir_all(dir.path().join("c")).unwrap();
    let launcher = make(&dir.path().join("c"), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("failed".into()));
    assert_eq!(api.completions.lock().unwrap()[0].category.as_deref(), Some("payload-invalid"));
}

#[test]
fn an_existing_work_branch_is_reused_by_the_same_workspace_not_recreated() {
    let dir = tempfile::tempdir().unwrap();
    let app = repository(dir.path(), "app");
    let branch = "terminalx/fix-login-3f9a2c1b7d4e";
    let path = Path::new(&app.path);
    GitCheckout::default().prepare(&app, branch).unwrap();
    std::fs::write(path.join("work.txt"), "agent work\n").unwrap();
    git(path, &["add", "."]);
    git(path, &["commit", "-qm", "agent work"]);
    let head = git(path, &["rev-parse", "HEAD"]);
    git(path, &["switch", "-q", "main"]);
    // A later attempt (a retried create on the same disk) lands on the same
    // branch with its commits, not a fresh one from the base.
    let prepared = GitCheckout::default().prepare(&app, branch).unwrap();
    assert_eq!(prepared.head, head);
    assert_eq!(git(path, &["branch", "--show-current"]), branch);
}

#[test]
fn nothing_to_launch_without_an_intent() {
    let dir = tempfile::tempdir().unwrap();
    let starter = Arc::new(FakeStarter::default());
    let launcher = make(dir.path(), FakeApi::new(None), starter.clone(), "incarnation-aaaaaaaaaaaa");
    assert_eq!(launcher.pass().unwrap(), Pass::None);
    assert!(starter.starts.lock().unwrap().is_empty());
}

#[test]
fn branch_names_follow_git_rules() {
    for good in ["main", "feature/fast-launch", "terminalx/fix-login-3f9a2c1b7d4e", "release-1.2"] {
        assert!(valid_branch(good), "{good}");
    }
    for bad in ["", "-x", "/a", "a/", "a..b", "a//b", "a.lock", "a/.b", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "@", "a@{1}", ".a", "a."] {
        assert!(!valid_branch(bad), "{bad}");
    }
    assert!(!valid_repository_path("relative/path"));
    // Rooted paths are the cloud host's (Unix) spelling.
    #[cfg(unix)]
    {
        assert!(!valid_repository_path("/home/repos/../etc"));
        assert!(valid_repository_path("/home/repos/acme/app"));
    }
}

#[test]
fn a_create_canceled_while_preparing_never_starts_the_agent() {
    let dir = tempfile::tempdir().unwrap();
    let api = FakeApi::new(Some(claim(Vec::new())));
    // The user cancels after the claim, while the repositories are prepared.
    *api.cancel_at.lock().unwrap() = Some("starting-agent");
    let starter = Arc::new(FakeStarter::default());
    let launcher = make(dir.path(), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("canceled".into()));
    assert!(starter.starts.lock().unwrap().is_empty(), "nothing started for a canceled intent");
    assert!(api.completions.lock().unwrap().is_empty());
}

#[test]
fn a_prompt_that_failed_to_send_after_the_tab_exists_is_outcome_unknown_with_the_tab() {
    let dir = tempfile::tempdir().unwrap();
    let api = FakeApi::new(Some(claim(Vec::new())));
    let starter = Arc::new(FakeStarter { send_fails: true, ..FakeStarter::default() });
    let launcher = make(dir.path(), api.clone(), starter, "incarnation-aaaaaaaaaaaa");
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("outcome-unknown".into()));
    let completed = api.completions.lock().unwrap()[0].clone();
    assert_eq!(completed.category.as_deref(), Some("prompt-send-failed"));
    assert_eq!(completed.tab_id.as_deref(), Some("tab-1"));
}

/// `launch.json` keeps its snake_case `launch_id` (see `Record`): a file an
/// earlier runtime wrote must still be found, or the prompt could go twice.
#[test]
fn launch_json_keeps_its_on_disk_shape() {
    let applying = serde_json::to_value(Record::Applying { launch_id: "launch_1".into() }).unwrap();
    assert_eq!(applying, serde_json::json!({ "stage": "applying", "launch_id": "launch_1" }));
    let done = Record::Done {
        launch_id: "launch_1".into(),
        outcome: Outcome { outcome: "started".into(), category: None, session_id: Some("s1".into()), tab_id: Some("t1".into()), branches: vec![] },
    };
    assert_eq!(
        serde_json::to_value(&done).unwrap(),
        serde_json::json!({ "stage": "done", "launch_id": "launch_1", "outcome": { "outcome": "started", "sessionId": "s1", "tabId": "t1", "branches": [] } })
    );
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(FILE), r#"{"stage":"done","launch_id":"launch_1","outcome":{"outcome":"started","sessionId":"s1","tabId":"t1","branches":[]}}"#).unwrap();
    assert_eq!(Store::open(dir.path()).get("launch_1"), Some(done));
}

/// A cloud launch that names no mode — the field absent from the claim, or
/// blank — starts its tab in the default launch mode, bypass, exactly as a
/// desktop session does. A named mode is kept.
#[test]
fn a_claimed_launch_without_a_mode_starts_in_bypass() {
    let absent: Claim = serde_json::from_value(serde_json::json!({
        "launchId": "launch_1", "state": "deliver", "workBranch": "terminalx/x", "agent": "claude"
    }))
    .unwrap();
    assert_eq!(absent.mode, None);
    let mut blank = claim(Vec::new());
    blank.mode = Some("  ".into());
    for c in [absent, blank] {
        let tab = crate::session_ops::new_tab_entry(&new_tab(&c));
        assert_eq!(tab.permission_mode, "bypassPermissions");
        assert_eq!(crate::harness::claude::normalize_mode(&tab.permission_mode), "bypassPermissions");
    }
    let named = crate::session_ops::new_tab_entry(&new_tab(&claim(Vec::new())));
    assert_eq!(named.permission_mode, "acceptEdits");
}

/// #745: a launch created with Native Codex on starts its tab under the same
/// rules as a workspace's `session.create` with `nativeCodex`: Codex only, in
/// a mode the app server can serve. Without the field (an older server or
/// desktop), a terminal tab, as before.
#[test]
fn a_launch_created_with_native_codex_starts_a_native_codex_tab_where_it_can() {
    use crate::store::index::AgentTransport::{ExperimentalCodexStdio as Native, Pty, StructuredStdio};
    let _home = crate::store::temp_home();
    let parsed = |extra: Value| {
        let mut body = json!({ "launchId": "launch_1", "state": "deliver", "workBranch": "terminalx/x", "agent": "codex" });
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        serde_json::from_value::<Claim>(body).unwrap()
    };
    let transport = |claim: Claim| crate::session_ops::new_tab_entry(&new_tab(&claim)).transport;
    assert!(!parsed(json!({})).native_codex, "a server from before the field");
    assert_eq!(transport(parsed(json!({ "nativeCodex": true }))), Native);
    assert_eq!(transport(parsed(json!({ "nativeCodex": true, "mode": "auto" }))), Native);
    assert_eq!(transport(parsed(json!({}))), StructuredStdio, "default structured stdio for cloud launches");
    assert_eq!(transport(parsed(json!({ "nativeCodex": false }))), StructuredStdio);
    assert_eq!(transport(parsed(json!({ "nativeCodex": true, "mode": "manual" }))), StructuredStdio, "Ask every time uses structured stdio");
    assert_eq!(transport(parsed(json!({ "nativeCodex": true, "agent": "claude" }))), StructuredStdio);

    let mut settings = crate::store::settings::load();
    settings.experimental.experimental_legacy_pty_agent = true;
    crate::store::settings::save(&settings).unwrap();
    assert_eq!(transport(parsed(json!({}))), Pty, "legacy PTY opt-out");
    assert_eq!(transport(parsed(json!({ "nativeCodex": false }))), Pty);
    assert_eq!(transport(parsed(json!({ "nativeCodex": true, "mode": "manual" }))), Pty, "Ask every time under legacy PTY opt-out");
    assert_eq!(transport(parsed(json!({ "nativeCodex": true, "agent": "claude" }))), Pty);
}

const NATIVE_LAUNCH_CASE: &str = "TERMINALX_TEST_NATIVE_LAUNCH_CASE";

/// Stands in for Codex: answers the version probe from `version`, records
/// every launch, plays the app server (one turn per `turn/start`, each frame
/// recorded in `received`, no hooks to list) and otherwise stays up as the
/// terminal Codex.
#[cfg(unix)]
const LAUNCH_CODEX: &str = r#"#!/bin/sh
here=$(dirname "$0")
printf '%s\n' "$*" >> "$here/launches"
while [ "$1" = "-c" ]; do shift 2; done
case "$1" in
  --version) cat "$here/version"; exit 0 ;;
  --help) printf '%s\n' "Usage: codex [OPTIONS]" "      --no-daemon  Keep this session to itself"; exit 0 ;;
  app-server) ;;
  *) exec sleep 10 ;;
esac
while read -r line; do
  printf '%s\n' "$line" >> "$here/received"
  id=$(printf '%s' "$line" | sed -n 's/^{"id":\([0-9]*\),.*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"hooks/list"'*) printf '{"id":%s,"error":{"code":-32601,"message":"not in this stand-in"}}\n' "$id" ;;
    *'"method":"thread/start"'*) printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-%s"}}}\n' "$id" "$id"
      printf '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-%s"}}}\n' "$id"
      printf '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-%s","status":"completed"}}}\n' "$id" ;;
  esac
done
"#;

/// #745 end to end on the runtime: a Native Codex launch is started by the
/// real starter, its first prompt goes to Codex's app server once, and a
/// redelivery to the same disk never sends it again. A Codex older than the
/// app server's minimum takes the launch on the terminal engine, as before.
/// In processes of their own, because each puts a stand-in `codex` first on
/// the lookup path.
#[test]
fn a_native_codex_launch_delivers_its_prompt_once_through_the_app_server() {
    for case in ["supported", "too-old"] {
        let dir = tempfile::tempdir().unwrap();
        let log = std::fs::File::create(dir.path().join("child.log")).unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "cloud_agents::launch::tests::native_launch_child", "--nocapture"])
            .env(NATIVE_LAUNCH_CASE, case)
            .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log)
            .spawn().unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(30);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() { break status; }
            if std::time::Instant::now() >= until {
                child.kill().unwrap();
                child.wait().unwrap();
                panic!("{case}: the launch did not finish");
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(status.success(), "{case}: {}", std::fs::read_to_string(dir.path().join("child.log")).unwrap());
    }
}

#[cfg(unix)]
#[test]
fn native_launch_child() {
    use crate::store::index::{self, AgentTransport};
    use std::os::unix::fs::PermissionsExt;
    let Ok(case) = std::env::var(NATIVE_LAUNCH_CASE) else { return };
    let _home = crate::store::temp_home();
    let home = crate::store::root().unwrap();
    std::env::set_var("CODEX_HOME", home.join("user-codex"));
    let bin = home.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("codex"), LAUNCH_CODEX).unwrap();
    std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.join("version"), if case == "supported" { "codex-cli 0.166.0\n" } else { "codex-cli 0.163.0\n" }).unwrap();
    assert!(crate::binpath::set_priority_dir(&bin));
    let read = |name: &str| std::fs::read_to_string(bin.join(name)).unwrap_or_default();
    let wait_for = |what: &str, done: &dyn Fn() -> bool| {
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while !done() {
            assert!(std::time::Instant::now() < until, "{case}: {what}: launches {:?}, received {:?}", read("launches"), read("received"));
            std::thread::sleep(Duration::from_millis(20));
        }
    };

    let sink: Arc<dyn crate::sink::EventSink> = Arc::new(crate::sink::BroadcastSink::new(256));
    let manager = crate::session::SessionManager::new(
        sink.clone(), Arc::new(crate::sink::NoObserver), Arc::new(crate::harness::host::Host::new()),
        Arc::new(crate::pty::Terminals::new()), Arc::new(Default::default()), Arc::new(Default::default()), crate::hooks::prepare_control().unwrap(),
    );
    /// The real starter, for an agent this test installed and signed in.
    struct Installed(ManagerStarter);
    impl Starter for Installed {
        fn available(&self, _agent: &str) -> bool { true }
        fn start(&self, cwd: &Path, claim: &Claim, title: &str) -> Result<(String, String), StartError> { self.0.start(cwd, claim, title) }
    }
    let root = home.join("workspace");
    let starter = Installed(ManagerStarter { manager: manager.clone(), sink, root: root.to_string_lossy().into_owned(), agents: std::sync::Weak::new() });
    let mut intent = claim(Vec::new());
    (intent.agent, intent.model, intent.mode, intent.native_codex) = ("codex".into(), None, None, true);
    let api = FakeApi::new(Some(intent));
    let launcher = Launcher {
        api: api.clone(),
        starter: Arc::new(starter),
        checkout: Arc::new(GitCheckout::default()),
        store: Store::open(&home),
        incarnation: "incarnation-aaaaaaaaaaaa".into(),
        root,
        cancel_poll: CANCEL_POLL,
        clone_retry: Vec::new(),
    };

    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()), "{case}");
    let outcome = api.completions.lock().unwrap()[0].clone();
    let (session, tab) = (outcome.session_id.unwrap(), outcome.tab_id.unwrap());
    let transport = index::get(&session).unwrap().tab(&tab).unwrap().transport;
    if case == "too-old" {
        assert_eq!(transport, AgentTransport::Pty, "an older Codex takes the launch on the terminal engine");
        wait_for("the terminal Codex was not launched", &|| read("launches").lines().any(|line| line.starts_with("--no-daemon")));
        // The terminal engine asks the app server for its hooks; no conversation starts there.
        assert!(!read("received").contains("/start"), "no thread or turn on the app server: {:?}", read("received"));
        manager.stop(&session, &tab).unwrap();
        return;
    }
    assert_eq!(transport, AgentTransport::ExperimentalCodexStdio);
    let turns = || read("received").lines().filter(|line| line.contains(r#""method":"turn/start""#)).map(str::to_owned).collect::<Vec<_>>();
    wait_for("the first prompt never reached the app server", &|| !turns().is_empty());
    assert!(turns()[0].contains("Fix the login\\nand add a test"), "{:?}", turns());
    assert!(!read("launches").lines().any(|line| line.starts_with("--no-daemon")), "no terminal Codex: {:?}", read("launches"));

    // The runtime restarts on the same disk and the server redelivers the
    // launch: its outcome is reported again, and the prompt is not resent.
    *api.state.lock().unwrap() = "claimed".into();
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    let completions = api.completions.lock().unwrap().clone();
    assert_eq!((completions.len(), completions[1].tab_id.as_deref()), (2, Some(tab.as_str())));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(turns().len(), 1, "the first prompt is sent once");
    manager.stop(&session, &tab).unwrap();
}

#[test]
fn a_blank_project_starts_in_a_git_initialised_folder_on_its_work_branch() {
    let dir = tempfile::tempdir().unwrap();
    let api = FakeApi::new(Some(claim(Vec::new())));
    let starter = Arc::new(FakeStarter::default());
    let launcher = make(dir.path(), api.clone(), starter.clone(), "incarnation-aaaaaaaaaaaa");
    let root = dir.path().join("workspace");

    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    let starts = starter.starts.lock().unwrap().clone();
    assert_eq!(starts[0].0, root, "a launch with no repository starts in the workspace folder");
    // A repository on the work branch with a first commit, so Changes, Git and worktrees work.
    assert_eq!(git(&root, &["branch", "--show-current"]), "terminalx/fix-login-3f9a2c1b7d4e");
    assert!(!git(&root, &["rev-parse", "HEAD"]).is_empty());
    assert_eq!(git(&root, &["status", "--porcelain"]), "");
    std::fs::write(root.join("notes.md"), "hello\n").unwrap();
    assert_eq!(git(&root, &["status", "--porcelain"]), "?? notes.md");
    git(&root, &["worktree", "add", "-q", "-b", "second", dir.path().join("second").to_str().unwrap()]);
    // Nothing about the folder is reported as a repository branch.
    assert!(api.completions.lock().unwrap()[0].branches.is_empty());
}

#[test]
fn a_folder_that_already_holds_repositories_is_never_initialised() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    std::fs::create_dir_all(root.join("images/app")).unwrap();
    git(&root.join("images/app"), &["init", "-q"]);
    assert!(!init_blank_repository(&root, "main").unwrap());
    assert!(!root.join(".git").exists());

    let repo = dir.path().join("already");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    assert!(!init_blank_repository(&repo, "main").unwrap());

    let blank = dir.path().join("blank");
    assert!(init_blank_repository(&blank, "main").unwrap());
    // Once set up, it is a repository: a second call changes nothing.
    assert!(!init_blank_repository(&blank, "main").unwrap());
    assert_eq!(git(&blank, &["rev-list", "--count", "HEAD"]), "1");
}

/// Bare remotes `acme/<name>.git` (`main` and `feature`) under `remotes`,
/// nothing checked out: what a workspace with no Environment image starts with.
fn remotes(root: &Path, names: &[&str]) -> PathBuf {
    let base = root.join("remotes");
    for name in names {
        let remote = base.join("acme").join(format!("{name}.git"));
        let seed = root.join(format!("{name}-seed"));
        std::fs::create_dir_all(&seed).unwrap();
        std::fs::create_dir_all(remote.parent().unwrap()).unwrap();
        git(root, &["init", "-q", "--bare", remote.to_str().unwrap()]);
        git(&seed, &["init", "-q"]);
        std::fs::write(seed.join("README.md"), format!("{name}\n")).unwrap();
        git(&seed, &["add", "."]);
        git(&seed, &["commit", "-qm", "init"]);
        git(&seed, &["switch", "-qc", "feature"]);
        std::fs::write(seed.join("FEATURE.md"), "feature\n").unwrap();
        git(&seed, &["add", "."]);
        git(&seed, &["commit", "-qm", "feature"]);
        git(&seed, &["push", "-q", remote.to_str().unwrap(), "main", "feature"]);
    }
    base
}

fn to_clone(root: &Path, name: &str, base_ref: Option<&str>) -> Repository {
    Repository {
        owner: "acme".into(),
        name: name.into(),
        path: root.join(name).to_string_lossy().into_owned(),
        base_ref: base_ref.map(str::to_string),
        clone: Some(CloneSource { provider: "github".into() }),
    }
}

/// A launcher whose project root is `dir/<workspace>` and which clones from `remote`.
fn cloning(dir: &Path, workspace: &str, remote: &Path, api: Arc<FakeApi>, starter: Arc<FakeStarter>) -> Launcher {
    let state = dir.join(format!("{workspace}-state"));
    std::fs::create_dir_all(&state).unwrap();
    Launcher {
        api,
        starter,
        checkout: Arc::new(GitCheckout::from_remote(remote.to_str().unwrap())),
        store: Store::open(&state),
        incarnation: "incarnation-aaaaaaaaaaaa".into(),
        root: dir.join(workspace),
        cancel_poll: CANCEL_POLL,
        clone_retry: Vec::new(),
    }
}

const WORK_BRANCH: &str = "terminalx/fix-login-3f9a2c1b7d4e";

#[cfg(unix)]
#[test]
fn a_workspace_without_an_image_clones_its_repositories_at_their_base_branch() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app", "lib"]);
    let root = dir.path().join("workspace");
    let (app, lib) = (to_clone(&root, "app", Some("feature")), to_clone(&root, "lib", None));
    let api = FakeApi::new(Some(claim(vec![app.clone(), lib.clone()])));
    let starter = Arc::new(FakeStarter::default());
    let launcher = cloning(dir.path(), "workspace", &remote, api.clone(), starter.clone());

    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(*api.phases.lock().unwrap(), ["syncing-repository", "starting-agent"]);
    let (app_path, lib_path) = (Path::new(&app.path), Path::new(&lib.path));
    // Its own branch, cut from the chosen base in one and the default branch in the other.
    assert_eq!(git(app_path, &["branch", "--show-current"]), WORK_BRANCH);
    assert_eq!(git(app_path, &["rev-parse", "HEAD"]), git(app_path, &["rev-parse", "origin/feature"]));
    assert!(app_path.join("FEATURE.md").exists());
    assert_eq!(git(lib_path, &["branch", "--show-current"]), WORK_BRANCH);
    assert_eq!(git(lib_path, &["rev-parse", "HEAD"]), git(lib_path, &["rev-parse", "origin/main"]));
    assert!(!lib_path.join("FEATURE.md").exists());
    // The remote is the plain repository URL: nothing else was ever put in it.
    assert_eq!(git(app_path, &["remote", "get-url", "origin"]), format!("{}/acme/app.git", remote.display()));
    // The project root itself was not made a blank repository, and no staging directory is left.
    assert!(!root.join(".git").exists());
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
    let starts = starter.starts.lock().unwrap().clone();
    assert_eq!(starts[0].0, PathBuf::from(&app.path), "the agent starts in the primary repository");
    let completed = api.completions.lock().unwrap().clone();
    assert_eq!(completed[0].branches.iter().map(|branch| branch.branch.as_str()).collect::<Vec<_>>(), [WORK_BRANCH, WORK_BRANCH]);
    assert_eq!(completed[0].branches[0].path, app.path);
}

#[cfg(unix)]
#[test]
fn two_workspaces_from_one_repository_edit_the_same_file_independently() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let mut paths = Vec::new();
    for (workspace, branch) in [("one", "terminalx/one-aaaaaaaaaaaa"), ("two", "terminalx/two-bbbbbbbbbbbb")] {
        let app = to_clone(&dir.path().join(workspace), "app", Some("main"));
        let mut intent = claim(vec![app.clone()]);
        intent.work_branch = branch.into();
        let launcher = cloning(dir.path(), workspace, &remote, FakeApi::new(Some(intent)), Arc::new(FakeStarter::default()));
        assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
        let path = PathBuf::from(&app.path);
        assert_eq!(git(&path, &["branch", "--show-current"]), branch);
        std::fs::write(path.join("README.md"), format!("{workspace}\n")).unwrap();
        git(&path, &["commit", "-qam", workspace]);
        paths.push(path);
    }
    assert_eq!(std::fs::read_to_string(paths[0].join("README.md")).unwrap(), "one\n");
    assert_eq!(std::fs::read_to_string(paths[1].join("README.md")).unwrap(), "two\n");
    assert_ne!(git(&paths[0], &["rev-parse", "HEAD"]), git(&paths[1], &["rev-parse", "HEAD"]));
    assert!(git(&paths[1], &["branch", "--list", "terminalx/one-aaaaaaaaaaaa"]).is_empty());
}

#[test]
fn a_retry_keeps_the_clone_it_already_has_and_clears_its_own_leftover() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let app = to_clone(&root, "app", Some("main"));
    let checkout = GitCheckout::from_remote(remote.to_str().unwrap());
    // A clone that died halfway left its staging directory behind.
    std::fs::create_dir_all(root.join(".terminalx-clone-app").join("junk")).unwrap();
    checkout.clone_missing(&app, CLONE_BUDGET, &|| false).unwrap();
    assert!(!root.join(".terminalx-clone-app").exists());
    checkout.prepare(&app, WORK_BRANCH).unwrap();
    std::fs::write(Path::new(&app.path).join("work.txt"), "work\n").unwrap();
    git(Path::new(&app.path), &["add", "."]);
    git(Path::new(&app.path), &["commit", "-qm", "work"]);
    let head = git(Path::new(&app.path), &["rev-parse", "HEAD"]);

    // The next attempt neither clones again nor resets the branch.
    checkout.clone_missing(&app, CLONE_BUDGET, &|| false).unwrap();
    assert_eq!(checkout.prepare(&app, WORK_BRANCH).unwrap().head, head);
    assert!(Path::new(&app.path).join("work.txt").exists());

    // A checkout of something else at that path is refused, not replaced.
    let other = Repository { name: "other".into(), ..app.clone() };
    assert!(matches!(checkout.clone_missing(&other, CLONE_BUDGET, &|| false), Err(CloneError::Failed { category: "repository-path-occupied", .. })));
    assert!(Path::new(&app.path).join("work.txt").exists());
}

#[cfg(unix)]
#[test]
fn a_clone_that_cannot_be_made_fails_the_launch_and_deletes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let failed = |workspace: &str, repository: Repository| {
        let api = FakeApi::new(Some(claim(vec![repository])));
        let starter = Arc::new(FakeStarter::default());
        let launcher = cloning(dir.path(), workspace, &remote, api.clone(), starter.clone());
        assert_eq!(launcher.pass().unwrap(), Pass::Settled("failed".into()));
        assert!(starter.starts.lock().unwrap().is_empty(), "the agent never starts without its repository");
        assert_eq!(*api.phases.lock().unwrap(), ["syncing-repository"]);
        let category = api.completions.lock().unwrap()[0].category.clone();
        category.unwrap()
    };

    // A repository the workspace cannot reach, and a base branch it does not have.
    for (workspace, name, base, category) in [("a", "missing", None, "repository-clone-failed"), ("a2", "app", Some("does-not-exist"), "repository-branch-not-found")] {
        let root = dir.path().join(workspace);
        assert_eq!(failed(workspace, to_clone(&root, name, base)), category);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0, "nothing half-cloned is left");
    }

    // Files already at the path are someone's: the launch fails and they stay.
    let root = dir.path().join("b");
    std::fs::create_dir_all(root.join("app")).unwrap();
    std::fs::write(root.join("app").join("notes.txt"), "mine\n").unwrap();
    assert_eq!(failed("b", to_clone(&root, "app", None)), "repository-path-occupied");
    assert_eq!(std::fs::read_to_string(root.join("app").join("notes.txt")).unwrap(), "mine\n");
}

#[test]
fn a_clone_that_runs_out_of_time_is_stopped_and_leaves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let app = to_clone(&root, "app", None);
    let error = GitCheckout::from_remote(remote.to_str().unwrap()).clone_missing(&app, Duration::ZERO, &|| false).unwrap_err();
    assert!(matches!(error, CloneError::Failed { category: "repository-clone-timed-out", .. }), "{error:?}");
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0, "no staging directory and no half clone");
    // With time, the same clone is made.
    GitCheckout::from_remote(remote.to_str().unwrap()).clone_missing(&app, CLONE_BUDGET, &|| false).unwrap();
    assert!(Path::new(&app.path).join("README.md").exists());
}

#[cfg(unix)]
#[test]
fn a_launch_counts_as_work_while_it_runs() {
    struct Watching(Mutex<Vec<bool>>);
    impl Checkout for Watching {
        fn clone_missing(&self, _repository: &Repository, within: Duration, _canceled: &dyn Fn() -> bool) -> std::result::Result<(), CloneError> {
            // Seen from inside the launch: the activity reporter would report a running turn.
            self.0.lock().unwrap().push(crate::cloud_activity::launches() >= 1 && within <= CLONE_BUDGET && within > Duration::ZERO);
            Ok(())
        }
        fn prepare(&self, repository: &Repository, work_branch: &str) -> Result<Branch> {
            Ok(Branch { path: repository.path.clone(), branch: work_branch.into(), head: "0".repeat(40) })
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    let checkout = Arc::new(Watching(Mutex::new(Vec::new())));
    let launcher = Launcher {
        api: FakeApi::new(Some(claim(vec![to_clone(&root, "app", None)]))),
        starter: Arc::new(FakeStarter::default()),
        checkout: checkout.clone(),
        store: Store::open(dir.path()),
        incarnation: "incarnation-aaaaaaaaaaaa".into(),
        root,
        cancel_poll: CANCEL_POLL,
        clone_retry: Vec::new(),
    };
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(*checkout.0.lock().unwrap(), [true]);
}

#[test]
fn a_clone_plan_that_leaves_the_project_root_or_names_no_github_repository_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let good = to_clone(&root, "app", None);
    let bad = [
        Repository { path: dir.path().join("elsewhere").join("app").to_string_lossy().into_owned(), ..good.clone() },
        Repository { path: root.join("nested").join("app").to_string_lossy().into_owned(), ..good.clone() },
        Repository { path: root.to_string_lossy().into_owned(), ..good.clone() },
        Repository { owner: "..".into(), ..good.clone() },
        Repository { owner: "acme/evil".into(), ..good.clone() },
        Repository { name: "app.git?x=y".into(), ..good.clone() },
        Repository { name: String::new(), ..good.clone() },
        Repository { clone: Some(CloneSource { provider: "gitlab".into() }), ..good.clone() },
    ];
    for repository in bad {
        let api = FakeApi::new(Some(claim(vec![repository.clone()])));
        let launcher = cloning(dir.path(), "workspace", &remote, api.clone(), Arc::new(FakeStarter::default()));
        assert_eq!(launcher.pass().unwrap(), Pass::Settled("failed".into()), "{repository:?}");
        assert_eq!(api.completions.lock().unwrap()[0].category.as_deref(), Some("payload-invalid"), "{repository:?}");
        assert!(api.phases.lock().unwrap().is_empty(), "refused before git runs");
    }
    assert!(!root.exists() && !dir.path().join("elsewhere").exists());
}

#[test]
fn the_production_clone_url_is_github_with_no_credential_in_it() {
    let repository = to_clone(Path::new("/var/lib/terminalx/workspace"), "app", None);
    assert_eq!(GitCheckout::default().clone_url(&repository), "https://github.com/acme/app.git");
}

#[test]
fn the_claim_declares_that_this_runtime_clones_and_reads_the_plan() {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut head = Vec::new();
        let mut length = 0usize;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line.trim().is_empty() {
                break;
            }
            if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap();
            }
            head.push(line.trim().to_ascii_lowercase());
        }
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body).unwrap();
        let reply = json!({ "v": 1, "launch": {
            "launchId": "launch_1", "state": "deliver", "redelivery": false, "workBranch": WORK_BRANCH, "title": "t", "agent": "claude",
            "repositories": [
                { "owner": "acme", "name": "app", "path": "/var/lib/terminalx/workspace/app", "ref": "main", "clone": { "provider": "github" } },
                { "owner": "acme", "name": "lib", "path": "/home/repos/acme/lib" }
            ]
        } })
        .to_string();
        write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len()).unwrap();
        (head, String::from_utf8(body).unwrap())
    });
    let api = HttpMailboxApi::new(&origin, Arc::new(|| Some(zeroize::Zeroizing::new("runtime-credential".to_string()))));
    let claimed = api.claim("incarnation-aaaaaaaaaaaa").unwrap().launch.unwrap();
    let (head, body) = server.join().unwrap();
    assert!(head.contains(&"x-terminalx-cloud-workspace-runtime-capabilities: launch-clone-v1,launch-checkout-v1".to_string()), "{head:?}");
    // The body stays exactly what a server from before this accepts.
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({ "v": 1, "storageIncarnationId": "incarnation-aaaaaaaaaaaa" }));
    assert_eq!(claimed.repositories[0].clone, Some(CloneSource { provider: "github".into() }));
    assert_eq!(claimed.repositories[0].base_ref.as_deref(), Some("main"));
    assert_eq!(claimed.repositories[1].clone, None);
}

#[cfg(unix)]
#[test]
fn a_create_canceled_while_git_runs_kills_it_and_starts_nothing() {
    // Git itself: told to stop, it is killed and leaves no staging directory.
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let app = to_clone(&root, "app", None);
    let stopped = GitCheckout::from_remote(remote.to_str().unwrap()).clone_missing(&app, CLONE_BUDGET, &|| true);
    assert!(matches!(stopped, Err(CloneError::Canceled)), "{stopped:?}");
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);

    // The launcher: the server settles the create while the clone runs.
    struct Slow(Arc<FakeApi>);
    impl Checkout for Slow {
        fn clone_missing(&self, _repository: &Repository, _within: Duration, canceled: &dyn Fn() -> bool) -> std::result::Result<(), CloneError> {
            assert!(!canceled(), "not canceled yet");
            *self.0.state.lock().unwrap() = "canceled".into();
            for _ in 0..200 {
                if canceled() {
                    return Err(CloneError::Canceled);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            panic!("the launcher never noticed the cancel");
        }
        fn prepare(&self, _repository: &Repository, _work_branch: &str) -> Result<Branch> {
            panic!("a canceled launch prepares nothing");
        }
    }
    let api = FakeApi::new(Some(claim(vec![app])));
    let starter = Arc::new(FakeStarter::default());
    let launcher = Launcher {
        api: api.clone(),
        starter: starter.clone(),
        checkout: Arc::new(Slow(api.clone())),
        store: Store::open(dir.path()),
        incarnation: "incarnation-aaaaaaaaaaaa".into(),
        root,
        cancel_poll: Duration::ZERO,
        clone_retry: Vec::new(),
    };
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("canceled".into()));
    assert!(starter.starts.lock().unwrap().is_empty());
    assert!(api.completions.lock().unwrap().is_empty(), "a canceled launch reports no outcome");
}

/// The first requests of a machine that boots may find our server or GitHub
/// away for a moment, and a launch that failed is not begun again.
#[cfg(unix)]
#[test]
fn a_clone_that_was_stopped_by_something_that_passes_is_tried_again() {
    const AWAY: &str = "terminalx: no GitHub access for acme/app: GitHub did not answer the TerminalX server; try again shortly (github_app_unavailable)\nfatal: could not read Password: terminal prompts disabled";
    const REFUSED: &str = "terminalx: no GitHub access for acme/app: the GitHub App installation no longer grants access to acme/app; an organization admin can grant it on GitHub (github_repository_not_granted)\nfatal: could not read Password: terminal prompts disabled";
    struct Failing(std::sync::Mutex<Vec<(&'static str, &'static str)>>);
    impl Checkout for Failing {
        fn clone_missing(&self, _repository: &Repository, _within: Duration, _canceled: &dyn Fn() -> bool) -> std::result::Result<(), CloneError> {
            self.0.lock().unwrap().pop().map_or(Ok(()), |(category, detail)| Err(CloneError::failed(category, detail)))
        }
        fn prepare(&self, repository: &Repository, work_branch: &str) -> Result<Branch> {
            Ok(Branch { path: repository.path.clone(), branch: work_branch.into(), head: "0".repeat(40) })
        }
    }
    let run = |failures: Vec<(&'static str, &'static str)>| {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("workspace");
        let api = FakeApi::new(Some(claim(vec![to_clone(&root, "app", None), to_clone(&root, "lib", None)])));
        let checkout = Arc::new(Failing(std::sync::Mutex::new(failures)));
        let launcher = Launcher {
            api: api.clone(),
            starter: Arc::new(FakeStarter::default()),
            checkout: checkout.clone(),
            store: Store::open(dir.path()),
            incarnation: "incarnation-aaaaaaaaaaaa".into(),
            root,
            cancel_poll: CANCEL_POLL,
            clone_retry: vec![Duration::from_millis(1); 3],
        };
        let settled = launcher.pass().unwrap();
        let category = api.completions.lock().unwrap().last().and_then(|outcome| outcome.category.clone());
        let left = checkout.0.lock().unwrap().len();
        (settled, category, left)
    };
    let started = (Pass::Settled("started".into()), None, 0);
    assert_eq!(run(vec![("repository-access-denied", AWAY)]), started);
    assert_eq!(run(vec![("repository-clone-failed", "fatal: early EOF"), ("repository-clone-timed-out", "Operation too slow"), ("repository-access-denied", AWAY)]), started);
    // Not for ever, all repositories together.
    assert_eq!(run(vec![("repository-access-denied", AWAY); 5]), (Pass::Settled("failed".into()), Some("repository-access-denied".into()), 1));
    // What a person has to change first is said at once.
    for (category, detail) in [("repository-access-denied", REFUSED), ("repository-access-denied", "remote: Repository not found."), ("repository-branch-not-found", "Remote branch x not found"), ("workspace-disk-full", "No space left on device"), ("repository-path-occupied", "exists")] {
        assert_eq!(run(vec![("repository-clone-failed", "never reached"), (category, detail)]), (Pass::Settled("failed".into()), Some(category.into()), 1), "{category}");
    }
}

#[cfg(unix)]
#[test]
fn an_unreachable_api_is_not_a_cancel() {
    struct Asking;
    impl Checkout for Asking {
        fn clone_missing(&self, _repository: &Repository, _within: Duration, canceled: &dyn Fn() -> bool) -> std::result::Result<(), CloneError> {
            assert!(!canceled() && !canceled());
            Ok(())
        }
        fn prepare(&self, repository: &Repository, work_branch: &str) -> Result<Branch> {
            Ok(Branch { path: repository.path.clone(), branch: work_branch.into(), head: "0".repeat(40) })
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    let api = FakeApi::new(Some(claim(vec![to_clone(&root, "app", None)])));
    let launcher = Launcher {
        api: api.clone(),
        starter: Arc::new(FakeStarter::default()),
        checkout: Arc::new(Asking),
        store: Store::open(dir.path()),
        incarnation: "incarnation-aaaaaaaaaaaa".into(),
        root,
        cancel_poll: Duration::ZERO,
        clone_retry: Vec::new(),
    };
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
}

#[test]
fn an_empty_repository_is_reported_as_empty() {
    let dir = tempfile::tempdir().unwrap();
    let remote = dir.path().join("remotes");
    std::fs::create_dir_all(remote.join("acme")).unwrap();
    git(dir.path(), &["init", "-q", "--bare", remote.join("acme").join("empty.git").to_str().unwrap()]);
    let root = dir.path().join("workspace");
    let error = GitCheckout::from_remote(remote.to_str().unwrap()).clone_missing(&to_clone(&root, "empty", None), CLONE_BUDGET, &|| false).unwrap_err();
    assert!(matches!(error, CloneError::Failed { category: "repository-empty", .. }), "{error:?}");
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
}

#[test]
fn a_failed_clone_is_named_by_what_git_said() {
    for (stderr, category) in [
        ("fatal: write error: No space left on device\nfatal: fetch-pack: invalid index-pack output", "workspace-disk-full"),
        ("error: unable to write file x: Disk quota exceeded", "workspace-disk-full"),
        ("warning: Could not find remote branch nope to clone.\nfatal: Remote branch nope not found in upstream origin", "repository-branch-not-found"),
        ("error: RPC failed; curl 28 Operation too slow. Less than 1000 bytes/sec transferred the last 60 seconds", "repository-clone-timed-out"),
        ("fatal: Authentication failed for 'https://github.com/acme/app.git/'", "repository-access-denied"),
        ("fatal: could not read Username for 'https://github.com': terminal prompts disabled", "repository-access-denied"),
        ("remote: Repository not found.\nfatal: repository 'https://github.com/acme/app.git/' not found", "repository-access-denied"),
        ("fatal: unable to access 'https://github.com/acme/app.git/': The requested URL returned error: 403", "repository-access-denied"),
        ("fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com", "repository-clone-failed"),
        ("fatal: early EOF", "repository-clone-failed"),
    ] {
        assert_eq!(clone_failure_category(stderr), category, "{stderr}");
    }
    // A full disk is the reason even when it also broke the transfer or the sign-in.
    assert_eq!(clone_failure_category("fatal: Authentication failed\nerror: No space left on device"), "workspace-disk-full");
}

fn plan(repositories: Vec<Repository>) -> CheckoutPlan {
    CheckoutPlan { work_branch: WORK_BRANCH.into(), repositories }
}

#[cfg(unix)]
#[test]
fn a_workspace_created_without_a_first_prompt_still_gets_its_repositories_on_its_own_branch() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app", "lib"]);
    let root = dir.path().join("workspace");
    let (app, lib) = (to_clone(&root, "app", Some("feature")), to_clone(&root, "lib", None));
    let api = FakeApi::new(None);
    *api.checkout.lock().unwrap() = Some(plan(vec![app.clone(), lib.clone()]));
    let starter = Arc::new(FakeStarter::default());
    let launcher = cloning(dir.path(), "workspace", &remote, api.clone(), starter.clone());

    assert_eq!(launcher.pass().unwrap(), Pass::None);
    let (app_path, lib_path) = (Path::new(&app.path), Path::new(&lib.path));
    assert_eq!(git(app_path, &["branch", "--show-current"]), WORK_BRANCH);
    assert_eq!(git(app_path, &["rev-parse", "HEAD"]), git(app_path, &["rev-parse", "origin/feature"]));
    assert_eq!(git(lib_path, &["branch", "--show-current"]), WORK_BRANCH);
    assert_eq!(git(lib_path, &["rev-parse", "HEAD"]), git(lib_path, &["rev-parse", "origin/main"]));
    // No intent: no agent, no phase, no outcome.
    assert!(starter.starts.lock().unwrap().is_empty());
    assert!(api.phases.lock().unwrap().is_empty());
    assert!(api.completions.lock().unwrap().is_empty());

    // Set up once. A later boot leaves the person's branch where they put it
    // and does not bring back a checkout they removed.
    git(app_path, &["switch", "-qc", "my-own-branch"]);
    std::fs::remove_dir_all(lib_path).unwrap();
    assert_eq!(launcher.pass().unwrap(), Pass::None);
    assert_eq!(git(app_path, &["branch", "--show-current"]), "my-own-branch");
    assert!(!lib_path.exists());
}

#[cfg(unix)]
#[test]
fn a_replaced_disk_gets_its_repositories_back_without_the_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    // The launch ran on the first disk.
    let first = to_clone(&dir.path().join("first"), "app", None);
    let api = FakeApi::new(Some(claim(vec![first.clone()])));
    let starter = Arc::new(FakeStarter::default());
    assert_eq!(cloning(dir.path(), "first", &remote, api.clone(), starter.clone()).pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(starter.starts.lock().unwrap().len(), 1);

    // A new disk: no checkout and no record. The server answers the settled
    // launch and the plan.
    let second = to_clone(&dir.path().join("second"), "app", None);
    *api.checkout.lock().unwrap() = Some(plan(vec![second.clone()]));
    assert_eq!(cloning(dir.path(), "second", &remote, api.clone(), starter.clone()).pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(git(Path::new(&second.path), &["branch", "--show-current"]), WORK_BRANCH);
    assert_eq!(starter.starts.lock().unwrap().len(), 1, "the prompt is not sent again");
    assert_eq!(api.completions.lock().unwrap().len(), 1);
}

#[cfg(unix)]
#[test]
fn a_checkout_a_launch_already_made_is_left_exactly_as_it_is() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let app = to_clone(&root, "app", None);
    let api = FakeApi::new(Some(claim(vec![app.clone()])));
    let launcher = cloning(dir.path(), "workspace", &remote, api.clone(), Arc::new(FakeStarter::default()));
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    let path = Path::new(&app.path);
    git(path, &["switch", "-q", "main"]);

    // Every later boot gets the plan with the settled launch.
    *api.checkout.lock().unwrap() = Some(plan(vec![app.clone()]));
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(git(path, &["branch", "--show-current"]), "main", "not switched back to the work branch");

    // The same for a checkout made before the runtime kept a record.
    std::fs::remove_file(dir.path().join("workspace-state").join("checkout.json")).unwrap();
    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    assert_eq!(git(path, &["branch", "--show-current"]), "main");
    assert!(dir.path().join("workspace-state").join("checkout.json").exists(), "adopted and remembered");
}

#[cfg(unix)]
#[test]
fn a_checkout_that_fails_is_tried_again_on_the_next_boot_and_does_not_hold_up_the_others() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let (late, app) = (to_clone(&root, "late", None), to_clone(&root, "app", None));
    let api = FakeApi::new(None);
    *api.checkout.lock().unwrap() = Some(plan(vec![late.clone(), app.clone()]));
    let launcher = cloning(dir.path(), "workspace", &remote, api.clone(), Arc::new(FakeStarter::default()));
    assert_eq!(launcher.pass().unwrap(), Pass::None);
    assert!(!Path::new(&late.path).exists());
    assert_eq!(git(Path::new(&app.path), &["branch", "--show-current"]), WORK_BRANCH);

    // The repository becomes reachable (access was granted): the next boot clones it.
    remotes(dir.path(), &["late"]);
    assert_eq!(launcher.pass().unwrap(), Pass::None);
    assert_eq!(git(Path::new(&late.path), &["branch", "--show-current"]), WORK_BRANCH);
}

#[test]
fn a_checkout_plan_is_held_to_the_same_rules_as_a_launch() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let good = to_clone(&root, "app", None);
    let outside = Repository { path: dir.path().join("elsewhere").join("app").to_string_lossy().into_owned(), ..good.clone() };
    let evil = Repository { owner: "..".into(), ..good.clone() };
    let not_marked = Repository { clone: None, ..to_clone(&root, "lib", None) };
    let api = FakeApi::new(None);
    *api.checkout.lock().unwrap() = Some(plan(vec![outside, evil, not_marked]));
    let launcher = cloning(dir.path(), "workspace", &remote, api.clone(), Arc::new(FakeStarter::default()));
    assert_eq!(launcher.pass().unwrap(), Pass::None);
    assert!(!root.exists() && !dir.path().join("elsewhere").exists());

    // A branch name Git would misread refuses the whole plan.
    *api.checkout.lock().unwrap() = Some(CheckoutPlan { work_branch: "--upload-pack=touch".into(), repositories: vec![good.clone()] });
    assert_eq!(launcher.pass().unwrap(), Pass::None);
    assert!(!root.exists());
}

/// A Box workspace's layout: the runtime's root is the canonical
/// `<base>/state/workspace`, and the server names it through a link,
/// `<base>/var-lib/workspace`, as `/var/lib/terminalx` is a link to
/// `/srv/terminalx/state` there. Returns the launcher, its root and the
/// server's spelling of the root.
#[cfg(unix)]
fn linked(dir: &Path, remote: &Path, api: Arc<FakeApi>, starter: Arc<FakeStarter>) -> (Launcher, PathBuf, PathBuf) {
    let base = crate::paths::canonicalize(dir).unwrap();
    let root = base.join("state").join("workspace");
    std::fs::create_dir_all(&root).unwrap();
    std::os::unix::fs::symlink(base.join("state"), base.join("var-lib")).unwrap();
    let state = base.join("serve-state");
    std::fs::create_dir_all(&state).unwrap();
    let launcher = Launcher {
        api,
        starter,
        checkout: Arc::new(GitCheckout::from_remote(remote.to_str().unwrap())),
        store: Store::open(&state),
        incarnation: "incarnation-aaaaaaaaaaaa".into(),
        root: root.clone(),
        cancel_poll: CANCEL_POLL,
        clone_retry: Vec::new(),
    };
    (launcher, root, base.join("var-lib").join("workspace"))
}

#[cfg(unix)]
#[test]
fn a_checkout_plan_named_through_a_link_to_the_root_is_set_up_in_the_root() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let api = FakeApi::new(None);
    let (launcher, root, named_root) = linked(dir.path(), &remote, api.clone(), Arc::new(FakeStarter::default()));
    let app = to_clone(&named_root, "app", None);
    *api.checkout.lock().unwrap() = Some(plan(vec![app.clone()]));

    assert_eq!(launcher.pass().unwrap(), Pass::None);
    // Cloned in the root itself, on the workspace's branch, with nothing left beside it.
    let local = root.join("app");
    assert_eq!(git(&local, &["branch", "--show-current"]), WORK_BRANCH);
    assert_eq!(git(&local, &["remote", "get-url", "origin"]), format!("{}/acme/app.git", remote.display()));
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
    // Reported in the server's own spelling, the only one it accepts.
    let reports = api.reports.lock().unwrap().clone();
    assert_eq!(reports, [vec![CheckoutResult { path: app.path.clone(), state: "ready", category: None }]]);

    // Remembered: the next boot leaves it alone and reports nothing new.
    git(&local, &["switch", "-qc", "my-own-branch"]);
    assert_eq!(launcher.pass().unwrap(), Pass::None);
    assert_eq!(git(&local, &["branch", "--show-current"]), "my-own-branch");
    assert_eq!(api.reports.lock().unwrap().len(), 1);
}

#[cfg(unix)]
#[test]
fn a_launch_named_through_a_link_to_the_root_starts_its_agent_in_the_root() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let api = FakeApi::new(None);
    let starter = Arc::new(FakeStarter::default());
    let (launcher, root, named_root) = linked(dir.path(), &remote, api.clone(), starter.clone());
    let app = to_clone(&named_root, "app", None);
    *api.intent.lock().unwrap() = Some(claim(vec![app.clone()]));

    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    let local = root.join("app");
    assert_eq!(git(&local, &["branch", "--show-current"]), WORK_BRANCH);
    // The agent works under the root's spelling, where the workspace's sessions are kept.
    assert_eq!(starter.starts.lock().unwrap()[0].0, local);
    // The branch goes back under the server's spelling of the checkout.
    assert_eq!(api.completions.lock().unwrap()[0].branches[0].path, app.path);
}

#[cfg(unix)]
#[test]
fn a_link_that_leads_anywhere_but_the_root_is_still_refused() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let api = FakeApi::new(None);
    let (launcher, root, named_root) = linked(dir.path(), &remote, api.clone(), Arc::new(FakeStarter::default()));
    let base = named_root.parent().unwrap().parent().unwrap().to_path_buf();
    // A link to somewhere else, and a link into a folder inside the root.
    std::fs::create_dir_all(base.join("elsewhere")).unwrap();
    std::os::unix::fs::symlink(base.join("elsewhere"), base.join("away")).unwrap();
    std::fs::create_dir_all(root.join("nested")).unwrap();
    std::os::unix::fs::symlink(root.join("nested"), base.join("deeper")).unwrap();
    let (away, deeper) = (to_clone(&base.join("away"), "app", None), to_clone(&base.join("deeper"), "lib", None));
    *api.checkout.lock().unwrap() = Some(plan(vec![away.clone(), deeper.clone()]));

    assert_eq!(launcher.pass().unwrap(), Pass::None);
    let categories: Vec<_> = api.reports.lock().unwrap()[0].iter().map(|result| (result.path.clone(), result.category.clone())).collect();
    assert_eq!(categories, [(away.path, Some("payload-invalid".into())), (deeper.path, Some("payload-invalid".into()))]);
    assert_eq!(std::fs::read_dir(base.join("elsewhere")).unwrap().count(), 0);
    assert_eq!(std::fs::read_dir(root.join("nested")).unwrap().count(), 0);
}

/// A new Box workspace's first launch, read from the JSON the server sends
/// (`claimLaunchIntent` with `launchCloneRepositories`: Codex with a model,
/// effort and mode, a prompt, one repository to clone with no `ref`, named
/// `<server's root>/<directory>`), on a root reached through a link as on
/// Box. Runtime 0.2.21, from before the root's two spellings were accepted,
/// refused exactly this launch as `payload-invalid` before cloning anything.
#[cfg(unix)]
#[test]
fn a_box_workspaces_first_launch_as_the_server_sends_it_starts_its_agent() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let starter = Arc::new(FakeStarter::default());
    let api = FakeApi::new(None);
    let (launcher, root, named_root) = linked(dir.path(), &remote, api.clone(), starter.clone());
    let named = named_root.join("app").to_string_lossy().into_owned();
    let work_branch = "terminalx/hello-0123456789ab";
    let launch: Claim = serde_json::from_value(json!({
        "launchId": "launch_1",
        "state": "deliver",
        "redelivery": false,
        "workBranch": work_branch,
        "title": "hello",
        "agent": "codex",
        "model": "gpt-6.1-sol",
        "effort": "low",
        "mode": "auto",
        "prompt": "hello",
        "repositories": [{ "owner": "acme", "name": "app", "path": named, "clone": { "provider": "github" } }]
    }))
    .unwrap();
    *api.intent.lock().unwrap() = Some(launch);

    assert_eq!(launcher.pass().unwrap(), Pass::Settled("started".into()));
    let completion = api.completions.lock().unwrap()[0].clone();
    assert_eq!((completion.outcome.as_str(), completion.category), ("started", None));
    // Cloned into the root on the workspace's branch; the agent works there.
    let local = root.join("app");
    assert_eq!(git(&local, &["branch", "--show-current"]), work_branch);
    assert_eq!(starter.starts.lock().unwrap()[0], (local, "hello".to_string(), Some("hello".to_string())));
    // The branch is reported under the server's spelling of the checkout.
    assert_eq!(completion.branches[0].path, named);
}

#[test]
fn the_claim_reads_a_checkout_plan_next_to_no_launch() {
    use std::io::{BufRead, BufReader, Read, Write};
    let serve = |reply: Value| {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut length = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0u8; length];
            reader.read_exact(&mut body).unwrap();
            let reply = reply.to_string();
            write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len()).unwrap();
        });
        let api = HttpMailboxApi::new(&origin, Arc::new(|| Some(zeroize::Zeroizing::new("runtime-credential".to_string()))));
        let claimed = api.claim("incarnation-aaaaaaaaaaaa").unwrap();
        server.join().unwrap();
        claimed
    };
    let claimed = serve(json!({ "v": 1, "launch": null, "checkout": {
        "workBranch": WORK_BRANCH,
        "repositories": [{ "owner": "acme", "name": "app", "path": "/var/lib/terminalx/workspace/app", "ref": "main", "clone": { "provider": "github" } }]
    } }));
    assert_eq!(claimed.launch, None);
    let plan = claimed.checkout.expect("the plan");
    assert_eq!(plan.work_branch, WORK_BRANCH);
    assert_eq!(plan.repositories[0].clone, Some(CloneSource { provider: "github".into() }));
    // A server from before this, and a plan this runtime cannot read.
    assert_eq!(serve(json!({ "v": 1, "launch": null })), Claimed::default());
    assert_eq!(serve(json!({ "v": 1, "launch": null, "checkout": { "repositories": "?" } })), Claimed::default());
}

#[cfg(unix)]
#[test]
fn a_failed_checkout_is_reported_to_the_server_and_tried_again_until_it_works() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let (late, app) = (to_clone(&root, "late", None), to_clone(&root, "app", Some("main")));
    let api = FakeApi::new(None);
    *api.checkout.lock().unwrap() = Some(plan(vec![late.clone(), app.clone()]));
    let launcher = cloning(dir.path(), "workspace", &remote, api.clone(), Arc::new(FakeStarter::default()));

    // One repository cannot be reached yet: the person is told which, and why.
    assert_eq!(launcher.pass_once().unwrap(), (Pass::None, true), "worth trying again");
    let failed = CheckoutResult { path: late.path.clone(), state: "failed", category: Some("repository-clone-failed".into()) };
    let ready = |repository: &Repository| CheckoutResult { path: repository.path.clone(), state: "ready", category: None };
    assert_eq!(*api.reports.lock().unwrap(), [vec![failed.clone(), ready(&app)]]);
    // Only what the server stores: a path, a state, a category. No output of Git.
    let sent = serde_json::to_value(&api.reports.lock().unwrap()[0]).unwrap();
    assert_eq!(sent, json!([{ "path": late.path, "state": "failed", "category": "repository-clone-failed" }, { "path": app.path, "state": "ready" }]));

    // Still unreachable: reported again, for the repository still to do.
    assert_eq!(launcher.pass_once().unwrap(), (Pass::None, true));
    assert_eq!(api.reports.lock().unwrap()[1], [failed]);

    // Access is granted: the next try clones it, says so, and stops trying.
    remotes(dir.path(), &["late"]);
    assert_eq!(launcher.pass_once().unwrap(), (Pass::None, false));
    assert_eq!(api.reports.lock().unwrap()[2], [ready(&late)]);
    assert_eq!(git(Path::new(&late.path), &["branch", "--show-current"]), WORK_BRANCH);
    // Everything is set up: nothing more to do, nothing more to say.
    assert_eq!(launcher.pass_once().unwrap(), (Pass::None, false));
    assert_eq!(api.reports.lock().unwrap().len(), 3);
}

#[cfg(unix)]
#[test]
fn a_checkout_only_the_person_can_mend_is_reported_once_and_not_retried() {
    let dir = tempfile::tempdir().unwrap();
    let remote = remotes(dir.path(), &["app"]);
    let root = dir.path().join("workspace");
    let app = to_clone(&root, "app", None);
    // Files of someone's are already where the repository goes.
    std::fs::create_dir_all(root.join("app")).unwrap();
    std::fs::write(root.join("app").join("notes.txt"), "mine\n").unwrap();
    let api = FakeApi::new(None);
    *api.checkout.lock().unwrap() = Some(plan(vec![app.clone()]));
    let launcher = cloning(dir.path(), "workspace", &remote, api.clone(), Arc::new(FakeStarter::default()));
    assert_eq!(launcher.pass_once().unwrap(), (Pass::None, false), "waiting will not move the files");
    assert_eq!(api.reports.lock().unwrap()[0][0].category.as_deref(), Some("repository-path-occupied"));

    // A plan the runtime refuses is reported too, and not retried.
    let outside = Repository { path: dir.path().join("elsewhere").join("app").to_string_lossy().into_owned(), ..app.clone() };
    let api = FakeApi::new(None);
    *api.checkout.lock().unwrap() = Some(plan(vec![outside]));
    let launcher = cloning(dir.path(), "other", &remote, api.clone(), Arc::new(FakeStarter::default()));
    assert_eq!(launcher.pass_once().unwrap(), (Pass::None, false));
    assert_eq!(api.reports.lock().unwrap()[0][0].category.as_deref(), Some("payload-invalid"));
}

#[test]
fn retries_slow_down_to_half_an_hour_and_the_claim_names_both_capabilities() {
    let delays: Vec<u64> = (0..7).map(|attempt| checkout_retry_delay(attempt).as_secs()).collect();
    assert_eq!(delays, [60, 300, 900, 1800, 1800, 1800, 1800]);
    assert_eq!(CLAIM_CAPABILITIES.split(',').collect::<Vec<_>>(), ["launch-clone-v1", "launch-checkout-v1"]);
}

#[test]
fn the_checkout_report_goes_to_its_route_and_an_older_server_is_not_an_error() {
    use std::io::{BufRead, BufReader, Read, Write};
    let serve = |status: &'static str| {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut first = String::new();
            reader.read_line(&mut first).unwrap();
            let mut length = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0u8; length];
            reader.read_exact(&mut body).unwrap();
            let reply = "{\"v\":1}";
            write!(stream, "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len()).unwrap();
            (first, String::from_utf8(body).unwrap())
        });
        let api = HttpMailboxApi::new(&origin, Arc::new(|| Some(zeroize::Zeroizing::new("runtime-credential".to_string()))));
        let result = api.report_checkout(&[CheckoutResult { path: "/var/lib/terminalx/workspace/app".into(), state: "failed", category: Some("repository-access-denied".into()) }]);
        let (first, body) = server.join().unwrap();
        (result, first, body)
    };
    let (result, first, body) = serve("200 OK");
    assert!(result.is_ok());
    assert!(first.starts_with("POST /v1/cloud-workspace-bootstrap/launch-intent/checkout "), "{first}");
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({ "v": 1, "repositories": [{ "path": "/var/lib/terminalx/workspace/app", "state": "failed", "category": "repository-access-denied" }] }));
    assert!(serve("404 Not Found").0.is_ok(), "a server from before the report");
    assert!(serve("503 Service Unavailable").0.is_err());
}
