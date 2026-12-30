//! What a run says it waits for: a message held at a terminal prompt, a
//! person's answer and not an agent's, a branch someone else moved, and
//! checks GitHub cannot say are all of them.

use super::super::engine::{author_started, message_held};
use super::super::gate::{MORE_CHECKS, MORE_CHECKS_NOTE};
use super::*;

const TRUST: &str = "Its terminal asks \"Trust this repository?\"";
const HELD: &str = "Its terminal asks \"Trust this repository?\", so the message for it was held, not sent. Answer or clear that in the terminal, then press Send now on the held message.";

fn held(run: &Run, who: &SessionRef) -> Pipeline {
    run.host.agent(who, false);
    run.host.world().holding.insert(key(who));
    message_held(&run.host, &who.session_id, &who.tab_id, TRUST);
    run.pipeline()
}

/// A person presses Send now: the message leaves the queue and starts a turn.
fn sent(run: &Run, who: &SessionRef) -> Pipeline {
    run.host.world().holding.clear();
    run.host.agent(who, true);
    answered(&run.host, &who.session_id, &who.tab_id);
    run.pipeline()
}

#[test]
fn an_author_whose_message_is_held_needs_a_person_and_works_again_once_it_is_sent() {
    let run = Run::start(&github_issue(), false);
    let stopped = held(&run, &author_tab());
    assert_eq!((stopped.stage, stopped.state), (Stage::Work, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::SessionStopped { role: "author".into(), detail: HELD.into() }));
    assert_eq!(stopped.note, Some(format!("The author session stopped before it finished. {HELD}")));
    // Still so for whoever comes to look, and said once.
    let events = run.kinds().len();
    assert_eq!(run.poll().reason, stopped.reason);
    message_held(&run.host, "author", "t1", TRUST);
    assert_eq!(run.kinds().len(), events);

    let working = sent(&run, &author_tab());
    assert_eq!((working.stage, working.state, working.reason.clone()), (Stage::Work, State::Working, None));
    assert_eq!(run.answered_turn(&done("Pads the minutes.")).stage, Stage::Review);
}

#[test]
fn a_reviewer_whose_message_is_held_needs_a_person_and_its_verdict_counts_once_it_is_sent() {
    let run = Run::start(&github_issue(), false);
    let reviewer = run.to_review().reviewer.unwrap();
    let stopped = held(&run, &reviewer);
    assert_eq!((stopped.stage, stopped.state), (Stage::Review, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::SessionStopped { role: "reviewer".into(), detail: HELD.into() }));

    let working = sent(&run, &reviewer);
    assert_eq!((working.stage, working.state, working.reason.clone()), (Stage::Review, State::Working, None));
    assert_eq!(working.events.last().unwrap().message, "The message held for the reviewer was sent.");
    assert_eq!(working.note.as_deref(), Some("The reviewer has its message; waiting for its verdict."));
    run.host.agent(&reviewer, false);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::ReadyToMerge);
    drop(run);

    // A reviewer that stopped for another reason is not put back to work by a message.
    let run = Run::start(&github_issue(), false);
    let reviewer = run.to_review().reviewer.unwrap();
    run.host.agent(&reviewer, false);
    turn_failed(&run.host, &reviewer.session_id, &reviewer.tab_id, "Its turn was interrupted.");
    assert_eq!(sent(&run, &reviewer).state, State::NeedsYou);
}

/// Its turn never began, so nothing but this would ever end the wait.
#[test]
fn a_conflict_resolver_whose_message_is_held_needs_a_person_and_goes_on_once_it_is_sent() {
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    let stopped = held(&run, &resolver_tab());
    assert_eq!((stopped.stage, stopped.state), (Stage::Resolve, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::SessionStopped { role: "conflict resolver".into(), detail: HELD.into() }));
    // The checkout is still its own, whoever comes to look meanwhile.
    assert_eq!(run.poll().reason, stopped.reason);
    assert!(run.pipeline().resolution.is_some() && run.host.aborts().is_empty());

    let working = sent(&run, &resolver_tab());
    assert_eq!((working.stage, working.state, working.reason.clone()), (Stage::Resolve, State::Working, None));
    assert_eq!(working.events.last().unwrap().message, "The message held for the conflict resolver was sent.");
    run.host.agent(&resolver_tab(), false);
    run.merge_committed();
    turn_completed(&run.host, "resolver", "t1", Some(&done("Merged the base.")));
    assert_eq!(run.pipeline().stage, Stage::Review, "{:?}", run.pipeline().note);
}

/// The message with the failed check is the one held. Sent at last, it is
/// still the answer to that check, so its fix is pushed.
#[test]
fn a_held_ci_failure_is_still_the_answer_its_fix_is_pushed_for() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    let stopped = held(&run, &author_tab());
    assert_eq!((stopped.stage, stopped.state, stopped.reason.clone()), (Stage::Merge, State::NeedsYou, Some(test_failed())));
    assert!(stopped.note.as_deref().unwrap().ends_with(HELD), "{:?}", stopped.note);
    nothing_pushed(&run);

    assert_eq!(sent(&run, &author_tab()).answered, Some(test_failed()));
    run.host.commit(C2);
    assert_eq!(run.answered_turn(&done("Fixed the test.")).stage, Stage::Review);
    assert_eq!(run.host.world().pushes, [C1, C2]);
}

#[test]
fn a_message_that_was_sent_meanwhile_or_that_nothing_waits_for_stops_nothing() {
    let run = Run::start(&github_issue(), false);
    // Out of the queue before this was heard.
    message_held(&run.host, "author", "t1", TRUST);
    assert_eq!(run.pipeline().state, State::Working);
    // The author's own tab holds a person's note while the reviewer reads.
    run.to_review();
    assert_eq!(held(&run, &author_tab()).state, State::Working);
}

/// The end of a turn finds the tab busy again, with a message nobody knows to be a person's.
#[test]
fn a_message_not_known_to_be_a_persons_is_no_answer_and_its_turn_pushes_no_ci_fix() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.world().by_agent.insert(key(&author_tab()));
    run.host.agent(&author_tab(), true);
    let after = run.author(&not_done("Which fixture is right?"));
    assert_eq!((after.state, after.reason, after.answered), (State::NeedsYou, Some(test_failed()), None));
    assert_eq!(run.kinds().iter().filter(|kind| *kind == "answered").count(), 1, "only the person's");
    run.host.commit(C2);
    run.answered_turn(&done("Fixed the test."));
    nothing_pushed(&run);

    // A person's message after it counts as ever.
    run.host.world().by_agent.clear();
    assert_eq!(run.answer().answered, Some(test_failed()));
    run.answered_turn(&done("Fixed the test."));
    assert_eq!(run.host.world().pushes, [C1, C2]);
}

/// Before the merge stage, another turn starting on the author (such as a
/// message from another session's agent) puts an uncommitted-changes or
/// not-done stop back to Working while it runs, and restores the stop if the
/// turn ends without settling it.
#[test]
fn an_agents_turn_on_a_pre_merge_stop_shows_working_and_restores_the_stop_if_unsettled() {
    let run = Run::start(&github_issue(), true);
    run.host.world().workspace.dirty = vec!["factory-test-prompt.md".into()];
    let dirty = run.author(&done("Done."));
    assert_eq!((dirty.stage, dirty.state), (Stage::PullRequest, State::NeedsYou));
    assert_eq!(dirty.reason, Some(StopReason::UncommittedChanges { files: vec!["factory-test-prompt.md".into()] }));

    // Another agent wakes the author while the workspace still has uncommitted changes.
    run.host.world().by_agent.insert(key(&author_tab()));
    run.host.agent(&author_tab(), true);
    author_started(&run.host, "author", "t1");
    let working = run.pipeline();
    assert_eq!((working.stage, working.state, working.reason.clone()), (Stage::PullRequest, State::Working, None));
    assert_eq!(working.answered, Some(StopReason::UncommittedChanges { files: vec!["factory-test-prompt.md".into()] }));
    assert_eq!(working.events.last().unwrap().kind, "working");
    assert_eq!(run.kinds().iter().filter(|kind| *kind == "answered").count(), 0);

    // If that turn finishes without settling the uncommitted changes, the stop comes right back.
    let again = run.answered_turn("Checking that find now.");
    assert_eq!((again.stage, again.state), (Stage::PullRequest, State::NeedsYou));
    assert_eq!(again.reason, Some(StopReason::UncommittedChanges { files: vec!["factory-test-prompt.md".into()] }));

    // When a later turn clears the file and reports done, the pull request opens.
    run.host.agent(&author_tab(), true);
    author_started(&run.host, "author", "t1");
    assert_eq!(run.pipeline().state, State::Working);
    run.host.world().workspace.dirty.clear();
    assert_eq!(run.answered_turn(&done("Committed the file.")).stage, Stage::Review);
    drop(run);

    // At the merge stage, author_started on a failed check still never clears NeedsYou or pushes,
    // even if asked_by_person() would return true (stale or raced asker state).
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.agent(&author_tab(), false);
    assert_eq!(run.author(&not_done("Still failing.")).state, State::NeedsYou);
    run.host.agent(&author_tab(), true);
    author_started(&run.host, "author", "t1");
    assert_eq!((run.pipeline().state, run.pipeline().answered), (State::NeedsYou, None));
    run.host.commit(C2);
    run.answered_turn(&done("Fixed the test."));
    nothing_pushed(&run);
    drop(run);

    // Even before the merge stage, author_started never records a person "answered" event
    // when asked_by_person() happens to be true.
    let run = Run::start(&github_issue(), true);
    run.host.world().workspace.dirty = vec!["notes.txt".into()];
    assert_eq!(run.author(&done("Done.")).state, State::NeedsYou);
    run.host.agent(&author_tab(), true);
    author_started(&run.host, "author", "t1");
    let working = run.pipeline();
    assert_eq!((working.state, working.events.last().unwrap().kind.as_str()), (State::Working, "working"));
    assert_eq!(run.kinds().iter().filter(|kind| *kind == "answered").count(), 0);
}

#[test]
fn a_branch_moved_by_someone_else_names_the_fix_that_was_not_pushed() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C3.into();
    let note = format!("The branch moved to {} after the review of {}. The new commit has not been reviewed. The author's fix {} is only in this session's checkout and was not pushed.", &C3[..10], &C1[..10], &C2[..10]);
    let moved = StopReason::HeadMoved { reviewed: C1.into(), head: C3.into() };
    let stopped = run.answered_turn(&done("Fixed."));
    assert_eq!((stopped.reason, stopped.note), (Some(moved.clone()), Some(note.clone())));
    nothing_pushed(&run);
    // And still when the issue is opened again, or the poller looks.
    assert_eq!(act(&run.host, &run.id, Action::Refresh).unwrap().note, Some(note.clone()));
    assert_eq!(run.poll().note, Some(note));

    // With nothing of the author's own, or its commit on GitHub under the new head, nothing is claimed.
    run.host.commit(C1);
    assert_eq!(run.poll().note, Some(moved.describe()));
    run.host.commit(C2);
    run.host.world().pushes.push(C2.into());
    assert_eq!(run.poll().note, Some(moved.describe()));
}

#[test]
fn passed_checks_github_cannot_call_complete_say_at_once_what_a_person_can_do() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.validation = Some(Vec::new());
        pr.required_checks = None;
    }
    let waiting = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((waiting.stage, waiting.state, waiting.reason.clone()), (Stage::Merge, State::Waiting, None));
    assert_eq!(waiting.note.as_deref(), Some(MORE_CHECKS_NOTE));
    run.host.world().now += TimeDelta::minutes(60);
    let stalled = run.poll();
    assert_eq!((stalled.state, stalled.note.as_deref()), (State::NeedsYou, Some(MORE_CHECKS_NOTE)));
    assert_eq!(stalled.reason, Some(StopReason::ChecksStalled { names: vec![MORE_CHECKS.into()], minutes: 60 }));
    assert!(run.merges().is_empty(), "the gate is as strict as before");
}

/// The screens take these sentences apart to say first what a person has to
/// do. Both sides are held to the same file.
#[test]
fn the_notes_of_these_stops_are_the_ones_the_screens_read() {
    let cases: serde_json::Value = serde_json::from_str(include_str!("../../../packages/portable/src/pipelineStopNoteCases.json")).unwrap();
    let text = |value: &serde_json::Value| value.as_str().unwrap().to_string();
    for case in cases["checksFailed"].as_array().unwrap() {
        let names = case["names"].as_array().unwrap().iter().map(text).collect();
        assert_eq!(StopReason::ChecksFailed { names }.describe(), text(&case["lead"]));
    }
    for case in cases["held"].as_array().unwrap() {
        let why = text(&case["why"]);
        let run = Run::start(&github_issue(), false);
        run.host.world().holding.insert(key(&author_tab()));
        message_held(&run.host, "author", "t1", &why);
        assert_eq!(run.pipeline().note, Some(text(&case["note"])));
        drop(run);
        let run = fixing_ci(FakeHost::new(&github_issue()));
        run.host.world().holding.insert(key(&author_tab()));
        message_held(&run.host, "author", "t1", &why);
        assert_eq!(run.pipeline().note, Some(text(&case["checkNote"]).replace("commit: e2e.", "commit: test.")));
        drop(run);
    }
    let moved = &cases["moved"];
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(moved["fix"].as_str().unwrap());
    run.host.world().pr.as_mut().unwrap().head_sha = text(&moved["head"]);
    assert_eq!(run.answered_turn(&done("Fixed.")).note, Some(text(&moved["note"])));
}

#[test]
fn an_author_waiting_on_background_work_stays_working_until_its_followup_turn_reports() {
    let pending = |reason: &str| format!("Still waiting.\n\n```terminalx-status\n{{\"status\": \"pending\", \"checks\": \"running\", \"reason\": \"{reason}\"}}\n```");

    // Stage::Address: author pauses on active swarm workers / background tests with pending, then finishes.
    let run = Run::start(&github_issue(), false);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", r#"[{"severity":"medium","title":"Missing guard"}]"#));
    assert_eq!((run.pipeline().stage, run.pipeline().state), (Stage::Address, State::Working));

    run.host.left_running(&author_tab(), Some("active swarm workers"));
    let waiting = run.author(&pending("Codex approval fixes are still in work"));
    assert_eq!((waiting.stage, waiting.state, waiting.reason.clone()), (Stage::Address, State::Working, None));
    assert_eq!(waiting.note.as_deref(), Some("The author session is waiting on active swarm workers: Codex approval fixes are still in work."));
    assert!(waiting.failed_local_checks.is_empty(), "pending checks must not poison failed_local_checks");
    assert_eq!(run.host.prompts_to("author").len(), 1, "no reminder while background work is active");
    assert_eq!(waiting.events.last().unwrap().kind, "authorPending");

    // Ending another intermediate turn without a status block while background work continues also stays Working.
    let still_waiting = run.author("Lint finished; waiting for starter.");
    assert_eq!((still_waiting.stage, still_waiting.state, still_waiting.reason.clone()), (Stage::Address, State::Working, None));
    assert_eq!(still_waiting.note.as_deref(), Some("The author session is waiting on active swarm workers."));
    assert_eq!(run.host.prompts_to("author").len(), 1, "still no reminder");

    // Once background work finishes and the follow-up turn reports done, the fix is pushed and reviewed.
    run.host.left_running(&author_tab(), None);
    run.host.commit(C2);
    let reviewed_again = run.author(&done("Fixed all findings."));
    assert_eq!((reviewed_again.stage, reviewed_again.state), (Stage::Review, State::Working));
    assert_eq!(run.host.world().pushes, [C1, C2]);
    drop(run);

    // Stage::Work: explicit blocked still asks a person even if background work exists.
    let run = Run::start(&github_issue(), false);
    run.host.left_running(&author_tab(), Some("a background task it has not heard back from"));
    let blocked = run.author(&not_done("Which table holds the plans?"));
    assert_eq!((blocked.stage, blocked.state), (Stage::Work, State::NeedsYou));
    assert_eq!(blocked.reason, Some(StopReason::AuthorNotDone { detail: "Which table holds the plans?".into() }));
    drop(run);

    // Reporting pending when nothing is running reminds once, then asks a person on a second miss.
    let run = Run::start(&github_issue(), false);
    let reminded = run.author(&pending("Waiting for tests"));
    assert_eq!((reminded.stage, reminded.state), (Stage::Work, State::Working));
    assert_eq!(run.host.prompts_to("author").len(), 1);
    assert!(run.host.prompts_to("author")[0].contains("nothing you started appears to be running"));
    let stopped = run.author(&pending("Still waiting"));
    assert_eq!((stopped.stage, stopped.state), (Stage::Work, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::AuthorNotDone { detail: "Still waiting".into() }));
    drop(run);

    // Stage::PullRequest (answered): pausing on background work preserves answered and does not restore NeedsYou prematurely.
    let run = Run::start(&github_issue(), false);
    run.host.world().workspace.dirty = vec!["draft.rs".into()];
    assert_eq!(run.author(&done("Done.")).stage, Stage::PullRequest);
    assert_eq!(run.pipeline().state, State::NeedsYou);
    run.host.agent(&author_tab(), true);
    author_started(&run.host, "author", "t1");
    run.host.agent(&author_tab(), false);
    run.host.left_running(&author_tab(), Some("a background task it has not heard back from"));
    let still_pr = run.author(&pending("Running tests before committing"));
    assert_eq!((still_pr.stage, still_pr.state, still_pr.reason.clone()), (Stage::PullRequest, State::Working, None));
    assert!(still_pr.answered.is_some());
    run.host.left_running(&author_tab(), None);
    run.host.world().workspace.dirty.clear();
    assert_eq!(run.author(&done("Committed everything.")).stage, Stage::Review);
    drop(run);

    // Small findings mending: pausing on background work does not prematurely merge the PR,
    // and a follow-up blocked report holds the merge instead of auto-merging after QUIET_MINUTES.
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.small_findings = Some("mend".into());
    run.to_review();
    run.reviewer(&reviewed(C1, "merge", r#"[{"severity":"low","title":"Rename helper"}]"#));
    assert_eq!((run.pipeline().stage, run.pipeline().state), (Stage::Address, State::Working));
    run.host.left_running(&author_tab(), Some("a background task it has not heard back from"));
    let mending = run.author(&pending("Running tests on the small fix"));
    assert_eq!((mending.stage, mending.state), (Stage::Address, State::Working));
    assert!(run.merges().is_empty(), "must not merge while background work is still running");
    run.host.left_running(&author_tab(), None);
    let blocked_after_bg = run.author(&not_done("Found a data-loss edge case while checking"));
    assert_eq!((blocked_after_bg.stage, blocked_after_bg.state), (Stage::Address, State::NeedsYou));
    assert_eq!(blocked_after_bg.reason, Some(StopReason::AuthorNotDone { detail: "Found a data-loss edge case while checking".into() }));
    run.look_after(30);
    assert!(run.merges().is_empty(), "blocked small-findings follow-up must hold the merge");
    drop(run);

    // Small findings mending: Pending when background work already finished must remind (never auto-merge),
    // and Pending with explicit checks: failed must record failed_local_checks and stop without merging.
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.small_findings = Some("mend".into());
    run.to_review();
    run.reviewer(&reviewed(C1, "merge", r#"[{"severity":"low","title":"Rename helper"}]"#));
    let reminded_mend = run.author(&pending("Short task just finished"));
    assert_eq!((reminded_mend.stage, reminded_mend.state), (Stage::Address, State::Working));
    assert!(run.merges().is_empty(), "pending with no background work must not immediately merge");
    assert!(run.host.prompts_to("author").last().unwrap().contains("nothing you started appears to be running"));
    let stopped_mend = run.author(&pending("Still pending"));
    assert_eq!((stopped_mend.stage, stopped_mend.state), (Stage::Address, State::NeedsYou));
    assert!(run.merges().is_empty());
    drop(run);

    let run = Run::start(&github_issue(), true);
    run.host.world().settings.small_findings = Some("mend".into());
    run.to_review();
    run.reviewer(&reviewed(C1, "merge", r#"[{"severity":"low","title":"Rename helper"}]"#));
    let failed_pending = run.author("```terminalx-status\n{\"status\": \"pending\", \"checks\": \"failed\", \"reason\": \"Tests failed\"}\n```");
    assert_eq!((failed_pending.stage, failed_pending.state), (Stage::Address, State::NeedsYou));
    assert_eq!(failed_pending.reason, Some(StopReason::LocalChecksFailed));
    assert_eq!(failed_pending.failed_local_checks, [C1]);
    assert!(run.merges().is_empty(), "pending with checks: failed must never auto-merge");
    drop(run);

    // Small findings mending: if the pipeline is concurrently stopped mid-step, Pending must keep
    // State::Stopped (not fall through to NeedsYou).
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.small_findings = Some("mend".into());
    run.to_review();
    run.reviewer(&reviewed(C1, "merge", r#"[{"severity":"low","title":"Rename helper"}]"#));
    let id = run.id.clone();
    run.host.world().during_background_work = Some(Box::new(move || {
        store::set_switches(&id, |pipeline| pipeline.stopped = true).unwrap();
    }));
    let halted = run.author(&pending("Short task finished"));
    assert!(run.host.world().during_background_work.is_none(), "stop ran mid-step");
    assert_eq!((halted.stage, halted.state, halted.reason), (Stage::Address, State::Stopped, None));
    assert!(run.merges().is_empty());
    drop(run);

    // Stage::Merge security: person push authorization (`answered`) is strictly scoped to that single turn
    // and must NOT stay armed across an idle window with background work for a later non-person turn.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.left_running(&author_tab(), Some("a background task it has not heard back from"));
    let after_pending = run.answered_turn(&pending("Still checking CI logs"));
    assert_eq!((after_pending.stage, after_pending.state, after_pending.answered), (Stage::Merge, State::NeedsYou, None));
    assert_eq!(after_pending.reason, Some(test_failed()));
    run.host.left_running(&author_tab(), None);
    run.host.commit(C2);
    run.host.world().by_agent.insert(key(&author_tab()));
    run.author(&done("Non-person turn trying to push."));
    nothing_pushed(&run);
}

/// The author's turn ends `pending`, as its transcript has it too.
fn waits(run: &Run, reason: &str) -> Pipeline {
    let message = format!("```terminalx-status\n{{\"status\": \"pending\", \"reason\": \"{reason}\"}}\n```");
    let now = run.host.now();
    run.host.world().replies.insert("author".into(), (now, message.clone()));
    run.author(&message)
}

#[test]
fn an_author_whose_worker_went_without_a_word_is_asked_once_and_then_a_person_is() {
    let run = Run::start(&github_issue(), false);
    run.host.left_running(&author_tab(), Some("active swarm workers"));
    let waiting = waits(&run, "Two workers build it");
    let note = waiting.note.clone();
    for _ in 0..3 {
        let still = run.look_after(60);
        assert_eq!((still.state, still.note), (State::Working, note.clone()), "its worker is at work, however long");
    }
    assert!(run.host.prompts_to("author").is_empty());

    run.host.left_running(&author_tab(), None);
    run.look_after(1);
    assert!(run.host.prompts_to("author").is_empty(), "the turn the worker's end starts may only just begin");
    let asked = run.look_after(3);
    assert_eq!((asked.stage, asked.state, asked.events.last().unwrap().kind.as_str()), (Stage::Work, State::Working, "reminder"));
    assert!(run.host.prompts_to("author")[0].contains("nothing you started appears to be running"));
    run.look_after(30);
    assert_eq!(run.host.prompts_to("author").len(), 1, "once");

    // All it did was wait again, and again nothing woke it.
    run.host.left_running(&author_tab(), Some("active swarm workers"));
    waits(&run, "One worker is back at it");
    run.host.left_running(&author_tab(), None);
    run.look_after(1);
    let stopped = run.look_after(3);
    assert_eq!((stopped.stage, stopped.state), (Stage::Work, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::AuthorNotDone { detail: "One worker is back at it".into() }));
    assert_eq!(run.host.prompts_to("author").len(), 1);
}

#[test]
fn an_author_with_an_unread_message_of_its_team_is_not_asked_beside_it() {
    let run = Run::start(&github_issue(), false);
    run.host.world().team_writes.insert(key(&author_tab()));
    let waiting = waits(&run, "The last worker reports");
    assert_eq!((waiting.state, waiting.note.as_deref()), (State::Working, Some("The author session is waiting on its next turn: The last worker reports.")));
    run.look_after(1);
    run.look_after(10);
    assert!(run.host.prompts_to("author").is_empty(), "that message wakes it");
    // It never arrived.
    run.look_after(10);
    assert_eq!(run.host.prompts_to("author").len(), 1);
}

#[test]
fn a_waiting_author_that_somebody_stopped_is_not_started_again() {
    let pause = |run: &Run| {
        run.host.left_running(&author_tab(), Some("active swarm workers"));
        waits(run, "Two workers build it");
        run.host.left_running(&author_tab(), None);
    };
    let run = Run::start(&github_issue(), false);
    pause(&run);
    run.host.world().gone.insert(key(&author_tab()));
    run.look_after(1);
    let stopped = run.look_after(3);
    assert_eq!((stopped.state, stopped.reason), (State::NeedsYou, Some(StopReason::AuthorNotDone { detail: "Two workers build it".into() })));
    assert!(run.host.prompts_to("author").is_empty());
    drop(run);

    // One the app stopped for sitting idle, as after a long wait, is started by its next message; not in an archived chat.
    for (archived, asked) in [(false, 1), (true, 0)] {
        let run = Run::start(&github_issue(), false);
        pause(&run);
        {
            let mut world = run.host.world();
            world.gone.insert(key(&author_tab()));
            let session = world.sessions.get_mut("author").unwrap();
            session.archived = archived;
            session.tabs.iter_mut().find(|tab| tab.id == "t1").unwrap().parked = true;
        }
        run.look_after(1);
        run.look_after(3);
        assert_eq!(run.host.prompts_to("author").len(), asked, "archived: {archived}");
    }

    // Nor one whose run a person stopped.
    let run = Run::start(&github_issue(), false);
    pause(&run);
    store::set_switches(&run.id, |pipeline| pipeline.stopped = true).unwrap();
    run.look_after(1);
    run.look_after(30);
    assert!(run.host.prompts_to("author").is_empty());
}

#[test]
fn an_author_that_waited_over_small_findings_or_an_answer_is_looked_at_too() {
    // Asked, and not merged as if it had left the findings alone.
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.small_findings = Some("mend".into());
    run.to_review();
    run.reviewer(&reviewed(C1, "merge", LOW));
    run.host.left_running(&author_tab(), Some("a background task it has not heard back from"));
    waits(&run, "Running tests on the small fix");
    run.host.left_running(&author_tab(), None);
    run.look_after(20);
    let asked = run.look_after(3);
    assert_eq!((asked.stage, asked.state), (Stage::Address, State::Working));
    assert!(run.host.prompts_to("author").last().unwrap().contains("nothing you started appears to be running"));
    assert!(run.merges().is_empty());
    drop(run);

    // The stop a person answered comes back.
    let run = Run::start(&github_issue(), false);
    run.host.world().workspace.dirty = vec!["draft.rs".into()];
    let dirty = run.author(&done("Done."));
    run.host.agent(&author_tab(), true);
    author_started(&run.host, "author", "t1");
    run.host.agent(&author_tab(), false);
    run.host.left_running(&author_tab(), Some("a background task it has not heard back from"));
    assert_eq!(waits(&run, "Running tests before committing").state, State::Working);
    run.look_after(60);
    assert_eq!(run.pipeline().state, State::Working);
    run.host.left_running(&author_tab(), None);
    run.look_after(1);
    let again = run.look_after(3);
    assert_eq!((again.stage, again.state, again.reason), (Stage::PullRequest, State::NeedsYou, dirty.reason.clone()));

    // Also in a run that is looked at for other reasons too, and beside a message that never arrives.
    run.host.agent(&author_tab(), true);
    author_started(&run.host, "author", "t1");
    run.host.agent(&author_tab(), false);
    run.host.left_running(&author_tab(), Some("a background task it has not heard back from"));
    waits(&run, "Running tests before committing");
    run.host.left_running(&author_tab(), None);
    run.host.world().team_writes.insert(key(&author_tab()));
    store::set_switches(&run.id, |pipeline| pipeline.resolve_conflicts = true).unwrap();
    let waited: Vec<_> = (0..5).map(|_| run.look_after(4).state).collect();
    assert_eq!(waited, [State::Working, State::Working, State::Working, State::Working, State::NeedsYou]);
}
