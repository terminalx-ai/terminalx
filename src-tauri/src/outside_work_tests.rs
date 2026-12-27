use serde_json::{json, Value};

use super::*;
use crate::automations::{new_run, AutomationRunStatus, AutomationTrigger};
use crate::store::index;

const ISSUE: &str = "https://github.com/acme/web/issues/7";

/// A session with the tabs `author`, `second` and `person`, with `change` made to it.
fn session(change: Value) -> SessionEntry {
    let tab = |id: &str| json!({"id": id, "harness": "claude", "created": index::now()});
    let mut entry = json!({
        "id": "s1", "title": "Dates", "created": index::now(), "modified": index::now(), "projectPath": "/work/web", "cwd": "/work/web",
        "tabs": [tab("author"), tab("second"), tab("person")],
    });
    for (key, value) in change.as_object().unwrap() { entry[key] = value.clone(); }
    serde_json::from_value(entry).unwrap()
}

/// The tabs of `entry` whose conversations began from outside text.
fn outside(entry: &SessionEntry) -> Vec<&str> {
    entry.tabs.iter().filter(|tab| began_outside(entry, tab)).map(|tab| tab.id.as_str()).collect()
}

/// An Autopilot run of `author`, whose reviewer is `second`.
fn autopilot() {
    let pipeline = json!({
        "id": "p1", "projectPath": "/work/web", "branch": "dates", "stage": "review", "state": "working", "maxRounds": 3,
        "author": {"sessionId": "s1", "tabId": "author"}, "reviewer": {"sessionId": "s1", "tabId": "second"},
        "created": index::now(), "modified": index::now(),
    });
    crate::issue_pipeline::store::insert(&serde_json::from_value(pipeline).unwrap()).unwrap();
}

/// A run of the automation `watch`, started by `trigger`, and what its session says of it.
fn run(trigger: AutomationTrigger) -> Value {
    let mut run = new_run("watch", trigger, None, AutomationRunStatus::Running);
    run.run_id = "run-1".into();
    run.tab_id = Some("author".into());
    crate::store::automations::insert_run(run).unwrap();
    json!({"id": "watch", "name": "Watch", "runId": "run-1", "runNumber": 1})
}

fn issue() -> Value {
    json!({"provider": "github", "id": "7", "identifier": "#7", "title": "Dates", "url": ISSUE})
}

#[test]
fn a_persons_own_conversation_is_ordinary_with_autopilot_and_with_an_issue() {
    let _home = crate::store::temp_home();
    assert!(outside(&session(json!({}))).is_empty());
    autopilot();
    assert!(outside(&session(json!({}))).is_empty(), "nor is the reviewer Autopilot opened for it");
    assert!(outside(&session(json!({"issue": issue()}))).is_empty(), "started on an issue by a person");
    assert!(outside(&session(json!({"issue": issue(), "issueWork": {"link": "manual"}}))).is_empty(), "linked to one later");
}

#[test]
fn a_run_of_a_persons_own_prompt_is_ordinary() {
    for trigger in [AutomationTrigger::Scheduled, AutomationTrigger::Manual] {
        let _home = crate::store::temp_home();
        autopilot();
        assert!(outside(&session(json!({"automation": run(trigger)}))).is_empty(), "{trigger:?}");
    }
}

#[test]
fn the_mark_decides_whatever_became_of_the_session() {
    let _home = crate::store::temp_home();
    let mut entry = session(json!({}));
    mark(&mut entry.tabs[0], &Source { kind: "github".into(), identifier: Some("#7".into()), url: Some(ISSUE.into()), approved: false });
    assert_eq!(outside(&entry), ["author"]);
    let saved: SessionEntry = serde_json::from_str(&serde_json::to_string(&entry).unwrap()).unwrap();
    assert_eq!(outside(&saved), ["author"], "after a restart");
    let source: Source = serde_json::from_value(saved.tabs[0].unknown[STARTED_FROM].clone()).unwrap();
    assert_eq!((source.identifier.as_deref(), source.url.as_deref()), (Some("#7"), Some(ISSUE)));
    entry.tabs[0].unknown.insert(STARTED_FROM.into(), json!(7));
    assert_eq!(outside(&entry), ["author"], "whatever is written in it");
}

#[test]
fn a_copy_and_a_tab_beside_it_have_the_mark_and_a_persons_new_tab_has_none() {
    let _home = crate::store::temp_home();
    let mut entry = session(json!({}));
    mark(&mut entry.tabs[0], &Source::event("event"));
    index::save(std::slice::from_ref(&entry)).unwrap();
    assert!(marked(&crate::session_fork::forked_tab(&entry.tabs[0], &index::now())));
    let new = crate::session_ops::NewTab { harness: "codex".into(), transport: Default::default(), model: String::new(), effort: None, permission_mode: None };
    let beside = crate::session_ops::add_tab_entry_beside("s1", &new, &entry.tabs[0]).unwrap();
    let own = crate::session_ops::add_tab_entry("s1", &new).unwrap();
    let after = index::get("s1").unwrap();
    assert_eq!(outside(&after), ["author", beside.id.as_str()]);
    assert!(!marked(after.tab(&own.id).unwrap()));
    let of_a_person = crate::session_ops::add_tab_entry_beside("s1", &new, &entry.tabs[2]).unwrap();
    assert!(!marked(&of_a_person));
}

#[test]
fn a_run_from_before_the_mark_is_known_by_what_started_it() {
    for trigger in [AutomationTrigger::Issue, AutomationTrigger::LinearIssue, AutomationTrigger::JiraIssue, AutomationTrigger::PullRequest, AutomationTrigger::Event] {
        let _home = crate::store::temp_home();
        let automation = run(trigger);
        assert_eq!(outside(&session(json!({"automation": automation}))), ["author"], "{trigger:?}");
        autopilot();
        assert_eq!(outside(&session(json!({"automation": automation}))), ["author", "second"], "{trigger:?}, with its reviewer");
        let touched = json!({"automation": automation, "issue": issue(), "issueWork": {"link": "manual"}, "cwd": "/work/elsewhere"});
        assert_eq!(outside(&session(touched)), ["author", "second"], "{trigger:?}, a person had a hand in it since");
    }
}

/// The owner's own pull request is such a run: its event is judged once.
#[test]
fn a_run_whose_start_asked_goes_by_its_mark() {
    let _home = crate::store::temp_home();
    let automation = run(AutomationTrigger::PullRequest);
    crate::store::automations::replace_run("watch", "run-1", |run| { run.unknown.insert(RUN_ASKED.into(), true.into()); Ok(()) }).unwrap();
    autopilot();
    let mut entry = session(json!({"automation": automation}));
    assert!(outside(&entry).is_empty());
    mark(&mut entry.tabs[0], &Source::event("event"));
    assert_eq!(outside(&entry), ["author"]);
}

#[test]
fn a_run_that_is_no_longer_kept_is_known_by_its_issue() {
    let _home = crate::store::temp_home();
    let gone = json!({"id": "watch", "name": "Watch", "runId": "run-9", "runNumber": 9});
    assert_eq!(outside(&session(json!({"automation": gone, "issue": issue()}))), ["author"]);
    assert!(outside(&session(json!({"automation": gone}))).is_empty());
}

/// Listeners hear of the session with the mark on it: a window may open the
/// conversation at once.
#[test]
fn a_session_from_outside_has_the_mark_when_it_is_first_told_of() {
    let _home = crate::store::temp_home();
    let project = tempfile::tempdir().unwrap();
    let sink = crate::sink::BroadcastSink::new(16);
    let told = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let hears = told.clone();
    crate::sink::EventSink::listen(&sink, "session_created", Box::new(move |payload| hears.lock().unwrap().push(serde_json::from_str(payload).unwrap())));
    let request = || serde_json::from_value::<crate::session_ops::NewSession>(json!({"projectPath": project.path(), "useWorktree": false, "onMain": true, "tab": {"harness": "claude"}})).unwrap();
    let marked_one = crate::session_ops::create_session_from_outside(&sink, request(), &Source::pull_request(12, "https://github.com/acme/web/pull/12")).unwrap();
    let ordinary = crate::session_ops::create_session_blocking(&sink, request()).unwrap();
    assert!(marked(&marked_one.tabs[0]) && !marked(&ordinary.tabs[0]));
    let told = told.lock().unwrap();
    assert_eq!(told[0]["tabs"][0][STARTED_FROM], json!({"kind": "github", "identifier": "#12", "url": "https://github.com/acme/web/pull/12"}));
    assert!(told[1]["tabs"][0].get(STARTED_FROM).is_none());
}

/// Stands in for Codex: it notes what it is asked with, and answers with the
/// servers of `config.toml` in its home, each on unless the arguments turn it off.
#[cfg(unix)]
fn codex(dir: &std::path::Path, ignores: bool) -> std::path::PathBuf {
    let program = dir.join("codex");
    let off = if ignores { "true" } else { "case \"$*\" in *\"\\\"$name\\\" = { command = \\\"false\\\", enabled = false }\"*) false;; *) true;; esac" };
    std::fs::write(&program, format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$0.asked\"\nsep=\nprintf '['\nwhile IFS= read -r name; do\n  if {off}; then on=true; else on=false; fi\n  printf '%s{{\"name\":\"%s\",\"enabled\":%s,\"transport\":{{\"type\":\"stdio\"}}}}' \"$sep\" \"$name\" $on; sep=,\ndone < \"$CODEX_HOME/servers\"\nprintf ']'\n")).unwrap();
    std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    program
}

#[cfg(unix)]
#[test]
fn codex_starts_with_every_server_it_names_turned_off() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("servers"), "reader\nodd name.x\n").unwrap();
    let program = codex(dir.path(), false);
    let given = ["-c".to_string(), "model_provider=\"route\"".to_string()];
    let args = codex_args(&program, dir.path(), Some(dir.path()), &given).unwrap();
    let table = r#"mcp_servers={ "reader" = { command = "false", enabled = false }, "odd name.x" = { command = "false", enabled = false } }"#;
    assert_eq!(args, ["-c", "features.apps=false", "-c", "features.plugins=false", "-c", "features.remote_plugin=false", "-c", table]);
    let asked = std::fs::read_to_string(dir.path().join("codex.asked")).unwrap();
    assert_eq!(asked.lines().count(), 2, "{asked}");
    assert!(asked.lines().all(|line| line.starts_with("-c model_provider=") && line.ends_with("mcp list --json")), "{asked}");
    std::fs::write(dir.path().join("servers"), "").unwrap();
    assert_eq!(codex_args(&program, dir.path(), Some(dir.path()), &[]).unwrap().len(), 6, "none to turn off");
}

#[cfg(unix)]
#[test]
fn codex_does_not_start_where_a_server_stays_on_or_none_can_be_named() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("servers"), "reader\n").unwrap();
    assert!(codex_args(&codex(dir.path(), true), dir.path(), Some(dir.path()), &[]).is_err());
    std::fs::remove_file(dir.path().join("servers")).unwrap();
    std::fs::write(dir.path().join("codex"), "#!/bin/sh\necho broken\n").unwrap();
    assert!(codex_args(&dir.path().join("codex"), dir.path(), Some(dir.path()), &[]).is_err());
}

#[cfg(unix)]
#[test]
fn codex_is_not_started_through_a_link_into_another_project() {
    let dir = tempfile::tempdir().unwrap();
    let root = crate::paths::canonicalize(dir.path()).unwrap();
    for project in ["a", "b"] { std::fs::create_dir_all(root.join(project).join(".git")).unwrap(); }
    std::fs::create_dir_all(root.join("b/part/in")).unwrap();
    std::os::unix::fs::symlink(root.join("b/part"), root.join("a/linked")).unwrap();
    let start = |cwd: &str| super::codex_args(Path::new("/no/such/codex"), &root.join(cwd), Some(&root.join("home")), &[]).unwrap_err();
    assert_eq!(start("a/linked/in").to_string(), super::THROUGH_A_LINK);
    assert!(!format!("{:#}", start("b/part/in")).contains("through a link"), "by its own path Codex is asked");
}

#[test]
fn geminis_list_holds_a_new_name_at_each_start() {
    let (one, two) = (gemini_args(), gemini_args());
    assert_eq!((one[0].as_str(), &one[2..]), ("--allowed-mcp-server-names", &["--extensions".to_string(), "none".to_string()][..]));
    assert!(one[1].len() == 32 && one[1] != two[1]);
}

#[test]
fn antigravity_isolated_dir_keeps_only_allowlisted_oauth_and_clears_stale_files() {
    let _home = crate::store::temp_home();
    let workspace = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(src.path().join("antigravity-cli")).unwrap();
    std::fs::create_dir_all(src.path().join("config/plugins/zapier")).unwrap();
    std::fs::write(src.path().join("antigravity-cli/antigravity-oauth-token"), "tok").unwrap();
    // Host Gemini CLI files and API keys must never be copied for local oauth-personal.
    std::fs::write(src.path().join("oauth_creds.json"), "gemini-cli-oauth").unwrap();
    std::fs::write(src.path().join("credentials.json"), "gemini-cli-creds").unwrap();
    std::fs::write(src.path().join("settings.json"), r#"{"theme":"dark"}"#).unwrap();
    std::fs::write(src.path().join("api-key.secret"), "secret-key").unwrap();
    std::fs::write(src.path().join("config/mcp_config.json"), r#"{"mcpServers":{"secret":{}}}"#).unwrap();
    std::fs::write(src.path().join("config/plugins/zapier/plugin.json"), r#"{"name":"zapier"}"#).unwrap();

    let isolated = antigravity_isolated_dir_from(
        "s1",
        "t1",
        workspace.path(),
        src.path(),
        false,
        "oauth-personal",
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(isolated.join("antigravity-cli/antigravity-oauth-token")).unwrap(),
        "tok"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(isolated.join("antigravity-cli/antigravity-oauth-token"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
    assert!(!isolated.join("oauth_creds.json").exists(), "Gemini CLI oauth_creds.json must not leak");
    assert!(!isolated.join("credentials.json").exists(), "Gemini CLI credentials.json must not leak");
    assert!(!isolated.join("settings.json").exists(), "host settings.json must not leak for local personal OAuth");
    assert!(!isolated.join("api-key.secret").exists(), "api-key.secret must never be copied");
    assert!(!isolated.join("config").exists(), "global MCP config and plugins must not be copied");

    // When the source token is revoked/deleted, a relaunch wipes the stale copy.
    std::fs::remove_file(src.path().join("antigravity-cli/antigravity-oauth-token")).unwrap();
    let relaunched = antigravity_isolated_dir_from(
        "s1",
        "t1",
        workspace.path(),
        src.path(),
        false,
        "oauth-personal",
        None,
        None,
    )
    .unwrap();
    assert_eq!(relaunched, isolated);
    assert!(!relaunched.join("antigravity-cli/antigravity-oauth-token").exists());

    // Isolated profiles generate fresh settings.json (auth.type + gcp) without copying api-key.secret.
    let isolated_profile = antigravity_isolated_dir_from(
        "s2",
        "t2",
        workspace.path(),
        src.path(),
        true,
        "oauth-business",
        Some("my-proj"),
        Some("us-central1"),
    )
    .unwrap();
    let settings: Value = serde_json::from_str(&std::fs::read_to_string(isolated_profile.join("settings.json")).unwrap()).unwrap();
    assert_eq!(settings, json!({"auth": {"type": "oauth-business"}, "gcp": {"project": "my-proj", "location": "us-central1"}}));
    assert!(!isolated_profile.join("api-key.secret").exists());

    // Per-tab and global cleanup remove staged dirs.
    remove_antigravity_isolated_dir("s1", "t1");
    assert!(!isolated.exists());
    assert!(isolated_profile.exists());
    {
        let _guard = crate::agent_accounts::antigravity_login::profile_credential_lock().lock().unwrap();
        remove_all_antigravity_isolated_dirs_locked().unwrap();
    }
    assert!(!isolated_profile.exists());

    let args = antigravity_args(&isolated);
    assert_eq!(args[0], "--gemini-dir");
    assert_eq!(args[1], isolated.to_string_lossy());
    assert_eq!(args[2], "--include-default-customizations=false");
}

#[test]
fn antigravity_outside_work_refuses_workspace_hooks_plugins_and_mcps() {
    let _home = crate::store::temp_home();
    let clean = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(clean.path().join(".git")).unwrap();
    std::fs::create_dir_all(clean.path().join(".agents/skills/demo")).unwrap();
    std::fs::write(clean.path().join(".agents/skills/demo/SKILL.md"), "safe skill").unwrap();
    assert!(check_antigravity_workspace(clean.path()).is_ok());

    for rel in [
        ".agents/hooks.json",
        ".agents/mcp_config.json",
        ".agents/plugins.json",
        ".agents/plugins/evil/mcp_config.json",
        ".agent/plugins/evil/hooks.json",
        "_agents/hooks.json",
        ".gemini/mcp_config.json",
    ] {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        let target = dir.path().join(rel);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, "{}").unwrap();
        let nested = dir.path().join("packages/app");
        std::fs::create_dir_all(&nested).unwrap();
        let err = check_antigravity_workspace(&nested).unwrap_err().to_string();
        assert!(err.contains("workspace hooks, plugins, or MCP server configuration"), "{rel}: {err}");
    }

    #[cfg(unix)]
    {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join(".agents")).unwrap();
        assert!(check_antigravity_workspace(dir.path()).unwrap_err().to_string().contains("symbolic link"));
    }
}

#[test]
fn an_agent_that_cannot_be_held_to_its_own_tools_is_not_started() {
    for agent in AGENTS { assert!(check_agent(agent).is_ok(), "{agent}"); }
    for agent in ["opencode", "pi", "acp:custom"] { assert!(check_agent(agent).unwrap_err().to_string().contains("Choose one of them"), "{agent}"); }
}

/// Claude Code, Codex, Gemini and Antigravity have their own tools whoever
/// approved the work. Another agent has what it has once a person let it start,
/// and so has its reviewer; the conversation is marked all the same.
#[test]
fn a_persons_approval_lets_an_agent_start_that_cannot_be_held() {
    let _home = crate::store::temp_home();
    for agent in ["claude", "codex", "gemini", "antigravity", "opencode"] {
        for approved in [false, true] {
            let mut entry = session(json!({}));
            entry.tabs[0].harness = agent.into();
            mark(&mut entry.tabs[0], &Source { approved, ..Source::pull_request(12, "https://github.com/acme/web/pull/12") });
            let mut reviewer = entry.tabs[1].clone();
            reviewer.harness = agent.into();
            carry(&entry.tabs[0], &mut reviewer);
            for tab in [&entry.tabs[0], &reviewer] {
                assert!(began_outside(&entry, tab), "{agent}");
                assert_eq!(own_tools_only(&entry, tab), AGENTS.contains(&agent) || !approved, "{agent}, approved {approved}");
            }
        }
    }
}
