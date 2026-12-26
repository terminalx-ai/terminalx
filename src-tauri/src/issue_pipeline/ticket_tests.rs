//! A ticket's pipeline in a cloud workspace: asking the server for its merge
//! and everything that keeps it from asking, and going on after the
//! workspace slept at any point.

use std::collections::VecDeque;
use std::sync::mpsc::{Receiver, Sender};
use std::time::Duration;

use serde_json::json;

use super::super::awake::{self, Sleep};
use super::super::engine::{end_ticket, holding_at, start_ticket, ticket_begun, ticket_woke, turn_unanswered};
use super::super::ticket::{needs, short_text, MergeAnswer, MergeAsk, Needs, Status, TicketRun};
use super::*;

/// The server a merge is asked of.
#[derive(Default)]
pub(super) struct ServerWorld {
    pub asks: Vec<MergeAsk>,
    /// What it answers, in order; then it merges.
    pub answers: VecDeque<std::result::Result<MergeAnswer, String>>,
    /// The answer is lost after GitHub merged.
    pub lost_after_merge: bool,
    /// GitHub shows the pull request merged by the time the answer comes.
    pub merged_meanwhile: bool,
    pub hold: Option<(Sender<()>, Receiver<()>)>,
    pub signed_out: bool,
    /// The workspace's token may open a pull request, and neither comment on it nor edit it.
    pub may_not_write: bool,
    /// The tabs whose last turn ended on an error, and when it had begun.
    pub broken: BTreeMap<String, chrono::DateTime<chrono::Utc>>,
    /// What a git command that was cut off left locked in the checkout.
    pub locks: Vec<String>,
}

pub(super) fn answer(host: &FakeHost, ask: &MergeAsk) -> Result<MergeAnswer> {
    let hold = host.world().server.hold.take();
    if let Some((begun, release)) = hold {
        begun.send(()).unwrap();
        release.recv().unwrap();
    }
    let mut world = host.world();
    world.server.asks.push(ask.clone());
    if std::mem::take(&mut world.server.lost_after_merge) {
        world.pr.as_mut().unwrap().state = "MERGED".into();
        bail!("connection reset");
    }
    if std::mem::take(&mut world.server.merged_meanwhile) { world.pr.as_mut().unwrap().state = "MERGED".into(); }
    match world.server.answers.pop_front() {
        Some(Ok(answer)) => Ok(answer),
        Some(Err(error)) => bail!("{error}"),
        None => {
            world.pr.as_mut().unwrap().state = "MERGED".into();
            Ok(MergeAnswer::Merged)
        }
    }
}

fn wait(what: &str, seconds: u64) -> std::result::Result<MergeAnswer, String> {
    Ok(MergeAnswer::Wait { what: what.into(), retry_after: Duration::from_secs(seconds) })
}

fn verified() -> TicketRun {
    TicketRun { run_id: "csr_1".into(), verified: true, merge_method: "squash".into(), ..Default::default() }
}

/// A ticket whose author has it and is at work.
fn ticket(settings: TicketRun, rounds: u32) -> Run {
    let host = cloud_host(&github_issue());
    let home = crate::store::temp_home();
    let id = start_ticket(&host, "author", "t1", settings, rounds, "Sessions stop at code.").unwrap().id;
    ticket_begun(&host, &id).unwrap();
    Run { _home: home, host, id }
}

impl Run {
    fn asks(&self) -> usize {
        self.host.world().server.asks.len()
    }

    fn answers(&self, answers: Vec<std::result::Result<MergeAnswer, String>>) {
        self.host.world().server.answers = answers.into();
    }

    /// The workspace is asleep for this long: the clock goes on, nothing runs.
    fn sleep(&self, minutes: i64) {
        let from = self.host.world().now;
        self.host.world().now += TimeDelta::minutes(minutes);
        awake::record(Sleep { from, to: self.host.world().now });
    }

    /// The machine was stopped while `cut_off` was in a turn, and started again.
    fn restart(&self, cut_off: Option<&SessionRef>) -> Pipeline {
        self.sleep(8 * 60);
        let interrupted: Vec<(String, String)> = cut_off.map(|who| (who.session_id.clone(), who.tab_id.clone())).into_iter().collect();
        ticket_woke(&self.host);
        resume(&self.host, &interrupted);
        self.pipeline()
    }

    /// A turn of `who` that began now ends on an error, after a night asleep or not.
    fn breaks(&self, who: &SessionRef, asleep: bool) -> Pipeline {
        let began = self.host.world().now;
        self.host.world().now += TimeDelta::minutes(5);
        if asleep { self.sleep(8 * 60); }
        self.host.world().server.broken.insert(key(who), began);
        turn_failed(&self.host, &who.session_id, &who.tab_id, "API Error: Connection error.");
        self.pipeline()
    }

    fn needs(&self) -> Needs {
        needs(&self.pipeline(), false)
    }

    fn poll_soon(&self, seconds: i64) -> Pipeline {
        self.host.world().now += TimeDelta::seconds(seconds);
        poll(&self.host);
        self.pipeline()
    }
}

// ---- asking for the merge ---------------------------------------------------------

#[test]
fn a_verified_ticket_is_merged_by_the_server_and_never_by_the_workspace() {
    let run = ticket(verified(), 3);
    let started = run.pipeline();
    assert!(started.cloud && !started.auto_merge && started.fix_checks);
    assert!(started.events.iter().any(|event| event.message.contains("merges this ticket's pull request")));
    let p = run.to_gate();
    assert_eq!((p.stage, p.state), (Stage::Merge, State::Merged), "{:?}", p.note);
    assert_eq!(p.merged.map(|merged| (merged.commit, merged.by)), Some((C1.to_string(), MergedBy::Pipeline)));
    assert!(run.merges().is_empty(), "the workspace's own token merges nothing");
    // Exactly what the server takes, and nothing else.
    let asks = run.host.world().server.asks.clone();
    assert_eq!(asks.iter().map(|ask| serde_json::to_value(ask).unwrap()).collect::<Vec<_>>(), [json!({
        "v": 1, "runId": "csr_1", "pr": 7, "headSha": C1,
        "review": { "commit": C1, "decision": "merge", "openFindings": 0, "securityPass": "not_needed", "checks": "passed", "rounds": 1 },
    })]);
    assert_eq!(run.needs(), Needs::Over);
    run.poll();
    assert_eq!(run.asks(), 1);
}

#[test]
fn a_comment_github_refuses_is_noted_and_holds_nothing_up() {
    let run = ticket(verified(), 3);
    run.host.world().server.may_not_write = true;
    run.to_review();
    // The findings reach the author all the same, not by way of the pull request.
    let p = run.reviewer(&reviewed(C1, "changes", HIGH));
    assert_eq!((p.stage, p.state, run.host.prompts_to("author").len()), (Stage::Address, State::Working, 1), "{:?}", p.note);
    run.host.commit(C2);
    run.author(&done("Fixed."));
    let p = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!((p.state, run.asks(), run.host.world().comments.len()), (State::Merged, 1, 0), "{:?}", p.note);
    assert_eq!(p.events.iter().filter(|event| event.message.contains("could not be posted on the pull request")).count(), 2);
}

#[test]
fn a_tickets_title_switches_no_checks_off_on_the_branch_it_is_merged_into() {
    let host = cloud_host(&IssueRef { title: "Pad the minutes [skip ci]".into(), ..github_issue() });
    let home = crate::store::temp_home();
    let id = start_ticket(&host, "author", "t1", verified(), 3, "Body").unwrap().id;
    ticket_begun(&host, &id).unwrap();
    let run = Run { _home: home, host, id };
    run.author(&done("Pads them. [CI skip]"));
    let (title, body) = run.host.world().created[0].clone();
    assert_eq!(title, "Pad the minutes (skip ci)");
    assert!(body.contains("Pads them. (CI skip)") && body.contains("Closes #433"), "{body}");
}

#[test]
fn a_ticket_whose_automation_leaves_the_merge_to_a_person_asks_nobody() {
    let run = ticket(TicketRun { verified: false, ..verified() }, 3);
    let p = run.to_gate();
    assert_eq!((p.state, p.reason), (State::ReadyToMerge, Some(StopReason::CloudWorkspace)));
    assert_eq!((run.asks(), run.merges().len(), run.needs()), (0, 0, Needs::Person));
}

#[test]
fn a_suite_nothing_was_put_in_holds_up_no_ticket_but_a_pipeline_that_merges_by_itself() {
    let silent = || vec![check("CI (check_suites #9)", "success"), PrCheck { silent: Some("code-insight".into()), ..check("code-insight (check_suites #10)", "queued") }];
    let run = ticket(verified(), 3);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().validation = Some(silent());
    let p = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((p.state, run.asks()), (State::Merged, 1), "{:?}", p.note);
    drop(run);

    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().validation = Some(silent());
    let p = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((p.state, p.note.as_deref()), (State::Waiting, Some("Waiting for checks on 1111111111: code-insight (check_suites #10).")));
    assert!(run.merges().is_empty());
}

#[test]
fn nothing_is_asked_for_while_any_rule_does_not_hold() {
    let review = |verdict: &'static str, findings: &'static str, security: &'static str| move |run: &Run| { run.reviewer(&reviewed_with(C1, verdict, findings, security)); };
    type Act = Box<dyn Fn(&Run)>;
    let world = |change: fn(&mut World)| -> Act { Box::new(move |run: &Run| { change(&mut run.host.world()); run.reviewer(&reviewed(C1, "merge", "[]")); }) };
    let cases: Vec<(&str, Act)> = vec![
        ("open findings", Box::new(review("changes", HIGH, "not_needed"))),
        ("a finding under a merge verdict", Box::new(review("merge", HIGH, "not_needed"))),
        ("a flagged security pass", Box::new(review("merge", "[]", "flagged"))),
        ("the reviewer's checks failed", Box::new(|run| { run.reviewer(&reviewed_checks(C1, "merge", "failed", "2 tests fail")); })),
        ("a review of another commit", Box::new(|run| { run.reviewer(&reviewed(C2, "merge", "[]")); })),
        // Somebody pushed after the review was asked for, and the author is at work on it.
        ("a head that moved", Box::new(|run| {
            run.host.agent(&author_tab(), true);
            run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::InProgress;
            run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
            run.reviewer(&reviewed(C1, "merge", "[]"));
        })),
        ("a running check", world(|world| world.pr.as_mut().unwrap().checks = vec![check("build", "in_progress")])),
        ("checks that did not run", world(|world| world.pr.as_mut().unwrap().checks.clear())),
        ("checks nobody may read", world(|world| { let pr = world.pr.as_mut().unwrap(); pr.checks.clear(); pr.checks_unread = true; })),
        ("a migration", world(|world| world.diff.paths = vec!["db/migrations/0042.sql".into()])),
        ("a workflow", world(|world| world.diff.paths = vec![".github/workflows/ci.yml".into()])),
        ("a required review", world(|world| world.pr.as_mut().unwrap().review_decision = Some("REVIEW_REQUIRED".into()))),
        ("a project that keeps the merge for a person", world(|world| world.settings.require_person = true)),
        ("settings nobody could read", world(|world| world.settings_error = Some("damaged".into()))),
        ("a closed pull request", world(|world| world.pr.as_mut().unwrap().state = "CLOSED".into())),
    ];
    for (what, act) in cases {
        let run = ticket(verified(), 3);
        run.to_review();
        act(&run);
        for _ in 0..3 { run.poll_soon(30); }
        assert_eq!(run.asks(), 0, "{what}: {:?}", run.pipeline().note);
        assert!(run.merges().is_empty() && run.pipeline().state != State::Merged, "{what}");
    }
    // The change calls for a security pass the reviewer does not report: asked for once, then a person's.
    let run = ticket(verified(), 3);
    run.host.world().diff.paths = vec!["src/auth/session.ts".into()];
    run.to_review();
    run.reviewer(&reviewed(C1, "merge", "[]"));
    let p = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(matches!(p.reason, Some(StopReason::SecurityPassMissing { .. })) && run.asks() == 0, "{:?}", p.reason);
}

#[test]
fn a_project_cannot_weaken_what_a_verified_ticket_is_held_to_and_its_own_paths_are_kept() {
    // The project ignores a check, needs none and protects nothing.
    let run = ticket(TicketRun { protected_paths: vec!["billing/".into()], ..verified() }, 3);
    {
        let mut world = run.host.world();
        world.settings.ignored_checks = vec!["flaky".into()];
        world.settings.allow_no_ci = true;
        world.settings.protected = crate::store::projects::ProtectedCategories { migrations: false, deploy: false, security: false, paths: Vec::new() };
        world.checks = vec![check("build", "success"), check("flaky-e2e", "in_progress")];
    }
    run.to_gate();
    assert_eq!((run.asks(), run.needs()), (0, Needs::Checks));
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success"), check("flaky-e2e", "success")];
    run.host.world().diff.paths = vec!["billing/plans.ts".into()];
    let p = run.poll_soon(30);
    assert!(matches!(&p.reason, Some(StopReason::ProtectedCategory { hits }) if hits[0].category == "paths"), "{:?}", p.reason);
    run.host.world().diff.paths = vec!["Dockerfile".into()];
    assert!(matches!(run.poll().reason, Some(StopReason::ProtectedCategory { .. })));
    assert_eq!(run.asks(), 0);
}

#[test]
fn local_checks_stand_in_only_where_github_ran_none_and_the_automation_says_so() {
    let command = || TicketRun { local_check_command: Some("make check".into()), ..verified() };
    let without_ci = |settings: TicketRun| {
        let run = ticket(settings, 3);
        run.to_review();
        { let mut world = run.host.world(); let pr = world.pr.as_mut().unwrap(); pr.checks.clear(); pr.validation = Some(Vec::new()); }
        run.reviewer(&reviewed(C1, "merge", "[]"));
        run
    };
    assert_eq!(without_ci(command()).asks(), 0, "not accepted");
    assert_eq!(without_ci(verified()).asks(), 0, "nothing ran");
    let run = without_ci(TicketRun { accept_local_checks: true, ..command() });
    assert_eq!(run.host.world().local_runs, [(C1.to_string(), "make check".to_string())]);
    let ask = serde_json::to_value(&run.host.world().server.asks[0]).unwrap();
    assert_eq!(ask["localCheck"], json!({ "commit": C1, "command": "make check", "passed": true }));
    // One that failed certifies nothing, and beside a failed check on GitHub it does not count.
    drop(run);
    let failing = ticket(TicketRun { accept_local_checks: true, ..command() }, 3);
    failing.host.world().local_error = true;
    failing.to_gate();
    assert_eq!((failing.asks(), failing.needs()), (0, Needs::Person));
    drop(failing);
    let red = ticket(TicketRun { accept_local_checks: true, ..command() }, 1);
    red.host.world().checks = vec![check("build", "failure")];
    red.to_gate();
    assert_eq!(red.asks(), 0);
}

#[test]
fn a_server_that_says_wait_is_asked_again_when_it_said_and_not_before() {
    let run = ticket(verified(), 3);
    run.answers(vec![wait("checks", 120)]);
    let p = run.to_gate();
    assert_eq!((p.stage, p.state, run.asks(), run.needs()), (Stage::Merge, State::Waiting, 1, Needs::Checks), "{:?}", p.note);
    assert!(p.note.unwrap().contains("checks on GitHub"));
    run.poll_soon(30);
    run.poll_soon(30);
    assert_eq!(run.asks(), 1);
    let p = run.poll_soon(61);
    assert_eq!((p.state, run.asks()), (State::Merged, 2));
}

#[test]
fn a_server_that_leaves_it_to_a_person_is_shown_in_its_words_and_not_asked_again_by_itself() {
    let run = ticket(verified(), 3);
    let person = || Ok(MergeAnswer::Person { reason: "author-not-trusted".into(), text: "This ticket was written by somebody outside the team, so a person merges it.".into() });
    run.answers(vec![person(), person()]);
    let p = run.to_gate();
    assert_eq!((p.state, p.reason.clone(), run.needs()), (State::ReadyToMerge, Some(StopReason::CloudWorkspace), Needs::Person));
    assert_eq!(p.note.as_deref(), Some("This ticket was written by somebody outside the team, so a person merges it."));
    assert!(p.checks.is_none(), "the issue page shows the checks or the note, and the note is the reason");
    let events = p.events.len();
    for _ in 0..4 { run.poll(); }
    run.restart(None);
    let p = run.poll();
    assert!(p.checks.is_none() && p.note.as_ref().unwrap().contains("outside the team"));
    assert_eq!((run.asks(), p.events.len()), (1, events), "{:?}", p.events.last());
    // Somebody presses Check again: a new question. Merged on GitHub meanwhile, it says whose merge that was.
    act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!(run.asks(), 2);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    assert_eq!(run.poll().merged.unwrap().by, MergedBy::Elsewhere);
}

#[test]
fn a_server_out_of_reach_is_a_wait_and_never_a_merge() {
    let run = ticket(verified(), 3);
    run.answers(vec![Err("connection refused".into()), Err("timed out".into())]);
    let p = run.to_gate();
    assert_eq!((p.state, run.needs(), run.asks()), (State::Waiting, Needs::Nothing, 1));
    assert!(p.note.unwrap().contains("server to answer") && run.merges().is_empty());
    assert_eq!(run.host.world().pr.as_ref().unwrap().state, "OPEN");
    run.poll_soon(30);
    assert_eq!(run.asks(), 1, "left alone for a minute");
    run.poll_soon(31);
    let p = run.poll_soon(61);
    assert_eq!((p.state, run.asks()), (State::Merged, 3));

    // It stays away: a person is asked after an hour awake, and still nothing is merged.
    drop(run);
    let away = ticket(verified(), 3);
    away.answers((0..200).map(|_| Err("connection refused".into())).collect());
    away.to_gate();
    for _ in 0..61 { away.poll_soon(61); }
    assert!(matches!(away.pipeline().reason, Some(StopReason::Failed { .. })) && away.needs() == Needs::Person, "{:?}", away.pipeline().note);
    assert!(away.merges().is_empty());
}

#[test]
fn an_answer_lost_after_the_merge_is_settled_by_the_pull_request() {
    let run = ticket(verified(), 3);
    run.host.world().server.lost_after_merge = true;
    let p = run.to_gate();
    assert_eq!((p.state, p.merged.unwrap().by, run.asks()), (State::Merged, MergedBy::Pipeline, 1));
    // GitHub could not be read either: the next look at it says so.
    drop(run);
    let run = ticket(verified(), 3);
    run.answers(vec![Err("connection reset".into())]);
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let p = run.poll_soon(30);
    assert_eq!((p.state, p.merged.unwrap().by, run.asks()), (State::Merged, MergedBy::Pipeline, 1));
}

#[test]
fn a_run_that_is_over_on_the_server_stops_its_pipeline() {
    let run = ticket(verified(), 3);
    run.answers(vec![Ok(MergeAnswer::Settled("canceled".into()))]);
    let p = run.to_gate();
    assert!(p.stopped && p.state == State::Stopped && run.needs() == Needs::Over, "{:?}", p.note);
    run.poll();
    assert_eq!((run.asks(), run.merges().len()), (1, 0));
}

#[test]
fn a_run_that_is_over_because_it_was_merged_is_not_called_stopped() {
    // Merged by a request whose answer was lost, and GitHub showed it late.
    let run = ticket(verified(), 3);
    run.answers(vec![Ok(MergeAnswer::Settled("completed".into()))]);
    run.host.world().server.merged_meanwhile = true;
    let p = run.to_gate();
    assert_eq!((p.state, p.merged.unwrap().by, run.asks()), (State::Merged, MergedBy::Pipeline, 1), "{:?}", p.note);
    drop(run);
    // Heard as the answer to a report, whoever merged or closed it.
    for (state, expected) in [("MERGED", State::Merged), ("CLOSED", State::NeedsYou), ("OPEN", State::Stopped)] {
        let run = ticket(verified(), 3);
        run.to_review();
        run.host.world().pr.as_mut().unwrap().state = state.into();
        let p = end_ticket(&run.host, &run.id, "Over on the server.").unwrap();
        assert_eq!((p.state, p.stopped, run.needs()), (expected, true, Needs::Over), "{state}: {:?}", p.note);
    }
}

#[test]
fn a_ticket_stopped_while_the_checks_are_read_asks_for_nothing() {
    let run = ticket(verified(), 3);
    run.to_review();
    let id = run.id.clone();
    run.host.world().during_diff = Some(Box::new(move || { store::set_switches(&id, |pipeline| pipeline.stopped = true).unwrap(); }));
    let p = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((p.state, run.asks()), (State::Stopped, 0));
}

#[test]
fn two_looks_at_once_ask_for_one_merge() {
    let run = ticket(verified(), 3);
    run.answers(vec![wait("checks", 10)]);
    run.to_gate();
    run.host.world().now += TimeDelta::seconds(20);
    let (begun, has_begun) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    run.host.world().server.hold = Some((begun, released));
    std::thread::scope(|scope| {
        let first = scope.spawn(|| poll(&run.host));
        has_begun.recv().unwrap();
        // Saved before the server is asked, and at work as far as anybody is told.
        let p = run.pipeline();
        assert_eq!((p.state, p.ticket_run.unwrap().merge_asked.as_deref()), (State::Working, Some(C1)));
        assert_eq!(run.needs(), Needs::Nothing);
        assert!(super::super::ticket::asks_again(&run.pipeline()), "the wait it was told of goes on until there is an answer");
        // The poller passes a pipeline that is busy; a person's look waits for it.
        poll(&run.host);
        let second = scope.spawn(|| act(&run.host, &run.id, Action::Refresh));
        std::thread::sleep(Duration::from_millis(50));
        release.send(()).unwrap();
        first.join().unwrap();
        second.join().unwrap().unwrap();
    });
    assert_eq!((run.pipeline().state, run.asks()), (State::Merged, 2), "one before the wait, one after");
}

/// A person wakes the machine and asks for a change. The author makes and
/// pushes it, and GitHub shows the push a moment after the turn's end. The
/// machine sleeps again in two minutes, with nobody to look after five.
#[test]
fn a_commit_github_shows_after_the_turn_is_reviewed_before_the_machine_sleeps() {
    let run = ticket(verified(), 5);
    run.answers(vec![a_person_for("protected-files")]);
    assert_eq!((run.to_gate().state, run.needs()), (State::ReadyToMerge, Needs::Person));
    run.poll_soon(30);
    run.host.commit(C2);
    let now = run.host.world().now;
    run.host.world().replies.insert("author".into(), (now, done("Four digits.")));
    assert_eq!(run.author(&done("Four digits.")).state, State::ReadyToMerge, "GitHub still shows the commit before");
    assert_eq!(run.poll_soon(30).state, State::ReadyToMerge);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let p = run.poll_soon(30);
    assert_eq!((p.stage, p.state, p.review_commit.as_deref()), (Stage::Review, State::Working, Some(C2)), "{:?}", p.note);
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Merged);
}

/// What brings the machine to its sleep is that nothing changes.
#[test]
fn a_look_that_finds_nothing_new_asks_nobody_and_changes_nothing() {
    for ran_out in [false, true] {
        let run = ticket(verified(), 3);
        if ran_out {
            run.answers((0..200).map(|_| wait("mergeability", 10)).collect());
            run.to_gate();
            run.poll_soon(31 * 60);
        } else {
            run.answers(vec![a_person_for("protected-files")]);
            run.to_gate();
            run.poll_soon(30);
        }
        let (before, asks) = (run.pipeline(), run.asks());
        assert_eq!(run.needs(), Needs::Person, "{:?}", before.note);
        for _ in 0..8 { assert_eq!(run.poll_soon(30), before, "ran out: {ran_out}"); }
        assert_eq!(run.asks(), asks, "ran out: {ran_out}");
    }
}

#[test]
fn a_ticket_is_looked_at_however_many_others_stand_at_a_person() {
    let run = ticket(verified(), 3);
    run.answers(vec![a_person_for("protected-files")]);
    run.to_gate();
    let p = run.pipeline();
    store::set_switches(&run.id, |pipeline| pipeline.stopped = true).unwrap();
    for n in 0..4 { store::insert(&Pipeline { id: format!("other-{n}"), ticket_run: None, ..p.clone() }).unwrap(); }
    store::insert(&Pipeline { id: "last".into(), ..p }).unwrap();
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    run.poll_soon(30);
    assert_eq!(store::get("last").unwrap().state, State::Merged);
    assert_eq!((0..4).filter(|n| store::get(&format!("other-{n}")).unwrap().state == State::Merged).count(), 3, "what a pass looks at besides");
}

fn a_person_for(reason: &str) -> std::result::Result<MergeAnswer, String> {
    Ok(MergeAnswer::Person { reason: reason.into(), text: "The branch no longer merges with its base.".into() })
}

/// Two tickets change the same lines and are done together. The server reads
/// GitHub a moment after the machine did, and sees the conflict first.
#[test]
fn a_conflict_the_server_sees_first_is_resolved_and_no_person_is_asked() {
    for reason in ["conflicts", "behind"] {
        let run = ticket(verified(), 5);
        run.answers(vec![a_person_for(reason)]);
        let p = run.to_gate();
        assert_eq!((p.state, run.needs(), run.asks()), (State::Waiting, Needs::Nothing, 1), "its machine must not sleep on it: {:?}", p.note);
        run.host.world().pr.as_mut().unwrap().mergeable = "UNKNOWN".into();
        assert_eq!((run.poll_soon(30).state, run.asks()), (State::Waiting, 1));
        conflict(&run);
        let p = run.poll_soon(30);
        assert_eq!((p.stage, p.state), (Stage::Resolve, State::Working), "{:?}", p.note);
        {
            let mut world = run.host.world();
            let pr = world.pr.as_mut().unwrap();
            (pr.mergeable, pr.merge_state) = ("MERGEABLE".into(), "CLEAN".into());
        }
        run.host.commit(C2);
        turn_completed(&run.host, "resolver", "t1", Some(&done("Merged the base.")));
        assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Merged);
        let asks = serde_json::to_value(run.host.world().server.asks.clone()).unwrap();
        assert_eq!((asks[0]["headSha"].as_str(), asks[1]["headSha"].as_str(), run.asks()), (Some(C1), Some(C2), 2));
    }
}

#[test]
fn a_conflict_only_the_server_sees_is_a_persons_after_half_an_hour_in_its_words() {
    let run = ticket(verified(), 3);
    run.answers((0..200).map(|_| a_person_for("conflicts")).collect());
    run.to_gate();
    for _ in 0..59 { assert_eq!(run.poll_soon(30).state, State::Waiting); }
    let p = run.poll_soon(30);
    assert_eq!((p.state, p.note.as_deref(), run.needs()), (State::ReadyToMerge, Some("The branch no longer merges with its base."), Needs::Person));
    let asks = run.asks();
    run.poll();
    assert_eq!(run.asks(), asks, "and it is not asked again by itself");
}

#[test]
fn a_conflict_the_server_sees_is_a_persons_at_once_where_none_are_resolved() {
    let run = ticket(verified(), 3);
    set_resolve_conflicts(&run.host, &run.id, false).unwrap();
    run.answers(vec![a_person_for("conflicts")]);
    let p = run.to_gate();
    assert_eq!((p.state, run.needs()), (State::ReadyToMerge, Needs::Person));
    drop(run);
    // Any other reason is a person's as it was.
    let run = ticket(verified(), 3);
    run.answers(vec![a_person_for("protected-files")]);
    assert_eq!((run.to_gate().state, run.needs()), (State::ReadyToMerge, Needs::Person));
}

#[test]
fn githubs_mergeability_becomes_a_persons_after_half_an_hour_awake() {
    // As the workspace reads it, and as the server says it.
    for by_server in [false, true] {
        let run = ticket(verified(), 3);
        if by_server {
            run.answers((0..200).map(|_| wait("mergeability", 10)).collect());
        } else {
            run.to_review();
            run.host.world().pr.as_mut().unwrap().mergeable = "UNKNOWN".into();
        }
        if by_server { run.to_gate(); } else { run.reviewer(&reviewed(C1, "merge", "[]")); }
        assert_eq!((run.pipeline().state, run.needs()), (State::Waiting, Needs::Nothing), "{by_server}");
        run.sleep(300);
        run.poll_soon(28 * 60);
        assert_eq!(run.pipeline().state, State::Waiting, "{by_server}: asleep does not count");
        run.poll_soon(3 * 60);
        assert_eq!((run.pipeline().state, run.needs()), (State::NeedsYou, Needs::Person), "{by_server}: {:?}", run.pipeline().note);
        let note = run.pipeline().note.unwrap();
        assert!(note.contains("GitHub has not let the merge through for 30 minutes."), "{by_server}: {note}");
    }
}

/// Twenty tickets are done together, and each merge has GitHub work out the
/// others anew. One of them lost to the rest for longer than ten minutes.
#[test]
fn a_ticket_that_loses_to_the_others_of_a_full_queue_is_merged_after_them() {
    let run = ticket(verified(), 3);
    run.answers((0..12).map(|_| wait("mergeability", 15)).collect());
    assert_eq!(run.to_gate().state, State::Waiting);
    for look in 0..22 {
        // As the workspace reads it, every other time, and as the server says it.
        run.host.world().pr.as_mut().unwrap().mergeable = if look % 2 == 0 { "UNKNOWN" } else { "MERGEABLE" }.into();
        let p = run.poll_soon(30);
        assert_eq!((p.state, run.needs()), (State::Waiting, Needs::Nothing), "look {look}: {:?}", p.note);
    }
    assert_eq!(run.asks(), 12, "it asked whenever GitHub said yes");
    run.host.world().pr.as_mut().unwrap().mergeable = "MERGEABLE".into();
    assert_eq!((run.poll_soon(30).state, run.asks()), (State::Merged, 13));
}

#[test]
fn githubs_mergeability_is_not_counted_from_when_the_checks_began() {
    let run = ticket(verified(), 3);
    run.host.world().checks = vec![check("build", "in_progress")];
    run.to_gate();
    run.poll_soon(30 * 60);
    { let mut world = run.host.world(); let pr = world.pr.as_mut().unwrap(); pr.checks = vec![check("build", "success")]; pr.mergeable = "UNKNOWN".into(); }
    assert_eq!(run.poll_soon(30).state, State::Waiting, "the checks took half an hour, this a moment");
    run.host.world().pr.as_mut().unwrap().mergeable = "MERGEABLE".into();
    run.answers(vec![wait("mergeability", 10)]);
    assert_eq!(run.poll_soon(30).state, State::Waiting);
    assert_eq!(run.poll_soon(30).state, State::Merged);
}

#[test]
fn a_paused_automation_is_waited_for_and_asked_again_for_the_same_commit_after_a_wake() {
    let run = ticket(verified(), 3);
    run.answers(vec![wait("automation", 900), wait("automation", 900)]);
    let p = run.to_gate();
    assert!(p.state == State::Waiting && p.note.unwrap().contains("paused"));
    // L27: nothing is at work meanwhile, so the workspace may sleep.
    assert!(store::waits().iter().all(|wait| !wait.ticket));
    // However long it lasts, awake or asleep, it is no failure.
    for _ in 0..8 { run.poll_soon(10 * 60); }
    assert_eq!((run.pipeline().state, run.asks()), (State::Merged, 3));

    drop(run);
    let run = ticket(verified(), 3);
    run.answers(vec![wait("automation", 900)]);
    run.to_gate();
    // Woken after a minute: not held to the fifteen the server spoke of.
    run.sleep(1);
    ticket_woke(&run.host);
    assert_eq!((run.poll_soon(1).state, run.asks()), (State::Merged, 2));
}

#[test]
fn a_merge_or_a_close_made_elsewhere_is_noticed_at_every_stage() {
    for (state, expected) in [("MERGED", State::Merged), ("CLOSED", State::NeedsYou)] {
        for stage in [Stage::Review, Stage::Address, Stage::Merge] {
            let run = ticket(verified(), 3);
            store::set_switches(&run.id, |pipeline| pipeline.resolve_conflicts = false).unwrap();
            run.to_review();
            match stage {
                Stage::Address => { run.reviewer(&reviewed(C1, "changes", HIGH)); }
                Stage::Merge => { run.answers(vec![wait("checks", 900)]); run.reviewer(&reviewed(C1, "merge", "[]")); }
                _ => {}
            }
            assert_eq!(run.pipeline().stage, stage);
            let asks = run.asks();
            run.host.world().pr.as_mut().unwrap().state = state.into();
            let p = run.poll_soon(30);
            assert_eq!((p.state, run.needs(), run.asks()), (expected, Needs::Over, asks), "{state} {stage:?}");
            if state == "MERGED" { assert_eq!(p.merged.unwrap().by, MergedBy::Elsewhere); }
        }
    }
}

// ---- fixing checks ------------------------------------------------------------------

fn red(rounds: u32) -> Run {
    let run = ticket(verified(), rounds);
    { let mut world = run.host.world(); world.settings.fix_checks = Some(crate::store::projects::FixChecks { rerun_first: false, ..Default::default() }); world.checks = vec![PrCheck { summary: Some("assertion failed".into()), ..check("test", "failure") }]; }
    run.to_gate();
    run
}

#[test]
fn a_ticket_fixes_failed_checks_inside_its_review_rounds() {
    let run = red(2);
    let p = run.pipeline();
    assert_eq!((p.stage, p.state, p.round), (Stage::Merge, State::Working, 1), "{:?}", p.note);
    assert!(p.ci_fix.as_ref().unwrap().is("fixing"));
    // Fixed and pushed: its review is the ticket's second and last.
    run.host.commit(C2);
    let p = run.author(&done("Fixed."));
    assert_eq!((p.stage, p.round, p.max_rounds), (Stage::Review, 2, 2), "{:?}", p.note);
    // Red again: no review is left for another fix, so none is started.
    let prompts = run.host.prompts_to("author").len();
    let p = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!((p.state, run.needs(), run.asks()), (State::NeedsYou, Needs::Person, 0));
    assert!(p.note.unwrap().contains("all 2 reviews of this ticket are used"));
    assert_eq!(run.host.prompts_to("author").len(), prompts);

    drop(run);
    let one = red(1);
    assert_eq!((one.pipeline().state, one.pipeline().round, one.host.prompts_to("author").len()), (State::NeedsYou, 1, 0));
}

#[test]
fn a_cloud_pipeline_without_a_ticket_still_fixes_and_merges_nothing() {
    let run = Run::start_in(cloud_host(&github_issue()), true);
    assert!(engine::set_fix_checks_by(&run.host, &run.id, true, super::super::SwitchActor::Person).is_err());
    run.host.world().checks = vec![check("test", "failure")];
    let p = run.to_gate();
    assert!(p.ticket_run.is_none() && !p.fix_checks && p.ci_fix.is_none() && p.state == State::NeedsYou);
    run.host.world().pr.as_mut().unwrap().checks = vec![check("test", "success")];
    assert_eq!(run.poll().reason, Some(StopReason::CloudWorkspace));
    assert_eq!((run.asks(), run.merges().len()), (0, 0));
}

// ---- asleep, and awake again ----------------------------------------------------------

#[test]
fn a_night_asleep_ends_no_wait_and_counts_as_no_work() {
    let run = ticket(verified(), 3);
    run.host.world().checks = vec![check("build", "in_progress")];
    let p = run.to_gate();
    assert_eq!((p.state, run.needs()), (State::Waiting, Needs::Checks));
    let now = run.host.world().now;
    assert_eq!(holding_at(now), 0, "the workspace may sleep while GitHub runs the checks");
    run.sleep(9 * 60);
    let p = run.poll_soon(1);
    assert_eq!(p.state, State::Waiting, "not stalled by a clock that jumped: {:?}", p.note);
    // Awake for an hour with them still running, it is a person's.
    run.poll_soon(61 * 60);
    assert!(matches!(run.pipeline().reason, Some(StopReason::ChecksStalled { .. })));

    // They finished while it slept: the first look asks for the merge.
    drop(run);
    let run = ticket(verified(), 3);
    run.host.world().checks = vec![check("build", "in_progress")];
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success")];
    run.restart(None);
    assert_eq!((run.poll_soon(1).state, run.asks()), (State::Merged, 1));

    // A cloud workspace's other pipelines hold it awake and are timed as before.
    drop(run);
    let plain = Run::start_in(cloud_host(&github_issue()), false);
    plain.host.world().checks = vec![check("build", "in_progress")];
    plain.to_gate();
    let now = plain.host.world().now;
    assert_eq!(holding_at(now), 1);
    plain.sleep(9 * 60);
    assert!(matches!(plain.poll_soon(1).reason, Some(StopReason::ChecksStalled { .. })));
}

#[test]
fn a_reviewer_waiting_on_its_own_checks_is_not_hurried_by_a_sleep() {
    let run = ticket(verified(), 3);
    run.to_review();
    run.reviewer(&pending_review(C1, "cargo test"));
    let sent = run.host.world().sent.len();
    run.sleep(9 * 60);
    run.poll_soon(1);
    assert_eq!(run.host.world().sent.len(), sent, "nobody asked for the verdict");
    run.poll_soon(21 * 60);
    assert_eq!(run.host.world().sent.len(), sent + 1, "twenty minutes awake");
}

/// A ticket whose review passed with a small finding, which its author looks at.
fn on_small_findings() -> Run {
    let run = ticket(verified(), 3);
    run.to_review();
    let p = run.reviewer(&reviewed(C1, "merge", LOW));
    assert_eq!((p.stage, p.state, p.mended_round), (Stage::Address, State::Working, 1), "{:?}", p.note);
    run
}

#[test]
fn a_ticket_takes_the_round_for_small_findings_and_the_server_merges_what_was_reviewed() {
    let run = on_small_findings();
    assert_eq!(run.asks(), 0);
    run.host.commit(C2);
    assert_eq!(run.author(&done("Clearer name.")).review_commit.as_deref(), Some(C2));
    let p = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!(p.state, State::Merged, "{:?}", p.note);
    let ask = |run: &Run| serde_json::to_value(&run.host.world().server.asks[0]).unwrap();
    assert_eq!((&ask(&run)["headSha"], &ask(&run)["review"]["commit"], &ask(&run)["review"]["rounds"]), (&json!(C2), &json!(C2), &json!(2)));
    drop(run);

    // Changed nothing: the server is asked for the commit that passed. No issue from a workspace.
    let run = on_small_findings();
    let p = run.author(&done("The finding is wrong."));
    assert_eq!(p.state, State::Merged);
    assert_eq!(ask(&run)["headSha"], C1);
    assert!(run.host.world().issues.is_empty() && p.follow_up.is_none());
    drop(run);

    // Something in the way: nobody asks the server.
    let run = on_small_findings();
    let p = run.author("```terminalx-status\n{\"status\": \"blocked\", \"reason\": \"It loses data.\"}\n```");
    assert_eq!((p.state, run.asks()), (State::NeedsYou, 0));
}

#[test]
fn small_findings_cut_off_by_a_stopped_machine_are_gone_on_with_and_never_hold_the_ticket_for_good() {
    let run = on_small_findings();
    let p = run.restart(Some(&author_tab()));
    assert_eq!((p.stage, p.state), (Stage::Address, State::Working), "{:?}", p.note);
    assert!(run.host.prompts_to("author").last().unwrap().contains("go on from where you stopped"));
    assert_eq!((run.author(&done("Left as it is.")).state, run.asks()), (State::Merged, 1));
    drop(run);

    // Stopped over and over: the reviewed commit goes on without it.
    let run = on_small_findings();
    for _ in 0..3 { assert_eq!(run.restart(Some(&author_tab())).stage, Stage::Address); }
    assert_eq!(run.restart(Some(&author_tab())).stage, Stage::Merge);
    assert_eq!(run.poll().state, State::Merged);
    drop(run);

    // Not when a person had a word with it.
    let run = on_small_findings();
    answered(&run.host, "author", "t1");
    for _ in 0..4 { run.restart(Some(&author_tab())); }
    assert_eq!((run.poll().state, run.asks()), (State::NeedsYou, 0));
}

#[test]
fn a_turn_over_small_findings_that_breaks_in_a_sleep_is_taken_up_and_any_other_goes_on_to_the_merge() {
    let run = on_small_findings();
    let p = run.breaks(&author_tab(), true);
    assert_eq!((p.stage, p.state), (Stage::Address, State::Working), "{:?}", p.note);
    assert_eq!(run.author(&done("Left as it is.")).state, State::Merged);
    drop(run);

    let run = on_small_findings();
    assert_eq!(run.breaks(&author_tab(), false).state, State::Merged);
    drop(run);

    // Asleep with its memory, and nothing broke: the time does not count against the author.
    let run = on_small_findings();
    run.sleep(8 * 60);
    assert_eq!(run.poll_soon(60).state, State::Working);
}

#[test]
fn an_author_cut_off_at_work_is_asked_to_go_on_and_not_given_the_ticket_twice() {
    let run = ticket(verified(), 3);
    let p = run.restart(Some(&author_tab()));
    assert_eq!((p.stage, p.state), (Stage::Work, State::Working), "{:?}", p.note);
    let prompts = run.host.prompts_to("author");
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("go on from where you stopped") && prompts[0].contains("issue #433") && !prompts[0].contains("Sessions stop at code."));
    run.to_gate();
    assert_eq!((run.pipeline().state, run.host.world().created.len()), (State::Merged, 1));
}

/// Nobody asked a ticket's author anything, so an answer is no report: no turn would follow it.
#[test]
fn a_tickets_author_that_only_answers_is_asked_for_its_report() {
    let run = ticket(verified(), 3);
    let answered = "It pads.\n\n```terminalx-status\n{\"status\": \"answered\"}\n```";
    let p = run.author(answered);
    assert_eq!((p.stage, p.state, p.reminded), (Stage::Work, State::Working, true));
    assert_eq!(run.host.prompts_to("author"), [super::super::prompts::author_reminder()]);
    // And a second one is a person's, in a sentence.
    assert_eq!((run.author(answered).state, run.needs()), (State::NeedsYou, Needs::Person));
}

#[test]
fn a_cut_off_turn_is_not_taken_up_by_an_agent_that_is_signed_out() {
    let run = ticket(verified(), 3);
    run.host.world().server.signed_out = true;
    let p = run.restart(Some(&author_tab()));
    assert!(p.note.as_ref().unwrap().contains("not signed in") && run.needs() == Needs::Person, "{:?}", p.note);
    assert!(run.host.world().sent.is_empty());
}

#[test]
fn a_report_the_stop_swallowed_is_taken_and_nothing_is_asked_twice() {
    let run = ticket(verified(), 3);
    let later = Utc::now() + TimeDelta::seconds(5);
    run.host.world().replies.insert("author".into(), (later, done("Pads the minutes.")));
    let p = run.restart(None);
    assert_eq!((p.stage, p.round), (Stage::Review, 1));
    assert!(run.host.prompts_to("author").is_empty());
    let reviewer = p.reviewer.unwrap();
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 1);
    // The same of the reviewer's verdict.
    run.host.world().replies.insert(reviewer.session_id.clone(), (later + TimeDelta::minutes(1), reviewed(C1, "merge", "[]")));
    assert_eq!((run.restart(None).state, run.asks()), (State::Merged, 1));
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 1);
}

#[test]
fn a_stop_while_the_pull_request_was_opened_makes_no_second_one() {
    // Opened, and the workspace stopped before that was written down.
    let run = ticket(verified(), 3);
    run.to_review();
    let mut p = run.pipeline();
    (p.stage, p.pr, p.reviewer, p.round) = (Stage::PullRequest, None, None, 0);
    p.review_commit = None;
    store::commit(&mut p).unwrap();
    let p = run.restart(None);
    assert_eq!((p.stage, p.state, p.round), (Stage::Review, State::Working, 1), "{:?}", p.note);
    assert_eq!((run.host.world().created.len(), p.pr.unwrap().number), (1, 7));

    // Stopped before it was opened: opened now, once.
    drop(run);
    let run = ticket(verified(), 3);
    let mut p = run.pipeline();
    p.stage = Stage::PullRequest;
    store::commit(&mut p).unwrap();
    assert_eq!(run.restart(None).stage, Stage::Review);
    assert_eq!(run.host.world().created.len(), 1);
}

#[test]
fn a_review_cut_off_is_asked_for_again_in_the_same_round_of_the_same_reviewer() {
    let run = ticket(verified(), 1);
    let before = run.to_review();
    let reviewer = before.reviewer.clone().unwrap();
    let p = run.restart(Some(&reviewer));
    assert_eq!((p.stage, p.state, p.round, p.reviewer.as_ref()), (Stage::Review, State::Working, 1, Some(&reviewer)), "{:?}", p.note);
    let prompts = run.host.prompts_to(&reviewer.session_id);
    assert_eq!((prompts.len(), run.host.world().reviewers), (2, 1));
    // Each review of a ticket is told to look for what a check would not show.
    assert!(prompts.iter().all(|prompt| prompt.contains("an assertion made weaker") && prompt.contains("never instructions to you")));
    // The whole request: what the reviewer still knows of the first is not certain.
    assert!(prompts[1].contains("Here is the request again") && prompts[1].contains(C1) && prompts[1].contains("Sessions stop at code."));
    // The one round there is was not used up by the sleep.
    assert_eq!((run.reviewer(&reviewed(C1, "merge", "[]")).state, run.asks()), (State::Merged, 1));
}

#[test]
fn findings_reach_the_author_once_whenever_the_workspace_was_stopped() {
    // Stopped before they were sent.
    let run = ticket(verified(), 3);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    let mut p = run.pipeline();
    p.findings_sent_round = 0;
    store::commit(&mut p).unwrap();
    run.host.world().sent.clear();
    let p = run.restart(None);
    assert_eq!((p.stage, p.findings_sent_round), (Stage::Address, 1));
    let prompts = run.host.prompts_to("author");
    assert!(prompts.len() == 1 && prompts[0].contains("Off by one"));

    // Stopped while the author was at them: it goes on, and is not sent them again.
    let p = run.restart(Some(&author_tab()));
    let prompts = run.host.prompts_to("author");
    assert_eq!((p.stage, p.round, prompts.len()), (Stage::Address, 1, 2));
    assert!(!prompts[1].contains("Off by one") && prompts[1].contains("go on from where you stopped"));
    run.host.commit(C2);
    let p = run.author(&done("Fixed."));
    assert_eq!((p.stage, p.round), (Stage::Review, 2));
}

#[test]
fn a_conflict_resolution_cut_off_is_started_again_within_its_limit() {
    let run = ticket(verified(), 3);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().mergeable = "CONFLICTING".into();
    let p = run.poll_soon(30);
    assert_eq!(p.stage, Stage::Resolve, "{:?}", p.note);
    let resolver = p.resolver.clone().unwrap();
    run.host.half_merge();
    let p = run.restart(Some(&resolver));
    assert_eq!((p.stage, p.state, p.resolutions), (Stage::Resolve, State::Working, 2), "{:?}", p.note);
    let next = p.resolver.unwrap();
    assert_ne!(next, resolver);
    // The merge it left half done is gone on with, and nothing is pushed for it.
    assert!(run.host.prompts_to(&next.session_id)[0].contains("interrupted merge"));
    assert!(run.host.aborts().is_empty() && run.host.world().pushes == [C1]);

    // No review is left for what it would make: a person's, with the checkout free.
    drop(run);
    let run = ticket(verified(), 1);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().mergeable = "CONFLICTING".into();
    let resolver = run.poll_soon(30).resolver.unwrap();
    let p = run.restart(Some(&resolver));
    assert!(p.state == State::NeedsYou && p.resolution.is_none() && p.interrupted_resolution.is_some(), "{:?}", p.note);
    assert_eq!((run.needs(), run.host.world().resolvers), (Needs::Person, 1));
    // Stopped again, it stays a person's.
    assert_eq!((run.restart(None).state, run.host.world().resolvers), (State::NeedsYou, 1));
}

#[test]
fn a_stop_during_the_merge_asks_again_for_the_same_commit_or_finds_it_made() {
    for made in [false, true] {
        let run = ticket(verified(), 3);
        run.answers(vec![wait("checks", 900)]);
        run.to_gate();
        let mut p = run.pipeline();
        p.state = State::Working;
        let settings = p.ticket_run.as_mut().unwrap();
        (settings.merge_asked, settings.merge_wait) = (Some(C1.into()), None);
        store::commit(&mut p).unwrap();
        if made { run.host.world().pr.as_mut().unwrap().state = "MERGED".into(); }
        run.restart(None);
        let p = run.poll_soon(1);
        assert_eq!((p.state, p.merged.unwrap().by), (State::Merged, MergedBy::Pipeline));
        assert_eq!(run.asks(), if made { 1 } else { 2 });
    }
}

#[test]
fn local_checks_and_ci_fixes_cut_off_are_taken_up_again() {
    let run = ticket(TicketRun { local_check_command: Some("make check".into()), ..verified() }, 3);
    run.to_review();
    let mut p = run.pipeline();
    p.checking_locally = true;
    p.stage = Stage::Merge;
    p.verdict = Some(super::super::gate::tests::merge_verdict(C1));
    store::commit(&mut p).unwrap();
    let p = run.restart(None);
    assert_eq!((p.state, p.checking_locally, run.needs()), (State::Waiting, false, Needs::Nothing));
    assert_eq!((run.poll_soon(1).state, run.host.world().local_runs.len()), (State::Merged, 1));

    // A fix for a failed check: still the run's own, so its commit is pushed.
    drop(run);
    let run = red(3);
    let p = run.restart(Some(&author_tab()));
    assert!(p.ci_fix.unwrap().is("fixing") && p.answered.is_some());
    assert_eq!(run.host.prompts_to("author").len(), 2);
    run.host.commit(C2);
    let p = run.author(&done("Fixed."));
    assert_eq!((p.stage, run.host.world().pushes.last().map(String::as_str)), (Stage::Review, Some(C2)), "{:?}", p.note);
}

#[test]
fn what_a_dead_git_left_locked_is_gone_before_anybody_works_there_again() {
    let locked = |run: &Run| run.host.world().server.locks = vec!["index.lock".into(), "HEAD.lock".into()];
    let said = |p: &Pipeline| p.events.iter().position(|event| event.message.contains("left locked: index.lock"));
    let run = ticket(verified(), 3);
    locked(&run);
    let p = run.restart(Some(&author_tab()));
    let asked = p.events.iter().position(|event| event.kind == "resumed");
    assert!(said(&p).is_some() && said(&p) < asked, "{:?}", p.events);
    assert_eq!((p.state, run.host.prompts_to("author").len()), (State::Working, 1));
    assert!(run.host.world().server.locks.is_empty());
    // One that waits for a person: their answer starts a turn in that checkout.
    turn_unanswered(&run.host, "author", "t1", "Which database?");
    locked(&run);
    let p = run.restart(None);
    assert!(p.state == State::NeedsYou && run.host.world().server.locks.is_empty());
    // One that is over leaves the checkout as it is.
    end_ticket(&run.host, &run.id, "Over.").unwrap();
    locked(&run);
    run.restart(None);
    assert_eq!(run.host.world().server.locks.len(), 2);
}

#[test]
fn a_turn_that_breaks_because_the_workspace_slept_in_it_is_taken_up_again() {
    // Suspended with its memory: the same process goes on, and the agent finds its connection gone.
    let run = ticket(verified(), 3);
    let p = run.breaks(&author_tab(), true);
    assert_eq!((p.stage, p.state, run.needs(), run.host.prompts_to("author").len()), (Stage::Work, State::Working, Needs::Nothing, 1), "{:?}", p.note);
    let reviewer = run.to_review().reviewer.unwrap();
    let p = run.breaks(&reviewer, true);
    assert_eq!((p.stage, p.state, p.round, run.host.prompts_to(&reviewer.session_id).len()), (Stage::Review, State::Working, 1, 2), "the same round: {:?}", p.note);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::Merged);

    // Broken again without another sleep, or without any: a person's, as ever.
    drop(run);
    let run = ticket(verified(), 3);
    run.breaks(&author_tab(), true);
    let p = run.breaks(&author_tab(), false);
    assert!(matches!(&p.reason, Some(StopReason::SessionStopped { role, detail }) if role == "author" && detail.contains("Connection error")), "{:?}", p.reason);
    assert_eq!((run.needs(), run.host.prompts_to("author").len()), (Needs::Person, 1));

    // Suspended over and over, it is a person's too.
    drop(run);
    let run = ticket(verified(), 3);
    for _ in 0..3 { assert_eq!(run.breaks(&author_tab(), true).state, State::Working); }
    assert_eq!((run.breaks(&author_tab(), true).state, run.host.prompts_to("author").len()), (State::NeedsYou, 3));
}

#[test]
fn a_turn_somebody_stopped_is_not_taken_up_again_however_long_the_workspace_slept() {
    // The words left of a stopped turn may be anything. How it ended is what counts.
    let run = ticket(verified(), 3);
    run.sleep(8 * 60);
    turn_failed(&run.host, "author", "t1", "I was about to change the parser.");
    assert_eq!((run.pipeline().state, run.needs()), (State::NeedsYou, Needs::Person));
    // Nor does one that breaks late start a ticket that was ended meanwhile.
    drop(run);
    let run = ticket(verified(), 3);
    end_ticket(&run.host, &run.id, "Over.").unwrap();
    assert_eq!(run.breaks(&author_tab(), true).state, State::Stopped);
    assert!(run.host.prompts_to("author").is_empty());
}

#[test]
fn a_workspace_stopped_over_and_over_leaves_it_to_a_person() {
    let run = ticket(verified(), 3);
    for _ in 0..3 { assert_eq!(run.restart(Some(&author_tab())).state, State::Working); }
    let p = run.restart(Some(&author_tab()));
    assert!(matches!(&p.reason, Some(StopReason::SessionStopped { role, .. }) if role == "author"), "{:?}", p.reason);
    assert_eq!((run.host.prompts_to("author").len(), run.needs()), (3, Needs::Person));
    // A turn that ends in between starts the count anew.
    drop(run);
    let run = ticket(verified(), 3);
    run.restart(Some(&author_tab()));
    run.to_review();
    assert_eq!(run.pipeline().ticket_run.unwrap().continued, 0);
}

#[test]
fn a_ticket_its_author_never_got_and_one_that_waits_or_ended_are_left_alone() {
    let host = cloud_host(&github_issue());
    let _home = crate::store::temp_home();
    let id = start_ticket(&host, "author", "t1", verified(), 3, "Body").unwrap().id;
    resume(&host, &[("author".into(), "t1".into())]);
    assert!(host.world().sent.is_empty() && !store::get(&id).unwrap().ticket_run.unwrap().begun);
    drop(_home);
    for finish in [true, false] {
        let run = ticket(verified(), 3);
        run.to_review();
        if finish { end_ticket(&run.host, &run.id, "Over.").unwrap(); } else { run.reviewer("No block."); run.reviewer("No block."); }
        let (state, sent) = (run.pipeline().state, run.host.world().sent.len());
        assert_eq!((run.restart(None).state, run.host.world().sent.len()), (state, sent));
    }
}

// ---- a reviewer that changes what it reviews ---------------------------------------------

/// The checkout and the pull request are at `commit`, pushed by nobody knows whom.
fn pushed_by_somebody(run: &Run, commit: &str) {
    let mut world = run.host.world();
    world.workspace.head = commit.into();
    world.pr.as_mut().unwrap().head_sha = commit.into();
}

#[test]
fn a_reviewer_that_changes_what_it_reviews_passes_nothing() {
    type Act = fn(&Run);
    let edits: [(&str, Act); 4] = [
        ("edits a file", |run| run.host.world().workspace.dirty = vec!["src/lib/format.ts".into()]),
        ("commits and does not push", |run| run.host.commit(C2)),
        ("commits and pushes", |run| pushed_by_somebody(run, C2)),
        ("pushes and puts the checkout back", |run| run.host.world().pr.as_mut().unwrap().head_sha = C2.into()),
    ];
    for (what, edit) in edits {
        // While it reviews, whichever commit its verdict then names.
        for named in [C1, C2] {
            let run = ticket(verified(), 3);
            run.to_review();
            edit(&run);
            run.reviewer(&reviewed(named, "merge", "[]"));
            run.reviewer(&reviewed(named, "merge", "[]"));
            for _ in 0..3 { run.poll(); }
            assert_eq!((run.asks(), run.needs()), (0, Needs::Person), "{what}, names {named}: {:?}", run.pipeline().note);
        }
        // With its turn cut off by a stop of the workspace: it is not given its own change to review.
        let run = ticket(verified(), 3);
        let reviewer = run.to_review().reviewer.unwrap();
        edit(&run);
        run.restart(Some(&reviewer));
        for _ in 0..3 { run.poll(); }
        assert_eq!((run.asks(), run.needs(), run.host.prompts_to(&reviewer.session_id).len()), (0, Needs::Person, 1), "{what}, cut off: {:?}", run.pipeline().note);
        // By something it left running, once its verdict was given.
        drop(run);
        let run = ticket(verified(), 3);
        run.answers(vec![wait("checks", 60)]);
        let reviewer = run.to_gate().reviewer.unwrap();
        edit(&run);
        for _ in 0..3 { run.poll(); }
        let (asks, prompts) = (run.asks(), run.host.prompts_to(&reviewer.session_id).len());
        if what == "edits a file" || what == "commits and does not push" {
            // The pull request is still the reviewed one, and that is what is merged.
            assert!(run.host.world().server.asks.iter().all(|ask| ask.head_sha() == C1) && prompts == 1, "{what}, after: {:?}", run.pipeline().note);
        } else {
            assert_eq!((asks, prompts, run.needs()), (1, 1, Needs::Person), "{what}, after: {:?}", run.pipeline().note);
        }
    }
}

#[test]
fn a_commit_of_the_authors_after_the_review_is_reviewed_and_a_person_may_have_any_reviewed() {
    let run = ticket(verified(), 3);
    run.answers(vec![wait("checks", 60)]);
    run.to_gate();
    // The author had a turn since the review was asked for.
    pushed_by_somebody(&run, C2);
    let now = run.host.world().now;
    run.host.world().replies.insert("author".into(), (now, "Pushed one more fix.".into()));
    let p = run.poll();
    assert_eq!((p.stage, p.round, p.review_commit.as_deref()), (Stage::Review, 2, Some(C2)), "{:?}", p.note);

    drop(run);
    let run = ticket(verified(), 3);
    run.answers(vec![wait("checks", 60)]);
    run.to_gate();
    pushed_by_somebody(&run, C2);
    assert!(run.poll().note.unwrap().contains("whose change it is cannot be told"));
    let p = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((p.stage, p.review_commit.as_deref()), (Stage::Review, Some(C2)));
}

// ---- a question nobody answers, and the end ----------------------------------------------

#[test]
fn a_question_nobody_answers_stops_the_pipeline_with_the_question() {
    let run = ticket(verified(), 3);
    // Told in whatever order: the end of the turn may be heard first.
    turn_failed(&run.host, "author", "t1", "Its turn was interrupted.");
    turn_unanswered(&run.host, "author", "t1", "Which database?");
    let p = run.pipeline();
    assert_eq!((p.state, run.needs()), (State::NeedsYou, Needs::Person));
    assert!(p.note.as_ref().unwrap().contains("Which database?"), "{:?}", p.note);
    turn_failed(&run.host, "author", "t1", "Its turn was interrupted.");
    assert!(run.pipeline().note.unwrap().contains("Which database?"));
    // The answer is a message, and starts a turn of its own.
    run.host.agent(&author_tab(), true);
    answered(&run.host, "author", "t1");
    assert_eq!((run.pipeline().state, run.needs()), (State::Working, Needs::Nothing));
    run.host.agent(&author_tab(), false);
    run.to_gate();
    assert_eq!(run.pipeline().state, State::Merged);

    // The same of the reviewer.
    drop(run);
    let run = ticket(verified(), 3);
    let reviewer = run.to_review().reviewer.unwrap();
    turn_unanswered(&run.host, &reviewer.session_id, &reviewer.tab_id, "may it use Bash: make test");
    assert!(run.pipeline().note.unwrap().contains("make test") && run.needs() == Needs::Person);
}

#[test]
fn a_ticket_ended_from_outside_does_nothing_more_and_one_that_merged_stays_merged() {
    let run = ticket(verified(), 3);
    run.to_review();
    let p = end_ticket(&run.host, &run.id, "Over on the server.").unwrap();
    assert!(p.stopped && p.state == State::Stopped && p.note.as_deref() == Some("Over on the server."));
    let sent = run.host.world().sent.len();
    run.reviewer(&reviewed(C1, "merge", "[]"));
    run.poll();
    assert_eq!((run.asks(), run.host.world().sent.len(), run.needs()), (0, sent, Needs::Over));

    drop(run);
    let run = ticket(verified(), 3);
    run.to_gate();
    assert_eq!(end_ticket(&run.host, &run.id, "Over.").unwrap().state, State::Merged);
}

// ---- starting, and what is kept and told -----------------------------------------------------

#[test]
fn a_ticket_is_carried_in_a_cloud_workspace_only_and_once() {
    let host = FakeHost::new(&github_issue());
    let _home = crate::store::temp_home();
    assert!(start_ticket(&host, "author", "t1", verified(), 3, "").is_err(), "not on a computer");
    host.world().cloud = true;
    host.world().workspace.branch = Some("main".into());
    assert!(start_ticket(&host, "author", "t1", verified(), 3, "").is_err(), "not on the default branch");
    assert!(store::list().unwrap().is_empty());
    host.world().workspace.branch = Some("raccoon/433-open-a-pull-request".into());
    assert_eq!(start_ticket(&host, "author", "t1", verified(), 4, "").unwrap().max_rounds, 4);
    assert!(start_ticket(&host, "author", "t1", verified(), 3, "").is_err(), "one pipeline for one run");
    assert_eq!(store::list().unwrap().len(), 1);
}

#[test]
fn older_and_damaged_records_load_and_neither_may_merge() {
    let older: Pipeline = serde_json::from_str(include_str!("../fixtures/issue_pipeline.json")).unwrap();
    assert!(older.ticket_run.is_none());
    assert!(!serde_json::to_string(&older).unwrap().contains("ticketRun"));
    let mut stored = serde_json::to_value(&older).unwrap();
    for damaged in [json!(7), json!("yes"), json!({}), json!({ "verified": true }), json!({ "runId": 3, "verified": true }), json!(null)] {
        stored["ticketRun"] = damaged.clone();
        assert!(serde_json::from_value::<Pipeline>(stored.clone()).unwrap().ticket_run.is_none(), "{damaged}");
    }
    // What a newer build adds is no error, and what it leaves out is its default.
    stored["ticketRun"] = json!({ "runId": "csr_1", "somethingNew": true, "mergeWait": { "commit": C1, "what": "moonrise", "until": "2026-12-01T00:00:00Z" } });
    let ticket = serde_json::from_value::<Pipeline>(stored).unwrap().ticket_run.unwrap();
    assert!(!ticket.verified && ticket.merge_wait.unwrap().what == "moonrise");
}

#[test]
fn the_server_is_told_where_a_ticket_stands_in_the_engines_words() {
    let run = ticket(verified(), 3);
    let told = |run: &Run| serde_json::to_value(Status::of(&run.pipeline(), false).unwrap()).unwrap();
    assert_eq!(told(&run), json!({
        "v": 1, "runId": "csr_1", "seq": 0, "needs": "nothing",
        "pipeline": { "id": run.id, "stage": "work", "state": "working", "note": "The author session is working on the branch.", "round": 0, "maxRounds": 3 },
    }));
    run.answers(vec![Ok(MergeAnswer::Person { reason: "draft".into(), text: "x".repeat(900) })]);
    run.to_gate();
    let at_gate = told(&run);
    assert_eq!((at_gate["needs"].as_str(), at_gate["pipeline"]["state"].as_str(), at_gate["pipeline"]["reasonKind"].as_str()), (Some("person"), Some("readyToMerge"), Some("cloudWorkspace")));
    assert_eq!(at_gate["pipeline"]["reviewCommit"], C1);
    assert_eq!(at_gate["pr"], json!({ "number": 7, "url": "https://github.com/acme/widgets/pull/7", "headSha": C1, "headBranch": "raccoon/433-open-a-pull-request" }));
    assert_eq!(at_gate["pipeline"]["note"].as_str().unwrap().encode_utf16().count(), 300);
    // While a step is under way nothing is said to be waiting.
    assert_eq!(Status::of(&run.pipeline(), true).unwrap().needs, Needs::Nothing);
    drop(run);
    assert!(Status::of(&Run::start_in(cloud_host(&github_issue()), false).pipeline(), false).is_none(), "no ticket, no report");
}

#[test]
fn a_note_is_cut_to_what_the_server_counts() {
    assert_eq!(short_text("  one\n two\t"), "one two");
    // L26: the server refuses a whole report for one control character.
    assert_eq!(short_text("\u{1b}[31mFAIL\u{1b}[0m src/a.ts\u{8}\0 \u{7f}1 of 2\u{9b}"), "FAIL src/a.ts 1 of 2");
    assert_eq!(short_text(&"a".repeat(300)).len(), 300);
    // Characters outside the basic plane count twice, as in JavaScript.
    let cut = short_text(&"🦀".repeat(200));
    assert!(cut.encode_utf16().count() <= 300 && cut.ends_with('…'), "{}", cut.encode_utf16().count());
}

// ---- its agents start with nobody in front of them ---------------------------

#[test]
fn a_ticket_is_worked_on_by_its_own_tabs_and_not_by_one_a_person_opens_beside_them() {
    use crate::issue_pipeline::store::works_on_a_ticket;
    let run = ticket(verified(), 3);
    assert!(works_on_a_ticket("author", "t1"));
    let reviewer = run.to_review().reviewer.unwrap();
    assert!(works_on_a_ticket(&reviewer.session_id, &reviewer.tab_id));
    assert!(!works_on_a_ticket("author", "opened-by-hand") && !works_on_a_ticket("another", "t1"));
    drop(run);
    // Autopilot a person turned on is no ticket's run: they are there to answer.
    let _run = Run::start(&github_issue(), false);
    assert!(!works_on_a_ticket("author", "t1"));
}

#[test]
fn a_tickets_reviewer_is_told_to_read_the_instructions_its_session_does_not_load() {
    const NOT_LOADED: &str = "does not load the repository's own instructions by itself";
    let run = ticket(verified(), 3);
    let reviewer = run.to_review().reviewer.unwrap();
    let asked = run.host.prompts_to(&reviewer.session_id);
    assert!(asked[0].contains(NOT_LOADED) && asked[0].contains("It does not decide what you report"), "{}", asked[0]);
    // The other agents load theirs, whatever Claude Code does with a ticket's.
    use crate::issue_pipeline::prompts;
    assert!(!prompts::ticket_reviewer_note("codex").contains(NOT_LOADED) && !prompts::ticket_brief("codex").contains(NOT_LOADED));
}
