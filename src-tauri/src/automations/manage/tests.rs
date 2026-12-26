use std::sync::Arc;

use serde_json::json;

use super::super::readiness::{Item, Standing};
use super::*;
use crate::sink::EventSink;

#[derive(Clone)]
struct Host(Arc<crate::sink::BroadcastSink>);

impl AutomationHost for Host {
    fn sink(&self) -> Arc<dyn EventSink> { self.0.clone() }
    fn sessions(&self) -> Result<crate::session::SessionManager> { anyhow::bail!("a change asks for no session manager") }
}

fn host() -> Host { Host(Arc::new(crate::sink::BroadcastSink::new(16))) }

struct Rig {
    _home: crate::store::TempHome,
    _dir: tempfile::TempDir,
    project: String,
}

impl Rig {
    fn new() -> Self {
        let home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        crate::cloud_agents::launch::init_blank_repository(dir.path(), "main").unwrap();
        let project = crate::store::projects::add(&dir.path().to_string_lossy()).unwrap().path;
        Self { _home: home, _dir: dir, project }
    }

    fn input(&self, enabled: bool) -> AutomationInput {
        serde_json::from_value(json!({
            "name": "Tickets", "enabled": enabled, "projectPath": self.project, "harness": "claude", "mode": "auto", "prompt": "Work.", "workspace": "newWorktree",
            "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "weekdays": [], "timezone": "UTC", "dtstart": "2026-09-01T09:00:00Z" },
        })).unwrap()
    }

    fn saved(&self, enabled: bool) -> Automation {
        save_with(&host(), None, self.input(enabled), None, &ready).unwrap()
    }
}

fn ready(_: &Need) -> Report { Report { ready: true, repository: None, tickets: true, items: Vec::new() } }

fn signed_out(_: &Need) -> Report {
    Report { ready: false, repository: None, tickets: true, items: vec![Item { id: "gh", standing: Standing::Missing, text: "The GitHub CLI is not signed in.".into(), commands: Vec::new() }] }
}

fn never(_: &Need) -> Report { panic!("nothing is switched on, so nothing is looked at") }

fn why<T: std::fmt::Debug>(result: Result<T>) -> Refused {
    result.unwrap_err().downcast::<Refused>().unwrap()
}

#[test]
fn it_is_not_switched_on_where_something_is_missing_and_may_be_saved_off() {
    let rig = Rig::new();
    let refused = why(save_with(&host(), None, rig.input(true), None, &signed_out));
    assert!(matches!(refused, Refused::NotReady(_)) && refused.to_string().contains("The GitHub CLI is not signed in."));
    assert!(automation_store::list().unwrap().is_empty(), "and nothing was written");
    let off = save_with(&host(), None, rig.input(false), None, &never).unwrap();
    assert!(matches!(why(set_enabled_with(&host(), &off.id, true, None, &signed_out)), Refused::NotReady(_)));
    assert!(!automation_store::get(&off.id).unwrap().enabled);
    assert!(set_enabled_with(&host(), &off.id, true, None, &ready).unwrap().enabled);
}

#[test]
fn one_that_is_on_can_be_changed_and_switched_off_whatever_is_missing() {
    let rig = Rig::new();
    let on = rig.saved(true);
    let mut input = rig.input(true);
    input.name = "Renamed".into();
    assert_eq!(save_with(&host(), Some(&on.id), input, None, &never).unwrap().name, "Renamed");
    assert!(!set_enabled_with(&host(), &on.id, false, None, &never).unwrap().enabled);
}

#[test]
fn one_that_is_on_does_not_change_to_an_agent_that_may_not_do_it() {
    let rig = Rig::new();
    let input = |harness: &str, tickets: bool| {
        let mut input = rig.input(true);
        input.harness = harness.into();
        if tickets { input.issue_trigger = Some(serde_json::from_value(json!({ "provider": "github", "repo": "acme/web", "query": "label:bot" })).unwrap()); }
        input
    };
    let on = save_with(&host(), None, input("claude", true), None, &ready).unwrap();
    let asked = |input: &AutomationInput| agent_stays_allowed(Some(&on.id), input, Need::is_refused_its_agent, &signed_out);
    assert!(matches!(why(asked(&input("opencode", true))), Refused::NotReady(_)));
    // On the way out of the window it is the same.
    assert!(matches!(why(save(&host(), Some(&on.id), input("opencode", true), None)), Refused::NotReady(report) if report.missing().contains("Claude Code, Codex, Gemini and Antigravity")));
    assert_eq!(automation_store::get(&on.id).unwrap().harness, "claude", "and nothing was written");
    for allowed in [input("codex", true), input("opencode", false), AutomationInput { enabled: false, ..input("opencode", true) }] {
        asked(&allowed).unwrap();
    }
    // Upkeep has no trigger, and is refused from here and from another computer.
    let upkeep = |harness: &str| AutomationInput { tickets: Some(Some(crate::automations::upkeep::AutomationTickets { repo: "acme/web".into(), labels: vec!["upkeep".into()], max_open: 3 })), ..input(harness, false) };
    let looks = save_with(&host(), None, upkeep("claude"), None, &ready).unwrap();
    for wrong in [Need::is_refused_its_agent as fn(&Need) -> bool, Need::is_refused_from_elsewhere] {
        assert!(matches!(why(agent_stays_allowed(Some(&looks.id), &upkeep("opencode"), wrong, &signed_out)), Refused::NotReady(_)));
        agent_stays_allowed(Some(&looks.id), &upkeep("codex"), wrong, &signed_out).unwrap();
    }
    // One from before the rule, with the agent it always had.
    let mut old = automation_store::get(&on.id).unwrap();
    old.harness = "opencode".into();
    automation_store::replace(old).unwrap();
    asked(&AutomationInput { name: "Renamed".into(), ..input("opencode", true) }).unwrap();
}

#[test]
fn a_change_made_from_an_older_state_writes_nothing() {
    let rig = Rig::new();
    let first = rig.saved(false);
    let from = revision(&first).unwrap();
    let mut input = rig.input(false);
    input.prompt = "Work, then test.".into();
    let second = save_with(&host(), Some(&first.id), input.clone(), Some(&from), &never).unwrap();
    // Somebody else had it open since before that.
    input.prompt = "Something else.".into();
    assert!(matches!(why(save_with(&host(), Some(&first.id), input, Some(&from), &never)), Refused::Changed));
    assert!(matches!(why(set_enabled_with(&host(), &first.id, true, Some(&from), &ready)), Refused::Changed));
    assert_eq!(automation_store::get(&first.id).unwrap(), second);
}

#[test]
fn a_run_of_the_schedule_is_no_change_of_the_automation() {
    let rig = Rig::new();
    let saved = rig.saved(false);
    let ran = automation_store::update(&saved.id, |value| {
        value.next_run_at = "2027-01-01T00:00:00Z".into();
        value.last_run_at = Some("2026-12-31T00:00:00Z".into());
        value.modified = "2026-12-31T00:00:00Z".into();
        Ok(())
    });
    ran.unwrap();
    assert_eq!(revision(&automation_store::get(&saved.id).unwrap()).unwrap(), revision(&saved).unwrap());
}

#[test]
fn only_the_switch_changes_when_it_is_switched() {
    let rig = Rig::new();
    let mut input = rig.input(false);
    input.pipeline = Some(crate::issue_pipeline::LaunchOptions { auto_merge: true, resolve_conflicts: true, ..Default::default() });
    input.base_ref = Some("main".into());
    input.run_timeout_minutes = Some(90);
    let before = save_with(&host(), None, input, None, &never).unwrap();
    let after = set_enabled_with(&host(), &before.id, true, None, &ready).unwrap();
    assert_eq!(after, Automation { enabled: true, modified: after.modified.clone(), next_run_at: after.next_run_at.clone(), ..before });
}

#[test]
fn a_bots_duty_is_neither_listed_nor_changed() {
    let rig = Rig::new();
    let saved = rig.saved(false);
    let mut value = serde_json::to_value(&saved).unwrap();
    value["bot"] = json!({ "id": "bot-1", "name": "Scout" });
    automation_store::save(&[serde_json::from_value(value).unwrap()]).unwrap();
    assert!(crate::bots::duties::is_duty(&automation_store::get(&saved.id).unwrap()), "the row is a duty");
    assert!(list().unwrap().is_empty());
    assert!(matches!(why(find(&saved.id)), Refused::Duty));
    assert!(matches!(why(save_with(&host(), Some(&saved.id), rig.input(false), None, &never)), Refused::Duty));
    assert!(matches!(why(delete(&host(), &saved.id)), Refused::Duty));
    assert!(matches!(why(find("nobody")), Refused::NotFound));
}

#[test]
fn what_is_shown_names_no_path() {
    let rig = Rig::new();
    let shown = view(&rig.saved(false), |_| "p1".into()).unwrap();
    assert_eq!((&shown["projectId"], shown["revision"].as_str().map(str::len)), (&json!("p1"), Some(24)));
    assert!(shown.get("projectPath").is_none() && !shown.to_string().contains(&rig.project));
}
