//! The branch of a merged run goes on: new commits, and another pull request.

use super::super::engine::act_from_agent;
use super::*;

const NEXT_URL: &str = "https://github.com/acme/widgets/pull/8";

/// A run whose pull request #7 TerminalX merged at C1.
fn merged_run() -> Run {
    let run = Run::start(&github_issue(), true);
    let merged = run.to_gate();
    assert_eq!((merged.state, merged.pr.unwrap().number), (State::Merged, 7));
    run
}

/// The author commits C2 on the same branch, pushes it, and opens #8 from it.
fn opens_the_next(run: &Run) {
    run.host.commit(C2);
    let mut world = run.host.world();
    let before = world.pr.take().unwrap();
    world.pr = Some(PrSnapshot { number: 8, url: NEXT_URL.into(), title: "Mend what the first left".into(), state: "OPEN".into(), head_sha: C2.into(), ..before.clone() });
    world.earlier_prs.push(before);
}

#[test]
fn a_merged_run_asked_for_a_review_goes_on_with_the_next_pull_request_of_its_branch() {
    let run = merged_run();
    opens_the_next(&run);
    let reviewing = act_from_agent(&run.host, &run.id, Action::Review, &cli_actor()).unwrap();
    assert_eq!((reviewing.stage, reviewing.state), (Stage::Review, State::Working), "{:?}", reviewing.note);
    assert_eq!(reviewing.pr.as_ref().map(|pr| (pr.number, pr.url.as_str())), Some((8, NEXT_URL)));
    assert_eq!((reviewing.round, reviewing.review_commit.as_deref()), (1, Some(C2)));
}

fn status(run: &Run, status: crate::store::index::TabStatus) {
    run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = status;
}

/// Neither moved nor written to.
fn untouched(run: &Run, before: &Pipeline, what: &str) {
    assert_eq!(&run.pipeline(), before, "{what}");
}

#[test]
fn the_next_pull_request_is_reviewed_and_merged_as_the_first_and_the_first_stays_readable() {
    let run = merged_run();
    let first = run.pipeline();
    let first_reviewer = first.reviewer.clone().unwrap();
    opens_the_next(&run);
    let reviewing = act_from_agent(&run.host, &run.id, Action::Review, &cli_actor()).unwrap();
    // Nothing of the first review is left to stand for the new pull request.
    assert!(reviewing.verdict.is_none() && reviewing.merged.is_none() && reviewing.merge_requested.is_none() && reviewing.auto_merge);
    let reviewer = reviewing.reviewer.clone().unwrap();
    assert_ne!(reviewer, first_reviewer, "a reviewer that has not read the first one");
    assert!(run.host.prompts_to(&reviewer.session_id)[0].contains(&format!("Commit to review: {C2}")));
    // The old reviewer has no say in it.
    turn_completed(&run.host, &first_reviewer.session_id, &first_reviewer.tab_id, Some(&reviewed(C2, "merge", "[]")));
    assert_eq!(run.merges().len(), 1);

    let merged = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!((merged.stage, merged.state), (Stage::Merge, State::Merged), "{:?}", merged.note);
    assert_eq!(run.merges(), [("merge".to_string(), C1.to_string()), ("merge".to_string(), C2.to_string())]);
    assert_eq!(merged.merged.as_ref().unwrap().commit, C2);
    let [earlier] = merged.earlier.as_slice() else { panic!("{:?}", merged.earlier) };
    assert_eq!((&earlier.pr, &earlier.merged, earlier.rounds), (first.pr.as_ref().unwrap(), first.merged.as_ref().unwrap(), 1));
    assert_eq!((&earlier.verdict, &earlier.summary), (&first.verdict, &first.summary));
    assert_eq!(merged.events[..first.events.len()], first.events, "its lines are still there");
    let went_on = merged.events.iter().find(|event| event.kind == "nextPullRequest").unwrap();
    assert!(went_on.message.contains("#7 was merged at 1111111111") && went_on.message.contains("#8"), "{}", went_on.message);
    assert_eq!(went_on.actor, Some(cli_actor()));
    // Both merges are news to a phone.
    let now = run.host.now();
    let key = |pipeline: &Pipeline| engine::phone_notice(pipeline, None, now).unwrap().key;
    assert_ne!(key(&first), key(&merged));
    // And it can go on once more.
    run.host.commit(C3);
    { let mut world = run.host.world(); let before = world.pr.take().unwrap(); world.pr = Some(PrSnapshot { number: 9, url: "https://github.com/acme/widgets/pull/9".into(), state: "OPEN".into(), head_sha: C3.into(), ..before.clone() }); world.earlier_prs.push(before); }
    let third = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((third.pr.unwrap().number, third.earlier.len(), third.review_commit.as_deref()), (9, 2, Some(C3)));
}

#[test]
fn a_merged_run_with_nothing_new_on_its_branch_is_refused_as_before() {
    let run = merged_run();
    let before = run.pipeline();
    let refused = |what: &str| {
        for action in [Action::Review, Action::Advance, Action::Refresh, Action::Stop] {
            assert_eq!(act(&run.host, &run.id, action).unwrap_err().to_string(), "#433 is merged.", "{what}");
            assert_eq!(act_from_agent(&run.host, &run.id, action, &cli_actor()).unwrap_err().to_string(), "#433 is merged.", "{what}");
        }
        run.author("Anything else?");
        run.poll();
        untouched(&run, &before, what);
    };
    refused("at the merged commit");
    // Brought up to date with the base, which has all of it.
    { let mut world = run.host.world(); world.workspace.head = C2.into(); world.workspace.ahead_of_base = 0; }
    refused("at the base");
    // The checkout went on to other work.
    { let mut world = run.host.world(); world.workspace.ahead_of_base = 1; world.workspace.branch = Some("other-work".into()); }
    refused("on another branch");
}

#[test]
fn new_commits_without_a_pull_request_are_left_until_someone_asks_for_one() {
    let run = merged_run();
    let before = run.pipeline();
    run.host.commit(C2);
    let error = act_from_agent(&run.host, &run.id, Action::Review, &cli_actor()).unwrap_err().to_string();
    assert!(error.starts_with("#433 is merged. Its branch has new commits and no open pull request"), "{error}");
    run.author(&done("More."));
    run.poll();
    untouched(&run, &before, "nobody asked for a pull request");
    assert_eq!(run.host.world().pushes, [C1]);

    let opened = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!((opened.stage, opened.state, opened.pr.as_ref().unwrap().number), (Stage::Review, State::Working, 8), "{:?}", opened.note);
    {
        let world = run.host.world();
        assert_eq!((world.pushes.as_slice(), world.created.len()), ([C1.to_string(), C2.to_string()].as_slice(), 2));
    }
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).merged.unwrap().commit, C2);
}

#[test]
fn a_next_pull_request_is_taken_up_by_itself_and_waits_for_its_author() {
    use crate::store::index::TabStatus;
    for timer in [false, true] {
        let run = merged_run();
        status(&run, TabStatus::InProgress);
        opens_the_next(&run);
        let taken = if timer { run.poll() } else { run.author("Opened #8.") };
        assert_eq!((taken.pr.as_ref().unwrap().number, taken.stage, taken.state), (8, Stage::Merge, State::Waiting), "{:?}", taken.note);
        let waiting = run.poll();
        assert_eq!((waiting.round, waiting.state), (0, State::Waiting), "its author is still at work: {:?}", waiting.note);
        status(&run, TabStatus::Idle);
        let reviewing = run.poll();
        assert_eq!((reviewing.stage, reviewing.review_commit.as_deref()), (Stage::Review, Some(C2)), "{:?}", reviewing.note);
        assert_eq!(run.merges().len(), 1);
    }
}

#[test]
fn a_next_pull_request_closed_without_a_merge_merges_nothing_and_undoes_nothing() {
    // Before anyone looked: there is no open one.
    let run = merged_run();
    let before = run.pipeline();
    opens_the_next(&run);
    run.host.world().pr.as_mut().unwrap().state = "CLOSED".into();
    assert!(act(&run.host, &run.id, Action::Review).unwrap_err().to_string().starts_with("#433 is merged."));
    run.poll();
    untouched(&run, &before, "closed before it was taken up");
    drop(run);

    // While the run is on it.
    let run = merged_run();
    opens_the_next(&run);
    act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!(engine::landed(&run.pipeline()), Some(true), "the issue has its merge");
    run.host.world().pr.as_mut().unwrap().state = "CLOSED".into();
    let closed = act(&run.host, &run.id, Action::Refresh).unwrap();
    assert_eq!((closed.state, closed.reason.clone()), (State::NeedsYou, Some(StopReason::PullRequestClosed)));
    assert!(!super::super::needs_person(&closed) && closed.merged.is_none());
    assert_eq!((closed.earlier[0].pr.number, closed.earlier[0].merged.commit.as_str()), (7, C1));
    assert_eq!((engine::landed(&closed), run.merges().len()), (Some(true), 1));
}

/// Every hold, on a run whose first pull request merged by itself.
#[test]
fn a_next_pull_request_passes_every_hold_the_first_one_would() {
    let clean = reviewed(C2, "merge", "[]");
    for hold in ["person", "protected", "security", "local checks", "failed checks", "pending checks", "trial", "finding", "switch"] {
        let run = merged_run();
        opens_the_next(&run);
        {
            let mut world = run.host.world();
            match hold {
                "person" => world.settings.require_person = true,
                "protected" => world.diff.paths = vec![".github/workflows/ci.yml".into()],
                "security" => world.diff = Diff { paths: vec!["src/auth/login.ts".into()], patch: "+++ b/src/auth/login.ts\n+const password = read();\n".into() },
                "local checks" => { world.settings.local_check_command = Some("make check".into()); world.local_error = true; }
                "failed checks" => world.pr.as_mut().unwrap().checks = vec![check("build", "failure")],
                "pending checks" => world.pr.as_mut().unwrap().checks = vec![check("build", "pending")],
                "trial" => { world.settings.trial = Some(true); world.settings.auto_merge = Some(false); }
                _ => {}
            }
        }
        if hold == "switch" { set_auto_merge(&run.host, &run.id, false).unwrap(); }
        let reviewing = act(&run.host, &run.id, Action::Review).unwrap();
        assert_eq!((reviewing.stage, reviewing.pr.as_ref().unwrap().number), (Stage::Review, 8), "{hold}: {:?}", reviewing.note);
        // The first review lets nobody merge it, a person included.
        assert!(act(&run.host, &run.id, Action::Merge).is_err(), "{hold}");
        run.poll();
        assert_eq!(run.merges().len(), 1, "{hold}: nothing before its own review");
        let held = run.reviewer(&if hold == "finding" { reviewed(C2, "merge", HIGH) } else { clean.clone() });
        assert_eq!((run.merges().len(), held.state == State::Merged), (1, false), "{hold}: {:?}", held.note);
        run.poll();
        assert_eq!(run.merges().len(), 1, "{hold}: {:?}", run.pipeline().note);
        if hold == "trial" { assert!(super::super::in_trial(&held) && !held.auto_merge && held.trial.unwrap().decisions[0].commit == C2); }
    }
    // A verdict for the first commit is none for this one.
    let run = merged_run();
    opens_the_next(&run);
    act(&run.host, &run.id, Action::Review).unwrap();
    run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(run.merges().len(), 1);
}

#[test]
fn a_run_in_trial_keeps_what_it_said_of_the_first_pull_request_with_that_one() {
    let host = FakeHost::new(&github_issue());
    host.world().settings.trial = Some(true);
    let run = Run::start_with(host, None, None);
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    assert_eq!(run.poll().state, State::Merged);
    opens_the_next(&run);
    let next = act(&run.host, &run.id, Action::Review).unwrap();
    assert!(super::super::in_trial(&next) && next.trial.unwrap().decisions.is_empty());
    let said = &next.earlier[0].trial_decisions;
    assert_eq!((said.len(), said[0].commit.as_str(), said[0].outcome.as_deref()), (1, C1, Some("merged")));
}

#[test]
fn a_merged_run_does_not_go_on_where_no_run_would_start() {
    for why in ["project off", "another run", "ticket", "stopped", "settings"] {
        let run = merged_run();
        opens_the_next(&run);
        match why {
            "project off" => run.host.world().settings.enabled = false,
            "settings" => run.host.world().settings_error = Some("disk".into()),
            "another run" => {
                run.host.world().sessions.insert("second".into(), session("second", Some(&github_issue())));
                engine::start_existing(&run.host, "second", "t1", None, None, true, super::super::SwitchActor::Person).unwrap();
            }
            "stopped" => { store::set_switches(&run.id, |pipeline| pipeline.stopped = true).unwrap(); }
            _ => { let mut p = run.pipeline(); p.ticket_run = Some(super::super::ticket::TicketRun { run_id: "csr_1".into(), ..Default::default() }); store::commit(&mut p).unwrap(); }
        }
        let before = run.pipeline();
        assert!(act(&run.host, &run.id, Action::Review).is_err(), "{why}");
        run.author("Opened #8.");
        run.poll();
        untouched(&run, &before, why);
    }
    // Another repository's code came into the folder after the merge.
    let host = FakeHost::new(&github_issue());
    let dir = on_disk(&host, false);
    let run = Run::start_in(host, true);
    run.to_gate();
    opens_the_next(&run);
    git_in(dir.path(), &["checkout", "-q", "theirs"]);
    let before = run.pipeline();
    assert!(act(&run.host, &run.id, Action::Review).is_err());
    run.poll();
    untouched(&run, &before, "another repository's code");
}

#[test]
fn with_auto_pr_off_in_the_session_a_merged_run_goes_on_only_when_asked() {
    let run = merged_run();
    opens_the_next(&run);
    run.host.world().sessions.get_mut("author").unwrap().auto_pr.on = Some(false);
    let before = run.pipeline();
    run.author("Opened #8.");
    run.poll();
    untouched(&run, &before, "off");
    assert_eq!(act(&run.host, &run.id, Action::Review).unwrap().stage, Stage::Review);
}

#[test]
fn a_merge_told_late_is_not_taken_for_the_next_pull_requests() {
    let run = merged_run();
    opens_the_next(&run);
    let next = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!(note_merge(&run.host, &run.id, C1).unwrap(), next);
}

/// The first one had them all. What was taken back after its merge is not
/// there for the next one, whoever has the run go on.
#[test]
fn a_next_pull_request_has_no_permission_that_was_taken_back_since_the_first() {
    for (what, asked) in [("project", true), ("project", false), ("session", true), ("session", false)] {
        let run = merged_run();
        set_resolve_conflicts(&run.host, &run.id, true).unwrap();
        assert!(run.pipeline().auto_merge && run.pipeline().fix_checks);
        opens_the_next(&run);
        {
            let mut world = run.host.world();
            if what == "project" {
                world.settings.auto_merge = Some(false);
                world.settings.resolve_conflicts = Some(false);
                world.settings.fix_checks = Some(crate::store::projects::FixChecks { enabled: false, ..Default::default() });
            } else {
                let author = world.sessions.get_mut("author").unwrap();
                author.auto_pr.auto_merge = Some(false);
                author.auto_pr.resolve_conflicts = Some(false);
            }
        }
        if asked { act(&run.host, &run.id, Action::Review).unwrap(); } else { run.author("Opened #8."); run.poll(); }
        let next = run.pipeline();
        assert_eq!((next.stage, next.pr.as_ref().unwrap().number), (Stage::Review, 8), "{what}: {:?}", next.note);
        assert_eq!((next.auto_merge, next.resolve_conflicts, next.fix_checks), (false, false, what != "project"), "{what}");
        let gate = run.reviewer(&reviewed(C2, "merge", "[]"));
        assert_eq!((gate.state, run.merges().len()), (State::ReadyToMerge, 1), "{what}: {:?}", gate.note);
        run.poll();
        assert_eq!(run.merges().len(), 1, "{what}");
    }
}

#[test]
fn a_merged_run_continued_with_everything_off_goes_on_only_when_asked_and_merges_nothing() {
    let run = merged_run();
    assert!(engine::continue_launch(&run.host, "author", "t1", &super::super::LaunchOptions::default()).unwrap().is_none());
    opens_the_next(&run);
    let before = run.pipeline();
    run.author("Opened #8.");
    run.poll();
    untouched(&run, &before, "everything was switched off");
    let next = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((next.stage, next.auto_merge, next.resolve_conflicts, next.rests), (Stage::Review, false, false, false));
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::ReadyToMerge);
    assert_eq!(run.merges().len(), 1);
}
