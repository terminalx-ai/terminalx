//! A ticket is taken once across installations. The account service is a real
//! HTTP server on this computer that keeps claims as the real one says it does;
//! an installation is a home of its own.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::*;
use crate::automations::{evaluate_issue, settle_carried_runs, AutomationRunStatus, AutomationTrigger};
use crate::sink::EventSink;

const REPOSITORY: &str = "acme/widgets";
const SECRET: &str = "SECRET-TICKET-TEXT";

// ------------------------------------------------------------------ the service

#[derive(Clone)]
struct Asked {
    method: String,
    path: String,
    token: String,
    body: Value,
}

#[derive(Default)]
struct Kept {
    asked: Vec<Asked>,
    /// What is held: repository and issue, by whom, and the claim's id.
    held: Vec<(String, u64, String, String)>,
    /// How each claim that was given back ended: which ticket, whose it was, how and when.
    released: Vec<(u64, String, String, DateTime<Utc>)>,
    made: usize,
    /// Answers every request so, instead of as the service does.
    instead: Option<(u16, &'static str, String)>,
    /// Never answers in time.
    hangs: bool,
}

#[derive(Clone)]
struct Service {
    base: String,
    kept: Arc<Mutex<Kept>>,
}

impl Service {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let service = Self { base: format!("http://{}", listener.local_addr().unwrap()), kept: Arc::default() };
        let kept = service.kept.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let kept = kept.clone();
                std::thread::spawn(move || answer(stream, &kept));
            }
        });
        asked_of(&service.base, Duration::from_millis(400));
        service
    }

    fn instead(&self, status: u16, headers: &'static str, body: &str) {
        self.kept.lock().unwrap().instead = Some((status, headers, body.into()));
    }

    fn works_again(&self) {
        let mut kept = self.kept.lock().unwrap();
        kept.instead = None;
        kept.hangs = false;
    }

    /// Somebody else, a cloud machine say, has the ticket.
    fn held_elsewhere(&self, issue: u64) {
        self.kept.lock().unwrap().held.push((REPOSITORY.into(), issue, "cloud-run".into(), format!("elsewhere-{issue}")));
    }

    /// Somebody else had it and was done with it just now.
    fn finished_elsewhere(&self, issue: u64, outcome: &str) {
        let mut kept = self.kept.lock().unwrap();
        kept.held.retain(|held| held.1 != issue);
        kept.released.push((issue, "cloud-run".into(), outcome.into(), Utc::now()));
    }

    /// Nobody has it any more, and nothing is known of how that ended.
    fn freed(&self, issue: u64) {
        self.kept.lock().unwrap().held.retain(|held| held.1 != issue);
    }

    fn holds(&self, issue: u64) -> bool {
        self.kept.lock().unwrap().held.iter().any(|held| held.1 == issue)
    }

    /// The requests since the last time this was asked.
    fn asked(&self) -> Vec<Asked> {
        std::mem::take(&mut self.kept.lock().unwrap().asked)
    }

    fn paths(&self) -> Vec<String> {
        self.asked().into_iter().map(|asked| asked.path).collect()
    }

    fn outcomes(&self) -> Vec<String> {
        self.kept.lock().unwrap().released.iter().map(|released| released.2.clone()).collect()
    }
}

fn answer(mut stream: TcpStream, kept: &Mutex<Kept>) {
    stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut request = Vec::new();
    let mut buffer = [0_u8; 4096];
    let (head, body) = loop {
        let read = stream.read(&mut buffer).unwrap_or(0);
        request.extend_from_slice(&buffer[..read]);
        let text = String::from_utf8_lossy(&request).into_owned();
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let length = head.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").map(|value| value.trim().parse::<usize>().unwrap())).unwrap_or(0);
            if body.len() >= length {
                break (head.to_owned(), body.to_owned());
            }
        }
        if read == 0 {
            return;
        }
    };
    let mut line = head.lines().next().unwrap().split(' ');
    let (method, path) = (line.next().unwrap().to_owned(), line.next().unwrap().to_owned());
    let token = head.lines().find_map(|line| line.strip_prefix("authorization: Bearer ")).unwrap_or_default().to_owned();
    let body: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let (status, headers, text) = {
        let mut kept = kept.lock().unwrap();
        kept.asked.push(Asked { method: method.clone(), path: path.clone(), token: token.clone(), body: body.clone() });
        if kept.hangs {
            drop(kept);
            std::thread::sleep(Duration::from_millis(1200));
            return;
        }
        match kept.instead.clone() {
            Some(instead) => instead,
            None => {
                let (status, body) = serve(&mut kept, &method, &path, &token, &body);
                (status, "", body.to_string())
            }
        }
    };
    let _ = write!(stream, "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n{text}", text.len());
}

/// The service's rules, as far as a computer sees them.
fn serve(kept: &mut Kept, method: &str, path: &str, token: &str, body: &Value) -> (u16, Value) {
    let parts: Vec<&str> = path.trim_start_matches("/v1/desktop/").split('/').collect();
    match (method, &parts[..]) {
        ("POST", ["ticket-claim-keys"]) if token.starts_with("session-") => {
            kept.made += 1;
            (200, json!({ "v": 1, "key": format!("key-{}", kept.made), "expiresAt": (Utc::now() + TimeDelta::days(90)).timestamp_millis() }))
        }
        ("DELETE", ["ticket-claim-keys"]) if token.starts_with("session-") => (200, json!({})),
        ("POST", ["ticket-claims"]) => {
            let (repository, issue) = (body["repository"].as_str().unwrap().to_owned(), body["issue"].as_u64().unwrap());
            let holder = body["holder"]["id"].as_str().unwrap().to_owned();
            if let Some((.., by, id)) = kept.held.iter().find(|held| held.0 == repository && held.1 == issue) {
                if *by != holder {
                    return (409, json!({ "error": "ticket_taken", "holder": { "kind": "cloud-run", "label": "Studio", "since": "2026-12-24T10:05:00Z", "sameOrganization": true } }));
                }
                return (200, json!({ "v": 1, "claim": { "id": id, "expiresAt": "2026-12-26T10:05:00Z" } }));
            }
            if let Some((_, by, outcome, at)) = kept.released.iter().rfind(|released| released.0 == issue) {
                let changed_at = moment_of(&body["changedAt"]);
                let old = changed_at.is_some_and(|changed_at| changed_at <= *at + TimeDelta::seconds(60) || outcome == "merged");
                if *by != holder && old {
                    return (409, json!({ "error": "ticket_finished", "outcome": outcome, "releasedAt": stamp(*at) }));
                }
            }
            kept.made += 1;
            let id = format!("claim-{}", kept.made);
            kept.held.push((repository, issue, holder, id.clone()));
            (200, json!({ "v": 1, "claim": { "id": id, "expiresAt": "2026-12-26T10:05:00Z" } }))
        }
        ("POST", ["ticket-claims", id, "renew"]) if kept.held.iter().any(|held| held.3 == *id) => (200, json!({ "v": 1 })),
        ("POST", ["ticket-claims", _, "renew"]) => (404, json!({ "error": "not_found" })),
        ("POST", ["ticket-claims", id, "release"]) => {
            if let Some(at) = kept.held.iter().position(|held| held.3 == *id) {
                let (_, issue, holder, _) = kept.held.remove(at);
                kept.released.push((issue, holder, body["outcome"].as_str().unwrap().to_owned(), Utc::now()));
            }
            (200, json!({ "v": 1 }))
        }
        _ => (401, json!({ "error": "unauthorized" })),
    }
}

fn moment_of(value: &Value) -> Option<DateTime<Utc>> {
    parse(value.as_str())
}

// ------------------------------------------------------------------ an installation

#[derive(Clone)]
struct Host(Arc<crate::sink::BroadcastSink>);

impl AutomationHost for Host {
    fn sink(&self) -> Arc<dyn EventSink> {
        self.0.clone()
    }
    fn sessions(&self) -> anyhow::Result<crate::session::SessionManager> {
        anyhow::bail!("a poll asks for no session manager")
    }
}

fn host() -> Host {
    Host(Arc::new(crate::sink::BroadcastSink::new(16)))
}

/// One computer: a home of its own. Whoever makes one holds `temp_home`, so no other test uses the variable.
struct Computer(tempfile::TempDir);

impl Computer {
    fn new() -> Self {
        let computer = Self(tempfile::tempdir().unwrap());
        computer.turn_to();
        computer
    }

    fn turn_to(&self) {
        std::env::set_var("TERMINALX_HOME", self.0.path());
    }
}

fn key_path() -> PathBuf {
    crate::store::root().unwrap().join("account").join("ticket-key.json")
}

fn sign_in() {
    Keeper::default().look(Some("user-1"), || Some("session-1".into()), Utc::now());
    assert!(key_path().exists(), "the window left the runtime a key");
}

/// An automation that searches for tickets, whose agent this computer does not
/// have: its runs end at once, before anything is created or reported.
fn searching(id: &str) -> Automation {
    let automation: Automation = serde_json::from_value(json!({
        "id": id, "name": "Tickets", "enabled": true, "projectPath": "/nonexistent-project", "harness": "no-such-agent",
        "prompt": "Work on {{title}}.", "workspace": "newWorktree",
        "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "weekdays": [], "timezone": "UTC", "dtstart": "2026-09-01T09:00:00Z" },
        "nextRunAt": "9999-01-01T00:00:00Z", "created": "2026-11-20T09:00:00Z", "modified": "2026-11-20T09:00:00Z",
        "issueTrigger": { "provider": "github", "repo": REPOSITORY, "query": "label:bot", "pollIntervalMinutes": 5, "maxRunsPerTick": 3, "runOnExisting": true },
    }))
    .unwrap();
    automation_store::save(std::slice::from_ref(&automation)).unwrap();
    automation
}

/// The same, woken by what happens to an issue.
fn woken_by(id: &str, source: Value) -> Automation {
    let mut value = serde_json::to_value(searching(id)).unwrap();
    value.as_object_mut().unwrap().remove("issueTrigger");
    value["eventTrigger"] = json!({ "source": source, "pollIntervalMinutes": 5, "maxRunsPerTick": 3 });
    let automation: Automation = serde_json::from_value(value).unwrap();
    automation_store::save(std::slice::from_ref(&automation)).unwrap();
    automation
}

/// The same, looking every minute: more often than a taken ticket is asked about.
fn every_minute(mut automation: Automation) -> Automation {
    if let Some(trigger) = automation.issue_trigger.as_mut() {
        trigger.poll_interval_minutes = 1;
    }
    if let Some(trigger) = automation.event_trigger.as_mut() {
        trigger.poll_interval_minutes = 1;
    }
    automation_store::save(std::slice::from_ref(&automation)).unwrap();
    automation
}

/// The ticket as it stands: read again, it has not changed.
fn ticket(number: u64) -> crate::issues::Issue {
    static CHANGED: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| stamp(Utc::now() - TimeDelta::minutes(30)));
    let at = CHANGED.as_str();
    serde_json::from_value(json!({
        "provider": "github", "id": number.to_string(), "identifier": format!("#{number}"), "number": number,
        "title": SECRET, "body": SECRET, "url": format!("https://github.com/{REPOSITORY}/issues/{number}"),
        "state": "Open", "stateType": "open", "labels": [], "updatedAt": at,
    }))
    .unwrap()
}

fn search(automation: &Automation, found: &[crate::issues::Issue], now: DateTime<Utc>) {
    crate::automations::test_search::queue(&automation.id, found.to_vec());
    evaluate_issue(&host(), automation, now).unwrap();
}

fn runs(automation: &Automation) -> Vec<AutomationRun> {
    automation_store::list_runs(&automation.id).unwrap()
}

fn notice(automation: &Automation) -> String {
    crate::automations::issue_states().unwrap().into_iter().find(|state| state.automation_id == automation.id).and_then(|state| state.notice).unwrap_or_default()
}

fn look(now: DateTime<Utc>) {
    look_after(&key::KeyFile, Whose::All, now, &|_| {});
}

/// Ask for ticket 7 as a poll that finds it does.
fn ask_for_it(waits: &mut Waits, now: DateTime<Utc>) -> Taking {
    let found = ticket(7);
    let reference = crate::automations::issue_ref(&found);
    take(waits, &mut Asking::begin(&mut Waits::default(), 5), "7", &Found { issue: &reference, changed_at: &found.updated_at, on_change: true }, now)
}

/// A run on ticket 7 as it stands while its agent works, with its claim.
fn at_work(automation: &Automation, now: DateTime<Utc>) -> AutomationRun {
    let reference = crate::automations::issue_ref(&ticket(7));
    let Taking::Start(leave) = ask_for_it(&mut Waits::default(), now) else { panic!("the ticket is free") };
    let mut run = crate::automations::new_run(&automation.id, AutomationTrigger::Issue, None, AutomationRunStatus::Running);
    run.issue = Some(reference);
    run.session_id = Some("session-7".into());
    run.tab_id = Some("tab-7".into());
    leave.tie(&automation.id, automation_store::insert_run(run).unwrap())
}

/// Its agent's work ended, and what there was to say on the ticket is written.
fn ends(run: &AutomationRun, status: AutomationRunStatus) {
    automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
        run.status = status;
        run.ended_at = Some(index::now());
        run.reported = Some(crate::automations::AutomationReported::default());
        Ok(())
    })
    .unwrap();
}

fn pipeline(id: &str, state: &str, with_pull_request: bool) -> crate::issue_pipeline::Pipeline {
    let mut value = json!({
        "id": id, "projectPath": "/nonexistent-project", "branch": id, "author": { "sessionId": "session-7", "tabId": "tab-7" },
        "stage": "work", "state": state, "stopped": state == "stopped", "maxRounds": 3, "created": index::now(), "modified": index::now(),
        "issue": { "provider": "github", "id": "7", "identifier": "#7", "title": "t", "url": format!("https://github.com/{REPOSITORY}/issues/7") },
    });
    if with_pull_request {
        value["pr"] = json!({ "number": 70, "url": format!("https://github.com/{REPOSITORY}/pull/70"), "base": "main" });
    }
    serde_json::from_value(value).unwrap()
}

fn session(id: &str, modified: DateTime<Utc>) {
    let entry: index::SessionEntry = serde_json::from_value(json!({
        "id": id, "projectPath": "/nonexistent-project", "cwd": "/nonexistent-project", "title": "t", "created": stamp(modified), "modified": stamp(modified),
        "issue": { "provider": "github", "id": "7", "identifier": "#7", "title": "t", "url": format!("https://github.com/{REPOSITORY}/issues/7") },
    }))
    .unwrap();
    index::update(|sessions| {
        sessions.push(entry);
        Ok(())
    })
    .unwrap();
}

// ------------------------------------------------------------------ taking a ticket

#[test]
fn two_installations_that_find_one_ticket_start_one_run() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let one = Computer::new();
    let first = searching("claims-one");
    sign_in();
    let other = Computer::new();
    let second = every_minute(searching("claims-other"));
    sign_in();
    service.asked();

    one.turn_to();
    search(&first, &[ticket(7)], now);
    assert_eq!(runs(&first).len(), 1);
    other.turn_to();
    search(&second, &[ticket(7)], now);
    assert!(runs(&second).is_empty(), "somebody has it");
    assert_eq!(service.paths(), ["/v1/desktop/ticket-claims"; 2]);
    assert_eq!(notice(&second), "#7: Another computer or cloud machine is working on this (Studio) since 2026-12-24 10:05 UTC.");

    // Not asked about on every poll, and what nobody has starts all the same.
    search(&second, &[ticket(7), ticket(8)], now + TimeDelta::minutes(4));
    let asked = service.asked();
    assert_eq!(asked.iter().map(|asked| asked.body["issue"].as_u64().unwrap()).collect::<Vec<_>>(), [8]);
    assert_eq!(runs(&second).len(), 1);

    // The first one's run is over, and its ticket is given back. What it did is not done again.
    one.turn_to();
    look(now + TimeDelta::minutes(11));
    assert!(!service.holds(7));
    other.turn_to();
    search(&second, &[ticket(7)], now + TimeDelta::minutes(16));
    assert_eq!(runs(&second).len(), 1);
    assert!(notice(&second).starts_with("#7: Another computer or cloud machine finished its work on this at "));
    assert!(notice(&second).ends_with(" UTC. It starts here once the ticket changes, or when you start a session on it by hand."));
    service.asked();
    search(&second, &[ticket(7)], now + TimeDelta::minutes(40));
    assert!(service.asked().is_empty(), "as it stands it was seen");
    let changed = crate::issues::Issue { updated_at: stamp(Utc::now() + TimeDelta::minutes(5)), ..ticket(7) };
    search(&second, &[changed], now + TimeDelta::minutes(45));
    assert_eq!(runs(&second).len(), 2, "somebody changed it since");
    assert_eq!(notice(&second), "");
}

#[test]
fn a_ticket_finished_while_this_computer_was_away_is_not_done_again() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = woken_by("claims-away", json!({ "kind": "githubIssue", "repo": REPOSITORY, "events": ["created"] }));
    sign_in();
    let poll = |found: Vec<crate::issues::Issue>, minute: i64| {
        sources::test_reads::queue(&automation.id, sources::Snapshot::GithubIssues { issues: found, deleted: Vec::new() });
        sources::evaluate(&host(), &automation, now + TimeDelta::minutes(minute)).unwrap();
    };
    poll(Vec::new(), 0);
    poll(vec![ticket(7)], 5);
    let waiting = sources::list_pending_reviews(&automation.id).unwrap();
    sources::approve_pending_review_version(&automation.id, &waiting[0].review_id, &waiting[0].version).unwrap();
    service.finished_elsewhere(7, "closed");
    poll(vec![ticket(7)], 10);
    assert!(runs(&automation).is_empty());
    let seen = sources::load_seen(&automation.id).unwrap().unwrap();
    assert!(seen.events.contains_key("ghissue:7") && seen.pending_reviews.is_empty(), "seen, and nobody is asked to approve it");
    // This trigger wakes on new tickets only, so no change starts it either.
    assert!(notice(&automation).ends_with("To have it worked on here, start a session on it by hand."));
    // A merged one is over for good; what this computer did itself is for its own rules to say.
    service.finished_elsewhere(7, "merged");
    let reference = crate::automations::issue_ref(&ticket(7));
    let later = stamp(Utc::now() + TimeDelta::days(1));
    let found = Found { issue: &reference, changed_at: &later, on_change: true };
    assert!(matches!(take(&mut Waits::default(), &mut Asking::begin(&mut Waits::default(), 5), "7", &found, now), Taking::Finished));
}

#[test]
fn a_ticket_somebody_has_is_asked_about_every_five_minutes_for_an_hour_and_then_every_fifteen() {
    let (start, mut waits, mut asked) = (Utc::now(), Waits::default(), Vec::new());
    for minute in 0..=120 {
        let now = start + TimeDelta::minutes(minute);
        if waits.held(now).next().is_none() {
            waits.told_taken("ghissue:7", "#7", Holder::default(), now);
            asked.push(minute);
        }
    }
    assert_eq!(asked, [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 75, 90, 105, 120]);
}

#[test]
fn asking_again_never_takes_the_place_of_a_ticket_nobody_was_said_to_have() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let mut automation = searching("claims-order");
    automation.issue_trigger.as_mut().unwrap().max_runs_per_tick = 1;
    automation_store::save(std::slice::from_ref(&automation)).unwrap();
    sign_in();
    service.held_elsewhere(7);
    search(&automation, &[ticket(7)], now);
    service.asked();
    search(&automation, &[ticket(7), ticket(8)], now + TimeDelta::minutes(20));
    assert_eq!(service.asked()[0].body["issue"], 8);
    assert_eq!(runs(&automation)[0].issue.as_ref().unwrap().identifier, "#8");
    // One that is closed meanwhile is not waited for any more.
    search(&automation, &[], now + TimeDelta::minutes(25));
    assert_eq!(notice(&automation), "");
}

#[test]
fn a_held_ticket_approved_after_somebody_else_took_it_waits_with_its_approval() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = every_minute(woken_by("claims-approved", json!({ "kind": "githubIssue", "repo": REPOSITORY, "events": ["created"] })));
    sign_in();
    service.asked();
    let poll = |found: Vec<crate::issues::Issue>, minute: i64| {
        sources::test_reads::queue(&automation.id, sources::Snapshot::GithubIssues { issues: found, deleted: Vec::new() });
        sources::evaluate(&host(), &automation, now + TimeDelta::minutes(minute)).unwrap();
    };
    let seen = || sources::load_seen(&automation.id).unwrap().unwrap();
    let found = ticket(7);
    poll(Vec::new(), 0);
    poll(vec![found.clone()], 5);
    let waiting = sources::list_pending_reviews(&automation.id).unwrap();
    assert_eq!(waiting.len(), 1);
    assert!(service.asked().is_empty(), "nothing is taken for a ticket that only waits for a person");

    service.held_elsewhere(7);
    sources::approve_pending_review_version(&automation.id, &waiting[0].review_id, &waiting[0].version).unwrap();
    poll(vec![found.clone()], 10);
    assert!(runs(&automation).is_empty());
    assert_eq!(service.paths(), ["/v1/desktop/ticket-claims"]);
    assert!(notice(&automation).contains("#7: Another computer or cloud machine is working on this"));
    assert!(seen().pending_reviews[&waiting[0].review_id].approved, "nobody has to approve it twice");
    assert!(parse(seen().last_read_at.as_deref()) < parse(Some(&found.updated_at)), "the next read goes back to it");

    poll(vec![found.clone()], 14);
    assert!(parse(seen().last_polled_at.as_deref()).is_some_and(|at| at > now + TimeDelta::minutes(13)), "it did look");
    assert!(service.asked().is_empty(), "not on every poll");
    assert!(parse(seen().last_read_at.as_deref()) < parse(Some(&found.updated_at)));
    service.freed(7);
    poll(vec![found], 30);
    assert_eq!(runs(&automation).len(), 1);
    assert!(service.holds(7));
    assert!(seen().pending_reviews.is_empty());
    assert_eq!(notice(&automation), "");
}

#[test]
fn a_request_says_which_ticket_and_which_installation_and_nothing_else() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let automation = searching("claims-content");
    let mut settings = crate::store::settings::load();
    settings.machine_name = Some("Desk".into());
    crate::store::settings::save(&settings).unwrap();
    sign_in();
    let found = ticket(7);
    search(&automation, std::slice::from_ref(&found), Utc::now());
    let asked = service.asked();
    let holder = ledger::installation().unwrap().id;
    assert!(uuid::Uuid::parse_str(&holder).is_ok(), "random, and no name");
    assert_eq!(asked[0].token, "session-1", "only the account's own session makes a key");
    assert_eq!(asked[1].token, "key-1");
    assert_eq!(asked[1].body, json!({ "v": 1, "repository": REPOSITORY, "issue": 7, "changedAt": found.updated_at, "holder": { "id": holder, "label": "Desk" } }));
    look(Utc::now() + TimeDelta::minutes(11));
    let released = service.asked();
    assert_eq!(released[0].body, json!({ "v": 1, "outcome": "failed" }));
    assert!(asked.iter().chain(&released).all(|asked| !asked.body.to_string().contains(SECRET)));

    // Who does not share their work with the team does not name their computer to it either.
    settings.work_status.share_with_team = false;
    crate::store::settings::save(&settings).unwrap();
    assert_eq!(ledger::installation().unwrap(), client::Installation { id: holder, label: "Computer".into() });
}

#[test]
fn nothing_is_asked_for_a_ticket_that_is_not_on_github_or_when_signed_out() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-signed-out");
    search(&automation, &[ticket(7)], now);
    assert_eq!(runs(&automation).len(), 1, "it starts as it always did");
    assert!(runs(&automation)[0].ticket_note.is_none());

    sign_in();
    service.asked();
    let reference = |provider: &str, url: &str| index::IssueRef { provider: provider.into(), id: "1".into(), identifier: "X-1".into(), title: "t".into(), url: url.into() };
    let elsewhere = [
        reference("linear", "https://linear.app/acme/issue/ENG-1/t"),
        reference("jira", "https://acme.atlassian.net/browse/X-1"),
        reference("github", "https://github.example.com/acme/widgets/issues/1"),
        reference("github", "http://github.com/acme/widgets/issues/1"),
        reference("github", "https://github.com/acme/widgets/pull/1"),
        reference("github", "https://github.com/acme/widgets/issues/0"),
        reference("github", "u"),
        // Another tracker's issue is none of GitHub's, whatever its address says.
        reference("linear", "https://github.com/acme/widgets/issues/1"),
    ];
    for issue in &elsewhere {
        let mut waits = Waits::default();
        let found = Found { issue, changed_at: "2026-12-24T09:00:00Z", on_change: true };
        let Taking::Start(leave) = take(&mut waits, &mut Asking::begin(&mut Waits::default(), 5), "k", &found, now) else { panic!("it starts") };
        assert!(leave.entry.is_none() && leave.note.is_none() && waits.is_empty(), "{}", issue.url);
    }
    // Nor for a deleted issue, on which there is no work.
    let gone = woken_by("claims-deleted", json!({ "kind": "githubIssue", "repo": REPOSITORY, "events": ["deleted"] }));
    let mut gone = gone;
    gone.unknown.insert("taintPolicy".into(), json!({ "untrustedGate": "autoExecute" }));
    automation_store::save(std::slice::from_ref(&gone)).unwrap();
    for (minute, deleted) in [(0, Vec::new()), (5, vec![sources::DeletedIssue { provider: "github".into(), id: "7".into(), identifier: "#7".into(), url: ticket(7).url, updated_at: String::new() }])] {
        sources::test_reads::queue(&gone.id, sources::Snapshot::GithubIssues { issues: Vec::new(), deleted });
        sources::evaluate(&host(), &gone, now + TimeDelta::minutes(minute)).unwrap();
    }
    assert_eq!(runs(&gone).len(), 1);
    assert!(service.asked().is_empty());
}

#[test]
fn a_service_that_shares_nothing_here_changes_nothing() {
    for (status, body) in [(404, r#"{"error":"ticket_repository_unknown"}"#), (404, "<html>no such page</html>"), (403, r#"{"error":"forbidden"}"#), (400, ""), (401, r#"{"error":"unauthorized"}"#)] {
        let _home = crate::store::temp_home();
        let service = Service::start();
        let automation = searching("claims-not-shared");
        sign_in();
        service.instead(status, "", body);
        search(&automation, &[ticket(7)], Utc::now());
        let started = runs(&automation);
        assert_eq!(started.len(), 1, "{status} {body}");
        assert_eq!(started[0].ticket_note.as_deref(), (status == 401).then_some(SIGN_IN_RAN_OUT), "{status} {body}");
        assert!(ledger::entries().is_empty());
        assert_eq!(key_path().exists(), status != 401, "a key the service refuses is dropped");
    }
}

#[test]
fn a_repository_nobody_connected_is_not_named_for_every_ticket() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    searching("claims-not-connected");
    sign_in();
    let asked_at = |at: DateTime<Utc>| {
        service.asked();
        assert!(matches!(ask_for_it(&mut Waits::default(), at), Taking::Start(_)));
        service.asked().len()
    };
    service.instead(404, "", r#"{"error":"ticket_repository_unknown"}"#);
    assert_eq!(asked_at(now), 1);
    assert_eq!(asked_at(now + TimeDelta::minutes(14)), 0, "it starts, and nothing is sent");
    assert_eq!(asked_at(now + TimeDelta::minutes(15)), 1, "M6: it may be connected by now");
    // Somebody else's organizations may have it.
    service.works_again();
    Keeper::default().look(Some("user-2"), || Some("session-2".into()), now + TimeDelta::minutes(16));
    assert_eq!(asked_at(now + TimeDelta::minutes(17)), 1);
    assert!(service.holds(7));
    service.freed(7);
    // Another refusal says nothing of the repository, and is no reason to stop asking.
    for (status, body) in [(404, "<html>"), (403, r#"{"error":"forbidden"}"#)] {
        service.instead(status, "", body);
        assert_eq!((asked_at(now + TimeDelta::hours(8)), asked_at(now + TimeDelta::hours(8))), (1, 1), "{status}");
    }
}

#[cfg(feature = "desktop")]
#[test]
fn a_person_who_starts_a_ticket_always_asks() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    searching("claims-not-connected-by-hand");
    sign_in();
    service.instead(404, "", r#"{"error":"ticket_repository_unknown"}"#);
    assert!(matches!(ask_for_it(&mut Waits::default(), now), Taking::Start(_)));
    service.works_again();
    service.asked();
    assert_eq!(take_by_hand(&key::KeyFile, &crate::automations::issue_ref(&ticket(7)), now), None);
    assert_eq!(service.asked().len(), 1);
    assert!(service.holds(7));
    // It is connected after all, so automations ask again too.
    assert!(matches!(ask_for_it(&mut Waits::default(), now), Taking::Start(_)));
    assert_eq!(service.asked().len(), 1);
}

#[test]
fn a_ticket_somebody_has_waits_also_when_the_answer_cannot_be_read() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let automation = searching("claims-taken-unreadable");
    sign_in();
    service.instead(409, "", "<html>");
    search(&automation, &[ticket(7)], Utc::now());
    assert!(runs(&automation).is_empty());
    assert_eq!(notice(&automation), "#7: Another computer or cloud machine is working on this.");
}

#[test]
fn without_an_answer_a_ticket_waits_half_an_hour_and_then_starts_with_a_note() {
    /// Status, extra headers and body. None: it does not answer.
    type Said = Option<(u16, &'static str, &'static str)>;
    let silences: [(&str, Said); 7] = [
        ("a server that fails", Some((500, "", r#"{"error":"internal"}"#))),
        ("a proxy that finds no server", Some((502, "", "<html>"))),
        ("a server that is being replaced", Some((503, "Retry-After: 60\r\n", "<html>"))),
        ("a network's own sign-in page", Some((302, "Location: https://portal.example.com/\r\n", ""))),
        ("a page where the answer should be", Some((200, "", "<html>welcome</html>"))),
        ("an answer without a claim", Some((200, "", r#"{"v":1}"#))),
        ("a server that does not answer in time", None),
    ];
    for (what, instead) in silences {
        let _home = crate::store::temp_home();
        let service = Service::start();
        let now = Utc::now();
        let automation = searching("claims-silent");
        sign_in();
        service.asked();
        match instead {
            Some((status, headers, body)) => service.instead(status, headers, body),
            None => service.kept.lock().unwrap().hangs = true,
        }
        let found = [ticket(7), ticket(8)];
        search(&automation, &found, now);
        assert!(runs(&automation).is_empty(), "{what}");
        assert_eq!(service.asked().len(), 1, "{what}: the second would wait as long for the same silence");
        assert!(notice(&automation).contains("cannot ask"), "{what}");
        search(&automation, &found, now + TimeDelta::minutes(15));
        search(&automation, &found, now + TimeDelta::minutes(29));
        assert!(runs(&automation).is_empty(), "{what}");
        search(&automation, &found, now + TimeDelta::minutes(34));
        let started = runs(&automation);
        assert_eq!(started.len(), 2, "{what}: an outage never stops an automation for good");
        assert!(started.iter().all(|run| run.ticket_note.as_deref() == Some(UNANSWERED)), "{what}");
        let waits = automation_store::load_seen(&automation.id).unwrap().unwrap().ticket_waits;
        assert_eq!(waits.notice(now + TimeDelta::minutes(34)), None, "{what}: nothing waits any more");
    }
}

#[test]
fn a_service_that_asks_for_patience_starts_nothing_however_long_that_lasts() {
    const LIMITED: &str = r#"{"error":"rate_limited"}"#;
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let at = |minutes: i64| now + TimeDelta::minutes(minutes);
    let automation = every_minute(searching("claims-busy"));
    sign_in();
    service.asked();
    let found = [ticket(7), ticket(8)];
    let asked_at = |minutes: i64| {
        search(&automation, &found, at(minutes));
        assert!(runs(&automation).is_empty(), "after {minutes} minutes: somebody else may have it");
        service.asked().len()
    };

    // Its own time is kept to, and one question of a poll is enough to know.
    service.instead(429, "Retry-After: 120\r\n", LIMITED);
    assert_eq!((asked_at(0), asked_at(1), asked_at(2), asked_at(3)), (1, 0, 1, 0));
    assert!(notice(&automation).starts_with("TerminalX asked about too many tickets at once. It asks about the rest at "));
    assert!((4..=64).all(|minutes| asked_at(minutes) <= 1), "an hour and more of it");
    // Without a time of its own: as long as for a ticket somebody has.
    service.instead(429, "", LIMITED);
    assert_eq!((asked_at(70), asked_at(74), asked_at(75)), (1, 0, 1));

    // A silence is ended by it, and another one begins from its start.
    service.instead(503, "", "<html>");
    assert_eq!((asked_at(80), asked_at(105)), (1, 1));
    service.instead(429, "Retry-After: 60\r\n", LIMITED);
    assert_eq!(asked_at(108), 1);
    service.instead(503, "", "<html>");
    assert_eq!((asked_at(111), asked_at(140)), (1, 1), "31 and 60 minutes after the first silence began");
    search(&automation, &found, at(141));
    let started = runs(&automation);
    assert_eq!(started.len(), 2);
    assert!(started.iter().all(|run| run.ticket_note.as_deref() == Some(UNANSWERED)));
}

#[test]
fn once_the_service_has_time_again_a_ticket_that_waited_for_it_starts_as_any_other() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = every_minute(searching("claims-busy-no-more"));
    sign_in();
    service.held_elsewhere(8);
    service.instead(429, "Retry-After: 60\r\n", r#"{"error":"rate_limited"}"#);
    search(&automation, &[ticket(7), ticket(8)], now);
    assert!(runs(&automation).is_empty());
    service.works_again();
    search(&automation, &[ticket(7), ticket(8)], now + TimeDelta::minutes(1));
    let started = runs(&automation);
    assert_eq!((started.len(), started[0].ticket_note.as_deref()), (1, None));
    assert!(service.holds(7));
    assert_eq!(notice(&automation), "#8: Another computer or cloud machine is working on this (Studio) since 2026-12-24 10:05 UTC.");
}

#[test]
fn an_unreachable_service_is_silence_and_an_answer_ends_the_waiting() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-unreachable");
    sign_in();
    asked_of("http://127.0.0.1:9", Duration::from_millis(400));
    search(&automation, &[ticket(7)], now);
    assert!(runs(&automation).is_empty());
    asked_of(&service.base, Duration::from_millis(400));
    search(&automation, &[ticket(7)], now + TimeDelta::minutes(5));
    assert!(runs(&automation)[0].ticket_note.is_none(), "it was asked for, and nobody has it");
    assert!(service.holds(7));
}

#[test]
fn the_half_hour_counts_one_silence_and_a_taken_ticket_waits_as_long_as_a_claim_lasts() {
    let now = Utc::now();
    let at = |minutes: i64| now + TimeDelta::minutes(minutes);
    let asking = Asking { stopped: Some(Stopped::Silent), interval: TimeDelta::minutes(5) };
    let mut waits = Waits::default();
    assert!(!waits.unanswered("a", &asking, at(0)));
    // Hours later it is another silence, not the end of the first one's half hour.
    assert!(!waits.unanswered("a", &asking, at(240)));
    assert!(!waits.unanswered("b", &asking, at(269)));
    assert!(waits.unanswered("b", &asking, at(270)));
    // An automation that polls less often than that still counts one silence.
    let hourly = Asking { stopped: Some(Stopped::Silent), interval: TimeDelta::minutes(60) };
    let mut waits = Waits::default();
    assert!(!waits.unanswered("a", &hourly, at(0)));
    assert!(waits.unanswered("a", &hourly, at(60)));

    let mut waits = Waits::default();
    waits.told_taken("a", "#1", Holder::default(), at(0));
    assert!(!waits.unanswered("a", &asking, at(20)));
    assert!(!waits.unanswered("a", &asking, at(60)), "the last anyone heard, somebody has it");
    assert!(waits.unanswered("a", &asking, now + LEASE));
}

/// What the service answers, word for word, with invented names: its own tests wrote these down.
#[test]
fn the_services_own_answers_are_read_as_they_are_meant() {
    let service = Service::start();
    let http = client(TIMEOUT);
    let (installation, wanted) = (client::Installation { id: "h".into(), label: "Desk".into() }, Ticket { repository: REPOSITORY.into(), issue: 7 });
    let answers = |status: u16, body: Value| service.instead(status, "", &if body.is_null() { String::new() } else { body.to_string() });
    let claimed = |status: u16, body: Value| {
        answers(status, body);
        http.claim("key", &installation, &wanted, None)
    };
    let id = "ticket_00000000-0000-4000-8000-000000000001";
    assert_eq!(claimed(200, json!({ "v": 1, "claim": { "id": id, "expiresAt": 1798292669044_i64 } })), Answer::Yes(Granted { id: id.into() }));
    let since = Some("2026-12-24T13:44:29.044Z".to_string());
    assert_eq!(
        claimed(409, json!({ "error": "ticket_taken", "holder": { "kind": "computer", "label": "Studio", "since": 1798119869044_i64, "sameOrganization": true } })),
        Answer::Taken(Holder { since: since.clone(), label: Some("Studio".into()) })
    );
    assert_eq!(
        claimed(409, json!({ "error": "ticket_taken", "holder": { "kind": "computer", "since": 1798119869044_i64, "sameOrganization": false } })),
        Answer::Taken(Holder { since, label: None })
    );
    assert_eq!(
        claimed(409, json!({ "error": "ticket_finished", "outcome": "done", "releasedAt": 1798119869524_i64 })),
        Answer::Finished { released_at: Some("2026-12-24T13:44:29.524Z".into()) }
    );
    assert_eq!(claimed(404, json!({ "error": "ticket_repository_unknown" })), Answer::NotShared { not_connected: true });
    assert_eq!(claimed(400, json!({ "error": "ticket_claims_invalid_request" })), Answer::NotShared { not_connected: false });

    answers(200, json!({ "v": 1, "claim": { "id": id, "expiresAt": 1798292669462_i64 } }));
    assert_eq!(http.renew("key", id), Answer::Yes(()));
    answers(404, json!({ "error": "ticket_claim_not_found" }));
    assert_eq!(http.renew("key", id), Answer::NotShared { not_connected: false }, "gone, which says nothing of the repository");
    answers(200, json!({ "v": 1 }));
    assert_eq!(http.release("key", id, Outcome::Done), Answer::Yes(()));

    let key = "tck_00000000-0000-4000-8000-000000000001.INVENTED-INVENTED-INVENTED-INVENTED-INVENT";
    answers(200, json!({ "v": 1, "key": key, "expiresAt": 1805895869698_i64 }));
    let Answer::Yes(made) = http.make_key("session", &installation) else { panic!("a key") };
    assert_eq!((made.key.as_str(), made.expires_at.map(stamp).as_deref()), (key, Some("2027-03-24T13:44:29.698Z")));
    answers(204, Value::Null);
    assert_eq!(http.forget_key("session", "h"), Answer::Yes(()));
    assert_eq!(service.asked().last().unwrap().path, "/v1/desktop/ticket-claim-keys");
}

// ------------------------------------------------------------------ holding it

#[test]
fn after_a_restart_the_same_installation_keeps_its_claim_and_renews_it_hourly() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-restart");
    sign_in();
    at_work(&automation, now);
    let held = ledger::entries()[0].claim_id.clone().unwrap();
    service.asked();
    // Everything a runtime that starts knows is what is on disk.
    look(now + TimeDelta::minutes(59));
    assert!(service.asked().is_empty());
    look(now + TimeDelta::minutes(61));
    look(now + TimeDelta::minutes(62));
    assert_eq!(service.paths(), [format!("/v1/desktop/ticket-claims/{held}/renew")]);
    let reference = crate::automations::issue_ref(&ticket(7));
    assert_eq!(claim(&key::KeyFile, TIMEOUT, &Ticket::of(&reference).unwrap(), None, now), Answer::Yes(Granted { id: held }), "asked again, it is the same claim");
}

#[test]
fn the_service_hears_how_the_work_ended() {
    for (status, outcome) in [
        (AutomationRunStatus::Completed, "done"),
        (AutomationRunStatus::Cancelled, "stopped"),
        (AutomationRunStatus::Failed, "failed"),
        (AutomationRunStatus::TimedOut, "failed"),
        (AutomationRunStatus::SkippedUnavailable, "failed"),
    ] {
        let _home = crate::store::temp_home();
        let service = Service::start();
        let now = Utc::now();
        let automation = searching("claims-ends");
        sign_in();
        let run = at_work(&automation, now);
        look(now);
        assert!(service.holds(7));
        ends(&run, status);
        look(now);
        assert_eq!(service.outcomes(), [outcome], "{status:?}");
        assert!(!service.holds(7) && ledger::entries().is_empty());
    }
}

#[test]
fn a_ticket_goes_back_only_after_this_computers_own_words_are_on_it() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-reports");
    sign_in();
    let run = at_work(&automation, now);
    let stands = |change: &dyn Fn(&mut AutomationRun)| {
        automation_store::replace_run(&automation.id, &run.run_id, |run| {
            change(run);
            Ok(())
        })
        .unwrap();
        look(now);
        service.holds(7)
    };
    assert!(stands(&|run| {
        run.status = AutomationRunStatus::Completed;
        run.ended_at = Some(index::now());
    }), "its comment is being written");
    assert!(!stands(&|run| run.reported = Some(crate::automations::AutomationReported::default())));

    // So with a pull request that merged: what is said of it comes first.
    let run = at_work(&automation, now);
    automation_store::replace_run(&automation.id, &run.run_id, |run| {
        run.awaits_pipeline = Some("merges".into());
        Ok(())
    })
    .unwrap();
    ends(&run, AutomationRunStatus::Completed);
    over(&automation.id, &run.run_id, Outcome::Merged);
    look(now);
    assert!(service.holds(7));
    crate::automations::forget_carried(&automation.id, &run.run_id);
    look(now);
    assert_eq!(service.outcomes(), ["done", "merged"]);
}

#[test]
fn a_ticket_autopilot_carries_is_held_until_its_pull_request_is_merged_or_closed() {
    for (state, reason, outcome) in [("merged", Value::Null, "merged"), ("needsYou", json!({ "kind": "pullRequestClosed" }), "closed")] {
        let _home = crate::store::temp_home();
        let service = Service::start();
        let now = Utc::now();
        // An event trigger, which reports nothing on GitHub issues: no test writes there.
        let automation = woken_by("claims-carried", json!({ "kind": "githubIssue", "repo": REPOSITORY }));
        sign_in();
        let run = at_work(&automation, now);
        session("session-7", now);
        crate::issue_pipeline::store::insert(&pipeline("carries", "working", true)).unwrap();
        automation_store::replace_run(&automation.id, &run.run_id, |run| {
            run.awaits_pipeline = Some("carries".into());
            Ok(())
        })
        .unwrap();
        ends(&run, AutomationRunStatus::Completed);
        for state in ["working", "readyToMerge", "needsYou"] {
            let mut waits = crate::issue_pipeline::store::get("carries").unwrap();
            waits.state = serde_json::from_value(json!(state)).unwrap();
            crate::issue_pipeline::store::commit(&mut waits).unwrap();
            settle_carried_runs(&host(), now).unwrap();
            look(now);
            assert!(service.holds(7), "its pull request may still merge: {state}");
        }
        let mut value = serde_json::to_value(crate::issue_pipeline::store::get("carries").unwrap()).unwrap();
        value["state"] = json!(state);
        value["reason"] = reason;
        crate::issue_pipeline::store::commit(&mut serde_json::from_value(value).unwrap()).unwrap();
        settle_carried_runs(&host(), now).unwrap();
        look(now);
        assert_eq!(service.outcomes(), [outcome]);
        assert!(ledger::entries().is_empty());
    }
}

#[test]
fn a_parked_ticket_is_given_back_and_taken_again_when_somebody_answers() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-parked");
    sign_in();
    let run = at_work(&automation, now);
    session("session-7", now);
    crate::issue_pipeline::store::insert(&pipeline("parks", "needsYou", false)).unwrap();
    automation_store::replace_run(&automation.id, &run.run_id, |run| {
        run.awaits_pipeline = Some("parks".into());
        Ok(())
    })
    .unwrap();
    ends(&run, AutomationRunStatus::Completed);
    look(now);
    assert!(!service.holds(7), "here too it may start again");
    assert_eq!(service.outcomes(), ["stopped"], "a person is asked here, so nobody else starts it meanwhile");
    service.asked();
    look(now);
    assert!(service.asked().is_empty(), "said once");
    let mut resumed = crate::issue_pipeline::store::get("parks").unwrap();
    resumed.state = crate::issue_pipeline::State::Working;
    crate::issue_pipeline::store::commit(&mut resumed).unwrap();
    look(now);
    assert!(service.holds(7));
}

#[test]
fn a_ticket_whose_first_turn_was_cut_off_is_open_to_others() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-cut-off-turn");
    sign_in();
    let run = at_work(&automation, now);
    session("session-7", now);
    crate::issue_pipeline::store::insert(&pipeline("cut-off", "working", false)).unwrap();
    automation_store::replace_run(&automation.id, &run.run_id, |run| {
        run.awaits_pipeline = Some("cut-off".into());
        Ok(())
    })
    .unwrap();
    look(now);
    assert!(service.holds(7));
    ends(&run, AutomationRunStatus::Failed);
    look(now);
    assert_eq!(service.outcomes(), ["failed"], "nobody is asked about it, and nobody is at it");
}

#[test]
fn a_ticket_whose_agent_a_person_stopped_starts_nowhere_else() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-stopped-by-hand");
    sign_in();
    let run = at_work(&automation, now);
    session("session-7", now);
    // Stopping the agent tells the automation. Its pipeline goes on saying that it works.
    crate::issue_pipeline::store::insert(&pipeline("stopped-by-hand", "working", false)).unwrap();
    automation_store::replace_run(&automation.id, &run.run_id, |run| {
        run.awaits_pipeline = Some("stopped-by-hand".into());
        Ok(())
    })
    .unwrap();
    look(now);
    ends(&run, AutomationRunStatus::Cancelled);
    look(now + TimeDelta::minutes(2));
    assert_eq!(service.outcomes(), ["stopped"]);
}

#[test]
fn a_ticket_whose_automation_was_turned_off_before_an_agent_started_is_open_to_others() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-turned-off-first");
    sign_in();
    let run = at_work(&automation, now);
    automation_store::replace_run(&automation.id, &run.run_id, |run| {
        (run.session_id, run.tab_id) = (None, None);
        Ok(())
    })
    .unwrap();
    look(now);
    ends(&run, AutomationRunStatus::Cancelled);
    look(now);
    assert_eq!(service.outcomes(), ["failed"], "nobody worked on it");
}

/// `failed` hands the ticket to the next one at once: right for a computer that could not work on it, not for hours of work.
#[test]
fn what_an_agent_worked_on_is_not_given_to_the_next_one() {
    let long = |run: &mut AutomationRun| run.status = AutomationRunStatus::Running;
    let waits_for_a_sign_in = |run: &mut AutomationRun| run.status = AutomationRunStatus::Pending;
    let only_the_background_goes_on = |run: &mut AutomationRun| run.deferred_completion = Some(crate::automations::DeferredCompletion { message: None, turn_generation: None, quiet_since: None });
    type Stands<'a> = &'a dyn Fn(&mut AutomationRun);
    let cases: [(&str, Stands, i64, &str); 4] = [
        ("cut off after a few minutes", &long, 9, "failed"),
        ("at work for longer", &long, 11, "stopped"),
        ("an hour without a turn", &waits_for_a_sign_in, 60, "failed"),
        ("its first turn done", &only_the_background_goes_on, 1, "stopped"),
    ];
    for (what, stands, minutes, outcome) in cases {
        let _home = crate::store::temp_home();
        let service = Service::start();
        let now = Utc::now();
        let automation = searching("claims-worked");
        sign_in();
        let run = at_work(&automation, now);
        automation_store::replace_run(&automation.id, &run.run_id, |run| {
            stands(run);
            Ok(())
        })
        .unwrap();
        look(now + TimeDelta::minutes(minutes));
        assert!(service.holds(7), "{what}");
        ends(&run, AutomationRunStatus::TimedOut);
        look(now + TimeDelta::minutes(minutes));
        assert_eq!(service.outcomes(), [outcome], "{what}");
        assert_eq!(runs(&automation)[0].status, AutomationRunStatus::TimedOut, "{what}: here it says what happened");
    }
}

#[test]
fn a_run_cut_off_by_a_crash_counts_no_night_as_work() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-crash");
    sign_in();
    // Seen a minute into its turn. The app starts again the next morning, and only then the run ends.
    let run = at_work(&automation, now);
    look(now + TimeDelta::minutes(1));
    ends(&run, AutomationRunStatus::Failed);
    look(now + TimeDelta::hours(14));
    assert_eq!(service.outcomes(), ["failed"]);
}

#[test]
fn a_ticket_two_runs_here_work_on_goes_back_with_the_last() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-shared");
    sign_in();
    let (one, other) = (at_work(&automation, now), at_work(&automation, now));
    ends(&one, AutomationRunStatus::Completed);
    look(now);
    assert!(service.holds(7) && service.outcomes().is_empty());
    ends(&other, AutomationRunStatus::Cancelled);
    look(now);
    assert_eq!(service.outcomes(), ["stopped"]);
}

#[test]
fn what_was_not_told_is_told_later_until_the_claim_ends_by_itself() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-retry");
    sign_in();
    let run = at_work(&automation, now);
    ends(&run, AutomationRunStatus::Completed);
    service.asked();
    service.instead(503, "", "");
    look(now);
    look(now + TimeDelta::seconds(30));
    assert_eq!(service.asked().len(), 1, "after a while, not on every look");
    service.works_again();
    look(now + TimeDelta::minutes(2));
    assert_eq!(service.outcomes(), ["done"]);

    let run = at_work(&automation, now);
    ends(&run, AutomationRunStatus::Completed);
    std::fs::remove_file(key_path()).unwrap();
    look(now + TimeDelta::hours(47));
    assert_eq!(ledger::entries().len(), 1, "signed out: it may still be told");
    look(now + TimeDelta::hours(49));
    assert!(ledger::entries().is_empty(), "there is nothing left to give back");
}

#[test]
fn a_claim_that_lapsed_is_asked_for_again_and_one_somebody_took_meanwhile_is_said_on_the_run() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-lapsed");
    sign_in();
    let run = at_work(&automation, now);
    // Asleep for three days: the service gave the ticket up, and nobody took it.
    service.freed(7);
    look(now + TimeDelta::days(3));
    assert!(service.holds(7));
    service.freed(7);
    service.held_elsewhere(7);
    let told = std::cell::Cell::new(0);
    look_after(&key::KeyFile, Whose::All, now + TimeDelta::days(6), &|_| told.set(told.get() + 1));
    let noted = runs(&automation).into_iter().find(|value| value.run_id == run.run_id).unwrap();
    assert!(noted.ticket_note.unwrap().starts_with(TAKEN));
    assert_eq!((noted.status, told.get()), (AutomationRunStatus::Running, 1), "the person decides which one stops");
    service.asked();
    look(now + TimeDelta::days(7));
    assert!(service.asked().is_empty(), "it is not asked for a second time");
    ends(&run, AutomationRunStatus::Completed);
    look(now + TimeDelta::days(7));
    assert!(service.holds(7) && service.outcomes().is_empty(), "what somebody else holds is not given back from here");
}

#[test]
fn a_ticket_started_in_an_outage_is_claimed_once_the_service_answers() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-late");
    sign_in();
    service.instead(500, "", "");
    let mut waits = Waits::default();
    assert!(matches!(ask_for_it(&mut waits, now - PATIENCE), Taking::Later));
    let Taking::Start(leave) = ask_for_it(&mut waits, now) else { panic!("half an hour is enough") };
    let run = automation_store::insert_run(crate::automations::new_run(&automation.id, AutomationTrigger::Issue, None, AutomationRunStatus::Running)).unwrap();
    assert!(leave.tie(&automation.id, run).ticket_note.is_some());
    service.works_again();
    look(now);
    assert!(service.holds(7));
}

#[test]
fn a_claim_cut_off_before_its_run_existed_goes_back_and_so_does_a_deleted_automations() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-cut-off");
    sign_in();
    assert!(matches!(ask_for_it(&mut Waits::default(), now), Taking::Start(_)));
    look(now + TimeDelta::minutes(5));
    assert!(service.holds(7), "it may still be starting");
    look(now + TimeDelta::minutes(16));
    assert_eq!(service.outcomes(), ["failed"]);

    at_work(&automation, now);
    automation_store::remove(&automation.id).unwrap();
    look(now);
    assert_eq!(service.outcomes(), ["failed", "stopped"]);
}

#[test]
fn claims_kept_at_the_same_moment_are_all_kept() {
    let _home = crate::store::temp_home();
    std::thread::scope(|scope| {
        for issue in 1..=8 {
            scope.spawn(move || ledger::add(&Ticket { repository: REPOSITORY.into(), issue }, Some(format!("claim-{issue}")), false, Utc::now()).unwrap());
        }
    });
    let mut kept: Vec<u64> = ledger::entries().into_iter().map(|entry| entry.ticket.issue).collect();
    kept.sort();
    assert_eq!(kept, (1..=8).collect::<Vec<_>>());
}

// ------------------------------------------------------------------ by hand

#[cfg(feature = "desktop")]
#[test]
fn a_person_is_told_who_has_a_ticket_and_decides() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    searching("claims-by-hand");
    sign_in();
    let reference = crate::automations::issue_ref(&ticket(7));
    service.held_elsewhere(7);
    let holder = take_by_hand(&key::KeyFile, &reference, now).unwrap();
    assert_eq!(holder.words(), "Another computer or cloud machine is working on this (Studio) since 2026-12-24 10:05 UTC.");
    assert!(ledger::entries().is_empty());
    service.freed(7);
    for silence in [500, 404, 401] {
        service.instead(silence, "", "");
        assert_eq!(take_by_hand(&key::KeyFile, &reference, now), None, "nothing but an answer that somebody has it holds a person up");
    }
}

#[cfg(feature = "desktop")]
#[test]
fn a_ticket_taken_by_hand_is_held_while_a_session_works_on_it() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    searching("claims-hand-held");
    sign_in();
    let reference = crate::automations::issue_ref(&ticket(7));
    let taken = || assert_eq!(take_by_hand(&key::KeyFile, &reference, now), None);

    taken();
    taken();
    assert_eq!(ledger::entries().len(), 1, "started again, it is the same work");
    look(now + TimeDelta::minutes(5));
    assert!(service.holds(7), "its session is being made");
    look(now + TimeDelta::minutes(16));
    assert_eq!(service.outcomes(), ["failed"], "M1: no session came, so others may have it");

    taken();
    session("by-hand", now + TimeDelta::minutes(20));
    look(now + TimeDelta::hours(20));
    assert!(service.holds(7));
    // Left alone for a day it holds up nobody, and work that goes on takes it again.
    look(now + TimeDelta::hours(26));
    assert!(!service.holds(7));
    index::update(|sessions| {
        sessions[0].modified = stamp(now + TimeDelta::hours(27));
        Ok(())
    })
    .unwrap();
    look(now + TimeDelta::hours(27));
    assert!(service.holds(7));
    let mut merged = pipeline("by-hand", "merged", true);
    merged.created = stamp(now + TimeDelta::minutes(21));
    crate::issue_pipeline::store::insert(&merged).unwrap();
    look(now + TimeDelta::hours(27));
    assert_eq!(service.outcomes().last().unwrap(), "merged");
    assert!(ledger::entries().is_empty());
}

#[cfg(feature = "desktop")]
#[test]
fn m1_a_session_put_away_was_stopped_and_one_that_never_came_has_failed() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    searching("claims-hand-m1");
    sign_in();
    let reference = crate::automations::issue_ref(&ticket(7));
    let ends = |away: &dyn Fn()| {
        assert_eq!(take_by_hand(&key::KeyFile, &reference, now), None);
        session("m1", now);
        look(now + TimeDelta::minutes(1));
        assert!(service.holds(7));
        away();
        look(now + TimeDelta::minutes(16));
        service.outcomes().pop().unwrap()
    };
    let archived = ends(&|| {
        index::update(|sessions| {
            sessions[0].archived = true;
            Ok(())
        })
        .unwrap()
    });
    let forget_all = || {
        index::update(|sessions| {
            sessions.clear();
            Ok(())
        })
        .unwrap()
    };
    forget_all();
    // Nothing on the disk says any more that there was one.
    let deleted = ends(&forget_all);
    assert_eq!((archived.as_str(), deleted.as_str()), ("stopped", "stopped"));

    // One put away before the ticket was taken again is not the one that should have come.
    session("m1-before", now - TimeDelta::hours(1));
    index::update(|sessions| {
        sessions[0].archived = true;
        Ok(())
    })
    .unwrap();
    assert_eq!(take_by_hand(&key::KeyFile, &reference, now), None);
    look(now + TimeDelta::minutes(16));
    assert_eq!(service.outcomes().pop().unwrap(), "failed");
}

// ------------------------------------------------------------------ the key

#[test]
fn l1_a_key_that_came_while_the_old_one_was_refused_is_used_at_once() {
    let _home = crate::store::temp_home();
    let _service = Service::start();
    searching("claims-key-l1");
    sign_in();
    let old = key::load().unwrap().key;
    Keeper::default().look(Some("user-2"), || Some("session-2".into()), Utc::now());
    let new = key::load().unwrap().key;
    assert_ne!(old, new);
    assert_eq!(key::KeyFile.refused(&old).as_deref(), Some(new.as_str()));
    assert!(!ledger::key_refused());
    assert_eq!(key::KeyFile.refused(&new), None);
    assert!(ledger::key_refused() && !key_path().exists());
}

#[test]
fn l2_a_sign_in_that_ran_out_is_said_on_every_run_until_there_is_a_key_again() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    searching("claims-key-l2");
    sign_in();
    let note = || match ask_for_it(&mut Waits::default(), now) {
        Taking::Start(leave) => leave.note,
        other => panic!("it starts: {other:?}"),
    };
    service.instead(401, "", r#"{"error":"unauthorized"}"#);
    // The second one has no key to ask with any more.
    assert_eq!((note(), note()), (Some(SIGN_IN_RAN_OUT), Some(SIGN_IN_RAN_OUT)));
    service.works_again();
    sign_in();
    assert_eq!(note(), None);
    // Signing out is no surprise to whoever does it.
    forget_after_refusal(&service);
    assert_eq!(note(), None);
}

#[test]
fn l19_a_key_past_its_date_has_run_out_and_one_nobody_wants_is_not_missed() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    searching("claims-key-l19");
    sign_in();
    let note = || match ask_for_it(&mut Waits::default(), now) {
        Taking::Start(leave) => leave.note,
        other => panic!("it starts: {other:?}"),
    };
    let mut saved: Value = serde_json::from_slice(&std::fs::read(key_path()).unwrap()).unwrap();
    saved["expiresAt"] = json!(stamp(now - TimeDelta::minutes(1)));
    std::fs::write(key_path(), saved.to_string()).unwrap();
    service.asked();
    assert_eq!(note(), Some(SIGN_IN_RAN_OUT));
    assert!(service.asked().is_empty(), "a key past its date is not offered");

    // Refused, and its file gone with that. Then nobody is signed in here any more, by their own choice.
    assert_eq!(key::KeyFile.refused("key-1"), None);
    assert_eq!(note(), Some(SIGN_IN_RAN_OUT));
    Keeper::default().look(None, || None, now);
    assert_eq!(note(), None);
}

/// The key is refused, and then the person signs out.
fn forget_after_refusal(service: &Service) {
    service.instead(401, "", r#"{"error":"unauthorized"}"#);
    let refused = key::load().unwrap().key;
    assert_eq!(key::KeyFile.refused(&refused), None);
    service.works_again();
    key::forget(None, Duration::from_secs(1));
}

#[test]
fn the_key_is_there_while_it_is_of_use_and_only_then() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let mut keeper = Keeper::default();
    let mut look = |user: Option<&str>, now| keeper.look(user, || Some("session-1".into()), now);
    look(Some("user-1"), now);
    assert!(!key_path().exists() && service.asked().is_empty(), "no automation starts from GitHub issues");
    let mut automation = searching("claims-key");
    look(None, now);
    assert!(service.asked().is_empty(), "nobody is signed in");

    look(Some("user-1"), now);
    look(Some("user-1"), now + TimeDelta::days(29));
    assert_eq!(service.asked().len(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&key_path()), mode(key_path().parent().unwrap())), (0o600, 0o700));
    }
    assert_eq!(key::load().unwrap().key, "key-1");
    look(Some("user-1"), now + TimeDelta::days(31));
    assert_eq!(key::load().unwrap().key, "key-2", "replaced long before it expires");
    look(Some("user-2"), now + TimeDelta::days(31));
    assert_eq!(key::load().unwrap().user_id, "user-2", "another person gets another");

    service.asked();
    automation.enabled = false;
    automation_store::save(std::slice::from_ref(&automation)).unwrap();
    look(Some("user-2"), now + TimeDelta::days(31));
    let asked = service.asked();
    assert_eq!((asked[0].method.as_str(), asked[0].path.as_str()), ("DELETE", "/v1/desktop/ticket-claim-keys"));
    assert_eq!(asked[0].body, json!({ "v": 1, "holderId": ledger::installation().unwrap().id }));
    assert!(!key_path().exists());
}

#[test]
fn a_search_switched_on_a_moment_ago_lets_the_key_come_first() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let mut automation = searching("claims-key-gap");
    automation.modified = stamp(now);
    automation_store::save(std::slice::from_ref(&automation)).unwrap();
    assert!(!key_is_coming(&automation, now), "nobody ever signed in here, so nothing waits");
    crate::store::write_json(&crate::store::root().unwrap().join("account.json"), &json!({ "userId": "user-1", "email": "", "displayName": "", "bindingGeneration": 1 })).unwrap();
    search(&automation, &[ticket(7)], now);
    assert!(runs(&automation).is_empty() && service.asked().is_empty());
    assert!(automation_store::load_seen(&automation.id).unwrap().is_none(), "it has not polled, so the next tick does");
    sign_in();
    search(&automation, &[ticket(7)], now + TimeDelta::seconds(30));
    assert_eq!(runs(&automation).len(), 1);
    assert!(service.holds(7));
    // A key that does not come, from a server without the route say, holds nothing up for longer.
    std::fs::remove_file(key_path()).unwrap();
    assert!(key_is_coming(&automation, now + TimeDelta::seconds(59)));
    assert!(!key_is_coming(&automation, now + TimeDelta::seconds(60)));
}

#[test]
fn a_server_without_keys_is_asked_less_and_less_often() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    searching("claims-no-keys");
    service.instead(404, "", "");
    let mut keeper = Keeper::default();
    for minute in 0..60 {
        keeper.look(Some("user-1"), || Some("session-1".into()), now + TimeDelta::minutes(minute));
    }
    assert_eq!(service.asked().len(), 6, "after 1, 2, 4, 8, 16 and 32 minutes");
    assert!(!key_path().exists());
}

#[test]
fn a_duty_answers_a_ticket_and_does_not_take_it() {
    let _home = crate::store::temp_home();
    let mut automation = searching("claims-duty");
    assert!(starts_from_github_issues());
    automation.unknown.insert(crate::bots::duties::AUTOMATION_KEY.into(), json!({}));
    automation_store::save(std::slice::from_ref(&automation)).unwrap();
    assert!(!starts_from_github_issues());
}

// ------------------------------------------------------------------ after a restart

fn asks_whether_ours(run: &AutomationRun, since: DateTime<Utc>, now: DateTime<Utc>) -> Ours {
    still_ours(&key::KeyFile, &run.automation_id, &run.run_id, since, now)
}

#[test]
fn work_cut_off_goes_on_once_its_claim_is_renewed_or_taken_anew() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-restart");
    sign_in();
    let run = at_work(&automation, now);
    service.asked();
    assert_eq!(asks_whether_ours(&run, now, now + TimeDelta::minutes(5)), Ours::Yes);
    assert!(service.paths().last().unwrap().ends_with("/renew"), "asked, however short the restart was");
    // Down for three days, and nobody took it meanwhile.
    service.freed(7);
    let later = now + TimeDelta::days(3);
    assert_eq!(asks_whether_ours(&run, later, later), Ours::Yes);
    assert!(service.holds(7));
}

#[test]
fn work_cut_off_ends_when_somebody_else_took_its_ticket_meanwhile() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-restart-lost");
    sign_in();
    let run = at_work(&automation, now);
    service.freed(7);
    service.held_elsewhere(7);
    let later = now + TimeDelta::days(3);
    let lost = |answer: Ours| matches!(answer, Ours::Lost(words) if words.starts_with(TAKEN));
    assert!(lost(asks_whether_ours(&run, later, later)));
    // The look beside it may have heard so first. The answer is the same.
    assert!(lost(asks_whether_ours(&run, later, later)));
    ends(&run, AutomationRunStatus::Failed);
    look(later);
    assert!(service.outcomes().is_empty(), "what somebody else holds is not given back from here");
}

#[test]
fn a_silent_service_holds_up_only_a_claim_that_may_have_lapsed() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-restart-silent");
    sign_in();
    let run = at_work(&automation, now);
    service.instead(503, "", "{}");
    // A reboot with the network not up yet: nobody else can have it.
    assert_eq!(asks_whether_ours(&run, now, now + TimeDelta::hours(47)), Ours::Yes);
    let since = now + TimeDelta::hours(49);
    assert_eq!(asks_whether_ours(&run, since, since), Ours::Later);
    assert_eq!(asks_whether_ours(&run, since, since + TimeDelta::minutes(29)), Ours::Later);
    assert!(runs(&automation)[0].ticket_note.is_none());
    assert_eq!(asks_whether_ours(&run, since, since + TimeDelta::minutes(30)), Ours::Yes);
    assert_eq!(runs(&automation)[0].ticket_note.as_deref(), Some(UNANSWERED));
}

/// The key ran out while the computer was away, and no new one can be made yet.
#[test]
fn a_key_that_ran_out_says_nothing_about_a_claim_that_may_have_lapsed() {
    let _home = crate::store::temp_home();
    let _service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-restart-signed-out");
    sign_in();
    let run = at_work(&automation, now);
    std::fs::remove_file(key_path()).unwrap();
    assert_eq!(asks_whether_ours(&run, now, now + TimeDelta::hours(47)), Ours::Yes);
    let since = now + TimeDelta::hours(49);
    assert_eq!(asks_whether_ours(&run, since, since), Ours::Later);
    assert!(runs(&automation)[0].ticket_note.is_none());
    assert_eq!(asks_whether_ours(&run, since, since + TimeDelta::minutes(30)), Ours::Yes);
    assert_eq!(runs(&automation)[0].ticket_note.as_deref(), Some(UNANSWERED));
}

#[test]
fn work_that_never_had_a_claim_goes_on_unasked() {
    let _home = crate::store::temp_home();
    let service = Service::start();
    let now = Utc::now();
    let automation = searching("claims-restart-none");
    let run = automation_store::insert_run(crate::automations::new_run(&automation.id, AutomationTrigger::Issue, None, AutomationRunStatus::Running)).unwrap();
    assert_eq!(asks_whether_ours(&run, now, now), Ours::Yes);
    assert!(service.asked().is_empty());
}
