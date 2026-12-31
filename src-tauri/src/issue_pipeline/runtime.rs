//! The pipeline in a cloud workspace's runtime (`terminalx-serve`): the same
//! engine as on the desktop, moved by the same turn ends, with nobody's
//! window open. A desktop that attaches reads and steers it over the
//! workspace RPC (`pipeline/1`); it never needs one to carry on.

use std::sync::{Arc, OnceLock};

use crate::sink::SessionObserver;

use super::host::LocalHost;
use super::{awake, engine, store};

/// The runtime's session observer. It is built before the session manager
/// (which takes it) and given its host once the manager and the agent tabs
/// exist; until then, and in a runtime that serves no agent tabs, a turn
/// ending moves nothing.
#[derive(Default)]
pub struct RuntimeObserver {
    host: OnceLock<Arc<LocalHost>>,
    local_automations: OnceLock<crate::automations::RuntimeHost>,
    /// The steps this observer started, for a test to wait out before its
    /// store goes: a step goes on after it first announces a change (it may
    /// release the tabs and write again), and a test's store is the process's.
    #[cfg(test)]
    started: std::sync::Mutex<Vec<std::thread::JoinHandle<()>>>,
}

impl RuntimeObserver {
    pub fn attach(&self, host: Arc<LocalHost>) {
        let _ = self.host.set(host);
    }

    pub fn attach_local_automations(&self, host: crate::automations::RuntimeHost) {
        let _ = self.local_automations.set(host);
    }

    fn spawn_off_thread(&self, host: Arc<LocalHost>, work: impl FnOnce(&LocalHost) + Send + 'static) {
        let spawned = std::thread::Builder::new().name("issue-pipeline".into()).spawn(crate::github_process::queued(move || work(&host)));
        self.started(spawned);
    }

    fn off_thread(&self, session_id: &str, tab_id: &str, work: impl FnOnce(&LocalHost) + Send + 'static) {
        let Some(host) = self.host.get().cloned() else {
            return;
        };
        if !store::takes_part(session_id, tab_id) {
            return;
        }
        self.spawn_off_thread(host, work);
    }

    fn started(&self, spawned: std::io::Result<std::thread::JoinHandle<()>>) {
        #[cfg(test)]
        if let Ok(handle) = spawned {
            self.started.lock().unwrap().push(handle);
        }
        #[cfg(not(test))]
        drop(spawned);
    }

    /// Wait for every step this observer started to end, those they lead to included.
    #[cfg(test)]
    fn finish_started(&self) {
        loop {
            let Some(handle) = self.started.lock().unwrap().pop() else { return };
            handle.join().unwrap();
        }
    }
}

impl SessionObserver for RuntimeObserver {
    fn automation_running(&self, session_id: &str, tab_id: &str) {
        if let Some(host) = self.local_automations.get() {
            crate::automations::mark_running_from_hook(host, session_id, tab_id);
        }
    }

    fn automation_completed(&self, session_id: &str, tab_id: &str, final_message: Option<String>, generation: u64) {
        if let Some(host) = self.local_automations.get() {
            crate::automations::complete_from_turn(host, session_id, tab_id, final_message.clone(), generation);
        }
        let Some(host) = self.host.get().cloned() else {
            return;
        };
        let (takes_part, waited_on) = store::tab_participation(session_id, tab_id);
        if !waited_on {
            // No pipeline waits for it: a worker that owes its lead a report is held to that instead.
            if crate::worker_report::expected(session_id, tab_id) {
                let (session, tab, message) = (session_id.to_string(), tab_id.to_string(), final_message.clone());
                let host_for_report = host.clone();
                let spawned = std::thread::Builder::new().name("worker-report".into()).spawn(move || host_for_report.worker_turn_completed(&session, &tab, message.as_deref()));
                self.started(spawned);
            } else {
                host.turn_ended_unowed(session_id, final_message.as_deref());
            }
        }
        // One on standby hears of it as well.
        if takes_part {
            let (session, tab) = (session_id.to_string(), tab_id.to_string());
            self.spawn_off_thread(host, move |host| engine::turn_completed(host, &session, &tab, final_message.as_deref()));
        }
    }

    fn automation_failed(&self, session_id: &str, tab_id: &str, message: &str) {
        awake::beat();
        // The computer slept since it started: the turn may be taken up again,
        // which is known only once the pipeline has looked at it.
        if let (Some(host), Some(app)) = (
            self.host.get().cloned(),
            self.local_automations.get().filter(|_| awake::wakes() > 0).cloned(),
        ) {
            if store::takes_part(session_id, tab_id) {
                let (session, tab, detail) = (session_id.to_string(), tab_id.to_string(), message.to_string());
                return self.spawn_off_thread(host, move |host| {
                    use crate::automations::{taken_up, ticket_claims};
                    let step = || {
                        if ticket_claims::asks() { return engine::turn_failed_or_slept(host, &session, &tab, &detail); }
                        engine::turn_failed(host, &session, &tab, &detail);
                        false
                    };
                    taken_up::turn_failed(&app, &session, &tab, &detail, step, taken_up::ask_about);
                });
            }
        }
        if let Some(host) = self.local_automations.get() {
            crate::automations::fail_from_hook(host, session_id, tab_id, message);
        }
        let (session, tab) = (session_id.to_string(), tab_id.to_string());
        let detail = message.to_string();
        self.off_thread(session_id, tab_id, move |host| engine::turn_failed(host, &session, &tab, &detail));
    }

    fn automation_execution_lost(&self, session_id: &str, tab_id: &str, message: &str) {
        if let Some(host) = self.local_automations.get() {
            crate::automations::fail_from_hook(host, session_id, tab_id, message);
        }
    }

    fn automation_cancelled(&self, session_id: &str, tab_id: &str, message: &str) {
        if let Some(host) = self.local_automations.get() {
            crate::automations::cancel_from_hook(host, session_id, tab_id, message);
        }
    }

    /// Off the sender's thread, which may hold the checkout's admission or a
    /// pipeline's own step: the answer is taken once that step is done.
    fn answered(&self, session_id: &str, tab_id: &str) {
        let (session, tab) = (session_id.to_string(), tab_id.to_string());
        self.off_thread(session_id, tab_id, move |host| {
            crate::automations::taken_up::person_wrote(&session, &tab);
            engine::answered(host, &session, &tab);
        });
    }

    fn turn_started(&self, session_id: &str, tab_id: &str) {
        let (session, tab) = (session_id.to_string(), tab_id.to_string());
        self.off_thread(session_id, tab_id, move |host| engine::author_started(host, &session, &tab));
    }

    fn person_sent(&self, session_id: &str, tab_id: &str) {
        let (session, tab) = (session_id.to_string(), tab_id.to_string());
        self.off_thread(session_id, tab_id, move |host| engine::person_sent(host, &session, &tab));
    }

    fn message_held(&self, session_id: &str, tab_id: &str, why: &str) {
        if let Some(host) = self.local_automations.get() {
            crate::automations::message_held(host, session_id, tab_id, why);
        }
        let (session, tab, why) = (session_id.to_string(), tab_id.to_string(), why.to_string());
        self.off_thread(session_id, tab_id, move |host| engine::message_held(host, &session, &tab, &why));
    }
}

/// What the pipelines of a workspace that is put to sleep need of it.
pub struct Sleeper {
    /// The workspace is about to be stopped: nothing new is looked at.
    pub stopping: awake::Holding,
    /// It was suspended with its memory and carries on: whatever was held
    /// back for the stop may go on.
    pub woke: Arc<dyn Fn() + Send + Sync>,
}

/// How often the runtime looks whether the workspace has slept.
const BEAT_EVERY: std::time::Duration = std::time::Duration::from_secs(5);

/// Pick up the workspace's pipelines where they were and watch the pull
/// requests they wait on. `interrupted` are the agent tabs that were in a
/// turn when the previous runtime process ended.
pub fn start(host: Arc<LocalHost>, interrupted: Vec<(String, String)>, sleeper: Sleeper) {
    // Before anything asks how long a pipeline has waited.
    awake::begin(sleeper.stopping.clone());
    super::locks::began();
    let spawned = std::thread::Builder::new().name("issue-pipeline-poll".into()).spawn(move || {
        engine::ticket_woke(&*host);
        engine::resume(&*host, &interrupted);
        // A ticket's workspace is woken because its checks finished: they are
        // looked at now, not after the first pause.
        if crate::issue_pipeline::store::list().is_ok_and(|pipelines| pipelines.iter().any(|pipeline| pipeline.ticket_run.is_some())) {
            engine::poll(&*host);
        }
        let mut wakes = awake::wakes();
        let mut polled = std::time::Instant::now();
        loop {
            awake::watch(BEAT_EVERY);
            let seen = awake::wakes();
            let woke = seen != wakes;
            wakes = seen;
            if woke {
                (sleeper.woke)();
                engine::ticket_woke(&*host);
            }
            // The last checkpoint is being taken, or was: a step that began
            // now would be cut off by the stop.
            if (sleeper.stopping)() || !(woke || polled.elapsed() >= engine::POLL_EVERY) {
                continue;
            }
            engine::poll(&*host);
            polled = std::time::Instant::now();
        }
    });
    if let Err(error) = spawned {
        log::error!("start the issue pipeline poller: {error}");
    }
}

/// A new local owner means the old process really ended. Reopening a window
/// never enters this path. Preserve interrupted work for explicit recovery.
/// `handed_over`: this runtime took over from the one it replaced (#765), so
/// nothing it ran was cut short and every pipeline goes on where it was.
/// `taken_up`: the pipelines of tickets, which go on without a person once it
/// is known that their ticket is still this computer's (`automations::taken_up`).
pub(crate) fn start_local(host: Arc<LocalHost>, handed_over: bool, taken_up: &std::collections::HashSet<String>) {
    if handed_over { engine::handed_over(&*host) } else {
        super::locks::began();
        engine::recover_except(&*host, taken_up);
    }
    awake::begin_on_a_computer();
    let watched = std::thread::Builder::new().name("local-awake".into()).spawn(|| loop {
        std::thread::sleep(BEAT_EVERY);
        awake::beat();
    });
    if let Err(error) = watched { log::warn!("watch whether this computer sleeps: {error}"); }
    let spawned = std::thread::Builder::new().name("local-issue-pipeline-poll".into()).spawn(move || loop {
        std::thread::sleep(engine::POLL_EVERY);
        engine::poll(&*host);
    });
    if let Err(error) = spawned { log::error!("start local issue pipeline poller: {error}"); }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;
    use crate::issue_pipeline::{Pipeline, SessionRef, Stage, State, StopReason};
    use crate::sink::{BroadcastSink, EventSink};
    use crate::store::index::IssueRef;

    fn pipeline() -> Pipeline {
        Pipeline {
            id: "p1".into(),
            project_path: "/workspace".into(),
            issue: Some(IssueRef { provider: "github".into(), id: "433".into(), identifier: "#433".into(), title: "Pipeline".into(), url: "https://github.com/acme/api/issues/433".into() }),
            branch: "raccoon/433".into(),
            author: SessionRef { session_id: "author".into(), tab_id: "t1".into() },
            reviewer: None,
            resolver: None,
            resolution: None,
            interrupted_resolution: None,
            preserve_resolution_edits: false,
            author_followed: false,
            standby: false,
            standby_from: None,
            came_up_empty: false,
            told: Vec::new(),
            resolutions: 0,
            resolve_conflicts: false,
            auto_merge: false,
            trial: None,
            fix_checks: false,
            ci_fix: None,
            cloud: true,
            ticket_run: None,
            continued: 0,
            issue_body: None,
            task: None,
            stopped: false,
            stage: Stage::Work,
            state: State::Working,
            reason: None,
            note: None,
            answered: None,
            pr: None,
            round: 0,
            max_rounds: 3,
            review_commit: None,
            review_requested_at: None,
            merge_check: None,
            review_pending_since: None,
            findings_sent_round: 0,
            mended_round: 0,
            person_spoke: false,
            follow_up: None,
            moved_reviews: 0,
            head_wait: None,
            verdict: None,
            failed_local_checks: Vec::new(),
        local_check: None,
        quiet_apps: None,
        base_moved: None,
        checking_locally: false,
            security_areas: Vec::new(),
            summary: None,
            reminded: false,
            waiting_since: None,
            checks: None,
            merge_requested: None,
            merge_refused: None,
            merged: None,
            earlier: Vec::new(),
            rests: false,
            releasing: Vec::new(),
            issue_kind: None,
            reproduction: None,
            plan: None,
            answer_summary: None,
            no_branch: false,
            events: Vec::new(),
            created: "2026-10-18T00:00:00Z".into(),
            modified: "2026-10-18T00:00:00Z".into(),
        }
    }

    #[test]
    fn a_turn_ending_in_the_runtime_moves_its_pipeline_once_the_host_is_there() {
        let _home = crate::store::temp_home();
        store::insert(&pipeline()).unwrap();
        let sink = std::sync::Arc::new(BroadcastSink::new(16));
        let manager = crate::session::SessionManager::new(
            sink.clone(),
            std::sync::Arc::new(crate::sink::NoObserver),
            std::sync::Arc::new(crate::harness::host::Host::new()),
            std::sync::Arc::new(crate::pty::Terminals::new()),
            std::sync::Arc::new(Default::default()),
            std::sync::Arc::new(Default::default()),
            crate::hooks::prepare_control().unwrap(),
        );
        let blocked = "Stuck.\n\n```terminalx-status\n{\"status\": \"blocked\", \"checks\": \"none\", \"reason\": \"Which database?\"}\n```";
        let observer = RuntimeObserver::default();
        // Before the agent tabs are served there is no host: a turn ending moves nothing.
        observer.automation_completed("author", "t1", Some(blocked.into()), 1);
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(store::get("p1").unwrap().state, State::Working);

        let announced = std::sync::Arc::new(std::sync::Mutex::new(0));
        let counted = announced.clone();
        sink.listen(crate::issue_pipeline::host::CHANGED, Box::new(move |_| *counted.lock().unwrap() += 1));
        observer.attach(std::sync::Arc::new(LocalHost::cloud_workspace(sink.clone() as std::sync::Arc<dyn EventSink>, manager, std::sync::Arc::new(|_: &str| {}))));
        // A tab that takes no part is not looked at.
        observer.automation_completed("someone", "else", Some(blocked.into()), 1);
        // The author's is: off the hook's thread, and announced to whoever shows it.
        observer.automation_completed("author", "t1", Some(blocked.into()), 1);
        // The whole step, not only its first write: it goes on to release
        // the author and may write again, and after this test that write
        // would land in the next test's store (PRO-513).
        observer.finish_started();
        let deadline = Instant::now() + Duration::from_secs(10);
        // Announced, on the sink's own thread.
        while *announced.lock().unwrap() == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let moved = store::get("p1").unwrap();
        assert_eq!(moved.state, State::NeedsYou);
        assert_eq!(moved.reason, Some(StopReason::AuthorNotDone { detail: "Which database?".into() }));
        assert!(*announced.lock().unwrap() >= 1);
    }

    /// Autopilot asks a person about a message that is held. A run without it
    /// has nobody else to hear of it.
    #[test]
    fn a_run_without_autopilot_ends_with_the_words_its_message_is_held_at() {
        use crate::store::automations as runs;
        let _home = crate::store::temp_home();
        let checkout = tempfile::tempdir().unwrap();
        let session = |id: &str, run: serde_json::Value| -> crate::store::index::SessionEntry {
            serde_json::from_value(serde_json::json!({
                "id": id, "projectPath": checkout.path(), "cwd": checkout.path(), "title": id, "automation": run,
                "created": "2026-11-14T00:00:00Z", "modified": "2026-11-14T00:00:00Z",
                "tabs": [{"id": "own", "harness": "claude", "created": "2026-11-14T00:00:00Z"}, {"id": "beside", "harness": "claude", "created": "2026-11-14T00:00:00Z"}]
            })).unwrap()
        };
        let of = |run: &str| serde_json::json!({"id": "watch", "name": "Watch", "runId": run, "runNumber": 1});
        crate::store::index::save(&[session("runs", of("running")), session("ended", of("over")), session("theirs", serde_json::Value::Null)]).unwrap();
        for (run, session, status) in [("running", "runs", "running"), ("over", "ended", "completed")] {
            runs::insert_run(serde_json::from_value(serde_json::json!({
                "runId": run, "runNumber": 1, "automationId": "watch", "trigger": "issue", "status": status, "sessionId": session, "tabId": "own"
            })).unwrap()).unwrap();
        }
        let sink = Arc::new(BroadcastSink::new(16));
        let observer = RuntimeObserver::default();
        let sessions = crate::session::SessionManager::new(
            sink.clone(), Arc::new(crate::sink::NoObserver), Arc::new(crate::harness::host::Host::new()),
            Arc::new(crate::pty::Terminals::new()), Arc::new(Default::default()), Arc::new(Default::default()),
            crate::hooks::prepare_control().unwrap(),
        );
        observer.attach_local_automations(crate::automations::RuntimeHost { sink, sessions });
        let runs = || {
            let mut runs: Vec<_> = runs::list_runs("watch").unwrap().into_iter().map(|run| (run.run_id, serde_json::to_value(run.status).unwrap(), run.error)).collect();
            runs.sort_by(|a, b| a.0.cmp(&b.0));
            runs
        };
        let before = runs();
        let why = "Its terminal asks \"Select login method\"";
        // A person's chat, a tab somebody opened beside the run's, and a run that is over.
        for (session, tab) in [("theirs", "own"), ("runs", "beside"), ("ended", "own")] {
            observer.message_held(session, tab, why);
            assert_eq!(runs(), before, "{session}/{tab}");
        }
        observer.message_held("runs", "own", why);
        assert_eq!(runs()[0], before[0]);
        assert_eq!(runs()[1], ("running".into(), "failed".into(), Some(format!("{why}, so the message for the agent was held, not sent."))));
    }

    /// The whole way: the agent is stopped where every Stop stops it, and the
    /// poller looks at an author that has been quiet for long enough.
    #[test]
    fn a_reviewed_commit_whose_author_was_stopped_is_not_merged_by_itself() {
        let _home = crate::store::temp_home();
        let checkout = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| crate::git::run(checkout.path(), args).unwrap();
        git(&["init", "-q", "-b", "raccoon/433"]);
        git(&["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "Pad the hours"]);
        let head = git(&["rev-parse", "HEAD"]).trim().to_string();
        let entry: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "author", "projectPath": checkout.path(), "cwd": checkout.path(), "title": "Issue",
            "created": "2026-11-14T00:00:00Z", "modified": "2026-11-14T00:00:00Z",
            "tabs": [{"id": "t1", "harness": "claude", "model": "opus", "created": "2026-11-14T00:00:00Z"}]
        })).unwrap();
        crate::store::index::save(&[entry]).unwrap();
        let mut p = pipeline();
        p.cloud = false;
        p.auto_merge = true;
        p.project_path = checkout.path().to_str().unwrap().into();
        p.pr = Some(crate::issue_pipeline::PrLink { number: 7, url: "https://github.com/acme/api/pull/7".into(), base: "main".into() });
        p.stage = Stage::Address;
        p.round = 1;
        p.mended_round = 1;
        p.review_commit = Some(head.clone());
        p.verdict = Some(serde_json::from_value(serde_json::json!({
            "commit": head, "decision": "merge", "securityPass": "clean", "round": 1,
            "findings": [{"severity": "low", "title": "Name could be clearer"}],
            "at": (chrono::Utc::now() - chrono::TimeDelta::minutes(20)).to_rfc3339(),
        })).unwrap());
        store::insert(&p).unwrap();
        let start = || {
            let sink = Arc::new(BroadcastSink::new(16));
            let observer = Arc::new(RuntimeObserver::default());
            let manager = crate::session::SessionManager::new(
                sink.clone(), observer.clone(), Arc::new(crate::harness::host::Host::new()),
                Arc::new(crate::pty::Terminals::new()), Arc::new(Default::default()), Arc::new(Default::default()),
                crate::hooks::prepare_control().unwrap(),
            );
            let host = Arc::new(LocalHost::new(sink, manager.clone()));
            observer.attach(host.clone());
            (manager, observer, host)
        };

        // The whole runtime ends, and its agents with it: no word about this one.
        let (manager, observer, _) = start();
        manager.begin_shutdown();
        manager.stop("author", "t1").unwrap();
        observer.finish_started();
        assert!(!store::get(&p.id).unwrap().person_spoke);

        let (manager, observer, host) = start();
        manager.stop("author", "t1").unwrap();
        observer.finish_started();
        assert!(store::get(&p.id).unwrap().person_spoke);
        // Idle only since now, for all this look can know.
        engine::poll(&*host);
        let waited_for = store::get(&p.id).unwrap();
        assert_eq!((waited_for.stage, waited_for.state), (Stage::Address, State::Working), "{:?}", waited_for.note);
        assert!(engine::idle_for_longer(&p.id, chrono::TimeDelta::minutes(3)));
        engine::poll(&*host);
        let after = store::get(&p.id).unwrap();
        assert_eq!((after.stage, after.state), (Stage::Address, State::NeedsYou), "{:?}", after.note);
        assert!(matches!(&after.reason, Some(StopReason::SessionStopped { detail, .. }) if detail.contains("15 minutes")), "{:?}", after.reason);
        assert!(after.merge_requested.is_none() && after.merged.is_none());
    }

    #[test]
    fn closing_a_resolver_tab_notifies_the_runtime_and_releases_author_admission() {
        let _home = crate::store::temp_home();
        let checkout = tempfile::tempdir().unwrap();
        let entry: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "author", "projectPath": checkout.path(), "cwd": checkout.path(), "title": "Issue",
            "created": "2026-11-14T00:00:00Z", "modified": "2026-11-14T00:00:00Z",
            "tabs": [
                {"id": "t1", "harness": "claude", "model": "opus", "created": "2026-11-14T00:00:00Z"},
                {"id": "resolver", "harness": "claude", "model": "opus", "created": "2026-11-14T00:00:00Z"}
            ]
        })).unwrap();
        crate::store::index::save(&[entry]).unwrap();
        let mut p = pipeline();
        p.project_path = checkout.path().to_str().unwrap().into();
        p.stage = Stage::Resolve;
        p.resolver = Some(SessionRef { session_id: "author".into(), tab_id: "resolver".into() });
        p.resolution = Some(crate::issue_pipeline::Resolution { head: "head".into(), remote_head: None, target: None,
            base: "main".into(), base_commit: "base".into(), return_stage: Stage::Work, waiting_since: None });
        store::insert(&p).unwrap();
        assert!(crate::issue_pipeline::admission::check("author", "t1").is_err());
        let sink = Arc::new(BroadcastSink::new(16));
        let observer = Arc::new(RuntimeObserver::default());
        let manager = crate::session::SessionManager::new(
            sink.clone(), observer.clone(), Arc::new(crate::harness::host::Host::new()),
            Arc::new(crate::pty::Terminals::new()), Arc::new(Default::default()), Arc::new(Default::default()),
            crate::hooks::prepare_control().unwrap(),
        );
        observer.attach(Arc::new(LocalHost::new(sink, manager.clone())));
        manager.close_tab("author", "resolver").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while store::get(&p.id).unwrap().resolution.is_some() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        observer.finish_started();
        let after = store::get(&p.id).unwrap();
        assert!(after.resolution.is_none());
        assert_eq!(after.state, State::NeedsYou);
        assert_eq!(after.reason, Some(StopReason::SessionStopped { role: "conflict resolver".into(), detail: "The conflict resolver tab was closed.".into() }));
        assert!(crate::issue_pipeline::admission::check("author", "t1").is_ok());
    }
}
