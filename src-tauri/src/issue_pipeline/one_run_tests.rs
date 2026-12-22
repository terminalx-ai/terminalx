//! One unfinished run for each pull request.

use super::super::engine::{start_existing, Action};
use super::super::SwitchActor;
use super::*;

/// A second session on the same branch, with its run at Work.
fn second(run: &Run) -> String {
    let mut other = session("second", Some(&github_issue()));
    other.title = "Second try".into();
    run.host.world().sessions.insert("second".into(), other);
    start(&run.host, "second", "t1", Some(false), None).unwrap().id
}

fn says(error: impl std::fmt::Display) {
    names("Work", error);
}

/// The refusal names the session whose run has the pull request.
fn names(title: &str, error: impl std::fmt::Display) {
    let said = format!("{error:#}");
    assert!(said.contains(&format!("Pull request #7 is already in the Autopilot run of the session \"{title}\"")), "{said}");
}

#[test]
fn a_second_run_that_finds_the_pull_request_taken_stops_before_it_pushes() {
    let run = Run::start(&github_issue(), false);
    let first = run.to_review();
    let id = second(&run);
    let pushes = run.host.world().pushes.len();
    // Its own work is done, and again after it was told, and on a person's Try again.
    for _ in 0..2 { turn_completed(&run.host, "second", "t1", Some(&done("The same fix."))); }
    act(&run.host, &id, Action::Advance).unwrap();
    let held = store::get(&id).unwrap();
    assert_eq!((held.stage, held.state), (Stage::PullRequest, State::NeedsYou));
    assert!(held.pr.is_none() && super::super::needs_person(&held));
    let note = held.note.unwrap();
    assert!(note.contains("Nothing was pushed"), "{note}");
    says(note);
    assert_eq!(run.host.world().pushes.len(), pushes);
    assert_eq!(run.pipeline(), first, "the run that has it is not touched");
    // Stopped, the first one lets go.
    act(&run.host, &run.id, Action::Stop).unwrap();
    let taken = act(&run.host, &id, Action::Advance).unwrap();
    assert_eq!((taken.stage, taken.pr.unwrap().number), (Stage::Review, 7));
    // And cannot take it back.
    let before = run.pipeline();
    names("Second try", act(&run.host, &run.id, Action::Resume).unwrap_err());
    assert_eq!(run.pipeline(), before, "still stopped, and nothing else changed");
    act(&run.host, &id, Action::Stop).unwrap();
    assert!(!act(&run.host, &run.id, Action::Resume).unwrap().stopped);
}

#[test]
fn starting_on_a_pull_request_another_run_has_starts_nothing() {
    let run = Run::start(&github_issue(), false);
    run.to_review();
    run.host.world().sessions.insert("second".into(), session("second", Some(&github_issue())));
    for actor in [SwitchActor::Person, cli_actor()] {
        let error = start_existing(&run.host, "second", "t1", None, None, true, actor).unwrap_err();
        assert!(format!("{error:#}").contains("Nothing was started"));
        says(format!("{error:#}"));
    }
    assert_eq!(store::list().unwrap().len(), 1);
    assert!(run.host.world().associations.iter().all(|(session, _)| session != "second"));
    // A run still at Work is refused the same way, and stays at Work.
    let id = start(&run.host, "second", "t1", Some(false), None).unwrap().id;
    let before = store::get(&id).unwrap();
    says(format!("{:#}", start_existing(&run.host, "second", "t1", None, None, true, SwitchActor::Person).unwrap_err()));
    assert_eq!(store::get(&id).unwrap(), before);
}

#[test]
fn a_run_that_ended_or_lost_its_session_holds_no_pull_request() {
    for end in ["merged", "closed", "stopped", "deleted"] {
        let run = Run::start(&github_issue(), false);
        run.to_gate();
        match end {
            "stopped" => { act(&run.host, &run.id, Action::Stop).unwrap(); }
            "deleted" => { run.host.world().sessions.remove("author"); }
            state => {
                run.host.world().pr.as_mut().unwrap().state = state.to_ascii_uppercase();
                run.poll();
                // Reopened, or the same branch again.
                run.host.world().pr.as_mut().unwrap().state = "OPEN".into();
            }
        }
        run.host.world().sessions.insert("second".into(), session("second", Some(&github_issue())));
        let adopted = start_existing(&run.host, "second", "t1", None, None, true, SwitchActor::Person).unwrap_or_else(|error| panic!("{end}: {error:#}"));
        assert_eq!(adopted.pr.unwrap().number, 7, "{end}");
        if end == "closed" {
            // Open again on GitHub, but the other run has it now.
            assert_eq!(act(&run.host, &run.id, Action::Refresh).unwrap().reason, Some(StopReason::PullRequestClosed));
        }
    }
}

#[test]
fn runs_that_share_a_pull_request_already_are_left_as_they_are() {
    let run = Run::start(&github_issue(), false);
    let ready = run.to_gate();
    let mut twin = ready.clone();
    twin.id = "twin".into();
    twin.pr.as_mut().unwrap().url = "https://github.com/Acme/Widgets/pull/7".into();
    twin.author.session_id = "second".into();
    run.host.world().sessions.insert("second".into(), session("second", Some(&github_issue())));
    store::insert(&twin).unwrap();
    run.poll();
    for id in [run.id.as_str(), "twin"] {
        let after = act(&run.host, id, Action::Refresh).unwrap();
        assert_eq!((after.state, after.stopped), (State::ReadyToMerge, false), "{id}");
    }
    assert_eq!(store::list().unwrap().len(), 2);
    // Only going on after a stop is refused, however the address is written.
    act(&run.host, "twin", Action::Stop).unwrap();
    says(act(&run.host, "twin", Action::Resume).unwrap_err());
}
