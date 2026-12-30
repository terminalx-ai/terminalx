//! Intake triage, bug reproduction gate (#42), and feature plan approval (#43).

use super::super::engine::{act_from_agent, act_with_options, start_with_switches};
use super::super::prompts;
use super::super::verdict::{self, AuthorReport};
use super::super::{needs_person, FeaturePlan, IssueKind, ReproductionRecord, SwitchActor, Switches};
use super::*;

fn bug_issue() -> IssueRef {
    IssueRef {
        provider: "github".into(),
        id: "42".into(),
        identifier: "#42".into(),
        title: "Crash when opening empty tab".into(),
        url: "https://github.com/acme/widgets/issues/42".into(),
    }
}

fn feature_issue() -> IssueRef {
    IssueRef {
        provider: "github".into(),
        id: "43".into(),
        identifier: "#43".into(),
        title: "Add keyboard shortcut for triage".into(),
        url: "https://github.com/acme/widgets/issues/43".into(),
    }
}

fn question_issue() -> IssueRef {
    IssueRef {
        provider: "github".into(),
        id: "44".into(),
        identifier: "#44".into(),
        title: "How does session persistence work?".into(),
        url: "https://github.com/acme/widgets/issues/44".into(),
    }
}

#[test]
fn legacy_serialized_pipeline_and_settings_still_deserialize_cleanly() {
    let legacy: Pipeline = serde_json::from_str(include_str!("../fixtures/issue_pipeline.json")).unwrap();
    assert_eq!(legacy.stage, Stage::Review);
    assert_eq!(legacy.state, State::NeedsYou);
    assert_eq!(legacy.issue_kind, None);
    assert_eq!(legacy.reproduction, None);
    assert_eq!(legacy.plan, None);
    assert_eq!(legacy.answer_summary, None);

    let settings: IssuePipelineSettings = serde_json::from_value(serde_json::json!({
        "enabled": true,
        "requirePerson": false,
        "maxRounds": 3,
        "mergeMethod": "merge",
        "ignoredChecks": []
    }))
    .unwrap();
    assert!(!settings.reproduce_bugs_first);
    assert!(!settings.approve_feature_plans);
    assert!(!settings.answer_questions_without_branch);

    let roundtrip = serde_json::to_value(IssuePipelineSettings {
        reproduce_bugs_first: true,
        approve_feature_plans: true,
        answer_questions_without_branch: true,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(roundtrip["reproduceBugsFirst"], true);
    assert_eq!(roundtrip["approveFeaturePlans"], true);
    assert_eq!(roundtrip["answerQuestionsWithoutBranch"], true);
}

#[test]
fn verdict_parses_reproduction_not_reproducible_and_feature_plan_blocks() {
    let repro = "Fails on main.\n\n```terminalx-status\n{\"status\":\"reproduced\",\"reproLocation\":\"src/tabs.test.ts:42\",\"reproSummary\":\"Empty tab throws TypeError on focus.\",\"reproOutput\":\"TypeError: Cannot read properties of undefined\"}\n```";
    assert_eq!(
        verdict::author_report(repro),
        AuthorReport::Reproduced(ReproductionRecord {
            repro_location: "src/tabs.test.ts:42".into(),
            repro_summary: "Empty tab throws TypeError on focus.".into(),
            repro_output: "TypeError: Cannot read properties of undefined".into(),
        })
    );

    let cant = "```terminalx-status\n{\"status\":\"not_reproducible\",\"reason\":\"Passes on current main with node 24.\"}\n```";
    assert_eq!(
        verdict::author_report(cant),
        AuthorReport::NotReproducible { reason: Some("Passes on current main with node 24.".into()) }
    );

    let plan = "```terminalx-status\n{\"status\":\"plan\",\"planSteps\":[\"Add shortcut registration\",\"Wire handler in IssuesView\"],\"planFiles\":[\"src/lib/shortcuts.ts\",\"src/components/issues/IssuesView.tsx\"],\"planNote\":\"No backend change needed.\"}\n```";
    assert_eq!(
        verdict::author_report(plan),
        AuthorReport::Plan(FeaturePlan {
            plan_steps: vec!["Add shortcut registration".into(), "Wire handler in IssuesView".into()],
            plan_files: vec!["src/lib/shortcuts.ts".into(), "src/components/issues/IssuesView.tsx".into()],
            plan_note: Some("No backend change needed.".into()),
            approved_at: None,
        })
    );
}

#[test]
fn bug_reproduce_first_gate_requires_structured_repro_and_transitions_to_fixing() {
    let _home = crate::store::temp_home();
    let issue = bug_issue();
    let host = FakeHost::new(&issue);
    host.world().settings = IssuePipelineSettings { reproduce_bugs_first: true, ..Default::default() };
    host.world().sessions.insert("author".into(), session("author", Some(&issue)));

    let started = start_with_switches(
        &host,
        "author",
        "t1",
        Switches { issue_kind: Some(IssueKind::Bug), ..Default::default() },
        None,
        &SwitchActor::Person,
    )
    .unwrap();
    assert_eq!(started.stage, Stage::Reproduce);
    assert_eq!(started.state, State::Working);
    assert_eq!(started.issue_kind, Some(IssueKind::Bug));

    let brief = prompts::author_brief_for_pipeline(&started, None, false);
    assert!(brief.contains("reproduced"), "{brief}");
    assert!(brief.contains("reproLocation"), "{brief}");

    // Trying to report done without reproducing pauses in NeedsYou rather than opening a PR.
    turn_completed(
        &host,
        "author",
        "t1",
        Some("```terminalx-status\n{\"status\":\"done\",\"checks\":\"passed\",\"summary\":\"Fixed it.\"}\n```"),
    );
    let skipped = store::get(&started.id).unwrap();
    assert_eq!(skipped.stage, Stage::Reproduce);
    assert_eq!(skipped.state, State::NeedsYou);
    assert!(matches!(skipped.reason, Some(StopReason::BugNotReproducible { .. })), "{:?}", skipped.reason);
    assert!(skipped.pr.is_none());

    // Reporting not_reproducible pauses cleanly in NeedsYou with the reason.
    turn_completed(
        &host,
        "author",
        "t1",
        Some("```terminalx-status\n{\"status\":\"not_reproducible\",\"reason\":\"Cannot reproduce on main.\"}\n```"),
    );
    let blocked = store::get(&started.id).unwrap();
    assert_eq!(blocked.stage, Stage::Reproduce);
    assert_eq!(blocked.state, State::NeedsYou);
    assert_eq!(blocked.reason, Some(StopReason::BugNotReproducible { detail: "Cannot reproduce on main.".into() }));

    // An agent may never bypass the reproduction gate via Advance.
    let agent = SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t1".into()) };
    assert!(act_from_agent(&host, &started.id, Action::Advance, &agent).is_err());
    assert_eq!(store::get(&started.id).unwrap().stage, Stage::Reproduce);

    // Structured reproduction records the repro and advances to Stage::Work ("Fixing").
    turn_completed(
        &host,
        "author",
        "t1",
        Some("```terminalx-status\n{\"status\":\"reproduced\",\"reproLocation\":\"src/tabs.test.ts:42\",\"reproSummary\":\"Opening an empty tab crashes.\",\"reproOutput\":\"AssertionError: expected null to be defined\"}\n```"),
    );
    let fixing = store::get(&started.id).unwrap();
    assert_eq!(fixing.stage, Stage::Work);
    assert_eq!(fixing.state, State::Working);
    assert_eq!(fixing.note.as_deref(), Some("Reproduced the bug. Now changing the code."));
    assert_eq!(
        fixing.reproduction,
        Some(ReproductionRecord {
            repro_location: "src/tabs.test.ts:42".into(),
            repro_summary: "Opening an empty tab crashes.".into(),
            repro_output: "AssertionError: expected null to be defined".into(),
        })
    );
    assert!(!host.prompts_to("author").is_empty());
}

#[test]
fn feature_plan_approval_pauses_until_approved_or_changes_requested() {
    let _home = crate::store::temp_home();
    let issue = feature_issue();
    let host = FakeHost::new(&issue);
    host.world().settings = IssuePipelineSettings { approve_feature_plans: true, ..Default::default() };
    // Even on the default branch, plan-first starts without requiring a branch first.
    host.world().workspace = Workspace {
        head: C1.into(),
        branch: Some("main".into()),
        default_branch: Some("main".into()),
        dirty: Vec::new(),
        ahead_of_base: 0,
        merging: Vec::new(),
    };
    host.world().sessions.insert("author".into(), session("author", Some(&issue)));

    let started = start_with_switches(
        &host,
        "author",
        "t1",
        Switches { issue_kind: Some(IssueKind::Feature), ..Default::default() },
        None,
        &SwitchActor::Person,
    )
    .unwrap();
    assert_eq!(started.stage, Stage::Plan);
    assert_eq!(started.state, State::Working);
    let brief = prompts::author_brief_for_pipeline(&started, None, false);
    assert!(brief.contains("planSteps"), "{brief}");

    // Submitting a plan pauses in NeedsYou (PlanApproval).
    turn_completed(
        &host,
        "author",
        "t1",
        Some("```terminalx-status\n{\"status\":\"plan\",\"planSteps\":[\"Add triage toggle\",\"Render plan approval block\"],\"planFiles\":[\"src/components/issues/IssuePipelinePanel.tsx\"],\"planNote\":\"Keeps wire format additive.\"}\n```"),
    );
    let paused = store::get(&started.id).unwrap();
    assert_eq!(paused.stage, Stage::Plan);
    assert_eq!(paused.state, State::NeedsYou);
    assert_eq!(paused.reason, Some(StopReason::PlanApproval));
    assert_eq!(paused.note.as_deref(), Some("No branch has been started yet."));
    assert_eq!(paused.plan.as_ref().unwrap().plan_steps.len(), 2);
    assert!(paused.plan.as_ref().unwrap().approved_at.is_none());

    // An agent may never approve its own plan, bypass via Advance, or request plan changes.
    let agent = SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t1".into()) };
    assert!(act_from_agent(&host, &started.id, Action::ApprovePlan, &agent).is_err());
    assert!(act_from_agent(&host, &started.id, Action::Advance, &agent).is_err());
    assert!(act_from_agent(&host, &started.id, Action::RequestPlanChanges, &agent).is_err());
    assert_eq!(store::get(&started.id).unwrap().stage, Stage::Plan);

    // Requesting changes requires feedback, resumes Stage::Plan, and sends feedback to author.
    assert!(act_with_options(&host, &started.id, Action::RequestPlanChanges, None, Some("   ")).is_err());
    let revising = act_with_options(
        &host,
        &started.id,
        Action::RequestPlanChanges,
        None,
        Some("Also cover keyboard focus return."),
    )
    .unwrap();
    assert_eq!(revising.stage, Stage::Plan);
    assert_eq!(revising.state, State::Working);
    assert!(host.prompts_to("author").last().unwrap().contains("Also cover keyboard focus return."));

    // Author submits revised plan -> pauses again for approval.
    turn_completed(
        &host,
        "author",
        "t1",
        Some("```terminalx-status\n{\"status\":\"plan\",\"planSteps\":[\"Add triage toggle\",\"Render plan approval block\",\"Restore keyboard focus\"],\"planFiles\":[\"src/components/issues/IssuePipelinePanel.tsx\"]}\n```"),
    );
    let revised = store::get(&started.id).unwrap();
    assert_eq!(revised.state, State::NeedsYou);
    assert_eq!(revised.reason, Some(StopReason::PlanApproval));

    // Approving moves to Stage::Work and tells the author to start implementing.
    let approved = act(&host, &started.id, Action::ApprovePlan).unwrap();
    assert_eq!(approved.stage, Stage::Work);
    assert_eq!(approved.state, State::Working);
    assert!(approved.plan.as_ref().unwrap().approved_at.is_some());
    assert!(host.prompts_to("author").last().unwrap().contains("Restore keyboard focus"));
}

#[test]
fn question_issue_answered_without_branch_finishes_in_answered_state() {
    let _home = crate::store::temp_home();
    let issue = question_issue();
    let host = FakeHost::new(&issue);
    host.world().settings = IssuePipelineSettings { answer_questions_without_branch: true, ..Default::default() };
    host.world().workspace = Workspace {
        head: C1.into(),
        branch: Some("main".into()),
        default_branch: Some("main".into()),
        dirty: Vec::new(),
        ahead_of_base: 0,
        merging: Vec::new(),
    };
    host.world().sessions.insert("author".into(), session("author", Some(&issue)));

    let started = start_with_switches(
        &host,
        "author",
        "t1",
        Switches { issue_kind: Some(IssueKind::Question), ..Default::default() },
        None,
        &SwitchActor::Person,
    )
    .unwrap();
    assert_eq!(started.stage, Stage::Work);
    assert_eq!(started.state, State::Working);

    turn_completed(
        &host,
        "author",
        "t1",
        Some("Sessions are saved in `~/.raccoon/sessions.json`.\n\n```terminalx-status\n{\"status\":\"answered\",\"summary\":\"Explained sessions.json persistence.\"}\n```"),
    );
    let answered = store::get(&started.id).unwrap();
    assert_eq!(answered.state, State::Answered);
    assert_eq!(answered.answer_summary.as_deref(), Some("Explained sessions.json persistence."));
    assert!(answered.pr.is_none());
    assert!(!needs_person(&answered));
}
