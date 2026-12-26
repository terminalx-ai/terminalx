//! Findings too small to hold a merge: fixed once before it, or written into
//! an issue, and never a reason for the merge not to happen.

use super::super::prompts::FOLLOW_UP_MARKER;
use super::*;

const TWO: &str = r#"[{"severity": "low", "title": "Name could be clearer", "file": "src/lib/format.ts", "line": 3}, {"severity": "nit", "title": "Comma"}, {"severity": "low", "title": "Quoted times are refused", "detail": "fixes #12 as well"}]"#;
const SECURITY: &str = r#"[{"severity": "low", "title": "Token lifetime is long", "security": true}, {"severity": "low", "title": "Name could be clearer"}]"#;

/// Work done and reviewed at C1 with `findings`, none of which holds the merge.
fn passed_with(run: &Run, findings: &str) -> Pipeline {
    run.to_review();
    run.reviewer(&reviewed(C1, "merge", findings))
}

fn choose(run: &Run, choice: &str) {
    run.host.world().settings.small_findings = Some(choice.into());
}

fn issues(run: &Run) -> Vec<(Option<String>, String, String)> {
    run.host.world().issues.clone()
}

#[test]
fn small_findings_go_to_the_author_once_and_the_fix_is_reviewed_before_the_merge() {
    let run = Run::start(&github_issue(), true);
    let mending = passed_with(&run, TWO);
    assert_eq!((mending.stage, mending.state, mending.mended_round), (Stage::Address, State::Working, 1));
    assert_eq!(mending.note.as_deref(), Some("Review 1 passed. The author session looks at 2 small findings before the merge."));
    assert!(run.merges().is_empty());
    let prompt = run.host.prompts_to("author").pop().unwrap();
    assert!(prompt.contains("passed commit 1111111111") && prompt.contains("Name could be clearer") && prompt.contains("Quoted times are refused"), "{prompt}");
    assert!(!prompt.contains("Comma"), "a nit is taste: {prompt}");

    run.host.commit(C2);
    let again = run.author(&done("Clearer name."));
    assert_eq!((again.stage, again.round, again.review_commit.as_deref()), (Stage::Review, 2, Some(C2)));
    // What it still finds is not sent a second time.
    let merged = run.reviewer(&reviewed(C2, "merge", LOW));
    assert_eq!(merged.state, State::Merged, "{:?}", merged.note);
    assert_eq!(run.merges(), [("merge".to_string(), C2.to_string())]);
    assert_eq!(run.host.prompts_to("author").len(), 1);
    // It is written down instead.
    let [(beside, title, body)] = &issues(&run)[..] else { panic!("one issue") };
    assert_eq!((beside.as_deref(), title.as_str()), (Some("#433"), "Follow-up to #7: Name could be clearer"));
    assert!(body.contains("https://github.com/acme/widgets/pull/7") && body.contains(FOLLOW_UP_MARKER), "{body}");
    let follow_up = merged.follow_up.unwrap();
    assert_eq!((follow_up.identifier.as_str(), follow_up.findings), ("#501", 1));
    let event = merged.events.last().unwrap();
    assert_eq!((event.kind.as_str(), event.message.as_str(), event.url.as_deref()), ("followUp", "1 small finding stayed open: opened #501.", Some("https://github.com/acme/widgets/issues/501")));
}

#[test]
fn an_author_that_changes_nothing_does_not_keep_the_reviewed_commit_from_its_merge() {
    // It ran nothing, having changed nothing, and says so.
    let not_run = "```terminalx-status\n{\"status\": \"done\", \"checks\": \"not_run\", \"summary\": \"Both are wrong.\"}\n```".to_string();
    for reply in [done("The finding is wrong."), not_run, "I looked at it.".to_string()] {
        let run = Run::start(&github_issue(), true);
        passed_with(&run, TWO);
        let merged = run.author(&reply);
        assert_eq!(merged.state, State::Merged, "{reply}: {:?}", merged.note);
        assert!(merged.failed_local_checks.is_empty(), "{reply}");
        assert_eq!(run.merges(), [("merge".to_string(), C1.to_string())], "{reply}");
        assert_eq!((merged.round, run.host.world().reviewers), (1, 1), "no second review of the same commit");
        assert_eq!(issues(&run).len(), 1);
        assert_eq!(issues(&run)[0].1, "Follow-up to #7: 2 small findings from its review");
        assert!(!issues(&run)[0].2.contains("fixes #12"), "it closes nothing: {}", issues(&run)[0].2);
    }
}

#[test]
fn an_author_that_says_something_is_in_the_way_is_listened_to() {
    for checks in ["", ", \"checks\": \"not_run\""] {
        let run = Run::start(&github_issue(), true);
        passed_with(&run, LOW);
        let stopped = run.author(&format!("```terminalx-status\n{{\"status\": \"blocked\", \"reason\": \"It loses data on a full disk.\"{checks}}}\n```"));
        assert_eq!((stopped.state, stopped.reason), (State::NeedsYou, Some(StopReason::AuthorNotDone { detail: "It loses data on a full disk.".into() })));
        assert!(run.merges().is_empty() && stopped.failed_local_checks.is_empty());
        // It is a person's from here: their word, and the author's own "done" after it.
        run.poll();
        assert!(run.merges().is_empty());
        answered(&run.host, "author", "t1");
        assert_eq!(run.author(&done("Only on a disk nobody has.")).state, State::Merged);
    }
}

/// One that began from outside text does not get the app's commands, and is not told to use them.
#[test]
fn an_author_on_outside_text_is_asked_without_the_apps_commands() {
    for outside in [false, true] {
        let run = Run::start(&github_issue(), true);
        if outside { crate::outside_work::mark(&mut run.host.world().sessions.get_mut("author").unwrap().tabs[0], &crate::outside_work::Source::event("github")); }
        passed_with(&run, LOW);
        let prompt = run.host.prompts_to("author").pop().unwrap();
        assert!(prompt.contains("Name could be clearer"), "{prompt}");
        assert_eq!(prompt == super::super::prompts::for_ticket(&prompt), outside, "{prompt}");
    }
}

/// A person writes to the author, and the message is in its chat.
fn a_person_writes(run: &Run) {
    answered(&run.host, "author", "t1");
}

#[test]
fn a_persons_word_to_the_author_is_not_passed_over() {
    let quiet = "I will wait then.";
    let person = |p: &Pipeline| matches!(&p.reason, Some(StopReason::AuthorNotDone { detail }) if detail.starts_with("Somebody wrote to it"));

    // "Wait, do not merge this yet", in the middle of the turn.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    a_person_writes(&run);
    let stopped = run.author(quiet);
    assert!(stopped.state == State::NeedsYou && person(&stopped), "{:?}", stopped.reason);
    run.poll();
    assert!(run.merges().is_empty());
    drop(run);

    // It has not reached the chat when the turn ends: the turn it starts decides.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    run.host.world().holding.insert(key(&author_tab()));
    for reply in [quiet.to_string(), done("Left as it is.")] {
        assert_eq!(run.author(&reply).state, State::Working);
    }
    assert!(run.merges().is_empty());
    run.host.world().holding.clear();
    run.host.world().ci.turn_for = None;
    a_person_writes(&run);
    assert_eq!(run.author(quiet).state, State::NeedsYou);
    assert!(run.merges().is_empty());
    drop(run);

    // Only sent so far, and nowhere to be seen when the turn ends.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    engine::person_sent(&run.host, "author", "t1");
    assert_eq!(run.author(quiet).state, State::NeedsYou);
    assert!(run.merges().is_empty());
    drop(run);

    // A restart in between does not forget it.
    for closed in [true, false] {
        let run = Run::start(&github_issue(), true);
        passed_with(&run, LOW);
        a_person_writes(&run);
        if closed { recover(&run.host) } else { resume(&run.host, &[("author".into(), "t1".into())]) }
        assert_eq!(run.pipeline().state, State::NeedsYou);
        run.poll();
        assert!(run.merges().is_empty());
    }

    // Its agent stopped for good, which ends the turn without a word: not once
    // it was quiet for long, not after a restart.
    for restart in [false, true] {
        let run = Run::start(&github_issue(), true);
        passed_with(&run, LOW);
        run.host.agent(&author_tab(), true);
        engine::person_sent(&run.host, "author", "t1");
        run.host.agent(&author_tab(), false);
        if restart { recover(&run.host); }
        run.look_after(20);
        assert_eq!(run.look_after(2).state, State::NeedsYou);
        assert!(run.merges().is_empty());
    }

    // Allow pressed, or a question answered, comes the same way: its own "done" still counts.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    a_person_writes(&run);
    assert_eq!(run.author(&done("Left as it is.")).state, State::Merged);
}

#[test]
fn a_turn_from_before_the_findings_does_not_answer_them() {
    // Somebody chats with the author while the review passes: that turn ends first.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    let ours = run.host.world().ci.turn_for.take();
    for reply in ["It prints the time.".to_string(), done("Pads the minutes.")] {
        let waiting = run.author(&reply);
        assert_eq!((waiting.stage, waiting.state), (Stage::Address, State::Working), "{reply}");
    }
    assert!(run.merges().is_empty());
    run.host.world().ci.turn_for = ours;
    assert_eq!(run.author(&done("Left as it is.")).state, State::Merged);
}

#[test]
fn an_author_that_goes_quiet_is_waited_for_a_while() {
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    run.host.agent(&author_tab(), true);
    assert_eq!(run.look_after(30).state, State::Working, "still at it");
    run.host.agent(&author_tab(), false);
    assert_eq!(run.look_after(1).state, State::Working, "what it said may be on its way");
    assert_eq!(run.look_after(2).state, State::Merged);
    drop(run);

    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    assert_eq!(run.look_after(10).state, State::Working);
    // It committed, and nobody heard it say so.
    run.host.commit(C2);
    run.look_after(10);
    assert_eq!(run.look_after(2).review_commit.as_deref(), Some(C2));
    drop(run);

    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    a_person_writes(&run);
    run.look_after(20);
    assert_eq!(run.look_after(2).state, State::NeedsYou);
    assert!(run.merges().is_empty());
}

/// The end of a turn is told beside the looks, and a look may come first.
#[test]
fn an_author_seen_idle_just_now_may_have_said_something() {
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    run.host.agent(&author_tab(), true);
    assert_eq!(run.look_after(20).state, State::Working);
    run.host.agent(&author_tab(), false);
    assert_eq!(run.look_after(0).state, State::Working);
    let stopped = run.author("```terminalx-status\n{\"status\": \"blocked\", \"reason\": \"It loses data.\"}\n```");
    assert_eq!((stopped.state, stopped.reason), (State::NeedsYou, Some(StopReason::AuthorNotDone { detail: "It loses data.".into() })));
    assert!(run.merges().is_empty());
}

#[test]
fn how_long_an_author_was_idle_after_an_earlier_answer_does_not_count_for_its_small_findings() {
    let run = Run::start(&github_issue(), true);
    { let mut p = run.pipeline(); p.max_rounds = 5; p.resolve_conflicts = true; store::commit(&mut p).unwrap(); }
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    run.author("```terminalx-status\n{\"status\": \"blocked\", \"reason\": \"Which hours?\"}\n```");
    // A person answers, and a look sees the author idle before its report is there.
    assert_eq!(run.answer().state, State::Working);
    run.host.agent(&author_tab(), false);
    assert_eq!(run.look_after(0).state, State::Working);
    run.host.commit(C2);
    run.author(&done("Counted from one."));
    let mending = run.reviewer(&reviewed(C2, "merge", LOW));
    assert_eq!((mending.stage, mending.mended_round), (Stage::Address, 2), "{:?}", mending.note);
    assert_eq!(run.look_after(20).state, State::Working);
    assert_eq!(run.look_after(2).state, State::Merged);
}

#[test]
fn checks_that_pass_now_clear_what_was_said_before() {
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    run.author("```terminalx-status\n{\"status\": \"done\", \"checks\": \"failed\"}\n```");
    a_person_writes(&run);
    let merged = run.author(&done("A stray process was in the way."));
    assert_eq!(merged.state, State::Merged, "{:?}", merged.note);
}

#[test]
fn an_ordinary_chat_opens_an_issue_only_where_the_project_asked_for_them() {
    for (choice, opened) in [(None, 0), (Some("ticket"), 1)] {
        let run = Run::start(&github_issue(), true);
        run.host.world().settings.small_findings = choice.map(str::to_owned);
        { let mut p = run.pipeline(); p.issue = None; p.max_rounds = 1; store::commit(&mut p).unwrap(); }
        assert_eq!(passed_with(&run, LOW).state, State::Merged);
        assert_eq!(issues(&run).len(), opened);
    }
}

#[test]
fn an_author_that_breaks_off_does_not_either_but_a_person_who_stops_it_does() {
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    turn_failed(&run.host, "author", "t1", "The usage limit was reached.");
    let merged = run.pipeline();
    assert_eq!(merged.state, State::Merged, "{:?}", merged.note);
    assert!(merged.events.iter().any(|event| event.message == "The author session stopped over the small findings: The usage limit was reached. The reviewed commit goes on to the merge."));
    drop(run);

    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    turn_failed(&run.host, "author", "t1", engine::turn_failure(true));
    let stopped = run.pipeline();
    assert_eq!((stopped.stage, stopped.state), (Stage::Address, State::NeedsYou));
    assert!(run.merges().is_empty());
    drop(run);

    // Nor does a word the author says to that person afterwards; its own "done" does.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    turn_failed(&run.host, "author", "t1", engine::turn_failure(true));
    run.author("It is about the name.");
    assert!(run.merges().is_empty());
    assert_eq!(run.author(&done("Left as it is.")).state, State::Merged);
    drop(run);

    // Half a fix in the checkout is somebody's work, and not what was reviewed.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    run.host.world().workspace.dirty = vec!["src/lib/format.ts".into()];
    turn_failed(&run.host, "author", "t1", "The usage limit was reached.");
    assert_eq!(run.pipeline().state, State::NeedsYou);
    assert!(run.merges().is_empty());
}

#[test]
fn an_author_that_says_the_checks_fail_is_believed() {
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    let stopped = run.author("```terminalx-status\n{\"status\": \"done\", \"checks\": \"failed\"}\n```");
    assert_eq!((stopped.state, stopped.reason), (State::NeedsYou, Some(StopReason::LocalChecksFailed)));
    assert!(run.merges().is_empty());
}

#[test]
fn a_message_that_does_not_reach_the_author_is_not_waited_for() {
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    let hold = |run: &Run| {
        run.host.world().holding.insert(key(&author_tab()));
        engine::message_held(&run.host, "author", "t1", "Its terminal asks \"Trust this repository?\"");
        run.pipeline()
    };
    // Held before it began a turn.
    run.host.world().ci.turn_for = None;
    let waiting = hold(&run);
    assert_eq!((waiting.stage, waiting.state), (Stage::Merge, State::Waiting), "GitHub is asked by the next look, not here");
    assert!(waiting.events.iter().any(|event| event.message.starts_with("The small findings did not reach the author. Its terminal asks")));
    assert_eq!(run.poll().state, State::Merged);
    drop(run);

    // Ours began its turn, so this one is somebody else's.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    assert_eq!(hold(&run).state, State::NeedsYou);
    run.poll();
    assert!(run.merges().is_empty());
}

#[test]
fn a_restart_goes_on_to_the_merge_and_so_does_a_person_who_resumes() {
    for closed in [true, false] {
        let run = Run::start(&github_issue(), true);
        passed_with(&run, LOW);
        if closed { recover(&run.host) } else { resume(&run.host, &[("author".into(), "t1".into())]) }
        let waiting = run.pipeline();
        assert_eq!((waiting.stage, waiting.state), (Stage::Merge, State::Waiting), "{:?}", waiting.note);
        assert_eq!(run.poll().state, State::Merged);
        assert_eq!(run.merges(), [("merge".to_string(), C1.to_string())]);
    }

    // The author said it was done while the run was stopped, so nobody heard it.
    for (head, stage, state) in [(C1, Stage::Merge, State::Merged), (C2, Stage::Review, State::Working)] {
        let run = Run::start(&github_issue(), true);
        passed_with(&run, LOW);
        act(&run.host, &run.id, Action::Stop).unwrap();
        run.host.commit(head);
        run.author(&done("Clearer name."));
        assert!(run.merges().is_empty());
        let resumed = act(&run.host, &run.id, Action::Resume).unwrap();
        assert_eq!((resumed.stage, resumed.state), (stage, state), "{:?}", resumed.note);
    }

    // One still at work is waited for.
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    act(&run.host, &run.id, Action::Stop).unwrap();
    run.host.agent(&author_tab(), true);
    let resumed = act(&run.host, &run.id, Action::Resume).unwrap();
    assert_eq!((resumed.stage, resumed.state), (Stage::Address, State::Working));
}

#[test]
fn findings_that_cannot_be_sent_are_not_waited_for() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().send_error = Some("the agent is gone".into());
    let merged = run.reviewer(&reviewed(C1, "merge", LOW));
    assert_eq!(merged.state, State::Merged, "{:?}", merged.note);
    assert!(merged.events.iter().any(|event| event.message.starts_with("The small findings could not be sent to the author (the agent is gone).")));
}

#[test]
fn a_fix_that_makes_it_worse_is_a_review_like_any_other() {
    let run = Run::start(&github_issue(), true);
    passed_with(&run, LOW);
    run.host.commit(C2);
    run.author(&done("Clearer name."));
    let sent_back = run.reviewer(&reviewed(C2, "changes", HIGH));
    assert_eq!((sent_back.stage, sent_back.state), (Stage::Address, State::Working));
    assert!(run.host.prompts_to("author").pop().unwrap().contains("asks for changes"));
    // This is no small matter any more: doing nothing about it stops.
    assert_eq!(run.author(&done("It is fine.")).reason, Some(StopReason::NoChangesMade));
    assert!(run.merges().is_empty());
}

#[test]
fn the_last_reviews_a_pull_request_gets_are_not_spent_on_small_findings() {
    // With two, the fix would take the second, and anything new in it the merge.
    for rounds in [1, 2] {
        let run = Run::start(&github_issue(), true);
        { let mut p = run.pipeline(); p.max_rounds = rounds; store::commit(&mut p).unwrap(); }
        let merged = passed_with(&run, LOW);
        assert_eq!(merged.state, State::Merged);
        assert!(run.host.prompts_to("author").is_empty());
        assert_eq!(issues(&run).len(), 1);
    }
}

#[test]
fn a_project_can_have_them_written_down_at_once_or_left_alone() {
    let run = Run::start(&github_issue(), true);
    choose(&run, "ticket");
    assert_eq!(passed_with(&run, TWO).state, State::Merged);
    assert!(run.host.prompts_to("author").is_empty());
    assert_eq!(issues(&run).len(), 1);
    drop(run);

    let run = Run::start(&github_issue(), true);
    choose(&run, "leave");
    let merged = passed_with(&run, TWO);
    assert_eq!((merged.state, merged.follow_up.is_none()), (State::Merged, true));
    assert!(issues(&run).is_empty());
    drop(run);

    // Nits alone are no work for anybody.
    let run = Run::start(&github_issue(), true);
    assert_eq!(passed_with(&run, r#"[{"severity": "nit", "title": "Comma"}]"#).state, State::Merged);
    assert!(issues(&run).is_empty() && run.host.prompts_to("author").is_empty());
}

#[test]
fn a_follow_up_opens_no_follow_up_of_its_own() {
    let run = Run::start(&github_issue(), true);
    choose(&run, "ticket");
    run.host.world().issue_body = Some(format!("Name could be clearer. {FOLLOW_UP_MARKER}"));
    let merged = passed_with(&run, LOW);
    assert_eq!(merged.state, State::Merged);
    assert!(issues(&run).is_empty());
    assert_eq!(merged.events.last().unwrap().message, "1 small finding stayed open. This run came from a follow-up issue itself, so it opens no other.");
}

#[test]
fn an_issue_that_cannot_be_opened_leaves_the_merge_as_it_is() {
    let run = Run::start(&github_issue(), true);
    choose(&run, "ticket");
    run.host.world().issue_error = Some("Issues are switched off for this repository.".into());
    let merged = passed_with(&run, LOW);
    assert_eq!((merged.state, merged.reason.clone()), (State::Merged, None));
    assert_eq!(merged.events.last().unwrap().message, "1 small finding stayed open, and no issue could be opened for it: Issues are switched off for this repository.");
}

#[test]
fn a_security_finding_is_not_written_into_another_issue() {
    let run = Run::start(&github_issue(), true);
    choose(&run, "ticket");
    let ready = run.to_review();
    assert_eq!(ready.stage, Stage::Review);
    let ready = run.reviewer(&reviewed_with(C1, "merge", SECURITY, "flagged"));
    assert_eq!(ready.state, State::ReadyToMerge, "a person's to merge");
    act(&run.host, &run.id, Action::Merge).unwrap();
    assert_eq!(run.pipeline().state, State::Merged);
    let [(_, _, body)] = &issues(&run)[..] else { panic!("one issue") };
    assert!(body.contains("Name could be clearer") && !body.contains("Token lifetime"), "{body}");
}

#[test]
fn one_merged_on_github_opens_nothing() {
    let run = Run::start(&github_issue(), false);
    choose(&run, "ticket");
    assert_eq!(passed_with(&run, LOW).state, State::ReadyToMerge);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    assert_eq!(run.poll().state, State::Merged);
    assert!(issues(&run).is_empty());
}
