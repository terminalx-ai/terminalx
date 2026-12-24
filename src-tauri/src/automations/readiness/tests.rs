use super::*;

fn need(harness: &str, mode: &str, github: bool) -> Need {
    Need { project: "/repo".into(), harness: harness.into(), mode: mode.into(), github }
}

fn all_there() -> Facts {
    Facts { agent: Agent::Ready, root: false, github: Some(GithubFacts { gh: Gh::Connected, push: Push::Allowed, name: true, email: true, account: true }) }
}

fn with(change: impl FnOnce(&mut Facts)) -> Facts {
    let mut facts = all_there();
    change(&mut facts);
    facts
}

fn github(change: impl FnOnce(&mut GithubFacts)) -> Facts {
    with(|facts| change(facts.github.as_mut().unwrap()))
}

fn of<'a>(report: &'a Report, id: &str) -> &'a Item {
    report.items.iter().find(|item| item.id == id).unwrap_or_else(|| panic!("{id} is said"))
}

#[test]
fn a_computer_with_everything_is_ready() {
    let report = judge(&need("claude", "auto", true), &all_there());
    assert!(report.ready && report.missing().is_empty());
    assert!(report.items.iter().all(|item| item.standing == Standing::Ready && item.commands.is_empty()), "{report:?}");
}

#[test]
fn each_thing_that_is_missing_holds_it_back_and_says_how_to_mend_it() {
    for (facts, id, command) in [
        (github(|its| its.gh = Gh::SignedOut), "gh", "gh auth login"),
        (github(|its| its.gh = Gh::NotInstalled), "gh", "gh auth login"),
        (github(|its| its.push = Push::Refused), "gitPush", "gh auth setup-git"),
        (github(|its| its.name = false), "gitIdentity", "git config --global user.name \"Your Name\""),
        (github(|its| its.email = false), "gitIdentity", "git config --global user.email \"you@example.com\""),
        (with(|its| its.agent = Agent::SignedOut), "agent", "claude"),
    ] {
        let report = judge(&need("claude", "auto", true), &facts);
        let item = of(&report, id);
        assert!(!report.ready && item.standing == Standing::Missing && item.commands == [command], "{item:?}");
        assert_eq!(report.missing(), item.text, "and nothing else is");
    }
    for facts in [github(|its| its.push = Push::NoRemote), with(|its| its.agent = Agent::NotInstalled)] {
        assert!(!judge(&need("claude", "auto", true), &facts).ready);
    }
}

#[test]
fn what_cannot_be_told_and_what_it_can_go_without_hold_nothing_back() {
    for facts in [
        github(|its| (its.gh, its.push) = (Gh::Unknown, Push::Unknown)),
        github(|its| its.account = false),
        with(|its| its.agent = Agent::Unknown),
    ] {
        assert!(judge(&need("claude", "auto", true), &facts).ready, "{facts:?}");
    }
}

#[test]
fn root_holds_back_claude_code_without_questions_and_nothing_else() {
    let root = with(|its| its.root = true);
    // An empty mode is the default one, which is bypass.
    for mode in ["bypass", "bypassPermissions", ""] {
        let report = judge(&need("claude", mode, true), &root);
        assert!(!report.ready && of(&report, "root").text.contains("Auto mode"), "{mode}");
    }
    assert!(judge(&need("claude", "auto", true), &root).ready);
    assert!(judge(&need("codex", "bypass", true), &root).ready);
}

#[test]
fn an_automation_that_needs_no_github_is_not_asked_about_it() {
    let facts = Facts { github: None, ..all_there() };
    let report = judge(&need("claude", "auto", false), &facts);
    assert!(report.ready && report.items.iter().all(|item| item.id == "agent"));
}

#[test]
fn github_is_needed_by_a_trigger_there_and_by_autopilot() {
    let input = |change: serde_json::Value| {
        let mut value = serde_json::json!({
            "name": "n", "projectPath": "/repo", "harness": "claude", "prompt": "p", "workspace": "newWorktree",
            "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "weekdays": [], "timezone": "UTC", "dtstart": "2026-09-01T09:00:00Z" },
        });
        for (key, change) in change.as_object().unwrap() { value[key] = change.clone(); }
        Need::of(&serde_json::from_value(value).unwrap()).github
    };
    assert!(!input(serde_json::json!({})));
    assert!(input(serde_json::json!({ "issueTrigger": { "provider": "github", "repo": "acme/web", "query": "label:bot" } })));
    assert!(input(serde_json::json!({ "pipeline": { "autoMerge": true, "resolveConflicts": true } })));
    assert!(!input(serde_json::json!({ "pipeline": { "autoMerge": false, "resolveConflicts": false } })));
}

#[test]
fn gits_words_tell_a_refused_credential_from_a_network_that_is_down() {
    for said in [
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
        "remote: Permission to acme/web.git denied to someone.\nfatal: unable to access 'https://github.com/acme/web.git/': The requested URL returned error: 403",
        "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
        "Host key verification failed.",
        "remote: Write access to repository not granted.",
    ] {
        assert!(refused(said), "{said}");
    }
    for said in ["fatal: unable to access 'https://github.com/acme/web.git/': Could not resolve host: github.com", "ssh: connect to host github.com port 22: Connection timed out", ""] {
        assert!(!refused(said), "{said}");
    }
}

/// Rehearsed for real: the branch it names is not there afterwards.
#[test]
fn a_rehearsed_push_changes_nothing() {
    let _home = crate::store::temp_home();
    let dir = tempfile::tempdir().unwrap();
    let (there, here) = (dir.path().join("there.git"), dir.path().join("here"));
    let git = |cwd: &Path, args: &[&str]| crate::git::run(cwd, args).unwrap();
    git(dir.path(), &["init", "-q", "--bare", there.to_str().unwrap()]);
    std::fs::create_dir(&here).unwrap();
    crate::cloud_agents::launch::init_blank_repository(&here, "main").unwrap();
    assert_eq!(push(&here), Push::NoRemote);
    git(&here, &["remote", "add", "origin", there.to_str().unwrap()]);
    assert_eq!(push(&here), Push::Allowed);
    assert!(git(&there, &["for-each-ref"]).trim().is_empty());
    std::fs::remove_dir_all(&there).unwrap();
    assert_eq!(push(&here), Push::Unknown);
}
