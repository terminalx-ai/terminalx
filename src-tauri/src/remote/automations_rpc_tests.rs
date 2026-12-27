//! `automations/1`: a machine's automations from another computer.

use super::*;
use crate::automations::readiness::stand_in;

fn input(project_id: &str, change: Value) -> Value {
    let mut input = json!({
        "name": "Tickets", "enabled": false, "projectId": project_id, "harness": "claude", "model": "opus", "mode": "auto",
        "prompt": "Work on {{title}}.", "workspace": "newWorktree",
        "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "weekdays": [], "timezone": "UTC", "dtstart": "2026-09-01T09:00:00Z" },
        "issueTrigger": { "provider": "github", "repo": "acme/api", "query": "label:bot state:open" },
        "pipeline": { "autoMerge": true, "resolveConflicts": true },
    });
    for (key, value) in change.as_object().unwrap() { input[key] = value.clone(); }
    input
}

fn write(mut params: Value) -> Value {
    params["clientRequestId"] = json!(uuid::Uuid::new_v4().to_string());
    params
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paired_computer_creates_changes_switches_and_deletes_an_automation() {
    let m = machine_rpc();
    let (path, id) = project(&m.path("code"), "api");
    let (peer, mut events, hello) = computer(&m.rpc).await;
    assert!(hello["capabilities"].as_array().unwrap().contains(&json!("automations/1")));

    let made = call(&m.rpc, &peer, "automations.save", write(json!({ "input": input(&id, json!({})) }))).await.unwrap();
    next_event(&mut events, "automations.changed").await;
    let made = &made["automation"];
    assert_eq!((&made["projectId"], &made["projectName"], &made["pipeline"]["autoMerge"]), (&json!(id), &json!("api"), &json!(true)));
    let listed = call(&m.rpc, &peer, "automations.list", json!({})).await.unwrap();
    assert_eq!(listed["automations"], json!([made]));
    assert!(!listed.to_string().contains(&*path.to_string_lossy()), "no path leaves the machine");

    let named = json!({ "automationId": made["id"], "revision": made["revision"] });
    let mut change = named.clone();
    change["input"] = input(&id, json!({ "name": "Renamed" }));
    let renamed = call(&m.rpc, &peer, "automations.save", write(change.clone())).await.unwrap();
    assert_eq!(renamed["automation"]["name"], "Renamed");
    // The same editor again, or another one that was open all the while.
    assert_eq!(code(call(&m.rpc, &peer, "automations.save", write(change)).await), "conflict");
    let mut on = named.clone();
    on["enabled"] = json!(true);
    assert_eq!(code(call(&m.rpc, &peer, "automations.setEnabled", write(on.clone())).await), "conflict");
    on["revision"] = renamed["automation"]["revision"].clone();
    assert_eq!(call(&m.rpc, &peer, "automations.setEnabled", write(on)).await.unwrap()["automation"]["enabled"], true);

    let gone = call(&m.rpc, &peer, "automations.delete", write(named.clone())).await.unwrap();
    assert_eq!((&gone["deleted"], &gone["projectId"]), (&json!(true), &json!(id)));
    assert_eq!(code(call(&m.rpc, &peer, "automations.runs", named).await), "not_found");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_that_is_not_ready_says_what_is_missing_and_saves_it_switched_off() {
    let m = machine_rpc();
    let (path, id) = project(&m.path("code"), "api");
    let (peer, _events, _) = computer(&m.rpc).await;
    stand_in::signed_out_of_github(&path, true);
    let report = call(&m.rpc, &peer, "automations.readiness", json!({ "input": input(&id, json!({})) })).await.unwrap();
    assert_eq!(report["readiness"]["ready"], false);
    let gh = report["readiness"]["items"].as_array().unwrap().iter().find(|item| item["id"] == "gh").unwrap().clone();
    assert_eq!((&gh["standing"], &gh["commands"]), (&json!("missing"), &json!(["gh auth login"])));

    let params = write(json!({ "input": input(&id, json!({ "enabled": true })) }));
    let response = m.rpc.handle(&peer, &json!({ "id": "1", "method": "automations.save", "params": params })).await;
    assert_eq!((&response["error"]["code"], &response["error"]["data"]["readiness"]["ready"]), (&json!("not_ready"), &json!(false)));
    let saved = call(&m.rpc, &peer, "automations.save", write(json!({ "input": input(&id, json!({})) }))).await.unwrap();
    let on = json!({ "automationId": saved["automation"]["id"], "enabled": true });
    assert_eq!(code(call(&m.rpc, &peer, "automations.setEnabled", write(on.clone())).await), "not_ready");
    stand_in::signed_out_of_github(&path, false);
    assert_eq!(call(&m.rpc, &peer, "automations.setEnabled", write(on)).await.unwrap()["automation"]["enabled"], true);
}

/// On every way there is to it from another computer; the machine's own window is asked nothing.
#[tokio::test(flavor = "multi_thread")]
async fn another_computer_sets_only_some_agents_to_work_on_a_machines_tickets() {
    let m = machine_rpc();
    let (path, id) = project(&m.path("code"), "api");
    let (peer, _events, _) = computer(&m.rpc).await;
    let of = |harness: &str, enabled: bool| input(&id, json!({ "harness": harness, "enabled": enabled }));
    let ticket_agent = |report: &Value| report["readiness"]["items"].as_array().unwrap().iter().find(|item| item["id"] == "ticketAgent").map(|item| item["standing"].clone());

    let report = call(&m.rpc, &peer, "automations.readiness", json!({ "input": of("opencode", false) })).await.unwrap();
    assert_eq!((&report["readiness"]["ready"], ticket_agent(&report)), (&json!(false), Some(json!("missing"))));
    for harness in ["claude", "codex", "gemini", "antigravity"] {
        let report = call(&m.rpc, &peer, "automations.readiness", json!({ "input": of(harness, false) })).await.unwrap();
        assert_eq!((&report["readiness"]["ready"], ticket_agent(&report)), (&json!(true), None), "{harness}");
    }

    // Switched on at once, switched on later, and run by hand.
    assert_eq!(code(call(&m.rpc, &peer, "automations.save", write(json!({ "input": of("opencode", true) }))).await), "not_ready");
    let off = call(&m.rpc, &peer, "automations.save", write(json!({ "input": of("opencode", false) }))).await.unwrap()["automation"].clone();
    let named = json!({ "automationId": off["id"], "revision": off["revision"], "enabled": true });
    assert_eq!(code(call(&m.rpc, &peer, "automations.setEnabled", write(named.clone())).await), "not_ready");
    assert_eq!(code(call(&m.rpc, &peer, "automations.runNow", write(named)).await), "not_ready");

    // One that is on is given another agent.
    let on = call(&m.rpc, &peer, "automations.save", write(json!({ "input": of("claude", true) }))).await.unwrap()["automation"].clone();
    let change = |harness: &str| write(json!({ "automationId": on["id"], "revision": on["revision"], "input": of(harness, true) }));
    assert_eq!(code(call(&m.rpc, &peer, "automations.save", change("opencode")).await), "not_ready");
    let kept = crate::store::automations::get(on["id"].as_str().unwrap()).unwrap();
    assert_eq!((kept.harness.as_str(), kept.enabled), ("claude", true), "a refused change changes nothing");
    assert_eq!(call(&m.rpc, &peer, "automations.save", change("codex")).await.unwrap()["automation"]["harness"], "codex");

    // A clock starts it with any agent, as before.
    let clock = input(&id, json!({ "harness": "opencode", "enabled": true, "issueTrigger": null }));
    assert_eq!(call(&m.rpc, &peer, "automations.save", write(json!({ "input": clock }))).await.unwrap()["automation"]["enabled"], true);
    // Whoever sits at the machine hears it too: each of its runs would end at once.
    let mut own = of("opencode", true);
    own.as_object_mut().unwrap().remove("projectId");
    own["projectPath"] = json!(path);
    let here = crate::automations::readiness::report(&crate::automations::readiness::Need::of(&serde_json::from_value(own).unwrap()));
    assert!(!here.ready && here.missing().contains("Claude Code, Codex, Gemini and Antigravity"), "{}", here.missing());
}

#[tokio::test(flavor = "multi_thread")]
async fn only_who_manages_the_machine_may_and_only_in_its_projects() {
    let m = machine_rpc();
    let (path, id) = project(&m.path("code"), "api");
    let (peer, _events, _) = computer(&m.rpc).await;
    let made = call(&m.rpc, &peer, "automations.save", write(json!({ "input": input(&id, json!({})) }))).await.unwrap();
    let named = json!({ "automationId": made["automation"]["id"], "revision": made["automation"]["revision"], "enabled": false, "input": input(&id, json!({})) });

    let (viewer, _viewer_events) = Peer::new("viewer-1".into(), Authority::Participate);
    call(&m.rpc, &viewer, "rpc.hello", json!({ "protocol": PROTOCOL, "want": protocol::served(true) })).await.unwrap();
    // One from before asks for less, and is told so.
    let (older, _older_events) = Peer::new("older-1".into(), Authority::Manage);
    call(&m.rpc, &older, "rpc.hello", json!({ "protocol": PROTOCOL, "want": ["machine/1", "automation-reviews/1"] })).await.unwrap();
    for method in ["list", "runs", "readiness", "save", "setEnabled", "delete", "runNow", "saveAutopilot", "leaveTrial"].map(|name| format!("automations.{name}")) {
        assert_eq!(code(call(&m.rpc, &viewer, &method, write(named.clone())).await), "forbidden", "{method}");
        assert_eq!(code(call(&m.rpc, &older, &method, write(named.clone())).await), "capability_not_granted", "{method}");
    }

    let mut by_path = input(&id, json!({}));
    by_path["projectPath"] = json!(path);
    assert_eq!(code(call(&m.rpc, &peer, "automations.save", write(json!({ "input": by_path }))).await), "invalid_params");
    assert_eq!(code(call(&m.rpc, &peer, "automations.save", write(json!({ "input": input("nothing-like-it", json!({})) }))).await), "not_found");
    assert_eq!(code(call(&m.rpc, &peer, "automations.save", write(json!({ "automationId": made["automation"]["id"], "input": input(&id, json!({})) }))).await), "invalid_params", "a change says what it was made from");
    // Its project was removed from the machine: nobody names it from elsewhere.
    crate::store::projects::remove(&path.to_string_lossy()).unwrap();
    assert_eq!(code(call(&m.rpc, &peer, "automations.runs", named).await), "not_found");
    assert_eq!(call(&m.rpc, &peer, "automations.list", json!({})).await.unwrap()["automations"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_runs_progress_reaches_who_manages_the_machine() {
    let m = machine_rpc();
    let (_, id) = project(&m.path("code"), "api");
    let (peer, mut events, _) = computer(&m.rpc).await;
    let made = call(&m.rpc, &peer, "automations.save", write(json!({ "input": input(&id, json!({})) }))).await.unwrap();
    let automation = made["automation"]["id"].clone();
    let run = json!({ "runId": "run-1", "automationId": automation, "runNumber": 1, "trigger": "issue", "status": "failed", "error": "It stopped.", "finalMessage": "x".repeat(9_000) });
    crate::store::automations::insert_run(serde_json::from_value(run.clone()).unwrap()).unwrap();
    (&*m.sink as &dyn EventSink).emit("automation_run", &run);
    let told = next_event(&mut events, "automations.run").await;
    assert_eq!((&told["run"]["status"], &told["run"]["error"]), (&json!("failed"), &json!("It stopped.")));
    assert!(told["run"]["finalMessage"].as_str().unwrap().chars().count() < 5_000, "the whole message is in its session");
    let runs = call(&m.rpc, &peer, "automations.runs", json!({ "automationId": automation, "limit": 5 })).await.unwrap();
    assert_eq!(runs["runs"].as_array().unwrap().len(), 1);
}

/// A project that is new on a machine is in Trial, where nothing merges by
/// itself. With no window there, a person ends it from another computer.
#[tokio::test(flavor = "multi_thread")]
async fn a_person_ends_a_machines_trial_and_sets_its_autopilot_from_another_computer() {
    let m = machine_rpc();
    let (path, id) = project(&m.path("code"), "api");
    let (peer, mut events, _) = computer(&m.rpc).await;
    let shown = call(&m.rpc, &peer, "automations.list", json!({})).await.unwrap()["autopilot"][&id].clone();
    assert_eq!((&shown["trial"], &shown["autoMerge"]), (&json!(true), &json!(false)));
    let readiness = call(&m.rpc, &peer, "automations.readiness", json!({ "input": input(&id, json!({})) })).await.unwrap()["readiness"].clone();
    assert!(readiness["ready"] == true && readiness["items"].as_array().unwrap().iter().any(|item| item["id"] == "trial" && item["standing"] == "advice"), "{readiness}");

    // No save ends it, whatever it says.
    let mut merges = shown.clone();
    merges["autoMerge"] = json!(true);
    assert_eq!(code(call(&m.rpc, &peer, "automations.saveAutopilot", write(json!({ "projectId": id, "settings": merges }))).await), "invalid_params");
    let left = call(&m.rpc, &peer, "automations.leaveTrial", write(json!({ "projectId": id }))).await.unwrap()["settings"].clone();
    next_event(&mut events, "automations.changed").await;
    assert!(left["trial"].is_null() && left["autoMerge"] == false, "leaving it switches nothing on: {left}");
    let mut chosen = left;
    chosen["autoMerge"] = json!(true);
    chosen["localCheckCommand"] = json!("make check");
    let saved = call(&m.rpc, &peer, "automations.saveAutopilot", write(json!({ "projectId": id, "settings": chosen }))).await.unwrap();
    assert_eq!(saved["settings"]["autoMerge"], true);
    let kept = crate::store::projects::issue_pipeline_settings(&path.to_string_lossy()).unwrap();
    assert!(kept.auto_merge == Some(true) && !kept.in_trial() && kept.local_check_command.as_deref() == Some("make check"));
    assert_eq!(code(call(&m.rpc, &peer, "automations.leaveTrial", write(json!({ "projectId": "another-machines" }))).await), "not_found");
}
