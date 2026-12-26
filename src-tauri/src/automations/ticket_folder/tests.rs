use serde_json::{json, Value};

use super::*;
use crate::automations::{new_run, AutomationRunStatus, AutomationTrigger};

struct Ticket {
    _home: crate::store::TempHome,
    dir: tempfile::TempDir,
}

impl Ticket {
    /// Session `s1`, which an automation started for a ticket in the worktree
    /// `fix-dates`, inside the project's folder as they are by default. The
    /// run's own tab is `author`.
    fn started() -> Self {
        let new = Self { _home: crate::store::temp_home(), dir: tempfile::tempdir().unwrap() };
        std::fs::create_dir_all(new.dir.path().join("worktrees/fix-dates")).unwrap();
        std::fs::create_dir_all(new.dir.path().join("worktrees/by-hand")).unwrap();
        let mut run = new_run("watch", AutomationTrigger::Issue, None, AutomationRunStatus::Running);
        run.run_id = "run-1".into();
        run.tab_id = Some("author".into());
        run.worktree_name = Some("fix-dates".into());
        automation_store::insert_run(run).unwrap();
        new
    }

    /// The session with `change` made to it, as (its own tab, one beside it).
    fn answered(&self, change: Value) -> (bool, bool) {
        let mut entry = json!({
            "id": "s1", "title": "#7 Dates", "created": index::now(), "modified": index::now(),
            "projectPath": self.dir.path(), "cwd": self.dir.path().join("worktrees/fix-dates"), "worktreeName": "fix-dates",
            "issue": {"provider": "github", "id": "7", "identifier": "#7", "title": "Dates", "url": "https://github.com/acme/web/issues/7"},
            "automation": {"id": "watch", "name": "Watch", "runId": "run-1", "runNumber": 1},
            "tabs": [
                {"id": "author", "harness": "claude", "created": index::now()},
                {"id": "beside", "harness": "claude", "created": index::now()},
            ],
        });
        for (key, value) in change.as_object().unwrap() {
            entry[key] = value.clone();
        }
        let entry: index::SessionEntry = serde_json::from_value(entry).unwrap();
        let of = |tab: &str| is_of_a_ticket_run(&entry, entry.tab(tab).unwrap());
        (of("author"), of("beside"))
    }
}

#[test]
fn the_runs_own_tab_is_answered_for_and_one_a_person_opened_beside_it_is_not() {
    let ticket = Ticket::started();
    assert_eq!(ticket.answered(json!({})), (true, false));
}

#[test]
fn so_is_the_reviewer_its_autopilot_opened() {
    let ticket = Ticket::started();
    let pipeline = json!({
        "id": "p1", "projectPath": ticket.dir.path(), "branch": "fix-dates", "stage": "review", "state": "working", "maxRounds": 3,
        "author": {"sessionId": "s1", "tabId": "author"}, "reviewer": {"sessionId": "s1", "tabId": "beside"},
        "created": index::now(), "modified": index::now(),
    });
    crate::issue_pipeline::store::insert(&serde_json::from_value(pipeline).unwrap()).unwrap();
    assert_eq!(ticket.answered(json!({})), (true, true));
}

#[test]
fn a_session_no_automation_started_for_a_ticket_asks_as_before() {
    let ticket = Ticket::started();
    let nobody = (false, false);
    assert_eq!(ticket.answered(json!({"automation": null})), nobody, "opened by hand");
    assert_eq!(ticket.answered(json!({"issue": null})), nobody, "run by the clock");
    assert_eq!(ticket.answered(json!({"issueWork": {"link": "manual"}})), nobody, "linked to its issue later");
    let another = json!({"id": "watch", "name": "Watch", "runId": "gone", "runNumber": 2});
    assert_eq!(ticket.answered(json!({"automation": another})), nobody, "of a run that is not known");
}

#[test]
fn a_run_by_the_clock_is_answered_for_only_when_it_looks_for_upkeep() {
    let ticket = Ticket::started();
    assert_eq!(ticket.answered(json!({"issue": null})), (false, false));
    automation_store::replace_run("watch", "run-1", |run| { run.for_upkeep = true; Ok(()) }).unwrap();
    assert_eq!(ticket.answered(json!({"issue": null})), (true, false), "and no tab a person opened beside it");
    assert_eq!(ticket.answered(json!({"issue": null, "cwd": ticket.dir.path()})), (false, false), "nor in the project's own folder");
}

/// The CLI would take it for every worktree of the project, and for the
/// person's own `claude` there.
#[test]
fn it_is_never_answered_for_the_projects_own_folder() {
    let ticket = Ticket::started();
    let nobody = (false, false);
    let project = ticket.dir.path();
    assert_eq!(ticket.answered(json!({"cwd": project})), nobody);
    assert_eq!(ticket.answered(json!({"cwd": project.join("worktrees/..")})), nobody, "by another name");
    assert_eq!(ticket.answered(json!({"cwd": project.parent().unwrap()})), nobody, "nor for one around it");
    assert_eq!(ticket.answered(json!({"cwd": project.join("worktrees/gone")})), nobody);

    // Its worktree was deleted: the session is the run's still, and goes on in the project.
    let entry = json!({
        "id": "s1", "title": "#7 Dates", "created": index::now(), "modified": index::now(),
        "projectPath": project, "cwd": project.join("worktrees/fix-dates"), "worktreeName": "fix-dates",
    });
    let mut entry: index::SessionEntry = serde_json::from_value(entry).unwrap();
    index::mark_workspace_removed(&mut entry, None);
    assert_eq!(ticket.answered(json!({"cwd": entry.cwd, "worktreeName": entry.worktree_name, "worktreeRemoved": entry.worktree_removed})), nobody);
}

#[test]
fn nor_for_a_worktree_its_session_was_moved_to() {
    let ticket = Ticket::started();
    let by_hand = ticket.dir.path().join("worktrees/by-hand");
    assert_eq!(ticket.answered(json!({"cwd": by_hand, "worktreeName": "by-hand"})), (false, false));
    let tabs = json!([
        {"id": "author", "harness": "claude", "created": index::now(), "cwd": by_hand},
        {"id": "beside", "harness": "claude", "created": index::now()},
    ]);
    assert_eq!(ticket.answered(json!({"tabs": tabs})), (false, false), "nor its tab alone");
}
