use super::*;

fn need(harness: &str, mode: &str, github: bool) -> Need {
    Need { project: "/repo".into(), harness: harness.into(), mode: mode.into(), github, pushes: github, autopilot: github, tickets: github, unasked: false, asks_trust: false }
}

fn all_there() -> Facts {
    Facts { agent: Agent::Ready, root: false, claude_auto_disabled: false, merges: Merges::ByItself, trusted: true, github: Some(GithubFacts { gh: Gh::Connected, push: Push::Allowed, name: true, email: true, account: true }) }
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

    let root_no_auto = with(|its| { its.root = true; its.claude_auto_disabled = true; });
    let report = judge(&need("claude", "bypassPermissions", true), &root_no_auto);
    assert!(!report.ready && of(&report, "root").text.contains("Ask every time"));

    // Explicit Auto mode is also held back whenever Claude settings disable Auto mode, even as non-root.
    let no_auto = with(|its| its.claude_auto_disabled = true);
    let auto_report = judge(&need("claude", "auto", true), &no_auto);
    assert!(!auto_report.ready && of(&auto_report, "autoDisabled").text.contains("Auto mode is disabled"));
    assert!(judge(&need("claude", "manual", true), &no_auto).ready);
    assert!(judge(&need("codex", "auto", true), &no_auto).ready);
}

#[test]
fn a_project_that_leaves_merges_to_a_person_says_so_and_holds_nothing_back() {
    for (merges, id) in [(Merges::InTrial, "trial"), (Merges::ByAPerson, "personMerges")] {
        let facts = with(|its| its.merges = merges);
        let report = judge(&need("claude", "auto", true), &facts);
        assert!(report.ready && of(&report, id).standing == Standing::Advice && of(&report, id).text.contains("Ready to merge"));
        let alone = Need { autopilot: false, ..need("claude", "auto", true) };
        assert!(judge(&alone, &facts).items.iter().all(|item| item.id != id), "without Autopilot nothing would be merged anyway");
    }
}

/// As a project is on the day it is added, on a server as here.
#[test]
fn a_new_project_is_in_trial_until_a_person_ends_it() {
    let _home = crate::store::temp_home();
    let dir = tempfile::tempdir().unwrap();
    let project = crate::store::projects::add(&dir.path().to_string_lossy()).unwrap().path;
    assert_eq!(merges(Path::new(&project)), Merges::InTrial);
    crate::store::projects::leave_trial(&project).unwrap();
    assert_eq!(merges(Path::new(&project)), Merges::ByItself);
    assert_eq!(merges(Path::new("/not/attached")), Merges::ByAPerson);
}

#[test]
fn an_automation_that_needs_no_github_is_not_asked_about_it() {
    let facts = Facts { github: None, ..all_there() };
    let report = judge(&need("claude", "auto", false), &facts);
    assert!(report.ready && report.items.iter().all(|item| item.id == "agent"));
}

#[test]
fn a_project_nobody_trusted_is_said_where_the_agent_would_ask_and_holds_nothing_back() {
    let untrusted = with(|its| its.trusted = false);
    let said = |change: serde_json::Value| {
        let report = judge(&needed(change), &untrusted);
        assert!(report.ready, "{report:?}");
        report.items.iter().any(|item| item.id == "trust" && item.standing == Standing::Advice)
    };
    let pull_request = serde_json::json!({ "eventTrigger": { "source": { "kind": "githubPullRequest", "repo": "acme/web", "events": ["opened"] } } });
    assert!(said(serde_json::json!({})) && said(pull_request));
    // Answered for these, or past the question already.
    assert!(!said(serde_json::json!({ "issueTrigger": { "provider": "github", "repo": "acme/web", "query": "label:bot" } })));
    assert!(!said(serde_json::json!({ "eventTrigger": { "source": { "kind": "linearIssue", "teamId": "team" } } })));
    assert!(!said(serde_json::json!({ "tickets": { "repo": "acme/web", "labels": ["upkeep"], "maxOpen": 3 } })));
    assert!(!said(serde_json::json!({ "workspace": "session", "sessionId": "s" })));
    assert!(!said(serde_json::json!({ "harness": "codex" })));
    assert!(judge(&needed(serde_json::json!({})), &all_there()).items.iter().all(|item| item.id != "trust"));
}

/// What an automation needs that is set up as `change` says.
fn needed(change: serde_json::Value) -> Need {
    let mut value = serde_json::json!({
        "name": "n", "projectPath": "/repo", "harness": "claude", "prompt": "p", "workspace": "newWorktree",
        "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "weekdays": [], "timezone": "UTC", "dtstart": "2026-09-01T09:00:00Z" },
    });
    for (key, change) in change.as_object().unwrap() { value[key] = change.clone(); }
    Need::of(&serde_json::from_value(value).unwrap())
}

#[test]
fn one_that_only_opens_tickets_needs_the_sign_in_and_no_push() {
    let mut facts = all_there();
    facts.github = Some(GithubFacts { gh: Gh::Connected, push: Push::Refused, name: false, email: false, account: false });
    let alone = Need { pushes: false, autopilot: false, tickets: false, ..need("claude", "auto", true) };
    let report = judge(&alone, &facts);
    assert!(report.ready && report.tickets, "{report:?}");
    assert_eq!(report.items.iter().map(|item| item.id).collect::<Vec<_>>(), ["agent", "gh"]);
    facts.github.as_mut().unwrap().gh = Gh::SignedOut;
    assert!(!judge(&alone, &facts).ready);
}

#[test]
fn github_is_needed_by_a_trigger_there_and_by_autopilot() {
    let input = |change| needed(change).github;
    assert!(!input(serde_json::json!({})));
    assert!(input(serde_json::json!({ "issueTrigger": { "provider": "github", "repo": "acme/web", "query": "label:bot" } })));
    assert!(input(serde_json::json!({ "pipeline": { "autoMerge": true, "resolveConflicts": true } })));
    assert!(!input(serde_json::json!({ "pipeline": { "autoMerge": false, "resolveConflicts": false } })));
    assert!(input(serde_json::json!({ "tickets": { "repo": "acme/widgets", "labels": ["upkeep"], "maxOpen": 3 } })));
    assert!(!input(serde_json::json!({ "tickets": null })));
}

#[test]
fn only_what_tickets_start_asks_which_agent_it_is_and_every_tracker_has_tickets() {
    let refused = |harness: &str, trigger: serde_json::Value| {
        let mut change = trigger;
        change["harness"] = harness.into();
        needed(change).starts_other_agents_from_tickets()
    };
    let event = |source: serde_json::Value| serde_json::json!({ "eventTrigger": { "source": source } });
    let tickets = [
        serde_json::json!({ "issueTrigger": { "provider": "github", "repo": "acme/web", "query": "label:bot" } }),
        event(serde_json::json!({ "kind": "githubIssue", "repo": "acme/web" })),
        event(serde_json::json!({ "kind": "linearIssue", "teamId": "team" })),
        event(serde_json::json!({ "kind": "jiraIssue", "projectKey": "ENG" })),
    ];
    for trigger in &tickets {
        for harness in ["opencode", "cursor", "acp:mine", "one-of-tomorrow"] {
            assert!(refused(harness, trigger.clone()), "{harness}: {trigger}");
        }
        for harness in TICKET_AGENTS {
            assert!(!refused(harness, trigger.clone()), "{harness}: {trigger}");
        }
    }
    assert!(!refused("opencode", serde_json::json!({})), "a clock");
    assert!(!refused("opencode", event(serde_json::json!({ "kind": "githubPullRequest", "repo": "acme/web", "events": ["opened"] }))));
}

/// A run would fail at its start: it is said before the automation is on.
#[test]
fn an_agent_that_cannot_be_held_to_its_own_tools_is_not_switched_on_for_what_nobody_looks_at_first() {
    let trigger = serde_json::json!({ "issueTrigger": { "provider": "github", "repo": "acme/web", "query": "label:bot" } });
    let upkeep = serde_json::json!({ "tickets": { "repo": "acme/web", "labels": ["upkeep"], "maxOpen": 3 } });
    // Each event waits for a person first, as such an automation is made.
    let event = serde_json::json!({ "eventTrigger": { "source": { "kind": "githubIssue", "repo": "acme/web" } } });
    for (mut change, held) in [(trigger, true), (upkeep, true), (event, false), (serde_json::json!({}), false)] {
        for (harness, holds) in [("opencode", held), ("claude", false), ("codex", false), ("gemini", false)] {
            change["harness"] = harness.into();
            let report = judge(&needed(change.clone()), &all_there());
            assert_eq!((report.ready, report.items.iter().any(|item| item.id == "ticketAgent")), (!holds, holds), "{harness}: {change}");
        }
    }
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
