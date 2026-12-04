//! Jira through the control commands: read like the other trackers, never
//! written, and a session started from one of its issues has no pipeline.
//! Run in a child process of its own, as `control_issue_tests` are, since
//! the agent stub and the home folder are the process's.
use super::*;
use std::process::{Command, Stdio};

const CHILD: &str = "TERMINALX_TEST_JIRA_CONTROL";

fn run_child(name: &str) {
    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("child.log");
    let log = std::fs::File::create(&log_path).unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("control::jira_tests::{name}"), "--nocapture"])
        .env(CHILD, "1").env("HOME", dir.path()).env("USERPROFILE", dir.path()).env("CLAUDE_CONFIG_DIR", dir.path().join("claude"))
        .stdout(log.try_clone().unwrap()).stderr(log).stdin(Stdio::null()).spawn().unwrap();
    let until = Instant::now() + Duration::from_secs(90);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() { break status; }
        if Instant::now() >= until {
            child.kill().unwrap(); child.wait().unwrap();
            panic!("{name} exceeded deadline: {}", std::fs::read_to_string(log_path).unwrap());
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let output = std::fs::read_to_string(&log_path).unwrap();
    assert!(status.success(), "{output}");
    assert!(output.contains(&format!("test control::jira_tests::{name} ... ok")), "the child ran nothing: {output}");
}

/// Jira is read through the same commands as the other trackers, is never
/// written to, and a session started from one of its issues has no pipeline.
#[test]
fn jira_issues_are_listed_viewed_and_started_from_but_never_written() {
    run_child("jira_child");
}

#[test]
fn jira_child() {
    if std::env::var(CHILD).as_deref() != Ok("1") { return; }
    use crate::issues::jira::tests::{creds, serve, ISSUE, SEARCH};
    let _home = crate::store::temp_home();
    let root = crate::store::root().unwrap();
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    // Availability only: the prompt is queued, and no real agent is invoked.
    std::fs::write(bin.join("claude"), "#!/bin/sh\nexit 0\n").unwrap();
    crate::binpath::runnable_for_tests(bin.join("claude"));
    assert!(crate::binpath::set_priority_dir(&bin));
    let repo = super::tests::git_repo();
    let project = projects::add(repo.path().to_str().unwrap()).unwrap();
    let (service, _sink) = super::tests::headless_service();
    let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(Duration::from_secs(60)));
    let (url, seen) = serve(|path, _| match path {
        "/rest/api/3/search/jql" => {
            let mut page: Value = serde_json::from_str(SEARCH).unwrap();
            page["isLast"] = json!(true);
            (200, page.to_string())
        }
        "/rest/api/3/issue/ENG-42" => (200, ISSUE.to_string()),
        _ => (404, "{}".into()),
    });
    let list = json!({"project": project.path, "provider": "jira", "team": "ENG", "search": "login"});
    let start = || json!({"project": project.path, "agent": "claude", "issue": "ENG-42", "provider": "jira", "useWorktree": true});

    crate::issues::jira::with_jira_credentials(Some(creds()), || crate::issues::jira::with_jira_api(url, || {
        // Off by default: nothing is read and nothing is created.
        let error = service.execute("issues.list", list.clone(), "off").unwrap_err();
        assert_eq!(error.code, "integration_unavailable");
        assert!(error.message.contains("Settings → Experimental → Jira"), "{}", error.message);
        assert_eq!(service.execute("sessions.create", start(), "off").unwrap_err().code, "integration_unavailable");
        assert!(index::load().unwrap().is_empty());
        assert!(seen.lock().unwrap().is_empty());

        let mut settings = crate::store::settings::load();
        settings.experimental.jira = true;
        crate::store::settings::save(&settings).unwrap();

        let listed = service.execute("issues.list", list.clone(), "list").unwrap();
        assert_eq!(listed["provider"], "jira");
        let keys: Vec<&str> = listed["issues"].as_array().unwrap().iter().map(|issue| issue["identifier"].as_str().unwrap()).collect();
        assert_eq!(keys, ["ENG-42", "ENG-7"]);
        assert_eq!(listed["issues"][0]["url"], "https://acme.atlassian.net/browse/ENG-42");
        assert_eq!(seen.lock().unwrap()[0].param("jql"), Some(r#"project = "ENG" AND resolution is empty AND summary ~ "login" ORDER BY updated DESC"#));
        let mut no_key = list.clone();
        no_key.as_object_mut().unwrap().remove("team");
        assert!(service.execute("issues.list", no_key, "no-key").unwrap_err().message.contains("--team"));

        let viewed = service.execute("issues.view", json!({"project": project.path, "issue": "ENG-42", "provider": "jira"}), "view").unwrap();
        assert_eq!(viewed["issue"]["identifier"], "ENG-42");
        assert_eq!(viewed["issue"]["capabilities"]["readOnly"], true);
        assert!(viewed["issue"]["description"].as_str().unwrap().starts_with("## What happens"));
        // The browse link on the connected site is the same issue.
        let linked = service.execute("issues.view", json!({"project": project.path, "issue": "https://acme.atlassian.net/browse/ENG-42"}), "link").unwrap();
        assert_eq!(linked["issue"]["provider"], "jira");

        // Every write is refused before anything is sent, and never falls back to GitHub.
        let asked = seen.lock().unwrap().len();
        for (command, params) in [
            ("issues.comment", json!({"project": project.path, "issue": "ENG-42", "provider": "jira", "body": "x"})),
            ("issues.comment", json!({"project": project.path, "issue": "https://acme.atlassian.net/browse/ENG-42", "body": "x"})),
            ("issues.status", json!({"project": project.path, "issue": "ENG-42", "provider": "jira", "to": "Done"})),
            ("issues.assign", json!({"project": project.path, "issue": "ENG-42", "provider": "jira", "me": true})),
            ("issues.label", json!({"project": project.path, "issue": "ENG-42", "provider": "jira", "add": ["bug"]})),
            ("issues.create", json!({"project": project.path, "provider": "jira", "title": "x"})),
        ] {
            let error = service.execute(command, params, "write").unwrap_err();
            assert_eq!((error.code.as_str(), error.message.as_str()), ("unsupported", "Jira issues are read-only in TerminalX."), "{command}");
        }
        assert_eq!(seen.lock().unwrap().len(), asked);

        // Pipeline switches cannot be given with a Jira issue; nothing is created.
        let mut switched = start();
        switched["autoMerge"] = json!(true);
        assert!(service.execute("sessions.create", switched, "switched").unwrap_err().message.contains("no issue pipeline"));
        assert!(index::load().unwrap().is_empty());

        // Even with the project's pipeline on, a Jira issue's session has none.
        projects::update(&project.path, projects::ProjectPatch { issue_pipeline: Some(projects::IssuePipelineSettings { auto_merge: Some(true), ..Default::default() }), ..Default::default() }).unwrap();
        let started = service.execute("sessions.create", start(), "start").unwrap();
        assert_eq!(started["session"]["issue"]["provider"], "jira");
        assert_eq!(started["session"]["issue"]["identifier"], "ENG-42");
        assert_eq!(started["session"]["issue"]["url"], "https://acme.atlassian.net/browse/ENG-42");
        assert!(started["pipeline"].is_null(), "{started}");
        assert!(started["pipelineNote"].as_str().unwrap().contains("no issue pipeline"));
        assert!(crate::issue_pipeline::store::list().unwrap().is_empty());
        // Nor through `pipelines start` on its tab afterwards, with or without adopting a pull request.
        for adopt in [false, true] {
            let error = service.execute("pipelines.start", json!({"target": started["sessionId"], "adoptPr": adopt}), "pipeline").unwrap_err();
            assert!(error.message.contains("A Jira issue has no pipeline in TerminalX"), "{}", error.message);
        }
        assert!(crate::issue_pipeline::store::list().unwrap().is_empty());
    }));
}
