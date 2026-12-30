//! Trial: no path merges, the record says what automatic merge would have
//! done, and only a person ends it.

use super::super::engine::{act_from_agent, continue_launch, run_local_checks, set_auto_merge_by, start_existing, start_with_switches, Refused};
use super::super::trial::{Trial, DECISION_LIMIT, PROJECT_HELD, RUN_HELD};
use super::super::{in_trial, LaunchOptions, SwitchActor, Switches};
use super::*;

fn trial_host() -> FakeHost {
    let host = FakeHost::new(&github_issue());
    put_project_in_trial(&host);
    host
}

fn put_project_in_trial(host: &FakeHost) {
    let mut world = host.world();
    world.settings.trial = Some(true);
    world.settings.auto_merge = Some(false);
}

/// A run in Trial at *Ready to merge*, whose stored switch says `true` all
/// the same: what a hand-edited file, or a build that lost Trial, leaves.
fn forced() -> Run {
    let run = Run::start_with(trial_host(), None, None);
    let ready = run.to_gate();
    assert_eq!((ready.state, ready.reason.clone()), (State::ReadyToMerge, Some(StopReason::AutoMergeOff)));
    assert!(in_trial(&ready) && !ready.auto_merge);
    force_switch(&run.id);
    run
}

/// Straight into the file: every writer of the store keeps the switch off.
fn force_switch(id: &str) {
    let path = crate::store::root().unwrap().join("issue-pipelines.json");
    let mut file: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let stored = file["pipelines"].as_array_mut().unwrap().iter_mut().find(|pipeline| pipeline["id"] == id).unwrap();
    stored["autoMerge"] = true.into();
    std::fs::write(&path, file.to_string()).unwrap();
    assert!(store::get(id).unwrap().auto_merge);
}

fn self_ui() -> SwitchActor {
    SwitchActor::SelfUi { session_id: Some("helper".into()), tab_id: Some("t9".into()) }
}

fn decisions(pipeline: &Pipeline) -> Vec<(String, String, Option<String>, Option<String>)> {
    pipeline.trial.as_ref().map_or_else(Vec::new, |trial| trial.decisions.iter().map(|decision| (decision.commit.clone(), decision.would.clone(), decision.reason.as_ref().map(|reason| reason.kind.clone()), decision.outcome.clone())).collect())
}

fn refusal(result: Result<Pipeline>) -> String {
    let error = result.unwrap_err();
    assert!(error.is::<Refused>(), "{error:#}");
    error.to_string()
}

#[test]
fn in_trial_agrees_with_the_shared_cases_and_no_leaving_time_makes_the_file_unreadable() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../packages/portable/src/pipelineInTrialCases.json")).unwrap();
    assert!(cases.len() >= 10);
    let run = Run::start(&github_issue(), false);
    let path = crate::store::root().unwrap().join("issue-pipelines.json");
    let plain: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    for case in &cases {
        let name = case["name"].as_str().unwrap();
        let mut file = plain.clone();
        for (key, value) in case["pipeline"].as_object().unwrap() { file["pipelines"][0][key] = value.clone(); }
        std::fs::write(&path, file.to_string()).unwrap();
        let stored = store::get(&run.id).unwrap_or_else(|error| panic!("{name}: {error:#}"));
        assert_eq!(in_trial(&stored), case["inTrial"].as_bool().unwrap(), "{name}");
        // Written back as it was, by a step and by a switch.
        let mut step = stored.clone();
        step.summary = Some(name.into());
        store::commit(&mut step).unwrap();
        store::set_switches(&run.id, |pipeline| pipeline.resolve_conflicts = !pipeline.resolve_conflicts).unwrap();
        let after: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(after["pipelines"][0].get("trial"), case["pipeline"].get("trial"), "{name}");
    }
    // Not in the shared cases: what this side alone could get wrong.
    for (left, still) in [("2026-12-22 10:00:00Z", true), ("2026-12-22T23:59:60Z", true), ("2026-12-22t10:00:00z", false)] {
        let mut pipeline = run.pipeline();
        pipeline.trial = Some(Trial { decisions: Vec::new(), left_at: Some(left.into()) });
        assert_eq!(in_trial(&pipeline), still, "{left}");
    }
    // Other odd records cost themselves and not the file, and hold the run in Trial.
    for odd in [serde_json::json!({}), serde_json::json!("yes"), serde_json::json!({"decisions": null}), serde_json::json!({"decisions": [{"commit": 7}]})] {
        let mut file = plain.clone();
        file["pipelines"][0]["trial"] = odd.clone();
        std::fs::write(&path, file.to_string()).unwrap();
        assert!(in_trial(&store::get(&run.id).unwrap()), "{odd}");
    }
}

#[test]
fn nothing_but_a_person_pressing_merge_merges_a_run_in_trial() {
    type Path = fn(&Run);
    let paths: [(&str, Path); 15] = [
        ("poll", |run| { run.poll(); }),
        ("refresh", |run| { act(&run.host, &run.id, Action::Refresh).unwrap(); }),
        ("check again", |run| { act(&run.host, &run.id, Action::Advance).unwrap(); }),
        ("stop and resume", |run| { act(&run.host, &run.id, Action::Stop).unwrap(); act(&run.host, &run.id, Action::Resume).unwrap(); }),
        ("restart", |run| { recover(&run.host); run.poll(); }),
        ("workspace restart", |run| { resume(&run.host, &[]); run.poll(); }),
        ("handover", |run| { engine::handed_over(&run.host); run.poll(); }),
        ("local checks", |run| { run.host.world().settings.local_check_command = Some("pnpm test".into()); run_local_checks(&run.host, &run.id); }),
        ("review again", |run| { act(&run.host, &run.id, Action::Review).unwrap(); run.reviewer(&reviewed(C1, "merge", "[]")); }),
        ("the author's turn", |run| { run.author(&done("Nothing more.")); }),
        ("the switch, by a person or a phone", |run| { store::set_switches(&run.id, |_| {}).unwrap(); assert_eq!(refusal(set_auto_merge(&run.host, &run.id, true)), RUN_HELD); }),
        ("the switch, by the CLI", |run| { store::set_switches(&run.id, |_| {}).unwrap(); assert_eq!(refusal(set_auto_merge_by(&run.host, &run.id, true, cli_actor())), RUN_HELD); }),
        ("a merge by the CLI", |run| { assert_eq!(refusal(act_from_agent(&run.host, &run.id, Action::Merge, &cli_actor())), RUN_HELD); }),
        ("a start that asks for merging", |run| { store::set_switches(&run.id, |_| {}).unwrap(); assert_eq!(refusal(start_existing(&run.host, "author", "t1", Some(true), None, false, self_ui())), RUN_HELD); }),
        ("a continuation that asks for merging", |run| {
            let on = LaunchOptions { auto_merge: true, resolve_conflicts: true, trial: None, fix_checks: None, standby: false, issue_kind: None };
            assert_eq!(continue_launch(&run.host, "author", "t1", &on).unwrap_err().to_string(), RUN_HELD);
        }),
    ];
    for (name, path) in paths {
        let run = forced();
        path(&run);
        for _ in 0..3 { run.poll(); }
        assert!(run.merges().is_empty(), "{name}");
        let after = run.pipeline();
        assert!(in_trial(&after) && after.merged.is_none(), "{name}");
        assert_eq!(after.state, State::ReadyToMerge, "{name}: {:?}", after.note);
        assert_eq!(decisions(&after).last().map(|last| (last.0.as_str(), last.1.as_str())), Some((C1, "merge")), "{name}");
        // The person it waits for still can.
        let merged = act(&run.host, &run.id, Action::Merge).unwrap();
        assert_eq!((merged.state, merged.merged.unwrap().by), (State::Merged, MergedBy::Person), "{name}");
        assert_eq!(run.merges(), [("merge".into(), C1.into())], "{name}");
    }
}

#[test]
fn a_run_in_trial_that_resolves_conflicts_is_reviewed_again_and_still_not_merged() {
    let run = Run::start_with(trial_host(), None, None);
    resolving(&run);
    force_switch(&run.id);
    {
        let mut world = run.host.world();
        world.conflict = false;
        world.remote_resolved = true;
        world.workspace.merging.clear();
        world.workspace.dirty.clear();
        let pr = world.pr.as_mut().unwrap();
        pr.merge_state = "CLEAN".into();
        pr.mergeable = "MERGEABLE".into();
        pr.head_sha = C3.into();
    }
    let reviewing = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!(reviewing.stage, Stage::Review, "{:?}", reviewing.note);
    let ready = run.reviewer(&reviewed(C3, "merge", "[]"));
    assert_eq!(ready.state, State::ReadyToMerge, "{:?}", ready.note);
    run.poll();
    assert!(run.merges().is_empty());
    assert_eq!(decisions(&run.pipeline()), [(C3.into(), "merge".into(), None, None)]);
}

#[test]
fn a_run_in_trial_records_what_automatic_merge_would_have_done_and_why() {
    for (hold, would, kind) in [
        ("none", "merge", None),
        ("person", "wait", Some("personRequired")),
        ("protected", "wait", Some("protectedCategory")),
        ("settings", "wait", Some("failed")),
    ] {
        // What Trial says is what the same run does with automatic merge on.
        for trial in [true, false] {
            let run = if trial { Run::start_with(trial_host(), None, None) } else { Run::start(&github_issue(), true) };
            run.to_review();
            match hold {
                "person" => run.host.world().settings.require_person = true,
                "protected" => run.host.world().diff.paths = vec!["migrations/0042_users.sql".into()],
                "settings" => run.host.world().settings_error = Some("projects.json is not readable".into()),
                _ => {}
            }
            let after = run.reviewer(&reviewed(C1, "merge", "[]"));
            if !trial {
                assert_eq!(!run.merges().is_empty(), would == "merge", "{hold}");
                assert!(after.trial.is_none());
                continue;
            }
            assert!(run.merges().is_empty(), "{hold}");
            assert_eq!(after.state, State::ReadyToMerge, "{hold}");
            assert_eq!(decisions(&after), [(C1.into(), would.into(), kind.map(str::to_owned), None)], "{hold}");
            let decision = after.trial.as_ref().unwrap().decisions[0].clone();
            assert!(chrono::DateTime::parse_from_rfc3339(&decision.at).is_ok());
            if hold == "settings" { assert!(decision.reason.as_ref().unwrap().text.ends_with("projects.json is not readable. Nothing is merged automatically until they can be read."), "{:?}", decision.reason); }
            if hold == "protected" { assert_eq!(decision.reason.unwrap().text, "It changes database migrations (migrations/0042_users.sql)."); }
            // The same answer is not said again, however often it is looked at.
            for _ in 0..3 { run.poll(); }
            assert_eq!(run.pipeline().trial, after.trial, "{hold}");
        }
    }
    // Nothing is decided before a run gets as far as a merge.
    let host = trial_host();
    host.world().checks = vec![check("build", "failure")];
    let run = Run::start_with(host, None, None);
    assert_eq!(run.to_gate().state, State::NeedsYou);
    assert_eq!(run.pipeline().trial, Some(Trial::default()));
    // The shape the screens read.
    run.host.world().pr.as_mut().unwrap().checks[0].state = "success".into();
    run.host.world().settings.require_person = true;
    let wire = serde_json::to_value(run.poll()).unwrap();
    let decision = &wire["trial"]["decisions"][0];
    assert_eq!((&decision["commit"], &decision["would"], &decision["reason"]["kind"]), (&serde_json::json!(C1), &serde_json::json!("wait"), &serde_json::json!("personRequired")));
    assert_eq!(decision["reason"]["text"], StopReason::PersonRequired.describe());
    assert!(decision["at"].is_string() && decision.get("outcome").is_none() && wire["trial"].get("leftAt").is_none());
    assert_eq!(wire["autoMerge"], false);
}

#[test]
fn only_the_newest_decisions_are_kept_and_a_changed_answer_is_a_new_one() {
    let run = Run::start_with(trial_host(), None, None);
    run.to_gate();
    for turn in 0..30 {
        run.host.world().settings.require_person = turn % 2 == 0;
        run.poll();
    }
    let trial = run.pipeline().trial.unwrap();
    assert_eq!(trial.decisions.len(), DECISION_LIMIT);
    assert_eq!(trial.decisions.last().unwrap().would, "merge");
    assert!(trial.decisions.is_sorted_by(|a, b| a.at < b.at), "newest last");
}

#[test]
fn a_decision_says_what_became_of_its_pull_request() {
    // Merged by a person, unchanged.
    let run = Run::start_with(trial_host(), None, None);
    run.to_gate();
    let merged = act(&run.host, &run.id, Action::Merge).unwrap();
    assert_eq!(decisions(&merged), [(C1.into(), "merge".into(), None, Some("merged".into()))]);
    drop(run);
    // Merged on GitHub, at another commit.
    let run = Run::start_with(trial_host(), None, None);
    run.to_gate();
    { let mut world = run.host.world(); let pr = world.pr.as_mut().unwrap(); pr.state = "MERGED".into(); pr.head_sha = C2.into(); }
    assert_eq!(decisions(&run.poll()), [(C1.into(), "merge".into(), None, Some("mergedAfterChanges".into()))]);
    drop(run);
    // Closed, then reopened, then merged as it was.
    let run = Run::start_with(trial_host(), None, None);
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().state = "CLOSED".into();
    let closed = run.poll();
    assert_eq!((closed.reason.clone(), decisions(&closed)), (Some(StopReason::PullRequestClosed), vec![(C1.into(), "merge".into(), None, Some("closed".into()))]));
    run.host.world().pr.as_mut().unwrap().state = "OPEN".into();
    let open = act(&run.host, &run.id, Action::Refresh).unwrap();
    assert_eq!(decisions(&open), [(C1.into(), "merge".into(), None, None)]);
    assert_eq!(decisions(&act(&run.host, &run.id, Action::Merge).unwrap())[0].3.as_deref(), Some("merged"));
}

#[test]
fn only_a_person_leaves_trial_and_the_run_then_stops_at_ready_to_merge_with_its_record() {
    let run = forced();
    // An agent may not, and the run is as it was but for the line that says so.
    for actor in [cli_actor(), self_ui()] {
        let before = run.pipeline();
        assert!(refusal(act_from_agent(&run.host, &run.id, Action::LeaveTrial, &actor)).contains("Only a person"));
        assert_only_a_line_was_added(&before, &run.pipeline(), &actor);
    }
    let kept = run.pipeline().trial.unwrap().decisions;
    let action: Action = serde_json::from_value("leaveTrial".into()).unwrap();
    let left = act(&run.host, &run.id, action).unwrap();
    assert!(!in_trial(&left) && !left.auto_merge, "left with automatic merge off, though the file said on");
    let trial = left.trial.clone().unwrap();
    assert_eq!(trial.decisions, kept);
    assert!(chrono::DateTime::parse_from_rfc3339(trial.left_at.as_ref().unwrap().as_str().unwrap()).is_ok());
    assert_eq!(left.events.last().unwrap().actor, Some(SwitchActor::Person));
    assert!(act(&run.host, &run.id, Action::LeaveTrial).unwrap_err().to_string().contains("not in Trial"));
    // Off: it stops, and nothing more is decided, whatever changes.
    run.host.world().settings.require_person = true;
    let ready = run.poll();
    assert_eq!((ready.state, ready.trial.clone()), (State::ReadyToMerge, Some(trial.clone())));
    run.host.world().settings.require_person = false;
    assert_eq!(run.poll().reason, Some(StopReason::AutoMergeOff));
    assert!(run.merges().is_empty());
    // An agent cannot turn it on after that either; the person can, and then it merges.
    assert!(refusal(set_auto_merge_by(&run.host, &run.id, true, cli_actor())).contains("Only a person"));
    let merged = set_auto_merge(&run.host, &run.id, true).unwrap();
    assert_eq!((merged.state, merged.merged.unwrap().by), (State::Merged, MergedBy::Pipeline));
    // What became of the decision is still filled in.
    assert_eq!(merged.trial.unwrap().decisions[0].outcome.as_deref(), Some("merged"));
}

#[test]
fn a_run_put_back_in_trial_keeps_its_decisions_and_loses_automatic_merge() {
    let run = forced();
    act(&run.host, &run.id, Action::LeaveTrial).unwrap();
    let decided = run.pipeline().trial.unwrap().decisions;
    // Left out, or false: a run stays as it is.
    for trial in [None, Some(false)] {
        let options = LaunchOptions { auto_merge: false, resolve_conflicts: true, trial, fix_checks: None, standby: false, issue_kind: None };
        assert!(!in_trial(&continue_launch(&run.host, "author", "t1", &options).unwrap().unwrap()), "{trial:?}");
    }
    let on = LaunchOptions { auto_merge: true, resolve_conflicts: true, trial: Some(true), fix_checks: None, standby: false, issue_kind: None };
    let back = continue_launch(&run.host, "author", "t1", &on).unwrap().unwrap();
    assert!(in_trial(&back) && !back.auto_merge && back.resolve_conflicts);
    let trial = back.trial.unwrap();
    assert_eq!((trial.decisions, trial.left_at), (decided, None));
    // In it already, neither leaving it out nor false takes the run out: that is Leave Trial alone.
    for trial in [None, Some(false), Some(true)] {
        let options = LaunchOptions { auto_merge: false, resolve_conflicts: false, trial, fix_checks: None, standby: false, issue_kind: None };
        assert!(in_trial(&continue_launch(&run.host, "author", "t1", &options).unwrap().unwrap()), "{trial:?}");
    }
    run.poll();
    assert!(run.merges().is_empty());
}

#[test]
fn a_leaving_time_nobody_can_read_never_lets_a_run_merge() {
    for left in [serde_json::Value::Null, serde_json::json!(1766400000), serde_json::json!("yesterday"), serde_json::json!("2026-12-22T10:00:00")] {
        let run = forced();
        let path = crate::store::root().unwrap().join("issue-pipelines.json");
        let mut file: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        file["pipelines"][0]["trial"]["leftAt"] = left.clone();
        std::fs::write(&path, file.to_string()).unwrap();
        run.poll();
        act(&run.host, &run.id, Action::Advance).unwrap();
        assert_eq!(refusal(act_from_agent(&run.host, &run.id, Action::Merge, &cli_actor())), RUN_HELD, "{left}");
        assert!(run.merges().is_empty(), "{left}");
        assert_eq!(serde_json::to_value(run.pipeline()).unwrap()["trial"]["leftAt"], left);
    }
}

#[test]
fn joining_or_leaving_trial_while_a_step_reads_github_is_not_undone_by_the_step() {
    // Put in Trial while the step that would merge has the pull request in hand.
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let id = run.id.clone();
    run.host.world().during_diff = Some(Box::new(move || { store::set_switches(&id, |pipeline| pipeline.trial = Some(Trial::default())).unwrap(); }));
    let ready = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(run.host.world().during_diff.is_none());
    assert!(in_trial(&ready) && !ready.auto_merge && ready.state == State::ReadyToMerge, "{:?}", ready.note);
    assert!(run.merges().is_empty());
    assert_eq!(decisions(&run.poll()), [(C1.into(), "merge".into(), None, None)]);
    drop(run);
    // Left while the step decides: it stays left, and nothing is decided after that.
    let run = Run::start_with(trial_host(), None, None);
    run.to_review();
    let id = run.id.clone();
    run.host.world().during_diff = Some(Box::new(move || {
        store::set_switches(&id, |pipeline| pipeline.trial.as_mut().unwrap().left_at = Some("2026-10-12T10:00:00Z".into())).unwrap();
    }));
    let ready = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(!in_trial(&ready) && decisions(&ready).is_empty() && run.merges().is_empty());
}

#[test]
fn a_store_from_before_trial_reads_and_merges_as_before() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let path = crate::store::root().unwrap().join("issue-pipelines.json");
    let file = std::fs::read_to_string(&path).unwrap();
    assert!(!file.contains("trial") && !file.contains("leftAt"), "a run outside Trial stores nothing of it");
    assert!(!in_trial(&run.pipeline()));
    let merged = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((merged.state, merged.merged.unwrap().by, merged.trial), (State::Merged, MergedBy::Pipeline, None));
    // A launch an older app or automation stored, and what this one sends when it says nothing of Trial.
    let options: LaunchOptions = serde_json::from_str(r#"{"autoMerge":true,"resolveConflicts":false}"#).unwrap();
    assert_eq!((options.trial, options.automates()), (None, true));
    assert_eq!(serde_json::to_string(&options).unwrap(), r#"{"autoMerge":true,"resolveConflicts":false}"#);
    assert!(LaunchOptions { trial: Some(true), ..Default::default() }.automates() && !LaunchOptions { trial: Some(false), ..Default::default() }.automates());
}

#[test]
fn every_start_in_a_trial_project_starts_in_trial_whoever_asks() {
    let _home = crate::store::temp_home();
    let start = |host: &FakeHost, switches: Switches, actor: &SwitchActor| {
        let id = uuid::Uuid::new_v4().to_string();
        host.world().sessions.insert(id.clone(), session(&id, Some(&github_issue())));
        start_with_switches(host, &id, "t1", switches, None, actor)
    };
    let host = trial_host();
    // The project decides, also for one that asks for merging: an automation saved before.
    for (auto_merge, trial, expected) in [(None, None, true), (Some(false), None, true), (Some(true), None, true), (Some(true), Some(false), true), (Some(false), Some(true), true), (Some(false), Some(false), false), (None, Some(false), false)] {
        let p = start(&host, Switches { auto_merge, resolve_conflicts: None, trial, fix_checks: None, standby: false, issue_kind: None }, &SwitchActor::Person).unwrap();
        assert_eq!((in_trial(&p), p.auto_merge), (expected, false), "{auto_merge:?} {trial:?}");
        assert_eq!(p.events.iter().any(|event| event.message.contains("in Trial")), expected);
    }
    // An agent's explicit merging is refused, and no run is made.
    let count = store::list().unwrap().len();
    for actor in [cli_actor(), self_ui()] {
        assert_eq!(refusal(start(&host, Switches { auto_merge: Some(true), ..Default::default() }, &actor)), PROJECT_HELD);
        assert!(in_trial(&start(&host, Switches::default(), &actor).unwrap()));
    }
    assert_eq!(store::list().unwrap().len(), count + 2);
    // Attached or adopting: the same.
    let adopting = existing_pr_host();
    put_project_in_trial(&adopting);
    assert!(in_trial(&start_existing(&adopting, "author", "t1", Some(true), None, true, SwitchActor::Person).unwrap()));
    // A cloud workspace never merges by itself, so its runs have no Trial.
    let cloud = cloud_host(&github_issue());
    put_project_in_trial(&cloud);
    let p = start(&cloud, Switches { trial: Some(true), ..Default::default() }, &SwitchActor::Person).unwrap();
    assert!(p.trial.is_none() && !p.auto_merge);
}

#[test]
fn an_agent_may_use_the_projects_default_and_not_go_beyond_it() {
    let _home = crate::store::temp_home();
    let ask = |settings: IssuePipelineSettings, issue: bool, auto_merge: Option<bool>, actor: &SwitchActor| {
        let host = FakeHost::new(&github_issue());
        host.world().settings = settings;
        let id = uuid::Uuid::new_v4().to_string();
        host.world().sessions.insert(id.clone(), session(&id, issue.then(github_issue).as_ref()));
        start_with_switches(&host, &id, "t1", Switches { auto_merge, ..Default::default() }, None, actor).map(|p| p.auto_merge)
    };
    let default = IssuePipelineSettings::default;
    let person = || IssuePipelineSettings { require_person: true, ..default() };
    for actor in [cli_actor(), self_ui()] {
        // From an issue the default is on; from none it is off.
        assert!(ask(default(), true, None, &actor).unwrap() && ask(default(), true, Some(true), &actor).unwrap());
        assert!(!ask(default(), false, None, &actor).unwrap() && !ask(default(), true, Some(false), &actor).unwrap());
        for (settings, issue) in [(default(), false), (IssuePipelineSettings { auto_merge: Some(false), ..default() }, true), (person(), true)] {
            let refused = ask(settings, issue, Some(true), &actor).unwrap_err();
            assert!(refused.is::<Refused>() && refused.to_string().contains("Autopilot settings"), "{refused:#}");
        }
        assert!(ask(IssuePipelineSettings { auto_merge: Some(true), ..default() }, false, Some(true), &actor).unwrap());
    }
    assert!(ask(default(), false, Some(true), &SwitchActor::Person).unwrap(), "a person chooses freely");
}

fn assert_only_a_line_was_added(before: &Pipeline, after: &Pipeline, actor: &SwitchActor) {
    let added = after.events.last().unwrap();
    assert_eq!(after.events.len(), before.events.len() + 1);
    assert_eq!((added.actor.as_ref(), added.kind.as_str()), (Some(actor), "note"));
    assert!(added.message.contains("refused") && added.message.contains(match actor { SwitchActor::SelfUi { .. } => "agent in session helper", _ => "author session author" }), "{}", added.message);
    let mut same = after.clone();
    same.events.pop();
    assert_eq!(&same, before, "nothing else changed, the time it was last changed included");
}

#[test]
fn what_an_agent_may_not_have_is_refused_and_recorded_and_changes_nothing_else() {
    type Ask = fn(&Run, &SwitchActor) -> Result<Pipeline>;
    let asks: [Ask; 3] = [
        |run, actor| set_auto_merge_by(&run.host, &run.id, true, actor.clone()),
        |run, actor| act_from_agent(&run.host, &run.id, Action::Merge, actor),
        |run, actor| start_existing(&run.host, "author", "t1", Some(true), None, false, actor.clone()),
    ];
    for trial in [false, true] {
        for ask in asks {
            for actor in [cli_actor(), self_ui()] {
                let run = if trial { Run::start_with(trial_host(), None, None) } else { Run::start(&github_issue(), false) };
                run.to_gate();
                let before = run.pipeline();
                let said = refusal(ask(&run, &actor));
                assert!(if trial { said == RUN_HELD } else { said.contains("Only a person") || said.contains("only a person") }, "{said}");
                assert_only_a_line_was_added(&before, &run.pipeline(), &actor);
                // Asked again at once: said again, and not written again.
                refusal(ask(&run, &actor));
                assert_eq!(run.pipeline().events.len(), before.events.len() + 1);
                // The line survives a step, and nothing merges.
                run.poll();
                assert!(run.pipeline().events.iter().any(|event| event.actor.as_ref() == Some(&actor)));
                assert!(run.merges().is_empty());
            }
        }
    }
    // Turning it off stays anyone's.
    let run = Run::start(&github_issue(), true);
    assert!(!set_auto_merge_by(&run.host, &run.id, false, cli_actor()).unwrap().auto_merge);
}
